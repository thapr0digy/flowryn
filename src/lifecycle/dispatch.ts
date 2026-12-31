import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { hashToken, mintToken } from "../api/auth.ts";
import { FlowrynError } from "../api/errors.ts";
import { boolArg, stringArg, type HandlerCtx, type HandlerResult, type VerbSpec } from "../api/verbs.ts";
import { decisionsConfig } from "../attention/decisions-policy.ts";
import { findOpenItem, openItem } from "../attention/items.ts";
import { resolveTool, type FlowrynConfig } from "../config/config.ts";
import { resolveAccount, type Account } from "../config/accounts.ts";
import { herdrConfig, plannedWorktree, workersConfig, type TerminalBackend } from "../config/workers.ts";
import { accountSignIn } from "../harness/sign-in.ts";
import { alertHerdrIfDue, noteHerdrNeeded, noteHerdrUp } from "../reconcile/herdr-health.ts";
import { freezeWorkflow, phaseKind, projectReviewModel, projectRiskyPaths, workflowFor, type WorkflowDef } from "../config/workflows.ts";
import { checkPins, EFFORT_CHOICES, NO_PINS, overPins, pinsOf, resolveModelChoice, type ModelPins } from "../config/model-choice.ts";
import { tx, type Db } from "../db/db.ts";
import { appendEvent, type EventSource } from "../db/events.ts";
import { HARNESS_IDS, type HarnessId } from "../harness/types.ts";
import { recordIntent } from "../journal/journal.ts";
import { readSnapshot } from "../journal/snapshot.ts";
import type { BacklogTask } from "../journal/tasks-axi.ts";
import { durationLabel } from "../util/age.ts";
import type { TerminalRuntime } from "../runtime/terminal.ts";
import { hostOf, newTerminal, type HostKey } from "../runtime/terminal-backend.ts";
import { sanitizeBlock, sanitizeLine } from "../util/sanitize.ts";
import { ulid } from "../util/ulid.ts";
import { reserveDecision } from "./decisions.ts";
import { MAX_BACKLOG_BODY, mintTaskId } from "./ids.ts";
import { autoChecksOn, autoWaitLine, gateHarness, harnessRefusal, unverifiedVersion, waitsOnAutoCheck } from "./harness-gate.ts";
import { checkPhaseAccounts, getPlan, hasLanded, parsePlan, phaseOfTask, phasesOf, planNodes, planWaves, recordPlan, takenIds, unguardedHint, waitingOn, type PhaseRow, type PlanNode, type PlanRow } from "./plans.ts";
import { inStackedPlan, phaseReadiness, type StackBase } from "./stacks.ts";
import { DELIVERY_MODES, followProjectMode, requireActiveProject, type ProjectRow } from "./projects.ts";
import { queuedTaskOf } from "./queued.ts";
import { modelView, openRunForTask, taskTitle } from "./runs.ts";
import { dropRecord, isDropped } from "./drop.ts";
import { projectRepo } from "./delivery.ts";
import { blockerLabel, openWatch, parseAfter, setWaiter, watchLabel, watchOfTask, type AfterEvent } from "./watches.ts";
import { isForgeNotFound } from "../forge/types.ts";
import { dismissEarlierRunsQuestions } from "./gate-questions.ts";
import { applyAsk, prepareAsk, withAskState, type AskPlan } from "../ask/dispatch.ts";
import { briefsConfig } from "../config/briefs.ts";
import { briefKindFor, docProblems } from "./brief.ts";
import { MAIN_FIX_EVENT } from "../leader/corrections.ts";

/** Re-exported for existing importers (e.g. divergences.ts); the constant now lives in ids.ts to avoid a cycle with queued.ts. */
export { MAX_BACKLOG_BODY };

export const TASK_KINDS = ["ship", "scout"] as const;
export type TaskKind = (typeof TASK_KINDS)[number];

/** What `dispatch --kind` takes: a task kind, or an ask (src/ask/: one read-only question, no task). */
export const DISPATCH_KINDS = [...TASK_KINDS, "ask"] as const;

/** What a task may wait for: a ship lands; a decision lands once answered (its task is done). */
export const BLOCKER_KINDS = ["ship", "decision"] as const;

const MAX_TITLE = 120;
const MAX_BODY = 64_000;
const TRAILING_TAG = /\((?:kind|repo|priority|since|done|merged|hold|hold-kind|hold-until|blocked-by|pr|report): [^)]*\)\s*$/i;

