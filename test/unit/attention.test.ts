import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { composeBriefing, readOnlyBanner } from "../../src/attention/briefing.ts";
import { openItem, type ItemKind } from "../../src/attention/items.ts";
import { NotifyPump } from "../../src/attention/notify.ts";
import { ForgeError } from "../../src/forge/types.ts";
import { FORGE_ALERT_AFTER_MS, noteForgeDown, noteForgeUp } from "../../src/reconcile/forge-health.ts";
import { acceptOffer, carry, confirmTurn, loseCarried, offer, releaseOffer } from "../../src/attention/presentations.ts";
import { composeDigest, DIGEST_HEADER, digestCandidates, openActionable, p0Candidate, p0Line } from "../../src/attention/router.ts";
import { syncOverdueTodos } from "../../src/attention/todos-due.ts";
import { parseConfig, type FlowrynConfig } from "../../src/config/config.ts";
import { tx, type Db, getMeta, setMeta } from "../../src/db/db.ts";
import { appendEvent } from "../../src/db/events.ts";
import { writeSnapshot } from "../../src/journal/snapshot.ts";
import type { BacklogTask } from "../../src/journal/tasks-axi.ts";
import type { TerminalRuntime } from "../../src/runtime/terminal.ts";
import { claim, openSession } from "../../src/lease/lease.ts";
import { localDate } from "../../src/lifecycle/dates.ts";
import { makeHome, type TestHome } from "../helpers/harness.ts";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { leaderDir } from "../../src/bridges/files.ts";
import { PREFERENCES_MAX_CHARS } from "../../src/bridges/skill.ts";
import { checkPreferences, livePreferences } from "../../src/leader/preferences.ts";

const DAY = 86_400_000;
const AGE = DAY;

let h: TestHome;
let db: Db;

beforeEach(() => {
  h = makeHome();
  db = h.db();
  tx(db, () => {
    db.query("INSERT INTO projects (id, repo_url, path, default_branch, delivery_mode, priority) VALUES ('hot', 'u', '/h', 'main', 'local-only', 0), ('cold', 'u', '/c', 'main', 'local-only', 3)").run();
    for (const [taskId, project] of [
      ["hot-a", "hot"],
      ["cold-a", "cold"],
    ] as const) {
      db.query("INSERT INTO task_policy (task_id, project_id, kind, delivery_mode, yolo, workflow, created_at) VALUES (?1, ?2, 'ship', 'local-only', 0, 'fix', 1)").run(taskId, project);
    }
  });
});

afterEach(() => {
  db.close();
  h.cleanup();
});

function open(kind: ItemKind, line: string, opts: { task?: string; at?: number; due?: string } = {}): string {
  return tx(db, () => {
    const event = appendEvent(db, { source: "cli", kind: "test.item", payload: {} });
    return openItem(db, { kind, eventSeq: event.seq, line, taskId: opts.task ?? null, due: opts.due ?? null, now: opts.at ?? Date.now() });
  });
}

function task(id: string, state: BacklogTask["state"], extra: Partial<BacklogTask> = {}): BacklogTask {
  return { id, title: id, state, kind: null, repo: null, priority: null, body: "", created: null, closed: null, deps: [], hold: null, links: [], ...extra };
}

describe("lane ordering (design section 9)", () => {
  test("P0 first; within a lane an aged actionable item, then project priority, then due date, then age", () => {
    const now = Date.now();
    const coldOld = open("pr_ready", "cold old", { task: "cold-a", at: now - 60_000 });
    const hotNew = open("pr_ready", "hot new", { task: "hot-a", at: now - 1_000 });
    const aged = open("worker_question", "aged cold", { task: "cold-a", at: now - 2 * DAY });
    const dueLate = open("overdue_todo", "due later", { due: "2026-09-20", at: now - 5_000 });
    const dueEarly = open("overdue_todo", "due earlier", { due: "2026-09-10", at: now - 1_000 });
    const p0 = open("failure_needs_you", "p0", { at: now });
    const info = open("yolo_merged", "info", { at: now });
    const ids = openActionable(db, now, AGE).map((i) => i.id);
    expect(ids).toEqual([p0, aged, hotNew, dueEarly, dueLate, coldOld]);
    expect(ids).not.toContain(info);
  });
});

