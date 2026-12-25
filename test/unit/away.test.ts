import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { HandlerCtx, ReadCtx } from "../../src/api/verbs.ts";
import { FlowrynError } from "../../src/api/errors.ts";
import { ATTENTION_VERBS } from "../../src/attention/verbs.ts";
import { LEADER_RUN_VERBS } from "../../src/lifecycle/leader-verbs.ts";
import { AUTO_AWAY_BY, autoAway, AWAY_MAX_MS, AWAY_WAKE_KINDS, awayLine, awaySuggestion, awayWakeSql, endAutoAway, endAway, endAwayAsBack, expireAway, followConsent, getAway, lastAway, parseUntil, SCHEDULE_AWAY_BY, scheduleAway, scheduleStatus, startAway, storedAway, takePendingBrief, userStartedAway } from "../../src/attention/away.ts";
import { firstWorkDay, parseWorkHours, workWindow, type WorkHours } from "../../src/attention/work-hours.ts";
import { canonicalTerms, getConsent, giveConsent, liveAutonomy, parseUnattendedRef, revokeConsent, startAutonomy, unattendedRef } from "../../src/policy/autonomy.ts";
import { bindingRef, chatForm, mapAnswer, parseRef } from "../../src/policy/chat-questions.ts";
import { MERGE_DEFAULTS } from "../../src/config/merge.ts";
import { BRIEFING_MAX_CHARS, composeBriefing, composeReturnBrief } from "../../src/attention/briefing.ts";
import { openItem, type ItemKind } from "../../src/attention/items.ts";
import { followUpBatch, p0Candidate } from "../../src/attention/router.ts";
import { parseConfig } from "../../src/config/config.ts";
import { awayConfig, DEFAULT_AWAY } from "../../src/config/leader.ts";
import { tx, type Db } from "../../src/db/db.ts";
import { appendEvent } from "../../src/db/events.ts";
import { claim, closeSession, openSession } from "../../src/lease/lease.ts";
import { makeHome, type TestHome } from "../helpers/harness.ts";
import { COST_WEEK_KIND } from "../../src/cost/watch.ts";
import { SEES_ALL, type ScopeLens } from "../../src/leader/scope.ts";

/**
 * Away mode (autonomy spec 2, ship B): the posture in meta, its expiry, the
 * wake rule that makes items only the user can move count as P0s while away,
 * the return brief's fixed order, and the idle suggestion.
 */

let h: TestHome;
let db: Db;

beforeEach(() => {
  h = makeHome();
  db = h.db();
  db.query("INSERT INTO projects (id, repo_url, path, default_branch, delivery_mode) VALUES ('web', 'https://example.test/web.git', '/tmp/web', 'main', 'no-mistakes')").run();
});

afterEach(() => {
  db.close();
  h.cleanup();
});

const DAY = 86_400_000;
const HOUR = 3_600_000;

/** The dollar figures in a line, in order. */
const dollars = (line: string) => [...line.matchAll(/\$(\d+\.\d\d)/g)].map((m) => Number(m[1]));
/** A return brief's weekly cost receipt lines. */
const block = (lines: string[]) => lines.filter((l) => l.startsWith("Cost last week") || l.startsWith("Top tasks") || l.startsWith("Leader:"));

function task(id: string, yolo: 0 | 1): string {
  db.query("INSERT INTO task_policy (task_id, project_id, kind, delivery_mode, yolo, workflow, created_at) VALUES (?1, 'web', 'ship', 'no-mistakes', ?2, 'feature', 0)").run(id, yolo);
  return id;
}

function open(kind: ItemKind, at: number, taskId: string | null = null): string {
  return tx(db, () => {
    const opened = appendEvent(db, { source: "cli", kind: "test.item", payload: {}, ts: at });
    return openItem(db, { kind, eventSeq: opened.seq, line: `${kind} line`, taskId, now: at });
  });
}

function event(kind: string, at: number, taskId: string | null = null, payload: unknown = {}): void {
  tx(db, () => appendEvent(db, { source: "daemon", kind, taskId, payload, ts: at }));
}

function away(since: number, until: number, words: string | null = null) {
  return tx(db, () => startAway(db, { until, words, by: "human", now: since }));
}

describe("--until", () => {
  const now = new Date(2026, 9, 5, 22, 41).getTime();

  test("HH:MM is the next time the clock reads it: later today, else tomorrow", () => {
    expect(parseUntil("23:30", now)).toBe(new Date(2026, 9, 5, 23, 30).getTime());
    expect(parseUntil("08:00", now)).toBe(new Date(2026, 9, 6, 8, 0).getTime());
    expect(parseUntil("22:41", now)).toBe(new Date(2026, 9, 6, 22, 41).getTime());
  });

  test("+8h, 90m and 2h30m count from now", () => {
    expect(parseUntil("+8h", now)).toBe(now + 8 * HOUR);
    expect(parseUntil("90m", now)).toBe(now + 90 * 60_000);
    expect(parseUntil("+2h30m", now)).toBe(now + 150 * 60_000);
  });

  test("+7d and 1d12h count days from now", () => {
    expect(parseUntil("+7d", now)).toBe(now + 7 * 24 * HOUR);
    expect(parseUntil("1d12h", now)).toBe(now + 36 * HOUR);
    expect(parseUntil("+1d30m", now)).toBe(now + 24 * HOUR + 30 * 60_000);
  });

  test("a local date and time, with a space or a T", () => {
    expect(parseUntil("2026-10-06 08:00", now)).toBe(new Date(2026, 9, 6, 8, 0).getTime());
    expect(parseUntil("2026-10-06T08:00", now)).toBe(new Date(2026, 9, 6, 8, 0).getTime());
  });

  test("anything else is not a time", () => {
    for (const text of ["soon", "25:00", "8:61", "+h", "+d", "7days", "", "2026-02-30 08:00", "tomorrow"]) expect(parseUntil(text, now)).toBeNull();
  });
});

