import { randomUUID } from "node:crypto";
import { FlowrynError } from "../api/errors.ts";
import { findOpenItem, findOpenRunItem, openItem, resolveItems, resolveRunItems } from "../attention/items.ts";
import { parkedWorkDue, resumableParks, syncParkedWork } from "../attention/parked-work.ts";
import { existsSync } from "node:fs";
import { accountsConfig, capacityAccount, resolveAccount, runAccount, type Account } from "../config/accounts.ts";
import { resolveTool, type FlowrynConfig } from "../config/config.ts";
import { capacityConfig, currentWorkflow, isVerifier, readsDesign, RESEARCH_POOL, schedTiming, workflowFor, WORKER_POOL, type HostCheckConfig, type WorkflowDef } from "../config/workflows.ts";
import { checkPins, modelFits, resolveModelChoice } from "../config/model-choice.ts";
import { tx, type Db } from "../db/db.ts";
import { getMeta, setMeta } from "../db/db.ts";
import { appendEvent } from "../db/events.ts";
import { HARNESS_IDS, type HarnessId } from "../harness/types.ts";
import { readSnapshot } from "../journal/snapshot.ts";
import { checkStart, createRun, signInOf, storedBase, type StartDeps } from "../lifecycle/dispatch.ts";
import { reviveReview, revivalBlocked, revivalsDue } from "../lifecycle/review-revival.ts";
import { activeAutoAttempt, autoChecksOn, gateHarness, unverifiedVersion, type HarnessCheck } from "../lifecycle/harness-gate.ts";
import type { LaunchMode } from "../lifecycle/launcher.ts";
import { gitDeferrals, gitRetryAt } from "../lifecycle/launch-retry.ts";
import { shownPhase, type PhaseRow } from "../lifecycle/plans.ts";
import { phaseReadiness } from "../lifecycle/stacks.ts";
import { getProject, type ProjectRow } from "../lifecycle/projects.ts";
import { getRunWithPolicy, isTerminal, setLiveness, taskTitle, type RunWithPolicy } from "../lifecycle/runs.ts";
import { runningBackgroundJobs } from "../lifecycle/background-jobs.ts";
import { isHeld } from "../lifecycle/hold.ts";
import { decideRiskyVerifier, undecidedRound } from "../lifecycle/risky-verifier.ts";
import { resumableSession } from "../lifecycle/send-back.ts";
import { activateStage, grantLimits, neededPools, positionOf, projectLimit, slotPool, type StagePos } from "../lifecycle/stages.ts";
import { explainHumanWaits } from "../attention/human-waits.ts";
import { queuedRequests } from "../verify/queue.ts";
import { waitDeadlines } from "../reconcile/wait-deadlines.ts";
import { GoCacheTrimmer, type GoCacheTrimResult } from "./go-cache.ts";
import { checkHost, dockerHoldFor, HOST_DISK_ITEM, HOST_DISK_RELEASE_GB, verdictFor, type HostHold, type HostReadingAt, type HostVerdict } from "./host.ts";
import { freeHeldWorkers, freeResearchWhileWaiting, fullPools, liveCounts, OverCapacity, PARKED_FOR_GRANT, projectAtLimit, ProjectAtLimit, workerFreedForSlot, workerSlot, workersToPark, workersToRetire } from "./pools.ts";
import { forgetQuota, heldQuotaAccounts, probeQuota, quotaTarget, quotaHolds, quotaLine, quotaState, quotaStates, recordQuota, type QuotaReading } from "./quota.ts";
import { claimProbe, clearUsageLimit, pausedAccounts, usageGate, usagePauses } from "./usage.ts";
import { moveLegacyCapacity } from "./legacy.ts";
import { forgetSignedOut, noteSignedIn, noteSignedOut, signedOutAccounts } from "./signed-out.ts";
import { loginCommand } from "../harness/sign-in.ts";
import { closeExplanations, explain, sweepExplanations } from "../attention/explanations.ts";
import { MAIN_FIX_EVENT } from "../leader/corrections.ts";
import { ensureLaunchOperation, getOperation, heldByEscalation, openOperation } from "../lifecycle/operations.ts";
import { dockerDiskRefusal, harnessRefusalOf, hostRefusal, launchRetryRefusal, operationModeRefusal, panelRefusal, poolsRefusal, projectLimitRefusal, quotaRefusal, signedOutRefusal, usageRefusal, workerTurnRefusal, type Refusal } from "./wait-reasons.ts";
import { createRound, isReading, latestRound, roundLenses } from "../panel/store.ts";
import type { ChangedFiles } from "../verify/changed.ts";

/**
 * The scheduler (design sections 4 and 11): it grants stage starts against the
 * capacity pools and the host check, and starts the phases of approved plans
 * whose blockers have landed. It never holds a worker in a blocking call: a
 * run waiting for a grant is a row, and its worker hears of the grant as a
 * steer (or, not yet launched, is launched by it).
 *
 * Grant order: a run whose task fixes main (filed with `dispatch --fixes-main`,
 * or linked as an open shared failure's fix; mainFixTasks) goes first, oldest
 * first, since its wait holds main and every PR held on it. Next, a run waiting
 * past the wait registry's capacity deadline (`[waits] capacity_min`,
 * src/reconcile/wait-deadlines.ts), oldest first, so newer short work cannot
 * starve a long workflow's early stage.
 * The rest drain before they fill: stages closer to shipping first (fewest
 * stages left), then project priority, then age. A scout's research stage
 * comes after them all, however long it has waited, so a queue of scouts never
 * starves a ship's design stage of research slots; among scouts, those past the
 * deadline go first, oldest first, and the rest drain before they fill. A run that cannot be granted
 * is skipped, so a run that needs a free pool is never held up by one that
 * waits for a full pool. The host check runs before any grant that takes a
 * new slot; while it fails, nothing new is granted and running work carries on.
 * The exception is a light grant, a ship's last stage (src/lifecycle/stages.ts grantLimits): it waits only on
 * memory and a failed reading, and may take one worker slot over the cap (SHIP_RESERVE), so finished work lands.
 */

export interface SchedulerDeps {
  db: Db;
  config(): FlowrynConfig;
  now(): number;
  log(message: string): void;
  /** Start or resume a worker in the background (the launcher), for the named requested operation. */
  launch(runId: string, mode: LaunchMode, operation?: string): void;
  isLaunching(runId: string): boolean;
  /** Stop the run's worker process by its recorded identity (a fresh stage worker, a relaunch); whether it is gone. */
  exitWorker(runId: string): Promise<{ ok: boolean; detail?: string }>;
  /** Close the run's workspace on the host it was recorded on (a parked worker's terminal); one already gone is not an error. */
  closeWorkspace(runId: string): Promise<void>;
  /** A steer is waiting for this run's worker. */
  notify(runId: string): void;
  startDeps: StartDeps;
  kickJournal(): void;
  /** `previous` is the last verdict: the memory free level and VM CPU pressure release past the level they hold at. */
  host?(cfg: HostCheckConfig, previous: HostVerdict | null, options: { dataDir: string }): Promise<HostVerdict>;
  /** One quota-axi reading for an account (tests); by default the configured quota-axi runs for its login. */
  quota?(account: Account): Promise<QuotaReading>;
  /** Start queued verifies while slots are free (src/verify/start.ts): first in each grant, since a verify is the step closest to shipping. */
  drainVerifies?(stopped: () => boolean): Promise<number>;
  /** Start queued asks while their slots are free (src/ask/runner.ts): they hold no pool lease, so they never wait on a stage. */
  drainAsks?(stopped: () => boolean): Promise<number>;
  /** Start review panel lenses while worker slots are free, and settle finished rounds (src/panel/runner.ts). */
  drainPanels?(stopped: () => boolean): Promise<number>;
  /** The files a run's worktree changed since it left its base, for a risky verifier stage (src/lifecycle/risky-verifier.ts); absent, its verifier always runs. */
  changedFiles?(run: RunWithPolicy): Promise<ChangedFiles>;
  /** Trim the Go build cache's files unused for a day (src/sched/go-cache.ts), started on a low Mac disk; absent, nothing is trimmed. */
  trimGoCache?(signal: AbortSignal): Promise<GoCacheTrimResult>;
}

/** A Queued phase autoDispatch may start; `kind` is its task policy's (a corrections scout's phase is a scout). */
type StartablePhase = PhaseRow & { kind: "ship" | "scout"; plan_title: string; project_id: string; source_task: string | null; phases: number };

interface Candidate {
  run: RunWithPolicy;
  pos: StagePos;
  needs: string[];
  remaining: number;
  priority: number;
  since: number;
  startedAt: number;
  /** Its task fixes main (src/sched/scheduler.ts mainFixTasks). */
  fixesMain: boolean;
  /** A scout's stage on a research slot (slotPool), ranked after a ship's research stage. */
  researchScout: boolean;
}

