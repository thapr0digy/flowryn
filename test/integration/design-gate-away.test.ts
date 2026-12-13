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
 * still prompts the user; while the away the user started is on, it runs with
 * no prompt at all, since nobody is there to answer one.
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

test(
  "the leader's gate pass of a user-kept design review prompts with away off, and runs unprompted while the user is away under a grant",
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
    const command = `flowryn gate pass ${task} --gate-id ${gate.id} --rationale 'matches the brief' --json`;

    const present = await leader.runBash(command, { approve: false });
    expect(present).toMatchObject({ prompted: true, ran: false });

    const begun = await e.call("autonomy.begin", { projects: "web", until: "+8h", body: "away overnight" });
    const { challenge, code } = begun.data as { challenge: string; code: string };
    expect((await e.call("autonomy.confirm", { challenge, code, actor: "tester" })).ok).toBe(true);
    const parked = () => rows<{ line: string }>(e, "SELECT line FROM items WHERE kind = 'autonomy_parked' AND run_id = ?1 AND state IN ('open','presented')", run);
    await waitUntil(() => parked().some((i) => i.line.includes("flowryn gate pass")), 20_000, "the gate parked for the leader");

    const away = await leader.runBash(command, { approve: false });
    expect(away).toMatchObject({ prompted: false, ran: true, code: 0 });
    expect(rows<{ state: string }>(e, "SELECT state FROM gates WHERE id = ?1", gate.id)[0]!.state).toBe("passed");
    expect(rows<{ channel: string }>(e, "SELECT channel FROM approvals WHERE action = 'gate'")).toEqual([{ channel: "autonomous" }]);
  },
  { timeout: 150_000 },
);
