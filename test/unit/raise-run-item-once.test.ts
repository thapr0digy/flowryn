import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tx, type Db } from "../../src/db/db.ts";
import { raiseRunItemOnce, type RunItemRaise, type RunRef } from "../../src/lifecycle/runs.ts";
import { makeHome, seedRun, type TestHome } from "../helpers/harness.ts";

/**
 * raiseRunItemOnce (src/lifecycle/runs.ts): the "raise an item once, with its
 * event" shape that the reconciler, landing, merge and review sites shared by
 * hand. The event is appended only when the item is raised.
 */

const NOW = new Date(2026, 11, 14, 1, 0).getTime();

let h: TestHome;
let db: Db;
let run: RunRef;

beforeEach(() => {
  h = makeHome();
  const seeded = seedRun(h);
  run = { id: seeded.runId, task_id: seeded.taskId };
  db = h.db();
});

afterEach(() => {
  db.close();
  h.cleanup();
});

const closed: RunItemRaise = { kind: "pr_closed", line: "PR closed without merging", event: { source: "github", kind: "pr.closed", payload: { pr: "https://example.test/pr/1" } } };
const raise = (spec: RunItemRaise) => tx(db, () => raiseRunItemOnce(db, run, spec, NOW));
const events = (kind: string) => (db.query("SELECT COUNT(*) AS n FROM events WHERE run_id = ?1 AND kind = ?2").get(run.id, kind) as { n: number }).n;
const items = (kind: string) => db.query("SELECT id, state, resolved_by, event_seq FROM items WHERE run_id = ?1 AND kind = ?2 ORDER BY opened_at, id").all(run.id, kind) as { id: string; state: string; resolved_by: string | null; event_seq: number }[];

describe("raiseRunItemOnce", () => {
  test("raises once: its event and item, then nothing while that item is open", () => {
    const id = raise(closed);
    expect(id).not.toBeNull();
    expect(events("pr.closed")).toBe(1);
    const [item] = items("pr_closed");
    expect(item!.id).toBe(id!);
    const seq = (db.query("SELECT seq FROM events WHERE run_id = ?1 AND kind = 'pr.closed'").get(run.id) as { seq: number }).seq;
    expect(item!.event_seq).toBe(seq);

    expect(raise(closed)).toBeNull();
    expect(events("pr.closed")).toBe(1);
    expect(items("pr_closed")).toHaveLength(1);
  });

  test("without a predicate, a dismissed item is raised again (only an open one counts)", () => {
    const id = raise(closed)!;
    db.query("UPDATE items SET state = 'dismissed' WHERE id = ?1").run(id);
    expect(raise(closed)).not.toBeNull();
    expect(events("pr.closed")).toBe(2);
  });

  test("a predicate that says raised appends no event and opens no item", () => {
    expect(raise({ ...closed, raised: () => true })).toBeNull();
    expect(events("pr.closed")).toBe(0);
    expect(items("pr_closed")).toHaveLength(0);
  });

  test("a predicate alone that says not raised leaves an open item open", () => {
    const first = raise(closed)!;
    const second = raise({ ...closed, raised: () => false });
    expect(items("pr_closed")).toEqual([expect.objectContaining({ id: first, state: "open" }), expect.objectContaining({ id: second!, state: "open" })]);
  });

  test("a predicate that says not raised, with replacedBy, replaces the open item: one open per run", () => {
    const first = raise(closed)!;
    const second = raise({ ...closed, raised: () => false, replacedBy: "new head" });
    expect(second).not.toBeNull();
    expect(events("pr.closed")).toBe(2);
    expect(items("pr_closed")).toEqual([
      expect.objectContaining({ id: first, state: "resolved", resolved_by: "new head" }),
      expect.objectContaining({ id: second!, state: "open" }),
    ]);
  });
});
