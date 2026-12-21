import { existsSync, rmSync } from "node:fs";
import type { CleanupConfig } from "../config/delivery.ts";
import type { Forge } from "../forge/types.ts";
import type { PsRunner } from "../runtime/proc.ts";
import type { SlotReturn } from "../runtime/treehouse.ts";
import { indexLockPath, judgeCleanup, judgeReturnedBranch, onlySessionBookkeeping, SESSION_BOOKKEEPING, unlandedCommits, type GitRunner, type GuardInput, type GuardVerdict, type ReasonClass } from "./landed.ts";
import { provablyStale } from "./locks.ts";
import { concludeParkedRun } from "./nomistakes.ts";
import { reapRun, reapUnder, type HelperRoot, type ReapResult } from "./reap.ts";
import { landScoutCommits, type ScoutLanding } from "./scout-landing.ts";

/**
 * The cleanup procedure (design section 14, "cleanup order"): the landed-work
 * verdict first; then, only when it allows (or a human approved a discard),
 * a git index.lock left in the worktree is waited for, cleared only when
 * provably stale, and the verdict taken again; the task's own parked
 * no-mistakes run is aborted (proven its own, never another branch's); the
 * worker stops; the project's release commands free the worktree's own
 * services (`release`, never a refusal); leaked processes are reaped by
 * identity (the release's leftovers too); and last the
 * worktree is removed, with --force only for an approved discard or for landed
 * work whose one change is an untracked SESSION_BOOKKEEPING, and its
 * branch deleted. A pool worktree is returned to its pool instead
 * (`returnWorktree`), forced likewise; one already back in its pool (no lease
 * holds it) counts as returned once its branch, judged on its own, allows it. A worktree already gone is pruned; its branch goes only
 * when the guard, judging the branch itself, allows it or a human approved
 * the discard. A scout's commits that are on neither the default branch nor a
 * remote are landed first where the project allows it (src/policy/scout-landing.ts);
 * otherwise its branch is kept, and it is checked once more, with the worker
 * stopped, just before it would be deleted. Each refusal leaves the worktree, its branch and its HEAD
 * exactly as they were. An unexpected error at any step is a refusal too
 * (`guard_error`). fixtures/cleanup-order checks this order and every refusal
 * against any implementation.
 */

export type CleanupReason =
  | ReasonClass
  | "lock_not_provably_stale"
  | "nomistakes_unconfirmed"
  | "worker_did_not_exit"
  | "lsof_failed"
  | "identity_unverified"
  | "survivors"
  | "remove_failed"
  | "guard_error";

export interface CleanupRequest {
  guard: GuardInput;
  /** The project's primary checkout: git removes the worktree and deletes the branch from here. */
  primary: string;
  /** The project has verify steps, a merge gate of its own: a scout's commits keep their branch rather than land past it. */
  verifyGate?: boolean;
  /**
   * The run whose processes carry `FLOWRYN_RUN=<runId>` (src/policy/reap.ts): its marked processes are reaped
   * wherever they run, beside those under the worktree, and the shared helpers among both are spared.
   * Absent (the fixtures), only the worktree's processes are reaped, as before.
   */
  marker?: { runId: string; helpers: HelperRoot[] };
}

export interface CleanupDeps {
  git: GitRunner;
  forge: Forge | null;
  webUrl: string;
  lsof: string | null;
  noMistakes: string | null;
  ps: PsRunner;
  config: CleanupConfig;
  log(line: string): void;
  /**
   * Hand a pool worktree back instead of removing it (treehouse return, src/runtime/treehouse.ts): `force`
   * exactly when git's removal would take `--force`. `alreadyReturned`: no lease held the slot any more.
   * Absent, the worktree is removed with git; the fixtures have none.
   */
  returnWorktree?(path: string, force: boolean): Promise<SlotReturn>;
  /**
   * Free the worktree's own services (src/lifecycle/release.ts) once the worker has stopped, before the reap
   * and the return or removal: after a return the next run may hold the slot. A failure is the caller's to
   * record and never refuses the cleanup. Absent, nothing runs; the fixtures have none.
   */
  release?(worktree: string): Promise<{ ok: boolean }>;
  /** Stop the worker's harness by its recorded identity; the fixtures have no worker. */
  exitWorker?(): Promise<{ ok: boolean; detail: string }>;
  kill?(pid: number, signal: NodeJS.Signals): void;
}

export type LockOutcome = "none" | "cleared" | "cleared_by_itself" | "kept";

