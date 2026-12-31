import type { Db } from "../db/db.ts";
import { getMeta, setMeta, tx } from "../db/db.ts";
import { appendEvent } from "../db/events.ts";
import { isRecord } from "../util/record.ts";
import { sanitizeLine } from "../util/sanitize.ts";
import { closeItemExplanations } from "./explanations.ts";

export type Lane = "P0" | "P1" | "P2";
export type ItemClass = "actionable" | "info";

/**
 * The lane table (design section 9): an event kind decides lane and class.
 * Nothing scores items; project priority and due date only order within a lane.
 * M1 opened the backlog kinds, M2 the worker and run kinds, M3 the overdue
 * to-dos, M4 the delivery kinds (PR checks red, PR closed, cleanup refused,
 * no-mistakes unreachable), M5 the workflow kinds (a review gate ready, work
 * waiting over 30 min for capacity, Docker containers left without a lease, a
 * ready phase that cannot start, the Claude usage limit, a phase started by
 * itself, a no-mistakes pipeline started outside its validation slot), and the
 * v1 completion pass the section 16 failure P1s (a harness version with no
 * passing contract, Herdr unreachable, GitHub unavailable while a merge waits).
 * steer_unacked is the section 6 "re-ring up to 3 times, then a P1".
 * The cutover adds blocked_prompt: a worker stopped by a confirmation prompt mid-run.
 * prompt_repeat: a run blocked by permission prompts 3 times in 30 minutes, so
 * Flowryn stops steering it on by itself (src/lifecycle/prompt-wedge.ts).
 * safeguard_moved: a worker Claude's safeguards stopped moved to its project's
 * safeguard_account (informational); safeguard_held: one that cannot move (it
 * is on that account already, or the account is out of scope), so the dialog
 * stays the user's (src/lifecycle/safeguard.ts).
 * restart_dropped: a `flowryn daemon restart` that will not happen (its binary
 * failed the check, its supervisor refused, or `--when-idle` expired).
 * restart_failed: a launchd restart that left flowrynd down until something
 * else brought it back (src/service/relaunch.ts); opened by the next daemon.
 * review_feedback: what you sent from a review page the daemon polls (before
 * review pages talked to their worker; nothing opens it any more).
 * review_summary: a review page's conversation ended while its gate is still
 * open, so the leader puts pass or changes to the user; review_recap, the same
 * summary once the gate had closed (informational); review_worker_gone, a page
 * message found the review's worker gone and no resume left to try
 * (src/lifecycle/review-chat.ts).
 * pass_requested: the user asked on a review page to pass its gate; the
 * leader confirms it with them through a human channel.
 * contract_recorded: the leader, or the daemon's automatic check, recorded a
 * harness contract pass (relaxed policy, installed build); informational, so
 * you see every one, until the harness's next record supersedes it (recordPass).
 * Info items never count in a P1 total and close a day after they were
 * presented (closeSeenInfoItems).
 * contract_leftover: the daemon's automatic contract check could not release
 * what a run created (a Herdr workspace, a process, a worktree, its scratch
 * home); the line and its event name each one and the run's manifest.
 * build_refused: the build watcher found an installed build it will not apply
 * (older than the running daemon, or failing its binary check).
 * build_held: an installed build the watcher leaves to you (unstamped, built
 * from a dirty tree, or not merged yet); informational.
 * worker_report: a worker's `flowryn report` whose status word opens an item
 * (REPORT_EFFECT in src/lifecycle/worker.ts), such as a finding or a blocker.
 * spool_refused: a worker's spooled call the daemon refused on ingest; the
 * worker is steered with the reason (src/lifecycle/spool-refusal.ts).
 * validation_stuck: a ship holds its validation slot with no progress (its
 * no-mistakes step quiet, or its run gone or ended with nothing delivered).
 * worker_not_exited: the old worker of a fresh stage or a relaunch did not
 * exit after several scheduler attempts, so its replacement waits
 * (src/sched/scheduler.ts).
 * operation_escalated: recovery of a launch, resume or cancel could not tell
 * from the evidence what happened (src/lifecycle/operation-recovery.ts), so the
 * run waits for you.
 * The upkeep hooks (src/upkeep/, spec 3 phase 3): build_failed, the daemon's
 * build after a Flowryn merge failed; checkout_unsynced, a primary checkout
 * the sync left alone (informational); conflict_nudged, a delivered PR that
 * conflicts sent its ship back to merge its base (informational); and
 * pr_conflict, one that still conflicts after its nudges; laws_unproven, the
 * weekly re-prove found laws no longer proven (src/verify/reprove.ts);
 * landing_push_held, main not pushed after a landing (src/verify/landing-push.ts);
 * main_ci, a settled CI result (green or red, push or scheduled runs) on the
 * remote default branch of a project that pushes after landing
 * (src/watch/main-ci.ts); task_cost_high, a task whose runs passed
 * [upkeep] task_cost_alert_usd at API list prices (src/cost/watch.ts;
 * informational, it never wakes the leader).
 * phase_started: a plan phase the scheduler started by itself.
 * Review feedback (src/reconcile/reviews.ts): review_steered, a delivered PR's
 * new reviews or comments sent its ship back to address them (informational);
 * review_unanswered, a review thread still unanswered after its sends, or more
 * feedback after the sends one delivered head may get.
 * The policy follow-through (src/upkeep/policy-follow.ts): policy_sent_back,
 * a delivered ship sent back to merge main's policy change (informational);
 * policy_behind, a ship delivered again still behind a policy change it was
 * already told to merge (informational).
 * Shared red checks (src/reconcile/shared-failures.ts): shared_failure, a red
 * check failing the same way on main or on two PRs with no fix task linked yet,
 * once per failure; checks_held, a delivered PR whose only red checks are shared
 * failures, held until the fix lands instead of sent back (informational).
 * failed_twice: a delivered PR whose checks failed the same way at two heads in a row, held instead of sent back
 * again (src/reconcile/two-strikes.ts).
 * cost_capped: a task past [upkeep] task_cost_cap_usd whose send-back would start a new fix round, held instead
 * (src/cost/cap.ts); one per hold, resolved by its release.
 * checks_sent_back: a delivered PR whose checks finished red sent its ship back to fix them (informational;
 * src/reconcile/delivery.ts sendRedBack).
 * review_channel: a review page's Lavish poll has failed for a while, so answers
 * sent on the page are not reaching Flowryn (src/lavish/channel.ts).
 * lavish_broken: the shared Lavish server broke again within ten minutes of
 * Flowryn's automatic restart (or the restart failed), so Flowryn stopped
 * restarting it (src/lavish/recovery.ts).
 * The leader follow-ups (src/attention/follow-up.ts): user_acted, something you
 * did outside the leader session (an approval, a decline, a gate pass) that the
 * leader follows up; landed, a merge proven outside the leader's own merge call.
 * watch_stuck: a task filed with `dispatch --after` waits for an event that
 * cannot happen as things stand (its PR closed unmerged, its scout failed or
 * dropped; src/lifecycle/watches.ts).
 * scout_branch_kept: a cleaned scout's commits could not land on the default
 * branch (a forge or verify gate, a busy checkout, a conflict), so its branch
 * was kept (src/policy/scout-landing.ts).
 * stack_base_lost: a stacked run's base task was dropped, failed or had its PR
 * closed unmerged, so the run cannot land as stacked (src/lifecycle/stacks.ts).
 * worker_stalled: a stopped worker still idle with work left after its idle
 * nudges (src/lifecycle/idle-nudge.ts), so the leader steers it or says why.
 * verify_failed: a leader's own `flowryn verify` failed in a way its worker
 * is not sent back for (a second timeout, the same step failing again, a
 * fourth send-back, an error, or no live run; src/verify/route.ts).
 * leader_wake_runaway: a leader session hit [leader] wake_ceiling_per_hour,
 * so no push starts a turn in it until the hour drains (src/leader/wake-ceiling.ts).
 * Asks (src/ask/): answer_ready, an ask's answer, read with `show a<N>`;
 * ask_failed, an ask that ended without one (its cap, its deadline, an error,
 * or a scout it asked for that could not start).
 * panel_failed: a review panel round settled with lenses that did not report (or
 * no diff to read), so its findings are partial (src/panel/runner.ts).
 * The leader's preferences.md (src/leader/preferences.ts): preferences_expired,
 * time-boxed lines whose (until) date passed, which no longer apply, for the
 * leader to stop following and delete; preferences_over_budget, the file over its character budget.
 * parked_idle: tasks the leader paused (cancelled or held with a resume condition) that nothing blocks any more, while
 * worker slots are free; raised when one not yet reported becomes ready (src/attention/parked-work.ts). P1, so it wakes the leader: a P2 never would, and the work would sit unseen.
 * signal_key: the read of Signal's fixable vulnerabilities cannot go on by itself (no key or a key file
 * Flowryn refuses, Signal refused the key, 6 failed reads in a row) or its key is 80 days old; one at a
 * time, and the fix is yours (`flowryn signal key set`; src/signal/watch.ts).
 * signal_fix_stuck: a Signal-fix ship merged over 48 hours ago whose upgrade Signal still lists at the same
 * target with no fix PR; signal_outside (informational): repositories with fixable rows Flowryn files no
 * ship for (no project, local-only, skipped, pull requests not all read). Each opens once per list
 * (src/signal/fixes.ts settleList).
 */
