import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { BuildWatcher } from "./build-watch.ts";
import { daemonConfig } from "../config/daemon.ts";
import { validationConfig } from "../config/validation.ts";
import { upkeepConfig } from "../config/upkeep.ts";
import { MergeBuilder } from "../upkeep/build.ts";
import { Upkeep } from "../upkeep/upkeep.ts";
import { CostWatch } from "../cost/watch.ts";
import { SignalWatch } from "../signal/watch.ts";
import { PolicyFollower } from "../upkeep/policy-follow.ts";
import { deliveryModes, getProject, listProjects } from "../lifecycle/projects.ts";
import { pinCallerBinary, unpinForScript } from "./caller-binary.ts";
import { BUILD_STAMP } from "../build-stamp.ts";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { loadConfig, resolveTool, type FlowrynConfig } from "../config/config.ts";
import { assertSocketPathFits, flowrynHome, runDir, socketPath, spoolDir, stateFiles } from "../config/paths.ts";
import { getMeta, integrityProblems, migrate, openDb, setMeta, tx, type Db } from "../db/db.ts";
import { appendEvent } from "../db/events.ts";
import { backupIfDue } from "../db/backup.ts";
import { Gateway } from "../api/gateway.ts";
import { ingestSpool } from "../api/spool.ts";
import { serverVerb } from "../api/registry.ts";
import type { DaemonInfo, DaemonServices } from "../api/verbs.ts";
import { Journal, pendingIntents } from "../journal/journal.ts";
import { BacklogWatcher } from "../journal/watcher.ts";
import { processRunner, type TasksAxiRunner } from "../journal/tasks-axi.ts";
import { hashFile, readSnapshot, type JournalFile } from "../journal/snapshot.ts";
import { listen, request, type Listener } from "../transport/unix.ts";
import { ensureDir } from "../util/fsx.ts";
import { tryExclusiveLock, type HeldLock } from "../util/flock.ts";
import { adoptedLine, readAdoptedMarker } from "../lifecycle/home-adopt.ts";
import { ulid } from "../util/ulid.ts";
import { PROTO, VERSION } from "../version.ts";
import { fileLogger, type Log } from "./logger.ts";
import { PING_VERB } from "./system-verbs.ts";
import { herdrConfig, TERMINAL_BACKENDS, timingConfig, workersConfig, type TerminalBackend } from "../config/workers.ts";
import { removeRunTmp, sweepRunTmp } from "../lifecycle/run-tmp.ts";
import { configSectionProblems, type ConfigStatus } from "../config/effective.ts";
import { exitRun, interruptRun, type ControlDeps } from "../lifecycle/control.ts";
import { UrgentPreempter } from "../lifecycle/urgent.ts";
import { harnessVersion, workerBinary, type FleetServices } from "../lifecycle/fleet-services.ts";
import { Launcher } from "../lifecycle/launcher.ts";
import { StageReaper } from "../lifecycle/stage-reap.ts";
import { ReviewOpener } from "../lavish/opener.ts";
import { LavishPoller } from "../lavish/poller.ts";
import { LavishDoctor } from "../lavish/recovery.ts";
import { SteerBus } from "../lifecycle/steers.ts";
import { Reconciler } from "../reconcile/reconciler.ts";
import { checkWaits } from "../reconcile/waits.ts";
import { declaresNoCi } from "../lifecycle/ci-wait.ts";
import { configureOwnedProcesses, recoverOwnedProcesses, runBounded, stopOwnedProcesses } from "../runtime/bounded.ts";
import { Operations } from "../lifecycle/operation-recovery.ts";
import { adapterFor } from "../harness/registry.ts";
import { refreshNoMistakesSettings } from "../harness/claude/nomistakes-settings.ts";
import { TerminalHosts, type HostKey } from "../runtime/terminal-backend.ts";
import { leaderTerminal, type TerminalRuntime } from "../runtime/terminal.ts";
import { hcLeaderAddresses, type LeaderSessionRow } from "../lease/lease.ts";
import { LeaderRewake } from "../leader/rewake.ts";
import { LeaderFresh } from "../leader/fresh.ts";
import { HerdrWatcher } from "../watch/herdr.ts";
import { decisionsConfig } from "../attention/decisions-policy.ts";
import { deadlineDefaults } from "../attention/deadline-defaults.ts";
import { autonomyPass } from "../attention/autonomy-pass.ts";
import { expireAutonomy } from "../policy/autonomy.ts";
import { awayConfig, leaderTiming, notificationsOff, notifyConfig, openerMode, recordingNotifierPath, reviewConfig, reviewsConfig } from "../config/leader.ts";
import { autoAway, expireAway, followConsent, scheduleAway } from "../attention/away.ts";
import type { AttentionServices } from "../attention/services.ts";
import { lsofPath } from "../policy/locks.ts";
import { NotifyPump, recordingNotify } from "../attention/notify.ts";
import { lastItemNo } from "../attention/items.ts";
import { syncOverdueTodos } from "../attention/todos-due.ts";
import { cleanupConfig, githubConfig, type GitHubConfig } from "../config/delivery.ts";
import { schedTiming } from "../config/workflows.ts";
import { GitHubForge, tokenSource } from "../forge/github.ts";
import { cleanupRun, type CleanupReport, type LandingDeps } from "../lifecycle/landing.ts";
import { getRun, runBase } from "../lifecycle/runs.ts";
import { ChallengeStore, PageCodeStore } from "../policy/approvals.ts";
import { gitLabel, gitRunner } from "../policy/git.ts";
import { HEAD_FETCH_TIMEOUT_MS } from "../policy/head-history.ts";
import type { DeliveryServices } from "../policy/services.ts";
import { DeliveryWatcher } from "../watch/delivery.ts";
import { jiraAxiPriorities } from "../watch/ticket-priority.ts";
import { trimGoCache } from "../sched/go-cache.ts";
import { Scheduler } from "../sched/scheduler.ts";
import type { SchedServices } from "../sched/services.ts";
import type { StartDeps } from "../lifecycle/dispatch.ts";
import { checkHarnessesAtStartup, gateHarness } from "../lifecycle/harness-gate.ts";
import { alertHerdrIfDue, herdrEpisode, HOST_NAMES, noteHerdrDown, noteHerdrUnused, noteHerdrUp } from "../reconcile/herdr-health.ts";
import { clearRestartFailure, failureLine, readRestartFailure } from "../service/restart-failure.ts";
import { InFlight, settleWithin, type Draining } from "./inflight.ts";
import { PENDING_POLL_MS, RestartController, buildIdOfBytes, commandOf, handoffPending, readPending, recordRestartFailure, recordRestarted, scriptSupervisor } from "./restart.ts";
import { AutoContractChecker, autoPollMs } from "../contracts/auto.ts";
import { HarnessVersionPoller } from "../contracts/version-poll.ts";
import { launchdSupervisor, plistSpecFor, selfCommand } from "../service/launchd.ts";
import { recoverVerifications, stopVerifications, verifyBuild } from "../verify/runner.ts";
import { stopValidators, validatorPass } from "../attention/gate-validator.ts";
import { evidencePass } from "../attention/evidence-pass.ts";
import { awayMergePass } from "../attention/away-merge.ts";
import { askRoot, drainAsks, recoverAsks, resetAskRunner, stopAsks, type AskDeps } from "../ask/runner.ts";
import { drainPanels, recoverPanels, resetPanelRunner, stopPanels, type PanelDeps } from "../panel/runner.ts";
import { pushAfterLanding, verifyConfig } from "../verify/config.ts";
import { projectReprover } from "../verify/reprove.ts";
import { verifyPolicyId } from "../verify/policy.ts";
import { drainVerifyQueue, verifyRoot } from "../verify/start.ts";
import { adoptLegacyScope } from "../leader/scope.ts";
import { refreshScopeGuard } from "../leader/scope-guard.ts";
import { AutoMerger, startAutoMerge, startAutoVerify } from "../verify/auto-merge.ts";
import { changedInWorktree, withSharedDeadline } from "../verify/changed.ts";
import { deliveredToQueue, LANDING_NET_TIMEOUT_MS, LandingQueue } from "../verify/landing-queue.ts";
import { DashboardServer, dashboardPort } from "../dashboard/server.ts";
import { buildStatus } from "../dashboard/status.ts";

