import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_TIMING } from "../../src/config/workers.ts";
import { FlowrynError } from "../../src/api/errors.ts";
import { composeBriefing } from "../../src/attention/briefing.ts";
import { openItem } from "../../src/attention/items.ts";
import { migrate, openDb, tx, type Db } from "../../src/db/db.ts";
import { appendEvent } from "../../src/db/events.ts";
import { resumableParks } from "../../src/attention/parked-work.ts";
import { CAP_LIFTED_KIND, COST_CAP_BY } from "../../src/cost/cap.ts";
import type { HandlerCtx } from "../../src/api/verbs.ts";
import { HOLD_VERBS, heldBlocker, heldLine, holdRun, landedResumeTask, releaseRun, releaseToMergeLanded, requireNotHeld, resumeNoteOf, resumeReason, resumeTaskOf, stopHint, withResumeNote } from "../../src/lifecycle/hold.ts";
import { MERGE_MAIN_KIND } from "../../src/lifecycle/merge-main.ts";
import { waitingOnOthers } from "../../src/lifecycle/idle-alert.ts";
import { NO_GIT_FACTS, runIdleNudge } from "../../src/lifecycle/idle-nudge.ts";
import { getRun, getRunWithPolicy, holdReason } from "../../src/lifecycle/runs.ts";
import { phaseReadiness } from "../../src/lifecycle/stacks.ts";
import { pendingWait } from "../../src/lifecycle/turn-end-guard.ts";
import { recordGatePass } from "../../src/policy/gates.ts";
import type { GateRow } from "../../src/lifecycle/stages.ts";
import { parseConfig } from "../../src/config/config.ts";
import { contractRevision } from "../../src/contracts/revision.ts";
import type { HostVerdict } from "../../src/sched/host.ts";
import { Scheduler } from "../../src/sched/scheduler.ts";

/**
 * A leader's hold on a running task (docs/notes/2026-11-28-a-leader-can-nu.md): one steer to stop,
 * no idle nudge or pointer, no automatic gate pass, no plan successor; release lifts it with the
 * leader's instruction.
 */

const MIN = 60_000;

let dir: string;
let db: Db;
let clock: number;

function run() {
  return getRun(db, "r1")!;
}

function steers(): { body: string; end_turn: number }[] {
  return db.query("SELECT body, end_turn FROM messages WHERE run_id = 'r1' ORDER BY created_at, id").all() as { body: string; end_turn: number }[];
}

function events(kind: string): Record<string, unknown>[] {
  return (db.query("SELECT payload FROM events WHERE kind = ?1 ORDER BY seq").all(kind) as { payload: string }[]).map((e) => JSON.parse(e.payload) as Record<string, unknown>);
}

function hold(reason = "the user wants to see design artifacts first") {
  return tx(db, () => holdRun(db, run(), reason, "leader", clock));
}

function release(instruction = "Continue the build.") {
  return tx(db, () => releaseRun(db, run(), instruction, "leader", clock));
}

/** The worker stopped at `clock` with its stage unfinished: work an idle nudge would name. */
function stopped(): void {
  tx(db, () => db.query("UPDATE runs SET liveness = 'idle', idle_since = ?1, busy_until = NULL WHERE id = 'r1'").run(clock));
}

function nudge() {
  return tx(db, () => runIdleNudge(db, run(), { facts: NO_GIT_FACTS, config: { firstMs: 10 * MIN, max: 3 }, timing: DEFAULT_TIMING, restartBusy: false }, clock));
}

