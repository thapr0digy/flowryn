import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseConfig } from "../../src/config/config.ts";
import { migrate, openDb, tx, type Db } from "../../src/db/db.ts";
import { insertProject } from "../../src/lifecycle/projects.ts";
import { gitRunner } from "../../src/policy/git.ts";
import { mergeCheckRef } from "../../src/policy/merge-check.ts";
import { grantJobLease } from "../../src/sched/pools.ts";
import type { VerifyConfig } from "../../src/verify/config.ts";
import { verifyPolicyId } from "../../src/verify/policy.ts";
import { insertRequest } from "../../src/verify/queue.ts";
import { behindBaseOnly } from "../../src/verify/route.ts";
import { mergeInStore } from "../../src/verify/object-merge.ts";
import { initialSteps, mergeCheckPin, ownPath, pruneDirs, recoverVerifications, runVerification, slotPath, stopVerifications, type VerifyDeps } from "../../src/verify/runner.ts";
import { admitRequest } from "../../src/verify/start.ts";
import { getVerification, insertVerification, type Verification } from "../../src/verify/store.ts";
import { projectAt } from "../helpers/scratch-git.ts";

/**
 * Reusable verify checkouts (docs/notes/2026-11-24-verifies-reuse-one-a6.md): a verification runs
 * in its project's lowest free slot, <root>/slots/<project>/<k>, reset to exactly its head before
 * the steps run and cleaned after; a slot that cannot be made clean is bypassed for a checkout of
 * its own. Real git, real worktrees, real shell steps.
 */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    // A test leaves a read-only directory behind on purpose; make it removable.
    Bun.spawnSync(["chmod", "-R", "u+w", dir]);
    rmSync(dir, { recursive: true, force: true });
  }
});

const CAPS = { validation: 5 };

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "fl-slots-"));
  dirs.push(dir);
  return dir;
}

function git(cwd: string, args: string[]): string {
  const r = Bun.spawnSync(["git", ...args], { cwd, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
  return r.stdout.toString().trim();
}

interface Fixture {
  db: Db;
  deps: VerifyDeps;
  repo: string;
  root: string;
  /** Two commits with different trees: `one` has one.txt, `two` has two.txt; both ignore .env. */
  one: string;
  two: string;
  admit(steps: string[], head: string, pr?: number): Verification;
  run(v: Verification): Promise<Verification>;
}

function fixture(): Fixture {
  const dir = tempDir();
  const repo = join(dir, "repo");
  mkdirSync(repo);
  git(repo, ["init", "-q", "-b", "main"]);
  writeFileSync(join(repo, "README.md"), "fixture\n");
  writeFileSync(join(repo, ".gitignore"), ".env\n");
  writeFileSync(join(repo, "one.txt"), "1\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-q", "-m", "one"]);
  const one = git(repo, ["rev-parse", "HEAD"]);
  git(repo, ["rm", "-q", "one.txt"]);
  writeFileSync(join(repo, "two.txt"), "2\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-q", "-m", "two"]);
  const two = git(repo, ["rev-parse", "HEAD"]);
  const db = openDb(join(dir, "flowryn.db"));
  migrate(db);
  const root = join(dir, "state", "verify");
  const deps: VerifyDeps = { db, git: gitRunner("git", 30_000), now: Date.now, log: () => {}, root };
  return {
    db,
    deps,
    repo,
    root,
    one,
    two,
    admit(steps, head, pr = 1) {
      return tx(db, () => {
        const config: VerifyConfig = { steps, review: null, binary: null, timeout_ms: 60_000, step_timeout_ms: null };
        const request = insertRequest(db, { project_id: "web", pr_url: `https://github.com/acme/web/pull/${pr}`, task_id: null, head_sha: head, policy_id: verifyPolicyId(config), pr_number: pr, head_ref: "flowryn/t", worktree: null, source: "auto", path: null, now: Date.now() });
        return admitRequest(db, request, config, CAPS, root, repo, Date.now());
      });
    },
    async run(v) {
      await runVerification(deps, v, { prNumber: 1, headRef: "flowryn/t", binary: null, timeoutMs: 60_000, path: null }, { PATH: process.env.PATH, HOME: process.env.HOME });
      return getVerification(db, v.id)!;
    },
  };
}

