import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { FlowrynError } from "../../src/api/errors.ts";
import type { HandlerCtx } from "../../src/api/verbs.ts";
import { claimsOf, getClaimRound, latestClaimRound, settleClaimRound, stampClaimHead, type Claim, type ClaimRoundRow } from "../../src/claims/store.ts";
import { parseConfig, type FlowrynConfig } from "../../src/config/config.ts";
import { VERIFIER_SKILL, type StageDef, type WorkflowDef } from "../../src/config/workflows.ts";
import { contractRevision } from "../../src/contracts/revision.ts";
import { tx, type Db } from "../../src/db/db.ts";
import { appendEvent } from "../../src/db/events.ts";
import { holdRun, releaseRun } from "../../src/lifecycle/hold.ts";
import { Launcher, type LaunchMode } from "../../src/lifecycle/launcher.ts";
import { ensureLaunchOperation } from "../../src/lifecycle/operations.ts";
import { decideRiskyVerifier, undecidedRound } from "../../src/lifecycle/risky-verifier.ts";
import { cancelRun, getRunWithPolicy, type RunWithPolicy } from "../../src/lifecycle/runs.ts";
import { beginLastStage, positionOf, requestStage } from "../../src/lifecycle/stages.ts";
import { gitRunner } from "../../src/policy/git.ts";
import type { GitResult, GitRunner } from "../../src/policy/landed.ts";
import type { TerminalRuntime } from "../../src/runtime/terminal.ts";
import type { HostVerdict } from "../../src/sched/host.ts";
import { Scheduler, type SchedulerDeps } from "../../src/sched/scheduler.ts";
import { changedInWorktree, withSharedDeadline, type ChangedFiles } from "../../src/verify/changed.ts";
import { RISKY_PATHS } from "../../src/verify/risk.ts";
import { makeRepo } from "../helpers/fleet-env.ts";
import { makeHome, type TestHome } from "../helpers/harness.ts";

/**
 * A `verifier = "risky"` stage runs its verifier only for a risky change, decided once per claim round in the
 * scheduler's grant. Driven through the real scheduler and stage engine, with the host, quota and harness checks
 * stood in and the worker's exit and launch recorded.
 */

const CONFIG = `[tools]\nclaude = "/bin/true"\n\n[capacity]\ndocker_env = 2\n`;
const BUILDER = "builder-session";
const SAFE: ChangedFiles = { files: ["src/a.ts"], base: "main" };
const RISKY: ChangedFiles = { files: ["src/a.ts", "src/auth.ts"], base: "main" };
const VERIFY = 1;

const stage = (id: string, extra: Partial<StageDef> = {}): StageDef => ({ id, skill: null, gate: "none", pools: [], fresh: false, ...extra });
const RISKY_STAGE = stage("verify", { skill: VERIFIER_SKILL, fresh: true, verifier: true, risky: true, risky_paths: [...RISKY_PATHS], pools: ["docker_env"] });
const workflow = (ship: Partial<StageDef> = {}, verify: StageDef = RISKY_STAGE): WorkflowDef => ({ id: "v", stages: [stage("build"), verify, stage("ship", { gate: "merge", ...ship })] });

let h: TestHome;
let db: Db;
let config: FlowrynConfig;
let clock: number;
const now = () => clock;
const schedulers: Scheduler[] = [];

beforeEach(() => {
  clock = 1_000_000;
  h = makeHome();
  db = h.db();
  config = parseConfig(CONFIG, h.home);
  tx(db, () => {
    db.query("INSERT INTO projects (id, repo_url, path, default_branch, delivery_mode) VALUES ('web', '', ?1, 'main', 'local-only')").run(join(h.home, "web"));
    db.query("INSERT INTO harness_contracts (harness, version, revision, passed_at) VALUES ('claude', '1', ?1, 0)").run(contractRevision("claude"));
  });
});

afterEach(async () => {
  for (const s of schedulers.splice(0)) await s.stop();
  db.close();
  h.cleanup();
});

