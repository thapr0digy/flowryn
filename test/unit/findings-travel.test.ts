import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FlowrynError } from "../../src/api/errors.ts";
import { askedItems, carriedClaims, carriedSection, claimsCheckedBy, MAX_CARRIED } from "../../src/claims/carried.ts";
import { claimsOf, createClaimRound, parseClaimsFile } from "../../src/claims/store.ts";
import { verifierInstructions } from "../../src/claims/view.ts";
import { loadConfig } from "../../src/config/config.ts";
import { DESIGN_SKILL, VERIFIER_SKILL, type StageDef, type WorkflowDef } from "../../src/config/workflows.ts";
import { tx, type Db } from "../../src/db/db.ts";
import { appendEvent } from "../../src/db/events.ts";
import { taskFileText } from "../../src/lifecycle/launcher.ts";
import { getRunWithPolicy } from "../../src/lifecycle/runs.ts";
import { QA_SKILL, stageTextContext } from "../../src/lifecycle/stages.ts";
import { designPanelReport, reviewPanelReport } from "../../src/panel/report.ts";
import { missingDesignClaims, qaChecklistProblems } from "../../src/skills/qa-template.ts";
import { makeHome, type TestHome } from "../helpers/harness.ts";

/**
 * Design findings travel into the build (docs/notes/2026-11-29-phase-findings-travel-24.md): the claims a task carries
 * from its design, the verifier round and QA checklist that check them, and the report on whether the panel pays off.
 */

let h: TestHome;
let db: Db;
const RUN = "r1";
const TASK = "t1";
const BRIEF = "Fix the scans page\n\n## Requirements\n1. Revoke stops a scan.\n";

const stage = (id: string, extra: Partial<StageDef> = {}): StageDef => ({ id, skill: null, gate: "none", pools: [], fresh: false, ...extra });
const DESIGN = stage("design", { skill: DESIGN_SKILL, gate: "review" });
const BUILD = stage("build", { skill: "flowryn-build-test" });
const QA = stage("qa", { skill: QA_SKILL, gate: "review" });
const VERIFY = stage("verify", { skill: VERIFIER_SKILL, fresh: true, verifier: true });
const SHIP = stage("ship", { gate: "merge" });
const WF: WorkflowDef = { id: "v", stages: [DESIGN, BUILD, QA, VERIFY, SHIP] };

let seq = 0;

beforeEach(() => {
  h = makeHome();
  db = h.db();
  seq = 0;
  tx(db, () => {
    db.query("INSERT INTO projects (id, repo_url, path, default_branch, delivery_mode) VALUES ('web', '', ?1, 'main', 'local-only')").run(h.home);
    db.query("INSERT INTO task_policy (task_id, project_id, kind, delivery_mode, yolo, workflow, created_at) VALUES (?1, 'web', 'ship', 'local-only', 0, 'v', 0)").run(TASK);
    db.query(
      `INSERT INTO runs (id, task_id, harness, harness_version, state, liveness, workflow, stage, stage_state, worktree_path, branch, base_sha, token_hash, started_at, updated_at, workflow_def, agent_session)
       VALUES (?1, ?2, 'claude', '1', 'running', 'busy', 'v', 'build', 'active', ?3, 'b', 'x', 'h', 0, 0, ?4, 's1')`,
    ).run(RUN, TASK, join(h.home, "wt"), JSON.stringify(WF));
    appendEvent(db, { source: "cli", kind: "run.dispatched", runId: RUN, taskId: TASK, payload: { title: "Fix the scans page", body: BRIEF, kind: "ship", project: "web" }, ts: 0 });
  });
});

afterEach(() => {
  db.close();
  h.cleanup();
});

/** A settled panel round: design rounds carry their read design; each lens and finding as given. */
function round(id: string, opts: { design: boolean; at: number; head?: string | null; gate?: string | null; lenses: [string, string][]; findings: { lenses: string[]; finding: string; answer: string | null; why?: string }[] }): void {
  tx(db, () => {
    db.query("INSERT INTO panel_rounds (id, run_id, task_id, stage, round_no, state, created_at, settled_at, design, gate_id, head_sha) VALUES (?1, ?2, ?3, ?4, ?5, 'settled', ?6, ?6, ?7, ?8, ?9)").run(
      id,
      RUN,
      TASK,
      opts.design ? "design" : "review",
      ++seq,
      opts.at,
      opts.design ? JSON.stringify({ page: "/x/design.html", spec: null, digest: "d" }) : null,
      opts.gate ?? null,
      opts.head === undefined ? "head0001" : opts.head,
    );
    for (const [lens, state] of opts.lenses) db.query("INSERT INTO panel_lenses (round_id, lens, role, def, state) VALUES (?1, ?2, 'reviewer', '{}', ?3)").run(id, lens, state);
    opts.findings.forEach((f, i) =>
      db.query("INSERT INTO panel_findings (round_id, id, lenses, file, line, severity, finding, evidence, answer, why) VALUES (?1, ?2, ?3, 'design.html', 1, 'major', ?4, 'seen', ?5, ?6)").run(id, `f${i + 1}`, JSON.stringify(f.lenses), f.finding, f.answer, f.why ?? null),
    );
  });
}

