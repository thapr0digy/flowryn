import { homedir } from "node:os";
import { brokenGitLink, relinkHint } from "./relink.ts";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { hashToken, mintToken } from "../api/auth.ts";
import { resolveTool, type FlowrynConfig } from "../config/config.ts";
import { currentWorkflow, isVerifier, styleBlock } from "../config/workflows.ts";
import { checkPinsAtLaunch, resolveModelChoice, type ModelChoice } from "../config/model-choice.ts";
import { runAccount, workersFor } from "../config/accounts.ts";
import { herdrConfig, plannedWorktree, timingConfig, workersConfig, type WorkersConfig } from "../config/workers.ts";
import { alertHerdrIfDue, noteHerdrNeeded, noteHerdrUp } from "../reconcile/herdr-health.ts";
import type { Db } from "../db/db.ts";
import { tx } from "../db/db.ts";
import { appendEvent } from "../db/events.ts";
import { promptLine, workerContract, type ContractDelivery } from "../harness/contract-text.ts";
import { shipGitAccess } from "../harness/git-access.ts";
import { loadExtensionSource } from "../harness/pi/adapter.ts";
import { adapterFor } from "../harness/registry.ts";
import type { RunContext, Trust } from "../harness/types.ts";
import { TerminalError, type HarnessProcess, type TerminalRuntime } from "../runtime/terminal.ts";
import { terminate } from "../runtime/proc.ts";
import { hostOf, newTerminal, type HostKey } from "../runtime/terminal-backend.ts";
import { withRepoLock } from "../runtime/repo-lock.ts";
import { acquireSlot, adoptSlot, leaseHolder, poolRoot, returnSlot } from "../runtime/treehouse.ts";
import { ensureDir, writeFileAtomic } from "../util/fsx.ts";
import { shellQuote } from "../util/shell-word.ts";
import { spoolDir, stateFiles } from "../config/paths.ts";
import { browserProfileReads, configStaticLayers, workerBashDenies } from "../policy/static.ts";
import { BROWSER_SESSION_VAR, runBrowserSession } from "../runtime/child-env.ts";
import { SNAPSHOT_ROOT } from "../lavish/snapshot.ts";
import { PROTO } from "../version.ts";
import { writeStageSkills } from "../skills/stages.ts";
import { getProject, type ProjectRow } from "./projects.ts";
import { failRun, getRun, getRunWithPolicy, isolationUnverifiedSince, isTerminal, startedSince, taskTitle, type RunWithPolicy } from "./runs.ts";
import { panelText, positionOf, runDelivery, stageInstructions, verifierText, verifySkillsFor, type StagePos } from "./stages.ts";
import { stampClaimHead, TRACKED_DIFF_ARGS, trackedDiffSha } from "../claims/store.ts";
import { carriedClaims, carriedSection, claimsCheckedBy } from "../claims/carried.ts";
import { contextBlock } from "./context-block.ts";
import { markLost } from "./steers.ts";
import { ensureRunTmp } from "./run-tmp.ts";
import { ensureHarnessShim, ensurePaneShell, paneEvidence, TAIL_READ_LINES } from "./pane-shell.ts";
import { releaseLeases } from "../sched/pools.ts";
import { cutOffAtDeadline, GIT_DEADLINE_CAUSE, GIT_DEADLINE_RETRIES, GitDeadlineError, gitDeferrals, gitStep, switchCutOff } from "./launch-retry.ts";
import { claimOperation, confirmOperation, escalatedStart, getOperation, launchKind, openOperation, requestOperation, type OperationRow } from "./operations.ts";

/**
 * fresh: the run's first launch; resume: its stored session again; stage: a
 * new session for a stage with fresh = true; relaunch: its stored session
 * again under a changed contract (a scout promoted in place) or a stage's own
 * model or effort, the old worker already stopped by the scheduler.
 */
export type LaunchMode = "fresh" | "resume" | "stage" | "relaunch";

/** The prompt a relaunched session starts with: its contract or stage changed, so it reads its task file again. */
export function relaunchPrompt(instructionsFile: string): string {
  return `Flowryn restarted you because your task changed, a new stage started or your delivery was sent back. Read ${instructionsFile} again, then go on from there.`;
}

export interface GitResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface LauncherDeps {
  db: Db;
  config(): FlowrynConfig;
  /** The host a project's next terminal opens on, or a run's (src/runtime/terminal-backend.ts TerminalHosts.lookup). */
  runtime(at: HostKey): TerminalRuntime | null;
  log(message: string): void;
  now(): number;
  git(args: string[], cwd?: string): Promise<GitResult>;
  /** The deadline `git` runs each call under, named in a cut-off launch's deferral event. */
  gitTimeoutMs: number;
  flowrynBin(): Promise<string>;
  socketPath: string;
  home: string;
  /** Rewrite no-mistakes' Claude settings file from the daemon's environment (src/harness/claude/nomistakes-settings.ts). */
  refreshNoMistakesSettings(): void;
  /** After a launch settles either way, so the reconciler and waiters look again. */
  onSettled?(runId: string): void;
}

/**
 * Inherited Claude Code session identity reaches every pane of a Herdr server
 * started from inside a Claude session (M0 finding 1), and a Claude launched
 * there runs as that session's child. workspace.create cannot unset a
 * variable, so each is blanked, which Claude treats as unset.
 */
export const BLANKED_ENV = ["CLAUDECODE", "CLAUDE_CODE_SESSION_ID", "CLAUDE_CODE_CHILD_SESSION", "CLAUDE_CODE_MESSAGING_SOCKET"] as const;

/**
 * Herdr types `<kind> <args>` into the pane's shell. A shell that is still
 * starting reads it in canonical mode, which keeps one 1024-byte line (M0
 * finding 11, reproduced live in M2); leave room for the shell's own quoting.
 */
export const MAX_TYPED_COMMAND = 960;

/** How often a booting worker's trust is checked: well under Claude's start-up, a cheap read of one file. */
const TRUST_GUARD_TICK_MS = 100;

