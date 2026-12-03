import { homedir } from "node:os";
import { join } from "node:path";
import type { Db } from "../db/db.ts";
import { getMeta, setMeta } from "../db/db.ts";
import { appendEvent, type EventSource } from "../db/events.ts";
import { finishedAtHead, interruptedByStop, runningVerifications, type Verification } from "./store.ts";

/**
 * The verify queue (migration 29, docs/notes/2026-10-22-daemon-run-verify-y3.md).
 * Every `flowryn verify` is a request: it starts at once when a validation slot
 * is free and nothing waits ahead of it, or waits here, FIFO within its rank
 * (a verification the last daemon was running when it stopped is requeued at
 * rank -1, ahead of the rest). The scheduler's pass starts queued requests
 * (src/verify/start.ts). Every write goes with its event, inside the caller's
 * transaction.
 */

export type RequestSource = "cli" | "auto" | "recovered";
export type RequestState = "queued" | "started" | "cancelled";

export interface VerifyRequest {
  id: string;
  project_id: string;
  /** The canonical PR URL, or local:<branch>. */
  pr_url: string;
  task_id: string | null;
  head_sha: string;
  /** The verify policy the request was made under; a start runs today's. */
  policy_id: string;
  /** The PR's number and head branch (fetched by them); null for local-only work. */
  pr_number: number | null;
  head_ref: string | null;
  /** Local-only work: the worktree whose HEAD is the head verified. */
  worktree: string | null;
  source: RequestSource;
  /** The PATH the steps run with (the caller's); null: the daemon's. */
  path: string | null;
  rank: number;
  state: RequestState;
  verification_id: string | null;
  /** The interrupted verification a recovered request runs again. */
  recovered_from: string | null;
  /** Why a request was cancelled. */
  detail: string | null;
  requested_at: number;
  ended_at: number | null;
  /** Why the drain made it wait on its own PR (migration 58); null while it does not. */
  wait_reason: OwnWaitReason | null;
  /** The id that reason names: the short head GitHub shows (stale_read), the forge error kind and status. */
  wait_ref: string | null;
  /** When it began waiting on its own: the clock of its own deadline. */
  wait_since: number | null;
}

/**
 * Why the drain makes a queued request wait on its own PR and lets the ones
 * behind it go first (src/verify/start.ts stillWanted). Fixed codes: the text
 * shown is built from them, never stored.
 */
export const OWN_WAIT_REASONS = ["config_invalid", "forge_outage", "stale_read", "pr_unreadable"] as const;
export type OwnWaitReason = (typeof OWN_WAIT_REASONS)[number];

export interface OwnWait {
  reason: OwnWaitReason;
  ref: string | null;
}

export interface NewRequest {
  project_id: string;
  pr_url: string;
  task_id: string | null;
  head_sha: string;
  policy_id: string;
  pr_number: number | null;
  head_ref: string | null;
  worktree: string | null;
  source: RequestSource;
  path: string | null;
  rank?: number;
  recovered_from?: string | null;
  now: number;
}

/** Recovered requests go ahead of everything queued (src/verify/runner.ts recoverVerifications). */
export const RECOVERED_RANK = -1;

const ORDER = "rank, requested_at, CAST(substr(id, 3) AS INTEGER)";

function eventSource(source: RequestSource): EventSource {
  return source === "cli" ? "cli" : "daemon";
}

export function getRequest(db: Db, id: string): VerifyRequest | null {
  return db.query("SELECT * FROM verify_queue WHERE id = ?1").get(id) as VerifyRequest | null;
}

/** The queued requests, in the order they start. */
export function queuedRequests(db: Db): VerifyRequest[] {
  return db.query(`SELECT * FROM verify_queue WHERE state = 'queued' ORDER BY ${ORDER}`).all() as VerifyRequest[];
}

