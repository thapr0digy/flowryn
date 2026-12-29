import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FlowrynError } from "../../src/api/errors.ts";
import { openExplanations } from "../../src/attention/explanations.ts";
import { parseConfig, type FlowrynConfig } from "../../src/config/config.ts";
import { capacityConfig, DEFAULT_WORKFLOWS, workflowsConfig, type StageDef } from "../../src/config/workflows.ts";
import { contractRevision } from "../../src/contracts/revision.ts";
import { migrate, openDb, tx, type Db } from "../../src/db/db.ts";
import { getRunWithPolicy } from "../../src/lifecycle/runs.ts";
import { onSafeguardStop } from "../../src/lifecycle/safeguard.ts";
import { sendBack } from "../../src/lifecycle/send-back.ts";
import { createSteer } from "../../src/lifecycle/steers.ts";
import { GATE_VERBS } from "../../src/policy/gates.ts";
import type { HandlerCtx } from "../../src/api/verbs.ts";
import { grantWeight, neededPools, positionOf, slotPool } from "../../src/lifecycle/stages.ts";
import { holdsFor, hostNeeds, type HostHold, type HostVerdict } from "../../src/sched/host.ts";
import { FREED_AT_DELIVERY, FREED_FOR_WORKER, FREED_WHILE_HELD, freeHeldWorkers, MOVED_TO_WORKER, releaseLeases, workerSlot, workersToRetire } from "../../src/sched/pools.ts";
import { Scheduler } from "../../src/sched/scheduler.ts";
import { capacityView } from "../../src/sched/verbs.ts";
import { SEES_ALL } from "../../src/leader/scope.ts";
import { hostRefusal } from "../../src/sched/wait-reasons.ts";

/**
 * Research slots (docs/notes/2026-12-11-research-scouts-take-we.md): a scout's stage, or a design stage, takes its
 * worker slot from the `research` pool, outside `[capacity] worker` and the project's `max_workers`, and its host
 * check waits only on memory and a failed reading. Driven through the real scheduler with the account, harness and
 * host checks stood in, as test/unit/project-worker-limit.test.ts does.
 */

const HOME = "/tmp/fw-research-pool";
const CONFIG = (extra = "") => `[tools]\nclaude = "/bin/true"\n[capacity]\nworker = 1\n${extra}`;

let dir: string;
let db: Db;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "fw-research-"));
  db = openDb(join(dir, "flowryn.db"));
  migrate(db);
  tx(db, () => {
    for (const p of ["web", "api"]) db.query("INSERT INTO projects (id, repo_url, path, default_branch, delivery_mode) VALUES (?1, '', ?2, 'main', 'local-only')").run(p, join(dir, p));
    db.query("INSERT INTO harness_contracts (harness, version, revision, passed_at) VALUES ('claude', '1', ?1, 0)").run(contractRevision("claude"));
  });
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

interface RunSeed {
  project?: string;
  kind?: "scout" | "ship";
  workflow?: string;
  stage?: string;
  /** The launch the run waits for; null: a live worker waiting for its next stage. */
  launch?: "fresh" | "resume" | "relaunch" | null;
  at?: number;
  delivery?: "local-only" | "no-mistakes";
}

/** A run waiting for a grant: a scout's first launch by default. */
function waiting(run: string, seed: RunSeed = {}): void {
  const { project = "web", kind = "scout", workflow = kind === "scout" ? "scout" : "auto", stage = kind === "scout" ? "investigate" : "build", launch = "fresh", at = 1, delivery = "local-only" } = seed;
  const task = run.replace("r", "t");
  tx(db, () => {
    db.query("INSERT INTO task_policy (task_id, project_id, kind, delivery_mode, yolo, workflow, created_at) VALUES (?1, ?2, ?3, ?5, 0, ?4, 0)").run(task, project, kind, workflow, delivery);
    db.query(
      `INSERT INTO runs (id, task_id, harness, harness_version, model, state, liveness, workflow, stage, agent_session, worktree_path, branch, base_sha,
         token_hash, started_at, updated_at, stage_state, waiting_since, pending_launch)
       VALUES (?1, ?2, 'claude', '1', 'opus', 'launching', ?5, ?7, ?8, 'sess', ?3, 'b', 'abc', 'h', ?4, ?4, 'waiting', ?4, ?6)`,
    ).run(run, task, join(dir, task), at, launch === null ? "busy" : "starting", launch, workflow, stage);
  });
}

