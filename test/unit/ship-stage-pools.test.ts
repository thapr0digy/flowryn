import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseConfig } from "../../src/config/config.ts";
import { DEFAULT_WORKFLOWS, forDelivery, workflowsConfig, type WorkflowDef } from "../../src/config/workflows.ts";
import { migrate, openDb, tx, type Db } from "../../src/db/db.ts";
import { getRunWithPolicy } from "../../src/lifecycle/runs.ts";
import { activateStage, neededPools, positionOf } from "../../src/lifecycle/stages.ts";
import { grantLeases, OverCapacity, runLeases } from "../../src/sched/pools.ts";

/**
 * A built-in ship stage holds a validation slot only when the run delivers through no-mistakes, whose
 * pipeline validates in it; a direct-PR or local-only ship holds none, and a [workflows] table's own
 * pools always hold (docs/notes/2026-12-02-ship-stages-take-rg.md).
 */

type Mode = "no-mistakes" | "direct-PR" | "local-only";

const root = realpathSync(mkdtempSync(join(tmpdir(), "fl-ship-pools-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const HOME = join(root, "home");
for (const dir of [join(HOME, "flowryn", "data"), join(HOME, "flowryn", "state")]) mkdirSync(dir, { recursive: true });
const BASE = `data_dir = ${JSON.stringify(join(HOME, "flowryn", "data"))}\nstate_dir = ${JSON.stringify(join(HOME, "flowryn", "state"))}\n`;
/** One validation slot, so a second run's ship stage finds it full. */
const ONE_SLOT = parseConfig(`${BASE}[capacity]\nvalidation = 1\n`, HOME);
const EXPLICIT = workflowsConfig(parseConfig(`${BASE}[workflows.mine]\nstages = [ { id = "build" }, { id = "ship", pools = ["validation"], gate = "merge" } ]\n`, HOME)).mine!;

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

/** A ship run whose ship stage waits to start, its workflow frozen as dispatch freezes it. */
function seed(runId: string, mode: Mode, opts: { workflow?: WorkflowDef; pendingLaunch?: string } = {}): void {
  const workflow = opts.workflow ?? DEFAULT_WORKFLOWS.fix!;
  const taskId = `web-${runId}`;
  const now = Date.now();
  db.query("INSERT INTO task_policy (task_id, project_id, kind, delivery_mode, yolo, workflow, created_at) VALUES (?1, 'web', 'ship', ?2, 0, ?3, ?4)").run(taskId, mode, workflow.id, now);
  db.query(
    `INSERT INTO runs (id, task_id, harness, harness_version, state, liveness, workflow, workflow_def, stage, stage_state, pending_launch, worktree_path, branch, base_sha, token_hash, started_at, updated_at)
     VALUES (?1, ?2, 'claude', '2.1.281', 'running', 'busy', ?3, ?4, 'ship', 'waiting', ?5, '/tmp/wt', 'fm/x', 'abc123', 'h', ?6, ?6)`,
  ).run(runId, taskId, workflow.id, JSON.stringify(workflow), opts.pendingLaunch ?? null, now);
}

function needs(runId: string): string[] {
  const run = getRunWithPolicy(db, runId)!;
  return neededPools(db, run, positionOf(db, run, run.kind));
}

describe("neededPools: a built-in ship stage", () => {
  test("takes the validation slot for a no-mistakes run only", () => {
    seed("r1", "no-mistakes");
    seed("r2", "direct-PR");
    seed("r3", "local-only");
    expect(needs("r1")).toEqual(["validation"]);
    expect(needs("r2")).toEqual([]);
    expect(needs("r3")).toEqual([]);
  });

  test("a direct-PR ship relaunching still takes its worker slot, and nothing else", () => {
    seed("r1", "direct-PR", { pendingLaunch: "relaunch" });
    expect(needs("r1")).toEqual(["worker"]);
  });

  test("the mode is read as the task has it now: a per-task override to direct-PR drops the slot", () => {
    seed("r1", "no-mistakes");
    db.query("UPDATE task_policy SET delivery_mode = 'direct-PR' WHERE task_id = 'web-r1'").run();
    expect(needs("r1")).toEqual([]);
  });

  test("every reader of the run's workflow sees the same pools: the stage text names no slot", () => {
    seed("r1", "direct-PR");
    const run = getRunWithPolicy(db, "r1")!;
    expect(positionOf(db, run, run.kind).stage.pools).toEqual([]);
  });
});

describe("explicit pools win", () => {
  test("a [workflows] table that names validation on ship keeps it for every mode", () => {
    expect(EXPLICIT.stages[1]!.no_mistakes_pools).toBeUndefined();
    seed("r1", "direct-PR", { workflow: EXPLICIT });
    seed("r2", "local-only", { workflow: EXPLICIT });
    expect(needs("r1")).toEqual(["validation"]);
    expect(needs("r2")).toEqual(["validation"]);
  });

  test("a workflow frozen before the marker existed keeps its slot", () => {
    const old: WorkflowDef = { ...DEFAULT_WORKFLOWS.fix!, stages: DEFAULT_WORKFLOWS.fix!.stages.map(({ no_mistakes_pools: _, ...s }) => s) };
    seed("r1", "direct-PR", { workflow: old });
    expect(needs("r1")).toEqual(["validation"]);
  });

  test("forDelivery leaves the workflow as it is for no-mistakes and for an unknown mode", () => {
    const wf = DEFAULT_WORKFLOWS.feature!;
    expect(forDelivery(wf, "no-mistakes")).toBe(wf);
    expect(forDelivery(wf, null)).toBe(wf);
    expect(forDelivery(DEFAULT_WORKFLOWS.draft!, "direct-PR")).toBe(DEFAULT_WORKFLOWS.draft!);
    expect(forDelivery(wf, "direct-PR").stages.map((s) => s.pools)).toEqual([[], [], []]);
  });
});

describe("activateStage: a full validation pool", () => {
  test("holds a no-mistakes ship back but starts a direct-PR or local-only one", () => {
    seed("r0", "no-mistakes");
    tx(db, () => grantLeases(db, "r0", "web-r0", "ship", ["validation"], { validation: 1 }, 1));
    seed("r1", "no-mistakes");
    seed("r2", "direct-PR");
    seed("r3", "local-only");
    expect(() => tx(db, () => activateStage(db, ONE_SLOT, getRunWithPolicy(db, "r1")!, 2))).toThrow(OverCapacity);
    for (const runId of ["r2", "r3"]) {
      tx(db, () => activateStage(db, ONE_SLOT, getRunWithPolicy(db, runId)!, 2));
      expect(getRunWithPolicy(db, runId)!.stage_state).toBe("active");
      expect(runLeases(db, runId)).toEqual([]);
    }
  });
});