export const LANE_TABLE = {
  worker_question_blocking: { lane: "P0", class: "actionable" },
  failure_needs_you: { lane: "P0", class: "actionable" },
  sensitive_action_waiting: { lane: "P0", class: "actionable" },
  pr_ready: { lane: "P1", class: "actionable" },
  gate_ready: { lane: "P1", class: "actionable" },
  pass_requested: { lane: "P1", class: "actionable" },
  review_channel: { lane: "P1", class: "actionable" },
  report_ready: { lane: "P1", class: "actionable" },
  answer_ready: { lane: "P1", class: "actionable" },
  ask_failed: { lane: "P1", class: "actionable" },
  panel_failed: { lane: "P1", class: "actionable" },
  worker_question: { lane: "P1", class: "actionable" },
  review_feedback: { lane: "P1", class: "actionable" },
  review_summary: { lane: "P1", class: "actionable" },
  review_worker_gone: { lane: "P1", class: "actionable" },
  divergence: { lane: "P1", class: "actionable" },
  worker_idle: { lane: "P1", class: "actionable" },
  worker_stalled: { lane: "P1", class: "actionable" },
  verify_failed: { lane: "P1", class: "actionable" },
  unproven_merge: { lane: "P1", class: "actionable" },
  backlog_out_of_sync: { lane: "P1", class: "actionable" },
  trust_dialog: { lane: "P1", class: "actionable" },
  blocked_prompt: { lane: "P1", class: "actionable" },
  prompt_repeat: { lane: "P1", class: "actionable" },
  safeguard_held: { lane: "P1", class: "actionable" },
  overdue_todo: { lane: "P1", class: "actionable" },
  steer_unacked: { lane: "P1", class: "actionable" },
  checkout_tangle: { lane: "P1", class: "actionable" },
  checks_red: { lane: "P1", class: "actionable" },
  failed_twice: { lane: "P1", class: "actionable" },
  cost_capped: { lane: "P1", class: "actionable" },
  pr_closed: { lane: "P1", class: "actionable" },
  cleanup_refused: { lane: "P1", class: "actionable" },
  scout_branch_kept: { lane: "P1", class: "actionable" },
  nomistakes_down: { lane: "P1", class: "actionable" },
  capacity_wait: { lane: "P1", class: "actionable" },
  host_disk_low: { lane: "P1", class: "actionable" },
  parked_idle: { lane: "P1", class: "actionable" },
  docker_leftover: { lane: "P1", class: "actionable" },
  contract_leftover: { lane: "P1", class: "actionable" },
  phase_blocked: { lane: "P1", class: "actionable" },
  watch_stuck: { lane: "P1", class: "actionable" },
  stack_base_lost: { lane: "P1", class: "actionable" },
  usage_limit: { lane: "P1", class: "actionable" },
  quota_low: { lane: "P1", class: "actionable" },
  account_signed_out: { lane: "P1", class: "actionable" },
  validation_outside_cap: { lane: "P1", class: "actionable" },
  validation_stuck: { lane: "P1", class: "actionable" },
  worker_not_exited: { lane: "P1", class: "actionable" },
  operation_escalated: { lane: "P1", class: "actionable" },
  harness_unverified: { lane: "P1", class: "actionable" },
  herdr_unreachable: { lane: "P1", class: "actionable" },
  lavish_broken: { lane: "P1", class: "actionable" },
  forge_unavailable: { lane: "P1", class: "actionable" },
  restart_dropped: { lane: "P1", class: "actionable" },
  restart_failed: { lane: "P1", class: "actionable" },
  build_refused: { lane: "P1", class: "actionable" },
  worker_report: { lane: "P1", class: "actionable" },
  spool_refused: { lane: "P1", class: "actionable" },
  build_failed: { lane: "P1", class: "actionable" },
  laws_unproven: { lane: "P1", class: "actionable" },
  user_acted: { lane: "P1", class: "actionable" },
  landed: { lane: "P1", class: "actionable" },
  pr_conflict: { lane: "P1", class: "actionable" },
  auto_merge_held: { lane: "P1", class: "actionable" },
  landing_batch_held: { lane: "P1", class: "actionable" },
  landing_push_held: { lane: "P1", class: "actionable" },
  main_ci: { lane: "P1", class: "actionable" },
  shared_failure: { lane: "P1", class: "actionable" },
  phase_started: { lane: "P1", class: "actionable" },
  wait_expired: { lane: "P1", class: "actionable" },
  autonomy_parked: { lane: "P1", class: "actionable" },
  validator_failed: { lane: "P1", class: "actionable" },
  validator_held: { lane: "P1", class: "actionable" },
  validator_advice: { lane: "P1", class: "actionable" },
  review_unanswered: { lane: "P1", class: "actionable" },
  leader_wake_runaway: { lane: "P0", class: "actionable" },
  preferences_expired: { lane: "P1", class: "actionable" },
  preferences_over_budget: { lane: "P1", class: "actionable" },
  signal_key: { lane: "P1", class: "actionable" },
  signal_fix_stuck: { lane: "P1", class: "actionable" },
  signal_outside: { lane: "P1", class: "info" },
  yolo_merged: { lane: "P1", class: "info" },
  contract_recorded: { lane: "P1", class: "info" },
  build_held: { lane: "P1", class: "info" },
  checkout_unsynced: { lane: "P1", class: "info" },
  conflict_nudged: { lane: "P1", class: "info" },
  checks_sent_back: { lane: "P1", class: "info" },
  review_steered: { lane: "P1", class: "info" },
  policy_sent_back: { lane: "P1", class: "info" },
  checks_held: { lane: "P1", class: "info" },
  safeguard_moved: { lane: "P1", class: "info" },
  policy_behind: { lane: "P1", class: "info" },
  auto_resumed: { lane: "P1", class: "info" },
  steer_acked: { lane: "P1", class: "info" },
  review_recap: { lane: "P1", class: "info" },
  task_cost_high: { lane: "P1", class: "info" },
  progress: { lane: "P2", class: "info" },
} as const satisfies Record<string, { lane: Lane; class: ItemClass }>;