/** A run with a live worker on a slot of `pool`, its stage active. */
function holding(run: string, pool: "worker" | "research", seed: RunSeed = {}): void {
  waiting(run, { ...seed, launch: null });
  tx(db, () => {
    db.query("UPDATE runs SET stage_state = 'active', waiting_since = NULL WHERE id = ?1").run(run);
    db.query("INSERT INTO pool_leases (pool, run_id, stage, granted_at) VALUES (?1, ?2, 'x', 0)").run(pool, run);
  });
}

const now = () => 1_000_000;

const OK: HostVerdict = { ok: true, sample: null, reason: "ok", holds: [] };

/** A host verdict holding on `holds`, each with its own problem, as judgeHost writes them. */
function failing(...holds: HostHold[]): HostVerdict {
  const problems = Object.fromEntries(holds.map((h) => [h, `${h} over its line`]));
  return { ok: false, sample: null, reason: holds.map((h) => problems[h]).join("; "), holds, problems };
}

function schedulerFor(launches: string[], host: HostVerdict, config: FlowrynConfig): Scheduler {
  return new Scheduler({
    db,
    config: () => config,
    now,
    log: () => {},
    launch: (runId, mode) => {
      launches.push(`${runId}:${mode}`);
      db.query("UPDATE runs SET pending_launch = NULL WHERE id = ?1").run(runId);
    },
    isLaunching: () => false,
    exitWorker: async () => ({ ok: true }),
    closeWorkspace: async () => {},
    notify: () => {},
    startDeps: { db, config: () => config, runtime: () => null, harnessVersion: async () => "1", git: async () => null, signIn: async () => null, now },
    kickJournal: () => {},
    host: async () => host,
    quota: async () => ({ state: "known", percent: 80, window: "five_hour", resets_at: null }),
  });
}

async function pass(host: HostVerdict = OK, config: FlowrynConfig = parseConfig(CONFIG(), HOME)): Promise<string[]> {
  const launches: string[] = [];
  const s = schedulerFor(launches, host, config);
  await s.passNow();
  await s.stop();
  return launches;
}

const rules = (id: string) => openExplanations(db, id).map((r) => r.rule);
const reasons = (id: string) => openExplanations(db, id).map((r) => r.reason);
const liveSlots = (id: string) => (db.query("SELECT pool FROM pool_leases WHERE run_id = ?1 AND released_at IS NULL ORDER BY id").all(id) as { pool: string }[]).map((r) => r.pool);
const stageState = (id: string) => (db.query("SELECT stage_state FROM runs WHERE id = ?1").get(id) as { stage_state: string }).stage_state;
const run = (id: string) => getRunWithPolicy(db, id)!;
const poolCount = (pool: string) => (db.query("SELECT COUNT(*) AS n FROM pool_leases WHERE pool = ?1 AND released_at IS NULL").get(pool) as { n: number }).n;

/** A ship whose design ended on a research slot, its build waiting with its worker idle. */
function buildWaitingOnResearch(id: string, since = 1): void {
  holding(id, "research", { kind: "ship", workflow: "auto", stage: "build" });
  tx(db, () => db.query("UPDATE runs SET stage_state = 'waiting', waiting_since = ?2, liveness = 'idle' WHERE id = ?1").run(id, since));
}
const workerLeases = () =>(db.query("SELECT COUNT(*) AS n FROM pool_leases WHERE pool = 'worker' AND released_at IS NULL").get() as { n: number }).n;

