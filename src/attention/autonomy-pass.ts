import { FlowrynError } from "../api/errors.ts";
import type { FlowrynConfig } from "../config/config.ts";
import { getMeta, setMeta, tx, type Db } from "../db/db.ts";
import { appendEvent } from "../db/events.ts";
import { recordIntent } from "../journal/journal.ts";
import { docProblems } from "../lifecycle/brief.ts";
import { CI_WAIT_ORIGIN, declaresNoCi } from "../lifecycle/ci-wait.ts";
import { answerDecision } from "../lifecycle/decision-verbs.ts";
import { reasonForChoice, type DecisionRow } from "../lifecycle/decisions.ts";
import { deliveredOf, prEvidence } from "../lifecycle/delivery.ts";
import { requireDesignPinned } from "../lifecycle/design-spec.ts";
import { requireDraftPageShown } from "../lifecycle/draft.ts";
import { GATE_QUESTION_RESERVED } from "../lifecycle/gate-questions.ts";
import { dispatchedBody } from "../lifecycle/launcher.ts";
import { getProject } from "../lifecycle/projects.ts";
import { getRunWithPolicy, holdReason, isTerminal, taskTitle, type RunWithPolicy } from "../lifecycle/runs.ts";
import { isHeld } from "../lifecycle/hold.ts";
import { DESIGN_SKILL, openGate, stageSkill, type GateRow } from "../lifecycle/stages.ts";
import { AUTONOMOUS_CHANNEL, autonomyActor, autonomyForRun, getAutonomy, liveAutonomy, startedUnderAutonomy, projectsOf, type AutonomyRow } from "../policy/autonomy.ts";
import { designGateIsUsers, leaderAwayGrant, leaderJudgesNext, recordGatePass, verifierEscalated } from "../policy/gates.ts";
import type { GitRunner } from "../policy/landed.ts";
import { createAutoMerge, supersedeAutoMerge } from "../verify/auto-merge.ts";
import { landingQueued, verifyConfig } from "../verify/config.ts";
import { verifyPolicyId } from "../verify/policy.ts";
import { finishedAtHead } from "../verify/store.ts";
import { sanitizeLine } from "../util/sanitize.ts";
import { openItem, findOpenRunItem, openParkItems, resolveParkItems } from "./items.ts";
import { keywordClasses, RESERVED_CLASSES, type DecisionsConfig } from "./decisions-policy.ts";
import { exemptFinding } from "./real-actions.ts";

/**
 * Unattended mode's pass (docs/notes/2026-11-05-unattended-mode-one-9e.md), on the attention
 * tick while a standing approval is live (src/policy/autonomy.ts), for its projects only:
 *
 * - a worker question (and a review gate's) is answered with the worker's own
 *   recommendation, `answered_by = worker`, `via = autonomous`, with its why kept; a question
 *   of a protected kind (PARKING_CLASSES), one the worker marked for the user, a sensitive
 *   task's, or one whose recommendation would skip CI without `no_ci`, is parked: its task is
 *   held for the user's answer and a P1 item waits for the morning; one with no
 *   recommendation is left to the leader, as today;
 * - a review gate whose questions are all answered passes on channel `autonomous` when its
 *   task carried a full brief (or is a plan phase) and its pinned page and spec are unchanged;
 *   otherwise it is parked with why;
 * - a ready ship on a project that merges by hand gets the verify-backed auto-merge, which
 *   merges under the standing approval (src/policy/merge.ts); a landing-queue project's line
 *   takes it itself (src/verify/landing-queue.ts).
 *
 * Nothing here can be reached by a worker's or a leader's call. The one leader write on the
 * channel is `flowryn gate pass` on a design review or a verifier's escalation while the user is away (leaderAwayGrant).
 * Plain code: rule checks and existing state machines; no model.
 */

/** The classes that park a task under autonomy: every keyword class but merge, which only asks for the record the grant is. */
export const PARKING_CLASSES = RESERVED_CLASSES.filter((c) => c !== "merge");

const NOMISTAKES_KINDS = ["nomistakes", "nomistakes-floor", "nomistakes-unread"];
/** Answers that skip CI: taken only when the default branch's .no-mistakes.yaml says no_ci. */
const SKIPS_CI = ["accept-without-ci"];
const CI_TEXT = /\b(ci|checks?)\b|never started/i;

