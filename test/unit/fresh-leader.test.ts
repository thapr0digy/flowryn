import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { inertAttention } from "../../src/attention/services.ts";
import { parseConfig } from "../../src/config/config.ts";
import { tx, type Db } from "../../src/db/db.ts";
import {
  contextTokens,
  FRESH_ASK_AGAIN_MS,
  FRESH_CLEAR_TIMEOUT_MS,
  FRESH_LOOP_TIMEOUT_MS,
  freshDue,
  freshState,
  LEADER_CONTEXT_CEILING,
  LEADER_CONVERSATION_MAX_MS,
  LeaderFresh,
  noteConversationStart,
  noteReady,
  runningLoop,
  type FreshState,
} from "../../src/leader/fresh.ts";
import type { RewakeRuntime } from "../../src/leader/rewake.ts";
import { claim, closeSession, getSession, openSession, type LeaderSessionRow } from "../../src/lease/lease.ts";
import { markLost, createSteer, markRung, markSeen, unackedSteers } from "../../src/lifecycle/steers.ts";
import { getRunWithPolicy } from "../../src/lifecycle/runs.ts";
import { DEFAULT_TIMING } from "../../src/config/workers.ts";
import type { PaneProcesses } from "../../src/runtime/herdr/runtime.ts";
import { makeHome, seedRun, type TestHome } from "../helpers/harness.ts";

const PID = 5151;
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

function transcript(lines: unknown[]): string {
  const path = join(h.home, `t-${Math.random().toString(36).slice(2)}.jsonl`);
  writeFileSync(path, lines.map((l) => (typeof l === "string" ? l : JSON.stringify(l))).join("\n") + "\n");
  return path;
}

const usage = (read: number, extra: Record<string, unknown> = {}) => ({ type: "assistant", ...extra, message: { usage: { input_tokens: 10, cache_read_input_tokens: read, cache_creation_input_tokens: 90 } } });
const loopCommand = (args: string) => ({ type: "user", message: { content: `<command-message>loop</command-message>\n<command-name>/loop</command-name>\n<command-args>${args}</command-args>` } });
const schedule = (input: Record<string, unknown> = { delaySeconds: 1200 }) => ({ type: "assistant", message: { content: [{ type: "tool_use", id: "t", name: "ScheduleWakeup", input }] } });

describe("reading the transcript", () => {
  test("the context is the last main-agent response's input, cache reads and cache writes; a subagent's and a broken line are skipped", () => {
    expect(contextTokens(transcript([usage(1_000), usage(200_000), usage(5, { isSidechain: true }), "{not json"]))).toBe(200_100);
    expect(contextTokens(transcript([{ type: "user", message: { content: "hi" } }]))).toBeNull();
    expect(contextTokens(join(h.home, "missing.jsonl"))).toBeNull();
    expect(contextTokens(null)).toBeNull();
  });

  test("a /loop followed by a ScheduleWakeup is running; one stopped, or never scheduled, is not", () => {
    expect(runningLoop(transcript([loopCommand("follow ~/.flowryn/leader/loop.md"), schedule()]))).toBe("/loop follow ~/.flowryn/leader/loop.md");
    // A wake-up is recorded as the same command: the newest one decides.
    expect(runningLoop(transcript([loopCommand("old"), schedule(), loopCommand("follow loop.md"), usage(1), schedule()]))).toBe("/loop follow loop.md");
    expect(runningLoop(transcript([loopCommand("x"), schedule(), schedule({ stop: true })]))).toBeNull();
    expect(runningLoop(transcript([loopCommand("x")]))).toBeNull();
    expect(runningLoop(transcript([schedule()]))).toBeNull();
    // The typed line is one plain line, bounded.
    const typed = runningLoop(transcript([loopCommand(`a\u001b[31m\nb ${"z".repeat(900)}`), schedule()]))!;
    expect(typed).toStartWith("/loop a b ");
    expect(typed.length).toBeLessThanOrEqual(500);
    expect([...typed].some((c) => c.charCodeAt(0) < 0x20)).toBe(false);
  });
});

function fresh(fields: Partial<FreshState> = {}): FreshState {
  return { session: "L1", since: clock - 3_600_000, asked: null, ready: null, cleared: null, restarted: null, loop: null, ...fields };
}

