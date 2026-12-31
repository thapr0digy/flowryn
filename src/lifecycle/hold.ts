import { FlowrynError } from "../api/errors.ts";
import { stringArg, type FlagSpec, type VerbSpec } from "../api/verbs.ts";
import { resolveRunItems, type ItemKind } from "../attention/items.ts";
import type { Db } from "../db/db.ts";
import { appendEvent } from "../db/events.ts";
import { liftCap } from "../cost/cap.ts";
import { readSnapshot } from "../journal/snapshot.ts";
import type { BacklogTask } from "../journal/tasks-axi.ts";
import { HUMAN_CHANNELS, type Channel } from "../policy/approvals.ts";
import { workerFreedWhileHeld } from "../sched/pools.ts";
import { sanitizeBlock, sanitizeLine } from "../util/sanitize.ts";
import { MERGE_MAIN_KIND, mergeMainText, releaseToMergeMain } from "./merge-main.ts";
import { hasLanded, takenIds } from "./plans.ts";
import { findRun, getRunWithPolicy, isTerminal, type RunRow } from "./runs.ts";
import { createSteer } from "./steers.ts";

/**
 * A leader's hold on a running task (docs/notes/2026-11-28-a-leader-can-nu.md).
 * `flowryn hold` marks the run held and steers the worker to stop; while held
 * the worker gets no idle nudge or turn-end reminder (the hold is a rightful
 * wait, src/lifecycle/turn-end-guard.ts), no automatic channel passes its
 * review gates or starts its merge, the scheduler grants it no stage, and no
 * plan phase it blocks starts.
 * `flowryn release` lifts it and steers the worker with the leader's
 * instruction. Once the held worker is idle, the scheduler frees its slots
 * and retires it (src/sched/pools.ts freeHeldWorkers); the release then asks
 * for them again through a grant, which relaunches the worker's session. The
 * worktree is untouched.
 */

/** The wait the turn-end guard and idle nudges read for a held run. */
export const HELD_WAIT = "held by the leader";
/** Why an automatic review round may not act on a held run; a round advised for it is not counted against the stage. */
export const HELD_REFUSAL = "the leader holds its task";
/** The reason kept when the leader gives none. */
const DEFAULT_REASON = "no reason given";
/** The stored reason's cap; lines that show it cut it shorter. */
const MAX_REASON_CHARS = 500;
/**
 * The open items a hold settles: the worker is told to wait, so it is not stalled or idle, and its PR's red checks
 * wait for the release (src/reconcile/delivery.ts raises none while held).
 */
const HOLD_SETTLES: readonly ItemKind[] = ["worker_stalled", "worker_idle", "checks_red"];

/** The longest resume note `--until` keeps. */
const MAX_RESUME_NOTE_CHARS = 100;
const RESUME_PREFIX = "resume when: ";
const RESUME_SEPARATOR = " · ";
/** What a cancel's backlog hold reason starts with (requestCancel's park). */
const CANCELLED_PREFIX = "cancelled: ";
/** A resume note whose first word names a task: `task:<id>`, met once that task lands. */
const RESUME_TASK = /^task:(\S*)(?:\s|$)/;
const TASK_ID = /^[a-z0-9][a-z0-9-]*$/;

/**
 * A reason with the resume condition a cancel or hold was given (`--until`) put before it, so every place that shows the
 * reason shows the condition too, and a line cut for width cuts the reason, never the condition
 * (docs/notes/2026-12-03-a-free-worker-gf.md). The reason itself is kept whole. No note, or a blank one, keeps the reason.
 */
export function withResumeNote(reason: string, until: string | undefined): string {
  const note = until === undefined ? "" : sanitizeLine(until, MAX_RESUME_NOTE_CHARS);
  if (note.length === 0) return reason;
  const rest = reason.trim();
  return rest.length > 0 ? `${RESUME_PREFIX}${note}${RESUME_SEPARATOR}${rest}` : `${RESUME_PREFIX}${note}`;
}

/** The resume note a cancel's or hold's reason carries (withResumeNote), or null: a park without one is a stop, not a pause. */
export function resumeNoteOf(reason: string | null): string | null {
  const text = reason?.startsWith(CANCELLED_PREFIX) ? reason.slice(CANCELLED_PREFIX.length) : reason;
  if (!text?.startsWith(RESUME_PREFIX)) return null;
  const rest = text.slice(RESUME_PREFIX.length);
  const end = rest.indexOf(RESUME_SEPARATOR);
  const note = (end < 0 ? rest : rest.slice(0, end)).trim();
  return note.length > 0 ? note : null;
}

/** The task a resume note waits for (`task:<id>` as its first word), or null for a note in words. */
export function resumeTaskOf(note: string): string | null {
  const id = RESUME_TASK.exec(note)?.[1];
  return id !== undefined && TASK_ID.test(id) ? id : null;
}

