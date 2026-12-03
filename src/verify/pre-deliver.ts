import { FlowrynError } from "../api/errors.ts";
import type { FlowrynConfig } from "../config/config.ts";
import { capacityConfig } from "../config/workflows.ts";
import { tx, type Db } from "../db/db.ts";
import { appendEvent } from "../db/events.ts";
import type { ProjectRow } from "../lifecycle/projects.ts";
import type { RunWithPolicy } from "../lifecycle/runs.ts";
import type { GitRunner } from "../policy/landed.ts";
import { holdsLease } from "../sched/pools.ts";
import { lightVerifyConfig, verifyConfig, type VerifyConfig } from "./config.ts";
import { verifyPolicyId } from "./policy.ts";
import { autoVerifyPath, checkAtHead, getRequest, insertRequest, positionOf, type CheckAtHead, type VerifyRequest } from "./queue.ts";
import { autoRerunAt, queueAutoRerun, sendBackText, verifyVerdict } from "./route.ts";
import type { VerifyDeps } from "./runner.ts";
import { admitRequest, launchVerification, planOf, VERIFY_POOL } from "./start.ts";
import type { Verification } from "./store.ts";

/**
 * The light check before `deliver` (docs/notes/2026-12-02-fewer-send-backs-uv.md). A ship of a project
 * with `light_verify` delivers only a head whose light check (its steps, then the laws step) passed:
 * `deliver` queues one where none is at that head, waits up to PRE_DELIVER_WAIT_MS for its verdict,
 * and refuses with the failing step's last lines, so the worker fixes it in its own session instead of
 * delivering what the landing line would send back. Plain code: the verify queue and runner do the work
 * in their fresh checkout of the head, under the light check's own policy and the ref `local:<branch>`,
 * the one a batch project's line asks about, which then finds the pass and runs nothing again. A check
 * that did not pass is judged by the same rules as the landing line's (route.ts verifyVerdict, one
 * automatic re-run after a timeout).
 */

/** How long one `deliver` call waits for the verdict; under its reply time, so a refusal reaches the worker instead of a spool. */
export const PRE_DELIVER_WAIT_MS = 40_000;
const POLL_MS = 500;
export const LIGHT_QUEUED_KIND = "deliver.light_queued";

export interface PreDeliverDeps {
  db: Db;
  config(): FlowrynConfig;
  git: GitRunner;
  now(): number;
  /** What a check started in its run's own slot runs with. */
  verify: VerifyDeps;
  /** Starts the verify queue's drain (the scheduler's pass), for a check that waits its turn there. */
  kick(): void;
  sleep?(ms: number): Promise<void>;
  waitMs?: number;
}

/**
 * A light check that did not pass, judged as the landing line judges one: a failing step is the worker's
 * to fix (refused with its last lines), a timeout runs once more (the re-run's request is returned), and
 * the rest (an error, a second timeout) is refused for the worker to report. A refusal is no send-back:
 * the worker is still in its session, so no count of earlier send-backs applies. Call inside a transaction.
 */
function rerunOrRefuse(deps: PreDeliverDeps, run: RunWithPolicy, v: Verification, policy: string): VerifyRequest {
  const verdict = verifyVerdict(v);
  if ("sendBack" in verdict) throw new FlowrynError("verify_failed", sendBackText(v, verdict.sendBack, "Light check", "Each new head gets its own light check."), "fix it, commit, and deliver again");
  if ("rerun" in verdict && !autoRerunAt(deps.db, v.pr_url, v.head_sha)) return queueAutoRerun(deps.db, deps.config(), v, verdict.rerun, run.id, deps.now(), policy);
  const why = "hold" in verdict ? verdict.detail : `verify ${v.id} timed out in \`${verdict.rerun.name}\` again after one automatic re-run`;
  throw new FlowrynError("verify_failed", `the light check of your head ${v.head_sha.slice(0, 8)} cannot finish: ${why}`, "$FLOWRYN_BIN report blocked --body-file - (say the light check cannot run)");
}

function cancelled(db: Db, request: VerifyRequest, head: string): FlowrynError {
  const row = db.query("SELECT detail FROM verify_queue WHERE id = ?1").get(request.id) as { detail: string | null } | null;
  return new FlowrynError("verify_cancelled", `the light check ${request.id} of your head ${head.slice(0, 8)} was cancelled: ${row?.detail ?? "no reason recorded"}`, "commit what you mean to deliver, then deliver again");
}

