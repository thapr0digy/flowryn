import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../../src/config/config.ts";
import { tx, type Db } from "../../src/db/db.ts";
import { GIT_DEADLINE_RETRIES, gitDeferrals, gitRetryAt, gitStep } from "../../src/lifecycle/launch-retry.ts";
import { Launcher, type GitResult } from "../../src/lifecycle/launcher.ts";
import { ensureLaunchOperation, openOperation } from "../../src/lifecycle/operations.ts";
import { cancelRun, failRun, getRunWithPolicy } from "../../src/lifecycle/runs.ts";
import { activateStage } from "../../src/lifecycle/stages.ts";
import { INCOMPLETE, TIMED_OUT } from "../../src/runtime/bounded.ts";
import { herdrEpisode, noteHerdrDown } from "../../src/reconcile/herdr-health.ts";
import { TerminalError, type TerminalRuntime } from "../../src/runtime/terminal.ts";
import { makeRepo } from "../helpers/fleet-env.ts";
import { makeHome, type TestHome } from "../helpers/harness.ts";

const homes: TestHome[] = [];
const dbs: Db[] = [];
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
  for (const home of homes.splice(0)) home.cleanup();
});

const unreachable = () => Promise.reject(new TerminalError("unreachable", "connect ENOENT"));

/** A run whose worker is gone, to be resumed into a new workspace on a host whose calls `calls` overrides. */
function resumable(endpoint: string, calls: Partial<TerminalRuntime>) {
  const h = makeHome();
  homes.push(h);
  const repo = makeRepo(join(h.home, "repo"));
  const db = h.db();
  dbs.push(db);
  let clock = 10_000;
  const now = () => ++clock;
  db.query("INSERT INTO projects (id, repo_url, path, default_branch, delivery_mode) VALUES ('web', 'u', ?1, 'main', 'local-only')").run(repo);
  db.query("INSERT INTO task_policy (task_id, project_id, kind, delivery_mode, yolo, workflow, created_at) VALUES ('t1', 'web', 'scout', 'local-only', 0, 'scout', 1)").run();
  db.query(
    `INSERT INTO runs (id, task_id, harness, harness_version, state, liveness, workflow, stage, pane_id, workspace_id, herdr_session, agent_session, worktree_path, branch, base_sha, token_hash, started_at, updated_at)
     VALUES ('r1', 't1', 'pi', '1', 'running', 'dead', 'scout', 'investigate', 'old:1', 'old', ?1, 'sess', ?2, 'main', 'abc', 'h', 1, 1)`,
  ).run(endpoint, repo);
  const runtime = {
    endpoint,
    openWorkspace: () => Promise.resolve({ workspaceId: "new", rootPaneId: "new:1" }),
    tagPane: () => Promise.resolve(),
    closeWorkspace: () => Promise.resolve(),
    startAgent: () => Promise.resolve(),
    harnessProcess: () => Promise.resolve(null),
    readPane: () => Promise.resolve(null),
    ...calls,
  } as unknown as TerminalRuntime;
  const { config } = loadConfig(h.home);
  const launcher = new Launcher({
    db,
    config: () => config,
    runtime: () => runtime,
    log: () => {},
    now,
    git: async (args, cwd) => {
      const proc = Bun.spawnSync(["git", ...args], { cwd: cwd ?? repo });
      return { exitCode: proc.exitCode, stdout: proc.stdout.toString(), stderr: proc.stderr.toString() };
    },
    gitTimeoutMs: 10_000,
    flowrynBin: async () => "/bin/true",
    socketPath: join(h.home, "sock"),
    home: h.home,
    refreshNoMistakesSettings: () => {},
  });
  const reachable = () => (db.query("SELECT COUNT(*) AS n FROM events WHERE kind = 'herdr.reachable'").get() as { n: number }).n;
  return { db, now, launcher, reachable };
}

