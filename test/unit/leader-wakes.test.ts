import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { openUserActed } from "../../src/attention/follow-up.ts";
import { openItem, type ItemKind } from "../../src/attention/items.ts";
import { carry } from "../../src/attention/presentations.ts";
import { composeDigest, digestCandidates, followUpBatch, followUpWakeLine, isFollowUpWake, isWakePrompt, P0_LINE_MAX, rewakeLine } from "../../src/attention/router.ts";
import { inertAttention } from "../../src/attention/services.ts";
import { parseConfig } from "../../src/config/config.ts";
import { DEFAULT_LEADER_TIMING, leaderTiming } from "../../src/config/leader.ts";
import { tx, type Db } from "../../src/db/db.ts";
import { appendEvent } from "../../src/db/events.ts";
import { leaderPush } from "../../src/leader/hooks.ts";
import { composerText, LeaderRewake, rewakeBlocker, runsLeader, typedText, type ProcessTable, type RewakeRuntime } from "../../src/leader/rewake.ts";
import { PsUnavailable } from "../../src/runtime/proc.ts";
import { TerminalError } from "../../src/runtime/terminal.ts";
import { rewakeState, wakeBlockedLine } from "../../src/leader/wake-state.ts";
import { claim, getSession, openSession, type LeaderSessionRow } from "../../src/lease/lease.ts";
import { landRun } from "../../src/lifecycle/landing.ts";
import { getRunWithPolicy } from "../../src/lifecycle/runs.ts";
import type { PaneProcesses } from "../../src/runtime/terminal.ts";
import { makeHome, seedRun, type TestHome } from "../helpers/harness.ts";

const GRACE = 1_000;
const PID = 4242;
/** `flowryn lead`: the leader harness's parent, the foreground leader herdr-core names. */
const LAUNCHER = 4200;

let h: TestHome;
let db: Db;
let clock: number;

beforeEach(() => {
  h = makeHome();
  db = h.db();
  clock = Date.now();
});

afterEach(() => {
  db.close();
  h.cleanup();
});

/** Open an item; by default one batch window old, so its wake is due. */
function open(kind: ItemKind, line: string, opts: { task?: string; at?: number } = {}): string {
  return tx(db, () => {
    const event = appendEvent(db, { source: "cli", kind: "test.item", payload: {} });
    return openItem(db, { kind, eventSeq: event.seq, line, taskId: opts.task ?? null, now: opts.at ?? clock - DEFAULT_LEADER_TIMING.action_batch_ms });
  });
}

/** A lease-holding leader session, idle, with you inactive: what a waiter would wake. */
function holder(fields: Partial<LeaderSessionRow> = {}, harness: "claude" | "pi" = "claude"): LeaderSessionRow {
  return tx(db, () => {
    const { session } = openSession(db, { harness, pane: "p1", cwd: "/x", now: clock - 60_000 });
    claim(db, session, "vacant", clock - 60_000);
    const set = { proc_pid: PID, user_inactive_since: clock - 120_000, last_event_at: clock - 60_000, has_ui: 1, ...fields } as Record<string, unknown>;
    const keys = Object.keys(set);
    db.query(`UPDATE leader_sessions SET ${keys.map((k, i) => `${k} = ?${i + 2}`).join(", ")} WHERE session_id = ?1`).run(session, ...(keys.map((k) => set[k]) as (string | number | null)[]));
    return getSession(db, session)!;
  });
}

const pushCtx = () => ({ db, attention: inertAttention(), config: () => parseConfig("", h.home) });

