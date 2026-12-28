import type { Db } from "../db/db.ts";
import { appendEvent, type EventSource } from "../db/events.ts";
import { findOpenRunItem, openItem, resolveRunItems, type ItemKind } from "../attention/items.ts";
import { closeExplanations } from "../attention/explanations.ts";
import { recordIntent } from "../journal/journal.ts";
import { readSnapshot } from "../journal/snapshot.ts";
import { normalizedTitle } from "../journal/diff.ts";
import { sanitizeLine } from "../util/sanitize.ts";
import { releaseLeases } from "../sched/pools.ts";
import { dismissRunQuestions } from "./gate-questions.ts";
import { endRunOperations } from "./operations.ts";
import { choiceLine } from "../config/model-choice.ts";

/** Design section 13: runs.state, owned by the lifecycle engine. */
export const RUN_STATES = ["launching", "running", "validating", "ready", "merging", "landed", "cleaned", "failed", "cancelled"] as const;
export type RunState = (typeof RUN_STATES)[number];
export const TERMINAL_STATES: readonly RunState[] = ["cleaned", "failed", "cancelled"];
/** A task's work has ended once its run has landed (a scout's report delivered, a ship merged) or stopped. */
export const TASK_ENDED: readonly RunState[] = ["landed", ...TERMINAL_STATES];

/**
 * Design section 6: runs.liveness, owned by the reconciler. Except parked, set by the scheduler: the worker was exited
 * while the run waits for a grant on no slot, and the grant resumes its session (docs/notes/2026-12-28-a-run-waiting-3s.md).
 */
export const LIVENESS = ["starting", "busy", "idle", "blocked_dialog", "dead", "orphaned", "unknown", "parked"] as const;
export type Liveness = (typeof LIVENESS)[number];

export interface RunRow {
  id: string;
  task_id: string;
  harness: "claude" | "pi";
  harness_version: string;
  /** The account the run started on (src/config/accounts.ts); its resumes stay on it. */
  account: string | null;
  /** What the last launch used (src/config/model-choice.ts); set from the account at dispatch. */
  model: string | null;
  effort: string | null;
  /** The task's own choice (dispatch --model/--effort, a phase's lines); null: not chosen. */
  model_pin: string | null;
  effort_pin: string | null;
  state: RunState;
  liveness: Liveness;
  workflow: string;
  stage: string;
  herdr_session: string | null;
  pane_id: string | null;
  agent_session: string | null;
  worktree_path: string;
  branch: string;
  base_sha: string;
  /** The branch the run started from and its PR targets; null: the project's default branch. */
  base_branch: string | null;
  /** A stacked run (a stacked plan's phase): the task whose branch is its base until that task lands. */
  stacked_on: string | null;
  proc_pid: number | null;
  proc_start: number | null;
  proc_exe: string | null;
  token_hash: string;
  resume_count: number;
  started_at: number;
  ended_at: number | null;
  updated_at: number;
  workspace_id: string | null;
  busy_until: number | null;
  last_hook_at: number | null;
  idle_since: number | null;
  worker_started_at: number | null;
  launched_at: number | null;
  transcript_path: string | null;
  /** M4: the worktree's cleanup after landing or cancel: null, refused or done. */
  cleanup: string | null;
  cleanup_detail: string | null;
  /** The treehouse lease the run holds its pool worktree by; null for a plain git worktree or once returned. */
  worktree_lease: string | null;
  /** M5: the stage's state: waiting for a grant, active, review (a gate is open) or done (delivered). */
  stage_state: StageState;
  stage_started_at: number | null;
  waiting_since: number | null;
  /** M5: the launch a capacity grant must start: fresh, resume, or a fresh worker for a new stage. */
  pending_launch: PendingLaunch | null;
  /** M5: the steer the next stage start carries. */
  stage_note: string | null;
  /** A leader's hold (`flowryn hold`): when it was taken, null when not held, and its reason. */
  held_at: number | null;
  held_reason: string | null;
  /** The builder's session while a verifier stage's fresh session works; resumed when the run leaves that stage. */
  parked_session: string | null;
}