/** A built-in workflow's stage, as slotPool reads it. */
const at = (workflow: string, id: string) => ({ stage: DEFAULT_WORKFLOWS[workflow]!.stages.find((s) => s.id === id)! });

describe("which slot a stage takes (slotPool)", () => {
  test("every scout workflow's stage and every built-in design stage is research", () => {
    for (const wf of ["scout", "deep-scout", "corrections"]) expect(slotPool({ kind: "scout" }, at(wf, "investigate"))).toBe("research");
    for (const wf of ["auto", "feature", "feature-ui"]) expect(slotPool({ kind: "ship" }, at(wf, "design"))).toBe("research");
  });

  test("building, reviewing, QA, drafting and shipping stages take a worker slot", () => {
    for (const [wf, id] of [["auto", "build"], ["fix", "build"], ["fix", "review"], ["feature-ui", "review"], ["feature-ui", "qa"], ["auto", "ship"], ["draft", "draft"], ["draft", "final"]] as const) {
      expect(slotPool({ kind: "ship" }, at(wf, id))).toBe("worker");
    }
  });

  test("assumption: a scout stage that holds pools of its own is heavy work, on a worker slot", () => {
    const docker = { id: "investigate", skill: null, gate: "none", pools: ["docker_env"], fresh: false } as StageDef;
    expect(slotPool({ kind: "scout" }, { stage: docker })).toBe("worker");
  });
});