export interface CleanupOutcome {
  outcome: "removed" | "refused";
  reason: CleanupReason;
  detail: string;
  verdict: GuardVerdict | null;
  lock: LockOutcome;
  aborted: string | null;
  reaped: number[];
  /** The reap step's full record (what was signalled, spared and left), or null when the cleanup stopped before it. */
  reap: ReapResult | null;
  branchDeleted: boolean;
  /** The HEAD a discard threw away, so it can still be recovered while git keeps the objects. */
  discardedHead: string | null;
  /** A scout's own commits: landed on the default branch, or kept on its branch and why; null when it had none. */
  scout: ScoutLanding | null;
  steps: string[];
}

interface LockGate {
  ok: boolean;
  lock: LockOutcome;
  detail: string;
}

/**
 * A lock present at cleanup belongs to a git process that is still running or
 * one that died. Patience first: a lock that clears by itself was transient.
 * A provably stale one is removed. Anything else stays, and the cleanup stops.
 */
async function lockGate(req: CleanupRequest, deps: CleanupDeps, steps: string[]): Promise<LockGate> {
  const lock = await indexLockPath(deps.git, req.guard.worktree);
  if (!lock || !existsSync(lock)) return { ok: true, lock: "none", detail: "" };
  let why = "";
  for (let attempt = 1; attempt <= deps.config.lock_retries; attempt++) {
    if (!existsSync(lock)) {
      steps.push("lock_cleared_by_itself");
      deps.log(`git lock ${lock} cleared by itself`);
      return { ok: true, lock: "cleared_by_itself", detail: "" };
    }
    const staleness = await provablyStale(deps.lsof, lock, req.guard.worktree, deps.config.lock_age_ms);
    if (staleness.stale) {
      rmSync(lock, { force: true });
      steps.push("lock_removed");
      deps.log(`removed provably-stale git lock ${lock}: ${staleness.why}`);
      return { ok: true, lock: "cleared", detail: "" };
    }
    why = staleness.why;
    deps.log(`git lock ${lock} is not provably stale (${why}); waiting ${deps.config.lock_wait_ms} ms (${attempt}/${deps.config.lock_retries})`);
    await Bun.sleep(deps.config.lock_wait_ms);
  }
  if (!existsSync(lock)) {
    steps.push("lock_cleared_by_itself");
    return { ok: true, lock: "cleared_by_itself", detail: "" };
  }
  steps.push("lock_kept");
  return { ok: false, lock: "kept", detail: `git lock ${lock} persisted across ${deps.config.lock_retries} checks and is not provably stale (${why}); left in place` };
}

export async function runCleanup(req: CleanupRequest, deps: CleanupDeps): Promise<CleanupOutcome> {
  const steps: string[] = [];
  try {
    return await cleanupInOrder(req, deps, steps);
  } catch (error) {
    // A step that cannot run at all (a tool that will not start, say) refuses: never a half-known success, and never silence.
    const message = error instanceof Error ? error.message : String(error);
    steps.push("guard_error");
    deps.log(`the cleanup stopped at an unexpected error: ${error instanceof Error ? (error.stack ?? message) : message}`);
    const where = existsSync(req.guard.worktree) ? "the worktree is kept for inspection or a retry" : "the worktree is already gone";
    return { outcome: "refused", reason: "guard_error", detail: `the cleanup stopped at an unexpected error (${message}); ${where}`, verdict: null, lock: "none", aborted: null, reaped: [], reap: null, branchDeleted: false, discardedHead: null, scout: null, steps };
  }
}