describe("when a fresh conversation is due", () => {
  const claude = { harness: "claude" as const, pane_id: "p1", proc_pid: PID };
  test("past the context ceiling or a day old; only a leader whose pane takes keys", () => {
    expect(freshDue(claude, fresh(), LEADER_CONTEXT_CEILING - 1, clock)).toBeNull();
    expect(freshDue(claude, fresh(), LEADER_CONTEXT_CEILING, clock)).toContain("past the 250k ceiling");
    expect(freshDue(claude, fresh({ since: clock - LEADER_CONVERSATION_MAX_MS }), 10, clock)).toBe("this conversation is 24h old");
    // Only a pane Flowryn can type into (paneKeysBlocker): Claude, in Herdr, its process known.
    expect(freshDue({ ...claude, harness: "pi" }, fresh(), LEADER_CONTEXT_CEILING, clock)).toBeNull();
    expect(freshDue({ ...claude, pane_id: null }, fresh(), LEADER_CONTEXT_CEILING, clock)).toBeNull();
    expect(freshDue({ ...claude, proc_pid: null }, fresh(), LEADER_CONTEXT_CEILING, clock)).toBeNull();
  });

  test("asked again only after an hour; never while one is under way", () => {
    expect(freshDue(claude, fresh({ asked: clock - FRESH_ASK_AGAIN_MS + 1 }), LEADER_CONTEXT_CEILING, clock)).toBeNull();
    expect(freshDue(claude, fresh({ asked: clock - FRESH_ASK_AGAIN_MS }), LEADER_CONTEXT_CEILING, clock)).not.toBeNull();
    for (const step of ["ready", "cleared", "restarted"] as const) expect(freshDue(claude, fresh({ [step]: clock }), LEADER_CONTEXT_CEILING, clock)).toBeNull();
  });
});

const EMPTY_SCREEN = ["● Done.", "─".repeat(40), "> ", "─".repeat(40), "  ? for shortcuts"].join("\n");

class Pane implements RewakeRuntime {
  status: string | null = "idle";
  screen: string | null = EMPTY_SCREEN;
  typed: string[] = [];
  async processes(paneId: string): Promise<PaneProcesses | null> {
    return { paneId, shellPid: 1, foregroundGroup: PID, processes: [{ pid: PID, name: "claude", argv0: "claude", argv: [], cwd: "/x" }] };
  }
  async agentStatus(): Promise<string | null> {
    return this.status;
  }
  async readPane(): Promise<string | null> {
    return this.screen;
  }
  async typeLine(_pane: string, line: string): Promise<void> {
    this.typed.push(line);
  }
}

/** A lease-holding Claude leader in pane p1, idle, you inactive, ready for a fresh conversation. */
function readyLeader(fields: Partial<LeaderSessionRow> = {}, loopTranscript?: string): LeaderSessionRow {
  return tx(db, () => {
    const { session } = openSession(db, { harness: "claude", pane: "p1", cwd: "/x", now: clock - 60_000 });
    claim(db, session, "vacant", clock - 60_000);
    const set = { proc_pid: PID, user_inactive_since: clock - 120_000, transcript_path: loopTranscript ?? null, ...fields } as Record<string, unknown>;
    const keys = Object.keys(set);
    db.query(`UPDATE leader_sessions SET ${keys.map((k, i) => `${k} = ?${i + 2}`).join(", ")} WHERE session_id = ?1`).run(session, ...(keys.map((k) => set[k]) as (string | number | null)[]));
    const s = getSession(db, session)!;
    noteReady(db, freshState(db, s), clock - 1_000);
    return s;
  });
}

function ticker(pane: Pane | null): LeaderFresh {
  return new LeaderFresh({ db, attention: inertAttention(), config: () => parseConfig("", h.home), runtime: () => pane, now: () => clock, log: () => {}, startedAt: clock - 60_000 });
}

const stateOf = (s: LeaderSessionRow) => freshState(db, s);

