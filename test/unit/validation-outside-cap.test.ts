import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_SCHED } from "../../src/config/workflows.ts";
import { migrate, openDb, tx, type Db } from "../../src/db/db.ts";
import { getRunWithPolicy } from "../../src/lifecycle/runs.ts";
import { parseNmStatus } from "../../src/policy/nomistakes.ts";
import { applyNmObservation } from "../../src/reconcile/delivery.ts";
import { releaseLeases } from "../../src/sched/pools.ts";

/**
 * A no-mistakes pipeline started outside its ship stage's validation slot is a
 * P1 (validation_outside_cap). Each pipeline run is judged once, at its first
 * sighting: one started under the granted stage and still in its ci step when
 * the delivery is sent back (stage ship waiting again) did not start outside
 * the cap (task a-worker-cannot-dw: two false P1s on 2026-11-28/29).
 */

let dir: string;
let db: Db;
let now: number;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "fw-vcap-"));
  db = openDb(join(dir, "flowryn.db"));
  migrate(db);
  now = Date.now();
  tx(db, () => {
    db.query("INSERT INTO projects (id, repo_url, path, default_branch, delivery_mode) VALUES ('p', 'u', '/p', 'main', 'no-mistakes')").run();
    db.query("INSERT INTO task_policy (task_id, project_id, kind, delivery_mode, yolo, workflow, created_at) VALUES ('t1', 'p', 'ship', 'no-mistakes', 0, 'fix', ?1)").run(now);
    db.query(
      `INSERT INTO runs (id, task_id, harness, harness_version, state, liveness, workflow, stage, stage_state, worktree_path, branch, base_sha, token_hash, started_at, updated_at)
       VALUES ('r1', 't1', 'claude', 'v', 'running', 'busy', 'fix', 'ship', 'active', '/w', 'b', 's', 'r1', ?1, ?1)`,
    ).run(now);
    db.query("INSERT INTO pool_leases (pool, run_id, stage, granted_at) VALUES ('validation', 'r1', 'ship', ?1)").run(now);
  });
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

function status(id: string, state: "running" | "completed"): string {
  return [`run:`, `  id: "${id}"`, "  branch: b", `  status: ${state}`, "  head: abc", '  pr: ""', ...(state === "completed" ? ["outcome: passed"] : []), ""].join("\n");
}

function observe(id: string, state: "running" | "completed" = "running"): void {
  now += 30_000;
  tx(db, () => applyNmObservation(db, getRunWithPolicy(db, "r1")!, parseNmStatus(status(id, state)), DEFAULT_SCHED.validation_stuck_ms, now));
}

/** The delivery (slot released, run ready), then a verify send-back: running again, stage ship waiting for its slot. */
function deliverThenSendBack(): void {
  tx(db, () => {
    releaseLeases(db, "r1", "t1", { keepWorker: false }, "stage ship delivered", now);
    db.query("UPDATE runs SET state = 'ready', stage_state = 'done' WHERE id = 'r1'").run();
  });
  observe("01NM");
  tx(db, () => db.query("UPDATE runs SET state = 'running', stage_state = 'waiting', waiting_since = ?1 WHERE id = 'r1'").run(now));
}

function outsideCap(): string[] {
  return (db.query("SELECT line FROM items WHERE kind = 'validation_outside_cap'").all() as { line: string }[]).map((i) => i.line);
}

function runState(): string {
  return (db.query("SELECT state FROM runs WHERE id = 'r1'").get() as { state: string }).state;
}

describe("a pipeline judged against its validation slot once, at its first sighting", () => {
  test("a pipeline started under the granted stage, still in its ci step after a send-back, is not flagged", () => {
    observe("01NM");
    expect(runState()).toBe("validating");
    deliverThenSendBack();
    observe("01NM");
    expect(runState()).toBe("validating");
    expect(outsideCap()).toEqual([]);
  });

  test("a new pipeline started while stage ship waits is flagged", () => {
    observe("01NM");
    observe("01NM", "completed");
    deliverThenSendBack();
    observe("01NEW");
    expect(outsideCap()).toEqual([expect.stringContaining("Validation started outside the cap")]);
  });

  test("a pipeline first seen while stage ship waits is flagged", () => {
    tx(db, () => {
      releaseLeases(db, "r1", "t1", { keepWorker: false }, "test", now);
      db.query("UPDATE runs SET stage_state = 'waiting', waiting_since = ?1 WHERE id = 'r1'").run(now);
    });
    observe("01NM");
    expect(outsideCap()).toEqual([expect.stringContaining("before stage ship holds its slot")]);
  });
});