/**
 * The task a held run's resume note waits for (`task:<id>`), once that task has landed; null for no hold, a note in
 * words, or a task not landed (a dropped one included: nothing landed). A bare `flowryn release` then tells the worker
 * to merge main (src/lifecycle/merge-main.ts).
 */
export function landedResumeTask(db: Db, run: Pick<RunRow, "held_at" | "held_reason">, backlog: BacklogTask[] | null): string | null {
  if (!isHeld(run)) return null;
  const note = resumeNoteOf(run.held_reason);
  const task = note === null ? null : resumeTaskOf(note);
  return task !== null && hasLanded(db, task, backlog) ? task : null;
}

/**
 * The reason a cancel or hold stores: withResumeNote, after refusing a `task:<id>` note that names no task Flowryn
 * knows or no task at all, since that pause could never be met.
 */
export function resumeReason(db: Db, reason: string, until: string | undefined): string {
  const note = until?.trim() ?? "";
  if (RESUME_TASK.test(note)) {
    const id = resumeTaskOf(note);
    if (id === null || !takenIds(db)(id)) throw new FlowrynError("bad_args", `--until ${sanitizeLine(note, 60)}: no such task`, "--until task:<id> names a task Flowryn knows, or say the condition in words");
  }
  return withResumeNote(reason, until);
}

/** A leader's cancel or hold with no resume note is a stop: the parked-work item never lists it. Says so, once, in the reply. */
export function stopHint(role: string, until: string | undefined): string[] {
  return role === "leader" && (until?.trim() ?? "") === ""
    ? ['no --until: a stop, so the parked-work item will not list it; to be told when it can go on, give --until "task:<id>" or the condition in words']
    : [];
}

/** The `--until` flag cancel and hold share. */
export const UNTIL_FLAG: FlagSpec = {
  type: "string",
  help: "a short resume condition, shown with the reason and in the leader's parked-work item; task:<id> as its first word waits for that task to land",
  placeholder: "text",
};

export function isHeld(run: Pick<RunRow, "held_at">): boolean {
  return run.held_at != null;
}

/** "held: <reason>", one line of `width` reason chars, or null when not held. */
export function heldLine(run: Pick<RunRow, "held_at" | "held_reason">, width = 80): string | null {
  return isHeld(run) ? `held: ${sanitizeLine(run.held_reason ?? DEFAULT_REASON, width)}` : null;
}

/** Only a human channel passes a held run's gate; an automatic one (autonomy, evidence, validator) waits for the release. */
export function requireNotHeld(run: Pick<RunRow, "held_at" | "held_reason" | "task_id">, channel: Channel): void {
  if (!isHeld(run) || HUMAN_CHANNELS.includes(channel)) return;
  throw new FlowrynError("task_held", `${run.task_id} is ${heldLine(run)}; the ${channel} channel does not pass its gates`, `flowryn release ${run.task_id} --body-file -`);
}

/** The first of these tasks whose latest run is held, so a plan phase it blocks waits; null when none is. */
export function heldBlocker(db: Db, taskIds: readonly string[]): string | null {
  for (const taskId of taskIds) {
    const latest = db.query("SELECT held_at FROM runs WHERE task_id = ?1 ORDER BY started_at DESC, rowid DESC LIMIT 1").get(taskId) as { held_at: number | null } | null;
    if (latest?.held_at != null) return taskId;
  }
  return null;
}

/** Every task whose latest run is held (the run heldBlocker and `flowryn release <task>` see), oldest hold first. */
export function heldRuns(db: Db): RunRow[] {
  return db
    .query("SELECT * FROM runs r WHERE held_at IS NOT NULL AND r.id = (SELECT id FROM runs WHERE task_id = r.task_id ORDER BY started_at DESC, rowid DESC LIMIT 1) ORDER BY held_at, id")
    .all() as RunRow[];
}

function holdSteer(reason: string): string {
  return [
    "Flowryn hold: the leader holds this task. Finish the tool call you are in, start nothing new (no stage begin, no deliver, no pipeline), and end your turn.",
    "While it is held you get no idle nudges. The next instruction arrives as a steer when the leader releases it.",
    `Reason: ${reason}`,
  ].join("\n");
}

function releaseSteer(instruction: string): string {
  return `Flowryn release: the leader lifted the hold on this task. Act on its instruction now:\n${instruction}`;
}

/** How a hold or release reaches the worker: `steer: false` records it with no steer (the caller tells the worker its own way). */
export interface HoldOptions {
  steer?: boolean;
}

/** A hold reason as `runs.held_reason` keeps it: sanitised and cut, so a caller can tell whether it would change. */
export function storedHoldReason(reasonText: string): string {
  return sanitizeBlock(reasonText).trim().slice(0, MAX_REASON_CHARS) || DEFAULT_REASON;
}

