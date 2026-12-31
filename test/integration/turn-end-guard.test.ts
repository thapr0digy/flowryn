/**
 * The turn-end guard (autonomy spec 2, ship A), end to end: fake Claude and
 * Pi workers drive the real daemon through the real CLI. A turn that ends
 * with no outcome gets one reminder per episode (a Claude Stop continuation,
 * a Pi follow-up); a worker that ignores it gets the worker_idle pointer
 * worded so; each reminder is settled as obeyed or ignored.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { BACKGROUND_HOLD_PREFIX, TURN_END_REMINDER } from "../../src/harness/contract-text.ts";
import { makeShipEnv } from "../helpers/ship-env.ts";
import { HOLD_MAX_REFUSALS } from "../../src/lifecycle/background-hold.ts";
import { makeFleetEnv, type FleetEnv } from "../helpers/fleet-env.ts";
import { waitUntil } from "../helpers/harness.ts";
import { useIntegrationTimeout } from "../helpers/integration-timeout.ts";

useIntegrationTimeout();

const envs: FleetEnv[] = [];
async function fleet(options: Parameters<typeof makeFleetEnv>[0] = {}): Promise<FleetEnv> {
  const env = await makeFleetEnv(options);
  envs.push(env);
  return env;
}
afterEach(async () => {
  for (const env of envs.splice(0)) await env.cleanup();
});

function payloads(env: FleetEnv, runId: string, kind: string): Record<string, unknown>[] {
  const db = env.h.db();
  try {
    return (db.query("SELECT payload FROM events WHERE run_id = ?1 AND kind = ?2 ORDER BY seq").all(runId, kind) as { payload: string }[]).map((e) => JSON.parse(e.payload) as Record<string, unknown>);
  } finally {
    db.close();
  }
}

function idleLines(env: FleetEnv, runId: string): string[] {
  const db = env.h.db();
  try {
    return (db.query("SELECT line FROM items WHERE run_id = ?1 AND kind = 'worker_idle' ORDER BY opened_at").all(runId) as { line: string }[]).map((r) => r.line);
  } finally {
    db.close();
  }
}

/** The run.liveness events that set the run idle after its first reminder and before that reminder's result. */
function idleBetweenReminderAndResult(env: FleetEnv, runId: string): number[] {
  const db = env.h.db();
  try {
    return (
      db
        .query(
          `SELECT e.seq FROM events e WHERE e.run_id = ?1 AND e.kind = 'run.liveness' AND json_extract(e.payload, '$.to') = 'idle'
             AND e.seq > (SELECT MIN(seq) FROM events WHERE run_id = ?1 AND kind = 'run.turn_end_reminder')
             AND e.seq < (SELECT MIN(seq) FROM events WHERE run_id = ?1 AND kind = 'run.turn_end_reminder_result')`,
        )
        .all(runId) as { seq: number }[]
    ).map((e) => e.seq);
  } finally {
    db.close();
  }
}

/** The reminders the fake worker received ($FLOWRYN_REPORT_DIR/fake-reminders.txt). */
function received(env: FleetEnv, task: string): string[] {
  const file = join(env.h.dataDir, task, "fake-reminders.txt");
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : [];
}

const stopped = (r: { liveness: string; idle_since: number | null }) => r.liveness === "idle" && r.idle_since !== null;

