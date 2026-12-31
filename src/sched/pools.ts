import { resolveRunItems } from "../attention/items.ts";
import type { Db } from "../db/db.ts";
import { appendEvent } from "../db/events.ts";
import { RESEARCH_POOL, WORKER_POOL, WORKER_SLOT_POOLS } from "../config/workflows.ts";
import type { Liveness } from "../lifecycle/runs.ts";
import type { ProcIdentity } from "../runtime/proc.ts";

/** The pool the ship stage's no-mistakes pipeline runs under (src/config/workflows.ts). */
const VALIDATION_POOL = "validation";

/**
 * Capacity pool leases (design section 11): a slot is a pool_leases row tied
 * to a run and a stage, never a process, so a leak is impossible: a row is
 * released at stage end, at run end, or by the reconciler when the run dies.
 * Live leases never exceed a pool's cap (design section 14, capacity caps):
 * a grant re-counts inside its own immediate transaction and refuses rather
 * than overfill.
 */

export interface LeaseRow {
  id: number;
  pool: string;
  run_id: string;
  stage: string;
  granted_at: number;
  released_at: number | null;
  released_by: string | null;
}

export class OverCapacity extends Error {}

/** A grant refused by the project's own worker limit, `[projects.<id>] max_workers`, not by a shared pool. */
export class ProjectAtLimit extends OverCapacity {}

/**
 * Worker slots a light grant (a ship's last stage, GrantWeight) may take over `[capacity] worker`, so finished work
 * lands while builds fill the pool (src/lifecycle/stages.ts grantLimits). One: more sessions over the cap on a busy
 * host is what the cap and the host check exist to stop.
 */
export const SHIP_RESERVE = 1;

/** A project's worker limit as a grant applies it. */
export interface ProjectLimit {
  project: string;
  max: number;
}

/** Live leases per pool: runs' and jobs' alike, since both count against the same caps. */
export function liveCounts(db: Db): Record<string, number> {
  const rows = db
    .query(
      `SELECT pool, SUM(n) AS n FROM (
         SELECT pool, COUNT(*) AS n FROM pool_leases WHERE released_at IS NULL GROUP BY pool
         UNION ALL SELECT pool, COUNT(*) AS n FROM job_leases WHERE released_at IS NULL GROUP BY pool)
       GROUP BY pool`,
    )
    .all() as { pool: string; n: number }[];
  return Object.fromEntries(rows.map((r) => [r.pool, r.n]));
}

/** The runs' leases granted past the pool's cap, among its live leases oldest grant first; a job over the cap (grantJobLease) takes a place but is not listed. */
export function overCapRunLeases(db: Db, pool: string, cap: number): Pick<LeaseRow, "run_id" | "stage">[] {
  const rows = db
    .query(
      `SELECT run_id, stage FROM (
         SELECT run_id, stage, granted_at FROM pool_leases WHERE pool = ?1 AND released_at IS NULL
         UNION ALL SELECT NULL, NULL, granted_at FROM job_leases WHERE pool = ?1 AND released_at IS NULL)
       ORDER BY granted_at, run_id IS NOT NULL LIMIT -1 OFFSET ?2`,
    )
    .all(pool, cap) as { run_id: string | null; stage: string | null }[];
  return rows.filter((r): r is Pick<LeaseRow, "run_id" | "stage"> => r.run_id !== null);
}

export function runLeases(db: Db, runId: string): LeaseRow[] {
  return db.query("SELECT * FROM pool_leases WHERE run_id = ?1 AND released_at IS NULL ORDER BY id").all(runId) as LeaseRow[];
}

export function holdsLease(db: Db, runId: string, pool: string): boolean {
  return db.query("SELECT 1 FROM pool_leases WHERE run_id = ?1 AND pool = ?2 AND released_at IS NULL").get(runId, pool) !== null;
}

/** The worker slots' pools as an SQL list: constants, never input. */
const SLOT_POOLS_SQL = WORKER_SLOT_POOLS.map((pool) => `'${pool}'`).join(", ");