/** What grant order ranks a waiting run by. */
export type GrantRank = Pick<Candidate, "remaining" | "priority" | "since" | "startedAt" | "fixesMain" | "researchScout">;

/**
 * The tasks that fix main, read once per grant pass: each ship the leader filed with
 * `dispatch --fixes-main` (its `main.fix_filed` event), and each linked as an open shared
 * failure's fix (`flowryn shared-failure link`), whose wait holds every PR held on that failure.
 * Only the leader's dispatch and the shared-failure link write either, never a worker.
 */
export function mainFixTasks(db: Db): Set<string> {
  const rows = db
    .query(
      `SELECT task_id FROM events WHERE kind = ?1 AND task_id IS NOT NULL
       UNION SELECT fix_task FROM shared_failures WHERE state = 'open' AND fix_task IS NOT NULL`,
    )
    .all(MAIN_FIX_EVENT) as { task_id: string }[];
  return new Set(rows.map((r) => r.task_id));
}

/** A waiting run as grant order ranks it; `mainFixes` is this pass's mainFixTasks. */
export function grantCandidate(db: Db, run: RunWithPolicy & { priority: number }, now: number, mainFixes: ReadonlySet<string>): Candidate {
  const pos = positionOf(db, run, run.kind);
  return {
    run,
    pos,
    needs: neededPools(db, run, pos),
    remaining: pos.def.stages.length - 1 - pos.index,
    priority: run.priority,
    since: run.waiting_since ?? now,
    startedAt: run.started_at,
    fixesMain: mainFixes.has(run.task_id),
    researchScout: run.kind === "scout" && slotPool(run, pos) === RESEARCH_POOL,
  };
}

/**
 * Grant order (see the class doc): a run whose task fixes main first, then a run waiting
 * past the wait registry's capacity deadline, each oldest first; the rest drain before
 * they fill. Scouts' research stages come after every other, in the same two groups:
 * overdue, then the rest. The scheduler grants in this order and `flowryn capacity` lists in it.
 */
export function grantOrder(config: FlowrynConfig, now: number): (a: GrantRank, b: GrantRank) => number {
  const overdueSince = now - waitDeadlines(config).capacity;
  const tier = (r: GrantRank) => {
    if (r.fixesMain) return 0;
    const overdue = r.since <= overdueSince;
    if (r.researchScout) return overdue ? 3 : 4;
    return overdue ? 1 : 2;
  };
  return (a, b) => {
    const aTier = tier(a);
    const drains = aTier === 2 || aTier === 4;
    return (
      aTier - tier(b) ||
      (drains ? a.remaining - b.remaining || a.priority - b.priority : 0) ||
      a.since - b.since ||
      a.startedAt - b.startedAt
    );
  };
}

export interface HostState {
  ok: boolean;
  reason: string;
  since: number;
  free_mem_gb: number | null;
  load_per_core: number | null;
  /** What held; absent in a state recorded before pressure was read. */
  holds?: HostHold[];
  /** Each hold's problem, so a light grant's wait names only the holds it waits on; absent in a state recorded before light grants. */
  problems?: Partial<Record<HostHold, string>>;
  /** Why Docker work waits on the Docker VM's disk (src/sched/host.ts docker_hold); absent or null when it may start. */
  docker_hold?: string | null;
}

const HOST_KEY = "sched_host";

/** Consecutive refused exits of a fresh stage's old worker before one P1 asks you to look. */
export const EXIT_REFUSALS_FOR_ITEM = 3;
/** The longest a refused fresh-stage replacement waits before its next exit attempt. */
export const EXIT_BACKOFF_MAX_MS = 5 * 60_000;

export function hostState(db: Db): HostState | null {
  const raw = getMeta(db, HOST_KEY);
  return raw ? (JSON.parse(raw) as HostState) : null;
}


/**
 * Open the leader's one item when the Mac disk hold starts (it was not among `heldBefore`), and resolve it when
 * the hold ends. Called only when the recorded holds change, so a hold that lasts opens nothing more. Call inside
 * the transaction of the host event at `eventSeq`.
 */
function noteDiskHold(db: Db, heldBefore: readonly HostHold[], state: HostState, eventSeq: number, now: number): void {
  const heldNow = state.holds?.includes("disk") ?? false;
  if (heldNow && !heldBefore.includes("disk") && !findOpenItem(db, HOST_DISK_ITEM, null)) {
    const problem = state.problems?.disk ?? "Mac disk low";
    openItem(db, { kind: HOST_DISK_ITEM, eventSeq, line: `${problem}: heavy starts wait until it is over ${HOST_DISK_RELEASE_GB} GB free; flowryn capacity`, now });
  }
  if (!heldNow) resolveItems(db, HOST_DISK_ITEM, null, "the Mac disk has room again", now);
}

export class Scheduler {
  private readonly deps: SchedulerDeps;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private waitsTimer: ReturnType<typeof setTimeout> | null = null;
  private steady: ReturnType<typeof setInterval> | null = null;
  /** Passes and single-run grants run one at a time, in order. */
  private chain: Promise<unknown> = Promise.resolve();
  /** A pass requested but not started yet: callers meanwhile share it. */
  private queued: Promise<void> | null = null;
  private stopped = false;
  private hostCache: { at: number; verdict: HostVerdict } | null = null;
  /** The host readings that last failed, logged once per change. */
  private hostNotes = "";
  /** The last quota-axi reading per account. */
  private readonly quotaCache = new Map<string, { at: number; reading: QuotaReading }>();
  private readonly relaunching = new Set<string>();
  /**
   * Refused fresh-stage exits per run since its last verified exit, and when the
   * next attempt may run: one pass after the first refusal, doubling up to
   * EXIT_BACKOFF_MAX_MS. In memory: a restart starts the count again.
   */
  private readonly exitRefusals = new Map<string, { attempts: number; nextAt: number }>();
  /** Trims the Go build cache on a low Mac disk; null when no trim is wired (tests). */
  private readonly goCache: GoCacheTrimmer | null;

  constructor(deps: SchedulerDeps) {
    this.deps = deps;
    const run = deps.trimGoCache;
    this.goCache = run ? new GoCacheTrimmer({ db: deps.db, now: deps.now, log: deps.log, run, done: () => this.kick() }) : null;
  }

  start(): void {
    const { db, now } = this.deps;
    try {
      const moved = tx(db, () => moveLegacyCapacity(db, this.deps.config(), now()));
      if (moved) this.deps.log(`sched: the Claude quota and usage pause moved to account ${moved}`);
    } catch (error) {
      this.deps.log(`sched: moving the Claude capacity state failed: ${(error as Error).message}`);
    }
    this.steady = setInterval(() => this.kick(), schedTiming(this.deps.config()).pass_ms);
    this.kick();
  }