for (const harness of ["claude", "pi"] as const) {
  describe(`the turn-end guard (${harness})`, () => {
    test("a worker that ends its turn with no outcome is reminded once; ignoring it is recorded and the idle pointer says so", async () => {
      const env = await fleet({ timing: { idle_alert_ms: 300 } });
      const { task, run } = await env.dispatch("Build\nFAKE: sleep 50", { harness });
      await waitUntil(() => payloads(env, run, "run.turn_end_reminder_result").length === 1, 15_000, "the reminder settled");
      await env.waitRun(run, stopped, "idle after its second Stop");
      expect(received(env, task)).toEqual([TURN_END_REMINDER]);
      expect(payloads(env, run, "run.turn_end_reminder")).toMatchObject([{ harness }]);
      expect(payloads(env, run, "run.turn_end_reminder_result")).toMatchObject([{ obeyed: false, outcome: null }]);
      await waitUntil(() => idleLines(env, run).length === 1, 10_000, "the worker_idle pointer");
      expect(idleLines(env, run)).toEqual([expect.stringMatching(/got the turn-end reminder, ended its turn again, and has been idle \d+m without an outcome$/)]);
      // The reminder keeps the run busy until the turn it started ends (a Claude continuation, a Pi follow-up), so the
      // run never goes idle in between and the alert can only fall due after the result: its payload says ignored.
      expect(idleBetweenReminderAndResult(env, run)).toEqual([]);
      expect(payloads(env, run, "run.idle_alert")).toMatchObject([{ ignored_reminder: true }]);
    }, 30_000);

    test("a worker that obeys (report progress) settles it obeyed, gets no second one, and an ordinary idle pointer", async () => {
      const env = await fleet({ timing: { idle_alert_ms: 300 } });
      const { task, run } = await env.dispatch("Build\nFAKE: stop-no-outcome\nFAKE: report progress\nFAKE: sleep 50", { harness });
      await waitUntil(() => payloads(env, run, "run.turn_end_reminder_result").length === 1, 15_000, "the reminder settled");
      await env.waitRun(run, stopped, "idle after its Stop");
      expect(received(env, task)).toEqual([TURN_END_REMINDER]);
      expect(payloads(env, run, "run.turn_end_reminder_result")).toMatchObject([{ obeyed: true, outcome: "worker.report" }]);
      await waitUntil(() => idleLines(env, run).length === 1, 10_000, "the worker_idle pointer");
      expect(idleLines(env, run)[0]).not.toContain("turn-end reminder");
      expect(payloads(env, run, "run.turn_end_reminder")).toHaveLength(1);
    }, 30_000);
  });
}

describe("[workers] turn_end_guard = false", () => {
  test("a Claude worker that ends its turn with no outcome goes idle with no reminder", async () => {
    const env = await fleet({ turnEndGuard: false });
    const { task, run } = await env.dispatch("Build\nFAKE: sleep 50", { harness: "claude" });
    await env.waitRun(run, stopped, "idle after its first Stop");
    expect(received(env, task)).toEqual([]);
    expect(payloads(env, run, "run.turn_end_reminder")).toEqual([]);
  }, 30_000);
});

describe("the turn-end guard's episodes", () => {
  test("a steer starts a new episode: a worker that ignored one reminder gets another after the next instruction", async () => {
    const env = await fleet();
    const { task, run } = await env.dispatch("Build\nFAKE: stop-no-outcome\nFAKE: stop-no-outcome\nFAKE: sleep 50");
    // The first stop is reminded and continues; the second is silent: the turn ends, the rest waits for a steer.
    await waitUntil(() => payloads(env, run, "run.turn_end_reminder_result").length === 1, 15_000, "the first reminder settled");
    await env.waitRun(run, stopped, "idle after the silent stop");
    expect(received(env, task)).toHaveLength(1);
    const steered = await env.json(["steer", run, "--body-file", "-"], { stdin: "carry on" });
    expect(steered.code).toBe(0);
    await waitUntil(() => received(env, task).length === 2, 15_000, "a reminder in the new episode");
    expect(payloads(env, run, "run.turn_end_reminder")).toHaveLength(2);
  }, 30_000);

  test("a worker at its review gate is never reminded", async () => {
    const env = await fleet();
    await env.json(["project", "set", "web", "--workflow", "feature"]);
    const { task, run } = await env.dispatch("Feature\nFAKE: stage-done --review lavish:x.html\nFAKE: sleep 60000", { kind: "ship" });
    await env.waitRun(run, (r) => r.stage_state === "review" && r.liveness === "idle", "idle at the review gate");
    await Bun.sleep(500);
    expect(payloads(env, run, "run.turn_end_reminder")).toEqual([]);
    expect(received(env, task)).toEqual([]);
  }, 30_000);
});

/** The background holds the fake worker received ($FLOWRYN_REPORT_DIR/fake-holds.txt). */
function holds(env: FleetEnv, task: string): string[] {
  const file = join(env.h.dataDir, task, "fake-holds.txt");
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : [];
}