/** The length of the command line Herdr types for a launch. */
export function typedLength(kind: string, args: string[]): number {
  return Buffer.byteLength([kind, ...args.map((arg) => shellQuote(arg, { bare: true }))].join(" ")) + 1;
}

/** Launch failures that should be retried on the next pass (Herdr down), rather than failing the run. */
export class TransientLaunchError extends Error {}

/** The run's lease release reason when a cut-off launch goes back to the scheduler. */
const GIT_DEADLINE_RELEASE = "launch git cut off at its deadline";

export function runDirFor(config: FlowrynConfig, runId: string): string {
  return join(config.state_dir, "runs", runId);
}

/**
 * A task's artifacts directory, `<data_dir>/<task>/`: the worker's
 * FLOWRYN_REPORT_DIR. A delivered report lands in it as report.md, because
 * tasks-axi 0.2.5 accepts a report link only as `data/<id>/report.md`.
 */
export function reportDirFor(config: FlowrynConfig, taskId: string): string {
  return join(config.data_dir, taskId);
}

/** The report link tasks-axi records for a task (its only accepted form). */
export function reportLink(taskId: string): string {
  return `data/${taskId}/report.md`;
}

/** What a dispatch recorded for a run: its task's title, text, kind and project. */
export interface DispatchedTask {
  title: string;
  body: string;
  kind: string | null;
  project: string | null;
}

function textOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

/** Whether the launcher may start this run now: its open operation is a requested launch or resume (the named one, when named). */
export function launchable(open: OperationRow | null, operation: string | undefined, mode: LaunchMode): boolean {
  if (!open) return operation === undefined;
  return open.kind !== "cancel" && open.phase === "requested" && open.mode === mode && (operation === undefined || open.id === operation);
}

export function dispatchedTask(db: Db, runId: string): DispatchedTask | null {
  const row = db.query("SELECT payload FROM events WHERE run_id = ?1 AND kind = 'run.dispatched' ORDER BY seq LIMIT 1").get(runId) as { payload: string } | null;
  if (!row) return null;
  const payload = JSON.parse(row.payload) as Record<string, unknown>;
  return { title: textOrNull(payload.title) ?? "", body: textOrNull(payload.body) ?? "", kind: textOrNull(payload.kind), project: textOrNull(payload.project) };
}

/**
 * The task file: the current stage (where it sits in the workflow, its skill,
 * what ends it), the stage's note unless a resume (`withNote: false`), then
 * the task as dispatched. Rewritten on every launch and every stage start
 * (rewriteTaskFile), so a worker that rereads it finds where the run is now:
 * the worker contract keeps no stage or delivery steps of its own.
 */
export function taskFileText(db: Db, run: RunWithPolicy, config: FlowrynConfig, delivery: ContractDelivery, withNote: boolean): string {
  const body = dispatchedBody(db, run.id).trim();
  const pos = positionOf(db, run, run.kind);
  const header = stageInstructions(pos, { stateDir: config.state_dir, delivery, panel: panelText(db, run, pos.stage), verifier: verifierText(db, run, pos.stage), verifySkills: verifySkillsFor(run, pos.stage) });
  const note = withNote && run.stage_note ? `\n\n${run.stage_note}` : "";
  const carried = carriedContext(db, run, config, pos);
  return `${header}${note}${carried ? `\n\n${carried}` : ""}\n\n---\n\n${body}\n`;
}

/**
 * The task's carried context (src/lifecycle/context-block.ts), between the
 * stage note and the brief; a document too big to inline is written to the
 * run's `context/` directory, private to the run.
 */
function carriedContext(db: Db, run: RunWithPolicy, config: FlowrynConfig, pos: StagePos): string {
  const contextDir = join(runDirFor(config, run.id), "context");
  // A verifier must not see the builder's reasoning: its task file carries no stage handoffs. It reads the
  // design's claims in its own round (as c<N>), not as the builder's to-do.
  const verifier = isVerifier(pos.stage);
  const handoffs = !verifier;
  const claims = verifier ? null : carriedSection(carriedClaims(db, run.task_id), claimsCheckedBy(pos.def));
  const block = contextBlock(db, run.task_id, { reportDirFor: (task) => reportDirFor(config, task), contextDir, handoffs, claims });
  // A handoff an earlier task file wrote out whole must not wait there for a reader that may not see handoffs.
  if (!handoffs && existsSync(contextDir)) for (const name of readdirSync(contextDir)) if (name.startsWith("handoff-")) rmSync(join(contextDir, name), { force: true });
  if (block.files.length > 0) {
    ensureDir(dirname(contextDir), 0o700);
    ensureDir(contextDir, 0o700);
    for (const file of block.files) writeFileAtomic(join(contextDir, file.name), `${file.text}\n`, 0o600);
  }
  return block.text;
}

/** The task file of a live worker's run, after its stage changed; a run never launched has no run directory and nothing to rewrite. */
export function rewriteTaskFile(db: Db, run: RunWithPolicy, config: FlowrynConfig, delivery: ContractDelivery): void {
  const runDir = runDirFor(config, run.id);
  if (!existsSync(runDir)) return;
  writeFileAtomic(join(runDir, "task.md"), taskFileText(db, run, config, delivery, true), 0o600);
}

/** The task text a dispatch recorded; the launcher materializes it into task.md. */
export function dispatchedBody(db: Db, runId: string): string {
  return dispatchedTask(db, runId)?.body ?? "";
}

/**
 * Starts and resumes workers (design section 5, lifecycle engine side): the
 * worktree with git, the run's private files, a one-pane Herdr workspace
 * with the run's environment, agent.start, and the harness identity from
 * the process table. Each step's result is recorded before the next, so a daemon crash
 * mid-launch leaves a run the reconciler can finish or fail.
 */
export class Launcher {
  private readonly deps: LauncherDeps;
  private readonly active = new Set<string>();

  constructor(deps: LauncherDeps) {
    this.deps = deps;
  }

  isActive(runId: string): boolean {
    return this.active.has(runId);
  }

  /** Runs with a launch in progress. */
  activeRuns(): string[] {
    return [...this.active];
  }