  /** No new pass after this; resolves when the pass or grant under way, if any, has ended (the daemon closes the database after). */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    if (this.waitsTimer) clearTimeout(this.waitsTimer);
    if (this.steady) clearInterval(this.steady);
    this.timer = null;
    this.waitsTimer = null;
    this.steady = null;
    await Promise.all([this.chain, this.goCache?.stop()]);
  }

  /** Look again soon; calls within the debounce window coalesce. */
  kick(): void {
    if (this.stopped || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.passNow();
    }, 25);
  }

  /**
   * Record the waits on you or the leader soon (debounced), without a whole
   * pass: a mutation that opens or answers a question or closes a review is
   * explained in moments, not at the next steady pass.
   */
  kickWaits(): void {
    if (this.stopped || this.waitsTimer) return;
    this.waitsTimer = setTimeout(() => {
      this.waitsTimer = null;
      if (!this.stopped) void this.exclusive(() => this.explainWaits());
    }, 25);
  }

  /** The waits on you or the leader, then the sweep that closes what ended; its own step, so a throw never stops a pass. */
  private async explainWaits(): Promise<void> {
    await this.step("human-waits", async () => void tx(this.deps.db, () => explainHumanWaits(this.deps.db, this.deps.config(), this.deps.now())));
    tx(this.deps.db, () => sweepExplanations(this.deps.db, this.deps.now()));
  }

  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.chain.then(fn, fn);
    this.chain = next.catch(() => undefined);
    return next;
  }

  /** A pass now, serialized with every other pass and grant; a request during a pass runs one more after it. */
  async passNow(): Promise<void> {
    if (this.stopped) return;
    this.queued ??= this.exclusive(async () => {
      this.queued = null;
      await this.pass();
    });
    await this.queued;
  }

  /**
   * Grant this one run now, if its turn and the pools allow, and nothing else:
   * no auto-dispatch, no other run's launch. Its worker is waiting on the
   * reply, so the stage start carries no steer. Work nearer shipping or older
   * that needs one of the same pools keeps its turn: then this run waits for
   * a regular pass. Resolves whether the run's stage is now active.
   */
  async grantNow(runId: string): Promise<boolean> {
    if (this.stopped) return false;
    return this.exclusive(async () => {
      if (this.stopped) return false;
      const candidates = this.candidates();
      const at = candidates.findIndex((c) => c.run.id === runId);
      if (at < 0) return false;
      const mine = candidates[at]!;
      if (candidates.slice(0, at).some((c) => c.needs.some((pool) => mine.needs.includes(pool)))) return false;
      const config = this.deps.config();
      return this.tryGrant(mine, config, newPass(this.deps.now()), false);
    });
  }

  /** Auto-dispatch, grants and alerts, each on its own: one that throws never stops the others. */
  private async pass(): Promise<void> {
    await this.step("auto-dispatch", async () => {
      if ((await this.autoDispatch()) > 0) this.deps.kickJournal();
    });
    await this.step("review revivals", async () => {
      if ((await this.reviveReviews()) > 0) this.deps.kickJournal();
    });
    await this.step("retire freed workers", () => this.retireFreedWorkers());
    await this.step("grant", () => this.grant());
    await this.step("alerts", async () => this.alerts());
    await this.step("parked work", () => this.parkedWork());
  }

  /**
   * A worker that only waits on a human or another system runs on no slot (docs/notes/2026-11-22-phase-free-the-rn.md):
   * a delivery or a landing freed it, or here, a held run's idle worker gives it back. Once the reconciler judges that
   * worker idle, it exits by its recorded identity, so no worker runs without a slot. A send-back or `flowryn release`
   * then gets one through a grant. A refused exit waits out the same backoff as a refused replacement, and is tried again.
   */
  private async retireFreedWorkers(): Promise<void> {
    const { db, now } = this.deps;
    const held = tx(db, () => freeHeldWorkers(db, now()));
    if (held.length > 0) this.deps.log(`sched: freed the worker slot of held ${held.join(", ")}`);
    for (const { id } of workersToRetire(db)) {
      // Read again: an earlier exit was awaited, and a steer or a send-back since then keeps this worker.
      const candidate = workersToRetire(db, id)[0];
      if (!candidate || this.backingOff(id, now()) || this.relaunching.has(id) || this.deps.isLaunching(id)) continue;
      const exited = await this.verifiedExit(candidate.id);
      if (!exited.ok) {
        const attempts = this.backOff(candidate.id);
        this.deps.log(`sched: the idle worker of ${candidate.id}, its slot freed (${candidate.reason}), did not exit (${exited.detail ?? "unverified"}; attempt ${attempts})`);
        continue;
      }
      this.exitRefusals.delete(candidate.id);
      tx(db, () =>
        appendEvent(db, { source: "daemon", kind: "run.worker_retired", runId: candidate.id, taskId: candidate.task_id, payload: { pid: candidate.proc_pid, reason: candidate.reason, detail: exited.detail ?? null }, ts: now() }),
      );
    }
    await this.parkWaitingWorkers();
  }

  /**
   * A run waiting for its grant on no slot gives up its idle worker and terminal once it has waited `[sched]
   * park_after_ms` (docs/notes/2026-12-28-a-run-waiting-3s.md): the worker exits by its recorded identity, its
   * workspace closes, and the run reads parked. Its session stays in runs.agent_session, and the grant's relaunch
   * (or fresh stage worker) starts it again in a new terminal. A worker already gone leaves only its terminal to
   * close. A refused exit backs off as a retirement does.
   */
  private async parkWaitingWorkers(): Promise<void> {
    const { db, now } = this.deps;
    const grace = schedTiming(this.deps.config()).park_after_ms;
    for (const { id } of workersToPark(db, now(), grace)) {
      // Read again: an earlier exit was awaited, and a steer, a send-back or a grant since then keeps this worker.
      const candidate = workersToPark(db, now(), grace, id)[0];
      if (!candidate || this.backingOff(id, now()) || this.relaunching.has(id) || this.deps.isLaunching(id)) continue;
      if (!candidate.gone && this.runsBackgroundJob(id)) continue;
      const exited = await this.verifiedExit(id);
      if (!exited.ok) {
        const attempts = this.backOff(id);
        this.deps.log(`sched: the idle worker of ${id}, waiting for its grant, did not exit (${exited.detail ?? "unverified"}; attempt ${attempts})`);
        continue;
      }
      this.exitRefusals.delete(id);
      const parked = tx(db, () => {
        const run = getRunWithPolicy(db, id);
        if (!run || isTerminal(run.state) || run.liveness !== candidate.liveness || (run.pending_launch !== "relaunch" && run.pending_launch !== "stage")) return false;
        setLiveness(db, run, "parked", "daemon", { reason: PARKED_FOR_GRANT }, now());
        if (!candidate.gone) appendEvent(db, { source: "daemon", kind: "run.worker_retired", runId: id, taskId: run.task_id, payload: { pid: candidate.proc_pid, reason: PARKED_FOR_GRANT, slot: candidate.reason, detail: exited.detail ?? null, parked: true }, ts: now() });
        return true;
      });
      if (!parked) continue;
      this.deps.log(`sched: parked ${candidate.task_id} while it waits for its grant; its session resumes then`);
      await this.closeRunWorkspace(id, candidate.task_id);
    }
  }

  /** Whether the run's worker still runs a background job of its own (the turn-end guard's reading): it is not parked then. */
  private runsBackgroundJob(runId: string): boolean {
    const { db, now } = this.deps;
    return tx(db, () => {
      const run = getRunWithPolicy(db, runId);
      return run !== null && runningBackgroundJobs(db, run, now(), "daemon").length > 0;
    });
  }

  /** Close a parked worker's workspace; a failure is logged and recorded, and the grant's launch closes it again. */
  private async closeRunWorkspace(runId: string, taskId: string): Promise<void> {
    const { db, now } = this.deps;
    try {
      await this.deps.closeWorkspace(runId);
    } catch (error) {
      const message = (error as Error).message;
      this.deps.log(`sched: ${taskId}'s workspace was not closed: ${message}`);
      tx(db, () => appendEvent(db, { source: "daemon", kind: "run.workspace_close_failed", runId, taskId, payload: { error: message, at: "parked" }, ts: now() }));
    }
  }

  private async step(name: string, fn: () => Promise<void>): Promise<void> {
    try {
      await fn();
    } catch (error) {
      this.deps.log(`sched: ${name} failed: ${(error as Error).stack ?? String(error)}`);
    }
  }

  /** The host check as the next grant would read it: heavy work outside a run (a verify) is admitted on the same verdict. */
  async hostCheck(): Promise<HostVerdict> {
    return this.hostVerdict(capacityConfig(this.deps.config()).host);
  }

  /** The last host sample and when it was taken, without sampling: what `flowryn capacity` shows. */
  lastHostSample(): HostReadingAt | null {
    const sample = this.hostCache?.verdict.sample;
    return sample ? { at: this.hostCache!.at, sample } : null;
  }

  private async hostVerdict(cfg: HostCheckConfig): Promise<HostVerdict> {
    const now = this.deps.now();
    const ttl = schedTiming(this.deps.config()).host_cache_ms;
    if (this.hostCache && now - this.hostCache.at < ttl) return this.hostCache.verdict;
    const verdict = await (this.deps.host ?? checkHost)(cfg, this.hostCache?.verdict ?? null, { dataDir: this.deps.config().data_dir });
    this.hostCache = { at: now, verdict };
    this.logHostNotes(verdict);
    this.recordHost(verdict, now);
    if (cfg.trim_go_cache && verdict.holds?.includes("disk")) this.goCache?.maybeStart();
    return verdict;
  }

  /** A failed memory free level or VM read holds nothing; say so in the log when what failed changes. */
  private logHostNotes(verdict: HostVerdict): void {
    const notes = (verdict.sample?.notes ?? []).join("; ");
    if (notes === this.hostNotes) return;
    this.hostNotes = notes;
    this.deps.log(notes ? `sched: host check reads unknown, not holding: ${notes}` : "sched: host check reads every value again");
  }

  /**
   * Record the host check when it flips or what holds it changes, and the Docker disk hold when it
   * starts or ends, each with its event (they decide whether anything new starts).
   */
  private recordHost(verdict: HostVerdict, now: number): void {
    const { db } = this.deps;
    const previous = hostState(db);
    const holds = [...(verdict.holds ?? [])].toSorted();
    const docker_hold = verdict.docker_hold ?? null;
    const hostSame = previous !== null && previous.ok === verdict.ok && (verdict.ok || (previous.holds ?? []).join() === holds.join());
    const dockerSame = !previous?.docker_hold === !docker_hold;
    if (hostSame && dockerSame) return;
    const since = previous && previous.ok === verdict.ok ? previous.since : now;
    const state: HostState = { ok: verdict.ok, reason: verdict.reason, since, free_mem_gb: verdict.sample?.free_mem_gb ?? null, load_per_core: verdict.sample?.load_per_core ?? null, holds, problems: verdict.problems, docker_hold };
    tx(db, () => {
      setMeta(db, HOST_KEY, JSON.stringify(state));
      if (!hostSame) {
        const event = appendEvent(db, { source: "daemon", kind: verdict.ok ? "sched.host_ok" : "sched.host_blocked", payload: state, ts: now });
        noteDiskHold(db, previous?.holds ?? [], state, event.seq, now);
      }
      if (!dockerSame) appendEvent(db, { source: "daemon", kind: docker_hold ? "sched.docker_disk_held" : "sched.docker_disk_ok", payload: state, ts: now });
    });
    if (!hostSame) this.deps.log(`sched: host check ${verdict.ok ? "passes" : `fails: ${verdict.reason}`}`);
    if (!dockerSame) this.deps.log(docker_hold ? `sched: Docker work waits: ${docker_hold}` : "sched: the Docker VM disk has room again");
  }

  private async readQuota(account: Account): Promise<QuotaReading> {
    if (this.deps.quota) return this.deps.quota(account);
    const config = this.deps.config();
    const tool = resolveTool(config, "quota_axi");
    return probeQuota(tool && existsSync(tool) ? tool : null, resolveTool(config, "node"), account);
  }

  /**
   * Whether new runs on this account wait on the quota floor now: quota-axi
   * is read for the account at most every quota_cache_ms, and only when a new
   * run on it could start. A floor of 0 reads nothing and lifts a low state
   * recorded under an older floor.
   */
  private async quotaHeld(account: Account): Promise<boolean> {
    const { db, now } = this.deps;
    const config = this.deps.config();
    const { floor } = capacityConfig(config).quota;
    const previous = quotaState(db, account.id);
    // A login quota-axi cannot read is never probed nor recorded: its quota is unknown and holds nothing.
    if ("none" in quotaTarget(account) && previous?.state !== "low") return false;
    let reading: QuotaReading;
    if (floor <= 0) {
      if (!previous || previous.state !== "low") return false;
      reading = { state: "known", percent: previous.percent ?? 0, window: previous.window, resets_at: previous.resets_at };
    } else {
      const ttl = schedTiming(config).quota_cache_ms;
      const cached = this.quotaCache.get(account.id);
      if (!cached || now() - cached.at >= ttl) this.quotaCache.set(account.id, { at: now(), reading: await this.readQuota(account) });
      reading = this.quotaCache.get(account.id)!.reading;
    }
    const state = tx(db, () => recordQuota(db, account.id, reading, floor, now()));
    if (state.state !== previous?.state) this.deps.log(`sched: quota of account ${account.id}: ${quotaLine(state)}`);
    return quotaHolds(db, account.id);
  }

  /**
   * Is the account signed in? Asked once per pass (a pass is remembered
   * longer by the check itself); a failure opens the account's P1 and a pass
   * closes it. Null when it may launch, else the refusal.
   */
  private async signedOut(account: Account, pass: GrantPass): Promise<Refusal | null> {
    if (!account.declared) return null;
    const { db, now } = this.deps;
    let check = pass.signIns.get(account.id);
    if (!check) {
      check = this.deps.startDeps.signIn ? this.deps.startDeps.signIn(account) : signInOf(this.deps.config(), account);
      pass.signIns.set(account.id, check);
    }
    let detail: string | null;
    try {
      detail = await check;
    } catch (error) {
      detail = `account ${account.id}: the sign-in check failed (${(error as Error).message})`;
    }
    if (detail === null) {
      if (tx(db, () => noteSignedIn(db, account.id, now()))) this.deps.log(`sched: account ${account.id} is signed in again`);
      return null;
    }
    const since = tx(db, () => noteSignedOut(db, account.id, detail, loginCommand(account), now()));
    return signedOutRefusal(account.id, detail, loginCommand(account), since);
  }

  /** Why new runs on the account wait (its usage pause, its quota floor), or null when it may take one now. */
  private async accountHold(account: Account, runId: string | null, fresh: boolean, pass: GrantPass): Promise<{ usage: "open" | "probe"; refusal: null } | { usage: null; refusal: (overflow: string | null) => Refusal }> {
    const { db, now } = this.deps;
    const usage = usageGate(db, pass.at, account.id, runId);
    if (usage === "paused") return { usage: null, refusal: (overflow) => usageRefusal(db, account.id, now(), overflow) };
    // Under the quota floor a new run waits; a live run's next stage, a resume or a relaunch drains.
    if (fresh && (await this.quotaHeld(account))) return { usage: null, refusal: (overflow) => quotaRefusal(db, account.id, overflow) };
    return { usage, refusal: null };
  }

  /**
   * The account a held fresh launch overflows to: the first of the account's
   * `overflow` list that is not paused at all, whose quota is not low and
   * that is signed in. One level: a target's own list is not followed.
   */
  private async overflowTarget(account: Account, config: FlowrynConfig, pass: GrantPass, model: string | null): Promise<Account | null> {
    for (const id of account.overflow) {
      const target = capacityAccount(config, id, account.harness);
      if (!target) continue;
      // A task's own Pi model goes with it, so a target that spends another provider cannot take the run.
      if (model !== null && !modelFits(model, target)) continue;
      if (usageGate(this.deps.db, pass.at, target.id, null) !== "open") continue;
      if (await this.quotaHeld(target)) continue;
      if (await this.signedOut(target, pass)) continue;
      return target;
    }
    return null;
  }

  private candidates(): Candidate[] {
    const { db, now } = this.deps;
    const rows = db
      .query(
        `SELECT r.*, tp.project_id, tp.kind, tp.delivery_mode, tp.sensitive, COALESCE(p.priority, 2) AS priority
         FROM runs r JOIN task_policy tp ON tp.task_id = r.task_id LEFT JOIN projects p ON p.id = tp.project_id
         WHERE r.state NOT IN ('cleaned','failed','cancelled') AND r.held_at IS NULL AND (r.stage_state = 'waiting' OR r.pending_launch IS NOT NULL)
           AND (r.pending_launch IS NOT NULL OR r.liveness != 'dead')
           AND NOT EXISTS (SELECT 1 FROM operations o WHERE o.run_id = r.id AND (o.phase = 'effect_issued' OR (o.kind = 'cancel' AND o.phase = 'requested')))`,
      )
      .all() as (RunWithPolicy & { priority: number })[];
    const t = now();
    // A run that no longer waits for its replacement (cancelled, failed) drops its refusal count.
    for (const runId of this.exitRefusals.keys()) if (!rows.some((run) => run.id === runId)) this.exitRefusals.delete(runId);
    const mainFixes = mainFixTasks(db);
    return rows
      .filter((run) => !this.relaunching.has(run.id) && !this.deps.isLaunching(run.id) && !this.backingOff(run.id, t) && !heldByEscalation(db, run.id))
      .map((run) => grantCandidate(db, run, t, mainFixes))
      .toSorted(grantOrder(this.deps.config(), t));
  }

  private async grant(): Promise<void> {
    // Drain before fill: a queued verify is nearer shipping than any stage, so it takes a free validation slot first.
    if (this.deps.drainVerifies && !this.stopped) await this.step("verify-queue", async () => void (await this.deps.drainVerifies!(() => this.stopped)));
    if (this.deps.drainAsks && !this.stopped) await this.step("ask-queue", async () => void (await this.deps.drainAsks!(() => this.stopped)));
    // A review panel reads a change that is nearer shipping than any new stage, so its lenses take free worker slots next.
    if (this.deps.drainPanels && !this.stopped) await this.step("panel-queue", async () => void (await this.deps.drainPanels!(() => this.stopped)));
    const config = this.deps.config();
    // Reviews, decisions and merges waiting on you or the leader (docs/notes/2026-10-29-why-waiting-covers-fy.md), then the sweep.
    await this.explainWaits();
    const pass = newPass(this.deps.now());
    this.forgetDroppedAccounts(config);
    // A low reading or a signed-out login is checked again while nothing waits on it, so a reset or a sign-in lifts it.
    for (const [id, state] of quotaStates(this.deps.db)) {
      const account = state.state === "low" ? capacityAccount(config, id, "claude") ?? capacityAccount(config, id, "pi") : null;
      if (account) await this.quotaHeld(account);
    }
    for (const id of signedOutAccounts(this.deps.db)) {
      const account = capacityAccount(config, id, "claude") ?? capacityAccount(config, id, "pi");
      if (account) await this.signedOut(account, pass);
    }
    for (const c of this.candidates()) {
      if (this.stopped) return;
      await this.tryGrant(c, config, pass, true);
    }
  }

  /**
   * An account config no longer has holds nothing once no live run records it:
   * its usage pause, quota state and signed-out episode end, each with an event.
   */
  private forgetDroppedAccounts(config: FlowrynConfig): void {
    const { db, now } = this.deps;
    const recorded = new Set([...usagePauses(db).keys(), ...quotaStates(db).keys(), ...signedOutAccounts(db)]);
    const why = "the account is no longer in config";
    const configured = accountsConfig(config).accounts;
    const inUse = db.query(
      `SELECT 1 FROM runs WHERE state NOT IN ('cleaned','failed','cancelled') AND (account = ?1 OR (account IS NULL AND harness = ?1)) LIMIT 1`,
    );
    for (const id of recorded) {
      if (configured[id] || inUse.get(id)) continue;
      tx(db, () => {
        clearUsageLimit(db, id, why, now(), "daemon");
        forgetQuota(db, id, why, now());
        forgetSignedOut(db, id, why, now());
      });
      this.deps.log(`sched: account ${id} is no longer in config; its capacity state is released`);
    }
  }

  /**
   * One grant: the account's sign-in, its usage pause (or its one probe) and
   * quota floor, with overflow for a held fresh launch, the host check (once
   * per pass), the pools and the project's worker limit, then the stage
   * start. Whether it started.
   */
  private async tryGrant(listed: Candidate, config: FlowrynConfig, pass: GrantPass, steer: boolean): Promise<boolean> {
    const { db, now } = this.deps;
    const c = await this.decideVerifier(listed);
    if (!c) return false;
    const capacity = capacityConfig(config);
    const panel = this.panelHold(c);
    if (panel) return this.refuse(c, panel);
    const retry = this.launchRetryHold(c, config);
    if (retry) return this.refuse(c, retry);
    const firstLaunch = c.run.pending_launch === "fresh";
    const limit = projectLimit(config, c.run.project_id);
    // Refusals name the configured caps (a ship on the reserve reads "worker 2/1"); the checks use the grant's own.
    const grant = grantLimits(db, config, c.run, c.pos);
    let account = capacityAccount(config, c.run.account, c.run.harness);
    // An account config no longer has: the launch refuses it with why, so nothing is held here.
    let moved: { from: string; why: string } | null = null;
    if (account) {
      if (c.run.pending_launch) {
        const out = await this.signedOut(account, pass);
        if (out) return this.refuse(c, out);
      }
      const hold = await this.accountHold(account, c.run.id, firstLaunch, pass);
      if (hold.refusal) {
        // Overflow moves only a run's first launch: a resume, a relaunch or a fresh stage keeps its account's session store.
        const target = firstLaunch && account.overflow.length > 0 ? await this.overflowTarget(account, config, pass, c.run.model_pin) : null;
        if (!target) return this.refuse(c, hold.refusal(firstLaunch && account.overflow.length > 0 ? `no overflow account is free (${account.overflow.join(", ")})` : null));
        moved = { from: account.id, why: hold.refusal(null).rule };
        account = target;
      }
    }
    // A grant that launches a worker checks the installed harness version first (design section 5).
    let verified: string | null = null;
    if (c.run.pending_launch) {
      const check = await this.harnessCheck(c.run.harness, config);
      if (check.state !== "verified") return this.refuse(c, harnessRefusalOf(check, activeAutoAttempt(db, config, c.run.harness), now()));
      verified = check.version;
    }
    if (c.needs.length > 0) {
      pass.host ??= await this.hostVerdict(capacity.host);
      if (!verdictFor(pass.host, grant.weight).ok) return this.waitForWorkerSlot(c, hostRefusal(hostState(db), capacity.host, pass.host, now(), grant.weight));
      const dockerHold = dockerHoldFor(pass.host, c.needs);
      if (dockerHold) return this.waitForWorkerSlot(c, dockerDiskRefusal(hostState(db), dockerHold, now()));
      const full = fullPools(db, grant.caps, c.needs);
      if (full.length > 0) return this.waitForWorkerSlot(c, poolsRefusal(db, capacity.pools, full, now()));
      // A worker slot also counts against the project's own limit; a live worker's next stage keeps its slot, so it is never held here,
      // unless it trades a research slot for a worker one (neededPools), which is held like any start.
      if (limit && projectAtLimit(db, limit, c.needs)) return this.waitForWorkerSlot(c, projectLimitRefusal(db, limit, now()));
    }
    let activated;
    try {
      activated = tx(db, () => {
        const fresh = getRunWithPolicy(db, c.run.id);
        if (!fresh || isTerminal(fresh.state) || (fresh.stage_state !== "waiting" && !fresh.pending_launch)) return null;
        // A cancel or an issued launch owns the run (src/lifecycle/operations.ts): nothing is granted over it.
        const open = openOperation(db, fresh.id);
        if (open && (open.kind === "cancel" || open.phase !== "requested")) return null;
        // Held during the awaits above: a held run gets no stage, and its release kicks a new pass.
        if (isHeld(fresh)) return null;
        if (heldByEscalation(db, fresh.id)) return null;
        if (open && fresh.pending_launch && open.mode !== fresh.pending_launch) return { refusal: operationModeRefusal(open, fresh.pending_launch) };
        if (workerFreedForSlot(db, fresh.id) && fresh.busy_until !== null && fresh.busy_until > now()) return { refusal: workerTurnRefusal() };
        // Read again here: the gate read before the awaits above (sign-in, quota, harness and host checks) may be stale,
        // and a stale "probe" would let a second run into a pause a hook re-armed meanwhile.
        const usage = account ? usageGate(db, now(), account.id, fresh.id) : "open";
        if (account && (usage === "paused" || (moved && usage !== "open"))) return { refusal: usageRefusal(db, account.id, now()) };
        if (moved && account) {
          // Re-read in the transaction: the run must still be on its first launch, on the account that was held.
          if (fresh.pending_launch !== "fresh" || (fresh.account ?? fresh.harness) !== moved.from) return null;
          overflowRun(db, config, fresh, moved.from, account, moved.why, now());
        }
        // The version the grant verified is the one that launches: a run that waited on an untested version records it.
        if (verified && fresh.harness_version !== verified) {
          db.query("UPDATE runs SET harness_version = ?2, updated_at = ?3 WHERE id = ?1").run(fresh.id, verified, now());
          appendEvent(db, { source: "daemon", kind: "run.harness_version", runId: fresh.id, taskId: fresh.task_id, payload: { harness: fresh.harness, from: fresh.harness_version, to: verified }, ts: now() });
        }
        const row = moved || (verified && fresh.harness_version !== verified) ? getRunWithPolicy(db, fresh.id)! : fresh;
        // The run may have reached a risky verifier during the awaits above: the next pass decides it first.
        const { stage } = positionOf(db, row, row.kind);
        if (undecidedRound(db, row, stage)) return { undecided: true as const };
        const started = activateStage(db, config, row, now(), { steer });
        if (started && usage === "probe" && account) claimProbe(db, account.id, c.run.id, now());
        if (started) closeExplanations(db, c.run.id, ["capacity", "resume"], "granted", now());
        // The grant's launch is an operation from here: a daemon that stops before the launcher claims it recovers it.
        const operation = started?.launch ? (ensureLaunchOperation(db, fresh, started.launch, "scheduler", "daemon", now())?.id ?? null) : null;
        return started ? { ...started, operation } : null;
      });
    } catch (error) {
      if (error instanceof ProjectAtLimit && limit) return this.waitForWorkerSlot(c, projectLimitRefusal(db, limit, now()));
      if (error instanceof OverCapacity) return this.waitForWorkerSlot(c, poolsRefusal(db, capacity.pools, fullPools(db, grant.caps, c.needs), now()));
      throw error;
    }
    if (!activated) return false;
    if (activated.undecided) {
      this.kick();
      return false;
    }
    if (activated.refusal) return this.refuse(c, activated.refusal);
    if (activated.steer) this.deps.notify(c.run.id);
    const operation = activated.operation ?? undefined;
    if (activated.launch === "stage") await this.freshWorker(c.run.id, operation);
    else if (activated.launch === "relaunch") await this.relaunchWorker(c.run.id, operation);
    else if (activated.launch) this.deps.launch(c.run.id, activated.launch, operation);
    return true;
  }

  /**
   * A run waiting at an undecided risky verifier is decided here, on the run as it is now: the candidates were listed
   * before other runs' awaits. The candidate to grant, or null when its verifier was skipped or the run changed: each
   * is progress, so the pass kicked for it never decides the same round again.
   */
  private async decideVerifier(c: Candidate): Promise<Candidate | null> {
    const { db } = this.deps;
    const run = getRunWithPolicy(db, c.run.id);
    if (!run) return c;
    const pos = positionOf(db, run, run.kind);
    if (!undecidedRound(db, run, pos.stage)) return c;
    const decision = await decideRiskyVerifier(this.deps, run, pos);
    if (decision !== "run") {
      this.deps.log(`sched: ${run.task_id}'s verifier ${decision === "skipped" ? "was skipped" : "was not decided: the run changed meanwhile"}`);
      this.kick();
      return null;
    }
    // The read can outlast a daemon's stop: the decision is kept, and the next daemon launches it.
    if (this.stopped) return null;
    const decided = getRunWithPolicy(db, run.id)!;
    return { ...c, run: decided, pos, needs: neededPools(db, decided, pos) };
  }

  /**
   * A relaunch (a scout promoted in place, or a stage with its own model or
   * effort): the live worker exits by its identity, and its own session resumes
   * in the same worktree, so its context survives while its contract, task
   * file, sandbox settings or launch flags change.
   */
  private async relaunchWorker(runId: string, operation: string | undefined): Promise<void> {
    const { db, now } = this.deps;
    await this.replaceWorker(runId, operation, "relaunch", () => {
      db.query("UPDATE runs SET proc_pid = NULL, proc_start = NULL, proc_exe = NULL, busy_until = NULL, idle_since = NULL, liveness = 'starting', updated_at = ?2 WHERE id = ?1").run(runId, now());
      const run = getRunWithPolicy(db, runId);
      appendEvent(db, { source: "daemon", kind: "run.relaunch", runId, taskId: run?.task_id ?? null, payload: { stage: run?.stage ?? null, session: run?.agent_session ?? null }, ts: now() });
      resolveRunItems(db, runId, ["worker_not_exited"], "run.relaunch", now());
    });
  }

  /** The harness gate before a launch: an untested version waits, with its P1; a check that fails counts as missing. */
  private async harnessCheck(harness: HarnessId, config: FlowrynConfig): Promise<HarnessCheck> {
    try {
      return await gateHarness(this.deps.db, config, harness, this.deps.startDeps.harnessVersion, "daemon", "launch", this.deps.now);
    } catch (error) {
      const message = (error as Error).message;
      this.deps.log(`sched: checking ${harness} failed: ${message}`);
      // The message can differ on every pass (pids, timings): the detail names only the error's kind, so an unchanged failure explains the same way.
      const kind = (error as { code?: unknown }).code ?? (error as Error).name ?? "Error";
      return { harness, state: "missing", detail: `checking ${harness} failed (${String(kind)})`, error: message };
    }
  }

  /**
   * A refused grant: record why, unless the run already waits for the same
   * reason (docs/notes/2026-10-12-next-steps-md-wz.md). Returns false, the grant's result.
   */
  /**
   * A fan-out stage starts only once its review panel's round has settled (docs/notes/2026-11-28-phase-fan-out-p9.md).
   * A waiting fan-out stage with no live round (its round was cancelled, or none was made) gets one here.
   */
  private panelHold(c: Candidate): Refusal | null {
    const { db, now } = this.deps;
    const fanout = c.pos.stage.fanout;
    if (c.run.stage_state !== "waiting" || !fanout || fanout.length === 0) return null;
    let round = latestRound(db, c.run.id, c.pos.stage.id);
    // A design panel's round is started by the designer's `stage done`, never here: the stage holds only while it reads.
    if (readsDesign(c.pos.stage)) return round && isReading(round) ? panelRefusal(round, roundLenses(db, round.id), now(), "design") : null;
    if (round?.state === "settled") return null;
    if (!round || round.state === "cancelled") {
      round = tx(db, () => createRound(db, c.run, { id: c.pos.stage.id, fanout }, now()));
      this.kick();
    }
    return panelRefusal(round, roundLenses(db, round.id), now());
  }

  /**
   * A grant refused for capacity. A run trading its research slot for a worker one (neededPools) gives the research
   * slot back meanwhile (freeResearchWhileWaiting), so research never waits on build capacity or the build's host check;
   * its idle worker comes back in its own session when resumable (as send-backs judge it), else as a fresh stage worker.
   */
  private waitForWorkerSlot(c: Candidate, why: Refusal): false {
    const { db, now } = this.deps;
    if (c.needs.includes(WORKER_POOL) && workerSlot(db, c.run.id) === RESEARCH_POOL) {
      const launch = resumableSession(c.run, c.pos.stage) ? "relaunch" : "stage";
      if (tx(db, () => freeResearchWhileWaiting(db, c.run.id, launch, now()))) {
        this.deps.log(`sched: ${c.run.task_id} gave back its research slot while it waits for a worker slot`);
        this.kick();
      }
    }
    return this.refuse(c, why);
  }

  /** A launch whose prep git was cut off waits the pass, doubled for each cut-off in a row, so its retry does not meet the same load spike. */
  private launchRetryHold(c: Candidate, config: FlowrynConfig): Refusal | null {
    if (!c.run.pending_launch) return null;
    const deferrals = gitDeferrals(this.deps.db, c.run.id);
    const retryAt = gitRetryAt(deferrals, schedTiming(config).pass_ms);
    if (retryAt === null || !deferrals.last || this.deps.now() >= retryAt) return null;
    return launchRetryRefusal({ ...deferrals, last: deferrals.last }, retryAt, c.run.task_id);
  }

  private refuse(c: Candidate, why: Refusal): false {
    const { db, now } = this.deps;
    tx(db, () => {
      const run = getRunWithPolicy(db, c.run.id);
      if (!run || isTerminal(run.state)) return;
      // A grant that would launch a requested operation (a resume waiting for capacity) names it.
      const operation = openOperation(db, run.id)?.id ?? null;
      explain(db, { run: { id: run.id, task_id: run.task_id, stage: c.pos.stage.id }, kind: "capacity", ...why, operation, source: "daemon", now: now() });
    });
    return false;
  }

  /**
   * A stage with fresh = true: the old worker exits, and a new session starts in
   * the same worktree. Only a verified exit clears the old identity: a worker
   * that did not stop keeps it, its slots and its pending replacement, and the
   * next pass tries again (docs/notes/2026-10-12-next-steps-md-we.md).
   */
  private async freshWorker(runId: string, operation: string | undefined): Promise<void> {
    const { db, now } = this.deps;
    await this.replaceWorker(runId, operation, "stage", () => {
      const before = getRunWithPolicy(db, runId);
      // A verifier stage parks the builder's session, resumed when the run leaves the stage (docs/notes/2026-11-28-phase-adversarial-verifi-7e.md).
      const park = before !== null && before.parked_session === null && isVerifier(positionOf(db, before, before.kind).stage) ? before.agent_session : null;
      db.query(
        `UPDATE runs SET agent_session = ?2, proc_pid = NULL, proc_start = NULL, proc_exe = NULL, worker_started_at = NULL,
           busy_until = NULL, idle_since = NULL, transcript_path = NULL, liveness = 'starting', parked_session = COALESCE(?4, parked_session), updated_at = ?3 WHERE id = ?1`,
      ).run(runId, randomUUID(), now(), park);
      const run = getRunWithPolicy(db, runId);
      appendEvent(db, { source: "daemon", kind: "run.fresh_worker", runId, taskId: run?.task_id ?? null, payload: { stage: run?.stage ?? null, ...(park ? { parked: true } : {}) }, ts: now() });
      resolveRunItems(db, runId, ["worker_not_exited"], "run.fresh_worker", now());
    });
  }

  /**
   * The old worker's verified exit, then the replacement's identity change in
   * one transaction. A refused exit backs off and raises its P1; a cancel that
   * superseded the operation meanwhile gets no new session.
   */
  private async replaceWorker(runId: string, operation: string | undefined, mode: "stage" | "relaunch", clearIdentity: () => void): Promise<void> {
    const { db } = this.deps;
    this.relaunching.add(runId);
    try {
      const exited = await this.verifiedExit(runId);
      if (!exited.ok) {
        this.replacementRefused(runId, exited.detail ?? "unverified");
        return;
      }
      this.exitRefusals.delete(runId);
      if (operation && getOperation(db, operation)?.phase !== "requested") return;
      tx(db, clearIdentity);
      this.deps.launch(runId, mode, operation);
    } finally {
      this.relaunching.delete(runId);
    }
  }

  /** One more refused exit of the run's worker: the next attempt waits twice as long, up to EXIT_BACKOFF_MAX_MS. Returns the attempts so far. */
  private backOff(runId: string): number {
    const attempts = (this.exitRefusals.get(runId)?.attempts ?? 0) + 1;
    const backoff = Math.min(schedTiming(this.deps.config()).pass_ms * 2 ** (attempts - 1), EXIT_BACKOFF_MAX_MS);
    this.exitRefusals.set(runId, { attempts, nextAt: this.deps.now() + backoff });
    return attempts;
  }

  /** A refused worker replacement waits out its backoff: no exit attempt holds the pass meanwhile. */
  private backingOff(runId: string, t: number): boolean {
    const refusals = this.exitRefusals.get(runId);
    return refusals !== undefined && t < refusals.nextAt;
  }

  /** The worker's exit result; an attempt that throws is an unverified exit, so one run's failure never ends the pass. */
  private async verifiedExit(runId: string): Promise<{ ok: boolean; detail?: string }> {
    try {
      return await this.deps.exitWorker(runId);
    } catch (error) {
      return { ok: false, detail: (error as Error).message };
    }
  }

  /** One refused worker replacement: an event when the episode starts, one P1 once it has lasted EXIT_REFUSALS_FOR_ITEM attempts. */
  private replacementRefused(runId: string, detail: string): void {
    const { db, now } = this.deps;
    const attempts = this.backOff(runId);
    this.deps.log(`sched: the replacement worker for ${runId} waits: the old worker did not exit (${detail}; attempt ${attempts})`);
    if (attempts !== 1 && attempts < EXIT_REFUSALS_FOR_ITEM) return;
    tx(db, () => {
      const run = getRunWithPolicy(db, runId);
      if (attempts === 1) appendEvent(db, { source: "daemon", kind: "run.fresh_worker_refused", runId, taskId: run?.task_id ?? null, payload: { stage: run?.stage ?? null, detail, attempts }, ts: now() });
      if (attempts < EXIT_REFUSALS_FOR_ITEM || findOpenRunItem(db, "worker_not_exited", runId)) return;
      const event = appendEvent(db, { source: "daemon", kind: "run.worker_not_exited", runId, taskId: run?.task_id ?? null, payload: { stage: run?.stage ?? null, detail, attempts }, ts: now() });
      const title = run ? taskTitle(db, run.task_id) : runId;
      openItem(db, {
        kind: "worker_not_exited",
        eventSeq: event.seq,
        taskId: run?.task_id ?? null,
        runId,
        line: `${title}: stage ${run?.stage ?? "?"} waits for its worker to restart; the old worker (pid ${run?.proc_pid ?? "?"}) did not exit after ${attempts} tries (${detail})`,
        now: now(),
      });
    });
  }

  /**
   * Autonomy (design section 11): every Queued phase of an approved plan whose
   * blockers have all landed starts, in code and with no leader turn, when its
   * project's autonomy is plan. A phase you hold or park in the backlog waits.
   */
  private async autoDispatch(): Promise<number> {
    const { db, now } = this.deps;
    const config = this.deps.config();
    const phases = db
      .query(
        `SELECT ph.*, tp.kind, pl.title AS plan_title, pl.project_id, pl.source_task, (SELECT MAX(x.phase_no) FROM plan_phases x WHERE x.plan_id = ph.plan_id) AS phases
         FROM plan_phases ph JOIN plans pl ON pl.id = ph.plan_id JOIN task_policy tp ON tp.task_id = ph.task_id
         WHERE pl.state = 'approved' AND tp.auto = 1 AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.task_id = ph.task_id)
         ORDER BY pl.created_at, ph.phase_no`,
      )
      .all() as StartablePhase[];
    if (phases.length === 0) return 0;
    const pass = newPass(this.deps.now());
    const backlog = readSnapshot(db, "backlog")?.tasks ?? null;
    let started = 0;
    for (const phase of phases) {
      const project = getProject(db, phase.project_id);
      // A removed project (flowryn project rm) starts nothing; rm refuses while a phase is open, so this only closes a race.
      if (!project || project.removed_at != null || project.autonomy !== "plan") continue;
      const task = backlog?.find((t) => t.id === phase.task_id);
      // Not in the backlog yet (its add is still pending), held, parked or already started by hand: wait.
      if (!task || task.state !== "queued" || task.hold) continue;
      // A stacked plan's phase may start on the one blocker that has delivered its PR (src/lifecycle/stacks.ts).
      const ready = phaseReadiness(db, phase.task_id, backlog, JSON.parse(phase.blocked_by) as string[]);
      if (!ready.ready) continue;
      let account: Account;
      const pins = { model: phase.model, effort: phase.effort };
      try {
        account = resolveAccount(config, project, { account: phase.account, harness: phase.harness as HarnessId | null });
        checkPins(pins, account, `plan phase "${phase.title}"`);
      } catch (error) {
        if (error instanceof FlowrynError) this.phaseBlocked(phase, error.message);
        else throw error;
        continue;
      }
      // A phase's run is a fresh launch: a held account overflows if it can, else the phase waits unstarted.
      const hold = await this.accountHold(account, null, true, pass);
      let moved: { from: string; why: string } | null = null;
      if (hold.refusal) {
        const target = account.overflow.length > 0 ? await this.overflowTarget(account, config, pass, pins.model) : null;
        if (!target) continue;
        moved = { from: account.id, why: hold.refusal(null).rule };
        account = target;
      }
      let made: string | null;
      try {
        const workflow = workflowFor(config, phase.workflow, phase.kind);
        const start = await checkStart(this.deps.startDeps, project, account, ready.stack?.branch ?? storedBase(db, phase.task_id));
        if (ready.stack && start.base !== ready.stack.head) {
          // Pushed since its delivery: wait for that task to deliver again.
          this.deps.log(`sched: phase ${phase.phase_no} of ${phase.plan_id} waits: ${ready.stack.branch} moved past ${ready.stack.task}'s delivered head`);
          continue;
        }
        made = this.startPhase(phase, project, account, { ...start, stackedOn: ready.stack?.task ?? null }, workflow, moved, now());
      } catch (error) {
        if (error instanceof FlowrynError) this.phaseBlocked(phase, error.message);
        else this.deps.log(`sched: phase ${phase.phase_no} of ${phase.plan_id} failed to start: ${(error as Error).stack ?? String(error)}`);
        continue;
      }
      if (made) {
        started++;
        this.deps.log(`sched: phase ${phase.phase_no} of ${phase.plan_id} started as ${made}`);
      }
    }
    return started;
  }

  /**
   * A message on the review page of a run gone for good (failed, worktree
   * cleaned) asked for a new run (src/lifecycle/review-revival.ts): start it
   * on the old run's account once a start checks, as a dispatch would. One
   * that cannot start yet tells the leader once and is tried again next pass.
   */
  private async reviveReviews(): Promise<number> {
    const { db, now } = this.deps;
    let started = 0;
    for (const due of revivalsDue(db)) {
      const config = this.deps.config();
      try {
        const run = getRunWithPolicy(db, due.run);
        const project = run ? getProject(db, run.project_id) : null;
        if (!run || !project) continue;
        const account = runAccount(config, project, run.account, run.harness);
        const start = await checkStart(this.deps.startDeps, project, account, run.base_branch);
        const revived = tx(db, () => (revivalsDue(db).some((d) => d.gate === due.gate) ? reviveReview(db, config, { gateId: due.gate, by: "review page", words: null, account, start, now: now(), log: this.deps.log }) : null));
        if (!revived) continue;
        started++;
        this.deps.log(`sched: gate ${due.gate}'s review page started ${revived.run} for ${revived.task} at stage ${revived.stage} (${revived.oldRun} had ended for good)`);
      } catch (error) {
        if (error instanceof FlowrynError) tx(db, () => revivalBlocked(db, due.gate, error.message, now()));
        else this.deps.log(`sched: gate ${due.gate}'s new run failed to start: ${(error as Error).stack ?? String(error)}`);
      }
    }
    return started;
  }

  /** One phase's run, its backlog start and its P3, in one transaction; null when a run appeared meanwhile. */
  private startPhase(
    phase: StartablePhase,
    project: ProjectRow,
    account: Account,
    start: { version: string; base: string; baseBranch: string | null; stackedOn: string | null },
    workflow: WorkflowDef,
    moved: { from: string; why: string } | null,
    t: number,
  ): string | null {
    const { db } = this.deps;
    const config = this.deps.config();
    return tx(db, () => {
      if (db.query("SELECT 1 FROM runs WHERE task_id = ?1").get(phase.task_id)) return null;
      // The usage gate read again in the transaction, as a grant does: what was read before the awaits may be stale.
      const usage = usageGate(db, t, account.id, null);
      if (usage === "paused" || (moved && usage !== "open")) return null;
      const probe = usage === "probe";
      const runId = createRun(db, config, { taskId: phase.task_id, title: phase.title, body: phase.body, project, kind: phase.kind, account, pins: { model: phase.model, effort: phase.effort }, version: start.version, base: start.base, baseBranch: start.baseBranch, stackedOn: start.stackedOn, workflow, sensitive: false, existing: true, by: "scheduler", override: null, now: t });
      if (probe) claimProbe(db, account.id, runId, t);
      if (moved) appendEvent(db, { source: "daemon", kind: "sched.overflow", runId, taskId: phase.task_id, payload: { from: moved.from, to: account.id, why: moved.why, at: "phase start" }, ts: t });
      resolveItems(db, "phase_blocked", phase.task_id, "phase.started", t);
      const { no: n, of } = shownPhase(phase);
      const event = appendEvent(db, { source: "daemon", kind: "phase.started", runId, taskId: phase.task_id, payload: { plan: phase.plan_id, phase: n, of, ...(start.stackedOn ? { stacked_on: start.stackedOn } : {}) }, ts: t });
      const where = of > 1 ? `Phase ${n} of ${of} in "${phase.plan_title}"` : `Queued task "${phase.title}"`;
      const why = start.stackedOn ? `stacked on ${start.stackedOn}'s open PR` : "its blockers landed";
      openItem(db, { kind: "phase_started", eventSeq: event.seq, taskId: phase.task_id, runId, line: `${where} started by itself: ${phase.title} (${project.id}); ${why}`, now: t });
      return runId;
    });
  }

  /** A phase is ready but cannot start (no contract, Herdr down, a tangled checkout): one P1, until it starts. */
  private phaseBlocked(phase: StartablePhase, why: string): void {
    const { db, now } = this.deps;
    if (findOpenItem(db, "phase_blocked", phase.task_id)) return;
    const { no } = shownPhase(phase);
    tx(db, () => {
      const event = appendEvent(db, { source: "daemon", kind: "phase.blocked", taskId: phase.task_id, payload: { plan: phase.plan_id, phase: no, why }, ts: now() });
      openItem(db, { kind: "phase_blocked", eventSeq: event.seq, taskId: phase.task_id, line: `Phase ${no} of "${phase.plan_title}" is ready but cannot start: ${why}`, now: now() });
    });
  }

  /** Work that waits for a grant longer than wait_alert_ms: one P1 (design section 16), closed once nothing waits that long. A launch held on an untested harness version while automatic checks are on is the check's to report: its pass releases the run, its final failure opens its own P1. */
  private alerts(): void {
    const { db, now } = this.deps;
    const t = now();
    const config = this.deps.config();
    const threshold = schedTiming(config).wait_alert_ms;
    const auto = autoChecksOn(db, config);
    const checked = HARNESS_IDS.filter((h) => auto && unverifiedVersion(db, h) !== null);
    const checking = JSON.stringify(checked);
    const waitingRuns = `FROM runs r WHERE r.state NOT IN ('cleaned','failed','cancelled') AND r.held_at IS NULL
           AND (r.stage_state = 'waiting' OR r.pending_launch IS NOT NULL) AND (r.pending_launch IS NOT NULL OR r.liveness != 'dead') AND r.waiting_since IS NOT NULL
           AND NOT (r.pending_launch IS NOT NULL AND r.harness IN (SELECT value FROM json_each(?1)))`;
    const oldest = db.query(`SELECT r.task_id, r.waiting_since ${waitingRuns} ORDER BY r.waiting_since LIMIT 1`).get(checking) as { task_id: string; waiting_since: number } | null;
    const open = findOpenItem(db, "capacity_wait", null);
    if (oldest && t - oldest.waiting_since >= threshold) {
      if (open) return;
      // Every run waiting that long already has its own item from the wait registry (src/reconcile/waits.ts), or one another open item still carries: no second P1.
      const uncoveredRuns = (
        db
          .query(
            `SELECT COUNT(*) AS n ${waitingRuns} AND r.waiting_since <= ?2 AND NOT EXISTS (SELECT 1 FROM waits w WHERE w.key = 'run:' || r.id AND w.item_id IS NOT NULL
               AND (w.item_id NOT LIKE 'covered:%' OR EXISTS (SELECT 1 FROM items i WHERE i.id = substr(w.item_id, 9) AND i.state IN ('open','presented'))))`,
          )
          .get(checking, t - threshold) as { n: number }
      ).n;
      if (uncoveredRuns === 0) return;
      const count = (db.query(`SELECT COUNT(*) AS n ${waitingRuns} AND r.waiting_since <= ?2`).get(checking, t - threshold) as { n: number }).n;
      const verify = queuedRequests(db)[0] ?? null;
      const host = hostState(db);
      const untested = HARNESS_IDS.filter((h) => !checked.includes(h)).map((h) => [h, unverifiedVersion(db, h)] as const).find(([, v]) => v !== null);
      const paused = pausedAccounts(db, t);
      const low = heldQuotaAccounts(db);
      const signedOut = signedOutAccounts(db);
      const why =
        host && !host.ok
          ? `host check: ${host.reason}`
          : paused.length > 0
            ? `the usage limit on ${paused.join(", ")}`
            : low.length > 0
              ? `the quota floor on ${low.join(", ")}`
              : signedOut.length > 0
                ? `${signedOut.join(", ")} signed out`
                : untested
                  ? `${untested[0]} ${untested[1]} has no passing contract, or full capacity pools`
                  : "full capacity pools";
      const verifyPart = verify ? `; oldest queued verify ${verify.id}${verify.task_id ? ` (${verify.task_id})` : ""} ${Math.round((t - verify.requested_at) / 60_000)}m` : "";
      tx(db, () => {
        const event = appendEvent(db, {
          source: "daemon",
          kind: "sched.waiting",
          taskId: oldest.task_id,
          payload: { runs: count, oldest_ms: t - oldest.waiting_since, verify: verify?.id ?? null, verify_ms: verify ? t - verify.requested_at : null, why },
          ts: t,
        });
        openItem(db, { kind: "capacity_wait", eventSeq: event.seq, line: `${count} run(s) waiting over ${Math.round(threshold / 60_000)}m for capacity (${why}); oldest ${taskTitle(db, oldest.task_id)}${verifyPart}; flowryn capacity`, now: t });
      });
    } else if (open) {
      tx(db, () => {
        appendEvent(db, { source: "daemon", kind: "sched.waiting_cleared", payload: { item: open.id }, ts: t });
        resolveItems(db, "capacity_wait", null, "nothing waits that long", t);
      });
    }
  }

  /**
   * Parked work beside free worker slots (src/attention/parked-work.ts): pauses parked as long as a wait the capacity
   * alert reports, and news no more often than that either. Slots are not free while the host check holds grants.
   */
  private async parkedWork(): Promise<void> {
    const { db } = this.deps;
    const t = this.deps.now();
    const config = this.deps.config();
    const capacity = capacityConfig(config);
    const cap = capacity.pools[WORKER_POOL] ?? 0;
    const unleased = Math.max(0, cap - (liveCounts(db)[WORKER_POOL] ?? 0));
    if (!parkedWorkDue(db, unleased)) return;
    const { wait_alert_ms } = schedTiming(config);
    const parked = resumableParks(db, t, wait_alert_ms);
    // The host is sampled (on the grant's cache) only when there is parked work to report.
    const free = unleased > 0 && parked.length > 0 && (await this.hostVerdict(capacity.host)).ok ? unleased : 0;
    tx(db, () => syncParkedWork(db, { parked, free, cap, now: t, quietMs: wait_alert_ms }));
  }
}