describe("a launch during a terminal host outage", () => {
  test("an outage that begins while the replaced workspace closes is not ended by the calls answered before it", async () => {
    let since = 0;
    const env = resumable("/tmp/herdr.sock", {
      closeWorkspace: () => {
        since = env.now();
        tx(env.db, () => noteHerdrDown(env.db, "herdr", "connect ENOENT", "herdr", since));
        return unreachable();
      },
      startAgent: unreachable,
    });
    expect(await env.launcher.launch("r1", "resume")).toBe("deferred");
    expect(since).toBeGreaterThan(0);
    expect(herdrEpisode(env.db, "herdr")?.since).toBe(since);
    expect(env.reachable()).toBe(0);
  });

  test("a deferred launch on hc, whose workspace opens without a call to the host, does not end the outage", async () => {
    const env = resumable("hc:/tmp/hc.sock", { closeWorkspace: unreachable, startAgent: unreachable });
    const since = env.now();
    tx(env.db, () => noteHerdrDown(env.db, "hc", "connect ENOENT", "herdr", since));
    expect(await env.launcher.launch("r1", "resume")).toBe("deferred");
    expect(herdrEpisode(env.db, "hc")?.since).toBe(since);
    expect(env.reachable()).toBe(0);
  });

  test("a host that starts the worker answered: the outage ends", async () => {
    const env = resumable("hc:/tmp/hc.sock", {});
    tx(env.db, () => noteHerdrDown(env.db, "hc", "connect ENOENT", "herdr", env.now()));
    await env.launcher.launch("r1", "resume");
    expect(herdrEpisode(env.db, "hc")).toBeNull();
    expect(env.reachable()).toBe(1);
  });
});

/** runBounded's answer for a call it cut off at its deadline (src/runtime/bounded.ts). */
const CUT_OFF: GitResult = { exitCode: TIMED_OUT, stdout: "", stderr: "git worktree did not finish within 10000 ms\n" };
const TODAYS_REASON = "launch failed: git worktree add failed: git worktree did not finish within 10000 ms";

/**
 * A new scout run on the git worktree provider, granted by the scheduler (its stage active, its slot held, its
 * launch a requested operation), whose launch git answers through `cut`: a result to report instead of git's, or
 * null to run git. `grant()` is the scheduler's grant again; `herdr` makes the host unreachable or its workspace time out.
 */
function freshLaunch(cut: (args: string[]) => GitResult | null) {
  const h = makeHome();
  homes.push(h);
  const repo = makeRepo(join(h.home, "repo"));
  const db = h.db();
  dbs.push(db);
  let clock = 10_000;
  const now = () => ++clock;
  const base = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: repo }).stdout.toString().trim();
  const planned = join(h.home, "wt", "t1");
  db.query("INSERT INTO projects (id, repo_url, path, default_branch, delivery_mode) VALUES ('web', 'u', ?1, 'main', 'local-only')").run(repo);
  db.query("INSERT INTO task_policy (task_id, project_id, kind, delivery_mode, yolo, workflow, created_at) VALUES ('t1', 'web', 'scout', 'local-only', 0, 'scout', 1)").run();
  db.query(
    `INSERT INTO runs (id, task_id, harness, harness_version, state, liveness, workflow, stage, stage_state, pending_launch, agent_session, worktree_path, branch, base_sha, token_hash, started_at, updated_at)
     VALUES ('r1', 't1', 'pi', '1', 'launching', 'starting', 'scout', 'investigate', 'waiting', 'fresh', 'sess', ?1, 'fl/t1', ?2, 'h', 1, 1)`,
  ).run(planned, base);
  const { config } = loadConfig(h.home);
  const herdr = { reachable: true, opens: true };
  const runtime = {
    endpoint: "/tmp/herdr.sock",
    openWorkspace: () => (herdr.opens ? Promise.resolve({ workspaceId: "w", rootPaneId: "w:1" }) : Promise.reject(new TerminalError("timeout", "herdr did not answer"))),
    tagPane: () => Promise.resolve(),
    closeWorkspace: () => Promise.resolve(),
    startAgent: () => Promise.resolve(),
    harnessProcess: () => Promise.resolve({ identity: { pid: 2_147_000, start: 1, exe: "pi" }, process: { pid: 2_147_000, argv0: "pi" } }),
    readPane: () => Promise.resolve(null),
  } as unknown as TerminalRuntime;
  const gitCalls: string[][] = [];
  const launcher = new Launcher({
    db,
    config: () => config,
    runtime: () => (herdr.reachable ? runtime : null),
    log: () => {},
    now,
    git: async (args, cwd) => {
      gitCalls.push(args);
      const proc = Bun.spawnSync(["git", ...args], { cwd: cwd ?? repo });
      const real = { exitCode: proc.exitCode, stdout: proc.stdout.toString(), stderr: proc.stderr.toString() };
      return cut(args) ?? real;
    },
    gitTimeoutMs: 10_000,
    flowrynBin: async () => "/bin/true",
    socketPath: join(h.home, "sock"),
    home: h.home,
    refreshNoMistakesSettings: () => {},
  });
  const grant = () =>
    tx(db, () => {
      const run = getRunWithPolicy(db, "r1")!;
      activateStage(db, config, run, now());
      ensureLaunchOperation(db, run, "fresh", "scheduler", "daemon", now());
    });
  const run = () => db.query("SELECT state, stage_state, pending_launch FROM runs WHERE id = 'r1'").get() as { state: string; stage_state: string; pending_launch: string | null };
  const liveLeases = () => (db.query("SELECT COUNT(*) AS n FROM pool_leases WHERE run_id = 'r1' AND released_at IS NULL").get() as { n: number }).n;
  const events = (kind: string) => db.query("SELECT payload FROM events WHERE run_id = 'r1' AND kind = ?1 ORDER BY seq").all(kind).map((e) => JSON.parse((e as { payload: string }).payload) as Record<string, unknown>);
  const herdrTrail = () => (db.query("SELECT (SELECT COUNT(*) FROM events WHERE kind LIKE 'herdr.%') + (SELECT COUNT(*) FROM items WHERE kind LIKE 'herdr%') AS n").get() as { n: number }).n;
  const worktrees = () => Bun.spawnSync(["git", "worktree", "list", "--porcelain"], { cwd: repo }).stdout.toString();
  grant();
  return { db, repo, planned, launcher, grant, run, liveLeases, events, herdrTrail, worktrees, gitCalls, herdr };
}