function thrown(fn: () => unknown): FlowrynError {
  try {
    fn();
  } catch (error) {
    if (error instanceof FlowrynError) return error;
    throw error;
  }
  throw new Error("expected a FlowrynError");
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "fw-hold-"));
  db = openDb(join(dir, "flowryn.db"));
  migrate(db);
  clock = 10_000_000;
  tx(db, () => {
    db.query("INSERT INTO projects (id, repo_url, path, default_branch, delivery_mode, autonomy) VALUES ('p', '', '/p', 'main', 'direct-PR', 'plan')").run();
    db.query("INSERT INTO task_policy (task_id, project_id, kind, delivery_mode, yolo, workflow, created_at) VALUES ('t1', 'p', 'ship', 'direct-PR', 0, 'fix', 0)").run();
    db.query(
      `INSERT INTO runs (id, task_id, harness, harness_version, state, liveness, workflow, stage, stage_state, stage_started_at, worktree_path, branch, base_sha, token_hash, started_at, updated_at, pane_id, worker_started_at)
       VALUES ('r1', 't1', 'claude', 'v', 'running', 'busy', 'fix', 'build', 'active', ?1, '/w', 'b', 's', 'h', ?1, ?1, 'w1:p1', ?1)`,
    ).run(clock);
  });
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("hold and release", () => {
  test("hold records the reason, sends one end-turn steer naming it, and an event; a second hold is refused", () => {
    const held = hold();
    expect(run()).toMatchObject({ held_at: clock, held_reason: "the user wants to see design artifacts first" });
    expect(steers()).toEqual([{ body: expect.stringContaining("Reason: the user wants to see design artifacts first"), end_turn: 1 }]);
    expect(events("run.held")).toEqual([{ by: "leader", steer: held.steer, reason: "the user wants to see design artifacts first" }]);
    expect(heldLine(run())).toBe("held: the user wants to see design artifacts first");
    expect(thrown(() => hold("again")).message).toContain("already held");
    expect(steers()).toHaveLength(1);
  });

  test("a resume note (--until) leads the reason, one sanitized line kept to 100 chars; width cuts take the reason, never the note; a blank one keeps the reason", () => {
    expect(withResumeNote("memory pressure", "the fix lands")).toBe("resume when: the fix lands · memory pressure");
    expect(withResumeNote("", "the fix lands")).toBe("resume when: the fix lands");
    expect(withResumeNote("by leader", "  ")).toBe("by leader");
    expect(withResumeNote("by leader", undefined)).toBe("by leader");
    const long = withResumeNote("r", `a\nb${"x".repeat(200)}`);
    expect(long).not.toContain("\n");
    expect(long.length).toBeLessThanOrEqual("resume when:  · r".length + 100);
    const note = "the memory fix lands and swap stays under one gigabyte for an hour";
    const noted = withResumeNote(`memory pressure ${"y".repeat(200)}`, note);
    expect(holdReason(`cancelled: ${noted}`)).toContain(note);
    const longReason = `stop until the memory fix lands\n${"keep the branch as it is. ".repeat(12)}\nthen rerun the bench`;
    hold(withResumeNote(longReason, note));
    expect(run().held_reason).toBe(`resume when: ${note} · ${longReason}`);
    expect(steers()[0]!.body).toContain(longReason);
    expect(heldLine(run(), 200)).toStartWith(`held: resume when: ${note} · stop until`);
  });

  test("the resume note reads back from a hold's or a cancel's stored reason; a reason without one is a stop", () => {
    const noted = withResumeNote("memory pressure", "task:fix-mem-ab lands · then rerun");
    expect(resumeNoteOf(noted)).toBe("task:fix-mem-ab lands");
    expect(resumeNoteOf(holdReason(`cancelled: ${withResumeNote("by leader", "the fix lands")}`))).toBe("the fix lands");
    expect(resumeNoteOf(withResumeNote("", "the fix lands"))).toBe("the fix lands");
    for (const stop of ["cancelled: by leader", "by leader", "", null]) expect(resumeNoteOf(stop)).toBeNull();
    expect(resumeTaskOf("task:fix-mem-ab lands")).toBe("fix-mem-ab");
    expect(resumeTaskOf("task:fix-mem-ab")).toBe("fix-mem-ab");
    expect(resumeTaskOf("the task:fix-mem-ab lands")).toBeNull();
    expect(resumeTaskOf("task:Bad_Id")).toBeNull();
  });

  test("a task: resume condition must name a task Flowryn knows; words are never checked", () => {
    expect(resumeReason(db, "by leader", "task:t1 lands")).toBe("resume when: task:t1 lands · by leader");
    expect(resumeReason(db, "by leader", "the nightly run is green")).toBe("resume when: the nightly run is green · by leader");
    for (const bad of ["task:no-such-task", "task:Bad_Id lands", "task:"]) {
      const error = thrown(() => resumeReason(db, "by leader", bad));
      expect(error).toBeInstanceOf(FlowrynError);
      expect(error.message).toContain("no such task");
    }
    expect(stopHint("leader", undefined)).toHaveLength(1);
    expect(stopHint("leader", " ")).toHaveLength(1);
    expect(stopHint("leader", "the fix lands")).toEqual([]);
    expect(stopHint("human", undefined)).toEqual([]);
  });

  test("a hold with no reason says so; the reason is untrusted text kept to one sanitized line where shown", () => {
    hold("");
    expect(heldLine(run())).toBe("held: no reason given");
    tx(db, () => db.query("UPDATE runs SET held_reason = ?1 WHERE id = 'r1'").run("line one\n\u001b[31mline two"));
    expect(heldLine(run())).not.toContain("\n");
    expect(heldLine(run())).not.toContain("\u001b");
  });

  test("release needs an instruction, lifts the hold and steers the worker with it", () => {
    expect(thrown(() => release()).message).toContain("not held");
    hold();
    clock += 5 * MIN;
    expect(thrown(() => release("   ")).message).toContain("--body-file");
    expect(run().held_at).toBe(clock - 5 * MIN);
    const released = release("Continue: the user approved the mockups.");
    expect(run()).toMatchObject({ held_at: null, held_reason: null });
    expect(steers()[1]).toEqual({ body: expect.stringContaining("Continue: the user approved the mockups."), end_turn: 0 });
    expect(events("run.released")).toEqual([{ by: "leader", steer: released.steer, held_ms: 5 * MIN, chars: 40 }]);
  });

  test("a stage that waited through the hold waits for capacity only from the release", () => {
    tx(db, () => db.query("UPDATE runs SET stage_state = 'waiting', waiting_since = ?1 WHERE id = 'r1'").run(clock));
    hold();
    clock += 120 * MIN;
    release();
    expect(run().waiting_since).toBe(clock);
  });

  test("release leaves a run that is not waiting with no waiting time", () => {
    hold();
    clock += 5 * MIN;
    release();
    expect(run().waiting_since).toBeNull();
  });

  test("a finished run cannot be held; a held run that ended is released with no steer", () => {
    tx(db, () => db.query("UPDATE runs SET state = 'cleaned' WHERE id = 'r1'").run());
    expect(thrown(() => hold()).code).toBe("run_not_active");
    tx(db, () => db.query("UPDATE runs SET held_at = ?1, held_reason = 'r' WHERE id = 'r1'").run(clock));
    expect(release().steer).toBeNull();
    expect(steers()).toHaveLength(0);
  });

  test("a hold closes the run's open worker_stalled pointer: the worker was told to wait", () => {
    tx(db, () => {
      const { seq } = appendEvent(db, { source: "reconciler", kind: "run.idle_stalled", runId: "r1", taskId: "t1", payload: {}, ts: clock });
      openItem(db, { kind: "worker_stalled", eventSeq: seq, taskId: "t1", runId: "r1", line: "stalled", now: clock });
    });
    hold();
    expect(db.query("SELECT state FROM items WHERE kind = 'worker_stalled'").get()).toEqual({ state: "resolved" });
  });
});