export type ItemKind = keyof typeof LANE_TABLE;

/**
 * A worker's questions for you, blocking (P0) or not (P1), a review gate's,
 * and what you sent from a review page (its summary): they reach the leader as a batch
 * (questionBatch in router.ts), never one push each, so the P0 push path
 * leaves them alone.
 */
export const QUESTION_KINDS: readonly ItemKind[] = ["worker_question", "worker_question_blocking", "review_feedback", "review_summary"];

/** A question for the user (QUESTION_KINDS), not an action item: how one coalesced wake splits what it carries. */
export function isQuestionItem(item: { kind: string }): boolean {
  return QUESTION_KINDS.includes(item.kind as ItemKind);
}

/**
 * Items the leader handles by relaying them to you or dismissing them: a
 * Claude leader's turn end carries each once (relayBatch in router.ts), so a
 * worker's report, a dropped restart or a stuck validation is not left for
 * your next message.
 */
export const RELAY_KINDS: readonly ItemKind[] = ["worker_report", "restart_dropped", "restart_failed", "validation_stuck", "user_acted", "landed", "pass_requested", "phase_started"];

/**
 * Whose move an item is (task no-idle-workers-23, steer m569): `act`, the
 * leader's (act on it, or relay it to you); `question`, a question the leader
 * puts to you (QUESTION_KINDS, their own batch); `user`, yours alone and on
 * purpose not now (unattended mode parked it for your morning brief), so it
 * never wakes the leader, except a park whose step is the leader's
 * (LEADER_WAKE_SQL); `info`, nobody's. Every
 * `act` and `question` item wakes an idle leader session, whether or not you
 * were recently active, with no hourly cap: a P0 at once (p0Candidate), the
 * rest batched (followUpBatch, questionBatch in router.ts). Each item wakes a
 * session once (an item never reopens; a new state is a new item), and
 * [leader] wake_ceiling_per_hour is the runaway guard. Explicit per kind, so a
 * new kind must say whose move it is (a unit test lists them all).
 */
