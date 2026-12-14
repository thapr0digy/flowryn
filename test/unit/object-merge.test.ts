import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitRunner } from "../../src/policy/git.ts";
import type { GitRunner } from "../../src/policy/landed.ts";
import { mergeInStore, mergeTreeOf } from "../../src/verify/object-merge.ts";
import { GIT_ENV, scratchRepos, sh } from "../helpers/scratch-git.ts";

/**
 * `mergeTreeOf`, the one read of git's merge-tree that `mergeInStore`, the
 * landing train's base proof, the clean-merge proof and the cleanup guard
 * share: a clean merge is its tree, exit 1 a conflict with its paths, any
 * other exit an error with git's code and stderr.
 */

let dir: string;
let repo: string;
let base: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "fw-object-merge-"));
  ({ primary: repo } = scratchRepos(dir));
  base = sh(repo, ["rev-parse", "HEAD"]);
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const git = (): GitRunner => gitRunner("git", 10_000, GIT_ENV);
/** A GitRunner cut off at its deadline. */
const cutOff: GitRunner = async () => ({ code: 124, stdout: "", stderr: "timed out" });

/** A commit on a fresh branch from `base` that writes `text` into `file`. */
function branch(name: string, file: string, text: string): string {
  sh(repo, ["switch", "-q", "-c", name, base]);
  writeFileSync(join(repo, file), text);
  sh(repo, ["add", "."]);
  sh(repo, ["commit", "-q", "-m", name]);
  return sh(repo, ["rev-parse", "HEAD"]);
}

describe("mergeTreeOf", () => {
  test("a clean merge is the tree git writes, the same as git merge's", async () => {
    const left = branch("left", "left.txt", "left\n");
    const right = branch("right", "right.txt", "right\n");
    const merged = await mergeTreeOf(git(), repo, left, right);
    sh(repo, ["merge", "-q", "--no-edit", left]);
    expect(merged).toEqual({ tree: sh(repo, ["rev-parse", "HEAD^{tree}"]) });
  });

  test("a conflict names each conflicting path once", async () => {
    const left = branch("left", "a.txt", "left\n");
    const right = branch("right", "a.txt", "right\n");
    expect(await mergeTreeOf(git(), repo, left, right)).toEqual({ conflict: ["a.txt"] });
  });

  test("any other exit, such as a cut-off merge-tree, is an error with git's code and stderr, never a tree", async () => {
    expect(await mergeTreeOf(cutOff, repo, base, base)).toEqual({ error: "git merge-tree exited 124: timed out", code: 124, stderr: "timed out" });
  });
});

describe("mergeInStore", () => {
  test("commits the clean tree with both parents, and passes a conflict through", async () => {
    const left = branch("left", "left.txt", "left\n");
    const right = branch("right", "right.txt", "right\n");
    const stored = await mergeInStore(git(), repo, left, right, "merge");
    if (!("head" in stored)) throw new Error(`expected a head, got ${JSON.stringify(stored)}`);
    expect(sh(repo, ["rev-parse", `${stored.head}^1`, `${stored.head}^2`]).split("\n")).toEqual([left, right]);
    const clash = branch("clash", "left.txt", "clash\n");
    expect(await mergeInStore(git(), repo, left, clash, "merge")).toEqual({ conflict: ["left.txt"] });
  });
});