async function cleanupInOrder(req: CleanupRequest, deps: CleanupDeps, steps: string[]): Promise<CleanupOutcome> {
  let scout: ScoutLanding | null = null;
  const result = (outcome: CleanupOutcome["outcome"], reason: CleanupReason, detail: string, extra: Partial<CleanupOutcome> = {}): CleanupOutcome => ({
    outcome,
    reason,
    detail,
    verdict: null,
    lock: "none",
    aborted: null,
    reaped: [],
    reap: null,
    branchDeleted: false,
    discardedHead: null,
    scout,
    steps,
    ...extra,
  });
  const judge = async () => {
    const verdict = await judgeCleanup({ ...req.guard, primary: req.guard.primary ?? req.primary }, { git: deps.git, forge: deps.forge, webUrl: deps.webUrl });
    steps.push(`verdict:${verdict.verdict}:${verdict.reason}`);
    return verdict;
  };

  let verdict = await judge();
  let lock: LockOutcome = "none";
  // A refusal on the work itself touches nothing; only an uninspectable worktree may be a lock's doing.
  if (verdict.verdict === "refuse" && verdict.reason !== "uninspectable") return result("refused", verdict.reason, verdict.detail, { verdict });

  const gate = async (): Promise<CleanupOutcome | null> => {
    const g = await lockGate(req, deps, steps);
    if (g.lock !== "none") lock = g.lock === "kept" ? "kept" : g.lock;
    if (!g.ok) return result("refused", "lock_not_provably_stale", g.detail, { verdict, lock });
    if (g.lock !== "none") {
      // The lock may have hidden uncommitted work: take the verdict again before anything else.
      verdict = await judge();
      if (verdict.verdict === "refuse") return result("refused", verdict.reason, verdict.detail, { verdict, lock });
    }
    return null;
  };
  const blocked = await gate();
  if (blocked) return blocked;
  if (verdict.verdict === "refuse") return result("refused", verdict.reason, verdict.detail, { verdict, lock });

  // A scout's commits off the default branch land on it where the project allows; the verdict is then taken again.
  if (verdict.keepBranch) {
    scout = await landScoutCommits(deps.git, { guard: req.guard, primary: req.primary, tip: await scoutTip(req, deps), verifyGate: req.verifyGate ?? false });
    steps.push(scout.landed ? `scout_landed:${scout.sha}` : "scout_not_landed");
    deps.log(scout.landed ? `landed the scout's commits on ${req.guard.defaultBranch} at ${scout.sha.slice(0, 8)}` : `kept the scout's commits on ${req.guard.branch}: ${scout.why}`);
    if (scout.landed) {
      verdict = await judge();
      if (verdict.verdict === "refuse") return result("refused", verdict.reason, verdict.detail, { verdict, lock });
    }
  }

  let aborted: string | null = null;
  if (req.guard.kind === "ship") {
    const concluded = await concludeParkedRun({ noMistakes: deps.noMistakes, git: deps.git, timeoutMs: deps.config.nomistakes_timeout_ms, log: deps.log }, req.guard.worktree);
    aborted = concluded.aborted;
    if (aborted) steps.push(`nomistakes_aborted:${aborted}`);
    if (!concluded.ok) return result("refused", "nomistakes_unconfirmed", concluded.detail, { verdict, lock, aborted });
  }

  if (deps.exitWorker) {
    const exited = await deps.exitWorker();
    steps.push(`worker_exit:${exited.ok ? "ok" : "failed"}`);
    if (!exited.ok) return result("refused", "worker_did_not_exit", `the worker did not stop: ${exited.detail}`, { verdict, lock, aborted });
  }

  if (deps.release && existsSync(req.guard.worktree)) {
    const released = await deps.release(req.guard.worktree);
    steps.push(`release:${released.ok ? "ok" : "failed"}`);
  }

  const reapOpts = { lsof: deps.lsof, ps: deps.ps, graceMs: deps.config.reap_grace_ms, passes: deps.config.reap_passes, kill: deps.kill, log: deps.log };
  // The run's marked processes join the cwd scan's, wherever they run; the shared helpers among either are spared.
  const reap = req.marker ? await reapRun({ runId: req.marker.runId, helpers: req.marker.helpers, cwdRoots: [req.guard.worktree] }, reapOpts) : await reapUnder([req.guard.worktree], reapOpts);
  steps.push(`reap:${reap.ok ? "ok" : reap.reason}:${reap.reaped.join(",")}`);
  const reaped = { reaped: reap.reaped, reap };
  if (!reap.ok) return result("refused", reap.reason, `${reap.detail}; the worktree is kept for inspection or a retry`, { verdict, lock, aborted, ...reaped });

  // A process reaped a moment ago can leave a lock of its own.
  const again = await gate();
  if (again) return { ...again, aborted, ...reaped };

  let discard = verdict.verdict === "discard";
  const branchTip = async () => (await deps.git(["rev-parse", "--verify", "--quiet", `refs/heads/${req.guard.branch}`], req.primary)).stdout.trim() || null;
  const present = existsSync(req.guard.worktree);
  let head = present ? (await deps.git(["rev-parse", "HEAD"], req.guard.worktree)).stdout.trim() || null : await branchTip();
  // Forced only for an approved discard, or for landed work whose one leftover is the session handoff.
  const bookkeepingOnly = present && !discard && (await onlySessionBookkeeping(deps.git, req.guard.worktree));
  if (bookkeepingOnly) {
    steps.push("session_bookkeeping_dropped");
    deps.log(`the landed worktree's only change is an untracked ${SESSION_BOOKKEEPING}; it goes with the worktree`);
  }
  const force = discard || bookkeepingOnly;
  const returned = present && deps.returnWorktree !== undefined;
  if (returned) {
    // A pool worktree goes back clean and detached, its ignored files (the warm caches) kept; a plain return refuses changes.
    const back = await deps.returnWorktree!(req.guard.worktree, force);
    steps.push(`worktree_return:${returnStep(back)}`);
    if (!back.ok) return result("refused", "remove_failed", `${back.detail}; the worktree is kept for inspection or a retry`, { verdict, lock, aborted, ...reaped });
    if (back.alreadyReturned) {
      // Returned before this cleanup (by hand, say): the slot no longer speaks for the task, so its branch is judged before it goes.
      deps.log(`${req.guard.worktree} was already back in its pool: ${back.detail}`);
      verdict = await judgeReturnedBranch({ ...req.guard, primary: req.guard.primary ?? req.primary }, { git: deps.git, forge: deps.forge, webUrl: deps.webUrl });
      steps.push(`verdict:${verdict.verdict}:${verdict.reason}`);
      if (verdict.verdict === "refuse") return result("refused", verdict.reason, verdict.detail, { verdict, lock, aborted, ...reaped });
      discard = verdict.verdict === "discard";
      head = await branchTip();
    }
  } else if (present) {
    const removed = await deps.git(["worktree", "remove", ...(force ? ["--force"] : []), req.guard.worktree], req.primary);
    steps.push(`worktree_remove:${removed.code === 0 ? "ok" : "failed"}`);
    if (removed.code !== 0) {
      return result("refused", "remove_failed", `git worktree remove failed: ${removed.stderr.trim() || removed.stdout.trim()}`, { verdict, lock, aborted, ...reaped });
    }
  } else {
    if (deps.returnWorktree) {
      const back = await deps.returnWorktree(req.guard.worktree, true);
      steps.push(`worktree_return:${returnStep(back)}`);
      if (!back.ok) deps.log(`the lease on ${req.guard.worktree}, which is gone, was not returned, so it stays held in treehouse: ${back.detail}`);
    }
    await deps.git(["worktree", "prune"], req.primary);
    steps.push("worktree_prune");
  }
  let branchDeleted = false;
  if ((await deps.git(["rev-parse", "--verify", "--quiet", `refs/heads/${req.guard.branch}`], req.primary)).code === 0) {
    if (!discard && (await scoutBranchHoldsWork(req, deps))) {
      if (!scout || scout.landed) scout = { landed: false, why: "it committed after the cleanup began", files: [] };
      steps.push("branch_kept");
    } else {
      branchDeleted = (await deps.git(["branch", "-D", req.guard.branch], req.primary)).code === 0;
      steps.push(`branch_delete:${branchDeleted ? "ok" : "failed"}`);
    }
  }
  deps.log(`${returned ? "returned worktree to the pool" : "removed worktree"} ${req.guard.worktree}${branchDeleted ? ` and branch ${req.guard.branch}` : ""} (${verdict.reason})`);
  return result("removed", verdict.reason, verdict.detail, { verdict, lock, aborted, ...reaped, branchDeleted, discardedHead: discard ? head : null });
}