/** Hold the run and steer its worker to stop (unless `opts.steer` is false), in the caller's transaction. */
export function holdRun(db: Db, run: RunRow, reasonText: string, by: string, now: number, opts: HoldOptions = {}): { steer: string | null; reason: string } {
  if (isTerminal(run.state)) throw new FlowrynError("run_not_active", `the run for ${run.task_id} is ${run.state}`);
  if (isHeld(run)) throw new FlowrynError("bad_args", `${run.task_id} is already ${heldLine(run)}`, `flowryn release ${run.task_id} --body-file -`);
  const reason = storedHoldReason(reasonText);
  db.query("UPDATE runs SET held_at = ?2, held_reason = ?3, updated_at = ?2 WHERE id = ?1").run(run.id, now, reason);
  const steer = opts.steer === false ? null : createSteer(db, run, holdSteer(reason), now, null, false, true, by, "hold").id;
  resolveRunItems(db, run.id, HOLD_SETTLES, "run.held", now);
  appendEvent(db, { source: "cli", kind: "run.held", runId: run.id, taskId: run.task_id, payload: { by, steer, reason: sanitizeLine(reason, 200) }, ts: now });
  return { steer, reason };
}

/** Who held the run, from its newest run.held event; an event without `by` counts as nobody's. */
export function heldBy(db: Db, runId: string): string | null {
  const row = db.query("SELECT json_extract(payload, '$.by') AS by FROM events WHERE run_id = ?1 AND kind = 'run.held' ORDER BY seq DESC LIMIT 1").get(runId) as {
    by: string | null;
  } | null;
  return row?.by ?? null;
}

/**
 * Re-word a held run's reason (the hold stays, no steer): for its holder when what it waits for changes. Returns whether
 * it changed. The caller appends the event that says why, in the same transaction.
 */
export function rewordHold(db: Db, run: Pick<RunRow, "id" | "held_at" | "held_reason">, reasonText: string, now: number): boolean {
  if (run.held_at === null) return false;
  const reason = storedHoldReason(reasonText);
  if (reason === run.held_reason) return false;
  db.query("UPDATE runs SET held_reason = ?2, updated_at = ?3 WHERE id = ?1").run(run.id, reason, now);
  return true;
}

/**
 * Lift the hold and steer the worker with the instruction (none when its run has ended, or `opts.steer` is false), in
 * the caller's transaction. The instruction also joins, last, a stage note still to be delivered: one a pending launch's
 * session reads (the outgoing worker could acknowledge the steer), or one a waiting stage's start carries.
 */
export function releaseRun(db: Db, run: RunRow, instructionText: string, by: string, now: number, opts: HoldOptions = {}): { steer: string | null } {
  if (!isHeld(run)) throw new FlowrynError("bad_args", `${run.task_id} is not held`, `flowryn show ${run.task_id}`);
  const instruction = sanitizeBlock(instructionText).trim();
  if (instruction.length === 0) {
    throw new FlowrynError("bad_args", "the instruction for the worker goes in --body-file -", "only a hold on task:<id> needs none, once that task has landed: Flowryn then tells the worker to merge main");
  }
  // A worker retired on a slot freed while held comes back only through the scheduler's grant: a relaunch exits it if it
  // still lives, and resumes its session either way.
  const regrant = !isTerminal(run.state) && workerFreedWhileHeld(db, run.id);
  const launch = regrant && run.pending_launch !== "stage" ? "relaunch" : run.pending_launch;
  const reaches = opts.steer !== false && !isTerminal(run.state) && (launch !== null || run.liveness !== "dead");
  const text = releaseSteer(instruction);
  const launchReadsNote = launch !== null && launch !== "resume";
  const startCarriesNote = run.stage_state === "waiting" && run.stage_note !== null;
  const noted = opts.steer !== false && !isTerminal(run.state) && (launchReadsNote || startCarriesNote);
  const note = noted ? [run.stage_note, text].filter((part) => part !== null).join("\n\n") : run.stage_note;
  db.query(
    `UPDATE runs SET held_at = NULL, held_reason = NULL, pending_launch = ?4, stage_note = ?5,
       waiting_since = CASE WHEN ?3 = 1 THEN ?2 WHEN waiting_since IS NULL THEN NULL ELSE ?2 END, updated_at = ?2 WHERE id = ?1`,
  ).run(run.id, now, regrant ? 1 : 0, launch, note);
  db.query("UPDATE shared_failure_holds SET released_at = ?2 WHERE run_id = ?1 AND released_at IS NULL").run(run.id, now);
  resolveRunItems(db, run.id, ["failed_twice", "cost_capped"], "run.released", now);
  const steer = reaches ? createSteer(db, run, text, now, null, false, false, by, "release").id : null;
  appendEvent(db, { source: "cli", kind: "run.released", runId: run.id, taskId: run.task_id, payload: { by, steer, held_ms: now - run.held_at!, chars: instruction.length, ...(regrant ? { launch } : {}) }, ts: now });
  return { steer };
}