/** The first line of the body, as a backlog title tasks-axi accepts. */
export function taskTitleFrom(explicit: string | undefined, body: string): string {
  const source = explicit ?? body.split("\n").find((line) => line.trim().length > 0) ?? "";
  let title = source.replace(/^#+\s*/, "").replace(/\s+/g, " ").trim();
  while (TRAILING_TAG.test(title)) title = title.replace(TRAILING_TAG, "").trim();
  if (title.length > MAX_TITLE) title = `${title.slice(0, MAX_TITLE - 1).trimEnd()}…`;
  if (title.length === 0) throw new FlowrynError("bad_args", "the task needs a title", "pass --title or start the body with a line of text");
  return title;
}

// --- starting a run -------------------------------------------------------------------------

/** What a start needs from the running daemon: the runtime, the harness version and git. */
export interface StartDeps {
  db: Db;
  config(): FlowrynConfig;
  /** The host a project's next terminal opens on, or a run's (src/runtime/terminal-backend.ts TerminalHosts.lookup). */
  runtime(at: HostKey): TerminalRuntime | null;
  harnessVersion(harness: HarnessId, binary: string): Promise<string | null>;
  /** `git -C <cwd> <args>`: stdout trimmed, or null on failure. */
  git(cwd: string, args: string[]): Promise<string | null>;
  /** Null when the account's login is signed in, else why not; default: ask the harness (src/harness/sign-in.ts). The scheduler asks it at each launch grant. */
  signIn?(account: Account): Promise<string | null>;
  now(): number;
}

/** The sign-in check against the harness binary Flowryn resolved. */
export async function signInOf(config: FlowrynConfig, account: Account): Promise<string | null> {
  if (!account.declared) return null;
  const binary = resolveTool(config, account.harness);
  if (!binary) return `${account.harness} is not installed or not in [tools]`;
  return accountSignIn(account, binary);
}

export function startDepsOf(ctx: HandlerCtx): StartDeps {
  return {
    db: ctx.db,
    config: ctx.config,
    runtime: (at) => ctx.fleet.runtime(at),
    harnessVersion: (harness, binary) => ctx.fleet.harnessVersion(harness, binary),
    git: async (cwd, args) => {
      const result = await ctx.runTool("git", ["-C", cwd, ...args]);
      return result.exitCode === 0 ? result.stdout.trim() : null;
    },
    signIn: (account) => signInOf(ctx.config(), account),
    now: ctx.now,
  };
}

/**
 * Design section 14, primary checkout tangle: refuse, and say so once, with
 * one event and a P1, until the item is resolved; the scheduler's retries of
 * a ready phase add nothing. Change nothing.
 */
function recordTangle(deps: StartDeps, project: ProjectRow, branch: string | null): void {
  const { db } = deps;
  tx(db, () => {
    const key = `project:${project.id}`;
    if (findOpenItem(db, "checkout_tangle", key)) return;
    const event = appendEvent(db, { source: "cli", kind: "dispatch.refused", payload: { project: project.id, reason: "primary_checkout_tangle", branch } });
    openItem(db, {
      kind: "checkout_tangle",
      eventSeq: event.seq,
      taskId: key,
      line: `Project ${project.id}: its primary checkout ${project.path} is on ${branch ?? "a detached HEAD"}, not ${project.default_branch}; dispatch refused until it is back`,
      now: deps.now(),
    });
  });
}

/**
 * The project's terminal host is unreachable, so nothing can start there (design section 16): the refusal,
 * with that host's episode noted as holding work up, and its P1 if it is due.
 */
function herdrRefusal(deps: StartDeps, host: TerminalBackend, message: string, detail: string): FlowrynError {
  tx(deps.db, () => {
    noteHerdrNeeded(deps.db, host, detail, "cli", deps.now());
    alertHerdrIfDue(deps.db, host, herdrConfig(deps.config()).unreachable_alert_ms, deps.now());
  });
  return new FlowrynError("herdr_unavailable", message, "flowryn doctor");
}

/**
 * Can a worker start on this project now? Herdr reachable, the account's
 * harness installed with a passing contract for its version, and the primary
 * checkout on its default branch (the base the worktree branches from). The
 * account was resolved for this project, so its scope already matched. Its
 * sign-in is checked at each launch grant instead (the scheduler): a
 * signed-out account's runs wait, with a P1 saying how to sign it in. A
 * task with its own base branch (`dispatch --base`) starts from origin's tip
 * of that branch, fetched now.
 */
export async function checkStart(deps: StartDeps, project: ProjectRow, account: Account, baseBranch: string | null = null): Promise<{ version: string; base: string; baseBranch: string | null }> {
  const harness = account.harness;
  const runtime = deps.runtime(newTerminal(project.id));
  const host = hostOf(runtime);
  if (!runtime) throw herdrRefusal(deps, host, "Herdr is not configured or its socket was not found, so no worker can start", "no Herdr socket");
  try {
    await runtime.ping();
  } catch (error) {
    const name = host === "hc" ? "herdr-core (hc)" : "Herdr";
    throw herdrRefusal(deps, host, `${name} is not reachable (${(error as Error).message}), so no worker can start on project ${project.id}`, (error as Error).message);
  }
  tx(deps.db, () => noteHerdrUp(deps.db, host, "cli", deps.now()));
  // The installed version, checked at every dispatch (sections 5 and 16). An untested one refuses and opens its P1, unless
  // the daemon checks it itself (relaxed): then the run is created and waits on the scheduler's grant, which gates it again.
  const check = await gateHarness(deps.db, deps.config(), harness, deps.harnessVersion, "cli", "dispatch", deps.now);
  if (check.state !== "verified" && !waitsOnAutoCheck(deps.db, deps.config(), check)) throw harnessRefusal(check, deps.db, deps.config());
  const version = check.version;
  const branch = await deps.git(project.path, ["branch", "--show-current"]);
  if (branch !== project.default_branch) {
    recordTangle(deps, project, branch || null);
    throw new FlowrynError("primary_checkout_tangle", `${project.path} is on ${branch || "a detached HEAD"}, not ${project.default_branch}`, `check out ${project.default_branch} there first`);
  }
  if (baseBranch) return { version, base: await remoteBaseTip(deps, project, baseBranch), baseBranch };
  const base =
    (await deps.git(project.path, ["rev-parse", "--verify", `refs/heads/${project.default_branch}^{commit}`])) ??
    (await deps.git(project.path, ["rev-parse", "--verify", `refs/remotes/origin/${project.default_branch}^{commit}`]));
  if (!base) throw new FlowrynError("invalid_project", `cannot resolve ${project.default_branch} in ${project.path}`);
  return { version, base, baseBranch: null };
}

/** origin's tip of a task's base branch, fetched now: the task must start from what its PR will target. */
async function remoteBaseTip(deps: StartDeps, project: ProjectRow, branch: string): Promise<string> {
  const fetched = await deps.git(project.path, ["fetch", "--quiet", "origin", `+refs/heads/${branch}:refs/remotes/origin/${branch}`]);
  const tip = await deps.git(project.path, ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${branch}^{commit}`]);
  if (fetched === null || !tip) throw new FlowrynError("bad_args", `cannot fetch ${branch} from origin in ${project.path}`, "push the base branch first, or check the name");
  return tip;
}

/**
 * `dispatch --base <branch>`: the branch a new task starts from and its PR
 * targets instead of the project's default. Only a ship or scout that ends in
 * a PR takes one: a local-only delivery lands by merging into local default,
 * and a scout opens no PR. Null when not given.
 */
async function baseFlag(deps: StartDeps, args: Record<string, unknown>, project: ProjectRow, kind: string, mode: ProjectRow["delivery_mode"]): Promise<string | null> {
  const base = stringArg(args as never, "base")?.trim();
  if (base === undefined) return null;
  if (kind !== "ship") throw new FlowrynError("bad_args", "--base is for a ship: a scout opens no PR");
  if (mode === "local-only") throw new FlowrynError("bad_args", `${project.id} ships local-only, which lands by merging into local ${project.default_branch}; --base needs a delivery that opens a PR`);
  if (base === project.default_branch) return null;
  if (base.length === 0 || base.startsWith("-") || (await deps.git(project.path, ["check-ref-format", "--branch", base])) === null) {
    throw new FlowrynError("bad_args", `--base ${base} is not a valid branch name`);
  }
  return base;
}

/**
 * A stacked phase starts from exactly what the task beneath it delivered: a
 * branch that moved since (pushed, not yet delivered) waits for its delivery.
 */
export function checkStackHead(stack: StackBase, tip: string): void {
  if (tip !== stack.head) throw new FlowrynError("not_ready", `${stack.branch} is at ${tip.slice(0, 8)} on origin, not ${stack.task}'s delivered head ${stack.head.slice(0, 8)}`, `wait for ${stack.task} to deliver again`);
}

/** The base a Queued task was filed with (`dispatch --blocked-by … --base`); null: the default. */
export function storedBase(db: Db, taskId: string): string | null {
  return (db.query("SELECT base_branch FROM task_policy WHERE task_id = ?1").get(taskId) as { base_branch: string | null } | null)?.base_branch ?? null;
}

export interface NewRun {
  taskId: string;
  title: string;
  body: string;
  project: ProjectRow;
  kind: TaskKind;
  account: Account;
  /** The task's own model and effort (dispatch --model/--effort, a phase's lines), checked against the account. */
  pins?: ModelPins;
  version: string;
  base: string;
  /** The task's own base branch (`dispatch --base`); null or absent: the project's default. */
  baseBranch?: string | null;
  /** A stacked phase: the task whose branch is its base until that task lands (src/lifecycle/stacks.ts). */
  stackedOn?: string | null;
  workflow: WorkflowDef;
  sensitive: boolean;
  /** An existing Queued task (a plan phase): started in the backlog, not added. */
  existing: boolean;
  /** The stage the run starts at (default: the workflow's first); a review carried on by a new run starts at its gated stage. */
  stage?: string;
  by: string;
  /** cutover C3: a per-task delivery mode override, carried into the dispatch event's audit trail. */
  override: ModeOverride | null;
  now: number;
}

/**
 * One transaction's worth of a new run (the caller holds it): the task
 * policy, the run in `launching` waiting for its first grant (the scheduler
 * grants a worker slot and the first stage's pools, then launches), the
 * tasks-axi intent and the event. The workflow is frozen into the event, so
 * a later config edit never reshapes a running run.
 */
export function createRun(db: Db, config: FlowrynConfig, r: NewRun): string {
  const runId = `r${ulid(r.now)}`;
  const workers = workersConfig(config);
  const worktree = plannedWorktree(workers, r.project.id, r.taskId);
  if (existsSync(worktree)) throw new FlowrynError("already_exists", `${worktree} already exists`);
  // An earlier run of the task still holding its pool worktree (not cleaned up) keeps it, as the planned path above does for git.
  const held = db.query("SELECT worktree_path FROM runs WHERE task_id = ?1 AND worktree_lease IS NOT NULL").all(r.taskId) as { worktree_path: string }[];
  const kept = held.find((h) => existsSync(h.worktree_path));
  if (kept) throw new FlowrynError("already_exists", `${kept.worktree_path} already exists`);
  if (openRunForTask(db, r.taskId)) throw new FlowrynError("already_exists", `${r.taskId} already has a run`);
  if (isDropped(db, r.taskId)) throw new FlowrynError("not_found", `${r.taskId} was dropped`, `flowryn show ${r.taskId}`);
  const { harness } = r.account;
  const pins = r.pins ?? NO_PINS;
  // Frozen with the run, like its stages: the project's review model and risky paths as they are now.
  const workflow = freezeWorkflow(r.workflow, projectReviewModel(config, r.project.id), projectRiskyPaths(config, r.project.id));
  const first = r.stage === undefined ? workflow.stages[0]! : workflow.stages.find((s) => s.id === r.stage);
  if (!first) throw new FlowrynError("bad_args", `workflow ${workflow.id} has no stage ${r.stage}`);
  const choice = resolveModelChoice(config, { pins, workflow, account: r.account, stage: first });
  db.query(
    `INSERT INTO task_policy (task_id, project_id, kind, delivery_mode, yolo, sensitive, workflow, auto, created_at, base_branch)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 0, ?8, ?9)
     ON CONFLICT(task_id) DO UPDATE SET workflow = excluded.workflow, sensitive = MAX(sensitive, excluded.sensitive)`,
  ).run(r.taskId, r.project.id, r.kind, r.project.delivery_mode, r.project.yolo, r.sensitive ? 1 : 0, r.workflow.id, r.now, r.baseBranch ?? null);
  const source: EventSource = r.by === "scheduler" ? "daemon" : "cli";
  // A task filed under an earlier project mode (a plan phase, a queued task) starts under the mode as it is now.
  followProjectMode(db, { taskId: r.taskId }, "start", r.now, source);
  // The run token is minted at launch and kept in the run's private directory; this hash is a placeholder no token matches.
  db.query(
    `INSERT INTO runs (id, task_id, harness, harness_version, model, effort, state, liveness, workflow, stage,
       agent_session, worktree_path, branch, base_sha, token_hash, started_at, updated_at,
       stage_state, waiting_since, pending_launch, account, model_pin, effort_pin, base_branch, stacked_on)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'launching', 'starting', ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?14, 'waiting', ?14, 'fresh', ?15, ?16, ?17, ?18, ?19)`,
  ).run(runId, r.taskId, harness, r.version, choice.model, choice.effort, r.workflow.id, first.id, randomUUID(), worktree, `${workers.branch_prefix}${r.taskId}`, r.base, hashToken(mintToken("run")), r.now, r.account.id, pins.model, pins.effort, r.baseBranch ?? null, r.stackedOn ?? null);
  dismissEarlierRunsQuestions(db, r.taskId, runId, r.now, source);
  const intent = r.existing
    ? recordIntent(db, { file: "backlog", verb: "start", taskId: r.taskId, positional: [r.taskId], now: r.now })
    : recordIntent(db, { file: "backlog", verb: "add", taskId: r.taskId, positional: [r.taskId, r.title], flags: { kind: r.kind, repo: r.project.id, body: r.body.slice(0, MAX_BACKLOG_BODY), start: true }, now: r.now });
  appendEvent(db, {
    source,
    kind: "run.dispatched",
    runId,
    taskId: r.taskId,
    payload: {
      project: r.project.id,
      kind: r.kind,
      harness,
      account: r.account.id,
      scope: r.account.scope,
      ...choice,
      version: r.version,
      title: r.title,
      body: r.body,
      base: r.base,
      ...(r.baseBranch ? { base_branch: r.baseBranch } : {}),
      ...(r.stackedOn ? { stacked_on: r.stackedOn } : {}),
      worktree,
      intent: intent.id,
      by: r.by,
      workflow_def: workflow,
      ...(r.stage !== undefined ? { stage: first.id } : {}),
      ...(r.override ? { mode: r.override.mode, mode_reason: r.override.reason } : {}),
    },
    ts: r.now,
  });
  return runId;
}

// --- dispatch -------------------------------------------------------------------------------

/** A per-task delivery mode override (cutover C3): with a reason, kept in `task_policy.mode_reason`. */
export interface ModeOverride {
  mode: ProjectRow["delivery_mode"];
  reason: string;
}

type DispatchPlan = AskPlan | TaskDispatchPlan;

type TaskDispatchPlan = { pins: ModelPins } & (
  | { mode: "now"; project: ProjectRow; account: Account; version: string; base: string; baseBranch: string | null; override: ModeOverride | null }
  | { mode: "task"; project: ProjectRow; account: Account; version: string; base: string; baseBranch: string | null; taskId: string; stackedOn: string | null; override: ModeOverride | null }
  | { mode: "queued"; project: ProjectRow; account: Account; version: string; base: string; baseBranch: string | null; taskId: string; kind: TaskKind; title: string; body: string; override: ModeOverride | null }
  | { mode: "queue"; project: ProjectRow; account: Account; blockedBy: string[]; events: AfterEvent[]; prHint: string | null; baseBranch: string | null; override: ModeOverride | null }
);

/** --model and --effort, checked against the account the task starts on. */
export function pinsFor(args: Record<string, unknown>, account: Account, stored: ModelPins = NO_PINS, where = "dispatch"): ModelPins {
  const pins = overPins(pinsOf(args.model, args.effort), stored);
  checkPins(pins, account, where);
  return pins;
}

/** --harness when given: claude or pi. */
export function harnessFlag(args: Record<string, unknown>): HarnessId | null {
  const harness = stringArg(args as never, "harness");
  if (harness === undefined) return null;
  if (!(HARNESS_IDS as readonly string[]).includes(harness)) throw new FlowrynError("bad_args", "--harness must be claude or pi");
  return harness as HarnessId;
}

/**
 * The account a start uses (src/config/accounts.ts): --account, else what
 * the task stored (a plan phase's account: and harness: lines; --harness
 * replaces a stored account), else the project's account and its scope's
 * default. An account outside the project's scope refuses.
 */
export function accountFor(config: FlowrynConfig, project: ProjectRow, args: Record<string, unknown>, stored: { account?: string | null; harness?: HarnessId | null } = {}): Account {
  const harness = harnessFlag(args);
  const account = stringArg(args as never, "account") ?? (harness ? null : (stored.account ?? null));
  return resolveAccount(config, project, { account, harness: harness ?? stored.harness ?? null });
}

/** A per-task delivery mode (cutover C3): with a reason, never local-only on a project that pushes, and never a pushing mode on a project with no remote. */
function modeOverride(args: Record<string, unknown>, project: ProjectRow): ModeOverride | null {
  const mode = stringArg(args as never, "mode");
  if (mode === undefined) return null;
  if (!(DELIVERY_MODES as readonly string[]).includes(mode)) throw new FlowrynError("bad_args", "--mode must be no-mistakes, direct-PR or local-only");
  const reason = stringArg(args as never, "mode-reason")?.trim();
  if (!reason) throw new FlowrynError("bad_args", "--mode needs --mode-reason <why>");
  if (mode === "local-only" && project.delivery_mode !== "local-only") throw new FlowrynError("delivery_refused", `${project.id} ships through ${project.delivery_mode}; a task cannot switch it to local-only`);
  if (mode !== "local-only" && project.repo_url === "") throw new FlowrynError("delivery_refused", `${project.id} has no remote, so a task cannot ship it through ${mode}`);
  return { mode: mode as ProjectRow["delivery_mode"], reason };
}

/** Applies a per-task mode override (cutover C3) to the task's policy row, once it exists. */
export function applyModeOverride(db: Db, taskId: string, override: ModeOverride | null): void {
  if (!override) return;
  db.query("UPDATE task_policy SET delivery_mode = ?2, mode_reason = ?3 WHERE task_id = ?1").run(taskId, override.mode, override.reason);
}

/** A blocker's task kind: a plan phase is a ship; null when there is no such task. */
function blockerKind(db: Db, id: string): string | null {
  const policy = db.query("SELECT kind FROM task_policy WHERE task_id = ?1").get(id) as { kind: string } | null;
  if (policy) return policy.kind;
  if (db.query("SELECT 1 FROM plan_phases WHERE task_id = ?1").get(id)) return "ship";
  // A decision task has no task_policy row (cutover C1); the decisions table itself names it, so a
  // just-added decision task can be a blocker at once, before the backlog snapshot has caught up.
  // run_id IS NULL: a run-scoped q<N> names a run's own task, which always has a task_policy row
  // caught by the check above, so this branch is standalone (k<N>) decisions only.
  if (db.query("SELECT 1 FROM decisions WHERE task_id = ?1 AND run_id IS NULL").get(id)) return "decision";
  // A watch's task (src/lifecycle/watches.ts) has no task_policy row either; it lands when its event fires.
  if (watchOfTask(db, id)) return "watch";
  const task = (readSnapshot(db, "backlog")?.tasks ?? []).find((t) => t.id === id);
  return task ? (task.kind ?? "ship") : null;
}

/** A task that merges only with a human record waits on these decisions, so only the user may answer them. */
function reserveBlockingDecisions(db: Db, blockedBy: string[], now: number): void {
  for (const id of blockedBy) {
    const d = db.query("SELECT id, task_id, reserved_reason FROM decisions WHERE task_id = ?1 AND run_id IS NULL AND state = 'open'").get(id) as { id: string; task_id: string; reserved_reason: string | null } | null;
    if (d) reserveDecision(db, d, "merge", now);
  }
}

const MAX_LOOSE_REASON = 500;

/**
 * A new ship or scout carries a structured brief (src/lifecycle/brief.ts):
 * refused with every problem listed. `--loose <reason>` skips the check for
 * you at your terminal, never for a leader; the reason is kept on the
 * dispatch. `[briefs] enforce = false` turns the check off.
 */
export function checkBrief(ctx: Pick<HandlerCtx, "config" | "caller">, args: Record<string, unknown>, kind: string, field: "body" | "brief" = "body"): string | null {
  const loose = stringArg(args as never, "loose");
  if (loose !== undefined) {
    if (ctx.caller.role !== "human") throw new FlowrynError("bad_args", "--loose is yours, at your terminal: a leader always writes the full brief", "flowryn template ship");
    if (sanitizeBlock(loose).trim().length === 0) throw new FlowrynError("bad_args", "--loose needs a reason");
    if (loose.length > MAX_LOOSE_REASON) throw new FlowrynError("bad_args", `--loose's reason is over ${MAX_LOOSE_REASON} characters`);
  }
  const body = sanitizeBlock(stringArg(args as never, field) ?? "").trim();
  if (body.length > MAX_BODY) throw new FlowrynError("bad_args", `the ${field === "brief" ? "brief" : "task body"} is over ${MAX_BODY} characters`);
  const briefKind = briefKindFor(kind);
  if (loose !== undefined || !briefKind || !briefsConfig(ctx.config()).enforce) return body.length > 0 ? body : null;
  if (body.length === 0) {
    if (field === "body") return null;
    throw new FlowrynError("brief_invalid", "a plan carries the brief its phases share: --brief-file <path> (its ## sections are the ship brief's)", "flowryn template ship prints the brief's shape");
  }
  const problems = docProblems(briefKind, body);
  if (problems.length > 0) throw new FlowrynError("brief_invalid", `the ${kind} brief is incomplete: ${problems.join("; ")}`, `flowryn template ${briefKind} prints the brief's shape`);
  return body;
}

/**
 * `--sensitive` adds a human gate to a task's merge. On a yolo project the leader merges its own
 * work, so only you, at your terminal, may add that gate; a leader (or any other token) is refused.
 * A project with yolo off already needs your record on every merge, so anyone may mark it.
 */
export function checkSensitive(caller: Pick<HandlerCtx["caller"], "role">, args: Record<string, unknown>, project: Pick<ProjectRow, "yolo">): void {
  if (!boolArg(args as never, "sensitive") || project.yolo !== 1 || caller.role === "human") return;
  throw new FlowrynError("sensitive_refused", "yolo projects merge the leader's work: a leader cannot mark a task sensitive (the user can, in their terminal)", "run it again without --sensitive");
}

/** `--fixes-main`: what broke on main, in one line. */
const FIXES_MAIN_MAX = 200;

/** `--fixes-main <what broke>`, checked before anything is written; null when not given. */
function fixesMainArg(args: Record<string, unknown>): string | null {
  const raw = stringArg(args as never, "fixes-main");
  if (raw === undefined) return null;
  if (raw.length > FIXES_MAIN_MAX) throw new FlowrynError("bad_args", `--fixes-main is over ${FIXES_MAIN_MAX} characters`, "name the failing job or test that broke main");
  const broke = sanitizeLine(raw, FIXES_MAIN_MAX).trim();
  if (broke.length === 0) throw new FlowrynError("bad_args", "--fixes-main needs what broke on main", "name the failing job or test, e.g. --fixes-main \"nightly: cmd/signal -race timeout\"");
  return broke;
}

function fixesMainNotShip(): FlowrynError {
  return new FlowrynError("bad_args", "--fixes-main marks a ship: a scout or an ask fixes nothing", "drop --fixes-main, or dispatch a ship");
}

/**
 * A ship filed as a fix for a break on main is a correction (src/leader/corrections.ts,
 * mainBreaksOf): one event in the dispatch's transaction. A scout or an ask fixes nothing.
 */
function recordFixForMain(ctx: HandlerCtx, args: Record<string, unknown>, fix: { project: ProjectRow; taskId: string; runId: string | null; title: string; kind: string }, now: number): void {
  const broke = fixesMainArg(args);
  if (broke === null) return;
  if (fix.kind !== "ship") throw fixesMainNotShip();
  appendEvent(ctx.db, { source: "cli", kind: MAIN_FIX_EVENT, runId: fix.runId, taskId: fix.taskId, payload: { project: fix.project.id, task: fix.taskId, title: fix.title, broke, by: ctx.caller.role }, ts: now });
}

/** A dispatch that skipped the brief check keeps your reason, in its transaction. */
function recordLoose(ctx: HandlerCtx, args: Record<string, unknown>, taskId: string, runId: string | null, now: number): void {
  const loose = stringArg(args as never, "loose");
  if (loose === undefined) return;
  appendEvent(ctx.db, { source: "cli", kind: "brief.loose", runId, taskId, payload: { reason: sanitizeBlock(loose).trim(), by: ctx.caller.role }, ts: now });
}

async function prepareDispatch(ctx: HandlerCtx, args: Record<string, unknown>): Promise<DispatchPlan> {
  const project = requireActiveProject(ctx.db, stringArg(args as never, "project")!);
  // A started plan phase's kind is its workflow's: recordFixForMain checks that one in apply.
  if (fixesMainArg(args) !== null && ["ask", "scout"].includes(stringArg(args as never, "kind") ?? "")) throw fixesMainNotShip();
  if (stringArg(args as never, "kind") === "ask") return prepareAsk(ctx, args, project);
  if (args["max-usd"] !== undefined || boolArg(args as never, "no-promote")) throw new FlowrynError("bad_args", "--max-usd and --no-promote go with --kind ask");
  checkSensitive(ctx.caller, args, project);
  const override = modeOverride(args, project);
  const taskId = stringArg(args as never, "task");
  if (taskId) {
    if (args.after !== undefined || args["blocked-by"] !== undefined || boolArg(args as never, "auto")) throw new FlowrynError("bad_args", "--task starts a task that is already filed: --after, --blocked-by and --auto go with a new task");
    if (stringArg(args as never, "base") !== undefined) throw new FlowrynError("bad_args", "--base is set when a task is filed; a Queued task starts on the base it was filed with");
    if (isDropped(ctx.db, taskId)) throw new FlowrynError("not_found", `${taskId} was dropped`, `flowryn show ${taskId}`);
    // A queued task that is not a plan phase (cutover C3: imported work): its blockers must have landed.
    const queued = queuedTaskOf(ctx.db, taskId);
    if (queued) {
      if (queued.project_id !== project.id) throw new FlowrynError("not_found", `${taskId} belongs to project ${queued.project_id}`);
      const waiting = waitingOn(ctx.db, taskId, readSnapshot(ctx.db, "backlog")?.tasks ?? null, []);
      if (waiting.length > 0) throw new FlowrynError("blockers_not_landed", `${taskId} waits for ${waiting.join(", ")} to land`);
      const account = accountFor(ctx.config(), project, args);
      return { mode: "queued", project, account, pins: pinsFor(args, account), taskId, kind: queued.kind, title: queued.title, body: queued.body, override, ...(await checkStart(startDepsOf(ctx), project, account, storedBase(ctx.db, taskId))) };
    }
    // Start a Queued task yourself (a plan phase, or a dispatch that waited): its blockers must have landed.
    const phase = phaseOfTask(ctx.db, taskId);
    if (!phase || phase.project_id !== project.id) throw new FlowrynError("not_found", `${taskId} is not a queued task of project ${project.id}`, "flowryn show <plan id>");
    if (phase.plan_state !== "approved") throw new FlowrynError("not_ready", `${taskId} belongs to plan ${phase.plan_id}, which is ${phase.plan_state}`);
    if (openRunForTask(ctx.db, taskId)) throw new FlowrynError("already_exists", `${taskId} already has a run`, `flowryn show ${taskId}`);
    const ready = phaseReadiness(ctx.db, taskId, readSnapshot(ctx.db, "backlog")?.tasks ?? null, JSON.parse(phase.blocked_by) as string[]);
    if (!ready.ready) {
      if (ready.held) throw new FlowrynError("task_held", `${taskId} waits: its blocker ${ready.held} is held by the leader`, `flowryn release ${ready.held} --body-file -`);
      const hint = ready.overlap ? `its touches overlap ${ready.waiting[0]}'s (${ready.why}); it starts once ${ready.waiting[0]} lands` : ready.why ? `it stacks on ${ready.waiting[0]} once that can be stacked on: ${ready.why}` : inStackedPlan(ctx.db, taskId) ? "a stacked phase starts once all its blockers but one have landed and that one has delivered its PR" : "a phase starts only after its blockers have landed, never on an open PR";
      throw new FlowrynError("blockers_not_landed", `${taskId} waits for ${ready.waiting.join(", ")} to land`, hint);
    }
    const account = accountFor(ctx.config(), project, args, { account: phase.account, harness: phase.harness as HarnessId | null });
    // --model and --effort win over the phase's own lines, each on its own.
    const pins = pinsFor(args, account, { model: phase.model, effort: phase.effort });
    if (!ready.stack) return { mode: "task", project, account, pins, taskId, stackedOn: null, override, ...(await checkStart(startDepsOf(ctx), project, account, storedBase(ctx.db, taskId))) };
    const start = await checkStart(startDepsOf(ctx), project, account, ready.stack.branch);
    checkStackHead(ready.stack, start.base);
    return { mode: "task", project, account, pins, taskId, stackedOn: ready.stack.task, override, ...start };
  }
  const kind = stringArg(args as never, "kind");
  if (!kind || !(TASK_KINDS as readonly string[]).includes(kind)) throw new FlowrynError("bad_args", "--kind must be ship, scout or ask");
  checkBrief(ctx, args, kind);
  const account = accountFor(ctx.config(), project, args);
  const pins = pinsFor(args, account);
  const baseBranch = await baseFlag(startDepsOf(ctx), args, project, kind, override?.mode ?? project.delivery_mode);
  const after = parseAfter((args.after as string[] | undefined) ?? []);
  const blockedBy = [...new Set([...((args["blocked-by"] as string[] | undefined) ?? []), ...after.tasks])];
  if (blockedBy.length > 0 || after.events.length > 0) {
    if (kind !== "ship") throw new FlowrynError("bad_args", "a task that waits for others is a ship");
    const kinds = new Map(blockedBy.map((id) => [id, blockerKind(ctx.db, id)]));
    const unknown = blockedBy.filter((id) => kinds.get(id) === null);
    if (unknown.length > 0) throw new FlowrynError("not_found", `no task ${unknown.join(", ")}`, "flowryn fleet");
    const unshipped = blockedBy.filter((id) => !(BLOCKER_KINDS as readonly string[]).includes(kinds.get(id) ?? ""));
    if (unshipped.length > 0) {
      const scout = unshipped.find((id) => kinds.get(id) === "scout");
      const watch = unshipped.some((id) => kinds.get(id) === "watch");
      throw new FlowrynError("bad_args", `${unshipped.map((id) => `${id} is a ${kinds.get(id)}`).join(", ")}: only a ship or a decision lands, so a task can wait only for those`, scout ? `wait for its report instead: --after report:${scout}` : watch ? "wait for the event itself: --after pr:<number> or --after report:<scout task>" : "wait for the report yourself, then dispatch");
    }
    const prHint = await checkAfterEvents(ctx, project, after.events);
    return { mode: "queue", project, account, pins, blockedBy, events: after.events, prHint, baseBranch, override };
  }
  if (boolArg(args as never, "auto")) throw new FlowrynError("bad_args", "--auto goes with --blocked-by or --after: a task that starts by itself once its blockers land");
  return { mode: "now", project, account, pins, override, ...(await checkStart(startDepsOf(ctx), project, account, baseBranch)) };
}

/**
 * Refuse an --after event that cannot happen: a scout task not of this
 * project, or a PR GitHub does not know or closed unmerged. A merged PR is
 * accepted (its watch fires on the next pass). GitHub out of reach is not a
 * refusal: the watcher reads the PR later; the hint says so.
 */
async function checkAfterEvents(ctx: HandlerCtx, project: ProjectRow, events: AfterEvent[]): Promise<string | null> {
  let hint: string | null = null;
  for (const event of events) {
    if (event.kind === "report") {
      if (isDropped(ctx.db, event.task)) throw new FlowrynError("not_found", `${event.task} was dropped`, `flowryn show ${event.task}`);
      const policy = ctx.db.query("SELECT kind, project_id FROM task_policy WHERE task_id = ?1").get(event.task) as { kind: string; project_id: string } | null;
      if (!policy) throw new FlowrynError("not_found", `no task ${event.task}`, "flowryn fleet");
      if (policy.kind !== "scout") throw new FlowrynError("bad_args", `${event.task} is a ${policy.kind}, not a scout: only a scout reports`, `wait for it to land instead: --after task:${event.task}`);
      if (policy.project_id !== project.id) throw new FlowrynError("bad_args", `${event.task} belongs to project ${policy.project_id}, not ${project.id}`);
      continue;
    }
    const webUrl = ctx.delivery.github().web_url;
    const repo = projectRepo(project, webUrl);
    if (!repo) throw new FlowrynError("bad_args", `project ${project.id} has no GitHub remote, so it has no PR ${event.number}`);
    try {
      const pr = await ctx.delivery.forge().pull({ ...repo, number: event.number });
      if (pr.state === "closed") throw new FlowrynError("bad_args", `PR #${event.number} in ${repo.owner}/${repo.repo} was closed without merging`, pr.url);
    } catch (error) {
      if (error instanceof FlowrynError) throw error;
      if (isForgeNotFound(error)) throw new FlowrynError("not_found", `no PR #${event.number} in ${repo.owner}/${repo.repo}`);
      hint = `GitHub did not answer (${(error as Error).message}); the PR is checked once it does`;
    }
  }
  return hint;
}

/**
 * `flowryn dispatch <project> --kind ship|scout|ask --body-file -` (design section
 * 12): start a worker on a new task. The run waits for its first capacity
 * grant (a worker slot and its first stage's pools), then launches.
 * `--blocked-by <task>` files it Queued instead, starting by itself once
 * those tasks land when `--auto` is given (section 11: ad hoc tasks stay
 * manual unless you pass --auto); `--task <id>` starts such a Queued task yourself.
 * `--after <event>` files it Queued until each event happens and implies
 * --auto: task:<id> is a blocker like --blocked-by; pr:<n> and report:<task>
 * are watches (src/lifecycle/watches.ts). `--kind ask` queues a question
 * instead (src/ask/dispatch.ts): no task, no worktree, an answer item.
 */
export const dispatchVerb: VerbSpec = {
  name: "dispatch",
  summary: "Start a worker on a task: a ship (ends in a PR) or a scout (ends in a report), or ask a read-only question (an answer); --task starts a Queued one",
  positionals: [{ name: "project", required: true, help: "project id", complete: "project" }],
  flags: {
    kind: { type: "string", help: "ship, scout or ask", placeholder: "kind", values: DISPATCH_KINDS },
    "body-file": { type: "string", help: "the task, from a file or - for stdin", fileFor: "body" },
    title: { type: "string", help: "backlog title (default: the body's first line)", placeholder: "text" },
    harness: { type: "string", help: "claude or pi (default: the project's)", placeholder: "harness", values: HARNESS_IDS },
    account: { type: "string", help: "the account to run on, from [accounts] (default: the project's, else its scope's); never one outside the project's scope", placeholder: "id", complete: "account" },
    model: { type: "string", help: "the worker's model (default: the workflow's, else the account's, else the harness's); a Pi account takes <provider>/<id>", placeholder: "model" },
    effort: { type: "string", help: "the worker's effort: claude low|medium|high|xhigh|max, pi off|minimal|low|medium|high|xhigh|max (default: the workflow's, else the account's, else the harness's)", placeholder: "level", values: EFFORT_CHOICES },
    sensitive: { type: "boolean", help: "security-relevant: merges need a human record even under yolo (on a yolo project, yours at your terminal only)" },
    workflow: { type: "string", help: "the workflow: feature, feature-ui (with review and visual QA), auto (no design gate), fix, deep-scout (a scout on Opus: threat models, security reviews, hunts), or one from [workflows] (default: the project's; scouts: scout, on Sonnet)", placeholder: "id", complete: "workflow" },
    "blocked-by": { type: "list", help: "file it Queued until these tasks land (repeatable)", placeholder: "task", complete: "task" },
    after: { type: "list", help: "file it Queued until this happens, then start it by itself: task:<id> lands, pr:<number> merges, or report:<scout task> lands (repeatable)", placeholder: "event" },
    auto: { type: "boolean", help: "with --blocked-by: start by itself once its blockers land (--after implies it)" },
    task: { type: "string", help: "start this Queued task (a plan phase) now; its blockers must have landed", placeholder: "id", complete: "task" },
    mode: { type: "string", help: "this task's delivery mode, overriding the project's: no-mistakes, direct-PR or local-only", placeholder: "mode", values: DELIVERY_MODES },
    "mode-reason": { type: "string", help: "with --mode: why (kept on the task)", placeholder: "text" },
    base: { type: "string", help: "a ship's base branch on origin: it starts from it and its PR targets it (default: the project's default branch); not on local-only", placeholder: "branch" },
    "max-usd": { type: "string", help: "an ask's spend cap in dollars (default: [ask] max_usd)", placeholder: "dollars" },
    "no-promote": { type: "boolean", help: "an ask that needs to write answers so instead of becoming a scout" },
    loose: { type: "string", help: "yours at your terminal only: skip the structured brief check, with the reason (kept on the task)", placeholder: "reason" },
    "fixes-main": { type: "string", help: "this ship fixes a break on the project's main: what broke (the failing job or test); counted as a correction, so a repeat files the corrections scout", placeholder: "what broke" },
  },
  kind: "mutation",
  roles: ["leader", "human"],
  scope: { kind: "project", arg: "project" },
  prepare: (ctx, args) => prepareDispatch(ctx, args),
  apply(ctx, args, prepared) {
    const plan = prepared as DispatchPlan;
    if (plan.mode === "ask") return applyAsk(ctx, args, plan);
    const now = ctx.now();
    const config = ctx.config();
    if (plan.mode === "task") {
      const phase = phaseOfTask(ctx.db, plan.taskId)!;
      const kind = phaseKind(phase.workflow);
      const workflow = workflowFor(config, stringArg(args, "workflow") ?? phase.workflow, kind);
      const runId = createRun(ctx.db, config, { taskId: plan.taskId, title: phase.title, body: phase.body, project: plan.project, kind, account: plan.account, pins: plan.pins, version: plan.version, base: plan.base, baseBranch: plan.baseBranch, stackedOn: plan.stackedOn, workflow, sensitive: boolArg(args, "sensitive"), existing: true, by: ctx.caller.role, override: plan.override, now });
      applyModeOverride(ctx.db, plan.taskId, plan.override);
      recordFixForMain(ctx, args, { project: plan.project, taskId: plan.taskId, runId, title: phase.title, kind }, now);
      return { data: { task: plan.taskId, run: runId, harness: `${plan.account.harness} ${plan.version}`, account: plan.account.id, ...choiceOf(ctx.db, runId), workflow: workflow.id, ...(plan.stackedOn ? { stacked_on: plan.stackedOn, base: plan.baseBranch } : {}), state: "launching" }, hints: [`flowryn show ${plan.taskId}`, "flowryn fleet"] };
    }
    if (plan.mode === "queued") {
      const workflow = workflowFor(config, stringArg(args, "workflow") ?? (plan.kind === "scout" ? "scout" : plan.project.workflow), plan.kind);
      const runId = createRun(ctx.db, config, { taskId: plan.taskId, title: plan.title, body: plan.body, project: plan.project, kind: plan.kind, account: plan.account, pins: plan.pins, version: plan.version, base: plan.base, baseBranch: plan.baseBranch, workflow, sensitive: boolArg(args, "sensitive"), existing: true, by: ctx.caller.role, override: plan.override, now });
      applyModeOverride(ctx.db, plan.taskId, plan.override);
      recordFixForMain(ctx, args, { project: plan.project, taskId: plan.taskId, runId, title: plan.title, kind: plan.kind }, now);
      return { data: { task: plan.taskId, run: runId, harness: `${plan.account.harness} ${plan.version}`, account: plan.account.id, ...choiceOf(ctx.db, runId), mode: plan.override?.mode ?? plan.project.delivery_mode, workflow: workflow.id, state: "launching" }, hints: [`flowryn show ${plan.taskId}`] };
    }
    const kind = stringArg(args, "kind") as TaskKind;
    const body = sanitizeBlock(stringArg(args, "body") ?? "").trim();
    if (body.length === 0) throw new FlowrynError("bad_args", "the task needs a body", "pass --body-file - with the task on stdin");
    if (body.length > MAX_BODY) throw new FlowrynError("bad_args", `the task body is over ${MAX_BODY} characters`);
    const title = taskTitleFrom(stringArg(args, "title"), body);
    const workflow = workflowFor(config, stringArg(args, "workflow") ?? (kind === "scout" ? "scout" : plan.project.workflow), kind);
    if (plan.mode === "queue") {
      const watches = plan.events.map((event) => openWatch(ctx.db, { project: plan.project, event, now }));
      const blockedBy = [...plan.blockedBy, ...watches.map((w) => w.task_id)];
      const auto = boolArg(args, "auto") || watches.length > 0 || ((args.after as string[] | undefined) ?? []).length > 0;
      const filed = recordPlan(ctx.db, {
        project: plan.project,
        title,
        phases: [{ title, body, workflow: workflow.id, harness: plan.account.harness, account: plan.account.id, model: plan.pins.model, effort: plan.pins.effort, after: null }],
        sourceTask: null,
        gateId: null,
        workflow: workflow.id,
        harness: plan.account.harness,
        blockedBy,
        override: plan.override,
        filedBy: ctx.caller.role,
        state: "approved",
        now,
      });
      const taskId = filed.phases[0]!.task_id;
      recordLoose(ctx, args, taskId, null, now);
      recordFixForMain(ctx, args, { project: plan.project, taskId, runId: null, title, kind }, now);
      for (const watch of watches) setWaiter(ctx.db, watch, taskId, "cli", now);
      if (!auto) ctx.db.query("UPDATE task_policy SET auto = 0 WHERE task_id = ?1").run(taskId);
      if (boolArg(args, "sensitive")) ctx.db.query("UPDATE task_policy SET sensitive = 1 WHERE task_id = ?1").run(taskId);
      if (plan.baseBranch) ctx.db.query("UPDATE task_policy SET base_branch = ?2 WHERE task_id = ?1").run(taskId, plan.baseBranch);
      applyModeOverride(ctx.db, taskId, plan.override);
      if ((plan.project.yolo === 0 || boolArg(args, "sensitive")) && decisionsConfig(config).reserved_classes.includes("merge")) reserveBlockingDecisions(ctx.db, plan.blockedBy, now);
      const hints = auto && plan.project.autonomy === "plan" ? [`flowryn show ${taskId}`] : [`flowryn dispatch ${plan.project.id} --task ${taskId} (once its blockers land${auto ? `; project ${plan.project.id}'s autonomy is manual` : ""})`];
      return {
        data: {
          task: taskId,
          plan: filed.id,
          state: "queued",
          blocked_by: plan.blockedBy,
          ...(watches.length > 0 ? { waits_for: watches.map((w) => `${watchLabel(w)} (${w.task_id})`) } : {}),
          ...(plan.baseBranch ? { base: plan.baseBranch } : {}),
          auto: auto ? "on" : "off",
        },
        hints: plan.prHint ? [plan.prHint, ...hints] : hints,
      };
    }
    const taskId = mintTaskId(title, takenIds(ctx.db));
    const runId = createRun(ctx.db, config, { taskId, title, body, project: plan.project, kind, account: plan.account, pins: plan.pins, version: plan.version, base: plan.base, baseBranch: plan.baseBranch, workflow, sensitive: boolArg(args, "sensitive"), existing: false, by: ctx.caller.role, override: plan.override, now });
    applyModeOverride(ctx.db, taskId, plan.override);
    recordLoose(ctx, args, taskId, runId, now);
    recordFixForMain(ctx, args, { project: plan.project, taskId, runId, title, kind }, now);
    return {
      data: { task: taskId, run: runId, harness: `${plan.account.harness} ${plan.version}`, account: plan.account.id, ...choiceOf(ctx.db, runId), mode: plan.override?.mode ?? plan.project.delivery_mode, yolo: plan.project.yolo ? "on" : "off", ...(plan.baseBranch ? { base: plan.baseBranch } : {}), workflow: workflow.id, state: "launching" },
      hints: [`flowryn show ${taskId}`, "flowryn fleet"],
    };
  },
  async settle(ctx, result) {
    // A watch on a PR that already merged fires on the delivery watcher's next pass: look now.
    if (result.data.waits_for) ctx.delivery.watch();
    await ctx.sched.passNow();
    return withAskState(ctx, withStartState(ctx, result));
  },
};

/** The model and effort a new run will start with, and where each came from, for the reply. */
function choiceOf(db: Db, runId: string): { model: string; effort: string } {
  const run = db.query("SELECT id, model, effort FROM runs WHERE id = ?1").get(runId) as { id: string; model: string | null; effort: string | null };
  return modelView(db, run);
}

/** A waiting run's harness is the untested version flagged for the automatic check: what the reply says of it; null otherwise. */
export function harnessWaitOf(db: Db, config: FlowrynConfig, runId: string): string | null {
  if (!autoChecksOn(db, config)) return null;
  const run = db.query("SELECT harness FROM runs WHERE id = ?1").get(runId) as { harness: HarnessId } | null;
  const version = run ? unverifiedVersion(db, run.harness) : null;
  return run && version ? autoWaitLine(db, run.harness, version) : null;
}

/** After the scheduler looked: launching, waiting on the contract check for an untested harness version, or waiting for capacity (and why). */
function withStartState(ctx: HandlerCtx, result: HandlerResult): HandlerResult {
  const runId = typeof result.data.run === "string" ? result.data.run : null;
  if (!runId) return result;
  const row = ctx.db.query("SELECT stage_state, pending_launch FROM runs WHERE id = ?1").get(runId) as { stage_state: string; pending_launch: string | null } | null;
  if (!row || (row.stage_state !== "waiting" && row.pending_launch !== "fresh")) return result;
  const untested = harnessWaitOf(ctx.db, ctx.config(), runId);
  if (untested) return { ...result, data: { ...result.data, state: "waiting", waits: untested }, hints: (result.hints ?? []).slice(0, 1) };
  return { ...result, data: { ...result.data, state: "waiting for capacity" }, hints: ["flowryn capacity", ...(result.hints ?? []).slice(0, 1)] };
}

// --- plan -----------------------------------------------------------------------------------

/**
 * `flowryn plan <project> --body-file plan.md` (design section 11): file a
 * phased feature as ship tasks chained with blocked-by. Filed by the leader
 * it is approved as filed; each phase starts by itself once the phase before
 * it has landed (the project's autonomy decides: plan, or manual).
 */
export const planVerb: VerbSpec = {
  name: "plan",
  summary: "File a phased feature: one ship per ## section, each starting by itself once the one before it lands",
  positionals: [{ name: "project", required: true, help: "project id", complete: "project" }],
  flags: {
    "body-file": { type: "string", help: "the plan: an optional # title, then one ## section per phase; a phase's after: <n>|none and touches: <globs> lines let independent phases run at once", fileFor: "body" },
    title: { type: "string", help: "the plan's title (default: its # heading)", placeholder: "text" },
    workflow: { type: "string", help: "the phases' workflow (default: the project's; a phase's workflow: line wins)", placeholder: "id", complete: "workflow" },
    harness: { type: "string", help: "claude or pi (default: the project's; a phase's harness: line wins)", placeholder: "harness", values: HARNESS_IDS },
    account: { type: "string", help: "the phases' account (default: the project's, else its scope's; a phase's account: line wins)", placeholder: "id", complete: "account" },
    model: { type: "string", help: "the phases' model (a phase's model: line wins; default: the workflow's, else the account's)", placeholder: "model" },
    effort: { type: "string", help: "the phases' effort (a phase's effort: line wins; default: the workflow's, else the account's)", placeholder: "level", values: EFFORT_CHOICES },
    stack: { type: "boolean", help: "stack the plan: a phase starts on the open PR of the one task it still waits for (same as a stack: on line)" },
    "brief-file": { type: "string", help: "the ship brief every phase shares (flowryn template ship), carried into each phase's task file", fileFor: "brief" },
    loose: { type: "string", help: "yours at your terminal only: file the plan without a brief, with the reason (kept on the plan)", placeholder: "reason" },
  },
  kind: "mutation",
  roles: ["leader", "human"],
  scope: { kind: "project", arg: "project" },
  apply(ctx, args) {
    const projectId = stringArg(args, "project")!;
    const project = requireActiveProject(ctx.db, projectId);
    const parsed = parsePlan(stringArg(args, "body") ?? "");
    const brief = checkBrief(ctx, args, "ship", "brief");
    const config = ctx.config();
    const workflow = stringArg(args, "workflow") ?? project.workflow;
    const harness = accountFor(config, project, args).harness;
    const account = stringArg(args, "account") ?? null;
    const { model, effort } = pinsOf(args.model, args.effort);
    checkPhaseAccounts(config, project, parsed.phases, { account, harness, model, effort });
    for (const phase of parsed.phases) workflowFor(config, phase.workflow ?? workflow, "ship");
    workflowFor(config, workflow, "ship");
    const now = ctx.now();
    const title = stringArg(args, "title") ?? parsed.title ?? parsed.phases[0]!.title;
    const stack = parsed.stack || boolArg(args, "stack");
    const filed = recordPlan(ctx.db, { project, title, phases: parsed.phases, stack, sourceTask: null, sourceTouches: parsed.sourceTouches, gateId: null, workflow, harness, account, model, effort, filedBy: ctx.caller.role, state: "approved", now });
    const unguarded = unguardedHint(ctx.db, filed.id);
    if (brief) ctx.db.query("UPDATE plans SET preamble = ?2 WHERE id = ?1").run(filed.id, brief);
    const loose = stringArg(args, "loose");
    if (loose !== undefined) appendEvent(ctx.db, { source: "cli", kind: "brief.loose", runId: null, taskId: null, payload: { plan: filed.id, reason: sanitizeBlock(loose).trim(), by: ctx.caller.role }, ts: now });
    return {
      data: {
        plan: filed.id,
        title,
        ...(stack ? { stack: "on" } : {}),
        autonomy: project.autonomy,
        phases: phasesOf(ctx.db, filed.id).map((p) => ({ phase: p.phase_no, task: p.task_id, title: p.title, workflow: p.workflow, blocked_by: (JSON.parse(p.blocked_by) as string[]).join(" ") || "-" })),
      },
      hints: [...(project.autonomy === "plan" ? [`flowryn show ${filed.id}`] : [`autonomy is manual: flowryn dispatch ${project.id} --task <id>`]), ...(unguarded ? [unguarded] : [])],
    };
  },
  async settle(ctx, result) {
    ctx.journal.kick();
    ctx.sched.kick();
    return result;
  },
};

/** Where a queued phase stands: ready (stacked on a delivered PR, or not), or what it waits for. */
function queuedLine(db: Db, stacked: boolean, ready: ReturnType<typeof phaseReadiness>): string {
  if (ready.ready) return ready.stack ? `queued, ready to stack on ${blockerLabel(db, ready.stack.task)} (${ready.stack.ref})` : "queued, ready";
  const waits = `queued, waits for ${ready.waiting.map((dep) => blockerLabel(db, dep)).join(", ")}`;
  if (ready.overlap) return `${waits} to land: its touches ${ready.overlap[0]} overlaps ${ready.overlap[1]}`;
  return stacked && ready.waiting.length === 1 ? `${waits} to deliver its PR${ready.why ? ` (${ready.why})` : ""}` : waits;
}

/** A drop's reason fits on a phase's line only when its first line is this short. */
const SHORT_REASON = 60;

/** A dropped phase's line: when, and the reason's first line when it is short. */
function droppedLine(drop: NonNullable<ReturnType<typeof dropRecord>>, now: number): string {
  const why = sanitizeLine(drop.reason.split("\n")[0] ?? "", SHORT_REASON + 1);
  return `dropped · ${durationLabel(now - drop.dropped_at)} ago${why && why.length <= SHORT_REASON ? ` · ${why}` : ""}`;
}

/** Run states that end a phase: it merged, was cleaned up after, or was cancelled. */
const PHASE_ENDED: ReadonlySet<string> = new Set(["landed", "cleaned", "cancelled"]);

/**
 * Where one phase of a plan stands, and whether it is over (dropped, landed
 * or cancelled). A drop wins over any earlier run; a phase Flowryn never ran
 * is over once it has landed by hasLanded's rule.
 */
function phaseAt(db: Db, plan: PlanRow, phase: PhaseRow, backlog: BacklogTask[] | null, now: number): { at: string; over: boolean } {
  const drop = dropRecord(db, phase.task_id);
  if (drop) return { at: droppedLine(drop, now), over: true };
  const run = db.query("SELECT state, stage, stage_state, stacked_on FROM runs WHERE task_id = ?1 ORDER BY started_at DESC, rowid DESC LIMIT 1").get(phase.task_id) as {
    state: string;
    stage: string;
    stage_state: string;
    stacked_on: string | null;
  } | null;
  if (run) return { at: `${run.state} · ${run.stage} ${run.stage_state}${run.stacked_on ? ` · stacked on ${blockerLabel(db, run.stacked_on)}` : ""}`, over: PHASE_ENDED.has(run.state) };
  if (hasLanded(db, phase.task_id, backlog)) return { at: "done", over: true };
  if (plan.state !== "approved") return { at: plan.state, over: false };
  return { at: queuedLine(db, plan.stack === 1, phaseReadiness(db, phase.task_id, backlog, JSON.parse(phase.blocked_by) as string[])), over: false };
}

/**
 * `flowryn show <plan>`: the plan's phases and where each is; with --full
 * (`bodies`), each phase's body too. An approved plan whose every phase is
 * over (dropped, landed or cancelled) reads as finished.
 */
export function planView(db: Db, planId: string, now: number, bodies = false): Record<string, unknown> | null {
  const plan = getPlan(db, planId);
  if (!plan) return null;
  const backlog = readSnapshot(db, "backlog")?.tasks ?? null;
  const rows = phasesOf(db, planId);
  const phases = rows.map((p) => ({ p, ...phaseAt(db, plan, p, backlog, now) }));
  const finished = plan.state === "approved" && phases.length > 0 && phases.every((x) => x.over);
  const nodes = planNodes(plan, rows);
  const nodeOf = new Map(nodes.map((n) => [n.task, n]));
  // A blocker outside the plan (dispatch --blocked-by) is named by its task id.
  const afterOf = (p: PhaseRow): string => (JSON.parse(p.blocked_by) as string[]).map((t) => String(nodeOf.get(t)?.no ?? t)).join(", ") || "-";
  return {
    plan: plan.id,
    title: plan.title,
    project: plan.project_id,
    state: finished ? "finished" : plan.state,
    ...(plan.stack ? { stack: "on" } : {}),
    from: plan.source_task ? `${plan.source_task}${plan.gate_id ? ` (gate ${plan.gate_id})` : ""}` : `filed by ${plan.filed_by}`,
    phases: phases.map(({ p, at }) => ({
      phase: nodeOf.get(p.task_id)!.no,
      task: p.task_id,
      title: p.title,
      after: afterOf(p),
      ...(p.touches ? { touches: (JSON.parse(p.touches) as string[]).join(", ") } : {}),
      at,
      ...(bodies ? { body: sanitizeBlock(p.body) } : {}),
    })),
    graph: planGraph(db, plan, nodes, new Map(phases.map(({ p, at }) => [p.task_id, { title: p.title, at }])), backlog),
  };
}

/**
 * The plan's phase graph for `flowryn show <plan>`: one line per phase in waves (phases of a wave may run
 * at once), each with what it waits for, what it touches and where it is. The design task a plan came from is phase 1.
 */
function planGraph(db: Db, plan: PlanRow, nodes: PlanNode[], phases: Map<string, { title: string; at: string }>, backlog: BacklogTask[] | null): string[] {
  const waves = planWaves(nodes);
  const labelWidth = `wave ${Math.max(0, ...waves.values())} `.length;
  const lines: string[] = [];
  let lastWave = 0;
  for (const node of nodes.toSorted((a, b) => waves.get(a.no)! - waves.get(b.no)! || a.no - b.no)) {
    const wave = waves.get(node.no)!;
    const phase = phases.get(node.task);
    const title = phase?.title ?? `${taskTitle(db, node.task)} (design)`;
    const at = phase?.at ?? sourceAt(db, node.task, backlog);
    const parts = [`${node.no} ${title}`, ...(node.after.length > 0 ? [`after ${node.after.join(", ")}`] : []), ...(node.touches ? [`touches ${node.touches.join(", ")}`] : []), at];
    lines.push(`${(wave === lastWave ? "" : `wave ${wave}`).padEnd(labelWidth)}${parts.join(" · ")}`);
    lastWave = wave;
  }
  return lines;
}

/** Where a plan's design task is: done once landed, else its latest run's state and stage. */
function sourceAt(db: Db, taskId: string, backlog: BacklogTask[] | null): string {
  if (hasLanded(db, taskId, backlog)) return "done";
  const run = db.query("SELECT state, stage, stage_state FROM runs WHERE task_id = ?1 ORDER BY started_at DESC, rowid DESC LIMIT 1").get(taskId) as { state: string; stage: string; stage_state: string } | null;
  return run ? `${run.state} · ${run.stage} ${run.stage_state}` : "not started";
}