/** The pool of the run's live worker slot (a worker one wins, should it hold both), or null while it holds none. */
export function workerSlot(db: Db, runId: string): string | null {
  const row = db
    .query(`SELECT pool FROM pool_leases WHERE run_id = ?1 AND pool IN (${SLOT_POOLS_SQL}) AND released_at IS NULL ORDER BY pool = ?2 DESC, id LIMIT 1`)
    .get(runId, WORKER_POOL) as { pool: string } | null;
  return row?.pool ?? null;
}

/** Why a research slot is released when its run takes a worker slot. */
export const MOVED_TO_WORKER = "moved to a worker slot";

/** The project's runs that hold a live slot of the worker pool, oldest grant first; a research slot and a job (a verify) never count. */
export function projectWorkerHolders(db: Db, projectId: string): string[] {
  const rows = db
    .query(
      `SELECT r.task_id FROM pool_leases l JOIN runs r ON r.id = l.run_id JOIN task_policy tp ON tp.task_id = r.task_id
       WHERE l.pool = ?1 AND l.released_at IS NULL AND tp.project_id = ?2 ORDER BY l.granted_at, l.id`,
    )
    .all(WORKER_POOL, projectId) as { task_id: string }[];
  return rows.map((r) => r.task_id);
}

/** Whether a grant that takes a worker slot for one of the project's runs is over its limit now. */
export function projectAtLimit(db: Db, limit: ProjectLimit | null, wanted: readonly string[]): boolean {
  return limit !== null && wanted.includes(WORKER_POOL) && projectWorkerHolders(db, limit.project).length >= limit.max;
}

/** The pools among `wanted` that cannot take one more lease now. */
export function fullPools(db: Db, caps: Record<string, number>, wanted: readonly string[]): string[] {
  const counts = liveCounts(db);
  return wanted.filter((pool) => (counts[pool] ?? 0) >= (caps[pool] ?? 0));
}

/**
 * Take one slot of each pool for the run's stage. Call inside a transaction;
 * throws OverCapacity (and takes nothing) when any pool is full, and
 * ProjectAtLimit when a worker slot would put the run's project over its limit.
 * A worker slot granted to a run on a research slot replaces it: the research
 * slot is released here, in the same transaction.
 */
export function grantLeases(db: Db, runId: string, taskId: string, stage: string, pools: readonly string[], caps: Record<string, number>, now: number, limit: ProjectLimit | null = null): void {
  const wanted = pools.filter((pool) => !holdsLease(db, runId, pool));
  if (wanted.length === 0) return;
  const full = fullPools(db, caps, wanted);
  if (full.length > 0) throw new OverCapacity(`no free slot in ${full.join(", ")}`);
  if (projectAtLimit(db, limit, wanted)) throw new ProjectAtLimit(`project ${limit!.project} is at its worker limit (${limit!.max})`);
  for (const pool of wanted) {
    db.query("INSERT INTO pool_leases (pool, run_id, stage, granted_at) VALUES (?1, ?2, ?3, ?4)").run(pool, runId, stage, now);
  }
  appendEvent(db, { source: "daemon", kind: "pool.granted", runId, taskId, payload: { stage, pools: wanted }, ts: now });
  if (wanted.includes(WORKER_POOL)) releaseResearch(db, runId, taskId, MOVED_TO_WORKER, now);
}

function releaseResearch(db: Db, runId: string, taskId: string | null, reason: string, now: number): string[] {
  return releasePools(db, runId, taskId, runLeases(db, runId).filter((l) => l.pool === RESEARCH_POOL), reason, now);
}

/** Why a research slot is released while its run's next stage waits for a worker slot. */
export const FREED_FOR_WORKER = "waiting for a worker slot";

/**
 * A run on a research slot whose stage waits for a worker slot gives the research slot back, so research starts
 * meanwhile (docs/notes/2026-12-11-research-scouts-take-we.md): only once its worker is idle with nothing on its way to
 * it (NOTHING_UNDER_WAY), so no worker is stopped mid-turn. The run then waits on no slot with `launch` pending: the
 * grant that brings its worker slot relaunches the idle worker in its own session (or starts a fresh one), and until
 * then the reconciler leaves it to that grant. Call inside a transaction. Whether the research slot was released.
 */