export type LeaderRoute = "act" | "question" | "user" | "info";

export const LEADER_ROUTE: Record<ItemKind, LeaderRoute> = {
  worker_question_blocking: "question",
  failure_needs_you: "act",
  sensitive_action_waiting: "act",
  pr_ready: "act",
  gate_ready: "act",
  pass_requested: "act",
  review_channel: "act",
  report_ready: "act",
  answer_ready: "act",
  ask_failed: "act",
  panel_failed: "act",
  worker_question: "question",
  review_feedback: "question",
  review_summary: "question",
  review_worker_gone: "act",
  divergence: "act",
  worker_idle: "act",
  worker_stalled: "act",
  verify_failed: "act",
  unproven_merge: "act",
  backlog_out_of_sync: "act",
  trust_dialog: "act",
  blocked_prompt: "act",
  prompt_repeat: "act",
  safeguard_held: "act",
  overdue_todo: "act",
  steer_unacked: "act",
  checkout_tangle: "act",
  checks_red: "act",
  failed_twice: "act",
  cost_capped: "act",
  pr_closed: "act",
  cleanup_refused: "act",
  scout_branch_kept: "act",
  nomistakes_down: "act",
  capacity_wait: "act",
  // The Mac's own disk is low and heavy starts wait (src/sched/scheduler.ts noteDiskHold): the leader frees space.
  host_disk_low: "act",
  parked_idle: "act",
  docker_leftover: "act",
  contract_leftover: "act",
  phase_blocked: "act",
  watch_stuck: "act",
  stack_base_lost: "act",
  usage_limit: "act",
  quota_low: "act",
  account_signed_out: "act",
  validation_outside_cap: "act",
  validation_stuck: "act",
  worker_not_exited: "act",
  operation_escalated: "act",
  harness_unverified: "act",
  herdr_unreachable: "act",
  lavish_broken: "act",
  forge_unavailable: "act",
  restart_dropped: "act",
  restart_failed: "act",
  build_refused: "act",
  worker_report: "act",
  spool_refused: "act",
  build_failed: "act",
  laws_unproven: "act",
  user_acted: "act",
  landed: "act",
  pr_conflict: "act",
  auto_merge_held: "act",
  // A landing batch that cannot go on without the leader (src/verify/landing-batch.ts): a red verify, a refused fast-forward.
  landing_batch_held: "act",
  // Main not pushed after a landing (src/verify/landing-push.ts): the remote moved, a .remember/ path, or a push error.
  landing_push_held: "act",
  // The routine wakes (docs/notes/2026-12-02-the-leader-wakes-xn.md): what the leader's loop used to poll for on a timer.
  main_ci: "act",
  // One fix for a red check that is main's, not a PR's (src/reconcile/shared-failures.ts).
  shared_failure: "act",
  phase_started: "act",
  wait_expired: "act",
  autonomy_parked: "user",
  // The review-gate validator (src/attention/gate-validator.ts): a failure or a held pass waits for the user's morning
  // brief, as a parked task does; its advice reaches a returned user through the leader.
  validator_failed: "user",
  validator_held: "user",
  validator_advice: "act",
  review_unanswered: "act",
  leader_wake_runaway: "act",
  preferences_expired: "act",
  preferences_over_budget: "act",
  signal_key: "act",
  signal_fix_stuck: "act",
  signal_outside: "info",
  yolo_merged: "info",
  contract_recorded: "info",
  build_held: "info",
  checkout_unsynced: "info",
  conflict_nudged: "info",
  checks_sent_back: "info",
  review_steered: "info",
  policy_sent_back: "info",
  checks_held: "info",
  safeguard_moved: "info",
  policy_behind: "info",
  auto_resumed: "info",
  steer_acked: "info",
  review_recap: "info",
  task_cost_high: "info",
  progress: "info",
};