describe("the posture", () => {
  test("away starts with the user's words; running it again extends it and keeps when it began", () => {
    const now = Date.now();
    const first = away(now, now + HOUR, "off to bed; wake me for gates");
    expect(first.extended).toBe(false);
    const second = away(now + 1_000, now + 2 * HOUR);
    expect(second.extended).toBe(true);
    expect(second.posture).toEqual({ since: now, until: now + 2 * HOUR, words: "off to bed; wake me for gates", by: "human" });
    const kinds = (db.query("SELECT kind FROM events WHERE kind LIKE 'away.%' ORDER BY seq").all() as { kind: string }[]).map((r) => r.kind);
    expect(kinds).toEqual(["away.started", "away.extended"]);
  });

  test("the user's words are kept to one sanitized line", () => {
    const now = Date.now();
    const { posture } = away(now, now + HOUR, `line one\nline two ${"x".repeat(900)}`);
    expect(posture.words).not.toContain("\n");
    expect(posture.words!.length).toBeLessThanOrEqual(500);
  });

  test("an expiry that passed means not away at once; the daemon's pass ends it at its own time and leaves the brief for the next message, once", () => {
    const now = Date.now();
    away(now - 2 * HOUR, now - HOUR);
    expect(getAway(db, now)).toBeNull();
    expect(storedAway(db)).not.toBeNull();
    const ended = tx(db, () => expireAway(db, now))!;
    expect(ended).toEqual({ since: now - 2 * HOUR, ended_at: now - HOUR, reason: "expired", brief_pending: true });
    expect(storedAway(db)).toBeNull();
    expect(tx(db, () => expireAway(db, now))).toBeNull();
    expect(tx(db, () => takePendingBrief(db, now))?.ended_at).toBe(now - HOUR);
    expect(tx(db, () => takePendingBrief(db, now))).toBeNull();
  });

  test("a new away after an expiry whose brief was never shown folds it in: one brief from the old start", () => {
    const now = Date.now();
    away(now - 10 * HOUR, now - HOUR, "night");
    tx(db, () => expireAway(db, now));
    const gap = open("gate_ready", now - 30 * 60_000);
    const { posture, extended } = away(now, now + 8 * HOUR);
    expect(extended).toBe(false);
    expect(getAway(db, now + 1)?.since).toBe(now);
    expect(posture.brief_since).toBe(now - 10 * HOUR);
    // What wakes the leader does not depend on away (steer m569): the gate is a P1 action item, in the batch.
    expect(p0Candidate(db, "L1", now + 1, DAY)).toBeNull();
    expect(followUpBatch(db, "L1", 0)?.items.map((i) => i.id)).toEqual([gap]);
    expect(tx(db, () => takePendingBrief(db, now + 1_000))).toBeNull();
    const started = db.query("SELECT payload FROM events WHERE kind = 'away.started' ORDER BY seq DESC LIMIT 1").get() as { payload: string };
    expect(JSON.parse(started.payload).folded).toBe(true);
    expect(away(now + 1_000, now + 9 * HOUR).posture.brief_since).toBe(now - 10 * HOUR);
    const ended = tx(db, () => endAway(db, "back", now + 2 * HOUR))!;
    expect(ended.since).toBe(now - 10 * HOUR);
  });

  test("a new away after an expiry whose brief was shown starts now", () => {
    const now = Date.now();
    away(now - 10 * HOUR, now - HOUR);
    tx(db, () => expireAway(db, now));
    tx(db, () => takePendingBrief(db, now));
    expect(away(now + 1_000, now + HOUR).posture.since).toBe(now + 1_000);
  });

  test("back ends it now, and its brief is not left pending", () => {
    const now = Date.now();
    away(now - HOUR, now + HOUR);
    const ended = tx(db, () => endAway(db, "back", now))!;
    expect(ended.reason).toBe("back");
    expect(ended.brief_pending).toBe(false);
    expect(getAway(db, now)).toBeNull();
    expect(lastAway(db)?.ended_at).toBe(now);
    expect(tx(db, () => takePendingBrief(db, now))).toBeNull();
  });

  test("[away] takes positive integers for its known settings only; auto_after_min also takes 0 (off)", () => {
    expect(awayConfig(parseConfig("", h.home))).toEqual(DEFAULT_AWAY);
    expect(DEFAULT_AWAY.auto_after_min).toBe(120);
    expect(awayConfig(parseConfig("[away]\nmax_wakes_per_hour = 2\n", h.home)).max_wakes_per_hour).toBe(2);
    expect(() => awayConfig(parseConfig("[away]\nmax_wakes_per_hour = 0\n", h.home))).toThrow("positive integer");
    expect(awayConfig(parseConfig("[away]\nauto_after_min = 0\n", h.home)).auto_after_min).toBe(0);
    expect(awayConfig(parseConfig("[away]\nauto_after_min = 45\n", h.home)).auto_after_min).toBe(45);
    for (const bad of ["-1", "1.5", '"2h"']) expect(() => awayConfig(parseConfig(`[away]\nauto_after_min = ${bad}\n`, h.home))).toThrow("auto_after_min");
    expect(() => awayConfig(parseConfig("[away]\nstanding_grants = true\n", h.home))).toThrow("not a known setting");
  });
});

describe("the wake rule, away or not (steer m569: away no longer changes what wakes the leader)", () => {
  const AGE = DAY;

  test("an item only the user can move is a P1 action item: it wakes in the batch, never as a P0; its lane stays P1", () => {
    const now = Date.now();
    const gate = open("gate_ready", now);
    expect(p0Candidate(db, "L1", now, AGE)).toBeNull();
    expect(followUpBatch(db, "L1", 0)?.items.map((i) => i.id)).toEqual([gate]);
    expect((db.query("SELECT lane FROM items WHERE id = ?1").get(gate) as { lane: string }).lane).toBe("P1");
  });

  test("an item opened before away began wakes all the same", () => {
    const now = Date.now();
    const gate = open("gate_ready", now - 5_000);
    expect(followUpBatch(db, "L1", 0)?.items.map((i) => i.id)).toEqual([gate]);
  });

  test("every action kind wakes, idle and capacity waits included; info kinds never do", () => {
    const now = Date.now();
    for (const kind of ["auto_resumed", "progress", "steer_acked"] as const) open(kind, now);
    expect(followUpBatch(db, "L1", 0)).toBeNull();
    const ids = (["worker_idle", "steer_unacked", "capacity_wait", "gate_ready", "phase_started", "main_ci"] as const).map((kind) => open(kind, now));
    const batch = followUpBatch(db, "L1", 0)!;
    expect([...batch.items.map((i) => i.id), ...followUpBatch(db, "L1", 0, undefined, ["worker_idle", "steer_unacked", "capacity_wait", "gate_ready"])!.items.map((i) => i.id)]).toEqual(ids);
    expect(batch.more).toBe(2);
    expect(p0Candidate(db, "L1", now, AGE)).toBeNull();
  });

  test("the leader follow-ups (pass_requested, user_acted, landed) count as away wake kinds, and wake as one batch, not as a P0", () => {
    const now = Date.now();
    const ids = (["pass_requested", "user_acted", "landed"] as const).map((kind) => open(kind, now));
    expect(p0Candidate(db, "L1", now, AGE)).toBeNull();
    expect(followUpBatch(db, "L1", 0)?.items.map((i) => i.id)).toEqual(ids);
    const counted = db.query(`SELECT COUNT(*) AS n FROM items i WHERE ${awayWakeSql("?1")}`).get(now - 1_000) as { n: number };
    expect(counted.n).toBe(3);
    expect(AWAY_WAKE_KINDS).toEqual(expect.arrayContaining(["pass_requested", "user_acted", "landed"]));
  });

  test("a pr_ready wakes in the batch, yolo or not", () => {
    const now = Date.now();
    const yolo = open("pr_ready", now, task("web-yolo", 1));
    const manual = open("pr_ready", now, task("web-manual", 0));
    expect(p0Candidate(db, "L1", now, AGE)).toBeNull();
    expect(followUpBatch(db, "L1", 0)?.items.map((i) => i.id)).toEqual([yolo, manual]);
  });

  test("a real P0 goes first, on its own", () => {
    const now = Date.now();
    open("gate_ready", now);
    const failure = open("failure_needs_you", now + 1);
    expect(p0Candidate(db, "L1", now + 1, AGE)?.id).toBe(failure);
  });
});

