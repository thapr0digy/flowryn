import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { askCallLog } from "../helpers/fleet-env.ts";
import { makeShipEnv, type ShipEnv } from "../helpers/ship-env.ts";
import { useIntegrationTimeout } from "../helpers/integration-timeout.ts";

useIntegrationTimeout();

/**
 * The design panel through the CLI and a real daemon (docs/notes/2026-11-29-phase-a-design-9b.md): a gated
 * design's first `stage done --review` sends the design to four read-only lenses (print-mode calls the fleet's
 * stand-in claude plays with test/helpers/fake-ask.ts, scripted per lens by `ASK[<lens>]:` lines in the brief),
 * a steer brings their merged findings, the designer must answer each before the review opens, and the review
 * page's copy carries the findings, the answers and the lens that did not report.
 */

let ship: ShipEnv | null = null;

afterEach(async () => {
  await ship?.cleanup();
  ship = null;
});

const DESIGN_WORKFLOW = '[workflows.dp]\nstages = [ { id = "design", skill = "flowryn-design", gate = "review", fanout = "design-panel" }, { id = "build" }, { id = "ship", gate = "merge" } ]\n';

function rows<T>(e: ShipEnv, sql: string, ...params: string[]): T[] {
  const db = e.fleet.h.db();
  try {
    return db.query(sql).all(...params) as T[];
  } finally {
    db.close();
  }
}

const reply = (findings: object[]) => `reply ${JSON.stringify({ findings })}`;

