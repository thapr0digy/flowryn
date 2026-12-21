import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseConfig } from "../../src/config/config.ts";
import { migrate, openDb, tx, type Db } from "../../src/db/db.ts";
import { SEES_ALL as ALL } from "../../src/leader/scope.ts";
import { capacityView } from "../../src/sched/verbs.ts";

/**
 * `flowryn capacity` lists waiting runs in the scheduler's grant order: a run waiting
 * past the 10 min capacity deadline ([waits] capacity_min) first, then drain before fill.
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

/** A `fix` run waiting for a grant at `stage`, waiting since `waitedMin` minutes ago. */
function waiting(task: string, stage: "build" | "ship", waitedMin: number): void {
  tx(db, () => {
    db.query("INSERT INTO task_policy (task_id, project_id, kind, delivery_mode, yolo, workflow, created_at) VALUES (?1, 'web', 'ship', 'local-only', 1, 'fix', 0)").run(task);
    db.query(
      `INSERT INTO runs (id, task_id, harness, harness_version, model, state, liveness, workflow, stage, stage_state, pending_launch, waiting_since, worktree_path, branch, base_sha,
         token_hash, started_at, updated_at)
       VALUES (?1, ?2, 'claude', '1', 'opus', 'running', 'idle', 'fix', ?3, 'waiting', 'stage', ?4, ?5, 'b', 'abc', 'h', 1, 1)`,
    ).run(`r-${task}`, task, stage, NOW - waitedMin * MIN, join(dir, task));
  });
}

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
