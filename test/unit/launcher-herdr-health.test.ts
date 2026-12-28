import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { loadConfig } from "../../src/config/config.ts";
import { tx, type Db } from "../../src/db/db.ts";
import { Launcher } from "../../src/lifecycle/launcher.ts";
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
