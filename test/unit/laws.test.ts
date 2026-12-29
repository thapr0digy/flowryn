import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Caller, ReadCtx } from "../../src/api/verbs.ts";
import { parseConfig } from "../../src/config/config.ts";
import { migrate, openDb, tx } from "../../src/db/db.ts";
import { gitRunner } from "../../src/policy/git.ts";
import { grantJobLease } from "../../src/sched/pools.ts";
import { LAWS_STEP, lightVerifyConfig, REVIEW_STEP, verifyConfig } from "../../src/verify/config.ts";
import { BUILT_IN_LAWS } from "../../src/policy/global-laws.ts";
import { BUILT_IN, checkLaws, confirmNamed, failedOnlyToLoad, lawsSummary, parseEnforcers, parseGoTestJson, parseLaws, provenCommits, readGlobalLaws, type CommandRunner } from "../../src/verify/laws.ts";
import { verifyPolicyId } from "../../src/verify/policy.ts";
import { initialSteps, lawsStepResult, pruneDirs, runVerification } from "../../src/verify/runner.ts";
import { getVerification, insertVerification, type Verification } from "../../src/verify/store.ts";
import { VERIFY_VERBS } from "../../src/verify/verbs.ts";

/**
 * The laws (docs/notes/2026-11-27-phase-the-laws-ib.md): the AGENTS.md `## Rules and their checks`
 * table read by code, and the verify step that refuses a head whose table names an enforcer that
 * is not there, a test enforcer that fails, or a new row without the commit it fails at.
 */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function scratch(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function git(cwd: string, args: string[]): string {
  const r = Bun.spawnSync(["git", ...args], { cwd, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
  return r.stdout.toString().trim();
}

const table = (rows: string[]) => ["# Agents", "", "## Rules and their checks", "", "| Rule | Enforced by | Proven on |", "|---|---|---|", ...rows, "", "## After", ""].join("\n");

describe("the table", () => {
  test("no heading: no laws; the rows of the table under it, cells split outside code spans", () => {
    expect(parseLaws("# Agents\n\nnothing here\n")).toBeNull();
    const parsed = parseLaws(table(["| Pipes `a|b` and \\| stay | test/unit/x.test.ts | fails at abc1234 |", "| Two | `internal/db` `TestX` | - |"]));
    expect(parsed).toEqual({
      laws: [
        { rule: "Pipes `a|b` and | stay", enforced_by: "test/unit/x.test.ts", proven_on: "fails at abc1234", line: 7 },
        { rule: "Two", enforced_by: "`internal/db` `TestX`", proven_on: "-", line: 8 },
      ],
    });
  });

  test("a heading whose table lacks a column or its rule line is an error, not an empty table", () => {
    expect(parseLaws("## Rules and their checks\n\n| Rule | Check |\n|---|---|\n")).toEqual({ error: expect.stringContaining("Rule | Enforced by | Proven on") });
    expect(parseLaws("## Rules and their checks\n\n| Rule | Enforced by | Proven on |\n| a | b | c |\n")).toEqual({ error: expect.stringContaining("|---|") });
    expect(parseLaws("## Rules and their checks\n\nprose\n\n## Next\n| a |\n")).toEqual({ error: expect.stringContaining("no table") });
  });

  test("enforcers: bare paths with an extension, code-span paths with the names they hold, verify steps; prose is skipped", () => {
    expect(parseEnforcers("the hook, src/policy/toolkit.ts; test/integration/toolkit.test.ts")).toEqual({
      enforcers: [
        { kind: "path", path: "src/policy/toolkit.ts", names: [] },
        { kind: "path", path: "test/integration/toolkit.test.ts", names: [] },
      ],
    });
    expect(parseEnforcers("test: `internal/sqlcheck` `TestEveryDoorQueryRunsAsTheDoorRole`")).toEqual({ enforcers: [{ kind: "path", path: "internal/sqlcheck", names: ["TestEveryDoorQueryRunsAsTheDoorRole"] }] });
    expect(parseEnforcers("`.oxlintrc.json` `no-shadow`; `verify: npx oxlint`")).toEqual({
      enforcers: [
        { kind: "path", path: ".oxlintrc.json", names: ["no-shadow"] },
        { kind: "verify", step: "npx oxlint" },
      ],
    });
    expect(parseEnforcers("doc: `AGENTS.md` `never rebase`")).toEqual({ enforcers: [{ kind: "path", path: "AGENTS.md", names: ["never rebase"] }] });
    expect(parseEnforcers("a doc line, and/or a reviewer")).toEqual({ enforcers: [] });
    expect(parseEnforcers("test: `ui` `TestBudgetMergeKeepsTheLargerFigure`; `ui` `TestEachSafetyRuleFires`")).toEqual({
      enforcers: [
        { kind: "path", path: "ui", names: ["TestBudgetMergeKeepsTheLargerFigure"] },
        { kind: "path", path: "ui", names: ["TestEachSafetyRuleFires"] },
      ],
    });
    expect(parseEnforcers("`make lint` runs it")).toEqual({ error: expect.stringContaining("`make lint` is not a path") });
    expect(parseEnforcers("the hook: `hook: force-push`; `verify: make lint`")).toEqual({
      enforcers: [
        { kind: "hook", rule: "force-push" },
        { kind: "verify", step: "make lint" },
      ],
    });
  });

  test("hook: names a denial or a PostToolUse action of the tool-call hook; anything else is refused", () => {
    expect(confirmNamed({ kind: "hook", rule: "force-push" }, [])).toEqual({ done: "hook rule force-push" });
    expect(confirmNamed({ kind: "hook", rule: "config-reload" }, [])).toEqual({ done: "hook rule config-reload" });
    expect(confirmNamed({ kind: "hook", rule: "no-main-push" }, [])).toEqual({ error: expect.stringContaining("hook: no-main-push is not a rule of Flowryn's tool-call hook") });
  });

  test("Proven on: the sha prefixes it names, with ^, ^N or ~N", () => {
    expect(provenCommits("fails at `c6f5d36c^` (x) and `675d12edf^` (y), passes at HEAD")).toEqual(["c6f5d36c^", "675d12edf^"]);
    expect(provenCommits("fails at 2f31e53, passes at HEAD")).toEqual(["2f31e53"]);
    expect(provenCommits("fails at abcdef1~2")).toEqual(["abcdef1~2"]);
    expect(provenCommits("fails at `e22312206^1`, and at 1a2b3c4^2~3")).toEqual(["e22312206^1", "1a2b3c4^2~3"]);
    expect(provenCommits("-")).toEqual([]);
  });
});

const PASSING_TEST = 'import { test } from "bun:test";\ntest("holds", () => {});\n';
const FAILING_TEST = 'import { expect, test } from "bun:test";\ntest("breaks", () => expect(1).toBe(2));\n';

interface Repo {
  repo: string;
  /** main's commit, also origin/main. */
  base: string;
  /** Commit `files` on the feature branch; returns the head. */
  commit(files: Record<string, string>): string;
}

/** A repository whose main (and origin/main) holds `baseFiles`, with a feature branch checked out. */
function repoWith(baseFiles: Record<string, string>): Repo {
  const repo = join(scratch("fl-laws-"), "repo");
  mkdirSync(repo);
  git(repo, ["init", "-q", "-b", "main"]);
  const write = (files: Record<string, string>) => {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(repo, path)), { recursive: true });
      writeFileSync(join(repo, path), text);
    }
    git(repo, ["add", "-A"]);
    git(repo, ["commit", "-q", "--allow-empty", "-m", "change"]);
    return git(repo, ["rev-parse", "HEAD"]);
  };
  const base = write({ "README.md": "fixture\n", ...baseFiles });
  git(repo, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
  git(repo, ["checkout", "-q", "-b", "feature"]);
  return { repo, base, commit: write };
}

const env = { PATH: process.env.PATH!, HOME: process.env.HOME! };

const realRun: CommandRunner = async (argv, opts) => {
  const r = Bun.spawnSync(argv, { cwd: opts.cwd, env: opts.env });
  return { code: r.exitCode, stdout: r.stdout.toString(), stderr: r.stderr.toString() };
};

function lawsOf(repo: string, run: CommandRunner = realRun, extraEnv: Record<string, string> = {}) {
  return checkLaws({ git: gitRunner("git", 30_000), run, worktree: repo, base: "main", steps: ["make lint"], env: { ...env, ...extraEnv }, deadline: Date.now() + 120_000, now: Date.now });
}

describe("checking the laws", () => {
  test("a project with no table passes with a note", async () => {
    const r = repoWith({});
    const out = await lawsOf(r.repo);
    expect(out).toMatchObject({ note: "no laws: AGENTS.md has no ## Rules and their checks table", laws: [], error: null });
  });

  test("a row recorded before laws holds without a commit; a new one without its commit is refused", async () => {
    const r = repoWith({ "AGENTS.md": table(["| Old rule | t/a.test.ts | - |"]), "t/a.test.ts": PASSING_TEST });
    r.commit({ "AGENTS.md": table(["| Old rule | t/a.test.ts | - |", "| New rule | t/a.test.ts | - |"]) });
    const out = await lawsOf(r.repo);
    expect(out.laws).toEqual([
      { rule: "Old rule", enforced_by: "t/a.test.ts", state: "passed", detail: "bun test t/a.test.ts passed" },
      { rule: "New rule", enforced_by: "t/a.test.ts", state: "failed", detail: "a new law needs Proven on: the commit its enforcer fails at" },
    ]);
  });

  test("Proven on must name a commit of the repository", async () => {
    const r = repoWith({ "t/a.test.ts": PASSING_TEST });
    r.commit({ "AGENTS.md": table([`| Real | t/a.test.ts | fails at ${r.base.slice(0, 8)}^ |`, "| Prose | t/a.test.ts | yesterday |", "| Unknown | t/a.test.ts | fails at deadbee |"]) });
    const out = await lawsOf(r.repo);
    expect(out.laws.map((l) => [l.rule, l.state, l.detail])).toEqual([
      ["Real", "failed", `Proven on names ${r.base.slice(0, 8)}^, which is not a commit of this repository`],
      ["Prose", "failed", "Proven on names no commit: write the commit the enforcer fails at, such as `fails at 2f31e53`"],
      ["Unknown", "failed", "Proven on names deadbee, which is not a commit of this repository"],
    ]);
    // The base is the repository's root commit: it has no parent, so "^" names nothing. Its own sha does.
    r.commit({ "AGENTS.md": table([`| Real | t/a.test.ts | fails at ${r.base.slice(0, 8)} |`]) });
    expect((await lawsOf(r.repo)).laws[0]!.state).toBe("passed");
  });

  test("a check stopped before every law is checked says so and is no pass", async () => {
    const r = repoWith({ "t/a.test.ts": PASSING_TEST });
    r.commit({ "AGENTS.md": table([`| One | t/a.test.ts | fails at ${r.base.slice(0, 8)} |`, `| Two | t/a.test.ts | fails at ${r.base.slice(0, 8)} |`]) });
    const stop = new AbortController();
    stop.abort();
    const out = await checkLaws({ git: gitRunner("git", 30_000), run: realRun, worktree: r.repo, base: "main", steps: [], env, deadline: Date.now() + 120_000, now: Date.now, signal: stop.signal });
    expect(out).toMatchObject({ aborted: true, laws: [], error: null });
    expect(lawsStepResult(out)).toEqual({ exit: 1, laws: undefined, summary: "laws: stopped after 0 laws checked" });
  });

  test("a check stopped mid-law records no per-law results, so `flowryn laws` never shows the cut-off law as failed", () => {
    const cut = { rule: "One", state: "failed" as const, detail: "bun test t/a.test.ts exited 125" };
    expect(lawsStepResult({ note: null, laws: [cut], error: null, log: "", aborted: true })).toEqual({ exit: 1, laws: undefined, summary: "laws: stopped after 1 law checked" });
    const held = { rule: "One", state: "passed" as const, detail: "bun test t/a.test.ts passed" };
    expect(lawsStepResult({ note: null, laws: [held], error: null, log: "", aborted: false })).toEqual({ exit: 0, laws: [held], summary: "1 law holds" });
  });

  test("a failing test enforcer fails its law, with the test's output in the log", async () => {
    const r = repoWith({});
    r.commit({ "AGENTS.md": table([`| Breaks | t/b.test.ts | fails at ${r.base.slice(0, 8)} |`]), "t/b.test.ts": FAILING_TEST });
    const out = await lawsOf(r.repo);
    expect(out.laws[0]).toMatchObject({ state: "failed", detail: "bun test t/b.test.ts exited 1", rerun: { command: "bun test ./t/b.test.ts", test: "bun test t/b.test.ts" } });
    expect(out.log).toContain("--- bun test t/b.test.ts exited 1");
  });

  test("a test enforcer that only failed to load earns its law no flake rerun", async () => {
    const r = repoWith({});
    r.commit({ "AGENTS.md": table([`| Broken | t/l.test.ts | fails at ${r.base.slice(0, 8)} |`]), "t/l.test.ts": "throw new Error('no load');\n" });
    const out = await lawsOf(r.repo);
    expect(out.laws[0]).toMatchObject({ state: "failed", detail: "bun test t/l.test.ts exited 1" });
    expect(out.laws[0]!.rerun).toBeUndefined();
  });

  test("a law's later enforcers are checked after one fails, and only a single failing test earns the flake rerun", async () => {
    const r = repoWith({});
    const at = r.base.slice(0, 8);
    r.commit({
      "AGENTS.md": table([
        `| Second broken | t/b.test.ts; t/gone.test.ts | fails at ${at} |`,
        `| Second wrong step | t/b.test.ts; \`verify: make vet\` | fails at ${at} |`,
        `| Both fail | t/b.test.ts; t/c.test.ts | fails at ${at} |`,
        `| Second holds | t/b.test.ts; t/a.test.ts | fails at ${at} |`,
        `| Same test twice | t/b.test.ts \`breaks\`; t/b.test.ts \`expect\` | fails at ${at} |`,
      ]),
      "t/a.test.ts": PASSING_TEST,
      "t/b.test.ts": FAILING_TEST,
      "t/c.test.ts": FAILING_TEST,
    });
    const out = await lawsOf(r.repo);
    expect(out.laws.map((l) => [l.state, l.detail, l.rerun?.command])).toEqual([
      ["failed", "bun test t/b.test.ts exited 1; t/gone.test.ts does not exist", undefined],
      ["failed", "bun test t/b.test.ts exited 1; verify: make vet is not one of the project's verify steps", undefined],
      ["failed", "bun test t/b.test.ts exited 1; bun test t/c.test.ts exited 1", undefined],
      ["failed", "bun test t/b.test.ts exited 1", "bun test ./t/b.test.ts"],
      ["failed", "bun test t/b.test.ts exited 1; bun test t/b.test.ts exited 1", "bun test ./t/b.test.ts"],
    ]);
  });

  test("a test enforcer that runs no test fails its law: an emptied test passes but proves nothing", async () => {
    const r = repoWith({});
    r.commit({ "AGENTS.md": table([`| Emptied | t/e.test.ts | fails at ${r.base.slice(0, 8)} |`, `| Kept | t/k.test.ts | fails at ${r.base.slice(0, 8)} |`]), "t/e.test.ts": "", "t/k.test.ts": PASSING_TEST });
    const out = await lawsOf(r.repo);
    expect(out.laws.map((l) => [l.state, l.detail])).toEqual([
      ["failed", "bun test t/e.test.ts ran no tests: an emptied test proves nothing"],
      ["passed", "bun test t/k.test.ts passed"],
    ]);
  });

  test("files that hold the rule are confirmed by the names in them; verify: names a configured step", async () => {
    const r = repoWith({});
    const at = r.base.slice(0, 8);
    r.commit({
      ".oxlintrc.json": '{ "rules": { "no-shadow": "error" } }\n',
      "AGENTS.md": table([`| Lint | \`.oxlintrc.json\` \`no-shadow\`; \`verify: make lint\` | fails at ${at} |`, `| Missing name | \`.oxlintrc.json\` \`no-console\` | fails at ${at} |`, `| Wrong step | \`verify: make vet\` | fails at ${at} |`, `| Prose only | a reviewer reads it | fails at ${at} |`, `| Outside | \`../etc/passwd.txt\` | fails at ${at} |`]),
    });
    const out = await lawsOf(r.repo);
    expect(out.laws.map((l) => [l.rule, l.state, l.detail])).toEqual([
      ["Lint", "passed", ".oxlintrc.json is there and names no-shadow; verify step make lint"],
      ["Missing name", "failed", ".oxlintrc.json has no no-console"],
      ["Wrong step", "failed", "verify: make vet is not one of the project's verify steps"],
      ["Prose only", "failed", "Enforced by names nothing verify can run or confirm: a test file, a file holding the rule (`path` `name`), or `verify: <step>`"],
      ["Outside", "failed", "../etc/passwd.txt is not a path inside the repository"],
    ]);
  });

  test("a Go package with test names runs go test -run on exactly those tests, as an argument list", async () => {
    const r = repoWith({});
    const at = r.base.slice(0, 8);
    r.commit({ "internal/db/db_test.go": "package db\n\nfunc TestGrant(t *testing.T) {}\n", "AGENTS.md": table([`| Grants | test: \`internal/db\` \`TestGrant\` | fails at ${at} |`, `| Typo | \`internal/db\` \`TestGrnat\` | fails at ${at} |`]) });
    const bin = fakeGo();
    const calls: string[][] = [];
    const out = await lawsOf(r.repo, async (argv) => (calls.push(argv), { code: 0, stdout: goEvents({ TestGrant: "pass" }), stderr: "" }), { PATH: `${bin}:${env.PATH}` });
    expect(calls).toEqual([[join(bin, "go"), "test", "-count=1", "-timeout=0", "-json", "-run", "^(TestGrant)$", "./internal/db"]]);
    expect(out.laws.map((l) => [l.state, l.detail])).toEqual([
      ["passed", "go test ./internal/db -run TestGrant passed"],
      ["failed", "internal/db has no test func TestGrnat"],
    ]);
  });
});

/** A `go` on a scratch PATH: the laws step looks its binary up before the (fake) runner gets the command. */
function fakeGo(): string {
  const bin = scratch("fl-laws-bin-");
  writeFileSync(join(bin, "go"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(bin, "go"), 0o755);
  return bin;
}

/** go test -json output for top-level tests: each name's last action, or null for a test that never finished. */
function goEvents(tests: Record<string, "pass" | "fail" | "skip" | null>): string {
  const lines: object[] = [{ Action: "start", Package: "ex" }];
  for (const [name, action] of Object.entries(tests)) {
    lines.push({ Action: "run", Package: "ex", Test: name }, { Action: "output", Package: "ex", Test: name, Output: `=== RUN   ${name}\n` });
    if (action === "fail") lines.push({ Action: "output", Package: "ex", Test: name, Output: `    x_test.go:9: ${name} broke\n` });
    if (action !== null) lines.push({ Action: action, Package: "ex", Test: name });
  }
  return `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`;
}

const fixture = (name: string) => readFileSync(join(import.meta.dir, "../fixtures/go-test-json", name), "utf8");

const goFile = (names: string[]) => `package db\n\n${names.map((n) => `func ${n}(t *testing.T) {}\n`).join("")}`;

describe("Go law tests run once per package", () => {

  test("three laws whose tests share a package run one go test and report three results", async () => {
    const r = repoWith({});
    const at = r.base.slice(0, 8);
    r.commit({
      "internal/db/db_test.go": goFile(["TestA", "TestB", "TestC"]),
      "AGENTS.md": table([`| A | \`internal/db\` \`TestA\` | fails at ${at} |`, `| B | \`internal/db\` \`TestB\` | fails at ${at} |`, `| C | \`internal/db\` \`TestC\` | fails at ${at} |`]),
    });
    const bin = fakeGo();
    const calls: string[][] = [];
    const out = await lawsOf(r.repo, async (argv) => (calls.push(argv), { code: 1, stdout: goEvents({ TestA: "pass", TestB: "pass", TestC: "fail" }), stderr: "" }), { PATH: `${bin}:${env.PATH}` });
    expect(calls).toEqual([[join(bin, "go"), "test", "-count=1", "-timeout=0", "-json", "-run", "^(TestA|TestB|TestC)$", "./internal/db"]]);
    expect(out.laws.map((l) => [l.rule, l.state, l.detail, l.rerun])).toEqual([
      ["A", "passed", "go test ./internal/db -run TestA passed", undefined],
      ["B", "passed", "go test ./internal/db -run TestB passed", undefined],
      ["C", "failed", "go test ./internal/db -run TestC exited 1", { command: "go test -count=1 -timeout=0 -run '^(TestC)$' ./internal/db", test: "go test ./internal/db -run TestC" }],
    ]);
    expect(out.log).toContain("--- go test ./internal/db: 3 tests in one run, exit 1");
    expect(out.log).toContain("--- go test ./internal/db -run TestC: TestC failed in go test ./internal/db\n=== RUN   TestC\n    x_test.go:9: TestC broke");
  });

  test("a named test with no result fails only its law: a renamed or build-tagged test ran nothing", async () => {
    const r = repoWith({});
    const at = r.base.slice(0, 8);
    r.commit({ "internal/db/db_test.go": goFile(["TestA", "TestB", "TestC"]), "AGENTS.md": table([`| A | \`internal/db\` \`TestA\` | fails at ${at} |`, `| B | \`internal/db\` \`TestB\` | fails at ${at} |`, `| C | \`internal/db\` \`TestC\` | fails at ${at} |`]) });
    const out = await lawsOf(r.repo, async () => ({ code: 0, stdout: goEvents({ TestA: "pass", TestC: "skip" }), stderr: "" }), { PATH: `${fakeGo()}:${env.PATH}` });
    expect(out.laws.map((l) => [l.rule, l.state, l.detail])).toEqual([
      ["A", "passed", "go test ./internal/db -run TestA passed"],
      ["B", "failed", "go test ./internal/db -run TestB ran no tests: an emptied test proves nothing"],
      ["C", "passed", "go test ./internal/db -run TestC passed"],
    ]);
  });

  test("two packages run two commands in the order laws first need them, each name once; a law naming both holds only when both do", async () => {
    const r = repoWith({});
    const at = r.base.slice(0, 8);
    r.commit({
      "internal/db/db_test.go": goFile(["TestA", "TestB"]),
      "cmd/app/app_test.go": goFile(["TestX"]).replace("package db", "package main"),
      "AGENTS.md": table([
        `| Both | \`cmd/app\` \`TestX\`; \`internal/db\` \`TestA\` \`TestB\` | fails at ${at} |`,
        `| Db again | \`internal/db\` \`TestA\` | fails at ${at} |`,
        `| App only | \`cmd/app\` \`TestX\` | fails at ${at} |`,
      ]),
    });
    const calls: string[][] = [];
    const out = await lawsOf(
      r.repo,
      async (argv) => {
        calls.push(argv);
        return argv.at(-1) === "./cmd/app" ? { code: 0, stdout: goEvents({ TestX: "pass" }), stderr: "" } : { code: 1, stdout: goEvents({ TestA: "pass", TestB: "fail" }), stderr: "" };
      },
      { PATH: `${fakeGo()}:${env.PATH}` },
    );
    expect(calls.map((c) => c.slice(-3))).toEqual([
      ["-run", "^(TestX)$", "./cmd/app"],
      ["-run", "^(TestA|TestB)$", "./internal/db"],
    ]);
    expect(out.laws.map((l) => [l.rule, l.state, l.detail])).toEqual([
      ["Both", "failed", "go test ./internal/db -run TestA,TestB exited 1"],
      ["Db again", "passed", "go test ./internal/db -run TestA passed"],
      ["App only", "passed", "go test ./cmd/app -run TestX passed"],
    ]);
    expect(out.laws[0]!.rerun?.command).toBe("go test -count=1 -timeout=0 -run '^(TestA|TestB)$' ./internal/db");
  });

  test("a package whose run never started for lack of time fails every law waiting on it, naming each", async () => {
    const r = repoWith({});
    const at = r.base.slice(0, 8);
    r.commit({
      "internal/db/db_test.go": goFile(["TestA", "TestB"]),
      "internal/api/api_test.go": goFile(["TestY"]).replace("package db", "package api"),
      "AGENTS.md": table([`| A | \`internal/db\` \`TestA\` | fails at ${at} |`, `| Y | \`internal/api\` \`TestY\` | fails at ${at} |`, `| B | \`internal/db\` \`TestB\` | fails at ${at} |`]),
    });
    let clock = 0;
    const calls: string[][] = [];
    const run: CommandRunner = async (argv) => {
      calls.push(argv);
      clock = 2_000;
      return { code: 0, stdout: goEvents({ TestA: "pass", TestB: "pass" }), stderr: "" };
    };
    const out = await checkLaws({ git: gitRunner("git", 30_000), run, worktree: r.repo, base: "main", steps: [], env: { ...env, PATH: `${fakeGo()}:${env.PATH}` }, deadline: 1_000, now: () => clock });
    expect(calls).toHaveLength(1);
    expect(out.laws.map((l) => [l.rule, l.state, l.detail])).toEqual([
      ["A", "passed", "go test ./internal/db -run TestA passed"],
      ["Y", "failed", "no time left to run go test ./internal/api -run TestY"],
      ["B", "passed", "go test ./internal/db -run TestB passed"],
    ]);
  });

  test("a run cut off at the deadline keeps the results of tests that finished", async () => {
    const r = repoWith({});
    const at = r.base.slice(0, 8);
    r.commit({ "internal/db/db_test.go": goFile(["TestA", "TestB"]), "AGENTS.md": table([`| A | \`internal/db\` \`TestA\` | fails at ${at} |`, `| B | \`internal/db\` \`TestB\` | fails at ${at} |`]) });
    const out = await lawsOf(r.repo, async () => ({ code: 124, stdout: goEvents({ TestA: "pass", TestB: null }), stderr: "" }), { PATH: `${fakeGo()}:${env.PATH}` });
    expect(out.laws.map((l) => [l.rule, l.state, l.detail, l.rerun?.test])).toEqual([
      ["A", "passed", "go test ./internal/db -run TestA passed", undefined],
      ["B", "failed", "go test ./internal/db -run TestB timed out", "go test ./internal/db -run TestB"],
    ]);
  });

  test.each([
    [1, "exited 1"],
    [124, "timed out"],
  ])("a run that ends with %i inside a test logs that test's output, so it reads apart from one that never started", async (code, why) => {
    const r = repoWith({});
    const at = r.base.slice(0, 8);
    r.commit({
      "internal/db/db_test.go": goFile(["TestA", "TestB", "TestC", "TestD"]),
      "AGENTS.md": table([`| A | \`internal/db\` \`TestA\` | fails at ${at} |`, `| B | \`internal/db\` \`TestB\` \`TestC\` | fails at ${at} |`, `| D | \`internal/db\` \`TestD\` | fails at ${at} |`]),
    });
    const fatal = JSON.stringify({ Action: "output", Package: "ex", Test: "TestC", Output: "2026/12/28 23:13:43 cannot connect to db\n" });
    const out = await lawsOf(r.repo, async () => ({ code, stdout: `${goEvents({ TestA: "pass", TestB: "fail", TestC: null })}${fatal}\n`, stderr: "" }), { PATH: `${fakeGo()}:${env.PATH}` });
    expect(out.laws.map((l) => [l.rule, l.state])).toEqual([["A", "passed"], ["B", "failed"], ["D", "failed"]]);
    expect(out.laws[2]!.detail).toBe(`go test ./internal/db -run TestD ${why}`);
    expect(out.log).toContain("--- go test ./internal/db -run TestB,TestC: TestB failed in go test ./internal/db\n=== RUN   TestB\n    x_test.go:9: TestB broke");
    expect(out.log).toContain("--- go test ./internal/db -run TestB,TestC: TestC did not finish in go test ./internal/db\n=== RUN   TestC\n2026/12/28 23:13:43 cannot connect to db");
    expect(out.log).not.toContain("TestD did not finish");
  });

  test.each([
    [1, "exited 1"],
    [124, "timed out"],
    [125, "exited 125"],
  ])("a run that ends with %i although every test passed or skipped fails each of its laws", async (code, why) => {
    const r = repoWith({});
    const at = r.base.slice(0, 8);
    r.commit({ "internal/db/db_test.go": goFile(["TestA", "TestB"]), "AGENTS.md": table([`| A | \`internal/db\` \`TestA\` | fails at ${at} |`, `| B | \`internal/db\` \`TestB\` | fails at ${at} |`]) });
    const out = await lawsOf(r.repo, async () => ({ code, stdout: goEvents({ TestA: "pass", TestB: "skip" }), stderr: "goleak: found unexpected goroutines" }), { PATH: `${fakeGo()}:${env.PATH}` });
    expect(out.laws.map((l) => [l.state, l.detail, l.rerun?.command])).toEqual([
      ["failed", `go test ./internal/db -run TestA ${why}`, "go test -count=1 -timeout=0 -run '^(TestA)$' ./internal/db"],
      ["failed", `go test ./internal/db -run TestB ${why}`, "go test -count=1 -timeout=0 -run '^(TestB)$' ./internal/db"],
    ]);
    expect(out.log).toContain("goleak: found unexpected goroutines");
  });

  test("a package that does not build fails each of its laws with no flake rerun (go 1.27's real -json output)", async () => {
    const r = repoWith({});
    const at = r.base.slice(0, 8);
    r.commit({ "internal/db/db_test.go": goFile(["TestA", "TestB"]), "AGENTS.md": table([`| A | \`internal/db\` \`TestA\` | fails at ${at} |`, `| B | \`internal/db\` \`TestB\` | fails at ${at} |`]) });
    const out = await lawsOf(r.repo, async () => ({ code: 1, stdout: fixture("build-failed.json"), stderr: "" }), { PATH: `${fakeGo()}:${env.PATH}` });
    expect(out.laws.map((l) => [l.state, l.detail, l.rerun])).toEqual([
      ["failed", "go test ./internal/db -run TestA exited 1", undefined],
      ["failed", "go test ./internal/db -run TestB exited 1", undefined],
    ]);
    expect(out.log).toContain("p/bad_test.go:2:9: expected ')', found '{'");
  });

  test("a name that is not a Go identifier is refused before anything runs, so it cannot widen a shared -run", async () => {
    const r = repoWith({});
    const at = r.base.slice(0, 8);
    r.commit({ "internal/db/db_test.go": `${goFile(["TestA"])}// func TestA|TestB(\n`, "AGENTS.md": table([`| Wide | \`internal/db\` \`TestA|TestB\` | fails at ${at} |`]) });
    const calls: string[][] = [];
    const out = await lawsOf(r.repo, async (argv) => (calls.push(argv), { code: 0, stdout: "", stderr: "" }), { PATH: `${fakeGo()}:${env.PATH}` });
    expect(calls).toEqual([]);
    expect(out.laws.map((l) => [l.state, l.detail])).toEqual([["failed", "internal/db: TestA|TestB is not a Go test name"]]);
  });
});

describe("go test -json as go 1.27 writes it", () => {
  test("each top-level test's last action and its subtests' output; a test after a panic has no result", () => {
    const read = parseGoTestJson(fixture("pass-fail-skip-panic.json"));
    expect(Object.fromEntries([...read.tests].map(([name, t]) => [name, t.action]))).toEqual({ TestA: "pass", TestB: "fail", TestC: "skip", TestD: "fail" });
    expect(read.tests.has("TestE")).toBe(false);
    expect(read.tests.get("TestB")!.output.join("")).toContain("p_test.go:4: bad");
    expect(read.tests.get("TestD")!.output.join("")).toContain("panic: boom");
    expect(read.packageText).toContain("FAIL\tex/p");
  });

  test("a package that did not build: the error is package text, no test has a result, and it reads as failing only to load", () => {
    const read = parseGoTestJson(fixture("build-failed.json"));
    expect(read.tests.size).toBe(0);
    expect(read.packageText).toContain("expected ')', found '{'");
    expect(failedOnlyToLoad(read.packageText)).toBe(true);
  });

  test("a line that is not a test2json event is package text, never an error", () => {
    expect(parseGoTestJson('not json\n42\n{"Action":"output","Output":"ok\\n"}\n')).toEqual({ tests: new Map(), packageText: "not json\n42\nok\n" });
  });
});

/** A project whose verify is ["true"], verified at a head of `r` the way the daemon runs it, in a Flowryn home with no global laws file of its own. */
function verifyFixture(r: Repo) {
  const dir = scratch("fl-laws-v-");
  const config = parseConfig("", dir);
  const db = openDb(join(dir, "flowryn.db"));
  migrate(db);
  db.exec(`INSERT INTO projects (id, repo_url, path, default_branch, delivery_mode) VALUES ('web', 'https://github.com/acme/web.git', '${r.repo}', 'main', 'direct-PR')`);
  const root = join(dir, "state", "verify");
  const cfg = verifyConfig(parseConfig('[projects.web]\nverify = ["true"]\n', "/h"), "web")!;
  const run = async (head: string): Promise<Verification> => {
    const v = tx(db, () => {
      const row = insertVerification(db, { project_id: "web", pr_url: "https://github.com/acme/web/pull/1", task_id: null, head_sha: head, steps: initialSteps(cfg.steps, cfg.when_changed, cfg.laws), policy_id: verifyPolicyId(cfg), dir: (id) => join(root, id), worktree: (id) => join(root, id, "wt"), project_path: r.repo, source: "cli", now: Date.now() });
      grantJobLease(db, { kind: "verify", id: row.id, taskId: null }, "validation", { validation: 5 }, Date.now());
      return row;
    });
    await runVerification({ db, git: gitRunner("git", 30_000), now: Date.now, log: () => {}, root, config: () => config }, v, { prNumber: 1, headRef: "feature", binary: null, timeoutMs: 120_000, path: null, base: "main" }, env);
    return getVerification(db, v.id)!;
  };
  return { db, cfg, run, home: dir, config, root };
}

const GLOBALS = BUILT_IN_LAWS.length;

describe("the laws step in verify", () => {
  test("every project's verify ends with the laws step, and so does its light check", () => {
    const cfg = verifyConfig(parseConfig('[projects.web]\nlanding = "batch"\nverify = ["true"]\nlight_verify = ["make lint"]\n', "/h"), "web")!;
    expect(initialSteps(cfg.steps, cfg.when_changed, cfg.laws).map((s) => [s.name, s.group])).toEqual([
      ["true", 0],
      [LAWS_STEP, 1],
    ]);
    const light = lightVerifyConfig(cfg)!;
    expect(initialSteps(light.steps, light.when_changed, light.laws).map((s) => [s.name, s.group])).toEqual([
      ["make lint", 0],
      [LAWS_STEP, 1],
    ]);
  });

  test("the laws step runs before a review step, so a broken table fails before the paid review", () => {
    const cfg = verifyConfig(parseConfig('[projects.web]\nverify = ["make build", { review = true }, { run = "make test", when_changed = ["src/**"] }]\n', "/h"), "web")!;
    expect(initialSteps(cfg.steps, cfg.when_changed, cfg.laws).map((s) => [s.name, s.group, s.when_changed ?? null])).toEqual([
      ["make build", 0, null],
      [LAWS_STEP, 1, null],
      [REVIEW_STEP, 2, null],
      ["make test", 3, ["src/**"]],
    ]);
  });

  test("a row pointing at a missing test fails verify; the fixed row passes, and `flowryn laws` shows each law's last result", async () => {
    const r = repoWith({});
    const at = r.base.slice(0, 8);
    const f = verifyFixture(r);
    const broken = r.commit({ "AGENTS.md": table([`| No dismiss of an open question | test/unit/dismiss.test.ts | fails at ${at} |`]) });
    const failed = await f.run(broken);
    expect(failed.state).toBe("failed");
    const step = failed.steps.find((s) => s.name === LAWS_STEP)!;
    expect(step).toMatchObject({ state: "failed", exit: 1, tests: null });
    expect(step.laws!.filter((l) => l.global)).toHaveLength(GLOBALS);
    expect(step.laws!.at(-1)).toEqual({ rule: "No dismiss of an open question", enforced_by: "test/unit/dismiss.test.ts", state: "failed", detail: "test/unit/dismiss.test.ts does not exist" });
    // The verification's own detail names the failing law and its enforcer, so they outlive a pruned log.
    for (const named of ["No dismiss of an open question", "test/unit/dismiss.test.ts", "does not exist"]) expect(failed.detail).toContain(named);
    // A failed verification's directory (its logs) survives pruning past the newest kept ones.
    pruneDirs({ db: f.db, root: f.root, log: () => {}, now: Date.now }, "web", 0);
    expect(existsSync(join(failed.dir, step.log))).toBe(true);

    const fixed = r.commit({ "test/unit/dismiss.test.ts": PASSING_TEST });
    const passed = await f.run(fixed);
    expect(passed.state).toBe("passed");
    const held = passed.steps.find((s) => s.name === LAWS_STEP)!;
    expect(held).toMatchObject({ state: "passed", detail: `${GLOBALS + 1} laws hold` });
    expect(held.laws!.at(-1)).toEqual({ rule: "No dismiss of an open question", enforced_by: "test/unit/dismiss.test.ts", state: "passed", detail: "bun test test/unit/dismiss.test.ts passed" });

    const spec = VERIFY_VERBS.find((v) => v.name === "laws")!;
    const caller: Caller = { role: "human", runId: null, taskId: null };
    git(r.repo, ["checkout", "-q", "feature"]);
    const ctx: ReadCtx = { db: f.db, config: f.config, now: Date.now(), caller };
    const data = spec.read!(ctx, { project: "web" }).data as { laws: Record<string, string>[] };
    expect(data).toMatchObject({ project: "web", file: join(r.repo, "AGENTS.md"), global_file: join(f.home, "laws.md"), summary: `${GLOBALS} global and 1 project; 0 failed; last checked in ${passed.id} at ${fixed.slice(0, 8)}` });
    expect(data.laws[0]).toEqual({ scope: "global", where: BUILT_IN, rule: BUILT_IN_LAWS[0]!.rule, enforced_by: `\`hook: ${BUILT_IN_LAWS[0]!.hook}\``, proven_on: expect.stringContaining("global-laws.test.ts"), last: "passed", detail: `hook rule ${BUILT_IN_LAWS[0]!.hook}` });
    expect(data.laws.at(-1)).toEqual({ scope: "project", where: "AGENTS.md:7", rule: "No dismiss of an open question", enforced_by: "test/unit/dismiss.test.ts", proven_on: `fails at ${at}`, last: "passed", detail: "bun test test/unit/dismiss.test.ts passed" });
  });

  test("a project with no table passes verify, the step saying so", async () => {
    const r = repoWith({});
    const head = r.commit({ "src/x.ts": "export {};\n" });
    const v = await verifyFixture(r).run(head);
    expect(v.state).toBe("passed");
    expect(v.steps.find((s) => s.name === LAWS_STEP)).toMatchObject({ state: "passed", detail: `${GLOBALS} global laws hold; no laws: AGENTS.md has no ## Rules and their checks table` });
  });

  test("a global law in the home's laws.md is checked on every project: one naming no real hook rule fails verify, and `flowryn laws` shows it", async () => {
    const r = repoWith({});
    const head = r.commit({ "src/x.ts": "export {};\n" });
    const f = verifyFixture(r);
    writeFileSync(join(f.home, "laws.md"), table(["| Never push to main by hand | `hook: no-main-push` | - |"]));
    const v = await f.run(head);
    expect(v.state).toBe("failed");
    const step = v.steps.find((s) => s.name === LAWS_STEP)!;
    expect(step.laws!.at(-1)).toEqual({ rule: "Never push to main by hand", enforced_by: "`hook: no-main-push`", state: "failed", detail: expect.stringContaining("hook: no-main-push is not a rule of Flowryn's tool-call hook"), global: true });
    for (const named of ["Never push to main by hand", "`hook: no-main-push`"]) expect(v.detail).toContain(named);

    // Named by a real rule, the same row holds.
    writeFileSync(join(f.home, "laws.md"), table(["| Never push to main by hand | `hook: force-push` | - |"]));
    expect((await f.run(head)).state).toBe("passed");

    const spec = VERIFY_VERBS.find((verb) => verb.name === "laws")!;
    const data = spec.read!({ db: f.db, config: f.config, now: Date.now(), caller: { role: "human", runId: null, taskId: null } }, { project: "web" }).data as { laws: Record<string, string>[]; summary: string };
    expect(data.laws.at(-1)).toMatchObject({ scope: "global", where: `${join(f.home, "laws.md")}:7`, rule: "Never push to main by hand", last: "passed" });
    expect(data.summary).toStartWith(`${GLOBALS + 1} global and no project laws`);
  });
});

describe("global laws", () => {
  test("the built-in rows, then the home file's; a broken home file is one failed law", () => {
    const home = scratch("fl-laws-home-");
    const file = join(home, "laws.md");
    expect(readGlobalLaws(file)).toMatchObject({ file, error: null, laws: BUILT_IN_LAWS.map((l) => ({ rule: l.rule, enforced_by: `\`hook: ${l.hook}\``, file: BUILT_IN })) });
    writeFileSync(file, "## Rules and their checks\n\n| Rule | Check |\n|---|---|\n");
    expect(readGlobalLaws(file).error).toContain("Rule | Enforced by | Proven on");
  });

  test("a global row names hook rules or verify steps only; its Proven on is not checked", async () => {
    const r = repoWith({});
    const global = {
      file: "/h/laws.md",
      error: null,
      laws: [
        { rule: "Hooked", enforced_by: "`hook: tags`", proven_on: "-", line: 7, file: "/h/laws.md" },
        { rule: "Stepped", enforced_by: "`verify: make lint`", proven_on: "-", line: 8, file: "/h/laws.md" },
        { rule: "A file", enforced_by: "test/unit/x.test.ts", proven_on: "fails at 0000000", line: 9, file: "/h/laws.md" },
        { rule: "Prose", enforced_by: "a reviewer", proven_on: "-", line: 10, file: "/h/laws.md" },
      ],
    };
    const out = await checkLaws({ git: gitRunner("git", 30_000), run: realRun, worktree: r.repo, base: "main", steps: ["make lint"], global, env, deadline: Date.now() + 60_000, now: Date.now });
    expect(out.laws.map((l) => [l.rule, l.state, l.detail])).toEqual([
      ["Hooked", "passed", "hook rule tags"],
      ["Stepped", "passed", "verify step make lint"],
      ["A file", "failed", expect.stringContaining("a file belongs in one project's AGENTS.md table")],
      ["Prose", "failed", expect.stringContaining("names nothing")],
    ]);
    expect(out.laws[2]!.enforced_by).toBe("test/unit/x.test.ts");
    const summary = lawsSummary(out)!;
    for (const named of ["2 of 4", "A file", "test/unit/x.test.ts", "a file belongs in one project's AGENTS.md table", "no laws"]) expect(summary).toContain(named);
    const broken = await checkLaws({ git: gitRunner("git", 30_000), run: realRun, worktree: r.repo, base: "main", steps: [], global: { file: "/h/laws.md", error: "/h/laws.md: no table", laws: [] }, env, deadline: Date.now() + 60_000, now: Date.now });
    expect(lawsStepResult(broken).exit).toBe(1);
  });
});
