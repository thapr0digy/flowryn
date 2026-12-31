import { FlowrynError } from "../api/errors.ts";
import { hashToken } from "../api/auth.ts";
import { stringArg, type HandlerCtx, type HandlerResult, type VerbSpec } from "../api/verbs.ts";
import { heldAtCap } from "../cost/cap.ts";
import type { Db } from "../db/db.ts";
import { getSession, leaseOfSession } from "../lease/lease.ts";
import type { Account } from "../config/accounts.ts";
import { runAccount } from "../config/accounts.ts";
import { checkStart, startDepsOf } from "../lifecycle/dispatch.ts";
import { requireDraftPageShown } from "../lifecycle/draft.ts";
import { requireDesignPinned } from "../lifecycle/design-spec.ts";
import { requireGateAnswered } from "../lifecycle/gate-questions.ts";
import { isHeld, requireNotHeld } from "../lifecycle/hold.ts";
import { getProject } from "../lifecycle/projects.ts";
import { goneForGood } from "../lifecycle/review-chat.ts";
import { revivalTarget, reviveReview } from "../lifecycle/review-revival.ts";
import { getRunWithPolicy, isTerminal, taskTitle, type RunRow, type RunWithPolicy } from "../lifecycle/runs.ts";
import { deliveredOf } from "../lifecycle/delivery.ts";
import { appendEvent } from "../db/events.ts";
import { releaseLeases } from "../sched/pools.ts";
import { workerReturnLaunch } from "../lifecycle/send-back.ts";
import { resolveRunItems } from "../attention/items.ts";
import { sanitizeBlock } from "../util/sanitize.ts";
import { openUserActed } from "../attention/follow-up.ts";
import { changesTarget, DESIGN_SKILL, openGate, passReviewGate, positionOf, QA_SKILL, requestStage, runWorkflow, sendBack, stageSkill, type GateRow } from "../lifecycle/stages.ts";
import type { FlowrynConfig } from "../config/config.ts";
import { isVerifier } from "../config/workflows.ts";
import { DESIGN_GATE_REVIEW, DESIGN_GATE_USER, designGateSetting } from "../verify/config.ts";
import { consumeApproval, findAttempt, HUMAN_CHANNELS, insertApproval, matchAttempt, type Channel, type HumanChannel } from "./approvals.ts";
import { grantActor, prepareCaptainGrant, takeGrant, voidItemGrants } from "./grants.ts";
import { AUTO_AWAY_BY, getAway } from "../attention/away.ts";
import { AUTONOMOUS_CHANNEL, autonomyActor, autonomyFor, startedUnderAutonomy, type AutonomyRow } from "./autonomy.ts";
import { runAndProject } from "./verbs.ts";

/**
 * Review gates (design section 11): human-bound like merges (section 7). A
 * gate passes only with an approval record (action gate) from a human
 * channel: `flowryn approve <task> --gate <stage>` in your shell or the
 * board's approve key (both pass it as they record it), Claude's own prompt
 * for the leader's `flowryn gate pass` (its PreToolUse hook's ask), or
 * the Pi leader's flowryn_gate_pass confirm. A worker saying "you approved it
 * in Lavish" is never a pass, and yolo never passes a review gate.
 * `flowryn gate changes` sends the run back with your words; it needs no
 * approval, since it only holds work back. On a run gone for good (failed, its
 * worktree cleaned up) a new run of the task carries the review on with your
 * words (src/lifecycle/review-revival.ts); a cancelled run's review is refused. A gate that carries the worker's
 * questions passes only once each is answered (gate-questions.ts); changes
 * close the ones still open.
 */

/** What an approval for a gate binds to. */
export function gateRef(gate: Pick<GateRow, "id">): string {
  return `gate:${gate.id}`;
}

/** The worktree's HEAD, which a gate approval records as what was reviewed ("none" before the first commit). */
export async function reviewedHead(ctx: HandlerCtx, run: RunWithPolicy): Promise<string> {
  const head = await ctx.delivery.git(["rev-parse", "HEAD"], run.worktree_path);
  return head.code === 0 ? head.stdout.trim() : "none";
}

