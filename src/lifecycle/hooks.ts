import { realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { isAtOrUnder } from "../runtime/paths.ts";
import { FlowrynError } from "../api/errors.ts";
import { hookReplyDeadline } from "../api/worker-timeouts.ts";
import { intArg, stringArg, type Args, type HandlerCtx, type HandlerResult, type VerbSpec } from "../api/verbs.ts";
import * as leader from "../leader/hooks.ts";
import { closeDismissedPromptExplanations } from "../attention/explanations.ts";
import { resolveRunItems } from "../attention/items.ts";
import { appendEvent } from "../db/events.ts";
import { steerLine, urgentBlockLine, urgentCutLine } from "../harness/contract-text.ts";
import { HOOK_SIGNALS, type HookName } from "../harness/types.ts";
import { getProject } from "./projects.ts";
import { gatherFacts } from "../policy/merge.ts";
import { mergeContext, mergeSummary, runAndProject } from "../policy/verbs.ts";
import { failRun, getRunWithPolicy, isTerminal, recordEvidence, runBase, setLiveness, taskTitle, type RunWithPolicy } from "./runs.ts";
import { openBlockedPrompt, settlePromptEpisode, voidPendingEpisodes, type PromptSignal } from "./prompt-wedge.ts";
import { onSafeguardStop, readHookScreen, readSafeguardFacts, safeguardApplies, safeguardDialogOn, safeguardStopIn, type SafeguardFacts, type SafeguardOutcome } from "./safeguard.ts";
import { openReviewGate } from "../policy/gates.ts";
import { pendingPlanLine } from "./plans.ts";
import { gateQuestionsLine } from "./gate-questions.ts";
import { isRecord } from "../util/record.ts";
import { dueSteers, dueUrgent, getMessage, loseUnseenUrgent, markLost, markRung, markSeen, nextDueAt, noteDeliveryMode, type RingPath } from "./steers.ts";
import { piPreempt } from "./urgent.ts";
import { claudeSteerPointer } from "./control.ts";
import { guardTurnEnd } from "./turn-end-guard.ts";
import { holdTurnEnd } from "./background-hold.ts";
import { backgroundStartOf, recordBackgroundStart } from "./background-jobs.ts";
import { clearUsageLimit, noteProbeReply, noteUsageLimit } from "../sched/usage.ts";
import { schedTiming } from "../config/workflows.ts";
import { accountOfTranscript, defaultAccount } from "../config/accounts.ts";
import type { ReportedLogin } from "../leader/login.ts";
import { refScope, requireInScope } from "../leader/scope.ts";
import { parseToolkitDenial, recordToolkitDenied, type ToolkitDenial } from "../policy/toolkit-event.ts";
import { ulidTime } from "../util/ulid.ts";

/**
 * The hook verbs (design section 12, role "hook"). A worker's Claude hooks
 * and Pi extension call them through `flowryn hook <name>` with the run token
 * of their pane; for a worker they are rank-3 evidence (design section 6):
 * busy, idle, turn ended, session id and working directory. A leader's hooks
 * and extension call the same verbs with the leader session's token, and
 * src/leader/hooks.ts handles those. Each is a short transaction; none is
 * kept for idempotency or spooled.
 */

export interface HookInput {
  session_id?: string | null;
  session_file?: string | null;
  transcript_path?: string | null;
  cwd?: string | null;
  source?: string | null;
  stop_hook_active?: boolean;
  /** Claude StopFailure: the error type (rate_limit for a claude.ai usage limit) and its details. */
  error?: string | null;
  error_details?: string | null;
  /** Claude Stop and StopFailure: the last assistant message's text (a safeguard stop names itself there). */
  last_assistant_message?: string | null;
  /** Claude Notification: its type (quota_auto_resume_fired after a usage limit reset). */
  notification_type?: string | null;
  /** Claude PreToolUse/PostToolUse: the tool call's id, which pairs a start with its end. */
  tool_use_id?: string | null;
  /** Claude tool hooks inside a subagent carry the subagent's id; the main agent's carry none. */
  agent_id?: string | null;
  /** Claude PreToolUse/PostToolUse: the tool, its input and (PostToolUse) its response; a background job is read from them. */
  tool_name?: string | null;
  tool_input?: unknown;
  tool_response?: unknown;
}

/** At most two consecutive Stop continuations, far below Claude's cap of 8 (design section 5). */
export const MAX_CONTINUATIONS = 2;

function parseInput(args: Args): HookInput {
  const raw = stringArg(args, "input");
  if (!raw) return {};
  try {
    const value = JSON.parse(raw) as unknown;
    return isRecord(value) ? (value as HookInput) : {};
  } catch {
    return {};
  }
}

function harnessOf(args: Args): "claude" | "pi" {
  return stringArg(args, "harness") === "pi" ? "pi" : "claude";
}

function hookRun(ctx: HandlerCtx): RunWithPolicy {
  const run = ctx.caller.runId ? getRunWithPolicy(ctx.db, ctx.caller.runId) : null;
  if (!run) throw new FlowrynError("not_found", "this worker's run is gone");
  return run;
}

function hookFlags() {
  return {
    harness: { type: "string" as const, help: "claude or pi" },
    input: { type: "string" as const, help: "the hook's JSON input" },
    waiter: { type: "string" as const, help: "a waiter's id (a ULID minted when it was armed)" },
    "started-at": { type: "int" as const, help: "when the hook process started (ms); a digest or steer it cannot hand over in time is not carried, nor does a late Stop continue the turn" },
    toolkit: { type: "string" as const, help: "the toolkit rule the hook process denied this tool call by (JSON), for the toolkit.denied event" },
    login: { type: "string" as const, help: "a leader's session start: the login folder in the hook's own environment (JSON {config_dir, agent_dir})" },
  };
}

function textOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

/** The login folder a leader's session-start hook reports (src/leader/login.ts); null when it reports none. */
function reportedLogin(args: Args): ReportedLogin | null {
  const raw = stringArg(args, "login");
  if (raw === undefined) return null;
  try {
    const value = JSON.parse(raw) as Record<string, unknown>;
    return { config_dir: textOrNull(value.config_dir), agent_dir: textOrNull(value.agent_dir) };
  } catch {
    return null;
  }
}

function isLeaderCall(ctx: HandlerCtx): boolean {
  return Boolean(ctx.caller.session) && !ctx.caller.runId;
}

function workerOnly(ctx: HandlerCtx, name: string): void {
  if (isLeaderCall(ctx)) throw new FlowrynError("role_refused", `hook ${name} is a worker hook`);
}

function leaderOnly(ctx: HandlerCtx, name: string): void {
  if (!isLeaderCall(ctx)) throw new FlowrynError("role_refused", `hook ${name} is a leader hook`);
}

/** Busy is a lease the hooks refresh; nothing fires after an interrupt, so it expires instead (design section 5). */
function markBusy(ctx: HandlerCtx, run: RunWithPolicy, signal: string, hook?: HookName): void {
  const now = ctx.now();
  const until = now + ctx.fleet.timing().busy_lease_ms;
  ctx.db.query("UPDATE runs SET busy_until = ?2, idle_since = NULL, last_hook_at = ?3, updated_at = ?3 WHERE id = ?1").run(run.id, until, now);
  // The hook name tells a tool starting (pre-tool) from one ending (post-tool), which share the signal.
  recordEvidence(ctx.db, run.id, "hook", 3, { signal, at: now, ...(hook ? { hook } : {}) }, now);
  if (run.liveness !== "dead" && run.liveness !== "orphaned") setLiveness(ctx.db, run, "busy", "hook", { signal }, now);
  // Any hook, not only worker-start, ends a trust wait: Claude runs none before its trust dialog is answered.
  // A held safeguard stop ends once the worker works again: the user answered it.
  resolveRunItems(ctx.db, run.id, ["blocked_prompt", "trust_dialog", "safeguard_held"], `hook ${signal}`, now);
  closeDismissedPromptExplanations(ctx.db, run.id, `hook ${signal}`, "hook", now);
}

function markIdle(ctx: HandlerCtx, run: RunWithPolicy, signal: string): void {
  const now = ctx.now();
  ctx.db.query("UPDATE runs SET busy_until = NULL, idle_since = ?2, last_hook_at = ?2, updated_at = ?2 WHERE id = ?1").run(run.id, now);
  recordEvidence(ctx.db, run.id, "hook", 3, { signal, at: now }, now);
  if (run.liveness !== "dead" && run.liveness !== "orphaned") setLiveness(ctx.db, run, "idle", "hook", { signal }, now);
  resolveRunItems(ctx.db, run.id, ["blocked_prompt", "trust_dialog"], `hook ${signal}`, now);
  closeDismissedPromptExplanations(ctx.db, run.id, `hook ${signal}`, "hook", now);
}

/** The hook process has given up on this reply (a loaded host): nothing it carries reaches the harness. */
function replyTooLate(ctx: HandlerCtx, args: Args): boolean {
  const deadline = hookReplyDeadline(intArg(args, "started-at"));
  return deadline !== null && ctx.now() >= deadline;
}

/** Take the first due steer and mark it rung, carried into a busy turn; a late reply leaves it due. Call inside the transaction. */
function takeSteer(ctx: HandlerCtx, run: RunWithPolicy, args: Args, path: RingPath) {
  if (replyTooLate(ctx, args)) return null;
  const due = dueSteers(ctx.db, run.id, ctx.now(), ctx.fleet.timing())[0];
  if (!due) return null;
  markRung(ctx.db, due, run, path, ctx.now(), false, ctx.fleet.timing());
  return due;
}

/**
 * A Claude worker hook that follows a model inference proves a carried steer
 * reached a model request: the next PreToolUse, PostToolUse or Stop after the
 * carry (the model read the attachment, or the woken turn's prompt, at the
 * inference in between). UserPromptSubmit is not evidence: it fires before
 * the model reads anything, so a woken turn that fails or is interrupted
 * before its first inference leaves the steer carried, and lost. A parallel
 * sibling tool's hook can mark it a moment early. For an urgent steer that
 * matters (accepted): in a parallel batch, a sibling's PreToolUse after the
 * deny that carried it marks it seen, so a long sibling is not cut and runs
 * to its end before the model reads the steer. Pi proves it with its
 * context event instead (hook steer-seen).
 */
function claudeSaw(ctx: HandlerCtx, run: RunWithPolicy, args: Args, hook: "pre-tool" | "post-tool" | "stop"): void {
  if (harnessOf(args) === "claude") markSeen(ctx.db, run, null, hook, ctx.now());
}

/**
 * A Claude tool hook of the main agent, by its tool id: the urgent-steer
 * tracker times the main agent's tools only. A subagent's tool runs inside
 * the main agent's Task call, which is the one that counts (and is cut).
 */
function mainTool(args: Args): string | null {
  if (harnessOf(args) !== "claude") return null;
  const input = parseInput(args);
  if (typeof input.agent_id === "string" && input.agent_id.length > 0) return null;
  return typeof input.tool_use_id === "string" && input.tool_use_id.length > 0 ? input.tool_use_id : "tool";
}

// --- worker-start and the isolation assertion ---------------------------------------------

interface IsolationFacts {
  cwd: string | null;
  top: string | null;
  common: string | null;
  projectCommon: string | null;
  branch: string | null;
  worktree: string | null;
  primary: string | null;
  violations: string[];
  /** The facts git could not read on any try: not yet verified, never verified (the run neither fails nor starts on them). */
  unreadable: string[];
}

/**
 * More tries of a git read that failed (a non-zero exit, or 124/125 when a loaded host cut it off) before its fact
 * counts as unreadable. Before the reconciler's trust wedge passes, a retry is made only if it can end before it; after, always.
 */
const GIT_READ_RETRIES = 2;

function realOrNull(path: string | null | undefined): string | null {
  if (!path) return null;
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

/** Git's trimmed answer, tried again on a failure unless a try as long as the last would carry it past `deadline`; null when every try failed. */
async function gitOut(ctx: HandlerCtx, cwd: string, args: string[], deadline: number): Promise<string | null> {
  for (let attempt = 0; ; attempt++) {
    const began = ctx.now();
    const result = await ctx.runTool("git", ["-C", cwd, ...args]);
    if (result.exitCode === 0) return result.stdout.trim();
    const ended = ctx.now();
    const crossesDeadline = ended < deadline && ended + (ended - began) >= deadline;
    if (attempt === GIT_READ_RETRIES || crossesDeadline) return null;
  }
}

const TOP_FACT = "git top level";
const COMMON_FACT = "git common dir";
const PROJECT_COMMON_FACT = "the project's git common dir";
const BRANCH_FACT = "branch";

/**
 * Design section 14, isolation assertion: the worker-start report must show a
 * cwd inside the run's worktree, the project's git common dir, a top level that
 * is not the primary checkout, and the run's branch. The daemon reads git
 * itself, from the cwd the harness reported, all its reads at once. A read git
 * failed on every try is an unreadable fact, not a violation: a check that
 * needs it is skipped, and the facts name it, so the run can neither fail nor
 * start on it.
 */
export async function isolationFacts(ctx: HandlerCtx, run: RunWithPolicy, reportedCwd: string | null | undefined): Promise<IsolationFacts> {
  const project = getProject(ctx.db, run.project_id);
  const cwd = realOrNull(reportedCwd);
  const deadline = (run.launched_at ?? run.started_at) + ctx.fleet.timing().trust_wedge_ms;
  const commonDirArgs = ["rev-parse", "--git-common-dir"];
  const reads: [fact: string, dir: string, args: string[]][] = [];
  if (project) reads.push([PROJECT_COMMON_FACT, project.path, commonDirArgs]);
  if (cwd) reads.push([TOP_FACT, cwd, ["rev-parse", "--show-toplevel"]], [COMMON_FACT, cwd, commonDirArgs], [BRANCH_FACT, cwd, ["branch", "--show-current"]]);
  const outs = new Map(await Promise.all(reads.map(async ([fact, dir, args]) => [fact, await gitOut(ctx, dir, args, deadline)] as const)));
  const unreadable = reads.map(([fact]) => fact).filter((fact) => outs.get(fact) === null);
  const known = (fact: string) => !unreadable.includes(fact);
  const commonDir = (fact: string, dir: string): string | null => {
    const out = outs.get(fact);
    return out ? realOrNull(isAbsolute(out) ? out : join(dir, out)) : null;
  };
  const facts: IsolationFacts = {
    cwd,
    top: null,
    common: null,
    projectCommon: project ? commonDir(PROJECT_COMMON_FACT, project.path) : null,
    branch: null,
    worktree: realOrNull(run.worktree_path),
    primary: realOrNull(project?.path),
    violations: [],
    unreadable,
  };
  if (!facts.cwd) facts.violations.push(`the reported cwd ${reportedCwd ?? "(none)"} does not exist`);
  else {
    facts.top = realOrNull(outs.get(TOP_FACT));
    facts.common = commonDir(COMMON_FACT, facts.cwd);
    facts.branch = outs.get(BRANCH_FACT) ?? null;
    if (!facts.worktree || !isAtOrUnder(facts.cwd, facts.worktree)) facts.violations.push(`cwd ${facts.cwd} is not inside the run's worktree ${run.worktree_path}`);
    if (known(TOP_FACT) && (!facts.top || facts.top !== facts.worktree)) facts.violations.push(`git top level ${facts.top ?? "(none)"} is not the run's worktree`);
    if (facts.top && facts.primary && facts.top === facts.primary) facts.violations.push("the worker is in the project's primary checkout");
    if (known(COMMON_FACT) && known(PROJECT_COMMON_FACT) && (!facts.common || facts.common !== facts.projectCommon))
      facts.violations.push(`git common dir ${facts.common ?? "(none)"} is not the project's ${facts.projectCommon ?? "(unknown)"}`);
    if (known(BRANCH_FACT) && facts.branch !== run.branch) facts.violations.push(`branch ${facts.branch || "(detached)"} is not ${run.branch}`);
  }
  return facts;
}

const workerStart: VerbSpec = {
  name: "hook.worker-start",
  summary: "Worker hook: session start (session id, cwd) and the isolation assertion",
  positionals: [],
  flags: hookFlags(),
  kind: "mutation",
  roles: ["worker"],
  ephemeral: true,
  async prepare(ctx, args) {
    workerOnly(ctx, "worker-start");
    const run = hookRun(ctx);
    const input = parseInput(args);
    return { input, facts: await isolationFacts(ctx, run, input.cwd) };
  },
  apply(ctx, args, prepared) {
    const { input, facts } = prepared as { input: HookInput; facts: IsolationFacts };
    const run = hookRun(ctx);
    const now = ctx.now();
    if (isTerminal(run.state)) return { data: { run: run.id, state: run.state } };
    if (facts.violations.length > 0) {
      appendEvent(ctx.db, { source: "hook", kind: "run.isolation_failed", runId: run.id, taskId: run.task_id, payload: { ...facts }, ts: now });
      failRun(ctx.db, run, `isolation assertion failed: ${facts.violations[0]}`, "hook", now);
      return { data: { run: run.id, isolation: "failed", violations: facts.violations } };
    }
    const session = typeof input.session_id === "string" && input.session_id.length > 0 ? input.session_id : null;
    const verified = facts.unreadable.length === 0;
    // An unverified worker keeps its session, for the resume, but is not started: neither start time is set, so startedSince says no.
    ctx.db
      .query(
        `UPDATE runs SET worker_started_at = CASE WHEN ?5 = 1 THEN ?2 ELSE worker_started_at END,
           last_hook_at = CASE WHEN ?5 = 1 THEN ?2 ELSE last_hook_at END, updated_at = ?2,
           agent_session = COALESCE(?3, agent_session), transcript_path = COALESCE(?4, transcript_path) WHERE id = ?1`,
      )
      .run(run.id, now, session, typeof input.transcript_path === "string" ? input.transcript_path : null, verified ? 1 : 0);
    if (!verified) {
      // Unreadable is not verified: the worker goes (settle), and the reconciler's death path resumes it once from its session, which asserts again.
      appendEvent(ctx.db, { source: "hook", kind: "run.isolation_unverified", runId: run.id, taskId: run.task_id, payload: { ...facts }, ts: now });
      return { data: { run: run.id, isolation: "unverified", unreadable: facts.unreadable } };
    }
    recordEvidence(ctx.db, run.id, "hook", 3, { signal: "started", at: now, session }, now);
    appendEvent(ctx.db, {
      source: "hook",
      kind: "run.worker_started",
      runId: run.id,
      taskId: run.task_id,
      payload: { harness: harnessOf(args), session, expected_session: run.agent_session, source: input.source ?? null, cwd: facts.cwd, branch: facts.branch, isolation: "ok" },
      ts: now,
    });
    resolveRunItems(ctx.db, run.id, ["trust_dialog"], "run.worker_started", now);
    // A new or resumed session: a prompt from the last one can no longer be told answered or blocked.
    voidPendingEpisodes(ctx.db, run, "run.worker_started", "hook", now);
    // A compaction summarized away the steers the worker had not acknowledged: each rings again at once.
    if (input.source === "compact") markLost(ctx.db, run, "context compacted", now, true);
    if (run.liveness === "starting" || run.liveness === "blocked_dialog" || run.liveness === "unknown") setLiveness(ctx.db, run, "idle", "hook", { signal: "started" }, now);
    return { data: { run: run.id, isolation: "ok" } };
  },
  async settle(ctx, result) {
    const runId = String(result.data.run ?? "");
    if ((result.data.isolation === "failed" || result.data.isolation === "unverified") && runId) {
      // Design section 14: otherwise interrupt, exit, fail. A failed run is already failed; an unverified one is left to the reconciler. The process goes now.
      void (async () => {
        await ctx.fleet.interruptRun(runId, 2_000).catch(() => null);
        await ctx.fleet.exitRun(runId).catch(() => null);
      })();
    }
    if (runId) {
      // A steer a compaction lost rings again: wake a waiter for it.
      ctx.fleet.bus.notify(runId);
      ctx.fleet.reconcile(runId);
    }
    return result;
  },
};

// --- busy, idle and the mid-turn steer channel ----------------------------------------------

type LeaderBody = (ctx: HandlerCtx, input: leader.LeaderHookInput, args: Args, prepared: unknown) => HandlerResult;

/**
 * A hook verb both a worker and a leader call: the worker body gets the run,
 * the leader body the parsed input. After commit it wakes whoever waits on
 * this worker or leader session.
 */
function signalVerb(
  hook: HookName | "notify" | "tool-denied",
  summary: string,
  body: (ctx: HandlerCtx, run: RunWithPolicy, args: Args, prepared: unknown) => HandlerResult,
  leaderBody: LeaderBody,
  leaderPrepare?: (ctx: HandlerCtx, args: Args) => Promise<unknown>,
  workerPrepare?: (ctx: HandlerCtx, args: Args) => Promise<unknown>,
): VerbSpec {
  return {
    name: `hook.${hook}`,
    summary,
    positionals: [],
    flags: hookFlags(),
    kind: "mutation",
    roles: ["worker", "hook"],
    // A leader's hooks are its own session's: what they hand it is filtered by its scope (src/leader/hooks.ts).
    scope: { kind: "self" },
    ephemeral: true,
    async prepare(ctx, args) {
      if (isLeaderCall(ctx)) return leaderPrepare ? leaderPrepare(ctx, args) : undefined;
      return workerPrepare ? workerPrepare(ctx, args) : undefined;
    },
    apply(ctx, args, prepared) {
      if (isLeaderCall(ctx)) return leaderBody(ctx, parseInput(args) as leader.LeaderHookInput, args, prepared);
      const run = hookRun(ctx);
      if (isTerminal(run.state)) return { data: { run: run.id, state: run.state } };
      return body(ctx, run, args, prepared);
    },
    async settle(ctx, result) {
      if (ctx.caller.runId) {
        ctx.fleet.bus.notify(ctx.caller.runId);
        ctx.fleet.urgent.kick(ctx.caller.runId);
      }
      if (isLeaderCall(ctx)) {
        // A prompt that took over a stale lease: the old holder's waiter exits, and pushes route to this session.
        if (typeof result.data.previous === "string") {
          ctx.attention.bus.forget(result.data.previous);
          ctx.attention.kick();
        }
        ctx.attention.bus.notify(ctx.caller.session!);
      }
      if (result.data.usage === "paused" || result.data.usage === "resumed" || result.data.safeguard === "moved") ctx.sched.kick();
      return result;
    },
  };
}

/**
 * The usage limit (design section 16), seen by any Claude session, worker or
 * leader, for the account it runs on: a turn that ends in StopFailure with
 * error rate_limit pauses that account's work (or re-arms an expired pause); a
 * turn that ends normally, or Claude's own quota_auto_resume_fired
 * notification, lifts it. Call inside the hook's transaction; returns what
 * changed, for the reply.
 */
export function usageSignal(ctx: HandlerCtx, harness: "claude" | "pi", account: string, who: string, signal: { stop?: boolean; error?: string | null; details?: string | null; notification?: string | null }): "paused" | "resumed" | null {
  if (harness !== "claude") return null;
  const now = ctx.now();
  if (signal.error === "rate_limit") return noteUsageLimit(ctx.db, account, who, sanitizeUsage(signal.details), now, schedTiming(ctx.config())) ? "paused" : null;
  if (signal.stop || signal.notification === "quota_auto_resume_fired") return clearUsageLimit(ctx.db, account, signal.stop ? `a turn of ${who} ended normally` : `Claude resumed ${who} after the reset`, now) ? "resumed" : null;
  if (signal.notification?.startsWith("quota_auto_resume_")) appendEvent(ctx.db, { source: "hook", kind: "sched.usage_notice", payload: { account, who, notification: signal.notification }, ts: now });
  return null;
}

/** The account a worker's usage signal is about: the one its run records (an older run: the harness's implicit one). */
function runAccountId(run: RunWithPolicy): string {
  return run.account ?? run.harness;
}

/**
 * The account a leader's usage signal is about: the Claude account the session
 * was started on (docs/notes/2026-10-24-leader-scoping-and-vj.md), else the one
 * whose directory holds the leader's transcript (Claude keeps them in
 * `<config dir>/projects/`), else the default Claude account.
 */
function leaderAccount(ctx: HandlerCtx, input: { transcript_path?: string | null }): string {
  const config = ctx.config();
  const recorded = ctx.caller.session
    ? (ctx.db.query("SELECT transcript_path, account, harness FROM leader_sessions WHERE session_id = ?1").get(ctx.caller.session) as { transcript_path: string | null; account: string | null; harness: string } | null)
    : null;
  if (recorded?.account && recorded.harness === "claude") return recorded.account;
  const transcript = typeof input.transcript_path === "string" ? input.transcript_path : (recorded?.transcript_path ?? null);
  return (accountOfTranscript(config, transcript) ?? defaultAccount(config, "claude")).id;
}

function sanitizeUsage(details: string | null | undefined): string {
  return typeof details === "string" ? details.replace(/[^\x20-\x7e]/g, " ").slice(0, 120) : "";
}

function withUsage(result: HandlerResult, usage: "paused" | "resumed" | null): HandlerResult {
  return usage ? { ...result, data: { ...result.data, usage } } : result;
}

/** A hook only a leader session calls. */
function leaderVerb(name: string, summary: string, body: LeaderBody, prepare?: (ctx: HandlerCtx, args: Args) => Promise<unknown>, settle?: VerbSpec["settle"]): VerbSpec {
  return {
    name: `hook.${name}`,
    summary,
    positionals: [],
    flags: hookFlags(),
    kind: "mutation",
    roles: ["hook"],
    // A leader's hooks are its own session's: what they hand it is filtered by its scope (src/leader/hooks.ts).
    scope: { kind: "self" },
    ephemeral: true,
    async prepare(ctx, args) {
      leaderOnly(ctx, name);
      return prepare ? prepare(ctx, args) : undefined;
    },
    apply(ctx, args, prepared) {
      return body(ctx, parseInput(args) as leader.LeaderHookInput, args, prepared);
    },
    async settle(ctx, result) {
      if (settle) result = await settle(ctx, result);
      ctx.attention.bus.notify(ctx.caller.session!);
      return result;
    },
  };
}

const prompt = signalVerb(
  "prompt",
  "Hook: a turn started (busy); a leader gets its P1 digest",
  (ctx, run) => {
    ctx.fleet.continuations.delete(run.id);
    // A new turn: no tool of the last one is still running (an interrupt fires no hook to end them).
    ctx.fleet.urgent.tools.clear(run.id);
    markBusy(ctx, run, HOOK_SIGNALS.prompt);
    afterPrompt(ctx, run, { hook: "prompt" });
    return { data: { run: run.id } };
  },
  (ctx, input, _args, prepared) => {
    const p = prepared as { deadline: number | null; recheck: leader.LeaseCheck | null };
    return leader.prompt(ctx, input, p.deadline, p.recheck);
  },
  async (ctx, args) => ({ deadline: leader.digestDeadline(ctx, intArg(args, "started-at")), recheck: await leader.prepareLeaseRecheck(ctx) }),
);

function toolkitArg(args: Args): ToolkitDenial | null {
  return parseToolkitDenial(stringArg(args, "toolkit"));
}

function toolNameOf(args: Args): string {
  const input = parseInput(args) as { tool_name?: unknown };
  return typeof input.tool_name === "string" ? input.tool_name : "";
}

/**
 * PreToolUse: busy. For a Claude worker's main agent, an urgent steer that is
 * due blocks this tool call with the steer as the deny reason, the model's
 * next read (Tier 2; a hook reply, never a key, so it is safe even with a
 * dialog about); otherwise the tool starts its clock for the preempter. A
 * call the hook process already denied by the toolkit rules is recorded
 * (toolkit.denied) and starts no clock, since it never runs; the hook process
 * prints that denial whatever the daemon answers.
 */
const preTool = signalVerb(
  "pre-tool",
  "Hook: a tool is about to run (busy lease); an urgent steer blocks it; a leader's merge or discard asks you first",
  (ctx, run, args) => {
    claudeSaw(ctx, run, args, "pre-tool");
    markBusy(ctx, run, HOOK_SIGNALS["pre-tool"], "pre-tool");
    afterPrompt(ctx, run, { hook: "pre-tool", tool: mainTool(args) });
    // A usage probe's tool call means the model answered: the pause lifts (src/sched/usage.ts).
    const usage = harnessOf(args) === "claude" && noteProbeReply(ctx.db, runAccountId(run), run.id, `worker ${run.task_id}`, ctx.now()) ? "resumed" : null;
    return withUsage(preToolBody(ctx, run, args), usage);
  },
  (ctx, input, args, prepared) => leader.preToolUse(ctx, input, toolkitArg(args), prepared as leader.AskFacts | null),
  (ctx, args) => leader.prepareAskFacts(ctx, parseInput(args) as leader.LeaderHookInput),
);

/** The pre-tool hook past the usage probe: the toolkit record, an urgent steer that blocks the call, else the tool's clock. */
function preToolBody(ctx: HandlerCtx, run: RunWithPolicy, args: Args): HandlerResult {
  const denied = toolkitArg(args);
  if (denied) recordToolkitDenied(ctx.db, denied, { runId: run.id, taskId: run.task_id, harness: harnessOf(args), toolName: toolNameOf(args) }, ctx.now());
  const tool = mainTool(args);
  if (tool === null) return { data: { run: run.id } };
  const urgent = replyTooLate(ctx, args) ? null : dueUrgent(ctx.db, run.id, ctx.now(), ctx.fleet.timing());
  if (urgent) {
    markRung(ctx.db, urgent, run, "pre-tool", ctx.now(), false, ctx.fleet.timing());
    return { data: { run: run.id, steer: urgent.id, permission: "deny", reason: urgentBlockLine(urgent.id, urgent.body, urgent.end_turn === 1) } };
  }
  if (!denied) ctx.fleet.urgent.tools.start(run.id, tool, ctx.now());
  return { data: { run: run.id } };
}

/** A Pi extension's tool call that `hook tool-check` denied by the toolkit rules: only the toolkit.denied event. */
const toolDenied = signalVerb(
  "tool-denied",
  "Hook (Pi): the toolkit rules denied a tool call; records toolkit.denied",
  (ctx, run, args) => {
    const denied = toolkitArg(args);
    if (denied) recordToolkitDenied(ctx.db, denied, { runId: run.id, taskId: run.task_id, harness: harnessOf(args), toolName: toolNameOf(args) }, ctx.now());
    return { data: { run: run.id, recorded: denied !== null } };
  },
  (ctx, input, args) => leader.toolDenied(ctx, input, toolkitArg(args), harnessOf(args)),
);

/**
 * PostToolUse carries a pending steer beside the next tool result, the
 * documented mid-turn channel (M0 c07). It also records a background job the
 * tool started (a background Bash call, an asynchronous agent), which the
 * turn-end guard counts as a wait.
 */
const postTool = signalVerb(
  "post-tool",
  "Hook: a tool finished; a worker gets a pending steer as context",
  (ctx, run, args) => {
    claudeSaw(ctx, run, args, "post-tool");
    markBusy(ctx, run, HOOK_SIGNALS["post-tool"], "post-tool");
    const tool = mainTool(args);
    afterPrompt(ctx, run, { hook: "post-tool", tool });
    if (tool !== null) ctx.fleet.urgent.tools.end(run.id, tool);
    if (harnessOf(args) !== "claude") return { data: { run: run.id } };
    const input = parseInput(args);
    const background = backgroundStartOf(input);
    if (background) recordBackgroundStart(ctx.db, run, background, typeof input.transcript_path === "string" ? input.transcript_path : null, ctx.now());
    const steer = takeSteer(ctx, run, args, "post-tool");
    return { data: steer ? { run: run.id, steer: steer.id, context: steerLine(steer.id, steer.body, steer.end_turn === 1) } : { run: run.id } };
  },
  (ctx, input, _args, prepared) => leader.postToolUse(ctx, input, prepared as leader.AskFacts | null),
  (ctx, args) => leader.prepareAskFacts(ctx, parseInput(args) as leader.LeaderHookInput),
);

/**
 * PostToolUseFailure: a tool failed (Claude fires this instead of PostToolUse,
 * for a command exiting non-zero too). It only ends the tool's clock and
 * refreshes busy; it carries no steer.
 */
const toolFailed = signalVerb(
  "tool-failed",
  "Hook: a tool failed; its urgent-steer clock stops",
  (ctx, run, args) => {
    markBusy(ctx, run, HOOK_SIGNALS["tool-failed"], "tool-failed");
    const tool = mainTool(args);
    const error = parseInput(args).error;
    afterPrompt(ctx, run, { hook: "tool-failed", tool, error: typeof error === "string" ? error : null });
    if (tool !== null) ctx.fleet.urgent.tools.end(run.id, tool);
    return { data: { run: run.id } };
  },
  (ctx) => leader.toolActivity(ctx),
);

/**
 * PermissionDenied: Claude refused a tool call without running it (its auto
 * mode; docs/notes/2026-11-08-keep-workers-off-pp.md). The run's pending
 * prompt episode is denied. It never answers `retry`: the steer says what to
 * do instead.
 */
const permissionDenied = signalVerb(
  "permission-denied",
  "Hook: Claude denied a tool call without running it; a blocked prompt gets its follow-up steer",
  (ctx, run, args) => {
    markBusy(ctx, run, HOOK_SIGNALS["permission-denied"], "permission-denied");
    const tool = mainTool(args);
    afterPrompt(ctx, run, { hook: "permission-denied", tool });
    if (tool !== null) ctx.fleet.urgent.tools.end(run.id, tool);
    return { data: { run: run.id } };
  },
  (ctx) => leader.toolActivity(ctx),
);

/** A worker hook after a permission prompt: decide whether its command ran, and steer the worker on if not (src/lifecycle/prompt-wedge.ts). */
function afterPrompt(ctx: HandlerCtx, run: RunWithPolicy, signal: PromptSignal): void {
  if (run.harness !== "claude") return;
  const project = getProject(ctx.db, run.project_id);
  settlePromptEpisode(ctx.db, run, signal, runBase(run, { default_branch: project?.default_branch ?? "main" }), ctx.now());
}

/**
 * Stop: a turn ended, unless a pending steer continues it (M0 c06), at most
 * twice in a row. With no steer taken, the turn-end guard may answer a turn
 * that ended without an outcome with its one reminder per episode: a Claude
 * continuation, or for Pi a follow-up the extension sends. Either way the run
 * stays busy until that turn ends; a Pi follow-up that never starts lets the
 * busy lease lapse, and the reconciler's Pi stall backstop flags it.
 */
/** A turn that ended on a safeguard stop, in a project with a safeguard_account: what the move needs, read before the transaction. */
async function prepareTurnEndSafeguard(ctx: HandlerCtx, args: Args): Promise<{ safeguard: SafeguardFacts } | undefined> {
  if (!safeguardStopIn(parseInput(args).last_assistant_message)) return undefined;
  const run = ctx.caller.runId ? getRunWithPolicy(ctx.db, ctx.caller.runId) : null;
  if (!run || !safeguardApplies(ctx.config(), run)) return undefined;
  return { safeguard: await readSafeguardFacts(ctx, run, await readHookScreen(ctx, run)) };
}

/** Move or hold a run whose turn ended on a safeguard stop; null when nothing was prepared or Flowryn leaves it alone. Call after markIdle. */
function turnEndSafeguard(ctx: HandlerCtx, run: RunWithPolicy, prepared: unknown): SafeguardOutcome {
  const facts = (prepared as { safeguard?: SafeguardFacts } | undefined)?.safeguard;
  if (!facts) return null;
  return onSafeguardStop(ctx.db, ctx.config(), run, { via: "turn_end", facts, launching: ctx.fleet.isLaunching(run.id), source: "hook" }, ctx.now());
}

const stop = signalVerb("stop", "Hook: a turn ended; may continue it with a pending steer or a turn-end reminder (worker) or a P0 (leader)", (ctx, run, args, prepared) => {
  const harness = harnessOf(args);
  claudeSaw(ctx, run, args, "stop");
  // A safeguard stop: no steer or reminder continues the flagged session; it moves, or waits for the user.
  const safeguard = harness === "claude" ? turnEndSafeguard(ctx, run, prepared) : null;
  if (safeguard) {
    ctx.fleet.continuations.delete(run.id);
    ctx.fleet.urgent.tools.clear(run.id);
    markIdle(ctx, run, HOOK_SIGNALS.stop);
    return withUsage({ data: { run: run.id, safeguard: safeguard.action } }, usageSignal(ctx, harness, runAccountId(run), `worker ${run.task_id}`, { stop: true }));
  }
  // First, so a follow-up steer for a blocked command can continue this very turn.
  afterPrompt(ctx, run, { hook: "stop" });
  ctx.fleet.urgent.tools.clear(run.id);
  // Pi settled: an urgent steer it queued into the turn and never showed the model (its abort dropped it) goes again, idle.
  if (harness === "pi") loseUnseenUrgent(ctx.db, run, ctx.now());
  // A Stop answered after its hook process gave up (a loaded host) reaches no harness: the turn has ended, so nothing
  // may continue it. A steer stays due and rings once the worker is idle; a hold or a reminder waits for the next turn end.
  const late = replyTooLate(ctx, args);
  const used = ctx.fleet.continuations.get(run.id) ?? 0;
  if (harness === "claude" && used < MAX_CONTINUATIONS) {
    const steer = takeSteer(ctx, run, args, "stop");
    if (steer) {
      ctx.fleet.continuations.set(run.id, used + 1);
      markBusy(ctx, run, "continued");
      return { data: { run: run.id, steer: steer.id, context: steerLine(steer.id, steer.body, steer.end_turn === 1) } };
    }
  }
  // No steer taken: a Claude worker's own background Bash job still running holds the turn open (bounded; Pi has no background tool).
  const hold = harness === "claude" && ctx.fleet.turnEndGuard() && !late ? holdTurnEnd(ctx.db, run, ctx.now()) : null;
  if (hold !== null) {
    markBusy(ctx, run, "held");
    return { data: { run: run.id, hold: true, context: hold } };
  }
  // The turn-end guard may continue it once per episode (Claude) or follow it up (Pi).
  const reminder = !ctx.fleet.turnEndGuard() || late ? null : guardTurnEnd(
    ctx.db,
    run,
    {
      harness,
      stopHookActive: parseInput(args).stop_hook_active === true,
      continuationsUsed: harness === "claude" ? used : 0,
      maxContinuations: MAX_CONTINUATIONS,
      // Pi's steers come through its long poll: one due now goes as a follow-up, so the guard stands aside.
      steerDue: dueSteers(ctx.db, run.id, ctx.now(), ctx.fleet.timing()).length > 0,
    },
    ctx.now(),
  );
  if (reminder !== null && harness === "claude") {
    ctx.fleet.continuations.set(run.id, used + 1);
    markBusy(ctx, run, "reminded");
    return { data: { run: run.id, reminder: true, context: reminder } };
  }
  ctx.fleet.continuations.delete(run.id);
  // A Pi reminder is a follow-up turn the extension starts now: busy, as a Claude continuation is, so no worker_idle
  // pointer falls due between the reminder and that turn's own end (docs/notes/2026-11-08-fix-the-four-3w.md).
  if (reminder !== null) markBusy(ctx, run, "reminded");
  else markIdle(ctx, run, HOOK_SIGNALS.stop);
  const data = reminder !== null ? { run: run.id, reminder: true, context: reminder } : { run: run.id };
  return withUsage({ data }, usageSignal(ctx, harness, runAccountId(run), `worker ${run.task_id}`, { stop: true }));
}, (ctx, input, args, prepared) => withUsage(leader.stop(ctx, prepared as leader.StopFacts), usageSignal(ctx, harnessOf(args), leaderAccount(ctx, input), "the leader", { stop: true })), (ctx) => leader.prepareStop(ctx), prepareTurnEndSafeguard);

const stopFailure = signalVerb(
  "stop-failure",
  "Hook: a turn ended in an API error",
  (ctx, run, args, prepared) => {
    ctx.fleet.continuations.delete(run.id);
    ctx.fleet.urgent.tools.clear(run.id);
    // The turn ended in an API error before any further inference: what it carried was never read.
    markLost(ctx.db, run, "turn failed", ctx.now());
    markIdle(ctx, run, HOOK_SIGNALS["stop-failure"]);
    const input = parseInput(args);
    appendEvent(ctx.db, { source: "hook", kind: "run.turn_failed", runId: run.id, taskId: run.task_id, payload: { error: typeof input.error === "string" ? input.error : null } });
    const safeguard = harnessOf(args) === "claude" ? turnEndSafeguard(ctx, run, prepared) : null;
    return withUsage({ data: { run: run.id, ...(safeguard ? { safeguard: safeguard.action } : {}) } }, usageSignal(ctx, harnessOf(args), runAccountId(run), `worker ${run.task_id}`, { error: input.error, details: input.error_details }));
  },
  (ctx, input, args) => withUsage(leader.stopFailure(ctx), usageSignal(ctx, harnessOf(args), leaderAccount(ctx, input), "the leader", { error: input.error ?? null, details: input.error_details ?? null })),
  undefined,
  prepareTurnEndSafeguard,
);

const sessionEnd = signalVerb(
  "session-end",
  "Hook: the harness session ended",
  (ctx, run) => {
    const now = ctx.now();
    ctx.fleet.urgent.tools.clear(run.id);
    ctx.db.query("UPDATE runs SET busy_until = NULL, last_hook_at = ?2, updated_at = ?2 WHERE id = ?1").run(run.id, now);
    recordEvidence(ctx.db, run.id, "hook", 3, { signal: HOOK_SIGNALS["session-end"], at: now }, now);
    appendEvent(ctx.db, { source: "hook", kind: "run.session_ended", runId: run.id, taskId: run.task_id, payload: {} });
    ctx.fleet.reconcile(run.id);
    return { data: { run: run.id } };
  },
  (ctx, input) => leader.sessionEnd(ctx, input),
);

// --- leader-only hooks ------------------------------------------------------------------------

const sessionStart = leaderVerb(
  "session-start",
  "Leader hook: session start, resume, clear or compaction; claims a vacant or stale lease and returns the briefing",
  (ctx, input, args, prepared) => leader.sessionStart(ctx, input, prepared as leader.LeaseCheck, reportedLogin(args)),
  (ctx) => leader.prepareSessionStart(ctx),
  async (ctx, result) => {
    // The old holder's waiter exits silently (design section 10).
    if (typeof result.data.previous === "string") ctx.attention.bus.forget(result.data.previous);
    ctx.attention.kick();
    return result;
  },
);

/**
 * `hook notify`: a leader's activity (Claude idle_prompt, the Pi extension's
 * check), from any Claude session its usage-limit notifications, and from a
 * worker a permission_prompt (cutover C2, spike c12): a confirmation dialog
 * is waiting mid-run.
 */
const notify = signalVerb(
  "notify",
  "Hook: you went inactive or came back (leader); Claude's usage-limit and permission-prompt notifications",
  (ctx, run, args, prepared) => {
    const input = parseInput(args);
    if (input.notification_type === "permission_prompt") {
      const busy = run.busy_until !== null && run.busy_until > ctx.now();
      // A confirmed dialog (this notification) opens the item regardless of idleByDesign: a dialog that is
      // actually up is never idle by design, review gate or blocking question notwithstanding.
      if (busy) {
        const seen = prepared as { screen?: string | null; safeguard?: SafeguardFacts | null } | undefined;
        // Claude's safeguard dialog in a project with a safeguard_account: a new session there, never an answer.
        const safeguard = seen?.safeguard ? onSafeguardStop(ctx.db, ctx.config(), run, { via: "dialog", facts: seen.safeguard, launching: ctx.fleet.isLaunching(run.id), source: "hook" }, ctx.now()) : null;
        if (safeguard?.action === "moved") return { data: { run: run.id, safeguard: "moved" } };
        const lastHook = run.last_hook_at ?? run.launched_at ?? run.started_at;
        const heldTool = ctx.fleet.urgent.tools.latest(run.id);
        openBlockedPrompt(ctx.db, run, { suspected: false, screen: seen?.screen ?? null, harness: "claude", lastHook, heldTool }, ctx.now());
      }
      return { data: { run: run.id } };
    }
    return withUsage({ data: { run: run.id } }, usageSignal(ctx, harnessOf(args), runAccountId(run), `worker ${run.task_id}`, { notification: input.notification_type ?? null }));
  },
  (ctx, input, args) => withUsage(leader.notify(ctx, input), usageSignal(ctx, harnessOf(args), leaderAccount(ctx, input), "the leader", { notification: input.notification_type ?? null })),
  undefined,
  async (ctx, args) => {
    // The screen, read before the transaction; a hook must answer fast, so give up after 1.5 s.
    if (parseInput(args).notification_type !== "permission_prompt") return undefined;
    const run = ctx.caller.runId ? getRunWithPolicy(ctx.db, ctx.caller.runId) : null;
    if (!run) return { screen: null };
    const screen = await readHookScreen(ctx, run);
    const safeguard = safeguardDialogOn(screen) && safeguardApplies(ctx.config(), run) ? await readSafeguardFacts(ctx, run, screen) : null;
    return { screen, safeguard };
  },
);

/**
 * `hook wait-p0`: the leader's P0 waiter (design section 5). Claude runs it as
 * an asyncRewake hook at SessionStart and every Stop; the Pi extension holds
 * it as a long poll. It answers with a push, "wait" (ask again) or "exit".
 */
const waitP0 = leaderVerb(
  "wait-p0",
  "Leader hook: wait for a P0 to push (Claude asyncRewake waiter, Pi long poll)",
  (ctx, _input, _args, prepared) => leader.takeP0(ctx, prepared as leader.WaitOutcome),
  (ctx, args) => leader.waitForP0(ctx, stringArg(args, "waiter") ?? ""),
);

/** Pi's flowryn_merge tool: what the merge would land, read fresh, for its confirm. */
const mergeSummaryHook = leaderVerb(
  "merge-summary",
  "Leader hook (Pi): what a merge of a task would land (PR, head, checks), for the confirm",
  (_ctx, _input, _args, prepared) => ({ data: prepared as Record<string, unknown> }),
  async (ctx, args) => {
    const input = parseInput(args) as leader.LeaderHookInput;
    try {
      requireInScope(ctx.config(), ctx.caller, refScope(ctx.db, ctx.config(), String(input.task ?? "")), String(input.task ?? ""));
      const { run, project } = runAndProject(ctx.db, String(input.task ?? ""));
      return mergeSummary(await gatherFacts(mergeContext(ctx), run, project));
    } catch (error) {
      return { error: (error as Error).message };
    }
  },
);

/** Pi's flowryn_gate_pass tool: the open review gate of a task, for its confirm. */
const gateSummaryHook = leaderVerb(
  "gate-summary",
  "Leader hook (Pi): a task's open review gate (stage, review page), for the confirm",
  (_ctx, _input, _args, prepared) => ({ data: prepared as Record<string, unknown> }),
  async (ctx, args) => {
    const input = parseInput(args) as leader.LeaderHookInput;
    try {
      requireInScope(ctx.config(), ctx.caller, refScope(ctx.db, ctx.config(), String(input.task ?? "")), String(input.task ?? ""));
      const { run, gate } = openReviewGate(ctx.db, String(input.task ?? ""));
      return { task: run.task_id, title: taskTitle(ctx.db, run.task_id), project: run.project_id, stage: gate.stage, gate: gate.id, review: gate.review_url ?? "-", plan: pendingPlanLine(ctx.db, gate.id) ?? "-", questions: gateQuestionsLine(ctx.db, gate.id) ?? "-" };
    } catch (error) {
      return { error: (error as Error).message };
    }
  },
);

const approvalKeyHook = leaderVerb("approval-key", "Leader hook (Pi): a fresh approval key for the lease holder's extension", (ctx) => leader.approvalKey(ctx));

const delivered = leaderVerb("delivered", "Leader hook (Pi): the extension delivered a pushed P0, or declined it", (ctx, input) => leader.delivered(ctx, input));

// --- the waiter -------------------------------------------------------------------------------

interface WaitResult {
  exit?: boolean;
  wait?: boolean;
  command?: string;
  steer?: string;
}

function idleNow(run: RunWithPolicy, now: number): boolean {
  return run.busy_until === null || run.busy_until <= now;
}

/**
 * A waiter armed before the run's latest launch belongs to a harness process
 * that is gone (its id is a ULID minted when it was armed). The daemon's side
 * of its call outlives the process for up to wait_poll_ms, and while it is the
 * run's newest waiter it would take an idle steer meant for the resumed
 * worker, whose next hook then marks the steer seen: lost, never re-rung.
 */
function armedBeforeLaunch(waiter: string, run: RunWithPolicy): boolean {
  const armedAt = ulidTime(waiter);
  return armedAt !== null && run.launched_at !== null && armedAt < run.launched_at;
}

/**
 * `hook wait-steer`: the idle-delivery channel. Claude runs it as an
 * asyncRewake Stop hook; it fires only while the worker is idle (a busy worker
 * gets steers through PostToolUse and Stop). The Pi extension holds it as a
 * long poll and takes every due steer and control command. The call holds for
 * at most wait_poll_ms and the CLI asks again; a newer waiter for the same run
 * supersedes this one, which then exits 0 silently.
 */
const waitSteer: VerbSpec = {
  name: "hook.wait-steer",
  summary: "Worker hook: wait for a steer (Claude asyncRewake waiter, Pi long poll)",
  positionals: [],
  flags: hookFlags(),
  kind: "mutation",
  roles: ["worker"],
  ephemeral: true,
  async prepare(ctx, args): Promise<WaitResult> {
    workerOnly(ctx, "wait-steer");
    const harness = harnessOf(args);
    const waiter = stringArg(args, "waiter") ?? "";
    const runId = ctx.caller.runId ?? "";
    const bus = ctx.fleet.bus;
    if (!waiter || !bus.register(runId, waiter)) return { exit: true };
    const deadline = ctx.now() + ctx.fleet.timing().wait_poll_ms;
    for (;;) {
      if (bus.closed) return { wait: true };
      const run = getRunWithPolicy(ctx.db, runId);
      if (!run || isTerminal(run.state) || !bus.isCurrent(runId, waiter) || armedBeforeLaunch(waiter, run)) return { exit: true };
      if (harness === "pi") {
        const command = bus.takeCommand(runId);
        if (command) return { command };
      }
      const now = ctx.now();
      const timing = ctx.fleet.timing();
      const due = dueSteers(ctx.db, runId, now, timing)[0];
      if (due && (harness === "pi" || idleNow(run, now))) return { steer: due.id };
      const remaining = deadline - now;
      if (remaining <= 0) return { wait: true };
      // Wake for the next re-ring too (an idle carry nobody saw), not only for the bus.
      const ringAt = nextDueAt(ctx.db, runId, timing);
      const outcome = await bus.wait(runId, waiter, ringAt !== null && ringAt > now ? Math.min(remaining, ringAt - now) : remaining);
      if (outcome === "superseded") return { exit: true };
    }
  },
  apply(ctx, args, prepared) {
    const result = prepared as WaitResult;
    if (!result.steer) return { data: { ...result } };
    const run = hookRun(ctx);
    const now = ctx.now();
    const due = dueSteers(ctx.db, run.id, now, ctx.fleet.timing()).find((m) => m.id === result.steer);
    // Another path carried it between the wait and this transaction.
    if (!due) return { data: { wait: true } };
    const harness = harnessOf(args);
    // The Claude waiter fires only while idle; the extension says how it delivered (hook steer-carried).
    markRung(ctx.db, due, run, harness === "pi" ? "extension" : "waiter", now, harness === "claude" || idleNow(run, now), ctx.fleet.timing());
    const message = getMessage(ctx.db, due.id)!;
    if (harness === "claude") return { data: { fire: { id: message.id, line: claudeSteerPointer(ctx.db, run, message.id) } } };
    // An urgent steer: the extension blocks the next tool call and cuts a tool past the threshold (asking hook preempt).
    if (message.urgent !== 1) return { data: { fire: { id: message.id, line: steerLine(message.id, message.body, message.end_turn === 1) } } };
    return { data: { fire: { id: message.id, line: urgentCutLine(message.id, message.body, message.end_turn === 1), urgent: true, preempt_after_ms: ctx.fleet.timing().steer_preempt_after_ms } } };
  },
};

/** A Pi worker verb's input: steer ids, as the extension reports them. */
function steerIds(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string" && /^m\d+$/.test(v)).slice(0, 50) : [];
}

function piWorkerVerb(name: string, summary: string, body: (ctx: HandlerCtx, run: RunWithPolicy, input: Record<string, unknown>) => HandlerResult): VerbSpec {
  return {
    name: `hook.${name}`,
    summary,
    positionals: [],
    flags: hookFlags(),
    kind: "mutation",
    roles: ["worker"],
    ephemeral: true,
    apply(ctx, args) {
      workerOnly(ctx, name);
      const run = hookRun(ctx);
      if (isTerminal(run.state)) return { data: { run: run.id, state: run.state } };
      return body(ctx, run, parseInput(args) as Record<string, unknown>);
    },
    async settle(ctx, result) {
      // A changed ring state can make a steer due now or later: the waiter re-checks.
      if (ctx.caller.runId) ctx.fleet.bus.notify(ctx.caller.runId);
      return result;
    },
  };
}

/** `hook steer-carried`: how the Pi extension delivered a steer, followUp (idle) or steer (busy). */
const steerCarried = piWorkerVerb("steer-carried", "Worker hook (Pi): how the extension delivered a steer", (ctx, run, input) => {
  const id = steerIds([input.steer])[0];
  const mode = input.mode === "followUp" ? "followUp" : input.mode === "steer" ? "steer" : null;
  if (!id || !mode) throw new FlowrynError("bad_args", "steer-carried needs a steer id and a mode of steer or followUp");
  return { data: { run: run.id, steer: id, noted: noteDeliveryMode(ctx.db, run, id, mode, ctx.now()) } };
});

/** `hook steer-seen`: the Pi extension's context event showed these steers in a model request. */
const steerSeen = piWorkerVerb("steer-seen", "Worker hook (Pi): steers that reached a model request", (ctx, run, input) => {
  const ids = steerIds(input.steers);
  return { data: { run: run.id, seen: ids.length > 0 ? markSeen(ctx.db, run, ids, "context", ctx.now()) : [] } };
});

/**
 * `hook preempt`: the Pi extension's oldest tool has run past the threshold
 * with an urgent steer unseen; may it abort? Go, defer (a dialog may be open;
 * ask again), or no (seen already, cut once already, the tool too young).
 */
const preempt = piWorkerVerb("preempt", "Worker hook (Pi): may the extension cut its running tool for an urgent steer", (ctx, run, input) => {
  const id = steerIds([input.steer])[0];
  const toolMs = typeof input.tool_ms === "number" && Number.isFinite(input.tool_ms) ? Math.max(0, Math.floor(input.tool_ms)) : null;
  if (!id || toolMs === null) throw new FlowrynError("bad_args", "preempt needs a steer id and tool_ms");
  return { data: { run: run.id, steer: id, ...piPreempt(ctx.db, run, id, toolMs, ctx.fleet.timing(), ctx.fleet.urgent.deferrals, ctx.now()) } };
});

export const HOOK_VERBS: VerbSpec[] = [workerStart, prompt, preTool, toolDenied, postTool, toolFailed, permissionDenied, stop, stopFailure, sessionEnd, waitSteer, steerCarried, steerSeen, preempt, sessionStart, notify, waitP0, delivered, mergeSummaryHook, gateSummaryHook, approvalKeyHook];