describe("the scheduler's grant", () => {
  test("a scout starts while the worker pool is full and the Docker VM CPU and swap-out are over their lines", async () => {
    holding("r1", "worker", { kind: "ship" });
    waiting("r2");
    expect(await pass(failing("vm_cpu", "swap_out", "load", "disk"))).toEqual(["r2:fresh"]);
    expect(liveSlots("r2")).toEqual(["research"]);
    expect(rules("r2")).toEqual([]);
  });

  test("a ship in the same state waits, as today", async () => {
    holding("r1", "worker", { kind: "ship" });
    waiting("r2", { kind: "ship", workflow: "fix", stage: "build" });
    expect(await pass(failing("vm_cpu", "swap_out"))).toEqual([]);
    expect(rules("r2")).toEqual(["capacity.host_check"]);
    expect(await pass()).toEqual([]);
    expect(reasons("r2")[0]).toContain("worker");
  });

  test("a research start still waits on memory and on a failed reading", async () => {
    waiting("r1");
    expect(await pass(failing("memory", "vm_cpu"))).toEqual([]);
    expect(reasons("r1")).toEqual(["the host check fails: memory over its line"]);
    expect(await pass(failing("probe"))).toEqual([]);
    expect(await pass(failing("mem_free"))).toEqual([]);
    expect(await pass()).toEqual(["r1:fresh"]);
  });

  test("the research cap holds: the third scout waits for a research slot and starts once one ends", async () => {
    const config = parseConfig(CONFIG("research = 2\n"), HOME);
    for (const [id, minute] of [["r1", 1], ["r2", 2], ["r3", 3]] as const) waiting(id, { at: minute });
    expect(await pass(OK, config)).toEqual(["r1:fresh", "r2:fresh"]);
    expect(rules("r3")).toEqual(["capacity.pools_full"]);
    expect(reasons("r3")[0]).toContain("research");
    expect(reasons("r3")[0]).not.toContain("worker");
    tx(db, () => releaseLeases(db, "r1", "t1", { keepWorker: false }, "test", now()));
    expect(await pass(OK, config)).toEqual(["r3:fresh"]);
  });

  // Finished work lands while the host is busy (docs/notes/2026-12-23-finished-work-lands-8u.md): a ship's last stage
  // waits only on memory and a failed reading, and may take one worker slot over the cap.
  const shipResume = { kind: "ship", workflow: "auto", stage: "ship", launch: "resume" } as const;

  test("a ship stage takes the reserved worker slot while the pool is full of builds and the host swaps and loads", async () => {
    holding("r1", "worker", { kind: "ship", stage: "build" });
    waiting("r2", shipResume);
    expect(await pass(failing("swap_out", "load", "vm_cpu", "disk"))).toEqual(["r2:resume"]);
    expect(liveSlots("r2")).toEqual(["worker"]);
    expect(workerLeases()).toBe(2);
    expect(rules("r2")).toEqual([]);
  });

  test("a second ship stage waits while the reserve is in use, its wait naming the honest count", async () => {
    holding("r1", "worker", { kind: "ship", stage: "build" });
    waiting("r2", shipResume);
    waiting("r3", { ...shipResume, at: 2 });
    expect(await pass(failing("swap_out"))).toEqual(["r2:resume"]);
    expect(rules("r3")).toEqual(["capacity.pools_full"]);
    expect(openExplanations(db, "r3")[0]!.facts).toContain("2/1 held by t1, t2");
    expect(workerLeases()).toBe(2);
  });

  test("a build waits while a ship holds the reserve, even once a build's slot is freed", async () => {
    holding("r1", "worker", { kind: "ship", stage: "build" });
    waiting("r2", shipResume);
    expect(await pass()).toEqual(["r2:resume"]);
    tx(db, () => releaseLeases(db, "r1", "t1", { keepWorker: false }, "test", now()));
    waiting("r4", { kind: "ship", workflow: "fix", stage: "build" });
    expect(await pass()).toEqual([]);
    expect(rules("r4")).toEqual(["capacity.pools_full"]);
  });

  test("assumption: memory and a failed reading still hold a ship stage", async () => {
    holding("r1", "worker", { kind: "ship", stage: "build" });
    waiting("r2", shipResume);
    expect(await pass(failing("memory", "swap_out"))).toEqual([]);
    expect(reasons("r2")).toEqual(["the host check fails: memory over its line"]);
    expect(await pass(failing("probe"))).toEqual([]);
    expect(rules("r2")).toEqual(["capacity.host_check"]);
  });

  test("assumption: a no-mistakes ship and a one-stage ship workflow's only stage stay heavy", async () => {
    holding("r1", "worker", { kind: "ship", stage: "build" });
    waiting("r2", { ...shipResume, delivery: "no-mistakes" });
    waiting("r3", { kind: "ship", workflow: "scout", stage: "investigate", launch: "resume" });
    expect(grantWeight(db, run("r3"), positionOf(db, run("r3"), "ship"))).toBe("heavy");
    expect(await pass(failing("swap_out"))).toEqual([]);
    expect(rules("r2")).toEqual(["capacity.host_check"]);
    expect(rules("r3")).toEqual(["capacity.host_check"]);
    expect(await pass()).toEqual([]);
    expect(rules("r3")).toEqual(["capacity.pools_full"]);
  });

  test("a delivered ship sent back to fix its work waits for the host check and a slot under the cap, as a build does", async () => {
    holding("r1", "worker", { kind: "ship", stage: "build" });
    holding("r2", "worker", { kind: "ship", stage: "ship" });
    tx(db, () => {
      releaseLeases(db, "r2", "t2", { keepWorker: false }, FREED_AT_DELIVERY, now());
      db.query("UPDATE runs SET state = 'ready', stage_state = 'done' WHERE id = 'r2'").run();
      sendBack(db, run("r2"), { text: "Fix the failing test.", feedback: "verify failed", why: "verify failed", event: { source: "daemon", kind: "verify.sent_back", payload: {} } }, now());
    });
    expect(await pass(failing("load"))).toEqual([]);
    expect(rules("r2")).toEqual(["capacity.host_check"]);
    expect(await pass()).toEqual([]);
    expect(rules("r2")).toEqual(["capacity.pools_full"]);
    expect(workerLeases()).toBe(1);
  });

  test("a ship moved to its safeguard account still ships: it holds the reserve, and takes it again if its worker dies", async () => {
    const config = parseConfig(CONFIG('[accounts.claude-defense]\nharness = "claude"\n[projects.web]\nsafeguard_account = "claude-defense"\n'), HOME);
    holding("r1", "worker", { kind: "ship", stage: "build" });
    holding("r2", "worker", { kind: "ship", stage: "ship" });
    db.query("UPDATE pool_leases SET stage = 'ship', granted_at = 1 WHERE run_id = 'r2'").run();
    db.query("UPDATE runs SET state = 'running' WHERE id = 'r2'").run();
    const facts = { screen: null, commits: [], changes: [], report: null };
    expect(tx(db, () => onSafeguardStop(db, config, run("r2"), { via: "turn_end", facts, launching: false, source: "hook" }, now()))).toEqual({ action: "moved", to: "claude-defense" });
    expect(capacityView({ db, config, now: now() }, SEES_ALL).data.ship_slot).toBe("in use: worker 2/1");
    tx(db, () => releaseLeases(db, "r2", "t2", { keepWorker: false }, "the worker exited", now()));
    await pass(failing("load", "swap_out"), config);
    expect(liveSlots("r2")).toEqual(["worker"]);
    expect(workerLeases()).toBe(2);
  });

  test("a research slot does not count toward the project's worker limit", async () => {
    const config = parseConfig(CONFIG("[projects.web]\nmax_workers = 1\n"), HOME);
    holding("r1", "research");
    waiting("r2", { kind: "ship", workflow: "fix", stage: "build" });
    expect(await pass(OK, config)).toEqual(["r2:fresh"]);
    expect(liveSlots("r2")).toEqual(["worker"]);
  });
});