/** A decide through the finding rule names its rule and the classes it set aside. */
export type QuestionVerdict = { action: "decide"; choice: string; rule?: string; classes?: string[] } | { action: "park"; why: string; klass: string | null } | { action: "skip"; why: string };

export interface QuestionFacts {
  /** The default branch's .no-mistakes.yaml declares no_ci: true (null: not read). */
  noCi: boolean | null;
}

/** The recommendation as an answer, or null when it names no option (a text question takes its text). */
function recommendedChoice(d: DecisionRow): string | null {
  const rec = d.recommendation?.trim() ?? "";
  if (rec.length === 0) return null;
  if (d.kind === "text") return rec;
  const options = JSON.parse(d.options) as string[];
  if (d.kind === "multi") {
    const parts = rec.split(",").map((p) => p.trim()).filter((p) => p.length > 0);
    return parts.length > 0 && parts.every((p) => options.includes(p)) ? parts.join(", ") : null;
  }
  return options.includes(rec) ? rec : null;
}

/** The worker marked the question for the user with its own words (`ask --reserved`). */
function workerReserved(d: DecisionRow): boolean {
  const reason = d.reserved_reason;
  if (reason === null || d.reserved_class !== null || d.gate_id !== null || d.origin === CI_WAIT_ORIGIN) return false;
  return reason !== GATE_QUESTION_RESERVED && reason !== "merge" && !reason.startsWith("nomistakes:");
}

/** The protected classes a question has: its recorded class, then every class its wording names. */
function protectedClasses(d: DecisionRow): string[] {
  const recorded = d.reserved_class !== null && (PARKING_CLASSES as readonly string[]).includes(d.reserved_class) ? [d.reserved_class] : [];
  return [...new Set([...recorded, ...keywordClasses(`${d.question}\n${d.context ?? ""}`)])];
}

/**
 * What autonomy does with an open question. Pure: the run and the facts are read before.
 * The wording is checked with every protected class on, whatever [decisions] reserved_classes
 * narrows; `[decisions] unattended_findings` may decide a protected one through the finding rule
 * (src/attention/real-actions.ts), never a worker-reserved or sensitive task's question.
 */
export function autonomyVerdict(d: DecisionRow, run: Pick<RunWithPolicy, "state" | "sensitive"> | null, cfg: DecisionsConfig, facts: QuestionFacts): QuestionVerdict {
  if (d.state !== "open") return { action: "skip", why: "not open" };
  if (d.run_id === null) return { action: "skip", why: "standalone decision" };
  if (d.autonomy_state != null) return { action: "skip", why: `already ${d.autonomy_state}` };
  if (!run || isTerminal(run.state)) return { action: "skip", why: "its run is over" };
  if (workerReserved(d)) return { action: "park", why: `the worker marked it for the user: ${sanitizeLine(d.reserved_reason!, 120)}`, klass: null };
  if (run.sensitive === 1) return { action: "park", why: "a sensitive task's question", klass: null };
  const choice = recommendedChoice(d);
  const classes = protectedClasses(d);
  let exemption: { rule: string; classes: string[] } | null = null;
  if (classes.length > 0) {
    const klass = classes[0]!;
    const base = klass === d.reserved_class ? `a ${klass} question` : `its wording names a ${klass} step`;
    if (cfg.unattended_findings === "off") return { action: "park", why: base, klass };
    if (choice === null) return { action: "park", why: `${base}: no recommendation among its options`, klass };
    const ex = exemptFinding({ mode: cfg.unattended_findings, classes, record: d.nm_record, choice, texts: [d.question, d.context, d.note] });
    if (!ex.exempt) return { action: "park", why: `${base}: ${ex.why}`, klass };
    exemption = { rule: ex.rule, classes: ex.classes };
  }
  if (choice === null) return { action: "skip", why: "no recommendation among its options: the leader decides" };
  if (reasonForChoice(d, choice) === null) return { action: "skip", why: "no reason recorded for its recommendation: the leader decides" };
  const ciRelated = d.origin === CI_WAIT_ORIGIN ? SKIPS_CI.includes(choice) : NOMISTAKES_KINDS.includes(d.reserved_class ?? "") && ["approve", "skip"].includes(choice) && CI_TEXT.test(d.question);
  if (ciRelated && facts.noCi !== true) return { action: "park", why: `${choice} skips CI, and the default branch's .no-mistakes.yaml does not say no_ci`, klass: null };
  return exemption ? { action: "decide", choice, ...exemption } : { action: "decide", choice };
}

