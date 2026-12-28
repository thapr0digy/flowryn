import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FlowrynError } from "../../src/api/errors.ts";
import type { HandlerCtx } from "../../src/api/verbs.ts";
import { parseConfig, type FlowrynConfig } from "../../src/config/config.ts";
import { migrate, openDb, type Db } from "../../src/db/db.ts";
import { handoffsOf } from "../../src/lifecycle/handoffs.ts";
import { askPremise, premiseOwed } from "../../src/lifecycle/premise.ts";
import { getRunWithPolicy } from "../../src/lifecycle/runs.ts";
import { DEFAULT_WORKFLOWS, type WorkflowDef } from "../../src/config/workflows.ts";
import { beginLastStage, deliveryHandoff, deliveryStages, recordStageDelivered, smallChangeSkips, startPooledStages } from "../../src/lifecycle/stages.ts";

/**
 * `stage begin <last stage>`, and a direct-PR or local-only `deliver`, from a build stage owe
 * the same handoff as `stage done` (docs/notes/2026-11-05-workers-get-rich-hx.md, "Handoffs"):
 * refused without one, stored under the build stage with its stage event when given.
 */

const root = realpathSync(mkdtempSync(join(tmpdir(), "fl-begin-handoff-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const HOME = join(root, "home");
for (const dir of [join(HOME, "flowryn", "data"), join(HOME, "flowryn", "state")]) mkdirSync(dir, { recursive: true });
const BASE = `data_dir = ${JSON.stringify(join(HOME, "flowryn", "data"))}\nstate_dir = ${JSON.stringify(join(HOME, "flowryn", "state"))}\n`;
const ENFORCED = parseConfig(`${BASE}[briefs]\nenforce = true\n`, HOME);
const LOOSE = parseConfig(`${BASE}[briefs]\nenforce = false\n`, HOME);

const HANDOFF = "## Done\nBuilt the cache.\n\n## Deviations\nNone.\n\n## Risks\nThe cache grows without bound.";
const REPRO = "## Repro\nCommand: bun test test/cache.test.ts\nBefore:\n```\n(fail) the ttl is one minute\n```\nAfter:\n```\n(pass) the ttl is one minute\n```";
const FIX_HANDOFF = `${HANDOFF}\n\n${REPRO}`;
/** The fix workflow as runs opened before the bug-fix skill were frozen with it. */
const OLD_FIX: WorkflowDef = { ...DEFAULT_WORKFLOWS.fix!, stages: DEFAULT_WORKFLOWS.fix!.stages.map((s) => (s.id === "build" ? { ...s, skill: null } : s)) };
const RUN = "r01BEGIN";
const TASK = "web-cache-b1";

let db: Db;
let dbDir: string;

beforeEach(() => {
  dbDir = mkdtempSync(join(root, "db-"));
  db = openDb(join(dbDir, "flowryn.db"));
  migrate(db);
  db.query("INSERT INTO projects (id, repo_url, path, default_branch, delivery_mode) VALUES ('web', '', '/tmp/web', 'main', 'no-mistakes')").run();
});

afterEach(() => {
  db.close();
  rmSync(dbDir, { recursive: true, force: true });
});

/** A no-mistakes ship in its workflow's build stage; `startedAt` 0 is a run from before the rich-briefs migration. */
type Mode = "no-mistakes" | "direct-PR" | "local-only";

function seed(workflow: "feature" | "fix" | "pooled", opts: { startedAt?: number; stage?: string; stageState?: string; mode?: Mode; workflowDef?: WorkflowDef } = {}): void {
  const now = Date.now();
  db.query("INSERT INTO task_policy (task_id, project_id, kind, delivery_mode, yolo, workflow, created_at) VALUES (?1, 'web', 'ship', ?2, 0, ?3, ?4)").run(TASK, opts.mode ?? "no-mistakes", workflow, now);
  db.query(
    `INSERT INTO runs (id, task_id, harness, harness_version, state, liveness, workflow, workflow_def, stage, stage_state, worktree_path, branch, base_sha, token_hash, started_at, updated_at)
     VALUES (?1, ?2, 'claude', '2.1.281', 'running', 'busy', ?3, ?8, ?4, ?5, '/tmp/wt', 'fm/x', 'abc123', 'h', ?6, ?7)`,
  ).run(RUN, TASK, workflow, opts.stage ?? "build", opts.stageState ?? "active", opts.startedAt ?? now + 1000, now, opts.workflowDef ? JSON.stringify(opts.workflowDef) : null);
}

/**
 * The built-in feature workflow as a [workflows] table that names its ship's validation slot: explicit pools hold
 * for every delivery mode, whereas the built-in ship holds none for direct-PR and local-only
 * (docs/notes/2026-12-02-ship-stages-take-rg.md).
 */
const POOLED_FEATURE: WorkflowDef = { ...DEFAULT_WORKFLOWS.feature!, stages: DEFAULT_WORKFLOWS.feature!.stages.map(({ no_mistakes_pools: _, ...s }) => s) };

/** The run's change as git shows it: a one-line fix, too small for the fix workflow's review panel (src/panel/route.ts). */
const ONE_LINE_DIFF = "diff --git a/src/cache.ts b/src/cache.ts\n--- a/src/cache.ts\n+++ b/src/cache.ts\n@@ -1 +1 @@\n-const ttl = 1;\n+const ttl = 60;\n";
const git = async (args: string[]) => ({ code: 0, stdout: args[0] === "merge-base" ? "abc123\n" : args.includes("--shortstat") ? " 1 file changed\n" : ONE_LINE_DIFF, stderr: "" });

function ctxFor(config: FlowrynConfig): HandlerCtx {
  const grantNow = async (runId: string) => {
    db.query("UPDATE runs SET stage_state = 'active', waiting_since = NULL, stage_started_at = ?2 WHERE id = ?1 AND stage_state = 'waiting'").run(runId, Date.now());
    return true;
  };
  const sched = { grantNow, kick: () => {} };
  return { db, config: () => config, now: () => Date.now(), via: "socket", caller: { role: "worker", runId: RUN, taskId: TASK }, sched, delivery: { git } } as unknown as HandlerCtx;
}

async function refusal(promise: Promise<unknown>): Promise<FlowrynError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof FlowrynError) return error;
    throw error;
  }
  throw new Error("expected a refusal");
}