/** The open review gate of a task, or a refusal naming where the run is. */
export function openReviewGate(db: Db, target: string): { run: RunWithPolicy; gate: GateRow } {
  const { run } = runAndProject(db, target);
  const gate = openGate(db, run.id, "review");
  if (!gate) throw new FlowrynError("not_ready", `no review gate is open for ${run.task_id} (stage ${run.stage}, ${run.stage_state})`, `flowryn show ${run.task_id}`);
  return { run, gate };
}

/** A gate stage named on the command line must be the open one. */
export function checkStage(gate: GateRow, stage: string | undefined): void {
  if (stage && stage !== gate.stage) throw new FlowrynError("not_ready", `the open review gate is ${gate.stage}, not ${stage}`);
}

/** A gate id named on the command line (the one you were shown) must be the open one. */
export function checkGateId(gate: GateRow, id: string | undefined): void {
  if (id && id !== gate.id) throw new FlowrynError("not_ready", `gate ${id} is no longer open; the open ${gate.stage} review is gate ${gate.id}`, "look at the new review, then pass it");
}

export interface GatePassed {
  task: string;
  gate: string;
  stage: string;
  approval: string;
  channel: Channel;
  next: string;
  plan: string;
}

/**
 * Who passes a gate. A channel without the user's word (unattended mode, a validator, evidence)
 * must bring the config, so the project's `design_gate` is always read for it: the type keeps a
 * daemon pass from skipping the rule below.
 */
export type GateApproval =
  | { channel: HumanChannel; actor: string; head: string }
  /** `leaderAway`: the grant under which the leader judged the gate while the user is away (leaderAwayGrant). */
  | { channel: Exclude<Channel, HumanChannel>; actor: string; head: string; config: FlowrynConfig; leaderAway?: string };

type DesignGateRun = Pick<RunWithPolicy, "id" | "workflow" | "kind" | "project_id">;

/**
 * Whether the run's design reviews are the user's: `[projects.<id>] design_gate = "user"`, or,
 * unset, a workflow with a visual QA stage (docs/notes/2026-11-28-phase-tuned-defaults-5w.md:
 * a change the user will see waits for their go on its design). `design_gate = "review"` opts out.
 */
export function reviewsAreUsers(db: Db, config: FlowrynConfig, run: DesignGateRun): boolean {
  const setting = designGateSetting(config, run.project_id);
  if (setting !== null) return setting === DESIGN_GATE_USER;
  return runWorkflow(db, run, run.kind).stages.some((s) => s.skill === QA_SKILL);
}

/** A review gate on a design stage (stage skill flowryn-design), whoever keeps it. */
function designReview(db: Db, run: DesignGateRun, gate: Pick<GateRow, "kind" | "stage">): boolean {
  return gate.kind === "review" && stageSkill(db, run, gate.stage) === DESIGN_SKILL;
}

/** The run's design reviews are the user's (reviewsAreUsers), and this gate is one. */
export function designGateIsUsers(db: Db, config: FlowrynConfig, run: DesignGateRun, gate: Pick<GateRow, "kind" | "stage">): boolean {
  return designReview(db, run, gate) && reviewsAreUsers(db, config, run);
}

/** A verifier stage's review gate: opened only when its verdict cannot route the run (openVerifierGate, src/lifecycle/stages.ts). */
export function verifierEscalated(db: Db, run: Pick<RunWithPolicy, "id" | "workflow" | "kind">, gate: Pick<GateRow, "kind" | "stage">): boolean {
  return gate.kind === "review" && runWorkflow(db, run, run.kind).stages.some((s) => s.id === gate.stage && isVerifier(s));
}

/** Whether the leader judges a gate while the user is away (leaderAwayJudgement): the grant it judges under, or the check that failed. */
export type LeaderAwayJudgement = { grant: AutonomyRow } | { refused: string };

