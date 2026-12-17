import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { askCallLog } from "../helpers/fleet-env.ts";
import { makeShipEnv, type ShipEnv } from "../helpers/ship-env.ts";
import { useIntegrationTimeout } from "../helpers/integration-timeout.ts";

useIntegrationTimeout();

/**
 * Fan-out stages through the CLI and a real daemon (docs/notes/2026-11-28-phase-fan-out-p9.md): the
 * builder's `stage begin review` waits while the review panel's four lenses read the change at once
 * (each a print-mode call the fleet's stand-in claude plays with test/helpers/fake-ask.ts, scripted per
 * lens by `ASK[<lens>]:` lines in the brief), their findings merge, the stage starts with a steer naming
 * the findings file, and leaving it needs an answer to every finding.
 */

let ship: ShipEnv | null = null;

afterEach(async () => {
  await ship?.cleanup();
  ship = null;
});

/** Four built-in lenses listed by name, fixed so a lens added to the "review-panel" preset does not change what these tests count. */
const PANEL_WORKFLOW =
  '[workflows.panel]\nstages = [ { id = "build" }, { id = "review", fanout = [ { lens = "security" }, { lens = "design-rules" }, { lens = "tests" }, { lens = "maintainability" } ] }, { id = "ship", gate = "merge" } ]\n';

function rows<T>(e: ShipEnv, sql: string, ...params: string[]): T[] {
  const db = e.fleet.h.db();
  try {
    return db.query(sql).all(...params) as T[];
  } finally {
    db.close();
  }
}

const reply = (findings: object[]) => `reply ${JSON.stringify({ findings })}`;

