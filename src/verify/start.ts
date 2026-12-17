import { existsSync } from "node:fs";
import { join } from "node:path";
import type { FlowrynConfig } from "../config/config.ts";
import { capacityConfig } from "../config/workflows.ts";
import { restartHoldingVerifies } from "../daemon/restart.ts";
import { tx, type Db } from "../db/db.ts";
import { parsePrUrl } from "../forge/github.ts";
import { deliveredOf, prEvidence } from "../lifecycle/delivery.ts";
import { ForgeError, type Forge } from "../forge/types.ts";
import { isForgeOutage } from "../reconcile/forge-health.ts";
import { admitsDocker, dockerWorkWait, type HostVerdict } from "../sched/host.ts";
import { fullPools, grantJobLease, liveCounts, OverCapacity, poolHolders } from "../sched/pools.ts";
import { hostState } from "../sched/scheduler.ts";
import { BASE_REF_PREFIX, BATCH_REF_PREFIX, liveBaselineAt, liveBatchAt } from "./batch-store.ts";
import { MERGE_REF_PREFIX } from "../policy/merge-check.ts";
import { lightVerifyConfig, mergeVerifyConfig, verifyConfig, type VerifyConfig } from "./config.ts";
import { failsBeforeApplies } from "./fails-before.ts";
import { pendingFlakeFor, withRerun } from "./flake.ts";
import { verifyPolicyId } from "./policy.ts";
import { cancelRequest, clearWaiting, getRequest, markStarted, markWaiting, positionOf, queuedRequests, type OwnWait, type VerifyRequest } from "./queue.ts";
import { initialSteps, isSlotPath, reapVerifications, runVerification, slotPath, type VerifyDeps, type VerifyPlan } from "./runner.ts";
import { insertVerification, interruptedByStop, parseVerification, runningVerifications, slotState, type Verification, type VerificationRow, type VerifyStep } from "./store.ts";

/**
 * Starting verifications (docs/notes/2026-10-22-daemon-run-verify-y3.md): a
 * request starts in the same transaction as its verification row and its
 * `validation` slot, so concurrency is that pool's cap. `verify.start` starts
 * one at once when nothing waits ahead of it; otherwise the scheduler's pass
 * drains the queue, before it grants stages (drain before fill), FIFO within
 * rank, under the host check, and not while a restart waits to happen.
 */

/** The pool a verify takes a slot of: the ship stage's no-mistakes pipeline's. */
export const VERIFY_POOL = "validation";

export function verifyRoot(config: Pick<FlowrynConfig, "state_dir">): string {
  return join(config.state_dir, "verify");
}

/** The checkouts of a project's verifications that hold a live verify slot: busy until their cleanup ends. */
function heldCheckouts(db: Db, projectId: string): Set<string> {
  const rows = db
    .query("SELECT v.worktree_path FROM verifications v JOIN job_leases l ON l.kind = 'verify' AND l.job_id = v.id AND l.released_at IS NULL WHERE v.project_id = ?1")
    .all(projectId) as { worktree_path: string }[];
  return new Set(rows.map((r) => r.worktree_path));
}

/**
 * The project's lowest-numbered slot checkout no live verification holds
 * (docs/notes/2026-11-24-verifies-reuse-one-a6.md). Read inside the transaction
 * that grants the verification its slot, so two never get the same one.
 */
export function freeSlot(db: Db, root: string, projectId: string): string {
  const held = heldCheckouts(db, projectId);
  for (let k = 0; ; k++) if (!held.has(slotPath(root, projectId, k))) return slotPath(root, projectId, k);
}

/**
 * The interrupted verification a new one of this PR, head and policy resumes
 * (docs/notes/2026-11-07-faster-landing-test-q7.md): the newest one a daemon
 * stop cut off, in a slot checkout still there that nothing used or cleaned since and no
 * live verification holds (its own or one just admitted there), with exactly these steps.
 */
