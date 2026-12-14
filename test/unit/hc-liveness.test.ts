import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrate, openDb, type Db } from "../../src/db/db.ts";
import { livenessCounts, parseWindow, per100, regressed, type Counts } from "../../scripts/hc-liveness.ts";

const dirs: string[] = [];
const dbs: Db[] = [];
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function scratch(): Db {
  const dir = mkdtempSync(join(tmpdir(), "fw-hc-liveness-"));
  dirs.push(dir);
  const db = openDb(join(dir, "flowryn.db"));
  dbs.push(db);
  migrate(db);
  return db;
}

let seq = 0;
function event(db: Db, runId: string, kind: string, ts: number, payload: object = {}): number {
  seq += 1;
  db.query("INSERT INTO events (seq, ulid, ts, source, run_id, kind, payload) VALUES (?1, ?2, ?3, 'reconciler', ?4, ?5, ?6)").run(seq, `u${seq}`, ts, runId, kind, JSON.stringify(payload));
  return seq;
}

function item(db: Db, runId: string, kind: string, ts: number): void {
  const at = event(db, runId, `item.${kind}`, ts);
  db.query("INSERT INTO items (id, event_seq, class, lane, kind, run_id, line, opened_at) VALUES (?1, ?2, 'actionable', 'P1', ?3, ?4, 'x', ?5)").run(`i${at}`, at, kind, runId, ts);
}

function run(db: Db, id: string, project: string, endpoint: string | null): void {
  db.query("INSERT OR IGNORE INTO projects (id, repo_url, path, default_branch, delivery_mode) VALUES (?1, 'https://example.test/x.git', '/tmp/x', 'main', 'no-mistakes')").run(project);
  db.query("INSERT INTO task_policy (task_id, project_id, kind, delivery_mode, yolo, workflow, created_at) VALUES (?1, ?2, 'ship', 'no-mistakes', 0, 'fix', 1)").run(`t-${id}`, project);
  db.query(
    `INSERT INTO runs (id, task_id, harness, harness_version, state, liveness, workflow, stage, worktree_path, branch, base_sha, token_hash, started_at, updated_at, herdr_session)
     VALUES (?1, ?2, 'claude', '1', 'running', 'busy', 'fix', 'build', '/tmp/wt', 'fm/x', 'abc', 'h', 1, 1, ?3)`,
  ).run(id, `t-${id}`, endpoint);
}

const counts = (c: Partial<Counts>): Counts => ({ launches: 0, blocked: 0, idle: 0, relaunches: 0, escalations: 0, unsure: 0, ...c });

describe("hc liveness report", () => {
  test("counts each metric per host, in the window, for one project or all", () => {
    const db = scratch();
    run(db, "a", "flowryn", "hc:/s/hc.sock");
    run(db, "b", "flowryn", "/s/herdr.sock");
    run(db, "c", "web", null);
    for (const id of ["a", "b", "c"]) event(db, id, "run.launched", 150);
    event(db, "a", "run.launched", 99); // before the window
    event(db, "a", "run.launched", 200); // the window's end is exclusive
    item(db, "a", "blocked_prompt", 150);
    item(db, "a", "trust_dialog", 160);
    item(db, "b", "steer_unacked", 150);
    item(db, "a", "operation_escalated", 170);
    item(db, "a", "worker_idle", 150); // not counted
    event(db, "a", "run.liveness", 150, { from: "busy", to: "unknown" });
    event(db, "a", "run.liveness", 151, { from: "unknown", to: "busy" });
    db.query("INSERT INTO operations (id, run_id, task_id, kind, mode, generation, desired, phase, requested_by, created_at, updated_at) VALUES ('o1', 'c', 't-c', 'resume', 'resume', 1, 'worker_running', 'confirmed', 'reconciler', 150, 150), ('o2', 'c', 't-c', 'launch', 'fresh', 0, 'worker_running', 'confirmed', 'daemon', 120, 120)").run();

    const all = livenessCounts(db, { from: 100, to: 200 }, null);
    expect(all.hc).toEqual({ launches: 1, blocked: 2, idle: 0, relaunches: 0, escalations: 1, unsure: 1 });
    expect(all.herdr).toEqual({ launches: 2, blocked: 0, idle: 1, relaunches: 1, escalations: 0, unsure: 0 });
    const flowryn = livenessCounts(db, { from: 100, to: 200 }, "flowryn");
    expect(flowryn.herdr).toEqual({ launches: 1, blocked: 0, idle: 1, relaunches: 0, escalations: 0, unsure: 0 });
  });

  test("rates are per 100 launches, n/a without launches", () => {
    expect(per100(counts({ launches: 40, blocked: 2 }), "blocked")).toBe(5);
    expect(per100(counts({ blocked: 2 }), "blocked")).toBeNull();
  });

  test("regression: more than 50% above the before rate and at least 2 events over it", () => {
    const before = counts({ launches: 40, blocked: 4 });
    // Exactly +50% (6 at 40 launches) is not a regression.
    expect(regressed(before, counts({ launches: 40, blocked: 6 }), 0)).toEqual({ kind: "clean" });
    // Above 50% but under 2 events over the expected count: still clean.
    expect(regressed(counts({ launches: 40 }), counts({ launches: 40, blocked: 1 }), 0)).toEqual({ kind: "clean" });
    expect(regressed(before, counts({ launches: 40, blocked: 7 }), 0)).toMatchObject({ kind: "regressed", reasons: ["blocked: 10.0 -> 17.5 per 100 launches (4 -> 7)"] });
    // Rates, not counts: twice the launches with twice the alerts is clean.
    expect(regressed(before, counts({ launches: 80, blocked: 8 }), 0)).toEqual({ kind: "clean" });
    // An after window with no launches has nothing to compare.
    expect(regressed(before, counts({}), 0)).toEqual({ kind: "clean" });
  });

  test("any escalation on hc is a regression; an empty before window is no baseline, never clean", () => {
    expect(regressed(counts({ launches: 40 }), counts({ launches: 40 }), 1)).toEqual({ kind: "regressed", reasons: ["1 operation(s) escalated on hc"] });
    expect(regressed(counts({}), counts({ launches: 40, blocked: 9 }), 0)).toEqual({ kind: "no_baseline" });
    expect(regressed(counts({}), counts({ launches: 40 }), 2)).toMatchObject({ kind: "regressed" });
  });

  test("windows are local dates, to exclusive; anything else is refused", () => {
    expect(parseWindow("2026-12-07..2026-12-14")).toEqual({ from: new Date(2026, 11, 7).getTime(), to: new Date(2026, 11, 14).getTime() });
    expect(() => parseWindow("2026-12-14..2026-12-07")).toThrow("ends before it starts");
    expect(() => parseWindow("last week")).toThrow("YYYY-MM-DD..YYYY-MM-DD");
  });
});
