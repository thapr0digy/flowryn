import { mergeInStore } from "../verify/object-merge.ts";
import { branchCommits, findAiAttribution } from "./ai-attribution.ts";
import type { GitRunner, GuardInput } from "./landed.ts";

/**
 * A scout's own commits, landed before its worktree is cleaned
 * (docs/notes/2026-12-01-a-scout-s-w2.md). A scout delivers a report, but it
 * may also commit on its branch (a threat model written in its worktree). In
 * a local-only project with no gate of its own, those commits land on the
 * local default branch as a local-only ship's do: a fast-forward of the
 * primary checkout, or git's own merge written in the object store
 * (`mergeInStore`) and then fast-forwarded to. Never a rebase, never forced,
 * never a conflicted checkout. Anywhere else (a project that lands through
 * a forge, or one with verify steps) the merge gate is not bypassed: the
 * commits stay on their branch, and the cleanup keeps it (the guard's
 * `scout_branch_kept`).
 */

export type ScoutLanding = { landed: true; sha: string; files: string[] } | { landed: false; why: string; files: string[] };

export interface ScoutLandingInput {
  guard: Pick<GuardInput, "mode" | "branch" | "defaultBranch">;
  /** The project's primary checkout, where the default branch is checked out and moved. */
  primary: string;
  /** The commit to land: the worktree's HEAD, or the branch tip when the worktree is gone. */
  tip: string;
  /** The project has verify steps: its default branch moves only through its merge gate. */
  verifyGate: boolean;
}

/** Most files a landing names; the rest are counted. */
const SHOWN_FILES = 3;

async function out(git: GitRunner, cwd: string, args: string[]): Promise<string | null> {
  const r = await git(args, cwd);
  return r.code === 0 ? r.stdout.trim() : null;
}

/** The paths `tip` changes since it left the default branch. */
async function changedFiles(git: GitRunner, primary: string, defaultBranch: string, tip: string): Promise<string[]> {
  const listed = await out(git, primary, ["diff", "--name-only", `refs/heads/${defaultBranch}...${tip}`, "--"]);
  return listed ? listed.split("\n").filter(Boolean) : [];
}

/** Why the commits cannot land here, or null when this project lets a scout land them. */
async function landingRefused(git: GitRunner, input: ScoutLandingInput): Promise<string | null> {
  const { guard, primary, tip } = input;
  const main = guard.defaultBranch;
  if (guard.mode !== "local-only") return `the project lands work through ${guard.mode}, so its merge gate decides`;
  if (input.verifyGate) return `the project's verify steps gate ${main}, so it lands as a ship`;
  const checkedOut = await out(git, primary, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  if (checkedOut !== main) return `${primary} is on ${checkedOut ?? "a detached HEAD"}, not ${main}`;
  const status = await out(git, primary, ["status", "--porcelain", "--untracked-files=no"]);
  if (status === null || status.length > 0) return `${primary} has uncommitted changes to tracked files`;
  const commits = await branchCommits(git, primary, main, tip);
  if (commits === null) return `git cannot list the commits on ${guard.branch}`;
  const hits = findAiAttribution(commits, null);
  if (hits.length > 0) return `an AI co-author line in ${hits[0]!.sha!.slice(0, 8)}, which the merge gate refuses`;
  return null;
}

/** Land `tip` on the primary's default branch: a fast-forward, else a merge commit made in the object store first. */
async function fastForward(git: GitRunner, input: ScoutLandingInput): Promise<{ sha: string } | { why: string }> {
  const { guard, primary, tip } = input;
  const ref = `refs/heads/${guard.defaultBranch}`;
  const main = await out(git, primary, ["rev-parse", "--verify", `${ref}^{commit}`]);
  if (!main) return { why: `cannot read ${guard.defaultBranch} in ${primary}` };
  let target = tip;
  if ((await git(["merge-base", "--is-ancestor", main, tip], primary)).code !== 0) {
    const merged = await mergeInStore(git, primary, main, tip, `Merge scout branch ${guard.branch} into ${guard.defaultBranch} (Flowryn)`);
    if ("conflict" in merged) return { why: `merging it into ${guard.defaultBranch} conflicts in ${merged.conflict.slice(0, SHOWN_FILES).join(", ")}` };
    if ("error" in merged) return { why: merged.error };
    target = merged.head;
  }
  const moved = await git(["merge", "--ff-only", "--quiet", target], primary);
  if (moved.code !== 0) return { why: `git merge --ff-only refused: ${(moved.stderr || moved.stdout).trim().split("\n")[0]}` };
  if ((await git(["merge-base", "--is-ancestor", tip, ref], primary)).code !== 0) return { why: `${tip.slice(0, 8)} is not on ${guard.defaultBranch} after the merge` };
  return { sha: (await out(git, primary, ["rev-parse", ref])) ?? target };
}

/** Land a scout's unlanded commits where the project allows it; otherwise say why they stay on their branch. */
export async function landScoutCommits(git: GitRunner, input: ScoutLandingInput): Promise<ScoutLanding> {
  const files = await changedFiles(git, input.primary, input.guard.defaultBranch, input.tip);
  const refused = await landingRefused(git, input);
  if (refused) return { landed: false, why: refused, files };
  const result = await fastForward(git, input);
  return "sha" in result ? { landed: true, sha: result.sha, files } : { landed: false, why: result.why, files };
}

/** What happened to the commits, for the report item: "committed a.md landed on main at 1234abcd", or "branch kept: <name> (why)". */
export function scoutLandingLine(landing: ScoutLanding, branch: string, defaultBranch: string): string {
  const shown = landing.files.slice(0, SHOWN_FILES).join(", ");
  const more = landing.files.length > SHOWN_FILES ? ` (+${landing.files.length - SHOWN_FILES} more)` : "";
  const what = shown ? `committed ${shown}${more}` : "its commits";
  return landing.landed ? `${what} landed on ${defaultBranch} at ${landing.sha.slice(0, 8)}` : `branch kept: ${branch} (${what} not on ${defaultBranch}: ${landing.why})`;
}