describe("the digest and the P0 line", () => {
  test("at most 5 lines: a header and four items, or three and +N more", () => {
    const now = Date.now();
    const ids = [1, 2, 3, 4].map((n) => open("report_ready", `report ${n}`, { at: now + n }));
    const four = composeDigest(digestCandidates(db, "L1", now, AGE))!;
    expect(four.text.split("\n")).toEqual([DIGEST_HEADER, ...ids.map((id, n) => `- [${id}] report ${n + 1}`)]);
    open("report_ready", "report 5", { at: now + 5 });
    const five = composeDigest(digestCandidates(db, "L1", now, AGE))!;
    expect(five.text.split("\n")).toHaveLength(5);
    expect(five.text.split("\n").at(-1)).toBe("+2 more: flowryn fleet");
    expect(five.shown).toHaveLength(3);
  });

  test("stays under 2,000 characters however long the lines", () => {
    for (let n = 0; n < 4; n++) open("report_ready", "x".repeat(600));
    expect(composeDigest(digestCandidates(db, "L1", Date.now(), AGE))!.text.length).toBeLessThan(2_000);
  });

  test("the P0 line is one line of at most 200 characters that names flowryn show", () => {
    const id = open("failure_needs_you", `Worker cannot finish ${"z".repeat(300)}`);
    const line = p0Line({ id, line: (db.query("SELECT line FROM items WHERE id = ?1").get(id) as { line: string }).line });
    expect(line.length).toBeLessThanOrEqual(200);
    expect(line).toStartWith(`Flowryn P0 [${id}]: `);
    expect(line).toEndWith(`Details: flowryn show ${id}`);
    expect(line).not.toContain("\n");
  });
});