/**
 * The leader's P1 action items: they wake an idle leader as one batch
 * (followUpBatch in router.ts). P0 action items go one push each (p0Candidate).
 */
export const LEADER_WAKE_KINDS: readonly ItemKind[] = (Object.keys(LEADER_ROUTE) as ItemKind[]).filter((k) => LEADER_ROUTE[k] === "act" && LANE_TABLE[k].lane === "P1");

/** A park whose next step is the leader's own (its event says `leader`: a design review or verifier's escalation it judges while the user is away) wakes it, though its kind is the user's. */
const LEADER_JUDGES_PARK_SQL = `(i.kind = 'autonomy_parked' AND EXISTS (SELECT 1 FROM events we WHERE we.seq = i.event_seq AND json_extract(we.payload, '$.leader') = 1))`;

/** The kinds a follow-up wake can carry: LEADER_WAKE_KINDS, and a park the leader judges. */
export const FOLLOW_UP_KINDS: readonly ItemKind[] = [...LEADER_WAKE_KINDS, "autonomy_parked"];

/** A live auto-merge or landing-queue entry is merging the item's run: the daemon is acting, so its pr_ready wakes nobody. */
export const DAEMON_MERGING_SQL = `(EXISTS (SELECT 1 FROM auto_merges wa WHERE wa.run_id = i.run_id AND wa.state IN ('queued','verifying','waiting_checks','merge_checking','merging'))
    OR EXISTS (SELECT 1 FROM landing_queue wl WHERE wl.run_id = i.run_id AND wl.state IN ('waiting','landing')))`;