const runOf = (id = "r1"): RunWithPolicy => getRunWithPolicy(db, id)!;
const roundOf = (id = "r1"): ClaimRoundRow => latestClaimRound(db, id, "verify")!;

/** A ship in its build stage, its idle builder alive on a worker slot. */
function building(def: WorkflowDef = workflow(), id = "r1", startedAt = 1): void {
  const task = id.replace("r", "t");
  tx(db, () => {
    db.query("INSERT INTO task_policy (task_id, project_id, kind, delivery_mode, yolo, workflow, created_at) VALUES (?1, 'web', 'ship', 'local-only', 0, 'v', 0)").run(task);
    db.query(
      `INSERT INTO runs (id, task_id, harness, harness_version, model, state, liveness, workflow, workflow_def, stage, stage_state, agent_session, worktree_path, branch, base_sha,
         token_hash, started_at, updated_at, proc_pid, proc_start, proc_exe, idle_since, worker_started_at)
       VALUES (?1, ?2, 'claude', '1', 'opus', 'running', 'idle', 'v', ?3, 'build', 'active', ?4, ?5, 'b', 'abc', 'h', ?6, 1, 4242, 1, '/bin/claude', 1, 1)`,
    ).run(id, task, JSON.stringify(def), BUILDER, join(h.home, task), startedAt);
    db.query("INSERT INTO pool_leases (pool, run_id, stage, granted_at) VALUES ('worker', ?1, 'build', 0)").run(id);
    appendEvent(db, { source: "cli", kind: "run.dispatched", runId: id, taskId: task, payload: { title: "Fix it", body: "Fix it\n\n## Requirements\n1. It works.\n", kind: "ship", project: "web" }, ts: 0 });
  });
}

function toVerify(id = "r1"): void {
  const run = runOf(id);
  tx(db, () => requestStage(db, run, positionOf(db, run, run.kind).def, VERIFY, null, now()));
}

function atVerify(def?: WorkflowDef): void {
  building(def);
  toVerify();
}

function addClaim(source: Claim["source"]): void {
  const round = roundOf();
  db.query("UPDATE claim_rounds SET claims = ?2 WHERE id = ?1").run(round.id, JSON.stringify([...claimsOf(round), { id: "c2", source, text: "it holds" }]));
}

/** The run's first round at verify ended as `end` says, and the builder came back to build and left it again. */
function afterRound(end: "failed" | "cancelled"): string {
  atVerify();
  const first = roundOf();
  tx(db, () => {
    if (end === "failed") settleClaimRound(db, first, claimsOf(first).map((c) => ({ ...c, verdict: "fail" as const })), "aaa1111", now());
    const run = runOf();
    requestStage(db, run, positionOf(db, run, run.kind).def, 0, "fix it", now());
    db.query("UPDATE runs SET stage_state = 'active', pending_launch = NULL WHERE id = 'r1'").run();
  });
  toVerify();
  expect(getClaimRound(db, first.id)!.state).toBe(end);
  return first.id;
}

interface Recorded {
  exits: string[];
  launches: string[];
  /** Grant steps started, one per pass. */
  passes: number;
}
const fresh = (): Recorded => ({ exits: [], launches: [], passes: 0 });

function scheduler(recorded: Recorded, changedFiles?: SchedulerDeps["changedFiles"], over: Partial<SchedulerDeps> = {}): Scheduler {
  const s = new Scheduler({
    db,
    config: () => config,
    now,
    log: () => {},
    launch: (runId, mode) => {
      recorded.launches.push(`${runId}:${runOf(runId).stage}:${mode}`);
      db.query("UPDATE runs SET pending_launch = NULL WHERE id = ?1").run(runId);
    },
    isLaunching: () => false,
    exitWorker: async (runId) => {
      recorded.exits.push(runId);
      return { ok: true, detail: "SIGTERM" };
    },
    closeWorkspace: async () => {},
    notify: () => {},
    startDeps: { db, config: () => config, runtime: () => null, harnessVersion: async () => "1", git: async () => null, signIn: async () => null, now },
    kickJournal: () => {},
    host: async () => ({ ok: true, reason: "test" }) as HostVerdict,
    quota: async () => ({ state: "known", percent: 80, window: "five_hour", resets_at: null }),
    drainPanels: async () => {
      recorded.passes++;
      return 0;
    },
    ...(changedFiles ? { changedFiles } : {}),
    ...over,
  });
  schedulers.push(s);
  return s;
}