function stageOf(): { stage: string; stage_state: string } {
  return db.query("SELECT stage, stage_state FROM runs WHERE id = ?1").get(RUN) as { stage: string; stage_state: string };
}

function doneEvents(): Record<string, unknown>[] {
  return (db.query("SELECT payload FROM events WHERE kind = 'stage.done' ORDER BY seq").all() as { payload: string }[]).map((r) => JSON.parse(r.payload) as Record<string, unknown>);
}

function reproStated(): Record<string, unknown>[] {
  return (db.query("SELECT payload FROM events WHERE kind = 'repro.stated' ORDER BY seq").all() as { payload: string }[]).map((r) => JSON.parse(r.payload) as Record<string, unknown>);
}

/** The fix workflow's build ends with a ## Repro section (src/lifecycle/repro.ts, docs/notes/2026-12-28-reproduce-first-fix.md). */
describe("the fix workflow's build shows its repro", () => {
  test("refused without a handoff, naming the section; nothing moves", async () => {
    seed("fix");
    const error = await refusal(beginLastStage(ctxFor(ENFORCED), RUN, "review"));
    expect(error.code).toBe("handoff_invalid");
    expect(error.help).toContain("a ## Repro section");
    expect(error.help).toContain("--handoff-file");
    expect(stageOf()).toEqual({ stage: "build", stage_state: "active" });
  });

  test("refused without ## Repro, with every problem and the three forms; nothing is kept or recorded", async () => {
    seed("fix");
    const error = await refusal(beginLastStage(ctxFor(ENFORCED), RUN, "ship", "## Done\nFixed.\n\n## Risks\nNone."));
    expect(error.message).toContain("Deviations");
    expect(error.message).toContain("missing section: ## Repro");
    for (const form of ['"Command:"', '"Not reproduced: ', '"Not a bug: ']) expect(error.help).toContain(form);
    expect(stageOf().stage).toBe("build");
    expect(handoffsOf(db, TASK)).toEqual([]);
    expect(reproStated()).toEqual([]);
  });

  test.each([
    ["reproduced", REPRO],
    ["not_reproduced", "## Repro\nNot reproduced: 200 runs under load"],
    ["not_a_bug", "## Repro\nNot a bug: a docs refresh"],
  ])("%s passes and is recorded once, without its output", async (outcome, section) => {
    seed("fix");
    await beginLastStage(ctxFor(ENFORCED), RUN, "ship", `${HANDOFF}\n\n${section}`);
    expect(reproStated()).toEqual([{ stage: "build", outcome }]);
  });

  test("owed again each time the build ends, as after a review sent it back", async () => {
    seed("fix");
    await beginLastStage(ctxFor(ENFORCED), RUN, "ship", FIX_HANDOFF);
    db.query("UPDATE runs SET stage = 'build', stage_state = 'active' WHERE id = ?1").run(RUN);
    expect((await refusal(beginLastStage(ctxFor(ENFORCED), RUN, "ship", HANDOFF))).message).toContain("missing section: ## Repro");
    await beginLastStage(ctxFor(ENFORCED), RUN, "ship", FIX_HANDOFF);
    expect(reproStated()).toHaveLength(2);
  });

  test("a flowryn-build-test stage, and [briefs] enforce off, owe no ## Repro", async () => {
    seed("feature");
    await beginLastStage(ctxFor(ENFORCED), RUN, "ship", HANDOFF);
    db.query("DELETE FROM runs").run();
    db.query("DELETE FROM task_policy").run();
    seed("fix");
    await beginLastStage(ctxFor(LOOSE), RUN, "ship", HANDOFF);
    expect(reproStated()).toEqual([]);
  });

  test("a premise owed too: one refusal names the problems of both, and its hint both sections", async () => {
    seed("fix");
    askPremise(db, { id: RUN, task_id: TASK }, "`bun test`", "decline", Date.now());
    const error = await refusal(beginLastStage(ctxFor(ENFORCED), RUN, "ship", HANDOFF));
    expect(error.message).toContain("missing section: ## Premise");
    expect(error.message).toContain("missing section: ## Repro");
    expect(error.help).toContain("add a ## Premise section");
    expect(error.help).toContain("a ## Repro section");
    expect((await refusal(beginLastStage(ctxFor(ENFORCED), RUN, "ship"))).help).toContain("a ## Repro section");
  });
});