/**
 * SQL for "item `i` wakes the leader in a batch": a LEADER_WAKE_KINDS item,
 * where a pr_ready counts only while no auto-merge or landing queue is
 * working on its run (a held one wakes it as auto_merge_held), or a park the
 * leader judges. A pr_ready is never sensitive work, which opens
 * sensitive_action_waiting instead.
 */
export const LEADER_WAKE_SQL = `(i.kind IN (${LEADER_WAKE_KINDS.filter((k) => k !== "pr_ready")
  .map((k) => `'${k}'`)
  .join(", ")}) OR (i.kind = 'pr_ready' AND NOT ${DAEMON_MERGING_SQL}) OR ${LEADER_JUDGES_PARK_SQL})`;

/**
 * The follow-ups that top their lane in a digest: what you did outside the
 * session, a merge that landed, a held auto-merge, a review pass you asked
 * for, and a yolo task's ready PR. Ordering only; LEADER_WAKE_SQL decides wakes.
 */
export const FOLLOW_UP_FIRST_SQL = `(i.kind IN ('user_acted', 'pass_requested', 'landed', 'auto_merge_held', 'landing_batch_held')
    OR (i.kind = 'pr_ready' AND EXISTS (SELECT 1 FROM task_policy wp WHERE wp.task_id = i.task_id AND wp.yolo = 1) AND NOT ${DAEMON_MERGING_SQL}))`;

export interface ItemRow {
  id: string;
  event_seq: number;
  class: ItemClass;
  lane: Lane;
  kind: string;
  task_id: string | null;
  run_id: string | null;
  decision_id: string | null;
  line: string;
  /** The whole line when `line` was cut, else null. */
  full_line: string | null;
  state: string;
  resolved_by: string | null;
  opened_at: number;
  resolved_at: number | null;
}

function nextItemId(db: Db): string {
  const next = Number(getMeta(db, "next_item_no") ?? "1");
  setMeta(db, "next_item_no", String(next + 1));
  return `i${next}`;
}

export interface OpenItem {
  kind: ItemKind;
  eventSeq: number;
  line: string;
  taskId?: string | null;
  runId?: string | null;
  /** A due date (YYYY-MM-DD) that orders the item within its lane: overdue to-dos. */
  due?: string | null;
  now?: number;
}

/** The most of a cut item line kept for `show --full`. */
export const MAX_FULL_LINE_CHARS = 4_000;

/** An item's stored lines: the digest line, and its whole text only when the digest cut it. */
export function itemLines(text: string): { line: string; full_line: string | null } {
  const line = sanitizeLine(text);
  const whole = sanitizeLine(text, MAX_FULL_LINE_CHARS);
  return { line, full_line: whole === line ? null : whole };
}

/** Open an item for an event. Call inside the event's transaction. */
export function openItem(db: Db, item: OpenItem): string {
  const { lane, class: klass } = LANE_TABLE[item.kind];
  const id = nextItemId(db);
  const { line, full_line } = itemLines(item.line);
  db.query(
    `INSERT INTO items (id, event_seq, class, lane, kind, task_id, run_id, line, full_line, due, opened_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)`,
  ).run(id, item.eventSeq, klass, lane, item.kind, item.taskId ?? null, item.runId ?? null, line, full_line, item.due ?? null, item.now ?? Date.now());
  return id;
}

/** Rewrite an open item's line (and its whole text when the digest cuts it). Call inside the event's transaction. */
export function setItemLine(db: Db, id: string, text: string): void {
  const { line, full_line } = itemLines(text);
  db.query("UPDATE items SET line = ?2, full_line = ?3 WHERE id = ?1").run(id, line, full_line);
}

