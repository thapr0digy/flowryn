import { existsSync, mkdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { writeFileAtomic } from "../util/fsx.ts";
import { readOnlyCall, type ReadOnlyResult } from "../ask/read-only.ts";
import { runAccount, workersFor } from "../config/accounts.ts";
import { resolveTool, type FlowrynConfig } from "../config/config.ts";
import { workersConfig } from "../config/workers.ts";
import { capacityConfig, checkerDef, projectReviewModel, sendsBack, type LensDef } from "../config/workflows.ts";
import { tx, type Db } from "../db/db.ts";
import type { HarnessId } from "../harness/types.ts";
import { approvedSpec } from "../lifecycle/design-spec.ts";
import type { StartDeps } from "../lifecycle/dispatch.ts";
import { gateHarness } from "../lifecycle/harness-gate.ts";
import { dispatchedBody, reportDirFor } from "../lifecycle/launcher.ts";
import { getProject } from "../lifecycle/projects.ts";
import { getRunWithPolicy, isTerminal, type RunWithPolicy } from "../lifecycle/runs.ts";
import { positionOf } from "../lifecycle/stages.ts";
import type { GitRunner } from "../policy/landed.ts";
import type { BoundedOptions, BoundedResult } from "../runtime/bounded.ts";
import { isUnder } from "../runtime/paths.ts";
import type { HostVerdict } from "../sched/host.ts";
import { fullPools, OverCapacity, workerSlot } from "../sched/pools.ts";
import { usageGate } from "../sched/usage.ts";
import { CHECKER_CONTRACT, CHECKER_REPLY, DESIGN_LENS_CONTRACT, DESIGN_LENS_REPLY, LEAD_CONTRACT, LENS_REPLY, lensContract, lensText, replyRuleFor } from "../skills/lenses.ts";
import { changeGate, filesSince } from "../verify/changed.ts";
import { block, cut, MAX_DIFF_BYTES, prDiff, smallChange } from "../verify/review.ts";
import { WORKER_POOL } from "../config/workflows.ts";
import { applyVerdicts, checkable, findingsMarkdown, parseCheckerReply, parseCite, parseLensReply, uncheckedNote, type CheckedFinding, type LensFinding, type MergedFinding } from "./merge.ts";
import { routeSendBack } from "./route.ts";
import {
  addChecker,
  cancelRound,
  checkerOf,
  designOf,
  ended,
  endLens,
  getRound,
  latestRound,
  lensDefOf,
  lensJob,
  lensNotes,
  mergedSoFar,
  notReported,
  openRounds,
  panelDir,
  prepareRound,
  recoverLenses,
  reviewers,
  reviewersEnded,
  roundFindingsSoFar,
  roundLenses,
  settleRound,
  startLens,
  type DesignRead,
  type LensEnd,
  type LensRow,
  type RoundRow,
  type SkippedLens,
} from "./store.ts";

/**
 * The review panel's runner (docs/notes/2026-11-28-phase-fan-out-p9.md): the scheduler's pass drains open
 * rounds (`drainPanels`), starting each queued lens under a worker job lease while the pool has room and
 * the host check passes, as one read-only print-mode call (src/ask/read-only.ts). A model is used for
 * the reading itself, since finding a bug is judgement; preparing the diff, the gates, reading replies,
 * merging and settling are plain code. A round settles once every lens has ended; the scheduler then
 * starts the stage and the builder's steer names the findings file.
 */

export interface PanelDeps {
  db: Db;
  config(): FlowrynConfig;
  now(): number;
  log(message: string): void;
  /** The harness gate's version reader. */
  startDeps: Pick<StartDeps, "harnessVersion">;
  git: GitRunner;
  /** The scheduler's host check, as a stage grant reads it. */
  host(): Promise<HostVerdict>;
  /** A lens ended or a round settled: look at the queues again. */
  kick(): void;
  env?: Record<string, string>;
  /** Tests: the call itself (default: runBounded). */
  call?(argv: string[], opts: BoundedOptions): Promise<BoundedResult>;
}

/** Lens calls this daemon runs, by job id (`<round>/<lens>`): their abort. */
const active = new Map<string, AbortController>();
const finished = new Set<Promise<void>>();
let stopping = false;

/** The most of a rule file (AGENTS.md, CLAUDE.md, DESIGN.md) or a lens's skill text the prompt carries. */
const MAX_RULE_BYTES = 64 * 1024;
const RULE_FILES = ["AGENTS.md", "CLAUDE.md", "DESIGN.md"] as const;

/** Daemon stop: end every call; each records its end as a retry, so the next start queues it again once. */
export async function stopPanels(): Promise<void> {
  stopping = true;
  for (const controller of active.values()) controller.abort();
  await Promise.allSettled(finished);
}

/** Tests: a fresh daemon in the same process. */
export function resetPanelRunner(): void {
  stopping = false;
  active.clear();
  finished.clear();
}

/** Every call this process started has recorded its end (tests). */
export async function settledPanels(): Promise<void> {
  while (finished.size > 0) await Promise.allSettled(finished);
}

/** Startup: lenses left running by the last daemon are queued again once, else failed. */
export function recoverPanels(db: Db, now: number): { requeued: string[]; failed: string[] } {
  return tx(db, () => recoverLenses(db, new Set(active.keys()), now));
}

function abortAll(jobs: readonly string[]): void {
  for (const job of jobs) active.get(job)?.abort();
}

/** Why a round no longer belongs to its run: the run ended, left the stage, or entered it again. Null while it still does. */
function orphaned(db: Db, run: RunWithPolicy | null, round: RoundRow): string | null {
  if (!run || isTerminal(run.state)) return `the run ${run ? `is ${run.state}` : "is gone"}`;
  if (run.stage !== round.stage) return `the run left stage ${round.stage}`;
  const newest = latestRound(db, round.run_id, round.stage);
  if (newest && newest.id !== round.id) return `round ${newest.id} replaced it`;
  return null;
}

/**
 * Start what the open rounds can start now, and settle the ones whose lenses have all ended. A full worker pool
 * holds a round, except that a round with no lens running may lend its waiting run's own idle worker slot to one
 * lens, so a full pool never wedges a panel; a usage pause or an untested harness holds only that round.
 * Returns how many lenses started.
 */
export async function drainPanels(deps: PanelDeps, stopped: () => boolean = () => false): Promise<number> {
  const { db } = deps;
  let started = 0;
  let host: HostVerdict | null = null;
  const untested = new Map<HarnessId, boolean>();
  for (const listed of openRounds(db)) {
    if (stopped() || stopping) break;
    const run = getRunWithPolicy(db, listed.run_id);
    const gone = orphaned(db, run, listed);
    if (gone) {
      abortAll(tx(db, () => cancelRound(db, listed, gone, deps.now())));
      continue;
    }
    let round = listed;
    if (round.head_sha === null) {
      const ready = await prepare(deps, run!, round);
      if (!ready) continue;
      round = getRound(db, round.id)!;
      if (round.state === "settled") continue;
    }
    const startable = nextMembers(deps, round);
    if (startable === "finish") {
      finish(deps, round);
      continue;
    }
    if (run!.held_at !== null) continue;
    if (startable.length === 0) continue;
    const lenses = roundLenses(db, round.id);
    if (usageGate(db, deps.now(), run!.account ?? run!.harness, null) !== "open") continue;
    if (await harnessUntested(deps, run!.harness, untested)) continue;
    const caps = capacityConfig(deps.config()).pools;
    let lend = fullPools(db, caps, [WORKER_POOL]).length > 0;
    if (lend && (lenses.some((l) => l.state === "running") || workerSlot(db, run!.id) === null)) continue;
    host ??= await deps.host();
    if (!host.ok) break;
    for (const lens of startable) {
      if (stopped() || stopping) break;
      let took: boolean;
      try {
        took = tx(db, () => startLens(db, round, lens.lens, caps, deps.now(), lend));
      } catch (error) {
        if (error instanceof OverCapacity) break;
        throw error;
      }
      if (!took) continue;
      lend = false;
      launch(deps, run!, round, lens);
      started++;
    }
  }
  return started;
}

/**
 * The round's members to start now, in order: the reviewers, then the lead, then the checker; "finish" once every one
 * has ended. The checker is queued only after the reviewers and the lead end and serious proven findings wait for it;
 * with none, the round finishes without it (docs/notes/2026-12-16-review-panel-findings-sg.md).
 */
function nextMembers(deps: PanelDeps, round: RoundRow): LensRow[] | "finish" {
  const { db } = deps;
  const lenses = roundLenses(db, round.id);
  if (!reviewersEnded(db, round.id)) return queued(reviewers(lenses));
  const lead = lenses.find((l) => l.role === "lead");
  if (lead && !ended(lead)) return queued([lead]);
  let checker = lenses.find((l) => l.role === "checker");
  if (!checker) {
    const toCheck = checkable(roundFindingsSoFar(db, round.id).findings);
    if (toCheck.length === 0) return "finish";
    tx(db, () => {
      if (!checkerOf(db, round.id)) addChecker(db, round, checkerDef(), toCheck.length, deps.now());
    });
    checker = checkerOf(db, round.id)!.row;
  }
  return ended(checker) ? "finish" : queued([checker]);
}

function queued(rows: readonly LensRow[]): LensRow[] {
  return rows.filter((l) => l.state === "queued");
}

/** Is the run's harness version untested by the gate, now? Once per harness per drain; a gate that throws holds too. */
async function harnessUntested(deps: PanelDeps, harness: HarnessId, seen: Map<HarnessId, boolean>): Promise<boolean> {
  const known = seen.get(harness);
  if (known !== undefined) return known;
  let held: boolean;
  try {
    held = (await gateHarness(deps.db, deps.config(), harness, deps.startDeps.harnessVersion, "daemon", "panel-launch", deps.now)).state === "unverified";
  } catch (error) {
    deps.log(`panel: checking ${harness} failed, so its lenses wait: ${(error as Error).message}`);
    held = true;
  }
  seen.set(harness, held);
  return held;
}

/**
 * Where the builder reads the round's findings: under the task's report directory, by its real path. The worker can
 * write there, so a write goes only to a directory that still resolves to itself (no symlink moves it).
 */
function reportDir(config: FlowrynConfig, round: RoundRow): string {
  return join(realpathSync(dirname(reportDirFor(config, round.task_id))), round.task_id, "panel", `${round.stage}-r${round.round_no}`);
}


/**
 * Before the first lens: the head, base and stat recorded on the round, and the diff every lens reads written
 * once to the daemon's own directory. An empty or unreadable diff, or a diff the daemon cannot keep, settles the
 * round at once (nothing to read), unreadable with a note and an item. A report directory that cannot be made, or
 * resolves elsewhere (a symlink the worker planted), only loses the copies people read: the lenses still run, and
 * the round's note says why it has no directory.
 */
async function prepare(deps: PanelDeps, run: RunWithPolicy, round: RoundRow): Promise<boolean> {
  const { db } = deps;
  const project = getProject(db, run.project_id);
  const settle = (note: string, warn: boolean): false => {
    tx(db, () => {
      settleRound(db, round, [], note, deps.now(), warn);
      routeSendBack(db, round, deps.now(), note);
    });
    deps.kick();
    return false;
  };
  if (!project) return settle(`its project ${run.project_id} is gone`, true);
  const head = await deps.git(["rev-parse", "HEAD"], run.worktree_path);
  if (head.code !== 0) return settle(`git rev-parse HEAD failed in the worktree (exit ${head.code})`, true);
  const diff = await prDiff(deps.git, run.worktree_path, run.base_branch ?? project.default_branch);
  const design = designOf(round);
  if (design !== null) {
    // A design panel reads the design's copy, not a diff: the base only says where the project's rules are read from.
    if (!existsSync(design.page)) return settle("the design panel's copy of the design is gone", true);
    const report = makeReportDir(deps.config(), round);
    const base = "error" in diff ? head.stdout.trim() : diff.base;
    tx(db, () => prepareRound(db, round, { head: head.stdout.trim(), base, stat: "", dir: report.dir, note: report.note }, deps.now()));
    return true;
  }
  if ("error" in diff) return settle(`the panel could not read the change: ${diff.error}`, true);
  if (diff.diff.trim() === "") return settle(`the change has no diff over ${run.base_branch ?? project.default_branch}: nothing to review`, false);
  // A send-back panel (the fix workflow's review) does not read a small change: plain code decides, then routes the run on.
  const small = sendsBack(positionOf(db, run, run.kind).stage) ? smallChange(diff.diff) : null;
  if (small !== null) return settle(`skipped: ${small}`, false);
  try {
    const own = panelDir(deps.config(), round);
    mkdirSync(own, { recursive: true, mode: 0o700 });
    writeFileAtomic(join(own, "diff.patch"), diff.diff);
  } catch (error) {
    return settle(`the round's diff could not be kept: ${(error as Error).message}`, true);
  }
  const gated = await lensesToSkip(deps, run, round, diff.base, run.base_branch ?? project.default_branch);
  const report = makeReportDir(deps.config(), round);
  tx(db, () => prepareRound(db, round, { head: head.stdout.trim(), base: diff.base, stat: diff.stat, dir: report.dir, note: report.note, ...gated }, deps.now()));
  return true;
}

/**
 * The lenses this change gives nothing to read (docs/notes/2026-12-23-review-panels-run-hs.md): each reviewer whose
 * `when_changed` matches no file changed since `base` (the merge base the lenses' diff starts from), judged by the
 * verify steps' own gate; and the lead too when every reviewer is skipped, since it only joins their findings. The
 * changed files are read only when a reviewer has globs; when they cannot be read, every lens runs and the error is kept.
 */
async function lensesToSkip(deps: PanelDeps, run: RunWithPolicy, round: RoundRow, base: string, branch: string): Promise<{ skipped: SkippedLens[]; changedError: string | null }> {
  const lenses = roundLenses(deps.db, round.id);
  const readers = reviewers(lenses);
  if (!readers.some((l) => lensDefOf(l).when_changed?.length)) return { skipped: [], changedError: null };
  const changed = await filesSince(deps.git, run.worktree_path, base, branch);
  if ("error" in changed) {
    deps.log(`panel: ${round.id} runs every lens, since the changed files are unknown: ${changed.error}`);
    return { skipped: [], changedError: changed.error };
  }
  const skipped: SkippedLens[] = readers.flatMap((l) => {
    const gate = changeGate(lensDefOf(l), changed);
    return "skip" in gate ? [{ lens: l.lens, reason: gate.skip }] : [];
  });
  const lead = lenses.find((l) => l.role === "lead");
  if (lead && skipped.length === readers.length) skipped.push({ lens: lead.lens, reason: "skipped: every lens whose findings it joins was skipped" });
  return { skipped, changedError: null };
}

/** The round's report directory, or null with why: it could not be made, or it resolves elsewhere (a symlink). */
function makeReportDir(config: FlowrynConfig, round: RoundRow): { dir: string | null; note: string | null } {
  try {
    mkdirSync(reportDirFor(config, round.task_id), { recursive: true, mode: 0o700 });
    const dir = reportDir(config, round);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (realpathSync(dir) !== dir) return { dir: null, note: `the report directory ${dir} resolves elsewhere (a symlink), so the findings file was not written; $FLOWRYN_BIN stage show and flowryn show ${round.task_id} list them` };
    return { dir, note: null };
  } catch (error) {
    return { dir: null, note: `the report directory could not be made (${(error as Error).message}), so the findings file was not written; $FLOWRYN_BIN stage show and flowryn show ${round.task_id} list them` };
  }
}

/** The project's rules as its default branch has them at the change's base: the worker cannot rewrite them. */
export async function rulesAtBase(git: GitRunner, worktree: string, base: string): Promise<{ name: string; text: string }[]> {
  const out: { name: string; text: string }[] = [];
  for (const name of RULE_FILES) {
    const shown = await git(["show", `${base}:${name}`], worktree);
    if (shown.code === 0 && shown.stdout.trim().length > 0) out.push({ name, text: cut(shown.stdout, MAX_RULE_BYTES) });
  }
  return out;
}

/** A reviewer's system prompt: the reply contract, then the lens's own text (scripts/lab/lens-replay.ts scores a candidate text through it). */
export function reviewLensContract(text: string, proves: boolean): string {
  return `${lensContract(proves)}\n\n${cut(text, MAX_RULE_BYTES)}`;
}

/** A reviewer's prompt: the brief, the spec, the project's rules from its base, then the diff, each fenced. */
export function lensPrompt(parts: { lens: string; brief: string; spec: string | null; rules: readonly { name: string; text: string }[]; diff: string; base: string; stat: string; checkout: string }): string {
  return [
    `Lens: ${parts.lens}. Review this change through your lens. Its head is checked out at ${parts.checkout}.`,
    block("The task's brief", cut(parts.brief.trim() || "(no brief was recorded)", MAX_RULE_BYTES)),
    block("The approved design spec", cut(parts.spec?.trim() || "(no approved design spec: review against the brief)", MAX_RULE_BYTES)),
    ...parts.rules.map((r) => block(`The project's ${r.name}, from its main branch at ${parts.base.slice(0, 12)}`, r.text)),
    block(`The diff from ${parts.base.slice(0, 12)} to the head (files: ${parts.stat.trim().split("\n").at(-1)?.trim() ?? "-"})`, cut(parts.diff, MAX_DIFF_BYTES)),
    "Reply with the JSON object only, as your instructions say.",
  ].join("\n\n");
}

/** A design lens's prompt: the brief, the design page and spec, then the project's rules, each fenced; the folder holds the screenshots and mockups. */
export function designLensPrompt(parts: { lens: string; brief: string; page: string; spec: string | null; folder: string; rules: readonly { name: string; text: string }[]; base: string; checkout: string }): string {
  return [
    `Lens: ${parts.lens}. Try to break this design through your lens. Its folder (the design page, its build spec, today's screenshots and the proposed mockups) is ${parts.folder}; the repository checkout with today's code is ${parts.checkout}.`,
    block("The task's brief", cut(parts.brief.trim() || "(no brief was recorded)", MAX_RULE_BYTES)),
    block("The design page", cut(parts.page, MAX_DIFF_BYTES)),
    block("The build spec", cut(parts.spec?.trim() || "(the design has no build spec)", MAX_RULE_BYTES)),
    ...parts.rules.map((r) => block(`The project's ${r.name}, from its main branch at ${parts.base.slice(0, 12)}`, r.text)),
    "Reply with the JSON object only, as your instructions say.",
  ].join("\n\n");
}

/** The lead's prompt: the merged findings, fenced. */
export function leadPrompt(merged: readonly MergedFinding[]): string {
  return [block("The merged findings", JSON.stringify(merged.map((f) => ({ id: f.id, file: f.file, line: f.line, severity: f.severity, finding: f.finding, lenses: f.lenses })), null, 2)), 'Reply with {"same": [...]} only.'].join("\n\n");
}

function launch(deps: PanelDeps, run: RunWithPolicy, round: RoundRow, lens: LensRow): void {
  const job = lensJob(round, lens.lens).id;
  const controller = new AbortController();
  active.set(job, controller);
  const done = runLens(deps, run, round, lens, controller)
    .then((end) => {
      // A cancel already ended the row, so this records nothing; a daemon stop queues the lens again once.
      tx(deps.db, () => endLens(deps.db, round, lens.lens, end ?? { state: "retry", reason: "the daemon stopped during this lens", costUsd: null }, deps.now()));
    })
    .catch((error: unknown) => {
      deps.log(`panel ${job}: ${(error as Error).message}`);
      tx(deps.db, () => endLens(deps.db, round, lens.lens, { state: "failed", reason: `the runner failed: ${(error as Error).message}`, costUsd: null }, deps.now()));
    })
    .finally(() => {
      active.delete(job);
      finished.delete(done);
      deps.kick();
    });
  finished.add(done);
}

/** One lens call, read by plain code. Null: stopped (a daemon stop or a cancel), nothing to record. */
async function runLens(deps: PanelDeps, run: RunWithPolicy, round: RoundRow, row: LensRow, controller: AbortController): Promise<LensEnd | null> {
  const config = deps.config();
  const def: LensDef = lensDefOf(row);
  const project = getProject(deps.db, run.project_id);
  if (!project) return { state: "failed", reason: `its project ${run.project_id} is gone`, costUsd: null };
  const binary = resolveTool(config, run.harness);
  if (!binary) return { state: "failed", reason: `${run.harness} is not installed or not in [tools]`, costUsd: null };
  const account = runAccount(config, project, run.account, run.harness);
  // A lens's model and the project's review_model are Claude models (as a stage's is): a Pi run keeps its own.
  const model = (run.harness === "claude" ? (def.model ?? projectReviewModel(config, project.id)) : null) ?? run.model ?? account.model;
  const workers = workersFor(workersConfig(config), account, { model, effort: account.effort });
  const own = panelDir(config, round);
  const design = designOf(round);
  let contract: string;
  let prompt: string;
  let replyRule = LENS_REPLY;
  let parseReply: (text: string) => Reading = (text) => parseLensReply(def.lens, text);
  if (row.role === "lead") {
    contract = LEAD_CONTRACT;
    prompt = leadPrompt(mergedSoFar(deps.db, round.id));
  } else if (row.role === "checker") {
    const toCheck = checkable(roundFindingsSoFar(deps.db, round.id).findings);
    contract = CHECKER_CONTRACT;
    replyRule = CHECKER_REPLY;
    prompt = checkerPrompt(toCheck, run.worktree_path);
    parseReply = (text) => readVerdicts(text, toCheck, run.worktree_path);
  } else if (design !== null) {
    const text = lensText(config.state_dir, def.lens, def.skill, undefined, "design");
    if (!text.ok) return { state: "failed", reason: text.reason, costUsd: null };
    const read = readDesign(design);
    if (read === null || round.base_sha === null) return { state: "failed", reason: "the design panel's copy of the design is gone", costUsd: null };
    const rules = await rulesAtBase(deps.git, run.worktree_path, round.base_sha);
    contract = `${DESIGN_LENS_CONTRACT}\n\n${cut(text.text, MAX_RULE_BYTES)}`;
    replyRule = DESIGN_LENS_REPLY;
    prompt = designLensPrompt({ lens: def.lens, brief: dispatchedBody(deps.db, run.id), page: read.page, spec: read.spec, folder: dirname(design.page), rules, base: round.base_sha, checkout: run.worktree_path });
  } else {
    const text = lensText(config.state_dir, def.lens, def.skill);
    if (!text.ok) return { state: "failed", reason: text.reason, costUsd: null };
    const diff = await readDiff(own);
    if (diff === null || round.base_sha === null) return { state: "failed", reason: "the round's diff is gone", costUsd: null };
    const rules = await rulesAtBase(deps.git, run.worktree_path, round.base_sha);
    contract = reviewLensContract(text.text, text.proves);
    replyRule = replyRuleFor(text.proves);
    parseReply = (reply) => parseLensReply(def.lens, reply, text.proves);
    prompt = lensPrompt({ lens: def.lens, brief: dispatchedBody(deps.db, run.id), spec: approvedSpec(deps.db, run.task_id)?.text ?? null, rules, diff, base: round.base_sha, stat: round.diff_stat ?? "", checkout: run.worktree_path });
  }
  const ask = (text: string) =>
    readOnlyCall({
      label: `panel ${round.id} ${def.lens}`,
      harness: run.harness,
      binary,
      workers,
      contract,
      dir: join(own, `${def.lens}-call`),
      worktree: run.worktree_path,
      ...(design !== null ? { alsoReads: [dirname(design.page)] } : {}),
      prompt: text,
      maxUsd: def.max_usd,
      timeoutMs: def.timeout_ms,
      signal: controller.signal,
      ...(deps.env ? { env: deps.env } : {}),
      ...(deps.call ? { call: deps.call } : {}),
    });
  const first = await ask(prompt);
  if (!first.ok) return callFailed(first, first.costUsd);
  writeQuietly(join(own, `${def.lens}.raw.txt`), first.text);
  if (row.role === "lead") return { state: "done", findings: [], notes: [], costUsd: first.costUsd, stored: first.text };
  let reply = parseReply(first.text);
  let costUsd = first.costUsd;
  if (!reply.ok) {
    // One retry in the same slot, the reply rule restated; a second unreadable reply fails the lens.
    const again = await ask(retryPrompt(prompt, reply.reason, first.text, replyRule));
    costUsd = again.costUsd === null ? costUsd : (costUsd ?? 0) + again.costUsd;
    if (!again.ok) return callFailed(again, costUsd);
    writeQuietly(join(own, `${def.lens}.retry.raw.txt`), again.text);
    reply = parseReply(again.text);
    if (!reply.ok) return { state: "failed", reason: `${reply.reason}, again after a retry that restated it`, costUsd };
  }
  const kept = reply.stored ?? reply.findings;
  if (round.dir !== null) writeQuietly(join(round.dir, `${def.lens}.json`), `${JSON.stringify({ findings: kept, notes: reply.notes }, null, 2)}\n`);
  return { state: "done", findings: reply.findings, notes: reply.notes, costUsd, ...(reply.stored ? { stored: reply.stored } : {}) };
}

/** A member's reply as plain code read it: a lens's findings, or the checker's tried findings to store in their place. */
type Reading = { ok: true; findings: LensFinding[]; notes: string[]; stored?: CheckedFinding[] } | { ok: false; reason: string };

/** The most of a cited file the checker's cite check reads to count its lines. */
const MAX_CITE_BYTES = 4 * 1024 * 1024;

/**
 * A disproof's cite names a line that exists: a file under the checkout by real path (a symlink the change planted
 * cannot point the check elsewhere), and a line within it. Reads only the file's line count.
 */
export function citeExists(worktree: string, cite: string): boolean {
  const parsed = parseCite(cite);
  if (parsed === null) return false;
  try {
    const root = realpathSync(worktree);
    const path = realpathSync(join(root, parsed.file));
    if (!isUnder(path, root)) return false;
    const stat = statSync(path);
    if (!stat.isFile() || stat.size > MAX_CITE_BYTES) return false;
    return parsed.line <= lineCount(readFileSync(path, "utf8"));
  } catch {
    return false;
  }
}

function lineCount(text: string): number {
  if (text === "") return 0;
  const lines = text.split("\n").length;
  return text.endsWith("\n") ? lines - 1 : lines;
}

/**
 * The checker's reply: each finding it was given with its verdict. A disproof whose cite names no line in the
 * checkout stands as unsure, with a note, so only an argued disproof drops a finding.
 */
function readVerdicts(text: string, toCheck: readonly MergedFinding[], worktree: string): Reading {
  const reply = parseCheckerReply(text, toCheck.map((f) => f.id));
  if (!reply.ok) return reply;
  const notes = [...reply.notes];
  const stored = toCheck.map((f, i): CheckedFinding => {
    const v = reply.verdicts[i]!;
    if (v.verdict === "disproved" && !citeExists(worktree, v.cite!)) {
      notes.push(`${f.id}: disproved citing ${v.cite}, a line not in the checkout, so it stands as unsure`);
      return { ...f, verdict: "unsure", cite: null, why: v.why };
    }
    return { ...f, verdict: v.verdict, cite: v.cite, why: v.why };
  });
  return { ok: true, findings: [], notes, stored };
}

/**
 * The checker's prompt: each serious proven finding's place, claim, trigger and consequence, fenced, and the checkout.
 * Never the lens's evidence or reachability: the checker judges the claim on the code, not on the lens's reasoning.
 */
export function checkerPrompt(findings: readonly MergedFinding[], checkout: string): string {
  const claims = findings.map((f) => ({ id: f.id, file: f.file, line: f.line, finding: f.finding, trigger: f.proof!.trigger, consequence: f.proof!.consequence }));
  return [`Try to disprove each finding below against the change's head, checked out at ${checkout}.`, block("The findings to check", JSON.stringify(claims, null, 2)), "Reply with the JSON object only, as your instructions say."].join("\n\n");
}

/** A lens call that gave no reply: stopped (null), a spawn failure to queue again, or a failure. */
function callFailed(result: Extract<ReadOnlyResult, { ok: false }>, costUsd: number | null): LensEnd | null {
  if (result.aborted) return null;
  return { state: result.spawnFailed ? "retry" : "failed", reason: result.reason, costUsd };
}

/** The most of an unreadable reply a retry's prompt carries back to the lens. */
const MAX_PREVIOUS_REPLY_BYTES = 32 * 1024;

/**
 * A lens's second try after a reply plain code could not read: the same prompt, the previous reply fenced as data
 * (so the lens can restate its findings rather than review again), and the contract's reply rule word for word.
 */
export function retryPrompt(prompt: string, reason: string, previous: string, replyRule: string): string {
  return [
    prompt,
    block("Your previous reply, which could not be read", cut(previous, MAX_PREVIOUS_REPLY_BYTES)),
    `Your previous reply could not be read: ${reason}. Your instructions' reply rule, restated:`,
    replyRule,
    "Reply again with that JSON object alone: no words before or after it, no code fence.",
  ].join("\n\n");
}

/** The design round's copy of the page and spec, as text; null when either is gone (the lens fails, saying so). */
function readDesign(design: DesignRead): { page: string; spec: string | null } | null {
  try {
    return { page: readFileSync(design.page, "utf8"), spec: design.spec !== null ? readFileSync(design.spec, "utf8") : null };
  } catch {
    return null;
  }
}

async function readDiff(own: string): Promise<string | null> {
  try {
    return await Bun.file(join(own, "diff.patch")).text();
  } catch {
    return null;
  }
}

/**
 * A file kept for people to read; the database is the record, so a write failure is logged by the caller's note only.
 * Written by rename into a directory that still resolves to itself, so a symlink planted at the file or the directory is never followed.
 */
function writeQuietly(path: string, text: string): boolean {
  try {
    if (realpathSync(dirname(path)) !== dirname(path)) return false;
    writeFileAtomic(path, text);
    return true;
  } catch {
    return false;
  }
}

/**
 * Every member has ended: merge, apply the lead's groups and the checker's verdicts, write the findings file, settle.
 * A checker that did not report drops nothing: every finding routes, and the notes say why none was tried.
 */
function finish(deps: PanelDeps, round: RoundRow): void {
  const { db } = deps;
  const soFar = roundFindingsSoFar(db, round.id);
  const notes = lensNotes(db, round.id);
  if (soFar.leadNote) notes.push(soFar.leadNote);
  const checker = checkerOf(db, round.id);
  if (checker && checker.row.state !== "done") notes.push(`the checker did not report (${checker.row.reason ?? checker.row.state}); nothing was dropped`);
  const { findings: merged, dropped } = applyVerdicts(soFar.findings, checker?.checked ?? []);
  const unchecked = round.design !== null ? uncheckedNote(merged) : null;
  if (unchecked) notes.push(unchecked);
  const missing = notReported(db, round.id);
  const markdown = findingsMarkdown({ stage: round.stage, head: round.head_sha, findings: merged, notReported: missing, notes, design: round.design !== null, dropped });
  const wrote = round.dir !== null && writeQuietly(join(round.dir, "findings.md"), markdown) && writeQuietly(join(round.dir, "merged.json"), `${JSON.stringify(merged, null, 2)}\n`);
  tx(db, () => {
    settleRound(db, round, merged, wrote ? null : (round.note ?? `the findings file could not be written to ${round.dir}; $FLOWRYN_BIN stage show and flowryn show ${round.task_id} list them`), deps.now(), missing.length > 0 || !wrote);
    routeSendBack(db, round, deps.now());
  });
  deps.kick();
}