describe("moving from research to building", () => {
  test("a ship's design stage keeps its research slot; its build stage trades it for a worker slot in one grant", async () => {
    holding("r1", "research", { kind: "ship", workflow: "auto", stage: "design" });
    expect(neededPools(db, run("r1"), positionOf(db, run("r1"), "ship"))).toEqual([]);
    tx(db, () => db.query("UPDATE runs SET stage = 'build', stage_state = 'waiting', waiting_since = 1 WHERE id = 'r1'").run());
    expect(neededPools(db, run("r1"), positionOf(db, run("r1"), "ship"))).toEqual(["worker"]);
    expect(await pass()).toEqual([]);
    expect(stageState("r1")).toBe("active");
    expect(liveSlots("r1")).toEqual(["worker"]);
    const events = db.query("SELECT kind, payload FROM events WHERE run_id = 'r1' AND kind LIKE 'pool.%' ORDER BY seq").all() as { kind: string; payload: string }[];
    expect(events.map((e) => [e.kind, JSON.parse(e.payload).pools])).toEqual([["pool.granted", ["worker"]], ["pool.released", ["research"]]]);
    expect(JSON.parse(events[1]!.payload).reason).toBe(MOVED_TO_WORKER);
  });

  test("with no worker slot free the build stage waits and its idle worker gives back its research slot", async () => {
    holding("r1", "worker", { kind: "ship" });
    buildWaitingOnResearch("r2");
    expect(await pass()).toEqual([]);
    expect(stageState("r2")).toBe("waiting");
    expect(liveSlots("r2")).toEqual([]);
    expect(run("r2").pending_launch).toBe("relaunch");
    expect(rules("r2")).toEqual(["capacity.pools_full"]);
    expect(poolCount("research")).toBe(0);
    const released = db.query("SELECT released_by FROM pool_leases WHERE run_id = 'r2' AND pool = 'research'").get() as { released_by: string };
    expect(released.released_by).toBe(FREED_FOR_WORKER);
    const freed = db.query("SELECT payload FROM events WHERE run_id = 'r2' AND kind = 'run.research_freed'").all() as { payload: string }[];
    expect(freed.map((e) => JSON.parse(e.payload))).toEqual([{ stage: "build", launch: "relaunch" }]);
  });

  test("a scout waiting for a research slot starts while that build waits for a worker slot", async () => {
    holding("r1", "worker", { kind: "ship" });
    buildWaitingOnResearch("r2", 1);
    waiting("r3", { at: 2 });
    const launches = await pass(OK, parseConfig(CONFIG("research = 1\n"), HOME));
    expect(launches).toEqual(["r3:fresh"]);
    expect(liveSlots("r3")).toEqual(["research"]);
    expect(poolCount("research")).toBe(1);
  });

  test("when a worker slot frees the waiting build is relaunched in its own session on exactly one worker lease", async () => {
    holding("r1", "worker", { kind: "ship" });
    buildWaitingOnResearch("r2");
    await pass();
    tx(db, () => releaseLeases(db, "r1", "t1", { keepWorker: false }, "test", now()));
    expect(await pass()).toEqual(["r2:relaunch"]);
    expect(stageState("r2")).toBe("active");
    expect(liveSlots("r2")).toEqual(["worker"]);
    expect(poolCount("worker")).toBe(1);
    expect(poolCount("research")).toBe(0);
    const leases = db.query("SELECT pool, released_by FROM pool_leases WHERE run_id = 'r2' ORDER BY id").all();
    expect(leases).toEqual([{ pool: "research", released_by: FREED_FOR_WORKER }, { pool: "worker", released_by: null }]);
  });

  test("assumption: grant order is unchanged: the build keeps its waiting time and is granted before a later build", async () => {
    holding("r1", "worker", { kind: "ship" });
    buildWaitingOnResearch("r2", 5);
    waiting("r3", { kind: "ship", workflow: "auto", stage: "build", launch: "resume", at: 9 });
    await pass();
    expect(run("r2").waiting_since).toBe(5);
    tx(db, () => releaseLeases(db, "r1", "t1", { keepWorker: false }, "test", now()));
    expect(await pass()).toEqual(["r2:relaunch"]);
    expect(stageState("r3")).toBe("waiting");
  });

  test("assumption: with a pending launch and no slot the build needs exactly one worker slot", async () => {
    holding("r1", "worker", { kind: "ship" });
    buildWaitingOnResearch("r2");
    await pass();
    expect(neededPools(db, run("r2"), positionOf(db, run("r2"), "ship"))).toEqual(["worker"]);
  });

  test("a busy worker keeps its research slot until it is idle, so no worker is stopped mid-turn", async () => {
    holding("r1", "worker", { kind: "ship" });
    buildWaitingOnResearch("r2");
    tx(db, () => db.query("UPDATE runs SET liveness = 'busy' WHERE id = 'r2'").run());
    await pass();
    expect(liveSlots("r2")).toEqual(["research"]);
    expect(run("r2").pending_launch).toBeNull();
  });

  test("an idle worker with an unacknowledged steer keeps its research slot until it acknowledges it", async () => {
    holding("r1", "worker", { kind: "ship" });
    buildWaitingOnResearch("r2");
    tx(db, () => createSteer(db, run("r2"), "Check the schema first.", now()));
    await pass();
    expect(liveSlots("r2")).toEqual(["research"]);
    tx(db, () => db.query("UPDATE messages SET acked_at = ?1 WHERE run_id = 'r2'").run(now()));
    await pass();
    expect(liveSlots("r2")).toEqual([]);
  });

  test("a worker steered after its slot was freed finishes its turn before the grant relaunches it", async () => {
    holding("r1", "worker", { kind: "ship" });
    buildWaitingOnResearch("r2");
    await pass();
    tx(db, () => {
      releaseLeases(db, "r1", "t1", { keepWorker: false }, "test", now());
      db.query("UPDATE runs SET liveness = 'busy', busy_until = ?1 WHERE id = 'r2'").run(now() + 60_000);
    });
    expect(await pass()).toEqual([]);
    expect(liveSlots("r2")).toEqual([]);
    expect(rules("r2")).toEqual(["capacity.worker_turn"]);
    tx(db, () => db.query("UPDATE runs SET busy_until = ?1 WHERE id = 'r2'").run(now()));
    expect(await pass()).toEqual(["r2:relaunch"]);
    expect(liveSlots("r2")).toEqual(["worker"]);
  });

  test("a design gate reopened after the slot was freed relaunches the live worker, never resumes beside it", async () => {
    holding("r1", "worker", { kind: "ship" });
    buildWaitingOnResearch("r2");
    await pass();
    const reopen = GATE_VERBS.find((verb) => verb.name === "gate reopen")!;
    tx(db, () => {
      db.query("INSERT INTO approvals (id, task_id, pr_url, head_sha, channel, actor, action, created_at, expires_at) VALUES ('a1', 't2', '', 'abc', 'validator', 'validator', 'gate', 1, 2)").run();
      db.query("INSERT INTO gates (id, run_id, stage, kind, state, approval_id, opened_at, closed_at) VALUES ('g1', 'r2', 'design', 'review', 'passed', 'a1', 1, 2)").run();
      reopen.apply!({ db, now, caller: { role: "human" } } as unknown as HandlerCtx, { task: "t2", gate: "design", body: "Keep the old trigger." }, undefined);
    });
    expect(await pass()).toEqual(["r2:relaunch"]);
    expect(run("r2").stage).toBe("design");
    expect(liveSlots("r2")).toEqual(["research"]);
  });

  // A ship's design stage, not a scout: a scout ranks after every ship stage (docs/notes/2026-12-26-a-ship-that-p7.md), so it never comes before r2.
  test("a research stage refused earlier in the pass starts without waiting for the next steady pass", async () => {
    holding("r1", "worker", { kind: "ship" });
    waiting("r3", { kind: "ship", workflow: "auto", stage: "design", at: 1 });
    buildWaitingOnResearch("r2", 2);
    const launches: string[] = [];
    const s = schedulerFor(launches, OK, parseConfig(CONFIG("research = 1\n"), HOME));
    await s.passNow();
    expect(launches).toEqual([]);
    expect(liveSlots("r2")).toEqual([]);
    for (let i = 0; i < 100 && launches.length === 0; i++) await Bun.sleep(10);
    await s.stop();
    expect(launches).toEqual(["r3:fresh"]);
  });

  test("a session that cannot be resumed comes back as a fresh stage worker", async () => {
    holding("r1", "worker", { kind: "ship" });
    buildWaitingOnResearch("r2");
    tx(db, () => db.query("UPDATE runs SET agent_session = NULL WHERE id = 'r2'").run());
    await pass();
    expect(liveSlots("r2")).toEqual([]);
    expect(run("r2").pending_launch).toBe("stage");
  });

  test("assumption: the trade takes the host check a build start takes, and its wait gives back the research slot too", async () => {
    buildWaitingOnResearch("r1");
    expect(grantWeight(db, run("r1"), positionOf(db, run("r1"), "ship"))).toBe("heavy");
    expect(await pass(failing("vm_cpu"))).toEqual([]);
    expect(stageState("r1")).toBe("waiting");
    expect(liveSlots("r1")).toEqual([]);
  });

  test("a scout promoted to a ship needs a worker slot to build, but not for a design first", () => {
    holding("r1", "research", { kind: "ship", workflow: "fix", stage: "build" });
    holding("r2", "research", { kind: "ship", workflow: "auto", stage: "design" });
    tx(db, () => db.query("UPDATE runs SET pending_launch = 'relaunch', stage_state = 'waiting' WHERE id IN ('r1','r2')").run());
    expect(neededPools(db, run("r1"), positionOf(db, run("r1"), "ship"))).toEqual(["worker"]);
    expect(neededPools(db, run("r2"), positionOf(db, run("r2"), "ship"))).toEqual([]);
  });

  test("a worker slot is never traded back: a send-back to design keeps it", () => {
    holding("r1", "worker", { kind: "ship", workflow: "auto", stage: "design" });
    tx(db, () => db.query("UPDATE runs SET stage_state = 'waiting' WHERE id = 'r1'").run());
    expect(neededPools(db, run("r1"), positionOf(db, run("r1"), "ship"))).toEqual([]);
  });
});