describe("stage begin from a build stage", () => {
  test("refuses without a handoff, with stage done's error shape, and nothing moves", async () => {
    seed("feature");
    const error = await refusal(beginLastStage(ctxFor(ENFORCED), RUN, "ship"));
    expect(error.code).toBe("handoff_invalid");
    expect(error.message).toBe("stage build ends with a handoff to the next stage: what you did, deviations from the spec and why, open risks");
    expect(error.help).toContain('$FLOWRYN_BIN stage begin ship --handoff-file "$TMPDIR/handoff.md"');
    expect(stageOf()).toEqual({ stage: "build", stage_state: "active" });
    expect(doneEvents()).toEqual([]);
    expect(handoffsOf(db, TASK)).toEqual([]);
  });

  test("keeps a given handoff under stage build, on its stage.done event", async () => {
    seed("feature");
    expect(await beginLastStage(ctxFor(ENFORCED), RUN, "ship", HANDOFF)).toEqual({ handoffIgnored: false });
    expect(stageOf().stage).toBe("ship");
    const kept = handoffsOf(db, TASK);
    expect(kept.map((h) => [h.stage, h.run_id, h.text])).toEqual([["build", RUN, HANDOFF]]);
    const id = (db.query("SELECT id FROM stage_handoffs").get() as { id: number }).id;
    expect(doneEvents()).toEqual([expect.objectContaining({ stage: "build", for: "begin", next: "ship", handoff: id })]);
  });

  test("refuses an incomplete handoff with every problem, and nothing moves", async () => {
    seed("feature");
    const error = await refusal(beginLastStage(ctxFor(ENFORCED), RUN, "ship", "## Done\nBuilt it."));
    expect(error.code).toBe("handoff_invalid");
    expect(error.message).toContain("Deviations");
    expect(error.message).toContain("Risks");
    expect(stageOf().stage).toBe("build");
  });

  test("assumption: a run started before the rich-briefs migration owes no handoff on this path either", async () => {
    seed("feature", { startedAt: 0 });
    await beginLastStage(ctxFor(ENFORCED), RUN, "ship");
    expect(stageOf().stage).toBe("ship");
    expect(handoffsOf(db, TASK)).toEqual([]);
  });

  test("[briefs] enforce off owes none, and still keeps one that is given", async () => {
    seed("feature");
    await beginLastStage(ctxFor(LOOSE), RUN, "ship", HANDOFF);
    expect(handoffsOf(db, TASK).map((h) => h.stage)).toEqual(["build"]);
  });

  test("a build stage without a build skill (a fix run frozen before the bug-fix skill) owes none", async () => {
    seed("fix", { workflowDef: OLD_FIX });
    await beginLastStage(ctxFor(ENFORCED), RUN, "ship");
    expect(stageOf().stage).toBe("ship");
    expect(doneEvents()).toEqual([expect.not.objectContaining({ handoff: expect.anything() })]);
  });

  test("a one-line fix passes its review, with its handoff kept under build", async () => {
    seed("fix");
    await beginLastStage(ctxFor(ENFORCED), RUN, "ship", FIX_HANDOFF);
    expect(stageOf().stage).toBe("ship");
    expect(handoffsOf(db, TASK).map((h) => [h.stage, h.text])).toEqual([["build", FIX_HANDOFF]]);
    expect(db.query("SELECT payload FROM events WHERE kind = 'panel.skipped'").all().map((r) => JSON.parse((r as { payload: string }).payload))).toEqual([{ stage: "review", why: "2 code lines changed, under 10" }]);
  });

  test("a repeat call once the last stage has started keeps nothing new, and says so", async () => {
    seed("feature", { stage: "ship" });
    expect(await beginLastStage(ctxFor(ENFORCED), RUN, "ship", HANDOFF)).toEqual({ handoffIgnored: true });
    expect(handoffsOf(db, TASK)).toEqual([]);
    expect(doneEvents()).toEqual([]);
    const error = await refusal(beginLastStage(ctxFor(ENFORCED), RUN, "ship", "not a handoff"));
    expect(error.code).toBe("handoff_invalid");
  });
});