/**
 * While the user is away with unattended mode on, a design review (theirs or a reviewer's) or a verifier's escalated
 * gate is the leader's to judge (docs/notes/2026-11-23-phase-gates-pass-8f.md, "While the user is away"): the grant in
 * force covering the run, under any live away but the automatic one. The grant carries the user's word (only their
 * terminal code, chat answer or standing consent makes one), so it is the authority; the away only says they are not
 * at the Mac, whoever switched it on (task a-leader-s-7w: the leader's own away beside the consent's grant). The
 * automatic away never counts: nobody chose it, and it ends at the user's next message. Otherwise the failing check,
 * in words, for the pass's refusal.
 */
export function leaderAwayJudgement(db: Db, run: DesignGateRun & Pick<RunWithPolicy, "started_at">, gate: Pick<GateRow, "kind" | "stage">, now: number): LeaderAwayJudgement {
  const away = getAway(db, now);
  if (!away) return { refused: "the user is not away (flowryn away is off)" };
  if (away.by === AUTO_AWAY_BY) return { refused: "the away is the automatic one (inactivity), which never lets the leader judge a gate" };
  if (!(designReview(db, run, gate) || verifierEscalated(db, run, gate))) return { refused: `the ${gate.stage} review is not a design review or a verifier's escalation` };
  if (!startedUnderAutonomy(db, run.started_at)) return { refused: "its run started before unattended mode existed" };
  const grant = autonomyFor(db, run.project_id, now);
  return grant ? { grant } : { refused: `no unattended-mode grant covers ${run.project_id} (no standing consent for it, or the grant ended)` };
}

/** The grant under which the leader judges this gate while the user is away (leaderAwayJudgement), or null. The gate pass verb, the Claude leader's ask hook and the parked item all read this one rule. */
export function leaderAwayGrant(db: Db, run: DesignGateRun & Pick<RunWithPolicy, "started_at">, gate: Pick<GateRow, "kind" | "stage">, now: number): AutonomyRow | null {
  const judged = leaderAwayJudgement(db, run, gate, now);
  return "grant" in judged ? judged.grant : null;
}

/** The leader's next step on a gate it judges while the user is away (leaderAwayGrant): its pass carries its reason. */
export function leaderJudgesNext(task: string, gate: string): string {
  return `the leader judges it: flowryn gate pass ${task} --gate-id ${gate} --rationale -, or flowryn gate changes ${task} --body-file -`;
}

/** A design review the user keeps passes only on their word, or the leader's while they are away; any pass the leader judged needs its grant still in force (leaderAwayGrant). */
export function requireUserOrLeaderAway(db: Db, run: RunWithPolicy, gate: GateRow, approval: GateApproval, now: number): void {
  if (HUMAN_CHANNELS.includes(approval.channel)) return;
  // A pass the leader judged while the user is away, checked again in the pass's own transaction: the grant named must still be the one in force.
  if ("config" in approval && approval.leaderAway !== undefined) {
    if (approval.channel === AUTONOMOUS_CHANNEL && leaderAwayGrant(db, run, gate, now)?.id === approval.leaderAway) return;
    throw new FlowrynError("approval_required", `the ${gate.stage} review of ${run.task_id} is no longer the leader's to judge: the user's away or standing approval ${approval.leaderAway} ended`, `the user passes it: flowryn approve ${run.task_id} --gate ${gate.stage}`);
  }
  // Fails closed: a pass without the user's word that brought no config cannot show the rule is off.
  if ("config" in approval && !designGateIsUsers(db, approval.config, run, gate)) return;
  const why = "config" in approval && designGateSetting(approval.config, run.project_id) === null ? `its workflow has a visual QA stage; [projects.${run.project_id}] design_gate = "${DESIGN_GATE_REVIEW}" opts out` : `[projects.${run.project_id}] design_gate = "${DESIGN_GATE_USER}"`;
  throw new FlowrynError(
    "approval_required",
    `the ${gate.stage} review of ${run.task_id} is the user's (${why}); the ${approval.channel} channel does not pass it`,
    `the user passes it: Approve on the page, a chat question, or flowryn approve ${run.task_id} --gate ${gate.stage}`,
  );
}

