import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseConfig } from "../../src/config/config.ts";
import { DEFAULT_WORKFLOWS, workflowsConfig } from "../../src/config/workflows.ts";
import { migrate, openDb, tx } from "../../src/db/db.ts";
import { FAILS_BEFORE_TEXT, stageInstructions } from "../../src/lifecycle/stages.ts";
import { gitRunner } from "../../src/policy/git.ts";
import { FAILS_BEFORE_STEP, LAWS_STEP, REVIEW_STEP } from "../../src/verify/config.ts";
import { checkFailsBefore, failsBeforeApplies, selectTests, type FailsBeforeOutcome } from "../../src/verify/fails-before.ts";
import { failedOnlyToLoad, type CommandRunner } from "../../src/verify/laws.ts";
import { initialSteps } from "../../src/verify/runner.ts";

/**
 * The fails-before step (docs/notes/2026-12-17-a-fix-s-4h.md): a fix's changed tests must fail at the merge base,
 * with the head's tests laid over it, and pass at the head. Real git and real `bun test`, in a fixture repository
 * whose origin/main is the base commit and whose checkout is the head.
 */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "fl-fails-before-"));
  dirs.push(dir);
  return dir;
}

function git(cwd: string, args: string[]): string {
  const r = Bun.spawnSync(["git", ...args], { cwd, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
  return r.stdout.toString().trim();
}

const BAD_SUM = "export const sum = (a: number, b: number) => a - b;\n";
const GOOD_SUM = "export const sum = (a: number, b: number) => a + b;\n";
const SUM_TEST = 'import { expect, test } from "bun:test";\nimport { sum } from "../src/sum.ts";\ntest("sum adds", () => expect(sum(1, 2)).toBe(3));\n';

/** A repository whose origin/main holds `base` (a bun project) and whose checkout is one commit on, with `head`. */
function scenario(base: Record<string, string>, head: Record<string, string>): { repo: string; head: string; base: string } {
  const repo = join(scratch(), "repo");
  mkdirSync(repo);
  git(repo, ["init", "-q", "-b", "main"]);
  const commit = (files: Record<string, string>) => {
    for (const [path, text] of Object.entries(files)) {
      const full = join(repo, path);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, text);
    }
    git(repo, ["add", "-A"]);
    git(repo, ["commit", "-q", "-m", "change"]);
    return git(repo, ["rev-parse", "HEAD"]);
  };
  const baseSha = commit({ "bunfig.toml": "", "README.md": "fixture\n", ...base });
  git(repo, ["update-ref", "refs/remotes/origin/main", baseSha]);
  // A task's branch, as a worker's worktree is: on `main` the local branch would be HEAD, the newer merge base.
  git(repo, ["checkout", "-q", "-b", "task"]);
  return { repo, base: baseSha, head: commit(head) };
}

const realRun: CommandRunner = async (argv, opts) => {
  const r = Bun.spawnSync(argv, { cwd: opts.cwd, env: opts.env });
  return { code: r.exitCode, stdout: r.stdout.toString(), stderr: r.stderr.toString() };
};

async function check(s: { repo: string; head: string }, run = realRun, path = process.env.PATH!): Promise<FailsBeforeOutcome> {
  return checkFailsBefore({
    git: gitRunner("git", 30_000),
    run,
    worktree: s.repo,
    head: s.head,
    base: null,
    keep: join(dirname(s.repo), "fails-before.keep"),
    env: { PATH: path, HOME: process.env.HOME! },
    deadline: Date.now() + 120_000,
    now: Date.now,
  });
}

/** The checkout is back at the head, clean, with nothing of the check left. */
function expectAtHead(s: { repo: string; head: string }): void {
  expect(git(s.repo, ["rev-parse", "HEAD"])).toBe(s.head);
  expect(git(s.repo, ["status", "--porcelain"])).toBe("");
  expect(existsSync(join(dirname(s.repo), "fails-before.keep"))).toBe(false);
}

describe("the fails-before step", () => {
  test("a test that fails at the base and passes at the head is proven; the earlier steps' products survive the check", async () => {
    const s = scenario({ "src/sum.ts": BAD_SUM }, { "src/sum.ts": GOOD_SUM, "test/sum.test.ts": SUM_TEST, ".gitignore": "node_modules/\n" });
    // A product HEAD ignores and the base, with no .gitignore, would clean away; and one nothing ignores.
    mkdirSync(join(s.repo, "node_modules"));
    writeFileSync(join(s.repo, "node_modules", "marker"), "x");
    mkdirSync(join(s.repo, "dist"));
    writeFileSync(join(s.repo, "dist", "app"), "built");
    const out = await check(s);
    expect(out.state).toBe("proven");
    expect(out.detail).toBe(`proven: bun test test/sum.test.ts fails at ${s.base.slice(0, 8)} and passes at ${s.head.slice(0, 8)}`);
    expect(out.results).toEqual([
      { test: "bun test test/sum.test.ts", at: "head", result: "passed" },
      { test: "bun test test/sum.test.ts", at: "base", result: "failed" },
    ]);
    expect(git(s.repo, ["rev-parse", "HEAD"])).toBe(s.head);
    expect(git(s.repo, ["status", "--porcelain"])).toBe("?? dist/");
    expect(existsSync(join(s.repo, "node_modules", "marker"))).toBe(true);
    expect(existsSync(join(dirname(s.repo), "fails-before.keep"))).toBe(false);
  });

  test("a test that passes at the base too is refused: it does not catch the bug", async () => {
    const s = scenario({ "src/sum.ts": GOOD_SUM }, { "src/sum.ts": `${GOOD_SUM}// tidied\n`, "test/sum.test.ts": SUM_TEST });
    const out = await check(s);
    expect([out.state, out.detail]).toEqual(["refused", `bun test test/sum.test.ts passes at ${s.base.slice(0, 8)} too: the test does not catch the bug the change fixes`]);
    expectAtHead(s);
  });

  test("a test that fails at the base only to load (it imports what the change adds) is refused as compile-only", async () => {
    const mul = 'import { expect, test } from "bun:test";\nimport { mul } from "../src/sum.ts";\ntest("mul", () => expect(mul(2, 3)).toBe(6));\n';
    const s = scenario({ "src/sum.ts": GOOD_SUM }, { "src/sum.ts": `${GOOD_SUM}export const mul = (a: number, b: number) => a * b;\n`, "test/mul.test.ts": mul });
    const out = await check(s);
    expect(out.state).toBe("refused");
    expect(out.detail).toStartWith(`bun test test/mul.test.ts fails at ${s.base.slice(0, 8)} only to compile or load`);
    expect(out.results.map((r) => [r.at, r.result])).toEqual([
      ["head", "passed"],
      ["base", "compile-only"],
    ]);
    expectAtHead(s);
  });

  test("a Go package's test runs with go test's own 10-minute alarm off, so only the step's deadline can stop it", async () => {
    const s = scenario({ "go.mod": "module x\n", "x/x.go": "package x\n// bad\n" }, { "x/x.go": "package x\n// good\n", "x/x_test.go": "package x\nfunc TestX(t *testing.T) {}\n" });
    const bin = scratch();
    writeFileSync(join(bin, "go"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const calls: string[][] = [];
    const run: CommandRunner = async (argv, opts) => {
      calls.push(argv.slice(1));
      const fixed = readFileSync(join(opts.cwd, "x/x.go"), "utf8").includes("good");
      return { code: fixed ? 0 : 1, stdout: fixed ? "ok\tx\n" : "--- FAIL: TestX (0.00s)\nFAIL\n", stderr: "" };
    };
    const out = await check(s, run, `${bin}:${process.env.PATH}`);
    expect(out.state).toBe("proven");
    expect(calls).toEqual([
      ["test", "-count=1", "-timeout=0", "./x"],
      ["test", "-count=1", "-timeout=0", "./x"],
    ]);
    expectAtHead(s);
  });

  test("a code change with no test file is refused; a change with no code is skipped", async () => {
    const noTest = await check(scenario({ "src/sum.ts": BAD_SUM }, { "src/sum.ts": GOOD_SUM }));
    expect(noTest.state).toBe("refused");
    expect(noTest.detail).toMatch(/^no test file changed since [0-9a-f]{8}, but 1 code file did: a fix carries a regression test that fails without it$/);
    const docs = await check(scenario({ "src/sum.ts": GOOD_SUM }, { "README.md": "fixture, documented\n" }));
    expect(docs.state).toBe("skipped");
    expect(docs.detail).toContain("no code changed since");
    expect(docs.results).toEqual([]);
  });

  test("a test failing at the head is refused before the base is touched", async () => {
    const s = scenario({ "src/sum.ts": BAD_SUM }, { "src/sum.ts": BAD_SUM.replace("a - b", "a * b"), "test/sum.test.ts": SUM_TEST });
    const out = await check(s);
    expect([out.state, out.detail]).toEqual(["refused", `at the head ${s.head.slice(0, 8)}: bun test test/sum.test.ts fails; the change's tests must pass with the change`]);
    expect(out.results.map((r) => r.at)).toEqual(["head"]);
    expectAtHead(s);
  });

  test("a changed test path leading outside the repository is refused; a repository with no bun or Go project is skipped", async () => {
    const outside = scratch();
    const s = scenario({ "src/sum.ts": BAD_SUM }, { "src/sum.ts": GOOD_SUM, "test/sum.test.ts": SUM_TEST });
    symlinkSync(outside, join(s.repo, "test", "fixtures"));
    git(s.repo, ["add", "-A"]);
    git(s.repo, ["commit", "-q", "-m", "link"]);
    const linked = await check({ repo: s.repo, head: git(s.repo, ["rev-parse", "HEAD"]) });
    expect([linked.state, linked.detail]).toEqual(["refused", "test/fixtures leads outside the repository"]);
    const plain = scenario({ "src/sum.ts": BAD_SUM }, { "src/sum.ts": GOOD_SUM, "test/sum.test.ts": SUM_TEST });
    rmSync(join(plain.repo, "bunfig.toml"));
    git(plain.repo, ["commit", "-q", "-am", "no bun"]);
    const none = await check({ repo: plain.repo, head: git(plain.repo, ["rev-parse", "HEAD"]) });
    expect([none.state, none.detail]).toEqual(["skipped", "skipped: no bun or Go project at the repository root, so no test can be run"]);
  });
});

describe("what the fails-before step reads", () => {
  test("a failure only to load is told from a failing test, in bun's and go's words", () => {
    const cases: [string, boolean][] = [
      ["# Unhandled error between tests\nSyntaxError: Export named 'b' not found\n 0 pass\n 1 fail\n 1 error\n", true],
      ["(fail) sum adds [0.20ms]\n 0 pass\n 1 fail\n", false],
      ["FAIL\texample.com/x [build failed]\n", true],
      ["--- FAIL: TestX (0.00s)\nFAIL\texample.com/x 0.01s\n", false],
      ["    --- FAIL: TestX/sub (0.00s)\n", false],
      ["# example.com/x [example.com/x.test]\n./x_test.go:3:2: undefined: Mul\nFAIL\texample.com/x [setup failed]\n--- FAIL: TestY\n", true],
      ["=== RUN   TestX\n2026/12/17 11:00:00 boom\nexit status 1\nFAIL\texample.com/x 0.01s\n", false],
      ["panic: test timed out after 30s\n\ngoroutine 1 [running]:\nFAIL\texample.com/x 30.01s\n", false],
      ["bun test v1.2.0\n\ntest/sum.test.ts:\n", false],
    ];
    for (const [output, loadOnly] of cases) expect([output, failedOnlyToLoad(output)]).toEqual([output, loadOnly]);
  });

  test("tests, the overlay (tests and test helpers) and the code are sorted by the runners at the root", () => {
    const files = ["src/a.ts", "src/a.test.ts", "test/helpers/fake.ts", "test/fixtures/x.json", "docs/n.md", "x/y_test.go", "x/y.go", "x/testdata/z_test.go"];
    expect(selectTests(files, { bun: true, go: false })).toEqual({
      tests: ["src/a.test.ts"],
      overlay: ["src/a.test.ts", "test/helpers/fake.ts", "test/fixtures/x.json", "x/testdata/z_test.go"],
      code: ["src/a.ts"],
    });
    expect(selectTests(files, { bun: false, go: true })).toEqual({
      tests: ["x/y_test.go"],
      overlay: ["test/helpers/fake.ts", "test/fixtures/x.json", "x/y_test.go", "x/testdata/z_test.go"],
      code: ["x/y.go"],
    });
  });

  test("the step is its own group after the laws step and before a review", () => {
    expect(initialSteps(["bun test", REVIEW_STEP], [], true, true).map((s) => [s.name, s.group])).toEqual([
      ["bun test", 0],
      [LAWS_STEP, 1],
      [FAILS_BEFORE_STEP, 2],
      [REVIEW_STEP, 3],
    ]);
    expect(initialSteps(["bun test"], [["src/**"]], true, false).map((s) => s.name)).toEqual(["bun test", LAWS_STEP]);
  });
});

/** A task whose newest run froze `def` as its workflow. */
function taskOf(workflow: string, def: object) {
  const db = openDb(join(scratch(), "flowryn.db"));
  migrate(db);
  tx(db, () => {
    db.query("INSERT INTO projects (id, repo_url, path, default_branch, delivery_mode) VALUES ('web', 'https://example.test/web.git', '/p', 'main', 'direct-PR')").run();
    db.query("INSERT INTO task_policy (task_id, project_id, kind, delivery_mode, yolo, workflow, created_at) VALUES ('t1', 'web', 'ship', 'direct-PR', 0, ?1, 0)").run(workflow);
    db.query(
      `INSERT INTO runs (id, task_id, harness, harness_version, state, liveness, workflow, workflow_def, stage, worktree_path, branch, base_sha, token_hash, started_at, updated_at)
       VALUES ('r1', 't1', 'claude', '2.1.281', 'running', 'busy', ?1, ?2, 'build', '/tmp/wt', 'flowryn/t1', 'abc', 'x', 0, 0)`,
    ).run(workflow, JSON.stringify(def));
  });
  return db;
}

const workflowsOf = (text: string) => workflowsConfig(parseConfig(text, scratch()));

describe("when a verification runs the fails-before step", () => {
  test("a fix task's full verify runs it; feature work does not unless its project opts in; a project's false turns it off; a light check never", () => {
    const fix = taskOf("fix", DEFAULT_WORKFLOWS.fix!);
    const feature = taskOf("feature", DEFAULT_WORKFLOWS.feature!);
    const frozenBefore = taskOf("fix", { ...DEFAULT_WORKFLOWS.fix!, fails_before: undefined });
    try {
      expect(failsBeforeApplies(fix, { fails_before: null }, "t1")).toBe(true);
      expect(failsBeforeApplies(feature, { fails_before: null }, "t1")).toBe(false);
      expect(failsBeforeApplies(feature, { fails_before: true }, "t1")).toBe(true);
      expect(failsBeforeApplies(fix, { fails_before: false }, "t1")).toBe(false);
      expect(failsBeforeApplies(fix, {}, "t1")).toBe(false);
      expect(failsBeforeApplies(fix, { fails_before: null }, null)).toBe(false);
      // A run dispatched before the flag keeps the workflow it was frozen with.
      expect(failsBeforeApplies(frozenBefore, { fails_before: null }, "t1")).toBe(false);
    } finally {
      for (const db of [fix, feature, frozenBefore]) db.close();
    }
  });

  test("[workflows.<id>] fails_before: on for the built-in fix, kept by a fix table with its own stages, set on any workflow, refused when not a boolean", () => {
    expect(workflowsOf("").fix!.fails_before).toBe(true);
    expect(workflowsOf("").feature!.fails_before).toBeUndefined();
    const ownFix = '[workflows.fix]\nstages = [\n  { id = "build" },\n  { id = "ship", pools = ["validation"], gate = "merge" },\n]\n';
    expect(workflowsOf(ownFix).fix!.fails_before).toBe(true);
    expect(workflowsOf(`[workflows.fix]\nfails_before = false\n`).fix!.fails_before).toBe(false);
    expect(workflowsOf("[workflows.feature]\nfails_before = true\n").feature!.fails_before).toBe(true);
    expect(() => workflowsOf("[workflows.fix]\nfails_before = 1\n")).toThrow("fails_before must be true or false");
  });

  test("the build stage of a fails-before workflow tells its worker what verify will hold the change to", () => {
    const delivery = { kind: "ship" as const, mode: "direct-PR" as const, defaultBranch: "main", base: null, lastStage: { id: "ship", pools: [] }, harness: "claude" as const, ticket: null };
    const text = (def: typeof DEFAULT_WORKFLOWS.fix, index: number) => stageInstructions({ def: def!, index, stage: def!.stages[index]!, last: index === def!.stages.length - 1 }, { stateDir: "/none", delivery });
    expect(text(DEFAULT_WORKFLOWS.fix, 0)).toContain(FAILS_BEFORE_TEXT);
    expect(text(DEFAULT_WORKFLOWS.fix, 1)).not.toContain(FAILS_BEFORE_TEXT);
    expect(text(DEFAULT_WORKFLOWS.feature, 1)).not.toContain(FAILS_BEFORE_TEXT);
  });
});