  /**
   * Launch in the background; failures are recorded on the run, never thrown.
   * `operation` names the requested launch or resume this starts
   * (src/lifecycle/operations.ts); without one, the run's open requested one
   * is used, or one is opened.
   */
  start(runId: string, mode: LaunchMode = "fresh", operation?: string): void {
    void this.launch(runId, mode, operation);
  }

  async launch(runId: string, mode: LaunchMode = "fresh", operation?: string): Promise<"launched" | "skipped" | "failed" | "deferred"> {
    if (this.active.has(runId)) return "skipped";
    this.active.add(runId);
    try {
      return (await this.run(runId, mode, operation)) ? "launched" : "skipped";
    } catch (error) {
      const { db, log, now } = this.deps;
      if (error instanceof GitDeadlineError && this.deferForGit(runId, mode, error)) return "deferred";
      if (error instanceof TransientLaunchError || (error instanceof TerminalError && (error.code === "unreachable" || error.code === "timeout"))) {
        log(`launch ${runId}: deferred: ${(error as Error).message}`);
        tx(db, () => {
          appendEvent(db, { source: "daemon", kind: "run.launch_deferred", runId, payload: { mode, reason: (error as Error).message }, ts: now() });
          // Herdr away holds this launch up (design section 16): its episode's P1, when due.
          const run = getRunWithPolicy(db, runId);
          const host = hostOf(run ? this.deps.runtime(newTerminal(run.project_id)) : null);
          noteHerdrNeeded(db, host, (error as Error).message, "daemon", now());
          alertHerdrIfDue(db, host, herdrConfig(this.deps.config()).unreachable_alert_ms, now());
        });
        return "deferred";
      }
      log(`launch ${runId}: failed: ${(error as Error).stack ?? String(error)}`);
      tx(db, () => {
        const run = getRunWithPolicy(db, runId);
        if (!run) return;
        // A cancel superseded this launch: the run ends as the cancel says (cancelled), not failed. Its driver,
        // or the reconciler once this launcher lets go, stops whatever is recorded and commits it.
        const open = openOperation(db, run.id);
        if (open?.kind === "cancel") {
          appendEvent(db, { source: "daemon", kind: "run.launch_failed_cancelling", runId, taskId: run.task_id, payload: { mode, reason: (error as Error).message, cancel: open.id }, ts: now() });
          return;
        }
        failRun(db, run, `${mode === "resume" ? "resume" : "launch"} failed: ${(error as Error).message}`, "daemon", now());
      });
      return "failed";
    } finally {
      this.active.delete(runId);
      this.deps.onSettled?.(runId);
    }
  }

  /**
   * A launch whose prep git was cut off at its deadline goes back to the scheduler: its launch is pending
   * again, its slots are released and the stage waits, under the same requested operation, and the
   * scheduler grants it after its retry wait (src/lifecycle/launch-retry.ts). Herdr is not involved, so no
   * Herdr item opens. False, so the launch fails as it always has, once GIT_DEADLINE_RETRIES consecutive
   * cut-offs were deferred, or when a cancel owns the run or it ended.
   */
  private deferForGit(runId: string, mode: LaunchMode, error: GitDeadlineError): boolean {
    const { db, log, now } = this.deps;
    const attempt = tx(db, () => {
      const run = getRunWithPolicy(db, runId);
      if (!run || isTerminal(run.state) || openOperation(db, run.id)?.kind === "cancel") return null;
      const next = gitDeferrals(db, run.id).count + 1;
      if (next > GIT_DEADLINE_RETRIES) return null;
      const t = now();
      db.query("UPDATE runs SET pending_launch = ?2, waiting_since = ?3, updated_at = ?3 WHERE id = ?1").run(run.id, mode, t);
      const released = releaseLeases(db, run.id, run.task_id, { keepWorker: false }, GIT_DEADLINE_RELEASE, t);
      if (released.length > 0 && run.stage_state === "active") db.query("UPDATE runs SET stage_state = 'waiting' WHERE id = ?1").run(run.id);
      appendEvent(db, {
        source: "daemon",
        kind: "run.launch_deferred",
        runId,
        taskId: run.task_id,
        payload: { mode, reason: error.message, cause: GIT_DEADLINE_CAUSE, step: error.step, deadline_ms: error.deadlineMs, attempt: next, of: GIT_DEADLINE_RETRIES },
        ts: t,
      });
      return next;
    });
    if (attempt === null) return false;
    log(`launch ${runId}: deferred (${attempt} of ${GIT_DEADLINE_RETRIES}): ${error.message}`);
    return true;
  }

  /** The launch's git: a call cut off at its deadline throws, so no prep step reads a cut-off as git's answer. */
  private async git(args: string[], cwd?: string): Promise<GitResult> {
    const result = await this.deps.git(args, cwd);
    if (cutOffAtDeadline(result.exitCode)) throw new GitDeadlineError(gitStep(args), this.deps.gitTimeoutMs, result.stderr || result.stdout);
    return result;
  }