describe("the daemon clears a ready leader at a quiet moment", () => {
  test("no keys while it is busy, while you are at the composer, with a draft, or with no Herdr", async () => {
    const s = readyLeader({ busy: 1, busy_until: clock + 60_000 });
    const pane = new Pane();
    await ticker(pane).tick();
    tx(db, () => db.query("UPDATE leader_sessions SET busy = 0, busy_until = NULL, user_inactive_since = NULL WHERE session_id = ?1").run(s.session_id));
    await ticker(pane).tick();
    tx(db, () => db.query("UPDATE leader_sessions SET user_inactive_since = ?2 WHERE session_id = ?1").run(s.session_id, clock - 1));
    pane.screen = ["─".repeat(40), "> half a thought", "─".repeat(40)].join("\n");
    await ticker(pane).tick();
    await ticker(null).tick();
    expect(pane.typed).toEqual([]);
    pane.screen = EMPTY_SCREEN;
    await ticker(pane).tick();
    expect(pane.typed).toEqual(["/clear"]);
    expect(stateOf(s).cleared).toBe(clock);
  });

  test("a /clear whose new conversation never starts is given up, and the leader is asked again later", async () => {
    const s = readyLeader();
    const pane = new Pane();
    const t = ticker(pane);
    await t.tick();
    clock += FRESH_CLEAR_TIMEOUT_MS;
    await t.tick();
    expect(pane.typed).toEqual(["/clear"]);
    expect(stateOf(s)).toMatchObject({ ready: null, cleared: null, asked: clock });
    expect(db.query("SELECT kind FROM events WHERE kind = 'leader.fresh_failed'").all()).toHaveLength(1);
  });

  test("the /loop is typed back only into a settled pane, and dropped after its timeout; none is typed when no loop ran", async () => {
    const loop = transcript([loopCommand("follow loop.md"), schedule()]);
    const s = readyLeader({}, loop);
    const pane = new Pane();
    const t = ticker(pane);
    await t.tick();
    tx(db, () => noteConversationStart(db, s, "clear", clock));
    pane.status = "working";
    await t.tick();
    expect(pane.typed).toEqual(["/clear"]);
    clock += FRESH_LOOP_TIMEOUT_MS;
    await t.tick();
    expect(stateOf(s)).toMatchObject({ restarted: null, loop: null });
    expect(db.query("SELECT kind FROM events WHERE kind = 'leader.fresh_loop_dropped'").all()).toHaveLength(1);

    const plain = readyLeader({ pane_id: "p2" });
    tx(db, () => closeSession(db, s.session_id, "test", clock));
    tx(db, () => claim(db, plain.session_id, "vacant", clock));
    const quiet = new Pane();
    await ticker(quiet).tick();
    tx(db, () => noteConversationStart(db, plain, "clear", clock));
    await ticker(quiet).tick();
    expect(quiet.typed).toEqual(["/clear"]);
    expect(stateOf(plain)).toMatchObject({ cleared: null, restarted: null });
  });

  test("a compaction keeps the conversation's age; a startup or a clear starts a new one; a closed session's state is gone", () => {
    const s = readyLeader();
    const before = stateOf(s);
    tx(db, () => noteConversationStart(db, s, "compact", clock + 5));
    expect(stateOf(s)).toEqual(before);
    tx(db, () => noteConversationStart(db, s, "startup", clock + 10));
    expect(stateOf(s)).toMatchObject({ since: clock + 10, ready: null });
    tx(db, () => noteConversationStart(db, s, "resume", clock + 20));
    expect(stateOf(s).since).toBe(clock + 10);
    tx(db, () => closeSession(db, s.session_id, "test", clock));
    expect(db.query("SELECT 1 FROM meta WHERE key = ?1").get(`leader_fresh:${s.session_id}`)).toBeNull();
  });
});

describe("a worker's compaction", () => {
  test("markLost with seenToo loses carried and seen steers, never acknowledged ones", () => {
    const { runId } = seedRun(h);
    const run = getRunWithPolicy(db, runId)!;
    const [seen, carried, acked] = tx(db, () => ["one", "two", "three"].map((body) => createSteer(db, run, body, clock)));
    tx(db, () => {
      markRung(db, seen!, run, "post-tool", clock, false, DEFAULT_TIMING);
      markSeen(db, run, null, "pre-tool", clock);
      markRung(db, carried!, run, "post-tool", clock, false, DEFAULT_TIMING);
      markRung(db, acked!, run, "post-tool", clock, false, DEFAULT_TIMING);
      db.query("UPDATE messages SET acked_at = ?2 WHERE id = ?1").run(acked!.id, clock);
    });
    expect(tx(db, () => markLost(db, run, "interrupted", clock))).toEqual([carried!.id]);
    tx(db, () => db.query("UPDATE messages SET ring_state = 'carried' WHERE id = ?1").run(carried!.id));
    expect(tx(db, () => markLost(db, run, "context compacted", clock, true)).toSorted()).toEqual([seen!.id, carried!.id].toSorted());
    expect(unackedSteers(db, run.id).map((m) => m.ring_state)).toEqual(["lost", "lost"]);
  });
});