export function resumableFrom(db: Db, root: string, prUrl: string, head: string, policy: string, steps: readonly VerifyStep[]): Verification | null {
  const rows = (
    db
      .query("SELECT * FROM verifications WHERE pr_url = ?1 AND head_sha = ?2 AND policy_id = ?3 AND state = 'error' ORDER BY started_at DESC, rowid DESC LIMIT 5")
      .all(prUrl, head, policy) as VerificationRow[]
  ).map(parseVerification);
  const source = rows.find((v) => interruptedByStop(v) && !heldCheckouts(db, v.project_id).has(v.worktree_path) && isSlotPath(root, v.worktree_path) && existsSync(v.worktree_path) && leftAsStepsLeftIt(db, v));
  if (!source || source.steps.length !== steps.length || source.steps.some((s, i) => s.name !== steps[i]!.name || s.rerun?.command !== steps[i]!.rerun?.command)) return null;
  return source;
}

/** Whether the slot's newest recorded state is the one `v`'s steps left: nothing, `v` itself included, released or cleaned it since. */
function leftAsStepsLeftIt(db: Db, v: Verification): boolean {
  const state = slotState(db, v.worktree_path);
  return state?.verification === v.id && state.services === "may_run";
}

/** The new steps with every step that passed or was skipped in `from` kept, its log named as there; null when none did. */
export function resumeSteps(from: Verification, steps: readonly VerifyStep[]): VerifyStep[] | null {
  let kept = 0;
  const out = steps.map((step, i) => {
    const old = from.steps[i]!;
    if (old.state !== "passed" && old.state !== "skipped") return { ...step };
    kept++;
    return { ...old, resumed_from: from.id, detail: `kept from ${from.id}${old.detail ? `; ${old.detail}` : ""}` };
  });
  return kept > 0 ? out : null;
}

/**
 * Take the request's slot and insert its running verification. Call inside a transaction; throws OverCapacity when the pool is
 * full, unless `overCap`: a check that runs in the validation slot its own run's stage already holds (inOwnSlot).
 */
export function admitRequest(db: Db, request: VerifyRequest, config: VerifyConfig, caps: Record<string, number>, root: string, projectPath: string, now: number, overCap = false): Verification {
  const policy = verifyPolicyId(config);
  const steps = initialSteps(config.steps, config.when_changed, config.laws === true, failsBeforeApplies(db, config, request.task_id));
  // A flake rerun, a landing batch's or a task verify's (src/verify/flake.ts): the failed step runs only its failing tests.
  const flake = request.policy_id === policy ? pendingFlakeFor(db, request) : null;
  const fresh = flake ? withRerun(steps, flake) : steps;
  const source = resumableFrom(db, root, request.pr_url, request.head_sha, policy, fresh);
  const resumed = source ? resumeSteps(source, fresh) : null;
  // A resume runs in its source's slot, as that left it; anything else in the lowest free one.
  const checkout = resumed ? source!.worktree_path : freeSlot(db, root, request.project_id);
  const v = insertVerification(db, {
    project_id: request.project_id,
    pr_url: request.pr_url,
    task_id: request.task_id,
    head_sha: request.head_sha,
    steps: resumed ?? fresh,
    resumed_from: resumed ? source!.id : null,
    policy_id: policy,
    dir: (id) => join(root, id),
    worktree: () => checkout,
    project_path: projectPath,
    source: request.source === "cli" ? "cli" : "daemon",
    now,
  });
  // Same transaction as the row: the slot is counted here, so a scheduler grant cannot take it meanwhile.
  grantJobLease(db, { kind: "verify", id: v.id, taskId: v.task_id }, VERIFY_POOL, caps, now, overCap);
  markStarted(db, request, v.id, now);
  return v;
}

export function planOf(request: VerifyRequest, config: VerifyConfig, base: string | null = null): VerifyPlan {
  return { prNumber: request.pr_number, headRef: request.head_ref, binary: config.binary, timeoutMs: config.timeout_ms, stepTimeoutMs: config.step_timeout_ms, path: request.path, base, review: config.review };
}