export function freeResearchWhileWaiting(db: Db, runId: string, launch: "relaunch" | "stage", now: number): boolean {
  const run = db
    .query(`SELECT r.task_id, r.stage, r.pending_launch FROM runs r WHERE r.id = ?1 AND r.state NOT IN ('cleaned','failed','cancelled') AND r.stage_state = 'waiting' AND r.liveness = 'idle' AND ${NOTHING_UNDER_WAY}`)
    .get(runId) as { task_id: string; stage: string; pending_launch: string | null } | null;
  if (!run || workerSlot(db, runId) !== RESEARCH_POOL) return false;
  releaseResearch(db, runId, run.task_id, FREED_FOR_WORKER, now);
  const pending = run.pending_launch ?? launch;
  db.query("UPDATE runs SET pending_launch = ?2, updated_at = ?3 WHERE id = ?1").run(runId, pending, now);
  appendEvent(db, { source: "daemon", kind: "run.research_freed", runId, taskId: run.task_id, payload: { stage: run.stage, launch: pending }, ts: now });
  return true;
}

/**
 * Release a run's live leases: its stage pools (keepWorker keeps its worker slot, a worker or a research one) or every one.
 * A released validation slot resolves the run's validation_stuck item: the
 * delivery, a failure, a cancel or a dead worker ends that episode.
 * Call inside a transaction. Returns the pools released.
 */
export function releaseLeases(db: Db, runId: string, taskId: string | null, opts: { keepWorker: boolean }, reason: string, now: number): string[] {
  return releasePools(db, runId, taskId, runLeases(db, runId).filter((l) => !(opts.keepWorker && WORKER_SLOT_POOLS.includes(l.pool))), reason, now);
}

function releasePools(db: Db, runId: string, taskId: string | null, live: LeaseRow[], reason: string, now: number): string[] {
  if (live.length === 0) return [];
  for (const lease of live) db.query("UPDATE pool_leases SET released_at = ?2, released_by = ?3 WHERE id = ?1").run(lease.id, now, reason);
  const pools = live.map((l) => l.pool);
  appendEvent(db, { source: "daemon", kind: "pool.released", runId, taskId, payload: { pools, reason }, ts: now });
  if (pools.includes(VALIDATION_POOL)) resolveRunItems(db, runId, ["validation_stuck"], `slot released: ${reason}`, now);
  return pools;
}

/**
 * Release reasons of a worker slot freed while its worker still lives, because it only waits on a human or
 * another system (docs/notes/2026-11-22-phase-free-the-rn.md): the scheduler retires that worker once idle.
 * - At a ship's delivery, on any landing mode: a send-back relaunches the worker's stored session, or starts a fresh one, through a grant (src/lifecycle/send-back.ts).
 * - At landing (a merge, or a scout's report), even when cleanup is refused later.
 * - While the leader holds the run: `flowryn release` resumes it through a grant.
 */
export const FREED_AT_DELIVERY = "delivered to the landing line";
export const FREED_AT_LANDING = "run.landed";
export const FREED_WHILE_HELD = "held by the leader";
const FREED_WHILE_WAITING = [FREED_AT_DELIVERY, FREED_AT_LANDING, FREED_WHILE_HELD] as const;

/** Why the run's latest worker slot (a worker or a research one) was released, or null while it is live (or the run never had one). */
function latestWorkerRelease(db: Db, runId: string): string | null {
  const row = db.query(`SELECT released_by FROM pool_leases WHERE run_id = ?1 AND pool IN (${SLOT_POOLS_SQL}) ORDER BY id DESC LIMIT 1`).get(runId) as { released_by: string | null } | null;
  return row?.released_by ?? null;
}

/** Whether the run's latest worker slot was freed at its delivery (a live slot, or one released otherwise, is not). */
export function workerFreedAtDelivery(db: Db, runId: string): boolean {
  return latestWorkerRelease(db, runId) === FREED_AT_DELIVERY;
}

/** Whether the run's research slot was freed while its next stage waits for a worker slot: its worker still lives, on no slot. */
export function workerFreedForSlot(db: Db, runId: string): boolean {
  return latestWorkerRelease(db, runId) === FREED_FOR_WORKER;
}

/** Whether the run's latest worker slot was freed while the leader held it: its worker is retired, not dead of a fault. */
export function workerFreedWhileHeld(db: Db, runId: string): boolean {
  return latestWorkerRelease(db, runId) === FREED_WHILE_HELD;
}