describe("flowryn release --lift-cap (docs/notes/2026-12-31-a-task-past-q7.md)", () => {
  const releaseVerb = HOLD_VERBS.find((v) => v.name === "release")!;
  const applyRelease = (args: Record<string, string>) =>
    tx(db, () => releaseVerb.apply!({ db, now: () => clock, caller: { role: "leader", runId: null, taskId: null } } as unknown as HandlerCtx, { target: "r1", ...args }, undefined));

  test("on a cap hold it lifts the cap with its reason and releases; on a leader's hold it is refused and nothing changes", () => {
    hold();
    expect(thrown(() => applyRelease({ body: "Go on.", "lift-cap": "worth it" })).code).toBe("bad_args");
    expect(run().held_at).not.toBeNull();
    expect(events(CAP_LIFTED_KIND)).toEqual([]);
    release();
    tx(db, () => holdRun(db, run(), "past its cap", COST_CAP_BY, clock, { steer: false }));
    const out = applyRelease({ body: "Go on: the last finding is a one-liner.", "lift-cap": "one finding left, a one-liner" });
    expect(out.data).toMatchObject({ released: true, cap: "lifted" });
    expect(run().held_at).toBeNull();
    expect(events(CAP_LIFTED_KIND)).toEqual([{ by: "leader", reason: "one finding left, a one-liner", usd: null, cap: null }]);
  });
});