/**
 * Why the queue's first request cannot start now, or null when it may (the host check aside: it is read when a start is tried).
 * `overCap`: the request runs in a slot its run already holds (inOwnSlot), so a full pool does not hold it.
 */
export function queueHold(db: Db, caps: Record<string, number>, now: number, overCap = false): string | null {
  const restart = restartHoldingVerifies(db, now);
  if (restart) return `a daemon restart asked for ${Math.max(0, Math.round((now - restart.since) / 60_000))} min ago waits for the running verifies first`;
  if (!overCap && fullPools(db, caps, [VERIFY_POOL]).length > 0) return `the ${VERIFY_POOL} pool is full (${liveCounts(db)[VERIFY_POOL] ?? 0}/${caps[VERIFY_POOL] ?? 0}: ${poolHolders(db, VERIFY_POOL) || "nothing listed"})`;
  return null;
}

/** A forge error as a wait_ref: its kind and HTTP status ("refused 403"), never its message. */
function forgeRef(error: unknown): string {
  if (error instanceof ForgeError) return error.status === null ? error.kind : `${error.kind} ${error.status}`;
  return "error";
}

/**
 * The request's own wait in plain words, from its recorded code and id
 * (`detail` adds what only the caller knows now, such as the config error).
 */
export function ownWaitCause(request: Pick<VerifyRequest, "project_id" | "pr_url" | "head_sha" | "wait_reason" | "wait_ref">, detail?: string): string {
  switch (request.wait_reason) {
    case "config_invalid":
      return `the [projects.${request.project_id}] config is invalid${detail ? `: ${detail}` : ""}`;
    case "forge_outage":
      return `GitHub is unavailable (${request.wait_ref ?? "no answer"}), so its PR cannot be read`;
    case "stale_read":
      return `GitHub still shows ${request.wait_ref ?? "an older head"}, a head delivered before ${request.head_sha.slice(0, 8)}`;
    case "pr_unreadable":
      return `cannot read ${request.pr_url} (${request.wait_ref ?? "error"})`;
    default:
      return "-";
  }
}

/** What a queued request waits on, for `verify show` and the queued reply: its own PR, else the requests ahead that do not step aside. */
export function waitingOn(db: Db, request: VerifyRequest, caps: Record<string, number>, now: number): string {
  const place = positionOf(db, request.id);
  if (!place) return "-";
  const fresh = getRequest(db, request.id) ?? request;
  if (fresh.wait_reason) return `waits on its own PR, the ones behind go first: ${ownWaitCause(fresh)}`;
  const ahead = place.ahead.filter((id) => !getRequest(db, id)?.wait_reason);
  if (ahead.length > 0) return `behind ${ahead.join(", ")}`;
  const hold = queueHold(db, caps, now);
  if (hold) return hold;
  return dockerWorkWait(hostState(db)) ?? "starting";
}

export interface QueueDeps extends VerifyDeps {
  config(): FlowrynConfig;
  forge(): Forge;
  webUrl(): string;
  projectPath(projectId: string): string | null;
  /** The scheduler's host check, as a stage grant reads it. */
  host(): Promise<HostVerdict>;
  /** True once the daemon shuts down: nothing more starts. */
  stopped?(): boolean;
  /** The steps' base environment (tests); by default the daemon's. */
  env?: NodeJS.ProcessEnv;
}

/** Why a request whose head moved was cancelled; headMovedCancelled tells it from the other reasons. */
function headMovedCancel(what: "head" | "PR head", from: string, to: string): string {
  return `the ${what} moved from ${from.slice(0, 8)} to ${to.slice(0, 8)}; verify the new head`;
}

const HEAD_MOVED = /^the (PR )?head moved from [0-9a-f]{1,8} to ([0-9a-f]{1,8}); verify the new head$/;