/** No operation open or escalated. */
const NO_OPERATION = `NOT EXISTS (SELECT 1 FROM operations o WHERE o.run_id = r.id AND o.phase IN ('requested','effect_issued','escalated'))`;

/** No operation open or escalated, and no steer the worker has not acknowledged. */
const NOTHING_UNDER_WAY = `${NO_OPERATION}
  AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.run_id = r.id AND m.acked_at IS NULL)`;

/** No launch pending, and nothing under way. */
const SETTLED_WORKER = `r.pending_launch IS NULL AND ${NOTHING_UNDER_WAY}`;

/**
 * Held runs whose worker the reconciler judges idle and that still hold a worker slot: the slot goes back,
 * with the stage's pools, as a dead worker's do, and the stage waits for `flowryn release` and a grant. A run held with
 * a `relaunch` or `stage` launch pending (a send-back at the cost cap) keeps that launch and its stage note.
 * Call inside a transaction. Returns the freed runs.
 */
export function freeHeldWorkers(db: Db, now: number): string[] {
  const rows = db
    .query(
      `SELECT r.id, r.task_id FROM runs r
       WHERE r.held_at IS NOT NULL AND r.state NOT IN ('cleaned','failed','cancelled') AND r.proc_pid IS NOT NULL AND r.liveness = 'idle'
         AND COALESCE(r.pending_launch, 'relaunch') IN ('relaunch','stage') AND ${NOTHING_UNDER_WAY}
         AND EXISTS (SELECT 1 FROM pool_leases l WHERE l.run_id = r.id AND l.pool IN (${SLOT_POOLS_SQL}) AND l.released_at IS NULL)
       ORDER BY r.id`,
    )
    .all() as { id: string; task_id: string }[];
  for (const run of rows) {
    releaseLeases(db, run.id, run.task_id, { keepWorker: false }, FREED_WHILE_HELD, now);
    db.query("UPDATE runs SET stage_state = 'waiting', waiting_since = NULL, stage_note = CASE WHEN pending_launch IS NULL THEN NULL ELSE stage_note END WHERE id = ?1 AND stage_state = 'active'").run(run.id);
  }
  return rows.map((r) => r.id);
}

/**
 * Live, idle workers that run on no slot: the run's latest worker slot was freed while it waits (FREED_WHILE_WAITING),
 * and the worker is settled (SETTLED_WORKER).
 */
export function workersToRetire(db: Db, runId: string | null = null): { id: string; task_id: string; proc_pid: number; reason: string }[] {
  const reasons = FREED_WHILE_WAITING.map((_, i) => `?${i + 2}`).join(", ");
  return db
    .query(
      `SELECT id, task_id, proc_pid, reason FROM (
         SELECT r.id, r.task_id, r.proc_pid, (SELECT l.released_by FROM pool_leases l WHERE l.run_id = r.id AND l.pool IN (${SLOT_POOLS_SQL}) ORDER BY l.id DESC LIMIT 1) AS reason FROM runs r
         WHERE (?1 IS NULL OR r.id = ?1) AND r.state NOT IN ('cleaned','failed','cancelled') AND r.proc_pid IS NOT NULL AND r.liveness = 'idle' AND ${SETTLED_WORKER})
       WHERE reason IN (${reasons}) ORDER BY id`,
    )
    .all(runId, ...FREED_WHILE_WAITING) as { id: string; task_id: string; proc_pid: number; reason: string }[];
}

/** The reason a parked run's worker was exited (run.worker_retired): it waits for a grant on no slot. */
export const PARKED_FOR_GRANT = "parked for a grant";

/** The run's worker is gone: read dead, or retired (workersToRetire) and not yet read so by the reconciler. */
const WORKER_GONE = `(r.liveness = 'dead' OR (r.liveness = 'idle' AND
  (SELECT e.kind FROM events e WHERE e.run_id = r.id AND e.kind IN ('run.launched','run.worker_retired') ORDER BY e.seq DESC LIMIT 1) IS 'run.worker_retired'))`;

export interface ParkCandidate {
  id: string;
  task_id: string;
  proc_pid: number;
  liveness: Liveness;
  /** 1 when the worker is already gone (WORKER_GONE): only its terminal is left to give up. */
  gone: 0 | 1;
  reason: string;
}

