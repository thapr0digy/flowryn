import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrate, openDb, tx, type Db } from "../../src/db/db.ts";
import { appendEvent } from "../../src/db/events.ts";

// The event lookups the daemon's periodic passes run, in their real shapes. Before migration 83
// every kind-only lookup was `SCAN events`: on a 335,000-row log that froze the daemon for minutes
// (docs/notes/2026-12-15-the-daemon-stops-uw.md). Plans, not timings, so the test is load-proof.

let dir: string;
let db: Db;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "fw-events-plan-"));
  db = openDb(join(dir, "flowryn.db"));
  migrate(db);
  const kinds = Array.from({ length: 30 }, (_, i) => `kind.${i}`);
  tx(db, () => {
    for (let i = 0; i < 5000; i++) {
      const run = i % 3 === 0 ? null : `r${i % 200}`;
      appendEvent(db, { source: "daemon", kind: kinds[i % kinds.length]!, runId: run, taskId: run ? `task-${i % 200}` : null, payload: { auto_merge: `am${i % 50}`, project: "p" }, ts: i });
    }
  });
});

afterAll(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

function plan(sql: string): string {
  return (db.query(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]).map((r) => r.detail).join("\n");
}

describe("event lookups use an index, never a full scan", () => {
  test("latest event of a kind (corrections, cost watch, lavish recovery, parked work)", () => {
    const p = plan("SELECT ts FROM events WHERE kind = 'corrections.pass' ORDER BY seq DESC LIMIT 1");
    expect(p).toContain("USING INDEX events_kind (kind=?)");
    expect(p).not.toContain("SCAN events");
  });

  test("count of a kind for one auto-merge (per auto-merge, every pass)", () => {
    const p = plan("SELECT COUNT(*) AS n FROM events WHERE kind = 'auto_merge.verify_requeued' AND json_extract(payload, '$.auto_merge') = 'am1'");
    expect(p).toContain("USING INDEX events_kind (kind=?)");
    expect(p).not.toContain("SCAN events");
  });

  test("kinds since a time (briefing)", () => {
    const p = plan("SELECT ts, kind, payload FROM events WHERE kind IN ('lavish.restarted', 'lavish.gave_up') AND ts > 0 ORDER BY seq");
    expect(p).toContain("USING INDEX events_kind (kind=?)");
    expect(p).not.toContain("SCAN events");
  });

  test("a task's events of a kind (auto-merge base merges, promotion check)", () => {
    const p = plan("SELECT 1 FROM events WHERE task_id = 'task-1' AND kind = 'run.promoted' LIMIT 1");
    expect(p).toContain("USING INDEX events_kind (kind=?)");
    expect(p).not.toContain("SCAN events");
  });

  test("steers joined from their events (corrections), with the per-run hold subquery", () => {
    const p = plan(
      `SELECT m.id FROM events e JOIN messages m ON m.id = json_extract(e.payload, '$.steer')
       WHERE e.kind = 'steer.created' AND e.ts >= 0
         AND NOT EXISTS (SELECT 1 FROM events h WHERE h.kind IN ('run.held', 'run.released') AND h.run_id = m.run_id AND json_extract(h.payload, '$.steer') = m.id)`,
    );
    expect(p).toContain("SEARCH e USING INDEX events_kind (kind=?)");
    expect(p).toContain("SEARCH h USING INDEX events_run_kind (run_id=? AND kind=?)");
    expect(p).not.toMatch(/SCAN (e|h|events)\b/);
  });

  // Design assumption: without ANALYZE statistics SQLite would pick events_kind for these when it is
  // the only kind index, reading every row of a common kind instead of one run's events.
  test("a run's events of a kind seek by run and kind, not by kind alone", () => {
    for (const sql of [
      "SELECT payload FROM events WHERE run_id = 'r1' AND kind = 'run.liveness' ORDER BY seq DESC LIMIT 1",
      "SELECT 1 FROM events WHERE run_id = 'r1' AND kind = 'stage.done' AND ts >= 0",
      "SELECT COUNT(*) AS n FROM events WHERE run_id = 'r1' AND kind = 'review.posted' AND json_extract(payload, '$.head') = 'h'",
    ]) {
      const p = plan(sql);
      expect(p).toContain("USING INDEX events_run_kind (run_id=? AND kind=?)");
      expect(p).not.toContain("SCAN events");
    }
  });

  test("the log's seq bounds seek the primary key (stats window search)", () => {
    expect(plan("SELECT (SELECT MIN(seq) FROM events) AS lo, (SELECT MAX(seq) FROM events) AS hi")).not.toContain("SCAN events");
  });

  test("a run's events in order keep the run index (diag, evidence)", () => {
    expect(plan("SELECT seq, ts, kind FROM events WHERE run_id = 'r1' ORDER BY seq DESC LIMIT 50")).toContain("events_run (run_id=?)");
  });
});