describe("leader follow-ups: your own actions wake the leader", () => {
  test("cause 1: a user_acted item is pushed through the waiter to an idle leader with the user inactive, once", () => {
    const s = holder();
    const id = open("user_acted", "The user approved merging web (t1); merge it: flowryn merge t1", { task: "t1" });
    const { push } = leaderPush(pushCtx(), s, clock);
    expect(push).toMatchObject({ kind: "follow_up", mode: "waiter" });
    expect(push!.items.map((i) => i.id)).toEqual([id]);
    // The waiter carries it; no second push takes it again.
    tx(db, () => carry(db, { itemId: id, session: s.session_id, turn: s.turn_no + 1, path: "waiter", now: clock }));
    expect(leaderPush(pushCtx(), s, clock).push).toBeNull();
  });

  test("with the user at the composer, nothing is pushed and the follow-up tops the next digest's P1 lines", () => {
    const s = holder({ user_inactive_since: null });
    open("pr_ready", "an older PR waits", { at: clock - 120_000 });
    const acted = open("user_acted", "The user declined t2");
    expect(leaderPush(pushCtx(), s, clock).push).toBeNull();
    const digest = composeDigest(digestCandidates(db, s.session_id, clock, DEFAULT_LEADER_TIMING.age_ms))!;
    expect(digest.shown[0]!.id).toBe(acted);
  });

  test("several actions inside one wait go in one push, at most four, oldest first", () => {
    const s = holder();
    const ids = [1, 2, 3, 4, 5].map((n) => open(n % 2 ? "user_acted" : "landed", `item ${n}`, { at: clock + n }));
    const batch = followUpBatch(db, s.session_id, 0)!;
    expect(batch.items.map((i) => i.id)).toEqual(ids.slice(0, 4));
    expect(batch.more).toBe(1);
    const line = followUpWakeLine(batch.items);
    expect(line).toBe(`Flowryn follow-up [${ids.slice(0, 4).join(",")}]: the user acted outside this session (2); 2 merges landed. Details: flowryn fleet`);
    expect(isWakePrompt(line) && isFollowUpWake(line)).toBe(true);
  });

  test("a review-page pass request reads as one in the wake line, never as a landed merge", () => {
    expect(followUpWakeLine([{ id: "i7", kind: "pass_requested" }])).toBe("Flowryn follow-up [i7]: a review pass was requested. Details: flowryn fleet");
    expect(followUpWakeLine([{ id: "i7", kind: "pass_requested" }, { id: "i8", kind: "landed" }, { id: "i9", kind: "pass_requested" }])).toBe(
      "Flowryn follow-up [i7,i8,i9]: a merge landed; 2 review passes were requested. Details: flowryn fleet",
    );
  });

  test("a lone held auto-merge names itself in the wake line", () => {
    expect(followUpWakeLine([{ id: "i42", kind: "auto_merge_held" }])).toBe("Flowryn follow-up [i42]: an auto-merge is held. Details: flowryn fleet");
    expect(followUpWakeLine([{ id: "i42", kind: "auto_merge_held" }, { id: "i43", kind: "auto_merge_held" }])).toBe(
      "Flowryn follow-up [i42,i43]: 2 auto-merges are held. Details: flowryn fleet",
    );
  });

  test("a P0 goes first; the retired hourly cap limits nothing, and an item is pushed once", () => {
    const s = holder();
    const acted = open("user_acted", "acted");
    const p0 = open("failure_needs_you", "broken");
    expect(leaderPush(pushCtx(), s, clock).push).toMatchObject({ kind: "p0", items: [{ id: p0 }] });
    tx(db, () => carry(db, { itemId: p0, session: s.session_id, turn: s.turn_no + 1, path: "waiter", now: clock }));
    const oldCap = { ...pushCtx(), attention: inertAttention({ notify: () => ({ ...inertAttention().notify(), max_triggered_turns_per_hour: 1 }) }) };
    expect(leaderPush(oldCap, s, clock).push).toMatchObject({ kind: "follow_up", items: [{ id: acted }] });
    tx(db, () => carry(db, { itemId: acted, session: s.session_id, turn: s.turn_no + 2, path: "waiter", now: clock }));
    expect(leaderPush(oldCap, s, clock).push).toBeNull();
  });

  test("assumption: only the user's own actions open one; the leader's never do", () => {
    const leader = tx(db, () => openUserActed(db, "leader", { action: "merge_approved", taskId: "t1", runId: null, line: "x", now: clock }));
    expect(leader).toBeNull();
    const first = tx(db, () => openUserActed(db, "human", { action: "merge_approved", taskId: "t1", runId: null, line: "approved", now: clock }));
    const second = tx(db, () => openUserActed(db, "human", { action: "declined", taskId: "t1", runId: null, line: "declined", now: clock }));
    const stillOpen = db.query("SELECT id FROM items WHERE kind = 'user_acted' AND state = 'open'").all() as { id: string }[];
    expect(stillOpen.map((r) => r.id)).toEqual([second!]);
    expect(first).not.toBe(second);
  });

  test("assumption: a landing the leader's own merge proved opens nothing; any other proof, the daemon's included, opens one landed item", () => {
    seedRun(h, "t-r1", "r1");
    seedRun(h, "t-r2", "r2");
    seedRun(h, "t-r3", "r3");
    tx(db, () => db.query("UPDATE runs SET state = 'merging'").run());
    tx(db, () => landRun(db, getRunWithPolicy(db, "r1")!, { mergeSha: "a".repeat(40), how: "merge", by: "leader" }, clock));
    tx(db, () => landRun(db, getRunWithPolicy(db, "r2")!, { mergeSha: "b".repeat(40), how: "merged_elsewhere", by: "other" }, clock));
    // The landing queue or a yolo auto-merge: no leader turn saw it, so it wakes the leader (docs/notes/2026-12-02-the-leader-wakes-xn.md).
    tx(db, () => landRun(db, getRunWithPolicy(db, "r3")!, { mergeSha: "c".repeat(40), how: "merge", by: "auto" }, clock));
    const landed = db.query("SELECT run_id, line FROM items WHERE kind = 'landed' ORDER BY rowid").all() as { run_id: string; line: string }[];
    expect(landed.map((r) => r.run_id)).toEqual(["r2", "r3"]);
    expect(landed[0]!.line).toContain("at bbbbbbbb");
  });
});

function policy(taskId: string, yolo: 0 | 1): string {
  tx(db, () => {
    db.query("INSERT OR IGNORE INTO projects (id, repo_url, path, default_branch, delivery_mode) VALUES ('web', 'https://example.test/web.git', '/tmp/web', 'main', 'no-mistakes')").run();
    db.query("INSERT INTO task_policy (task_id, project_id, kind, delivery_mode, yolo, workflow, created_at) VALUES (?1, 'web', 'ship', 'no-mistakes', ?2, 'fix', 0)").run(taskId, yolo);
  });
  return taskId;
}