describe("a research slot is a worker slot everywhere else", () => {
  test("a stage end keeps it; a run end releases it", () => {
    holding("r1", "research");
    tx(db, () => db.query("INSERT INTO pool_leases (pool, run_id, stage, granted_at) VALUES ('browser', 'r1', 'x', 0)").run());
    tx(db, () => releaseLeases(db, "r1", "t1", { keepWorker: true }, "stage done", now()));
    expect(liveSlots("r1")).toEqual(["research"]);
    expect(workerSlot(db, "r1")).toBe("research");
    tx(db, () => releaseLeases(db, "r1", "t1", { keepWorker: false }, "run.failed", now()));
    expect(workerSlot(db, "r1")).toBeNull();
  });

  test("a held idle scout's research slot is freed and its worker retired, as a worker slot's is", () => {
    holding("r1", "research");
    tx(db, () => db.query("UPDATE runs SET held_at = 1, liveness = 'idle', proc_pid = 4242 WHERE id = 'r1'").run());
    expect(tx(db, () => freeHeldWorkers(db, now()))).toEqual(["r1"]);
    expect(workerSlot(db, "r1")).toBeNull();
    expect(workersToRetire(db, "r1").map((w) => w.reason)).toEqual([FREED_WHILE_HELD]);
  });
});

