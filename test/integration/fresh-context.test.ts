import { afterEach, describe, expect, test } from "bun:test";
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { openItem } from "../../src/attention/items.ts";
import { inertAttention } from "../../src/attention/services.ts";
import { parseConfig } from "../../src/config/config.ts";
import { getMeta, tx } from "../../src/db/db.ts";
import { appendEvent } from "../../src/db/events.ts";
import { WORKER_COMPACT_WINDOW } from "../../src/harness/claude/adapter.ts";
import { LeaderFresh, LEADER_CONTEXT_CEILING, type FreshState } from "../../src/leader/fresh.ts";
import type { RewakeRuntime } from "../../src/leader/rewake.ts";
import type { PaneProcesses } from "../../src/runtime/herdr/runtime.ts";
import { makeFleetEnv, type FleetEnv } from "../helpers/fleet-env.ts";
import { useIntegrationTimeout } from "../helpers/integration-timeout.ts";
import { makeShipEnv, type ShipEnv } from "../helpers/ship-env.ts";

useIntegrationTimeout();

/**
 * A fresh context (docs/notes/2026-12-02-a-fresh-leader-7i.md): a leader past its context ceiling
 * is asked at a quiet Stop, cleared in place by the daemon, and keeps its lease, its open items and
 * its /loop; a worker compacts at WORKER_COMPACT_WINDOW and its unacknowledged steers ring again.
 */

let ship: ShipEnv | null = null;
const fleets: FleetEnv[] = [];
afterEach(async () => {
  await ship?.cleanup();
  ship = null;
  for (const env of fleets.splice(0)) await env.cleanup();
}, 30_000);

const PID = 4747;
const EMPTY_SCREEN = ["● Done.", "─".repeat(40), "> ", "─".repeat(40), "  ? for shortcuts"].join("\n");

/** Herdr as the daemon's fresh tick reads it: the leader's own process, settled, an empty composer. */
class QuietPane implements RewakeRuntime {
  typed: string[] = [];
  async processes(paneId: string): Promise<PaneProcesses | null> {
    return { paneId, shellPid: 1, foregroundGroup: PID, processes: [{ pid: PID, name: "claude", argv0: "claude", argv: [], cwd: "/x" }] };
  }
  async agentStatus(): Promise<string | null> {
    return "idle";
  }
  async readPane(): Promise<string | null> {
    return EMPTY_SCREEN;
  }
  async typeLine(_pane: string, line: string): Promise<void> {
    this.typed.push(line);
  }
}

describe("a fresh leader conversation", () => {
  test(
    "past the ceiling, a quiet Stop asks; leader fresh, then /clear: the lease, the open item and the /loop are kept",
    async () => {
      ship = await makeShipEnv({ mode: "local-only" });
      const e = ship;
      const leader = await e.claude();
      await leader.start();
      const session = leader.session();
      const token = { env: { FLOWRYN_TOKEN: e.leaderToken() } };
      const db = e.fleet.h.db();
      try {
        // An open item the leader has seen: it is in no push, and the briefing lists it again after the clear.
        const item = tx(db, () => {
          const event = appendEvent(db, { source: "cli", kind: "test.item", payload: {} });
          return openItem(db, { kind: "failure_needs_you", eventSeq: event.seq, line: "the nightly build broke", now: Date.now() });
        });
        await leader.prompt("look");
        // `flowryn lead` attaches the harness process; only a pane whose process is known takes keys.
        db.query("UPDATE leader_sessions SET proc_pid = ?2 WHERE session_id = ?1").run(session, PID);
        const lease = db.query("SELECT session_id, epoch FROM leader_lease").get() as { session_id: string; epoch: number };
        expect(lease.session_id).toBe(session);

        // The session is below the ceiling: a Stop carries nothing.
        const transcript = leader.transcriptPath();
        const usage = (tokens: number) => appendFileSync(transcript, JSON.stringify({ type: "assistant", message: { usage: { input_tokens: 4, cache_read_input_tokens: tokens - 1_004, cache_creation_input_tokens: 1_000 } } }) + "\n");
        usage(120_000);
        expect(await leader.hook("Stop", { stop_hook_active: false })).toEqual([]);

        // The leader runs a /loop, and the last response read past the ceiling.
        appendFileSync(transcript, JSON.stringify({ type: "user", origin: { kind: "human" }, message: { content: "<command-message>loop</command-message>\n<command-name>/loop</command-name>\n<command-args>follow ~/.flowryn/leader/loop.md</command-args>" } }) + "\n");
        appendFileSync(transcript, JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "ScheduleWakeup", input: { delaySeconds: 1200, prompt: "follow ~/.flowryn/leader/loop.md" } }] } }) + "\n");
        usage(LEADER_CONTEXT_CEILING + 13_000);
        const asked = await leader.hook("Stop", { stop_hook_active: false });
        expect(asked.join("\n")).toContain("Flowryn fresh session: this conversation reads 263k tokens of context, past the 250k ceiling");
        expect(asked.join("\n")).toContain("flowryn leader fresh");
        // Asked once: the next Stop lets the turn end.
        expect(await leader.hook("Stop", { stop_hook_active: true })).toEqual([]);

        const ready = await e.fleet.json(["leader", "fresh"], token);
        expect(ready.code).toBe(0);
        expect(ready.reply.data).toMatchObject({ session, ready: true });
        const status = await e.fleet.json(["leader", "status"], token);
        expect(JSON.stringify(status.reply.data)).toContain("clears at the next quiet moment");

        // The daemon's tick at a quiet moment: you inactive, the pane settled and empty.
        await leader.goInactive();
        const pane = new QuietPane();
        const fresh = new LeaderFresh({ db, attention: inertAttention(), config: () => parseConfig("", e.fleet.h.home), runtime: () => pane, now: Date.now, log: () => {}, startedAt: Date.now() - 60_000 });
        await fresh.tick();
        expect(pane.typed).toEqual(["/clear"]);

        // Claude runs /clear: SessionEnd(clear), then SessionStart(clear) in the same process.
        await leader.hook("SessionEnd", { reason: "clear" });
        const briefing = await leader.hook("SessionStart", { source: "clear" });
        expect(briefing.join("\n")).toContain("the nightly build broke");
        expect(db.query("SELECT session_id, epoch FROM leader_lease").get()).toEqual(lease);
        expect(["open", "presented"]).toContain((db.query("SELECT state FROM items WHERE id = ?1").get(item) as { state: string }).state);
        expect((db.query("SELECT ended_at FROM leader_sessions WHERE session_id = ?1").get(session) as { ended_at: number | null }).ended_at).toBeNull();

        // The loop is typed back once the new conversation started, and the state is clear again.
        await fresh.tick();
        expect(pane.typed).toEqual(["/clear", "/loop follow ~/.flowryn/leader/loop.md"]);
        const state = JSON.parse(getMeta(db, `leader_fresh:${session}`)!) as FreshState;
        expect(state).toMatchObject({ asked: null, ready: null, cleared: null, restarted: null, loop: null });
        const kinds = (db.query("SELECT kind FROM events WHERE kind LIKE 'leader.fresh_%' ORDER BY seq").all() as { kind: string }[]).map((r) => r.kind);
        expect(kinds).toEqual(["leader.fresh_asked", "leader.fresh_ready", "leader.fresh_cleared", "leader.fresh_restarted", "leader.fresh_looped"]);
      } finally {
        db.close();
      }
    },
    { timeout: 60_000 },
  );
});