export interface GateFacts {
  /** The task's dispatch brief passes the ship brief check, or the task is a plan phase. */
  briefOk: boolean;
  /** The run started after the autonomy migration. */
  current: boolean;
  /** The gate's stage is a flowryn-design one: it owes a pinned build spec. */
  designStage: boolean;
  /** A design review the user keeps (designGateIsUsers): never passed by the daemon. */
  usersDesign: boolean;
  /** A verifier's escalated gate (verifierEscalated): never passed by the daemon. */
  escalated: boolean;
  /** The user is away, so a design review or escalation is the leader's to judge (leaderAwayGrant): a reviewer-kept one only once the daemon could not pass it. */
  leaderJudges: boolean;
}

/**
 * Why a gate the daemon never passes is parked: for the leader while it judges the gate, else for the user. Null for any
 * other gate, a reviewer-kept design review included: its evidence decides.
 */
function judgedGateWhy(facts: Pick<GateFacts, "usersDesign" | "escalated" | "leaderJudges">): string | null {
  if (facts.usersDesign) return facts.leaderJudges ? USERS_DESIGN_AWAY_WHY : USERS_DESIGN_WHY;
  if (facts.escalated) return facts.leaderJudges ? ESCALATED_AWAY_WHY : ESCALATED_WHY;
  return null;
}

/** Why a user-kept design review is parked while the user is not away: the item tells the leader to show the user the page. */
export const USERS_DESIGN_WHY = "the user's design review (design_gate): show the user the page (a private artifact while away); only they pass it";
/** Why it is parked while the user is away: the leader judges it (docs/notes/2026-11-23-phase-gates-pass-8f.md). */
export const USERS_DESIGN_AWAY_WHY = "the user is away: judge the design after a second pass; publish the page as a private artifact for the record";
/** Why a verifier's escalated gate (verifierEscalated) is parked while the user is not away: it has no page; its claims are in show. */
export const ESCALATED_WHY = "the verifier escalated it: read its claims (flowryn show), then pass it or send it back to build";
/** Why it is parked while the user is away: the leader judges it, as it does a user-kept design review. */
export const ESCALATED_AWAY_WHY = "the user is away: judge the verifier's claims after a second pass (flowryn show)";
/** Why a reviewer-kept design review the leader was judging goes back to the user when no evidence check fails any more: the daemon could not pass it when it parked it. */
export const REVIEWED_DESIGN_BACK_WHY = "unattended mode could not pass this design review on its evidence: judge it on its page";

/** `next`: the parked item's next step, when it is not the user's `flowryn approve`. */
export type GateVerdict = { action: "pass" } | { action: "park"; why: string; next?: string } | { action: "skip"; why: string };

/** What autonomy does with an open review gate whose questions are answered. Pure apart from the pinned files' digests. */
export function autonomyGateVerdict(run: RunWithPolicy, gate: GateRow, facts: GateFacts): GateVerdict {
  if (!facts.current) return { action: "skip", why: "its run started before unattended mode existed" };
  const leaderStep = facts.leaderJudges ? { next: leaderJudgesNext(run.task_id, gate.id) } : {};
  // Judgement is needed either way: the daemon never passes it.
  const judged = judgedGateWhy(facts);
  if (judged !== null) return { action: "park", why: judged, ...leaderStep };
  // Any other gate passes on its evidence first; one that cannot (a reviewer-kept design review) is the leader's while the user is away.
  const why = evidenceRefusal(run, gate, facts);
  return why === null ? { action: "pass" } : { action: "park", why, ...leaderStep };
}

