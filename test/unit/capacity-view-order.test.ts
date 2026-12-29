import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseConfig } from "../../src/config/config.ts";
import { migrate, openDb, tx, type Db } from "../../src/db/db.ts";
import { SEES_ALL as ALL } from "../../src/leader/scope.ts";
import { grantJobLease } from "../../src/sched/pools.ts";
import { capacityView } from "../../src/sched/verbs.ts";

/**
 * `flowryn capacity` lists waiting runs in the scheduler's grant order
 * (docs/notes/2026-12-26-a-ship-that-p7.md).
 */

const MIN = 60_000;
const NOW = 100 * MIN;
let dir: string;
let db: Db;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "fw-cap-order-"));
  db = openDb(join(dir, "flowryn.db"));
  migrate(db);
  db.query("INSERT INTO projects (id, repo_url, path, default_branch, delivery_mode) VALUES ('web', '', ?1, 'main', 'local-only')").run(join(dir, "web"));
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

/** A run of `workflow` (a `fix` ship by default) waiting for a grant at `stage`, waiting since `waitedMin` minutes ago. */
function waiting(task: string, stage: string, waitedMin: number, { kind = "ship", workflow = "fix", project = "web" }: { kind?: "ship" | "scout"; workflow?: string; project?: string } = {}): void {
  tx(db, () => {
    db.query("INSERT INTO task_policy (task_id, project_id, kind, delivery_mode, yolo, workflow, created_at) VALUES (?1, ?4, ?2, 'local-only', 1, ?3, 0)").run(task, kind, workflow, project);
    db.query(
      `INSERT INTO runs (id, task_id, harness, harness_version, model, state, liveness, workflow, stage, stage_state, pending_launch, waiting_since, worktree_path, branch, base_sha,
         token_hash, started_at, updated_at)
       VALUES (?1, ?2, 'claude', '1', 'opus', 'running', 'idle', ?3, ?4, 'waiting', 'stage', ?5, ?6, 'b', 'abc', 'h', 1, 1)`,
    ).run(`r-${task}`, task, workflow, stage, NOW - waitedMin * MIN, join(dir, task));
  });
}
const scout = (task: string, waitedMin: number, project = "web") => waiting(task, "investigate", waitedMin, { kind: "scout", workflow: "scout", project });
const addProject = (id: string, priority: number) =>
  db.query("INSERT INTO projects (id, repo_url, path, default_branch, delivery_mode, priority) VALUES (?1, '', ?2, 'main', 'local-only', ?3)").run(id, join(dir, id), priority);

const order = () => (capacityView({ db, config: parseConfig("", "/tmp/fw-cap-order"), now: NOW }, ALL).data.waiting as { task: string }[]).map((w) => w.task);

describe("the capacity view's waiting runs", () => {
  test("under the deadline, drain before fill: the stage closer to shipping is listed before older work further back", () => {
    waiting("t-far", "build", 9);
    waiting("t-near", "ship", 1);
    expect(order()).toEqual(["t-near", "t-far"]);
  });

  test("a run waiting past the capacity deadline is listed first, ahead of a newer stage closer to shipping", () => {
    waiting("t-far", "build", 11);
    waiting("t-near", "ship", 1);
    expect(order()).toEqual(["t-far", "t-near"]);
  });
});

describe("a ship's research stage before a scout's (docs/notes/2026-12-26-a-ship-that-p7.md)", () => {
  test("a waiting design stage of a ship is listed before an older scout; scouts keep their order", () => {
    scout("t-scout-old", 8);
    scout("t-scout-new", 3);
    waiting("t-design", "design", 1, { workflow: "auto" });
    expect(order()).toEqual(["t-design", "t-scout-old", "t-scout-new"]);
  });

  test("a newer design stage is listed before overdue scouts, which stay oldest first", () => {
    scout("t-scout-overdue", 20);
    scout("t-scout-oldest", 30);
    scout("t-scout", 2);
    waiting("t-design", "design", 1, { workflow: "auto" });
    expect(order()).toEqual(["t-design", "t-scout-oldest", "t-scout-overdue", "t-scout"]);
  });

  test("an overdue scout of a low-priority project is listed before a new scout of a high-priority one, after a design stage", () => {
    addProject("low", 3);
    addProject("high", 1);
    scout("t-scout-new-high", 1, "high");
    scout("t-scout-overdue-low", 180, "low");
    waiting("t-design", "design", 1, { workflow: "auto", project: "low" });
    expect(order()).toEqual(["t-design", "t-scout-overdue-low", "t-scout-new-high"]);
  });

  test("worker-pool stages keep their order beside overdue scouts: an overdue build, then the stage closest to shipping", () => {
    scout("t-scout-overdue", 30);
    waiting("t-far", "build", 9);
    waiting("t-near", "ship", 1);
    waiting("t-build-overdue", "build", 11);
    expect(order()).toEqual(["t-build-overdue", "t-near", "t-far", "t-scout-overdue"]);
  });
});

