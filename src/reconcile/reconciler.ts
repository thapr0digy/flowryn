import { realpathSync } from "node:fs";
import type { Timing } from "../config/workers.ts";
import type { Db } from "../db/db.ts";
import { tx } from "../db/db.ts";
import { appendEvent } from "../db/events.ts";
import { findOpenRunItem, resolveRunItems } from "../attention/items.ts";
import { identityOf } from "../lifecycle/control.ts";
import { getRun, isTerminal, openRunItemOnce, openRuns, recordEvidence, setLiveness, startedSince, taskTitle, type Liveness, type RunRow } from "../lifecycle/runs.ts";
import { observedTransition, observeLiveness } from "../lifecycle/observed.ts";
import { claimAutoResume, deathFacts, deferAutoResume } from "../lifecycle/auto-resume.ts";
import { flagUnackedSteers, unackedSteers, type MessageRow, type SteerBus } from "../lifecycle/steers.ts";
import { RUN_TOKEN, TerminalError, type PaneProcesses, type TerminalRuntime } from "../runtime/terminal.ts";
import { hostOf, type HostKey } from "../runtime/terminal-backend.ts";
import { aliveOrUnknown, type PsRunner } from "../runtime/proc.ts";
import { openDivergence } from "./divergence.ts";
import { clearPrompt, idleByDesign, openBlockedPrompt } from "../lifecycle/prompt-wedge.ts";
import { idleAlertDue, idleAlertLine, idleEpisodeStart, waitingOnOthers } from "../lifecycle/idle-alert.ts";
import { reminderIgnored } from "../lifecycle/turn-end-guard.ts";
import { staleHooksDue } from "../lifecycle/stale-hooks.ts";
import { describeJobs, runningBackgroundJobs } from "../lifecycle/background-jobs.ts";
import { carryIdleSteer, idleCarryBlocker } from "../lifecycle/idle-carry.ts";
import { deliveredHeadOf, NO_GIT_FACTS, readGitFacts, runIdleNudge, runKind, type GitFacts, type IdleNudgeConfig } from "../lifecycle/idle-nudge.ts";
import type { GitRunner } from "../policy/landed.ts";
import { noteHerdrUp } from "./herdr-health.ts";
import { applyDocker, listLabelled } from "./docker.ts";
import { checkInvariant } from "./invariant.ts";
import { releaseLeases, workerFreedWhileHeld } from "../sched/pools.ts";
import type { HarnessId } from "../harness/types.ts";
import type { HarnessCheck } from "../lifecycle/harness-gate.ts";
import { closeDismissedPromptExplanations, explain } from "../attention/explanations.ts";
import { heldByEscalation, latestOperation, openOperation, requestOperation, type OperationMode, type OperationRow } from "../lifecycle/operations.ts";
import { contractRevision } from "../contracts/revision.ts";

/**
 * The reconciler (design section 6): the one owner of current-state truth for
 * each run. It ranks its sources: the process table (rank 2) over harness
 * events (rank 3) over the worker's own claims (rank 4) over Herdr's agent
 * status (rank 5, a hint that only triggers a look). It writes liveness and
 * evidence; any change to runs.state it makes is one of the lifecycle
 * transitions (resume, fail) with its journal intent.
 *
 * The only automatic actions (design section 6): resume a dead run once from
 * its stored session; re-ring an unacknowledged steer (the rings themselves
 * happen in the hooks, which see a steer due again); type a due steer's
 * pointer into an idle Claude worker whose waiter is gone (idleCarry); re-arm
 * monitoring after a restart. Everything else is a pointer for the leader.
 */

export interface ReconcilerDeps {
  db: Db;
  /** The host a run lives on (src/runtime/terminal-backend.ts TerminalHosts.lookup). */
  runtime(at: HostKey): TerminalRuntime | null;
  /** Every reachable host in use (TerminalHosts.openInUse): the orphan scan reads each. */
  hostsInUse(): TerminalRuntime[];
  launch(runId: string, mode: OperationMode, operation?: string): void;
  isLaunching(runId: string): boolean;
  /**
   * An open operation with no launcher on it (src/lifecycle/operation-recovery.ts):
   * a cancel is driven, an issued launch or resume judged against its recorded
   * candidate. Absent, such a run is left alone.
   */
  recoverOperation?(run: RunRow, op: OperationRow): Promise<unknown>;
  bus: SteerBus;
  timing(): Timing;
  log(message: string): void;
  now(): number;
  ps?: PsRunner;
  /** The docker binary for the label evidence, or null (none installed: nothing to count). */
  docker?(): string | null;
  /** Leases were released: the scheduler may grant them to waiting work. */
  released?(): void;
  /**
   * Check the installed harness version before a launch or resume (design
   * section 5), recording the P1 for an untested one; absent, every harness
   * counts as verified.
   */
  harnessGate?(harness: HarnessId): Promise<HarnessCheck>;
  /**
   * Bring the backlog snapshot up to date with the file (the watcher's check),
   * and say whether it now matches it; absent, the invariant pass is skipped.
   */
  backlogFresh?(): Promise<boolean>;
  /**
   * The idle-with-work nudge's clock ([workers] idle_nudge_min, idle_nudge_max;
   * src/lifecycle/idle-nudge.ts); absent, no worker is nudged.
   */
  idleNudge?(): IdleNudgeConfig;
  /** Git for the nudge's local ref reads (HEAD against the remote branch and the delivered head). */
  git?: GitRunner;
  /** A daemon restart is asked for or under way: its handoff owns the workers, so nobody is nudged. */
  restartBusy?(): boolean;
  /**
   * The wait registry's pass (src/reconcile/waits.ts): recover each wait past its deadline, itemize one
   * its recovery did not clear; absent, waits are not checked.
   */
  checkWaits?(): void;
}

