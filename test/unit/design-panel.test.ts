import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { FlowrynError } from "../../src/api/errors.ts";
import { loadConfig, parseConfig } from "../../src/config/config.ts";
import { DEFAULT_WORKFLOWS, DESIGN_PANEL_LENSES, designPanel, readsDesign, workflowsConfig, type StageDef, type WorkflowDef } from "../../src/config/workflows.ts";
import { tx, type Db } from "../../src/db/db.ts";
import type { StartDeps } from "../../src/lifecycle/dispatch.ts";
import { getRunWithPolicy } from "../../src/lifecycle/runs.ts";
import { designDigest, designPanelInstructions, panelText, requestStage, stageInstructions, positionOf, stageTextContext } from "../../src/lifecycle/stages.ts";
import { takeSnapshot } from "../../src/lavish/snapshot.ts";
import { mergeFindings, parseLensReply, type LensFinding } from "../../src/panel/merge.ts";
import { drainPanels, resetPanelRunner, settledPanels, type PanelDeps } from "../../src/panel/runner.ts";
import { createRound, currentDesignRound, getRound, latestRound, markGated, panelDir, recordAnswers, roundFindings, setDesign, settleRound, cancelRound } from "../../src/panel/store.ts";
import { designPanelLine, designPanelSection } from "../../src/panel/view.ts";
import type { GitResult, GitRunner } from "../../src/policy/landed.ts";
import type { BoundedResult } from "../../src/runtime/bounded.ts";
import { DESIGN_LENS_CONTRACT, lensText } from "../../src/skills/lenses.ts";
import { makeHome, type TestHome } from "../helpers/harness.ts";

/** The design panel (docs/notes/2026-11-29-phase-a-design-9b.md): its config, lens texts, round, runner, steps and page section. */

const HOME = "/tmp/fw-design-panel-home";

function workflow(stages: string): WorkflowDef {
  return workflowsConfig(parseConfig(`[workflows.dp]\nstages = [\n${stages}\n]\n`, HOME)).dp!;
}

function refused(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    if (error instanceof FlowrynError) return error.message;
    throw error;
  }
  throw new Error("expected a refusal");
}

const DESIGN = '{ id = "design", skill = "flowryn-design", gate = "review", fanout = "design-panel" }';
const REST = '{ id = "build" },\n{ id = "ship", gate = "merge" }';

describe("the design panel's config", () => {
  test("assumption: built-in feature-ui has the design panel on its gated design stage, and no other built-in has one", () => {
    const design = DEFAULT_WORKFLOWS["feature-ui"]!.stages[0]!;
    expect(design.fanout!.map((l) => l.lens)).toEqual([...DESIGN_PANEL_LENSES]);
    expect(design.fanout!.every((l) => l.max_usd === 2 && l.timeout_ms === 600_000)).toBe(true);
    expect(readsDesign(design)).toBe(true);
    for (const id of ["feature", "auto", "fix", "scout", "draft"]) expect(DEFAULT_WORKFLOWS[id]!.stages.some(readsDesign)).toBe(false);
  });

  test("assumption: a design panel may be the first stage, since it reads its own stage's design", () => {
    const wf = workflow(`${DESIGN},\n${REST}`);
    expect(wf.stages[0]!.fanout!.map((l) => l.lens)).toEqual([...DESIGN_PANEL_LENSES]);
    expect(readsDesign(wf.stages[0]!)).toBe(true);
  });

  test("a [workflows.feature-ui] table without the fanout turns the panel off", () => {
    const wf = workflowsConfig(parseConfig('[workflows.feature-ui]\nstages = [ { id = "design", skill = "flowryn-design", gate = "review" }, { id = "build" }, { id = "ship", gate = "merge" } ]\n', HOME))["feature-ui"]!;
    expect(wf.stages.some(readsDesign)).toBe(false);
  });

  test("each misuse is refused, naming what is wrong", () => {
    expect(refused(() => workflow(`{ id = "design", skill = "flowryn-design", fanout = "design-panel" },\n${REST}`))).toContain('its stage needs gate = "review"');
    expect(refused(() => workflow(`{ id = "design", skill = "flowryn-design", gate = "review", fanout = "review-panel" },\n${REST}`))).toContain('use fanout = "design-panel"');
    expect(refused(() => workflow(`{ id = "build" },\n{ id = "review", fanout = "design-panel" },\n{ id = "ship", gate = "merge" }`))).toContain('goes on a stage with skill = "flowryn-design"');
    // Only a design panel may be first: a review panel there still has nothing to read.
    expect(refused(() => workflow(`{ id = "review", fanout = "review-panel" },\n${REST}`))).toContain("cannot be the first stage");
  });
});

