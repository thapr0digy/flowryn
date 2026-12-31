import { openItem } from "../attention/items.ts";
import { FlowrynError } from "../api/errors.ts";
import type { Db } from "../db/db.ts";
import { appendEvent } from "../db/events.ts";
import { heldBy, holdRun, isHeld, releaseRun } from "../lifecycle/hold.ts";
import { getRun, taskTitle, type RunRow } from "../lifecycle/runs.ts";
import { SHARED_HOLD_BY } from "../reconcile/shared-failures.ts";
import { TWO_STRIKES_BY } from "../reconcile/two-strikes.ts";
import { workerSlot } from "../sched/pools.ts";
import { sanitizeLine } from "../util/sanitize.ts";

/**
 * The per-task spend cap (docs/notes/2026-12-31-a-task-past-q7.md). The cost pass (src/cost/watch.ts) records when a
 * task's whole cost reaches `[upkeep] task_cost_cap_usd` (`cost.task_capped`) and when a changed cap leaves it under
 * (`cost.task_uncapped`). A send-back that would start a new fix round then holds the run instead (holdAtCap): the
 * send-back is recorded as always, the hold keeps the scheduler from granting it, and the leader gets one cost_capped
 * item. The stage in progress and forward moves are never touched. `flowryn release` lets the held round go on with
 * the leader's instruction; `--lift-cap <reason>` also lifts the cap for the task for good (`cost.cap_lifted`).
 *
 * The cap state is read from events only, so a send-back needs no config: plain code, no model.
 */

/** Who a cap hold is recorded by (`run.held`'s `by`). */
export const COST_CAP_BY = "cost-cap";
export const TASK_CAPPED_KIND = "cost.task_capped";
export const TASK_UNCAPPED_KIND = "cost.task_uncapped";
export const CAP_HELD_KIND = "cost.cap_held";
export const CAP_LIFTED_KIND = "cost.cap_lifted";
const WHY_CHARS = 200;
const REASON_CHARS = 500;

export interface CapMark {
  usd: number;
  cap: number;
}

/** The task's newest cap mark, or null when none was recorded or its newest says uncapped. Lifts are not read here. */
export function capMark(db: Db, taskId: string): CapMark | null {
  const row = db
    .query(`SELECT kind, payload FROM events WHERE task_id = ?1 AND kind IN ('${TASK_CAPPED_KIND}', '${TASK_UNCAPPED_KIND}') ORDER BY seq DESC LIMIT 1`)
    .get(taskId) as { kind: string; payload: string } | null;
  if (row?.kind !== TASK_CAPPED_KIND) return null;
  const p = JSON.parse(row.payload) as { usd?: unknown; cap?: unknown };
  return { usd: Number(p.usd ?? 0), cap: Number(p.cap ?? 0) };
}

/** Whether the leader lifted the cap for this task (`flowryn release --lift-cap`). */
export function capLifted(db: Db, taskId: string): boolean {
  return db.query(`SELECT 1 FROM events WHERE task_id = ?1 AND kind = '${CAP_LIFTED_KIND}' LIMIT 1`).get(taskId) !== null;
}

/** The task's cap mark when its cap binds now (marked and not lifted), else null. */
export function capped(db: Db, taskId: string): CapMark | null {
  const mark = capMark(db, taskId);
  return mark !== null && !capLifted(db, taskId) ? mark : null;
}

/** Whether the run is held now by the cap. */
export function heldAtCap(db: Db, run: Pick<RunRow, "id" | "held_at">): boolean {
  return isHeld(run) && heldBy(db, run.id) === COST_CAP_BY;
}

/** The daemon's own hold on a delivered PR (a shared failure's or two strikes') the run is under now, by its holder; null for any other or none. */
function daemonHolder(db: Db, run: Pick<RunRow, "id" | "held_at">): string | null {
  const holder = isHeld(run) ? heldBy(db, run.id) : null;
  return holder !== null && [SHARED_HOLD_BY, TWO_STRIKES_BY].includes(holder) ? holder : null;
}

/**
 * At a send-back that starts a new fix round: when the task's cap binds and the run is not held already (a daemon hold
 * on the delivery just sent back gives way; a leader's or a person's stays), hold the run
 * (a worker still in its slot is steered to stop), append `cost.cap_held`, and open one cost_capped item naming the
 * task, its cost, the cap, `why` (what failed) and the ways on. Returns the item id, or null when nothing was held.
 * Reads the run as stored, since a caller's row may predate a hold it just lifted. Call inside the send-back's
 * transaction, after the stage was requested.
 */
export function holdAtCap(db: Db, runId: string, why: string, now: number): string | null {
  const stored = getRun(db, runId);
  const mark = stored === null ? null : capped(db, stored.task_id);
  if (stored === null || mark === null) return null;
  const holder = daemonHolder(db, stored);
  if (holder !== null) releaseRun(db, stored, "sent back past the task's cost cap", holder, now, { steer: false });
  const run = getRun(db, runId)!;
  if (isHeld(run)) return null;
  const what = sanitizeLine(why, WHY_CHARS);
  const cost = `$${mark.usd.toFixed(2)}`;
  const live = run.liveness !== "dead" && workerSlot(db, run.id) !== null;
  holdRun(db, run, `its task has cost ${cost}, past [upkeep] task_cost_cap_usd $${mark.cap}: no new fix round starts by itself (${what})`, COST_CAP_BY, now, { steer: live });
  const event = appendEvent(db, { source: "daemon", kind: CAP_HELD_KIND, runId: run.id, taskId: run.task_id, payload: { why: what, usd: mark.usd, cap: mark.cap, stage: run.stage }, ts: now });
  return openItem(db, {
    kind: "cost_capped",
    eventSeq: event.seq,
    taskId: run.task_id,
    runId: run.id,
    line:
      `${taskTitle(db, run.task_id)} (${run.task_id}) has cost ${cost}, past its cap $${mark.cap}; held instead of a new round to ${run.stage}: ${what}. ` +
      `Ship what passes or split the rest into a follow-up: flowryn release ${run.task_id} --body-file - with that instruction; ` +
      `or flowryn release ${run.task_id} --lift-cap "<reason>" --body-file - to lift the cap for this task; or flowryn cancel ${run.task_id}`,
    now,
  });
}

/**
 * Lift the cap for the run's task for good, as part of releasing its cap hold: one `cost.cap_lifted` event with the
 * reason. Refused for a run not held by the cap or a blank reason. Call inside the release's transaction, before it.
 */
export function liftCap(db: Db, run: RunRow, reasonText: string, by: string, now: number): void {
  if (!heldAtCap(db, run)) throw new FlowrynError("bad_args", `${run.task_id} is not held by its cost cap; --lift-cap releases only that hold`, `flowryn release ${run.task_id} --body-file -`);
  const reason = sanitizeLine(reasonText, REASON_CHARS);
  if (reason.length === 0) throw new FlowrynError("bad_args", "--lift-cap needs the reason the task may spend past its cap");
  const mark = capMark(db, run.task_id);
  appendEvent(db, { source: "cli", kind: CAP_LIFTED_KIND, runId: run.id, taskId: run.task_id, payload: { by, reason, usd: mark?.usd ?? null, cap: mark?.cap ?? null }, ts: now });
}