/** Slot release reasons after which a run waits on no slot while its worker may still live. */
const WAITS_ON_NO_SLOT = [FREED_FOR_WORKER, ...FREED_WHILE_WAITING] as const;

/** SQL for one column of the run's latest worker slot lease. */
const latestSlotLease = (column: "released_by" | "released_at") =>
  `(SELECT l.${column} FROM pool_leases l WHERE l.run_id = r.id AND l.pool IN (${SLOT_POOLS_SQL}) ORDER BY l.id DESC LIMIT 1)`;

/**
 * Runs waiting for a grant on no slot whose worker is to be parked (docs/notes/2026-12-28-a-run-waiting-3s.md): the
 * run's latest worker slot was released while it waits (WAITS_ON_NO_SLOT), the grant will replace the worker anyway (a
 * `relaunch` or `stage` launch is pending; a held run's comes after its release), no operation is open, and it has waited and
 * been idle at least `graceMs`. Its worker is either gone (WORKER_GONE), or idle with its turn ended (no lease), every
 * steer acknowledged and no decision of the run open. The scheduler exits these workers and closes their terminals
 * (liveness parked); the grant resumes their session. A live worker's running background job is checked by the caller
 * (it reads the transcript).
 */
export function workersToPark(db: Db, now: number, graceMs: number, runId: string | null = null): ParkCandidate[] {
  const reasons = WAITS_ON_NO_SLOT.map((_, i) => `?${i + 4}`).join(", ");
  return db
    .query(
      `SELECT id, task_id, proc_pid, liveness, gone, reason FROM (
         SELECT r.id, r.task_id, r.proc_pid, r.liveness, ${WORKER_GONE} AS gone, r.waiting_since, r.idle_since, ${latestSlotLease("released_by")} AS reason, ${latestSlotLease("released_at")} AS released_at FROM runs r
         WHERE (?1 IS NULL OR r.id = ?1) AND r.state NOT IN ('cleaned','failed','cancelled')
           AND r.pending_launch IN ('relaunch','stage') AND r.proc_pid IS NOT NULL AND ${NO_OPERATION}
           AND (${WORKER_GONE} OR (r.liveness = 'idle' AND (r.busy_until IS NULL OR r.busy_until <= ?2) AND ${NOTHING_UNDER_WAY}
             AND NOT EXISTS (SELECT 1 FROM decisions d WHERE d.run_id = r.id AND d.state = 'open'))))
       WHERE released_at IS NOT NULL AND reason IN (${reasons})
         AND MAX(released_at, COALESCE(waiting_since, 0), COALESCE(idle_since, 0)) <= ?2 - ?3
       ORDER BY id`,
    )
    .all(runId, now, graceMs, ...WAITS_ON_NO_SLOT) as ParkCandidate[];
}

/**
 * Job leases (docs/notes/2026-10-12-next-steps-md-64.md): heavy work that is
 * not a run, a `flowryn verify`, holds a slot of a pool in job_leases. It is
 * counted by liveCounts with the runs' leases, so the scheduler and a job
 * never overfill a pool between them: each re-counts inside its own immediate
 * transaction. A job lease is released once, after the job's processes and
 * its worktree are gone.
 */

export type JobKind = "verify" | "panel";

export interface JobRef {
  kind: JobKind;
  id: string;
  taskId: string | null;
}

export interface JobLeaseRow {
  id: number;
  pool: string;
  kind: JobKind;
  job_id: string;
  task_id: string | null;
  granted_at: number;
  released_at: number | null;
  released_by: string | null;
  proc_pid: number | null;
  proc_start: number | null;
  proc_exe: string | null;
}

export function liveJobLeases(db: Db, kind?: JobKind): JobLeaseRow[] {
  return (kind
    ? db.query("SELECT * FROM job_leases WHERE released_at IS NULL AND kind = ?1 ORDER BY id").all(kind)
    : db.query("SELECT * FROM job_leases WHERE released_at IS NULL ORDER BY id").all()) as JobLeaseRow[];
}