/** Record the approval and pass the gate, in the caller's transaction. */
export function recordGatePass(db: Db, run: RunWithPolicy, gate: GateRow, approval: GateApproval, now: number): GatePassed {
  // The user answered "refuse" (q3): a gate with an open question of its own never passes.
  requireGateAnswered(db, gate);
  requireNotHeld(run, approval.channel);
  requireUserOrLeaderAway(db, run, gate, approval, now);
  requireDraftPageShown(run, gate);
  requireDesignPinned(run, gate);
  const row = insertApproval(db, { task: run.task_id, ref: gateRef(gate), head: approval.head, channel: approval.channel, actor: approval.actor, action: "gate", now });
  consumeApproval(db, row.id, now, `gate ${gate.id} of ${run.task_id}`);
  const passed = passReviewGate(db, run, gate, { id: row.id, channel: approval.channel }, now);
  return { task: run.task_id, gate: gate.id, stage: gate.stage, approval: row.id, channel: approval.channel, next: passed.next, plan: passed.plan ?? "-" };
}

function user(): string {
  return process.env.USER || process.env.LOGNAME || "you";
}

interface PassPrepared {
  runId: string;
  gateId: string;
  head: string;
  /** A chat answer that passes this gate (docs/notes/2026-10-10-chat-answers-authorise-5g.md). */
  grant: string | null;
}