describe("ready work wakes the idle leader (docs/notes/2026-10-22-wake-the-idle-us.md)", () => {
  test("a yolo task's pr_ready wakes an idle leader with the user inactive, as a follow-up, once", () => {
    const s = holder();
    const id = open("pr_ready", "PR ready: web (t-yolo) #12", { task: policy("t-yolo", 1) });
    const { push } = leaderPush(pushCtx(), s, clock);
    expect(push).toMatchObject({ kind: "follow_up", mode: "waiter", items: [{ id }] });
    expect(followUpWakeLine(push!.items)).toBe(`Flowryn follow-up [${id}]: a PR is ready. Details: flowryn fleet`);
    tx(db, () => carry(db, { itemId: id, session: s.session_id, turn: s.turn_no + 1, path: "waiter", now: clock }));
    expect(leaderPush(pushCtx(), s, clock).push).toBeNull();
  });

  test("a pr_ready that waits on the user (not yolo, or no policy) wakes the leader too: putting it to the user is its move", () => {
    const s = holder();
    const manual = open("pr_ready", "PR ready: web (t-manual)", { task: policy("t-manual", 0), at: clock - 120_000 });
    const bare = open("pr_ready", "PR ready: no policy");
    expect(leaderPush(pushCtx(), s, clock).push).toMatchObject({ kind: "follow_up", items: [{ id: manual }, { id: bare }] });
  });

  test("the runaway guard: past [leader] wake_ceiling_per_hour started turns in the hour, nothing starts a turn and the hit is reported", () => {
    const s = holder();
    const first = open("pr_ready", "PR ready: one", { task: policy("t-one", 1) });
    tx(db, () => carry(db, { itemId: first, session: s.session_id, turn: s.turn_no + 1, path: "waiter", now: clock }));
    open("pr_ready", "PR ready: two", { task: policy("t-two", 1) });
    const ceiling = { ...pushCtx(), attention: inertAttention({ timing: () => ({ ...DEFAULT_LEADER_TIMING, wake_ceiling_per_hour: 1 }) }) };
    expect(leaderPush(ceiling, s, clock)).toEqual({ push: null, dueAt: null, ceiling: { started: 1, limit: 1 } });
    expect(leaderPush(pushCtx(), s, clock).push).toMatchObject({ kind: "follow_up" });
  });

  test("assumption: a worker's non-blocking question already wakes an inactive idle leader, on the question budget, so it is not a follow-up", () => {
    const s = holder();
    const id = open("worker_question", "web asks: which color?", { at: clock - DEFAULT_LEADER_TIMING.question_batch_ms });
    expect(followUpBatch(db, s.session_id, 0)).toBeNull();
    expect(leaderPush(pushCtx(), s, clock).push).toMatchObject({ kind: "questions", mode: "waiter", items: [{ id }] });
  });

  test("a yolo pr_ready tops its lane in the digest, after nothing the user did", () => {
    const s = holder({ user_inactive_since: null });
    open("gate_ready", "a gate waits", { at: clock - 60_000 });
    const ready = open("pr_ready", "PR ready: yolo", { task: policy("t-top", 1), at: clock });
    const digest = composeDigest(digestCandidates(db, s.session_id, clock, DEFAULT_LEADER_TIMING.age_ms))!;
    expect(digest.shown[0]!.id).toBe(ready);
  });

  test("the wake line of a full batch of every follow-up kind stays within one P0 line", () => {
    const line = followUpWakeLine([
      { id: "i99991", kind: "user_acted" },
      { id: "i99992", kind: "landed" },
      { id: "i99993", kind: "pass_requested" },
      { id: "i99994", kind: "pr_ready" },
    ]);
    expect(line.length).toBeLessThanOrEqual(P0_LINE_MAX);
    expect(line).toContain("a PR is ready");
  });
});

describe("the rewake line and Claude's composer", () => {
  test("the typed line is fixed: daemon-made ids only, a wake prompt, within the P0 line limit", () => {
    const line = rewakeLine(["i12", "i14"]);
    expect(line).toBe("Flowryn wake [i12,i14]: the leader's waiter had stopped; items wait. Details: flowryn fleet");
    expect(isWakePrompt(line)).toBe(true);
    const long = rewakeLine(Array.from({ length: 60 }, (_, n) => `i${1000 + n}`));
    expect(long.length).toBeLessThanOrEqual(P0_LINE_MAX);
    expect(long).toEndWith("Details: flowryn fleet");
  });

  const RULE = "─".repeat(60);
  test("assumption: an empty composer between two rules reads as empty", () => {
    expect(composerText(["● Done.", "", RULE, "> ", RULE, "  ? for shortcuts"].join("\n"))).toBe("");
    expect(composerText(["● Done.", "", RULE, ">", RULE, "  ⏵⏵ accept edits on"].join("\n"))).toBe("");
    expect(composerText(["╭" + RULE + "╮", "│ >                     │", "╰" + RULE + "╯"].join("\n"))).toBe("");
  });

  test("assumption: a draft, one line or several, reads as not empty", () => {
    expect(composerText([RULE, "> half a thought", RULE].join("\n"))).toBe("half a thought");
    expect(composerText([RULE, "> ", "  second line", RULE].join("\n"))).toBe("second line");
    expect(composerText(["╭" + RULE + "╮", "│ > draft text          │", "╰" + RULE + "╯"].join("\n"))).toBe("draft text");
  });

  // Claude Code 2.1.302's own bytes, read live through Herdr with --ansi (docs/notes/2026-10-17-leader-wakes-reliably-vn.md).
  const LIVE_RULE = `\u001b[0m\u001b[38;5;7m${"─".repeat(54)}\u001b[0m\r`;
  const LIVE_FOOTER = "  \u001b[0m\u001b[38;5;11m⏵⏵ auto mode on\u001b[0m\u001b[2m\u001b[38;5;7m (shift+tab to cycle)\u001b[0m";
  test("assumption (checked live): the empty composer's dim placeholder reads as empty; a typed draft does not", () => {
    const fresh = ["", LIVE_RULE, '❯ \u001b[0m\u001b[2mTry "edit items.ts to..."\u001b[0m\r', LIVE_RULE, LIVE_FOOTER].join("\n");
    expect(composerText(fresh)).toBe("");
    const afterTurn = ["", LIVE_RULE, "❯ \r", LIVE_RULE, LIVE_FOOTER].join("\n");
    expect(composerText(afterTurn)).toBe("");
    const draft = ["", LIVE_RULE, "❯ half a draft\r", LIVE_RULE, LIVE_FOOTER].join("\n");
    expect(composerText(draft)).toBe("half a draft");
  });

  test("dim text is dropped until reset; bold-off (22) ends it too; other escapes are removed", () => {
    expect(typedText("a\u001b[2mdim\u001b[22mb")).toBe("ab");
    expect(typedText("\u001b[0;2mdim\u001b[0mplain")).toBe("plain");
    expect(typedText("\u001b]0;title\u0007x\u001b[1Ay")).toBe("xy");
  });

  test("assumption: quoted '>' text in the transcript is not taken for the composer; no composer reads null", () => {
    expect(composerText(["> a quote in the answer", "more text", "● Done."].join("\n"))).toBeNull();
    expect(composerText("")).toBeNull();
    expect(composerText([RULE, "> a quote", "no closing rule"].join("\n"))).toBeNull();
  });
});

