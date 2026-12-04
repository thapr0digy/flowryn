import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parkedByLeader } from "../../src/attention/parked-work.ts";
import { parseConfig } from "../../src/config/config.ts";
import { writeSnapshot } from "../../src/journal/snapshot.ts";
import type { BacklogTask } from "../../src/journal/tasks-axi.ts";
import { migrate, openDb, tx, type Db } from "../../src/db/db.ts";
import { appendEvent } from "../../src/db/events.ts";
import type { HostVerdict } from "../../src/sched/host.ts";
import { Scheduler } from "../../src/sched/scheduler.ts";
import { insertRequest } from "../../src/verify/queue.ts";

/**
 * The scheduler's capacity P1 (design section 16) is opened by runs waiting
 * for a grant over wait_alert_ms and names the oldest queued verify, in the
 * queue's own order, with its age (docs/notes/2026-11-06-no-silent-waits-vj.md).
 * A queued verify alone never opens it, and a run whose own registry wait is
 * itemized (or still covered by an open item) is not counted twice.
 */

const HOME = "/tmp/fw-capacity-alert";
const NOW = 100 * 60_000;
let dir: string;
let db: Db;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "fw-calert-"));
  db = openDb(join(dir, "flowryn.db"));
  migrate(db);
  tx(db, () => db.query("INSERT INTO projects (id, repo_url, path, default_branch, delivery_mode) VALUES ('web', '', ?1, 'main', 'local-only')").run(join(dir, "web")));
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

/** One scheduler pass in which no run is granted (each reads as launching), so its waits stay as seeded. */
async function pass(opts: { extraConfig?: string; host?: () => HostVerdict } = {}): Promise<void> {
  const config = parseConfig(`[tools]\nclaude = "/bin/true"\n${opts.extraConfig ?? ""}`, HOME);
  const now = () => NOW;
  const s = new Scheduler({
    db,
    config: () => config,
    now,
    log: () => {},
    launch: () => {},
    isLaunching: () => true,
    exitWorker: async () => ({ ok: true }),
    notify: () => {},
    startDeps: { db, config: () => config, runtime: () => null, harnessVersion: async () => "1", git: async () => null, signIn: async () => null, now },
    kickJournal: () => {},
    host: async () => opts.host?.() ?? ({ ok: true, reason: "test" } as HostVerdict),
    quota: async () => ({ state: "known", percent: 80, window: "five_hour", resets_at: null }),
  });
  await s.passNow();
  await s.stop();
}

function queue(requestedAt: number, rank = 0): string {
  return tx(db, () => insertRequest(db, { project_id: "web", pr_url: "local:b", task_id: "t1", head_sha: "a".repeat(40), policy_id: "p", pr_number: null, head_ref: null, worktree: null, source: "auto", path: null, rank, now: requestedAt })).id;
}

function seedRun(id: string, task: string, waitingSince: number): void {
  tx(db, () => {
    db.query("INSERT OR IGNORE INTO task_policy (task_id, project_id, kind, delivery_mode, yolo, sensitive, workflow, auto, created_at) VALUES (?1, 'web', 'ship', 'local-only', 0, 0, 'fix', 0, 0)").run(task);
    db.query(
      `INSERT INTO runs (id, task_id, harness, harness_version, state, liveness, workflow, stage, stage_state, worktree_path, branch, base_sha, token_hash, started_at, updated_at, waiting_since)
       VALUES (?1, ?2, 'claude', '1', 'running', 'idle', 'fix', 'build', 'waiting', '/tmp/wt', 'flowryn/x', 'abc', 'x', 0, 0, ?3)`,
    ).run(id, task, waitingSince);
  });
}

function waitRow(key: string, itemId: string): void {
  tx(db, () => db.query("INSERT INTO waits (key, kind, task_id, run_id, since, due, recovered_at, item_id, updated_at) VALUES (?1, 'capacity', NULL, 'r1', 0, 0, 0, ?2, 0)").run(key, itemId));
}

function openItemRow(id: string, state = "open"): void {
  tx(db, () => {
    const event = appendEvent(db, { source: "daemon", kind: "sched.usage_limit", payload: {}, ts: 0 });
    db.query("INSERT INTO items (id, event_seq, class, lane, kind, line, opened_at, state) VALUES (?1, ?2, 'actionable', 'P1', 'usage_limit', 'usage limit', 0, ?3)").run(id, event.seq, state);
  });
}

const alerts = () => db.query("SELECT line, state FROM items WHERE kind = 'capacity_wait'").all() as { line: string; state: string }[];

test("a queued verify alone opens no capacity P1, however long it has waited", async () => {
  const id = queue(NOW - 90 * 60_000);
  await pass();
  expect(db.query("SELECT state FROM verify_queue WHERE id = ?1").get(id)).toEqual({ state: "queued" });
  expect(alerts()).toEqual([]);
});

