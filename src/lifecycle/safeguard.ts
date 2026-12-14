import { existsSync } from "node:fs";
import { join } from "node:path";
import type { HandlerCtx } from "../api/verbs.ts";
import { resolveRunItems } from "../attention/items.ts";
import { runAccount, safeguardAccount } from "../config/accounts.ts";
import type { FlowrynConfig } from "../config/config.ts";
import type { Db } from "../db/db.ts";
import { appendEvent, type EventSource } from "../db/events.ts";
import { redactSecrets } from "../util/redact.ts";
import { sanitizeBlock, sanitizeLine } from "../util/sanitize.ts";
import { reportDirFor } from "./launcher.ts";
import { openOperation } from "./operations.ts";
import { getProject } from "./projects.ts";
import { voidPendingEpisodes, SCREEN_LINES } from "./prompt-wedge.ts";
import { openRunItemOnce, runBase, taskTitle, type RunWithPolicy } from "./runs.ts";
import { positionOf, requestStage } from "./stages.ts";

/**
 * A worker stopped by Claude's model safeguards, in a project that names a
 * `safeguard_account` (docs/notes/2026-12-01-a-security-project-pm.md): its
 * worker is replaced by a new session on that account, in the same run,
 * worktree and stage, whose task file carries a handoff. Claude keeps a session
 * inside its account's own directory, so the move is a new session, never a
 * resume. Flowryn never answers the dialog: the old worker is stopped by its
 * identity, as for a fresh stage. Plain code: the screen and the hook input are
 * matched against Claude's own fixed text.
 */

/**
 * Claude Code 2.1.334's text (the real screen is test/fixtures/safeguard-dialog.txt, hunt H1 on 2026-12-01).
 * `dialog`: the model-switch question it puts up when its safeguards flag the session. `stopped`: the line
 * a turn that a safeguard stopped ends on; alone on a screen it may be the "continuing once" retry notice,
 * so it counts only at a turn end, never as a dialog.
 */
