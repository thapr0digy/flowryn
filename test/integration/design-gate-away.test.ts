import { afterEach, expect, test } from "bun:test";
import { waitUntil } from "../helpers/harness.ts";
import { makeShipEnv, type ShipEnv } from "../helpers/ship-env.ts";
import { useIntegrationTimeout } from "../helpers/integration-timeout.ts";
import { designFinish, QUIET_DESIGN_PANEL } from "../helpers/design-page.ts";

useIntegrationTimeout();

/**
 * A user-kept design review while the user is away under a grant
 * (docs/notes/2026-11-23-phase-gates-pass-8f.md), through the real daemon and
 * the real leader settings and hooks: with away off the leader's gate pass
 * still prompts the user; while an away is on beside the user's grant (here the
 * leader's own away and their standing consent, g3593's case), it runs with no
 * prompt at all, since nobody is there to answer one.
 */

let ship: ShipEnv | null = null;
afterEach(async () => {
  await ship?.cleanup();
  ship = null;
}, 30_000);

const STEPS = ["printf ' 1 pass\\n 0 fail\\n 1 expect() calls\\nRan 1 tests across 1 file. [1.00ms]\\n'"];
const CONFIG = `[projects.web]\nverify = ${JSON.stringify(STEPS)}\n`;

function rows<T>(e: ShipEnv, sql: string, ...params: string[]): T[] {
  const db = e.fleet.h.db();
  try {
    return db.query(sql).all(...params) as T[];
  } finally {
    db.close();
  }
}

/**
 * The leader's own PreToolUse through the real hook command (as Claude runs it), outside the fake
 * Claude: its decision for one Bash line, or null when it prints none. A real Claude prompts for a
 * flowryn line its `Bash(flowryn *)` allow did not cover (2026-12-12, g2342); only the hook's
 * explicit allow makes the away pass prompt-free there (task a-leader-s-qi).
 */
async function leaderHook(e: ShipEnv, command: string, env: Record<string, string> = {}): Promise<{ permissionDecision: string; permissionDecisionReason: string } | null> {
  const input = { tool_name: "Bash", tool_input: { command }, tool_use_id: `toolu_${crypto.randomUUID().slice(0, 8)}`, cwd: e.fleet.repo };
  const result = await e.fleet.cli(["hook", "pre-tool", "--harness", "claude"], { env: { FLOWRYN_TOKEN: e.leaderToken(), ...env }, stdin: JSON.stringify(input) });
  expect(result.code).toBe(0);
  const out = result.stdout.trim();
  return out ? (JSON.parse(out) as { hookSpecificOutput: { permissionDecision: string; permissionDecisionReason: string } }).hookSpecificOutput : null;
}

test(
  "the leader's gate pass of a user-kept design review prompts with away off, and runs unprompted under its own away beside the user's standing consent",
  async () => {
    ship = await makeShipEnv({ mode: "local-only", yolo: false, extraConfig: CONFIG });
    const e = ship;
    expect((await e.fleet.json(["project", "set", "web", "--workflow", "feature-ui"])).code).toBe(0);
    const leader = await e.claude();
    await leader.start();
    const steps = ["Feature away", ...QUIET_DESIGN_PANEL, ...designFinish("FAKE: stage-done --review lavish:design-1/design.html"), "FAKE: sleep 120000"].join("\n");
    const { task, run } = (await e.fleet.json(["dispatch", "web", "--kind", "ship", "--body-file", "-"], { env: { FLOWRYN_TOKEN: e.leaderToken() }, stdin: steps })).reply.data as { task: string; run: string };
    await e.fleet.waitRun(run, (r) => r.stage_state === "review", "the design review");
    const gate = rows<{ id: string }>(e, "SELECT id FROM gates WHERE run_id = ?1 AND state = 'open'", run)[0]!;
    const command = `flowryn gate pass ${task} --gate-id ${gate.id} --rationale 'matches the brief'`;

    const present = await leader.runBash(command, { approve: false });
    expect(present).toMatchObject({ prompted: true, ran: false });
    // At the Mac the hook asks: the user passes it.
    expect((await leaderHook(e, command))?.permissionDecision).toBe("ask");

    // Away with no grant, switched on by the leader itself as on 2026-12-25 (g3593): the line has the allowed shape, but the
    // daemon asks, and the verb refuses it unasked, naming the missing grant.
    const leaderAway = await e.fleet.json(["away", "--until", "+8h"], { env: { FLOWRYN_TOKEN: e.leaderToken() } });
    expect((leaderAway.reply.data as { by: string }).by).toBe("leader");
    // The leader's next tool call voids the declined prompt's attempt, so the pass below has none to match.
    await leaderHook(e, "flowryn fleet");
    const unasked = await e.fleet.json(["gate", "pass", task, "--gate-id", gate.id, "--rationale", "matches the brief"], { env: { FLOWRYN_TOKEN: e.leaderToken() } });
    expect(unasked.code).not.toBe(0);
    expect(JSON.stringify(unasked.reply)).toContain("approval_required");
    expect(JSON.stringify(unasked.reply)).toContain("no unattended-mode grant covers web");
    expect((await leaderHook(e, command))?.permissionDecision).toBe("ask");

    // The user's standing consent, from their terminal: it brings unattended mode with the leader's away, which stays the leader's.
    const begun = await e.call("autonomy.begin", { projects: "web", standing: true, body: "every away" });
    const { challenge, code } = begun.data as { challenge: string; code: string };
    expect((await e.call("autonomy.confirm", { challenge, code, actor: "tester" })).ok).toBe(true);
    const parked = () => rows<{ line: string }>(e, "SELECT line FROM items WHERE kind = 'autonomy_parked' AND run_id = ?1 AND state IN ('open','presented')", run);
    await waitUntil(() => parked().some((i) => i.line.includes("flowryn gate pass")), 20_000, "the gate parked for the leader");

    // Away under the grant: the hook answers allow, on the daemon's answer; with the daemon unreachable it stays silent.
    const allowed = await leaderHook(e, command);
    expect(allowed?.permissionDecision).toBe("allow");
    expect(allowed!.permissionDecisionReason).toContain("leader-prompt");
    expect(await leaderHook(e, command, { FLOWRYN_SOCK: `${e.fleet.h.home}/run/missing.sock` })).toBeNull();
    // Any other shape still goes to Claude.
    expect(await leaderHook(e, `cd ${e.fleet.repo}; ${command}`)).toBeNull();

    const away = await leader.runBash(command, { approve: false });
    expect(away).toMatchObject({ prompted: false, ran: true, code: 0 });
    expect(rows<{ state: string }>(e, "SELECT state FROM gates WHERE id = ?1", gate.id)[0]!.state).toBe("passed");
    expect(rows<{ channel: string }>(e, "SELECT channel FROM approvals WHERE action = 'gate'")).toEqual([{ channel: "autonomous" }]);
    expect(rows<{ from_consent: number }>(e, "SELECT from_consent FROM autonomy_grants")).toEqual([{ from_consent: 1 }]);
  },
  { timeout: 150_000 },
);