const gatePass: VerbSpec = {
  name: "gate pass",
  summary: "Pass a task's open review gate: Claude asks the user first (while they are away under unattended mode, the leader judges a design review with --rationale); Pi uses the flowryn_gate_pass tool; in your shell use flowryn approve --gate",
  positionals: [{ name: "task", required: true, help: "task or run id", complete: "task" }],
  flags: {
    stage: { type: "string", help: "the gate's stage, as a check (design, qa, ...)", placeholder: "stage", complete: "stage" },
    "gate-id": { type: "string", help: "the gate you were shown (g<n>), as a check: refused when another gate is open", placeholder: "id" },
    "key-file": { type: "string", help: "Pi leader extension only: its approval key, from stdin", fileFor: "approval_key" },
    rationale: { type: "string", help: "the leader's reason, required when it judges the gate while the user is away; - reads it from stdin", stdin: true, placeholder: "text" },
  },
  kind: "mutation",
  roles: ["leader", "human"],
  scope: { kind: "ref", arg: "task" },
  async prepare(ctx, args): Promise<PassPrepared> {
    const { run, gate } = openReviewGate(ctx.db, stringArg(args, "task")!);
    checkStage(gate, stringArg(args, "stage"));
    checkGateId(gate, stringArg(args, "gate-id"));
    requireGateAnswered(ctx.db, gate);
    const grant = prepareCaptainGrant(ctx, args, { item: gate.id, choice: "pass" }, { action: "gate", task: stringArg(args, "task")! });
    return { runId: run.id, gateId: gate.id, head: await reviewedHead(ctx, run), grant };
  },
  apply(ctx, args, prepared) {
    const { runId, gateId, head, grant } = prepared as PassPrepared;
    const typed = stringArg(args, "task")!;
    const run = getRunWithPolicy(ctx.db, runId)!;
    const gate = openGate(ctx.db, run.id, "review");
    if (!gate || gate.id !== gateId) throw new FlowrynError("not_ready", `gate ${gateId} of ${run.task_id} is no longer open`, `flowryn show ${run.task_id}`);
    const now = ctx.now();
    const help = `in your shell: flowryn approve ${run.task_id} --gate ${gate.stage}`;
    const session = ctx.caller.role === "leader" && ctx.caller.session ? getSession(ctx.db, ctx.caller.session) : null;
    let approval: GateApproval | null = null;
    // The user is away under unattended mode, and this is a design review or a verifier's escalation: the leader judges it (leaderAwayJudgement).
    // The user's own word, when the leader brings one (a chat answer, Pi's confirm key), is still recorded as theirs.
    const judged = session && !grant && !stringArg(args, "approval_key") ? leaderAwayJudgement(ctx.db, run, gate, now) : null;
    const away = judged && "grant" in judged ? judged.grant : null;
    // The leader's own judgement carries its reason, for the event and the user's return brief.
    const rationale = sanitizeBlock(stringArg(args, "rationale") ?? "").trim();
    if (away && !rationale) throw new FlowrynError("bad_args", "a pass you judge while the user is away needs your reason", leaderJudgesNext(run.task_id, gate.id));
    if (session && away) {
      approval = { channel: AUTONOMOUS_CHANNEL, actor: `${autonomyActor(away)}, judged by leader ${session.session_id}`, head, config: ctx.config(), leaderAway: away.id };
    } else if (session?.harness === "claude" && grant) {
      const used = takeGrant(ctx.db, grant, `gate pass ${gate.id}`, now);
      approval = { channel: "claude-chat", actor: grantActor(used), head };
    } else if (session?.harness === "claude") {
      // The attempt Claude's PreToolUse hook recorded when it asked you, matched by the task as typed.
      const attempt = findAttempt(ctx.db, { session: session.session_id, action: "gate", task: typed, now });
      if (!attempt) {
        // Name why the away path did not apply, not the permission mode: under any mode the daemon refuses here first.
        const why = judged && "refused" in judged ? `, and it is not the leader's to judge: ${judged.refused}` : "";
        throw new FlowrynError("approval_required", `no confirmed Claude prompt or chat answer for this gate pass${why}`, `${help}; or ask in chat: flowryn chat-question ${gate.id}, then flowryn grant use <grant>`);
      }
      if (attempt.pr_url !== gateRef(gate)) {
        throw new FlowrynError("approval_required", `the prompt you confirmed showed ${attempt.pr_url?.replace(/^gate:/, "gate ") ?? "no open gate"}, but the open ${gate.stage} review is gate ${gate.id}`, "run the gate pass again, so Claude shows you this gate");
      }
      matchAttempt(ctx.db, attempt.id, now);
      voidItemGrants(ctx.db, gate.id, "a confirmed prompt passed it", now);
      approval = { channel: "claude-ask", actor: `${user()} (Claude prompt, leader ${session.session_id})`, head };
    } else if (session?.harness === "pi") {
      const key = stringArg(args, "approval_key")?.trim();
      const lease = leaseOfSession(ctx.db, session.session_id);
      if (!key) throw new FlowrynError("approval_required", "no approval key: pass the gate through the flowryn_gate_pass tool, which asks you first", help);
      if (!lease || lease.session_id !== session.session_id || !lease.approval_key_hash || hashToken(key) !== lease.approval_key_hash) throw new FlowrynError("approval_required", "the approval key is not this lease's", help);
      approval = { channel: "pi-confirm", actor: `${user()} (Pi confirm, leader ${session.session_id})`, head };
    }
    if (!approval) throw new FlowrynError("approval_required", "a review gate passes only with your word from a human channel", help);
    const passed = recordGatePass(ctx.db, run, gate, approval, now);
    if (!away) return { data: { ...passed }, hints: [`flowryn show ${run.task_id}`] };
    // The unattended-mode report lists it with the daemon's passes, for the user to look at on return.
    appendEvent(ctx.db, { source: "cli", kind: "autonomy.gate_passed", runId: run.id, taskId: run.task_id, payload: { autonomy: away.id, by: "leader", session: session!.session_id, gate: gate.id, stage: gate.stage, approval: passed.approval, review_url: gate.review_url, page: gate.page_path ?? null, spec_path: gate.spec_path ?? null, spec_digest: gate.spec_digest ?? null, head, rationale }, ts: now });
    return { data: { ...passed }, hints: [`passed for the user under ${away.id} while they are away: their return brief lists it`, `flowryn show ${run.task_id}`] };
  },
  async settle(ctx, result) {
    ctx.journal.kick();
    ctx.lavish.kick();
    return stageStartedReply(ctx, result);
  },
};

/** What a stage in `waiting` waits for: a held run's release (named, with its cost cap when that holds it), else capacity. */
export function stageWaitsFor(db: Db, run: Pick<RunRow, "id" | "task_id" | "held_at">): string {
  if (!isHeld(run)) return "waits for capacity";
  return `held${heldAtCap(db, run) ? " at its cost cap" : ""}: flowryn release ${run.task_id} --body-file -`;
}