/** Why the daemon cannot pass this gate on its evidence, or null when it can. */
function evidenceRefusal(run: RunWithPolicy, gate: GateRow, facts: Pick<GateFacts, "briefOk" | "designStage">): string | null {
  if (!facts.briefOk) return "its task was dispatched without a full brief";
  if (!gate.review_url && !gate.page_path) return "the review has no page";
  if (facts.designStage && !gate.spec_digest) return "the design review pinned no build spec";
  try {
    requireDraftPageShown(run, gate);
    requireDesignPinned(run, { ...gate, spec_path: gate.spec_path ?? null, page_path: gate.page_path ?? null, spec_digest: gate.spec_digest ?? null, page_digest: gate.page_digest ?? null });
  } catch (error) {
    if (error instanceof FlowrynError) return error.message;
    throw error;
  }
  return null;
}

export interface AutonomyPassDeps {
  db: Db;
  config(): FlowrynConfig;
  decisions(): DecisionsConfig;
  git: GitRunner;
  now(): number;
  log(message: string): void;
}

export interface AutonomyOutcome {
  /** Runs steered with an answer. */
  steered: string[];
  /** Gates passed (the scheduler should look). */
  passed: string[];
  parked: string[];
  merges: string[];
}

function parkedGateKey(gate: string): string {
  return `autonomy_parked:${gate}`;
}

/** The parked mark names the grant, and whether the leader was told to judge the gate (leaderAwayGrant). */
const LEADER_JUDGES_MARK = " leader";

function parkedForLeader(mark: string): boolean {
  return mark.endsWith(LEADER_JUDGES_MARK);
}

/** Resolve the open items a gate's own park opened, so a re-park replaces its next step. */
function resolveGateParkItems(db: Db, runId: string, gateId: string, now: number): void {
  resolveParkItems(db, openParkItems(db, runId).filter((i) => i.gate === gateId).map((i) => i.id), "daemon", now);
}

/** Open the task's morning item and hold it once. Call inside a transaction. */
function park(db: Db, row: AutonomyRow, run: RunWithPolicy, what: { decision?: DecisionRow; gate?: GateRow; next?: string }, why: string, klass: string | null, now: number): void {
  const ref = what.decision?.id ?? what.gate?.id ?? run.id;
  const event = appendEvent(db, { source: "daemon", kind: "autonomy.parked", runId: run.id, taskId: run.task_id, payload: { autonomy: row.id, ...(what.decision ? { decision: what.decision.id } : {}), ...(what.gate ? { gate: what.gate.id } : {}), ...(what.next ? { leader: true } : {}), class: klass, why: sanitizeLine(why, 200) }, ts: now });
  if (what.decision) {
    const d = what.decision;
    db.query("UPDATE decisions SET autonomy_state = 'parked', autonomy_id = ?2 WHERE id = ?1").run(d.id, row.id);
    // A run question that did not hold its task becomes blocking, so its answer unholds it (answerDecision); a gate's question is held by its open gate.
    if (d.blocking === 0 && d.gate_id === null) {
      db.query("UPDATE decisions SET blocking = 1 WHERE id = ?1").run(d.id);
      recordIntent(db, { file: "backlog", verb: "hold", taskId: run.task_id, positional: [run.task_id], flags: { reason: holdReason(`autonomy parked on ${d.id}`), kind: "captain" }, now });
    }
  }
  if (what.gate) {
    resolveGateParkItems(db, run.id, what.gate.id, now);
    setMeta(db, parkedGateKey(what.gate.id), what.next ? `${row.id}${LEADER_JUDGES_MARK}` : row.id);
  }
  // A gate's step always gets its own item, even beside another park of the run.
  if (what.gate || !findOpenRunItem(db, "autonomy_parked", run.id)) {
    const next = what.next ?? (what.decision ? `flowryn decide ${what.decision.id} <choice> --by captain` : `flowryn approve ${run.task_id} --gate ${what.gate?.stage ?? ""}`.trim());
    const title = `${sanitizeLine(taskTitle(db, run.task_id), 60)} (${run.task_id})`;
    // The leader's own next step (it names the task) leads, before the title, so the item's short line keeps the pass command whole.
    const line = what.next ? `Parked under unattended mode on ${ref}: ${next}; ${title}; ${sanitizeLine(why, 120)}` : `Parked under unattended mode: ${title} on ${ref}: ${sanitizeLine(why, 120)}; ${next}`;
    openItem(db, { kind: "autonomy_parked", eventSeq: event.seq, taskId: run.task_id, runId: run.id, line, now });
  }
}