describe("a worker past the compact window", () => {
  test(
    "Claude compacts at the window; after the compaction a seen, unacknowledged steer rings again and the stage goes on",
    async () => {
      const env = await makeFleetEnv();
      fleets.push(env);
      // A worker that sends no hooks of its own: the test plays Claude's hooks with the run's token.
      const { run } = await env.dispatch("Build\nFAKE: no-start");
      const launched = await env.waitRun(run, (r) => r.pane_id !== null && r.proc_pid !== null, "launched");
      const settings = JSON.parse(readFileSync(join(env.h.stateDir, "runs", run, "claude-settings.json"), "utf8")) as { autoCompactWindow?: number };
      expect(settings.autoCompactWindow).toBe(WORKER_COMPACT_WINDOW);

      const worker = { env: { FLOWRYN_TOKEN: env.herdr.panes.get(launched.pane_id!)!.env.FLOWRYN_TOKEN! } };
      const hook = (name: string, input: Record<string, unknown> = {}) => env.cli(["hook", name, "--harness", "claude"], { ...worker, stdin: JSON.stringify(input) });
      const ring = (id: string) => {
        const db = env.h.db();
        try {
          return db.query("SELECT ring_state, rings, acked_at FROM messages WHERE id = ?1").get(id) as { ring_state: string; rings: number; acked_at: number | null };
        } finally {
          db.close();
        }
      };
      expect((await hook("worker-start", { session_id: "s1", cwd: launched.worktree_path, source: "startup" })).code).toBe(0);
      await hook("prompt");

      const sent = await env.json(["steer", run, "--body-file", "-"], { stdin: "use the new schema" });
      const id = String((sent.reply.data as { steer: string }).steer);
      // A tool result carries it; the next tool call proves the model read it. The worker never acks.
      await hook("post-tool");
      await hook("pre-tool");
      expect(ring(id)).toMatchObject({ ring_state: "seen", rings: 1, acked_at: null });

      // Claude compacted mid-turn: SessionStart(compact) runs worker-start; the steer is lost and rings at the next tool.
      expect((await hook("worker-start", { session_id: "s1", cwd: launched.worktree_path, source: "compact" })).code).toBe(0);
      expect(ring(id)).toMatchObject({ ring_state: "lost", rings: 1 });
      const carried = await hook("post-tool");
      expect(carried.stdout).toContain(id);
      expect(ring(id)).toMatchObject({ ring_state: "carried", rings: 2 });

      const after = await env.waitRun(run, () => true, "the run");
      expect(after.state).toBe(launched.state);
      expect(after.stage).toBe(launched.stage);
      expect(env.events(run)).toContain("steer.lost");
    },
    { timeout: 45_000 },
  );
});