describe("the background hold: a worker's own background Bash job (Claude)", () => {
  test("a worker that ends its turn while its job runs is held in the turn, naming the job; once it ends, the turn may end", async () => {
    const env = await fleet();
    const { task, run } = await env.dispatch("Build\nFAKE: bg-start bjob1\nFAKE: stop-no-outcome\nFAKE: bg-end bjob1\nFAKE: report progress\nFAKE: sleep 50", { harness: "claude" });
    await waitUntil(() => payloads(env, run, "worker.report").length === 1, 15_000, "the report after the job ended");
    await env.waitRun(run, stopped, "idle once the job ended");
    expect(holds(env, task)).toEqual([expect.stringMatching(/^Do not end your turn yet: your background job \(Bash bjob1, started 0m ago\) is still running.*until-loop on its completion, 270 s or less a call/)]);
    expect(payloads(env, run, "run.background_hold")).toMatchObject([{ jobs: ["bjob1"] }]);
    expect(payloads(env, run, "run.background_ended")).toMatchObject([{ job: "bjob1", status: "completed" }]);
    expect(payloads(env, run, "run.background_hold_released")).toEqual([]);
    expect(received(env, task)).toEqual([]);
  }, 30_000);

  test("a worker that keeps ending its turn is let go after the refusal cap, the reason recorded, and the idle pointer names its job", async () => {
    const env = await fleet({ timing: { idle_alert_ms: 300 } });
    const { task, run } = await env.dispatch("Build\nFAKE: bg-start bjob2\nFAKE: sleep 50", { harness: "claude" });
    await env.waitRun(run, stopped, "idle once the hold let go");
    expect(holds(env, task)).toHaveLength(HOLD_MAX_REFUSALS);
    expect(payloads(env, run, "run.background_hold_released")).toMatchObject([{ job: "bjob2", reason: "refusals", refusals: HOLD_MAX_REFUSALS }]);
    // Released, the job is still a rightful wait for the turn-end guard: no reminder, and the pointer is the backstop.
    expect(received(env, task)).toEqual([]);
    await waitUntil(() => idleLines(env, run).length === 1, 10_000, "the worker_idle pointer");
    expect(idleLines(env, run)[0]).toMatch(/has been idle \d+m waiting on its own background job \(Bash bjob2, started \d+m ago\)$/);
    expect(payloads(env, run, "run.idle_alert")).toMatchObject([{ ignored_reminder: false, background_jobs: ["bjob2"] }]);
  }, 30_000);

  test("a leader session is never held: its background Bash job and Stop go through the real leader hooks untouched", async () => {
    const ship = await makeShipEnv({ mode: "local-only" });
    try {
      const leader = await ship.claude();
      await leader.start();
      await leader.hook(
        "PostToolUse",
        { tool_name: "Bash", tool_use_id: "toolu_leader_bg", tool_input: { command: "make ui-golden", run_in_background: true }, tool_response: { stdout: "", backgroundTaskId: "bleader" } },
        "Bash",
      );
      const contexts = await leader.hook("Stop", { stop_hook_active: false });
      expect(contexts.filter((c) => c.startsWith(BACKGROUND_HOLD_PREFIX))).toEqual([]);
      const db = ship.fleet.h.db();
      try {
        expect(db.query("SELECT kind FROM events WHERE kind IN ('run.background_started', 'run.background_hold')").all()).toEqual([]);
      } finally {
        db.close();
      }
    } finally {
      await ship.cleanup();
    }
  }, 30_000);

  test("once the job's notice is in the transcript, an outcome-less turn end gets the turn-end reminder instead", async () => {
    const env = await fleet();
    const { task, run } = await env.dispatch("Build\nFAKE: bg-start bjob3\nFAKE: stop-no-outcome\nFAKE: bg-end bjob3\nFAKE: stop-no-outcome\nFAKE: sleep 50", { harness: "claude" });
    await waitUntil(() => received(env, task).length === 1, 15_000, "the reminder once the job ended");
    expect(holds(env, task)).toHaveLength(1);
    expect(payloads(env, run, "run.background_ended")).toMatchObject([{ job: "bjob3", status: "completed" }]);
  }, 30_000);
});