/** After the scheduler looked: whether the next stage started (its steer sent), or what it waits for. */
export async function stageStartedReply(ctx: HandlerCtx, result: HandlerResult): Promise<HandlerResult> {
  await ctx.sched.passNow();
  const run = ctx.db.query("SELECT r.id, r.task_id, r.held_at, r.stage, r.stage_state FROM runs r WHERE r.task_id = ?1 ORDER BY r.started_at DESC LIMIT 1").get(String(result.data.task)) as Pick<RunRow, "id" | "task_id" | "held_at" | "stage" | "stage_state"> | null;
  if (!run) return result;
  return { ...result, data: { ...result.data, stage_now: `${run.stage} ${run.stage_state === "waiting" ? stageWaitsFor(ctx.db, run) : run.stage_state}` } };
}

const gateChanges: VerbSpec = {
  name: "gate changes",
  summary: "Send a task back from its open review gate with your words (default: to the stage before it, e.g. qa back to build)",
  positionals: [{ name: "task", required: true, help: "task or run id", complete: "task" }],
  flags: {
    "body-file": { type: "string", help: "what to change, from a file or - for stdin", fileFor: "body" },
    to: { type: "string", help: "the stage to go back to (default: the nearest earlier stage without a review gate, else the gated stage)", placeholder: "stage", complete: "stage" },
  },
  kind: "mutation",
  roles: ["leader", "human"],
  scope: { kind: "ref", arg: "task" },
  async prepare(ctx, args): Promise<ChangesPrepared> {
    // Changes need no word from you; a chat answer is still taken (and a "Pass" answer refuses them).
    const { run, gate } = openReviewGate(ctx.db, stringArg(args, "task")!);
    if (run.state === "cancelled" || goneForGood(run)) revivalTarget(ctx.db, gate.id);
    const grant = prepareCaptainGrant(ctx, args, { item: gate.id, choice: "changes" }, null);
    if (!goneForGood(run)) return { grant, revival: null };
    // Its run ended for good: a new run carries the review on, checked as a dispatch is.
    const project = getProject(ctx.db, run.project_id);
    if (!project) throw new FlowrynError("not_found", `project ${run.project_id} is gone`);
    const account = runAccount(ctx.config(), project, run.account, run.harness);
    return { grant, revival: { gate: gate.id, account, start: await checkStart(startDepsOf(ctx), project, account, run.base_branch) } };
  },
  apply(ctx, args, prepared) {
    const { run, gate } = openReviewGate(ctx.db, stringArg(args, "task")!);
    const ready = prepared as ChangesPrepared | undefined;
    if (run.state === "cancelled" || goneForGood(run)) revivalTarget(ctx.db, gate.id);
    if (goneForGood(run) && ready?.revival?.gate !== gate.id) throw new FlowrynError("not_ready", `${run.task_id} changed meanwhile`, "send the changes again");
    const grantId = ready?.grant ?? null;
    const used = grantId ? takeGrant(ctx.db, grantId, `gate changes ${gate.id}`, ctx.now()) : null;
    const leaderWords = (stringArg(args, "body") ?? "").trim();
    // Free text the user typed as their answer is their words; the leader's relay comes after it.
    const theirs = used?.words?.trim() ?? "";
    const words = [theirs, leaderWords].filter((w) => w.length > 0).join("\n");
    if (words.length === 0) throw new FlowrynError("bad_args", "say what to change in --body-file -");
    const pos = positionOf(ctx.db, run, run.kind);
    const gateIndex = pos.def.stages.findIndex((s) => s.id === gate.stage);
    const to = stringArg(args, "to");
    let target = changesTarget(pos.def, gateIndex);
    if (to) {
      target = pos.def.stages.findIndex((s) => s.id === to);
      if (target < 0 || target > gateIndex) throw new FlowrynError("bad_args", `--to must name ${gate.stage} or a stage before it: ${pos.def.stages.slice(0, gateIndex + 1).map((s) => s.id).join(", ")}`);
    }
    const by = used ? grantActor(used) : ctx.caller.role;
    if (ready?.revival) {
      // The new run starts at the gated stage unless --to names another.
      const revived = reviveReview(ctx.db, ctx.config(), { gateId: gate.id, by, words, account: ready.revival.account, start: ready.revival.start, stage: to ? pos.def.stages[target]!.id : gate.stage, now: ctx.now() });
      openUserActed(ctx.db, ctx.caller.role, { action: "gate_changes", taskId: run.task_id, runId: revived.run, line: `The user sent ${taskTitle(ctx.db, run.task_id)} (${run.task_id}) back from its ${gate.stage} review outside this session; its run had ended for good, so a new run ${revived.run} started at ${revived.stage} with their words`, now: ctx.now() });
      return { data: { task: run.task_id, title: taskTitle(ctx.db, run.task_id), gate: gate.id, state: "replaced", to: revived.stage, run: revived.run, replaced: revived.oldRun, ...(used ? { grant: used.id } : {}) }, hints: [`flowryn show ${run.task_id}`] };
    }
    // The user's own changes (their role, or their chat answer) are never held at the cost cap; the leader's are a new round.
    const stage = sendBack(ctx.db, run, gate, words, target, by, ctx.now(), ctx.caller.role !== "human" && used === null);
    openUserActed(ctx.db, ctx.caller.role, { action: "gate_changes", taskId: run.task_id, runId: run.id, line: `The user sent ${taskTitle(ctx.db, run.task_id)} (${run.task_id}) back from its ${gate.stage} review to ${stage} outside this session; the worker got their words`, now: ctx.now() });
    return { data: { task: run.task_id, title: taskTitle(ctx.db, run.task_id), gate: gate.id, state: "changes", to: stage, ...(used ? { grant: used.id } : {}) }, hints: [`flowryn show ${run.task_id}`] };
  },
  async settle(ctx, result) {
    ctx.journal.kick();
    ctx.lavish.kick();
    return stageStartedReply(ctx, result);
  },
};