describe("a design panel", () => {
  test(
    "acceptance: a planted problem becomes a finding, the review opens only once it is answered, and the page shows it and the lens that failed",
    async () => {
      ship = await makeShipEnv({ mode: "local-only", extraConfig: DESIGN_WORKFLOW });
      const e = ship;
      const f = e.fleet;
      expect((await f.json(["project", "set", "web", "--workflow", "dp"])).code).toBe(0);
      const planted = { file: "design.html", line: 3, severity: "blocker", finding: "The Revoke action that stops a scan moves into the <b>overflow</b> menu", evidence: "after-1280.png shows no Revoke on the row", check: "none; extend the kept-marks test to the scans page" };
      const steps = [
        "Design panel acceptance",
        `ASK[design-rules]: ${reply([])}`,
        `ASK[nothing-hidden]: ${reply([planted])}`,
        `ASK[code-truth]: ${reply([])}`,
        "ASK[claims]: fail the model call failed",
        "FAKE: stage-done --review lavish:dp/design.html",
        "FAKE: verb stage done --review lavish:dp/design.html",
        'FAKE: write dp/answers.json [{"id": "f1", "answer": "fixed", "why": "kept Revoke on the row"}]',
        "FAKE: verb stage done --review lavish:dp/design.html --answers-file $FLOWRYN_REPORT_DIR/dp/answers.json",
        'FAKE: write dp/answers.json [{"id": "f1", "answer": "not-a-problem", "why": "the <i>menu</i> keeps Revoke one tap away"}]',
        "FAKE: stage-done --review lavish:dp/design.html --answers-file $FLOWRYN_REPORT_DIR/dp/answers.json",
        "FAKE: sleep 120000",
      ];
      const dispatched = await f.json(["dispatch", "web", "--kind", "ship", "--body-file", "-"], { stdin: steps.join("\n") });
      expect(dispatched.code).toBe(0);
      const { task, run } = dispatched.reply.data as { task: string; run: string };

      await f.waitRun(run, (r) => r.stage === "design" && r.stage_state === "review", "the design review once the panel was answered", 60_000);
      const [sent, unanswered, unchanged, opened] = await e.replies(task, 4);
      // The first finish sends the design and waits: no gate yet.
      expect(sent!.reply.ok).toBe(true);
      expect(sent!.reply.data).toMatchObject({ stage: "design", state: "waiting", panel: "design-rules, nothing-hidden, code-truth, claims" });
      // The review does not open while a finding has no answer, nor on a fixed answer with the design unchanged.
      expect(unanswered!.reply.error).toMatchObject({ code: "panel_unanswered" });
      expect(unchanged!.reply.error).toMatchObject({ code: "bad_args" });
      expect((unchanged!.reply.error as { message: string }).message).toContain("the design page and its spec are unchanged");
      expect(opened!.reply.ok).toBe(true);

      // Each lens read the daemon's copy of the design and the checkout, read-only, and was asked to break it.
      const calls = readFileSync(askCallLog(f.h.home), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { argv: string[]; stdin: string });
      const lensCalls = calls.filter((c) => c.stdin.startsWith("Lens: "));
      expect(lensCalls.map((c) => /^Lens: ([a-z-]+)\./.exec(c.stdin)![1]).toSorted()).toEqual(["claims", "code-truth", "design-rules", "nothing-hidden"]);
      for (const c of lensCalls) {
        expect(c.stdin).toContain("Try to break this design through your lens");
        expect(c.argv[c.argv.indexOf("--tools") + 1]).toBe("Read,Grep,Glob");
        const dirs = c.argv.flatMap((a, i) => (a === "--add-dir" ? [c.argv[i + 1]!] : []));
        expect(dirs).toHaveLength(2);
        expect(dirs[1]).toContain("/panels/");
        expect(existsSync(`${dirs[1]}/design.html`)).toBe(true);
      }

      // The steer brought the finding and named the lens that did not report.
      const steer = rows<{ body: string }>(e, "SELECT body FROM messages WHERE run_id = ?1 AND body LIKE '%design panel%read your design%' ORDER BY rowid DESC", run)[0]!.body;
      expect(steer).toContain("1 finding in");
      expect(steer).toContain("claims (");
      expect(steer).toContain("--answers-file");

      // The round is spent on this gate; the finding keeps its check and the answer.
      const gate = rows<{ id: string; page_path: string }>(e, "SELECT id, page_path FROM gates WHERE run_id = ?1 AND kind = 'review' AND state = 'open'", run)[0]!;
      const round = rows<{ id: string; gate_id: string; state: string }>(e, "SELECT id, gate_id, state FROM panel_rounds WHERE run_id = ?1", run);
      expect(round).toEqual([{ id: round[0]!.id, gate_id: gate.id, state: "settled" }]);
      const finding = rows<{ answer: string; next_check: string; severity: string }>(e, "SELECT answer, next_check, severity FROM panel_findings WHERE round_id = ?1", round[0]!.id)[0]!;
      expect(finding).toEqual({ answer: "not-a-problem", next_check: "none; extend the kept-marks test to the scans page", severity: "blocker" });
      // The gate's attention item carries the panel's tally and points at show, page copy or not.
      expect(rows<{ line: string; full_line: string | null }>(e, "SELECT line, full_line FROM items WHERE kind = 'gate_ready' AND run_id = ?1", run).map((i) => i.full_line ?? i.line)[0]).toContain(`1 design panel finding answered (0 fixed), claims did not report: flowryn show ${task}`);
      // The lens failure is a P1 item, never a silent pass.
      expect(rows<{ line: string }>(e, "SELECT line FROM items WHERE kind = 'panel_failed' AND run_id = ?1", run)[0]!.line).toContain("Design panel");

      // The page the reviewer sees carries the folded findings, escaped, with the answer and the lens that failed.
      const page = readFileSync(gate.page_path, "utf8");
      const section = page.slice(page.indexOf('<details data-section="panel-findings">'));
      expect(section).toContain("Panel findings (1: 0 fixed, 1 not a problem; 1 lens did not report)");
      expect(section).toContain("The Revoke action that stops a scan moves into the &lt;b&gt;overflow&lt;/b&gt; menu");
      expect(section).toContain("Check that would catch it: none; extend the kept-marks test to the scans page");
      expect(section).toContain("Answer: <strong>not-a-problem</strong>: the &lt;i&gt;menu&lt;/i&gt; keeps Revoke one tap away");
      expect(section).toMatch(/Did not report:<\/strong> claims \(the model call failed/);
      expect(page).not.toContain("<b>overflow</b>");
      expect(page.indexOf("panel-findings")).toBeLessThan(page.lastIndexOf("</body>"));

      // show lists the round and the finding with its check.
      const shown = JSON.stringify((await f.json(["show", task])).reply.data);
      expect(shown).toContain("f1 blocker design.html:3 [nothing-hidden]");
      expect(shown).toContain("(check: none; extend the kept-marks test to the scans page)");
    },
    { timeout: 120_000 },
  );
});