function returnStep(back: SlotReturn): string {
  if (back.alreadyReturned) return "already";
  return back.ok ? "ok" : "failed";
}

/** The commit a scout's landing starts from: the worktree's HEAD, or its branch's tip once the worktree is gone. */
async function scoutTip(req: CleanupRequest, deps: CleanupDeps): Promise<string> {
  const [args, cwd] = existsSync(req.guard.worktree) ? [["rev-parse", "HEAD"], req.guard.worktree] : [["rev-parse", "--verify", `refs/heads/${req.guard.branch}^{commit}`], req.primary];
  const read = await deps.git(args, cwd);
  const sha = read.stdout.trim();
  if (read.code !== 0 || !sha) throw new Error(`cannot read the scout's tip in ${cwd}: ${read.stderr.trim() || `git exited ${read.code}`}`);
  return sha;
}

/**
 * A scout's branch, read again just before it would be deleted, with the
 * worker stopped: commits on neither the default branch nor a remote (or a
 * read that fails) keep it. Judged on the branch ref, never the worktree,
 * which a pool may already have handed on.
 */
async function scoutBranchHoldsWork(req: CleanupRequest, deps: CleanupDeps): Promise<boolean> {
  if (req.guard.kind !== "scout") return false;
  const left = await unlandedCommits(deps.git, req.primary, `refs/heads/${req.guard.branch}`, req.guard.defaultBranch);
  return left === null || left.length > 0;
}