/** A closed review gate; `by` records a gate.changes event as `gate changes` and the validator do. */
function gate(id: string, opts: { stage: string; state: string; feedback?: string | null; by?: string; replacedBy?: string; at: number }): void {
  tx(db, () => {
    db.query("INSERT INTO gates (id, run_id, stage, kind, state, feedback, replaced_by, opened_at, closed_at) VALUES (?1, ?2, ?3, 'review', ?4, ?5, ?6, ?7, ?7)").run(id, RUN, opts.stage, opts.state, opts.feedback ?? null, opts.replacedBy ?? null, opts.at);
    if (opts.by) appendEvent(db, { source: "cli", kind: "gate.changes", runId: RUN, taskId: TASK, payload: { gate: id, stage: opts.stage, to: "design", by: opts.by }, ts: opts.at });
  });
}

/** A design review the validator passed, then a person's `gate reopen` with words, as gateReopen records it. */
function reopen(id: string, opts: { words: string; at: number }): void {
  gate(id, { stage: "design", state: "passed", at: opts.at });
  tx(db, () => appendEvent(db, { source: "cli", kind: "gate.reopened", runId: RUN, taskId: TASK, payload: { gate: id, stage: "design", by: "human", words: opts.words }, ts: opts.at + 5 }));
}

function seedDesign(): void {
  round("pr1", {
    design: true,
    at: 10,
    gate: "g1",
    lenses: [["design-rules", "done"], ["nothing-hidden", "done"], ["code-truth", "done"], ["claims", "failed"]],
    findings: [
      { lenses: ["nothing-hidden"], finding: "Revoke moves into the overflow menu", answer: "fixed", why: "kept Revoke on the row" },
      { lenses: ["design-rules"], finding: "The dashed status loses its mark", answer: "not-a-problem", why: "the mark stays" },
      { lenses: ["nothing-hidden", "code-truth"], finding: "Unknown port state is dropped from the row", answer: "fixed", why: "a cannot-tell chip" },
    ],
  });
  // A review panel round's findings are the build's own, never design claims.
  round("pr2", { design: false, at: 20, lenses: [["correctness", "done"]], findings: [{ lenses: ["correctness"], finding: "an off-by-one", answer: "fixed" }] });
  gate("g1", { stage: "design", state: "changes", feedback: "Two things:\n- Keep Revoke on the row\n  on phones too\n- Name the blind spot's reason", by: "leader", at: 30 });
  round("pr3", { design: true, at: 40, gate: "g2", lenses: [["design-rules", "done"], ["nothing-hidden", "done"]], findings: [{ lenses: ["design-rules"], finding: "a heading lost", answer: null }] });
  gate("g2", { stage: "design", state: "changes", feedback: "The spec misses the empty state.", by: "validator v4", at: 50 });
  // Not asks: a QA send-back, a promotion's close, a revival without words.
  gate("g3", { stage: "qa", state: "changes", feedback: "The button is off-screen.", by: "leader", at: 60 });
  gate("g4", { stage: "design", state: "changes", feedback: "promoted to a ship", at: 70 });
  gate("g5", { stage: "design", state: "changes", feedback: "replaced by run r9", replacedBy: "r9", at: 80 });
  gate("g6", { stage: "design", state: "changes", feedback: "Show the scan's owner.", replacedBy: "r8", at: 90 });
}

