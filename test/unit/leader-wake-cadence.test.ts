import { afterEach, describe, expect, test } from "bun:test";
import { FlowrynError } from "../../src/api/errors.ts";
import type { HandlerCtx } from "../../src/api/verbs.ts";
import { inertAttention } from "../../src/attention/services.ts";
import { loadConfig, parseConfig } from "../../src/config/config.ts";
import { DEFAULT_LEADER_TIMING, leaderTiming } from "../../src/config/leader.ts";
import { tx, type Db } from "../../src/db/db.ts";
import { openSession } from "../../src/lease/lease.ts";
import { preToolUse, wakeDeny } from "../../src/leader/hooks.ts";
import { makeHome, type TestHome } from "../helpers/harness.ts";

/**
 * [leader] wake_seconds (docs/notes/2026-12-03-the-leader-s-yg.md): a Claude
 * leader's ScheduleWakeup asks for exactly that delay, or stops the loop; the
 * pre-tool hook denies anything else, naming the number. The AGENTS.md law
 * "A leader's loop wake-up is exactly [leader] wake_seconds" runs this file.
 */

let h: TestHome;
let db: Db;

afterEach(() => {
  db?.close();
  h?.cleanup();
});

function leaderCtx(extraConfig = ""): HandlerCtx {
  h = makeHome({ extraConfig });
  db = h.db();
  const session = tx(db, () => openSession(db, { harness: "claude", pane: "w1:p1", cwd: null, now: Date.now() })).session;
  return { db, now: () => Date.now(), config: () => loadConfig(h.home).config, caller: { runId: null, taskId: null, role: "leader", session }, attention: inertAttention() } as unknown as HandlerCtx;
}

const wake = (tool_input: Record<string, unknown>) => ({ tool_name: "ScheduleWakeup", tool_use_id: "t1", tool_input });

describe("a leader's loop wake-up is exactly [leader] wake_seconds", () => {
  test("default 270 s", () => {
    expect(DEFAULT_LEADER_TIMING.wake_seconds).toBe(270);
  });

  test("a ScheduleWakeup at 3600 s is denied, naming 270", () => {
    const out = preToolUse(leaderCtx(), wake({ delaySeconds: 3600, prompt: "/loop", reason: "heartbeat" }));
    expect(out.data).toMatchObject({ permission: "deny" });
    expect((out.data as { reason: string }).reason).toContain("exactly 270 s");
    expect((out.data as { reason: string }).reason).toContain("you asked for 3600");
  });

  test("a ScheduleWakeup at exactly 270 s is allowed", () => {
    expect(preToolUse(leaderCtx(), wake({ delaySeconds: 270, prompt: "/loop", reason: "cadence" })).data).not.toHaveProperty("permission");
  });

  test("stop: true is always allowed", () => {
    expect(preToolUse(leaderCtx(), wake({ stop: true })).data).not.toHaveProperty("permission");
  });

  test("a missing or non-numeric delay is denied", () => {
    expect(wakeDeny({}, 270)).toContain("you asked for no delay");
    expect(wakeDeny({ delaySeconds: "270" }, 270)).toContain('you asked for "270"');
    expect(wakeDeny(null, 270)).toContain("exactly 270 s");
    expect(wakeDeny({ stop: "true", delaySeconds: 60 }, 270)).toContain("you asked for 60");
  });

  test("the configured wake_seconds is the one the hook enforces", () => {
    const ctx = leaderCtx("[leader]\nwake_seconds = 600\n");
    expect(preToolUse(ctx, wake({ delaySeconds: 600 })).data).not.toHaveProperty("permission");
    expect(preToolUse(ctx, wake({ delaySeconds: 270 })).data).toMatchObject({ permission: "deny" });
  });

  test("other tools are not touched by the wake check", () => {
    expect(preToolUse(leaderCtx(), { tool_name: "Read", tool_use_id: "t1", tool_input: { delaySeconds: 1 } }).data).not.toHaveProperty("permission");
  });
});

describe("[leader] wake_seconds config", () => {
  test("must be within 60..3600, the delays ScheduleWakeup accepts", () => {
    h = makeHome();
    for (const bad of [30, 7200]) {
      expect(() => leaderTiming(parseConfig(`[leader]\nwake_seconds = ${bad}\n`, h.home))).toThrow(FlowrynError);
    }
    expect(() => leaderTiming(parseConfig("[leader]\nwake_seconds = 0\n", h.home))).toThrow("positive integer");
    expect(leaderTiming(parseConfig("[leader]\nwake_seconds = 60\n", h.home)).wake_seconds).toBe(60);
    expect(leaderTiming(parseConfig("[leader]\nwake_seconds = 3600\n", h.home)).wake_seconds).toBe(3600);
    expect(leaderTiming(parseConfig("", h.home)).wake_seconds).toBe(270);
  });
});