describe("presentations (design section 9)", () => {
  test("carried, then presented only by the same session's turn end; the digest never repeats it to that session", () => {
    const id = open("report_ready", "r");
    tx(db, () => carry(db, { itemId: id, session: "L1", turn: 1, path: "digest", now: 1 }));
    expect(digestCandidates(db, "L1", Date.now(), AGE)).toEqual([]);
    tx(db, () => confirmTurn(db, "L1", 1, 2));
    expect(db.query("SELECT state FROM presentations WHERE item_id = ?1").get(id)).toEqual({ state: "presented" });
    expect(db.query("SELECT state FROM items WHERE id = ?1").get(id)).toEqual({ state: "presented" });
    expect(digestCandidates(db, "L1", Date.now(), AGE)).toEqual([]);
    expect(digestCandidates(db, "L2", Date.now(), AGE).map((i) => i.id)).toEqual([id]);
  });

  test("a turn with no turn end loses its carries, and an informational item drops after three", () => {
    const id = open("yolo_merged", "merged");
    for (const turn of [1, 2, 3]) {
      expect(digestCandidates(db, "L1", Date.now(), AGE).map((i) => i.id)).toEqual([id]);
      tx(db, () => carry(db, { itemId: id, session: "L1", turn, path: "digest", now: turn }));
      tx(db, () => loseCarried(db, "L1", turn + 1, turn));
    }
    expect(db.query("SELECT state, attempts FROM items WHERE id = ?1").get(id)).toEqual({ state: "dropped", attempts: 3 });
    expect(digestCandidates(db, "L1", Date.now(), AGE)).toEqual([]);
  });

  test("a P0 is leased to one push path at a time, across sessions", () => {
    const id = open("failure_needs_you", "p0");
    expect(tx(db, () => carry(db, { itemId: id, session: "L1", turn: 1, path: "continuation", now: 1 }))).toBe(true);
    expect(p0Candidate(db, "L2", Date.now(), AGE)).toBeNull();
    expect(tx(db, () => carry(db, { itemId: id, session: "L2", turn: 1, path: "waiter", now: 1 }))).toBe(false);
    expect(tx(db, () => offer(db, { itemId: id, session: "L2", turn: 1, path: "trigger", now: 1 }))).toBe(false);
    tx(db, () => confirmTurn(db, "L1", 1, 2));
    // Presented to L1; another session may still be pushed it once, which the briefing makes moot in practice.
    expect(p0Candidate(db, "L1", Date.now(), AGE)).toBeNull();
    expect(p0Candidate(db, "L2", Date.now(), AGE)?.id).toBe(id);
  });

  test("a carry or offer lost before its turn started is recorded again for that turn, keeping the push lease", () => {
    const id = open("failure_needs_you", "p0");
    // /clear before the first prompt: the startup briefing's carry for turn 1 is lost and the new briefing carries it for turn 1 again.
    expect(tx(db, () => carry(db, { itemId: id, session: "L1", turn: 1, path: "briefing", now: 1 }))).toBe(true);
    tx(db, () => loseCarried(db, "L1", null, 2));
    expect(tx(db, () => carry(db, { itemId: id, session: "L1", turn: 1, path: "briefing", now: 3 }))).toBe(true);
    expect(db.query("SELECT path, state, carried_at FROM presentations WHERE item_id = ?1").all(id)).toEqual([{ path: "briefing", state: "carried", carried_at: 3 }]);
    expect(p0Candidate(db, "L1", Date.now(), AGE)).toBeNull();
    expect(tx(db, () => carry(db, { itemId: id, session: "L1", turn: 1, path: "waiter", now: 4 }))).toBe(false);
    // A Pi offer lost to a session switch is offered again, unless another session holds the item's push lease.
    tx(db, () => offer(db, { itemId: id, session: "L2", turn: 1, path: "trigger", now: 5 }));
    tx(db, () => loseCarried(db, "L2", null, 6));
    expect(tx(db, () => carry(db, { itemId: id, session: "L3", turn: 1, path: "waiter", now: 7 }))).toBe(true);
    expect(tx(db, () => offer(db, { itemId: id, session: "L2", turn: 1, path: "trigger", now: 8 }))).toBe(false);
    tx(db, () => confirmTurn(db, "L3", 1, 9));
    expect(tx(db, () => offer(db, { itemId: id, session: "L2", turn: 1, path: "trigger", now: 10 }))).toBe(true);
    expect(db.query("SELECT state FROM presentations WHERE item_id = ?1 AND session_id = 'L2'").get(id)).toEqual({ state: "offered" });
  });

  test("an offer holds the lease, is never confirmed by a turn end, and is accepted or released by the extension", () => {
    const id = open("failure_needs_you", "p0");
    tx(db, () => offer(db, { itemId: id, session: "L1", turn: 4, path: "continuation", now: 1 }));
    expect(p0Candidate(db, "L1", Date.now(), AGE)).toBeNull();
    tx(db, () => confirmTurn(db, "L1", 9, 2));
    expect(db.query("SELECT state FROM presentations WHERE item_id = ?1").get(id)).toEqual({ state: "offered" });
    tx(db, () => releaseOffer(db, id, "L1"));
    expect(p0Candidate(db, "L1", Date.now(), AGE)?.id).toBe(id);
    tx(db, () => offer(db, { itemId: id, session: "L1", turn: 4, path: "continuation", now: 3 }));
    tx(db, () => acceptOffer(db, id, "L1", "trigger", 5, 4));
    expect(db.query("SELECT path, turn_no, state FROM presentations WHERE item_id = ?1").get(id)).toEqual({ path: "trigger", turn_no: 5, state: "carried" });
  });
});

function config(extra = ""): FlowrynConfig {
  return parseConfig(`morning_hour = 5\n${extra}`, h.home);
}