/** A request cancelled because its head moved (or GitHub read an older one): src/verify/auto-merge.ts queues the verify again. */
export function headMovedCancelled(detail: string | null): boolean {
  return detail !== null && HEAD_MOVED.test(detail);
}

/** The short head a head-moved cancel read instead, or null. */
export function headMovedTo(detail: string | null): string | null {
  return detail === null ? null : (HEAD_MOVED.exec(detail)?.[2] ?? null);
}

/** Cancel reasons another verify of the same work cannot get past: its PR closed or gone, its project or its verify steps gone. */
const FINAL_CANCELS = [/^project \S+ is gone$/, /^project \S+ has no verify steps now$/, / is not a pull request URL$/, /^GitHub has no /, / is (closed|merged)$/];

/** Whether a cancelled request's reason holds for any new request too (src/verify/auto-merge.ts holds then, instead of queueing again). */
export function cancelIsFinal(detail: string | null): boolean {
  return detail !== null && FINAL_CANCELS.some((re) => re.test(detail));
}

/** How long a request waits on GitHub to show its head when GitHub still shows the task's earlier delivered head, before it is cancelled. */
export const STALE_READ_WAIT_MS = 5 * 60_000;

/** Is `read` (a head, or its short form) an earlier delivered head of the task whose latest delivery is the request's head (GitHub lagging behind a push), not a new one? */
export function staleRead(db: Db, request: Pick<VerifyRequest, "task_id" | "head_sha">, read: string): boolean {
  if (!request.task_id || deliveredOf(db, request.task_id)?.head !== request.head_sha) return false;
  return db.query("SELECT 1 FROM artifacts WHERE task_id = ?1 AND substr(head_sha, 1, length(?2)) = ?2 AND kind IN ('pr','local') LIMIT 1").get(request.task_id, read) !== null;
}

/**
 * The head the delivery watcher last observed for the request's PR (its task's
 * newest run that is not ended), or null. The drain's own read can lag behind
 * it: a conditional read GitHub answered from a stale cache, or a recorded wait
 * the drain did not revisit while the queue was held.
 */
export function observedHead(db: Db, request: Pick<VerifyRequest, "task_id" | "pr_url">): string | null {
  if (!request.task_id) return null;
  const run = db.query("SELECT id FROM runs WHERE task_id = ?1 AND state NOT IN ('cleaned','failed','cancelled') ORDER BY started_at DESC, rowid DESC LIMIT 1").get(request.task_id) as { id: string } | null;
  const pr = run ? prEvidence(db, run.id) : null;
  return pr && pr.url === request.pr_url ? pr.head : null;
}

/**
 * Clear each recorded stale_read wait the watcher's freshest reading already
 * disproves (it shows the request's own head), so neither fleet nor the wait
 * registry keeps saying GitHub lags while the request only waits its turn.
 * Call inside a transaction. Returns the requests cleared.
 */
export function clearDisprovedStaleReads(db: Db, now: number): string[] {
  const cleared: string[] = [];
  for (const r of queuedRequests(db)) {
    if (r.wait_reason !== "stale_read" || observedHead(db, r) !== r.head_sha) continue;
    if (clearWaiting(db, r, now)) cleared.push(r.id);
  }
  return cleared;
}

type Wanted = { start: VerifyConfig; projectPath: string; base: string | null } | { cancel: string } | { wait: string; own: OwnWait };