/** As `dispatch --fixes-main` records it. */
const filedAsMainFix = (task: string) =>
  db.query("INSERT INTO events (ulid, ts, source, task_id, kind, payload) VALUES (?1, 1, 'cli', ?2, 'main.fix_filed', '{}')").run(`u-${task}`, task);
/** As `flowryn shared-failure link` records it. */
const linkedAsSharedFix = (task: string, state: "open" | "fixed" = "open") =>
  db.query("INSERT INTO shared_failures (project_id, check_name, failure_key, lines, first_seen, fix_task, state) VALUES ('web', 'bench', ?1, '', 1, ?2, ?3)").run(`k-${task}`, task, state);

describe("a fix for main in grant order (docs/notes/2026-12-26-a-ship-that-p7.md)", () => {
  test("a fix for main is listed ahead of an overdue run and of a stage closer to shipping", () => {
    waiting("t-overdue", "build", 30);
    waiting("t-near", "ship", 2);
    waiting("t-fix", "build", 1);
    filedAsMainFix("t-fix");
    expect(order()).toEqual(["t-fix", "t-overdue", "t-near"]);
  });

  test("a shared failure's linked fix ranks as a fix for main; among fixes the oldest goes first", () => {
    waiting("t-old", "ship", 30);
    waiting("t-linked", "build", 2);
    waiting("t-filed", "build", 4);
    waiting("t-was-linked", "build", 20);
    filedAsMainFix("t-filed");
    linkedAsSharedFix("t-linked");
    linkedAsSharedFix("t-was-linked", "fixed");
    expect(order()).toEqual(["t-filed", "t-linked", "t-old", "t-was-linked"]);
  });
});

const view = () => capacityView({ db, config: parseConfig("[capacity]\nworker = 1\n", "/tmp/fw-cap-order"), now: NOW }, ALL).data;
const holdWorker = (task: string, stage: "build" | "ship", grantedAt: number) => db.query("INSERT INTO pool_leases (pool, run_id, stage, granted_at) VALUES ('worker', ?1, ?2, ?3)").run(`r-${task}`, stage, grantedAt);
const borrowForLens = (grantedAt: number) => tx(db, () => grantJobLease(db, { kind: "panel", id: "p1:lens", taskId: null }, "worker", { worker: 1 }, grantedAt, true));
const why = (task: string) => (view().waiting as { task: string; why: string }[]).find((w) => w.task === task)?.why;

describe("the ship reserve in the capacity view (docs/notes/2026-12-23-finished-work-lands-8u.md)", () => {
  test("the worker pool keeps its honest count; ship_slot reads free, then in use", () => {
    waiting("t-build", "build", 5);
    holdWorker("t-build", "build", 1);
    waiting("t-ship", "ship", 1);
    waiting("t-next", "build", 2);
    expect(view().ship_slot).toBe("free: a ship stage may take 1 worker slot over the cap");
    expect(why("t-ship")).toBe("next pass");
    expect(why("t-next")).toBe("full: worker");
    holdWorker("t-ship", "ship", 2);
    expect((view().pools as { pool: string; used: number; cap: number }[]).find((p) => p.pool === "worker")).toEqual({ pool: "worker", used: 2, cap: 1 });
    expect(view().ship_slot).toBe("in use: worker 2/1");
    borrowForLens(3);
    expect(view().ship_slot).toBe("in use: worker 3/1");
  });

  test("a review panel's borrowed slot is not the reserve in use, even beside a ship on a slot under the cap; a ship waits meanwhile", () => {
    waiting("t-ship", "ship", 5);
    holdWorker("t-ship", "ship", 1);
    borrowForLens(2);
    waiting("t-next", "ship", 1);
    expect(view().ship_slot).toBe("not in use, but a ship stage waits: other work is over the cap (worker 2/1)");
    expect(why("t-next")).toBe("full: worker");
  });
});