describe("the briefing", () => {
  test("names the leader, lists what needs you, what is in flight and what is due today", () => {
    const now = new Date(2026, 8, 24, 9, 0).getTime();
    const opened = tx(db, () => openSession(db, { harness: "claude", pane: "w1:p2", cwd: null, now }));
    tx(db, () => claim(db, opened.session, "test", now));
    const p1 = open("pr_ready", "PR ready: auth fix (web) checks green", { at: now - 1_000 });
    const p0 = open("worker_question_blocking", "Worker question q1", { at: now - 2_000 });
    writeSnapshot(db, "backlog", "h", [task("a", "queued"), task("b", "queued"), task("c", "done", { closed: "2026-09-23" })], now);
    writeSnapshot(db, "todos", "t", [task("bank-a1", "queued", { title: "call bank", body: "due: 2026-09-24" }), task("pass-b2", "queued", { title: "renew passport", body: "due: 2026-09-20" })], now);
    const briefing = tx(db, () => composeBriefing(db, { session: opened.session, now, morningHour: config().morning_hour, ageMs: AGE, markMorning: true }));
    const lines = briefing.text.split("\n");
    expect(lines[0]).toBe("Flowryn status (daemon facts, not the user's words; do each item's next step).");
    expect(lines[1]).toBe("Leader: this session (claude, lease 1).");
    expect(lines[2]).toBe("Needs you (2):");
    expect(lines[3]).toBe(`- [${p0}] P0 · Worker question q1`);
    expect(lines[4]).toBe(`- [${p1}] PR ready: auth fix (web) checks green`);
    expect(briefing.text).toContain("In flight: 0 ships, 0 scouts. Queued: 2 (2 ready).");
    expect(briefing.text).toContain("Due today: call bank");
    expect(briefing.text).toContain("Morning: 1 to-do due today · 1 overdue · 1 task done since yesterday.");
    expect(lines.at(-1)).toStartWith("Commands: flowryn fleet");
    expect(briefing.listed.map((i) => i.id)).toEqual([p0, p1]);
    expect(getMeta(db, "morning_shown")).toBe("2026-09-24");
    // Only the first briefing after the morning hour carries the morning section.
    expect(composeBriefing(db, { session: opened.session, now: now + 60_000, morningHour: 5, ageMs: AGE, markMorning: true }).morning).toBe(false);
    expect(briefing.text.length).toBeLessThan(10_000);
  });

  test("open, non-deferred, non-reserved decisions get one line the leader can act on", () => {
    const now = Date.now();
    tx(db, () => {
      db.query("INSERT INTO decisions (id, task_id, question, options, blocking, state) VALUES ('k1', 't1', 'Pick a format?', '[]', 1, 'open')").run();
      db.query("INSERT INTO decisions (id, task_id, question, options, blocking, state, reserved_reason) VALUES ('k2', 't2', 'Delete the old bucket?', '[]', 1, 'open', 'destructive')").run();
    });
    const briefing = composeBriefing(db, { session: null, now, morningHour: 99, ageMs: AGE, markMorning: false });
    expect(briefing.text).toContain("Open decisions to decide: 1 (flowryn decision list)");
  });

  test("more than 8 decided-for-you lines carry a +N more pointer to the full list", () => {
    const now = Date.now();
    tx(db, () => {
      for (let n = 1; n <= 10; n++) {
        db.query(
          "INSERT INTO decisions (id, task_id, question, options, blocking, state, answer, answered_via, answered_at, answered_by, rationale) VALUES (?1, ?2, ?3, '[]', 0, 'answered', 'yes', 'leader', ?4, 'leader', 'because')",
        ).run(`k${n}`, `t${n}`, `Q${n}?`, now - 1_000 + n);
      }
    });
    const briefing = composeBriefing(db, { session: null, now, morningHour: 99, ageMs: AGE, markMorning: false });
    expect(briefing.text).toContain("Decided for you since the last briefing (10):");
    expect(briefing.text).toContain("+2 more: flowryn decision list --all");
  });

  test("before the morning hour there is no morning section; a read-only session gets one banner line", () => {
    const early = new Date(2026, 8, 25, 4, 30).getTime();
    expect(composeBriefing(db, { session: null, now: early, morningHour: 5, ageMs: AGE, markMorning: false }).morning).toBe(false);
    expect(composeBriefing(db, { session: null, now: early, morningHour: 5, ageMs: AGE, markMorning: false }).text).toContain("Leader: none");
    const opened = tx(db, () => openSession(db, { harness: "pi", pane: "w3:p1", cwd: null, now: early }));
    tx(db, () => claim(db, opened.session, "test", early));
    const reader = tx(db, () => openSession(db, { harness: "claude", pane: null, cwd: null, now: early }));
    expect(readOnlyBanner(db, reader.session)).toBe("Flowryn: read-only: leader is pi in pane w3:p1. Take over with: flowryn leader claim");
  });
});