/** Is the request still worth running: its project still has verify steps, its PR is open at the same head (local-only work: the worktree HEAD)? */
async function stillWanted(deps: QueueDeps, request: VerifyRequest): Promise<Wanted> {
  const projectPath = deps.projectPath(request.project_id);
  if (!projectPath) return { cancel: `project ${request.project_id} is gone` };
  let config: VerifyConfig | null;
  try {
    config = verifyConfig(deps.config(), request.project_id);
  } catch (error) {
    return { wait: `the [projects.${request.project_id}] config is invalid: ${(error as Error).message}`, own: { reason: "config_invalid", ref: null } };
  }
  if (!config) return { cancel: `project ${request.project_id} has no verify steps now` };
  const start = startConfig(config, request);
  if (!start) return { cancel: `project ${request.project_id} has no merge_verify now` };
  if (request.pr_number === null && request.worktree === null) {
    // A merge check (src/policy/merge-check.ts): the PR head merged into today's main, in the object store; wanted while its auto-merge waits on it.
    if (request.pr_url.startsWith(MERGE_REF_PREFIX)) {
      if (!deps.db.query("SELECT 1 FROM auto_merges WHERE state = 'merge_checking' AND check_head = ?1").get(request.head_sha)) {
        return { cancel: `no auto-merge waits on the merge check of ${request.head_sha.slice(0, 8)} now` };
      }
      return { start, projectPath, base: null };
    }
    // A landing batch's head (src/verify/landing-batch.ts): in the object store, wanted while its batch is live at that head.
    if (request.pr_url.startsWith(BATCH_REF_PREFIX)) {
      if (!liveBatchAt(deps.db, request.pr_url, request.head_sha)) return { cancel: `the landing batch ${request.pr_url.slice(BATCH_REF_PREFIX.length)} no longer tests ${request.head_sha.slice(0, 8)}` };
      return { start, projectPath, base: null };
    }
    // A lone landing batch's baseline: main's tip, wanted while that batch waits on it before sending its member back.
    if (request.pr_url.startsWith(BASE_REF_PREFIX)) {
      if (!liveBaselineAt(deps.db, request.pr_url, request.head_sha)) return { cancel: `no lone landing batch waits on main ${request.head_sha.slice(0, 8)} for ${request.pr_url.slice(BASE_REF_PREFIX.length)}` };
      return { start, projectPath, base: null };
    }
    // A batch project's light check: the entry's delivered head alone, while the entry waits at it.
    if (lightCheckOf(config, request)) {
      const waits = deps.db.query("SELECT 1 FROM landing_queue WHERE ref = ?1 AND head_sha = ?2 AND state = 'waiting'").get(request.pr_url, request.head_sha);
      if (!waits) return { cancel: `no landing entry waits at ${request.head_sha.slice(0, 8)} for its light check now` };
      return { start, projectPath, base: null };
    }
    // A landing train's candidate (src/verify/landing-queue.ts): in the object store, never pushed; wanted while its entry keeps it.
    const kept = deps.db.query("SELECT 1 FROM landing_queue WHERE ref = ?1 AND train_head = ?2 AND state IN ('waiting','landing')").get(request.pr_url, request.head_sha);
    if (!kept) return { cancel: `the landing train no longer tests ${request.head_sha.slice(0, 8)}` };
    return { start, projectPath, base: null };
  }
  if (request.pr_number === null) {
    const head = request.worktree ? await deps.git(["rev-parse", "HEAD"], request.worktree) : null;
    if (!head || head.code !== 0) return { cancel: `cannot read the head of ${request.pr_url}${request.worktree ? ` in ${request.worktree}` : ""}` };
    const sha = head.stdout.trim();
    if (sha !== request.head_sha) return { cancel: headMovedCancel("head", request.head_sha, sha) };
    // A light check before `deliver` (src/verify/pre-deliver.ts): the worker's head, while its worktree is still there.
    return { start, projectPath, base: null };
  }
  const ref = parsePrUrl(request.pr_url, deps.webUrl());
  if (!ref) return { cancel: `${request.pr_url} is not a pull request URL` };
  let base: string | null = null;
  try {
    let pr = await deps.forge().pull(ref);
    // An earlier delivered head may be a cached answer: read again without the ETag before deferring.
    if (pr.headSha !== request.head_sha && staleRead(deps.db, request, pr.headSha)) pr = await deps.forge().pull(ref, { fresh: true });
    base = pr.baseRef || null;
    if (pr.state !== "open") return { cancel: `${request.pr_url} is ${pr.state}` };
    if (pr.headSha !== request.head_sha) {
      // GitHub read a head this task delivered before (the one a carry started from): it has not caught up with the push yet,
      // unless the watcher's freshest reading already shows the request's head: that one counts.
      if (staleRead(deps.db, request, pr.headSha)) {
        if (observedHead(deps.db, request) === request.head_sha) {
          deps.log(`verify ${request.id}: GitHub's read shows ${pr.headSha.slice(0, 8)}, but the watcher last saw ${request.head_sha.slice(0, 8)}; starting on it`);
          return { start, projectPath, base };
        }
        if (deps.now() - request.requested_at < STALE_READ_WAIT_MS) return { wait: `GitHub still shows ${pr.headSha.slice(0, 8)}, a head delivered before ${request.head_sha.slice(0, 8)}`, own: { reason: "stale_read", ref: pr.headSha.slice(0, 8) } };
      }
      return { cancel: headMovedCancel("PR head", request.head_sha, pr.headSha) };
    }
  } catch (error) {
    if (error instanceof ForgeError && error.kind === "not_found") return { cancel: `GitHub has no ${request.pr_url}` };
    if (isForgeOutage(error)) return { wait: `GitHub is unavailable (${(error as Error).message})`, own: { reason: "forge_outage", ref: forgeRef(error) } };
    return { wait: `cannot read ${request.pr_url} (${(error as Error).message})`, own: { reason: "pr_unreadable", ref: forgeRef(error) } };
  }
  return { start, projectPath, base };
}