/** The questions half: decide or park each open question of a covered live run. Call inside a transaction. */
function passQuestions(db: Db, row: AutonomyRow, cfg: DecisionsConfig, noCi: Map<string, boolean | null>, now: number, out: AutonomyOutcome): void {
  const open = db.query("SELECT * FROM decisions WHERE state = 'open' AND run_id IS NOT NULL AND autonomy_state IS NULL ORDER BY created_at, id").all() as DecisionRow[];
  for (const d of open) {
    const run = getRunWithPolicy(db, d.run_id!);
    if (!run || !autonomyForRun(db, run, now)) continue;
    const verdict = autonomyVerdict(d, run, cfg, { noCi: noCi.get(run.project_id) ?? null });
    if (verdict.action === "skip") continue;
    if (verdict.action === "park") {
      park(db, row, run, { decision: d }, verdict.why, verdict.klass, now);
      out.parked.push(d.id);
      continue;
    }
    const why = sanitizeLine(reasonForChoice(d, verdict.choice)!, 300);
    const done = answerDecision({ db, now: () => now }, d, { choice: verdict.choice, words: `Decided under unattended mode (${row.id}) as the worker recommended: ${why}`, by: "worker", via: AUTONOMOUS_CHANNEL });
    db.query("UPDATE decisions SET autonomy_state = 'decided', autonomy_id = ?2 WHERE id = ?1").run(d.id, row.id);
    appendEvent(db, { source: "daemon", kind: "autonomy.decided", runId: run.id, taskId: run.task_id, payload: { autonomy: row.id, decision: d.id, choice: verdict.choice, class: d.reserved_class, ...(d.gate_id ? { gate: d.gate_id } : {}), ...(verdict.rule ? { rule: verdict.rule, classes: verdict.classes } : {}) }, ts: now });
    if (done.steer) out.steered.push(run.id);
  }
}

interface GateCandidate {
  gate: string;
  run: string;
  head: string;
}

/** Open review gates of covered live runs, not held by the leader, whose questions are all answered and that were not parked (or were parked for the user before the leader came to judge them). */
function gateCandidates(db: Db, now: number): { gate: GateRow; run: RunWithPolicy }[] {
  const gates = db.query("SELECT g.* FROM gates g WHERE g.kind = 'review' AND g.state = 'open' ORDER BY g.id").all() as GateRow[];
  const out: { gate: GateRow; run: RunWithPolicy }[] = [];
  for (const gate of gates) {
    const run = getRunWithPolicy(db, gate.run_id);
    if (!run || isTerminal(run.state) || isHeld(run) || !autonomyForRun(db, run, now)) continue;
    const parked = getMeta(db, parkedGateKey(gate.id));
    if (parked && (parkedForLeader(parked) || leaderAwayGrant(db, run, gate, now) === null)) continue;
    if (db.query("SELECT 1 FROM decisions WHERE gate_id = ?1 AND state = 'open'").get(gate.id)) continue;
    out.push({ gate, run });
  }
  return out;
}

function gateFacts(db: Db, config: FlowrynConfig, run: RunWithPolicy, gate: GateRow, now: number): GateFacts {
  const phase = db.query("SELECT 1 FROM plan_phases WHERE task_id = ?1").get(run.task_id) !== null;
  const body = dispatchedBody(db, run.id);
  return {
    briefOk: phase || (body.trim().length > 0 && docProblems("ship", body).length === 0),
    current: startedUnderAutonomy(db, run.started_at),
    designStage: stageSkill(db, run, gate.stage) === DESIGN_SKILL,
    usersDesign: designGateIsUsers(db, config, run, gate),
    escalated: verifierEscalated(db, run, gate),
    leaderJudges: leaderAwayGrant(db, run, gate, now) !== null,
  };
}