describe("the design lenses' texts", () => {
  test("each design lens has its own built-in text, not the review panel's", () => {
    for (const lens of DESIGN_PANEL_LENSES) {
      const text = lensText(HOME, lens, null, HOME, "design");
      expect(text).toMatchObject({ ok: true });
      expect((text as { text: string }).text).toStartWith(`Lens: ${lens}.`);
    }
    expect((lensText(HOME, "design-rules", null, HOME, "design") as { text: string }).text).not.toBe((lensText(HOME, "design-rules", null, HOME) as { text: string }).text);
    expect(lensText(HOME, "security", null, HOME, "design")).toEqual({ ok: false, reason: "lens security has no built-in design panel text; give it a skill" });
    expect(lensText(HOME, "nothing-hidden", null, HOME)).toMatchObject({ ok: false });
  });
});

describe("a finding names its check", () => {
  test("a lens's check is kept, sanitised and cut; merged findings keep every member's check once", () => {
    const reply = parseLensReply("nothing-hidden", JSON.stringify({ findings: [{ file: "design.html", line: 3, severity: "blocker", finding: "Revoke hidden in a menu", evidence: "", check: "none;\u001b[31m extend the marks test" }] }));
    expect(reply).toMatchObject({ ok: true });
    const found = (reply as { findings: LensFinding[] }).findings;
    expect(found[0]!.check).toBe("none; extend the marks test");
    const other: LensFinding = { lens: "claims", file: "design.html", line: 3, severity: "major", finding: "Revoke hidden in a menu, the page claims otherwise", evidence: "", check: "page check" };
    const merged = mergeFindings([found[0]!, other], ["nothing-hidden", "claims"]);
    expect(merged).toHaveLength(1);
    expect(merged[0]!.check).toBe("none; extend the marks test; page check");
    // A review lens that names no check keeps none.
    expect(mergeFindings([{ ...other, check: undefined }], ["claims"])[0]!.check).toBeUndefined();
  });
});

// --- the round, its steps and its page ------------------------------------------------------------

let h: TestHome;
let db: Db;
const RUN = "r1";
const TASK = "t1";
const STAGE: StageDef = { id: "design", skill: "flowryn-design", gate: "review", pools: [], fresh: false, fanout: designPanel() };
const WF: WorkflowDef = { id: "dp", stages: [STAGE, { id: "build", skill: null, gate: "none", pools: [], fresh: false }, { id: "ship", skill: null, gate: "merge", pools: [], fresh: false }] };

beforeEach(() => {
  h = makeHome();
  db = h.db();
  resetPanelRunner();
  tx(db, () => {
    db.query("INSERT INTO projects (id, repo_url, path, default_branch, delivery_mode) VALUES ('web', '', ?1, 'main', 'local-only')").run(h.home);
    db.query("INSERT INTO task_policy (task_id, project_id, kind, delivery_mode, yolo, workflow, created_at) VALUES (?1, 'web', 'ship', 'local-only', 0, 'dp', 0)").run(TASK);
    db.query(
      `INSERT INTO runs (id, task_id, harness, harness_version, state, liveness, workflow, stage, stage_state, worktree_path, branch, base_sha, token_hash, started_at, updated_at, workflow_def)
       VALUES (?1, ?2, 'claude', '1', 'running', 'busy', 'dp', 'design', 'active', ?3, 'b', 'x', 'h', 0, 0, ?4)`,
    ).run(RUN, TASK, join(h.home, "wt"), JSON.stringify(WF));
  });
});

afterEach(async () => {
  await settledPanels();
  db.close();
  h.cleanup();
});

const run = () => getRunWithPolicy(db, RUN)!;

/** A design round as `stage done` leaves it: the daemon's copy of a page and spec, and their digest. */
function sentRound(now = 1_000) {
  return tx(db, () => {
    const round = createRound(db, run(), { id: "design", fanout: STAGE.fanout! }, now);
    const copy = join(panelDir(loadConfig(h.home).config, round), "design", "design", "design.html");
    mkdirSync(dirname(copy), { recursive: true });
    writeFileSync(copy, "<html><body><h1>Scans</h1><p>Revoke moves into the menu.</p></body></html>");
    writeFileSync(join(dirname(copy), "spec.md"), "## Approach\nMove Revoke.\n");
    setDesign(db, round, { page: copy, spec: join(dirname(copy), "spec.md"), digest: "digest-1" }, now);
    return getRound(db, round.id)!;
  });
}

