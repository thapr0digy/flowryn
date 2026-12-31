import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrate, openDb, tx, type Db } from "../../src/db/db.ts";
import { BACKGROUND_HOLD_PREFIX } from "../../src/harness/contract-text.ts";
import { backgroundStartOf, recordBackgroundStart, stoppedResult, type ToolHookInput } from "../../src/lifecycle/background-jobs.ts";
import { HOLD_CAP_MS, HOLD_KIND, HOLD_MAX_REFUSALS, HOLD_RELEASED_KIND, holdTurnEnd } from "../../src/lifecycle/background-hold.ts";
import { getRun, setLiveness } from "../../src/lifecycle/runs.ts";
import { createSteer, markRung } from "../../src/lifecycle/steers.ts";
import { DEFAULT_TIMING } from "../../src/config/workers.ts";

/**
 * The background hold (docs/notes/2026-11-27-a-worker-cannot-w5.md): a Claude
 * worker's Stop is refused while its own background Bash job runs, and the
 * refusal is bounded by the job's end, its deadline (the cap) and a refusal
 * count. The shape replays the appsec-signal transcripts (m1242, m1541,
 * m1557): `make ui-check-changed` started with run_in_background, then the
 * turn ended "I'll act when it lands".
 */

let dir: string;
let db: Db;
let clock: number;
let transcript: string;

const run = () => getRun(db, "r1")!;

/** The PostToolUse input of m1557's call, as Claude sends it. */
const UI_CHECK = (id: string, job: string, timeout?: number): ToolHookInput => ({
  tool_name: "Bash",
  tool_use_id: id,
  tool_input: { command: "make ui-check-changed BASE=main", run_in_background: true, ...(timeout !== undefined ? { timeout } : {}) },
  tool_response: { stdout: "", stderr: "", interrupted: false, isImage: false, noOutputExpected: false, backgroundTaskId: job },
});

function started(input: ToolHookInput): void {
  clock += 10;
  const start = backgroundStartOf(input);
  if (!start) throw new Error("not a background start");
  tx(db, () => recordBackgroundStart(db, run(), start, transcript, clock));
}

function ended(toolUseId: string, job: string): void {
  const notice = `<task-notification>\n<task-id>${job}</task-id>\n<tool-use-id>${toolUseId}</tool-use-id>\n<status>completed</status>\n</task-notification>`;
  appendFileSync(transcript, JSON.stringify({ type: "user", message: { role: "user", content: notice } }) + "\n");
}

/** The worker stopped the job with TaskStop: Claude writes its result and no notice (spike c19, 2.1.358). */
function stoppedWithTaskStop(job: string, command = "make ui-check-changed BASE=main"): void {
  const message = `Successfully stopped task: ${job} (${command})`;
  const result = { message, task_id: job, task_type: "local_bash", command };
  appendFileSync(
    transcript,
    JSON.stringify({ type: "user", message: { role: "user", content: [{ tool_use_id: "toolu_stop", type: "tool_result", content: JSON.stringify(result) }] }, toolUseResult: result }) + "\n",
  );
}

function stop(after = 10): string | null {
  clock += after;
  return tx(db, () => holdTurnEnd(db, run(), clock));
}

/** The Stop that let the turn end: the hook sets the worker idle. */
function turnEnded(): void {
  clock += 10;
  tx(db, () => setLiveness(db, run(), "idle", "hook", { signal: "stop" }, clock));
  tx(db, () => setLiveness(db, run(), "busy", "hook", { signal: "prompt" }, clock));
}

function payloads(kind: string): Record<string, unknown>[] {
  return (db.query("SELECT payload FROM events WHERE kind = ?1 ORDER BY seq").all(kind) as { payload: string }[]).map((e) => JSON.parse(e.payload));
}