describe("a held task waits rightly", () => {
  test("a held task gets no idle nudge; after its release the nudge comes back", () => {
    hold();
    stopped();
    expect(pendingWait(db, run(), clock, "reconciler")).toBe("held by the leader");
    expect(waitingOnOthers(db, run())).toBe(true);
    clock += 60 * MIN;
    expect(nudge().steer).toBeNull();
    expect(events("run.idle_nudge")).toHaveLength(0);
    release();
    // The worker acted on the release steer and stopped again with its stage still open.
    tx(db, () => db.query("UPDATE messages SET acked_at = ?1 WHERE run_id = 'r1'").run(clock));
    stopped();
    clock += 10 * MIN;
    expect(nudge().steer).not.toBeNull();
  });

  test("a held task's gate does not auto-pass: an automatic channel is refused, a human one is not", () => {
    hold();
    for (const channel of ["autonomous", "evidence", "validator", "away-validator", "yolo"] as const) expect(thrown(() => requireNotHeld(run(), channel)).code).toBe("task_held");
    for (const channel of ["cli-tty", "board", "page", "claude-ask"] as const) expect(() => requireNotHeld(run(), channel)).not.toThrow();
    // The gate pass itself refuses before it records an approval.
    tx(db, () => db.query("INSERT INTO gates (id, run_id, stage, kind, state, review_url, opened_at) VALUES ('g1', 'r1', 'design', 'review', 'open', 'x', ?1)").run(clock));
    const gate = db.query("SELECT * FROM gates WHERE id = 'g1'").get() as GateRow;
    expect(thrown(() => tx(db, () => recordGatePass(db, getRunWithPolicy(db, "r1")!, gate, { channel: "autonomous", actor: "standing approval u1", head: "h", config: parseConfig("", "/tmp/h") }, clock))).code).toBe("task_held");
    expect(db.query("SELECT COUNT(*) AS n FROM approvals").get()).toEqual({ n: 0 });
  });

  test("a plan successor of a held task does not start, even once the held task landed", () => {
    const backlog = [
      { id: "t1", state: "in_flight", deps: [] },
      { id: "t2", state: "queued", deps: ["blocked-by:t1"] },
    ] as never;
    expect(heldBlocker(db, ["t1"])).toBeNull();
    expect(phaseReadiness(db, "t2", backlog, ["t1"])).toEqual({ ready: false, waiting: ["t1"], why: null });
    hold();
    expect(phaseReadiness(db, "t2", backlog, ["t1"])).toEqual({ ready: false, waiting: ["t1"], why: "t1 is held by the leader", held: "t1" });
    // Landed (merged and cleaned up) while held: the successor still waits for the release.
    tx(db, () => db.query("UPDATE runs SET state = 'cleaned' WHERE id = 'r1'").run());
    expect(phaseReadiness(db, "t2", backlog, ["t1"])).toMatchObject({ ready: false, held: "t1" });
    release();
    expect(phaseReadiness(db, "t2", backlog, ["t1"]).ready).toBe(true);
  });
});

describe("where a hold shows", () => {
  test("the briefing lists a held task with its reason and the release command", () => {
    expect(composeBriefing(db, { now: clock, ageMs: 0, session: null, markMorning: false } as never).text).not.toContain("Held by the leader");
    hold();
    const text = composeBriefing(db, { now: clock, ageMs: 0, session: null, markMorning: false } as never).text;
    expect(text).toContain("Held by the leader (1):\n- [t1] held: the user wants to see design artifacts first · next: flowryn release t1 --body-file -");
  });
});