describe("the claims a task carries from its design", () => {
  test("each ask a design review sent back, then each design-panel finding answered fixed, numbered in order", () => {
    seedDesign();
    const { claims, cut } = carriedClaims(db, TASK);
    expect(cut).toBe(0);
    expect(claims.map((c) => c.text)).toEqual([
      "Design claim 1 (design review g1): the build does what the reviewer asked: Keep Revoke on the row on phones too",
      "Design claim 2 (design review g1): the build does what the reviewer asked: Name the blind spot's reason",
      "Design claim 3 (design review g2): the build does what the gate validator asked: The spec misses the empty state.",
      "Design claim 4 (design review g6): the build does what the reviewer asked: Show the scan's owner.",
      "Design claim 5 (design panel pr1 f1, nothing-hidden): the build does not have this problem: Revoke moves into the overflow menu; the design's fix: kept Revoke on the row",
      "Design claim 6 (design panel pr1 f3, nothing-hidden+code-truth): the build does not have this problem: Unknown port state is dropped from the row; the design's fix: a cannot-tell chip",
    ]);
    expect(claims.map((c) => [c.n, c.source])).toEqual([
      [1, "design-review"],
      [2, "design-review"],
      [3, "design-review"],
      [4, "design-review"],
      [5, "design-panel"],
      [6, "design-panel"],
    ]);
  });

  test("a person's gate reopen of a design review the validator passed is a send-back: its words become asks, in time order", () => {
    seedDesign();
    reopen("g7", { words: "1. move Revoke\n2. show the owner", at: 100 });
    // A QA review reopened is not a design review.
    gate("g8", { stage: "qa", state: "passed", at: 110 });
    tx(db, () => appendEvent(db, { source: "cli", kind: "gate.reopened", runId: RUN, taskId: TASK, payload: { gate: "g8", stage: "qa", by: "human", words: "fix the button" }, ts: 120 }));
    const texts = carriedClaims(db, TASK).claims.map((c) => c.text);
    expect(texts.slice(4, 6)).toEqual([
      "Design claim 5 (design review g7): the build does what the reviewer asked: move Revoke",
      "Design claim 6 (design review g7): the build does what the reviewer asked: show the owner",
    ]);
    expect(texts).toHaveLength(8);
    expect(texts.some((t) => t.includes("fix the button"))).toBe(false);
  });

  test("assumption: a reviewer's list is one ask per item, wrapped lines joined; plain words stay one ask", () => {
    expect(askedItems("Please:\n1. move Revoke\n2) show the reason\n   for each case\n\nThanks")).toEqual(["move Revoke", "show the reason for each case"]);
    expect(askedItems("Make the empty state friendlier.\nAnd shorter.")).toEqual(["Make the empty state friendlier. And shorter."]);
    expect(askedItems("   ")).toEqual([]);
  });

  test("assumption: at most 20 are carried, a reviewer's asks before panel findings, and the cut is counted", () => {
    round("pr1", { design: true, at: 10, lenses: [["claims", "done"]], findings: Array.from({ length: MAX_CARRIED + 3 }, (_, i) => ({ lenses: ["claims"], finding: `false claim ${i + 1}`, answer: "fixed" })) });
    gate("g1", { stage: "design", state: "changes", feedback: "- move Revoke\n- show the owner", by: "human", at: 30 });
    const carried = carriedClaims(db, TASK);
    expect(carried.claims).toHaveLength(MAX_CARRIED);
    expect(carried.cut).toBe(5);
    expect(carried.claims.slice(0, 2).map((c) => c.text)).toEqual([
      "Design claim 1 (design review g1): the build does what the reviewer asked: move Revoke",
      "Design claim 2 (design review g1): the build does what the reviewer asked: show the owner",
    ]);
    expect(carried.claims.at(-1)!.text).toStartWith("Design claim 20 (design panel pr1 f18, claims)");
    expect(carriedSection(carried, "verifier")).toContain("(5 more past these were not carried.)");
  });

  test("a task with no design records carries nothing and its task file has no section", () => {
    expect(carriedClaims(db, TASK)).toEqual({ claims: [], cut: 0 });
    expect(carriedSection({ claims: [], cut: 0 }, "verifier")).toBeNull();
  });
});