function events(db: Db, kind: string): Record<string, unknown>[] {
  return (db.query("SELECT payload FROM events WHERE kind = ?1 ORDER BY seq").all(kind) as { payload: string }[]).map((e) => JSON.parse(e.payload) as Record<string, unknown>);
}

function releasing(f: Fixture, commands: string[]): void {
  f.deps.config = () => parseConfig(`data_dir = "/tmp/d"\nstate_dir = "/tmp/s"\n[projects.web]\nrelease = ${JSON.stringify(commands)}\n`, "/h");
}

function script(path: string, body: string): string {
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

/** What a later verify must not find: an untracked file, an ignored secret, a nested repository, an edited tracked file. */
const LEAVE_BEHIND = "echo secret > .env && echo junk > untracked.txt && mkdir nested && git -C nested init -q && echo edited >> README.md";
/** The step that proves it is exactly a fresh checkout of `two`. */
const SEES_NOTHING = 'test ! -e .env && test ! -e untracked.txt && test ! -e nested && test ! -e one.txt && test -f two.txt && test "$(cat README.md)" = fixture && test -z "$(git status --porcelain --ignored --untracked-files=all)"';

/** Plant what a crashed verify would leave in an idle slot. */
function plant(slot: string): void {
  writeFileSync(join(slot, ".env"), "secret\n");
  writeFileSync(join(slot, "untracked.txt"), "junk\n");
  writeFileSync(join(slot, "README.md"), "edited\n");
  mkdirSync(join(slot, "nested"));
  git(join(slot, "nested"), ["init", "-q"]);
}

describe("slot checkouts", () => {
  test("assumption: two consecutive verifies of different trees share the slot's absolute path and the second sees nothing of the first", async () => {
    const f = fixture();
    const first = await f.run(f.admit([LEAVE_BEHIND], f.one));
    expect(first.state).toBe("passed");
    const second = await f.run(f.admit([SEES_NOTHING], f.two, 2));
    expect(second.state).toBe("passed");
    expect(first.worktree_path).toBe(slotPath(f.root, "web", 0));
    expect(second.worktree_path).toBe(first.worktree_path);
    // The slot stays, cleaned down to the tracked tree, for the next one.
    expect(git(second.worktree_path, ["status", "--porcelain", "--ignored", "--untracked-files=all"])).toBe("");
  }, 30_000);

  test("assumption: leftovers in an idle slot (a crash's) are reset away before the steps run", async () => {
    const f = fixture();
    const first = await f.run(f.admit(["true"], f.one));
    plant(first.worktree_path);
    const second = await f.run(f.admit([SEES_NOTHING], f.two, 2));
    expect(second).toMatchObject({ state: "passed", worktree_path: first.worktree_path });
  }, 30_000);

  test("assumption: concurrent admissions get different slots; once both end, the next takes slot 0", async () => {
    const f = fixture();
    const a = f.admit(["true"], f.one, 1);
    const b = f.admit(["true"], f.two, 2);
    expect([a.worktree_path, b.worktree_path]).toEqual([slotPath(f.root, "web", 0), slotPath(f.root, "web", 1)]);
    await Promise.all([f.run(a), f.run(b)]);
    expect(f.admit(["true"], f.one, 3).worktree_path).toBe(slotPath(f.root, "web", 0));
  }, 30_000);

  test("a crashed verify's slot is free after startup recovery and its next user resets it", async () => {
    const f = fixture();
    const slot = slotPath(f.root, "web", 0);
    const v = tx(f.db, () => {
      const row = insertVerification(f.db, { project_id: "web", pr_url: "https://github.com/acme/web/pull/1", task_id: null, head_sha: f.one, steps: initialSteps(["sleep 30"]), policy_id: verifyPolicyId({ steps: ["sleep 30"], binary: null }), dir: (id) => join(f.root, id), worktree: () => slot, project_path: f.repo, source: "cli", now: Date.now() });
      grantJobLease(f.db, { kind: "verify", id: row.id, taskId: null }, "validation", CAPS, Date.now());
      return row;
    });
    mkdirSync(v.dir, { recursive: true });
    git(f.repo, ["worktree", "add", "--detach", slot, f.one]);
    plant(slot);
    expect(await recoverVerifications(f.deps)).toBe(1);
    const next = await f.run(f.admit([SEES_NOTHING], f.two, 3));
    expect(next).toMatchObject({ state: "passed", worktree_path: slot });
  }, 30_000);

  test("a crashed verify that had fallen back to its own checkout has it removed at recovery: only a slot is resumed", async () => {
    const f = fixture();
    const v = tx(f.db, () => {
      const row = insertVerification(f.db, { project_id: "web", pr_url: "https://github.com/acme/web/pull/1", task_id: null, head_sha: f.one, steps: initialSteps(["sleep 30"]), policy_id: verifyPolicyId({ steps: ["sleep 30"], binary: null }), dir: (id) => join(f.root, id), worktree: (id) => join(f.root, id, "wt"), project_path: f.repo, source: "cli", now: Date.now() });
      grantJobLease(f.db, { kind: "verify", id: row.id, taskId: null }, "validation", CAPS, Date.now());
      return row;
    });
    mkdirSync(v.dir, { recursive: true });
    git(f.repo, ["worktree", "add", "--detach", v.worktree_path, f.one]);
    expect(await recoverVerifications(f.deps)).toBe(1);
    expect(getVerification(f.db, v.id)!.state).toBe("error");
    expect(existsSync(v.worktree_path)).toBe(false);
    expect(git(f.repo, ["worktree", "list", "--porcelain"])).not.toContain(v.worktree_path);
  }, 30_000);

  test("assumption: after a clean end the release runs only at the end of each use", async () => {
    const f = fixture();
    const out = tempDir();
    const seen = join(out, "seen.log");
    releasing(f, [script(join(out, "release"), `echo "$(pwd) $(git rev-parse HEAD)" >> ${seen}`)]);
    await f.run(f.admit(["true"], f.one));
    await f.run(f.admit(["true"], f.two, 2));
    const slot = realpathSync(slotPath(f.root, "web", 0));
    expect(readFileSync(seen, "utf8").trim().split("\n")).toEqual([`${slot} ${f.one}`, `${slot} ${f.two}`]);
  }, 30_000);

  test("a release that needs an ignored file the steps made keeps the slot from one verify to the next", async () => {
    const f = fixture();
    const out = tempDir();
    releasing(f, [script(join(out, "release"), "test -f .env")]);
    const first = await f.run(f.admit(["echo built > .env"], f.one));
    const second = await f.run(f.admit(["echo built > .env"], f.two, 2));
    expect([first.state, second.state]).toEqual(["passed", "passed"]);
    expect(second.worktree_path).toBe(slotPath(f.root, "web", 0));
    expect(events(f.db, "verify.release_failed")).toEqual([]);
    expect(events(f.db, "verify.slot_fallback")).toEqual([]);
  }, 30_000);

  test("after a failed end release the slot keeps its tree, and the next use's start release runs there and keeps the slot", async () => {
    const f = fixture();
    const out = tempDir();
    const seen = join(out, "seen.log");
    const failing = join(out, "fail");
    writeFileSync(failing, "");
    releasing(f, [script(join(out, "release"), `echo "$(git rev-parse HEAD)" >> ${seen}; test -f .env && test ! -e ${failing}`)]);
    const first = await f.run(f.admit(["echo built > .env"], f.one));
    expect(readFileSync(join(first.worktree_path, ".env"), "utf8")).toBe("built\n");
    rmSync(failing);
    const v = await f.run(f.admit([`${SEES_NOTHING} && echo built > .env`], f.two, 2));
    expect(v).toMatchObject({ state: "passed", worktree_path: slotPath(f.root, "web", 0) });
    expect(readFileSync(seen, "utf8").trim().split("\n")).toEqual([f.one, f.one, f.two]);
    expect(events(f.db, "verify.slot_fallback")).toEqual([]);
  }, 30_000);

  test("a daemon stop before the slot is prepared leaves it as it was: the next verify uses it without a start release", async () => {
    const f = fixture();
    const out = tempDir();
    releasing(f, [script(join(out, "release"), "test -f .env")]);
    await f.run(f.admit(["echo built > .env"], f.one));
    const realGit = f.deps.git;
    f.deps.git = async (args, cwd) => {
      if (args[0] === "fetch") stopVerifications();
      return realGit(args, cwd);
    };
    const stopped = await f.run(f.admit(["echo built > .env"], "0".repeat(40), 2));
    f.deps.git = realGit;
    expect(stopped.state).toBe("error");
    const next = await f.run(f.admit([`${SEES_NOTHING} && echo built > .env`], f.two, 3));
    expect(next).toMatchObject({ state: "passed", worktree_path: slotPath(f.root, "web", 0) });
    expect(events(f.db, "verify.release_failed")).toEqual([]);
    expect(events(f.db, "verify.slot_fallback")).toEqual([]);
  }, 30_000);

  test("a finished verify that never touched its slot is left alone at recovery: no release, no clean", async () => {
    const f = fixture();
    const out = tempDir();
    const seen = join(out, "seen.log");
    releasing(f, [script(join(out, "release"), `echo "$(git rev-parse HEAD)" >> ${seen}`)]);
    const first = await f.run(f.admit(["true"], f.one));
    const v = tx(f.db, () => {
      const row = insertVerification(f.db, { project_id: "web", pr_url: "https://github.com/acme/web/pull/2", task_id: null, head_sha: f.two, steps: initialSteps(["true"]), policy_id: verifyPolicyId({ steps: ["true"], binary: null }), dir: (id) => join(f.root, id), worktree: () => first.worktree_path, project_path: f.repo, source: "cli", now: Date.now() });
      grantJobLease(f.db, { kind: "verify", id: row.id, taskId: null }, "validation", CAPS, Date.now());
      f.db.query("UPDATE verifications SET state = 'error', detail = 'the head is missing', finished_at = 1 WHERE id = ?1").run(row.id);
      return row;
    });
    writeFileSync(join(first.worktree_path, "untracked.txt"), "junk\n");
    expect(await recoverVerifications(f.deps)).toBe(0);
    expect(getVerification(f.db, v.id)!.state).toBe("error");
    expect(existsSync(join(first.worktree_path, "untracked.txt"))).toBe(true);
    expect(readFileSync(seen, "utf8").trim().split("\n")).toEqual([f.one]);
  }, 30_000);

  test("a verify stopped after it released and reset the slot, before any step, clears a failed release: the next one keeps the slot", async () => {
    const f = fixture();
    const out = tempDir();
    const failing = join(out, "fail");
    writeFileSync(failing, "");
    releasing(f, [script(join(out, "release"), `test -f .env && test ! -e ${failing}`)]);
    await f.run(f.admit(["echo built > .env"], f.one));
    expect(events(f.db, "verify.release_failed")).toHaveLength(1);
    rmSync(failing);
    const realGit = f.deps.git;
    f.deps.git = async (args, cwd) => {
      const result = await realGit(args, cwd);
      if (args[0] === "clean") stopVerifications();
      return result;
    };
    const stopped = await f.run(f.admit(["echo built > .env"], f.two, 2));
    f.deps.git = realGit;
    expect(stopped).toMatchObject({ state: "error", worktree_path: slotPath(f.root, "web", 0) });
    expect(stopped.steps.every((s) => s.state === "waiting")).toBe(true);
    const next = await f.run(f.admit([`${SEES_NOTHING} && echo built > .env`], f.two, 3));
    expect(next).toMatchObject({ state: "passed", worktree_path: slotPath(f.root, "web", 0) });
    expect(events(f.db, "verify.release_failed")).toHaveLength(1);
    expect(events(f.db, "verify.slot_fallback")).toEqual([]);
  }, 30_000);

  test("a verify records its slot released at the start, may_run before its steps, and released at its end", async () => {
    const f = fixture();
    const v = await f.run(f.admit(["true"], f.one));
    const slot = slotPath(f.root, "web", 0);
    expect(events(f.db, "verify.slot_state")).toEqual(["released", "may_run", "released"].map((services) => ({ slot, verification: v.id, services })));
  }, 30_000);

  test("a release that fails at the start bypasses the slot: the verify runs in its own checkout, with verify.slot_fallback", async () => {
    const f = fixture();
    const out = tempDir();
    releasing(f, [script(join(out, "release"), 'echo "no such container" >&2; exit 2')]);
    await f.run(f.admit(["true"], f.one));
    const v = await f.run(f.admit([SEES_NOTHING], f.two, 2));
    expect(v.state).toBe("passed");
    expect(v.worktree_path).toBe(join(v.dir, "wt"));
    expect(existsSync(v.worktree_path)).toBe(false);
    expect(events(f.db, "verify.slot_fallback")).toEqual([{ verification: v.id, slot: slotPath(f.root, "web", 0), why: expect.stringContaining("release commands failed") }]);
  }, 30_000);

  test("assumption: a read-only leftover that git clean cannot remove gets the slot recreated, proven clean", async () => {
    const f = fixture();
    const first = await f.run(f.admit(["true"], f.one));
    mkdirSync(join(first.worktree_path, "ro", "d"), { recursive: true });
    writeFileSync(join(first.worktree_path, "ro", "d", "f"), "r\n");
    Bun.spawnSync(["chmod", "-R", "a-w", join(first.worktree_path, "ro")]);
    const second = await f.run(f.admit([`test ! -e ro && ${SEES_NOTHING}`], f.two, 2));
    expect(second).toMatchObject({ state: "passed", worktree_path: first.worktree_path });
    expect(events(f.db, "verify.slot_fallback")).toEqual([]);
  }, 30_000);

  test("a slot directory that is not a checkout of the project is recreated", async () => {
    const f = fixture();
    const slot = slotPath(f.root, "web", 0);
    mkdirSync(slot, { recursive: true });
    writeFileSync(join(slot, "stray.txt"), "x\n");
    const v = await f.run(f.admit([`test ! -e stray.txt && ${SEES_NOTHING}`], f.two));
    expect(v).toMatchObject({ state: "passed", worktree_path: slot });
  }, 30_000);

  test("assumption: a symlinked slots/<project> is refused: the verify runs in its own checkout and nothing outside the root is touched", async () => {
    const f = fixture();
    const outside = tempDir();
    mkdirSync(join(outside, "0"));
    writeFileSync(join(outside, "0", "keep.txt"), "mine\n");
    mkdirSync(join(f.root, "slots"), { recursive: true });
    symlinkSync(outside, join(f.root, "slots", "web"));
    const v = await f.run(f.admit([SEES_NOTHING], f.two));
    expect(v.state).toBe("passed");
    expect(v.worktree_path).toBe(join(v.dir, "wt"));
    expect(readFileSync(join(outside, "0", "keep.txt"), "utf8")).toBe("mine\n");
    expect(events(f.db, "verify.slot_fallback")).toEqual([{ verification: v.id, slot: slotPath(f.root, "web", 0), why: expect.stringContaining("symlink") }]);
  }, 30_000);

  test("pruning old verification directories never removes a slot", async () => {
    const f = fixture();
    const v = await f.run(f.admit(["true"], f.one));
    pruneDirs(f.deps, "web", 0);
    expect(existsSync(v.dir)).toBe(false);
    expect(existsSync(v.worktree_path)).toBe(true);
  }, 30_000);
});

/**
 * A verify judges its head against the base it started with (docs/notes/2026-12-21-an-auto-merge-vh.md): any fetch
 * in the project (a worker's, the daemon's) moves the project's origin/main, and a slot that shared the project's
 * refs saw it move between two steps. A gate as appsec-signal's `base-merged`, then a step that moves the project's
 * origin/main as a concurrent fetch would.
 */
const GUARD = 'git merge-base --is-ancestor origin/main HEAD || { echo "make lint-changed: HEAD lacks $(git rev-list --count HEAD..origin/main) commits of origin/main: git merge origin/main (never rebase), then rerun" >&2; exit 2; }';

/** A commit after `two` on no branch: main as another PR's landing moved it. */
function landed(f: Fixture): string {
  return git(f.repo, ["commit-tree", `${f.two}^{tree}`, "-p", f.two, "-m", "landed"]);
}

/** Main moved on in the project before a check starts: origin/main and the local main both at a commit after `two`. */
function mainLanded(f: Fixture): string {
  const moved = landed(f);
  git(f.repo, ["update-ref", "refs/remotes/origin/main", moved]);
  git(f.repo, ["update-ref", "refs/heads/main", moved]);
  return moved;
}

describe("the base a verify judges against", () => {
  test("origin/main moving in the project while the verify runs does not fail the gate", async () => {
    const f = fixture();
    git(f.repo, ["update-ref", "refs/remotes/origin/main", f.two]);
    git(f.repo, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
    const moved = landed(f);
    // origin/HEAD stays the symbolic ref that names origin's default branch (src/verify/changed.ts reads it).
    const symbolic = 'test "$(git symbolic-ref refs/remotes/origin/HEAD)" = refs/remotes/origin/main';
    const v = await f.run(f.admit([GUARD, `git -C '${f.repo}' update-ref refs/remotes/origin/main ${moved}`, GUARD, symbolic], f.two));
    expect(v.steps.map((s) => s.state)).toEqual(["passed", "passed", "passed", "passed"]);
    expect(v.state).toBe("passed");
    // The project's own ref moved; the verify's copy stayed at the base it started with.
    expect(git(f.repo, ["rev-parse", "refs/remotes/origin/main"])).toBe(moved);
  }, 30_000);

  test("a head behind origin/main when the verify starts still fails the gate, with the line the auto-merge reads", async () => {
    const f = fixture();
    git(f.repo, ["update-ref", "refs/remotes/origin/main", landed(f)]);
    const v = await f.run(f.admit([GUARD], f.two));
    expect(v.state).toBe("failed");
    expect(behindBaseOnly(v, "main")).toBe(true);
  }, 30_000);

  test("a reused slot takes the project's refs as they are at its next start", async () => {
    const f = fixture();
    git(f.repo, ["update-ref", "refs/remotes/origin/main", f.one]);
    expect((await f.run(f.admit([GUARD], f.two))).state).toBe("passed");
    git(f.repo, ["update-ref", "refs/remotes/origin/main", landed(f)]);
    const next = await f.run(f.admit([GUARD], f.two, 2));
    expect(next).toMatchObject({ state: "failed", worktree_path: slotPath(f.root, "web", 0) });
  }, 30_000);

  test("a slot made before this change, a worktree of the project, is recreated as a repository of its own", async () => {
    const f = fixture();
    const slot = slotPath(f.root, "web", 0);
    mkdirSync(join(f.root, "slots", "web"), { recursive: true });
    git(f.repo, ["worktree", "add", "--detach", slot, f.one]);
    git(f.repo, ["update-ref", "refs/remotes/origin/main", f.two]);
    const moved = landed(f);
    const v = await f.run(f.admit([`git -C '${f.repo}' update-ref refs/remotes/origin/main ${moved}`, GUARD, SEES_NOTHING], f.two));
    expect(v).toMatchObject({ state: "passed", worktree_path: slot });
    expect(git(f.repo, ["worktree", "list", "--porcelain"])).not.toContain(slot);
  }, 30_000);

  test("a slot made before this change whose services may run is released in that tree before it is recreated", async () => {
    const f = fixture();
    const out = tempDir();
    const seen = join(out, "seen.log");
    const slot = slotPath(f.root, "web", 0);
    mkdirSync(join(f.root, "slots", "web"), { recursive: true });
    git(f.repo, ["worktree", "add", "--detach", slot, f.one]);
    writeFileSync(join(slot, ".env"), "started\n");
    releasing(f, [script(join(out, "release"), `echo "$(pwd) $(git rev-parse HEAD) $(cat .env 2>/dev/null)" >> ${seen}`)]);
    const v = await f.run(f.admit([SEES_NOTHING], f.two));
    expect(v).toMatchObject({ state: "passed", worktree_path: slot });
    const real = realpathSync(slot);
    expect(readFileSync(seen, "utf8").trim().split("\n")).toEqual([`${real} ${f.one} started`, `${real} ${f.two}`]);
  }, 30_000);

  test("a slot made before this change whose release fails is not used", async () => {
    const f = fixture();
    const out = tempDir();
    const slot = slotPath(f.root, "web", 0);
    mkdirSync(join(f.root, "slots", "web"), { recursive: true });
    git(f.repo, ["worktree", "add", "--detach", slot, f.one]);
    releasing(f, [script(join(out, "release"), `test "$(pwd)" != "${realpathSync(slot)}"`)]);
    const v = await f.run(f.admit(["true"], f.two));
    expect(v.worktree_path).not.toBe(slot);
    expect(events(f.db, "verify.slot_fallback")).toEqual([{ verification: v.id, slot, why: expect.stringContaining("release commands failed") }]);
  }, 30_000);
});

/**
 * A merge check (docs/notes/2026-12-28-an-auto-merge-gi.md): its head is the PR head merged into main M in the object
 * store, main first. Main lands commits while it waits in the queue; its checkout's main is pinned to M, the merge's
 * own first parent, so a gate comparing HEAD with origin/main judges the merge it was given.
 */
describe("the main a merge check judges against", () => {
  const PR = "https://github.com/acme/web/pull/1";

  /** M = `two` is origin/main and main; the PR branch left `one`, so it lacks `two`; the merge check's head merges it into M. */
  async function mergeFixture(): Promise<Fixture & { branch: string; merge: string; checkMerge(steps: string[], head?: string): Verification }> {
    const f = fixture();
    tx(f.db, () => insertProject(f.db, projectAt(f.repo)));
    git(f.repo, ["update-ref", "refs/remotes/origin/main", f.two]);
    git(f.repo, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
    const branch = git(f.repo, ["commit-tree", `${f.one}^{tree}`, "-p", f.one, "-m", "the PR"]);
    const built = await mergeInStore(f.deps.git, f.repo, f.two, branch, "Merge check");
    if (!("head" in built)) throw new Error(`merge not built: ${JSON.stringify(built)}`);
    const checkMerge = (steps: string[], head = built.head) =>
      tx(f.db, () => {
        const config: VerifyConfig = { steps, review: null, binary: null, timeout_ms: 60_000, step_timeout_ms: null };
        const request = insertRequest(f.db, { project_id: "web", pr_url: mergeCheckRef(PR), task_id: null, head_sha: head, policy_id: verifyPolicyId(config), pr_number: null, head_ref: null, worktree: null, source: "auto", path: null, now: Date.now() });
        return admitRequest(f.db, request, config, CAPS, f.root, f.repo, Date.now());
      });
    return { ...f, branch, merge: built.head, checkMerge };
  }

  test("a merge check passes the gate when main moved while it waited: its main is the one it merged", async () => {
    const f = await mergeFixture();
    const moved = mainLanded(f);
    const pinned = `test "$(git rev-parse origin/main)" = ${f.two} && test "$(git rev-parse refs/heads/main)" = ${f.two} && test "$(git symbolic-ref refs/remotes/origin/HEAD)" = refs/remotes/origin/main`;
    const v = await f.run(f.checkMerge([GUARD, pinned]));
    expect(v.steps.map((s) => s.state)).toEqual(["passed", "passed"]);
    expect(v.state).toBe("passed");
    // Only the check's own copy is pinned; the project's refs stay where main moved.
    expect(git(f.repo, ["rev-parse", "refs/remotes/origin/main"])).toBe(moved);
  }, 30_000);

  test("a pinned merge check's pass is never reused: its steps saw a base other than the project's refs", async () => {
    const f = await mergeFixture();
    f.deps.build = "build-1";
    mainLanded(f);
    const check = await f.run(f.checkMerge([GUARD]));
    expect(check).toMatchObject({ state: "passed", tree_sha: null, base_key: null, reused_from: null });
    // A plain verify of the same tree, under the same steps, runs them and fails behind the moved main.
    const plain = await f.run(f.admit([GUARD], f.merge));
    expect(plain).toMatchObject({ state: "failed", reused_from: null });
  }, 30_000);

  test("a reused slot pins a merge check's main too", async () => {
    const f = await mergeFixture();
    expect((await f.run(f.admit([GUARD], f.two))).state).toBe("passed");
    mainLanded(f);
    const v = await f.run(f.checkMerge([GUARD]));
    expect(v).toMatchObject({ state: "passed", worktree_path: slotPath(f.root, "web", 0) });
  }, 30_000);

  test("a plain PR verify is never pinned: the same merge head behind a moved main fails the gate", async () => {
    const f = await mergeFixture();
    mainLanded(f);
    const v = await f.run(f.admit([GUARD], f.merge));
    expect(v.state).toBe("failed");
    expect(behindBaseOnly(v, "main")).toBe(true);
  }, 30_000);

  test("a branch missing a commit of main still fails the gate", async () => {
    const f = await mergeFixture();
    const v = await f.run(f.admit([GUARD], f.branch));
    expect(v.state).toBe("failed");
    expect(behindBaseOnly(v, "main")).toBe(true);
  }, 30_000);

  test("assumption: a merge check's head is a two-parent merge; any other head ends as an error naming it", async () => {
    const f = await mergeFixture();
    const v = await f.run(f.checkMerge([GUARD], f.two));
    expect(v.state).toBe("error");
    expect(v.detail).toBe(`merge check head ${f.two.slice(0, 8)} is not a merge of main and the PR head: it has 1 parent`);
    expect(v.steps.map((s) => s.state)).toEqual(["waiting"]);
  }, 30_000);

  test("assumption: the merge check's first parent is the main it was built on", async () => {
    const f = await mergeFixture();
    expect(await mergeCheckPin(f.deps, { pr_url: mergeCheckRef(PR), project_id: "web", project_path: f.repo, head_sha: f.merge })).toEqual({ branch: "main", sha: f.two });
    expect(await mergeCheckPin(f.deps, { pr_url: PR, project_id: "web", project_path: f.repo, head_sha: f.merge })).toBeNull();
    expect(await mergeCheckPin(f.deps, { pr_url: mergeCheckRef(PR), project_id: "gone", project_path: f.repo, head_sha: f.merge })).toEqual({ error: "project gone is gone" });
  }, 30_000);
});

describe("the cleanup guard", () => {
  test("it names a verification's own directory, its own checkout and a slot, nothing else", () => {
    const root = join(tempDir(), "verify");
    for (const ok of ["v1", "v12/wt", "slots/web/0", "slots/v12/3"]) expect(ownPath(root, join(root, ok), ok.includes("/") ? "wt" : "dir")).toBe(true);
    for (const bad of ["slots/web/0/..", "slots/../x/0", "slots/Web/0", "slots/web/x", "slots/web", "slots/web/0/wt", "v1/wt/..", "x/v1/wt"]) expect(ownPath(root, `${root}/${bad}`, "wt")).toBe(false);
    expect(ownPath(root, "/elsewhere/slots/web/0", "wt")).toBe(false);
    expect(ownPath(root, `${root}/slots/web/0`, "dir")).toBe(false);
  });

  test("assumption: a symlink anywhere below the root is refused, never followed", () => {
    const root = join(tempDir(), "verify");
    const outside = tempDir();
    mkdirSync(join(outside, "0"));
    mkdirSync(join(root, "slots", "api"), { recursive: true });
    symlinkSync(outside, join(root, "slots", "web"));
    symlinkSync(join(outside, "0"), join(root, "slots", "api", "0"));
    symlinkSync(outside, join(root, "v7"));
    expect(ownPath(root, join(root, "slots", "web", "0"), "wt")).toBe(false);
    expect(ownPath(root, join(root, "slots", "api", "0"), "wt")).toBe(false);
    expect(ownPath(root, join(root, "v7"), "dir")).toBe(false);
    expect(ownPath(root, join(root, "v7", "wt"), "wt")).toBe(false);
    // A real directory, or one not made yet, is fine.
    expect(ownPath(root, join(root, "slots", "api", "1"), "wt")).toBe(true);
  });
});