describe("a fan-out stage", () => {
  test(
    "acceptance: four lenses run at once, each reports its planted bug, duplicates merge, the stage waits for answers and records them",
    async () => {
      ship = await makeShipEnv({ mode: "local-only", extraConfig: PANEL_WORKFLOW });
      const e = ship;
      const f = e.fleet;
      expect((await f.json(["project", "set", "web", "--workflow", "panel"])).code).toBe(0);
      const steps = [
        "Panel acceptance",
        // Security proves its blocker; the tests major has no trigger/reachability/consequence, so it is dropped in code.
        // The proven blocker shares a cluster with maintainability's unproven one, so no finding goes to the checker
        // (whose prompt carries no brief, so this fake cannot script it; test/unit/panel.test.ts drives the checker).
        `ASK[security]: ${reply([{ file: "db.ts", line: 1, severity: "blocker", finding: "SQL query built from user input without parameters", evidence: "WHERE id = ${id}", trigger: "GET /t?id=1 OR 1=1 reaches db.ts:1", reachable: "nothing between the handler and db.ts:1 escapes id", consequence: "any caller reads every row" }])}`,
        `ASK[design-rules]: ${reply([{ file: "ui.css", line: 1, severity: "major", finding: "Hard-coded colour #ff0000 where the accent token exists", evidence: "color: #ff0000" }])}`,
        `ASK[tests]: ${reply([{ file: "db.ts", line: 1, severity: "major", finding: "No test covers the lookup by id", evidence: "" }])}`,
        `ASK[maintainability]: ${reply([{ file: "db.ts", line: 2, severity: "major", finding: "SQL query built from raw user input, without parameters", evidence: "helpers.ts query() exists" }])}`,
        "ASK: sleep 1500",
        "FAKE: commit db.ts const q = `SELECT * FROM t WHERE id = ${id}`",
        "FAKE: commit ui.css a { color: #ff0000 }",
        "FAKE: verb stage begin review",
        "FAKE: wait-file go",
        "FAKE: verb stage begin ship",
        "FAKE: commit db.ts const q = query('SELECT * FROM t WHERE id = ?', [id])",
        "FAKE: verb stage begin ship --answers-file $FLOWRYN_REPORT_DIR/answers.json",
        "FAKE: deliver-local",
        "FAKE: sleep 120000",
      ];
      const dispatched = await f.json(["dispatch", "web", "--kind", "ship", "--body-file", "-"], { stdin: steps.join("\n") });
      expect(dispatched.code).toBe(0);
      const { task, run } = dispatched.reply.data as { task: string; run: string };

      // stage begin review waits: the panel reads the change first.
      const [waited] = await e.replies(task, 1);
      expect(waited!.reply.error).toMatchObject({ code: "stage_waiting" });
      await f.waitRun(run, (r) => r.stage === "review" && r.stage_state === "active", "the review stage once the panel settled", 60_000);

      // The four lenses ran at once: every start came before the first end, and each held a worker job lease.
      const lensEvents = rows<{ kind: string }>(e, "SELECT kind FROM events WHERE run_id = ?1 AND kind IN ('panel.lens_started','panel.lens_ended') ORDER BY seq", run).map((r) => r.kind);
      expect(lensEvents).toEqual([...Array(4).fill("panel.lens_started"), ...Array(4).fill("panel.lens_ended")]);
      expect(rows<{ n: number }>(e, "SELECT COUNT(*) AS n FROM job_leases WHERE kind = 'panel' AND pool = 'worker'")[0]!.n).toBe(4);
      expect(rows(e, "SELECT 1 FROM job_leases WHERE kind = 'panel' AND released_at IS NULL")).toEqual([]);
      // Each lens's call was read-only and saw its own lens; the rules came from the base, not the branch.
      const calls = readFileSync(askCallLog(f.h.home), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { argv: string[]; stdin: string });
      expect(calls.map((c) => /^Lens: ([a-z-]+)\./.exec(c.stdin)?.[1]).toSorted()).toEqual(["design-rules", "maintainability", "security", "tests"]);
      expect(calls.every((c) => c.argv[c.argv.indexOf("--tools") + 1] === "Read,Grep,Glob")).toBe(true);

      // Duplicates merged (security and maintainability on the same spot), ordered by severity.
      const findings = rows<{ id: string; severity: string; file: string; lenses: string }>(e, "SELECT f.id, f.severity, f.file, f.lenses FROM panel_findings f JOIN panel_rounds r ON r.id = f.round_id WHERE r.run_id = ?1 ORDER BY f.id", run);
      expect(findings.map((x) => [x.id, x.severity, x.file, JSON.parse(x.lenses)])).toEqual([
        ["f1", "blocker", "db.ts", ["security", "maintainability"]],
        ["f2", "major", "ui.css", ["design-rules"]],
      ]);
      expect(calls).toHaveLength(4);
      // The stage's steer names the findings file and how to answer.
      const steer = rows<{ body: string }>(e, "SELECT body FROM messages WHERE run_id = ?1 AND body LIKE '%review panel%' ORDER BY rowid DESC", run)[0]!.body;
      expect(steer).toContain("2 findings in");
      expect(steer).toContain("findings.md");
      expect(steer).toContain("--answers-file");
      expect(steer).toContain("a not-a-problem why cites the file:line that shows it");
      const findingsFile = /in (\S+findings\.md)/.exec(steer)![1]!;
      const markdown = readFileSync(findingsFile, "utf8");
      expect(markdown).toContain("### f1 · blocker · db.ts:1 · security, maintainability");
      expect(markdown).toContain("tests: 1 malformed finding was dropped (a blocker or major with no trigger/reachability/consequence)");

      // fleet shows the round waiting for answers.
      const fleetView = await f.json(["fleet"]);
      expect(JSON.stringify(fleetView.reply.data)).toContain(`${task} review panel (review r1): 2 findings waiting for the builder's answers`);

      // Leaving without answers is refused; with every answer (fixed after a commit) it goes on and they are recorded.
      writeFileSync(
        join(f.h.dataDir, task, "answers.json"),
        JSON.stringify([
          { id: "f1", answer: "fixed", why: "parameterised the query" },
          { id: "f2", answer: "not-a-problem", why: "the error banner colour is the design's danger mark, DESIGN.md:12" },
        ]),
      );
      writeFileSync(join(f.h.dataDir, task, "go"), "");
      await f.waitRun(run, (r) => r.state === "ready", "the delivery", 60_000);
      const begins = (await e.replies(task, 3)).filter((r) => r.args[0] === "stage" && r.args[1] === "begin");
      expect(begins[1]!.reply.error).toMatchObject({ code: "panel_unanswered", message: "the review panel's findings f1, f2 have no answer" });
      expect(begins[2]!.reply.ok).toBe(true);
      const answered = rows<{ id: string; answer: string; why: string }>(e, "SELECT f.id, f.answer, f.why FROM panel_findings f JOIN panel_rounds r ON r.id = f.round_id WHERE r.run_id = ?1 ORDER BY f.id", run);
      expect(answered.map((a) => [a.id, a.answer])).toEqual([
        ["f1", "fixed"],
        ["f2", "not-a-problem"],
      ]);
      const shown = await f.json(["show", task]);
      expect(JSON.stringify(shown.reply.data)).toContain("f2 major ui.css:1 [design-rules]");
    },
    { timeout: 120_000 },
  );

  test(
    "cancelling the run during a round aborts its lenses and frees their worker slots",
    async () => {
      ship = await makeShipEnv({ mode: "local-only", extraConfig: PANEL_WORKFLOW });
      const e = ship;
      const f = e.fleet;
      expect((await f.json(["project", "set", "web", "--workflow", "panel"])).code).toBe(0);
      const steps = ["Panel cancel", "ASK: sleep 60000", "FAKE: commit a.txt a", "FAKE: verb stage begin review", "FAKE: sleep 120000"];
      const { task, run } = (await f.json(["dispatch", "web", "--kind", "ship", "--body-file", "-"], { stdin: steps.join("\n") })).reply.data as { task: string; run: string };
      await e.replies(task, 1);
      const live = () => rows<{ n: number }>(e, "SELECT COUNT(*) AS n FROM job_leases WHERE kind = 'panel' AND released_at IS NULL")[0]!.n;
      const deadline = Date.now() + 30_000;
      while (live() < 4 && Date.now() < deadline) await Bun.sleep(100);
      expect(live()).toBe(4);
      expect((await f.json(["cancel", task])).code).toBe(0);
      const until = Date.now() + 60_000;
      while (live() > 0 && Date.now() < until) await Bun.sleep(200);
      expect(live()).toBe(0);
      expect(rows<{ state: string }>(e, "SELECT state FROM panel_rounds WHERE run_id = ?1", run)[0]!.state).toBe("cancelled");
    },
    { timeout: 120_000 },
  );
});

