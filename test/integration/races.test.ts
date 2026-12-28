import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { openItem } from "../../src/attention/items.ts";
import { loadConfig } from "../../src/config/config.ts";
import { spoolDir } from "../../src/config/paths.ts";
import { tx } from "../../src/db/db.ts";
import { appendEvent } from "../../src/db/events.ts";
import { getRun } from "../../src/lifecycle/runs.ts";
import { createSteer } from "../../src/lifecycle/steers.ts";
import { stallDaemon } from "../helpers/harness.ts";
import { endLeaderEnvs, makeLeaderEnv, waitFor, type LeaderEnv } from "../helpers/leader-env.ts";
import { useIntegrationTimeout } from "../helpers/integration-timeout.ts";

useIntegrationTimeout();

/**
 * M3 exit test: every race in design section 9 has a passing test. Each
 * drives the daemon through the real hook verbs, from a fake Claude leader
 * running the real settings file's hooks, a fake Pi running the real leader
 * extension, or a direct hook call where the race needs a precise order.
 */

let env: LeaderEnv | null = null;

afterEach(async () => {
  await endLeaderEnvs();
  env = null;
});

interface Presentation {
  session_id: string;
  turn_no: number;
  path: string;
  state: string;
}

function presentations(e: LeaderEnv, item: string): Presentation[] {
  return e.withDb((db) => db.query("SELECT session_id, turn_no, path, state FROM presentations WHERE item_id = ?1 ORDER BY carried_at, turn_no").all(item) as Presentation[]);
}

function session(e: LeaderEnv, id: string): { busy: number; busy_until: number | null; user_inactive_since: number | null; turn_no: number } {
  return e.withDb((db) => db.query("SELECT busy, busy_until, user_inactive_since, turn_no FROM leader_sessions WHERE session_id = ?1").get(id) as {
    busy: number;
    busy_until: number | null;
    user_inactive_since: number | null;
    turn_no: number;
  });
}

async function hook(e: LeaderEnv, token: string, name: string, input: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) {
  const reply = await e.call(`hook.${name}`, { harness: "claude", input: JSON.stringify(input), ...extra }, token);
  if (!reply.ok) throw new Error(`hook ${name}: ${JSON.stringify(reply.error)}`);
  return (reply.data ?? {}) as Record<string, unknown>;
}

const T = 30_000;