describe("a hold on a replaced run", () => {
  test("the briefing lists a task only while its latest run is held: a cancelled, re-dispatched task is not", () => {
    hold();
    tx(db, () => {
      db.query("UPDATE runs SET state = 'cancelled' WHERE id = 'r1'").run();
      db.query(
        `INSERT INTO runs (id, task_id, harness, harness_version, state, liveness, workflow, stage, stage_state, stage_started_at, worktree_path, branch, base_sha, token_hash, started_at, updated_at)
         VALUES ('r2', 't1', 'claude', 'v', 'running', 'busy', 'fix', 'build', 'active', ?1, '/w2', 'b2', 's', 'h2', ?1, ?1)`,
      ).run(clock + MIN);
    });
    expect(composeBriefing(db, { now: clock + MIN, ageMs: 0, session: null, markMorning: false } as never).text).not.toContain("Held by the leader");
    expect(heldBlocker(db, ["t1"])).toBeNull();
  });
});

/** One scheduler pass with the account, harness and host checks stood in; the runs it launched. */
async function grantPass(): Promise<string[]> {
  const config = parseConfig(`[tools]\nclaude = "/bin/true"\n`, join(dir, "home"));
  const launches: string[] = [];
    const s = new Scheduler({
    db,
    config: () => config,
    now: () => clock,
    log: () => {},
    launch: (runId, mode) => {
      launches.push(`${runId}:${mode}`);
      db.query("UPDATE runs SET pending_launch = NULL WHERE id = ?1").run(runId);
    },
    isLaunching: () => false,
    exitWorker: async () => ({ ok: true }),
    closeWorkspace: async () => {},
    notify: () => {},
    startDeps: { db, config: () => config, runtime: () => null, harnessVersion: async () => "1", git: async () => null, signIn: async () => null, now: () => clock },
    kickJournal: () => {},
    host: async () => ({ ok: true, reason: "test" }) as HostVerdict,
    quota: async () => ({ state: "known", percent: 80, window: "five_hour", resets_at: null }),
  });
  await s.passNow();
  await s.stop();
  return launches;
}

describe("the scheduler and a held run", () => {
  test("a held run waiting for a grant gets none; after its release the grant comes", async () => {
    tx(db, () => {
      db.query("INSERT INTO harness_contracts (harness, version, revision, passed_at) VALUES ('claude', '1', ?1, 0)").run(contractRevision("claude"));
      db.query("UPDATE runs SET state = 'launching', liveness = 'starting', model = 'opus', harness_version = '1', agent_session = 'sess', stage_state = 'waiting', waiting_since = ?1, pending_launch = 'fresh' WHERE id = 'r1'").run(clock);
    });
    hold();
    clock += 120 * MIN;
    expect(await grantPass()).toEqual([]);
    // Waiting on the leader, not on capacity: no capacity alarm for it.
    expect(db.query("SELECT COUNT(*) AS n FROM items WHERE kind = 'capacity_wait'").get()).toEqual({ n: 0 });
    release();
    expect(await grantPass()).toEqual(["r1:fresh"]);
  });
});

/** Task t2 exists; `landed` makes its latest run cleaned, the way hasLanded reads a landed task. */
function awaited(landed: boolean): void {
  tx(db, () => {
    db.query("INSERT INTO task_policy (task_id, project_id, kind, delivery_mode, yolo, workflow, created_at) VALUES ('t2', 'p', 'ship', 'direct-PR', 0, 'fix', 0)").run();
    db.query(
      `INSERT INTO runs (id, task_id, harness, harness_version, state, liveness, workflow, stage, stage_state, worktree_path, branch, base_sha, token_hash, started_at, updated_at)
       VALUES ('r2', 't2', 'claude', 'v', ?1, 'dead', 'fix', 'ship', 'done', '/w2', 'b2', 's', 'h2', 1, 1)`,
    ).run(landed ? "cleaned" : "running");
  });
}

/** `flowryn release t1` with no body. */
function bareRelease() {
  return tx(db, () => releaseToMergeLanded(db, run(), "leader", clock));
}

function lastSteer(): string {
  return steers().at(-1)!.body;
}

