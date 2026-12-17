import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Db } from "../db/db.ts";
import type { RunRow } from "../lifecycle/runs.ts";
import { runWorkflow } from "../lifecycle/stages.ts";
import type { GitRunner } from "../policy/landed.ts";
import { filesSince, mergeBaseOf } from "./changed.ts";
import type { VerifyConfig } from "./config.ts";
import { BUN_TEST, planPath, resolveIn, type CommandRunner } from "./laws.ts";
import { keepIgnored, layOver, reset, runOne, type RunOutcome, type TestCommand } from "./reprove.ts";

/**
 * The fails-before step (docs/notes/2026-12-17-a-fix-s-4h.md): a fix's regression test must fail without the fix.
 * In the verify's checkout, after the steps that install and build, the test files the change added or edited run
 * at the head, where all must pass, then at the merge base with the head's test files and test helpers laid over
 * it, where at least one must fail on a test. A run that fails only to compile or load proves nothing. The checkout
 * is put back at the head however the check ends. Plain code: the commands are planPath's argument lists, run
 * through runBounded (runOne), and the verdict is read from their exit codes and the runners' own words.
 */

export type FailsBeforeRunResult = RunOutcome["result"];

/** One command's run: a bun test file, or a Go package with a changed test file. */
export interface FailsBeforeResult {
  test: string;
  at: "head" | "base";
  result: FailsBeforeRunResult;
  /** Why a void run proves nothing. */
  why?: string;
}

export interface FailsBeforeOutcome {
  /** proven: passes the step; refused: fails it; skipped: nothing a fix's test could prove (no code, no runner). */
  state: "proven" | "refused" | "skipped";
  detail: string;
  results: FailsBeforeResult[];
  log: string;
}

export interface FailsBeforeDeps {
  git: GitRunner;
  run: CommandRunner;
  /** The verify's checkout, at the head and set up by the steps before. */
  worktree: string;
  head: string;
  /** The PR's base branch; null: origin's default. */
  base: string | null;
  /** Where the files the head does not track (the earlier steps' products) are listed for the check (keepIgnored); removed after. */
  keep: string;
  env: Record<string, string>;
  /** Epoch ms by which every run must be done. */
  deadline: number;
  now(): number;
  signal?: AbortSignal;
}

/**
 * Whether a verification of this task runs the fails-before step: never on a light or merge check (`fails_before`
 * absent); as the project's `fails_before` says when set; else as the workflow of the task's newest run says.
 */
export function failsBeforeApplies(db: Db, config: Pick<VerifyConfig, "fails_before">, taskId: string | null): boolean {
  if (config.fails_before === undefined) return false;
  if (config.fails_before !== null) return config.fails_before;
  if (taskId === null) return false;
  const run = db.query("SELECT id, workflow FROM runs WHERE task_id = ?1 ORDER BY started_at DESC, rowid DESC LIMIT 1").get(taskId) as Pick<RunRow, "id" | "workflow"> | null;
  return run !== null && runWorkflow(db, run).fails_before === true;
}

/** Which test runners the repository root has: Flowryn runs bun and Go tests only. */
export interface Runners {
  bun: boolean;
  go: boolean;
}

export function runnersAt(worktree: string): Runners {
  const has = (files: string[]) => files.some((f) => existsSync(join(worktree, f)));
  return { bun: has(["bun.lock", "bun.lockb", "bunfig.toml"]), go: has(["go.mod", "go.work"]) };
}

const GO_TEST = /_test\.go$/;
/** A test helper or fixture: laid over the base with the tests, so a new helper does not make a real failure a load error. */
const TEST_DIR = /(^|\/)(test|tests|__tests__|testdata|fixtures)\//;
const BUN_CODE = /\.[cm]?[jt]sx?$/;
const GO_CODE = /\.go$/;

export interface Selection {
  /** Test files a runner at the root runs. */
  tests: string[];
  /** What is laid over the base: the tests, and every changed file under a test directory. */
  overlay: string[];
  /** Changed code of a runner's language outside the overlay: what a fix's test must cover. */
  code: string[];
}

