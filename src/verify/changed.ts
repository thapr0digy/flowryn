import type { GitRunner } from "../policy/landed.ts";
import { TIMED_OUT } from "../runtime/bounded.ts";

/**
 * A verify step's `when_changed` globs (docs/notes/2026-11-06-fast-tests-parallel-36.md):
 * the step runs only when a file changed against the PR's base matches one of
 * them. Globs are plain code, compiled here to an anchored RegExp and never
 * handed to a shell. Supported: `**` (any number of path segments), `*` and `?`
 * (within one segment), `[...]` classes and `{a,b}` alternation (not nested).
 * A malformed glob throws at config load.
 */

const MAX_GLOB = 256;

/** Documentation: its lines never count towards a review of the code, and its files are never risky. */
export const DOC_PATH = /(^|\/)docs?\/|\.(md|mdx|markdown|txt|rst|adoc)$/i;

function escapeRe(ch: string): string {
  return /[.+^$()|\\/]/.test(ch) ? `\\${ch}` : ch;
}

/** The anchored RegExp a glob matches a repository-relative path with; throws an Error saying why a glob is malformed. */
export function compileGlob(glob: string): RegExp {
  if (glob.length === 0) throw new Error("is empty");
  if (glob.length > MAX_GLOB) throw new Error(`is longer than ${MAX_GLOB} characters`);
  if (glob.includes("\0") || /[\r\n]/.test(glob)) throw new Error("contains a control character");
  if (glob.startsWith("/")) throw new Error("is absolute: globs match paths relative to the repository root");
  if (glob.split("/").some((part) => part === "..")) throw new Error("has a .. segment");
  let re = "";
  let inBraces = false;
  let braceItems = 0;
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i]!;
    if (ch === "*") {
      if (glob[i + 1] === "*") {
        const atStart = i === 0 || glob[i - 1] === "/";
        const atEnd = i + 2 === glob.length || glob[i + 2] === "/";
        if (!atStart || !atEnd) throw new Error("uses ** inside a path segment: write it as a whole segment, such as src/**/x.ts");
        if (i + 2 === glob.length) re += ".*";
        else {
          re += "(?:[^/]+/)*";
          i++; // the "/" after ** is part of the group
        }
        i++;
      } else re += "[^/]*";
    } else if (ch === "?") re += "[^/]";
    else if (ch === "[") {
      const close = glob.indexOf("]", i + 2);
      if (close === -1) throw new Error("has an unclosed [");
      let body = glob.slice(i + 1, close);
      if (body.includes("/")) throw new Error("has a / inside [...]");
      if (body.startsWith("!")) body = `^${body.slice(1)}`;
      re += `[${body.replace(/\\/g, "\\\\")}]`;
      i = close;
    } else if (ch === "]") throw new Error("has a ] without its [");
    else if (ch === "{") {
      if (inBraces) throw new Error("nests {...}");
      inBraces = true;
      braceItems = 1;
      re += "(?:";
    } else if (ch === "}") {
      if (!inBraces) throw new Error("has a } without its {");
      if (braceItems < 2) throw new Error("has a {...} with a single choice");
      inBraces = false;
      re += ")";
    } else if (ch === "," && inBraces) {
      braceItems++;
      re += "|";
    } else if (ch === "\\") throw new Error("contains a backslash");
    else re += escapeRe(ch);
  }
  if (inBraces) throw new Error("has an unclosed {");
  return new RegExp(`^${re}$`);
}

/** Whether any path matches any glob. */
export function anyMatches(globs: readonly string[], paths: readonly string[]): boolean {
  const compiled = globs.map(compileGlob);
  return paths.some((path) => compiled.some((re) => re.test(path)));
}

/** Why a `when_changed` value is refused: `glob` names the malformed glob, null when the value is not a non-empty list of globs. */
export class GlobListError extends Error {
  constructor(
    readonly glob: string | null,
    why: string,
    cause?: unknown,
  ) {
    super(why, { cause });
  }
}

/**
 * A `when_changed` value as written in config (a verify step's or a review lens's): a non-empty list of well-formed
 * globs. Throws GlobListError; the caller words its own config error around it.
 */
export function readGlobList(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.length === 0 || !raw.every((g) => typeof g === "string")) throw new GlobListError(null, "must be a non-empty list of globs");
  for (const glob of raw as string[]) {
    try {
      compileGlob(glob);
    } catch (error) {
      throw new GlobListError(glob, (error as Error).message, error);
    }
  }
  return [...(raw as string[])];
}

export type ChangedFiles = { files: string[]; base: string } | { error: string };

/**
 * Whether something conditioned on `when_changed` (a verify step, a review lens) runs, once the changed files are known:
 * skip it (with why), or run it (with a note when the files are unknown). Null `changed`: the files were not read, so it runs.
 */