/** Who holds the pool's live slots, for a refusal: "t3 (ship), v2 (verify)". */
export function poolHolders(db: Db, pool: string): string {
  const runs = db.query("SELECT r.task_id, l.stage FROM pool_leases l JOIN runs r ON r.id = l.run_id WHERE l.pool = ?1 AND l.released_at IS NULL ORDER BY l.granted_at, l.id").all(pool) as { task_id: string; stage: string }[];
  const jobs = db.query("SELECT kind, job_id FROM job_leases WHERE pool = ?1 AND released_at IS NULL ORDER BY granted_at, id").all(pool) as { kind: string; job_id: string }[];
  return [...runs.map((r) => `${r.task_id} (${r.stage})`), ...jobs.map((j) => `${j.job_id} (${j.kind})`)].join(", ");
}

/**
 * Take one slot of `pool` for the job. Call inside a transaction; throws OverCapacity (and takes nothing) when the pool is full,
 * unless `overCap`: a review panel's first lens borrowing the idle worker slot its waiting run holds (src/panel/runner.ts).
 */
export function grantJobLease(db: Db, job: JobRef, pool: string, caps: Record<string, number>, now: number, overCap = false): void {
  if (!overCap && fullPools(db, caps, [pool]).length > 0) throw new OverCapacity(`no free slot in ${pool}`);
  db.query("INSERT INTO job_leases (pool, kind, job_id, task_id, granted_at) VALUES (?1, ?2, ?3, ?4, ?5)").run(pool, job.kind, job.id, job.taskId, now);
  appendEvent(db, { source: "daemon", kind: "pool.granted", taskId: job.taskId, payload: { job: job.id, kind: job.kind, pools: [pool] }, ts: now });
}

/**
 * Record a step process of the job (its process group leader) on its live leases: one row per
 * process, as a parallel group runs several at once. Call inside a transaction; whether a live lease took it.
 */
export function recordJobProcess(db: Db, job: JobRef, proc: ProcIdentity, now: number): boolean {
  const leases = db.query("SELECT id FROM job_leases WHERE kind = ?1 AND job_id = ?2 AND released_at IS NULL").all(job.kind, job.id) as { id: number }[];
  if (leases.length === 0) return false;
  for (const lease of leases) {
    db.query("INSERT INTO job_procs (lease_id, proc_pid, proc_start, proc_exe, recorded_at) VALUES (?1, ?2, ?3, ?4, ?5)").run(lease.id, proc.pid, proc.start, proc.exe, now);
  }
  appendEvent(db, { source: "daemon", kind: "pool.job_process", taskId: job.taskId, payload: { job: job.id, kind: job.kind, pid: proc.pid }, ts: now });
  return true;
}

/** Every step process recorded on the lease, oldest first: its job_procs rows, and the one a lease from before migration 32 holds. */
export function leaseProcesses(db: Db, lease: JobLeaseRow): ProcIdentity[] {
  const rows = db.query("SELECT proc_pid, proc_start, proc_exe FROM job_procs WHERE lease_id = ?1 ORDER BY id").all(lease.id) as { proc_pid: number; proc_start: number; proc_exe: string }[];
  const procs = rows.map((r) => ({ pid: r.proc_pid, start: r.proc_start, exe: r.proc_exe }));
  if (lease.proc_pid !== null && lease.proc_start !== null && lease.proc_exe !== null) procs.unshift({ pid: lease.proc_pid, start: lease.proc_start, exe: lease.proc_exe });
  return procs;
}

/** Release the job's live leases, once: a second call finds none and records nothing. Call inside a transaction. Returns the pools released. */
export function releaseJobLeases(db: Db, job: JobRef, reason: string, now: number): string[] {
  const live = db.query("SELECT * FROM job_leases WHERE kind = ?1 AND job_id = ?2 AND released_at IS NULL ORDER BY id").all(job.kind, job.id) as JobLeaseRow[];
  if (live.length === 0) return [];
  for (const lease of live) db.query("UPDATE job_leases SET released_at = ?2, released_by = ?3 WHERE id = ?1 AND released_at IS NULL").run(lease.id, now, reason);
  const pools = live.map((l) => l.pool);
  appendEvent(db, { source: "daemon", kind: "pool.released", taskId: job.taskId, payload: { job: job.id, kind: job.kind, pools, reason }, ts: now });
  return pools;
}
