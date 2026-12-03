import { FlowrynError } from "../api/errors.ts";
import type { FlowrynConfig } from "../config/config.ts";
import { tx, type Db } from "../db/db.ts";
import type { ProjectRow } from "../lifecycle/projects.ts";
import type { RunWithPolicy } from "../lifecycle/runs.ts";
import type { GitRunner } from "../policy/landed.ts";
import { lightVerifyConfig, verifyConfig } from "./config.ts";
import { verifyPolicyId } from "./policy.ts";
import { checkAtHead, getRequest, positionOf, queueLightCheck, type CheckAtHead, type VerifyRequest } from "./queue.ts";
import { queueAutoRerun, routeByVerdict, sendBackText } from "./route.ts";
import type { Verification } from "./store.ts";

/**
 * The light check before `deliver` (docs/notes/2026-12-02-fewer-send-backs-uv.md). A ship of a project
 * with `light_verify` delivers only a head whose light check (its steps, then the laws step) passed:
 * `deliver` queues one where none is at that head, waits up to PRE_DELIVER_WAIT_MS for its verdict,
 * and refuses with the failing step's last lines, so the worker fixes it in its own session instead of
 * delivering what the landing line would send back. Plain code: the verify queue and runner do the work
 * in their fresh checkout of the head, under the light check's own policy and the ref `local:<branch>`,
 * the one a batch project's line asks about, which then finds the pass and runs nothing again. The
 * queue's drain starts it in the validation slot its run's stage holds (src/verify/start.ts inOwnSlot).
 * A check that did not pass is judged by the verification alone (route.ts routeByVerdict).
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
  /** Starts the verify queue's drain (the scheduler's pass), for a check just queued. */
  kick(): void;
  sleep?(ms: number): Promise<void>;
  waitMs?: number;
}

/**
 * A light check that did not pass: a failing step is the worker's to fix (refused with its last lines), a timeout
 * runs once more (the re-run's request is returned), and the rest is refused for the worker to report. Call inside a transaction.
 */
function rerunOrRefuse(deps: PreDeliverDeps, run: RunWithPolicy, v: Verification, policy: string): VerifyRequest {
  const route = routeByVerdict(deps.db, v);
  if (route.route === "send_back") throw new FlowrynError("verify_failed", sendBackText(v, route.step, "Light check", "Each new head gets its own light check."), "fix it, commit, and deliver again");
  if (route.route === "rerun") return queueAutoRerun(deps.db, deps.config(), v, route.step, run.id, deps.now(), policy);
  const why = route.route === "escalate" ? route.detail : route.why;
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
      const request = tx(db, () =>
        ended
          ? rerunOrRefuse(deps, run, ended, policy)
          : queueLightCheck(db, { project_id: project.id, ref, task_id: run.task_id, run_id: run.id, head, policy, worktree: run.worktree_path, event: { source: "cli", kind: LIGHT_QUEUED_KIND, payload: {} } }, deps.now()),
      );
      asked = request;
      at = { queued: request };
      deps.kick();
    }
    if (deps.now() >= deadline) {
      throw new FlowrynError("checks_pending", `your head ${head.slice(0, 8)} must pass its light check before it is delivered; it is ${standing(db, at)}`, "deliver again: each call waits for the light check a while longer");
    }
    await sleep(POLL_MS);
  }
}
