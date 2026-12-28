import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resumableParks } from "../../src/attention/parked-work.ts";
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
async function pass(opts: { extraConfig?: string; host?: () => HostVerdict; now?: number } = {}): Promise<void> {
  const config = parseConfig(`[tools]\nclaude = "/bin/true"\n${opts.extraConfig ?? ""}`, HOME);
  const now = () => opts.now ?? NOW;
  const s = new Scheduler({
    db,
    config: () => config,
    now,
    log: () => {},
    launch: () => {},
    isLaunching: () => true,
    exitWorker: async () => ({ ok: true }),
    closeWorkspace: async () => {},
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
 * Parked work beside free worker slots (docs/notes/2026-12-03-a-free-worker-gf.md): tasks the leader paused (cancelled
 * or held with a resume condition), parked past wait_alert_ms and blocked by nothing, open one parked_idle item while
 * worker slots are free, again only when a task not yet reported is ready and the last raise is wait_alert_ms old.
 */
describe("parked work beside free worker slots", () => {
  let host: HostVerdict;
  beforeEach(() => {
    host = { ok: true, reason: "test" } as HostVerdict;
  });

  const QUIET = 30 * 60_000;
  /** A pass with three worker slots and the test's host verdict, at `now`. */
  const parkedPass = (now = NOW) => pass({ extraConfig: "[capacity]\nworker = 3\n", host: () => host, now });

  const backlogTasks: BacklogTask[] = [];
  function parkedTask(id: string, kind = "parked", reason = "cancelled: by leader", deps: string[] = []): void {
    backlogTasks.push({ id, title: id, state: "queued", kind: "ship", repo: "web", priority: null, body: "", created: null, closed: null, deps, hold: { kind, reason, until: null }, links: [] });
    tx(db, () => writeSnapshot(db, "backlog", `h${backlogTasks.length}`, backlogTasks, NOW));
  }

  /** A cancel's or hold's stored reason with its resume note (as withResumeNote writes it), or the bare reason for a stop. */
  const noted = (reason: string, note: string | null) => (note === null ? reason : `resume when: ${note} · ${reason}`);

  function policyRow(task: string): void {
    db.query("INSERT OR IGNORE INTO task_policy (task_id, project_id, kind, delivery_mode, yolo, sensitive, workflow, auto, created_at) VALUES (?1, 'web', 'ship', 'local-only', 0, 0, 'fix', 0, 0)").run(task);
  }

  function runRow(id: string, task: string, state: string, extra: { endedAt?: number; heldAt?: number; worktree?: string; heldReason?: string } = {}): void {
    db.query(
      `INSERT INTO runs (id, task_id, harness, harness_version, state, liveness, workflow, stage, worktree_path, branch, base_sha, token_hash, started_at, updated_at, ended_at, held_at, held_reason)
       VALUES (?1, ?2, 'claude', '1', ?3, ?4, 'fix', 'build', ?5, 'flowryn/x', 'abc', 'x', 0, 0, ?6, ?7, ?8)`,
    ).run(id, task, state, state === "cancelled" ? "dead" : "idle", extra.worktree ?? dir, extra.endedAt ?? null, extra.heldAt ?? null, extra.heldAt === undefined ? null : (extra.heldReason ?? "waiting on review"));
  }

  interface ParkOpts {
    endedAt?: number;
    worktree?: string;
    /** The --until resume note; null for a stop. */
    note?: string | null;
    deps?: string[];
  }

  /** A task cancelled by `by` at `endedAt`, parked in the backlog with its resume note (a pause unless note is null). */
  function cancelled(task: string, by: string, opts: ParkOpts = {}): void {
    const { endedAt = 0, worktree = dir, note = "memory fix lands", deps = [] } = opts;
    tx(db, () => {
      policyRow(task);
      runRow(`r-${task}`, task, "cancelled", { endedAt, worktree });
      db.query(
        `INSERT INTO operations (id, run_id, task_id, kind, generation, desired, phase, requested_by, reason, created_at, updated_at)
         VALUES (?1, ?2, ?3, 'cancel', 1, 'run_cancelled', 'confirmed', ?4, 'x', ?5, ?5)`,
      ).run(`op-${task}`, `r-${task}`, task, by, endedAt);
    });
    parkedTask(task, "parked", `cancelled: ${noted(`by ${by}`, note)}`, deps);
  }

  /** A running task held by `by` at `heldAt`, with its resume note (a pause unless note is null). */
  function held(task: string, by: string, heldAt = 0, note: string | null = "review is in"): void {
    tx(db, () => {
      policyRow(task);
      runRow(`r-${task}`, task, "running", { heldAt, heldReason: noted("waiting on review", note) });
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
    (db.query("SELECT payload FROM events WHERE kind = 'parked.idle' ORDER BY seq").all() as { payload: string }[]).map((r) => JSON.parse(r.payload) as { tasks: string[]; pauses: string[]; free: number; cap: number });
  const dismiss = (id: string) => tx(db, () => db.query("UPDATE items SET state = 'dismissed' WHERE id = ?1").run(id));

  test("only the leader's pauses parked past wait_alert_ms are listed, once per new ready task", async () => {
    cancelled("t-lead", "leader", { endedAt: 10 * 60_000 });
    held("t-hold", "leader", 20 * 60_000);
    cancelled("t-user", "human");
    held("t-user-hold", "human");
    // Still under wait_alert_ms old at this test's last pass.
    cancelled("t-recent", "leader", { endedAt: NOW + QUIET - 5 * 60_000 });
    parkedTask("t-decision", "captain", "decision k3");
    // The over-eager case (2026-12-03): a leader cancel with no resume condition is a stop, not a pause.
    cancelled("t-stop", "leader", { note: null });
    await parkedPass();
    expect(reported()).toEqual([{ tasks: ["t-hold", "t-lead"], pauses: [`t-hold@${20 * 60_000}`, `t-lead@${10 * 60_000}`], free: 3, cap: 3 }]);
    expect(items().map((i) => i.state)).toEqual(["open"]);

    await parkedPass(NOW + QUIET);
    expect(items()).toHaveLength(1);

    dismiss(items()[0]!.id);
    await parkedPass(NOW + QUIET);
    expect(items().map((i) => i.state)).toEqual(["dismissed"]);

    cancelled("t-more", "leader");
    await parkedPass(NOW + QUIET);
    expect(items().map((i) => i.state)).toEqual(["dismissed", "open"]);
    expect(reported().at(-1)!.tasks).toEqual(["t-hold", "t-lead", "t-more"]);
  });

  test("free slots beside only stops (cancels and holds with no resume condition) raise nothing", async () => {
    for (const task of ["t-a", "t-b", "t-c"]) cancelled(task, "leader", { note: null });
    held("t-h", "leader", 0, null);
    await parkedPass();
    expect(items()).toEqual([]);
    expect(reported()).toEqual([]);
  });

  test("a pause behind an unlanded blocker, an open decision or an unlanded task: condition is not ready; one item names it once that clears", async () => {
    tx(db, () => {
      policyRow("t-base");
      policyRow("t-fix");
    });
    cancelled("t-dep", "leader", { deps: ["blocked-by:t-base"] });
    cancelled("t-q", "leader");
    tx(db, () => db.query("INSERT INTO decisions (id, task_id, run_id, question, options, blocking, state) VALUES ('q1', 't-q', 'r-t-q', 'Which?', '[]', 1, 'open')").run());
    cancelled("t-cond", "leader", { note: "task:t-fix lands, then the ship" });
    await parkedPass();
    expect(items()).toEqual([]);

    tx(db, () => runRow("r-t-fix", "t-fix", "cleaned"));
    await parkedPass();
    expect(reported().map((r) => r.tasks)).toEqual([["t-cond"]]);
    const line = (db.query("SELECT line FROM items WHERE kind = 'parked_idle'").get() as { line: string }).line;
    expect(line).toStartWith("1 parked task(s) ready to resume while 3 of 3 worker slots are free: [t-cond]");
    expect(line).toContain("resume when: task:t-fix lands, then the ship");
    expect(line).toContain("→ flowryn resume t-cond");

    tx(db, () => {
      runRow("r-t-base", "t-base", "cleaned");
      db.query("UPDATE decisions SET state = 'answered' WHERE id = 'q1'").run();
    });
    await parkedPass(NOW + QUIET);
    expect(reported().map((r) => r.tasks)).toEqual([["t-cond"], ["t-cond", "t-dep", "t-q"]]);
    expect(items().map((i) => i.state)).toEqual(["resolved", "open"]);
  });

  test("a task: condition whose task was dropped counts as met: the leader decides", async () => {
    tx(db, () => db.query("INSERT INTO drops (task_id, title, reason, dropped_by, dropped_at) VALUES ('t-gone-fix', 'x', 'x', 'leader', 0)").run());
    cancelled("t-cond", "leader", { note: "task:t-gone-fix" });
    await parkedPass();
    expect(reported().map((r) => r.tasks)).toEqual([["t-cond"]]);
  });

  test("more free slots never re-raise an unchanged set", async () => {
    cancelled("t-a", "leader");
    held("t-h", "leader");
    tx(db, () => db.query("INSERT INTO pool_leases (run_id, pool, stage, granted_at) VALUES ('r-t-h', 'worker', 'build', 0)").run());
    await parkedPass();
    expect(reported().map((r) => r.free)).toEqual([2]);
    dismiss(items()[0]!.id);
    tx(db, () => db.query("UPDATE pool_leases SET released_at = 1").run());
    await parkedPass(NOW + QUIET);
    await parkedPass(NOW + 4 * QUIET);
    expect(reported().map((r) => r.free)).toEqual([2]);
    expect(items().map((i) => i.state)).toEqual(["dismissed"]);
  });

  test("a task ready inside the quiet window waits for it to end, then one item lists every ready task", async () => {
    cancelled("t-a", "leader");
    await parkedPass();
    cancelled("t-b", "leader");
    await parkedPass(NOW + 5 * 60_000);
    expect(items().map((i) => i.state)).toEqual(["open"]);
    await parkedPass(NOW + QUIET);
    expect(items().map((i) => i.state)).toEqual(["resolved", "open"]);
    expect(reported().map((r) => r.tasks)).toEqual([["t-a"], ["t-a", "t-b"]]);
  });

  test("a shrinking set keeps the open item; an empty one closes it, and the same tasks later are news", async () => {
    cancelled("t-a", "leader");
    cancelled("t-b", "leader");
    await parkedPass();
    tx(db, () => db.query("UPDATE runs SET state = 'running', liveness = 'busy' WHERE task_id = 't-b'").run());
    await parkedPass(NOW + QUIET);
    expect(items().map((i) => i.state)).toEqual(["open"]);
    tx(db, () => db.query("UPDATE runs SET state = 'running', liveness = 'busy'").run());
    await parkedPass(NOW + QUIET);
    expect(items().map((i) => i.state)).toEqual(["resolved"]);
    tx(db, () => db.query("UPDATE runs SET state = 'cancelled', liveness = 'dead'").run());
    await parkedPass(NOW + 2 * QUIET);
    expect(items().map((i) => i.state)).toEqual(["resolved", "open"]);
  });

  test("a dismissed set that empties and comes back is news again", async () => {
    cancelled("t-a", "leader");
    await parkedPass();
    dismiss(items()[0]!.id);
    tx(db, () => db.query("UPDATE runs SET state = 'running', liveness = 'busy'").run());
    await parkedPass();
    tx(db, () => db.query("UPDATE runs SET state = 'cancelled', liveness = 'dead'").run());
    await parkedPass(NOW + QUIET);
    expect(items().map((i) => i.state)).toEqual(["dismissed", "open"]);
  });

  test("a reported task resumed and paused again is news while another reported pause stays parked", async () => {
    cancelled("t-a", "leader");
    cancelled("t-words", "leader", { note: "the user says go" });
    await parkedPass();
    expect(reported().map((r) => r.tasks)).toEqual([["t-a", "t-words"]]);

    tx(db, () => db.query("UPDATE runs SET state = 'running', liveness = 'busy', ended_at = NULL WHERE task_id = 't-a'").run());
    await parkedPass(NOW + QUIET);
    tx(db, () => {
      db.query("UPDATE runs SET state = 'cancelled', liveness = 'dead', ended_at = ?1 WHERE task_id = 't-a'").run(NOW);
      db.query("UPDATE operations SET created_at = ?1 WHERE task_id = 't-a'").run(NOW);
    });
    await parkedPass(NOW + 2 * QUIET);
    expect(reported().map((r) => r.tasks)).toEqual([["t-a", "t-words"], ["t-a", "t-words"]]);
    expect(items().map((i) => i.state)).toEqual(["resolved", "open"]);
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

  test("a held task whose PR checks read red lists them in its entry, since they raise no item while held", () => {
    held("t-red", "leader");
    held("t-green", "leader");
    const head = "9c6c85fa".padEnd(40, "0");
    tx(db, () => {
      db.query("INSERT INTO run_evidence (run_id, source, rank, value, observed_at) VALUES ('r-t-red', 'github', 1, ?1, 0), ('r-t-green', 'github', 1, ?2, 0)").run(
        JSON.stringify({ head, checks: { state: "red", line: "", red: ["lint"], pending: [], total: 2 } }),
        JSON.stringify({ head, checks: { state: "green", line: "", red: [], pending: [], total: 2 } }),
      );
    });
    const parked = resumableParks(db, NOW, QUIET);
    expect(parked.map((p) => [p.taskId, p.checks])).toEqual([
      ["t-green", null],
      ["t-red", "PR checks red at 9c6c85fa: lint"],
    ]);
  });

  test("a cancelled task whose worktree is gone is listed with its dispatch command, a standing one with resume", async () => {
    cancelled("t-gone", "leader", { worktree: join(dir, "no-such-worktree") });
    cancelled("t-here", "leader", { endedAt: 60_000 });
    const parked = resumableParks(db, NOW, QUIET);
    expect(parked.map((p) => [p.taskId, p.resume])).toEqual([
      ["t-here", "flowryn resume t-here"],
      ["t-gone", "flowryn dispatch web --task t-gone"],
    ]);
  });
});