interface ChangesPrepared {
  grant: string | null;
  /** The new run's start, when the gate's run ended for good (src/lifecycle/review-revival.ts). */
  revival: { gate: string; account: Account; start: { version: string; base: string } } | null;
}

/** The channels whose gate pass the user may reopen: the validator's, and the evidence gate's (docs/notes/2026-11-23-phase-gates-pass-8f.md). */
const REOPENABLE_CHANNELS: readonly string[] = ["validator", "evidence"];

/**
 * The review gate of `stage` the validator (or the evidence gate) passed (src/attention/gate-validator.ts), that the user
 * may reopen now: the run is live, has not delivered, has no review gate open, and that pass is
 * the stage's latest. Throws naming why not. Pure over the database.
 */
export function reopenableValidatorPass(db: Db, run: RunWithPolicy, stage: string): GateRow {
  if (isTerminal(run.state)) throw new FlowrynError("run_not_active", `${run.task_id}'s run is over; nothing to reopen`);
  if (deliveredOf(db, run.task_id)) throw new FlowrynError("not_ready", `${run.task_id} has delivered; send changes on its PR instead`, `flowryn decline ${run.task_id} --body-file -`);
  if (openGate(db, run.id, "review")) throw new FlowrynError("not_ready", `a review gate is open for ${run.task_id}; answer it instead`, `flowryn gate changes ${run.task_id} --body-file -`);
  const latest = db.query("SELECT * FROM gates WHERE run_id = ?1 AND kind = 'review' AND stage = ?2 ORDER BY opened_at DESC, rowid DESC LIMIT 1").get(run.id, stage) as GateRow | null;
  if (!latest) throw new FlowrynError("not_found", `${run.task_id} has no ${stage} review`);
  const channel = latest.approval_id ? (db.query("SELECT channel FROM approvals WHERE id = ?1").get(latest.approval_id) as { channel: string } | null)?.channel : null;
  if (latest.state !== "passed" || !REOPENABLE_CHANNELS.includes(channel ?? "")) throw new FlowrynError("not_ready", `the ${stage} review ${latest.id} of ${run.task_id} was not passed by the validator or on evidence; only those passes are reopened this way`);
  return latest;
}

