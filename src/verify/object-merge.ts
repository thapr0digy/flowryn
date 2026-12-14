import type { GitRunner } from "../policy/landed.ts";

/**
 * git's own merge of two commits (`merge-tree --write-tree`), read once: exit 0
 * is the tree it wrote (the first line), exit 1 a conflict with the paths that
 * conflict, anything else an error carrying git's code and stderr. Nothing is
 * written but objects. Shared by `mergeInStore`, the landing train's base
 * proof (src/verify/landing-queue.ts), the clean-merge proof
 * (src/policy/clean-merge.ts) and the cleanup guard (src/policy/landed.ts).
 */
export type MergeTreeError = { code: number; stderr: string };
export type MergedTree = { tree: string } | { conflict: string[] } | { error: MergeTreeError };

export async function mergeTreeOf(git: GitRunner, cwd: string, a: string, b: string): Promise<MergedTree> {
  const merged = await git(["merge-tree", "--write-tree", "--no-messages", "--name-only", a, b], cwd);
  if (merged.code === 1) {
    return { conflict: [...new Set(merged.stdout.split("\n").slice(1).map((f) => f.trim()).filter((f) => f.length > 0))] };
  }
  if (merged.code !== 0) return { error: { code: merged.code, stderr: merged.stderr } };
  return { tree: merged.stdout.split("\n")[0]?.trim() ?? "" };
}

export function mergeTreeFailure(error: MergeTreeError): string {
  return `git merge-tree exited ${error.code}: ${error.stderr.trim()}`;
}

/**
 * git's own merge of two commits written into the repository's object store
 * only (`merge-tree --write-tree`, then `commit-tree`): never into a worktree,
 * never pushed, so dropping the result rewrites nothing anyone has. Shared by
 * the landing train's candidates (src/verify/landing-queue.ts) and landing
 * batches (src/verify/landing-batch.ts). `first` is the new commit's first
 * parent, `second` its second.
 */
export type StoreMerge = { head: string } | { conflict: string[] } | { error: string };

export async function mergeInStore(git: GitRunner, cwd: string, first: string, second: string, message: string): Promise<StoreMerge> {
  const merged = await mergeTreeOf(git, cwd, first, second);
  if ("conflict" in merged) return { conflict: merged.conflict };
  if ("error" in merged) return { error: mergeTreeFailure(merged.error) };
  const commit = await git(["commit-tree", merged.tree, "-p", first, "-p", second, "-m", message], cwd);
  const sha = commit.stdout.trim();
  if (commit.code !== 0 || !/^[0-9a-f]{40,64}$/.test(sha)) return { error: `git commit-tree failed: ${commit.stderr.trim()}` };
  return { head: sha };
}