/** Run a started verification in the background; whatever happens is recorded on its row. */
export function launchVerification(deps: VerifyDeps, v: Verification, plan: VerifyPlan, env?: NodeJS.ProcessEnv): void {
  void runVerification(deps, v, plan, env).catch((error: unknown) => deps.log(`verify ${v.id}: ${(error as Error).message}`));
}

/**
 * The verify a request starts under today: a merge check's merge_verify (null when the project has none now), a light
 * check's light_verify, else the project's verify. One choice for the start and for following a running verify: a light
 * check that followed a full one was never found under its own policy, so the landing batch queued another every pass.
 */
function startConfig(config: VerifyConfig, request: Pick<VerifyRequest, "pr_url" | "policy_id">): VerifyConfig | null {
  if (request.pr_url.startsWith(MERGE_REF_PREFIX)) return mergeVerifyConfig(config);
  return lightCheckOf(config, request) ?? config;
}

/** The policy a queued request would start under today, or null when there is none or its project's config is invalid (the start's re-check reports which). */
function requestPolicy(config: FlowrynConfig, request: VerifyRequest): string | null {
  try {
    const verify = verifyConfig(config, request.project_id);
    const start = verify && startConfig(verify, request);
    return start ? verifyPolicyId(start) : null;
  } catch {
    return null;
  }
}

/** The project's light check config when the request is one (its policy is the light check's), else null. */
function lightCheckOf(config: VerifyConfig, request: Pick<VerifyRequest, "policy_id">): VerifyConfig | null {
  const light = lightVerifyConfig(config);
  return light && request.policy_id === verifyPolicyId(light) ? light : null;
}

/**
 * Whether the request is a ship's light check before `deliver` (src/verify/pre-deliver.ts) whose run's stage holds a
 * validation slot. It starts in that slot, ahead of the queue and over the pool's cap: the check is that stage's
 * validation, and two delivering ships waiting on the slots the other holds would never start.
 */
function inOwnSlot(db: Db, config: FlowrynConfig, request: VerifyRequest): boolean {
  if (request.pr_number !== null || request.worktree === null || request.task_id === null) return false;
  let verify: VerifyConfig | null;
  try {
    verify = verifyConfig(config, request.project_id);
  } catch {
    // An invalid config: the drain's start check (stillWanted) makes the request wait with the reason.
    return false;
  }
  if (!verify || !lightCheckOf(verify, request)) return false;
  return (
    db
      .query("SELECT 1 FROM pool_leases l JOIN runs r ON r.id = l.run_id WHERE r.task_id = ?1 AND r.worktree_path = ?2 AND l.pool = ?3 AND l.released_at IS NULL LIMIT 1")
      .get(request.task_id, request.worktree, VERIFY_POOL) !== null
  );
}

