import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FlowrynError } from "../../src/api/errors.ts";
import type { HandlerCtx } from "../../src/api/verbs.ts";
import { parseConfig, type FlowrynConfig } from "../../src/config/config.ts";
import { contractRevision } from "../../src/contracts/revision.ts";
import { holdAtCap, TASK_CAPPED_KIND } from "../../src/cost/cap.ts";
import { migrate, openDb, tx, type Db } from "../../src/db/db.ts";
import { holdRun, releaseRun } from "../../src/lifecycle/hold.ts";
import { landRun } from "../../src/lifecycle/landing.ts";
import { LEADER_RUN_VERBS } from "../../src/lifecycle/leader-verbs.ts";
import { getRun, getRunWithPolicy } from "../../src/lifecycle/runs.ts";
import { resumableSession, sendBack } from "../../src/lifecycle/send-back.ts";
import type { StageDef } from "../../src/config/workflows.ts";
import { createSteer, flagUnackedSteers, unackedSteers } from "../../src/lifecycle/steers.ts";
import { timingConfig } from "../../src/config/workers.ts";
import { appendEvent } from "../../src/db/events.ts";
import { BACKGROUND_STARTED } from "../../src/lifecycle/background-jobs.ts";
import { SEES_ALL as ALL } from "../../src/leader/scope.ts";
import type { HostVerdict } from "../../src/sched/host.ts";
import {
  FREED_AT_DELIVERY,
  FREED_AT_LANDING,
  FREED_FOR_WORKER,
  freeHeldWorkers,
  holdsLease,
  liveCounts,
  PARKED_FOR_GRANT,
  releaseLeases,
  workerFreedAtDelivery,
  workerFreedWhileHeld,
  workersToPark,
  workersToRetire,
} from "../../src/sched/pools.ts";
import { Scheduler } from "../../src/sched/scheduler.ts";
import { capacityView } from "../../src/sched/verbs.ts";

/**
 * A batch project's delivery frees its worker slot (docs/notes/2026-11-22-phase-free-the-rn.md):
 * the scheduler retires the idle worker, and a send-back relaunches its stored session through a grant
 * (a fresh session only when that cannot be resumed: docs/notes/2026-12-02-fewer-send-backs-uv.md).
 * Driven through the real scheduler and send-back, with the account, harness and
 * host checks stood in and the worker's exit and launch recorded.
 */

const HOME = "/tmp/fw-freed-slot";
const CONFIG = `[tools]\nclaude = "/bin/true"\n`;

let dir: string;
let db: Db;
const START = 1_000_000;
let clock = START;
const now = () => clock;