/**
 * `flowryn gate reopen <task> --gate <stage> --body-file -`: the undo of a review the validator
 * passed while the user was away (docs/notes/2026-11-08-unattended-loops-answer-4y.md). The run goes
 * back to the gated stage, through the scheduler, with the user's words, and the next review there
 * is the user's: the validator judges that stage again only under a later away. The run's stage
 * pools go, and a worker that is gone is resumed with the words. Not an approval: it only sends
 * work back, as `gate changes` does.
 */
/** Who passed a reopenable gate, in words. */
function gatePasser(db: Db, gate: GateRow): string {
  const channel = gate.approval_id ? (db.query("SELECT channel FROM approvals WHERE id = ?1").get(gate.approval_id) as { channel: string } | null)?.channel : null;
  return channel === "evidence" ? "the evidence gate" : "the validator";
}

const gateReopen: VerbSpec = {
  name: "gate reopen",
  summary: "Undo a review the validator or the evidence gate passed: send the run back to that stage with your words",
  positionals: [{ name: "task", required: true, help: "task or run id", complete: "task" }],
  flags: {
    gate: { type: "string", help: "the stage of the review the validator or the evidence gate passed (design, qa); required", placeholder: "stage", complete: "stage" },
    "body-file": { type: "string", help: "what to change, from a file or - for stdin", fileFor: "body" },
  },
  kind: "mutation",
  roles: ["leader", "human"],
  scope: { kind: "ref", arg: "task" },
  apply(ctx, args) {
    const { run } = runAndProject(ctx.db, stringArg(args, "task")!);
    const stage = stringArg(args, "gate");
    if (!stage) throw new FlowrynError("bad_args", "name the review with --gate <stage> (design, qa)");
    const words = sanitizeBlock(stringArg(args, "body") ?? "").trim();
    if (words.length === 0) throw new FlowrynError("bad_args", "say what to change in --body-file -");
    const gate = reopenableValidatorPass(ctx.db, run, stage);
    const now = ctx.now();
    const pos = positionOf(ctx.db, run, run.kind);
    const index = pos.def.stages.findIndex((s) => s.id === stage);
    if (index < 0) throw new FlowrynError("not_found", `${run.task_id}'s workflow has no stage ${stage}`);
    appendEvent(ctx.db, { source: "cli", kind: "gate.reopened", runId: run.id, taskId: run.task_id, payload: { gate: gate.id, stage, by: ctx.caller.role, words }, ts: now });
    resolveRunItems(ctx.db, run.id, ["validator_failed", "validator_held", "validator_advice"], `gate.reopened ${gate.id}`, now);
    releaseLeases(ctx.db, run.id, run.task_id, { keepWorker: true }, `gate.reopened ${gate.id}`, now);
    run.pending_launch = workerReturnLaunch(ctx.db, run, pos.def.stages[index]!) ?? run.pending_launch;
    const passer = gatePasser(ctx.db, gate);
    requestStage(ctx.db, run, pos.def, index, `The user reopened the ${stage} review ${passer} passed (${gate.id}): ${words} Back to stage ${stage}; when it is ready, submit it for review again.`, now);
    openUserActed(ctx.db, ctx.caller.role, { action: "gate_changes", taskId: run.task_id, runId: run.id, line: `The user reopened the ${stage} review of ${taskTitle(ctx.db, run.task_id)} (${run.task_id}) that ${passer} passed; the worker got their words`, now });
    return { data: { task: run.task_id, title: taskTitle(ctx.db, run.task_id), gate: gate.id, state: "reopened", to: stage }, hints: [`flowryn show ${run.task_id}`] };
  },
  async settle(ctx, result) {
    ctx.journal.kick();
    return stageStartedReply(ctx, result);
  },
};

export const GATE_VERBS: VerbSpec[] = [gatePass, gateChanges, gateReopen];