const finding = (over: Partial<{ finding: string; check: string }> = {}) => ({ id: "f1", lenses: ["nothing-hidden"], file: "design.html", line: 3, severity: "blocker" as const, finding: over.finding ?? "Revoke hidden", evidence: "after-1280.png", check: over.check ?? "none; extend the marks test" });

describe("a design round", () => {
  test("assumption: entering a design panel stage makes no round: the designer's finished design starts it", () => {
    tx(db, () => requestStage(db, run(), WF, 0, null, 500));
    expect(latestRound(db, RUN, "design")).toBeNull();
  });

  test("a round is this finish's until a review gate opens on it or it is cancelled", () => {
    const first = sentRound();
    expect(currentDesignRound(db, RUN, "design")?.id).toBe(first.id);
    tx(db, () => markGated(db, first, "g9"));
    expect(currentDesignRound(db, RUN, "design")).toBeNull();
    const second = sentRound(2_000);
    tx(db, () => cancelRound(db, second, "the run ended", 2_500));
    expect(currentDesignRound(db, RUN, "design")).toBeNull();
  });

  test("fixed needs the page or spec revised since the panel read them; not-a-problem does not", () => {
    const round = sentRound();
    tx(db, () => settleRound(db, round, [finding()], null, 2_000, false));
    const settled = getRound(db, round.id)!;
    const fixed = [{ id: "f1", answer: "fixed" as const, why: "kept Revoke on the row" }];
    expect(refused(() => tx(db, () => recordAnswers(db, settled, fixed, "digest-1", 3_000)))).toContain("the design page and its spec are unchanged");
    tx(db, () => recordAnswers(db, settled, fixed, "digest-2", 3_000));
    expect(roundFindings(db, round.id)[0]).toMatchObject({ answer: "fixed", next_check: "none; extend the marks test" });
  });

  test("revising only a mockup in the design's folder counts as a revision for fixed", () => {
    const dir = join(h.home, "report", "dp");
    mkdirSync(dir, { recursive: true });
    const page = join(dir, "design.html");
    writeFileSync(page, "<html><body><p>Design</p></body></html>");
    writeFileSync(join(dir, "mockup-390.png"), "png bytes, warning mark dropped");
    const sent = designDigest(page, null);
    const round = tx(db, () => {
      const created = createRound(db, run(), { id: "design", fanout: STAGE.fanout! }, 1_000);
      setDesign(db, created, { page, spec: null, digest: sent }, 1_000);
      settleRound(db, created, [finding()], null, 2_000, false);
      return getRound(db, created.id)!;
    });
    const fixed = [{ id: "f1", answer: "fixed" as const, why: "kept the warning mark in the 390 px mockup" }];
    expect(refused(() => tx(db, () => recordAnswers(db, round, fixed, designDigest(page, null), 3_000)))).toContain("unchanged");
    writeFileSync(join(dir, "mockup-390.png"), "png bytes, warning mark kept");
    tx(db, () => recordAnswers(db, round, fixed, designDigest(page, null), 3_000));
    expect(roundFindings(db, round.id)[0]).toMatchObject({ answer: "fixed" });
  });

  test("a finding that names no check is kept, shown as such, and counted in the steer's note", () => {
    const round = sentRound();
    tx(db, () => {
      db.query("UPDATE panel_lenses SET state = 'done', findings = '[]' WHERE round_id = ?1").run(round.id);
      settleRound(db, round, [finding(), { ...finding(), id: "f2", check: undefined }, { ...finding(), id: "f3", check: undefined }], null, 2_000, false);
    });
    expect(roundFindings(db, round.id).map((f) => [f.id, f.next_check])).toEqual([["f1", "none; extend the marks test"], ["f2", null], ["f3", null]]);
    expect(designPanelSection(db, round)).toContain("Check that would catch it: the lens named none");
    const panel = panelText(db, run(), STAGE);
    expect(panel?.note).toBe("2 findings named no check that would catch them (f2, f3)");
    expect(designPanelInstructions(STAGE, panel, false)).toContain("2 findings named no check that would catch them (f2, f3).");
  });

  test("the review's attention line counts the panel's findings and answers, names the lens that did not report, and points at show", () => {
    const round = sentRound();
    tx(db, () => {
      db.query("UPDATE panel_lenses SET state = 'failed', reason = 'no reply within 600 s' WHERE round_id = ?1 AND lens = 'claims'").run(round.id);
      db.query("UPDATE panel_lenses SET state = 'done', findings = '[]' WHERE round_id = ?1 AND lens != 'claims'").run(round.id);
      settleRound(db, round, [finding(), { ...finding(), id: "f2" }], null, 2_000, true);
      recordAnswers(db, getRound(db, round.id)!, [{ id: "f1", answer: "fixed", why: "moved" }, { id: "f2", answer: "not-a-problem", why: "one tap" }], "digest-2", 3_000);
    });
    expect(designPanelLine(db, round)).toBe(`2 design panel findings answered (1 fixed), claims did not report: flowryn show ${TASK}`);
    const quiet = sentRound(4_000);
    tx(db, () => {
      db.query("UPDATE panel_lenses SET state = 'done', findings = '[]' WHERE round_id = ?1").run(quiet.id);
      settleRound(db, quiet, [], null, 5_000, false);
    });
    expect(designPanelLine(db, quiet)).toBe(`design panel found nothing: flowryn show ${TASK}`);
  });

  describe("a panel that read nothing never says it found nothing", () => {
    const outputs = (round: { id: string }) => {
      const settled = getRound(db, round.id)!;
      return { steer: designPanelInstructions(STAGE, panelText(db, run(), STAGE), false), line: designPanelLine(db, settled), page: designPanelSection(db, settled) };
    };

    test("every lens failed: each output names the failed lenses with their reasons, once per reason", () => {
      const round = sentRound();
      tx(db, () => {
        db.query("UPDATE panel_lenses SET state = 'failed', reason = 'no reply within 600 s' WHERE round_id = ?1 AND lens != 'claims'").run(round.id);
        db.query("UPDATE panel_lenses SET state = 'failed', reason = 'exit 1' WHERE round_id = ?1 AND lens = 'claims'").run(round.id);
        settleRound(db, round, [], null, 2_000, true);
      });
      const why = "design-rules, nothing-hidden, code-truth: no reply within 600 s; claims: exit 1";
      const { steer, line, page } = outputs(round);
      expect(steer).toStartWith(`The design panel (design-rules, nothing-hidden, code-truth, claims) did not read your design: ${why}. Nothing in it was checked;`);
      expect(line).toBe(`design panel did not read the design (${why}): flowryn show ${TASK}`);
      expect(page).toContain("<summary>Panel findings (not reviewed: no lens read the design)</summary>");
      expect(page).toContain(`<strong>Not reviewed:</strong> no lens read this design (${why}).`);
      for (const text of [steer, line, page]) expect(text).not.toMatch(/found nothing|none found/);
    });

    test("every lens failed and the findings file was not written: each output gives the lens failures as the reason, not the file", () => {
      const round = sentRound();
      const fileNote = `the report directory /${"deep/".repeat(40)} resolves elsewhere (a symlink), so the findings file was not written`;
      tx(db, () => {
        db.query("UPDATE panel_lenses SET state = 'failed', reason = 'no reply within 600 s' WHERE round_id = ?1").run(round.id);
        settleRound(db, round, [], fileNote, 2_000, true);
      });
      const why = "design-rules, nothing-hidden, code-truth, claims: no reply within 600 s";
      const { steer, line, page } = outputs(round);
      expect(steer).toContain(`did not read your design: ${why}. Nothing in it was checked;`);
      expect(line).toBe(`design panel did not read the design (${why}): flowryn show ${TASK}`);
      expect(page).toContain(`no lens read this design (${why}).`);
    });

    test("the design copy is gone before any lens ran: each output says so", () => {
      const round = sentRound();
      tx(db, () => settleRound(db, round, [], "the design panel's copy of the design is gone", 2_000, true));
      const { steer, line, page } = outputs(round);
      expect(steer).toContain("did not read your design: the design panel's copy of the design is gone.");
      expect(line).toBe(`design panel did not read the design (the design panel's copy of the design is gone): flowryn show ${TASK}`);
      expect(page).toContain("no lens read this design (the design panel's copy of the design is gone)");
      for (const text of [steer, line, page]) expect(text).not.toMatch(/found nothing|none found/);
    });

    test("one lens read and found nothing: still found nothing, with the others named as not reporting", () => {
      const round = sentRound();
      tx(db, () => {
        db.query("UPDATE panel_lenses SET state = 'failed', reason = 'no reply within 600 s' WHERE round_id = ?1 AND lens != 'claims'").run(round.id);
        db.query("UPDATE panel_lenses SET state = 'done', findings = '[]' WHERE round_id = ?1 AND lens = 'claims'").run(round.id);
        settleRound(db, round, [], null, 2_000, true);
      });
      const { steer, line, page } = outputs(round);
      expect(steer).toContain("found nothing in your design. Lenses that did not report");
      expect(line).toBe(`design panel found nothing, design-rules, nothing-hidden, code-truth did not report: flowryn show ${TASK}`);
      expect(page).toContain("<summary>Panel findings (none found; 3 lenses did not report)</summary>");
      expect(page).toContain("The lenses that reported found nothing.");
    });
  });

  test("the stage's steps say what happens before the design is sent, while it is read, and once findings wait", () => {
    const before = designPanelInstructions(STAGE, null, false);
    expect(before).toContain("Before your review opens, the design panel (design-rules, nothing-hidden, code-truth, claims) tries to break your design");
    expect(designPanelInstructions(STAGE, null, true)).toContain("end your turn: a steer brings its findings");
    const waiting = designPanelInstructions(STAGE, { lenses: ["design-rules"], read: true, head: null, findings: 2, file: "/r/findings.md", notReported: [{ lens: "claims", reason: "no reply within 600 s" }], note: null }, false);
    expect(waiting).toContain("2 findings in /r/findings.md");
    expect(waiting).toContain("claims (no reply within 600 s)");
    expect(waiting).toContain("fixed needs the page, spec or a mockup revised since the panel read it");
    expect(waiting).toContain("--answers-file <your answers>");
    expect(designPanelInstructions(STAGE, { lenses: [], read: true, head: null, findings: 0, file: null, notReported: [], note: null }, false)).toContain("found nothing in your design");
    // The stage text carries the paragraph, before the gate's.
    const text = stageInstructions(positionOf(db, run(), "ship"), stageTextContext(db, loadConfig(h.home).config, run()));
    expect(text.indexOf("Before your review opens")).toBeGreaterThan(0);
    expect(text.indexOf("Before your review opens")).toBeLessThan(text.indexOf("When it is ready for review"));
  });

  test("the page section escapes every lens and worker word, and names the lens that did not report", () => {
    expect(designPanelSection(db, null)).toBe("");
    const round = sentRound();
    tx(db, () => {
      db.query("UPDATE panel_lenses SET state = 'failed', reason = 'no reply within 600 s' WHERE round_id = ?1 AND lens = 'claims'").run(round.id);
      db.query("UPDATE panel_lenses SET state = 'done', findings = '[]' WHERE round_id = ?1 AND lens != 'claims'").run(round.id);
      settleRound(db, round, [finding({ finding: 'Revoke <script>alert("x")</script> hidden', check: "<b>none</b>" })], null, 2_000, true);
      recordAnswers(db, getRound(db, round.id)!, [{ id: "f1", answer: "not-a-problem", why: "one tap <away>" }], "digest-1", 3_000);
    });
    const html = designPanelSection(db, round);
    expect(html).toStartWith('<details data-section="panel-findings"><summary>Panel findings (1: 0 fixed, 1 not a problem; 1 lens did not report)</summary>');
    expect(html).not.toContain("<script>");
    expect(html).toContain("Revoke &lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; hidden");
    expect(html).toContain("Check that would catch it: &lt;b&gt;none&lt;/b&gt;");
    expect(html).toContain("Answer: <strong>not-a-problem</strong>: one tap &lt;away&gt;");
    expect(html).toContain("<strong>Did not report:</strong> claims (no reply within 600 s).");
  });
});