  private async run(runId: string, mode: LaunchMode, operation: string | undefined): Promise<boolean> {
    const { db, now } = this.deps;
    const run = getRunWithPolicy(db, runId);
    if (!run || isTerminal(run.state)) return false;
    // Before any side effect (ensurePane may open a workspace): only a requested launch or resume is started here.
    if (!launchable(openOperation(db, run.id), operation, mode)) return false;
    // A fresh launch happens once; a replayed dispatch or a second kick must not start another worker.
    if (mode === "fresh" && (run.state !== "launching" || run.proc_pid !== null || run.pending_launch === "fresh")) return false;
    // A fresh stage worker, or a relaunched one, starts only once the scheduler stopped the old one.
    if ((mode === "stage" || mode === "relaunch") && (run.pending_launch !== mode || run.proc_pid !== null)) return false;
    const project = getProject(db, run.project_id);
    if (!project) throw new Error(`project ${run.project_id} is gone`);
    const config = this.deps.config();
    // The account recorded at dispatch, checked against its project's scope again at every launch.
    const account = runAccount(config, project, run.account, run.harness);
    // Looked up at every launch: a review stage's model, the task's own choice, the stage's own model and
    // effort (frozen with the run's workflow), then the workflow's default, the account's, the harness's.
    const pins = { model: run.model_pin, effort: run.effort_pin };
    checkPinsAtLaunch(pins, account);
    const stage = positionOf(this.deps.db, run, run.kind).stage;
    const choice = resolveModelChoice(config, { pins, workflow: currentWorkflow(config, run.workflow), account, stage });
    const workers = workersFor(workersConfig(config), account, choice);
    const timing = timingConfig(config);
    // A new terminal opens on the project's host now, wherever the run's last one was (a relaunch after a flip).
    const runtime = this.deps.runtime(newTerminal(run.project_id));
    if (!runtime) throw new TransientLaunchError("Herdr is not reachable");
    const adapter = adapterFor(run.harness);
    const binary = resolveTool(config, run.harness);
    if (!binary) throw new Error(`${run.harness} is not installed or not in [tools]`);

    const worktree = await this.ensureWorktree(run, project);
    // A verifier's round records the HEAD and tracked changes it starts at: its finish is refused if either moved (src/claims/store.ts).
    if (isVerifier(stage)) {
      const head = await this.git(["rev-parse", "HEAD"], worktree);
      if (head.exitCode === 0) {
        const diff = await this.git(TRACKED_DIFF_ARGS, worktree);
        const treeSha = diff.exitCode === 0 ? trackedDiffSha(diff.stdout) : null;
        tx(db, () => stampClaimHead(db, run.id, stage.id, head.stdout.trim(), treeSha, now()));
      }
    }
    const runDir = runDirFor(config, run.id);
    ensureDir(dirname(runDir), 0o700);
    ensureDir(runDir, 0o700);
    const reportDir = reportDirFor(config, run.task_id);
    mkdirSync(reportDir, { recursive: true, mode: 0o700 });
    const token = this.tokenFor(run, runDir);
    // The worker's spool, made here with the modes the CLI expects, so a sandboxed CLI only ever writes files into it.
    const spool = join(spoolDir(config.data_dir), run.id);
    ensureDir(spoolDir(config.data_dir), 0o700);
    ensureDir(spool, 0o700);
    // Shared by every run, so a lock one takes (the drift scout's Go lint) holds against the others; the files hold nothing.
    const locks = stateFiles(config.state_dir).locks;
    ensureDir(locks, 0o700);
    // The worker's own TMPDIR, the same path in and out of its sandbox (src/lifecycle/run-tmp.ts).
    const tmp = ensureRunTmp({ root: workers.tmp_root, runId: run.id, stateDir: config.state_dir, harness: run.harness });
    const instructionsFile = join(runDir, "task.md");
    const contractFile = join(runDir, "contract.md");
    const delivery = runDelivery(this.deps.db, run, project.default_branch);
    writeFileAtomic(instructionsFile, taskFileText(this.deps.db, run, config, delivery, mode !== "resume"), 0o600);
    writeFileAtomic(contractFile, workerContract(run.harness, styleBlock(config), delivery), 0o600);
    const skills = writeStageSkills(config.state_dir);
    // A plugin the user turned on since the last write is off again for this ship's pipeline.
    if (run.kind === "ship" && run.delivery_mode === "no-mistakes") this.deps.refreshNoMistakesSettings();
    if (run.harness === "pi") await loadExtensionSource();

    const flowrynBin = await this.deps.flowrynBin();
    const gitAccess = run.kind === "ship" ? await shipGitAccess((args) => this.git(args), worktree) : { writable: [], readOnly: [] };
    // Read fresh from the worktree at every launch; a link git cannot follow would leave the worker unable to commit.
    if (run.kind === "ship" && gitAccess.writable.length === 0) throw new Error(`git cannot read ${worktree}'s git dir, so its worker could not commit; ${relinkHint(project, worktree)}`);
    const toolkit = configStaticLayers(config);
    const reviewCopies = [...new Set([join(config.state_dir, SNAPSHOT_ROOT), join(realpathSync(config.state_dir), SNAPSHOT_ROOT)])];
    const context: RunContext = {
      runId: run.id,
      taskId: run.task_id,
      kind: run.kind,
      worktree,
      projectPath: project.path,
      runDir,
      sessionId: run.agent_session ?? "",
      instructionsFile,
      contractFile,
      promptLine: promptLine(run.kind, run.task_id, instructionsFile),
      flowrynBin,
      binary,
      daemonSocket: this.deps.socketPath,
      tmpDir: tmp.dir,
      writable: [spool, reportDir, ...new Set([locks, realpathSync(locks)]), ...tmp.writable, ...gitAccess.writable],
      readOnly: [...gitAccess.readOnly, ...toolkit.denyWrite, ...reviewCopies],
      // A review tab's address carries its pass key, and browsers keep addresses in their history.
      // The page the tab shows is the daemon's checked copy (src/lavish/snapshot.ts): file tools never write it.
      permissionsDeny: [...toolkit.permissionsDeny, ...workerBashDenies(), ...browserProfileReads(homedir()),...reviewCopies.map((dir) => `Edit(/${dir}/**)`)],
      stagePlugin: skills.claudePlugin,
      ...(mode === "relaunch" ? { resumePrompt: relaunchPrompt(instructionsFile) } : {}),
    };
    if (!context.sessionId) throw new Error("the run has no agent session id");
    const trust = await adapter.preTrust(context, workers);
    if (!trust.ok) throw new Error(`workspace trust: ${trust.detail}`);
    // A worker that died before its session started has no session to resume; start it fresh under the same id.
    const resuming = (mode === "resume" || mode === "relaunch") && run.worker_started_at !== null;
    const plan = resuming ? adapter.resume(context, workers) : adapter.launch(context, workers);
    const typed = typedLength(plan.kind, plan.args);
    if (typed > MAX_TYPED_COMMAND) {
      throw new Error(`the ${plan.kind} launch command is ${typed} bytes, over the ${MAX_TYPED_COMMAND} a starting pane shell keeps; shorten state_dir or [workers] paths`);
    }
    for (const file of plan.files) writeFileAtomic(file.path, file.content, file.mode ?? 0o600);

    const paneShell = ensurePaneShell(config.state_dir);
    const env: Record<string, string> = {
      ...Object.fromEntries(BLANKED_ENV.map((k) => [k, ""])),
      ...plan.env,
      FLOWRYN_RUN: run.id,
      FLOWRYN_TASK: run.task_id,
      FLOWRYN_TOKEN: token,
      FLOWRYN_BIN: flowrynBin,
      FLOWRYN_SOCK: this.deps.socketPath,
      FLOWRYN_PROTO: String(PROTO),
      FLOWRYN_HOME: this.deps.home,
      FLOWRYN_WORKTREE: worktree,
      FLOWRYN_REPORT_DIR: reportDir,
      FLOWRYN_LOCK_DIR: locks,
      FLOWRYN_TASK_FILE: instructionsFile,
      // The daemon opens review pages in the user's browser (src/lavish/opener.ts); a worker's lavish-axi never tries.
      LAVISH_AXI_NO_OPEN: "1",
      // The run's own browser session, for every call and subagent: the reaper stops its bridge with the run
      // (src/policy/reap.ts), and the browser-session rule keeps a worker from changing it (src/policy/toolkit.ts).
      [BROWSER_SESSION_VAR]: runBrowserSession(run.id),
      PATH: `${ensureHarnessShim(config.state_dir, run.harness, binary)}:${process.env.PATH ?? "/usr/bin:/bin"}`,
      // The pane's shell, which reads no rc file the user's startup prompts could eat the typed launch in (pane-shell.ts).
      SHELL: paneShell,
    };

    const paneId = await this.ensurePane(runtime, run, worktree, env);
    const beforeKeys = trust.reassert?.();
    if (beforeKeys && !beforeKeys.ok) throw new Error(`workspace trust: ${beforeKeys.detail}`);
    const trustDetail = beforeKeys?.wrote ? `${trust.detail}; written again before launch, after another write dropped it` : trust.detail;
    const agentName = `flowryn-${run.id.slice(-8).toLowerCase()}-${now().toString(36)}`;
    // The candidate is committed before agent.start, in the compare-and-set that issues it: a daemon that
    // dies after the call leaves an issued operation recovery checks against this pane, never a second start.
    let launchedAt = 0;
    const claimed = tx(db, () => {
      const current = getRunWithPolicy(db, run.id);
      if (!current || isTerminal(current.state)) return null;
      let open = openOperation(db, run.id);
      if (!open && operation === undefined) open = requestOperation(db, { run, kind: launchKind(mode), mode, requestedBy: "daemon", source: "daemon", now: now() });
      if (!launchable(open, operation, mode)) return null;
      const op = claimOperation(db, open!.id, { paneId, agentName }, "daemon", now());
      if (!op) return null;
      launchedAt = now();
      db.query("UPDATE runs SET launched_at = ?2, liveness = 'starting', busy_until = NULL, idle_since = NULL, updated_at = ?2 WHERE id = ?1").run(run.id, launchedAt);
      appendEvent(db, { source: "daemon", kind: "run.launching", runId: run.id, taskId: run.task_id, payload: { mode, pane: paneId, trust: trustDetail, args: plan.args.length, operation: op.id } });
      // A steer carried to the old process (its waiter outlives it) and never seen went with it: ring it to the new one.
      markLost(db, run, "worker relaunched", now());
      return op;
    });
    if (!claimed) return false;
    if (trust.reassert) this.guardTrust(run, launchedAt, trust.reassert, timing.trust_wedge_ms);
    await runtime.startAgent(paneId, { kind: plan.kind, name: agentName, args: plan.args, shell: paneShell });
    tx(db, () => noteHerdrUp(db, hostOf(runtime), "daemon", now()));
    const harness = await runtime.harnessProcess(paneId, (p) => adapter.matchesProcess(p, binary), timing.launch_timeout_ms);
    if (!harness) throw new Error(`the ${run.harness} process did not appear in pane ${paneId} within ${timing.launch_timeout_ms} ms${paneEvidence(await this.paneScreen(runtime, paneId))}`);
    return this.recordWorker(run, mode, claimed, paneId, harness, choice, plan.subagentModel);
  }