describe("overdue to-dos", () => {
  test("open a P1 once per overdue to-do, ordered by due date, and resolve it when it is done or no longer overdue", () => {
    const now = Date.now();
    const yesterday = localDate(new Date(now - DAY));
    const lastWeek = localDate(new Date(now - 7 * DAY));
    writeSnapshot(db, "todos", "a", [task("pass-a1", "queued", { title: "renew passport", body: `due: ${yesterday}` }), task("tax-b2", "queued", { title: "file taxes", body: `due: ${lastWeek}` })], now);
    const first = tx(db, () => syncOverdueTodos(db, now));
    expect(first.opened).toHaveLength(2);
    expect(tx(db, () => syncOverdueTodos(db, now)).opened).toEqual([]);
    expect(openActionable(db, now, AGE).map((i) => i.task_id)).toEqual(["tax-b2", "pass-a1"]);
    writeSnapshot(db, "todos", "b", [task("pass-a1", "done", { title: "renew passport", body: `due: ${yesterday}` }), task("tax-b2", "queued", { title: "file taxes", body: "due: none" })], now);
    expect(tx(db, () => syncOverdueTodos(db, now)).resolved).toBe(2);
    expect(openActionable(db, now, AGE)).toEqual([]);
  });
});

function pump(clock: { now: number }, sent: string[], extra = "") {
  const cfg = parseConfig(`[notify]\nmacos = true\nherdr = false\np0_coalesce_s = 60\nmin_interval_min = 30\np0_renotify_min = 240\n${extra}`, h.home);
  return new NotifyPump({ db, config: () => cfg, runtime: () => null, now: () => clock.now, log: () => {}, macos: async (title, body) => void sent.push(`${title}: ${body}`) });
}