const payloads = (kind: string, id = "r1") =>
  (db.query("SELECT payload FROM events WHERE run_id = ?1 AND kind = ?2 ORDER BY seq").all(id, kind) as { payload: string }[]).map((e) => JSON.parse(e.payload) as Record<string, unknown>);
const kinds = (id = "r1") => (db.query("SELECT kind FROM events WHERE run_id = ?1 ORDER BY seq").all(id) as { kind: string }[]).map((e) => e.kind);
const dockerLeases = () => db.query("SELECT COUNT(*) AS n FROM pool_leases WHERE pool = 'docker_env'").get() as { n: number };

/** A changed-files read that stays pending until `answer`. */
function pendingRead() {
  let answer!: (changed: ChangedFiles) => void;
  let asked!: () => void;
  const reading = new Promise<void>((resolve) => (asked = resolve));
  const result = new Promise<ChangedFiles>((resolve) => (answer = resolve));
  const calls: string[] = [];
  const changedFiles = (run: RunWithPolicy): Promise<ChangedFiles> => {
    calls.push(run.id);
    asked();
    return result;
  };
  return { changedFiles, reading, answer, calls };
}

async function eventually(done: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !done(); i++) await Bun.sleep(10);
  expect(done()).toBe(true);
}

async function expectRuns(changedFiles: SchedulerDeps["changedFiles"], reason: string, files: number | null): Promise<void> {
  const recorded = fresh();
  await scheduler(recorded, changedFiles).passNow();
  expect(payloads("verifier.required")).toEqual([{ round: roundOf().id, stage: "verify", reason, files }]);
  expect(kinds()).not.toContain("verifier.skipped");
  expect(recorded.launches).toEqual(["r1:verify:stage"]);
  expect(runOf()).toMatchObject({ stage: "verify", stage_state: "active", parked_session: BUILDER });
  expect(roundOf().state).toBe("open");
  expect(dockerLeases()).toEqual({ n: 1 });
}

const neverRead = async (): Promise<ChangedFiles> => {
  throw new Error("git must not be read");
};