export const SAFEGUARD_TEXT = {
  dialog: /safeguards flagged this session\b.*\bSwitch to .{1,80}? and keep going whenever this happens\?/i,
  stopped: /['’]s safeguards (?:flagged this (?:message|session)|stopped the response)\b/i,
} as const;

/** The screen as one line: Claude wraps its dialog in box-drawing borders and breaks its lines anywhere. */
function flatten(text: string): string {
  return text.replace(/[─-╿]/g, " ").replace(/\s+/g, " ");
}

/** Is Claude's safeguard dialog on this screen? */
export function safeguardDialogOn(screen: string | null): boolean {
  return screen !== null && SAFEGUARD_TEXT.dialog.test(flatten(screen));
}

/** Did a turn end on a safeguard stop (the last assistant message Claude's Stop or StopFailure hook carries)? */
export function safeguardStopIn(message: string | null | undefined): boolean {
  return typeof message === "string" && SAFEGUARD_TEXT.stopped.test(flatten(message));
}

/** What the old session left, read before the hook's transaction: each a list, or why it could not be read. */
export interface SafeguardFacts {
  screen: string | null;
  commits: string[] | { unknown: string };
  changes: string[] | { unknown: string };
  report: string | null;
}

const MAX_LIST = 20;
const HANDOFF_SCREEN_LINES = 30;

/** The account this run would move to: its project's safeguard_account, only for a Claude run. */
export function safeguardTarget(config: FlowrynConfig, run: Pick<RunWithPolicy, "project_id" | "harness">): string | null {
  return run.harness === "claude" ? safeguardAccount(config, run.project_id) : null;
}

/** Whether a safeguard stop on this run is Flowryn's to act on: its project names a safeguard_account (a bad one counts, so the move reports it). */
export function safeguardApplies(config: FlowrynConfig, run: Pick<RunWithPolicy, "project_id" | "harness">): boolean {
  try {
    return safeguardTarget(config, run) !== null;
  } catch {
    return run.harness === "claude";
  }
}

/** git's lines, capped, or why the read failed. */
async function gitLines(ctx: HandlerCtx, args: string[], cwd: string): Promise<string[] | { unknown: string }> {
  const result = await ctx.runTool("git", args, cwd);
  if (result.exitCode !== 0) return { unknown: `git ${args[0]}: exit ${result.exitCode}${result.stderr.trim() ? `: ${sanitizeLine(result.stderr, 160)}` : ""}` };
  return result.stdout.split("\n").filter((l) => l.trim().length > 0).slice(0, MAX_LIST).map((l) => sanitizeLine(l, 160));
}

/** Read what the handoff names: commits since the base, uncommitted changes, the report draft. Bounded (runTool). */
export async function readSafeguardFacts(ctx: HandlerCtx, run: RunWithPolicy, screen: string | null): Promise<SafeguardFacts> {
  const project = getProject(ctx.db, run.project_id);
  const base = runBase(run, { default_branch: project?.default_branch ?? "main" });
  const report = join(reportDirFor(ctx.config(), run.task_id), "report.md");
  return {
    screen,
    commits: await gitLines(ctx, ["log", "--oneline", "--no-decorate", `-n${MAX_LIST}`, `${base}..HEAD`], run.worktree_path),
    changes: await gitLines(ctx, ["status", "--porcelain"], run.worktree_path),
    report: existsSync(report) ? report : null,
  };
}

function listLines(list: string[] | { unknown: string }): string[] {
  if (!Array.isArray(list)) return [`  - unknown (${list.unknown})`];
  return list.length === 0 ? ["  - none"] : list.map((l) => `  - ${l}`);
}

/** The note the new session's task file carries (its stage note): what happened, what the old session left, go on. */
export function safeguardHandoff(h: { from: string; to: string; branch: string; base: string; facts: SafeguardFacts }): string {
  const screen = h.facts.screen
    ? sanitizeBlock(redactSecrets(h.facts.screen))
        .replace(/```/g, "'''")
        .split("\n")
        .map((l) => l.trimEnd())
        .filter((l, i, all) => l.length > 0 || (i > 0 && all[i - 1]!.length > 0))
        .slice(-HANDOFF_SCREEN_LINES)
    : [];
  return [
    `Claude's safeguards stopped your previous session on account ${h.from}, so Flowryn moved this task to account ${h.to}, the project's safeguard_account.`,
    `This is a new session: it does not remember the old one, but the worktree and branch ${h.branch} keep everything it did.`,
    "",
    "What the old session left:",
    `- Commits on ${h.branch} since ${h.base}:`,
    ...listLines(h.facts.commits),
    "- Uncommitted changes (git status):",
    ...listLines(h.facts.changes),
    ...(h.facts.report ? [`- A report draft: ${h.facts.report}`] : []),
    ...(screen.length > 0 ? ["- Its last screen lines:", "", "```text", ...screen, "```"] : []),
    "",
    "Continue from here: check that work against the task below, keep what is done (do not redo committed work), and carry on with this stage.",
  ].join("\n");
}

export type SafeguardOutcome = { action: "moved"; to: string } | { action: "held"; why: string } | null;

/**
 * A safeguard stop seen on a run: move it to its project's safeguard_account,
 * or hold it with a P1 when it cannot move. Null when the project names no
 * such account (nothing changes: the dialog stays the user's) or the run is in
 * no state to move (launching, cancelling, already replacing its worker, not
 * at work on a stage); the caller then goes on as before. Call inside the
 * hook's transaction.
 */
export function onSafeguardStop(
  db: Db,
  config: FlowrynConfig,
  run: RunWithPolicy,
  seen: { via: "dialog" | "turn_end"; facts: SafeguardFacts; launching: boolean; source: EventSource },
  now: number,
): SafeguardOutcome {
  let target: string | null;
  try {
    target = safeguardTarget(config, run);
  } catch (error) {
    return hold(db, run, seen, `its safeguard_account is not usable: ${(error as Error).message}`, now);
  }
  if (target === null) return null;
  const from = run.account ?? run.harness;
  if (from === target) return hold(db, run, seen, `it is on ${target}, the project's safeguard_account, already`, now);
  const project = getProject(db, run.project_id);
  if (!project) return null;
  try {
    // The scope rule holds here as at every launch: an account outside the project's scope is never used.
    runAccount(config, project, target, "claude");
  } catch (error) {
    return hold(db, run, seen, `${target} cannot take it: ${(error as Error).message}`, now);
  }
  if (run.state !== "running" || run.stage_state !== "active" || run.pending_launch !== null || seen.launching || openOperation(db, run.id) !== null) return null;

  const pos = positionOf(db, run, run.kind);
  const note = safeguardHandoff({ from, to: target, branch: run.branch, base: runBase(run, project), facts: seen.facts });
  voidPendingEpisodes(db, run, "safeguard move", seen.source, now);
  resolveRunItems(db, run.id, ["blocked_prompt", "worker_idle"], "run.safeguard_moved", now);
  db.query("UPDATE runs SET account = ?2, updated_at = ?3 WHERE id = ?1").run(run.id, target, now);
  const event = appendEvent(db, { source: seen.source, kind: "run.safeguard_moved", runId: run.id, taskId: run.task_id, payload: { from, to: target, via: seen.via, stage: pos.stage.id }, ts: now });
  run.account = target;
  // A new session on the target account, through the scheduler's grant: the old worker is stopped by its identity first.
  run.pending_launch = "stage";
  requestStage(db, run, pos.def, pos.index, note, now);
  openRunItemOnce(db, "safeguard_moved", run, event.seq, `moved ${taskTitle(db, run.task_id)} to ${target} after a safeguard stop (it was on ${from})`, now);
  return { action: "moved", to: target };
}

function hold(db: Db, run: RunWithPolicy, seen: { via: "dialog" | "turn_end"; source: EventSource }, why: string, now: number): SafeguardOutcome {
  const event = appendEvent(db, { source: seen.source, kind: "run.safeguard_held", runId: run.id, taskId: run.task_id, payload: { account: run.account ?? run.harness, via: seen.via, why }, ts: now });
  const where = seen.via === "dialog" ? `answer the dialog in pane ${run.pane_id ?? "(none)"} (Flowryn never answers it)` : `look at pane ${run.pane_id ?? "(none)"}`;
  openRunItemOnce(db, "safeguard_held", run, event.seq, `${taskTitle(db, run.task_id)} was stopped by Claude's safeguards and Flowryn will not move it: ${why}; ${where}`, now);
  return { action: "held", why };
}

/** The pane's last lines for a hook, given up on after 1.5 s: a hook must answer fast. */
export async function readHookScreen(ctx: HandlerCtx, run: RunWithPolicy): Promise<string | null> {
  const runtime = ctx.fleet.runtime(run);
  if (!run.pane_id || !runtime) return null;
  return Promise.race([
    runtime.readPane(run.pane_id, SCREEN_LINES).catch((error: unknown) => {
      ctx.log(`hook: reading pane ${run.pane_id} failed: ${(error as Error).message}`);
      return null;
    }),
    Bun.sleep(1_500).then(() => null),
  ]);
}