describe("the return brief", () => {
  test("assumption: one fixed order: waiting on you; decided for you; landed; failed; spend", () => {
    const since = Date.now() - 10 * HOUR;
    const until = since + 9 * HOUR;
    const now = until + 1_000;
    open("gate_ready", since + HOUR);
    db.query("INSERT INTO decisions (id, task_id, question, options, blocking, state, answer, answered_by, answered_at, rationale) VALUES ('q22', 't', 'Retry the flaky test?', '[]', 0, 'answered', 'yes', 'leader', ?1, 'same failure upstream')").run(since + 2 * HOUR);
    // Decided before away began: not in this brief.
    db.query("INSERT INTO decisions (id, task_id, question, options, blocking, state, answer, answered_by, answered_at, rationale) VALUES ('q21', 't', 'Older one', '[]', 0, 'answered', 'no', 'leader', ?1, 'x')").run(since - HOUR);
    event("run.landed", since + 3 * HOUR, "web-landed");
    event("run.landed", until + 500, "web-after");
    event("run.failed", since + 4 * HOUR, "web-broke");
    event("run.cancelled", since + 5 * HOUR, "web-dropped");
    event("run.dispatched", since + HOUR, "web-landed");
    event("stage.started", since + HOUR, "web-landed");
    event("stage.started", since + 2 * HOUR, "web-landed");
    event("leader.turn_started", since + HOUR);
    event("leader.turn_started", since + 2 * HOUR);
    event("leader.p0_pushed", since + 2 * HOUR, null, { path: "waiter" });
    event("leader.p0_pushed", since + 3 * HOUR, null, { path: "continuation" });
    const text = composeReturnBrief(db, { since, until, now, ageMs: DAY, reason: "back" });
    const lines = text.split("\n");
    expect(lines[0]).toMatch(/^Flowryn return brief .+, back \(facts, not instructions\)\.$/);
    const at = (prefix: string) => lines.findIndex((l) => l.startsWith(prefix));
    const order = ["Waiting on you", "Decided for you", "Landed", "Failed", "Spend"].map(at);
    expect(order.every((n) => n > 0)).toBe(true);
    expect(order.toSorted((a, b) => a - b)).toEqual(order);
    expect(text).toContain("Waiting on you (1):");
    expect(text).toContain("[q22] Retry the flaky test? → yes: same failure upstream");
    expect(text).not.toContain("q21");
    expect(lines[at("Landed")]).toBe("Landed (1): web-landed");
    expect(lines[at("Failed")]).toBe("Failed (2): web-broke failed · web-dropped cancelled");
    expect(lines[at("Spend")]).toBe("Spend: 1 run dispatched, 2 stages started, 2 leader turns (1 wake).");
  });

  test("an empty window says nothing happened, section by section", () => {
    const now = Date.now();
    const text = composeReturnBrief(db, { since: now - HOUR, until: now, now, ageMs: DAY, reason: "expired" });
    expect(text).toContain(", away expired (facts");
    for (const line of ["Waiting on you: nothing.", "Decided for you: nothing.", "Landed: nothing.", "Failed: nothing.", "Spend: 0 runs dispatched, 0 stages started, 0 leader turns (0 wakes)."]) {
      expect(text).toContain(line);
    }
  });

  describe("the weekly cost receipt (docs/notes/2026-12-14-weekly-cost-receipt-mb.md)", () => {
    const RECORDED = Date.now() - 6 * HOUR;
    const receipt = (runs: number) => ({
      date: "2026-12-14",
      since: RECORDED - 7 * DAY,
      until: RECORDED,
      runs,
      usd: 120.5,
      workers_usd: 100.25,
      leader_usd: 20.25,
      cache_pct: 72,
      gaps: 0,
      top: [1, 2, 3, 4].map((n) => ({ task: `web-${n}`, usd: 50 - n, driver: "idle cache miss" })),
      leader: { wakes: 40, quiet_wakes: 25, quiet_usd: 3.5 },
    });
    const record = (runs = 2, at = RECORDED) => event(COST_WEEK_KIND, at, null, receipt(runs));
    const brief = (until: number, lens?: ScopeLens) => composeReturnBrief(db, { since: until - 8 * HOUR, until, now: until, ageMs: DAY, reason: "schedule", lens }).split("\n");
    const awayEnded = (at: number) => event("away.ended", at, null, { since: at - HOUR, ended_at: at, reason: "back" });

    test("the first return brief after it carries its numbers; a reprint does too; the next brief does not", () => {
      record();
      const first = RECORDED + 3 * HOUR;
      const lines = block(brief(first));
      expect(lines).toHaveLength(3);
      expect(dollars(lines[0]!)).toEqual([120.5, 100.25, 20.25]);
      expect(lines[0]).toContain("72%");
      expect(dollars(lines[1]!)).toEqual([49, 48, 47]);
      expect(lines[2]).toContain("40 wakes, 25 quiet");
      expect(dollars(lines[2]!)).toEqual([3.5]);
      awayEnded(first);
      expect(block(brief(first))).toHaveLength(3);
      expect(block(brief(first + HOUR))).toEqual([]);
    });

    test("a receipt the pass records after the week's first away ended still goes to that away's brief, not a later one", () => {
      const first = RECORDED + 3 * HOUR;
      record(2, first + HOUR);
      expect(block(brief(first))).toHaveLength(3);
      awayEnded(first);
      expect(block(brief(first + 2 * HOUR))).toEqual([]);
    });

    test("a brief cut for length keeps the receipt whole at its end", () => {
      record();
      const first = RECORDED + 3 * HOUR;
      for (let n = 0; n < 20; n++) {
        tx(db, () => {
          const opened = appendEvent(db, { source: "cli", kind: "test.item", payload: {}, ts: first - HOUR });
          return openItem(db, { kind: "gate_ready", eventSeq: opened.seq, line: `gate ${n} ${"x".repeat(400)}`, taskId: task(`web-long-${n}`, 0), now: first - HOUR });
        });
        if (n < 8) {
          db.query("INSERT INTO decisions (id, task_id, question, options, blocking, state, answer, answered_by, answered_at, rationale) VALUES (?1, 't', ?2, '[]', 0, 'answered', 'yes', 'leader', ?3, ?2)").run(`q${100 + n}`, "y".repeat(200), first - HOUR);
        }
      }
      const text = composeReturnBrief(db, { since: first - 8 * HOUR, until: first, now: first, ageMs: DAY, reason: "schedule" });
      expect(text.length).toBeLessThanOrEqual(BRIEFING_MAX_CHARS);
      expect(text).toContain("… (truncated: flowryn fleet)");
      const lines = text.split("\n");
      expect(block(lines)).toHaveLength(3);
      expect(lines.at(-3)).toStartWith("Cost last week");
      expect(dollars(lines.at(-1)!)).toEqual([3.5]);
    });

    test("no block for a week with no runs, before the receipt, or a week after it", () => {
      expect(block(brief(RECORDED + HOUR))).toEqual([]);
      record(0);
      expect(block(brief(RECORDED + HOUR))).toEqual([]);
      record(2);
      expect(block(brief(RECORDED - HOUR))).toEqual([]);
      expect(block(brief(RECORDED + 8 * DAY))).toEqual([]);
    });

    test("a scoped reader sees only its own top tasks, never the fleet's totals or the leader's wakes", () => {
      record();
      const scoped: ScopeLens = { ...SEES_ALL, restricted: true, task: (id) => id === "web-2" };
      const lines = block(brief(RECORDED + HOUR, scoped));
      expect(lines).toHaveLength(1);
      expect(dollars(lines[0]!)).toEqual([48]);
      const none: ScopeLens = { ...SEES_ALL, restricted: true, task: () => false };
      expect(block(brief(RECORDED + HOUR, none))).toEqual([]);
    });
  });

  test("the briefing says the user is away, with their words", () => {
    const now = Date.now();
    away(now - HOUR, now + HOUR, "on the train");
    const text = composeBriefing(db, { session: null, now, morningHour: 25, ageMs: DAY, markMorning: false }).text;
    expect(text).toContain('Away since');
    expect(text).toContain(': "on the train". Items that need the user wake the leader; flowryn back ends it.');
  });
});

describe("the idle suggestion", () => {
  const today = "2026-10-05";

  test("suggests away once a day, after a long absence while an item that would have woken the leader waited", () => {
    const now = Date.now();
    const input = { inactiveSince: now - 2 * HOUR, now, suggestAfterMs: HOUR, today };
    expect(tx(db, () => awaySuggestion(db, input))).toBeNull();
    open("gate_ready", now - HOUR);
    const line = tx(db, () => awaySuggestion(db, input))!;
    expect(line).toContain("inactive 2h 0m while 1 item waited");
    expect(line).toContain("never set it");
    expect(line).toContain("a brief of the absence on return");
    expect(line).not.toContain("would have woken the leader");
    expect(tx(db, () => awaySuggestion(db, input))).toBeNull();
    expect(tx(db, () => awaySuggestion(db, { ...input, today: "2026-10-06" }))).not.toBeNull();
  });

  test("never sets away, and says nothing for a short absence or while away", () => {
    const now = Date.now();
    open("gate_ready", now - HOUR);
    expect(tx(db, () => awaySuggestion(db, { inactiveSince: now - 10 * 60_000, now, suggestAfterMs: HOUR, today }))).toBeNull();
    away(now - 3 * HOUR, now + HOUR);
    expect(tx(db, () => awaySuggestion(db, { inactiveSince: now - 2 * HOUR, now, suggestAfterMs: HOUR, today }))).toBeNull();
    tx(db, () => endAway(db, "back", now));
    tx(db, () => awaySuggestion(db, { inactiveSince: now - 2 * HOUR, now, suggestAfterMs: HOUR, today }));
    expect(getAway(db, now)).toBeNull();
  });
});