/**
 * A bare release of a live run whose hold's awaited task landed (landedResumeTask): the hold lifts and the worker is
 * told to merge main, a delivered ship sent back (releaseToMergeMain). Null, and nothing done, for any other release.
 */
export function releaseToMergeLanded(db: Db, run: RunRow, by: string, now: number): { via: "sent_back" | "steer"; steer: string | null } | null {
  const task = isTerminal(run.state) ? null : landedResumeTask(db, run, readSnapshot(db, "backlog")?.tasks ?? null);
  const policy = task === null ? null : getRunWithPolicy(db, run.id);
  if (task === null || policy === null) return null;
  const delivered = run.state === "ready";
  return releaseToMergeMain(
    db,
    policy,
    by,
    {
      text: mergeMainText(db, policy, `${task} landed, which this hold waited for.`, { delivered }),
      feedback: `${task} landed`,
      why: `${task}, which the hold waited for, landed`,
      event: { source: "cli", kind: MERGE_MAIN_KIND, payload: { cause: "hold", task, by } },
    },
    now,
  );
}

function runOf(db: Db, ref: string): RunRow {
  const run = findRun(db, ref);
  if (!run) throw new FlowrynError("not_found", `no run or task ${ref}`, "flowryn fleet");
  return run;
}

/** `flowryn hold <task|run> [--body-file -]`: hold a running task until `flowryn release`. */
const hold: VerbSpec = {
  name: "hold",
  summary: "Hold a running task: its worker is told to stop, and gets no idle nudges, automatic gate passes or plan successors until release",
  positionals: [{ name: "target", required: true, help: "task or run id", complete: "task" }],
  flags: { "body-file": { type: "string", help: "the reason, from a file or - for stdin", fileFor: "body" }, until: UNTIL_FLAG },
  kind: "mutation",
  roles: ["leader", "human"],
  scope: { kind: "ref", arg: "target" },
  apply(ctx, args) {
    const run = runOf(ctx.db, stringArg(args, "target")!);
    const until = stringArg(args, "until");
    const held = holdRun(ctx.db, run, resumeReason(ctx.db, stringArg(args, "body") ?? "", until), ctx.caller.role, ctx.now());
    return {
      data: { task: run.task_id, run: run.id, held: sanitizeLine(held.reason, 120), steer: held.steer! },
      hints: [`flowryn release ${run.task_id} --body-file - (the instruction it goes on with)`, ...stopHint(ctx.caller.role, until)],
    };
  },
  async settle(ctx, result) {
    ctx.fleet.bus.notify(String(result.data.run));
    return result;
  },
};

/**
 * `flowryn release <task|run> --body-file -`: lift the hold; the worker is steered with the instruction (no body:
 * releaseToMergeLanded). `--lift-cap <reason>` on a cost-cap hold also lifts the task's cap for good (src/cost/cap.ts).
 */
const release: VerbSpec = {
  name: "release",
  summary: "Release a held task: the hold lifts and its worker is steered with your instruction",
  positionals: [{ name: "target", required: true, help: "task or run id", complete: "task" }],
  flags: {
    "body-file": {
      type: "string",
      help: "the instruction (continue, or what to change), from a file or - for stdin; none for a hold on task:<id> once that task landed: Flowryn tells the worker to merge main",
      fileFor: "body",
    },
    "lift-cap": { type: "string", help: "on a task held at its cost cap: lift the cap for this task for good, with the reason it may spend more", placeholder: "reason" },
  },
  kind: "mutation",
  roles: ["leader", "human"],
  scope: { kind: "ref", arg: "target" },
  apply(ctx, args) {
    const run = runOf(ctx.db, stringArg(args, "target")!);
    const body = stringArg(args, "body") ?? "";
    const lift = stringArg(args, "lift-cap");
    if (lift !== undefined) liftCap(ctx.db, run, lift, ctx.caller.role, ctx.now());
    const merged = body.trim().length === 0 ? releaseToMergeLanded(ctx.db, run, ctx.caller.role, ctx.now()) : null;
    const released = merged ?? releaseRun(ctx.db, run, body, ctx.caller.role, ctx.now());
    return { data: { task: run.task_id, run: run.id, released: true, steer: released.steer ?? "-", ...(merged ? { merge_main: merged.via } : {}), ...(lift !== undefined ? { cap: "lifted" } : {}) }, hints: [`flowryn show ${run.task_id}`] };
  },
  async settle(ctx, result) {
    if (result.data.steer !== "-") ctx.fleet.bus.notify(String(result.data.run));
    ctx.sched.kick();
    return result;
  },
};

export const HOLD_VERBS: VerbSpec[] = [hold, release];