  /**
   * Keeps the worker's registered trust in the harness's store while it boots: every TRUST_GUARD_TICK_MS
   * it checks, and writes again only what preTrust wrote, until any worker hook since this launch (Claude
   * runs none before its trust dialog is answered), a newer launch, the run's end, or the trust wedge's
   * wait. A rewrite it repairs, or a check it cannot make (which stops it), is an event on the run.
   */
  private guardTrust(run: RunWithPolicy, launchedAt: number, reassert: () => Trust, wedgeMs: number): void {
    const { db } = this.deps;
    let ticksLeft = Math.ceil(wedgeMs / TRUST_GUARD_TICK_MS);
    const booting = (): boolean => {
      const current = getRun(db, run.id);
      return current !== null && !isTerminal(current.state) && current.launched_at === launchedAt && !startedSince(current, launchedAt);
    };
    const tick = (): void => {
      try {
        if (ticksLeft-- <= 0 || !booting()) return;
        const again = reassert();
        if (again.wrote || !again.ok) {
          tx(db, () => appendEvent(db, { source: "daemon", kind: again.ok ? "run.trust_restored" : "run.trust_guard_failed", runId: run.id, taskId: run.task_id, payload: { detail: again.detail, launched_at: launchedAt } }));
        }
        if (!again.ok) return;
      } catch (error) {
        // A database error, such as the daemon closing it on shutdown: nothing left to guard or record on.
        this.deps.log(`launch ${run.id}: trust guard stopped: ${(error as Error).message}`);
        return;
      }
      setTimeout(tick, TRUST_GUARD_TICK_MS).unref();
    };
    setTimeout(tick, TRUST_GUARD_TICK_MS).unref();
  }