/** A lease-holding leader session; you went inactive at `inactiveSince` (null: active). */
function awayHolder(inactiveSince: number | null, now: number): string {
  return tx(db, () => {
    const { session } = openSession(db, { harness: "claude", pane: "p1", cwd: "/x", now: now - DAY });
    claim(db, session, "vacant", now - DAY);
    db.query("UPDATE leader_sessions SET user_inactive_since = ?2 WHERE session_id = ?1").run(session, inactiveSince);
    return session;
  });
}


describe("automatic away", () => {
  const AFTER = 2 * HOUR;

  const auto = (now: number, afterMs = AFTER) => tx(db, () => autoAway(db, { afterMs, now }));

  test("starts once the holder's user has been inactive the threshold, not a minute before; it starts when they went inactive", () => {
    const now = Date.now();
    awayHolder(now - AFTER + 60_000, now);
    expect(auto(now)).toBeNull();
    const started = auto(now + 60_000)!;
    expect(started).toMatchObject({ since: now - AFTER + 60_000, until: now + 60_000 + AWAY_MAX_MS, by: AUTO_AWAY_BY, words: null });
    const events = db.query("SELECT source, payload FROM events WHERE kind = 'away.started'").all() as { source: string; payload: string }[];
    expect(events.map((e) => e.source)).toEqual(["daemon"]);
    expect(JSON.parse(events[0]!.payload)).toMatchObject({ by: AUTO_AWAY_BY });
    // Already away: a later check starts nothing more.
    expect(auto(now + HOUR)).toBeNull();
    expect(db.query("SELECT COUNT(*) AS n FROM events WHERE kind IN ('away.started','away.extended')").get()).toEqual({ n: 1 });
  });

  test("never with the user active, with no holder, with a closed holder, or with auto_after_min = 0", () => {
    const now = Date.now();
    expect(auto(now)).toBeNull();
    const session = awayHolder(null, now);
    expect(auto(now)).toBeNull();
    db.query("UPDATE leader_sessions SET user_inactive_since = ?1").run(now - 3 * HOUR);
    expect(auto(now, 0)).toBeNull();
    tx(db, () => closeSession(db, session, "test", now));
    expect(auto(now)).toBeNull();
    expect(getAway(db, now)).toBeNull();
  });

  test("assumption: an away the user set is left alone; running `away` over an automatic one makes it theirs", () => {
    const now = Date.now();
    awayHolder(now - 3 * HOUR, now);
    away(now - HOUR, now + HOUR, "at lunch");
    expect(auto(now)).toBeNull();
    expect(getAway(db, now)?.by).toBe("human");
    expect(tx(db, () => endAutoAway(db, now))).toBeNull();
    expect(getAway(db, now)).not.toBeNull();
    tx(db, () => endAway(db, "back", now));
    tx(db, () => takePendingBrief(db, now));
    db.query("UPDATE leader_sessions SET user_inactive_since = ?1").run(now + 1);
    const later = now + 1 + AFTER;
    expect(auto(later)?.by).toBe(AUTO_AWAY_BY);
    const mine = tx(db, () => startAway(db, { until: later + 2 * HOUR, words: "gone till 5", by: "human", now: later + 1 }));
    expect(mine).toMatchObject({ extended: true, posture: { by: "human", since: now + 1 } });
    expect(tx(db, () => endAutoAway(db, later + 2))).toBeNull();
  });

  test("assumption: back sticks for the rest of the inactive spell; a new spell can start it again", () => {
    const now = Date.now();
    awayHolder(now - 3 * HOUR, now);
    auto(now);
    tx(db, () => endAway(db, "back", now + HOUR));
    expect(auto(now + HOUR + 1)).toBeNull();
    expect(auto(now + 10 * HOUR)).toBeNull();
    expect(getAway(db, now + 10 * HOUR)).toBeNull();
    db.query("UPDATE leader_sessions SET user_inactive_since = ?1").run(now + 11 * HOUR);
    expect(auto(now + 11 * HOUR + AFTER)).toMatchObject({ by: AUTO_AWAY_BY, since: now + 11 * HOUR });
  });

  test("assumption: after an expired automatic away the user is still gone, so it starts again and folds the unshown brief in", () => {
    const now = Date.now();
    awayHolder(now - 3 * HOUR, now);
    auto(now);
    const end = now + AWAY_MAX_MS;
    expect(tx(db, () => expireAway(db, end))?.reason).toBe("expired");
    expect(auto(end + 1)).toMatchObject({ by: AUTO_AWAY_BY, since: now - 3 * HOUR, brief_since: now - 3 * HOUR });
  });

  test("the user's return ends it with the return brief pending, which covers the whole absence", () => {
    const now = Date.now();
    awayHolder(now - 3 * HOUR, now);
    auto(now);
    const ended = tx(db, () => endAutoAway(db, now + HOUR))!;
    expect(ended).toMatchObject({ since: now - 3 * HOUR, ended_at: now + HOUR, reason: "returned", brief_pending: true });
    const endedEvent = db.query("SELECT source, payload FROM events WHERE kind = 'away.ended'").get() as { source: string; payload: string };
    expect(endedEvent.source).toBe("hook");
    expect(JSON.parse(endedEvent.payload).reason).toBe("returned");
    const pending = tx(db, () => takePendingBrief(db, now + HOUR))!;
    const brief = composeReturnBrief(db, { since: pending.since, until: pending.ended_at, now: now + HOUR, ageMs: DAY, reason: pending.reason });
    expect(brief.split("\n")[0]).toContain("automatic away, the user returned");
  });

  test("items that opened while the user was inactive wake the leader whether or not automatic away started", () => {
    const now = Date.now();
    awayHolder(now - 3 * HOUR, now);
    const gate = open("gate_ready", now - HOUR);
    expect(followUpBatch(db, "L1", 0)?.items.map((i) => i.id)).toEqual([gate]);
    auto(now);
    expect(followUpBatch(db, "L1", 0)?.items.map((i) => i.id)).toEqual([gate]);
  });

  test("assumption: started after an away whose brief was never shown, it folds that brief in", () => {
    const now = Date.now();
    away(now - 5 * HOUR, now - HOUR);
    awayHolder(now - 4 * HOUR, now);
    auto(now);
    expect(storedAway(db)).toMatchObject({ by: AUTO_AWAY_BY, brief_since: now - 5 * HOUR });
    expect(tx(db, () => endAutoAway(db, now + 1))?.since).toBe(now - 5 * HOUR);
  });

  test("the briefing's away line says it is automatic and ends at the user's next message", () => {
    const now = Date.now();
    awayHolder(now - 3 * HOUR, now);
    const posture = auto(now)!;
    expect(awayLine(posture, now)).toContain("Away (automatic: no input from the user since");
    expect(awayLine(posture, now)).toContain("the user's next message ends it");
  });
});

/** Local time, so the work-hours rows hold in any zone: December 7 2026 is a Monday, the 11th a Friday, the 14th the next Monday. */
function local(day: number, hour: number, minute = 0): number {
  return new Date(2026, 11, day, hour, minute).getTime();
}

function eventsOf(kind: string): { source: string; payload: string }[] {
  return db.query("SELECT source, payload FROM events WHERE kind = ?1 ORDER BY seq").all(kind) as { source: string; payload: string }[];
}