describe("design section 9 races", () => {
  test(
    "1. an interrupt leaves busy stuck: the busy lease expires and what it carried is carried again",
    async () => {
      env = await makeLeaderEnv();
      const lead = await env.claude();
      const item = await env.openP1("FLOWRYN-MARK-R1 which colour?");
      await lead.start();
      await lead.prompt("first");
      // You interrupt a busy turn: Claude sends no Stop, no StopFailure and no idle_prompt (M0 c04), and
      // this interrupt leaves no transcript marker either, so only the lease can end it.
      const next = await env.openP1("FLOWRYN-MARK-R1b and which shape?");
      await lead.promptBusy("interrupted");
      expect(presentations(env, next).map((p) => p.state)).toEqual(["carried"]);
      expect(session(env, lead.session()).busy).toBe(1);
      await waitFor("the busy lease to expire", 10_000, () => session(env!, lead.session()).busy === 0);
      expect(presentations(env, next).map((p) => p.state)).toEqual(["lost"]);
      // The next turn carries it again, once, and its turn end presents it.
      await lead.prompt("after");
      expect(await lead.saw("FLOWRYN-MARK-R1b")).toBe(2);
      expect(presentations(env, next).map((p) => p.state)).toEqual(["lost", "presented"]);
      expect(presentations(env, item).filter((p) => p.state === "presented").length).toBe(1);
    },
    T,
  );

  test(
    "2. a silent hook timeout: a digest handed over too late is not carried, so it is carried again",
    async () => {
      env = await makeLeaderEnv();
      const opened = await env.openSession("claude");
      await hook(env, opened.token, "session-start", { source: "startup" });
      // An informational item: a question or a leader action item would ride the Stop below
      // (worker-questions-wake, no-idle-workers-23), and this race is the digest's.
      const item = env.withDb((db) =>
        tx(db, () => openItem(db, { kind: "review_recap", eventSeq: appendEvent(db, { source: "cli", kind: "test.item", payload: {} }).seq, line: "FLOWRYN-MARK-R2 review recap" })),
      );
      // The hook process started 40 s ago: past the budget, Claude would already have dropped its context.
      const late = await hook(env, opened.token, "prompt", { prompt: "hi" }, { "started-at": Date.now() - 40_000 });
      expect(late.context).toBeUndefined();
      expect(presentations(env, item)).toEqual([]);
      await hook(env, opened.token, "stop");
      const onTime = await hook(env, opened.token, "prompt", { prompt: "again" }, { "started-at": Date.now() });
      expect(String(onTime.context)).toContain("FLOWRYN-MARK-R2");
      expect(Number(onTime.deadline)).toBeGreaterThan(Date.now());
      // A turn with no turn end (a hook timeout, an API error) leaves it carried; the next turn carries it again.
      await hook(env, opened.token, "stop-failure");
      const retry = await hook(env, opened.token, "prompt", { prompt: "retry" }, { "started-at": Date.now() });
      expect(String(retry.context)).toContain("FLOWRYN-MARK-R2");
      await hook(env, opened.token, "stop");
      expect(presentations(env, item).map((p) => `${p.path}:${p.state}`)).toEqual(["digest:lost", "digest:presented"]);
    },
    T,
  );

  test(
    "2w. a silent hook timeout on a worker's Stop: a steer it answers too late is not carried, the turn ends, and the steer stays due",
    async () => {
      env = await makeLeaderEnv();
      const w = env.worker;
      const steer = env.withDb((db) => tx(db, () => createSteer(db, getRun(db, w.runId)!, "FLOWRYN-MARK-R2w start the ship stage", Date.now()).id));
      // Not liveness: this env's worker has no process, so the daemon's startup pass may read it dead at any point here.
      const run = () => env!.withDb((db) => db.query("SELECT busy_until, idle_since FROM runs WHERE id = ?1").get(w.runId) as { busy_until: number | null; idle_since: number | null });
      const rings = () => env!.withDb((db) => (db.query("SELECT rings FROM messages WHERE id = ?1").get(steer) as { rings: number }).rings);
      await hook(env, w.token, "prompt");
      // The hook process started 40 s ago: past its own wait, it already gave up, and the harness ended the turn.
      const late = await hook(env, w.token, "stop", {}, { "started-at": Date.now() - 40_000 });
      expect(late.steer).toBeUndefined();
      expect(late.context).toBeUndefined();
      expect(rings()).toBe(0);
      expect(run()).toEqual({ busy_until: null, idle_since: expect.any(Number) });
      // A Stop answered in time carries it.
      await hook(env, w.token, "prompt");
      const onTime = await hook(env, w.token, "stop", {}, { "started-at": Date.now() });
      expect(onTime.steer).toBe(steer);
      expect(String(onTime.context)).toContain("FLOWRYN-MARK-R2w");
      expect(rings()).toBe(1);
    },
    T,
  );

  test.each([
    { name: "post-tool", urgent: false },
    { name: "pre-tool", urgent: true },
  ])(
    "2x. a silent hook timeout on a worker's $name: the steer is not rung, and the next hook in time carries it",
    async ({ name, urgent }) => {
      env = await makeLeaderEnv();
      const w = env.worker;
      const steer = env.withDb((db) => tx(db, () => createSteer(db, getRun(db, w.runId)!, "FLOWRYN-MARK-R2x start the ship stage", Date.now(), null, urgent).id));
      const row = () => env!.withDb((db) => db.query("SELECT rings, ring_state FROM messages WHERE id = ?1").get(steer) as { rings: number; ring_state: string | null });
      const tool = { tool_name: "Bash", tool_use_id: "toolu_1" };
      await hook(env, w.token, "prompt");
      const before = row();
      const late = await hook(env, w.token, name, tool, { "started-at": Date.now() - 40_000 });
      expect(late.steer).toBeUndefined();
      expect(late.permission).toBeUndefined();
      expect(late.context).toBeUndefined();
      expect(row()).toEqual(before);
      expect(before.rings).toBe(0);
      const onTime = await hook(env, w.token, name, tool, { "started-at": Date.now() });
      expect(onTime.steer).toBe(steer);
      expect(String(urgent ? onTime.reason : onTime.context)).toContain("FLOWRYN-MARK-R2x");
      expect(row().rings).toBe(1);
    },
    T,
  );

  test(
    "3. a P0 through both continuation and waiter: the per-item delivery lease keeps it single",
    async () => {
      env = await makeLeaderEnv();
      const opened = await env.openSession("claude");
      await hook(env, opened.token, "session-start", { source: "startup" });
      await hook(env, opened.token, "prompt", { prompt: "hi" });
      // makeLeaderEnv's worker run is in flight: end the loop on purpose, so no Stop here asks for it (src/leader/loop-armed.ts).
      await hook(env, opened.token, "pre-tool", { tool_name: "ScheduleWakeup", tool_input: { stop: true } });
      await hook(env, opened.token, "stop");
      await hook(env, opened.token, "notify", { notification_type: "idle_prompt" });
      const item = await env.openP0("FLOWRYN-MARK-R3 cannot finish");
      // The waiter takes it (idle, you inactive)...
      const reply = await env.call("hook.wait-p0", { harness: "claude", waiter: "01ZZZZZZZZZZZZZZZZZZZZZZZZ" }, opened.token);
      expect((reply.data as { fire?: { id: string } }).fire?.id).toBe(item);
      // ...and a Stop deciding at the same moment cannot also continue with it.
      await hook(env, opened.token, "prompt", { prompt: "Flowryn P0 [x]: wake" });
      const stop = await hook(env, opened.token, "stop");
      expect(stop.context).toBeUndefined();
      const pushes = presentations(env, item).filter((p) => ["continuation", "waiter", "trigger"].includes(p.path));
      expect(pushes.map((p) => `${p.path}:${p.state}`)).toEqual(["waiter:presented"]);
      // The database refuses a second carried push outright.
      const second = env.withDb((db) => {
        try {
          db.query("INSERT INTO presentations (item_id, session_id, turn_no, path, state, carried_at) VALUES (?1, 'L9', 1, 'continuation', 'carried', 1), (?1, 'L8', 1, 'waiter', 'carried', 1)").run(item);
          return "inserted";
        } catch (error) {
          return (error as Error).message;
        }
      });
      expect(second).toContain("UNIQUE");
    },
    T,
  );

  test(
    "4. the composer race: no keystrokes, and no wake while you are active or drafting",
    async () => {
      env = await makeLeaderEnv();
      const lead = await env.pi();
      await lead.start();
      await lead.prompt("first");
      await lead.typeDraft("half typed, do not send");
      const item = await env.openP0("FLOWRYN-MARK-R4 needs you");
      await Bun.sleep(1_500);
      expect(await lead.saw("FLOWRYN-MARK-R4")).toBe(0);
      // Even when the daemon thinks you left, the extension checks the composer before it triggers, and declines.
      env.withDb((db) => db.query("UPDATE leader_sessions SET user_inactive_since = ?2 WHERE session_id = ?1").run(lead.session(), Date.now()));
      await waitFor("the extension to decline", 10_000, () =>
        env!.withDb((db) => db.query("SELECT 1 FROM events WHERE kind = 'leader.p0_declined' AND payload LIKE ?1").get(`%"${item}"%`) !== null),
      );
      expect(await lead.saw("FLOWRYN-MARK-R4")).toBe(0);
      expect(presentations(env, item).filter((p) => p.state !== "lost")).toEqual([]);
      // With the composer clear and you gone, it starts a turn.
      await lead.goInactive();
      await waitFor("the wake", 10_000, async () => (await lead.saw("FLOWRYN-MARK-R4")) > 0);
      await waitFor("the trigger presented", 10_000, () => presentations(env!, item).some((p) => p.path === "trigger" && p.state === "presented"));
    },
    T,
  );

  test(
    "5. a P0 that arrives while Stop is deciding: Stop asks once, and anything later goes to the waiter",
    async () => {
      env = await makeLeaderEnv();
      const opened = await env.openSession("claude");
      await hook(env, opened.token, "session-start", { source: "startup" });
      await hook(env, opened.token, "prompt", { prompt: "work" });
      const a = await env.openP0("FLOWRYN-MARK-R5a");
      const b = await env.openP0("FLOWRYN-MARK-R5b");
      const c = await env.openP0("FLOWRYN-MARK-R5c");
      // Stop continues with a P0 at most twice in a row.
      expect(String((await hook(env, opened.token, "stop")).context)).toContain("FLOWRYN-MARK-R5a");
      expect(String((await hook(env, opened.token, "stop", { stop_hook_active: true })).context)).toContain("FLOWRYN-MARK-R5b");
      expect((await hook(env, opened.token, "stop", { stop_hook_active: true })).context).toBeUndefined();
      expect(session(env, opened.session).busy).toBe(0);
      // The third, and one that arrives after the Stop decided, go to the waiter once you are away.
      const late = await env.openP0("FLOWRYN-MARK-R5d");
      await hook(env, opened.token, "notify", { notification_type: "idle_prompt" });
      const fired = await env.call("hook.wait-p0", { harness: "claude", waiter: "01ZZZZZZZZZZZZZZZZZZZZZZZZ" }, opened.token);
      expect([c, late]).toContain((fired.data as { fire: { id: string } }).fire.id);
      for (const [item, path] of [
        [a, "continuation"],
        [b, "continuation"],
      ] as const) {
        expect(presentations(env, item).map((p) => `${p.path}:${p.state}`)).toEqual([`${path}:presented`]);
      }
    },
    T,
  );

  test(
    "6. two leaders: one lease; the other is read-only until it claims",
    async () => {
      env = await makeLeaderEnv();
      const first = await env.claude();
      const second = await env.claude();
      await first.start();
      await second.start();
      expect(await second.saw("read-only: leader is claude")).toBe(1);
      const lease = env.withDb((db) => db.query("SELECT session_id, epoch FROM leader_lease").get() as { session_id: string; epoch: number });
      expect(lease.session_id).toBe(first.session());
      // A read-only session may read, and is refused leader mutations.
      const secondToken = second["opts" as keyof typeof second] as unknown as { env: Record<string, string> };
      const token = secondToken.env.FLOWRYN_TOKEN!;
      const refused = await env.call("steer", { target: "web-billing-q4", body: "x" }, token);
      expect(refused.error?.code).toBe("not_leader");
      expect((await env.call("fleet", {}, token)).ok).toBe(true);
      // The old holder's waiter exits when the lease moves.
      await first.prompt("before");
      const waitersBefore = first.liveWaiters();
      expect(waitersBefore).toBeGreaterThan(0);
      const claimed = await env.call("leader claim", {}, token);
      expect((claimed.data as { epoch: number }).epoch).toBe(lease.epoch + 1);
      await waitFor("the old holder's waiters to exit", 10_000, () => first.liveWaiters() === 0);
      await first.prompt("after");
      expect(await first.saw("leadership moved to claude")).toBe(1);
      const firstToken = (first["opts" as keyof typeof first] as unknown as { env: Record<string, string> }).env.FLOWRYN_TOKEN!;
      expect((await env.call("steer", { target: "web-billing-q4", body: "x" }, firstToken)).error?.code).toBe("not_leader");
    },
    T,
  );

  test(
    "7. compaction drops digests: the compact briefing re-lists every open actionable item",
    async () => {
      env = await makeLeaderEnv();
      const lead = await env.claude();
      await lead.start();
      const item = await env.openP1("FLOWRYN-MARK-R7 keep or drop?");
      await lead.prompt("digest");
      expect(await lead.saw("FLOWRYN-MARK-R7")).toBe(1);
      await lead.compact();
      expect(await lead.saw("FLOWRYN-MARK-R7")).toBe(2);
      const compactBrief = lead.seen.filter((s) => s.via === "SessionStart").at(-1)!.text;
      expect(compactBrief).toContain(`[${item}]`);
      expect(compactBrief).toContain("Needs you (1)");
    },
    T,
  );

  test(
    "8. Pi nextTurn never delivers while idle: a P0 triggers a turn, a P1 waits for your message",
    async () => {
      env = await makeLeaderEnv();
      const lead = await env.pi();
      await lead.start();
      await lead.prompt("first");
      await lead.goInactive();
      const p1 = await env.openP1("FLOWRYN-MARK-R8p1 later is fine");
      await Bun.sleep(1_500);
      expect(await lead.saw("FLOWRYN-MARK-R8p1")).toBe(0);
      const p0 = await env.openP0("FLOWRYN-MARK-R8p0 now");
      await waitFor("the triggered turn", 10_000, async () => (await lead.saw("FLOWRYN-MARK-R8p0")) > 0);
      expect(lead.seen.find((s) => s.text.includes("FLOWRYN-MARK-R8p0"))?.via).toBe("trigger");
      expect(await lead.saw("FLOWRYN-MARK-R8p1")).toBe(0);
      await lead.prompt("back");
      expect(await lead.saw("FLOWRYN-MARK-R8p1")).toBe(1);
      await waitFor("both presented", 10_000, () => presentations(env!, p0).some((p) => p.state === "presented") && presentations(env!, p1).some((p) => p.state === "presented"));
    },
    T,
  );

  test(
    "8b. a continuation offered after Pi's run ended (its turn end still on the way) is declined, never a turn of its own",
    async () => {
      // Its busy state must end only by the hooks the test plays (the idle decline or the stop), never by lease expiry, so a stalled machine cannot change the path.
      env = await makeLeaderEnv({ busyLeaseMs: 60_000 });
      const lead = await env.pi();
      await lead.start();
      await lead.prompt("first");
      await lead.goInactive();
      // A run Pi already finished, whose turn end the daemon has not read yet: the session reads busy while Pi is idle.
      const pi = { harness: "pi" };
      await hook(env, lead.token(), "prompt", { source: "run" }, pi);
      const p1 = await env.openP1("FLOWRYN-MARK-R8b later is fine");
      // A running turn takes a question at once, so the daemon offers it as a continuation; Pi, idle, must not start a turn for it.
      const answer = () =>
        env!.withDb((db) =>
          (db.query("SELECT kind, payload FROM events WHERE kind IN ('leader.p0_declined', 'leader.p0_delivered') ORDER BY seq").all() as { kind: string; payload: string }[]).find(
            (e) => (JSON.parse(e.payload) as { item: string }).item === p1,
          ),
        );
      await waitFor("the extension to answer the offer", 10_000, () => answer() !== undefined);
      expect(answer()!.kind).toBe("leader.p0_declined");
      await hook(env, lead.token(), "stop", {}, pi);
      expect(await lead.saw("FLOWRYN-MARK-R8b")).toBe(0);
      await lead.prompt("back");
      expect(await lead.saw("FLOWRYN-MARK-R8b")).toBe(1);
      await waitFor("presented", 10_000, () => presentations(env!, p1).some((p) => p.state === "presented"));
    },
    T,
  );

  test(
    "8d. Pi's turn end lost on the way: the decline that finds Pi idle ends the stale busy lease, and the P0 triggers a turn at once",
    async () => {
      // Its busy state must end only by the hooks the test plays (the idle decline or the stop), never by lease expiry, so a stalled machine cannot change the path.
      env = await makeLeaderEnv({ busyLeaseMs: 60_000 });
      const lead = await env.pi();
      await lead.start();
      await lead.prompt("first");
      await lead.goInactive();
      const pi = { harness: "pi" };
      await hook(env, lead.token(), "prompt", { source: "run" }, pi);
      const leaseEnd = session(env, lead.session()).busy_until!;
      const item = await env.openP0("FLOWRYN-MARK-R8d now");
      await waitFor("the triggered turn", 10_000, async () => (await lead.saw("FLOWRYN-MARK-R8d")) > 0);
      expect(lead.seen.find((s) => s.text.includes("FLOWRYN-MARK-R8d"))?.via).toBe("trigger");
      const events = env.withDb(
        (db) =>
          db
            .query("SELECT kind, ts, payload FROM events WHERE kind IN ('leader.p0_declined', 'leader.p0_delivered', 'leader.turn_ended', 'leader.busy_expired') ORDER BY seq")
            .all() as { kind: string; ts: number; payload: string }[],
      ).map((e) => ({ kind: e.kind, ts: e.ts, payload: JSON.parse(e.payload) as { item?: string; path?: string; signal?: string } }));
      const declined = events.findIndex((e) => e.kind === "leader.p0_declined" && e.payload.item === item);
      const ended = events.findIndex((e) => e.kind === "leader.turn_ended" && e.payload.signal === "pi reported idle at a decline");
      const delivered = events.findIndex((e) => e.kind === "leader.p0_delivered" && e.payload.item === item && e.payload.path === "trigger");
      expect(declined).toBeGreaterThanOrEqual(0);
      expect(ended).toBeGreaterThan(declined);
      expect(delivered).toBeGreaterThan(ended);
      expect(events[delivered]!.ts).toBeLessThan(leaseEnd);
      expect(events.some((e) => e.kind === "leader.busy_expired")).toBe(false);
      await waitFor("presented", 10_000, () => presentations(env!, item).some((p) => p.state === "presented"));
    },
    T,
  );

  test(
    "8c. a daemon stalled past the worker CLI's wait: the P0 goes through the spool and still triggers the idle Pi leader's turn",
    async () => {
      env = await makeLeaderEnv();
      const lead = await env.pi();
      await lead.start();
      await lead.prompt("first");
      await lead.goInactive();
      // What a loaded machine does to the daemon: it answers nothing for longer than a worker call waits (2 s).
      const spooled = join(spoolDir(loadConfig(env.h.home).config.data_dir), env.worker.runId);
      const stalled = stallDaemon(env.daemon.pid);
      let p0: Promise<string>;
      try {
        p0 = env.openP0("FLOWRYN-MARK-R8c now");
        await waitFor("the call spooled", 15_000, () => existsSync(spooled) && readdirSync(spooled).some((f) => f.endsWith(".json")));
      } finally {
        stalled.resume();
      }
      const item = await p0;
      await waitFor("the triggered turn", 10_000, async () => (await lead.saw("FLOWRYN-MARK-R8c")) > 0);
      expect(lead.seen.find((s) => s.text.includes("FLOWRYN-MARK-R8c"))?.via).toBe("trigger");
      await waitFor("presented", 10_000, () => presentations(env!, item).some((p) => p.state === "presented"));
    },
    T,
  );

  test(
    "9. stale Herdr status: the harness's own idle signal decides",
    async () => {
      env = await makeLeaderEnv({ herdr: true });
      // Herdr calls the leader's pane working, as it does for an agent killed mid-turn; the hooks say idle.
      const pane = env.herdr!.addPaneWithStatus(env.h.home, "working");
      const lead = await env.claude(pane);
      await lead.start();
      await lead.prompt("first");
      await lead.goInactive();
      const item = await env.openP0("FLOWRYN-MARK-R9 wake anyway");
      await waitFor("the waiter to wake the idle leader", 10_000, async () => (await lead.saw("FLOWRYN-MARK-R9")) > 0);
      await waitFor("presented", 10_000, () => presentations(env!, item).some((p) => p.path === "waiter" && p.state === "presented"));
      // And the reverse: Herdr says idle while the hooks say busy, so nothing wakes it.
      env.herdr!.statusOverride.set(pane, "idle");
      await lead.promptBusy("busy");
      await lead.goInactive();
      const second = await env.openP0("FLOWRYN-MARK-R9b stay quiet");
      await Bun.sleep(2_000);
      expect(await lead.saw("FLOWRYN-MARK-R9b")).toBe(0);
      await lead.finishBusy();
      expect(await lead.saw("FLOWRYN-MARK-R9b")).toBe(1);
      expect(presentations(env, second).map((p) => p.path)).toEqual(["continuation"]);
    },
    T,
  );

  test(
    "10. /clear before the first prompt: the new briefing carries the P0 again, so no waiter pushes it twice",
    async () => {
      env = await makeLeaderEnv();
      const opened = await env.openSession("claude");
      const item = await env.openP0("FLOWRYN-MARK-R10 read me");
      expect(String((await hook(env, opened.token, "session-start", { source: "startup" })).context)).toContain("FLOWRYN-MARK-R10");
      expect(String((await hook(env, opened.token, "session-start", { source: "clear" })).context)).toContain("FLOWRYN-MARK-R10");
      expect(presentations(env, item).map((p) => `${p.path}:${p.state}`)).toEqual(["briefing:carried"]);
      await hook(env, opened.token, "notify", { notification_type: "idle_prompt" });
      const waited = await env.call("hook.wait-p0", { harness: "claude", waiter: "01ZZZZZZZZZZZZZZZZZZZZZZZZ" }, opened.token);
      expect(waited.data).toEqual({ wait: true });
      await hook(env, opened.token, "prompt", { prompt: "hi" });
      await hook(env, opened.token, "stop");
      expect(presentations(env, item).map((p) => `${p.path}:${p.state}`)).toEqual(["briefing:presented"]);
    },
    T,
  );

  test(
    "11. the SessionStart waiter racing session-start: it waits out the vacant lease, and exits only for another holder",
    async () => {
      env = await makeLeaderEnv();
      const opened = await env.openSession("claude");
      const waiting = env.call("hook.wait-p0", { harness: "claude", waiter: "01ZZZZZZZZZZZZZZZZZZZZZZZZ" }, opened.token);
      await Bun.sleep(200);
      await hook(env, opened.token, "session-start", { source: "startup" });
      await hook(env, opened.token, "notify", { notification_type: "idle_prompt" });
      const item = await env.openP0("FLOWRYN-MARK-R11 wake the new holder");
      expect(((await waiting).data as { fire?: { id: string } }).fire?.id).toBe(item);
      const reader = await env.openSession("claude");
      await hook(env, reader.token, "session-start", { source: "startup" });
      const exited = await env.call("hook.wait-p0", { harness: "claude", waiter: "01ZZZZZZZZZZZZZZZZZZZZZZZY" }, reader.token);
      expect(exited.data).toEqual({ exit: true });
    },
    T,
  );
});