/** A queued request for exactly this PR, head and policy, which a new one joins instead of queueing twice. */
export function findQueued(db: Db, prUrl: string, head: string, policy: string): VerifyRequest | null {
  return db.query(`SELECT * FROM verify_queue WHERE state = 'queued' AND pr_url = ?1 AND head_sha = ?2 AND policy_id = ?3 ORDER BY ${ORDER} LIMIT 1`).get(prUrl, head, policy) as VerifyRequest | null;
}

/** What a light check is of, and the event that says why it was queued. */
export interface LightCheckAsk {
  project_id: string;
  ref: string;
  task_id: string;
  run_id: string;
  head: string;
  policy: string;
  /** The worker's worktree (a ship's head before `deliver`), or null (a batch entry's delivered head, in the object store). */
  worktree: string | null;
  event: { source: EventSource; kind: string; payload: Record<string, unknown> };
}

/**
 * Queue a light check (light_verify) of `ref` at `head`, for the landing batch's line or `deliver`
 * (src/verify/pre-deliver.ts), with its event: the payload gets the request, head and policy. Call inside a transaction.
 */
export function queueLightCheck(db: Db, ask: LightCheckAsk, now: number): VerifyRequest {
  const request = insertRequest(db, { project_id: ask.project_id, pr_url: ask.ref, task_id: ask.task_id, head_sha: ask.head, policy_id: ask.policy, pr_number: null, head_ref: null, worktree: ask.worktree, source: "auto", path: autoVerifyPath(db, ask.project_id), now });
  appendEvent(db, { source: ask.event.source, kind: ask.event.kind, runId: ask.run_id, taskId: ask.task_id, payload: { ...ask.event.payload, request: request.id, head: ask.head, policy: ask.policy }, ts: now });
  return request;
}

/** Where a check of exactly this ref, head and policy stands. */
export type CheckAtHead = { queued: VerifyRequest } | { running: Verification } | { ended: Verification };

/**
 * The check of this ref, head and policy: queued, running, or the newest that ended. A verification
 * the daemon was stopped in the middle of is no ending (it is requeued). Null when there is none.
 */
export function checkAtHead(db: Db, ref: string, head: string, policy: string): CheckAtHead | null {
  const queued = findQueued(db, ref, head, policy);
  if (queued) return { queued };
  const running = runningVerifications(db).find((v) => v.pr_url === ref && v.head_sha === head && v.policy_id === policy);
  if (running) return { running };
  const ended = finishedAtHead(db, ref, head, policy);
  return ended && !interruptedByStop(ended) ? { ended } : null;
}

/** The request a verification was started from, not one that followed it later, if any (verifications from before migration 29 have none). */
export function requestOf(db: Db, verificationId: string): VerifyRequest | null {
  return db.query(`SELECT * FROM verify_queue WHERE verification_id = ?1 AND state = 'started' ORDER BY ended_at, ${ORDER} LIMIT 1`).get(verificationId) as VerifyRequest | null;
}

/** The request that runs an interrupted verification again, if one was made. */
export function requeuedFrom(db: Db, verificationId: string): VerifyRequest | null {
  return db.query("SELECT * FROM verify_queue WHERE recovered_from = ?1 LIMIT 1").get(verificationId) as VerifyRequest | null;
}

/** 1-based place in the queue, and the requests ahead of it; null once it is not queued. */
export function positionOf(db: Db, id: string): { position: number; of: number; ahead: string[] } | null {
  const queued = queuedRequests(db);
  const at = queued.findIndex((r) => r.id === id);
  if (at < 0) return null;
  return { position: at + 1, of: queued.length, ahead: queued.slice(0, at).map((r) => r.id) };
}