export interface DaemonOptions {
  env?: NodeJS.ProcessEnv;
  logToStderr?: boolean;
  /** Maintenance pass: spool ingest, nightly backup, idempotency sweep. */
  passMs?: number;
  watcherIntervalMs?: number;
}

const DEFAULT_PASS_MS = 60_000;
/** The attention pump: notifications, and a nudge to leader waiters when an item opens. */
const ATTENTION_TICK_MS = 1_000;
/** How often a missing terminal host (Herdr's socket) is looked up again by a read; the event watchers retry on their own backoff. */
const HOST_RETRY_MS = 30_000;
const TOOL_TIMEOUT_MS = 10_000;
const SHUTDOWN_GRACE_MS = 12_000;
/** The daemon's own external commands still running at its stop get this long after SIGTERM. */
const OWNED_STOP_GRACE_MS = 2_000;

class StartupRefused extends Error {}

function say(message: string): void {
  process.stderr.write(`flowrynd: ${message}\n`);
}

async function runTool(path: string | null, args: string[], cwd?: string) {
  if (!path) return { exitCode: 127, stdout: "", stderr: "tool not found" };
  const result = await runBounded([path, ...args], { label: gitLabel(args), cwd, timeoutMs: TOOL_TIMEOUT_MS, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
  return { exitCode: result.code, stdout: result.stdout, stderr: result.stderr };
}

function ownedName(p: { pid: number; label: string }): string {
  return `${p.label} (pid ${p.pid})`;
}

/**
 * Startup: end the external commands a force-killed daemon left running (by
 * their recorded identity), and record what was ended, what could not be,
 * and any ledger entry that cannot be read (kept for the next start).
 */
async function recoverOwned(db: Db, dir: string, log: Log): Promise<void> {
  try {
    const found = await recoverOwnedProcesses(dir);
    if (found.ended.length + found.failed.length + found.unreadable.length + found.discarded.length === 0) return;
    if (found.ended.length > 0) log(`owned: ended ${found.ended.map(ownedName).join(", ")}, left running by the last daemon`);
    if (found.failed.length > 0) log(`owned: could not end ${found.failed.map((f) => `${ownedName(f)}: ${f.detail}`).join("; ")}; kept, and checked again at the next start`);
    if (found.unreadable.length > 0) log(`owned: cannot read ${found.unreadable.join(", ")}; kept`);
    if (found.discarded.length > 0) log(`owned: removed torn writes ${found.discarded.join(", ")}`);
    tx(db, () =>
      appendEvent(db, { source: "daemon", kind: "daemon.owned_recovery", payload: { ended: found.ended, failed: found.failed, unreadable: found.unreadable, discarded: found.discarded } }),
    );
  } catch (error) {
    log(`owned: startup recovery failed: ${(error as Error).message}`);
  }
}

/** Is some daemon already answering on this socket? A 300 ms probe, like a hook's. */
async function socketAnswers(path: string): Promise<boolean> {
  try {
    await request(path, { proto: PROTO, ulid: ulid(), verb: PING_VERB, args: {} }, { connectMs: 300, replyMs: 2_000 });
    return true;
  } catch {
    return false;
  }
}

/** The database's instance id, minted on first start; call inside the daemon.started transaction. */
function ensureInstanceId(db: Db): string {
  const existing = getMeta(db, "instance_id");
  if (existing) return existing;
  const id = randomBytes(8).toString("hex");
  setMeta(db, "instance_id", id);
  return id;
}

function missingTools(config: FlowrynConfig): string[] {
  return Object.entries(config.tools)
    .filter(([, path]) => path && !existsSync(path))
    .map(([name, path]) => `${name}=${path}`);
}

/**
 * Run flowrynd in the foreground until SIGTERM, SIGINT or `flowryn daemon
 * stop`. Startup follows design section 6: exclusive flock on the state
 * directory, exclusive socket bind, migrations, intent replay, spool ingest;
 * then the backlog watcher and the steady-state loop. Resolves with the exit
 * code.
 */
/**
 * This daemon's build id, from the bytes it hashes once; a compiled daemon
 * also pins them for its callers (src/daemon/caller-binary.ts). If pinning
 * fails, the link goes, so callers fall back to the installed binary rather
 * than an older pinned build. A development command has no build.
 */
function pinOwnBuild(stateDir: string, command: readonly string[], log: Log): string | null {
  if (command.length !== 1) return null;
  let bytes: Uint8Array;
  try {
    bytes = readFileSync(command[0]!);
  } catch (error) {
    log(`build: cannot read ${command[0]}: ${(error as Error).message}`);
    return null;
  }
  const build = buildIdOfBytes(bytes);
  try {
    pinCallerBinary(stateDir, build, bytes);
  } catch (error) {
    log(`caller binary: not pinned, callers run ${command[0]}: ${(error as Error).message}`);
    try {
      unpinForScript(stateDir);
    } catch {
      // nothing to remove
    }
  }
  return build;
}

export async function runDaemon(options: DaemonOptions = {}): Promise<number> {
  const env = options.env ?? process.env;
  const home = flowrynHome(env);
  let lock: HeldLock | null = null;
  let db: Db | null = null;
  let listener: Listener | null = null;
  let dashboard: DashboardServer | null = null;
  let boundSocket = false;
  let removeSignals: (() => void) | null = null;
  let ownsProcesses = false;
  // Work outlived the shutdown grace: it may still query, so the database is left for the exit to close.
  let keepDbOpen = false;
  const sock = socketPath(home, env);
  // A home adopted into another (flowryn home adopt) stays an archive: a clean exit, so launchd leaves it stopped.
  const adopted = readAdoptedMarker(home);
  if (adopted) {
    say(adoptedLine(home, adopted));
    return 0;
  }

  try {
    let config = loadConfig(home).config;
    const sectionProblems = configSectionProblems(config, env);
    if (sectionProblems.length > 0) throw new StartupRefused(`config.toml: ${sectionProblems.join("; ")}`);
    // What `flowryn config` reports as this daemon's accepted configuration (daemon.config).
    let configStatus: ConfigStatus = { loaded_at: Date.now(), reload: null };
    ensureDir(config.state_dir, 0o700);
    ensureDir(config.data_dir, 0o700);
    ensureDir(runDir(home), 0o700);
    const files = stateFiles(config.state_dir);

    lock = tryExclusiveLock(files.lock);
    if (!lock) throw new StartupRefused(`another flowrynd holds ${files.lock}; only one daemon may own a state directory`);
    assertSocketPathFits(sock);
    if (existsSync(sock)) {
      if (await socketAnswers(sock)) throw new StartupRefused(`another daemon already answers on ${sock}`);
      unlinkSync(sock); // stale: left by a daemon that died without cleaning up
    }

    const log: Log = fileLogger(files.logs, options.logToStderr ?? false);
    db = openDb(files.db, { onSlowStatement: log });
    const problems = integrityProblems(db);
    if (problems.length > 0) {
      log(`integrity check failed: ${problems.join("; ")}`);
      throw new StartupRefused(`flowryn.db failed its integrity check (${problems[0]}); restore it with: flowryn doctor --restore`);
    }
    const migrated = migrate(db);
    const database = db;
    const projectProblems = configSectionProblems(config, env, deliveryModes(database));
    if (projectProblems.length > 0) throw new StartupRefused(`config.toml: ${projectProblems.join("; ")}`);
    // Before any pipeline: a config.yaml that names the file makes no-mistakes' claude fail while it is missing.
    const refreshNmSettings = (): void => refreshNoMistakesSettings(config, database, log, env);
    refreshNmSettings();
    const build = pinOwnBuild(config.state_dir, selfCommand(), log);
    const commit = BUILD_STAMP?.commit ?? null;
    const startedAt = Date.now();
    const { instance, restarted } = tx(database, () => {
      const id = ensureInstanceId(database);
      appendEvent(database, { source: "daemon", kind: "daemon.started", payload: { pid: process.pid, version: VERSION, proto: PROTO, build, commit, migrated, instance: id } });
      // Leases and sessions from before scopes join [scopes] default (src/leader/scope.ts).
      adoptLegacyScope(database, config, startedAt);
      // A restart the old daemon asked for: record who asked, with the build before and after.
      return { instance: id, restarted: recordRestarted(database, { pid: process.pid, version: VERSION, proto: PROTO, build, commit }, startedAt) };
    });
    // This daemon owns its external commands from here (process groups and the ledger); first, end what the last one left.
    // Before the reconciler's first pass, where launch/resume/cancel operations recover: a relaunch's
    // `git worktree add` then never races a git the last daemon left holding the worktree's locks.
    const ownedDir = join(config.state_dir, "owned");
    await recoverOwned(database, ownedDir, log);
    configureOwnedProcesses({ dir: ownedDir, log });
    ownsProcesses = true;

    const journalFiles = (): Record<JournalFile, string> => ({ backlog: config.tasks.backlog, todos: config.tasks.todos });
    const runner = (): TasksAxiRunner | null => {
      const tasksAxi = resolveTool(config, "tasks_axi");
      return tasksAxi && existsSync(tasksAxi) ? processRunner(tasksAxi, resolveTool(config, "node")) : null;
    };
    const journal = new Journal({ db: database, files: journalFiles, runner, log });
    const watcher = new BacklogWatcher({ db: database, journal, files: journalFiles, runner, log, intervalMs: options.watcherIntervalMs });

    let resolveReady!: () => void;
    const ready = new Promise<void>((resolve) => {
      resolveReady = resolve;
    });
    let stopRequested: ((reason: string) => void) | null = null;
    const stopped = new Promise<string>((resolve) => {
      stopRequested = resolve;
    });
    // Installed before any startup work, so a stop during a slow startup is still a clean exit 0.
    const onSignal = (signal: NodeJS.Signals) => stopRequested?.(signal);
    // SIGHUP too: unhandled, it kills the process (exit 129). A raw one sent before the reload below is in place
    // (it is, before the socket serves a verb) is remembered and applied when it is installed.
    let reload: (() => void) | null = null;
    let hupDuringStartup = false;
    const onHup = () => {
      if (reload) reload();
      else hupDuringStartup = true;
    };
    process.on("SIGTERM", onSignal);
    process.on("SIGINT", onSignal);
    process.on("SIGHUP", onHup);
    removeSignals = () => {
      process.off("SIGTERM", onSignal);
      process.off("SIGINT", onSignal);
      process.off("SIGHUP", onHup);
    };
    const info: DaemonInfo = { pid: process.pid, version: VERSION, proto: PROTO, instance, startedAt, execPath: process.execPath, build, commit, socket: sock, stateDir: config.state_dir };

    // M2: the terminal runtime ([workers] terminal), launcher and reconciler (design sections 5 and 6).
    // Every host in use: the global one, each project's own (docs/notes/2026-12-14-opt-in-live-db.md) and the ones
    // live runs are on. A run is always reached on its own host (`runtime(run)`); a project's next terminal on its project's.
    // hc may read and type into one kind of the user's own terminals: an open leader session's (docs/notes/2026-12-14-leader-on-hc-sn.md).
    const hosts = new TerminalHosts({ db: database, config: () => config, log, retryMs: HOST_RETRY_MS, now: Date.now, leaders: () => hcLeaderAddresses(database) });
    for (const backend of hosts.inUse()) if (!(await hosts.resolve(backend))) log(`${backend}: not available; workers cannot start on it until it is`);
    const runtime = (at: HostKey): TerminalRuntime | null => hosts.lookup(at);
    // Herdr shows notifications (herdr-core has none): the notifier uses Herdr's host, looked up again at most every
    // HOST_RETRY_MS while it is missing. A leader's rewake and fresh conversation use its own terminal's host.
    const herdrRuntime = (): TerminalRuntime | null => hosts.host("herdr");
    herdrRuntime();
    const leaderRuntime = (session: LeaderSessionRow): TerminalRuntime | null => (session.pane_id ? hosts.host(leaderTerminal(session.pane_id).host) : null);
    const bus = new SteerBus();
    const timing = () => timingConfig(config);
    const git = (args: string[], cwd?: string) => runTool(resolveTool(config, "git"), args, cwd);
    let reconciler: Reconciler | null = null;
    let scheduler: Scheduler | null = null;
    // A no_ci project's checks get NO_CI_CHECKS_WAIT_MS: its default branch's .no-mistakes.yaml, read through bounded git by the auto-merger, kept a minute; the wait registry uses the same reading.
    const noCiRead = new Map<string, { at: number; value: boolean }>();
    const launcher = new Launcher({
      db: database,
      config: () => config,
      runtime,
      log,
      now: Date.now,
      git,
      gitTimeoutMs: TOOL_TIMEOUT_MS,
      flowrynBin: async () => workerBinary(config.state_dir),
      socketPath: sock,
      home,
      refreshNoMistakesSettings: refreshNmSettings,
      onSettled: (runId) => {
        bus.notify(runId);
        reconciler?.schedule(runId);
        // A launch that failed released its slots; a stage worker that started may free the queue.
        scheduler?.kick();
      },
    });
    const control: ControlDeps = { db: database, runtime, bus, timing, now: Date.now };
    const urgent = new UrgentPreempter({ db: database, timing, now: Date.now, runtime, interrupt: (runId) => interruptRun(control, runId, undefined, { recordRefusal: false }), log });
    // Launch, resume and cancel as operations (docs/notes/2026-10-13-next-steps-md-rz.md).
    const operations = new Operations({
      db: database,
      runtime,
      timing,
      now: Date.now,
      log,
      exitRun: (runId) => exitRun(control, runId),
      cancelled: async (runId) => {
        bus.forget(runId);
        scheduler?.kick();
        const run = getRun(database, runId);
        const host = run ? runtime(run) : null;
        if (run?.workspace_id && host) await host.closeWorkspace(run.workspace_id).catch(() => undefined);
      },
      matchesHarness: (harness) => {
        const binary = resolveTool(config, harness);
        return binary ? (p) => adapterFor(harness).matchesProcess(p, binary) : null;
      },
      isLaunching: (runId) => launcher.isActive(runId),
    });
    const fleet: FleetServices = {
      runtime,
      hcSocket: () => hosts.host("hc")!.endpoint!.slice("hc:".length),
      bus,
      timing,
      launch: (runId, mode, operation) => launcher.start(runId, mode, operation),
      driveCancel: (operation) => operations.driveCancel(operation),
      isLaunching: (runId) => launcher.isActive(runId),
      flowrynBin: async () => workerBinary(config.state_dir),
      harnessVersion,
      exitRun: (runId) => exitRun(control, runId),
      interruptRun: async (runId, waitMs) => {
        const result = await interruptRun(control, runId, waitMs);
        // No hook follows an interrupt (M0 c04): the tools it cut end here.
        if (result.ok) urgent.tools.clear(runId);
        return result;
      },
      reconcile: (runId) => reconciler?.schedule(runId),
      turnEndGuard: () => workersConfig(config).turn_end_guard,
      continuations: new Map(),
      urgent,
    };
    // Set once the restart controller exists below; until then a nudge waits, as during a handoff.
    let restartBusyNow: () => boolean = () => true;
    reconciler = new Reconciler({
      db: database,
      runtime,
      hostsInUse: () => hosts.openInUse(),
      launch: (runId, mode, operation) => launcher.start(runId, mode, operation),
      recoverOperation: (run, op) => operations.recover(run, op),
      isLaunching: (runId) => launcher.isActive(runId),
      bus,
      timing,
      log,
      now: Date.now,
      docker: () => resolveTool(config, "docker"),
      released: () => scheduler?.kick(),
      harnessGate: (harness) => gateHarness(database, config, harness, harnessVersion, "reconciler", "resume", Date.now),
      idleNudge: () => {
        const workers = workersConfig(config);
        return { firstMs: workers.idle_nudge_min * 60_000, max: workers.idle_nudge_max };
      },
      git: gitRunner(resolveTool(config, "git") ?? "git", 30_000),
      restartBusy: () => restartBusyNow(),
      // The invariant pass judges the snapshot only once it matches the file: a hand edit is diffed first.
      backlogFresh: async () => {
        await watcher.refreshIfIdle("backlog");
        if (journal.locks.isHeld("backlog")) return false;
        const snapshot = readSnapshot(database, "backlog");
        return snapshot !== null && snapshot.contentHash === hashFile(config.tasks.backlog);
      },
      checkWaits: () => {
        const outcome = checkWaits({ db: database, config: () => config, now: Date.now, kickScheduler: () => scheduler?.kick(), kickAutoMerger: () => autoMerger?.kick(), noCi: (projectId) => noCiRead.get(projectId)?.value ?? false });
        if (outcome.recovered.length + outcome.itemized.length > 0) log(`waits: recovered ${outcome.recovered.join(", ") || "none"}; itemized ${outcome.itemized.join(", ") || "none"}`);
      },
    });
    // One event subscription per host in use, kept in step with the config (a reload) and live runs (each steady pass).
    const hostWatchers = new Map<TerminalBackend, HerdrWatcher>();
    const watchHost = (backend: TerminalBackend): HerdrWatcher =>
      new HerdrWatcher({
        runtime: () => hosts.host(backend),
        resolve: async () => (await hosts.resolve(backend)) !== null,
        onPane: (paneId) => reconciler?.onPane(paneId),
        onConnected: (first) => {
          if (tx(database, () => noteHerdrUp(database, backend, "herdr", Date.now()))) log(`${backend}: reachable again`);
          reconciler?.schedule(undefined, first ? "startup" : "reconnect");
          // Launches deferred while the host was away go now.
          scheduler?.kick();
        },
        // Design section 16: a host unreachable is one P1 per episode, once it matters.
        onDown: (reason) =>
          tx(database, () => {
            noteHerdrDown(database, backend, reason, "herdr", Date.now());
            alertHerdrIfDue(database, backend, herdrConfig(config).unreachable_alert_ms, Date.now());
          }),
        log,
      });
    let watchersStopped = false;
    const syncWatchers = async (): Promise<void> => {
      if (watchersStopped) return;
      const used = new Set(hosts.inUse());
      for (const backend of TERMINAL_BACKENDS) {
        if (used.has(backend)) continue;
        const hostWatcher = hostWatchers.get(backend);
        if (hostWatcher) {
          hostWatcher.stop();
          hostWatchers.delete(backend);
          log(`${backend}: no longer in use; its event subscription stopped`);
        }
        if (tx(database, () => noteHerdrUnused(database, backend, "herdr", Date.now()))) log(`${backend}: no longer in use; its outage ended`);
      }
      const started: Promise<void>[] = [];
      for (const backend of used) {
        if (hostWatchers.has(backend)) continue;
        const hostWatcher = watchHost(backend);
        hostWatchers.set(backend, hostWatcher);
        started.push(hostWatcher.start());
      }
      await Promise.all(started);
    };

    // M3: leader waiters, the leader clocks and notifications (design sections 9 and 10).
    const recorder = recordingNotifierPath(env);
    // Work started from a timer; shutdown lets it end before it closes the database (src/daemon/inflight.ts).
    const inflight = new InFlight();
    const notifyPump = new NotifyPump({
      db: database,
      config: () => config,
      runtime: herdrRuntime,
      now: Date.now,
      log,
      off: () => notificationsOff(env),
      env,
      cwd: home,
      ...(recorder ? { macos: recordingNotify(recorder), macosRecords: true } : {}),
    });
    if (notificationsOff(env)) log("notify: off (FLOWRYN_NOTIFY=off or FLOWRYN_NOTIFIER=null): notifications are recorded, none is delivered");
    else if (recorder) log(`notify: the macOS channel records to ${recorder} (FLOWRYN_NOTIFIER)`);
    const attention: AttentionServices = {
      bus: new SteerBus(),
      timing: () => leaderTiming(config),
      notify: () => notifyConfig(config),
      kick: () => void inflight.track(notifyPump.tick()),
      notifyTest: () => inflight.track(notifyPump.testCommand()),
      lsof: lsofPath,
      turnOffsets: new Map(),
    };

    // M4: the forge, cleanup and the delivery watchers (design sections 4, 7 and 14).
    const github = (): GitHubConfig => githubConfig(config);
    let forgeCache: { key: string; forge: GitHubForge } | null = null;
    const forge = (): GitHubForge => {
      const g = github();
      const key = `${g.api_url} ${g.web_url} ${g.timeout_ms} ${g.token_env.join(",")}`;
      if (!forgeCache || forgeCache.key !== key) {
        const token = tokenSource(env, g.token_env, resolveTool(config, "gh"), g.api_url, g.web_url, { log });
        forgeCache = { key, forge: new GitHubForge({ apiUrl: g.api_url, webUrl: g.web_url, token, timeoutMs: g.timeout_ms, log }) };
      }
      return forgeCache.forge;
    };
    const deliveryGit = gitRunner(resolveTool(config, "git") ?? "git", 120_000);
    const headFetchGit = gitRunner(resolveTool(config, "git") ?? "git", HEAD_FETCH_TIMEOUT_MS);
    // A run's workspace closes on the host it was recorded on; a run with one whose host is gone is an error to its caller.
    const closeRunWorkspace = async (runId: string): Promise<void> => {
      const run = getRun(database, runId);
      if (!run?.workspace_id) return;
      const host = runtime(run);
      if (!host) throw new Error("its terminal host is not reachable");
      await host.closeWorkspace(run.workspace_id);
    };
    const landingDeps: LandingDeps = {
      db: database,
      forge,
      github,
      cleanupConfig: () => cleanupConfig(config),
      git: deliveryGit,
      lsof: lsofPath,
      noMistakes: () => resolveTool(config, "no_mistakes"),
      exitWorker: async (runId) => {
        const exited = await exitRun(control, runId);
        return { ok: exited.ok, detail: exited.detail ?? exited.evidence };
      },
      closeWorkspace: closeRunWorkspace,
      treehouse: () => {
        const bin = resolveTool(config, "treehouse");
        return bin ? { bin, worktreeRoot: workersConfig(config).worktree_root } : null;
      },
      removeRunTmp: (runId) => removeRunTmp({ root: workersConfig(config).tmp_root, runId, stateDir: config.state_dir }),
      config: () => config,
      kickJournal: () => journal.kick(),
      log,
      now: Date.now,
    };
    const cleanups = new Map<string, Promise<CleanupReport>>();
    let deliveryWatcher: DeliveryWatcher | null = null;
    let autoMerger: AutoMerger | null = null;
    let upkeep: Upkeep | null = null;
    let policyFollow: PolicyFollower | null = null;
    const delivery: DeliveryServices = {
      forge,
      github,
      git: deliveryGit,
      fetchGit: headFetchGit,
      challenges: new ChallengeStore(),
      inFlight: new Set(),
      cleanup: (runId, opts) => {
        const running = cleanups.get(runId);
        if (running) return running;
        // A cleaned run released its slots and landed its task: the scheduler looks at once (design section 11).
        const attempt = cleanupRun(landingDeps, runId, opts).finally(() => {
          cleanups.delete(runId);
          scheduler?.kick();
        });
        // A landing moved a default branch: the upkeep pass syncs the checkout and builds a Flowryn merge.
        void attempt.then((report) => (report.state === "cleaned" ? upkeep?.kick() : undefined)).catch(() => undefined);
        // The merge moved main whatever the cleanup's outcome: in-flight ships may now lack its policy change.
        void attempt.finally(() => policyFollow?.kick()).catch(() => undefined);
        cleanups.set(runId, attempt);
        return attempt;
      },
      watch: () => deliveryWatcher?.kick(),
    };
    deliveryWatcher = new DeliveryWatcher({
      db: database,
      forge,
      webUrl: () => github().web_url,
      git: deliveryGit,
      headFetchGit,
      noMistakes: () => resolveTool(config, "no_mistakes"),
      jiraPriorities: (keys) => jiraAxiPriorities(resolveTool(config, "jira_axi"))(keys),
      reviewOrgs: () => reviewsConfig(config).orgs,
      nmTimeoutMs: () => cleanupConfig(config).nomistakes_timeout_ms,
      validationStuckMs: () => schedTiming(config).validation_stuck_ms,
      pollMs: () => github().poll_ms,
      ciWaitAlertMin: () => validationConfig(config).ci_wait_alert,
      inFlight: delivery.inFlight,
      cleanup: (runId) =>
        void delivery.cleanup(runId, { discardApproval: null, auto: true }).catch((error: unknown) => log(`cleanup ${runId}: ${(error as Error).stack ?? String(error)}`)),
      nudgeConflicts: () => upkeepConfig(config).nudge_conflicts,
      sendBackRed: () => upkeepConfig(config).send_back_red,
      steerReviews: () => upkeepConfig(config).steer_reviews,
      reviewReraiseMs: () => upkeepConfig(config).review_reraise_hours * 3_600_000,
      notifySteer: (runId) => bus.notify(runId),
      pushRemote: (projectId) => pushAfterLanding(config, projectId),
      kickScheduler: () => scheduler?.kick(),
      verifyPolicy: (projectId) => {
        const steps = verifyConfig(config, projectId);
        return steps ? verifyPolicyId(steps) : null;
      },
      // What the watcher read (checks, merges) may move a yolo auto-merge on.
      passed: () => autoMerger?.kick(),
      autoMerge: (run, d, now) => {
        // A queue project's carried head waits its turn in the landing queue instead.
        if (!deliveredToQueue(database, config, run, d.head, now)) startAutoMerge(database, config, run, d, now);
        else startAutoVerify(database, config, run, d, now);
      },
      log,
      now: Date.now,
    });

    // M5: the scheduler (design section 11): capacity grants, the host check and auto-dispatch.
    const startDeps: StartDeps = {
      db: database,
      config: () => config,
      runtime,
      harnessVersion,
      git: async (cwd, args) => {
        const result = await git(["-C", cwd, ...args]);
        return result.exitCode === 0 ? result.stdout.trim() : null;
      },
      now: Date.now,
    };
    // An ask the last daemon was running when it stopped: queued again once (its process group was ended above), else failed.
    try {
      resetAskRunner();
      const asks = recoverAsks(database, Date.now());
      if (asks.requeued.length + asks.failed.length > 0) log(`ask: left running by the last daemon: requeued ${asks.requeued.join(", ") || "none"}; failed ${asks.failed.join(", ") || "none"}`);
    } catch (error) {
      log(`ask: startup recovery failed: ${(error as Error).message}`);
    }
    // A review panel lens the last daemon was running: queued again once, else failed (src/panel/runner.ts).
    try {
      resetPanelRunner();
      const lenses = recoverPanels(database, Date.now());
      if (lenses.requeued.length + lenses.failed.length > 0) log(`panel: lenses left running by the last daemon: requeued ${lenses.requeued.join(", ") || "none"}; failed ${lenses.failed.join(", ") || "none"}`);
    } catch (error) {
      log(`panel: startup recovery failed: ${(error as Error).message}`);
    }
    // Asks (src/ask/): headless read-only model calls, drained by the scheduler's pass.
    const askDeps: AskDeps = { db: database, config: () => config, now: Date.now, log, startDeps, kick: () => scheduler?.kick(), root: askRoot(config) };
    // Review panels (src/panel/): fan-out stages' read-only lenses, drained by the scheduler's pass.
    const panelDeps: PanelDeps = {
      db: database,
      config: () => config,
      now: Date.now,
      log,
      startDeps,
      git: deliveryGit,
      host: async () => (await scheduler?.hostCheck()) ?? { ok: false, sample: null, reason: "the scheduler is not running", holds: [] },
      kick: () => scheduler?.kick(),
    };
    scheduler = new Scheduler({
      db: database,
      config: () => config,
      now: Date.now,
      log,
      launch: (runId, mode, operation) => launcher.start(runId, mode, operation),
      isLaunching: (runId) => launcher.isActive(runId),
      exitWorker: async (runId) => {
        const exited = await exitRun(control, runId);
        return { ok: exited.ok, detail: exited.detail ?? exited.evidence };
      },
      closeWorkspace: closeRunWorkspace,
      notify: (runId) => bus.notify(runId),
      startDeps,
      kickJournal: () => journal.kick(),
      // A verify that started or finished may move a yolo auto-merge on.
      drainVerifies: (isStopped) =>
        drainVerifyQueue({
          stopped: isStopped,
          db: database,
          git: deliveryGit,
          now: Date.now,
          log,
          root: verifyRoot(config),
          released: () => scheduler?.kick(),
          config: () => config,
          build: verifyBuild(info),
          forge,
          webUrl: () => github().web_url,
          projectPath: (projectId) => getProject(database, projectId)?.path ?? null,
          host: async () => (await scheduler?.hostCheck()) ?? { ok: false, sample: null, reason: "the scheduler is not running", holds: [] },
        }).finally(() => autoMerger?.kick()),
      drainAsks: (isStopped) => drainAsks(askDeps, isStopped),
      drainPanels: (isStopped) => drainPanels(panelDeps, isStopped),
      changedFiles: async (run) => {
        const project = getProject(database, run.project_id);
        if (!project) return { error: `project ${run.project_id} is gone` };
        const binary = resolveTool(config, "git") ?? "git";
        const boundedGit = withSharedDeadline((timeoutMs) => gitRunner(binary, timeoutMs));
        return changedInWorktree(boundedGit, run.worktree_path, runBase(run, project));
      },
      trimGoCache: (signal) => trimGoCache({ now: Date.now, signal }),
    });
    // Yolo auto-merge (src/verify/auto-merge.ts): an opted-in project's deliveries verified and merged with no leader turn.
    // The landing queue (src/verify/landing-queue.ts): a queue project's PRs brought up to date and landed in turn, inside the auto-merger's pass.
    // Both merge the base into a delivered head and push it (src/verify/catch-up.ts): one network git runner.
    const netGit = gitRunner(resolveTool(config, "git") ?? "git", LANDING_NET_TIMEOUT_MS);
    const landing = new LandingQueue({
      db: database,
      config: () => config,
      git: deliveryGit,
      netGit,
      now: Date.now,
      log,
      kickScheduler: () => scheduler?.kick(),
      delivery,
      host: async () => (await scheduler?.hostCheck()) ?? { ok: false, sample: null, reason: "the scheduler is not running", holds: [] },
    });
    const noCi = async (projectId: string): Promise<boolean> => {
      const project = getProject(database, projectId);
      if (!project) return false;
      const kept = noCiRead.get(projectId);
      if (kept && Date.now() - kept.at < 60_000) return kept.value;
      const shown = await deliveryGit(["show", `origin/${project.default_branch}:.no-mistakes.yaml`], project.path);
      const value = shown.code === 0 && declaresNoCi(shown.stdout);
      noCiRead.set(projectId, { at: Date.now(), value });
      return value;
    };
    autoMerger = new AutoMerger({ db: database, config: () => config, delivery, now: Date.now, log, kickScheduler: () => scheduler?.kick(), landing, netGit, noCi, notify: (runId) => bus.notify(runId) });
    const sched: SchedServices = {
      kick: () => scheduler?.kick(),
      explainWaits: () => scheduler?.kickWaits(),
      passNow: async () => scheduler?.passNow(),
      grantNow: async (runId) => (await scheduler?.grantNow(runId)) ?? false,
      host: async () => (await scheduler?.hostCheck()) ?? { ok: false, sample: null, reason: "the scheduler is not running", holds: [] },
      lastHost: () => scheduler?.lastHostSample() ?? null,
    };

    // Leader-safe restart: the guards read this daemon's in-memory work; launchd (or a test's script) restarts it.
    const supervisorFile = env.FLOWRYN_SUPERVISOR;
    let autoCheck: AutoContractChecker | null = null;
    let builder: MergeBuilder | null = null;
    const restart = new RestartController({
      db: database,
      env,
      now: Date.now,
      log,
      info: () => info,
      work: () => ({
        mergesInFlight: delivery.inFlight,
        cleanups: cleanups.keys(),
        launching: launcher.activeRuns(),
        challenges: delivery.challenges.openChallenges(Date.now()),
        contractChecks: autoCheck?.running() ?? [],
        builds: builder?.building() ?? [],
      }),
      supervisor: () => (supervisorFile ? scriptSupervisor(supervisorFile, env) : launchdSupervisor(plistSpecFor(config, home, env), env)),
      readValidations: () => deliveryWatcher?.readValidations() ?? Promise.resolve(),
    });
    // The build watcher: a new installed build applies by itself, through the restart's guards.
    const buildWatch = new BuildWatcher({
      db: database,
      env,
      now: Date.now,
      log,
      config: () => daemonConfig(config),
      info: () => info,
      supervisor: () => (supervisorFile ? scriptSupervisor(supervisorFile, env) : launchdSupervisor(plistSpecFor(config, home, env), env)),
      restart,
      git: (args, cwd) => git(args, cwd),
    });
    // Spec 3, phase 3: the build after a Flowryn merge, and the upkeep hooks (src/upkeep/).
    const supervisor = () => (supervisorFile ? scriptSupervisor(supervisorFile, env) : launchdSupervisor(plistSpecFor(config, home, env), env));
    builder = new MergeBuilder({
      db: database,
      env,
      now: Date.now,
      log,
      git: gitRunner(resolveTool(config, "git") ?? "git", 300_000),
      running: () => ({ build: info.build ?? null, commit: info.commit ?? null }),
      source: () => BUILD_STAMP?.source ?? null,
      target: async () => {
        const sup = supervisor();
        if (await sup.supervised()) return null;
        const target = await sup.target();
        if ("refusal" in target) return null;
        const command = commandOf(target.program);
        return command.length === 1 ? command[0]! : null;
      },
      // Bun's own installer puts it in ~/.bun/bin, which launchd's PATH does not have.
      bun: () => resolveTool(config, "bun") ?? (existsSync(join(homedir(), ".bun", "bin", "bun")) ? join(homedir(), ".bun", "bin", "bun") : null),
      workDir: join(config.data_dir, "build"),
      logDir: stateFiles(config.state_dir).logs,
    });
    const restartBusy = () => restart.inProgress || readPending(database) !== null || handoffPending(database);
    restartBusyNow = restartBusy;
    const costWatch = new CostWatch({ db: database, config: () => config, now: Date.now, log });
    const signalWatch = new SignalWatch({ db: database, config: () => config, now: Date.now, log });
    upkeep = new Upkeep({
      db: database,
      config: () => upkeepConfig(config),
      now: Date.now,
      log,
      git: deliveryGit,
      projects: () => listProjects(database),
      builder,
      busy: () => (restartBusy() ? "a restart is asked for or under way" : cleanups.size > 0 ? "a cleanup is running" : null),
      sweep: async (runId) => {
        const report = await delivery.cleanup(runId, { discardApproval: null, auto: false, sweep: true });
        return { outcome: report.outcome, reason: report.reason, task: report.task };
      },
      reprove: projectReprover({ config, db: database, git: deliveryGit, log }),
      cost: () => costWatch.pass(),
      signalFixes: (stop) => signalWatch.pass(stop),
    });
    // Policy follow-through: a policy change on a default branch steers that project's in-flight ships to merge it.
    policyFollow = new PolicyFollower({
      db: database,
      config: () => validationConfig(config),
      now: Date.now,
      log,
      git: deliveryGit,
      projects: () => listProjects(database),
      kickScheduler: () => scheduler?.kick(),
    });
    // Relaxed policy: the daemon runs the recording contract check on a new harness version itself, from its own build.
    autoCheck = new AutoContractChecker({
      db: database,
      config: () => config,
      env,
      pollMs: autoPollMs(env),
      now: Date.now,
      log,
      info: () => info,
      harnessVersion,
      restartBusy,
      // The check's worker runs where workers do ([workers] terminal), so it waits on that host only.
      terminal: () => {
        const backend = workersConfig(config).terminal;
        const name = HOST_NAMES[backend].name;
        const host = hosts.host(backend);
        if (!host) return { name, down: `no ${backend} socket`, hcSocket: null };
        const episode = herdrEpisode(database, backend);
        if (episode) return { name, down: episode.detail || "unreachable", hcSocket: null };
        return { name, down: null, hcSocket: backend === "hc" ? host.endpoint!.slice("hc:".length) : null };
      },
      afterPass: () => {
        scheduler?.kick();
        reconciler?.schedule();
      },
    });
    // A review gate's questions: the widget beside its page, and a lavish-axi poll per open gate.
    const lavishTool = (): string | null => {
      const found = resolveTool(config, "lavish_axi");
      return found && existsSync(found) ? found : null;
    };
    // Review pages open in your browser once the gate's poll listens (docs/notes/2026-10-10-review-pages-open-4b.md).
    const opener = openerMode(env);
    // A tab's pass key changed (one click, src/policy/pass-key.ts): the poller writes the gate's widget again.
    const reviewOpener = new ReviewOpener({ db: database, review: () => reviewConfig(config), mode: () => opener, log, now: Date.now, keyed: () => lavishPoller.kick() });
    if (opener.kind === "off") log(`browser: review pages are not opened (${opener.why})`);
    else if (opener.kind === "record") log(`browser: review pages are recorded to ${opener.path} (FLOWRYN_OPENER), never opened`);
    const lavishPoller = new LavishPoller({
      db: database,
      lavish: lavishTool,
      log,
      now: Date.now,
      pidDir: join(config.state_dir, "lavish-polls"),
      opener: reviewOpener,
      channelAlertMs: () => reviewConfig(config).channel_alert_ms,
      recovery: () => lavishDoctor,
      // A review page's words went to its worker: deliver the steer now, and grant a resume or start a new run it asked for.
      routed: (runId, resumed) => {
        bus.notify(runId);
        if (resumed) scheduler?.kick();
      },
      // Passing a review from its page: one click with the tab's pass key, or the code sent to your notifications (src/policy/page-pass.ts).
      pagePass: {
        codes: new PageCodeStore(),
        head: async (gate) => {
          const run = database.query("SELECT r.worktree_path FROM gates g JOIN runs r ON r.id = g.run_id WHERE g.id = ?1").get(gate) as { worktree_path: string | null } | null;
          if (!run?.worktree_path) return "none";
          const head = await git(["rev-parse", "HEAD"], run.worktree_path);
          return head.exitCode === 0 ? head.stdout.trim() : "none";
        },
        sendCode: (gate, title, text) => inflight.track(notifyPump.sendPassCode(gate, title, text)),
        passed: (runId) => {
          bus.notify(runId);
          journal.kick();
          scheduler?.kick();
        },
      },
    });

    // A broken Lavish server is restarted by itself, at most once per ten minutes (src/lavish/recovery.ts).
    const lavishDoctor: LavishDoctor = new LavishDoctor({ db: database, lavish: lavishTool, stateDir: config.state_dir, poller: lavishPoller, log, now: Date.now });

    // What a worker's stage left running is stopped once the stage ends (docs/notes/2026-12-21-a-process-a-jk.md).
    const stageReaper = new StageReaper({ db: database, config: () => config, lsof: lsofPath, now: Date.now, log });

    const services: DaemonServices = {
      reaper: stageReaper,
      db: database,
      config: () => config,
      configStatus: () => configStatus,
      journal,
      watcher,
      now: Date.now,
      log,
      info: () => info,
      requestShutdown: (reason) => setTimeout(() => stopRequested?.(reason), 10),
      runTool: (_tool, args, cwd) => git(args, cwd),
      fleet,
      attention,
      delivery,
      sched,
      restart,
      lavish: { kick: () => lavishPoller.kick(), reply: (gate, page, text) => lavishPoller.reply(gate, page, text), recover: (by) => lavishDoctor.check(`a worker hit a server error (${by})`, by) },
    };
    const gateway = new Gateway({ services, lookup: serverVerb, ready });

    listener = await listen(sock, (message) => gateway.handle(message), (error) => log(`socket: ${error.message}`));
    boundSocket = true;
    // The live build page (docs/notes/2026-11-24-a-live-build-t8.md): read-only, on 127.0.0.1.
    const page = new DashboardServer({
      choice: dashboardPort(env),
      status: () => JSON.stringify(buildStatus({ db: database, config, now: Date.now(), build: build ?? null, log })),
      log,
    });
    dashboard = page;
    info.dashboard = () => page.state();
    page.start();
    log(`started pid=${process.pid} version=${VERSION} proto=${PROTO} build=${build ?? "dev"} socket=${sock} state=${config.state_dir}`);
    if (restarted) log(`restart: asked by ${String(restarted.by)}; ${JSON.stringify(restarted.old)} → this daemon`);
    const missing = missingTools(config);
    if (missing.length > 0) log(`configured tools missing: ${missing.join(", ")}`);

    // Startup, in order: replay pending intents, ingest the spool, read both files.
    const pendingAtStart = pendingIntents(database).length;
    await journal.drain();
    log(`replay: ${pendingAtStart} pending at start, ${pendingIntents(database).length} still pending`);
    const spool = spoolDir(config.data_dir);
    const isIngested = (id: string) => database.query("SELECT 1 FROM spool_ingested WHERE ulid = ?1").get(id) !== null;
    const ingested = await ingestSpool(spool, gateway, isIngested, log);
    if (ingested.ingested + ingested.duplicates + ingested.rejected > 0) log(`spool: ${JSON.stringify(ingested)}`);
    await watcher.start();
    journal.start();
    const syncTodos = () => {
      try {
        const synced = tx(database, () => syncOverdueTodos(database, Date.now()));
        if (synced.opened.length + synced.resolved > 0) log(`attention: overdue to-dos: ${synced.opened.length} opened, ${synced.resolved} resolved`);
      } catch (error) {
        log(`attention: overdue to-do check failed: ${(error as Error).message}`);
      }
    };
    syncTodos();
    // Work hours ([away] work_hours/work_days), on every attention tick and once at startup, before
    // the expiry and automatic away: away outside them, back at their start. A failing pass logs once until it recovers.
    let scheduleFailing = false;
    const scheduleAwayIfDue = () => {
      try {
        const changed = tx(database, () => scheduleAway(database, { work: awayConfig(config).work_hours, now: Date.now() }));
        scheduleFailing = false;
        if (!changed) return;
        log(changed === "started" ? "away: started for the hours outside work" : "away: ended at the start of work hours; the return brief rides the next message");
        attention.bus.notifyAll();
      } catch (error) {
        if (!scheduleFailing) log(`away: work-hours check failed: ${(error as Error).message}`);
        scheduleFailing = true;
      }
    };
    scheduleAwayIfDue();
    // Away mode: an expiry passed while the daemon was down, or since the last pass, ends it; its brief rides your next message.
    const expireAwayIfDue = () => {
      try {
        const ended = tx(database, () => expireAway(database, Date.now()));
        if (ended) log("away: expired; the return brief rides the next message");
      } catch (error) {
        log(`away: expiry check failed: ${(error as Error).message}`);
      }
    };
    expireAwayIfDue();
    // Automatic away, checked on every attention tick: the user has given the leader no input for
    // [away] auto_after_min; idle waiters look again at once. A failing check logs once until it recovers.
    let autoAwayFailing = false;
    const autoAwayIfDue = () => {
      try {
        const started = tx(database, () => autoAway(database, { afterMs: awayConfig(config).auto_after_min * 60_000, now: Date.now() }));
        autoAwayFailing = false;
        if (!started) return;
        log("away: started automatically after the user's inactivity");
        attention.bus.notifyAll();
      } catch (error) {
        if (!autoAwayFailing) log(`away: automatic start check failed: ${(error as Error).message}`);
        autoAwayFailing = true;
      }
    };
    // Away brings unattended mode, on every attention tick after the schedule and automatic away: while the
    // user's standing consent stands and any away is on, its grant is live (followConsent). A failing check logs once until it recovers.
    let consentFailing = false;
    const followConsentIfDue = () => {
      try {
        const started = tx(database, () => followConsent(database, config, Date.now()));
        consentFailing = false;
        if (!started) return;
        log(`unattended mode ${started.id} started for the away, on the user's standing consent`);
        attention.bus.notifyAll();
      } catch (error) {
        if (!consentFailing) log(`unattended: standing consent check failed: ${(error as Error).message}`);
        consentFailing = true;
      }
    };
    // Deadline defaults, on every attention tick after automatic away: an opted-in reserved question
    // that has waited [decisions] default_after_h while the user is away is answered as recommended.
    let deadlineFailing = false;
    const deadlineDefaultsIfDue = () => {
      try {
        const answered = tx(database, () => deadlineDefaults(database, { cfg: decisionsConfig(config), now: Date.now() }));
        deadlineFailing = false;
        if (answered.length === 0) return;
        for (const a of answered) {
          log(`decisions: ${a.decision} answered ${a.choice} by deadline default`);
          bus.notify(a.run);
        }
        journal.kick();
        scheduler?.kick();
        attention.bus.notifyAll();
      } catch (error) {
        if (!deadlineFailing) log(`decisions: deadline default check failed: ${(error as Error).message}`);
        deadlineFailing = true;
      }
    };
    // The review-gate validator (docs/notes/2026-11-08-unattended-loops-answer-4y.md), on every attention tick
    // after deadline defaults: under an away the user started, an opted-in review gate that has waited
    // [decisions] default_after_h gets one fresh read-only capped model call; plain code acts on its verdict.
    let validatorRunning = false;
    let validatorFailing = false;
    const validatorIfDue = async () => {
      if (validatorRunning) return;
      validatorRunning = true;
      try {
        const validatorDeps = {
          db: database,
          config: () => config,
          decisions: () => decisionsConfig(config),
          git: deliveryGit,
          now: Date.now,
          log,
          changed: (run: string) => {
            bus.notify(run);
            journal.kick();
            lavishPoller.kick();
            scheduler?.kick();
            autoMerger?.kick();
            attention.bus.notifyAll();
          },
        };
        await validatorPass(validatorDeps);
        // Review gates of gate_pass = "evidence" projects (docs/notes/2026-11-23-phase-gates-pass-8f.md): passed on objective evidence.
        const evidence = await evidencePass(validatorDeps);
        if (evidence.passed.length + evidence.held.length > 0) log(`evidence: ${evidence.passed.length} gate(s) passed, ${evidence.held.length} held for you`);
        // Sensitive merges during an away you started (docs/notes/2026-11-08-merge-sensitive-prs-rr.md): the same validator, one round per head.
        await awayMergePass(validatorDeps);
        validatorFailing = false;
      } catch (error) {
        if (!validatorFailing) log(`validator: pass failed: ${(error as Error).message}`);
        validatorFailing = true;
      } finally {
        validatorRunning = false;
      }
    };
    // Unattended mode (docs/notes/2026-11-05-unattended-mode-one-9e.md), on every attention tick: an
    // expired grant ends; a live one decides or parks worker questions, passes review gates and starts
    // merges for its projects. One pass at a time; a failing pass logs once until it recovers.
    let autonomyRunning = false;
    let autonomyFailing = false;
    const autonomyIfDue = async () => {
      if (autonomyRunning) return;
      autonomyRunning = true;
      try {
        const ended = tx(database, () => expireAutonomy(database, Date.now()));
        if (ended) log(`autonomy: ${ended.id} expired`);
        const out = await autonomyPass({ db: database, config: () => config, decisions: () => decisionsConfig(config), git: deliveryGit, now: Date.now, log });
        autonomyFailing = false;
        if (out.steered.length + out.passed.length + out.parked.length + out.merges.length === 0) return;
        for (const run of out.steered) bus.notify(run);
        if (out.passed.length + out.parked.length + out.merges.length > 0) log(`autonomy: ${out.passed.length} gate(s) passed, ${out.parked.length} parked, ${out.merges.length} merge(s) started`);
        journal.kick();
        lavishPoller.kick();
        scheduler?.kick();
        autoMerger?.kick();
        attention.bus.notifyAll();
      } catch (error) {
        if (!autonomyFailing) log(`autonomy: pass failed: ${(error as Error).message}`);
        autonomyFailing = true;
      } finally {
        autonomyRunning = false;
      }
    };
    // A verification the last daemon was running when it stopped: recorded as an error and requeued once, its worktree removed.
    try {
      const recovered = await recoverVerifications({ db: database, git: deliveryGit, now: Date.now, log, root: join(config.state_dir, "verify"), config: () => config });
      if (recovered > 0) log(`verify: ${recovered} left running by the last daemon, recorded as errors and requeued`);
    } catch (error) {
      log(`verify: startup recovery failed: ${(error as Error).message}`);
    }
    // Run temp dirs whose run is gone or cleaned up (a cleanup that failed to remove one, a crash), and a deleted home's.
    try {
      const keep = (runId: string) => {
        const row = database.query("SELECT cleanup FROM runs WHERE id = ?1").get(runId) as { cleanup: string | null } | null;
        return row !== null && row.cleanup !== "done";
      };
      const swept = sweepRunTmp({ root: workersConfig(config).tmp_root, stateDir: config.state_dir, keep });
      if (swept.removed.length > 0) log(`run tmp: removed ${swept.removed.length} left over: ${swept.removed.join(", ")}`);
      for (const failed of swept.failed) log(`run tmp: ${failed.dir} was not removed: ${failed.error}`);
    } catch (error) {
      log(`run tmp: the startup sweep failed: ${(error as Error).message}`);
    }
    // In place before the socket serves a verb: the config-reload hook pings first, so its SIGHUP is applied at once,
    // even while the rest of startup (harness check, reconciler pass) still runs beside the workers it may launch.
    reload = () => {
      try {
        const next = loadConfig(home).config;
        const configProblems = configSectionProblems(next, env, deliveryModes(database));
        if (configProblems.length > 0) throw new Error(configProblems.join("; "));
        if (next.state_dir !== config.state_dir) log("SIGHUP: state_dir changed; restart the daemon to use it");
        config = { ...next, state_dir: config.state_dir };
        const at = Date.now();
        tx(database, () => adoptLegacyScope(database, config, at));
        configStatus = { loaded_at: at, reload: { at, outcome: "accepted", error: null } };
        watcher.rewatch();
        void watcher.checkAll("sighup");
        // A project moved to another terminal host: watch it from now, so its next worker is seen at once.
        void syncWatchers().catch((error: unknown) => log(`terminal: syncing event subscriptions failed: ${(error as Error).message}`));
        log("SIGHUP: configuration reloaded");
      } catch (error) {
        // The last valid configuration stays in force; only the outcome is recorded.
        configStatus = { ...configStatus, reload: { at: Date.now(), outcome: "rejected", error: (error as Error).message } };
        log(`SIGHUP: configuration not reloaded: ${(error as Error).message}`);
      }
    };
    if (hupDuringStartup) reload();
    resolveReady();
    // The last restart's helper gave up and this daemon came up another way: one P1 says so.
    // Only once ready, so a helper probing after it writes the record always sees a daemon that missed it.
    const restartFailure = readRestartFailure(config.state_dir);
    if (restartFailure) {
      tx(database, () => recordRestartFailure(database, restartFailure, Date.now()));
      clearRestartFailure(config.state_dir);
      log(`restart: ${failureLine(restartFailure)}`);
    }

    // Design section 5: every harness in use, its installed version against the passing contract records, before any launch.
    try {
      const checks = await checkHarnessesAtStartup(database, config, harnessVersion, Date.now);
      if (checks.length > 0) log(`harness: ${checks.map((c) => (c.state === "missing" ? `${c.harness} ${c.detail}` : `${c.harness} ${c.version} ${c.state}`)).join("; ")}`);
    } catch (error) {
      log(`harness: the startup version check failed: ${(error as Error).message}`);
    }

    // Reconciler startup (design section 6, steps 4-7): subscribe first so events buffer,
    // then reconcile every open run; afterwards every event plus a steady pass.
    await syncWatchers();
    await reconciler.passNow("startup");
    deliveryWatcher.start();
    scheduler.start();
    autoMerger.start();
    lavishPoller.kick();
    const steady = setInterval(() => {
      reconciler?.schedule(undefined, "steady");
      // A stage end the daemon itself recorded (a gate pass, say) is reaped here, as a backstop to the verb kicks.
      stageReaper.kick();
      // A host whose last run ended stops being watched; one a run moved onto starts.
      void syncWatchers().catch((error: unknown) => log(`terminal: syncing event subscriptions failed: ${(error as Error).message}`));
    }, timing().pass_ms);
    let seenItem = lastItemNo(database);
    // The leader waiter fallback: a holder whose waiter is gone gets a fixed line typed when a wake is due.
    // Each scope's list of other scopes' folders, for its leaders' folder guard (src/leader/scope-guard.ts).
    const guardScopes = () => {
      try {
        refreshScopeGuard(database, config);
      } catch (error) {
        log(`scope guard: ${(error as Error).message}`);
      }
    };
    guardScopes();
    const leaderKeys = { db: database, attention, config: () => config, runtime: leaderRuntime, now: Date.now, log, startedAt: Date.now() };
    const rewake = new LeaderRewake(leaderKeys);
    // A ready leader's conversation is cleared in place at a quiet moment (src/leader/fresh.ts).
    const fresh = new LeaderFresh(leaderKeys);
    const attentionTick = setInterval(() => {
      const latest = lastItemNo(database);
      if (latest !== seenItem) {
        seenItem = latest;
        attention.bus.notifyAll();
      }
      scheduleAwayIfDue();
      autoAwayIfDue();
      followConsentIfDue();
      deadlineDefaultsIfDue();
      void inflight.track(validatorIfDue());
      void inflight.track(autonomyIfDue());
      guardScopes();
      void inflight.track(notifyPump.tick());
      void inflight.track(rewake.tick());
      void inflight.track(fresh.tick());
    }, ATTENTION_TICK_MS);

    buildWatch.start();
    autoCheck.start();
    // A self-updated harness is flagged (and, relaxed, checked) before anyone dispatches.
    const versionPoll = new HarnessVersionPoller({ db: database, config: () => config, harnessVersion, now: Date.now, log, restartBusy, flagged: () => autoCheck?.kick() });
    versionPoll.start();
    upkeep.start();
    policyFollow.start();
    const pendingRestart = setInterval(() => void inflight.track(restart.tryPending().catch((error: unknown) => log(`restart: pending check failed: ${(error as Error).message}`))), PENDING_POLL_MS);

    let passing = false;
    const pass = setInterval(() => {
      if (passing) return;
      passing = true;
      void inflight.track((async () => {
        try {
          await ingestSpool(spool, gateway, isIngested, log);
          syncTodos();
          expireAwayIfDue();
          lavishPoller.kick();
          const backup = backupIfDue(database, stateFiles(config.state_dir).backups);
          if (backup) log(`backup: ${backup}`);
          gateway.sweepIdempotency(Date.now());
        } catch (error) {
          log(`pass failed: ${(error as Error).stack ?? String(error)}`);
        } finally {
          passing = false;
        }
      })());
    }, options.passMs ?? DEFAULT_PASS_MS);

    const reason = await stopped;
    log(`stopping: ${reason}`);
    // Every timer first, then wait for what is under way: the database closes only after its last use.
    const draining: Draining[] = [{ name: "scheduler", done: scheduler.stop() }, { name: "auto-merge", done: autoMerger.stop() }, { name: "dashboard", done: page.stop() }];
    dashboard = null;
    stopVerifications();
    draining.push({ name: "asks", done: stopAsks() });
    draining.push({ name: "panels", done: stopPanels() });
    draining.push({ name: "validators", done: stopValidators() });
    clearInterval(pass);
    clearInterval(steady);
    clearInterval(attentionTick);
    clearInterval(pendingRestart);
    draining.push({ name: "build watcher", done: buildWatch.stop() }, { name: "upkeep", done: upkeep.stop() }, { name: "policy follow-through", done: policyFollow.stop() });
    await versionPoll.stop();
    await autoCheck.stop();
    draining.push({ name: "reconciler", done: reconciler.stop() }, { name: "stage reaper", done: stageReaper.settled() });
    lavishDoctor.stop();
    lavishPoller.stop();
    reviewOpener.stop();
    draining.push({ name: "delivery watcher", done: deliveryWatcher.stop() });
    watchersStopped = true;
    for (const hostWatcher of hostWatchers.values()) hostWatcher.stop();
    bus.close();
    urgent.close();
    attention.bus.close();
    removeSignals?.();
    watcher.stop();
    draining.push({ name: "listener", done: listener.close() }, { name: "journal", done: journal.stop() }, { name: "timer work", done: inflight.settled() });
    listener = null;
    const stillRunning = await settleWithin(draining, SHUTDOWN_GRACE_MS);
    if (stillRunning.length > 0) {
      keepDbOpen = true;
      log(`stopping: still running after ${SHUTDOWN_GRACE_MS / 1000} s: ${stillRunning.join(", ")}; the database stays open until the process exits`);
    }
    // After the journal settles or the shutdown grace runs out: what still runs goes. A tasks-axi
    // mutation cut here is one the grace did not cover; its intent replays on the next start.
    const owned = await stopOwnedProcesses(OWNED_STOP_GRACE_MS);
    if (owned.left.length > 0) log(`stopping: external commands that outlived SIGKILL (pids ${owned.left.join(", ")}) stay recorded for the next start, which ends a group whose leader is still alive and drops the entry of one whose leader is gone`);
    tx(database, () => appendEvent(database, { source: "daemon", kind: "daemon.stopped", payload: { reason } }));
    return 0;
  } catch (error) {
    if (error instanceof StartupRefused) {
      say(error.message);
      return 1;
    }
    say(`failed: ${(error as Error).stack ?? String(error)}`);
    return 1;
  } finally {
    removeSignals?.();
    if (ownsProcesses) configureOwnedProcesses(null);
    if (listener) await Promise.race([listener.close(), Bun.sleep(1_000)]);
    if (dashboard) await Promise.race([dashboard.stop(), Bun.sleep(1_000)]);
    if (db && !keepDbOpen) db.close();
    if (boundSocket) {
      try {
        if (existsSync(sock)) unlinkSync(sock);
      } catch {
        // already gone
      }
    }
    lock?.release();
  }
}