describe("host holds and config", () => {
  test("a research grant waits on memory, system memory free and a failed reading only", () => {
    const all: HostHold[] = ["memory", "load", "mem_free", "swap_out", "vm_cpu", "disk", "probe"];
    expect(holdsFor({ reason: "x", holds: all }, "research")).toEqual(["memory", "mem_free", "probe"]);
    expect(holdsFor({ reason: "x", holds: all }, "heavy")).toEqual(all);
  });

  test("assumption: a host wait's unblock line, needs included, stays under the 200 characters an explanation keeps", () => {
    const cfg = capacityConfig(parseConfig(CONFIG(), HOME)).host;
    expect(hostNeeds(cfg)).not.toContain("research");
    for (const weight of ["heavy", "light", "research"] as const) {
      for (const { action } of hostRefusal(null, cfg, failing("memory"), now(), weight).unblock) expect(action.length).toBeLessThanOrEqual(200);
    }
  });

  test("[capacity] research defaults to 4 and is set like any pool", () => {
    expect(capacityConfig(parseConfig(`[tools]\nclaude = "/bin/true"\n`, HOME)).pools.research).toBe(4);
    expect(capacityConfig(parseConfig(CONFIG("research = 7\n"), HOME)).pools.research).toBe(7);
    expect(() => capacityConfig(parseConfig(CONFIG("research = 0\n"), HOME))).toThrow(FlowrynError);
  });

  test("a stage cannot list a worker slot's pool", () => {
    for (const pool of ["worker", "research"]) {
      const config = parseConfig(`[tools]\nclaude = "/bin/true"\n[workflows.mine]\nstages = [{ id = "build", pools = ["${pool}"] }]\n`, HOME);
      let code: string | null = null;
      try {
        workflowsConfig(config);
      } catch (error) {
        code = (error as FlowrynError).code;
      }
      expect(code).toBe("config_invalid");
    }
  });
});
