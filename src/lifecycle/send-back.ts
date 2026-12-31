import { existsSync } from "node:fs";
import { resolveRunItems } from "../attention/items.ts";
import type { StageDef } from "../config/workflows.ts";
import { holdAtCap } from "../cost/cap.ts";
import type { Db } from "../db/db.ts";
import { appendEvent, type EventSource } from "../db/events.ts";
import { voidApprovals } from "../policy/approvals.ts";
import { workerFreedAtDelivery, workerFreedForSlot, workerSlot } from "../sched/pools.ts";
import { deliveredOf } from "./delivery.ts";
import type { RunRow, RunWithPolicy } from "./runs.ts";
import { closeMergeGate, positionOf, requestStage, RUN_SENT_BACK_KIND } from "./stages.ts";

/**
 * The launch a run sent back to work needs, or null while its worker holds its slot and carries on.
 * A worker whose slot was freed, at delivery or while its next stage waited for a worker slot, may still live, so it is
 * exited first and comes back in its own stored session (a relaunch: the task file is written again with the send-back
 * as the stage note), so it keeps what it knew (docs/notes/2026-12-02-fewer-send-backs-uv.md). A fresh session instead
 * only when that session cannot be resumed: its transcript is gone, or the target stage is another stage that starts
 * fresh (a verifier never sees the builder's session). Any other gone worker resumes as it was.
 */
export function workerReturnLaunch(db: Db, run: RunWithPolicy, target: StageDef): "stage" | "relaunch" | "resume" | null {
  if (run.liveness !== "dead" && workerSlot(db, run.id) !== null) return null;
  if (!workerFreedAtDelivery(db, run.id) && !workerFreedForSlot(db, run.id)) return "resume";
  return resumableSession(run, target) ? "relaunch" : "stage";
}

/** Whether a retired worker's stored session may take `target` again: see workerReturnLaunch. */
export function resumableSession(run: Pick<RunRow, "agent_session" | "transcript_path" | "stage">, target: StageDef): boolean {
  if (!run.agent_session) return false;
  // A verifier stage is always fresh (src/config/workflows.ts).
  if (target.id !== run.stage && target.fresh) return false;
  return run.transcript_path === null || existsSync(run.transcript_path);
}

/**
 * Send a delivered ship back to work (`flowryn decline`, and the conflict
 * nudge in src/reconcile/delivery.ts): the run is running again, standing
 * approvals and the delivery's items go, the merge gate closes unpassed, and
 * its last stage starts again through the scheduler with `text` as the stage
 * start's steer. Its pools are granted again, and a worker that is gone
 * meanwhile comes back as workerReturnLaunch says. The caller kicks the scheduler after
 * the commit. Call inside a transaction, on a run in state `ready`.
 *
 * A send-back starts a new fix round unless `send.round` is false (one that only takes main in, or carries a person's
 * own words): past its task's cost cap that round is held for the leader instead (src/cost/cap.ts holdAtCap), and
 * `held` says so.
 */
export function sendBack(
  db: Db,
  run: RunWithPolicy,
  send: { text: string; feedback: string; why: string; round?: boolean; event: { source: EventSource; kind: string; payload: Record<string, unknown> } },
  now: number,
): { stage: string; seq: number; held: boolean } {
  db.query("UPDATE runs SET state = 'running', updated_at = ?2 WHERE id = ?1").run(run.id, now);
  voidApprovals(db, run.task_id, now, send.why);
  resolveRunItems(db, run.id, ["pr_ready", "sensitive_action_waiting", "checks_red", "checks_held", "failed_twice", "pr_closed", "auto_merge_held", "verify_failed"], send.event.kind, now);
  const delivered = deliveredOf(db, run.task_id);
  const { seq } = appendEvent(db, { source: send.event.source, kind: send.event.kind, runId: run.id, taskId: run.task_id, payload: { ref: delivered?.ref ?? null, head: delivered?.head ?? null, ...send.event.payload }, ts: now });
  closeMergeGate(db, run, { passed: false, feedback: send.feedback }, now);
  const pos = positionOf(db, run, run.kind);
  const launch = workerReturnLaunch(db, run, pos.stage);
  // One kind for every send-back of a delivery, whatever its cause: `flowryn timings` counts these.
  appendEvent(db, { source: send.event.source, kind: RUN_SENT_BACK_KIND, runId: run.id, taskId: run.task_id, payload: { cause: send.event.kind, launch: launch ?? "steer" }, ts: now });
  run.pending_launch = launch ?? run.pending_launch;
  requestStage(db, run, pos.def, pos.index, send.text, now);
  run.state = "running";
  const held = send.round !== false && holdAtCap(db, run.id, send.why, now) !== null;
  return { stage: pos.stage.id, seq, held };
}
