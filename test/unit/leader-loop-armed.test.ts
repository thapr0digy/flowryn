import { afterEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { HandlerCtx } from "../../src/api/verbs.ts";
import { inertAttention } from "../../src/attention/services.ts";
import { loadConfig, parseConfig } from "../../src/config/config.ts";
import { DEFAULT_LOOP_PROMPT, leaderLoopPrompt } from "../../src/config/leader.ts";
import { tx, type Db } from "../../src/db/db.ts";
import { writeSnapshot } from "../../src/journal/snapshot.ts";
import type { BacklogTask } from "../../src/journal/tasks-axi.ts";
import { claim, closeSession, getSession, openSession } from "../../src/lease/lease.ts";
import { preToolUse, prompt, sessionStart, stop, type LeaseCheck } from "../../src/leader/hooks.ts";
import { loopKey, loopState } from "../../src/leader/loop-armed.ts";
import { makeHome, seedRun, type TestHome } from "../helpers/harness.ts";

/**
 * A leader that ends a turn with work in flight and no loop armed is told to
 * start the loop (docs/notes/2026-12-06-a-leader-that-r5.md). The AGENTS.md
 * law "A leader with work and no loop armed is asked for the loop" runs this file.
 */

let h: TestHome;
let db: Db;
let clock = 1_800_000_000_000;

afterEach(() => {
  db?.close();
  h?.cleanup();
});

interface Leader {
  ctx: HandlerCtx;
  session: string;
}

/** A lease-holding Claude leader; `holder: false` makes it a reader of the same scope. */
function leader(options: { extraConfig?: string; holder?: boolean } = {}): Leader {
  h = makeHome({ extraConfig: options.extraConfig ?? "" });
  db = h.db();
  const session = tx(db, () => {
    const opened = openSession(db, { harness: "claude", pane: "w1:p1", cwd: null, now: clock }).session;
    if (options.holder !== false) claim(db, opened, "vacant", clock);
    return opened;
  });
  const ctx = { db, now: () => clock, config: () => loadConfig(h.home).config, caller: { runId: null, taskId: null, role: "leader", session }, attention: inertAttention() } as unknown as HandlerCtx;
  return { ctx, session };
}

function queuedReady(id = "web-next-q1"): void {
  const task: BacklogTask = { id, title: id, state: "queued", kind: "ship", repo: "web", priority: null, body: "", created: null, closed: null, deps: [], hold: null, links: [] };
  tx(db, () => writeSnapshot(db, "backlog", "h", [task], clock));
}

function inFlight(): void {
  db.close();
  seedRun(h);
  db = h.db();
}

function rebind(l: Leader): Leader {
  return { ...l, ctx: { ...l.ctx, db } as HandlerCtx };
}

const wake = (tool_input: Record<string, unknown>) => ({ tool_name: "ScheduleWakeup", tool_use_id: "t1", tool_input });

function context(l: Leader): string | undefined {
  return tx(db, () => stop(l.ctx)).data.context as string | undefined;
}

function nextTurn(l: Leader, text = "next"): void {
  tx(db, () => prompt(l.ctx, { prompt: text }, null));
}

function withTranscript(l: Leader): void {
  const path = join(h.home, "transcript.jsonl");
  writeFileSync(path, "{}\n");
  db.query("UPDATE leader_sessions SET transcript_path = ?2 WHERE session_id = ?1").run(l.session, path);
}

describe("a leader with work and no loop armed is asked for the loop", () => {
  test("not armed, a run in flight: the stop is blocked once, naming the loop prompt", () => {
    let l = leader();
    inFlight();
    l = rebind(l);
    const line = context(l);
    expect(line).toContain(DEFAULT_LOOP_PROMPT);
    expect(line).toContain("1 run(s) in flight");
    expect(getSession(db, l.session)!.continuations).toBe(1);
  });

  test("not armed, a ready queued task: blocked", () => {
    const l = leader();
    queuedReady();
    expect(context(l)).toContain("1 ready queued task(s)");
  });

  test("a second stop in the same turn is allowed; the next turn asks again", () => {
    const l = leader();
    queuedReady();
    expect(context(l)).toContain(DEFAULT_LOOP_PROMPT);
    expect(context(l)).toBeUndefined();
    nextTurn(l);
    expect(context(l)).toContain(DEFAULT_LOOP_PROMPT);
  });

  test("armed: the arming turn stays silent past the due time; its wake cannot fire until it ends", () => {
    const l = leader();
    queuedReady();
    expect(tx(db, () => preToolUse(l.ctx, wake({ delaySeconds: 270, prompt: "/loop", reason: "cadence" }))).data).not.toHaveProperty("permission");
    expect(loopState(db, l.session).due).toBe(clock + 270_000);
    expect(context(l)).toBeUndefined();
    clock += 3_600_000;
    expect(context(l)).toBeUndefined();
  });

  test("a user turn that started before the due time and ends after it stays silent", () => {
    const l = leader();
    queuedReady();
    tx(db, () => preToolUse(l.ctx, wake({ delaySeconds: 270 })));
    clock += 10_000;
    expect(context(l)).toBeUndefined();
    clock += 190_000;
    nextTurn(l);
    clock += 100_000;
    expect(context(l)).toBeUndefined();
  });

  test("a turn started at the due time is the wake firing: without a re-arm its stop is asked", () => {
    const l = leader();
    queuedReady();
    tx(db, () => preToolUse(l.ctx, wake({ delaySeconds: 270 })));
    clock += 270_000;
    nextTurn(l);
    clock += 30_000;
    expect(context(l)).toContain(DEFAULT_LOOP_PROMPT);
  });

  test("the wake taken into a running turn spends the wake-up: without a re-arm that turn's stop is asked", () => {
    const l = leader();
    queuedReady();
    withTranscript(l);
    tx(db, () => preToolUse(l.ctx, wake({ delaySeconds: 270, prompt: " follow ~/.flowryn/leader/loop.md " })));
    clock += 200_000;
    nextTurn(l);
    clock += 70_000;
    nextTurn(l, "follow ~/.flowryn/leader/loop.md");
    expect(loopState(db, l.session).due).toBeNull();
    expect(context(l)).toContain(DEFAULT_LOOP_PROMPT);
  });

  test("a typed message taken into a running turn after the due time leaves the wake-up armed", () => {
    const l = leader();
    queuedReady();
    withTranscript(l);
    tx(db, () => preToolUse(l.ctx, wake({ delaySeconds: 270, prompt: "follow ~/.flowryn/leader/loop.md" })));
    clock += 200_000;
    nextTurn(l);
    clock += 70_000;
    nextTurn(l, "also check the web PR");
    expect(loopState(db, l.session).due).not.toBeNull();
    expect(context(l)).toBeUndefined();
  });

  test("a wake turn that re-arms stays silent", () => {
    const l = leader();
    queuedReady();
    tx(db, () => preToolUse(l.ctx, wake({ delaySeconds: 270 })));
    clock += 271_000;
    nextTurn(l);
    tx(db, () => preToolUse(l.ctx, wake({ delaySeconds: 270 })));
    clock += 30_000;
    expect(context(l)).toBeUndefined();
  });

  test("a denied wake-up arms nothing", () => {
    const l = leader();
    queuedReady();
    expect(tx(db, () => preToolUse(l.ctx, wake({ delaySeconds: 3600 }))).data).toMatchObject({ permission: "deny" });
    expect(context(l)).toContain(DEFAULT_LOOP_PROMPT);
  });

  test("stop: true: silent for the rest of the conversation; a /clear starts over, a compaction does not", () => {
    const l = leader();
    queuedReady();
    tx(db, () => preToolUse(l.ctx, wake({ delaySeconds: 270 })));
    tx(db, () => preToolUse(l.ctx, wake({ stop: true })));
    clock += 3_600_000;
    expect(context(l)).toBeUndefined();
    const prepared: LeaseCheck = { state: "held", epoch: 1, dead: [] };
    tx(db, () => sessionStart(l.ctx, { source: "compact" }, prepared));
    nextTurn(l);
    expect(context(l)).toBeUndefined();
    tx(db, () => sessionStart(l.ctx, { source: "clear" }, prepared));
    expect(context(l)).toContain(DEFAULT_LOOP_PROMPT);
  });

  test("nothing in flight or ready: silent", () => {
    const l = leader();
    expect(context(l)).toBeUndefined();
    const held: BacklogTask = { id: "web-held-q2", title: "held", state: "queued", kind: "ship", repo: "web", priority: null, body: "", created: null, closed: null, deps: [], hold: { kind: null, reason: "parked", until: null }, links: [] };
    tx(db, () => writeSnapshot(db, "backlog", "h", [held], clock));
    nextTurn(l);
    expect(context(l)).toBeUndefined();
  });

  test("never for a reader", () => {
    const l = leader({ holder: false });
    queuedReady();
    expect(context(l)).toBeUndefined();
  });

  test("the state dies with the session", () => {
    const l = leader();
    tx(db, () => preToolUse(l.ctx, wake({ delaySeconds: 270 })));
    expect(db.query("SELECT 1 FROM meta WHERE key = ?1").get(loopKey(l.session))).not.toBeNull();
    tx(db, () => closeSession(db, l.session, "test", clock));
    expect(db.query("SELECT 1 FROM meta WHERE key = ?1").get(loopKey(l.session))).toBeNull();
  });

  test("events: nudged, armed, fired and stopped", () => {
    const l = leader();
    queuedReady();
    context(l);
    tx(db, () => preToolUse(l.ctx, wake({ delaySeconds: 270 })));
    clock += 270_000;
    nextTurn(l);
    tx(db, () => preToolUse(l.ctx, wake({ stop: true })));
    const kinds = (db.query("SELECT kind FROM events WHERE kind LIKE 'leader.loop_%' ORDER BY seq").all() as { kind: string }[]).map((e) => e.kind);
    expect(kinds).toEqual(["leader.loop_nudged", "leader.loop_armed", "leader.loop_fired", "leader.loop_stopped"]);
  });
});

describe("[leader] loop_prompt config", () => {
  test("defaults to the loop.md loop; a self-paced /loop line is taken; anything else is refused", () => {
    h = makeHome();
    expect(leaderLoopPrompt(parseConfig("", h.home))).toBe(DEFAULT_LOOP_PROMPT);
    expect(leaderLoopPrompt(parseConfig('[leader]\nloop_prompt = "/loop follow ~/x.md"\n', h.home))).toBe("/loop follow ~/x.md");
    expect(leaderLoopPrompt(parseConfig('[leader]\nloop_prompt = "/loop"\n', h.home))).toBe("/loop");
    expect(() => leaderLoopPrompt(parseConfig('[leader]\nloop_prompt = "follow ~/x.md"\n', h.home))).toThrow("self-paced /loop line");
    expect(() => leaderLoopPrompt(parseConfig("[leader]\nloop_prompt = 3\n", h.home))).toThrow("self-paced /loop line");
    for (const interval of ["5m", "1h", "30s"]) {
      expect(() => leaderLoopPrompt(parseConfig(`[leader]\nloop_prompt = "/loop ${interval} follow ~/x.md"\n`, h.home))).toThrow("self-paced /loop line");
    }
  });

  test("the configured prompt is the one the Stop hook names", () => {
    const l = leader({ extraConfig: '[leader]\nloop_prompt = "/loop follow ~/custom.md"\n' });
    queuedReady();
    expect(context(l)).toContain("/loop follow ~/custom.md");
  });
});