describe("the verifier runs, and its reason is recorded", () => {
  test("a risky file changed", async () => {
    atVerify();
    await expectRuns(async () => RISKY, "risky files changed: src/auth.ts", 2);
  });

  test("more than three risky files: the first three are named", async () => {
    atVerify();
    await expectRuns(async () => ({ files: ["auth/1.ts", "auth/2.ts", "auth/3.ts", "auth/4.ts", "auth/5.ts"], base: "main" }), "risky files changed: auth/1.ts, auth/2.ts, auth/3.ts (+2 more)", 5);
  });

  test("a design claim, without reading git", async () => {
    atVerify();
    addClaim("design-panel");
    await expectRuns(neverRead, "its claims include 1 from the design and 0 from the review panel", null);
  });

  test("a review panel claim, without reading git", async () => {
    atVerify();
    addClaim("review-panel");
    await expectRuns(neverRead, "its claims include 0 from the design and 1 from the review panel", null);
  });

  test("the last round failed, though no risky file is left", async () => {
    const failed = afterRound("failed");
    await expectRuns(neverRead, `the last verifier round (${failed}) failed`, null);
  });

  test("a read that answers an error", async () => {
    atVerify();
    await expectRuns(async () => ({ error: "boom" }), "the changed files could not be read (boom)", null);
  });

  test("a read that throws", async () => {
    atVerify();
    await expectRuns(async () => {
      throw new Error("no worktree");
    }, "the changed files could not be read (no worktree)", null);
  });

  test("nothing wired to read them", async () => {
    atVerify();
    await expectRuns(undefined, "the changed files could not be read (nothing reads them here)", null);
  });

  test("a read that finds no changed file", async () => {
    atVerify();
    await expectRuns(async () => ({ files: [], base: "main" }), "no changed files were found", 0);
  });

  test.each([
    ["the local main was moved to the branch head", ["update-ref", "refs/heads/main", "b"]],
    ["the worktree was detached at main", ["checkout", "-q", "--detach", "main"]],
  ])("a risky commit that git no longer lists: %s", async (_, hide) => {
    const repo = makeRepo(join(h.home, "web"));
    const worktree = join(h.home, "t1");
    const git = (cwd: string, ...args: string[]) => expect(Bun.spawnSync(["git", ...args], { cwd }).exitCode).toBe(0);
    git(repo, "worktree", "add", "-q", "-b", "b", worktree);
    writeFileSync(join(worktree, "auth.ts"), "changed\n");
    git(worktree, "add", ".");
    git(worktree, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "auth");
    const read = () => changedInWorktree(gitRunner("git"), worktree, "main");
    expect(await read()).toEqual({ files: ["auth.ts"], base: "main" });
    git(worktree, ...hide);
    atVerify();
    await expectRuns(read, "no changed files were found", 0);
  });

  test("a stage frozen without its paths still matches the built-in ones", async () => {
    atVerify(workflow({}, stage("verify", { fresh: true, verifier: true, risky: true, pools: ["docker_env"] })));
    await expectRuns(async () => RISKY, "risky files changed: src/auth.ts", 2);
  });
});

describe("the verifier is skipped", () => {
  test("no risky file: the round ends with why, no slot is taken, and ship is requested without claiming a check", async () => {
    atVerify();
    const recorded = fresh();
    await scheduler(recorded, async () => SAFE).passNow();
    const reason = "none of the 1 file changed is a risky path";
    expect(roundOf()).toMatchObject({ state: "cancelled", note: `skipped: ${reason}` });
    expect(payloads("verifier.skipped")).toEqual([{ round: roundOf().id, stage: "verify", reason, files: 1 }]);
    expect(kinds()).not.toContain("verifier.required");
    expect(runOf()).toMatchObject({ stage: "ship", stage_state: "waiting", pending_launch: "relaunch" });
    expect(runOf().stage_note).toContain(`The verifier did not run: ${reason}`);
    expect(runOf().stage_note).not.toMatch(/verified|checked|held/);
    expect(dockerLeases()).toEqual({ n: 0 });
    expect(recorded.launches).toEqual([]);
    expect(kinds().slice(-3)).toEqual(["claims.cancelled", "verifier.skipped", "stage.requested"]);
  });

  test("a cancelled round before this one does not count as failed", async () => {
    afterRound("cancelled");
    await scheduler(fresh(), async () => SAFE).passNow();
    expect(payloads("verifier.skipped")).toHaveLength(1);
    expect(runOf().stage).toBe("ship");
  });

  test("the skip's own kick grants ship, and then the passes stop", async () => {
    atVerify();
    const recorded = fresh();
    await scheduler(recorded, async () => SAFE).passNow();
    await eventually(() => recorded.launches.length > 0);
    await Bun.sleep(150);
    expect(recorded.launches).toEqual(["r1:ship:relaunch"]);
    expect(recorded.passes).toBe(2);
  });
});

async function skipThenShip(): Promise<Recorded> {
  const recorded = fresh();
  const s = scheduler(recorded, async () => SAFE);
  await s.passNow();
  await s.passNow();
  expect(payloads("verifier.skipped")).toHaveLength(1);
  expect(runOf()).toMatchObject({ stage: "ship", stage_state: "active" });
  return recorded;
}