/** Sort the files the change added or edited by what the step does with them. */
export function selectTests(files: readonly string[], runners: Runners): Selection {
  const isTest = (f: string) => !/(^|\/)testdata\//.test(f) && ((runners.bun && BUN_TEST.test(f)) || (runners.go && GO_TEST.test(f)));
  const tests = files.filter(isTest);
  const overlay = files.filter((f) => isTest(f) || TEST_DIR.test(f));
  const laid = new Set(overlay);
  const code = files.filter((f) => !laid.has(f) && ((runners.bun && BUN_CODE.test(f)) || (runners.go && GO_CODE.test(f))));
  return { tests, overlay, code };
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/**
 * Check that the change's tests fail at its merge base and pass at its head. Never throws on the project's content.
 * Whatever the head does not track (install and build products of the steps before) stays through the check.
 */
export async function checkFailsBefore(deps: FailsBeforeDeps): Promise<FailsBeforeOutcome> {
  try {
    return await check(deps);
  } finally {
    rmSync(deps.keep, { force: true });
  }
}

async function check(deps: FailsBeforeDeps): Promise<FailsBeforeOutcome> {
  const log: string[] = [];
  const results: FailsBeforeResult[] = [];
  const end = (state: FailsBeforeOutcome["state"], detail: string): FailsBeforeOutcome => {
    log.push(`${state}: ${detail}`);
    return { state, detail, results, log: `${log.join("\n")}\n` };
  };
  const refuse = (detail: string) => end("refused", detail);
  const head8 = deps.head.slice(0, 8);
  const kept = await keepIgnored(deps, deps.worktree, deps.keep, true);
  if (kept) return refuse(kept);
  // A verification resumed after a daemon stop may find the checkout where a cut-off check left it.
  const atHead = await reset(deps, deps.worktree, deps.head, deps.keep);
  if (atHead) return refuse(atHead);
  const base = await mergeBaseOf(deps.git, deps.worktree, deps.base);
  if ("error" in base) return refuse(base.error);
  const base8 = base.sha.slice(0, 8);
  const changed = await filesSince(deps.git, deps.worktree, base.sha, base.base, true);
  if ("error" in changed) return refuse(changed.error);
  const runners = runnersAt(deps.worktree);
  if (!runners.bun && !runners.go) return end("skipped", "skipped: no bun or Go project at the repository root, so no test can be run");
  const picked = selectTests(changed.files, runners);
  if (picked.code.length === 0) return end("skipped", `skipped: no code changed since ${base8} (${plural(changed.files.length, "file")}: tests, docs or other files only)`);
  if (picked.tests.length === 0) return refuse(`no test file changed since ${base8}, but ${plural(picked.code.length, "code file")} did: a fix carries a regression test that fails without it`);
  for (const path of picked.overlay) {
    const inside = resolveIn(deps.worktree, path);
    if ("error" in inside) return refuse(inside.error);
  }
  const commands = new Map<string, TestCommand>();
  for (const test of picked.tests) {
    const plan = planPath(deps.worktree, { kind: "path", path: test, names: [] });
    if ("error" in plan) return refuse(plan.error);
    if ("confirmed" in plan) return refuse(`${test} is not a test Flowryn can run`);
    commands.set(plan.what, plan);
  }
  log.push(`merge base ${base8} (${base.base}), head ${head8}; ${plural(commands.size, "test command")}`);

  const runAll = async (at: FailsBeforeResult["at"]) => {
    const outcomes: { command: TestCommand; out: RunOutcome }[] = [];
    for (const command of commands.values()) {
      if (deps.signal?.aborted) break;
      const out = await runOne({ run: deps.run, env: deps.env, timeoutMs: deps.deadline - deps.now(), signal: deps.signal }, deps.worktree, command, "fails-before");
      results.push({ test: command.what, at, result: out.result, ...(out.result === "void" ? { why: out.why } : {}) });
      log.push(`${at} ${out.result}: ${command.what}${out.result === "void" ? ` (${out.why})` : ""}`);
      if ("tail" in out) log.push(out.tail);
      outcomes.push({ command, out });
    }
    return outcomes;
  };

  const atHeadRuns = await runAll("head");
  if (deps.signal?.aborted) return refuse("the check was stopped");
  const broken = atHeadRuns.find((o) => o.out.result !== "passed");
  if (broken) return refuse(`at the head ${head8}: ${broken.out.result === "void" ? broken.out.why : `${broken.command.what} fails`}; the change's tests must pass with the change`);

  let verdict: FailsBeforeOutcome;
  let back: string | null;
  try {
    verdict = await atBase(deps, base.sha, picked.overlay, runAll, refuse, end);
  } finally {
    back = await reset(deps, deps.worktree, deps.head, deps.keep);
  }
  if (back) return refuse(`the checkout could not be put back at ${head8}: ${back}`);
  return verdict;
}

/** The runs at the merge base with the head's test files laid over it, and the verdict they give. */
async function atBase(
  deps: FailsBeforeDeps,
  base: string,
  overlay: readonly string[],
  runAll: (at: "base") => Promise<{ command: TestCommand; out: RunOutcome }[]>,
  refuse: (detail: string) => FailsBeforeOutcome,
  end: (state: FailsBeforeOutcome["state"], detail: string) => FailsBeforeOutcome,
): Promise<FailsBeforeOutcome> {
  const base8 = base.slice(0, 8);
  const head8 = deps.head.slice(0, 8);
  const moved = await reset(deps, deps.worktree, base, deps.keep);
  if (moved) return refuse(moved);
  // Literal pathspecs: a file name is never read as a glob or other pathspec magic.
  const laid = await layOver(deps, deps.worktree, deps.head, overlay.map((p) => `:(literal)${p}`), base8);
  if (laid) return refuse(laid);
  const outcomes = await runAll("base");
  if (deps.signal?.aborted) return refuse("the check was stopped");
  const named = (result: FailsBeforeRunResult) => outcomes.filter((o) => o.out.result === result).map((o) => o.command.what);
  const failed = named("failed");
  if (failed.length > 0) return end("proven", `proven: ${failed.join(", ")} fails at ${base8} and passes at ${head8}`);
  const loadOnly = named("compile-only");
  if (loadOnly.length > 0) return refuse(`${loadOnly.join(", ")} fails at ${base8} only to compile or load, which shows the test is new, not that it catches the bug: write it against code ${base8} already has`);
  const blank = outcomes.find((o) => o.out.result === "void");
  if (blank && blank.out.result === "void") return refuse(`at ${base8}: ${blank.out.why}`);
  return refuse(`${named("passed").join(", ")} passes at ${base8} too: the test does not catch the bug the change fixes`);
}
