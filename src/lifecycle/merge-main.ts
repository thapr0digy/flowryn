import type { Db } from "../db/db.ts";
import { appendEvent, type EventSource } from "../db/events.ts";
import { deliveredOf } from "./delivery.ts";
import { releaseRun } from "./hold.ts";
import { deliveryModeNow, getProject } from "./projects.ts";
import { getRunWithPolicy, runBase, type RunWithPolicy } from "./runs.ts";
import { sendBack } from "./send-back.ts";

/**
 * Flowryn's one instruction to take today's main (docs/notes/2026-12-26-a-held-or-jk.md): a shared failure's fix
 * landed, a leader hold's awaited task landed, or a merge was refused only because main moved since the PR's last
 * green run. Every case says it with mergeMainText and reaches the worker the same way: a delivered ship is sent back
 * (so a retired worker comes back through the scheduler's grant, as a decline brings it), any other run is steered.
 */

/** The event of a hold release or a merge-check send-back to merge main (`cause`: hold or merge_check). */
export const MERGE_MAIN_KIND = "run.merge_main";

/**
 * The one wording of "take the base in": merge origin/<base> (or, for `local` work, the local <base> with no fetch
 * and no push) with a new commit, the git commands and the never-rewrite rule, as a clause with no trailing period.
 * Every worker instruction to merge its base uses it, adding its own reason before and its next step after.
 */
export function mergeClause(base: string, opts: { local?: boolean } = {}): string {
  if (opts.local) return `Merge ${base} into your branch with a new commit (git merge ${base}; never rebase or push)`;
  return `Merge origin/${base} into your branch with a new commit (git fetch origin, then git merge origin/${base}; never rebase or force-push)`;
}

/**
 * The instruction: `why` (one sentence), then merge the branch the run lands on with a new commit: origin/<its base>
 * (runBase), or for local-only work the local default branch, with no fetch or push. A delivered ship pushes, lets
 * its checks (`checks`, when named) run again and delivers again; any other run carries on with its stage.
 */
export function mergeMainText(db: Db, run: RunWithPolicy, why: string, after: { delivered: boolean; checks?: string | null }): string {
  const project = getProject(db, run.project_id) ?? { default_branch: "main" };
  if (deliveryModeNow(db, run) === "local-only") {
    const next = after.delivered ? "deliver again" : "carry on with your stage";
    return `${why} ${mergeClause(project.default_branch, { local: true })}, then ${next}.`;
  }
  const base = runBase(run, project);
  const rerun = after.checks ? `the failed checks (${after.checks})` : "its checks";
  const then = after.delivered ? `, push, and let ${rerun} run again on the new head; then deliver again.` : ", then carry on with your stage.";
  return `${why} ${mergeClause(base)}${then}`;
}

interface MergeMainSend {
  text: string;
  feedback: string;
  why: string;
  event: { source: EventSource; kind: string; payload: Record<string, unknown> };
}

/**
 * Lift a held run's hold to take today's main: a delivered (`ready`) run is released with no steer and sent back with
 * `send.text`; any other is released with it as the steer (releaseRun re-grants a worker freed while held) and the
 * event is appended with `via: steer`. Call inside a transaction; the caller kicks the scheduler after the commit.
 */
export function releaseToMergeMain(db: Db, run: RunWithPolicy, by: string, send: MergeMainSend, now: number): { via: "sent_back" | "steer"; steer: string | null } {
  if (run.state === "ready") {
    releaseRun(db, run, send.text, by, now, { steer: false });
    sendBack(db, getRunWithPolicy(db, run.id)!, { ...send, round: false }, now);
    return { via: "sent_back", steer: null };
  }
  const { steer } = releaseRun(db, run, send.text, by, now);
  appendEvent(db, { source: send.event.source, kind: send.event.kind, runId: run.id, taskId: run.task_id, payload: { ...send.event.payload, via: "steer" }, ts: now });
  return { via: "steer", steer };
}

/**
 * A merge refused only because main moved since the PR's last green run (merge_check_required with no live
 * auto-merge, or an auto-merge whose merge checks main outran): send the ship back to merge main, if it is still the
 * delivery the refusal read (`ready`, not held, delivered at `head`) and lands on the default branch, the only one the
 * merge check reads. Returns whether it was sent back; false writes nothing. Call inside a transaction; the caller kicks the scheduler after the commit.
 */
export function sendBackForMovedMain(db: Db, runId: string, ask: { why: string; head: string; source: EventSource }, now: number): boolean {
  const run = getRunWithPolicy(db, runId);
  if (!run || run.state !== "ready" || run.held_at !== null || deliveredOf(db, run.task_id)?.head !== ask.head) return false;
  const project = getProject(db, run.project_id);
  if (!project || runBase(run, project) !== project.default_branch) return false;
  sendBack(
    db,
    run,
    {
      text: mergeMainText(db, run, ask.why, { delivered: true }),
      feedback: `main moved since the PR's last green run`,
      why: "main moved since the PR's last green run",
      round: false,
      event: { source: ask.source, kind: MERGE_MAIN_KIND, payload: { cause: "merge_check" } },
    },
    now,
  );
  return true;
}