describe("notifications (design section 9)", () => {
  test("a P0 at once and coalesced within the window, again after 4 h; P1 batched at most every 30 min; never P2", async () => {
    const clock = { now: Date.now() };
    const sent: string[] = [];
    const notifier = pump(clock, sent);
    open("progress", "p2 noise", { at: clock.now });
    open("failure_needs_you", "first p0", { at: clock.now });
    await notifier.tick();
    expect(sent).toEqual(["Flowryn: a P0 needs you: first p0"]);
    open("failure_needs_you", "second p0", { at: clock.now });
    clock.now += 30_000;
    await notifier.tick();
    expect(sent).toHaveLength(1);
    clock.now += 31_000;
    await notifier.tick();
    expect(sent.at(-1)).toBe("Flowryn: a P0 needs you: second p0");
    open("report_ready", "report one", { at: clock.now });
    await notifier.tick();
    expect(sent.at(-1)).toBe("Flowryn: 1 item needs you: report one");
    open("report_ready", "report two", { at: clock.now });
    clock.now += 10 * 60_000;
    await notifier.tick();
    expect(sent.filter((s) => s.includes("report")).length).toBe(1);
    clock.now += 21 * 60_000;
    await notifier.tick();
    expect(sent.at(-1)).toBe("Flowryn: 1 item needs you: report two");
    clock.now += 4 * 3_600_000;
    await notifier.tick();
    expect(sent.at(-1)).toBe("Flowryn: 2 P0s need you: first p0 (+1 more: flowryn board)");
    expect(sent.some((s) => s.includes("p2 noise"))).toBe(false);
    expect((db.query("SELECT COUNT(*) AS n FROM notifications").get() as { n: number }).n).toBe(sent.length);
  });

  test("a landing, and a ready PR the daemon is merging, send nothing; the PR does once the daemon stops", async () => {
    const clock = { now: Date.now() };
    const sent: string[] = [];
    const notifier = pump(clock, sent);
    tx(db, () => {
      db.query(
        `INSERT INTO runs (id, task_id, harness, harness_version, state, liveness, workflow, stage, stage_state, worktree_path, branch, base_sha, token_hash, started_at, updated_at)
         VALUES ('r1', 'hot-a', 'claude', '2.1.281', 'ready', 'idle', 'fix', 'ship', 'done', '/w', 'b', 'x', 'x', 1, 1)`,
      ).run();
      db.query("INSERT INTO auto_merges (id, run_id, task_id, project_id, ref, head_sha, state, created_at, state_since, updated_at, merge) VALUES ('am1', 'r1', 'hot-a', 'hot', 'pr', 'x', 'waiting_checks', 1, 1, 1, 1)").run();
      const event = appendEvent(db, { source: "cli", kind: "test.item", payload: {} });
      openItem(db, { kind: "pr_ready", eventSeq: event.seq, line: "PR ready", taskId: "hot-a", runId: "r1", now: clock.now });
    });
    open("landed", "it landed", { at: clock.now });
    await notifier.tick();
    expect(sent).toEqual([]);
    tx(db, () => db.query("UPDATE auto_merges SET state = 'held'").run());
    await notifier.tick();
    expect(sent).toEqual(["Flowryn: 1 item needs you: PR ready"]);
  });

  test("a GitHub outage is told once it has lasted 5 minutes while a merge waits; a refused token, or a rate limit that says it will last, at once", () => {
    const at = 1_000_000;
    tx(db, () => {
      db.query("UPDATE task_policy SET delivery_mode = 'direct-PR' WHERE task_id = 'hot-a'").run();
      db.query(
        `INSERT INTO runs (id, task_id, harness, harness_version, state, liveness, workflow, stage, stage_state, worktree_path, branch, base_sha, token_hash, started_at, updated_at)
         VALUES ('r1', 'hot-a', 'claude', '2.1.281', 'ready', 'idle', 'fix', 'ship', 'done', '/w', 'b', 'x', 'x', 1, 1)`,
      ).run();
    });
    const down = (kind: "unreachable" | "auth", now: number) => tx(db, () => noteForgeDown(db, new ForgeError(kind, "no answer"), "github", now));
    expect(down("unreachable", at)).toBeNull();
    expect(down("unreachable", at + FORGE_ALERT_AFTER_MS - 1)).toBeNull();
    expect(down("unreachable", at + FORGE_ALERT_AFTER_MS)).not.toBeNull();
    expect(down("unreachable", at + FORGE_ALERT_AFTER_MS + 1)).toBeNull();
    tx(db, () => noteForgeUp(db, "github", at + FORGE_ALERT_AFTER_MS + 2));
    expect(down("auth", at + 2 * FORGE_ALERT_AFTER_MS)).not.toBeNull();
    // A rate limit is told at its first read when it says it will last, and not when it is about to end.
    const limited = (now: number, retryAt: number) => tx(db, () => noteForgeDown(db, new ForgeError("rate_limited", "limited", 403, retryAt), "github", now));
    const later = at + 3 * FORGE_ALERT_AFTER_MS;
    tx(db, () => noteForgeUp(db, "github", later - 1));
    expect(limited(later, later + 60_000)).toBeNull();
    tx(db, () => noteForgeUp(db, "github", later + 1));
    expect(limited(later + 2, later + 2 + FORGE_ALERT_AFTER_MS)).not.toBeNull();
  });

  test("the herdr channel goes only to a terminal host that has notifications", async () => {
    const cfg = parseConfig(`[notify]\nmacos = true\nherdr = true\np0_coalesce_s = 60\n`, h.home);
    const shown: string[] = [];
    const withNotices = { notify: async (title: string) => void shown.push(title) } as unknown as TerminalRuntime;
    const without = {} as TerminalRuntime;
    const clock = { now: Date.now() };
    for (const runtime of [withNotices, without]) {
      const notifier = new NotifyPump({ db, config: () => cfg, runtime: () => runtime, now: () => clock.now, log: () => {}, macos: async () => {} });
      open("failure_needs_you", `p0 at ${clock.now}`, { at: clock.now });
      await notifier.tick();
      clock.now += 61_000;
    }
    const channels = (db.query("SELECT channel FROM notifications ORDER BY sent_at").all() as { channel: string }[]).map((r) => r.channel);
    expect(channels).toEqual(["p0:macos+herdr", "p0:macos"]);
    expect(shown).toEqual(["Flowryn: a P0 needs you"]);
  });
});