describe("the builder's session after a skip", () => {
  const builders: [string, () => void][] = [
    ["alive", () => {}],
    [
      "parked, its slot freed and its terminal closed",
      () => {
        db.query("UPDATE pool_leases SET released_at = 1, released_by = 'waiting for a worker slot' WHERE run_id = 'r1'").run();
        db.query("UPDATE runs SET liveness = 'parked', proc_pid = NULL, proc_start = NULL, proc_exe = NULL WHERE id = 'r1'").run();
      },
    ],
    ["read idle though its process is gone", () => db.query("UPDATE runs SET liveness = 'idle', proc_pid = 999999 WHERE id = 'r1'").run()],
  ];
  test.each(builders)("resumes with the builder %s", async (_, shape) => {
    atVerify();
    shape();
    const recorded = await skipThenShip();
    expect(recorded.launches).toEqual(["r1:ship:relaunch"]);
    expect(runOf()).toMatchObject({ agent_session: BUILDER, parked_session: null });
    expect(kinds()).not.toContain("run.fresh_worker");
  });

  test("a transcript that is gone gives a fresh session", async () => {
    atVerify();
    db.query("UPDATE runs SET transcript_path = ?1 WHERE id = 'r1'").run(join(h.home, "gone.jsonl"));
    expect((await skipThenShip()).launches).toEqual(["r1:ship:stage"]);
    expect(runOf().agent_session).not.toBe(BUILDER);
  });

  test("a transcript that is there is resumed", async () => {
    atVerify();
    const transcript = join(h.home, "kept.jsonl");
    writeFileSync(transcript, "{}\n");
    db.query("UPDATE runs SET transcript_path = ?1 WHERE id = 'r1'").run(transcript);
    expect((await skipThenShip()).launches).toEqual(["r1:ship:relaunch"]);
  });

  test("a next stage that starts fresh gets a fresh session", async () => {
    atVerify(workflow({ fresh: true }));
    expect((await skipThenShip()).launches).toEqual(["r1:ship:stage"]);
    expect(runOf().agent_session).not.toBe(BUILDER);
  });

  test("the real launcher resumes the session on the next stage's own model and effort", async () => {
    const claudeDir = join(h.home, "claude");
    mkdirSync(claudeDir);
    writeFileSync(join(claudeDir, ".claude.json"), "{}");
    config = parseConfig(`${CONFIG}\n[workers]\ntmp_root = ${JSON.stringify(h.tmpRoot)}\n\n[workers.claude]\nconfig_dir = ${JSON.stringify(claudeDir)}\n`, h.home);
    atVerify(workflow({ model: "sonnet", effort: "high" }));
    const repo = makeRepo(join(h.home, "web"));
    Bun.spawnSync(["git", "worktree", "add", "-q", "-b", "b", join(h.home, "t1")], { cwd: repo });
    const agentArgs: string[][] = [];
    const launcher = new Launcher({
      db,
      config: () => config,
      runtime: () =>
        ({
          endpoint: "/tmp/herdr.sock",
          openWorkspace: async () => ({ workspaceId: "w", rootPaneId: "w:1" }),
          tagPane: async () => {},
          closeWorkspace: async () => {},
          startAgent: async (_pane: string, launch: { args: string[] }) => void agentArgs.push(launch.args),
          harnessProcess: async () => ({ identity: { pid: 5151, start: 2, exe: "/bin/claude" }, process: { argv0: "claude" } }),
          readPane: async () => null,
        }) as unknown as TerminalRuntime,
      log: () => {},
      now,
      git: async (args, cwd) => {
        const proc = Bun.spawnSync(["git", ...args], { cwd: cwd ?? repo });
        return { exitCode: proc.exitCode, stdout: proc.stdout.toString(), stderr: proc.stderr.toString() };
      },
      gitTimeoutMs: 10_000,
      flowrynBin: async () => "/bin/true",
      socketPath: join(h.home, "sock"),
      home: h.home,
      refreshNoMistakesSettings: () => {},
    });
    const launched: Promise<string>[] = [];
    const s = scheduler(fresh(), async () => SAFE, { launch: (runId: string, mode: LaunchMode, operation?: string) => void launched.push(launcher.launch(runId, mode, operation)) });
    await s.passNow();
    await s.passNow();
    await Promise.all(launched);
    expect(payloads("run.failed")).toEqual([]);
    expect(payloads("run.launched")).toEqual([expect.objectContaining({ mode: "relaunch", model: "sonnet", effort: "high" })]);
    expect(agentArgs).toHaveLength(1);
    expect(agentArgs[0]!.join(" ")).toContain(BUILDER);
    expect(runOf()).toMatchObject({ stage: "ship", agent_session: BUILDER, model: "sonnet", effort: "high" });
  });
});