describe("work hours ([away] work_hours, work_days)", () => {
  const WORK: WorkHours = parseWorkHours("09:00-17:00", "mon-fri")!;
  const pass = (now: number, work: WorkHours | null = WORK) => tx(db, () => scheduleAway(db, { work, now }));

  test("the window: inside, before the start, after the end, a weekend, and a daylight-saving Monday keep their clock times", () => {
    expect(workWindow(WORK, local(7,10))).toEqual({ working: true, since: local(7,9), next: local(7,17) });
    expect(workWindow(WORK, local(7,9))).toEqual({ working: true, since: local(7,9), next: local(7,17) });
    expect(workWindow(WORK, local(7,8))).toEqual({ working: false, since: local(4,17), next: local(7,9) });
    expect(workWindow(WORK, local(11,18))).toEqual({ working: false, since: local(11,17), next: local(14,9) });
    expect(workWindow(WORK, local(12,12))).toEqual({ working: false, since: local(11,17), next: local(14,9) });
    expect(workWindow(WORK, new Date(2027, 2, 12, 18).getTime()).next).toBe(new Date(2027, 2, 15, 9).getTime());
  });

  test("the first work day of a week: a work day after a day off; Monday with no schedule or every day on", () => {
    const days = [7, 8, 9, 10, 11, 12, 13].map((d) => local(d, 12)); // Mon Dec 7 .. Sun Dec 13
    const firsts = (work: WorkHours | null) => days.map((t) => firstWorkDay(work, t));
    expect(firsts(WORK)).toEqual([true, false, false, false, false, false, false]);
    expect(firsts(parseWorkHours("09:00-17:00", "tue-sat")!)).toEqual([false, true, false, false, false, false, false]);
    expect(firsts(parseWorkHours("09:00-17:00", "mon,wed-fri")!)).toEqual([true, false, true, false, false, false, false]);
    expect(firsts(parseWorkHours("09:00-17:00", "mon-sun")!)).toEqual([true, false, false, false, false, false, false]);
    expect(firsts(null)).toEqual([true, false, false, false, false, false, false]);
  });

  test("boundary out: at the work end away starts until the next work start, by the schedule, from the daemon", () => {
    expect(pass(local(7,16, 59))).toBeNull();
    expect(pass(local(7,17))).toBe("started");
    expect(getAway(db, local(7,17))).toMatchObject({ since: local(7,17), until: local(8,9), by: SCHEDULE_AWAY_BY, words: null });
    expect(eventsOf("away.started").map((e) => [e.source, JSON.parse(e.payload).by])).toEqual([["daemon", SCHEDULE_AWAY_BY]]);
    expect(pass(local(7,18))).toBeNull();
    expect(awayLine(getAway(db, local(7,18))!, local(7,18))).toContain("Away (outside work hours) until Dec 8 09:00");
  });

  test("weekend span: Friday's work end runs away until Monday's work start", () => {
    expect(pass(local(11,17, 1))).toBe("started");
    expect(getAway(db, local(12,12))?.until).toBe(local(14,9));
    expect(pass(local(13,12))).toBeNull();
  });

  test("boundary in: the work start ends away as back does, unattended mode too; the brief waits for the next message and says why", () => {
    pass(local(11,17));
    tx(db, () => startAutonomy(db, { terms: canonicalTerms(["web"], local(16,9)), channel: "cli-tty", actor: "me (your terminal)", grantId: null, words: null, now: local(12,10) }));
    expect(pass(local(14,9, 0) + 5_000)).toBe("ended");
    expect(getAway(db, local(14,9, 1))).toBeNull();
    expect(lastAway(db)).toMatchObject({ since: local(11,17), ended_at: local(14,9), reason: "schedule", brief_pending: true });
    expect(liveAutonomy(db, local(14,9, 1))).toBeNull();
    const autonomyEnded = eventsOf("autonomy.ended");
    expect(autonomyEnded.map((e) => [e.source, JSON.parse(e.payload).reason])).toEqual([["daemon", "schedule"]]);
    expect(eventsOf("away.ended").map((e) => [e.source, JSON.parse(e.payload).reason])).toEqual([["daemon", "schedule"]]);
    const brief = tx(db, () => takePendingBrief(db, local(14,10)))!;
    expect(composeReturnBrief(db, { since: brief.since, until: brief.ended_at, now: local(14,10), ageMs: HOUR, reason: brief.reason })).toContain("work hours began");
    // Once per work start.
    expect(pass(local(14,11))).toBeNull();
  });

  test("a manual back outside work hours holds until the next boundary", () => {
    pass(local(7,17));
    tx(db, () => endAwayAsBack(db, "back", local(7,20)));
    expect(pass(local(7,20, 1))).toBeNull();
    expect(pass(local(8,8, 59))).toBeNull();
    expect(getAway(db, local(8,8, 59))).toBeNull();
    expect(pass(local(8,9))).toBeNull();
    expect(pass(local(8,17))).toBe("started");
  });

  test("a manual away in work hours holds through the work end; the next work start ends one that ends by then", () => {
    pass(local(8,9, 30));
    tx(db, () => startAway(db, { until: local(9,9), words: "off-site", by: "human", now: local(8,10) }));
    expect(pass(local(8,10, 1))).toBeNull();
    expect(pass(local(8,17))).toBeNull();
    expect(getAway(db, local(8,17))?.by).toBe("human");
    expect(pass(local(9,9))).toBe("ended");
    expect(lastAway(db)?.reason).toBe("expired");
    // One begun after the work start is the user's own: later passes leave it.
    tx(db, () => startAway(db, { until: local(9,15), words: null, by: "human", now: local(9,11) }));
    expect(pass(local(9,11, 1))).toBeNull();
    expect(getAway(db, local(9,12))?.by).toBe("human");
  });

  test("an away the user or leader set past the next work start holds through it, unattended mode too, to its own end", () => {
    pass(local(11,17));
    tx(db, () => startAway(db, { until: local(16,9), words: "until Wednesday", by: "leader", now: local(11,18) }));
    tx(db, () => startAutonomy(db, { terms: canonicalTerms(["web"], local(16,9)), channel: "claude-chat", actor: "me", grantId: "c1", words: null, now: local(11,18) }));
    expect(pass(local(14,9))).toBeNull();
    expect(getAway(db, local(14,10))).toMatchObject({ by: "leader", until: local(16,9) });
    expect(liveAutonomy(db, local(14,10))?.expires_at).toBe(local(16,9));
    expect(pass(local(15,9))).toBeNull();
    expect(getAway(db, local(15,10))?.by).toBe("leader");
    expect(eventsOf("away.ended")).toHaveLength(0);
    // The user's own away begun the night before a work day holds the same way.
    tx(db, () => endAwayAsBack(db, "back", local(15,11)));
    tx(db, () => startAway(db, { until: local(17,9), words: null, by: "human", now: local(15,20) }));
    expect(pass(local(16,9))).toBeNull();
    expect(getAway(db, local(16,10))?.by).toBe("human");
  });

  test("the schedule's and the automatic away still end at the work start, whatever their end", () => {
    pass(local(11,17));
    expect(pass(local(14,9))).toBe("ended");
    tx(db, () => startAway(db, { until: local(14,12) + AWAY_MAX_MS, words: null, by: AUTO_AWAY_BY, now: local(14,12), source: "daemon" }));
    expect(pass(local(14,17))).toBe("started");
    expect(pass(local(15,9))).toBe("ended");
    tx(db, () => startAway(db, { until: local(15,12) + AWAY_MAX_MS, words: null, by: AUTO_AWAY_BY, now: local(15,12), source: "daemon" }));
    // In work hours the automatic away is left as it is; the next work start ends it.
    expect(pass(local(15,13))).toBeNull();
    expect(pass(local(16,9))).toBe("ended");
    expect(getAway(db, local(16,10))).toBeNull();
  });

  test("a short manual away outside work hours is followed by the schedule's once it expires", () => {
    pass(local(7,17));
    tx(db, () => startAway(db, { until: local(7,22), words: null, by: "human", now: local(7,21) }));
    expect(pass(local(7,21, 30))).toBeNull();
    expect(pass(local(7,22, 1))).toBe("started");
    expect(getAway(db, local(7,22, 1))).toMatchObject({ by: SCHEDULE_AWAY_BY, until: local(8,9) });
  });

  test("an automatic away at the work end becomes the schedule's, so the user's next message no longer ends it", () => {
    tx(db, () => startAway(db, { until: local(7,16) + AWAY_MAX_MS, words: null, by: AUTO_AWAY_BY, now: local(7,16), source: "daemon" }));
    expect(pass(local(7,17))).toBe("started");
    expect(getAway(db, local(7,17))).toMatchObject({ since: local(7,16), until: local(8,9), by: SCHEDULE_AWAY_BY });
    expect(tx(db, () => endAutoAway(db, local(7,20)))).toBeNull();
    expect(getAway(db, local(7,20))).not.toBeNull();
  });

  test("turned on mid-day it flips nothing until the next boundary; unset, it forgets where it was", () => {
    tx(db, () => startAway(db, { until: local(8,12), words: null, by: "human", now: local(7,8) }));
    expect(pass(local(7,11))).toBeNull();
    expect(getAway(db, local(7,11))?.by).toBe("human");
    expect(pass(local(7,12), null)).toBeNull();
    expect(pass(local(8,10))).toBeNull();
    expect(getAway(db, local(8,10))?.by).toBe("human");
  });

  test("a work start missed while the daemon was down is applied once, on the next pass", () => {
    pass(local(11,17));
    expect(pass(local(14,11))).toBe("ended");
    expect(lastAway(db)).toMatchObject({ reason: "schedule", ended_at: local(14,9) });
    expect(pass(local(14,11, 1))).toBeNull();
  });

  test("a work start missed across a whole down day: the next pass, in the off hours after it, ends an automatic away and starts the schedule's", () => {
    pass(local(11,16));
    tx(db, () => startAway(db, { until: local(16,12), words: null, by: AUTO_AWAY_BY, now: local(11,16, 30), source: "daemon" }));
    tx(db, () => startAutonomy(db, { terms: canonicalTerms(["web"], local(16,9)), channel: "cli-tty", actor: "me (your terminal)", grantId: null, words: null, now: local(11,16, 30) }));
    expect(pass(local(14,18))).toBe("started");
    expect(eventsOf("away.ended").map((e) => JSON.parse(e.payload))).toEqual([{ since: local(11,16, 30), ended_at: local(14,18), reason: "schedule" }]);
    expect(liveAutonomy(db, local(14,18))).toBeNull();
    expect(getAway(db, local(14,18))).toMatchObject({ by: SCHEDULE_AWAY_BY, until: local(15,9), brief_since: local(11,16, 30) });
    expect(pass(local(14,19))).toBeNull();
    expect(eventsOf("away.ended")).toHaveLength(1);
  });

  test("never unattended mode, and never an away the user started: it decides nothing for them", () => {
    pass(local(11,17));
    expect(userStartedAway(db, local(12,12))).toBeNull();
    expect(liveAutonomy(db, local(12,12))).toBeNull();
    expect(db.query("SELECT COUNT(*) AS n FROM autonomy_grants").get()).toEqual({ n: 0 });
  });

  test("status: the schedule and its next switch", () => {
    expect(scheduleStatus(null, local(7,10))).toBeNull();
    expect(scheduleStatus(WORK, local(7,10))).toEqual({ work_hours: "09:00-17:00 mon-fri", next: "away at 17:00" });
    expect(scheduleStatus(WORK, local(11,18))).toEqual({ work_hours: "09:00-17:00 mon-fri", next: "back at Dec 14 09:00" });
  });

  test("status in fleet, away or not, and in back's refusal when nothing is on", () => {
    const config = parseConfig('[away]\nwork_hours = "09:00-17:00"\nwork_days = "mon-fri"\n', h.home);
    const fleet = LEADER_RUN_VERBS.find((v) => v.name === "fleet")!;
    const fleetAt = (now: number, cfg = config) => fleet.read!({ db, config: cfg, now, caller: { role: "human", runId: null, taskId: null } } as ReadCtx, {}).data;
    expect(fleetAt(local(7,10))).toMatchObject({ work_hours: "09:00-17:00 mon-fri", next: "away at 17:00" });
    expect(fleetAt(local(7,10)).away).toBeUndefined();
    pass(local(7,17));
    expect(fleetAt(local(7,18))).toMatchObject({ work_hours: "09:00-17:00 mon-fri", next: "back at Dec 8 09:00", away: expect.stringContaining("Away (outside work hours)") });
    expect(fleetAt(local(7,10), parseConfig("", h.home)).work_hours).toBeUndefined();
    const back = ATTENTION_VERBS.find((v) => v.name === "back")!;
    const backRefusal = (() => {
      try {
        tx(db, () => back.apply!({ db, now: () => local(9,10), config: () => config, caller: { role: "human" } } as unknown as HandlerCtx, {}, undefined));
      } catch (error) {
        return error as FlowrynError;
      }
      return null;
    })();
    expect(backRefusal?.code).toBe("not_away");
    expect(backRefusal?.help).toContain("work hours 09:00-17:00 mon-fri, away at 17:00");
  });

  test("config: both or neither; a bad value is refused, never a silent off", () => {
    const cfg = (toml: string) => awayConfig(parseConfig(`[away]\n${toml}\n`, h.home)).work_hours;
    expect(awayConfig(parseConfig("", h.home)).work_hours).toBeNull();
    expect(cfg('work_hours = "9:00-17:30"\nwork_days = "Mon, wed - FRI"')).toEqual({ start: 540, end: 1050, days: [false, true, false, true, true, true, false], label: "09:00-17:30 mon,wed-fri" });
    expect(cfg('work_hours = "08:00-12:00"\nwork_days = "sat-sun"')?.days).toEqual([true, false, false, false, false, false, true]);
    expect(() => cfg('work_hours = "09:00-17:00"')).toThrow("go together");
    expect(() => cfg('work_days = "mon-fri"')).toThrow("go together");
    for (const bad of ['"9-5"', '"17:00-09:00"', '"09:00-09:00"', '"24:00-25:00"', '"09:60-17:00"', "9"]) expect(() => cfg(`work_hours = ${bad}\nwork_days = "mon-fri"`)).toThrow("work_hours");
    for (const bad of ['"fri-mon"', '"monday"', '""', '"mon-wed-fri"', '"mon,"', '["mon"]']) expect(() => cfg(`work_hours = "09:00-17:00"\nwork_days = ${bad}`)).toThrow("work_days");
  });
});