/** The gates half, in the caller's transaction: pass or park each candidate whose head was read. */
function passGates(db: Db, config: FlowrynConfig, row: AutonomyRow, heads: GateCandidate[], now: number, out: AutonomyOutcome): void {
  for (const c of heads) {
    const run = getRunWithPolicy(db, c.run);
    const gate = run ? openGate(db, run.id, "review") : null;
    // Held while its head was read: it waits for the release, unparked.
    if (!run || !gate || gate.id !== c.gate || isHeld(run) || !autonomyForRun(db, run, now)) continue;
    if (db.query("SELECT 1 FROM decisions WHERE gate_id = ?1 AND state = 'open'").get(gate.id)) continue;
    const verdict = autonomyGateVerdict(run, gate, gateFacts(db, config, run, gate, now));
    if (verdict.action === "skip") continue;
    if (verdict.action === "park") {
      park(db, row, run, { gate, next: verdict.next }, verdict.why, null, now);
      out.parked.push(gate.id);
      continue;
    }
    let passed: ReturnType<typeof recordGatePass>;
    try {
      passed = recordGatePass(db, run, gate, { channel: AUTONOMOUS_CHANNEL, actor: autonomyActor(row), head: c.head, config }, now);
    } catch (error) {
      // Its checks refuse before anything is written: the gate is parked with the refusal, for the leader while it judges the gate (else the next pass would take it again).
      if (!(error instanceof FlowrynError)) throw error;
      const next = leaderAwayGrant(db, run, gate, now) ? leaderJudgesNext(run.task_id, gate.id) : undefined;
      park(db, row, run, { gate, next }, error.message, null, now);
      out.parked.push(gate.id);
      continue;
    }
    appendEvent(db, { source: "daemon", kind: "autonomy.gate_passed", runId: run.id, taskId: run.task_id, payload: { autonomy: row.id, gate: gate.id, stage: gate.stage, approval: passed.approval, review_url: gate.review_url, page: gate.page_path ?? null, spec_path: gate.spec_path ?? null, spec_digest: gate.spec_digest ?? null, head: c.head }, ts: now });
    out.passed.push(gate.id);
  }
}

/** A ready ship on a covered project that merges by hand: start its verify-backed auto-merge, once per head. Call inside a transaction. */
function startMerges(db: Db, config: FlowrynConfig, now: number, out: AutonomyOutcome, log: (m: string) => void): void {
  const ready = db.query("SELECT id FROM runs WHERE state = 'ready' AND held_at IS NULL").all() as { id: string }[];
  for (const { id } of ready) {
    const run = getRunWithPolicy(db, id);
    if (!run || run.kind !== "ship" || run.stacked_on || !autonomyForRun(db, run, now) || landingQueued(config, run.project_id, run.delivery_mode)) continue;
    let steps: ReturnType<typeof verifyConfig> = null;
    try {
      steps = verifyConfig(config, run.project_id);
    } catch {
      steps = null;
    }
    if (!steps) continue;
    const delivered = deliveredOf(db, run.task_id);
    if (!delivered) continue;
    const ref = delivered.kind === "pr" ? delivered.ref : `local:${delivered.ref}`;
    if (db.query("SELECT 1 FROM auto_merges WHERE run_id = ?1 AND head_sha = ?2 AND merge = 1").get(run.id, delivered.head)) continue;
    const stoppedVerify = db.query("SELECT 1 FROM auto_merges WHERE run_id = ?1 AND head_sha = ?2 AND state IN ('held', 'sent_back')").get(run.id, delivered.head);
    if (stoppedVerify && finishedAtHead(db, ref, delivered.head, verifyPolicyId(steps))?.state !== "passed") continue;
    const evidence = delivered.kind === "pr" ? prEvidence(db, run.id) : null;
    try {
      // The delivery's auto-verify gives way to the merge, which follows its verify.
      supersedeAutoMerge(db, run.id, "autonomy", "unattended mode merges it", now);
      const row = createAutoMerge(db, config, run, { ref, head: delivered.head, prNumber: evidence?.number ?? null, headRef: evidence?.head_ref ?? (delivered.kind === "pr" ? run.branch : null), worktree: delivered.kind === "local" ? run.worktree_path : null, source: "daemon" }, now);
      out.merges.push(row.id);
    } catch (error) {
      if (!(error instanceof FlowrynError)) throw error;
      log(`autonomy: no auto-merge for ${run.task_id}: ${error.message}`);
    }
  }
}

