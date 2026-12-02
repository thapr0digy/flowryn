import { join } from "node:path";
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
import { autoVerifyPath, findQueued, getRequest, insertRequest, positionOf, type VerifyRequest } from "./queue.ts";
import { cleanTail } from "./route.ts";
import { endedAtDeadline, type VerifyDeps } from "./runner.ts";
import { admitRequest, launchVerification, planOf, VERIFY_POOL } from "./start.ts";
import { interruptedByStop, parseVerification, runningVerifications, type Verification, type VerificationRow } from "./store.ts";

/**
 * The light check before `deliver` (docs/notes/2026-12-02-fewer-send-backs-uv.md). A ship of a project
 * with `light_verify` delivers only a head whose light check (its steps, then the laws step) passed:
 * `deliver` queues one where none runs at that head, waits up to PRE_DELIVER_WAIT_MS for its verdict,
 * and refuses with the failing step's last lines, so the worker fixes it in its own session instead of
 * delivering what the landing line would send back. Plain code: the verify queue and runner do the work
 * in their fresh checkout of the head, under the light check's own policy and the ref `local:<branch>`,
 * the one a batch project's line asks about, which then finds the pass and runs nothing again.
 */

/** How long one `deliver` call waits for the verdict; under its reply time, so a refusal reaches the worker instead of a spool. */
export const PRE_DELIVER_WAIT_MS = 40_000;
const POLL_MS = 500;
/** Light checks at one head that may end other than passed or failed (an error, a timeout) before the worker is told to ask. */
export const MAX_LIGHT_ATTEMPTS = 2;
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

/** The ref a light check of a ship's head is recorded under: its local branch, as a batch project's landing line names it. */
export function lightRef(run: Pick<RunWithPolicy, "branch">): string {
  return `local:${run.branch}`;
}

/** Light checks of this ref, head and policy that ended, newest first; a stop of the daemon mid-run is not an ending. */
function endedAtHead(db: Db, ref: string, head: string, policy: string): Verification[] {
  const rows = db.query("SELECT * FROM verifications WHERE pr_url = ?1 AND head_sha = ?2 AND policy_id = ?3 AND state <> 'running' ORDER BY started_at DESC, rowid DESC").all(ref, head, policy) as VerificationRow[];
  return rows.map(parseVerification).filter((v) => !interruptedByStop(v));
}

/** The step that failed a light check, if one did. */
function failedStep(v: Verification) {
  return v.steps.find((s) => s.state === "failed") ?? null;
}

/** A failure worth running again by itself: the check errored, or its failing step was killed at a deadline. */
function looksEnvironmental(v: Verification): boolean {
  if (v.state === "error") return true;
  const step = failedStep(v);
  return v.state === "failed" && step !== null && endedAtDeadline(step);
}

function refusal(v: Verification, attempts: number): FlowrynError {
  const step = failedStep(v);
  if (v.state === "failed" && step && !looksEnvironmental(v)) {
    const tail = cleanTail(join(v.dir, step.log));
    return new FlowrynError(
      "verify_failed",
      `the light check ${v.id} of your head ${v.head_sha.slice(0, 8)} failed: step \`${step.name}\` exited ${step.exit}. Its log: ${join(v.dir, step.log)}${tail ? `\nIts last lines:\n\n${tail}\n` : ""}`,
      "fix it, commit, and deliver again: each new head gets its own light check",
    );
  }
  return new FlowrynError(
    "verify_failed",
    `the light check of your head ${v.head_sha.slice(0, 8)} did not finish ${attempts} times (last: ${v.id} ${v.state}${v.detail ? `: ${v.detail}` : ""})`,
    "$FLOWRYN_BIN report blocked --body-file - (say the light check cannot run)",
  );
}

function cancelled(db: Db, request: VerifyRequest, head: string): FlowrynError {
  const row = db.query("SELECT detail FROM verify_queue WHERE id = ?1").get(request.id) as { detail: string | null } | null;
  return new FlowrynError("verify_cancelled", `the light check ${request.id} of your head ${head.slice(0, 8)} was cancelled: ${row?.detail ?? "no reason recorded"}`, "commit what you mean to deliver, then deliver again");
}

/** Where a light request stands, for the refusal that asks the worker to deliver again. */
function standing(db: Db, request: VerifyRequest | null, running: Verification | null): string {
  if (running) return `running (${running.id})`;
  if (!request) return "queued";
  const place = positionOf(db, request.id);
  return place ? `queued (${request.id}, ${place.position} of ${place.of})` : `queued (${request.id})`;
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
 * The light check `deliver` waits on: null when the project has none, else the id of the verification
 * that passed at the worktree's head. Throws a refusal the worker acts on: the check failed
 * (`verify_failed`), was cancelled (`verify_cancelled`) or is still running (`checks_pending`).
 */
export async function requireLightCheck(deps: PreDeliverDeps, run: RunWithPolicy, project: ProjectRow): Promise<{ head: string; verification: string } | null> {
  const verify = verifyConfig(deps.config(), project.id);
  const light = verify ? lightVerifyConfig(verify) : null;
  if (!light) return null;
  const read = await deps.git(["rev-parse", "HEAD"], run.worktree_path);
  if (read.code !== 0) throw new FlowrynError("delivery_refused", `cannot read your worktree's head for its light check: ${read.stderr.trim() || read.stdout.trim()}`);
  const head = read.stdout.trim();
  const ref = lightRef(run);
  const policy = verifyPolicyId(light);
  const { db } = deps;
  const sleep = deps.sleep ?? ((ms: number) => Bun.sleep(ms));
  const deadline = deps.now() + (deps.waitMs ?? PRE_DELIVER_WAIT_MS);
  let queuedNow: VerifyRequest | null = null;
  for (;;) {
    const ended = endedAtHead(db, ref, head, policy);
    const last = ended[0] ?? null;
    if (last?.state === "passed") return { head, verification: last.id };
    const waiting = findQueued(db, ref, head, policy);
    const running = runningVerifications(db).find((v) => v.pr_url === ref && v.head_sha === head && v.policy_id === policy) ?? null;
    if (!running) {
      if (!waiting) {
        // A failing step, or a second ending that looked environmental: the worker's to act on.
        if (last && (!looksEnvironmental(last) || ended.length >= MAX_LIGHT_ATTEMPTS)) throw refusal(last, ended.length);
        // The one this call queued is gone with no verification started from it: the queue cancelled it.
        if (queuedNow && !ended.some((v) => v.started_at >= queuedNow!.requested_at)) throw cancelled(db, queuedNow, head);
        const after = last;
        queuedNow = tx(db, () => {
          const now = deps.now();
          const request = insertRequest(db, { project_id: project.id, pr_url: ref, task_id: run.task_id, head_sha: head, policy_id: policy, pr_number: null, head_ref: null, worktree: run.worktree_path, source: "auto", path: autoVerifyPath(db, project.id), now });
          appendEvent(db, { source: "cli", kind: LIGHT_QUEUED_KIND, runId: run.id, taskId: run.task_id, payload: { request: request.id, head, policy, ...(after ? { after: after.id } : {}) }, ts: now });
          return request;
        });
      }
      const request = waiting ?? queuedNow!;
      if (!startInSlot(deps, run, project, request, light) && !waiting) deps.kick();
    }
    if (deps.now() >= deadline) {
      throw new FlowrynError(
        "checks_pending",
        `your head ${head.slice(0, 8)} must pass its light check before it is delivered; it is ${standing(db, waiting ?? queuedNow, running)}`,
        "deliver again: each call waits for the light check a while longer",
      );
    }
    await sleep(POLL_MS);
  }
}