describe("a round is decided once", () => {
  test("a restarted daemon launches the decided verifier without reading the files again", async () => {
    atVerify();
    let reads = 0;
    const read = async (): Promise<ChangedFiles> => {
      reads++;
      return reads === 1 ? RISKY : SAFE;
    };
    const held = fresh();
    const full = scheduler(held, read, { host: async () => ({ ok: false, reason: "busy", holds: ["memory"], problems: { memory: "memory low" } }) as unknown as HostVerdict });
    await full.passNow();
    await full.stop();
    expect(held.launches).toEqual([]);
    expect(payloads("verifier.required")).toHaveLength(1);

    const recorded = fresh();
    await scheduler(recorded, read).passNow();
    expect(recorded.launches).toEqual(["r1:verify:stage"]);
    expect(reads).toBe(1);
    expect(payloads("verifier.required")).toHaveLength(1);
  });

  const nothing: [string, () => void][] = [
    ["a parked session", () => db.query("UPDATE runs SET parked_session = 'builder' WHERE id = 'r1'").run()],
    ["an open operation", () => tx(db, () => ensureLaunchOperation(db, runOf(), "stage", "resume", "cli", now()))],
    ["a hold", () => db.query("UPDATE runs SET held_at = 1, held_reason = 'wait' WHERE id = 'r1'").run()],
    ["a verifier that started", () => tx(db, () => stampClaimHead(db, "r1", "verify", "aaa1111", null, now()))],
    ["a stage already active", () => db.query("UPDATE runs SET stage_state = 'active' WHERE id = 'r1'").run()],
    ["a run that ended", () => tx(db, () => cancelRun(db, runOf(), "stop", "cli", now()))],
  ];
  test.each(nothing)("nothing is decided for %s", (_, shape) => {
    atVerify();
    expect(undecidedRound(db, runOf(), RISKY_STAGE)?.id).toBe(roundOf().id);
    shape();
    expect(undecidedRound(db, runOf(), RISKY_STAGE)).toBeNull();
  });

  test("a verifier = true stage always runs, and git is not read for it or for any other stage", async () => {
    const always = stage("verify", { skill: VERIFIER_SKILL, fresh: true, verifier: true, pools: ["docker_env"] });
    atVerify(workflow({}, always));
    building(workflow(), "r2");
    db.query("UPDATE runs SET stage_state = 'waiting', pending_launch = 'stage' WHERE id = 'r2'").run();
    expect(undecidedRound(db, runOf(), always)).toBeNull();
    let reads = 0;
    const recorded = fresh();
    await scheduler(recorded, async () => {
      reads++;
      return SAFE;
    }).passNow();
    expect(recorded.launches.toSorted()).toEqual(["r1:verify:stage", "r2:build:stage"]);
    expect(reads).toBe(0);
    expect(kinds()).not.toContain("verifier.required");
  });

  test("an operation already open at the verifier runs it, with no decision", async () => {
    atVerify();
    tx(db, () => ensureLaunchOperation(db, runOf(), "stage", "resume", "cli", now()));
    const recorded = fresh();
    await scheduler(recorded, async () => SAFE).passNow();
    expect(recorded.launches).toEqual(["r1:verify:stage"]);
    expect(kinds()).not.toContain("verifier.required");
    expect(kinds()).not.toContain("verifier.skipped");
  });
});