/** Mark a queued request started on a running verification of its PR and head under the policy; it takes no slot. Call inside a transaction. */
function followRunning(db: Db, requestId: string, policy: string | null, now: number): boolean {
  const request = getRequest(db, requestId);
  if (request?.state !== "queued" || !policy) return false;
  const same = runningVerifications(db).find((r) => r.pr_url === request.pr_url && r.head_sha === request.head_sha && r.policy_id === policy);
  if (!same) return false;
  markStarted(db, request, same.id, now);
  return true;
}

/**
 * Start queued requests while their turn comes and a slot is free: the first
 * request in line either starts, is cancelled (its PR closed, its head moved),
 * follows a running verification of its PR and head under today's policy, or
 * waits on its own PR (GitHub lagging behind a push, a read that failed) and
 * steps aside for the ones behind it this pass; that wait, its reason and when
 * it began are recorded on the request (markWaiting), so the wait registry
 * gives it its own deadline, and cleared once the request may start. A full pool, a pending
 * restart, the host check or its Docker disk hold still hold the whole queue (FIFO). Returns how
 * many started.
 */
export async function drainVerifyQueue(deps: QueueDeps): Promise<number> {
  const { db } = deps;
  let started = 0;
  // A verification whose task ended, or no runner owns (its outcome write failed, say), ends as an error; its slot comes free for this pass.
  reapVerifications(deps);
  tx(db, () => clearDisprovedStaleReads(db, deps.now()));
  // Requests that must wait on their own PR (GitHub lagging, unreadable, a bad project config): the ones behind go first.
  const waiting = new Set<string>();
  for (;;) {
    const queued = queuedRequests(db).filter((r) => !waiting.has(r.id));
    // A light check in its run's own validation slot goes first, over the pool's cap (inOwnSlot).
    const own = queued.find((r) => inOwnSlot(db, deps.config(), r));
    const first = own ?? queued[0];
    if (!first) return started;
    const overCap = own !== undefined;
    if (tx(db, () => followRunning(db, first.id, requestPolicy(deps.config(), first), deps.now()))) continue;
    const caps = capacityConfig(deps.config()).pools;
    if (queueHold(db, caps, deps.now(), overCap)) return started;
    if (!admitsDocker(await deps.host())) return started;
    const wanted = await stillWanted(deps, first);
    if ("wait" in wanted) {
      deps.log(`verify ${first.id}: waits: ${wanted.wait}`);
      tx(db, () => markWaiting(db, first, wanted.own, deps.now()));
      waiting.add(first.id);
      continue;
    }
    if ("start" in wanted && first.wait_reason) tx(db, () => clearWaiting(db, first, deps.now()));
    if ("cancel" in wanted) {
      tx(db, () => cancelRequest(db, first, wanted.cancel, deps.now()));
      continue;
    }
    if (deps.stopped?.()) return started;
    let v: Verification | null;
    try {
      v = tx(db, () => {
        if (followRunning(db, first.id, verifyPolicyId(wanted.start), deps.now())) return null;
        const fresh = getRequest(db, first.id);
        if (fresh?.state !== "queued") return null;
        if (queueHold(db, caps, deps.now(), overCap)) return null;
        return admitRequest(db, fresh, wanted.start, caps, deps.root, wanted.projectPath, deps.now(), overCap);
      });
    } catch (error) {
      if (error instanceof OverCapacity) return started;
      throw error;
    }
    if (!v) {
      if (getRequest(db, first.id)?.state === "queued") return started;
      continue;
    }
    launchVerification(deps, v, planOf(first, wanted.start, wanted.base), deps.env);
    started++;
  }
}