describe("the background hold at a stage wait (docs/notes/2026-12-31-a-worker-idle-p7.md)", () => {
  test("a worker whose next stage waits is told to stop its own job with TaskStop; once stopped, its turn ends and nothing is left to wake it", async () => {
    const env = await fleet({
      extraConfig: '[capacity]\nvalidation = 1\n[workflows.wait]\nstages = [ { id = "build" }, { id = "ship", pools = ["validation"], gate = "merge" } ]\n',
    });
    await env.json(["project", "set", "web", "--workflow", "wait"]);
    // The one validation slot is taken, so the second run's ship stage waits for it.
    const hog = await env.dispatch("Hog\nFAKE: verb stage done\nFAKE: sleep 600000", { harness: "claude", kind: "ship" });
    await env.waitRun(hog.run, (r) => r.stage === "ship" && r.stage_state === "active", "the first ship holding the slot");
    const { task, run } = await env.dispatch(
      "Waits\nFAKE: bg-start bjob9\nFAKE: verb stage done\nFAKE: stop-no-outcome\nFAKE: bg-stop bjob9\nFAKE: stop-no-outcome\nFAKE: sleep 600000",
      { harness: "claude", kind: "ship" },
    );
    await env.waitRun(run, (r) => r.stage === "ship" && r.stage_state === "waiting" && r.liveness === "idle", "idle while its ship stage waits");
    expect(holds(env, task)).toEqual([expect.stringMatching(/^Do not end your turn yet: your next stage is waiting, and your background job \(Bash bjob9, started 0m ago\) is still running.*Stop it with TaskStop \(task_id bjob9\), then end your turn/)]);
    expect(payloads(env, run, "run.background_hold")).toMatchObject([{ jobs: ["bjob9"], reason: "stage_wait" }]);
    expect(payloads(env, run, "run.background_ended")).toMatchObject([{ job: "bjob9", status: "stopped" }]);
    expect(payloads(env, run, "run.background_hold_released")).toEqual([]);
    expect(received(env, task)).toEqual([]);
  }, 60_000);
});

describe("steer --end-turn", () => {
  test("a worker the leader told to end its turn is not reminded in that episode", async () => {
    const env = await fleet();
    const { task, run } = await env.dispatch("Build\nFAKE: stop-no-outcome\nFAKE: stop-no-outcome\nFAKE: sleep 50");
    await waitUntil(() => payloads(env, run, "run.turn_end_reminder_result").length === 1, 15_000, "the first reminder settled");
    await env.waitRun(run, stopped, "idle after the silent stop");
    const steered = await env.json(["steer", run, "--end-turn", "--body-file", "-"], { stdin: "wait for #41 to merge; end your turn" });
    expect(steered.code).toBe(0);
    expect(steered.reply).toMatchObject({ data: { end_turn: true } });
    await waitUntil(() => payloads(env, run, "steer.acked").length === 1, 15_000, "the steer acted on");
    await env.waitRun(run, (r) => stopped(r) && r.last_hook_at !== null, "idle again");
    await Bun.sleep(500);
    expect(received(env, task)).toHaveLength(1);
    expect(payloads(env, run, "run.turn_end_reminder")).toHaveLength(1);
  }, 30_000);
});

describe("the turn-end guard and an interrupt (Pi)", () => {
  test("a worker interrupted mid-episode with no outcome is not reminded, so the interrupt verifies by its stop hook", async () => {
    const env = await fleet();
    const { task, run } = await env.dispatch("Build\nFAKE: sleep 30000", { harness: "pi" });
    await env.waitRun(run, (r) => r.liveness === "busy", "busy");
    const result = await env.json(["interrupt", task]);
    expect(result.code).toBe(0);
    expect(result.reply.data).toMatchObject({ interrupted: true, evidence: "hook" });
    expect(payloads(env, run, "run.interrupt_sent")).toMatchObject([{ via: "bus" }]);
    expect(payloads(env, run, "run.turn_end_reminder")).toEqual([]);
    expect(received(env, task)).toEqual([]);
  }, 30_000);
});