test("runs waiting over wait_alert_ms open the P1 naming the oldest queued verify in queue order with its age, and it closes once nothing waits that long", async () => {
  queue(NOW - 40 * 60_000);
  const first = queue(NOW - 5 * 60_000, -1);
  seedRun("r1", "t1", NOW - 10 * 60_000);
  await pass();
  expect(alerts()).toEqual([]);
  tx(db, () => db.query("UPDATE runs SET waiting_since = ?1").run(NOW - 31 * 60_000));
  await pass();
  const [alert] = alerts();
  expect(alert!.line).toStartWith("1 run(s) waiting over 30m for capacity");
  expect(alert!.line).toContain(`oldest queued verify ${first} (t1) 5m`);
  expect(alert!.line).toEndWith("flowryn capacity");
  tx(db, () => db.query("UPDATE runs SET stage_state = 'active', waiting_since = NULL").run());
  await pass();
  expect(alerts()).toEqual([{ line: alert!.line, state: "resolved" }]);
});

test("a run whose own registry wait is itemized, or covered by an item still open, opens no second P1", async () => {
  seedRun("r1", "t1", NOW - 31 * 60_000);
  waitRow("run:r1", "i1");
  await pass();
  expect(alerts()).toEqual([]);
  tx(db, () => db.query("DELETE FROM waits").run());
  openItemRow("i9");
  waitRow("run:r1", "covered:i9");
  await pass();
  expect(alerts()).toEqual([]);
});

test("a run counts as waiting once its cover closes, or when only another key with its run id is itemized", async () => {
  seedRun("r1", "t1", NOW - 31 * 60_000);
  openItemRow("i9", "resolved");
  waitRow("run:r1", "covered:i9");
  await pass();
  expect(alerts()).toHaveLength(1);
  tx(db, () => db.query("DELETE FROM items").run());
  tx(db, () => db.query("DELETE FROM waits").run());
  waitRow("auto_merge:am1", "i1");
  await pass();
  expect(alerts()).toHaveLength(1);
});

/**
 * Parked work beside free worker slots (docs/notes/2026-12-03-a-free-worker-gf.md): tasks the leader cancelled or held,
 * parked past wait_alert_ms while worker slots are free, open one parked_idle item, once per change in that set.
 */
