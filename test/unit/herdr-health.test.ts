import { accountById } from "../../src/config/accounts.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "../../src/config/config.ts";
import { migrate, openDb, tx, type Db } from "../../src/db/db.ts";
import { checkStart, type StartDeps } from "../../src/lifecycle/dispatch.ts";
import type { ProjectRow } from "../../src/lifecycle/projects.ts";
import { alertHerdrIfDue, herdrEpisode, noteHerdrDown, noteHerdrNeeded, noteHerdrUnused, noteHerdrUp } from "../../src/reconcile/herdr-health.ts";
import type { Subscription, TerminalRuntime } from "../../src/runtime/terminal.ts";
import { HerdrWatcher } from "../../src/watch/herdr.ts";

const dirs: string[] = [];
const dbs: Db[] = [];
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function scratch(): { dir: string; db: Db } {
  const dir = mkdtempSync(join(tmpdir(), "fw-herdr-health-"));
  dirs.push(dir);
  const db = openDb(join(dir, "flowryn.db"));
  dbs.push(db);
  migrate(db);
  return { dir, db };
}

function eventCount(db: Db, kind: string): number {
  return (db.query("SELECT COUNT(*) AS n FROM events WHERE kind = ?1").get(kind) as { n: number }).n;
}

describe("Herdr outage episode", () => {
  test("a dispatch-started episode ends on the next successful ping", async () => {
    const { dir, db } = scratch();
    let reachable = false;
    let clock = 1_000;
    const runtime = {
      ping: async () => {
        if (!reachable) throw new Error("connect ENOENT");
      },
    } as unknown as TerminalRuntime;
    const deps: StartDeps = {
      db,
      config: () => defaultConfig(dir),
      runtime: () => runtime,
      harnessVersion: async () => null,
      git: async () => null,
      now: () => clock,
    };
    const project = { id: "web", path: dir, default_branch: "main" } as ProjectRow;

    await expect(checkStart(deps, project, accountById(defaultConfig(dir), "claude"))).rejects.toMatchObject({ code: "herdr_unavailable" });
    expect(herdrEpisode(db, "herdr")).toEqual({ since: 1_000, detail: "connect ENOENT" });

    reachable = true;
    clock = 5_000;
    await expect(checkStart(deps, project, accountById(defaultConfig(dir), "claude"))).rejects.not.toMatchObject({ code: "herdr_unavailable" });
    expect(herdrEpisode(db, "herdr")).toBeNull();
    expect(eventCount(db, "herdr.reachable")).toBe(1);

    await expect(checkStart(deps, project, accountById(defaultConfig(dir), "claude"))).rejects.not.toMatchObject({ code: "herdr_unavailable" });
    expect(eventCount(db, "herdr.reachable")).toBe(1);
  });

  test("each host keeps its own episode and P1: Herdr answering never ends an hc outage", () => {
    const { db } = scratch();
    db.query("INSERT INTO projects (id, repo_url, path, default_branch, delivery_mode) VALUES ('flowryn', 'https://example.test/f.git', '/tmp/f', 'main', 'no-mistakes')").run();
    db.query("INSERT INTO task_policy (task_id, project_id, kind, delivery_mode, yolo, workflow, created_at) VALUES ('flowryn-a', 'flowryn', 'ship', 'no-mistakes', 0, 'fix', 1)").run();
    db.query(
      `INSERT INTO runs (id, task_id, harness, harness_version, state, liveness, workflow, stage, worktree_path, branch, base_sha, token_hash, started_at, updated_at, herdr_session)
       VALUES ('r1', 'flowryn-a', 'claude', '1', 'running', 'unknown', 'fix', 'build', '/tmp/wt', 'fm/x', 'abc', 'h', 1, 1, 'hc:/s/hc.sock')`,
    ).run();
    tx(db, () => {
      noteHerdrDown(db, "hc", "connect ECONNREFUSED", "reconciler", 1_000);
      noteHerdrDown(db, "herdr", "connect ENOENT", "reconciler", 2_000);
    });
    // Herdr has no open run and nothing held up: no P1 for it. hc has one.
    expect(tx(db, () => alertHerdrIfDue(db, "herdr", 0, 10_000))).toBeNull();
    const hcItem = tx(db, () => alertHerdrIfDue(db, "hc", 0, 10_000));
    expect(hcItem).not.toBeNull();
    const line = (db.query("SELECT line, task_id FROM items WHERE kind = 'herdr_unreachable' AND state = 'open'").get() as { line: string; task_id: string });
    expect(line.task_id).toBe("terminal:hc");
    expect(line.line).toStartWith("herdr-core (hc) is unreachable");
    expect(line.line).toContain("1 open run(s)");

    expect(tx(db, () => noteHerdrUp(db, "herdr", "reconciler", 11_000))).toBe(true);
    expect(herdrEpisode(db, "herdr")).toBeNull();
    expect(herdrEpisode(db, "hc")).toEqual({ since: 1_000, detail: "connect ECONNREFUSED" });
    expect((db.query("SELECT COUNT(*) AS n FROM items WHERE kind = 'herdr_unreachable' AND state = 'open'").get() as { n: number }).n).toBe(1);

    expect(tx(db, () => noteHerdrUp(db, "hc", "reconciler", 12_000))).toBe(true);
    expect((db.query("SELECT COUNT(*) AS n FROM items WHERE kind = 'herdr_unreachable' AND state = 'open'").get() as { n: number }).n).toBe(0);
  });

  test("a host going out of use ends its episode and resolves its P1, so a rollback mid-outage leaves no stale alert", () => {
    const { db } = scratch();
    tx(db, () => noteHerdrNeeded(db, "hc", "connect ECONNREFUSED", "herdr", 1_000));
    expect(tx(db, () => alertHerdrIfDue(db, "hc", 0, 10_000))).not.toBeNull();

    expect(tx(db, () => noteHerdrUnused(db, "hc", "herdr", 20_000))).toBe(true);
    expect(herdrEpisode(db, "hc")).toBeNull();
    expect((db.query("SELECT COUNT(*) AS n FROM items WHERE kind = 'herdr_unreachable' AND state = 'open'").get() as { n: number }).n).toBe(0);
    expect(eventCount(db, "herdr.unused")).toBe(1);
    expect(eventCount(db, "herdr.reachable")).toBe(0);
    expect(tx(db, () => noteHerdrUnused(db, "hc", "herdr", 21_000))).toBe(false);
  });
});

describe("HerdrWatcher", () => {
  test("a watcher stopped while its subscribe is in flight closes the late subscription and reports no connection", async () => {
    let finish!: () => void;
    let closed = 0;
    const runtime = {
      subscribe: () =>
        new Promise<Subscription>((resolve) => {
          finish = () => resolve({ close: () => closed++ } as Subscription);
        }),
    } as unknown as TerminalRuntime;
    let connected = 0;
    const watcher = new HerdrWatcher({ runtime: () => runtime, onPane: () => undefined, onConnected: () => connected++, log: () => undefined });
    const started = watcher.start();
    watcher.stop();
    finish();
    await started;
    expect(closed).toBe(1);
    expect(connected).toBe(0);
  });
});