const EMPTY_SCREEN = ["● Done.", "─".repeat(40), "> ", "─".repeat(40), "  ? for shortcuts"].join("\n");

class StubRuntime implements RewakeRuntime {
  status: string | null = "idle";
  /** Statuses for the reads after the first, in order (the re-read right before the keys). */
  later: (string | null)[] = [];
  screen: string | null = EMPTY_SCREEN;
  /** Screens for the reads after the first, in order (the re-read right before the keys). */
  laterScreens: (string | null)[] = [];
  private screens = 0;
  pids: number[] = [PID];
  gone = false;
  /** herdr-core's shape: no shell, and only the foreground group's leader named (here `flowryn lead`, the harness's parent). */
  hc = false;
  typed: { pane: string; line: string }[] = [];
  typedOpts: ({ ifIdle?: boolean } | undefined)[] = [];
  /** What the host throws on the keys, if anything. */
  sendError: Error | null = null;
  private reads = 0;
  async processes(paneId: string): Promise<PaneProcesses | null> {
    if (this.gone) return null;
    if (this.hc) return { paneId, shellPid: null, foregroundGroup: LAUNCHER, processes: [{ pid: LAUNCHER, name: "bun", argv0: "flowryn", argv: ["flowryn", "lead"], cwd: "/x" }] };
    return { paneId, shellPid: 1, foregroundGroup: this.pids[0] ?? null, processes: this.pids.map((pid) => ({ pid, name: "claude", argv0: "claude", argv: [], cwd: "/x" })) };
  }
  async agentStatus(): Promise<string | null> {
    this.reads += 1;
    return this.reads > 1 && this.later.length > 0 ? this.later.shift()! : this.status;
  }
  async readPane(): Promise<string | null> {
    this.screens += 1;
    return this.screens > 1 && this.laterScreens.length > 0 ? this.laterScreens.shift()! : this.screen;
  }
  async typeLine(pane: string, line: string, opts?: { ifIdle?: boolean }): Promise<void> {
    if (this.sendError) throw this.sendError;
    this.typed.push({ pane, line });
    this.typedOpts.push(opts);
  }
}

function rewaker(
  runtime: RewakeRuntime | null,
  opts: { startedAt?: number; attention?: ReturnType<typeof inertAttention>; processTable?: ProcessTable; asked?: LeaderSessionRow[] } = {},
): LeaderRewake {
  const attention = opts.attention ?? inertAttention({ timing: () => ({ ...DEFAULT_LEADER_TIMING, waiter_grace_ms: GRACE }) });
  return new LeaderRewake({
    db,
    attention,
    config: () => parseConfig("", h.home),
    runtime: (session) => {
      opts.asked?.push(session);
      return runtime;
    },
    processTable: opts.processTable,
    now: () => clock,
    log: () => {},
    startedAt: opts.startedAt ?? clock - 60_000,
  });
}

async function ticks(r: LeaderRewake, n: number): Promise<void> {
  for (let i = 0; i < n; i++) await r.tick();
}

