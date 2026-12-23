import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { makeShipEnv, type ShipEnv } from "../helpers/ship-env.ts";
import { useIntegrationTimeout } from "../helpers/integration-timeout.ts";

useIntegrationTimeout();

/**
 * Design findings travel into the build (docs/notes/2026-11-29-phase-findings-travel-24.md), through the CLI and a
 * real daemon: a design panel finding the designer fixes becomes a numbered design claim, the builder's task file
 * carries it, and the fresh verifier's round judges it beside the brief's own claim. The verifier fails it here, so
 * the builder gets it back with the verifier's reason.
 */

let ship: ShipEnv | null = null;

afterEach(async () => {
  await ship?.cleanup();
  ship = null;
});

const WORKFLOW =
  '[workflows.ft]\nstages = [ { id = "design", skill = "flowryn-design", gate = "review", fanout = "design-panel" }, { id = "build" }, { id = "verify", verifier = true }, { id = "ship", gate = "merge" } ]\n';

const reply = (findings: object[]) => `reply ${JSON.stringify({ findings })}`;

function rows<T>(e: ShipEnv, sql: string, ...params: string[]): T[] {
  const db = e.fleet.h.db();
  try {
    return db.query(sql).all(...params) as T[];
  } finally {
    db.close();
  }
}

describe("design findings travel into the build", () => {
  test(
    "acceptance: a finding fixed in design reappears as a verifier claim, and its failure goes back to the builder",
    async () => {
      ship = await makeShipEnv({ mode: "local-only", extraConfig: WORKFLOW });
      const e = ship;
      const f = e.fleet;
      expect((await f.json(["project", "set", "web", "--workflow", "ft"])).code).toBe(0);
      const planted = { file: "design.html", line: 3, severity: "blocker", finding: "The Revoke action that stops a scan moves into the overflow menu", evidence: "after-1280.png shows no Revoke on the row", check: "none; extend the kept-marks test" };
      const claims = {
        claims: [
          { id: "c1", verdict: "pass", how: "POST with an empty name", evidence: ["c1.txt"] },
          { id: "c2", verdict: "fail", how: "opened the scans page at 390x844", why: "Revoke sits in the overflow menu again", evidence: ["c2.png"] },
        ],
      };
      const steps = [
        "Fix the name form",
        "",
        "## Requirements",
        "1. Returns 400 on an empty name.",
        "",
        `ASK[design-rules]: ${reply([])}`,
        `ASK[nothing-hidden]: ${reply([planted])}`,
        `ASK[code-truth]: ${reply([])}`,
        `ASK[claims]: ${reply([])}`,
        "FAKE: in design stage-done --review lavish:ft/design.html",
        "FAKE: in design write ft/after-390.png the revised mockup keeps Revoke on the row",
        'FAKE: in design write ft/answers.json [{"id": "f1", "answer": "fixed", "why": "kept Revoke on the row"}]',
        "FAKE: in design stage-done --review lavish:ft/design.html --answers-file $FLOWRYN_REPORT_DIR/ft/answers.json",
        "FAKE: in design commit form.txt the form",
        "FAKE: in design stage-done",
        "FAKE: in verify write verify/r1/c1.txt HTTP/1.1 400 Bad Request",
        "FAKE: in verify write verify/r1/c2.png a screenshot",
        `FAKE: in verify write claims.json ${JSON.stringify(claims)}`,
        "FAKE: in verify stage-done --claims-file $FLOWRYN_REPORT_DIR/claims.json",
        "FAKE: in build sleep 120000",
        "FAKE: sleep 120000",
      ];
      const dispatched = await f.json(["dispatch", "web", "--kind", "ship", "--body-file", "-"], { stdin: steps.join("\n") });
      expect(dispatched.code).toBe(0);
      const { task, run } = dispatched.reply.data as { task: string; run: string };

      await f.waitRun(run, (r) => r.stage === "design" && r.stage_state === "review", "the design review once the panel was answered", 60_000);
      expect((await e.approve(task, { gate: "design" })).ok).toBe(true);
      const builder = (await f.waitRun(run, (r) => r.stage === "verify" && r.parked_session !== null, "the fresh verifier", 60_000)).parked_session!;

      // The verifier's round froze the brief's claim, then the design's fixed finding as design claim 1.
      const round = rows<{ claims: string }>(e, "SELECT claims FROM claim_rounds WHERE run_id = ?1", run)[0]!;
      const frozen = (JSON.parse(round.claims) as { id: string; source: string; text: string }[]).map(({ id, source, text }) => ({ id, source, text }));
      expect(frozen[0]).toEqual({ id: "c1", source: "requirements", text: "Returns 400 on an empty name." });
      expect(frozen[1]).toMatchObject({ id: "c2", source: "design-panel" });
      expect(frozen[1]!.text).toMatch(/^Design claim 1 \(design panel pr\d+ f1, nothing-hidden\): the build does not have this problem: The Revoke action that stops a scan moves into the overflow menu; the design's fix: kept Revoke on the row$/);

      // Its verdict sends the run back to build, in the builder's own session, with the carried claim and the reason.
      await f.waitRun(run, (r) => r.stage === "build" && r.agent_session === builder && r.parked_session === null && r.pending_launch === null && r.worker_started_at !== null, "the builder back in build", 60_000);
      const taskFile = readFileSync(join(f.h.stateDir, "runs", run, "task.md"), "utf8");
      expect(taskFile).toContain("### Acceptance claims from the design (1)");
      expect(taskFile).toContain("A verifier stage tries to disprove each one in the running app");
      expect(taskFile).toContain("- Design claim 1 (design panel pr");
      expect(taskFile).toContain("c2: Design claim 1 (design panel pr");
      expect(taskFile).toContain("— Revoke sits in the overflow menu again");

      const shown = JSON.stringify((await f.json(["show", task])).reply.data);
      expect(shown).toContain("c2: Design claim 1 (design panel pr");
      expect(shown).toContain("→ fail: Revoke sits in the overflow menu again");

      // The payoff report counts the round, the lens that found it, the fix and the review that passed.
      const timings = (await f.json(["timings", "web"])).reply.data as { design_panel?: { designs: string; lenses: Record<string, unknown>[]; gate: string } };
      expect(timings.design_panel?.designs).toBe("1 design read by the panel (1 round)");
      expect(timings.design_panel?.lenses).toContainEqual({ lens: "nothing-hidden", read: 1, failed: 0, skipped: 0, rounds_with: { any: 1, blocker: 1, major: 0, minor: 0 }, findings: 1, fixed: 1, not_a_problem: 0, unanswered: 0, cost_usd: 0.01 });
      expect(timings.design_panel?.gate).toBe("1 design review opened after the panel: 0 sent back by a person (0 changes), 1 passed");
    },
    { timeout: 150_000 },
  );
});