/** The newest item number handed out, so the attention pump can tell that something opened. */
export function lastItemNo(db: Db): number {
  return Number(getMeta(db, "next_item_no") ?? "1") - 1;
}

export function findOpenItem(db: Db, kind: ItemKind, taskId: string | null): ItemRow | null {
  return db
    .query("SELECT * FROM items WHERE kind = ?1 AND task_id IS ?2 AND state IN ('open','presented') ORDER BY opened_at LIMIT 1")
    .get(kind, taskId) as ItemRow | null;
}

/** Resolve open items of a kind for a task; an item closes only by its resolution, never by delivery. */
export function resolveItems(db: Db, kind: ItemKind, taskId: string | null, resolvedBy: string, now = Date.now()): number {
  const result = db
    .query(
      `UPDATE items SET state = 'resolved', resolved_by = ?3, resolved_at = ?4
       WHERE kind = ?1 AND task_id IS ?2 AND state IN ('open','presented')`,
    )
    .run(kind, taskId, resolvedBy, now);
  return result.changes;
}

/** Resolve one open item by its id (one with no task or run, such as a held landing batch's). */
export function resolveItem(db: Db, id: string, resolvedBy: string, now = Date.now()): number {
  return db.query("UPDATE items SET state = 'resolved', resolved_by = ?2, resolved_at = ?3 WHERE id = ?1 AND state IN ('open','presented')").run(id, resolvedBy, now).changes;
}

/** Resolve the open items that carry one decision. */
export function resolveDecisionItems(db: Db, decisionId: string, resolvedBy: string, now = Date.now()): number {
  const changes = db
    .query("UPDATE items SET state = 'resolved', resolved_by = ?2, resolved_at = ?3 WHERE decision_id = ?1 AND state IN ('open','presented')")
    .run(decisionId, resolvedBy, now).changes;
  const parked = db.query("SELECT run_id FROM decisions WHERE id = ?1 AND autonomy_state = 'parked' AND run_id IS NOT NULL").get(decisionId) as { run_id: string } | null;
  if (parked) settleAutonomyParked(db, parked.run_id, resolvedBy, now);
  return changes;
}

/** A run's open unattended-mode park items, with the gate or question each was opened for and whether that one is still open. */
export function openParkItems(db: Db, runId: string): { id: string; gate: string | null; decision: string | null; settled: boolean }[] {
  const rows = db
    .query(
      `SELECT i.id, json_extract(e.payload, '$.gate') AS gate, json_extract(e.payload, '$.decision') AS decision,
         COALESCE(g.state <> 'open', d.state <> 'open', 0) AS settled
       FROM items i JOIN events e ON e.seq = i.event_seq
       LEFT JOIN gates g ON g.id = json_extract(e.payload, '$.gate')
       LEFT JOIN decisions d ON d.id = json_extract(e.payload, '$.decision')
       WHERE i.kind = 'autonomy_parked' AND i.run_id = ?1 AND i.state IN ('open','presented') ORDER BY i.opened_at, i.id`,
    )
    .all(runId) as { id: string; gate: string | null; decision: string | null; settled: number }[];
  return rows.map((r) => ({ ...r, settled: r.settled === 1 }));
}

/** Resolve park items by id, and close the wait explanations they carried. */
export function resolveParkItems(db: Db, ids: readonly string[], resolvedBy: string, now: number): void {
  for (const id of ids) resolveItem(db, id, resolvedBy, now);
  closeItemExplanations(db, ids, resolvedBy, now);
}

/**
 * Settle a run's unattended-mode park items: one whose gate or question is closed goes while another
 * item stays open (a lone item also stands for a later park that opened none), and all go once none of
 * its questions or review gates is still parked and open.
 */
export function settleAutonomyParked(db: Db, runId: string, resolvedBy: string, now = Date.now()): void {
  const items = openParkItems(db, runId);
  if (items.length === 0) return;
  const settled = items.filter((i) => i.settled).map((i) => i.id);
  resolveParkItems(db, settled.length === items.length ? settled.slice(1) : settled, resolvedBy, now);
  const question = db.query("SELECT 1 FROM decisions WHERE run_id = ?1 AND state = 'open' AND autonomy_state = 'parked'").get(runId);
  const gate = db.query("SELECT 1 FROM gates g JOIN meta m ON m.key = 'autonomy_parked:' || g.id WHERE g.run_id = ?1 AND g.state = 'open'").get(runId);
  if (!question && !gate) resolveRunItems(db, runId, ["autonomy_parked"], resolvedBy, now);
}