describe("rewake: a leader whose waiter is gone", () => {
  test("cause 2: no waiter and a due wake: after the grace and two ticks, the fixed line is typed once", async () => {
    const s = holder();
    const id = open("user_acted", "The user approved merging t1");
    const runtime = new StubRuntime();
    const r = rewaker(runtime);
    await r.tick();
    expect(runtime.typed).toEqual([]);
    await r.tick();
    expect(runtime.typed).toEqual([{ pane: "p1", line: rewakeLine([id]) }]);
    // No answer yet: no more keys, and the status says why.
    await ticks(r, 5);
    clock += GRACE * 5;
    await ticks(r, 3);
    expect(runtime.typed).toHaveLength(1);
    expect(wakeBlockedLine(db, s.session_id, clock)).toContain("got no answer");
    const events = db.query("SELECT kind FROM events WHERE kind LIKE 'leader.rewake%' ORDER BY seq").all() as { kind: string }[];
    expect(events.map((e) => e.kind)).toEqual(["leader.rewake_typed", "leader.rewake_blocked"]);
  });

  test("an answered rewake allows the next one only after the grace window", async () => {
    holder();
    open("failure_needs_you", "broken");
    const runtime = new StubRuntime();
    const r = rewaker(runtime);
    await ticks(r, 2);
    expect(runtime.typed).toHaveLength(1);
    // The leader answered (any hook event), the P0 stays unshown, and the waiter is still gone.
    tx(db, () => db.query("UPDATE leader_sessions SET last_event_at = ?1").run(clock + 1));
    clock += 10;
    await ticks(r, 3);
    expect(runtime.typed).toHaveLength(1);
    clock += GRACE;
    await ticks(r, 2);
    expect(runtime.typed).toHaveLength(2);
  });

  test("rewakes count against the runaway guard, and its hit opens one leader_wake_runaway P0", async () => {
    const s = holder();
    open("failure_needs_you", "broken");
    const runtime = new StubRuntime();
    const attention = inertAttention({ timing: () => ({ ...DEFAULT_LEADER_TIMING, waiter_grace_ms: GRACE, wake_ceiling_per_hour: 1 }) });
    const r = rewaker(runtime, { attention });
    await ticks(r, 2);
    tx(db, () => db.query("UPDATE leader_sessions SET last_event_at = ?1").run(clock + 1));
    clock += GRACE * 2;
    await ticks(r, 4);
    expect(runtime.typed).toHaveLength(1);
    const runaway = db.query("SELECT line FROM items WHERE kind = 'leader_wake_runaway' AND state = 'open'").all() as { line: string }[];
    expect(runaway).toHaveLength(1);
    expect(runaway[0]!.line).toContain(`Leader session ${s.session_id} was woken 1 times in the last hour`);
    await ticks(r, 4);
    expect((db.query("SELECT COUNT(*) AS n FROM items WHERE kind = 'leader_wake_runaway'").get() as { n: number }).n).toBe(1);
  });

  test("rewakes for worker questions are not capped by the retired [notify] max_question_wakes_per_hour, only by the ceiling", async () => {
    holder();
    const runtime = new StubRuntime();
    const attention = inertAttention({
      timing: () => ({ ...DEFAULT_LEADER_TIMING, waiter_grace_ms: GRACE, question_batch_ms: 1, wake_ceiling_per_hour: 3 }),
      notify: () => ({ ...inertAttention().notify(), max_question_wakes_per_hour: 2, max_triggered_turns_per_hour: 10 }),
    });
    const r = rewaker(runtime, { attention });
    for (let n = 1; n <= 4; n++) {
      // A new question arrives; the leader answered the last rewake (a hook event) and settled the old questions.
      open("worker_question", `question ${n}`, { at: clock - 10 });
      await ticks(r, 3);
      tx(db, () => {
        db.query("UPDATE leader_sessions SET last_event_at = ?1").run(clock + 1);
        db.query("UPDATE items SET state = 'resolved' WHERE kind = 'worker_question'").run();
      });
      clock += GRACE * 2;
    }
    expect(runtime.typed).toHaveLength(3);
    const budgets = db.query("SELECT payload FROM events WHERE kind = 'leader.rewake_typed'").all() as { payload: string }[];
    expect(budgets.map((b) => (JSON.parse(b.payload) as { budget: string }).budget)).toEqual(["questions", "questions", "questions"]);
    // The ceiling counts every kind: a P0 now waits for the hour to drain.
    open("failure_needs_you", "broken");
    await ticks(r, 3);
    expect(runtime.typed).toHaveLength(3);
  });

  test("restart: the grace counts from daemon start, so a reconnecting waiter takes the push and no keys are typed", async () => {
    const s = holder();
    open("user_acted", "acted");
    const runtime = new StubRuntime();
    const attention = inertAttention({ timing: () => ({ ...DEFAULT_LEADER_TIMING, waiter_grace_ms: GRACE }) });
    const r = rewaker(runtime, { startedAt: clock, attention });
    await ticks(r, 3);
    expect(runtime.typed).toEqual([]);
    // The waiter reconnects within the grace.
    attention.bus.register(s.session_id, "w1");
    void attention.bus.wait(s.session_id, "w1", 60_000);
    clock += GRACE * 2;
    await ticks(r, 3);
    expect(runtime.typed).toEqual([]);
    attention.bus.close();
  });

  test("no wake due: no keys, whatever the waiter", async () => {
    holder();
    const runtime = new StubRuntime();
    await ticks(rewaker(runtime), 3);
    expect(runtime.typed).toEqual([]);
  });

  test("the user active: nothing is due, so no keys", async () => {
    holder({ user_inactive_since: null });
    open("user_acted", "acted");
    const runtime = new StubRuntime();
    await ticks(rewaker(runtime), 3);
    expect(runtime.typed).toEqual([]);
  });

  const refusals: [string, (rt: StubRuntime) => void, string][] = [
    ["Herdr reads blocked (a dialog)", (rt) => (rt.status = "blocked"), "Herdr reads the leader blocked"],
    ["Herdr reads working", (rt) => (rt.status = "working"), "Herdr reads the leader working"],
    ["Herdr reads unknown", (rt) => (rt.status = null), "Herdr reads the leader unknown"],
    ["Herdr turns busy right before the keys", (rt) => (rt.later = ["working"]), "Herdr reads the leader working"],
    ["a draft typed between the composer read and the keys", (rt) => (rt.laterScreens = [EMPTY_SCREEN.replace("> ", "> just typed")]), "a draft is in the leader's composer"],
    ["a draft in the composer", (rt) => (rt.screen = EMPTY_SCREEN.replace("> ", "> half typed")), "a draft is in the leader's composer"],
    ["no composer on the screen", (rt) => (rt.screen = "just output"), "cannot read the leader's composer"],
    ["a dialog question on the screen", (rt) => (rt.screen = `Do you want to proceed?\n${EMPTY_SCREEN}`), "a dialog is open"],
    ["the pane runs another process", (rt) => (rt.pids = [999]), "does not run this leader's process"],
    ["the pane is gone", (rt) => (rt.gone = true), "pane is gone"],
  ];
  for (const [name, arrange, reason] of refusals) {
    test(`refused: ${name}`, async () => {
      const s = holder();
      open("user_acted", "acted");
      const runtime = new StubRuntime();
      arrange(runtime);
      // The second tick is the first that may type: it reads Herdr and refuses.
      await ticks(rewaker(runtime), 2);
      expect(runtime.typed).toEqual([]);
      expect(rewakeState(db, s.session_id).reason).toContain(reason);
    });
  }

  test("refused before any Herdr read: no pane, Pi, no process, no Herdr; a live waiter means nothing is wrong", async () => {
    const cases: [Partial<LeaderSessionRow>, "claude" | "pi", boolean, string | null][] = [
      [{ pane_id: null }, "claude", true, "the leader runs outside Herdr and herdr-core"],
      [{}, "pi", true, "the Pi leader's extension is not polling"],
      [{ proc_pid: null }, "claude", true, "the leader's process is not known"],
      [{}, "claude", false, "Herdr is not reachable"],
      [{ pane_id: "hc:t4" }, "claude", false, "herdr-core is not reachable"],
    ];
    for (const [fields, harness, reachable, reason] of cases) {
      const s = holder(fields, harness);
      expect(rewakeBlocker({ session: s, reachable, lastTyped: null, now: clock })).toContain(reason!);
    }
    const s = holder();
    open("user_acted", "acted");
    const attention = inertAttention({ timing: () => ({ ...DEFAULT_LEADER_TIMING, waiter_grace_ms: GRACE }) });
    attention.bus.register(s.session_id, "w1");
    void attention.bus.wait(s.session_id, "w1", 60_000);
    const runtime = new StubRuntime();
    await ticks(rewaker(runtime, { attention }), 3);
    expect(runtime.typed).toEqual([]);
    attention.bus.close();
  });

  test("a leader outside Herdr: status, fleet and the briefing say plainly that it cannot be woken; one event per reason change", async () => {
    const s = holder({ pane_id: null });
    open("user_acted", "acted");
    const r = rewaker(new StubRuntime());
    await ticks(r, 4);
    expect(wakeBlockedLine(db, s.session_id, clock)).toMatch(/^Leader wake: not possible since \d\d:\d\d: the leader runs outside Herdr and herdr-core; type to it\.$/);
    const blocked = db.query("SELECT COUNT(*) AS n FROM events WHERE kind = 'leader.rewake_blocked'").get() as { n: number };
    expect(blocked.n).toBe(1);
    // The wake is no longer due (the item was dismissed): the line goes away.
    tx(db, () => db.query("UPDATE items SET state = 'resolved'").run());
    await r.tick();
    expect(wakeBlockedLine(db, s.session_id, clock)).toBeNull();
  });

  test("[leader] waiter_grace_ms is a setting, default 30 s", () => {
    expect(DEFAULT_LEADER_TIMING.waiter_grace_ms).toBe(30_000);
    expect(leaderTiming(parseConfig("[leader]\nwaiter_grace_ms = 5000\n", h.home)).waiter_grace_ms).toBe(5_000);
  });
});