const dockerHeld = async () => ({ ok: true, reason: "test", docker_hold: "the Docker VM disk is full" }) as HostVerdict;

/** r1 waits at verify; r2 waits to start its build again, further from shipping, so it is granted after r1. */
function twoRuns(): void {
  atVerify();
  building(workflow(), "r2", 2);
  db.query("UPDATE runs SET stage_state = 'waiting', pending_launch = 'stage', waiting_since = ?1 WHERE id = 'r2'").run(now());
}

describe("the run changes while its files are read", () => {
  test.each([["safe", SAFE], ["risky", RISKY]])("cancelled meanwhile (%s): moved, nothing recorded or launched", async (_, changed) => {
    atVerify();
    const read = pendingRead();
    const recorded = fresh();
    const pass = scheduler(recorded, read.changedFiles).passNow();
    await read.reading;
    tx(db, () => cancelRun(db, runOf(), "stop", "cli", now()));
    read.answer(changed);
    await pass;
    expect(kinds()).not.toContain("verifier.skipped");
    expect(kinds()).not.toContain("verifier.required");
    expect(recorded.launches).toEqual([]);
    expect(runOf()).toMatchObject({ state: "cancelled", stage: "verify" });
  });

  test("decideRiskyVerifier answers moved", async () => {
    atVerify();
    const read = pendingRead();
    const run = runOf();
    const decision = decideRiskyVerifier({ db, now, changedFiles: read.changedFiles }, run, positionOf(db, run, run.kind));
    tx(db, () => cancelRun(db, runOf(), "stop", "cli", now()));
    read.answer(SAFE);
    expect(await decision).toBe("moved");
  });

  test("a run routed to verify while an earlier candidate is read is decided before it launches", async () => {
    twoRuns();
    const read = pendingRead();
    const recorded = fresh();
    const s = scheduler(recorded, (run) => (run.id === "r1" ? read.changedFiles(run) : Promise.resolve(RISKY)));
    const pass = s.passNow();
    await read.reading;
    toVerify("r2");
    read.answer(RISKY);
    await pass;
    expect(payloads("verifier.required", "r2")).toHaveLength(1);
    expect(recorded.launches).toEqual(["r1:verify:stage", "r2:verify:stage"]);
    const r2 = kinds("r2");
    expect(r2.indexOf("verifier.required")).toBeLessThan(r2.indexOf("stage.started"));
    expect(dockerLeases()).toEqual({ n: 2 });
  });

  test("such a run is granted as the verifier it now is, not the build it was listed as: a Docker hold keeps it waiting", async () => {
    twoRuns();
    const read = pendingRead();
    const recorded = fresh();
    const s = scheduler(recorded, (run) => (run.id === "r1" ? read.changedFiles(run) : Promise.resolve(RISKY)), { host: dockerHeld });
    const pass = s.passNow();
    await read.reading;
    toVerify("r2");
    read.answer(RISKY);
    await pass;
    expect(payloads("verifier.required", "r2")).toHaveLength(1);
    expect(recorded.launches).toEqual([]);
    expect(runOf("r2").stage_state).toBe("waiting");
  });

  test("a run held while an earlier candidate is read is not launched undecided; its release is decided", async () => {
    twoRuns();
    toVerify("r2");
    const read = pendingRead();
    const recorded = fresh();
    const s = scheduler(recorded, (run) => (run.id === "r1" ? read.changedFiles(run) : Promise.resolve(SAFE)));
    const pass = s.passNow();
    await read.reading;
    tx(db, () => holdRun(db, runOf("r2"), "wait", "leader", now()));
    read.answer(RISKY);
    await pass;
    expect(recorded.launches).toEqual(["r1:verify:stage"]);
    expect(runOf("r2").stage_state).toBe("waiting");
    tx(db, () => releaseRun(db, runOf("r2"), "go on", "leader", now()));
    await s.passNow();
    expect(payloads("verifier.skipped", "r2")).toHaveLength(1);
  });

  test("a run held at any other stage while an earlier candidate is read is not launched; its release launches it", async () => {
    twoRuns();
    const read = pendingRead();
    const recorded = fresh();
    const s = scheduler(recorded, read.changedFiles);
    const pass = s.passNow();
    await read.reading;
    tx(db, () => holdRun(db, runOf("r2"), "wait", "leader", now()));
    read.answer(RISKY);
    await pass;
    expect(recorded.launches).toEqual(["r1:verify:stage"]);
    expect(runOf("r2")).toMatchObject({ stage: "build", stage_state: "waiting" });
    tx(db, () => releaseRun(db, runOf("r2"), "go on", "leader", now()));
    await s.passNow();
    expect(recorded.launches).toEqual(["r1:verify:stage", "r2:build:stage"]);
    expect(runOf("r2").stage_state).toBe("active");
  });

  test("a scheduler stopped during the read launches nothing; the next one launches the decided verifier", async () => {
    atVerify();
    const read = pendingRead();
    const stopping = fresh();
    const s = scheduler(stopping, read.changedFiles);
    const pass = s.passNow();
    await read.reading;
    const stopped = s.stop();
    read.answer(RISKY);
    await Promise.all([pass, stopped]);
    expect(stopping.launches).toEqual([]);
    const recorded = fresh();
    await scheduler(recorded, async () => SAFE).passNow();
    expect(recorded.launches).toEqual(["r1:verify:stage"]);
  });

  test("a run routed to verify after the grant's first read is not launched by its transaction: the next pass decides it", async () => {
    building();
    db.query("UPDATE runs SET stage_state = 'waiting', pending_launch = 'stage' WHERE id = 'r1'").run();
    let moved = false;
    const recorded = fresh();
    const reads: string[] = [];
    const s = scheduler(
      recorded,
      async (run) => {
        reads.push(run.id);
        return RISKY;
      },
      {
        startDeps: {
          db,
          config: () => config,
          runtime: () => null,
          harnessVersion: async () => {
            if (!moved) toVerify();
            moved = true;
            return "1";
          },
          git: async () => null,
          signIn: async () => null,
          now,
        },
      },
    );
    await s.passNow();
    expect(moved).toBe(true);
    expect({ launches: recorded.launches, reads, state: runOf().stage_state }).toEqual({ launches: [], reads: [], state: "waiting" });
    expect(kinds()).not.toContain("stage.started");
    // Its own kick brings the next pass.
    await eventually(() => recorded.launches.length > 0);
    expect(recorded.launches).toEqual(["r1:verify:stage"]);
    expect(payloads("verifier.required")).toHaveLength(1);
  });
});