/** How long a project's no_ci reading is reused: the pass runs every second, the file rarely changes. */
const NO_CI_TTL_MS = 60_000;
const noCiCache = new Map<string, { at: number; value: boolean | null }>();

/** Read the default branch's .no-mistakes.yaml of each covered project (a minute's reading is reused). */
async function readNoCi(db: Db, git: GitRunner, projects: string[], now: number): Promise<Map<string, boolean | null>> {
  const out = new Map<string, boolean | null>();
  for (const id of projects) {
    const project = getProject(db, id);
    if (!project) continue;
    const key = `${id}\n${project.path}\n${project.default_branch}`;
    const cached = noCiCache.get(key);
    if (cached && now - cached.at < NO_CI_TTL_MS) {
      out.set(id, cached.value);
      continue;
    }
    const shown = await git(["show", `origin/${project.default_branch}:.no-mistakes.yaml`], project.path).catch(() => null);
    const value = shown === null ? null : shown.code === 0 ? declaresNoCi(shown.stdout) : false;
    noCiCache.set(key, { at: now, value });
    out.set(id, value);
  }
  return out;
}

/**
 * Hand back to the user each open gate parked for the leader that the leader no longer judges
 * (`back`, the grant's end, an away ended): it is parked again under its grant with the user's
 * step. Runs with or without a live grant. Call inside a transaction.
 */
function returnLeaderParks(db: Db, config: FlowrynConfig, now: number, out: AutonomyOutcome): void {
  const marks = db
    .query("SELECT g.*, m.value AS mark FROM gates g JOIN meta m ON m.key = 'autonomy_parked:' || g.id WHERE g.state = 'open' AND m.value LIKE ?1 ORDER BY g.id")
    .all(`%${LEADER_JUDGES_MARK}`) as (GateRow & { mark: string })[];
  for (const { mark, ...gate } of marks) {
    const run = getRunWithPolicy(db, gate.run_id);
    const grant = getAutonomy(db, mark.slice(0, -LEADER_JUDGES_MARK.length));
    if (!run || isTerminal(run.state) || !grant || leaderAwayGrant(db, run, gate, now)) continue;
    const facts = gateFacts(db, config, run, gate, now);
    park(db, grant, run, { gate }, judgedGateWhy(facts) ?? evidenceRefusal(run, gate, facts) ?? REVIEWED_DESIGN_BACK_WHY, null, now);
    out.parked.push(gate.id);
  }
}

/**
 * One pass. Returns at once, with two reads, while no grant is live (after handing leader parks back). The git reads (each
 * gate's worktree head, each project's no_ci) happen before the one transaction, which
 * checks again everything they were read for.
 */
export async function autonomyPass(deps: AutonomyPassDeps): Promise<AutonomyOutcome> {
  const { db } = deps;
  const returned: AutonomyOutcome = { steered: [], passed: [], parked: [], merges: [] };
  tx(db, () => returnLeaderParks(db, deps.config(), deps.now(), returned));
  const live = liveAutonomy(db, deps.now());
  if (!live) return returned;
  const noCi = await readNoCi(db, deps.git, projectsOf(live), deps.now());
  const heads: GateCandidate[] = [];
  for (const { gate, run } of gateCandidates(db, deps.now())) {
    const head = await deps.git(["rev-parse", "HEAD"], run.worktree_path).catch(() => null);
    if (!head || head.code !== 0) {
      deps.log(`autonomy: cannot read ${run.task_id}'s head; gate ${gate.id} waits`);
      continue;
    }
    heads.push({ gate: gate.id, run: run.id, head: head.stdout.trim() });
  }
  const now = deps.now();
  return tx(db, () => {
    const row = liveAutonomy(db, now);
    if (!row || row.id !== live.id) return returned;
    const out: AutonomyOutcome = { ...returned, parked: [...returned.parked] };
    passQuestions(db, row, deps.decisions(), noCi, now, out);
    const config = deps.config();
    passGates(db, config, row, heads, now, out);
    startMerges(db, config, now, out, deps.log);
    return out;
  });
}