describe("a bare release once the hold's awaited task landed (docs/notes/2026-12-26-a-held-or-jk.md)", () => {
  test("a running worker is steered to merge main and the hold lifts", () => {
    awaited(true);
    hold(withResumeNote("wait for the shared fix", "task:t2"));
    const released = bareRelease();
    expect(released).toMatchObject({ via: "steer", steer: expect.any(String) });
    expect(run()).toMatchObject({ held_at: null, state: "running" });
    expect(steers()).toHaveLength(2);
    expect(lastSteer()).toContain("git merge origin/main");
    expect(events(MERGE_MAIN_KIND)).toEqual([{ cause: "hold", task: "t2", by: "leader", via: "steer" }]);
  });

  test("assumption: a delivered ship whose worker retired is sent back through the scheduler, as a decline sends it", () => {
    awaited(true);
    tx(db, () => db.query("UPDATE runs SET state = 'ready', liveness = 'dead', stage = 'ship', stage_state = 'done', pane_id = NULL WHERE id = 'r1'").run());
    hold(withResumeNote("wait for the shared fix", "task:t2"));
    expect(bareRelease()).toEqual({ via: "sent_back", steer: null });
    const after = getRunWithPolicy(db, "r1")!;
    expect(after).toMatchObject({ held_at: null, state: "running", stage: "ship" });
    expect(after.pending_launch).not.toBeNull();
    expect(events(MERGE_MAIN_KIND)).toEqual([expect.objectContaining({ cause: "hold", task: "t2" })]);
    expect(events("run.sent_back")).toEqual([expect.objectContaining({ cause: MERGE_MAIN_KIND })]);
  });

  test("a run with its own base is told to merge that base, not the default branch", () => {
    awaited(true);
    tx(db, () => db.query("UPDATE runs SET base_branch = 'release/x' WHERE id = 'r1'").run());
    hold(withResumeNote("wait for the shared fix", "task:t2"));
    expect(bareRelease()).toMatchObject({ via: "steer" });
    expect(lastSteer()).toContain("git merge origin/release/x");
    expect(lastSteer()).not.toContain("origin/main");
  });

  test.each(["running", "ready"])("a %s local-only run is told to merge the local default branch, with no fetch or push", (state) => {
    awaited(true);
    tx(db, () => {
      db.query("UPDATE projects SET delivery_mode = 'local-only', default_branch = 'trunk' WHERE id = 'p'").run();
      db.query("UPDATE task_policy SET delivery_mode = 'local-only'").run();
      db.query("UPDATE runs SET state = ?1 WHERE id = 'r1'").run(state);
    });
    hold(withResumeNote("wait for the shared fix", "task:t2"));
    expect(bareRelease()).toMatchObject({ via: state === "ready" ? "sent_back" : "steer" });
    const told = state === "ready" ? run().stage_note! : lastSteer();
    expect(told).toContain("git merge trunk");
    expect(told).not.toContain("origin");
    expect(told).not.toContain(", push");
  });

  test("before the task lands, for a condition in words, and with no condition, a bare release does nothing and the verb refuses it", () => {
    awaited(false);
    hold(withResumeNote("wait for the shared fix", "task:t2"));
    expect(bareRelease()).toBeNull();
    expect(thrown(() => release("")).message).toContain("--body-file");
    tx(db, () => db.query("UPDATE runs SET held_reason = ?1 WHERE id = 'r1'").run(withResumeNote("r", "the user answers")));
    expect(bareRelease()).toBeNull();
    tx(db, () => db.query("UPDATE runs SET held_reason = 'no condition' WHERE id = 'r1'").run());
    expect(bareRelease()).toBeNull();
    expect(run().held_at).not.toBeNull();
    expect(events(MERGE_MAIN_KIND)).toEqual([]);
  });

  test("the parked-work item offers the bare release only once the awaited task landed", () => {
    awaited(false);
    hold(withResumeNote("wait for the shared fix", "task:t2"));
    expect(landedResumeTask(db, run(), null)).toBeNull();
    tx(db, () => db.query("UPDATE runs SET state = 'cleaned' WHERE id = 'r2'").run());
    expect(landedResumeTask(db, run(), null)).toBe("t2");
    expect(resumableParks(db, clock + 60 * MIN, 0)).toEqual([expect.objectContaining({ taskId: "t1", resume: expect.stringContaining("no body") })]);
  });
});