beforeEach(() => {
  clock = START;
  dir = mkdtempSync(join(tmpdir(), "fw-freed-"));
  db = openDb(join(dir, "flowryn.db"));
  migrate(db);
  tx(db, () => {
    db.query("INSERT INTO projects (id, repo_url, path, default_branch, delivery_mode) VALUES ('web', '', ?1, 'main', 'local-only')").run(join(dir, "web"));
    db.query("INSERT INTO harness_contracts (harness, version, revision, passed_at) VALUES ('claude', '1', ?1, 0)").run(contractRevision("claude"));
  });
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

type Slot = "freed" | "live" | "exited";

/** A delivered ship (ready, its last stage done) with a live, idle worker, and its worker slot as `slot` says. */
function delivered(run: string, slot: Slot, liveness = "idle"): void {
  const task = run.replace("r", "t");
  tx(db, () => {
    db.query("INSERT INTO task_policy (task_id, project_id, kind, delivery_mode, yolo, workflow, created_at) VALUES (?1, 'web', 'ship', 'local-only', 1, 'fix', 0)").run(task);
    db.query(
      `INSERT INTO runs (id, task_id, harness, harness_version, model, state, liveness, workflow, stage, stage_state, agent_session, worktree_path, branch, base_sha,
         token_hash, started_at, updated_at, proc_pid, proc_start, proc_exe, idle_since)
       VALUES (?1, ?2, 'claude', '1', 'opus', 'ready', ?4, 'fix', 'ship', 'done', 'old-session', ?3, 'b', 'abc', 'h', 1, 1, 4242, 1, '/bin/claude', 1)`,
    ).run(run, task, join(dir, task), liveness);
    const released = slot === "live" ? null : slot === "freed" ? FREED_AT_DELIVERY : "the worker exited";
    db.query("INSERT INTO pool_leases (pool, run_id, stage, granted_at, released_at, released_by) VALUES ('worker', ?1, 'build', 0, ?2, ?3)").run(run, released === null ? null : 1, released);
  });
}

interface Recorded {
  exits: string[];
  launches: string[];
  logs: string[];
  /** Runs whose workspace the scheduler closed. */
  closes: string[];
  /** Set to make each close fail with this message. */
  closeFails?: string;
}

function scheduler(recorded: Recorded, exit: (runId: string) => { ok: boolean; detail?: string } = () => ({ ok: true, detail: "SIGTERM" }), config: FlowrynConfig = parseConfig(CONFIG, HOME)): Scheduler {
  return new Scheduler({
    db,
    config: () => config,
    now,
    log: (m) => recorded.logs.push(m),
    launch: (runId, mode) => {
      recorded.launches.push(`${runId}:${mode}`);
      db.query("UPDATE runs SET pending_launch = NULL WHERE id = ?1").run(runId);
    },
    isLaunching: () => false,
    exitWorker: async (runId) => {
      recorded.exits.push(runId);
      return exit(runId);
    },
    closeWorkspace: async (runId) => {
      if (recorded.closeFails) throw new Error(recorded.closeFails);
      recorded.closes.push(runId);
    },
    notify: () => {},
    startDeps: { db, config: () => config, runtime: () => null, harnessVersion: async () => "1", git: async () => null, signIn: async () => null, now },
    kickJournal: () => {},
    host: async () => ({ ok: true, reason: "test" }) as HostVerdict,
    quota: async () => ({ state: "known", percent: 80, window: "five_hour", resets_at: null }),
  });
}

async function pass(recorded: Recorded, exit?: (runId: string) => { ok: boolean; detail?: string }, config?: FlowrynConfig): Promise<void> {
  const s = scheduler(recorded, exit, config);
  await s.passNow();
  await s.stop();
}

const fresh = (): Recorded => ({ exits: [], launches: [], logs: [], closes: [] });
const kinds = (run: string) => (db.query("SELECT kind FROM events WHERE run_id = ?1 ORDER BY seq").all(run) as { kind: string }[]).map((e) => e.kind);

function sendBackRun(run: string, text = "Light check: verify v9 failed: step `make vet` exited 1.\nIts last lines:\n\nvet: one.go:1: bad\n"): void {
  tx(db, () => {
    sendBack(db, getRunWithPolicy(db, run)!, { text, feedback: "light check failed", why: "light check failed", event: { source: "daemon", kind: "verify.sent_back", payload: { light: true } } }, now());
  });
}

describe("the slot freed at delivery", () => {
  test("only the run's latest worker slot counts, and only when its delivery freed it", () => {
    delivered("r1", "freed");
    delivered("r2", "live");
    delivered("r3", "exited");
    expect(["r1", "r2", "r3"].map((r) => workerFreedAtDelivery(db, r))).toEqual([true, false, false]);
    // A fresh worker's new slot is the latest: the run holds a slot again.
    tx(db, () => db.query("INSERT INTO pool_leases (pool, run_id, stage, granted_at) VALUES ('worker', 'r1', 'ship', 2)").run());
    expect(workerFreedAtDelivery(db, "r1")).toBe(false);
  });
});

describe("retiring the delivered worker", () => {
  test("an idle worker whose slot was freed at delivery exits by its identity, once, with an event", async () => {
    delivered("r1", "freed");
    const recorded = fresh();
    await pass(recorded);
    expect(recorded.exits).toEqual(["r1"]);
    // It waits for no grant, so the scheduler leaves its workspace open.
    expect(recorded.closes).toEqual([]);
    expect(kinds("r1")).toContain("run.worker_retired");
    const payload = JSON.parse((db.query("SELECT payload FROM events WHERE kind = 'run.worker_retired'").get() as { payload: string }).payload);
    expect(payload).toEqual({ pid: 4242, reason: FREED_AT_DELIVERY, detail: "SIGTERM" });
    // The reconciler then reads it dead (exited after delivery); a dead worker is never retired again.
    tx(db, () => db.query("UPDATE runs SET liveness = 'dead' WHERE id = 'r1'").run());
    const again = fresh();
    await pass(again);
    expect(again.exits).toEqual([]);
  });

  test("a worker that holds its slot, exited for another reason, is busy, owes an acknowledgement or is sent back is kept", async () => {
    delivered("r1", "live");
    delivered("r2", "exited");
    delivered("r3", "freed", "busy");
    delivered("r4", "freed");
    delivered("r5", "freed");
    tx(db, () => {
      createSteer(db, getRunWithPolicy(db, "r4")!, "look at this", now());
      db.query("UPDATE runs SET state = 'running', stage_state = 'waiting', pending_launch = 'stage' WHERE id = 'r5'").run();
    });
    expect(workersToRetire(db)).toEqual([]);
  });

  test("a refused exit is logged, backs off, and records no retirement", async () => {
    delivered("r1", "freed");
    const recorded = fresh();
    await pass(recorded, () => ({ ok: false, detail: "ps cannot read the process table" }));
    expect(recorded.exits).toEqual(["r1"]);
    expect(recorded.logs.join("\n")).toContain(`the idle worker of r1, its slot freed (${FREED_AT_DELIVERY}), did not exit (ps cannot read the process table; attempt 1)`);
    expect(kinds("r1")).not.toContain("run.worker_retired");
  });
});

describe("a landed run", () => {
  test("keeps no worker slot, even when its cleanup is refused: its idle worker is retired", async () => {
    delivered("r1", "live");
    tx(db, () => {
      landRun(db, getRunWithPolicy(db, "r1")!, { mergeSha: "f00dfeed", how: "merge", by: "auto" }, now());
      db.query("UPDATE runs SET cleanup = 'refused' WHERE id = 'r1'").run();
    });
    expect(holdsLease(db, "r1", "worker")).toBe(false);
    expect(liveCounts(db).worker ?? 0).toBe(0);
    const recorded = fresh();
    await pass(recorded);
    expect(recorded.exits).toEqual(["r1"]);
    const payload = JSON.parse((db.query("SELECT payload FROM events WHERE kind = 'run.worker_retired'").get() as { payload: string }).payload);
    expect(payload.reason).toBe(FREED_AT_LANDING);
  });
});

describe("a held run", () => {
  /** A running build with a live, idle worker on its slot, held by the leader, its hold steer acknowledged. */
  function heldRun(): void {
    delivered("r1", "live");
    tx(db, () => {
      db.query("UPDATE runs SET state = 'running', stage = 'build', stage_state = 'active' WHERE id = 'r1'").run();
      holdRun(db, getRun(db, "r1")!, "wait for the API decision", "leader", now());
      db.query("UPDATE messages SET acked_at = ?1 WHERE run_id = 'r1'").run(now());
    });
  }

  test("frees its slot once its worker is idle, and the worker is retired; capacity counts only live slots", async () => {
    heldRun();
    expect(liveCounts(db).worker).toBe(1);
    const recorded = fresh();
    await pass(recorded);
    expect(holdsLease(db, "r1", "worker")).toBe(false);
    expect(liveCounts(db).worker ?? 0).toBe(0);
    expect(workerFreedWhileHeld(db, "r1")).toBe(true);
    expect(getRun(db, "r1")).toMatchObject({ stage_state: "waiting", pending_launch: null });
    expect(recorded.exits).toEqual(["r1"]);
    expect(recorded.launches).toEqual([]);
    const capacity = capacityView({ db, config: parseConfig(CONFIG, HOME), now: now() }, ALL);
    expect(capacity.data.pools).toEqual(expect.arrayContaining([expect.objectContaining({ pool: "worker", used: 0 })]));
    // Not while it owes an acknowledgement: the hold steer must reach it first.
    expect(freeHeldWorkers(db, now())).toEqual([]);
  });

  test("a worker that is busy, or has not acknowledged its hold, keeps its slot", () => {
    delivered("r1", "live", "busy");
    tx(db, () => {
      db.query("UPDATE runs SET state = 'running', stage = 'build', stage_state = 'active' WHERE id = 'r1'").run();
      holdRun(db, getRun(db, "r1")!, "wait", "leader", now());
      db.query("UPDATE runs SET liveness = 'idle' WHERE id = 'r1'").run();
    });
    expect(tx(db, () => freeHeldWorkers(db, now()))).toEqual([]);
    expect(holdsLease(db, "r1", "worker")).toBe(true);
  });

  test("a held delivered ship whose worker was retired is released with no steer and no relaunch", () => {
    delivered("r1", "freed", "dead");
    tx(db, () => holdRun(db, getRun(db, "r1")!, "hold it before it lands", "leader", now()));
    const released = tx(db, () => releaseRun(db, getRun(db, "r1")!, "land it", "leader", now()));
    expect(released.steer).toBeNull();
    expect(getRun(db, "r1")).toMatchObject({ held_at: null, pending_launch: null });
    // Only the hold's end-turn steer was recorded; the release steer would reach the retired worker, so none is.
    expect(db.query("SELECT COUNT(*) AS n FROM messages WHERE run_id = 'r1'").get()).toEqual({ n: 1 });
  });

  test("flowryn release gets a slot again through the scheduler's grant, which relaunches the worker's session", async () => {
    heldRun();
    await pass(fresh());
    tx(db, () => db.query("UPDATE runs SET liveness = 'dead' WHERE id = 'r1'").run());
    tx(db, () => releaseRun(db, getRun(db, "r1")!, "go on with option b", "leader", now()));
    expect(getRun(db, "r1")).toMatchObject({ held_at: null, pending_launch: "relaunch" });
    // Nothing launches at the release: only the grant does.
    expect(holdsLease(db, "r1", "worker")).toBe(false);
    const recorded = fresh();
    await pass(recorded);
    expect(holdsLease(db, "r1", "worker")).toBe(true);
    expect(recorded.launches).toEqual(["r1:relaunch"]);
    expect(getRun(db, "r1")!.agent_session).toBe("old-session");
    expect(kinds("r1")).toEqual(expect.arrayContaining(["run.released", "pool.granted", "run.relaunch"]));
  });
});

describe("a send-back after the slot was freed", () => {
  test("held at the cost cap with its worker retired, it relaunches with the release's instruction after the failure", async () => {
    delivered("r1", "freed", "dead");
    tx(db, () => appendEvent(db, { source: "daemon", kind: TASK_CAPPED_KIND, taskId: "t1", payload: { usd: 31, cap: 30 }, ts: now() }));
    sendBackRun("r1", "Fix the failing test.");
    expect(getRun(db, "r1")!.held_at).not.toBeNull();
    const { steer } = tx(db, () => releaseRun(db, getRun(db, "r1")!, "Drop X and deliver; the rest is task Y.", "leader", now()));
    expect(steer).not.toBeNull();
    const recorded = fresh();
    await pass(recorded);
    expect(recorded.launches).toEqual(["r1:relaunch"]);
    const note = getRun(db, "r1")!.stage_note!;
    expect(note.indexOf("Fix the failing test.")).toBeGreaterThanOrEqual(0);
    expect(note.indexOf("Drop X and deliver; the rest is task Y.")).toBeGreaterThan(note.indexOf("Fix the failing test."));
  });

  test("resumes the worker's stored session through the grant: the worker slot is taken again and the failure rides in the task file's note", async () => {
    delivered("r1", "freed");
    sendBackRun("r1");
    const run = getRunWithPolicy(db, "r1")!;
    expect(run).toMatchObject({ state: "running", stage: "ship", stage_state: "waiting", pending_launch: "relaunch" });
    expect(run.stage_note).toContain("vet: one.go:1: bad");
    const requested = JSON.parse((db.query("SELECT payload FROM events WHERE run_id = 'r1' AND kind = 'stage.requested'").get() as { payload: string }).payload);
    expect(requested).toMatchObject({ stage: "ship", fresh: false, relaunch: true });
    const marker = JSON.parse((db.query("SELECT payload FROM events WHERE run_id = 'r1' AND kind = 'run.sent_back'").get() as { payload: string }).payload);
    expect(marker).toEqual({ cause: "verify.sent_back", launch: "relaunch" });

    const recorded = fresh();
    await pass(recorded);
    // The old worker exits before its own session resumes; it is the grant's relaunch, not a retirement.
    expect(recorded.exits).toEqual(["r1"]);
    expect(recorded.launches).toEqual(["r1:relaunch"]);
    expect(holdsLease(db, "r1", "worker")).toBe(true);
    expect(getRunWithPolicy(db, "r1")!.agent_session).toBe("old-session");
    expect(kinds("r1")).toEqual(expect.arrayContaining(["pool.granted", "stage.started", "run.relaunch"]));
    expect(kinds("r1")).not.toContain("run.fresh_worker");
    expect(kinds("r1")).not.toContain("run.worker_retired");
  });

  test("starts a fresh session when the stored session's transcript is gone", async () => {
    delivered("r1", "freed");
    tx(db, () => db.query("UPDATE runs SET transcript_path = ?2 WHERE id = ?1").run("r1", join(dir, "gone.jsonl")));
    sendBackRun("r1");
    expect(getRunWithPolicy(db, "r1")).toMatchObject({ pending_launch: "stage" });
    expect(JSON.parse((db.query("SELECT payload FROM events WHERE run_id = 'r1' AND kind = 'run.sent_back'").get() as { payload: string }).payload)).toMatchObject({ launch: "stage" });
    const recorded = fresh();
    await pass(recorded);
    expect(recorded.launches).toEqual(["r1:stage"]);
    expect(getRunWithPolicy(db, "r1")!.agent_session).not.toBe("old-session");
    expect(kinds("r1")).toContain("run.fresh_worker");
  });

  test("resumes when the stored session's transcript is still there", () => {
    delivered("r1", "freed");
    const transcript = join(dir, "kept.jsonl");
    writeFileSync(transcript, "{}\n");
    tx(db, () => db.query("UPDATE runs SET transcript_path = ?2 WHERE id = ?1").run("r1", transcript));
    sendBackRun("r1");
    expect(getRunWithPolicy(db, "r1")).toMatchObject({ pending_launch: "relaunch" });
  });

  test("the stored session takes its own stage again, never another stage that starts fresh", () => {
    const stage = (id: string, isFresh: boolean) => ({ id, fresh: isFresh }) as StageDef;
    const run = { agent_session: "s", transcript_path: null, stage: "ship" };
    expect(resumableSession(run, stage("ship", false))).toBe(true);
    expect(resumableSession(run, stage("ship", true))).toBe(true);
    expect(resumableSession(run, stage("build", false))).toBe(true);
    expect(resumableSession(run, stage("review", true))).toBe(false);
    expect(resumableSession({ ...run, agent_session: null }, stage("ship", false))).toBe(false);
  });

  test("a worker that holds its slot is steered, and the marker says so", () => {
    delivered("r1", "live");
    sendBackRun("r1");
    expect(getRunWithPolicy(db, "r1")).toMatchObject({ pending_launch: null });
    expect(JSON.parse((db.query("SELECT payload FROM events WHERE run_id = 'r1' AND kind = 'run.sent_back'").get() as { payload: string }).payload)).toEqual({ cause: "verify.sent_back", launch: "steer" });
  });

  test("a leader's steer to the retired worker is refused and points at decline; a live one still takes it", () => {
    delivered("r1", "freed", "dead");
    delivered("r2", "freed");
    const steer = LEADER_RUN_VERBS.find((v) => v.name === "steer")!;
    const send = (target: string) => tx(db, () => steer.apply!({ db, now, caller: { role: "leader" } } as unknown as HandlerCtx, { target, body: "fix the lint" }, undefined));
    let refused: FlowrynError | null = null;
    try {
      send("t1");
    } catch (error) {
      refused = error as FlowrynError;
    }
    expect(refused).toMatchObject({ code: "run_not_active" });
    expect(refused!.help).toContain("flowryn decline t1");
    expect(send("t2").data).toMatchObject({ run: "r2" });
  });

  test("a worker that still holds its slot carries on with a steer; one gone for another reason resumes its session", () => {
    delivered("r1", "live");
    delivered("r2", "exited", "dead");
    sendBackRun("r1");
    sendBackRun("r2");
    expect(getRunWithPolicy(db, "r1")!.pending_launch).toBeNull();
    expect(getRunWithPolicy(db, "r2")!.pending_launch).toBe("resume");
  });
});

describe("a run waiting for its grant on no slot is parked (docs/notes/2026-12-28-a-run-waiting-3s.md)", () => {
  const CAPPED = parseConfig(`${CONFIG}[capacity]\nworker = 1\n`, HOME);
  const GRACE = 60_000;

  /**
   * A ship whose design ended: its build waits for a worker slot, its research slot given back at START (as
   * waitForWorkerSlot does), its worker live and idle, and `launch` pending. r9 holds the one worker slot.
   */
  function buildWaiting(run: string, launch: "relaunch" | "stage" = "relaunch"): void {
    const task = run.replace("r", "t");
    tx(db, () => {
      db.query("INSERT INTO task_policy (task_id, project_id, kind, delivery_mode, yolo, workflow, created_at) VALUES (?1, 'web', 'ship', 'local-only', 0, 'auto', 0)").run(task);
      db.query(
        `INSERT INTO runs (id, task_id, harness, harness_version, model, state, liveness, workflow, stage, stage_state, waiting_since, pending_launch, agent_session,
           worktree_path, branch, base_sha, token_hash, started_at, updated_at, proc_pid, proc_start, proc_exe, idle_since, pane_id, workspace_id)
         VALUES (?1, ?2, 'claude', '1', 'opus', 'running', 'idle', 'auto', 'build', 'waiting', ?4, ?5, 'old-session', ?3, 'b', 'abc', 'h', 1, 1, 4242, 1, '/bin/claude', ?4, 'pane-1', 'ws-1')`,
      ).run(run, task, join(dir, task), START, launch);
      db.query("INSERT INTO pool_leases (pool, run_id, stage, granted_at, released_at, released_by) VALUES ('research', ?1, 'design', 0, ?2, ?3)").run(run, START, FREED_FOR_WORKER);
    });
    if (!getRun(db, "r9")) takeTheSlot();
  }

  /** r9 builds on the one worker slot. */
  function takeTheSlot(): void {
    delivered("r9", "live");
    tx(db, () => db.query("UPDATE runs SET state = 'running', stage = 'build', stage_state = 'active' WHERE id = 'r9'").run());
  }

  const liveness = (run: string) => getRun(db, run)!.liveness;
  const retired = (run: string) =>
    (db.query("SELECT payload FROM events WHERE run_id = ?1 AND kind = 'run.worker_retired' ORDER BY seq").all(run) as { payload: string }[]).map((e) => JSON.parse(e.payload));
  const freeTheSlot = () => tx(db, () => releaseLeases(db, "r9", "t9", { keepWorker: false }, "test", now()));

  test("after park_after_ms an idle waiting worker exits, its terminal closes and the run reads parked; not before", async () => {
    buildWaiting("r1");
    const early = fresh();
    clock = START + GRACE - 1;
    await pass(early, undefined, CAPPED);
    expect(early.exits).toEqual([]);
    expect(liveness("r1")).toBe("idle");

    clock = START + GRACE;
    const recorded = fresh();
    await pass(recorded, undefined, CAPPED);
    expect(recorded.exits).toEqual(["r1"]);
    expect(recorded.closes).toEqual(["r1"]);
    expect(liveness("r1")).toBe("parked");
    expect(retired("r1")).toEqual([{ pid: 4242, reason: PARKED_FOR_GRANT, slot: FREED_FOR_WORKER, detail: "SIGTERM", parked: true }]);
    // The session stays, the launch stays pending, the stage still waits; nothing touches the backlog.
    expect(getRun(db, "r1")).toMatchObject({ agent_session: "old-session", pending_launch: "relaunch", stage_state: "waiting", state: "running" });
    expect(db.query("SELECT COUNT(*) AS n FROM intents WHERE task_id = 't1'").get()).toEqual({ n: 0 });
    expect(recorded.logs.join("\n")).toContain("sched: parked t1 while it waits for its grant");

    // A parked run is never parked again.
    clock += GRACE;
    const again = fresh();
    await pass(again, undefined, CAPPED);
    expect(again.exits).toEqual([]);
  });

  test("the grace counts from the latest of the slot's release, the wait's start and the worker's idle start", () => {
    buildWaiting("r1");
    tx(db, () => db.query("UPDATE runs SET idle_since = ?1 WHERE id = 'r1'").run(START + 30_000));
    expect(workersToPark(db, START + GRACE, GRACE)).toEqual([]);
    expect(workersToPark(db, START + 30_000 + GRACE, GRACE).map((w) => w.id)).toEqual(["r1"]);
  });

  test("a worker that is busy, owes an acknowledgement, has an open question, or runs a background job is kept; a held one is parked", async () => {
    for (const r of ["r1", "r2", "r3", "r4", "r5"]) buildWaiting(r);
    tx(db, () => {
      db.query("UPDATE runs SET busy_until = ?1 WHERE id = 'r1'").run(START + 10 * GRACE);
      createSteer(db, getRunWithPolicy(db, "r2")!, "look at this", START);
      db.query("INSERT INTO decisions (id, task_id, run_id, question, options, blocking, state) VALUES ('q1', 't3', 'r3', 'which?', '[]', 1, 'open')").run();
      // A job whose transcript cannot be read stays running (the turn-end guard's reading).
      appendEvent(db, { source: "hook", kind: BACKGROUND_STARTED, runId: "r4", taskId: "t4", payload: { tool_use_id: "tu1", tool: "Bash", job: "b1", transcript: null, offset: 0 }, ts: START });
      holdRun(db, getRun(db, "r5")!, "wait", "leader", START);
      db.query("UPDATE messages SET acked_at = ?1 WHERE run_id = 'r5'").run(START);
    });
    clock = START + 2 * GRACE;
    const recorded = fresh();
    await pass(recorded, undefined, CAPPED);
    expect(recorded.exits).toEqual(["r5"]);
    expect(recorded.launches).toEqual([]);
    expect(["r1", "r2", "r3", "r4", "r5"].map(liveness)).toEqual(["idle", "idle", "idle", "idle", "parked"]);
  });

  test("the grant after a park resumes the same session in a new terminal; a fresh stage gets a new session", async () => {
    buildWaiting("r1");
    buildWaiting("r2", "stage");
    clock = START + GRACE;
    await pass(fresh(), undefined, CAPPED);
    expect([liveness("r1"), liveness("r2")]).toEqual(["parked", "parked"]);

    freeTheSlot();
    clock += 1_000;
    const first = fresh();
    await pass(first, undefined, CAPPED);
    expect(first.launches).toEqual(["r1:relaunch"]);
    expect(getRun(db, "r1")).toMatchObject({ agent_session: "old-session", liveness: "starting", stage_state: "active", proc_pid: null });
    expect(holdsLease(db, "r1", "worker")).toBe(true);

    tx(db, () => releaseLeases(db, "r1", "t1", { keepWorker: false }, "test", now()));
    const second = fresh();
    await pass(second, undefined, CAPPED);
    expect(second.launches).toEqual(["r2:stage"]);
    expect(getRun(db, "r2")!.agent_session).not.toBe("old-session");
  });

  test("a steer sent while parked waits with no ring and no alarm, and is the first the resumed session reads", async () => {
    buildWaiting("r1");
    clock = START + GRACE;
    await pass(fresh(), undefined, CAPPED);
    expect(liveness("r1")).toBe("parked");
    const steer = tx(db, () => createSteer(db, getRunWithPolicy(db, "r1")!, "Use the new schema.", now()));
    clock += 10 * 60 * 60_000;
    expect(tx(db, () => flagUnackedSteers(db, now(), timingConfig(CAPPED)))).toEqual([]);
    expect(unackedSteers(db, "r1").map((m) => [m.id, m.rings])).toEqual([[steer.id, 0]]);

    freeTheSlot();
    const recorded = fresh();
    await pass(recorded, undefined, CAPPED);
    expect(recorded.launches).toEqual(["r1:relaunch"]);
    const waiting = unackedSteers(db, "r1");
    expect(waiting.map((m) => m.id)).toEqual([steer.id]);
    expect(waiting[0]!.ring_state).toBeNull();
  });

  test("a delivered run sent back while its worker still lived is parked too", async () => {
    delivered("r1", "freed");
    sendBackRun("r1");
    expect(getRun(db, "r1")).toMatchObject({ pending_launch: "relaunch", stage_state: "waiting" });
    expect(workersToRetire(db)).toEqual([]);
    clock = START + GRACE;
    expect(workersToPark(db, now(), GRACE)).toEqual([{ id: "r1", task_id: "t1", proc_pid: 4242, liveness: "idle", gone: 0, reason: FREED_AT_DELIVERY }]);
  });

  test("a delivered run whose worker was retired before it was sent back gives up its terminal and reads parked, and the grant resumes its session", async () => {
    delivered("r1", "freed");
    takeTheSlot();
    await pass(fresh(), undefined, CAPPED);
    expect(retired("r1")).toHaveLength(1);
    tx(db, () => db.query("UPDATE runs SET liveness = 'dead' WHERE id = 'r1'").run());
    clock = START + 10 * GRACE;
    const delivering = fresh();
    await pass(delivering, undefined, CAPPED);
    expect(delivering.closes).toEqual([]);

    sendBackRun("r1");
    const sentBack = now();
    clock = sentBack + GRACE - 1;
    const early = fresh();
    await pass(early, undefined, CAPPED);
    expect(early.closes).toEqual([]);
    clock = sentBack + GRACE;
    const recorded = fresh();
    await pass(recorded, undefined, CAPPED);
    expect(recorded.closes).toEqual(["r1"]);
    expect(getRun(db, "r1")).toMatchObject({ liveness: "parked", pending_launch: "relaunch", agent_session: "old-session" });
    // The worker was retired once, before the send-back.
    expect(retired("r1")).toHaveLength(1);

    freeTheSlot();
    const granted = fresh();
    await pass(granted, undefined, CAPPED);
    expect(granted.launches).toEqual(["r1:relaunch"]);
    expect(getRun(db, "r1")!.agent_session).toBe("old-session");
  });

  test.each(["dead", "idle"])("a held run whose worker was retired, still read %s at its release, is parked though the release steer is unacknowledged", async (read) => {
    delivered("r1", "live");
    tx(db, () => {
      db.query("UPDATE runs SET state = 'running', stage = 'build', stage_state = 'active' WHERE id = 'r1'").run();
      holdRun(db, getRun(db, "r1")!, "wait", "leader", now());
      db.query("UPDATE messages SET acked_at = ?1 WHERE run_id = 'r1'").run(now());
    });
    await pass(fresh(), undefined, CAPPED);
    expect(retired("r1")).toHaveLength(1);
    takeTheSlot();
    tx(db, () => db.query("UPDATE runs SET liveness = ?1 WHERE id = 'r1'").run(read));
    const { steer } = tx(db, () => releaseRun(db, getRun(db, "r1")!, "go on with option b", "leader", now()));
    clock = START + GRACE;
    const recorded = fresh();
    await pass(recorded, undefined, CAPPED);
    expect(recorded.closes).toEqual(["r1"]);
    expect(liveness("r1")).toBe("parked");
    expect(retired("r1")).toHaveLength(1);
    expect(unackedSteers(db, "r1").map((m) => m.id)).toEqual([steer!]);
  });

  test.each(["relaunch", "stage"] as const)("a run held at its cost cap with a %s pending frees its slot, is parked, and its release keeps that launch", async (launch) => {
    delivered("r1", "live");
    tx(db, () => {
      db.query("UPDATE runs SET state = 'running', stage = 'build', stage_state = 'waiting', waiting_since = ?1, pending_launch = ?2, stage_note = 'Fix the failing claim.' WHERE id = 'r1'").run(START, launch);
      appendEvent(db, { source: "daemon", kind: TASK_CAPPED_KIND, taskId: "t1", payload: { usd: 31, cap: 30 }, ts: START });
      holdAtCap(db, "r1", "claims failed", START);
    });
    await pass(fresh(), undefined, CAPPED);
    expect(holdsLease(db, "r1", "worker")).toBe(true);
    tx(db, () => db.query("UPDATE messages SET acked_at = ?1 WHERE run_id = 'r1'").run(START));
    await pass(fresh(), undefined, CAPPED);
    expect(liveCounts(db).worker ?? 0).toBe(0);
    expect(liveness("r1")).toBe("idle");

    clock = START + GRACE;
    const held = fresh();
    await pass(held, undefined, CAPPED);
    expect(held).toMatchObject({ exits: ["r1"], launches: [] });
    expect(getRun(db, "r1")).toMatchObject({ liveness: "parked", pending_launch: launch, stage_note: "Fix the failing claim." });
    clock += GRACE;
    await pass(fresh(), undefined, CAPPED);
    expect(retired("r1")).toHaveLength(1);

    tx(db, () => releaseRun(db, getRun(db, "r1")!, "Drop it and deliver.", "leader", now()));
    expect(getRun(db, "r1")!.pending_launch).toBe(launch);
    const released = fresh();
    await pass(released, undefined, CAPPED);
    expect(released.launches).toEqual([`r1:${launch}`]);
  });

  test.each(["idle", "dead"])("a held stage with no launch pending, its worker %s: the release's instruction joins its note, after the failure", async (read) => {
    delivered("r1", "live");
    tx(db, () => {
      db.query("UPDATE runs SET state = 'running', stage = 'build', stage_state = 'waiting', waiting_since = ?1, stage_note = 'Fix the major finding.' WHERE id = 'r1'").run(START);
      appendEvent(db, { source: "daemon", kind: TASK_CAPPED_KIND, taskId: "t1", payload: { usd: 31, cap: 30 }, ts: START });
      holdAtCap(db, "r1", "a major finding", START);
      db.query("UPDATE runs SET liveness = ?1 WHERE id = 'r1'").run(read);
      releaseRun(db, getRun(db, "r1")!, "Drop it and deliver.", "leader", START);
    });
    expect(getRun(db, "r1")).toMatchObject({ held_at: null, pending_launch: null });
    const inOrder = /Fix the major finding\.[\s\S]*Drop it and deliver\./;
    expect(getRun(db, "r1")!.stage_note).toMatch(inOrder);
    if (read === "dead") return;
    await pass(fresh(), undefined, CAPPED);
    expect(getRun(db, "r1")).toMatchObject({ stage_state: "active", stage_note: null });
    const started = JSON.parse((db.query("SELECT payload FROM events WHERE run_id = 'r1' AND kind = 'stage.started'").get() as { payload: string }).payload) as { steer: string };
    const steers = unackedSteers(db, "r1");
    expect(steers.at(-1)!.id).toBe(started.steer);
    expect(steers.at(-1)!.body).toMatch(inOrder);
  });

  test("a refused exit backs off and does not park", async () => {
    buildWaiting("r1");
    clock = START + GRACE;
    const recorded = fresh();
    await pass(recorded, () => ({ ok: false, detail: "ps cannot read the process table" }), CAPPED);
    expect(recorded.exits).toEqual(["r1"]);
    expect(recorded.closes).toEqual([]);
    expect(liveness("r1")).toBe("idle");
    expect(retired("r1")).toEqual([]);
    expect(recorded.logs.join("\n")).toContain("the idle worker of r1, waiting for its grant, did not exit (ps cannot read the process table; attempt 1)");
  });

  test("a failed close is logged and recorded, and the run is parked all the same", async () => {
    buildWaiting("r1");
    clock = START + GRACE;
    const recorded = { ...fresh(), closeFails: "its terminal host is not reachable" };
    await pass(recorded, undefined, CAPPED);
    expect(liveness("r1")).toBe("parked");
    expect(kinds("r1")).toContain("run.workspace_close_failed");
    expect(recorded.logs.join("\n")).toContain("t1's workspace was not closed: its terminal host is not reachable");
  });

  test("a parked run held and released keeps its pending launch; the release steer waits for the resume", async () => {
    buildWaiting("r1");
    clock = START + GRACE;
    await pass(fresh(), undefined, CAPPED);
    tx(db, () => holdRun(db, getRun(db, "r1")!, "wait", "leader", now()));
    freeTheSlot();
    const held = fresh();
    await pass(held, undefined, CAPPED);
    expect(held.launches).toEqual([]);
    const released = tx(db, () => releaseRun(db, getRun(db, "r1")!, "go on with option b", "leader", now()));
    expect(released.steer).not.toBeNull();
    expect(getRun(db, "r1")).toMatchObject({ held_at: null, pending_launch: "relaunch", liveness: "parked" });
    const recorded = fresh();
    await pass(recorded, undefined, CAPPED);
    expect(recorded.launches).toEqual(["r1:relaunch"]);
    expect(unackedSteers(db, "r1").map((m) => m.id)).toContain(released.steer!);
  });
});