/** Insert a queued request with its `verify.queued` event. Call inside a transaction. */
export function insertRequest(db: Db, r: NewRequest): VerifyRequest {
  const next = Number(getMeta(db, "next_verify_request_no") ?? "1");
  setMeta(db, "next_verify_request_no", String(next + 1));
  const id = `vq${next}`;
  db.query(
    `INSERT INTO verify_queue (id, project_id, pr_url, task_id, head_sha, policy_id, pr_number, head_ref, worktree, source, path, rank, state, recovered_from, requested_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, 'queued', ?13, ?14)`,
  ).run(id, r.project_id, r.pr_url, r.task_id, r.head_sha, r.policy_id, r.pr_number, r.head_ref, r.worktree, r.source, r.path, r.rank ?? 0, r.recovered_from ?? null, r.now);
  appendEvent(db, {
    source: eventSource(r.source),
    kind: "verify.queued",
    taskId: r.task_id,
    payload: { request: id, project: r.project_id, pr: r.pr_url, head: r.head_sha, policy: r.policy_id, source: r.source, rank: r.rank ?? 0, recovered_from: r.recovered_from ?? null },
    ts: r.now,
  });
  return getRequest(db, id)!;
}

/**
 * One more verify of a verification's head under `policy`, made as its own request was (same
 * PR, branch, worktree and PATH; a leader's stays a leader's), or the request already queued for
 * that head and policy. Call inside a transaction.
 */
export function requeue(db: Db, v: { id: string; project_id: string; pr_url: string; task_id: string | null; head_sha: string }, policy: string, now: number): VerifyRequest {
  const from = requestOf(db, v.id);
  return (
    findQueued(db, v.pr_url, v.head_sha, policy) ??
    insertRequest(db, {
      project_id: v.project_id,
      pr_url: v.pr_url,
      task_id: v.task_id,
      head_sha: v.head_sha,
      policy_id: policy,
      pr_number: from?.pr_number ?? null,
      head_ref: from?.head_ref ?? null,
      worktree: from?.worktree ?? null,
      source: from?.source === "cli" ? "cli" : "auto",
      path: from?.path ?? null,
      now,
    })
  );
}

/** The request started as this verification. Call inside a transaction; false when it was no longer queued. */
export function markStarted(db: Db, request: VerifyRequest, verificationId: string, now: number): boolean {
  const changed = db.query("UPDATE verify_queue SET state = 'started', verification_id = ?2, ended_at = ?3 WHERE id = ?1 AND state = 'queued'").run(request.id, verificationId, now).changes;
  if (changed === 0) return false;
  appendEvent(db, { source: "daemon", kind: "verify.dequeued", taskId: request.task_id, payload: { request: request.id, verification: verificationId, waited_ms: now - request.requested_at }, ts: now });
  return true;
}

/** Move a queued request to another rank (a landing train's candidate that became the head of line). Call inside a transaction. */
export function rerankRequest(db: Db, request: VerifyRequest, rank: number, now: number): boolean {
  const changed = db.query("UPDATE verify_queue SET rank = ?2 WHERE id = ?1 AND state = 'queued' AND rank <> ?2").run(request.id, rank).changes;
  if (changed === 0) return false;
  appendEvent(db, { source: "daemon", kind: "verify.reranked", taskId: request.task_id, payload: { request: request.id, from: request.rank, to: rank }, ts: now });
  return true;
}

/** Cancel a queued request, saying why. Call inside a transaction; false when it was no longer queued. */
export function cancelRequest(db: Db, request: VerifyRequest, reason: string, now: number): boolean {
  const changed = db.query("UPDATE verify_queue SET state = 'cancelled', detail = ?2, ended_at = ?3 WHERE id = ?1 AND state = 'queued'").run(request.id, reason, now).changes;
  if (changed === 0) return false;
  appendEvent(db, { source: "daemon", kind: "verify.cancelled", taskId: request.task_id, payload: { request: request.id, pr: request.pr_url, head: request.head_sha, reason }, ts: now });
  return true;
}

/**
 * Record that a queued request waits on its own PR, with a `verify.waiting` event. Call inside a
 * transaction. Its clock starts the first time; a new reason keeps it (the request is still
 * waiting). The same reason again writes nothing and keeps its first ref, even when the reading
 * differs (`refused 403`, then `refused 500`). False when it was no longer queued or unchanged.
 */
