/**
 * A launch whose prep git was cut off at its deadline (runBounded code
 * 124) waits and retries through the scheduler instead of failing
 * (docs/notes/2026-12-29-a-run-whose-3c.md). Its own module so the scheduler
 * reads the retry wait without importing the launcher.
 */
import type { Db } from "../db/db.ts";
import { TIMED_OUT } from "../runtime/bounded.ts";

/**
 * Consecutive cut-off launches deferred before the next one fails the run. The
 * observed stalls are 10 to 11 s spikes on a loaded host, which one or two
 * spaced retries clear; four cuts in about four minutes (waits of 30, 60 and
 * 120 s at the default pass) is a broken host a person must see.
 */
export const GIT_DEADLINE_RETRIES = 3;

/** The `cause` a git-deadline `run.launch_deferred` event carries. */
export const GIT_DEADLINE_CAUSE = "git_deadline";

/** Whether a git exit code is runBounded's cut-off at the deadline. Its other code, INCOMPLETE, is too much output, which a retry would meet again. */
export function cutOffAtDeadline(exitCode: number): boolean {
  return exitCode === TIMED_OUT;
}

/** The git step a call runs, for its error and event: the subcommand, with its verb for `worktree` ("worktree add"). */
export function gitStep(args: readonly string[]): string {
  const words: string[] = [];
  for (let i = 0; i < args.length && words.length < (words[0] === "worktree" ? 2 : 1); i++) {
    const arg = args[i]!;
    if (words.length === 0 && (arg === "-C" || arg === "-c")) i++;
    else if (!arg.startsWith("-")) words.push(arg);
  }
  return words.length > 0 ? words.join(" ") : "git";
}

/** A launch-prep git call cut off at its deadline; its message is the one a failed call of that step has always given. */
export class GitDeadlineError extends Error {
  constructor(
    readonly step: string,
    readonly deadlineMs: number,
    stderr: string,
  ) {
    super(`git ${step} failed: ${stderr.trim()}`);
  }
}

export interface GitDeferrals {
  /** Git-deadline deferrals since the run's last deferral for another reason, `run.launching`, failure or cancel. */
  count: number;
  /** The latest of them, or null. */
  last: { at: number; step: string; deadlineMs: number } | null;
}

interface DeferralRow {
  ts: number;
  cause: string | null;
  step: string | null;
  deadline_ms: number | null;
}

/** The run's launch deferrals of every cause since it last reached `run.launching`, failed or was cancelled. */
function deferralsThisLaunch(db: Db, runId: string): DeferralRow[] {
  return db
    .query(
      `SELECT ts, json_extract(payload, '$.cause') AS cause, json_extract(payload, '$.step') AS step, json_extract(payload, '$.deadline_ms') AS deadline_ms FROM events
       WHERE run_id = ?1 AND kind = 'run.launch_deferred'
         AND seq > COALESCE((SELECT MAX(seq) FROM events WHERE run_id = ?1 AND kind IN ('run.launching', 'run.failed', 'run.cancelled')), 0)
       ORDER BY seq`,
    )
    .all(runId) as DeferralRow[];
}

/** The run's consecutive git-deadline deferrals: they reset once a launch reaches `run.launching` or is deferred for another reason (Herdr), or the run fails or is cancelled. */
export function gitDeferrals(db: Db, runId: string): GitDeferrals {
  const deferrals = deferralsThisLaunch(db, runId);
  const rows = deferrals.slice(deferrals.findLastIndex((row) => row.cause !== GIT_DEADLINE_CAUSE) + 1);
  const last = rows.at(-1);
  return { count: rows.length, last: last ? { at: last.ts, step: last.step ?? "git", deadlineMs: last.deadline_ms ?? 0 } : null };
}

/** Whether this launch had a `git switch` cut off, which can leave a half-switched tree and an index.lock in the run's pool slot; a Herdr deferral since does not clean them. */
export function switchCutOff(db: Db, runId: string): boolean {
  return deferralsThisLaunch(db, runId).some((row) => row.step === "switch");
}

/** When a run deferred by git may be granted again: the scheduler's pass, doubled for each consecutive deferral; null when none holds it. */
export function gitRetryAt(deferrals: GitDeferrals, passMs: number): number | null {
  if (!deferrals.last) return null;
  return deferrals.last.at + passMs * 2 ** (deferrals.count - 1);
}
