import { readFileSync, realpathSync } from "node:fs";
import { join, sep } from "node:path";

function realOrNull(path: string): string | null {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

/** The git dir a linked worktree's `.git` file points at, or null when `.git` is not such a file. */
function worktreeGitDir(checkout: string): string | null {
  try {
    const match = /^gitdir:\s*(.+)$/m.exec(readFileSync(join(checkout, ".git"), "utf8"));
    return match ? realOrNull(match[1]!.trim()) : null;
  } catch {
    return null;
  }
}

/**
 * True when `checkout` is the project at `projectPath` or one of its linked
 * worktrees. Synchronous and never throws: an unreadable path is false.
 */
export function sameCheckout(projectPath: string, checkout: string): boolean {
  const project = realOrNull(projectPath);
  const real = realOrNull(checkout);
  if (project === null || real === null) return false;
  if (project === real) return true;
  const gitDir = worktreeGitDir(real);
  return gitDir !== null && gitDir.startsWith(join(project, ".git", "worktrees") + sep);
}