describe("who checks them", () => {
  test("a verifier stage if the workflow has one, else its QA stage, else nobody after the build", () => {
    expect(claimsCheckedBy(WF)).toBe("verifier");
    expect(claimsCheckedBy({ stages: [DESIGN, BUILD, QA, SHIP] })).toBe("qa");
    expect(claimsCheckedBy({ stages: [DESIGN, BUILD, SHIP] })).toBeNull();
  });

  test("the builder's task file lists them with who checks them; a verifier's carries them only in its round", () => {
    seedDesign();
    const config = loadConfig(h.home).config;
    const run = getRunWithPolicy(db, RUN)!;
    const built = taskFileText(db, run, config, stageTextContext(db, config, run).delivery, false);
    expect(built).toContain("### Acceptance claims from the design (6)");
    expect(built).toContain("A verifier stage tries to disprove each one in the running app");
    expect(built).toContain("- Design claim 5 (design panel pr1 f1, nothing-hidden)");
    db.query("UPDATE runs SET stage = 'verify' WHERE id = ?1").run(RUN);
    const verifying = getRunWithPolicy(db, RUN)!;
    expect(taskFileText(db, verifying, config, stageTextContext(db, config, verifying).delivery, false)).not.toContain("### Acceptance claims from the design");
  });

  test("assumption: where QA checks them, its checklist must cite each as (source: design claim N)", () => {
    const checklist = "1. The accent button (source: DESIGN.md Colours)\n2. Revoke on the row (source: design claim 1)\n3. Unknown state shown (source: the brief; design claim 3)\n";
    expect(missingDesignClaims(checklist, 3)).toEqual([2]);
    expect(qaChecklistProblems(checklist, 3)).toEqual([expect.stringContaining("does not carry design claim 2")]);
    expect(qaChecklistProblems(checklist, 1)).toEqual([]);
    expect(qaChecklistProblems(checklist)).toEqual([]);
    // A citation outside a numbered item, or not in a source, does not count.
    expect(missingDesignClaims("design claim 1\n1. a thing (source: brief) design claim 2\n", 2)).toEqual([1, 2]);
  });
});

describe("the verifier's round", () => {
  test("the brief's claims first, then the carried ones, ids continuing; the steps say where each came from", () => {
    seedDesign();
    const r = tx(db, () => createClaimRound(db, { id: RUN, task_id: TASK }, "verify", BRIEF, carriedClaims(db, TASK), { claims: [], cut: 0 }, 1_000));
    const claims = claimsOf(r);
    expect(claims.map((c) => `${c.id} ${c.source}`)).toEqual(["c1 requirements", "c2 design-review", "c3 design-review", "c4 design-review", "c5 design-review", "c6 design-panel", "c7 design-panel"]);
    expect(claims[1]!.text).toStartWith("Design claim 1 (design review g1)");
    expect(verifierInstructions(db, r)).toContain("Claims (1 from the brief, 6 from the design): ");
    expect(verifierInstructions(db, r)).not.toContain('under "derived"');
  });

  test("assumption: a brief with no claims of its own still asks for the verifier's own, beside the carried ones", () => {
    seedDesign();
    const carried = carriedClaims(db, TASK);
    const r = tx(db, () => createClaimRound(db, { id: RUN, task_id: TASK }, "verify", "Make it nicer.", { claims: carried.claims.slice(0, 1), cut: 0 }, { claims: [], cut: 0 }, 1_000));
    expect(claimsOf(r).map((c) => c.id)).toEqual(["c1"]);
    expect(r.note).toContain("the verifier states its own claims");
    expect(verifierInstructions(db, r)).toContain('state 1 to 5 of your own from its intent under "derived"');
    const reportDir = join(h.home, "report");
    const untestable = { verdict: "untestable", why: "a config line" };
    // Both are owed: the carried claim's verdict and at least one of the verifier's own.
    const refusal = (() => {
      try {
        parseClaimsFile(JSON.stringify({ claims: [{ id: "c1", ...untestable }] }), r, reportDir);
      } catch (error) {
        return error as FlowrynError;
      }
      throw new Error("expected a refusal");
    })();
    expect(refusal.message).toContain('"derived" needs 1 to 5 of your own');
    const judged = parseClaimsFile(JSON.stringify({ claims: [{ id: "c1", ...untestable }], derived: [{ claim: "The page is calmer", ...untestable }] }), r, reportDir);
    expect(judged.map((c) => `${c.id} ${c.source}`)).toEqual(["c1 design-review", "d1 derived"]);
  });
});