export const STAGE_STATES = ["waiting", "active", "review", "done"] as const;
export type StageState = (typeof STAGE_STATES)[number];
/**
 * fresh: the first launch; resume: a dead worker's session again; stage: a new
 * session for a stage with fresh = true; relaunch: the live worker stops and
 * its own session resumes under a new contract (a scout promoted in place).
 */
export type PendingLaunch = "fresh" | "resume" | "stage" | "relaunch";

export interface RunWithPolicy extends RunRow {
  project_id: string;
  kind: "ship" | "scout";
  delivery_mode: string;
  sensitive: number;
}

const OPEN_FILTER = "state NOT IN ('cleaned','failed','cancelled')";

export function isTerminal(state: RunState): boolean {
  return TERMINAL_STATES.includes(state);
}

/**
 * Has the worker started since the launch at `launchedAt`? Any worker hook counts, not only worker-start:
 * Claude runs none before its trust dialog is answered (docs/notes/2026-10-14-resumed-worker-loses-ic.md).
 */
export function startedSince(run: Pick<RunRow, "worker_started_at" | "last_hook_at">, launchedAt: number): boolean {
  return Math.max(run.worker_started_at ?? 0, run.last_hook_at ?? 0) >= launchedAt;
}

/**
 * Did the worker's newest worker-start since `since` leave its isolation unverified (a git read failed on every try,
 * src/lifecycle/hooks.ts)? Then its process must go, though the run goes on.
 */
export function isolationUnverifiedSince(db: Db, runId: string, since: number): boolean {
  const newest = db
    .query("SELECT kind FROM events WHERE run_id = ?1 AND kind IN ('run.isolation_unverified', 'run.worker_started') AND ts >= ?2 ORDER BY seq DESC LIMIT 1")
    .get(runId, since) as { kind: string } | null;
  return newest?.kind === "run.isolation_unverified";
}

export function getRun(db: Db, id: string): RunRow | null {
  return db.query("SELECT * FROM runs WHERE id = ?1").get(id) as RunRow | null;
}

/** The branch a run started from and its PR targets: its own base (`dispatch --base`), else the project's default. */
export function runBase(run: { base_branch: string | null }, project: { default_branch: string }): string {
  return run.base_branch ?? project.default_branch;
}

export function getRunWithPolicy(db: Db, id: string): RunWithPolicy | null {
  return db
    .query("SELECT r.*, p.project_id, p.kind, p.delivery_mode, p.sensitive FROM runs r JOIN task_policy p ON p.task_id = r.task_id WHERE r.id = ?1")
    .get(id) as RunWithPolicy | null;
}

export function openRuns(db: Db): RunRow[] {
  return db.query(`SELECT * FROM runs WHERE ${OPEN_FILTER} ORDER BY started_at`).all() as RunRow[];
}

export function openRunForTask(db: Db, taskId: string): RunRow | null {
  return db.query(`SELECT * FROM runs WHERE task_id = ?1 AND ${OPEN_FILTER}`).get(taskId) as RunRow | null;
}

/** A run named by its id, or the open (else latest) run of a task id. */
export function findRun(db: Db, ref: string): RunRow | null {
  const byId = getRun(db, ref);
  if (byId) return byId;
  return (
    openRunForTask(db, ref) ?? (db.query("SELECT * FROM runs WHERE task_id = ?1 ORDER BY started_at DESC LIMIT 1").get(ref) as RunRow | null)
  );
}

/** The task's title as the backlog snapshot has it, else the id. */
export function taskTitle(db: Db, taskId: string): string {
  const task = readSnapshot(db, "backlog")?.tasks.find((t) => t.id === taskId);
  return task ? normalizedTitle(task) : taskId;
}

