import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HandlerCtx } from "../../src/api/verbs.ts";
import { migrate, openDb, tx, type Db } from "../../src/db/db.ts";
import { HOOK_VERBS, isolationFacts } from "../../src/lifecycle/hooks.ts";
import { getRunWithPolicy, isolationUnverifiedSince, startedSince } from "../../src/lifecycle/runs.ts";
import { GIT_ENV, scratchRepos, sh } from "../helpers/scratch-git.ts";

/**
 * The worker-start isolation assertion (design section 14) on a loaded host:
 * a git read that fails is tried again, and one that never succeeds is an
 * unreadable fact, never a violation and never a pass. A real mismatch still
 * fails as before.
 */

let dir: string;
let db: Db;
let primary: string;
let worktree: string;

const BRANCH = "flowryn/iso-x";

/** Real git, but a read whose args include `match` (and run in `cwd`, when given) fails its first `times` tries with code 124. */
function flakyGit(fail: { match: string; cwd?: string; times: number }) {
  let failures = 0;
  const calls: string[][] = [];
  const runTool = async (_tool: "git", args: string[]) => {
    calls.push(args);
    const targeted = args.includes(fail.match) && (fail.cwd === undefined || args[1] === fail.cwd);
    if (targeted && failures < fail.times) {
      failures += 1;
      return { exitCode: 124, stdout: "", stderr: "cut off at the deadline" };
    }
    const result = Bun.spawnSync(["git", ...args], { stdin: "ignore", env: { ...process.env, ...GIT_ENV } });
    return { exitCode: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
  };
  return { runTool, calls };
}

/** The default trust wedge (src/config/workers.ts): a worker not started this long after launch reads as behind a dialog. */
const TRUST_WEDGE_MS = 30_000;

function ctxWith(runTool: HandlerCtx["runTool"], now: () => number = () => Date.now()): HandlerCtx {
  const fleet = { timing: () => ({ trust_wedge_ms: TRUST_WEDGE_MS }) };
  return { db, now, fleet, caller: { role: "worker", runId: "r1", taskId: "t1" }, runTool } as unknown as HandlerCtx;
}

function run() {
  return getRunWithPolicy(db, "r1")!;
}

function events(): string[] {
  return (db.query("SELECT kind FROM events WHERE run_id = 'r1' ORDER BY seq").all() as { kind: string }[]).map((e) => e.kind);
}

beforeEach(() => {
  // Real paths, as the assertion reads them: a read is matched by its -C directory.
  dir = realpathSync(mkdtempSync(join(tmpdir(), "fw-isolation-")));
  ({ primary } = scratchRepos(dir));
  worktree = join(dir, "wt");
  sh(primary, ["worktree", "add", "-q", "-b", BRANCH, worktree]);
  db = openDb(join(dir, "flowryn.db"));
  migrate(db);
  const now = Date.now();
  tx(db, () => {
    db.query("INSERT INTO projects (id, repo_url, path, default_branch, delivery_mode) VALUES ('web', '', ?1, 'main', 'direct-PR')").run(primary);
    db.query("INSERT INTO task_policy (task_id, project_id, kind, delivery_mode, yolo, workflow, created_at) VALUES ('t1', 'web', 'ship', 'direct-PR', 0, 'fix', ?1)").run(now);
    db.query(
      `INSERT INTO runs (id, task_id, harness, harness_version, state, liveness, workflow, stage, worktree_path, branch, base_sha, token_hash, started_at, updated_at)
       VALUES ('r1', 't1', 'claude', '2.1.281', 'running', 'starting', 'fix', 'build', ?1, ?2, 'abc', 'h', ?3, ?3)`,
    ).run(worktree, BRANCH, now);
  });
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("isolationFacts", () => {
  test("the project's common-dir read fails once, then succeeds: the assertion passes", async () => {
    const git = flakyGit({ match: "--git-common-dir", cwd: primary, times: 1 });
    const facts = await isolationFacts(ctxWith(git.runTool), run(), worktree);
    expect(facts.violations).toEqual([]);
    expect(facts.unreadable).toEqual([]);
    expect(git.calls.filter((a) => a[1] === primary && a.includes("--git-common-dir"))).toHaveLength(2);
  });

  test("the project's common-dir read keeps failing: an unreadable fact after two retries, not a violation", async () => {
    const git = flakyGit({ match: "--git-common-dir", cwd: primary, times: Infinity });
    const facts = await isolationFacts(ctxWith(git.runTool), run(), worktree);
    expect(facts.violations).toEqual([]);
    expect(facts.unreadable).toEqual(["the project's git common dir"]);
    expect(git.calls.filter((a) => a[1] === primary && a.includes("--git-common-dir"))).toHaveLength(3);
  });

  test("a read cut off at the daemon's 10 s deadline is retried only while the retry can end inside the trust wedge", async () => {
    // The daemon's runTool deadline (TOOL_TIMEOUT_MS, src/daemon/daemon.ts) is 10 s: a cut-off try costs that much.
    const launched = run().started_at;
    let clock = launched;
    const git = flakyGit({ match: "--git-common-dir", cwd: primary, times: Infinity });
    const slowGit: HandlerCtx["runTool"] = async (tool, args) => {
      const result = await git.runTool(tool, args);
      if (result.exitCode === 124) clock += 10_000;
      return result;
    };
    const facts = await isolationFacts(ctxWith(slowGit, () => clock), run(), worktree);
    expect(facts.unreadable).toEqual(["the project's git common dir"]);
    expect(facts.violations).toEqual([]);
    // Two cut-off tries end at 20 s; a third would end at 30 s, the wedge, so it is not made.
    expect(git.calls.filter((a) => a[1] === primary && a.includes("--git-common-dir"))).toHaveLength(2);
    expect(clock - launched).toBeLessThan(TRUST_WEDGE_MS);
  });

  test("a worker-start that arrives after the trust wedge still retries a failed read twice", async () => {
    const launched = run().started_at;
    let clock = launched + TRUST_WEDGE_MS + 5_000;
    const git = flakyGit({ match: "--git-common-dir", cwd: primary, times: Infinity });
    const slowGit: HandlerCtx["runTool"] = async (tool, args) => {
      const result = await git.runTool(tool, args);
      if (result.exitCode === 124) clock += 10_000;
      return result;
    };
    const facts = await isolationFacts(ctxWith(slowGit, () => clock), run(), worktree);
    expect(facts.unreadable).toEqual(["the project's git common dir"]);
    expect(git.calls.filter((a) => a[1] === primary && a.includes("--git-common-dir"))).toHaveLength(3);
  });

  test("every read in the worktree keeps failing: each fact is unreadable, none is a violation", async () => {
    const git = flakyGit({ match: worktree, times: Infinity });
    const facts = await isolationFacts(ctxWith(git.runTool), run(), worktree);
    expect(facts.violations).toEqual([]);
    expect(facts.unreadable).toEqual(["git top level", "git common dir", "branch"]);
  });

  test("a real mismatch still fails: the primary checkout, its branch", async () => {
    const git = flakyGit({ match: "--never--", times: 0 });
    const facts = await isolationFacts(ctxWith(git.runTool), run(), primary);
    expect(facts.unreadable).toEqual([]);
    expect(facts.violations).toEqual([
      expect.stringContaining("is not inside the run's worktree"),
      expect.stringContaining("is not the run's worktree"),
      "the worker is in the project's primary checkout",
      `branch main is not ${BRANCH}`,
    ]);
  });

  test("a real mismatch beside an unreadable fact still fails", async () => {
    const git = flakyGit({ match: "--git-common-dir", cwd: primary, times: Infinity });
    const facts = await isolationFacts(ctxWith(git.runTool), run(), primary);
    // The worker's cwd is the primary checkout too, so its own common-dir read fails beside the project's.
    expect(facts.unreadable).toEqual(["the project's git common dir", "git common dir"]);
    expect(facts.violations).toContain("the worker is in the project's primary checkout");
  });
});

describe("hook worker-start", () => {
  const workerStart = HOOK_VERBS.find((v) => v.name === "hook.worker-start")!;

  async function start(runTool: HandlerCtx["runTool"], cwd: string) {
    const ctx = ctxWith(runTool);
    const args = { input: JSON.stringify({ cwd, session_id: "s-1" }) };
    const prepared = await workerStart.prepare!(ctx, args);
    return tx(db, () => workerStart.apply!(ctx, args, prepared));
  }

  test("an unreadable fact neither fails the run nor starts it: the worker is unverified, its session kept for the resume", async () => {
    const result = await start(flakyGit({ match: "--git-common-dir", cwd: primary, times: Infinity }).runTool, worktree);
    expect(result.data).toMatchObject({ run: "r1", isolation: "unverified", unreadable: ["the project's git common dir"] });
    expect(run()).toMatchObject({ state: "running", liveness: "starting", worker_started_at: null, last_hook_at: null, agent_session: "s-1" });
    expect(startedSince(run(), run().started_at)).toBe(false);
    expect(events()).toEqual(["run.isolation_unverified"]);
    // A launch that records the worker's process after this worker-start stops it (src/lifecycle/launcher.ts recordWorker).
    expect(isolationUnverifiedSince(db, "r1", 0)).toBe(true);
    expect(isolationUnverifiedSince(db, "r1", Date.now() + 60_000)).toBe(false);
  });

  test("a read that recovers within its retries starts the worker as before", async () => {
    const result = await start(flakyGit({ match: "--git-common-dir", cwd: primary, times: 2 }).runTool, worktree);
    expect(result.data).toMatchObject({ run: "r1", isolation: "ok" });
    expect(run().worker_started_at).not.toBeNull();
    expect(events()).toContain("run.worker_started");
    expect(isolationUnverifiedSince(db, "r1", 0)).toBe(false);
  });
});