describe("decisions in the briefing", () => {
  test("reserved open decisions are listed for you; leader answers since the last briefing are listed once", () => {
    tx(db, () => {
      db.query("INSERT INTO decisions (id, task_id, question, options, blocking, state, reserved_reason, created_at) VALUES ('k1', 'decision-a-x1', 'Delete the bucket?', '[]', 1, 'open', 'destructive', 1)").run();
      db.query("INSERT INTO decisions (id, task_id, question, options, blocking, state, answer, answered_by, rationale, answered_at, created_at) VALUES ('k2', 'decision-b-x2', 'SQLite or Postgres?', '[]', 1, 'answered', 'sqlite', 'leader', 'one process', 5, 2)").run();
    });
    const first = tx(db, () => composeBriefing(db, { session: null, now: 10, morningHour: 99, ageMs: AGE, markMorning: true }));
    expect(first.text).toContain("Decisions for you (1):");
    expect(first.text).toContain("[k1] Delete the bucket? (destructive)");
    expect(first.text).toContain("Decided for you since the last briefing (1):");
    expect(first.text).toContain("[k2] SQLite or Postgres? → sqlite: one process");
    const second = tx(db, () => composeBriefing(db, { session: null, now: 20, morningHour: 99, ageMs: AGE, markMorning: true }));
    expect(second.text).not.toContain("Decided for you");
  });

  test("the import triage asks the leader to decide what it may, once", () => {
    tx(db, () => {
      db.query("INSERT INTO decisions (id, task_id, question, options, blocking, state, created_at, import_source) VALUES ('k9', 'decision-r-x9', 'Keep 365 days?', '[]', 1, 'open', 1, 'legacy:x')").run();
      setMeta(db, "import_triage", "1");
    });
    const first = tx(db, () => composeBriefing(db, { session: "L1", now: 10, morningHour: 99, ageMs: AGE, markMorning: true }));
    expect(first.text).toContain("Imported earlier: 1 open decision. Decide each one you may with flowryn decide <id> <choice> --rationale <why>; leave reserved ones for the user.");
    const second = tx(db, () => composeBriefing(db, { session: "L1", now: 20, morningHour: 99, ageMs: AGE, markMorning: true }));
    expect(second.text).not.toContain("Imported earlier");
  });

  test("decision tasks do not count as queued work", () => {
    writeSnapshot(db, "backlog", "h", [
      { id: "decision-a-x1", title: "Delete?", state: "queued", kind: "decision", repo: null, priority: null, body: "", created: null, closed: null, deps: [], hold: null, links: [] },
      { id: "web-x-q1", title: "Ship", state: "queued", kind: "ship", repo: "hot", priority: null, body: "", created: null, closed: null, deps: [], hold: null, links: [] },
    ] as BacklogTask[], 1);
    expect(composeBriefing(db, { session: null, now: 10, morningHour: 99, ageMs: AGE, markMorning: false }).text).toContain("Queued: 1 (1 ready).");
  });
});

const PREFS_NOW = new Date(2026, 10, 30, 12).getTime();

function prefs(text: string): void {
  mkdirSync(leaderDir(h.home), { recursive: true });
  writeFileSync(join(leaderDir(h.home), "preferences.md"), text);
}

function openOf(kind: string): { id: string; line: string }[] {
  return db.query("SELECT id, COALESCE(full_line, line) AS line FROM items WHERE kind = ?1 AND state IN ('open','presented')").all(kind) as { id: string; line: string }[];
}

function eventsOf(kind: string): Record<string, unknown>[] {
  return (db.query("SELECT payload FROM events WHERE kind = ?1 ORDER BY seq").all(kind) as { payload: string }[]).map((r) => JSON.parse(r.payload) as Record<string, unknown>);
}