export function changeGate(item: { when_changed?: readonly string[] }, changed: ChangedFiles | null): { skip: string } | { note: string | null } {
  if (!item.when_changed || item.when_changed.length === 0 || changed === null) return { note: null };
  if ("error" in changed) return { note: `ran: the changed files are unknown (${changed.error})` };
  if (anyMatches(item.when_changed, changed.files)) return { note: null };
  const globs = item.when_changed.join(", ");
  return { skip: `skipped: none of the ${changed.files.length} file${changed.files.length === 1 ? "" : "s"} changed against ${changed.base} matches its when_changed (${globs})` };
}

const ORIGIN = "refs/remotes/origin/";

/** Origin's default branch by name, else "main". */
async function defaultBranch(git: GitRunner, cwd: string): Promise<string> {
  const head = await git(["symbolic-ref", "--quiet", `${ORIGIN}HEAD`], cwd);
  const ref = head.stdout.trim();
  return head.code === 0 && ref.startsWith(ORIGIN) ? ref.slice(ORIGIN.length) : "main";
}

/** The base ref a diff starts from: origin's copy of the PR's base, else origin's default branch, else origin/main. */
async function baseRef(git: GitRunner, cwd: string, base: string | null): Promise<string> {
  return `${ORIGIN}${base ?? (await defaultBranch(git, cwd))}`;
}

/** A tree, "none" when git says the object is not there (exit 1), or null when git could not say. */
async function treeOf(git: GitRunner, cwd: string, rev: string): Promise<string | null> {
  const out = await git(["rev-parse", "--verify", "--quiet", `${rev}^{tree}`], cwd);
  if (out.code === 0) return out.stdout.trim();
  return out.code === 1 ? "none" : null;
}

/** "<ref tree>:<merge base tree>" of one base ref against `head`; null when git could not say. */
async function refKey(git: GitRunner, cwd: string, ref: string, head: string): Promise<string | null> {
  const tree = await treeOf(git, cwd, ref);
  if (tree === null) return null;
  if (tree === "none") return "none";
  const mergeBase = await git(["merge-base", ref, head], cwd);
  if (mergeBase.code === 1) return `${tree}:none`;
  if (mergeBase.code !== 0) return null;
  const baseTree = await treeOf(git, cwd, mergeBase.stdout.trim());
  return baseTree === null ? null : `${tree}:${baseTree}`;
}

/**
 * What a step that diffs `head` against its base can read of that base
 * (docs/notes/2026-11-25-skip-a-batch-z7.md): for the PR's base branch and
 * origin's default branch, both the local branch and origin's copy, the
 * branch's tree and the tree of its merge base with `head`. Two verifications
 * with the same head tree and the same key see the same changed files however
 * a step diffs (two dots or three, local or origin). Null when git could not
 * say: then nothing is reused.
 */
export async function baseKey(git: GitRunner, cwd: string, head: string, base: string | null): Promise<string | null> {
  const fallback = await defaultBranch(git, cwd);
  const branches = [...new Set([base ?? fallback, fallback])].toSorted();
  const parts: string[] = [];
  for (const branch of branches) {
    for (const ref of [`refs/heads/${branch}`, `${ORIGIN}${branch}`]) {
      const key = await refKey(git, cwd, ref, head);
      if (key === null) return null;
      parts.push(`${ref}=${key}`);
    }
  }
  return parts.join(" ");
}

/** The tree of a commit, or null when git cannot read it. */
export async function commitTree(git: GitRunner, cwd: string, commit: string): Promise<string | null> {
  const tree = await treeOf(git, cwd, commit);
  return tree === "none" ? null : tree;
}

/**
 * The files the head changed since it left its base (the merge base of the two),
 * renames listed as a deletion and an addition so both paths count. Read once per
 * verification, in its worktree. Why not, when git cannot say.
 */