describe("the runner reads a design", () => {
  const ok = (stdout: string): GitResult => ({ code: 0, stdout, stderr: "" }) as GitResult;
  const git: GitRunner = async (args) => {
    if (args[0] === "rev-parse") return ok("headsha123\n");
    if (args[0] === "merge-base") return ok("basesha456\n");
    if (args[0] === "diff") return ok("");
    if (args[0] === "show" && args[1] === "basesha456:DESIGN.md") return ok("Kept marks: the dashed status.\n");
    return { code: 128, stdout: "", stderr: "no such path" } as GitResult;
  };
  const result = (stdout: string, extra: Partial<BoundedResult> = {}): BoundedResult => ({ code: 0, stdout, stderr: "", timedOut: false, aborted: false, incomplete: null, lingering: false, spawnError: null, leftover: false, ...extra });
  const claude = (text: string) => JSON.stringify({ type: "result", subtype: "success", is_error: false, result: text, total_cost_usd: 0.1, num_turns: 1 });

  test("acceptance: every lens reads the design's copy and the checkout; an empty diff is no reason to skip; a lens timeout shows on the page", async () => {
    const loaded = loadConfig(h.home).config;
    const seen: { lens: string; argv: string[]; stdin: string }[] = [];
    const deps: PanelDeps = {
      db,
      config: () => loaded,
      now: Date.now,
      log: () => {},
      startDeps: { harnessVersion: async () => null } as Pick<StartDeps, "harnessVersion">,
      git,
      host: async () => ({ ok: true, sample: null, reason: "", holds: [] }),
      kick: () => {},
      env: { PATH: "/bin" },
      call: async (argv, opts) => {
        const lens = /^Lens: ([a-z-]+)\./.exec(String(opts.stdin))![1]!;
        seen.push({ lens, argv, stdin: String(opts.stdin) });
        if (lens === "claims") return result("", { code: 124, timedOut: true });
        const findings =
          lens === "nothing-hidden"
            ? [{ file: "design.html", line: 1, severity: "blocker", finding: "Revoke moves into a menu", evidence: "the page", check: "none" }]
            : lens === "code-truth"
              ? [{ file: "design.html", line: 9, severity: "minor", finding: "The export button has no endpoint", evidence: "src/api.ts" }]
              : [];
        return result(claude(JSON.stringify({ findings })));
      },
    };
    const round = sentRound();
    expect(await drainPanels(deps)).toBe(4);
    await settledPanels();
    await drainPanels(deps);
    const settled = getRound(db, round.id)!;
    expect(settled).toMatchObject({ state: "settled", head_sha: "headsha123", base_sha: "basesha456" });
    const page = JSON.parse(settled.design!).page as string;
    for (const call of seen) {
      expect(call.stdin).toContain("Try to break this design through your lens");
      expect(call.stdin).toContain("Revoke moves into the menu.");
      expect(call.stdin).toContain("Move Revoke.");
      expect(call.stdin).toContain("The project's DESIGN.md, from its main branch at basesha456");
      const dirs = call.argv.flatMap((a, i) => (a === "--add-dir" ? [call.argv[i + 1]!] : []));
      expect(dirs).toEqual([join(h.home, "wt"), dirname(page)]);
      expect(readFileSync(call.argv[call.argv.indexOf("--append-system-prompt-file") + 1]!, "utf8")).toContain(DESIGN_LENS_CONTRACT.split("\n")[0]!);
    }
    expect(roundFindings(db, round.id).map((f) => [f.id, f.line, f.next_check])).toEqual([["f1", 1, "none"], ["f2", 9, null]]);
    const markdown = readFileSync(join(settled.dir!, "findings.md"), "utf8");
    expect(markdown).toStartWith("# Design panel findings: stage design");
    expect(markdown).toContain("## Notes\n\n- 1 finding named no check that would catch it (f2)");
    const section = designPanelSection(db, settled);
    expect(section).toMatch(/Did not report:<\/strong> claims \(no reply within 600 s\)/);
    expect(db.query("SELECT line FROM items WHERE kind = 'panel_failed'").get()).toMatchObject({ line: expect.stringContaining("Design panel for t1 (stage design) is partial") });
  });
});

describe("the review page's copy", () => {
  test("the daemon's section goes in before the closing body tag, after the worker's page passed the check", () => {
    const dir = join(h.home, "pages");
    mkdirSync(dir, { recursive: true });
    const source = join(dir, "design.html");
    writeFileSync(source, "<html><body><p>Design</p></body></html>");
    const dest = join(h.stateDir, "copy", "design.html");
    expect(takeSnapshot(source, dest, '<details data-section="panel-findings"></details>')).toMatchObject({ ok: true });
    expect(readFileSync(dest, "utf8")).toBe('<html><body><p>Design</p><details data-section="panel-findings"></details>\n</body></html>');
    // The worker's own page is still checked: a script in it is refused, section or not.
    writeFileSync(source, "<html><body><script>alert(1)</script></body></html>");
    expect(takeSnapshot(source, dest, "<p>x</p>")).toMatchObject({ ok: false });
  });
});