/** Where a light check stands, for the refusal that asks the worker to deliver again. */
function standing(db: Db, at: CheckAtHead): string {
  if ("running" in at) return `running (${at.running.id})`;
  if (!("queued" in at)) return at.ended.state;
  const place = positionOf(db, at.queued.id);
  return place ? `queued (${at.queued.id}, ${place.position} of ${place.of})` : `queued (${at.queued.id})`;
}

/**
 * Start a queued light check now in the validation slot its run's stage holds, ahead of the queue and with no second slot:
 * the check is that stage's validation, and two delivering ships waiting on slots the other holds would never start.
 * False when the run holds no validation slot (it waits its turn in the queue) or the request is no longer queued.
 */
function startInSlot(deps: PreDeliverDeps, run: RunWithPolicy, project: ProjectRow, request: VerifyRequest, light: VerifyConfig): boolean {
  const { db } = deps;
  const started = tx(db, () => {
    if (!holdsLease(db, run.id, VERIFY_POOL) || getRequest(db, request.id)?.state !== "queued") return null;
    return admitRequest(db, request, light, capacityConfig(deps.config()).pools, deps.verify.root, project.path, deps.now(), true);
  });
  if (!started) return false;
  launchVerification(deps.verify, started, planOf(request, light));
  return true;
}

/**
 * The light check `deliver` waits on: null when the project has none, else the head and the id of the
 * verification that passed there. Throws a refusal the worker acts on: the check failed
 * (`verify_failed`), was cancelled (`verify_cancelled`) or is still running (`checks_pending`).
 */
export async function requireLightCheck(deps: PreDeliverDeps, run: RunWithPolicy, project: ProjectRow): Promise<{ head: string; verification: string } | null> {
  const verify = verifyConfig(deps.config(), project.id);
  const light = verify ? lightVerifyConfig(verify) : null;
  if (!light) return null;
  const read = await deps.git(["rev-parse", "HEAD"], run.worktree_path);
  if (read.code !== 0) throw new FlowrynError("delivery_refused", `cannot read your worktree's head for its light check: ${read.stderr.trim() || read.stdout.trim()}`);
  const head = read.stdout.trim();
  const ref = `local:${run.branch}`;
  const policy = verifyPolicyId(light);
  const { db } = deps;
  const sleep = deps.sleep ?? ((ms: number) => Bun.sleep(ms));
  const deadline = deps.now() + (deps.waitMs ?? PRE_DELIVER_WAIT_MS);
  // The request this call queued (a new check or a re-run): the queue cancelling it is the worker's to hear.
  let asked: VerifyRequest | null = null;
  for (;;) {
    if (asked && getRequest(db, asked.id)?.state === "cancelled") throw cancelled(db, asked, head);
    let at = checkAtHead(db, ref, head, policy);
    if (at && "ended" in at && at.ended.state === "passed") return { head, verification: at.ended.id };
    if (!at || "ended" in at) {
      const ended = at?.ended ?? null;
      asked = tx(db, () => {
        if (ended) return rerunOrRefuse(deps, run, ended, policy);
        const request = insertRequest(db, { project_id: project.id, pr_url: ref, task_id: run.task_id, head_sha: head, policy_id: policy, pr_number: null, head_ref: null, worktree: run.worktree_path, source: "auto", path: autoVerifyPath(db, project.id), now: deps.now() });
        appendEvent(db, { source: "cli", kind: LIGHT_QUEUED_KIND, runId: run.id, taskId: run.task_id, payload: { request: request.id, head, policy }, ts: deps.now() });
        return request;
      });
      at = { queued: asked };
      if (!startInSlot(deps, run, project, asked, light)) deps.kick();
    } else if ("queued" in at) startInSlot(deps, run, project, at.queued, light);
    if (deps.now() >= deadline) {
      throw new FlowrynError("checks_pending", `your head ${head.slice(0, 8)} must pass its light check before it is delivered; it is ${standing(db, at)}`, "deliver again: each call waits for the light check a while longer");
    }
    await sleep(POLL_MS);
  }
}