  /**
   * The worker's identity, and its operation confirmed, in one transaction.
   * Recorded even when the run ended meanwhile (an isolation failure at
   * worker-start races this), its worker-start left the isolation unverified,
   * or a cancel superseded the launch, so the process can still be found; then
   * it is stopped here. Whether the worker stays.
   */
  private async recordWorker(run: RunWithPolicy, mode: LaunchMode, claimed: OperationRow, paneId: string, harness: HarnessProcess, choice: ModelChoice, subagentModel: string | undefined): Promise<boolean> {
    const { db, now } = this.deps;
    const timing = timingConfig(this.deps.config());
    const stop = tx(db, () => {
      const current = getRunWithPolicy(db, run.id);
      if (!current) return true;
      const ours = confirmOperation(db, claimed, { identity: harness.identity, detail: `started in pane ${paneId}` }, "daemon", now());
      if (!ours) {
        db.query("UPDATE runs SET proc_pid = ?2, proc_start = ?3, proc_exe = ?4, updated_at = ?5 WHERE id = ?1").run(run.id, harness.identity.pid, harness.identity.start, harness.identity.exe, now());
        appendEvent(db, {
          source: "daemon",
          kind: "run.launch_superseded",
          runId: run.id,
          taskId: run.task_id,
          payload: { mode, pane: paneId, pid: harness.identity.pid, operation: claimed.id, phase: getOperation(db, claimed.id)?.phase ?? null },
        });
        return true;
      }
      db.query(
        `UPDATE runs SET proc_pid = ?2, proc_start = ?3, proc_exe = ?4, state = CASE WHEN state = 'launching' THEN 'running' ELSE state END,
           pending_launch = CASE WHEN pending_launch = ?7 THEN NULL ELSE pending_launch END,
           stage_note = CASE WHEN ?6 = 1 AND (pending_launch IS NULL OR pending_launch = ?7) THEN NULL ELSE stage_note END,
           model = ?8, effort = ?9, updated_at = ?5 WHERE id = ?1`,
      ).run(run.id, harness.identity.pid, harness.identity.start, harness.identity.exe, now(), mode === "resume" ? 0 : 1, mode, choice.model, choice.effort);
      appendEvent(db, {
        source: "daemon",
        kind: "run.launched",
        runId: run.id,
        taskId: run.task_id,
        payload: { mode, pane: paneId, pid: harness.identity.pid, exe: harness.identity.exe, argv0: harness.process.argv0, operation: claimed.id, ...choice, ...(subagentModel ? { subagent_model: subagentModel } : {}) },
      });
      return isTerminal(current.state) || isolationUnverifiedSince(db, run.id, current.launched_at ?? claimed.created_at);
    });
    if (stop) {
      await terminate(harness.identity, { graceMs: timing.exit_grace_ms, group: true });
      return false;
    }
    return true;
  }

  /**
   * What a pane shows, for a launch failure: its recent lines (unwrapped, so
   * a secret is redacted whole), null when it is gone, or the read's error.
   */
  private async paneScreen(runtime: TerminalRuntime, paneId: string): Promise<string | null | Error> {
    try {
      return await runtime.readPane(paneId, TAIL_READ_LINES);
    } catch (error) {
      return error as Error;
    }
  }

  /**
   * git is the ground truth for worktrees; a relaunch reuses the run's own
   * worktree. A run that holds a treehouse lease reuses its slot; one that
   * holds none takes a slot from Flowryn's pool (src/runtime/treehouse.ts),
   * and falls back to a fresh `git worktree add` when treehouse is off,
   * missing or fails (docs/notes/2026-11-04-use-treehouse-for-2b.md).
   */
  private async ensureWorktree(run: RunWithPolicy, project: ProjectRow): Promise<string> {
    const path = run.worktree_path;
    if (existsSync(path)) {
      await this.checkWorktreeRoot(project, path);
      const branch = (await this.git(["-C", path, "branch", "--show-current"])).stdout.trim();
      // A slot leased but not yet switched (the daemon stopped in between) finishes its checkout here.
      if (run.worktree_lease && branch === "") return this.checkoutSlot(run, project, path);
      if (branch !== run.branch) throw new Error(`${path} is on ${branch || "a detached HEAD"}, not ${run.branch}`);
      return realpathSync(path);
    }
    const workers = workersConfig(this.deps.config());
    if (run.worktree_lease) {
      // Its slot is gone (destroyed by hand): the branch holds the run's commits, so a new slot checks it out again.
      this.deps.log(`launch ${run.id}: its pool worktree ${path} is gone; taking another`);
      await this.returnLost(run, project, workers, path, run.worktree_lease);
      this.recordWorktree(run, plannedWorktree(workers, project.id, run.task_id), null, "run.worktree_lost", { path, lease: run.worktree_lease });
    }
    if (workers.worktree_provider === "treehouse") {
      const pooled = await this.leaseWorktree(run, project, workers);
      if (pooled) return pooled;
    }
    const planned = run.worktree_path;
    mkdirSync(dirname(planned), { recursive: true, mode: 0o700 });
    const exists = await this.git(["-C", project.path, "rev-parse", "--verify", "--quiet", `refs/heads/${run.branch}`]);
    const args = exists.exitCode === 0 ? ["worktree", "add", planned, run.branch] : ["worktree", "add", "-b", run.branch, planned, run.base_sha];
    const added = await withRepoLock(project.path, async () => {
      const absent = !existsSync(planned);
      if (absent) await this.clearWorktree(project, planned);
      try {
        return await this.git(["-C", project.path, ...args]);
      } catch (error) {
        if (absent && error instanceof GitDeadlineError) await this.clearCutOffAdd(project, planned, error);
        throw error;
      }
    });
    if (added.exitCode !== 0) throw new Error(`git worktree add failed: ${added.stderr.trim() || added.stdout.trim()}`);
    return realpathSync(planned);
  }

  /**
   * A `git worktree add` cut off at its deadline can leave a half checked-out directory that the retry would
   * take as the run's worktree (its path exists, its .git points home, its branch matches): it is cleared
   * before the launch waits. A clearing that is itself cut off still defers the launch: the directory is gone
   * by then, and the retry clears git's record before its own add. Any other failure fails the launch, naming
   * the path. Call under the repository lock, and only when the add found no planned path.
   */
  private async clearCutOffAdd(project: ProjectRow, planned: string, cut: GitDeadlineError): Promise<void> {
    try {
      await this.clearWorktree(project, planned);
    } catch (error) {
      if (error instanceof GitDeadlineError) return;
      throw new Error(`${cut.message}; its partial worktree ${planned} was not removed: ${(error as Error).message}`, { cause: error });
    }
  }

