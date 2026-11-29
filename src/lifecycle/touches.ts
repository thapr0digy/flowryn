import { FlowrynError } from "../api/errors.ts";

/**
 * A plan phase's `touches:` globs (docs/notes/2026-11-29-phase-parallel-plan-8v.md):
 * the repo-relative paths it expects to change. Two phases of one plan whose
 * touches overlap never run at once. Globs are only compared as strings here;
 * they never reach a shell, git or the filesystem.
 *
 * Syntax: `/`-separated segments; `*` (any run of characters inside a segment),
 * `?` (one character) and `**` (a whole segment: any number of segments). A
 * glob also covers everything under what it names, so `src/db` covers
 * `src/db/schema.ts`, as a git pathspec does.
 */

export const MAX_TOUCHES = 20;
export const MAX_GLOB = 200;

/** A normalised glob, or bad_args naming `where` and why. */
export function checkGlob(raw: string, where: string): string {
  const glob = raw.trim().replace(/^(\.\/)+/, "").replace(/\/{2,}/g, "/").replace(/\/+$/, "");
  const refuse = (why: string): never => {
    throw new FlowrynError("bad_args", `${where}: touches ${JSON.stringify(raw.trim())} ${why}`);
  };
  if (glob.length === 0) refuse("is empty");
  if (glob.length > MAX_GLOB) refuse(`is over ${MAX_GLOB} characters`);
  if (glob.startsWith("/")) refuse("is absolute: give a path inside the repo");
  if (/[\\[\]{}!]/.test(glob)) refuse("uses a character touches does not support (\\ [ ] { } !): use *, ? and **");
  for (const segment of glob.split("/")) {
    if (segment === "." || segment === "..") refuse("names . or ..");
    if (segment.includes("**") && segment !== "**") refuse("puts ** inside a segment: ** stands for whole segments, such as src/**/*.ts");
  }
  return glob;
}

/** A `touches:` line's value: comma- or space-separated globs, normalised and deduplicated. */
export function parseTouches(value: string, where: string): string[] {
  const globs = [...new Set(value.split(/[,\s]+/).filter(Boolean).map((g) => checkGlob(g, where)))];
  if (globs.length === 0) throw new FlowrynError("bad_args", `${where}: touches takes at least one path or glob`);
  if (globs.length > MAX_TOUCHES) throw new FlowrynError("bad_args", `${where}: touches takes at most ${MAX_TOUCHES} globs`);
  return globs;
}

/** Can one path segment match both segment patterns (with * and ?)? */
function segmentsMeet(p: string, q: string): boolean {
  const memo = new Map<number, boolean>();
  const meet = (i: number, j: number): boolean => {
    const key = i * (q.length + 1) + j;
    const known = memo.get(key);
    if (known !== undefined) return known;
    let result: boolean;
    if (p[i] === "*" && meet(i + 1, j)) result = true;
    else if (q[j] === "*" && meet(i, j + 1)) result = true;
    else if (i === p.length && j === q.length) result = true;
    else if (i === p.length || j === q.length) result = false;
    else if (p[i] === "*" && q[j] === "*") result = false; // both skipping is covered above
    else {
      const a = p[i]!;
      const b = q[j]!;
      const fits = a === "*" || b === "*" || a === "?" || b === "?" || a === b;
      result = fits && meet(a === "*" ? i : i + 1, b === "*" ? j : j + 1);
    }
    memo.set(key, result);
    return result;
  };
  return meet(0, 0);
}

/** A glob's segments, ending in `**` so it covers everything under what it names. */
function segmentsOf(glob: string): string[] {
  const segments = glob.split("/");
  return segments[segments.length - 1] === "**" ? segments : [...segments, "**"];
}

/** Is there a path both globs cover? Exact for *, ? and **. */
export function globsOverlap(a: string, b: string): boolean {
  const x = segmentsOf(a);
  const y = segmentsOf(b);
  const memo = new Map<number, boolean>();
  const meet = (i: number, j: number): boolean => {
    const key = i * (y.length + 1) + j;
    const known = memo.get(key);
    if (known !== undefined) return known;
    let result: boolean;
    if (x[i] === "**" && meet(i + 1, j)) result = true;
    else if (y[j] === "**" && meet(i, j + 1)) result = true;
    else if (i === x.length && j === y.length) result = true;
    else if (i === x.length || j === y.length) result = false;
    else if (x[i] === "**" && y[j] === "**") result = false; // a segment both ** take can be dropped: covered above
    else {
      const p = x[i]!;
      const q = y[j]!;
      result = segmentsMeet(p === "**" ? "*" : p, q === "**" ? "*" : q) && meet(p === "**" ? i : i + 1, q === "**" ? j : j + 1);
    }
    memo.set(key, result);
    return result;
  };
  return meet(0, 0);
}

/** The first pair of globs, one from each list, that overlap; null when none do. */
export function touchesOverlap(a: readonly string[], b: readonly string[]): [string, string] | null {
  for (const x of a) for (const y of b) if (globsOverlap(x, y)) return [x, y];
  return null;
}