describe("one deadline for every git command of a read", () => {
  test("slow commands together end at it, each given only the time left", async () => {
    let elapsed = 0;
    const given: number[] = [];
    const slow = (timeoutMs: number): GitRunner => async (): Promise<GitResult> => {
      given.push(timeoutMs);
      elapsed += 12_000;
      return { code: 0, stdout: "abc\n", stderr: "" };
    };
    const git = withSharedDeadline(slow, () => elapsed);
    const changed = await changedInWorktree(git, "/repo", "main");
    expect(given).toEqual([30_000, 18_000, 6_000]);
    expect(changed).toEqual({ error: expect.stringContaining("30 s") });
    expect(await git(["status"], "/repo")).toMatchObject({ code: 124, stdout: "" });
  });
});

test("the builder cannot begin ship past the verifier itself", async () => {
  building();
  const ctx = { db, config: () => config, now, via: "socket", caller: { role: "worker", runId: "r1", taskId: "t1" }, sched: { grantNow: async () => false, kick: () => {} } } as unknown as HandlerCtx;
  const refusal = await beginLastStage(ctx, "r1", "ship").then(
    () => null,
    (error: FlowrynError) => error,
  );
  expect(refusal).toMatchObject({ code: "wrong_stage", message: "stage build comes before the verify review; you cannot begin ship yet" });
  expect(runOf().stage).toBe("build");
});