  /**
   * Remove the planned path and git's record of it, which would refuse the next add there. An add killed
   * midway leaves its record locked ("initializing"): `worktree prune` skips it, and only a doubled
   * `--force` removes it. Call under the repository lock.
   */
  private async clearWorktree(project: ProjectRow, planned: string): Promise<void> {
    const path = join(realpathSync(dirname(planned)), basename(planned));
    rmSync(path, { recursive: true, force: true });
    if (!(await this.worktreeRecorded(project, path))) return;
    const removed = await this.git(["-C", project.path, "worktree", "remove", "--force", "--force", path]);
    if (await this.worktreeRecorded(project, path)) throw new Error(`git still records a worktree at ${path} (worktree remove exited ${removed.exitCode}: ${removed.stderr.trim()})`);
  }

  private async worktreeRecorded(project: ProjectRow, path: string): Promise<boolean> {
    const list = await this.git(["-C", project.path, "worktree", "list", "--porcelain"]);
    if (list.exitCode !== 0) throw new Error(`git worktree list failed, so ${path} could not be checked: ${list.stderr.trim()}`);
    return list.stdout.split("\n").includes(`worktree ${path}`);
  }

  private async checkWorktreeRoot(project: ProjectRow, path: string): Promise<void> {
    const top = await this.git(["-C", path, "rev-parse", "--show-toplevel"]);
    if (top.exitCode !== 0 || realpathSync(top.stdout.trim()) !== realpathSync(path)) {
      const broken = brokenGitLink(path);
      throw new Error(broken ? `${path}'s .git names ${broken}, which is gone; ${relinkHint(project, path)}` : `${path} exists but is not a git worktree root`);
    }
  }

  /** The run's worktree path and lease, saved with an event in one transaction; `run` follows. */
  private recordWorktree(run: RunWithPolicy, path: string, lease: string | null, kind: string, payload: Record<string, unknown>): void {
    const { db, now } = this.deps;
    tx(db, () => {
      db.query("UPDATE runs SET worktree_path = ?2, worktree_lease = ?3, updated_at = ?4 WHERE id = ?1").run(run.id, path, lease, now());
      appendEvent(db, { source: "daemon", kind, runId: run.id, taskId: run.task_id, payload });
    });
    run.worktree_path = path;
    run.worktree_lease = lease;
  }

  /** A slot from the pool with the run's branch checked out, or null to fall back to git (logged and recorded). */
  private async leaseWorktree(run: RunWithPolicy, project: ProjectRow, workers: WorkersConfig): Promise<string | null> {
    const bin = resolveTool(this.deps.config(), "treehouse");
    if (!bin) return this.fallBack(run, "treehouse is not installed");
    const root = poolRoot(workers.worktree_root, project.id);
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const holder = leaseHolder(run.id);
    // A new slot is a `git worktree add` in the repository: one worktree change at a time, as for git's own.
    const leased = await withRepoLock(project.path, async () => {
      const held = await adoptSlot(bin, root, project.path, holder);
      if (!held.ok) return held;
      if (held.value) return { ok: true as const, value: { ...held.value, adopted: true } };
      const got = await acquireSlot(bin, root, project.path, holder);
      return got.ok ? { ok: true as const, value: { ...got.value, adopted: false } } : got;
    });
    if (!leased.ok) return this.fallBack(run, leased.detail);
    const slot = leased.value;
    this.recordWorktree(run, slot.path, slot.lease_id, "run.worktree_leased", { path: slot.path, lease: slot.lease_id, pool: root, adopted: slot.adopted });
    this.deps.log(`launch ${run.id}: ${slot.adopted ? "adopted" : "leased"} pool worktree ${slot.path}`);
    try {
      await this.checkWorktreeRoot(project, slot.path);
      const branch = (await this.git(["-C", slot.path, "branch", "--show-current"])).stdout.trim();
      if (slot.adopted && branch === run.branch) return realpathSync(slot.path);
      return await this.checkoutSlot(run, project, slot.path);
    } catch (error) {
      // Nothing of the run's is in the slot yet: it goes back, and the launch fails as a failed worktree add does.
      const back = await returnSlot(bin, root, slot.path, slot.lease_id, true);
      if (back.ok) this.recordWorktree(run, plannedWorktree(workers, project.id, run.task_id), null, "run.worktree_returned", { path: slot.path, lease: slot.lease_id, why: (error as Error).message });
      else this.deps.log(`launch ${run.id}: the pool worktree ${slot.path} was not returned: ${back.detail}`);
      throw error;
    }
  }

  /**
   * Hand a vanished slot's lease back, forced, so the pool does not keep it held (a failure is only logged), and
   * prune git's record of it, which would otherwise keep the run's branch checked out there.
   */
  private async returnLost(run: RunWithPolicy, project: ProjectRow, workers: WorkersConfig, path: string, lease: string): Promise<void> {
    const bin = resolveTool(this.deps.config(), "treehouse");
    await withRepoLock(project.path, async () => {
      if (!bin) this.deps.log(`launch ${run.id}: treehouse is not installed, so the lease on ${path} stays held`);
      else {
        const back = await returnSlot(bin, poolRoot(workers.worktree_root, project.id), path, lease, true);
        if (!back.ok) this.deps.log(`launch ${run.id}: the lease on ${path} was not returned, so it stays held in treehouse: ${back.detail}`);
      }
      await this.git(["-C", project.path, "worktree", "prune"]);
    });
  }