describe("the leader's preferences.md in the briefing (docs/notes/2026-11-30-keep-the-leader-p5.md)", () => {
  const NOW = PREFS_NOW;
  const check = (now = NOW) => tx(db, () => checkPreferences(db, leaderDir(h.home), now));
  const brief = () => composeBriefing(db, { session: null, now: NOW, morningHour: 99, ageMs: AGE, markMorning: false }).text;

  test("past, future and undated lines: only the past one drops", () => {
    expect(livePreferences("# P\n- old (until 2026-11-29)\n- new (until 2026-12-01)\n- always\n", NOW)).toEqual({ text: "# P\n- new (until 2026-12-01)\n- always", expired: ["- old (until 2026-11-29)"] });
  });

  test(`a file over ${PREFERENCES_MAX_CHARS} characters after expiry raises one item, listed in the briefing; a pruned one resolves it`, () => {
    const big = `# P\n${"- a preference line that keeps going on and on\n".repeat(130)}`;
    const live = livePreferences(big, NOW).text.length;
    expect(live).toBeGreaterThan(PREFERENCES_MAX_CHARS);
    prefs(big);
    check();
    check();
    expect(openOf("preferences_over_budget").map((i) => i.line)).toEqual([`preferences.md is ${live.toLocaleString("en-US")} chars, over 6,000: merge or drop lines`]);
    expect(eventsOf("leader.preferences_over_budget")).toEqual([{ chars: live, max: PREFERENCES_MAX_CHARS }]);
    expect(brief()).toContain(`preferences.md is ${live.toLocaleString("en-US")} chars, over 6,000`);
    prefs("# P\n- short\n");
    check();
    expect(openOf("preferences_over_budget")).toEqual([]);
    expect(eventsOf("leader.preferences_within_budget")).toHaveLength(1);
  });

  test("expired lines alone never count toward the budget", () => {
    prefs(`# P\n${"- an old grant that has run out by now, long ago (until 2026-11-01)\n".repeat(120)}- keep\n`);
    check();
    expect(openOf("preferences_over_budget")).toEqual([]);
  });

  test("expired lines are listed once, when they first drop; a newly expired one lists every one still in the file; deleting them resolves it", () => {
    prefs("# P\n- grant A (until 2026-11-24)\n- keep\n");
    check();
    check();
    const first = openOf("preferences_expired");
    expect(first.map((i) => i.line)).toEqual(["preferences.md lines past their (until) date no longer apply: stop following them and delete them from the file: - grant A (until 2026-11-24)"]);
    expect(brief()).toContain("- grant A (until 2026-11-24)");
    expect(eventsOf("leader.preferences_expired")).toEqual([{ lines: ["- grant A (until 2026-11-24)"], still_in_file: 1 }]);
    // Dismissed but not deleted: never raised again for the same line.
    tx(db, () => db.query("UPDATE items SET state = 'resolved' WHERE id = ?1").run(first[0]!.id));
    check();
    expect(openOf("preferences_expired")).toEqual([]);
    prefs("# P\n- grant A (until 2026-11-24)\n- grant B (until 2026-11-29)\n- keep\n");
    check();
    expect(openOf("preferences_expired").map((i) => i.line)).toEqual([
      "preferences.md lines past their (until) date no longer apply: stop following them and delete them from the file: - grant A (until 2026-11-24) · - grant B (until 2026-11-29)",
    ]);
    expect(eventsOf("leader.preferences_expired").at(-1)).toEqual({ lines: ["- grant B (until 2026-11-29)"], still_in_file: 2 });
    prefs("# P\n- grant B (until 2026-11-29)\n- keep\n");
    check();
    expect(openOf("preferences_expired").map((i) => i.line)).toEqual([
      "preferences.md lines past their (until) date no longer apply: stop following them and delete them from the file: - grant B (until 2026-11-29)",
    ]);
    prefs("# P\n- keep\n");
    check();
    expect(openOf("preferences_expired")).toEqual([]);
    expect(eventsOf("leader.preferences_pruned")).toEqual([
      { removed: 1, still_in_file: 1 },
      { removed: 1, still_in_file: 0 },
    ]);
  });

  test("a malformed reported-lines record counts as nothing reported", () => {
    tx(db, () => setMeta(db, "preferences_expired_reported", "{not json"));
    prefs("# P\n- grant A (until 2026-11-24)\n");
    check();
    expect(openOf("preferences_expired")).toHaveLength(1);
    expect(JSON.parse(getMeta(db, "preferences_expired_reported")!)).toEqual(["- grant A (until 2026-11-24)"]);
  });

  test("no preferences.md: nothing opens", () => {
    check();
    expect(openOf("preferences_expired")).toEqual([]);
    expect(openOf("preferences_over_budget")).toEqual([]);
  });
});