describe("whether the panel pays off", () => {
  test("the report counts a seeded set: designs, each lens's findings and answers, and the reviews after the panel", () => {
    seedDesign();
    const report = designPanelReport(db, "web", 0)!;
    expect(report.designs).toBe("1 design read by the panel (2 rounds); 1 lens call did not report");
    // The seeded lens rows carry no reply or spend: only the answered findings count.
    const quiet = { skipped: 0, rounds_with: { any: 0, blocker: 0, major: 0, minor: 0 }, cost_usd: 0 };
    expect(report.lenses).toEqual([
      { lens: "claims", read: 0, failed: 1, findings: 0, fixed: 0, not_a_problem: 0, unanswered: 0, ...quiet },
      { lens: "code-truth", read: 1, failed: 0, findings: 1, fixed: 1, not_a_problem: 0, unanswered: 0, ...quiet },
      { lens: "design-rules", read: 2, failed: 0, findings: 2, fixed: 0, not_a_problem: 1, unanswered: 1, ...quiet },
      { lens: "nothing-hidden", read: 2, failed: 0, findings: 2, fixed: 2, not_a_problem: 0, unanswered: 0, ...quiet },
    ]);
    // g1 (a person, two asks) and g2 (the validator) were opened by the panel's rounds; g6 had no panel round.
    expect(report.gate).toBe("2 design reviews opened after the panel: 1 sent back by a person (2 changes), 1 by the gate validator, 0 passed");
    // A pass the validator gave, reopened by a person with two asks, counts as sent back by a person, not passed.
    round("pr4", { design: true, at: 95, gate: "g7", lenses: [["design-rules", "done"]], findings: [] });
    reopen("g7", { words: "1. move Revoke\n2. show the owner", at: 100 });
    round("pr5", { design: true, at: 120, gate: "g9", lenses: [["design-rules", "done"]], findings: [] });
    gate("g9", { stage: "design", state: "passed", at: 130 });
    expect(designPanelReport(db, "web", 0)!.gate).toBe("4 design reviews opened after the panel: 2 sent back by a person (4 changes), 1 by the gate validator, 1 passed");
    // Outside the window, or for another project: nothing to report.
    expect(designPanelReport(db, "web", 1_000)).toBeNull();
    expect(designPanelReport(db, "other", 0)).toBeNull();
  });

  test("the review panel report counts per lens the rounds it ran, skipped and raised a finding in by severity, and its spend", () => {
    const reply = (...severities: string[]) => JSON.stringify(severities.map((severity, i) => ({ lens: "x", file: "a.go", line: i + 1, severity, finding: "f", evidence: "e" })));
    const lens = (roundId: string, name: string, state: string, findings: string | null, cost: number | null, role = "reviewer") =>
      db.query("INSERT INTO panel_lenses (round_id, lens, role, def, state, findings, cost_usd) VALUES (?1, ?2, ?3, '{}', ?4, ?5, ?6)").run(roundId, name, role, state, findings, cost);
    round("pr7", { design: false, at: 10, lenses: [], findings: [{ lenses: ["tests"], finding: "untested branch", answer: "fixed" }] });
    round("pr8", { design: false, at: 20, lenses: [], findings: [] });
    tx(db, () => {
      lens("pr7", "design-rules", "done", reply("major", "minor"), 1.004);
      lens("pr7", "tests", "done", reply("major"), 0.5);
      lens("pr7", "lead", "done", '"[]"', 0.3, "lead");
      lens("pr8", "design-rules", "skipped", null, null);
      lens("pr8", "tests", "failed", null, 0.2);
    });
    const report = reviewPanelReport(db, "web", 0)!;
    expect(report.changes).toBe("1 task reviewed by the panel (2 rounds); 1 lens call skipped by when_changed; 1 lens call did not report");
    expect(report.lenses).toEqual([
      { lens: "design-rules", read: 1, failed: 0, skipped: 1, rounds_with: { any: 1, blocker: 0, major: 1, minor: 1 }, findings: 0, fixed: 0, not_a_problem: 0, unanswered: 0, cost_usd: 1 },
      { lens: "tests", read: 1, failed: 1, skipped: 0, rounds_with: { any: 1, blocker: 0, major: 1, minor: 0 }, findings: 1, fixed: 1, not_a_problem: 0, unanswered: 0, cost_usd: 0.7 },
    ]);
    // A round settled before any lens was asked (a small change) is not a review: the report stays the same.
    round("pr9", { design: false, at: 30, head: null, lenses: [["maintainability", "queued"]], findings: [] });
    expect(reviewPanelReport(db, "web", 0)).toEqual(report);
    expect(reviewPanelReport(db, "web", 30)).toBeNull();
    // Design rounds are the design panel's, never counted here.
    expect(designPanelReport(db, "web", 0)).toBeNull();
    expect(reviewPanelReport(db, "web", 1_000)).toBeNull();
  });
});