export type PassReason = "startup" | "reconnect" | "steady" | "event" | "kick";

/** Runs in a finished-work state do not need a live worker; their death is not a failure. */
const WORK_DONE: readonly string[] = ["ready", "validating", "merging", "landed"];

/** Several husks at once at startup mean the Herdr server restarted (design section 6). */
const HUSK_RESTART_THRESHOLD = 2;

/** "idle" or "done": a run not actively mid-tool, for the dialog-gone two-pass check. */
function isSettledHerdrStatus(status: string | null): boolean {
  return status === "idle" || status === "done";
}

function realOrSelf(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

interface PassStats {
  checked: number;
  dead: number;
  resumed: number;
  reattached: number;
}

export class Reconciler {
  private readonly deps: ReconcilerDeps;
  /** Runs whose live process was matched since this daemon started: reattached once, then just watched. */
  private readonly attached = new Set<string>();
  /** Idle Claude runs seen with a due steer and no waiter: since when, over how many passes (idleCarry). */
  private readonly waiterless = new Map<string, { since: number; passes: number }>();
  private readonly queued = new Set<string>();
  private queuedAll: PassReason | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  /** The Docker label scan under way, if any (scanDockerBeside). */
  private dockerScan: Promise<void> | null = null;
  private running: Promise<void> | null = null;
  private stopped = false;

  constructor(deps: ReconcilerDeps) {
    this.deps = deps;
  }

  /**
   * No new pass after this; resolves when the pass under way (if any) has
   * ended, so the daemon closes the database only after its last use. A pass
   * stops at its next step once stopped.
   */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    while (this.running) await this.running.catch(() => undefined);
    await this.dockerScan;
  }

  /** Ask for a look at one run (or all) soon; calls within the debounce window coalesce. */
  schedule(runId?: string, reason: PassReason = "kick"): void {
    if (this.stopped) return;
    if (!runId) this.scanDockerBeside();
    if (runId) this.queued.add(runId);
    else this.queuedAll = this.queuedAll ?? reason;
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flush();
    }, 50);
  }

  /** A Herdr event names a pane; events carry no revision (M0 h01), so the run behind it is re-read. */
  onPane(paneId: string): void {
    const row = this.deps.db.query(`SELECT id FROM runs WHERE pane_id = ?1 AND state NOT IN ('cleaned','failed','cancelled')`).get(paneId) as { id: string } | null;
    if (row) this.schedule(row.id, "event");
  }

  private async flush(): Promise<void> {
    if (this.running) {
      await this.running;
      if (this.queued.size > 0 || this.queuedAll) this.schedule();
      return;
    }
    const all = this.queuedAll;
    const ids = [...this.queued];
    this.queuedAll = null;
    this.queued.clear();
    this.running = (all ? this.pass(all) : this.passRuns(ids, "event").then(() => undefined)).finally(() => {
      this.running = null;
    });
    await this.running;
  }

  /** A full pass now, serialized with scheduled passes so no two passes ever overlap. */
  async passNow(reason: PassReason): Promise<void> {
    if (this.stopped) return;
    this.scanDockerBeside();
    this.queuedAll = this.queuedAll ?? reason;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    while (this.running) await this.running;
    if (this.queuedAll || this.queued.size > 0) await this.flush();
  }

  /** Every open run, plus the orphan scan and the steer checks. */
  async pass(reason: PassReason): Promise<void> {
    const { db, now, timing, log } = this.deps;
    const runs = openRuns(db);
    const stats = await this.passRuns(runs.map((r) => r.id), reason);
    if (this.stopped) return;
    await this.scanOrphans();
    if (this.stopped) return;
    await this.checkBacklog();
    if (this.stopped) return;
    this.checkWaits();
    tx(db, () => flagUnackedSteers(db, now(), timing()));
    for (const run of runs) if (unackedSteers(db, run.id).length > 0) this.deps.bus.notify(run.id);
    if (reason === "startup" && stats.dead >= HUSK_RESTART_THRESHOLD) {
      log(`reconcile: ${stats.dead} husks at startup; the Herdr server probably restarted`);
      tx(db, () => appendEvent(db, { source: "reconciler", kind: "herdr.restart_suspected", payload: { husks: stats.dead } }));
    }
    if (reason !== "steady" || stats.dead + stats.resumed + stats.reattached > 0) {
      log(`reconcile ${reason}: ${stats.checked} run(s), ${stats.reattached} reattached, ${stats.dead} dead, ${stats.resumed} resumed`);
    }
  }

  /** Every wait against its deadline; a throw is logged, never stops the pass. */
  private checkWaits(): void {
    if (!this.deps.checkWaits) return;
    try {
      this.deps.checkWaits();
    } catch (error) {
      this.deps.log(`reconcile: waits: ${(error as Error).stack ?? String(error)}`);
    }
  }

  private async passRuns(ids: string[], reason: PassReason): Promise<PassStats> {
    const stats: PassStats = { checked: 0, dead: 0, resumed: 0, reattached: 0 };
    for (const id of ids) {
      if (this.stopped) break;
      const run = getRun(this.deps.db, id);
      if (!run || isTerminal(run.state)) continue;
      stats.checked++;
      try {
        const outcome = await this.reconcileRun(run, reason);
        if (outcome === "dead") stats.dead++;
        if (outcome === "resumed") {
          stats.dead++;
          stats.resumed++;
        }
        if (outcome === "reattached") stats.reattached++;
      } catch (error) {
        this.deps.log(`reconcile ${id}: ${(error as Error).stack ?? String(error)}`);
      }
    }
    return stats;
  }

  /** An observed liveness, written only if the run is still the one observed (src/lifecycle/observed.ts). */
  private setLive(run: RunRow, liveness: Liveness, transition: string, detail: Record<string, unknown>): void {
    const { db, now } = this.deps;
    observeLiveness(db, run, liveness, transition, "reconciler", detail, now());
  }

  async reconcileRun(run: RunRow, reason: PassReason): Promise<"alive" | "reattached" | "dead" | "resumed" | "orphaned" | "launching" | "unknown" | "stale" | "operation"> {
    const { db, now } = this.deps;
    if (this.deps.isLaunching(run.id)) return "launching";
    // A launch, resume or cancel under way is recovered from what it recorded, before any judgement of the
    // worker: a run being cancelled is never read as dead and resumed, an issued launch never as a death.
    const open = openOperation(db, run.id);
    if (open) return this.recoverOperation(run, open);
    // An escalated launch or resume waits for you: its candidate may be alive in the pane, so nothing here judges
    // or relaunches the run. An escalated cancel's worker is the recorded one: it is still watched, never resumed.
    const held = heldByEscalation(db, run.id);
    if (held && held.kind !== "cancel") return "operation";
    // A launch the scheduler owns: waiting for its grant, or a fresh stage worker being started.
    if (run.pending_launch) return "launching";
    const runtime = this.deps.runtime(run);
    if (!runtime) {
      this.setLive(run, "unknown", "unknown", { reason: "Herdr is not configured or not reachable" });
      return "unknown";
    }
    const identity = identityOf(run);
    if (run.state === "launching" && !identity) {
      // A granted launch with no operation open. One whose start may have been sent before operations were
      // recorded (launched_at is written just before agent.start) is checked against its pane; otherwise
      // nothing was issued, and it is launched as a new operation once the harness version is verified.
      const t = now();
      const legacy = run.launched_at !== null && latestOperation(db, run.id) === null;
      const op = tx(db, () =>
        openOperation(db, run.id)
          ? null
          : requestOperation(db, {
              run,
              kind: "launch",
              mode: "fresh",
              requestedBy: "reconciler",
              source: "reconciler",
              now: t,
              ...(legacy ? { issued: { paneId: run.pane_id, issuedAt: run.launched_at!, detail: "a launch interrupted before operations were recorded" } } : {}),
            }),
      );
      return op ? this.recoverOperation(run, op) : "launching";
    }

    // Read on the host the run started on (`runtime(run)`), whatever new terminals use now: a host that does
    // not answer is unknown, never gone, so no second worker starts beside one that may still run there.
    let panes: PaneProcesses | null = null;
    try {
      panes = run.pane_id ? await runtime.processes(run.pane_id) : null;
    } catch (error) {
      if (error instanceof TerminalError) {
        this.setLive(run, "unknown", "unknown", { reason: `${hostOf(runtime) === "hc" ? "hc" : "Herdr"}: ${error.code}` });
        return "unknown";
      }
      throw error;
    }
    const hostAnsweredAt = now();
    const alive = identity ? await aliveOrUnknown(identity, this.deps.ps) : false;
    if (alive === null) {
      // ps could not read the process table: the worker is unknown this pass, never dead.
      this.setLive(run, "unknown", "unknown", { reason: "ps cannot read the process table" });
      return "unknown";
    }
    const leader = identity && panes ? panes.processes.find((p) => p.pid === identity.pid) : undefined;
    const inPane = Boolean(panes && identity && (leader || panes.foregroundGroup === identity.pid));
    const cwdMatches = !leader || leader.cwd === "" || realOrSelf(leader.cwd) === realOrSelf(run.worktree_path);
    const t = now();
    tx(db, () => {
      if (run.pane_id) noteHerdrUp(db, hostOf(runtime), "reconciler", hostAnsweredAt);
      recordEvidence(db, run.id, "process", 2, { pid: identity?.pid ?? null, alive, in_pane: inPane, pane: run.pane_id, pane_exists: panes !== null }, t);
    });

    if (alive && inPane && cwdMatches) {
      let outcome: "alive" | "reattached" = "alive";
      if (!this.attached.has(run.id)) {
        this.attached.add(run.id);
        if (reason === "startup" || reason === "reconnect") {
          outcome = "reattached";
          tx(db, () =>
            appendEvent(db, { source: "reconciler", kind: "run.reattached", runId: run.id, taskId: run.task_id, payload: { pane: run.pane_id, pid: identity!.pid, reason } }),
          );
        }
      }
      await this.liveChecks(run, runtime);
      return outcome;
    }

    if (alive && panes && !inPane && panes.foregroundGroup === null) {
      // Herdr's shell-to-job handoff reply (M0 h02) names no job: not evidence the process left the pane. Read again next pass.
      this.setLive(run, "unknown", "unknown", { reason: "Herdr: the pane has no foreground group yet" });
      return "unknown";
    }

    if (alive) {
      // The recorded process lives but not where the run says: never adopt it (design section 6).
      const summary = `run ${run.id}'s process ${identity!.pid} is alive but ${!panes ? `its pane ${run.pane_id ?? "(none)"} is gone` : !inPane ? `not in pane ${run.pane_id}` : `not in worktree ${run.worktree_path}`}`;
      const orphaned = observedTransition(db, run, "orphaned", "reconciler", t, () => {
        setLiveness(db, run, "orphaned", "reconciler", { summary }, t);
        openDivergence(db, "reconciler", { runId: run.id, taskId: run.task_id, higher: "process", lower: "run", summary }, t);
      });
      return orphaned.applied ? "orphaned" : "stale";
    }

    return this.handleDeath(run, panes, held ? "died after a cancel that could not stop it" : null);
  }

  /**
   * A run with an open operation: a cancel or an issued launch goes to its
   * recovery; a requested launch or resume that no grant holds (its grant was
   * taken, or the automatic resume claimed, and the daemon stopped before the
   * launcher claimed it) is launched under the same operation once the harness
   * version is verified. The launcher's claim re-checks the operation, so a
   * cancel that lands during the harness check wins.
   */
  private async recoverOperation(run: RunRow, op: OperationRow): Promise<"operation"> {
    const { db } = this.deps;
    if (op.kind === "cancel" || op.phase === "effect_issued") {
      if (!this.deps.recoverOperation) return "operation";
      await this.deps.recoverOperation(run, op);
    }
    const current = getRun(db, run.id);
    const requested = openOperation(db, run.id);
    if (!current || isTerminal(current.state) || !requested || requested.kind === "cancel" || requested.phase !== "requested") return "operation";
    if (current.pending_launch === requested.mode || current.pending_launch === "resume" || current.pending_launch === "fresh") return "operation";
    if (this.deps.isLaunching(run.id)) return "operation";
    if (!(await this.harnessVerified(current.harness))) return "operation";
    // Read again after the await: a cancel (or a launch) that landed meanwhile owns the run now.
    const still = openOperation(db, run.id);
    if (still?.id !== requested.id || still.phase !== "requested" || this.deps.isLaunching(run.id)) return "operation";
    this.deps.launch(run.id, requested.mode ?? (requested.kind === "resume" ? "resume" : "fresh"), requested.id);
    return "operation";
  }

  /** The harness gate before a launch this reconciler starts; a check that throws counts as unverified. */
  private async harnessVerified(harness: HarnessId): Promise<boolean> {
    return (await this.harnessCheck(harness)).state === "verified";
  }

  private async harnessCheck(harness: HarnessId): Promise<HarnessCheck> {
    if (!this.deps.harnessGate) return { harness, state: "verified", version: "unchecked", revision: contractRevision(harness) };
    try {
      return await this.deps.harnessGate(harness);
    } catch (error) {
      return { harness, state: "missing", detail: (error as Error).message };
    }
  }

  /** Liveness of a run whose process is ours and alive, and the judgment pointers (design section 6). */
  private async liveChecks(run: RunRow, runtime: TerminalRuntime): Promise<void> {
    const { db, now, timing } = this.deps;
    const t = now();
    const tm = timing();
    const launchedAt = run.launched_at ?? run.started_at;
    const started = startedSince(run, launchedAt);
    let herdrStatus: string | null = null;
    try {
      herdrStatus = run.pane_id ? await runtime.agentStatus(run.pane_id) : null;
    } catch {
      herdrStatus = null;
    }
    // Herdr's status is evidence of its moment, recorded even when a newer hook voids this pass's
    // judgments, so the dialog-gone check's two settled reads still count it. Read the previous one first.
    const previousHerdrStatus = tx(db, () => {
      const previousHerdr = db.query("SELECT value FROM run_evidence WHERE run_id = ?1 AND source = 'herdr'").get(run.id) as { value: string } | null;
      if (herdrStatus !== null) recordEvidence(db, run.id, "herdr", 5, { agent_status: herdrStatus }, t);
      return previousHerdr ? ((JSON.parse(previousHerdr.value) as { agent_status?: string }).agent_status ?? null) : null;
    });
    const gitFacts = await this.nudgeGitFacts(run, t);
    let nudged = null as MessageRow | null;
    const checked = observedTransition(db, run, "live_checks", "reconciler", t, () => {
      if (!started) {
        if (t - launchedAt >= tm.trust_wedge_ms) {
          setLiveness(db, run, "blocked_dialog", "reconciler", { since: launchedAt }, t);
          const event = appendEvent(db, { source: "reconciler", kind: "run.blocked_dialog", runId: run.id, taskId: run.task_id, payload: { waited_ms: t - launchedAt } });
          openRunItemOnce(db, "trust_dialog", run, event.seq, `Worker for ${taskTitle(db, run.task_id)} has not started ${Math.round((t - launchedAt) / 1000)}s after launch; a dialog may be blocking pane ${run.pane_id}, or its hooks may not reach Flowryn`, t);
          explainTrust(db, run, launchedAt, tm.trust_wedge_ms, t);
        } else setLiveness(db, run, "starting", "reconciler", {}, t);
        return;
      }
      const busy = run.busy_until !== null && run.busy_until > t;
      const lastHook = run.last_hook_at ?? launchedAt;
      const prompted = findOpenRunItem(db, "blocked_prompt", run.id) !== null;
      const dialogGone = herdrStatus === "working" || (isSettledHerdrStatus(herdrStatus) && isSettledHerdrStatus(previousHerdrStatus));
      if (prompted) {
        /**
         * Spike c12: Herdr reads "blocked" for exactly the duration of a
         * Claude dialog. An Esc decline interrupts the turn and fires no
         * hook afterwards, so hook activity alone would hold the item open
         * forever; agent_status leaving "blocked" means the dialog is gone,
         * so clear it and fall through to the ordinary liveness/pointer
         * logic below. "unknown" (Herdr briefly losing the pane) and null
         * (Herdr unreachable) keep holding, as does a still-open Pi prompt
         * (released by hook activity only, since Pi has no equivalent status
         * signal). "working" clears it at once (a dialog and a running tool
         * never overlap); "idle"/"done" only clear it once the previous
         * pass's recorded status was also idle/done, so a single status read
         * mid-flicker right after the Esc can't release a dialog that is
         * still actually up.
         */
        if (run.harness === "claude") {
          if (dialogGone) {
            clearPrompt(db, run, herdrStatus, "reconciler", t);
          } else return;
        } else return;
      } else if (run.harness === "claude" && dialogGone) closeDismissedPromptExplanations(db, run.id, "dialog gone", "reconciler", t);
      const leaseLapsedWithoutStop = !busy && run.idle_since === null;
      /**
       * The backstop (spike c12, Task 11): Herdr's agent_status reads
       * "blocked" throughout a Claude permission dialog and "working"
       * throughout a long tool call; they never overlap, so "blocked" alone
       * disambiguates a dialog with no screen-marker fallback needed. Pi has
       * no equivalent spike, so it keeps the more conservative "not working"
       * rule (requiring a real, non-null status so Herdr being unreachable
       * never opens a stall item), worded as a possible stall rather than a
       * confirmation.
       */
      // A worker the scheduler is replacing (a fresh stage, a relaunch, a safeguard move) is stopped by its identity: its dialog is nobody's to answer.
      const replacing = run.pending_launch === "stage" || run.pending_launch === "relaunch";
      const suspectedPrompt = !replacing && (run.harness === "claude" ? herdrStatus === "blocked" : herdrStatus !== null && herdrStatus !== "working" && herdrStatus !== "unknown");
      if ((busy || leaseLapsedWithoutStop) && run.state === "running" && t - lastHook >= tm.prompt_suspect_ms && !idleByDesign(db, run) && suspectedPrompt) {
        openBlockedPrompt(db, run, { suspected: true, screen: null, harness: run.harness as "claude" | "pi", lastHook, herdrStatus }, t);
        return;
      }
      setLiveness(db, run, busy ? "busy" : "idle", "reconciler", { lease: busy ? "held" : "expired or released" }, t);
      const waiting = !busy && waitingOnOthers(db, run);
      if (busy || waiting) resolveRunItems(db, run.id, ["worker_idle"], busy ? "busy again" : "waiting on you", t);
      const nudge = !busy && !waiting && this.deps.idleNudge ? runIdleNudge(db, run, { facts: gitFacts, config: this.deps.idleNudge(), timing: tm, restartBusy: this.deps.restartBusy?.() ?? false }, t) : null;
      nudged = nudge?.steer ?? null;
      // A nudge episode owns this idle stretch, ending in worker_stalled: the worker_idle pointer would repeat it.
      const idleFrom = !busy && !waiting && !nudge?.episodeActive && run.state === "running" && run.idle_since !== null ? idleEpisodeStart(db, run) : null;
      if (idleFrom !== null && t - idleFrom >= tm.idle_alert_ms && idleAlertDue(db, run.id, idleFrom, t, tm.idle_realert_ms)) {
        const ignored = reminderIgnored(db, run);
        const jobs = runningBackgroundJobs(db, run, t, "reconciler");
        const payload = { idle_ms: t - idleFrom, ignored_reminder: ignored, ...(jobs.length > 0 ? { background_jobs: jobs.map((j) => j.job ?? j.toolUseId) } : {}) };
        const event = appendEvent(db, { source: "reconciler", kind: "run.idle_alert", runId: run.id, taskId: run.task_id, payload });
        const why = jobs.length > 0 ? { jobs: describeJobs(jobs, t) } : { ignoredReminder: ignored };
        openRunItemOnce(db, "worker_idle", run, event.seq, idleAlertLine(taskTitle(db, run.task_id), t - idleFrom, why), t);
      }
      const stale = staleHooksDue(db, run, herdrStatus, t, tm);
      if (stale.due) {
        const event = appendEvent(db, { source: "reconciler", kind: "run.stale_hooks", runId: run.id, taskId: run.task_id, payload: { since: lastHook, quiet_from: stale.quietFrom } });
        openRunItemOnce(db, "worker_idle", run, event.seq, `Worker for ${taskTitle(db, run.task_id)} looks busy but sent no hook event for ${Math.round((t - stale.quietFrom) / 60_000)}m; possibly stuck`, t);
      }
    });
    // A newer hook, cancel or worker overtook this look: the next pass judges the idle carry on current state.
    if (!checked.applied) return;
    if (nudged) {
      this.deps.log(`reconciler: ${run.id} idle with work left; nudged with steer ${nudged.id}`);
      this.deps.bus.notify(run.id);
    }
    await this.idleCarry(run, runtime, herdrStatus, t);
  }

  /**
   * A stopped ship's local git refs, for the idle nudge's unpushed and
   * undelivered conditions: read before the observed transition (git is
   * async), only for a run that could be nudged now.
   */
  private async nudgeGitFacts(run: RunRow, t: number): Promise<GitFacts> {
    const { git, idleNudge, db } = this.deps;
    const stopped = run.state === "running" && run.idle_since !== null && !(run.busy_until !== null && run.busy_until > t);
    if (!git || !idleNudge || !stopped || runKind(db, run) !== "ship") return NO_GIT_FACTS;
    try {
      return await readGitFacts(git, run, deliveredHeadOf(db, run));
    } catch (error) {
      return { ...NO_GIT_FACTS, unknown: (error as Error).message };
    }
  }

  /**
   * A due steer for an idle Claude worker with no waiter: once that held for
   * waiter_grace_ms over at least two passes, type its pointer into the pane
   * (src/lifecycle/idle-carry.ts). A live waiter reconnecting to a restarted
   * daemon registers well within the grace and takes it instead.
   */
  private async idleCarry(run: RunRow, runtime: TerminalRuntime, herdrStatus: string | null, t: number): Promise<void> {
    const tm = this.deps.timing();
    if (idleCarryBlocker(this.deps.db, this.deps.bus, run, herdrStatus, t, tm) !== null) {
      this.waiterless.delete(run.id);
      return;
    }
    const seen = this.waiterless.get(run.id);
    if (!seen) {
      this.waiterless.set(run.id, { since: t, passes: 1 });
      // Look again once the grace is over, not only at the next steady pass.
      setTimeout(() => this.schedule(run.id), tm.waiter_grace_ms + 50).unref?.();
      return;
    }
    seen.passes += 1;
    if (seen.passes < 2 || t - seen.since < tm.waiter_grace_ms) return;
    this.waiterless.delete(run.id);
    try {
      const steer = await carryIdleSteer(this.deps, run.id, runtime);
      if (steer) this.deps.log(`reconciler: no waiter for idle run ${run.id}; typed steer ${steer}'s pointer into pane ${run.pane_id}`);
    } catch (error) {
      const detail = (error as Error).message;
      this.deps.log(`reconciler: idle carry to ${run.id} failed: ${detail}`);
      tx(this.deps.db, () => appendEvent(this.deps.db, { source: "reconciler", kind: "steer.idle_carry_failed", runId: run.id, taskId: run.task_id, payload: { detail }, ts: this.deps.now() }));
    }
  }

  /**
   * A pane with no live harness process is dead (a husk). Resume once from the
   * stored session; a second death needs you. The one resume is claimed at
   * once, but it launches only on a harness version with a passing contract
   * (design section 5): otherwise the scheduler holds it until one passes.
   * Every write here is a guarded transition: the death was observed before
   * awaits, and a newer hook, cancel or worker voids it (src/lifecycle/observed.ts).
   */
  private async handleDeath(run: RunRow, panes: PaneProcesses | null, noResume: string | null = null): Promise<"dead" | "resumed" | "stale"> {
    const { db, now } = this.deps;
    const husk = panes !== null && panes.shellPid !== null && panes.foregroundGroup === panes.shellPid;
    // A held run's idle worker was retired on its freed slot: `flowryn release` resumes it through a grant.
    const retiredWhileHeld = run.held_at !== null && workerFreedWhileHeld(db, run.id);
    const exitedWaiting = WORK_DONE.includes(run.state) || retiredWhileHeld;
    const resumeDue = noResume === null && !exitedWaiting && run.resume_count === 0 && run.agent_session !== null;
    const gate = resumeDue ? await this.harnessCheck(run.harness) : null;
    if (gate && gate.state !== "verified") return this.deferResume(run, gate, husk);
    const t = now();
    if (exitedWaiting) {
      const exited = observedTransition(db, run, "exited_after_delivery", "reconciler", t, () => {
        setLiveness(db, run, "dead", "reconciler", { reason: retiredWhileHeld ? "the worker was retired while held" : "the worker exited after delivering", husk }, t);
        resolveRunItems(db, run.id, ["blocked_prompt", "safeguard_held"], "run.died", t);
        // Its pane holds no live worker any more; a declined delivery resumes it through the scheduler.
        return releaseLeases(db, run.id, run.task_id, { keepWorker: false }, "the worker exited", t);
      });
      if (!exited.applied) return "stale";
      if (exited.value.length > 0) this.deps.released?.();
      return "dead";
    }
    if (resumeDue) {
      const operation = claimAutoResume(db, run, husk, t);
      if (!operation) return "stale";
      this.attached.delete(run.id);
      this.deps.launch(run.id, "resume", operation);
      return "resumed";
    }
    const died = observedTransition(db, run, "died", "reconciler", t, () => {
      const changed = setLiveness(db, run, "dead", "reconciler", { reason: noResume ?? (run.resume_count > 0 ? "died again after its automatic resume" : "no session to resume"), husk }, t);
      resolveRunItems(db, run.id, ["blocked_prompt", "safeguard_held"], "run.died", t);
      // Nothing holds a slot for a dead worker (design section 11); `flowryn resume` asks for them again.
      const released = releaseLeases(db, run.id, run.task_id, { keepWorker: false }, "the worker died", t);
      if (released.length > 0 && run.stage_state === "active") db.query("UPDATE runs SET stage_state = 'waiting', waiting_since = NULL, stage_note = NULL WHERE id = ?1").run(run.id);
      if (changed) {
        const event = appendEvent(db, { source: "reconciler", kind: "run.died", runId: run.id, taskId: run.task_id, payload: { resume_count: run.resume_count, husk } });
        const item = openRunItemOnce(
          db,
          "failure_needs_you",
          run,
          event.seq,
          `Worker for ${taskTitle(db, run.task_id)} ${noResume ?? `died${run.resume_count > 0 ? " again after its automatic resume" : ""}`}; flowryn resume ${run.task_id} or flowryn cancel ${run.task_id}`,
          t,
        );
        explain(db, {
          run,
          kind: "resume",
          rule: "resume.refused",
          reason: noResume ? `the worker ${noResume}` : run.resume_count > 0 ? "the worker died again after its one automatic resume; no second one" : "the worker died with no session to resume",
          facts: deathFacts(run, husk, t),
          unblock: [
            { by: "leader", action: `flowryn resume ${run.task_id}` },
            { by: "leader", action: `flowryn cancel ${run.task_id}` },
          ],
          itemId: item ?? findOpenRunItem(db, "failure_needs_you", run.id)?.id ?? null,
          source: "reconciler",
          now: t,
        });
      }
      return released.length > 0;
    });
    if (!died.applied) return "stale";
    if (died.value) this.deps.released?.();
    return "dead";
  }

  /** The one resume, claimed now and held by the scheduler until the harness version passes its contract suite. */
  private deferResume(run: RunRow, gate: Exclude<HarnessCheck, { state: "verified" }>, husk: boolean): "dead" | "stale" {
    const why = deferAutoResume(this.deps.db, run, gate, husk, this.deps.now());
    if (why === null) return "stale";
    this.attached.delete(run.id);
    this.deps.log(`reconcile ${run.id}: the worker died; its resume waits: ${why}`);
    this.deps.released?.();
    return "dead";
  }

  /** The invariant pass (design section 8), on a backlog snapshot known to match the file. */
  private async checkBacklog(): Promise<void> {
    const { db, now, log } = this.deps;
    if (!this.deps.backlogFresh) return;
    try {
      if (!(await this.deps.backlogFresh())) return;
    } catch (error) {
      log(`reconcile: the backlog could not be read for the invariant pass: ${(error as Error).message}`);
      return;
    }
    if (this.stopped) return;
    const result = tx(db, () => checkInvariant(db, now()));
    if (result && result.opened.length + result.resolved.length > 0) {
      log(`reconcile: invariant: ${result.opened.length} divergence(s) opened (${result.opened.join(",") || "-"}), ${result.resolved.length} settled (${result.resolved.join(",") || "-"})`);
    }
  }

  /**
   * Every full pass asked for reads Docker's labels beside the run pass, not after it: the pass reads each open run's pane
   * and process in turn, which with a full fleet on a loaded host takes longer than a tick, and the scan needs
   * none of it. One scan at a time; a request that finds one under way skips.
   */
  private scanDockerBeside(): void {
    if (this.dockerScan) return;
    this.dockerScan = this.scanDocker()
      .catch((error: unknown) => this.deps.log(`reconcile: docker: ${(error as Error).stack ?? String(error)}`))
      .finally(() => {
        this.dockerScan = null;
      });
  }

  /** Docker label evidence (design section 11): environments beyond a run's lease, and containers left without one. */
  private async scanDocker(): Promise<void> {
    const docker = this.deps.docker?.();
    if (!docker) return;
    const containers = await listLabelled(docker);
    if (this.stopped) return;
    if (containers === null || containers.length === 0) return;
    const findings = applyDocker(this.deps.db, containers, this.deps.now());
    if (findings.over.length + findings.leftover.length > 0) this.deps.log(`reconcile: docker: over the lease ${findings.over.join(",") || "-"}; left without one ${findings.leftover.join(",") || "-"}`);
  }

  /**
   * Pane metadata only finds candidates (design section 6): a pane labelled for
   * a run that lives elsewhere, or has no pane of record, is a divergence and
   * is left alone. A run is never adopted by label.
   */
  private async scanOrphans(): Promise<void> {
    for (const runtime of this.deps.hostsInUse()) {
      if (this.stopped) return;
      await this.scanHost(runtime);
    }
  }

  private async scanHost(runtime: TerminalRuntime): Promise<void> {
    let panes;
    try {
      panes = await runtime.snapshotPanes();
    } catch {
      return;
    }
    if (this.stopped) return;
    const { db, now } = this.deps;
    for (const pane of panes) {
      const runId = pane.tokens[RUN_TOKEN];
      if (!runId) continue;
      const run = getRun(db, runId);
      if (!run || isTerminal(run.state) || run.pane_id === pane.paneId) continue;
      tx(db, () =>
        openDivergence(
          db,
          "reconciler",
          { runId: run.id, taskId: run.task_id, higher: "run", lower: "herdr", summary: `pane ${pane.paneId} is labelled for run ${run.id}, whose pane of record is ${run.pane_id ?? "none"}; left alone` },
          now(),
        ),
      );
    }
  }
}

// --- wait explanations (docs/notes/2026-10-12-next-steps-md-wz.md) ---------------------------

/** No worker hook after the launch: a dialog (trust, login) may hold the pane, or the worker's hooks cannot reach the daemon. */
function explainTrust(db: Db, run: RunRow, launchedAt: number, wedgeMs: number, t: number): void {
  const pane = run.pane_id ?? "(none)";
  explain(db, {
    run,
    kind: "dialog",
    rule: "dialog.trust",
    reason: `the worker has not started ${Math.round(wedgeMs / 1000)}s after its launch; a dialog may hold pane ${pane}, or its hooks may not reach Flowryn`,
    facts: [
      { name: "launched", value: new Date(launchedAt).toISOString(), at: launchedAt },
      { name: "worker hooks", value: "none since the launch", at: t },
    ],
    unblock: [
      { by: "captain", action: `accept or answer the dialog in pane ${pane}` },
      { by: "flowryn", action: "clears it when any hook of the worker arrives" },
    ],
    itemId: findOpenRunItem(db, "trust_dialog", run.id)?.id ?? null,
    source: "reconciler",
    now: t,
  });
}