/**
 * The routine wakes (docs/notes/2026-12-02-the-leader-wakes-xn.md): every
 * event the leader's loop polled for opens an item that wakes it, events
 * within about a minute share one wake, and a quiet fleet never wakes it, so
 * the loop's own timer ([leader] wake_seconds) need not poll for them.
 */
describe("routine wakes: what the loop polled for wakes the leader instead", () => {
  const EVENTS = [
    ["a branch ready to merge", "pr_ready"],
    ["a landing", "landed"],
    ["a landing's push held", "landing_push_held"],
    ["a CI result on main", "main_ci"],
    ["a gate or design review opening", "gate_ready"],
    ["a worker question", "worker_question"],
    ["an item for the leader", "worker_report"],
    ["a plan phase starting", "phase_started"],
  ] as const;

  for (const [event, kind] of EVENTS) {
    test(`${event} (${kind}) drives exactly one rewake`, async () => {
      holder();
      const id = open(kind, event, { at: clock });
      const runtime = new StubRuntime();
      const r = rewaker(runtime);
      // Inside its batch window nothing is typed: more may come.
      await ticks(r, 3);
      expect(runtime.typed).toEqual([]);
      clock += DEFAULT_LEADER_TIMING.action_batch_ms;
      await ticks(r, 2);
      expect(runtime.typed).toEqual([{ pane: "p1", line: rewakeLine([id]) }]);
      clock += GRACE * 10;
      await ticks(r, 5);
      expect(runtime.typed).toHaveLength(1);
    });
  }

  test("assumption: events within about a minute, questions and action items alike, coalesce into one rewake", async () => {
    const s = holder();
    const runtime = new StubRuntime();
    const r = rewaker(runtime);
    const start = clock;
    const ids: Record<string, string> = {};
    for (const [event, kind] of EVENTS) {
      ids[kind] = open(kind, event, { at: clock });
      await ticks(r, 2);
      clock += 8_000;
    }
    // The question came due 30 s after it opened, at start + 70 s; the first action item at start + 60 s.
    expect(clock).toBe(start + 64_000);
    await ticks(r, 2);
    expect(runtime.typed).toHaveLength(1);
    const pushed = leaderPush(pushCtx(), getSession(db, s.session_id)!, clock).push!;
    // One push: the question first, then the oldest action items; the rest ride the woken turn.
    expect(pushed.items[0]!.id).toBe(ids.worker_question!);
    expect(pushed.items.map((i) => i.id).slice(1)).toEqual([ids.pr_ready!, ids.landed!, ids.landing_push_held!, ids.main_ci!]);
    expect(pushed.more).toBe(3);
    expect(runtime.typed[0]!.line).toBe(rewakeLine(pushed.items.map((i) => i.id)));
    clock += GRACE * 10;
    await ticks(r, 5);
    expect(runtime.typed).toHaveLength(1);
  });

  test("the waiter path: a due question batch takes the action items along, so one wake carries both", () => {
    const s = holder();
    const action = open("landed", "Landed: t1", { at: clock - 10_000 });
    const question = open("worker_question", "t2 asks", { at: clock - DEFAULT_LEADER_TIMING.question_batch_ms });
    const { push, dueAt } = leaderPush(pushCtx(), s, clock);
    expect(push).toMatchObject({ kind: "follow_up", mode: "waiter", more: 0 });
    expect(push!.items.map((i) => i.id)).toEqual([question, action]);
    expect(dueAt).toBeNull();
    expect(followUpWakeLine(push!.items)).toBe(`Flowryn follow-up [${question},${action}]: a merge landed; a question for the user. Details: flowryn fleet`);
    // Before either batch is due, nothing goes, and the waiter is told when.
    const fresh = holder();
    tx(db, () => db.query("UPDATE items SET state = 'resolved'").run());
    open("main_ci", "CI on web main", { at: clock });
    expect(leaderPush(pushCtx(), fresh, clock)).toEqual({ push: null, dueAt: clock + DEFAULT_LEADER_TIMING.action_batch_ms, ceiling: null });
  });

  test("the wake line names CI results and phase starts, and stays within one P0 line for a full coalesced batch", () => {
    expect(followUpWakeLine([{ id: "i1", kind: "main_ci" }, { id: "i2", kind: "phase_started" }])).toBe("Flowryn follow-up [i1,i2]: a CI result on main; a plan phase started. Details: flowryn fleet");
    const kinds = ["user_acted", "landed", "pass_requested", "pr_ready", "auto_merge_held", "main_ci", "phase_started", "worker_question_blocking"] as const;
    const line = followUpWakeLine(kinds.map((kind, n) => ({ id: `i${1000 + n}`, kind })));
    expect(line.length).toBeLessThanOrEqual(P0_LINE_MAX);
    expect(isFollowUpWake(line)).toBe(true);
  });

  test("the runaway ceiling still holds: past [leader] wake_ceiling_per_hour, a routine event types nothing and opens the runaway P0", async () => {
    holder();
    const attention = inertAttention({ timing: () => ({ ...DEFAULT_LEADER_TIMING, waiter_grace_ms: GRACE, wake_ceiling_per_hour: 1 }) });
    const runtime = new StubRuntime();
    const r = rewaker(runtime, { attention });
    open("landed", "Landed: t1");
    await ticks(r, 2);
    expect(runtime.typed).toHaveLength(1);
    // The leader answered; then CI on main and a phase start arrive within the hour.
    tx(db, () => db.query("UPDATE leader_sessions SET last_event_at = ?1").run(clock + 1));
    tx(db, () => db.query("UPDATE items SET state = 'resolved'").run());
    open("main_ci", "CI on web main: red");
    open("phase_started", "Phase 2 started");
    clock += GRACE * 2;
    await ticks(r, 4);
    expect(runtime.typed).toHaveLength(1);
    expect(db.query("SELECT COUNT(*) AS n FROM items WHERE kind = 'leader_wake_runaway' AND state = 'open'").get()).toEqual({ n: 1 });
  });

  test("a quiet fleet never wakes the leader: three hours of ticks type nothing, so only the loop's heartbeat wakes it", async () => {
    const s = holder();
    // Informational items only: nothing for the leader to act on.
    for (const kind of ["progress", "auto_resumed", "yolo_merged", "steer_acked"] as const) open(kind, kind, { at: clock - 3_600_000 });
    const runtime = new StubRuntime();
    const r = rewaker(runtime);
    const end = clock + 3 * 3_600_000;
    for (; clock < end; clock += 60_000) {
      await r.tick();
      expect(leaderPush(pushCtx(), getSession(db, s.session_id)!, clock)).toEqual({ push: null, dueAt: null, ceiling: null });
    }
    expect(runtime.typed).toEqual([]);
    expect(db.query("SELECT COUNT(*) AS n FROM events WHERE kind LIKE 'leader.rewake%'").get()).toEqual({ n: 0 });
  });
});