export async function changedSinceBase(git: GitRunner, cwd: string, base: string | null): Promise<ChangedFiles> {
  const ref = await baseRef(git, cwd, base);
  const shown = ref.replace(/^refs\/remotes\//, "");
  const mergeBase = await git(["merge-base", ref, "HEAD"], cwd);
  if (mergeBase.code !== 0) return { error: `no merge base with ${shown}: ${mergeBase.stderr.trim() || `exit ${mergeBase.code}`}` };
  return filesSince(git, cwd, mergeBase.stdout.trim(), shown);
}

/**
 * The files HEAD changed since `from`, renames as a deletion and an addition; with `presentOnly`, only those
 * HEAD has (added or modified). `shown` names `from` in an error and in the result's `base`.
 */
export async function filesSince(git: GitRunner, cwd: string, from: string, shown: string, presentOnly = false): Promise<ChangedFiles> {
  const diff = await git(["diff", "--name-only", "--no-renames", ...(presentOnly ? ["--diff-filter=AM"] : []), "-z", from, "HEAD"], cwd);
  if (diff.code !== 0) return { error: `git diff against ${shown} failed: ${diff.stderr.trim() || `exit ${diff.code}`}` };
  return { files: diff.stdout.split("\0").filter((f) => f.length > 0), base: shown };
}

/**
 * Where HEAD left its base: the newer of its merge bases with origin's copy of the base branch and with the local
 * branch, so a stale copy on either side (an unfetched origin, a local branch not yet fast-forwarded) never widens
 * the diff; origin's when the two diverge. Why not, when neither has one (a local-only project may have no origin).
 */
export async function mergeBaseOf(git: GitRunner, cwd: string, base: string | null): Promise<{ sha: string; base: string } | { error: string }> {
  const ref = await baseRef(git, cwd, base);
  const tried: string[] = [];
  const found: { sha: string; base: string }[] = [];
  for (const candidate of [ref, `refs/heads/${ref.slice(ORIGIN.length)}`]) {
    const shown = candidate.replace(/^refs\/(remotes|heads)\//, "");
    const out = await git(["merge-base", candidate, "HEAD"], cwd);
    if (out.code === 0) found.push({ sha: out.stdout.trim(), base: shown });
    else tried.push(`${shown}: ${out.stderr.trim() || `exit ${out.code}`}`);
  }
  const [preferred, other] = found;
  if (!preferred) return { error: `no merge base (${tried.join("; ")})` };
  if (!other || other.sha === preferred.sha) return preferred;
  const otherNewer = await git(["merge-base", "--is-ancestor", preferred.sha, other.sha], cwd);
  return otherNewer.code === 0 ? other : preferred;
}

/**
 * The files HEAD changed since it left its base (mergeBaseOf), renames as a deletion and an addition; with
 * `presentOnly`, only those HEAD has (added or modified). Why not, when git cannot say.
 */
export async function changedSinceFork(git: GitRunner, cwd: string, base: string, presentOnly = false): Promise<ChangedFiles> {
  const fork = await mergeBaseOf(git, cwd, base);
  if ("error" in fork) return fork;
  return filesSince(git, cwd, fork.sha, fork.base, presentOnly);
}

/**
 * The files a worktree changed since it left its base: what HEAD committed (changedSinceFork), tracked files not yet
 * committed, and untracked files git does not ignore; renames list both paths. Why not, when any of the three reads
 * fails: a partial list would read as fewer changes than there are.
 */
export async function changedInWorktree(git: GitRunner, cwd: string, base: string): Promise<ChangedFiles> {
  const committed = await changedSinceFork(git, cwd, base);
  if ("error" in committed) return committed;
  const files = new Set(committed.files);
  for (const args of [["diff", "--name-only", "--no-renames", "-z", "HEAD"], ["ls-files", "--others", "--exclude-standard", "-z"]]) {
    const out = await git(args, cwd);
    if (out.code !== 0) return { error: `git ${args[0]} failed: ${out.stderr.trim() || `exit ${out.code}`}` };
    for (const file of out.stdout.split("\0").filter((f) => f.length > 0)) files.add(file);
  }
  return { files: [...files].toSorted(), base: committed.base };
}

/** How long the git commands that read a worktree's changed files get together: the scheduler's pass waits on them. */
const SHARED_DEADLINE_MS = 30_000;

/**
 * git under one deadline for every command of a read: each gets the time left, and one that starts with
 * none left fails as a cut-off command does (code 124). `runner` makes a git runner with a timeout.
 */
export function withSharedDeadline(runner: (timeoutMs: number) => GitRunner, clock: () => number = () => performance.now()): GitRunner {
  const endsAt = clock() + SHARED_DEADLINE_MS;
  return async (args, cwd, input) => {
    const left = Math.ceil(endsAt - clock());
    if (left <= 0) return { code: TIMED_OUT, stdout: "", stderr: `git did not finish within ${SHARED_DEADLINE_MS / 1000} s` };
    return runner(left)(args, cwd, input);
  };
}

/**
 * The lines HEAD added and removed in `paths` since it left its base (mergeBaseOf), summed over them. Why not, when git
 * cannot say or a path is binary (git reports no line counts for it).
 */
export async function lineCountsSinceFork(git: GitRunner, cwd: string, base: string, paths: readonly string[]): Promise<{ added: number; removed: number } | { error: string }> {
  const fork = await mergeBaseOf(git, cwd, base);
  if ("error" in fork) return fork;
  const diff = await git(["diff", "--numstat", "--no-renames", "--ignore-cr-at-eol", fork.sha, "HEAD", "--", ...paths], cwd);
  if (diff.code !== 0) return { error: `git diff against ${fork.base} failed: ${diff.stderr.trim() || `exit ${diff.code}`}` };
  const counts = { added: 0, removed: 0 };
  for (const row of diff.stdout.split("\n").filter((line) => line.length > 0)) {
    const [added, removed, path] = row.split("\t");
    if (added === "-" || removed === "-") return { error: `${path} is binary: its lines cannot be counted` };
    counts.added += Number(added);
    counts.removed += Number(removed);
  }
  return counts;
}