/**
 * The built-in fix workflow's review (docs/notes/2026-12-01-the-fix-workflow-ty.md): one maintainability lens on a
 * send-back stage, which routes the run itself.
 */
describe("the fix workflow's review", () => {
  /** Ten one-line code files: at the small-change threshold, so the panel reads them. */
  const TEN_FILES = Array.from({ length: 10 }, (_, i) => `FAKE: commit cache${i}.ts export const ttl${i} = ${i};`);

  test(
    "a major finding sends the run back to build; coming back without a new commit, the builder answers it, then delivers",
    async () => {
      ship = await makeShipEnv({ mode: "local-only" });
      const e = ship;
      const f = e.fleet;
      const steps = [
        "Fix acceptance",
        `ASK[maintainability]: ${reply([{ file: "cache3.ts", line: 1, severity: "major", finding: "A second TTL cache beside the existing lru() helper", evidence: "export function lru(" }])}`,
        ...TEN_FILES,
        "FAKE: verb stage begin review",
        "FAKE: wait-file go1",
        "FAKE: verb stage begin review",
        "FAKE: wait-file go2",
        "FAKE: verb stage begin ship --answers-file $FLOWRYN_REPORT_DIR/answers.json",
        "FAKE: deliver-local",
        "FAKE: sleep 120000",
      ];
      const dispatched = await f.json(["dispatch", "web", "--kind", "ship", "--body-file", "-"], { stdin: steps.join("\n") });
      expect(dispatched.code).toBe(0);
      const { task, run } = dispatched.reply.data as { task: string; run: string };
      expect(f.run(run)).toMatchObject({ workflow: "fix" });

      // stage begin review waits while the one lens reads; its major finding sends the run back to build.
      const [waited] = await e.replies(task, 1);
      expect(waited!.reply.error).toMatchObject({ code: "stage_waiting" });
      await f.waitRun(run, (r) => r.stage === "build" && r.stage_state === "active", "build again after the send-back", 60_000);
      const back = rows<{ body: string }>(e, "SELECT body FROM messages WHERE run_id = ?1 AND body LIKE '%back to stage build%'", run)[0]!.body;
      expect(back).toContain("The review panel (maintainability) found 1 major problem");
      expect(back).toContain("f1 major cache3.ts:1 [maintainability] A second TTL cache beside the existing lru() helper");
      const calls = readFileSync(askCallLog(f.h.home), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { stdin: string });
      expect(calls.map((c) => /^Lens: ([a-z-]+)\./.exec(c.stdin)?.[1])).toEqual(["maintainability"]);

      // Back at the same head: the panel reads once more, and the stage starts for the builder's answers.
      writeFileSync(join(f.h.dataDir, task, "go1"), "");
      await f.waitRun(run, (r) => r.stage === "review" && r.stage_state === "active", "the review stage for answers", 60_000);
      const steer = rows<{ body: string }>(e, "SELECT body FROM messages WHERE run_id = ?1 AND body LIKE '%answer each finding%' ORDER BY rowid DESC", run)[0]!.body;
      expect(steer).toContain("no new commit since round 1: answer each finding");
      expect(steer).toContain("--answers-file");

      writeFileSync(join(f.h.dataDir, task, "answers.json"), JSON.stringify([{ id: "f1", answer: "not-a-problem", why: "lru() has no TTL; this cache needs one" }]));
      writeFileSync(join(f.h.dataDir, task, "go2"), "");
      await f.waitRun(run, (r) => r.state === "ready", "the delivery", 60_000);
      const routed = rows<{ payload: string }>(e, "SELECT payload FROM events WHERE run_id = ?1 AND kind = 'panel.routed' ORDER BY seq", run).map((r) => JSON.parse(r.payload) as { to: string });
      expect(routed.map((r) => r.to)).toEqual(["build", "review"]);
    },
    { timeout: 120_000 },
  );

  test(
    "a docs-only change passes the review: stage begin review goes on to ship, and no lens runs",
    async () => {
      ship = await makeShipEnv({ mode: "local-only" });
      const e = ship;
      const f = e.fleet;
      const steps = ["Fix docs", "FAKE: commit README.md A longer setup section.", "FAKE: verb stage begin review", "FAKE: deliver-local", "FAKE: sleep 120000"];
      const { task, run } = (await f.json(["dispatch", "web", "--kind", "ship", "--body-file", "-"], { stdin: steps.join("\n") })).reply.data as { task: string; run: string };
      const [begun] = await e.replies(task, 1);
      expect(begun!.reply.ok).toBe(true);
      await f.waitRun(run, (r) => r.state === "ready", "the delivery", 60_000);
      expect(rows(e, "SELECT 1 FROM panel_lenses l JOIN panel_rounds r ON r.id = l.round_id WHERE r.run_id = ?1", run)).toEqual([]);
      const skipped = rows<{ payload: string }>(e, "SELECT payload FROM events WHERE run_id = ?1 AND kind = 'panel.skipped'", run).map((r) => JSON.parse(r.payload));
      expect(skipped).toEqual([{ stage: "review", why: "docs only (1 file)" }]);
    },
    { timeout: 120_000 },
  );
});