/** `flowryn lead` (LAUNCHER) under the terminal, the leader harness (PID) its child in its process group. */
async function table(): ReturnType<ProcessTable> {
  return [
    { pid: 1, ppid: 0, pgid: 1, command: "launchd" },
    { pid: LAUNCHER, ppid: 1, pgid: LAUNCHER, command: "flowryn lead" },
    { pid: PID, ppid: LAUNCHER, pgid: LAUNCHER, command: "claude" },
    { pid: 5000, ppid: 1, pgid: 5000, command: "other" },
  ];
}

describe("rewake: a leader in a herdr-core terminal (docs/notes/2026-12-14-leader-on-hc-sn.md)", () => {
  /** hc reads no escape codes: the empty composer as plain text. */
  const PLAIN_EMPTY = ["● Done.", "─".repeat(40), "> ", "─".repeat(40), "  ? for shortcuts"].join("\n");

  function hcRuntime(): StubRuntime {
    const runtime = new StubRuntime();
    runtime.hc = true;
    runtime.screen = PLAIN_EMPTY;
    return runtime;
  }

  test("the wake line goes to the terminal's address, with the core's idle guard, on that session's host", async () => {
    const s = holder({ pane_id: "hc:t7" });
    const id = open("user_acted", "The user approved merging t1");
    const runtime = hcRuntime();
    const asked: LeaderSessionRow[] = [];
    await ticks(rewaker(runtime, { processTable: table, asked }), 2);
    expect(runtime.typed).toEqual([{ pane: "t7", line: rewakeLine([id]) }]);
    expect(runtime.typedOpts).toEqual([{ ifIdle: true }]);
    expect(asked.every((a) => a.session_id === s.session_id && a.pane_id === "hc:t7")).toBe(true);
  });

  test("a done leader is typed without the guard (hc's guard takes idle only)", async () => {
    holder({ pane_id: "hc:t7" });
    open("user_acted", "acted");
    const runtime = hcRuntime();
    runtime.status = "done";
    await ticks(rewaker(runtime, { processTable: table }), 2);
    expect(runtime.typedOpts).toEqual([{ ifIdle: false }]);
  });

  const refusals: [string, (rt: StubRuntime) => void, string, ProcessTable?][] = [
    ["any composer text: hc cannot tell the dim placeholder from a draft", (rt) => (rt.screen = PLAIN_EMPTY.replace("> ", '> Try "fix lint errors"')), "herdr-core cannot tell a placeholder from a draft"],
    ["herdr-core reads working", (rt) => (rt.status = "working"), "herdr-core reads the leader working"],
    ["the terminal is gone", (rt) => (rt.gone = true), "the leader's herdr-core pane is gone"],
    ["the leader turned busy as the keys went in (status_mismatch)", (rt) => (rt.sendError = new TerminalError("status_mismatch", "status_mismatch")), "herdr-core refused the keys"],
    ["the leader's process is not under the terminal's foreground", () => {}, "does not run this leader's process", async () => [{ pid: PID, ppid: 5000, pgid: 5000, command: "claude" }]],
    [
      "ps cannot read the process table",
      () => {},
      "cannot read the process table",
      async () => {
        throw new PsUnavailable("ps timed out");
      },
    ],
  ];
  for (const [name, arrange, reason, processTable] of refusals) {
    test(`refused: ${name}`, async () => {
      const s = holder({ pane_id: "hc:t7" });
      open("user_acted", "acted");
      const runtime = hcRuntime();
      arrange(runtime);
      await ticks(rewaker(runtime, { processTable: processTable ?? table }), 2);
      expect(runtime.typed).toEqual([]);
      expect(rewakeState(db, s.session_id).reason).toContain(reason);
    });
  }

  test("a send failure other than a refusal is not read as a refusal: it is thrown (and logged by the tick)", async () => {
    const s = holder({ pane_id: "hc:t7" });
    open("user_acted", "acted");
    const runtime = hcRuntime();
    runtime.sendError = new TerminalError("timeout", "hc terminal.send did not answer");
    await ticks(rewaker(runtime, { processTable: table }), 2);
    expect(runtime.typed).toEqual([]);
    expect(rewakeState(db, s.session_id).typed).toEqual([]);
  });

  test("runsLeader: Herdr's list, hc's foreground group; never a sibling or a suspended job under a shell in front; ps failing throws", async () => {
    const herdr: PaneProcesses = { paneId: "p1", shellPid: 1, foregroundGroup: PID, processes: [{ pid: PID, name: "claude", argv0: "claude", argv: [], cwd: "/" }] };
    expect(await runsLeader(herdr, PID, table)).toBe(true);
    expect(await runsLeader({ ...herdr, processes: [] }, PID, table)).toBe(false);
    const hc: PaneProcesses = { paneId: "t7", shellPid: null, foregroundGroup: LAUNCHER, processes: [{ pid: LAUNCHER, name: "bun", argv0: "flowryn", argv: [], cwd: "/" }] };
    expect(await runsLeader(hc, LAUNCHER, table)).toBe(true);
    expect(await runsLeader(hc, PID, table)).toBe(true);
    expect(await runsLeader(hc, 5000, table)).toBe(false);
    expect(await runsLeader({ ...hc, foregroundGroup: null }, PID, table)).toBe(false);
    // Herdr.app's login shell (SHELL) ran `flowryn lead` as a job, then the user pressed Ctrl-Z: the shell is in front again.
    const SHELL = 6000;
    const suspended: ProcessTable = async () => [
      { pid: SHELL, ppid: 1, pgid: SHELL, command: "-zsh" },
      { pid: LAUNCHER, ppid: SHELL, pgid: LAUNCHER, command: "flowryn lead" },
      { pid: PID, ppid: LAUNCHER, pgid: LAUNCHER, command: "claude" },
    ];
    const shellInFront: PaneProcesses = { ...hc, foregroundGroup: SHELL, processes: [{ pid: SHELL, name: "zsh", argv0: "-zsh", argv: [], cwd: "/" }] };
    expect(await runsLeader(shellInFront, PID, suspended)).toBe(false);
    expect(await runsLeader({ ...hc, foregroundGroup: LAUNCHER }, PID, suspended)).toBe(true);
    await expect(runsLeader(hc, PID, async () => Promise.reject(new PsUnavailable("no ps")))).rejects.toBeInstanceOf(PsUnavailable);
  });
});