/** Latest observation per source (design section 13, run_evidence). */
export function recordEvidence(db: Db, runId: string, source: string, rank: number, value: unknown, now: number): void {
  db.query(
    `INSERT INTO run_evidence (run_id, source, rank, value, observed_at) VALUES (?1, ?2, ?3, ?4, ?5)
     ON CONFLICT(run_id, source) DO UPDATE SET rank = excluded.rank, value = excluded.value, observed_at = excluded.observed_at`,
  ).run(runId, source, rank, JSON.stringify(value), now);
}

/** The reconciler's write: liveness, with an event only when it changes. Call inside a transaction. */
export function setLiveness(db: Db, run: RunRow, liveness: Liveness, source: EventSource, detail: Record<string, unknown>, now: number): boolean {
  if (run.liveness === liveness) return false;
  db.query("UPDATE runs SET liveness = ?2, updated_at = ?3 WHERE id = ?1").run(run.id, liveness, now);
  appendEvent(db, { source, kind: "run.liveness", runId: run.id, taskId: run.task_id, payload: { from: run.liveness, to: liveness, ...detail }, ts: now });
  run.liveness = liveness;
  return true;
}

/** tasks-axi hold reasons are one line with no parentheses. */
export function holdReason(text: string): string {
  const cleaned = sanitizeLine(text, 150).replace(/[()]/g, "").trim();
  return cleaned.length > 0 ? cleaned : "flowryn";
}

/** Put the task back in Queued with a parked hold (design section 8; M0 t02: reopen, then hold). */
export function parkTask(db: Db, taskId: string, reason: string, now: number): void {
  recordIntent(db, { file: "backlog", verb: "reopen", taskId, positional: [taskId], now });
  recordIntent(db, { file: "backlog", verb: "hold", taskId, positional: [taskId], flags: { reason: holdReason(reason), kind: "parked" }, now });
}

/** The run an item belongs to: its id and its task. */
export type RunRef = Pick<RunRow, "id" | "task_id">;

/** Open an item for an event already appended, unless the run already has an open one of that kind. Returns the item id. */
export function openRunItemOnce(db: Db, kind: ItemKind, run: RunRef, eventSeq: number, line: string, now: number): string | null {
  if (findOpenRunItem(db, kind, run.id)) return null;
  return openItem(db, { kind, eventSeq, line, taskId: run.task_id, runId: run.id, now });
}

/** An item to raise with the event that raises it. */
export interface RunItemRaise {
  kind: ItemKind;
  line: string;
  event: { source: EventSource; kind: string; payload?: unknown };
  /** Whether this item was already raised, in place of "an open one of its kind exists": a kind that stays dismissed for the same facts says so here. */
  raised?: () => boolean;
  /** When it raises, resolve any open one of its kind first with this reason (one open item per run). Only useful with `raised`. */
  replacedBy?: string;
}

/**
 * Raise an item unless it was already raised: append its event and open it, both only when it raises.
 * Returns the item id, or null when it was already raised. Call inside a transaction.
 */
export function raiseRunItemOnce(db: Db, run: RunRef, raise: RunItemRaise, now: number): string | null {
  if (raise.raised ? raise.raised() : findOpenRunItem(db, raise.kind, run.id)) return null;
  if (raise.replacedBy !== undefined) resolveRunItems(db, run.id, [raise.kind], raise.replacedBy, now);
  const event = appendEvent(db, { ...raise.event, runId: run.id, taskId: run.task_id, ts: now });
  return openItem(db, { kind: raise.kind, eventSeq: event.seq, line: raise.line, taskId: run.task_id, runId: run.id, now });
}

/**
 * A run that needs you: failed with the process gone or refused (isolation,
 * launch, second death). The task goes back to Queued, parked. Call inside a
 * transaction.
 */