export function markWaiting(db: Db, request: VerifyRequest, wait: OwnWait, now: number): boolean {
  const fresh = getRequest(db, request.id);
  if (fresh?.state !== "queued") return false;
  if (fresh.wait_reason === wait.reason) return false;
  const since = fresh.wait_since ?? now;
  db.query("UPDATE verify_queue SET wait_reason = ?2, wait_ref = ?3, wait_since = ?4 WHERE id = ?1").run(request.id, wait.reason, wait.ref, since);
  appendEvent(db, { source: "daemon", kind: "verify.waiting", taskId: request.task_id, payload: { request: request.id, reason: wait.reason, ref: wait.ref, since, was: fresh.wait_reason }, ts: now });
  return true;
}

/** The request no longer waits on its own PR (the drain may start it): clear its reason, with a `verify.wait_ended` event. Call inside a transaction; false when there was none. */
export function clearWaiting(db: Db, request: VerifyRequest, now: number): boolean {
  const fresh = getRequest(db, request.id);
  if (!fresh?.wait_reason) return false;
  db.query("UPDATE verify_queue SET wait_reason = NULL, wait_ref = NULL, wait_since = NULL WHERE id = ?1").run(request.id);
  appendEvent(db, { source: "daemon", kind: "verify.wait_ended", taskId: request.task_id, payload: { request: request.id, reason: fresh.wait_reason, ref: fresh.wait_ref, waited_ms: now - (fresh.wait_since ?? now) }, ts: now });
  return true;
}

/** What a daemon-made request for a carried head needs (src/lifecycle/delivery.ts carryDelivery). */
export interface CarriedVerify {
  project_id: string;
  pr_url: string;
  task_id: string;
  head_sha: string;
  /** Today's verify policy of the project. */
  policy_id: string;
  pr_number: number;
  head_ref: string;
  now: number;
}

/** The PATH a daemon-made verify runs its steps with: the project's latest `flowryn verify` caller's, else the daemon's plus ~/.bun/bin. */
export function autoVerifyPath(db: Db, projectId: string, env: NodeJS.ProcessEnv = process.env): string {
  const kept = getMeta(db, `verify_path:${projectId}`);
  if (kept) return kept;
  return [env.PATH, join(homedir(), ".bun", "bin")].filter((dir): dir is string => Boolean(dir)).join(":");
}

/** Remember a CLI verify's PATH for the project's daemon-made verifies. Call inside a transaction. */
export function rememberVerifyPath(db: Db, projectId: string, path: string): void {
  if (path.length > 0) setMeta(db, `verify_path:${projectId}`, path);
}

/**
 * Queue the verify a carried head still needs (docs/notes/2026-10-23-a-clean-merge-fm.md): none when one
 * is queued, running or passed at this head under this policy. The steps run with `autoVerifyPath`.
 * Call inside a transaction; the caller kicks the scheduler after the commit.
 */
export function queueCarriedVerify(db: Db, q: CarriedVerify): VerifyRequest | null {
  if (findQueued(db, q.pr_url, q.head_sha, q.policy_id)) return null;
  const covered = db
    .query("SELECT 1 FROM verifications WHERE pr_url = ?1 AND head_sha = ?2 AND policy_id = ?3 AND state IN ('running','passed') LIMIT 1")
    .get(q.pr_url, q.head_sha, q.policy_id);
  if (covered) return null;
  return insertRequest(db, {
    project_id: q.project_id,
    pr_url: q.pr_url,
    task_id: q.task_id,
    head_sha: q.head_sha,
    policy_id: q.policy_id,
    pr_number: q.pr_number,
    head_ref: q.head_ref,
    worktree: null,
    source: "auto",
    path: autoVerifyPath(db, q.project_id),
    now: q.now,
  });
}