  /**
   * A clean, detached slot onto the run's branch: a new one at the base commit, or the existing one. After a
   * switch that was cut off, the slot (clean when that switch began) holds only its leavings: they are discarded.
   */
  private async checkoutSlot(run: RunWithPolicy, project: ProjectRow, slot: string): Promise<string> {
    const cutOff = switchCutOff(this.deps.db, run.id);
    if (cutOff) await this.removeIndexLock(slot);
    const status = await this.git(["-C", slot, "status", "--porcelain"]);
    if (status.exitCode !== 0) throw new Error(`git status failed in ${slot}: ${status.stderr.trim()}`);
    if (!cutOff && status.stdout.trim() !== "") throw new Error(`the pool worktree ${slot} is not clean: ${status.stdout.trim().split("\n").slice(0, 3).join("; ")}`);
    const exists = await this.git(["-C", project.path, "rev-parse", "--verify", "--quiet", `refs/heads/${run.branch}`]);
    const target = exists.exitCode === 0 ? [run.branch] : ["-c", run.branch, run.base_sha];
    const args = ["switch", ...(cutOff ? ["--discard-changes"] : []), ...target];
    const switched = await withRepoLock(project.path, () => this.git(["-C", slot, ...args]));
    if (switched.exitCode !== 0) throw new Error(`git switch failed in ${slot}: ${switched.stderr.trim() || switched.stdout.trim()}`);
    return realpathSync(slot);
  }

  private async removeIndexLock(slot: string): Promise<void> {
    const gitDir = await this.git(["-C", slot, "rev-parse", "--absolute-git-dir"]);
    if (gitDir.exitCode !== 0) throw new Error(`git rev-parse failed in ${slot}: ${gitDir.stderr.trim()}`);
    rmSync(join(gitDir.stdout.trim(), "index.lock"), { force: true });
  }

  private fallBack(run: RunWithPolicy, why: string): null {
    const { db, now } = this.deps;
    this.deps.log(`launch ${run.id}: no pool worktree (${why}); using a git worktree`);
    tx(db, () => appendEvent(db, { source: "daemon", kind: "run.worktree_fallback", runId: run.id, taskId: run.task_id, payload: { reason: why }, ts: now() }));
    return null;
  }

  /**
   * The run token lives in the private run directory (0600 in a 0700 tree), so
   * a relaunch or resume gives the worker the same token and its spooled calls
   * stay valid. The database holds only its hash.
   */
  private tokenFor(run: RunWithPolicy, runDir: string): string {
    const path = join(runDir, "token");
    if (existsSync(path)) {
      const token = readFileSync(path, "utf8").trim();
      if (hashToken(token) === run.token_hash) return token;
    }
    const token = mintToken("run");
    writeFileAtomic(path, token, 0o600);
    const { db, now } = this.deps;
    tx(db, () => {
      db.query("UPDATE runs SET token_hash = ?2, updated_at = ?3 WHERE id = ?1").run(run.id, hashToken(token), now());
      appendEvent(db, { source: "daemon", kind: "run.token_minted", runId: run.id, taskId: run.task_id, payload: {} });
    });
    return token;
  }

  /**
   * Every launch, resume and relaunch opens a new workspace whose one pane is
   * the worker's, with this launch's environment, labelled with the task id
   * alone so Herdr's sidebar names the work. A pane is never reused: only
   * workspace.create sets a shell's environment (agent.start has none, M0
   * h04), and Flowryn cannot vouch for an older pane's shell. A Herdr restart
   * restores each pane under its old id with a fresh shell that lacks the
   * run's variables (seen live 2026-10-14), so a worker resumed there ran
   * without $FLOWRYN_BIN and its hooks never reached the daemon
   * (docs/notes/2026-10-14-resumed-worker-loses-ic.md). A relaunch comes only
   * after the recorded worker is gone, so the previous workspace holds only
   * the run's own leftovers: it is closed once the new one is recorded, as
   * cancel and landing close the current one. The exception is a resume over
   * an escalated launch or resume: the process that start left may still be
   * live in the old pane, and a resume never stops it
   * (docs/notes/2026-10-13-next-steps-md-rz.md), so that workspace stays open.
   */
  private async ensurePane(runtime: TerminalRuntime, run: RunWithPolicy, worktree: string, env: Record<string, string>): Promise<string> {
    const { db, now } = this.deps;
    // The dispatch's own title: the backlog snapshot may not hold a task dispatched a moment ago.
    const title = dispatchedTask(db, run.id)?.title || taskTitle(db, run.task_id);
    const workspace = await runtime.openWorkspace(worktree, run.task_id, env, title);
    const paneId = workspace.rootPaneId;
    await runtime.tagPane(paneId, run.id, `flowryn ${run.task_id}`);
    tx(db, () => {
      db.query("UPDATE runs SET pane_id = ?2, workspace_id = ?3, herdr_session = ?4, updated_at = ?5 WHERE id = ?1").run(
        run.id,
        paneId,
        workspace.workspaceId,
        runtime.endpoint,
        now(),
      );
      appendEvent(db, { source: "daemon", kind: "run.pane", runId: run.id, taskId: run.task_id, payload: { pane: paneId, workspace: workspace.workspaceId, previous: run.pane_id } });
    });
    const replaced = run.workspace_id && run.workspace_id !== workspace.workspaceId ? run.workspace_id : null;
    if (replaced && !escalatedStart(db, run.id)) await this.closeReplacedWorkspace(run, replaced);
    return paneId;
  }

  /** Close the workspace a relaunch replaced; a failure is logged and recorded, never fails the launch. */
  private async closeReplacedWorkspace(run: RunWithPolicy, workspaceId: string): Promise<void> {
    const { db, now } = this.deps;
    try {
      // `run` is the row read before this launch: its endpoint still names the replaced workspace's host.
      const host = this.deps.runtime(run);
      if (!host) throw new Error("its terminal host is not reachable");
      await host.closeWorkspace(workspaceId);
    } catch (error) {
      const message = (error as Error).message;
      this.deps.log(`launch ${run.id}: the replaced workspace ${workspaceId} was not closed: ${message}`);
      tx(db, () =>
        appendEvent(db, { source: "daemon", kind: "run.workspace_close_failed", runId: run.id, taskId: run.task_id, payload: { workspace: workspaceId, error: message }, ts: now() }),
      );
    }
  }
}