export function failRun(db: Db, run: RunRow, reason: string, source: EventSource, now: number): void {
  if (isTerminal(run.state)) return;
  db.query("UPDATE runs SET state = 'failed', liveness = 'dead', ended_at = ?2, updated_at = ?2, busy_until = NULL, pending_launch = NULL WHERE id = ?1").run(run.id, now);
  parkTask(db, run.task_id, `failed: ${reason}`, now);
  releaseLeases(db, run.id, run.task_id, { keepWorker: false }, "run.failed", now);
  const event = appendEvent(db, { source, kind: "run.failed", runId: run.id, taskId: run.task_id, payload: { reason, from: run.state }, ts: now });
  resolveRunItems(db, run.id, ["worker_idle", "trust_dialog", "steer_unacked", "blocked_prompt", "prompt_repeat", "safeguard_held", "worker_report", "spool_refused"], "run.failed", now);
  closeExplanations(db, run.id, null, "run.failed", now);
  endRunOperations(db, run.id, "failed", source, now);
  openRunItemOnce(db, "failure_needs_you", run, event.seq, `Run failed for ${taskTitle(db, run.task_id)}: ${reason}`, now);
  run.state = "failed";
  run.liveness = "dead";
}

/**
 * Cancelled with your consent (design section 8). The task is parked back in
 * Queued, unless `park: false`: your own backlog edit already says where it
 * goes (a divergence resolved with accept-edit). Call inside a transaction.
 */
export function cancelRun(db: Db, run: RunRow, reason: string, source: EventSource, now: number, opts: { park?: boolean } = {}): void {
  if (isTerminal(run.state)) return;
  db.query("UPDATE runs SET state = 'cancelled', liveness = 'dead', ended_at = ?2, updated_at = ?2, busy_until = NULL, pending_launch = NULL WHERE id = ?1").run(run.id, now);
  if (opts.park !== false) parkTask(db, run.task_id, `cancelled: ${reason}`, now);
  releaseLeases(db, run.id, run.task_id, { keepWorker: false }, "run.cancelled", now);
  dismissRunQuestions(db, run, now, "run cancelled", source);
  appendEvent(db, { source, kind: "run.cancelled", runId: run.id, taskId: run.task_id, payload: { reason, from: run.state }, ts: now });
  resolveRunItems(db, run.id, null, "run.cancelled", now);
  closeExplanations(db, run.id, null, "run.cancelled", now);
  endRunOperations(db, run.id, "cancelled", source, now);
  run.state = "cancelled";
  run.liveness = "dead";
}

/**
 * The run's model and effort as its last launch used them (dispatch's lookup before the first),
 * each with where it came from: the newest dispatch, overflow or launch event that recorded it.
 * `subagents`: the model a Claude launch gave the worker's subagents ([workers.claude] subagent_model,
 * docs/notes/2026-12-02-cheaper-models-where-5y.md); absent before one, on Pi, or from a launch before the key.
 */
export function modelView(db: Db, run: Pick<RunRow, "id" | "model" | "effort">): { model: string; effort: string; subagents?: string } {
  const row = db
    .query(
      `SELECT json_extract(payload, '$.model_source') AS model_source, json_extract(payload, '$.effort_source') AS effort_source,
         json_extract(payload, '$.subagent_model') AS subagent_model FROM events
       WHERE run_id = ?1 AND kind IN ('run.dispatched', 'run.launched', 'sched.overflow') AND json_extract(payload, '$.model_source') IS NOT NULL
       ORDER BY seq DESC LIMIT 1`,
    )
    .get(run.id) as { model_source: string; effort_source: string; subagent_model: string | null } | null;
  return {
    model: choiceLine(run.model, row?.model_source ?? "recorded"),
    effort: choiceLine(run.effort, row?.effort_source ?? "recorded"),
    ...(row?.subagent_model ? { subagents: `${row.subagent_model} ([workers.claude] subagent_model)` } : {}),
  };
}