const DELIVERY: Record<"direct-PR" | "local-only", string> = { "direct-PR": "$FLOWRYN_BIN deliver --pr <url>", "local-only": "$FLOWRYN_BIN deliver --local" };

describe("a delivery straight from a build stage", () => {
  for (const mode of ["direct-PR", "local-only"] as const) {
    test(`${mode}: the built-in ship stage holds no slot, so the delivery starts no stage and ends build itself`, async () => {
      seed("feature", { mode });
      expect(await startPooledStages(ctxFor(ENFORCED), RUN)).toEqual({ handoffKept: false });
      expect(stageOf()).toEqual({ stage: "build", stage_state: "active" });
      expect(deliveryStages(db, getRunWithPolicy(db, RUN)!)).toEqual(["ship"]);
    });

    test(`${mode}: the pooled ship stage it starts is refused without a handoff, and nothing moves`, async () => {
      seed("feature", { mode, workflowDef: POOLED_FEATURE });
      const error = await refusal(startPooledStages(ctxFor(ENFORCED), RUN));
      expect(error.code).toBe("handoff_invalid");
      expect(error.message).toBe("stage build ends with a handoff to the next stage: what you did, deviations from the spec and why, open risks");
      expect(error.help).toContain(`${DELIVERY[mode]} --handoff-file "$TMPDIR/handoff.md"`);
      expect(stageOf()).toEqual({ stage: "build", stage_state: "active" });
      expect(doneEvents()).toEqual([]);
    });

    test(`${mode}: a given handoff is kept under build, on the stage.done event of the stage it ends`, async () => {
      seed("feature", { mode, workflowDef: POOLED_FEATURE });
      await startPooledStages(ctxFor(ENFORCED), RUN, HANDOFF);
      expect(stageOf().stage).toBe("ship");
      expect(handoffsOf(db, TASK).map((h) => [h.stage, h.text])).toEqual([["build", HANDOFF]]);
      const id = (db.query("SELECT id FROM stage_handoffs").get() as { id: number }).id;
      expect(doneEvents()).toEqual([expect.objectContaining({ stage: "build", for: "deliver", next: "ship", handoff: id })]);
      // The redelivery from ship, once it has started, owes none and keeps nothing new.
      expect(deliveryHandoff(ctxFor(ENFORCED), getRunWithPolicy(db, RUN)!, HANDOFF)).toBeNull();
    });

    test(`${mode}: a delivery that ends build at once (no pooled stage between) keeps it on stage.delivered`, () => {
      seed("feature", { mode });
      const run = getRunWithPolicy(db, RUN)!;
      expect(() => deliveryHandoff(ctxFor(ENFORCED), run, undefined)).toThrow(expect.objectContaining({ code: "handoff_invalid" }));
      const handoff = deliveryHandoff(ctxFor(ENFORCED), run, HANDOFF);
      expect(handoff).toEqual({ stage: "build", text: HANDOFF });
      recordStageDelivered(db, run, ["build", "ship"], Date.now(), handoff);
      const id = (db.query("SELECT id FROM stage_handoffs").get() as { id: number }).id;
      const delivered = db.query("SELECT payload FROM events WHERE kind = 'stage.delivered'").get() as { payload: string };
      expect(JSON.parse(delivered.payload)).toMatchObject({ stage: "ship", handoff: id });
      expect(handoffsOf(db, TASK).map((h) => h.stage)).toEqual(["build"]);
    });
  }

  test("assumption: a run started before the rich-briefs migration owes no handoff when it delivers either", async () => {
    seed("feature", { mode: "local-only", startedAt: 0, workflowDef: POOLED_FEATURE });
    await startPooledStages(ctxFor(ENFORCED), RUN);
    expect(stageOf().stage).toBe("ship");
    expect(handoffsOf(db, TASK)).toEqual([]);
  });

  test("a configured workflow with two pooled stages after build keeps the handoff once, under build", async () => {
    const step = (id: string, extra: Partial<WorkflowDef["stages"][number]> = {}) => ({ id, skill: null, gate: "none" as const, pools: ["validation"], fresh: false, ...extra });
    const workflowDef: WorkflowDef = { id: "pooled", stages: [step("build", { skill: "flowryn-build-test", pools: [] }), step("a"), step("ship", { gate: "merge" })] };
    seed("pooled", { mode: "direct-PR", workflowDef });
    expect(await startPooledStages(ctxFor(ENFORCED), RUN, HANDOFF)).toEqual({ handoffKept: true });
    expect(stageOf().stage).toBe("ship");
    expect(handoffsOf(db, TASK).map((h) => [h.stage, h.text])).toEqual([["build", HANDOFF]]);
    const id = (db.query("SELECT id FROM stage_handoffs").get() as { id: number }).id;
    expect(doneEvents()).toEqual([
      expect.objectContaining({ stage: "build", next: "a", handoff: id }),
      expect.not.objectContaining({ handoff: expect.anything() }),
    ]);
    expect(doneEvents()[1]).toMatchObject({ stage: "a", next: "ship" });
  });

  test("the fix workflow's build owes its repro when it delivers, recorded only when the call commits; a one-line fix passes its review", async () => {
    seed("fix", { mode: "direct-PR" });
    const small = await smallChangeSkips(ctxFor(ENFORCED), RUN);
    expect([...small]).toEqual([["review", "2 code lines changed, under 10"]]);
    const run = getRunWithPolicy(db, RUN)!;
    expect(() => deliveryHandoff(ctxFor(ENFORCED), run, undefined)).toThrow(expect.objectContaining({ code: "handoff_invalid" }));
    expect(() => deliveryHandoff(ctxFor(ENFORCED), run, HANDOFF)).toThrow(expect.objectContaining({ message: expect.stringContaining("missing section: ## Repro") }));
    expect(deliveryHandoff(ctxFor(ENFORCED), run, FIX_HANDOFF)).toEqual({ stage: "build", text: FIX_HANDOFF });
    expect(reproStated()).toEqual([]);
    deliveryHandoff(ctxFor(ENFORCED), run, FIX_HANDOFF, Date.now());
    expect(reproStated()).toEqual([{ stage: "build", outcome: "reproduced" }]);
    expect(deliveryStages(db, getRunWithPolicy(db, RUN)!, small)).toEqual(["review", "ship"]);
  });

  test("the fix workflow's review is passed only with the small-change verdict", () => {
    seed("fix", { mode: "direct-PR" });
    expect(() => deliveryStages(db, getRunWithPolicy(db, RUN)!)).toThrow(expect.objectContaining({ code: "wrong_stage" }));
    expect(stageOf()).toEqual({ stage: "build", stage_state: "active" });
  });
});