const isAdd = (args: string[]) => args.includes("worktree") && args.includes("add");
const isList = (args: string[]) => args.includes("worktree") && args.includes("list");

function gitIn(cwd: string, ...args: string[]): string {
  const proc = Bun.spawnSync(["git", ...args], { cwd });
  if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${proc.stderr.toString()}`);
  return proc.stdout.toString().trim();
}

/** The lock `git worktree add` holds until it finishes, which a SIGKILL leaves behind. */
function lockAsInitializing(worktree: string): void {
  writeFileSync(join(gitIn(worktree, "rev-parse", "--absolute-git-dir"), "locked"), "initializing\n");
}

describe("a launch whose prep git is cut off at its deadline", () => {
  test("a cut-off worktree add defers through the scheduler: launch pending, slot released, its partial worktree removed, one event, no Herdr item", async () => {
    // git runs the add, then the call is reported cut off: the half-made worktree a killed add can leave.
    const env = freshLaunch((args) => (isAdd(args) ? CUT_OFF : null));
    expect(env.liveLeases()).toBeGreaterThan(0);
    expect(await env.launcher.launch("r1", "fresh")).toBe("deferred");
    expect(env.run()).toEqual({ state: "launching", stage_state: "waiting", pending_launch: "fresh" });
    expect(env.liveLeases()).toBe(0);
    expect(env.events("run.launch_deferred")).toEqual([
      { mode: "fresh", reason: "git worktree add failed: git worktree did not finish within 10000 ms", cause: "git_deadline", step: "worktree add", deadline_ms: 10_000, attempt: 1, of: GIT_DEADLINE_RETRIES },
    ]);
    expect(env.events("run.failed")).toEqual([]);
    expect(env.herdrTrail()).toBe(0);
    expect(openOperation(env.db, "r1")).toMatchObject({ kind: "launch", phase: "requested", mode: "fresh" });
    expect(existsSync(env.planned)).toBe(false);
    expect(env.worktrees()).not.toContain(env.planned);
  });

  test("once git answers in time, the next grant launches it and the count starts over", async () => {
    let cuts = 1;
    const env = freshLaunch((args) => (isAdd(args) && cuts-- > 0 ? CUT_OFF : null));
    expect(await env.launcher.launch("r1", "fresh")).toBe("deferred");
    env.grant();
    expect(await env.launcher.launch("r1", "fresh")).toBe("launched");
    expect(env.run()).toMatchObject({ state: "running", pending_launch: null });
    expect(gitDeferrals(env.db, "r1")).toEqual({ count: 0, last: null });
    expect(env.worktrees()).toContain(realpathSync(env.planned));
    expect(env.herdrTrail()).toBe(0);
  });

  test("a git exit 128 still fails the run as it always has", async () => {
    const env = freshLaunch((args) => (isAdd(args) ? { exitCode: 128, stdout: "", stderr: "fatal: invalid reference: fl/t1\n" } : null));
    expect(await env.launcher.launch("r1", "fresh")).toBe("failed");
    expect(env.run()).toMatchObject({ state: "failed", pending_launch: null });
    expect(env.events("run.failed").map((e) => e.reason)).toEqual(["launch failed: git worktree add failed: fatal: invalid reference: fl/t1"]);
    expect(env.events("run.launch_deferred")).toEqual([]);
  });

  test(`the cut-off after ${GIT_DEADLINE_RETRIES} deferred in a row fails the run with the reason it has always had`, async () => {
    const env = freshLaunch((args) => (isAdd(args) ? CUT_OFF : null));
    for (let attempt = 1; attempt <= GIT_DEADLINE_RETRIES; attempt++) {
      if (attempt > 1) env.grant();
      expect(await env.launcher.launch("r1", "fresh")).toBe("deferred");
    }
    env.grant();
    expect(await env.launcher.launch("r1", "fresh")).toBe("failed");
    expect(env.events("run.launch_deferred").map((e) => e.attempt)).toEqual([1, 2, 3]);
    expect(env.events("run.failed").map((e) => e.reason)).toEqual([TODAYS_REASON]);
    expect(env.liveLeases()).toBe(0);
  });

  test("a cut-off read is never taken as git's answer: a cut branch lookup defers before any worktree add", async () => {
    const env = freshLaunch((args) => (args.includes("--verify") ? { exitCode: TIMED_OUT, stdout: "", stderr: "git rev-parse did not finish within 10000 ms\n" } : null));
    expect(await env.launcher.launch("r1", "fresh")).toBe("deferred");
    expect(env.gitCalls.filter(isAdd)).toEqual([]);
    expect(env.events("run.launch_deferred").map((e) => e.step)).toEqual(["rev-parse"]);
  });

  test("a killed add's worktree that git still holds locked is cleared, and the retry launches", async () => {
    let cuts = 1;
    const env = freshLaunch((args) => {
      if (!isAdd(args) || cuts-- <= 0) return null;
      lockAsInitializing(env.planned);
      return CUT_OFF;
    });
    expect(await env.launcher.launch("r1", "fresh")).toBe("deferred");
    expect(existsSync(env.planned)).toBe(false);
    expect(env.worktrees()).not.toContain(env.planned);
    env.grant();
    expect(await env.launcher.launch("r1", "fresh")).toBe("launched");
  });

  test("a clearing that is cut off too still defers, for the add's own step, and the retry clears the locked record before its add", async () => {
    let added = false;
    let listCuts = 1;
    const env = freshLaunch((args) => {
      if (isAdd(args) && !added) {
        added = true;
        lockAsInitializing(env.planned);
        return CUT_OFF;
      }
      return added && isList(args) && listCuts-- > 0 ? CUT_OFF : null;
    });
    expect(await env.launcher.launch("r1", "fresh")).toBe("deferred");
    expect(env.events("run.launch_deferred").map((e) => e.step)).toEqual(["worktree add"]);
    expect(existsSync(env.planned)).toBe(false);
    expect(env.worktrees()).toContain(env.planned);
    env.grant();
    expect(await env.launcher.launch("r1", "fresh")).toBe("launched");
    expect(env.worktrees()).toContain(realpathSync(env.planned));
  });

  test("a clearing that fails without being cut off fails the run, naming the path", async () => {
    let added = false;
    const env = freshLaunch((args) => {
      if (isAdd(args)) {
        added = true;
        return CUT_OFF;
      }
      return added && isList(args) ? { exitCode: 128, stdout: "", stderr: "fatal: broken\n" } : null;
    });
    expect(await env.launcher.launch("r1", "fresh")).toBe("failed");
    expect(env.events("run.launch_deferred")).toEqual([]);
    expect(env.events("run.failed")[0]!.reason).toContain(`its partial worktree ${env.planned} was not removed`);
  });

  test("output over the cap (125) is no deadline: the launch is not deferred", async () => {
    const env = freshLaunch((args) => (isAdd(args) ? { exitCode: INCOMPLETE, stdout: "", stderr: "git worktree printed too much\n" } : null));
    expect(await env.launcher.launch("r1", "fresh")).toBe("failed");
    expect(env.events("run.launch_deferred")).toEqual([]);
    expect(env.events("run.failed").map((e) => e.reason)).toEqual(["launch failed: git worktree add failed: git worktree printed too much"]);
  });

  test("a pool slot left half switched by a cut-off switch launches on the retry", async () => {
    let cuts = 1;
    const env = freshLaunch((args) => {
      if (!args.includes("switch") || cuts-- <= 0) return null;
      gitIn(env.planned, "switch", "-q", "--detach");
      writeFileSync(join(env.planned, "README.md"), "half written");
      writeFileSync(join(gitIn(env.planned, "rev-parse", "--absolute-git-dir"), "index.lock"), "");
      return { exitCode: TIMED_OUT, stdout: "", stderr: "git switch did not finish within 10000 ms\n" };
    });
    gitIn(env.repo, "worktree", "add", "-q", "--detach", env.planned);
    env.db.query("UPDATE runs SET worktree_lease = 'lease-1' WHERE id = 'r1'").run();
    expect(await env.launcher.launch("r1", "fresh")).toBe("deferred");
    env.grant();
    expect(await env.launcher.launch("r1", "fresh")).toBe("launched");
    expect(gitIn(env.planned, "branch", "--show-current")).toBe("fl/t1");
    expect(readFileSync(join(env.planned, "README.md"), "utf8")).toBe("scratch project\n");
  });

  test("a half switched pool slot is still recognised after a Herdr deferral in between", async () => {
    let cuts = 1;
    const env = freshLaunch((args) => {
      if (!args.includes("switch") || cuts-- <= 0) return null;
      gitIn(env.planned, "switch", "-q", "--detach");
      writeFileSync(join(env.planned, "README.md"), "half written");
      return { exitCode: TIMED_OUT, stdout: "", stderr: "git switch did not finish within 10000 ms\n" };
    });
    gitIn(env.repo, "worktree", "add", "-q", "--detach", env.planned);
    env.db.query("UPDATE runs SET worktree_lease = 'lease-1' WHERE id = 'r1'").run();
    expect(await env.launcher.launch("r1", "fresh")).toBe("deferred");
    env.grant();
    env.herdr.reachable = false;
    expect(await env.launcher.launch("r1", "fresh")).toBe("deferred");
    env.herdr.reachable = true;
    expect(await env.launcher.launch("r1", "fresh")).toBe("launched");
    expect(readFileSync(join(env.planned, "README.md"), "utf8")).toBe("scratch project\n");
  });

  test("a launch that got past its git and was deferred by Herdr starts the count over", async () => {
    let cutting = true;
    const env = freshLaunch((args) => (cutting && (isAdd(args) || args.includes("--show-current")) ? CUT_OFF : null));
    for (let attempt = 1; attempt <= GIT_DEADLINE_RETRIES; attempt++) {
      if (attempt > 1) env.grant();
      expect(await env.launcher.launch("r1", "fresh")).toBe("deferred");
    }
    env.grant();
    cutting = false;
    env.herdr.opens = false;
    expect(await env.launcher.launch("r1", "fresh")).toBe("deferred");
    cutting = true;
    expect(await env.launcher.launch("r1", "fresh")).toBe("deferred");
    expect(env.events("run.launch_deferred").map((e) => e.attempt ?? null)).toEqual([1, 2, 3, null, 1]);
    expect(env.events("run.failed")).toEqual([]);
  });

  test("a pool slot with changes no cut-off switch made still fails the run, its changes kept", async () => {
    const env = freshLaunch(() => null);
    gitIn(env.repo, "worktree", "add", "-q", "--detach", env.planned);
    writeFileSync(join(env.planned, "README.md"), "someone's work");
    env.db.query("UPDATE runs SET worktree_lease = 'lease-1' WHERE id = 'r1'").run();
    expect(await env.launcher.launch("r1", "fresh")).toBe("failed");
    expect(env.events("run.failed")[0]!.reason).toContain("is not clean");
    expect(readFileSync(join(env.planned, "README.md"), "utf8")).toBe("someone's work");
  });

  test.each([
    ["failed", failRun],
    ["cancelled", cancelRun],
  ] as const)("a run that %s starts the count over", async (_, end) => {
    const env = freshLaunch((args) => (isAdd(args) ? CUT_OFF : null));
    expect(await env.launcher.launch("r1", "fresh")).toBe("deferred");
    expect(gitDeferrals(env.db, "r1").count).toBe(1);
    tx(env.db, () => end(env.db, getRunWithPolicy(env.db, "r1")!, "stopped", "daemon", 20_000));
    expect(gitDeferrals(env.db, "r1")).toEqual({ count: 0, last: null });
  });
});

describe("gitStep and the retry wait", () => {
  test("the step names the subcommand, and worktree's verb, past -C and flags", () => {
    expect(gitStep(["-C", "/repo", "worktree", "add", "-b", "fl/t1", "/wt", "abc"])).toBe("worktree add");
    expect(gitStep(["-C", "/slot", "switch", "-c", "fl/t1", "abc"])).toBe("switch");
    expect(gitStep(["rev-parse", "HEAD"])).toBe("rev-parse");
  });

  test("the wait doubles the pass for each deferral in a row", () => {
    const at = 1_000;
    expect(gitRetryAt({ count: 0, last: null }, 30_000)).toBeNull();
    expect([1, 2, 3].map((count) => gitRetryAt({ count, last: { at, step: "worktree add", deadlineMs: 10_000 } }, 30_000))).toEqual([31_000, 61_000, 121_000]);
  });
});