/** Open items of a kind for one run. */
export function findOpenRunItem(db: Db, kind: ItemKind, runId: string): ItemRow | null {
  return db
    .query("SELECT * FROM items WHERE kind = ?1 AND run_id = ?2 AND state IN ('open','presented') ORDER BY opened_at LIMIT 1")
    .get(kind, runId) as ItemRow | null;
}

/** A run's newest item of a kind, in any state, with the payload of the event it was raised on. */
export interface RaisedRunItem {
  /** The seq of the event it was raised on. */
  seq: number;
  state: string;
  payload: Record<string, unknown>;
}

/**
 * The newest item of a kind a run raised after its last event of one of the `since` kinds (a release, a green read),
 * open, dismissed or closed by retention alike: what a once-per-cause item compares against, so a dismissal is not
 * read as "never raised".
 */
export function lastRaisedRunItem(db: Db, kind: ItemKind, runId: string, since: readonly string[]): RaisedRunItem | null {
  const row = db
    .query(
      `SELECT e.seq, i.state, e.payload FROM items i JOIN events e ON e.seq = i.event_seq
       WHERE i.kind = ?1 AND i.run_id = ?2
         AND i.event_seq > COALESCE((SELECT MAX(seq) FROM events WHERE run_id = ?2 AND kind IN (SELECT value FROM json_each(?3))), 0)
       ORDER BY i.event_seq DESC LIMIT 1`,
    )
    .get(kind, runId, JSON.stringify(since)) as { seq: number; state: string; payload: string } | null;
  if (!row) return null;
  const payload: unknown = JSON.parse(row.payload);
  return { seq: row.seq, state: row.state, payload: isRecord(payload) ? payload : {} };
}

/** Resolve a run's open items of the given kinds (all kinds when none are named), and close the wait explanations they carried. */
export function resolveRunItems(db: Db, runId: string, kinds: readonly ItemKind[] | null, resolvedBy: string, now = Date.now()): number {
  if (kinds && kinds.length === 0) return 0;
  const filter = kinds ? `AND kind IN (${kinds.map((_, i) => `?${i + 4}`).join(", ")})` : "";
  const resolved = db
    .query(`UPDATE items SET state = 'resolved', resolved_by = ?2, resolved_at = ?3 WHERE run_id = ?1 AND state IN ('open','presented') ${filter} RETURNING id`)
    .all(runId, resolvedBy, now, ...(kinds ?? [])) as { id: string }[];
  closeItemExplanations(db, resolved.map((r) => r.id), resolvedBy, now);
  return resolved.length;
}

export function openItems(db: Db): ItemRow[] {
  return db.query("SELECT * FROM items WHERE state IN ('open','presented') ORDER BY lane, opened_at").all() as ItemRow[];
}

/**
 * How long an informational item stays open once a leader turn has shown it.
 * A day, like the board's "UPDATES (last day)", which lists info items in any
 * state, so closing one never hides it from the board early.
 */
export const INFO_KEEP_MS = 86_400_000;

/** The resolved_by of an info item closed by its retention. */
export const INFO_KEPT_REASON = "presented, kept 1 day";

/**
 * Retention for informational items: each one a leader turn presented over
 * INFO_KEEP_MS ago (its newest confirmed presentation) is resolved, with one
 * `items.info_closed` event when any closed. Actionable items are never
 * touched, and an info item never presented stays for the digest (or drops
 * after its carries, loseCarried). Runs in its own transaction (the upkeep pass).
 */
export function closeSeenInfoItems(db: Db, now: number): string[] {
  return tx(db, () => {
    const closed = db
      .query(
        `UPDATE items SET state = 'resolved', resolved_by = ?2, resolved_at = ?1
         WHERE class = 'info' AND state = 'presented'
           AND (SELECT MAX(s.confirmed_at) FROM presentations s WHERE s.item_id = items.id AND s.state = 'presented') < ?1 - ?3
         RETURNING id`,
      )
      .all(now, INFO_KEPT_REASON, INFO_KEEP_MS) as { id: string }[];
    const ids = closed.map((r) => r.id);
    if (ids.length === 0) return ids;
    closeItemExplanations(db, ids, INFO_KEPT_REASON, now);
    appendEvent(db, { source: "daemon", kind: "items.info_closed", payload: { items: ids, keep_ms: INFO_KEEP_MS }, ts: now });
    return ids;
  });
}
