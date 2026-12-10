import { existsSync } from "node:fs";
import type { RunWithPolicy } from "../lifecycle/runs.ts";
import { cleanMainMerge, type CleanMergeStep } from "../policy/clean-merge.ts";
import type { GitRunner } from "../policy/landed.ts";

/**
 * Bring a delivered PR up to date with its base in the run's own worktree:
 * a plain merge commit of origin/<base>, pushed (never a rebase, never forced),
 * then proved to add only clean merges of the base (src/policy/clean-merge.ts).
 * The one merge of main the daemon makes, shared by the landing queue's turn
 * (src/verify/landing-queue.ts) and an auto-merge whose verify found the head
 * behind its base (src/verify/auto-merge.ts; docs/notes/2026-12-10-an-auto-merge-3i.md).
 * Each caller decides what an outcome means for its own row.
 */
export type CatchUp =
  /** The worktree already holds origin/<base> at the delivered head: nothing merged or pushed. */
  | { kind: "current" }
  | { kind: "merged"; head: string; steps: CleanMergeStep[] }
  /** The merge stopped on these files; it was undone. */
  | { kind: "conflict"; files: string[] }
  /** The worker's checkout may not be moved now (busy, a dialog, uncommitted changes, another head). */
  | { kind: "not_ready"; why: string }
  | { kind: "failed"; code: "no_worktree" | "fetch_failed" | "merge_failed" | "push_refused" | "not_clean"; why: string };

export interface CatchUpIo {
  git: GitRunner;
  /** A fetch or push: the network, with a longer deadline than local reads. */
  netGit: GitRunner;
  log(message: string): void;
}

export interface CatchUpQuery {
  run: RunWithPolicy;
  deliveredHead: string;
  base: string;
  /** The PR's head branch on origin. */
  headRef: string;
  message: string;
}

/** The daemon's merge commit message, so `git log` says who made it. */
export function mergeMessage(base: string, branch: string, by: "landing queue" | "auto-merge"): string {
  return `Merge origin/${base} into ${branch} (Flowryn ${by})`;
}

/** Why the worker's checkout may not be moved now (busy, a dialog, uncommitted changes), or null. */
export async function worktreeNotReady(git: GitRunner, run: Pick<RunWithPolicy, "liveness" | "worktree_path">): Promise<string | null> {
  if (run.liveness === "busy" || run.liveness === "blocked_dialog") return `the worker is ${run.liveness === "busy" ? "busy" : "showing a dialog"}`;
  const status = await git(["status", "--porcelain"], run.worktree_path);
  if (status.code !== 0) return `git status failed: ${status.stderr.trim()}`;
  const dirty = status.stdout.split("\n").filter((l) => l.length > 0 && !l.startsWith("?? .claude/"));
  return dirty.length > 0 ? `the worktree has ${dirty.length} uncommitted change(s)` : null;
}

function lastLine(text: string): string {
  return text.trim().split("\n").at(-1) ?? "";
}

export async function catchUpWithBase(io: CatchUpIo, q: CatchUpQuery): Promise<CatchUp> {
  const { git, netGit } = io;
  const { run, deliveredHead, base, headRef } = q;
  const wt = run.worktree_path;
  if (!existsSync(wt)) return { kind: "failed", code: "no_worktree", why: `the run's worktree ${wt} is gone` };
  const notReady = await worktreeNotReady(git, run);
  if (notReady) return { kind: "not_ready", why: notReady };
  const fetched = await netGit(["fetch", "--quiet", "--no-tags", "origin", base], wt);
  if (fetched.code !== 0) return { kind: "failed", code: "fetch_failed", why: `fetch origin ${base} failed: ${fetched.stderr.trim()}` };
  let head = (await git(["rev-parse", "HEAD"], wt)).stdout.trim();
  let merged = false;
  if (head !== deliveredHead) {
    // A delivery carried on GitHub (a merge of main made there) leaves a clean worktree behind it: catch up first.
    const fetchedHead = await netGit(["fetch", "--quiet", "--no-tags", "origin", headRef], wt);
    const behind = fetchedHead.code === 0 ? await git(["merge-base", "--is-ancestor", "HEAD", deliveredHead], wt) : fetchedHead;
    if (behind.code === 0) {
      const forwarded = await git(["merge", "--ff-only", "--quiet", deliveredHead], wt);
      if (forwarded.code !== 0) return { kind: "not_ready", why: `git could not fast-forward the worktree to ${deliveredHead.slice(0, 8)}: ${forwarded.stderr.trim()}` };
      head = deliveredHead;
    }
  }
  if (head !== deliveredHead) {
    // A merge of ours that a stop cut off before its push is pushed now, if it still proves clean; anything else is someone's work.
    const proof = await cleanMainMerge(git, wt, { from: deliveredHead, to: head, base });
    if (!proof.ok) return { kind: "not_ready", why: `the worktree is at ${head.slice(0, 8)}, not the delivered ${deliveredHead.slice(0, 8)}` };
    merged = true;
  } else {
    const upToDate = await git(["merge-base", "--is-ancestor", `refs/remotes/origin/${base}`, "HEAD"], wt);
    if (upToDate.code !== 0 && upToDate.code !== 1) return { kind: "not_ready", why: `git could not say whether it has origin/${base}: ${upToDate.stderr.trim()}` };
    if (upToDate.code === 1) {
      const result = await git(["merge", "--no-ff", "--no-edit", "-m", q.message, `refs/remotes/origin/${base}`], wt);
      if (result.code !== 0) return undoMerge(io, wt, base, result.stderr || result.stdout);
      head = (await git(["rev-parse", "HEAD"], wt)).stdout.trim();
      merged = true;
    }
  }
  if (!merged) return { kind: "current" };
  const pushed = await netGit(["push", "origin", `HEAD:refs/heads/${headRef}`], wt);
  if (pushed.code !== 0) return { kind: "failed", code: "push_refused", why: `git push refused the merge of origin/${base}: ${lastLine(pushed.stderr)}` };
  const proof = await cleanMainMerge(git, wt, { from: deliveredHead, to: head, base });
  if (!proof.ok) return { kind: "failed", code: "not_clean", why: `the pushed merge did not prove clean: ${proof.why}` };
  return { kind: "merged", head, steps: proof.steps };
}

/** The merge stopped: read the conflicted files, then undo it. */
async function undoMerge(io: CatchUpIo, wt: string, base: string, output: string): Promise<CatchUp> {
  const unmerged = await io.git(["diff", "--name-only", "--diff-filter=U"], wt);
  const files = unmerged.stdout.split("\n").map((f) => f.trim()).filter((f) => f.length > 0);
  const aborted = await io.git(["merge", "--abort"], wt);
  if (aborted.code !== 0) io.log(`merge --abort in ${wt} failed: ${aborted.stderr.trim()}`);
  if (files.length === 0) return { kind: "failed", code: "merge_failed", why: `git merge origin/${base} failed: ${lastLine(output)}` };
  return { kind: "conflict", files };
}