/**
 * What one grant pass reads once: the host check, each account's sign-in, and
 * the clock its usage gates are read at. One clock for the whole pass, so a
 * pause that expires while the pass awaits one run's checks never hands its
 * probe to a later run in the same pass while an older one was held: the
 * oldest waiting run probes on the next pass.
 */
interface GrantPass {
  host: HostVerdict | null;
  signIns: Map<string, Promise<string | null>>;
  at: number;
}

function newPass(at: number): GrantPass {
  return { host: null, signIns: new Map(), at };
}

/**
 * A held fresh launch moves to an overflow account: the run's account, and
 * the model and effort looked up again on it (the task's own choice goes
 * with the run). Call inside the grant's transaction.
 */
function overflowRun(db: Db, config: FlowrynConfig, run: RunWithPolicy, from: string, to: Account, why: string, now: number): void {
  const stage = positionOf(db, run, run.kind).stage;
  const choice = resolveModelChoice(config, { pins: { model: run.model_pin, effort: run.effort_pin }, workflow: currentWorkflow(config, run.workflow), account: to, stage });
  db.query("UPDATE runs SET account = ?2, model = ?3, effort = ?4, updated_at = ?5 WHERE id = ?1").run(run.id, to.id, choice.model, choice.effort, now);
  appendEvent(db, { source: "daemon", kind: "sched.overflow", runId: run.id, taskId: run.task_id, payload: { from, to: to.id, why, at: "grant", ...choice }, ts: now });
}
