import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { flowrynCheckout } from "../../src/build-stamp.ts";
import { sameCheckout } from "../../src/util/checkout.ts";

/** Flowryn's own checkout is recognised from a path, however the project was registered. */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function git(cwd: string, args: string[]): void {
  const r = Bun.spawnSync(["git", ...args], { cwd, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
}

function tempDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "checkout-")));
  dirs.push(dir);
  return dir;
}

function repo(): string {
  const dir = join(tempDir(), "repo");
  mkdirSync(dir);
  git(dir, ["init", "-q"]);
  git(dir, ["commit", "-q", "--allow-empty", "-m", "init"]);
  return dir;
}

describe("sameCheckout", () => {
  test("equal paths, with a trailing slash, and through a symlink either way", () => {
    const dir = repo();
    const link = join(tempDir(), "link");
    symlinkSync(dir, link);
    expect(sameCheckout(dir, dir)).toBe(true);
    expect(sameCheckout(`${dir}/`, dir)).toBe(true);
    expect(sameCheckout(link, dir)).toBe(true);
    expect(sameCheckout(dir, link)).toBe(true);
  });

  test("a worktree of the project is the project's checkout; another repo's is not", () => {
    const dir = repo();
    const other = repo();
    const worktree = join(tempDir(), "wt");
    git(dir, ["worktree", "add", "-q", "-b", "feature", worktree]);
    expect(sameCheckout(dir, worktree)).toBe(true);
    expect(sameCheckout(other, worktree)).toBe(false);
  });

  test("a relative gitdir line resolves against the checkout, not the process cwd", () => {
    const dir = repo();
    const worktree = join(tempDir(), "wt");
    git(dir, ["worktree", "add", "-q", "-b", "feature", worktree]);
    const absolute = readFileSync(join(worktree, ".git"), "utf8").replace(/^gitdir:\s*/, "").trim();
    writeFileSync(join(worktree, ".git"), `gitdir: ${relative(worktree, absolute)}\n`);
    expect(sameCheckout(dir, worktree)).toBe(true);
  });

  test("a project with a similar prefix is not matched", () => {
    const dir = repo();
    const worktree = join(tempDir(), "wt");
    git(dir, ["worktree", "add", "-q", "-b", "feature", worktree]);
    const sibling = `${dir}-2`;
    mkdirSync(sibling);
    expect(sameCheckout(sibling, worktree)).toBe(false);
  });

  test("a missing path on either side is false, and a garbled .git file is false", () => {
    const dir = repo();
    const missing = join(tempDir(), "missing");
    expect(sameCheckout(missing, dir)).toBe(false);
    expect(sameCheckout(dir, missing)).toBe(false);
    const garbled = tempDir();
    writeFileSync(join(garbled, ".git"), "nonsense\n");
    expect(sameCheckout(dir, garbled)).toBe(false);
  });
});

describe("flowrynCheckout", () => {
  test("without a build stamp it is this source tree's root", () => {
    const checkout = flowrynCheckout();
    expect(checkout).not.toBeNull();
    const pkg = JSON.parse(readFileSync(join(checkout!, "package.json"), "utf8"));
    expect(pkg.name).toBe("flowryn");
  });
});