/**
 * A repeat's send-back asked for the premise of the last fix (src/lifecycle/premise.ts,
 * docs/notes/2026-12-17-a-repeat-failure-67.md): the next handoff must carry its ## Premise section.
 */
describe("a premise a repeat's send-back asked for", () => {
  const PREMISE = "## Premise\nPremise: the cache key is stable across restarts\nTest: bun test test/cache.test.ts -t restart\nResult: the key changes; the premise was wrong\nFix: key by content hash";
  const ask = () => askPremise(db, { id: RUN, task_id: TASK }, "`bun test`", "decline", Date.now());
  const stated = () => (db.query("SELECT payload FROM events WHERE kind = 'premise.stated'").all() as { payload: string }[]).map((r) => JSON.parse(r.payload) as Record<string, unknown>);

  test("stage begin is refused without it, naming the repeat and the section, and nothing moves", async () => {
    seed("feature");
    ask();
    const missing = await refusal(beginLastStage(ctxFor(ENFORCED), RUN, "ship", HANDOFF));
    expect(missing.code).toBe("handoff_invalid");
    expect(missing.message).toContain("missing section: ## Premise (Premise:, Test:, Result:, Fix:)");
    expect(missing.help).toContain("`bun test` failed again after a fix: add a ## Premise section");
    const slot = await refusal(beginLastStage(ctxFor(ENFORCED), RUN, "ship", `${HANDOFF}\n\n${PREMISE.replace("Result: the key changes; the premise was wrong", "Result: {{what it showed}}")}`));
    expect(slot.message).toContain('## Premise "Result:" is empty; write it');
    expect(stageOf().stage).toBe("build");
    expect(stated()).toEqual([]);
  });

  test("a build that owes no handoff of its own (a fix run frozen before the bug-fix skill) owes one now", async () => {
    seed("fix", { workflowDef: OLD_FIX });
    ask();
    const error = await refusal(beginLastStage(ctxFor(ENFORCED), RUN, "ship"));
    expect(error.message).toBe("your send-back asked for the premise of your last fix (`bun test` failed again after it): state it in a handoff");
    expect(error.help).toContain('then $FLOWRYN_BIN stage begin ship --handoff-file "$TMPDIR/handoff.md"');
  });

  test("assumption: a ## Premise heading inside a fenced block is text, not the section", async () => {
    seed("feature");
    ask();
    const error = await refusal(beginLastStage(ctxFor(ENFORCED), RUN, "ship", `${HANDOFF}\n\n\`\`\`\n${PREMISE}\n\`\`\``));
    expect(error.message).toContain("missing section: ## Premise");
  });

  test("with it the stage begins, the premise is recorded, and nothing more is owed", async () => {
    seed("feature");
    ask();
    await beginLastStage(ctxFor(ENFORCED), RUN, "ship", `${HANDOFF}\n\n${PREMISE}`);
    expect(stageOf().stage).toBe("ship");
    expect(stated()).toEqual([{ what: "`bun test`", premise: PREMISE.replace("## Premise\n", "") }]);
    expect(premiseOwed(db, RUN)).toBeNull();
  });

  test("assumption: a redelivery from the last stage (checked, not kept) owes it too, and records it only when the call commits", () => {
    seed("feature", { stage: "ship", mode: "direct-PR" });
    ask();
    const run = getRunWithPolicy(db, RUN)!;
    expect(() => deliveryHandoff(ctxFor(ENFORCED), run, undefined)).toThrow(expect.objectContaining({ code: "handoff_invalid" }));
    expect(deliveryHandoff(ctxFor(ENFORCED), run, `${HANDOFF}\n\n${PREMISE}`)).toBeNull();
    expect(stated()).toEqual([]);
    expect(deliveryHandoff(ctxFor(ENFORCED), run, `${HANDOFF}\n\n${PREMISE}`, Date.now())).toBeNull();
    expect(stated()).toHaveLength(1);
    expect(deliveryHandoff(ctxFor(ENFORCED), run, undefined)).toBeNull();
  });
});