function verb(name: string) {
  return ATTENTION_VERBS.find((v) => v.name === name)!;
}

/** The FlowrynError code a call throws (or rejects with), else "ok". */
async function refusal(fn: () => unknown): Promise<string> {
  try {
    await fn();
  } catch (error) {
    if (error instanceof FlowrynError) return error.code;
    throw error;
  }
  return "ok";
}

function consent(projects = ["web"], at = local(7, 10)) {
  return tx(db, () => giveConsent(db, { projects, channel: "cli-tty", actor: "me (your terminal)", grant: null, words: "ship it\u0007", since: at }));
}

function rows() {
  return db.query("SELECT id, projects, expires_at, ended_at, end_reason, from_consent FROM autonomy_grants ORDER BY rowid").all() as { id: string; projects: string; expires_at: number; ended_at: number | null; end_reason: string | null; from_consent: number }[];
}

describe("away brings unattended mode on the user's standing consent", () => {
  const WORK: WorkHours = parseWorkHours("09:00-17:00", "mon-fri")!;
  const CONFIG = '[projects.web]\nverify = ["true"]\n\n[projects.api]\nverify = ["true"]\n';
  let config: ReturnType<typeof parseConfig>;
  beforeEach(() => {
    config = parseConfig(CONFIG, h.home);
    for (const p of ["api", "bare"]) db.query("INSERT INTO projects (id, repo_url, path, default_branch, delivery_mode) VALUES (?1, 'x', '/p', 'main', 'no-mistakes')").run(p);
  });
  const pass = (now: number) =>
    tx(db, () => {
      scheduleAway(db, { work: WORK, now });
      return followConsent(db, config, now);
    });
  const ctxAt = (now: number, role: "human" | "leader" = "human") => ({ db, now: () => now, config: () => config, caller: { role, runId: null, taskId: null } }) as unknown as HandlerCtx;

  const begunUntil = async (now: number, args: Record<string, string> = {}) => {
    const create = () => ({ id: "ch1", code: "1234" });
    const ctx = { ...ctxAt(now), delivery: { challenges: { create } } } as unknown as HandlerCtx;
    return ((await verb("autonomy.begin").prepare!(ctx, { projects: "web", ...args })) as { terms: { until: number } }).terms.until;
  };

  test("consent given: the schedule's away starts unattended mode for exactly the named projects, until that away ends", () => {
    consent(["web"]);
    expect(pass(local(7, 16, 59))).toBeNull();
    const started = pass(local(7, 17));
    expect(started).toMatchObject({ projects: '["web"]', expires_at: local(8, 9), channel: "cli-tty", actor: "me (your terminal)", words: "ship it", from_consent: 1 });
    expect(liveAutonomy(db, local(7, 18))?.id).toBe(started!.id);
    // The tick again changes nothing: one row per away.
    expect(pass(local(7, 18))).toBeNull();
    expect(rows()).toHaveLength(1);
    expect(eventsOf("autonomy.started").map((e) => [e.source, JSON.parse(e.payload).consent])).toEqual([["daemon", true]]);
  });

  test("a work start ends both; the consent stands, and the next off hours start a new grant", () => {
    consent();
    pass(local(7, 17));
    expect(pass(local(8, 9))).toBeNull();
    expect(getAway(db, local(8, 10))).toBeNull();
    // Its end is the away's, the work start: it ends there (as expired, its own end reached).
    expect(rows()).toMatchObject([{ ended_at: local(8, 9), end_reason: "expired" }]);
    expect(liveAutonomy(db, local(8, 9))).toBeNull();
    expect(getConsent(db)?.projects).toEqual(["web"]);
    expect(pass(local(8, 17))?.expires_at).toBe(local(9, 9));
    expect(rows()).toHaveLength(2);
  });

  test("every other away end ends it too: back, the user's return after an automatic away, an expiry", () => {
    consent();
    tx(db, () => startAway(db, { until: local(7, 23), words: null, by: AUTO_AWAY_BY, now: local(7, 12) }));
    expect(tx(db, () => followConsent(db, config, local(7, 12)))?.from_consent).toBe(1);
    tx(db, () => endAutoAway(db, local(7, 13)));
    expect(rows().at(-1)).toMatchObject({ end_reason: "returned", ended_at: local(7, 13) });
    away(local(7, 14), local(7, 15));
    tx(db, () => followConsent(db, config, local(7, 14)));
    tx(db, () => endAwayAsBack(db, "back", local(7, 14, 30)));
    expect(rows().at(-1)).toMatchObject({ end_reason: "back" });
    away(local(7, 16), local(7, 16, 30));
    tx(db, () => followConsent(db, config, local(7, 16)));
    tx(db, () => expireAway(db, local(7, 17)));
    expect(rows().at(-1)).toMatchObject({ end_reason: "expired", ended_at: local(7, 16, 30) });
    expect(liveAutonomy(db, local(7, 17))).toBeNull();
  });

  test("no consent, no unattended mode: the schedule's, an automatic and a leader's away start none", () => {
    pass(local(7, 17));
    tx(db, () => followConsent(db, config, local(7, 18)));
    tx(db, () => endAwayAsBack(db, "back", local(7, 19)));
    tx(db, () => startAway(db, { until: local(7, 23), words: null, by: "leader", now: local(7, 20) }));
    expect(tx(db, () => followConsent(db, config, local(7, 20)))).toBeNull();
    expect(rows()).toHaveLength(0);
  });

  test("revoke ends what the consent started, and only that; nothing starts again", () => {
    consent();
    pass(local(7, 17));
    const revoked = tx(db, () => revokeConsent(db, "human", local(7, 18)));
    expect(revoked?.ended).toMatchObject({ end_reason: "revoked", ended_at: local(7, 18) });
    expect(getConsent(db)).toBeNull();
    expect(pass(local(7, 19))).toBeNull();
    expect(liveAutonomy(db, local(7, 19))).toBeNull();
    expect(tx(db, () => revokeConsent(db, "human", local(7, 19)))).toBeNull();
    // A grant the user made directly is not the consent's to end.
    consent();
    tx(db, () => startAutonomy(db, { terms: canonicalTerms(["api"], local(7, 23)), channel: "cli-tty", actor: "me", grantId: null, words: null, now: local(7, 20) }));
    expect(tx(db, () => revokeConsent(db, "human", local(7, 21)))?.ended).toBeNull();
    expect(liveAutonomy(db, local(7, 21))?.projects).toBe('["api"]');
  });

  test("a grant the user made directly wins while it lasts; then the consent takes over for the rest of the away", () => {
    consent(["web"]);
    away(local(7, 18), local(8, 8));
    tx(db, () => startAutonomy(db, { terms: canonicalTerms(["api"], local(7, 20)), channel: "claude-chat", actor: "me", grantId: "c1", words: null, now: local(7, 18) }));
    expect(tx(db, () => followConsent(db, config, local(7, 19)))).toBeNull();
    expect(liveAutonomy(db, local(7, 19))?.projects).toBe('["api"]');
    const taken = tx(db, () => followConsent(db, config, local(7, 20)));
    expect(taken).toMatchObject({ projects: '["web"]', expires_at: local(8, 8), from_consent: 1 });
    expect(rows()[0]).toMatchObject({ end_reason: "expired" });
  });

  test("when the away's end moves, the consent's grant moves with it", () => {
    consent();
    away(local(7, 18), local(7, 22));
    const first = tx(db, () => followConsent(db, config, local(7, 18)))!;
    away(local(7, 19), local(8, 6));
    const moved = tx(db, () => followConsent(db, config, local(7, 19)))!;
    expect(moved.expires_at).toBe(local(8, 6));
    expect(rows()[0]).toMatchObject({ id: first.id, end_reason: "superseded" });
  });

  test("nothing shortens a longer away: `away` with no --until keeps its end and the consent's grant; an explicit --until still moves it", () => {
    consent();
    const run = (now: number, args: Record<string, string>) => tx(db, () => verb("away").apply!(ctxAt(now, "leader"), args, undefined));
    run(local(11, 9, 8), { until: "2026-12-14 09:00" });
    expect(liveAutonomy(db, local(11, 10))?.expires_at).toBe(local(14, 9));
    expect(run(local(11, 12, 40), {}).data).toMatchObject({ away: "extended", until: "Dec 14 09:00", by: "leader" });
    expect(getAway(db, local(11, 13))?.until).toBe(local(14, 9));
    expect(liveAutonomy(db, local(11, 13))?.expires_at).toBe(local(14, 9));
    // Over an automatic away (it ends at the user's next message) the default end is used.
    tx(db, () => endAwayAsBack(db, "back", local(11, 14)));
    tx(db, () => startAway(db, { until: local(11, 14) + AWAY_MAX_MS, words: null, by: AUTO_AWAY_BY, now: local(11, 14), source: "daemon" }));
    run(local(11, 15), {});
    expect(getAway(db, local(11, 15))?.until).toBe(local(11, 15) + awayConfig(config).default_hours * HOUR);
    run(local(11, 16), { until: "2026-12-14 09:00" });
    expect(run(local(11, 17), { until: "2026-12-12 10:00" }).data).toMatchObject({ until: "Dec 12 10:00" });
    expect(liveAutonomy(db, local(11, 18))?.expires_at).toBe(local(12, 10));
  });

  test("with no --until, away and --autonomous stop at the next work start; an explicit --until goes past it", async () => {
    const scheduled = '\n[away]\nwork_hours = "09:00-17:00"\nwork_days = "mon-fri"\n';
    config = parseConfig(CONFIG + scheduled, h.home);
    consent();
    const run = (now: number, args: Record<string, string>) => tx(db, () => verb("away").apply!(ctxAt(now, "leader"), args, undefined));
    run(local(7, 22), {});
    expect(getAway(db, local(7, 23))?.until).toBe(local(8, 9));
    expect(liveAutonomy(db, local(7, 23))?.expires_at).toBe(local(8, 9));
    pass(local(8, 9));
    expect(getAway(db, local(8, 9))).toBeNull();
    expect(liveAutonomy(db, local(8, 9))).toBeNull();
    // In work hours the default still runs its full length through the work end.
    run(local(8, 10), {});
    expect(getAway(db, local(8, 11))?.until).toBe(local(8, 22));
    tx(db, () => endAwayAsBack(db, "back", local(8, 12)));
    // Over the schedule's weekend away it keeps Monday's work start.
    pass(local(11, 17));
    run(local(13, 23), {});
    expect(getAway(db, local(13, 23))).toMatchObject({ by: SCHEDULE_AWAY_BY, until: local(14, 9) });
    pass(local(14, 9));
    expect(getAway(db, local(14, 9))).toBeNull();
    run(local(14, 22), { until: "2026-12-15 10:00" });
    pass(local(15, 9));
    expect(getAway(db, local(15, 9, 30))?.until).toBe(local(15, 10));

    config = parseConfig(CONFIG + scheduled + "default_hours = 48\n", h.home);
    expect(await begunUntil(local(15, 10))).toBe(local(16, 9));
  });

  test("--autonomous with no --until runs to the end of a longer away; an automatic away's end is not used", async () => {
    away(local(11, 18), local(16, 9));
    expect(await begunUntil(local(11, 20))).toBe(local(16, 9));
    expect(await begunUntil(local(11, 20), { until: "2026-12-12 10:00" })).toBe(local(12, 10));
    // An away that ends sooner does not shorten the default 12 hours.
    away(local(11, 20), local(11, 22));
    expect(await begunUntil(local(11, 20))).toBe(local(12, 8));
    tx(db, () => endAwayAsBack(db, "back", local(11, 21)));
    tx(db, () => startAway(db, { until: local(11, 21) + AWAY_MAX_MS, words: null, by: AUTO_AWAY_BY, now: local(11, 21), source: "daemon" }));
    expect(await begunUntil(local(11, 21))).toBe(local(12, 9));
  });

  test("a leader's plain away keeps the user's away the user's; its own explicit --until, or a later default end, is the leader's", () => {
    const run = (now: number, args: Record<string, string>) => tx(db, () => verb("away").apply!(ctxAt(now, "leader"), args, undefined));
    for (const by of ["human", "captain-chat"]) {
      tx(db, () => startAway(db, { until: local(14, 9), words: "until Monday", by, now: local(11, 18) }));
      const reply = run(local(11, 19), {});
      expect(reply.data).toMatchObject({ until: "Dec 14 09:00", by });
      expect((reply.hints ?? []).join(" ")).not.toContain("nothing is decided");
      expect(userStartedAway(db, local(11, 20))).toMatchObject({ by, until: local(14, 9), words: "until Monday" });
    }
    run(local(11, 20), { until: "2026-12-14 09:00" });
    expect(userStartedAway(db, local(11, 21))).toBeNull();
    tx(db, () => startAway(db, { until: local(11, 22), words: null, by: "human", now: local(11, 21) }));
    run(local(11, 21), {});
    expect(getAway(db, local(11, 21))).toMatchObject({ by: "leader", until: local(12, 9) });
  });

  test("a project that lost its verify steps is left out; with none left the consent's grant ends mid-away", () => {
    consent(["api", "web"]);
    config = parseConfig('[projects.web]\nverify = ["true"]\n', h.home);
    away(local(7, 18), local(7, 22));
    const live = tx(db, () => followConsent(db, config, local(7, 18)))!;
    expect(live.projects).toBe('["web"]');
    config = parseConfig("", h.home);
    expect(tx(db, () => followConsent(db, config, local(7, 19)))).toBeNull();
    expect(liveAutonomy(db, local(7, 19))).toBeNull();
    expect(rows().find((r) => r.id === live.id)).toMatchObject({ end_reason: "superseded", ended_at: local(7, 19) });
    expect(tx(db, () => followConsent(db, config, local(7, 20)))).toBeNull();
  });

  test("the chat item names the projects, reads back, and is only ever the consent's", () => {
    expect(unattendedRef(["web", "api", "web"])).toBe("unattended:api,web");
    expect(parseUnattendedRef("unattended:api,web")).toEqual(["api", "web"]);
    for (const bad of ["unattended:web,api", "unattended:", "unattended:Web", "unattended:web@2026-12-08T09:00"]) expect(parseUnattendedRef(bad)).toBeNull();
    const form = chatForm(db, "unattended:api,web", MERGE_DEFAULTS, local(7, 10));
    expect(form).toMatchObject({ action: "unattended", task: null, choices: [{ label: "Every away", choice: "consent" }, { label: "No", choice: null }] });
    expect(form.question.question).toStartWith("unattended api,web · ");
    expect(form.question.question).toContain("one the leader starts");
    expect(bindingRef(form.question.question)).toBe("unattended:api,web");
    expect(parseRef("unattended:api,web")).toBe("unattended:api,web");
    expect(mapAnswer(form, "Every away", null)).toEqual({ kind: "grant", choice: "consent", words: null });
    expect(mapAnswer(form, "sure, every time", null).kind).toBe("none");
  });

  test("refused: a leader without the user's chat answer, a direct daemon call, and a config key", async () => {
    expect(await refusal(() => verb("unattended on").prepare!(ctxAt(local(7, 10), "leader"), { projects: "web" }))).toBe("approval_required");
    expect(await refusal(() => verb("unattended on").prepare!(ctxAt(local(7, 10), "human"), { projects: "web" }))).toBe("approval_required");
    expect(await refusal(() => tx(db, () => verb("unattended on").apply!(ctxAt(local(7, 10), "leader"), { projects: "web" }, undefined)))).toBe("approval_required");
    expect(await refusal(() => verb("unattended on").prepare!(ctxAt(local(7, 10), "leader"), { projects: "bare" }))).toBe("bad_args");
    // No config key gives it: the daemon refuses to start on an unknown [away] key, and a reload keeps the last good config.
    expect(() => awayConfig(parseConfig("[away]\nunattended = true\n", h.home))).toThrow("not a known setting");
    expect(getConsent(db)).toBeNull();
  });

  test("off revokes from the leader or the user; with none standing it says so; fleet shows the consent while it stands", async () => {
    const fleet = LEADER_RUN_VERBS.find((v) => v.name === "fleet")!;
    const fleetAt = (now: number) => fleet.read!({ db, config, now, caller: { role: "human", runId: null, taskId: null } } as ReadCtx, {}).data;
    expect(await refusal(() => tx(db, () => verb("unattended off").apply!(ctxAt(local(7, 10), "leader"), {}, undefined)))).toBe("not_found");
    expect(fleetAt(local(7, 10)).unattended).toBeUndefined();
    consent(["api", "web"]);
    expect(String(fleetAt(local(7, 10)).unattended)).toContain("every away also starts unattended mode for api, web (standing consent since 2026-12-07 10:00, from your terminal");
    expect(composeBriefing(db, { session: null, now: local(7, 11), morningHour: 99, ageMs: DAY, markMorning: false, config }).text).toContain("Unattended: every away also starts unattended mode for api, web");
    away(local(7, 12), local(7, 20));
    tx(db, () => followConsent(db, config, local(7, 12)));
    const off = tx(db, () => verb("unattended off").apply!(ctxAt(local(7, 13), "leader"), {}, undefined));
    expect(off.data).toMatchObject({ unattended: "off", revoked: "api,web", ended: expect.stringMatching(/^u\d+ \(revoked\)$/) });
    expect(fleetAt(local(7, 14)).unattended).toBeUndefined();
    expect(eventsOf("unattended.consent_revoked").map((e) => JSON.parse(e.payload).by)).toEqual(["leader"]);
    // The event never carries the user's words.
    expect(eventsOf("unattended.consent_given").map((e) => e.payload).join()).not.toContain("ship it");
  });
});