function update(sql: string, ...params: (string | number | null)[]): void {
  tx(db, () => db.query(sql).run(...params));
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "fw-hold-"));
  db = openDb(join(dir, "flowryn.db"));
  migrate(db);
  clock = 1_000_000;
  transcript = join(dir, "session.jsonl");
  writeFileSync(transcript, JSON.stringify({ type: "user", message: { role: "user", content: "the task" } }) + "\n");
  tx(db, () => {
    db.query("INSERT INTO projects (id, repo_url, path, default_branch, delivery_mode) VALUES ('p', '', '/p', 'main', 'local-only')").run();
    db.query("INSERT INTO task_policy (task_id, project_id, kind, delivery_mode, yolo, workflow, created_at) VALUES ('t1', 'p', 'ship', 'local-only', 0, 'fix', 0)").run();
    db.query(
      `INSERT INTO runs (id, task_id, harness, harness_version, state, liveness, workflow, stage, worktree_path, branch, base_sha, token_hash, started_at, updated_at, pane_id, worker_started_at, transcript_path)
       VALUES ('r1', 't1', 'claude', 'v', 'running', 'busy', 'fix', 'build', '/w', 'b', 's', 'h', ?1, ?1, 'w1:p1', ?1, ?2)`,
    ).run(clock, transcript);
  });
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("the background hold", () => {
  test("a turn end while its own background Bash job runs is refused, naming the job and how to wait", () => {
    started(UI_CHECK("toolu_1", "bui1"));
    const line = stop(12 * 60_000);
    expect(line).toStartWith(BACKGROUND_HOLD_PREFIX);
    expect(line).toContain("your background job (Bash bui1, started 12m ago) is still running");
    // Each check stays under the 5-minute prompt cache (docs/notes/2026-12-14-workers-never-block-pc.md); Monitor returns at once, so it is not offered.
    expect(line).toContain("a foreground Bash until-loop on its completion, 270 s or less a call");
    expect(line).not.toContain("Monitor");
    expect(line).not.toContain("10 min");
    expect(line).toContain("TaskStop");
    expect(payloads(HOLD_KIND)).toEqual([{ tool_use_ids: ["toolu_1"], jobs: ["bui1"] }]);
  });

  test("two jobs are named together", () => {
    started(UI_CHECK("toolu_1", "bui1"));
    started(UI_CHECK("toolu_2", "bui2"));
    expect(stop()).toContain("your background jobs (Bash bui1, Bash bui2; the first started 0m ago) are still running");
  });

  test("with no background job, nothing holds", () => {
    expect(stop()).toBeNull();
    expect(payloads(HOLD_KIND)).toEqual([]);
  });

  test("once the job's end notice is in the transcript, the turn may end", () => {
    started(UI_CHECK("toolu_1", "bui1"));
    expect(stop()).not.toBeNull();
    ended("toolu_1", "bui1");
    expect(stop()).toBeNull();
    expect(payloads("run.background_ended")).toMatchObject([{ tool_use_id: "toolu_1", status: "completed" }]);
    expect(payloads(HOLD_RELEASED_KIND)).toEqual([]);
  });

  test("a job whose end was missed holds no longer than the cap, with the reason recorded once", () => {
    started(UI_CHECK("toolu_1", "bui1"));
    expect(stop(HOLD_CAP_MS - 1_000)).not.toBeNull();
    expect(stop(2_000)).toBeNull();
    expect(stop()).toBeNull();
    expect(payloads(HOLD_RELEASED_KIND)).toMatchObject([{ tool_use_id: "toolu_1", reason: "cap" }]);
  });

  test("the call's own timeout does not release the job before the cap", () => {
    started(UI_CHECK("toolu_1", "bui1", 600_000));
    expect(stop(601_000)).toContain("Bash bui1");
    expect(payloads(HOLD_RELEASED_KIND)).toEqual([]);
    expect(stop(HOLD_CAP_MS)).toBeNull();
    expect(payloads(HOLD_RELEASED_KIND)).toMatchObject([{ tool_use_id: "toolu_1", job: "bui1", reason: "cap", refusals: 1 }]);
  });

  test("a worker that keeps ending its turn is let go after the refusal cap, with the reason", () => {
    started(UI_CHECK("toolu_1", "bui1"));
    for (let i = 0; i < HOLD_MAX_REFUSALS; i++) expect(stop()).not.toBeNull();
    expect(stop()).toBeNull();
    expect(payloads(HOLD_RELEASED_KIND)).toMatchObject([{ tool_use_id: "toolu_1", reason: "refusals", refusals: HOLD_MAX_REFUSALS }]);
    // After that turn end, a new job holds again on a fresh count; the released one stays released.
    turnEnded();
    started(UI_CHECK("toolu_2", "bui2"));
    const line = stop();
    expect(line).toContain("Bash bui2");
    expect(line).not.toContain("Bash bui1");
  });

  test("staggered jobs are let go after the refusal cap of holds in a row, not one cap per job", () => {
    started(UI_CHECK("toolu_a", "buiA"));
    expect(stop()).toContain("Bash buiA");
    started(UI_CHECK("toolu_b", "buiB"));
    expect(stop()).toContain("Bash buiB");
    started(UI_CHECK("toolu_c", "buiC"));
    expect(stop()).toContain("Bash buiC");
    expect(stop()).toBeNull();
    expect(payloads(HOLD_KIND)).toHaveLength(3);
    expect(payloads(HOLD_RELEASED_KIND)).toMatchObject([
      { tool_use_id: "toolu_a", reason: "refusals", refusals: 3 },
      { tool_use_id: "toolu_b", reason: "refusals", refusals: 3 },
      { tool_use_id: "toolu_c", reason: "refusals", refusals: 3 },
    ]);
  });

  test("an asynchronous agent never holds: its hand-back wakes the worker", () => {
    started({ tool_name: "Agent", tool_use_id: "toolu_a", tool_input: { prompt: "look" }, tool_response: { status: "async_launched", agentId: "a1" } });
    expect(stop()).toBeNull();
  });

  test("a job of an earlier worker process (before a relaunch) does not hold", () => {
    started(UI_CHECK("toolu_1", "bui1"));
    update("UPDATE runs SET worker_started_at = ?1 WHERE id = 'r1'", clock + 5);
    expect(stop()).toBeNull();
  });

  test("a delivered ship's background CI watcher never traps it: the turn ends, and the red send-back wakes it (docs/notes/2026-12-18-a-ship-worker-z3.md)", () => {
    started({
      tool_name: "Bash",
      tool_use_id: "toolu_ci",
      tool_input: { command: "gh-axi pr checks 41 --watch --interval 30", run_in_background: true },
      tool_response: { stdout: "", stderr: "", interrupted: false, isImage: false, noOutputExpected: false, backgroundTaskId: "bci1" },
    });
    update("UPDATE runs SET state = 'ready', stage_state = 'done' WHERE id = 'r1'");
    expect(stop(12 * 60_000)).toBeNull();
    expect(payloads(HOLD_KIND)).toEqual([]);
  });

  test("a rightful wait wins: the run past running, a stage at its gate, or a steer that said end the turn", () => {
    started(UI_CHECK("toolu_1", "bui1"));
    update("UPDATE runs SET state = 'validating' WHERE id = 'r1'");
    expect(stop()).toBeNull();
    update("UPDATE runs SET state = 'running', stage_state = 'review' WHERE id = 'r1'");
    expect(stop()).toBeNull();
    update("UPDATE runs SET stage_state = 'active' WHERE id = 'r1'");
    clock += 10;
    tx(db, () => {
      const steer = createSteer(db, run(), "wait for #41 to merge; end your turn", clock, null, false, true);
      markRung(db, steer, run(), "waiter", clock, true, DEFAULT_TIMING);
    });
    expect(stop()).toBeNull();
    expect(payloads(HOLD_KIND)).toEqual([]);
  });

  test("a job a worker stopped with TaskStop no longer holds, though Claude writes no end notice for it", () => {
    started(UI_CHECK("toolu_1", "bui1"));
    expect(stop()).not.toBeNull();
    // A command that only mentions the words, and a longer id that starts with this one, are not its stop.
    appendFileSync(transcript, JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", input: { command: "rg 'Successfully stopped task: bui1'" } }] } }) + "\n");
    stoppedWithTaskStop("bui12");
    expect(stop()).not.toBeNull();
    stoppedWithTaskStop("bui1");
    expect(stop()).toBeNull();
    expect(payloads("run.background_ended")).toMatchObject([{ tool_use_id: "toolu_1", job: "bui1", status: "stopped" }]);
    expect(stoppedResult("bui1")).toBe('"toolUseResult":{"message":"Successfully stopped task: bui1');
  });
});

/** The run's next stage (ship) waits for its grant, to be relaunched. */
function stageWaits(): void {
  update("UPDATE runs SET stage = 'ship', stage_state = 'waiting', waiting_since = ?1, pending_launch = 'relaunch' WHERE id = 'r1'", clock);
}

/**
 * F1 of docs/notes/2026-12-31-a-worker-idle-p7.md: a worker whose next stage
 * waits for its grant has handed its stage off, so a job it left running is
 * stopped rather than awaited; left running, its end would wake the idle
 * worker after the prompt cache lapsed.
 */
describe("the background hold at a stage wait", () => {
  test("a turn end while the next stage waits and its own job runs is refused with how to stop the job, recorded as a stage-wait hold", () => {
    started(UI_CHECK("toolu_1", "bui1"));
    stageWaits();
    const line = stop(3 * 60_000);
    expect(line).toStartWith(BACKGROUND_HOLD_PREFIX);
    expect(line).toContain("your next stage is waiting, and your background job (Bash bui1, started 3m ago) is still running");
    expect(line).toContain("Stop it with TaskStop (task_id bui1), then end your turn: a steer starts the stage.");
    expect(line).not.toContain("until-loop");
    expect(payloads(HOLD_KIND)).toEqual([{ tool_use_ids: ["toolu_1"], jobs: ["bui1"], reason: "stage_wait" }]);
  });

  test("two jobs are each named with their task ids", () => {
    started(UI_CHECK("toolu_1", "bui1"));
    started(UI_CHECK("toolu_2", "bui2"));
    stageWaits();
    expect(stop()).toContain("Stop each with TaskStop (task_id bui1, bui2)");
  });

  test("once the worker stops the job, its turn may end", () => {
    started(UI_CHECK("toolu_1", "bui1"));
    stageWaits();
    expect(stop()).not.toBeNull();
    stoppedWithTaskStop("bui1");
    expect(stop()).toBeNull();
    expect(payloads(HOLD_RELEASED_KIND)).toEqual([]);
  });

  test("the stage-wait stop has the same bounds: the refusal cap and the cap from the job's start", () => {
    started(UI_CHECK("toolu_1", "bui1"));
    stageWaits();
    for (let i = 0; i < HOLD_MAX_REFUSALS; i++) expect(stop()).not.toBeNull();
    expect(stop()).toBeNull();
    expect(payloads(HOLD_RELEASED_KIND)).toMatchObject([{ tool_use_id: "toolu_1", reason: "refusals" }]);
    turnEnded();
    started(UI_CHECK("toolu_2", "bui2"));
    expect(stop(HOLD_CAP_MS)).toBeNull();
    expect(payloads(HOLD_RELEASED_KIND)).toMatchObject([{ reason: "refusals" }, { tool_use_id: "toolu_2", reason: "cap" }]);
  });

  test("a job Claude gave no id cannot be stopped by TaskStop, so it does not hold at a stage wait", () => {
    started({ tool_name: "Bash", tool_use_id: "toolu_1", tool_input: { command: "make test", run_in_background: true }, tool_response: {} });
    stageWaits();
    expect(stop()).toBeNull();
    expect(payloads(HOLD_KIND)).toEqual([]);
  });

  test("any other wait still wins at a stage wait: an open question, a hold, a steer that said end the turn, the run past running", () => {
    started(UI_CHECK("toolu_1", "bui1"));
    stageWaits();
    update("INSERT INTO decisions (id, task_id, run_id, question, options, blocking, state) VALUES ('q1', 't1', 'r1', '?', '[]', 0, 'open')");
    expect(stop()).toBeNull();
    update("UPDATE decisions SET state = 'answered' WHERE id = 'q1'");
    update("UPDATE runs SET state = 'validating' WHERE id = 'r1'");
    expect(stop()).toBeNull();
    update("UPDATE runs SET state = 'running', held_at = ?1 WHERE id = 'r1'", clock);
    expect(stop()).toBeNull();
    update("UPDATE runs SET held_at = NULL WHERE id = 'r1'");
    clock += 10;
    tx(db, () => {
      const steer = createSteer(db, run(), "wait; end your turn", clock, null, false, true);
      markRung(db, steer, run(), "waiter", clock, true, DEFAULT_TIMING);
    });
    expect(stop()).toBeNull();
    expect(payloads(HOLD_KIND)).toEqual([]);
  });
});