describe("parked work beside free worker slots", () => {
  let host: HostVerdict;
  beforeEach(() => {
    host = { ok: true, reason: "test" } as HostVerdict;
  });

  /** A pass with three worker slots and the test's host verdict. */
  const parkedPass = () => pass({ extraConfig: "[capacity]\nworker = 3\n", host: () => host });

  const backlogTasks: BacklogTask[] = [];
  function parkedTask(id: string, kind = "parked", reason = "cancelled: by leader"): void {
    backlogTasks.push({ id, title: id, state: "queued", kind: "ship", repo: "web", priority: null, body: "", created: null, closed: null, deps: [], hold: { kind, reason, until: null }, links: [] });
    tx(db, () => writeSnapshot(db, "backlog", `h${backlogTasks.length}`, backlogTasks, NOW));
  }

  function policyRow(task: string): void {
    db.query("INSERT OR IGNORE INTO task_policy (task_id, project_id, kind, delivery_mode, yolo, sensitive, workflow, auto, created_at) VALUES (?1, 'web', 'ship', 'local-only', 0, 0, 'fix', 0, 0)").run(task);
  }

  function runRow(id: string, task: string, state: string, extra: { endedAt?: number; heldAt?: number; worktree?: string } = {}): void {
    db.query(
      `INSERT INTO runs (id, task_id, harness, harness_version, state, liveness, workflow, stage, worktree_path, branch, base_sha, token_hash, started_at, updated_at, ended_at, held_at, held_reason)
       VALUES (?1, ?2, 'claude', '1', ?3, ?4, 'fix', 'build', ?5, 'flowryn/x', 'abc', 'x', 0, 0, ?6, ?7, ?8)`,
    ).run(id, task, state, state === "cancelled" ? "dead" : "idle", extra.worktree ?? dir, extra.endedAt ?? null, extra.heldAt ?? null, extra.heldAt === undefined ? null : "waiting on review");
  }

  /** A task cancelled by `by` at `endedAt`, parked in the backlog. */
  function cancelled(task: string, by: string, endedAt = 0, worktree = dir): void {
    tx(db, () => {
      policyRow(task);
      runRow(`r-${task}`, task, "cancelled", { endedAt, worktree });
      db.query(
        `INSERT INTO operations (id, run_id, task_id, kind, generation, desired, phase, requested_by, reason, created_at, updated_at)
         VALUES (?1, ?2, ?3, 'cancel', 1, 'run_cancelled', 'confirmed', ?4, 'x', ?5, ?5)`,
      ).run(`op-${task}`, `r-${task}`, task, by, endedAt);
    });
    parkedTask(task);
  }

  /** A running task held by `by` at `heldAt`. */
  function held(task: string, by: string, heldAt = 0): void {
    tx(db, () => {
      policyRow(task);
      runRow(`r-${task}`, task, "running", { heldAt });
      appendEvent(db, { source: "cli", kind: "run.held", runId: `r-${task}`, taskId: task, payload: { by }, ts: heldAt });
    });
    backlogTasks.push({ id: task, title: task, state: "in_flight", kind: "ship", repo: "web", priority: null, body: "", created: null, closed: null, deps: [], hold: null, links: [] });
    tx(db, () => writeSnapshot(db, "backlog", `h${backlogTasks.length}`, backlogTasks, NOW));
  }

  afterEach(() => {
    backlogTasks.length = 0;
  });

  const items = () => db.query("SELECT id, state FROM items WHERE kind = 'parked_idle' ORDER BY rowid").all() as { id: string; state: string }[];
  const reported = () =>
    (db.query("SELECT payload FROM events WHERE kind = 'parked.idle' ORDER BY seq").all() as { payload: string }[]).map((r) => JSON.parse(r.payload) as { tasks: string[]; free: number; cap: number });
  const dismiss = (id: string) => tx(db, () => db.query("UPDATE items SET state = 'dismissed' WHERE id = ?1").run(id));

  test("only the leader's cancels and holds parked past wait_alert_ms are listed, once per change in the set", async () => {
    cancelled("t-lead", "leader", 10 * 60_000);
    held("t-hold", "leader", 20 * 60_000);
    cancelled("t-user", "human");
    held("t-user-hold", "human");
    cancelled("t-recent", "leader", NOW - 5 * 60_000);
    parkedTask("t-decision", "captain", "decision k3");
    await parkedPass();
    expect(reported()).toEqual([{ tasks: ["t-hold", "t-lead"], free: 3, cap: 3 }]);
    expect(items().map((i) => i.state)).toEqual(["open"]);

    await parkedPass();
    expect(items()).toHaveLength(1);

    dismiss(items()[0]!.id);
    await parkedPass();
    expect(items().map((i) => i.state)).toEqual(["dismissed"]);

    cancelled("t-more", "leader");
    await parkedPass();
    expect(items().map((i) => i.state)).toEqual(["dismissed", "open"]);
    expect(reported().at(-1)!.tasks).toEqual(["t-hold", "t-lead", "t-more"]);
  });

  test("a changed set closes the open item and opens one for the new set; an empty set only closes it", async () => {
    cancelled("t-a", "leader");
    await parkedPass();
    cancelled("t-b", "leader");
    await parkedPass();
    expect(items().map((i) => i.state)).toEqual(["resolved", "open"]);
    tx(db, () => db.query("UPDATE runs SET state = 'running', liveness = 'busy'").run());
    await parkedPass();
    expect(items().map((i) => i.state)).toEqual(["resolved", "resolved"]);
    tx(db, () => db.query("UPDATE runs SET state = 'cancelled', liveness = 'dead'").run());
    await parkedPass();
    expect(items().map((i) => i.state)).toEqual(["resolved", "resolved", "open"]);
  });

  test("a dismissed set that empties and comes back is news again", async () => {
    cancelled("t-a", "leader");
    await parkedPass();
    dismiss(items()[0]!.id);
    tx(db, () => db.query("UPDATE runs SET state = 'running', liveness = 'busy'").run());
    await parkedPass();
    tx(db, () => db.query("UPDATE runs SET state = 'cancelled', liveness = 'dead'").run());
    await parkedPass();
    expect(items().map((i) => i.state)).toEqual(["dismissed", "open"]);
  });

  test("after a dismissal, more free slots than reported opens it again", async () => {
    cancelled("t-a", "leader");
    held("t-h", "leader");
    tx(db, () => db.query("INSERT INTO pool_leases (run_id, pool, stage, granted_at) VALUES ('r-t-h', 'worker', 'build', 0)").run());
    await parkedPass();
    expect(reported().map((r) => r.free)).toEqual([2]);
    dismiss(items()[0]!.id);
    tx(db, () => db.query("UPDATE pool_leases SET released_at = 1").run());
    await parkedPass();
    expect(reported().map((r) => r.free)).toEqual([2, 3]);
    expect(items().map((i) => i.state)).toEqual(["dismissed", "open"]);
  });

  test("no item while the pool is full or the host check holds grants", async () => {
    cancelled("t-a", "leader");
    host = { ok: false, reason: "swapping" } as HostVerdict;
    await parkedPass();
    expect(items()).toEqual([]);
    host = { ok: true, reason: "test" } as HostVerdict;
    tx(db, () => {
      for (const n of [1, 2, 3]) {
        policyRow(`t-busy${n}`);
        runRow(`busy${n}`, `t-busy${n}`, "running");
        db.query("INSERT INTO pool_leases (run_id, pool, stage, granted_at) VALUES (?1, 'worker', 'build', 0)").run(`busy${n}`);
      }
    });
    await parkedPass();
    expect(items()).toEqual([]);
  });

  test("a cancelled task whose worktree is gone is listed with its dispatch command, a standing one with resume", async () => {
    cancelled("t-gone", "leader", 0, join(dir, "no-such-worktree"));
    cancelled("t-here", "leader", 60_000);
    const parked = parkedByLeader(db, NOW, 30 * 60_000);
    expect(parked.map((p) => [p.taskId, p.resume])).toEqual([
      ["t-here", "flowryn resume t-here"],
      ["t-gone", "flowryn dispatch web --task t-gone"],
    ]);
  });
});
