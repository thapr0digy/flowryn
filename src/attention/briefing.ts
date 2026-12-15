import { autonomyLines, renewLine } from "./autonomy-report.ts";
import { consentLine, getConsent, RENEW_NOTICE_MS } from "../policy/autonomy.ts";
import type { Db } from "../db/db.ts";
import { getMeta, setMeta } from "../db/db.ts";
import { readSnapshot } from "../journal/snapshot.ts";
import { localDate, localYesterday as yesterday } from "../lifecycle/dates.ts";
import { openDecisions } from "../lifecycle/decision-verbs.ts";
import type { DecisionRow } from "../lifecycle/decisions.ts";
import { DEADLINE_VIA, LEADER_AWAY_VIA, VALIDATOR_VIA } from "../lifecycle/decisions.ts";
import { awayMergeLines, evidenceGateLines, taskLabel, validatorRoundLines } from "./validator-report.ts";
import { todoViews } from "../lifecycle/todos.ts";
import { deliveredOf } from "../lifecycle/delivery.ts";
import { runTicketKeys, ticketUrl } from "../lifecycle/ticket.ts";
import { queuedSummary, queuedWork, type QueuedTask } from "../lifecycle/queue-view.ts";
import { isTerminal, taskTitle, type RunState } from "../lifecycle/runs.ts";
import { heldLine, heldRuns } from "../lifecycle/hold.ts";
import { heldBySharedFailure, sharedFailureLines } from "../reconcile/shared-failures.ts";
import { allLeases, describeSession, getLease, getSession, UNCONFIRMED_SCOPE } from "../lease/lease.ts";
import { otherScopeCounts, SEES_ALL, sessionLens, type ScopeLens } from "../leader/scope.ts";
import { wakeLineFor } from "../leader/wake-state.ts";
import { plural } from "../util/plural.ts";
import { sanitizeLine } from "../util/sanitize.ts";
import { AUTO_REQUESTER, restartsSince } from "../daemon/restart.ts";
import { autoRecordLine, leaderRecordLine } from "../contracts/grant.ts";
import { activeAutoAttempt } from "../lifecycle/harness-gate.ts";
import type { FlowrynConfig } from "../config/config.ts";
import { HARNESS_IDS } from "../harness/types.ts";
import { waitedLabel } from "./deadline-defaults.ts";
import { awayLine, clockLabel, getAway, type AwayEndReason } from "./away.ts";
import { RUN_HOLD_KINDS, waitingPointer, waitingRuns } from "./explanations.ts";
import { FLAKE_FAILED_KIND, FLAKE_KIND } from "../verify/flake.ts";
import { FACTS_NOTE, openActionable, type RankedItem } from "./router.ts";
import { panelSpend } from "../panel/view.ts";
import { lastCostDay, lastCostWeek } from "../cost/watch.ts";
import { askCosts } from "../ask/store.ts";

/**
 * The SessionStart briefing (design section 9): facts, not instructions,
 * under 1.5k tokens and 10,000 characters. It re-lists every open actionable
 * item, so it re-grounds the leader after a compaction too, and the first
 * briefing after the morning hour adds the morning section.
 */

export const BRIEFING_MAX_CHARS = 6_000;
const MAX_NEEDS_LINES = 20;
const MAX_DUE_NAMES = 5;
export const COMMANDS_LINE = "Commands: flowryn fleet · flowryn show <id> · flowryn decide <id> <choice> --rationale <why> · flowryn decision list";
const MAX_DECISION_LINES = 8;
const MAX_WAITING_LINES = 8;

export interface BriefingInput {
  /** The session the briefing is for; null for your own terminal (`flowryn brief`). */
  session: string | null;
  now: number;
  morningHour: number;
  ageMs: number;
  /** Record that today's morning section was shown (a session start does; a read cannot). */
  markMorning: boolean;
  /** The config, so an automatic contract check is listed only while checks are on; without it none is. */
  config?: FlowrynConfig;
  /** What the reader may see: the session's scope (src/leader/scope.ts); default, the session's own lens. */
  lens?: ScopeLens;
}

export interface Briefing {
  text: string;
  /** Actionable items the briefing lists, so a session start can record them as carried. */
  listed: RankedItem[];
  morning: boolean;
  /** Every actionable item in "Needs you", uncut, for structured readers (the Herdr panel). */
  needs: RankedItem[];
  /** Open decisions only the user may answer. */
  reserved: DecisionRow[];
}

/** Item kinds whose page to act on is the run's open review gate (the Lavish page), before its PR. */
const REVIEW_KINDS: ReadonlySet<string> = new Set(["gate_ready", "pass_requested", "review_channel", "review_feedback", "review_summary", "review_worker_gone"]);

/** What a structured reader needs to find a row's page: an item's kind, or null for a decision. */
export interface LinkRef {
  kind: string | null;
  task_id: string | null;
  run_id: string | null;
}

/** An absolute http(s) URL with a host: the only kind a reader may hand to a browser. */
export function isWebUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (url.protocol === "http:" || url.protocol === "https:") && url.hostname !== "";
  } catch {
    return false;
  }
}

function openReviewUrl(db: Db, runId: string): string | null {
  const row = db
    .query("SELECT review_url FROM gates WHERE run_id = ?1 AND kind = 'review' AND state = 'open' AND review_url IS NOT NULL ORDER BY opened_at DESC LIMIT 1")
    .get(runId) as { review_url: string } | null;
  return row?.review_url ?? null;
}

function deliveredPrUrl(db: Db, taskId: string): string | null {
  const delivered = deliveredOf(db, taskId);
  return delivered?.kind === "pr" ? delivered.ref : null;
}

function ticketPage(db: Db, runId: string, jiraSite: string | null): string | null {
  if (!jiraSite) return null;
  const keys = runTicketKeys(db, runId);
  return keys ? ticketUrl(jiraSite, keys.key) : null;
}

/**
 * The page a row's user acts on, from what Flowryn already stores (no forge or Jira
 * read): a review item's (or a decision's) open review page, else the task's delivered
 * pull request, else the run's Jira ticket when the site is known (`jiraSite`, read once
 * per brief). Anything but a web URL is skipped; null when nothing is left.
 */
export function itemUrl(db: Db, ref: LinkRef, jiraSite: string | null): string | null {
  const reviewFirst = ref.kind === null || REVIEW_KINDS.has(ref.kind);
  const candidates = [
    () => (reviewFirst && ref.run_id ? openReviewUrl(db, ref.run_id) : null),
    () => (ref.task_id ? deliveredPrUrl(db, ref.task_id) : null),
    () => (ref.run_id ? ticketPage(db, ref.run_id, jiraSite) : null),
  ];
  for (const candidate of candidates) {
    const url = candidate();
    if (url && isWebUrl(url)) return url;
  }
  return null;
}

function shortDate(iso: string): string {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(y!, m! - 1, d!).toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

/** "Sep 20" for an overdue to-do's line. */
export function dueLabel(iso: string): string {
  return shortDate(iso);
}

const usd = (n: number): string => `$${n.toFixed(2)}`;

/**
 * Yesterday's cost at API list prices, as the daemon's cost pass recorded it
 * (src/cost/watch.ts), and its top 3 tasks the reader may see. A scoped
 * reader gets only its tasks; the fleet's totals name every scope's work.
 */
function costYesterdayLine(db: Db, day: string, lens: ScopeLens): string | null {
  const recorded = lastCostDay(db);
  if (recorded?.date !== day) return null;
  const top = recorded.top
    .filter((t) => lens.task(t.task))
    .slice(0, 3)
    .map((t) => `${taskLabel(t.title, t.task)} ${usd(t.usd)}`);
  const topPart = top.length > 0 ? `top: ${top.join(" · ")}` : "no task of yours";
  if (lens.restricted) return `Cost yesterday (your scope's top tasks, API list prices): ${topPart}. flowryn cost`;
  return `Cost yesterday: ${usd(recorded.usd)} at API list prices (workers ${usd(recorded.workers_usd)}, leader ${usd(recorded.leader_usd)}); ${topPart}. flowryn cost`;
}

const RECEIPT_SHOWN_FOR_MS = 7 * 24 * 60 * 60_000;

/**
 * The weekly cost receipt (docs/notes/2026-12-14-weekly-cost-receipt-mb.md), as the
 * daemon's cost pass recorded it, for the first return brief of its week: the brief of
 * an away that ended after the week's end (local midnight of the first work day, within
 * a week of it) with no other away ending in between. Stateless, so a reprint carries
 * it again. No runs that week: nothing.
 * A scoped reader gets only its own top tasks, as with the morning cost line.
 */
function costWeekLines(db: Db, until: number, lens: ScopeLens): string[] {
  const week = lastCostWeek(db);
  if (!week || week.runs === 0) return [];
  if (until <= week.until || until - week.until > RECEIPT_SHOWN_FOR_MS) return [];
  const endedBetween = db
    .query("SELECT 1 FROM events WHERE kind = 'away.ended' AND json_extract(payload, '$.ended_at') > ?1 AND json_extract(payload, '$.ended_at') < ?2 LIMIT 1")
    .get(week.until, until);
  if (endedBetween) return [];
  const top = week.top
    .filter((t) => lens.task(t.task))
    .slice(0, 3)
    .map((t) => `${taskLabel(taskTitle(db, t.task), t.task)} ${usd(t.usd)}${t.driver === "-" ? "" : ` (${t.driver})`}`);
  const days = `${shortDate(localDate(new Date(week.since)))}–${shortDate(localDate(new Date(week.until - 1)))}`;
  if (lens.restricted) return top.length > 0 ? [`Cost last week (${days}, your scope's top tasks, API list prices): ${top.join(" · ")}. flowryn cost`] : [];
  const topLine = top.length > 0 ? [`Top tasks: ${top.join(" · ")}`] : [];
  const gaps = week.gaps > 0 ? `; ${plural(week.gaps, "gap")}` : "";
  const lines = [`Cost last week (${days}): ${usd(week.usd)} at API list prices: workers ${usd(week.workers_usd)}, leader ${usd(week.leader_usd)}; cache ${week.cache_pct}% (reads and writes)${gaps}. flowryn cost`, ...topLine];
  if (week.leader) lines.push(`Leader: ${plural(week.leader.wakes, "wake")}, ${week.leader.quiet_wakes} quiet (${usd(week.leader.quiet_usd)}).`);
  return lines;
}

function leaderLine(db: Db, session: string | null): string | null {
  if (session === null) {
    const held = allLeases(db).filter((l) => l.session_id !== null);
    if (held.length === 0) return "Leader: none (no session holds the lease).";
    const scoped = held.length > 1 || held[0]!.scope !== "default";
    return `Leader: ${held
      .map((lease) => {
        const holder = getSession(db, lease.session_id!);
        return `${holder ? describeSession(holder) : lease.session_id} (${scoped ? `${lease.scope}, ` : ""}lease ${lease.epoch})`;
      })
      .join("; ")}.`;
  }
  const own = getSession(db, session);
  const lease = own && own.scope !== UNCONFIRMED_SCOPE ? getLease(db, own.scope) : null;
  return `Leader: this session (${own?.harness ?? "unknown"}, lease ${lease?.epoch ?? 0}).`;
}

/** The live ships and scouts and the queued tasks a lens sees: the briefing's "In flight" and "Queued". */
export function fleetWork(db: Db, lens: ScopeLens): { ships: number; scouts: number; queued: QueuedTask[] } {
  const kinds = db
    .query(
      `SELECT p.kind AS kind, r.task_id AS task_id FROM runs r JOIN task_policy p ON p.task_id = r.task_id
       WHERE r.state NOT IN ('cleaned','failed','cancelled')`,
    )
    .all() as { kind: string; task_id: string }[];
  const seen = kinds.filter((k) => lens.task(k.task_id));
  return {
    ships: seen.filter((k) => k.kind === "ship").length,
    scouts: seen.filter((k) => k.kind === "scout").length,
    // The same set `flowryn fleet` lists under queued, so the count can be traced to a list.
    queued: queuedWork(db).filter((q) => lens.task(q.id)),
  };
}

function fleetLine(db: Db, lens: ScopeLens): string {
  const { ships, scouts, queued } = fleetWork(db, lens);
  return `In flight: ${plural(ships, "ship")}, ${plural(scouts, "scout")}. Queued: ${queuedSummary(queued)}.`;
}

interface TodoFacts {
  dueToday: string[];
  overdue: number;
}

function todoFacts(db: Db, today: string, lens: ScopeLens): TodoFacts {
  const open = todoViews(db).filter((t) => t.state !== "done" && t.due !== null && lens.task(t.id));
  return { dueToday: open.filter((t) => t.due === today).map((t) => t.title), overdue: open.filter((t) => t.due! < today).length };
}

/** Reserved decisions waiting on you (cutover C1). */
function reservedFor(db: Db, now: number, lens: ScopeLens): DecisionRow[] {
  return openDecisions({ db, now }, "reserved").filter((d) => lens.task(d.task_id));
}

function reservedLines(db: Db, now: number, lens: ScopeLens): string[] {
  const reserved = reservedFor(db, now, lens);
  if (reserved.length === 0) return [];
  const lines = [`Decisions for you (${reserved.length}):`];
  for (const d of reserved.slice(0, MAX_DECISION_LINES)) lines.push(`- [${d.id}] ${sanitizeLine(d.question, 120)} (${d.reserved_reason})`);
  if (reserved.length > MAX_DECISION_LINES) lines.push(`+${reserved.length - MAX_DECISION_LINES} more: flowryn decision list --reserved`);
  return lines;
}

/** What the leader decided after `since` (and up to `until`), and what a deadline default took for you, under `heading`. */
function decidedLines(db: Db, since: number, until: number, heading: string, lens: ScopeLens): string[] {
  const decided = (
    db
      .query(
        `SELECT d.id, d.task_id, d.question, d.answer, d.rationale, d.answered_by, d.answered_via, d.answered_at, d.created_at, d.reserved_class, r.state AS run_state
         FROM decisions d LEFT JOIN runs r ON r.id = d.run_id
         WHERE (d.answered_by = 'leader' OR (d.answered_by = 'policy' AND d.answered_via IN ('${DEADLINE_VIA}', '${VALIDATOR_VIA}'))) AND d.answered_at > ?1 AND d.answered_at <= ?2 ORDER BY d.answered_at`,
      )
      .all(since, until) as { id: string; task_id: string; question: string; answer: string; rationale: string | null; answered_by: string; answered_via: string | null; answered_at: number; created_at: number | null; reserved_class: string | null; run_state: RunState | null }[]
  ).filter((d) => lens.task(d.task_id));
  // The review-gate validator's rounds (src/attention/validator-report.ts) count as decided for you too.
  // Sensitive merges during an away you started (docs/notes/2026-11-08-merge-sensitive-prs-rr.md), first: each with its undo.
  // Review gates passed on evidence, or held for you (docs/notes/2026-11-23-phase-gates-pass-8f.md), each with its page and send-back.
  const rounds = [...awayMergeLines(db, since, until, lens), ...evidenceGateLines(db, since, until, lens), ...validatorRoundLines(db, since, until, lens)];
  if (decided.length + rounds.length === 0) return [];
  const lines = [`${heading} (${decided.length + rounds.length}):`];
  for (const d of decided.slice(0, MAX_DECISION_LINES)) {
    const undo = d.run_state !== null && !isTerminal(d.run_state) ? `undo: flowryn decide ${d.id} <choice> --by captain` : "run over, no undo";
    if (d.answered_via === LEADER_AWAY_VIA) {
      // A reserved question the leader answered under the user's autonomy grant (docs/notes/2026-11-23-while-the-user-67.md): theirs to review.
      lines.push(`- [${d.id}] ${sanitizeLine(d.question, 80)} → ${d.answer} (reserved${d.reserved_class ? `: ${sanitizeLine(d.reserved_class, 30)}` : ""}; the leader decided while you were away; ${undo}): ${sanitizeLine(d.rationale ?? "", 160)}`);
      continue;
    }
    if (d.answered_by === "leader") {
      lines.push(`- [${d.id}] ${sanitizeLine(d.question, 80)} → ${d.answer}: ${sanitizeLine(d.rationale ?? "", 80)}`);
      continue;
    }
    // A deadline default (docs/notes/2026-10-30-deadline-defaults-for-gg.md): undone like a rule's answer, while the run is live.
    const waited = waitedLabel(d.answered_at - (d.created_at ?? d.answered_at));
    const how = d.answered_via === VALIDATOR_VIA ? "taken by the validator as recommended" : "deadline";
    lines.push(`- [${d.id}] ${sanitizeLine(d.question, 80)} → ${d.answer} (${how} after ${waited}; ${undo})`);
  }
  if (decided.length > MAX_DECISION_LINES) lines.push(`+${decided.length - MAX_DECISION_LINES} more: flowryn decision list --all`);
  lines.push(...rounds.slice(0, MAX_DECISION_LINES));
  if (rounds.length > MAX_DECISION_LINES) lines.push(`+${rounds.length - MAX_DECISION_LINES} more: flowryn show j<N> or flowryn show <task>`);
  return lines;
}

/**
 * What a `[decisions] nomistakes_rules` rule settled after `since` (and up to `until`), with the
 * undo the user may still take while the run is live (docs/notes/2026-10-22-settle-routine-no-2r.md).
 */
function ruleLines(db: Db, since: number, until: number, heading: string, lens: ScopeLens): string[] {
  const settled = (
    db
      .query(`SELECT id, task_id, question, answer, answered_via FROM decisions WHERE answered_by = 'policy' AND answered_via IS NOT '${DEADLINE_VIA}' AND answered_via IS NOT '${VALIDATOR_VIA}' AND answered_at > ?1 AND answered_at <= ?2 ORDER BY answered_at`)
      .all(since, until) as { id: string; task_id: string; question: string; answer: string; answered_via: string | null }[]
  ).filter((d) => lens.task(d.task_id));
  if (settled.length === 0) return [];
  const lines = [`${heading} (${settled.length}; undo: flowryn decide <id> <choice> --by captain):`];
  for (const d of settled.slice(0, MAX_DECISION_LINES)) lines.push(`- [${d.id}] ${sanitizeLine(d.question, 80)} → ${d.answer} (${d.answered_via ?? "rule"})`);
  if (settled.length > MAX_DECISION_LINES) lines.push(`+${settled.length - MAX_DECISION_LINES} more: flowryn decision list --all`);
  return lines;
}

/** Every open actionable item, P0 first, at most MAX_NEEDS_LINES, under `heading`. */
function needsLines(db: Db, now: number, ageMs: number, heading: string, lens: ScopeLens): { lines: string[]; listed: RankedItem[]; needs: RankedItem[] } {
  const needs = openActionable(db, now, ageMs)
    .filter((i) => lens.item(i))
    .map((i) => lens.redact(i));
  const listed = needs.slice(0, MAX_NEEDS_LINES);
  if (needs.length === 0) return { lines: [`${heading}: nothing.`], listed, needs };
  const lines = [`${heading} (${needs.length}):`];
  for (const item of listed) lines.push(`- [${item.id}] ${item.lane === "P0" ? "P0 · " : ""}${item.line}`);
  if (needs.length > listed.length) lines.push(`+${needs.length - listed.length} more: flowryn fleet`);
  return { lines, listed, needs };
}

/** Why each waiting run waits, from its recorded explanation; no section when nothing waits (docs/notes/2026-10-13-next-steps-md-wq.md). */
function waitingLines(db: Db, lens: ScopeLens): string[] {
  // Reviews, decisions and merges are left out: "Needs you" lists them already (docs/notes/2026-10-29-why-waiting-covers-fy.md).
  const held = waitingRuns(db, RUN_HOLD_KINDS).filter((w) => lens.task(w.task_id));
  if (held.length === 0) return [];
  const lines = [`Waiting (${held.length}):`];
  for (const w of held.slice(0, MAX_WAITING_LINES)) {
    const p = waitingPointer(w);
    lines.push(`- [${w.task_id}] waiting: ${p.waiting} · next: ${p.next}`);
  }
  if (held.length > MAX_WAITING_LINES) lines.push(`+${held.length - MAX_WAITING_LINES} more: flowryn fleet`);
  return lines;
}

/** Tasks the leader holds (`flowryn hold`), each with its reason and how to release it; no section when none is held. */
function heldLines(db: Db, lens: ScopeLens): string[] {
  const held = heldRuns(db).filter((r) => lens.task(r.task_id) && !heldBySharedFailure(db, r.id));
  if (held.length === 0) return [];
  const lines = [`Held by the leader (${held.length}):`];
  for (const r of held.slice(0, MAX_WAITING_LINES)) lines.push(`- [${r.task_id}] ${heldLine(r, 100)} · next: flowryn release ${r.task_id} --body-file -`);
  if (held.length > MAX_WAITING_LINES) lines.push(`+${held.length - MAX_WAITING_LINES} more: flowryn fleet`);
  return lines;
}

/** Red checks that are main's, not a PR's: each with its fix and the PRs held behind it; no section when none is open. */
function sharedFailureSection(db: Db, lens: ScopeLens): string[] {
  const lines = sharedFailureLines(db, lens);
  return lines.length === 0 ? [] : [`Shared red checks (${lines.length}):`, ...lines.map((l) => `- ${l}`)];
}

/** Reserved decisions waiting on you, and what the leader decided since the last briefing (cutover C1). */
function decisionLines(db: Db, now: number, mark: boolean, lens: ScopeLens): string[] {
  const lines = reservedLines(db, now, lens);
  // Open decisions the leader itself may still decide (exit criterion 1): not deferred, not reserved.
  const openForLeader = openDecisions({ db, now }, "open").filter((d) => d.reserved_reason === null && lens.task(d.task_id));
  if (openForLeader.length > 0) lines.push(`Open decisions to decide: ${openForLeader.length} (flowryn decision list)`);
  const since = Number(getMeta(db, "last_briefing_at") ?? "0");
  lines.push(...decidedLines(db, since, Number.MAX_SAFE_INTEGER, "Decided for you since the last briefing", lens));
  lines.push(...ruleLines(db, since, Number.MAX_SAFE_INTEGER, "Settled by rule since the last briefing", lens));
  if (getMeta(db, "import_triage") === "1") {
    const open = (db.query("SELECT COUNT(*) AS n FROM decisions WHERE state = 'open' AND import_source IS NOT NULL AND reserved_reason IS NULL").get() as { n: number }).n;
    if (open > 0) lines.push(`Imported earlier: ${plural(open, "open decision")}. Decide each one you may with flowryn decide <id> <choice> --rationale <why>; leave reserved ones for the user.`);
    if (mark) setMeta(db, "import_triage", "0");
  }
  if (mark) setMeta(db, "last_briefing_at", String(now));
  return lines;
}

function doneSince(db: Db, day: string, lens: ScopeLens): number {
  return (readSnapshot(db, "backlog")?.tasks ?? []).filter((t) => t.state === "done" && t.closed !== null && t.closed >= day && lens.task(t.id)).length;
}

function hhmm(ts: number): string {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/** Daemon restarts since the last briefing, each shown once: who asked, and the build before and after. */
function restartLines(db: Db): string[] {
  const since = Number(getMeta(db, "last_briefing_at") ?? "0");
  return restartsSince(db, since).map((r) => {
    const who = r.by === "leader" ? ` by the leader${r.session ? ` (${r.session})` : ""}` : r.by === "human" ? " by you" : r.by === AUTO_REQUESTER ? " automatically" : ` by ${r.by}`;
    const proto = r.old.proto === r.new.proto ? `proto ${r.new.proto}` : `proto ${r.old.proto}→${r.new.proto}`;
    const commit = r.new.commit ? ` (commit ${r.new.commit.slice(0, 7)})` : "";
    return `Daemon restarted ${hhmm(r.ts)}${who}: build ${r.old.build ?? "dev"}→${r.new.build ?? "dev"}${commit}, ${r.new.version}, ${proto}.`;
  });
}

/**
 * Lavish restarts and give-ups since the last briefing, each shown once (src/lavish/recovery.ts).
 * Why it restarted names a gate or a run, so a scoped leader sees only that it did.
 */
export function lavishLines(db: Db, lens: ScopeLens): string[] {
  const since = Number(getMeta(db, "last_briefing_at") ?? "0");
  const rows = db.query("SELECT ts, kind, payload FROM events WHERE kind IN ('lavish.restarted', 'lavish.gave_up') AND ts > ?1 ORDER BY seq").all(since) as { ts: number; kind: string; payload: string }[];
  return rows.map((r) => {
    const p = JSON.parse(r.payload) as { reason?: string; by?: string; pages?: number; failed?: string[]; ok?: boolean; detail?: string };
    const why = lens.restricted ? "" : ` (${p.reason ?? "a server error"})`;
    if (r.kind === "lavish.gave_up") return `Lavish recovery gave up ${hhmm(r.ts)}: ${p.detail ?? "it keeps failing"}; see the lavish_broken item.`;
    const who = p.by?.startsWith("worker:") ? "for a worker" : "automatically";
    const failed = p.failed && p.failed.length > 0 ? `, ${p.failed.length} failed to host` : "";
    const still = p.ok === false ? " It still failed afterwards." : "";
    return `Lavish restarted ${hhmm(r.ts)} ${who}${why}: ${plural(p.pages ?? 0, "review page")} hosted again${failed}.${still}`;
  });
}

/**
 * Contract passes the leader or the daemon's automatic check recorded since
 * the last briefing, each shown once (src/contracts/verbs.ts, auto.ts).
 */
function recordLines(db: Db): string[] {
  const since = Number(getMeta(db, "last_briefing_at") ?? "0");
  const rows = db.query("SELECT ts, payload FROM events WHERE kind = 'contract.passed' AND ts > ?1 ORDER BY seq").all(since) as { ts: number; payload: string }[];
  return rows
    .map((r) => ({ ts: r.ts, ...(JSON.parse(r.payload) as { harness: string; version: string; by: string; build?: string | null }) }))
    .filter((r) => r.by === "leader" || r.by === "daemon")
    .map((r) => `Contract ${hhmm(r.ts)}: ${(r.by === "leader" ? leaderRecordLine : autoRecordLine)(r.harness, r.version, r.build ?? null)}.`);
}

/**
 * Flake reruns judged since the last briefing, each shown once (src/verify/flake.ts), a landing batch's or a task verify's:
 * a rerun whose failing tests passed, with the tests that flaked and their fix task, or a rerun that failed or ended unrun.
 */
function flakeLines(db: Db, lens: ScopeLens): string[] {
  const since = Number(getMeta(db, "last_briefing_at") ?? "0");
  const rows = db.query(`SELECT ts, kind, payload FROM events WHERE kind IN ('${FLAKE_KIND}', '${FLAKE_FAILED_KIND}') AND ts > ?1 ORDER BY seq`).all(since) as { ts: number; kind: string; payload: string }[];
  return rows
    .map((r) => ({ ts: r.ts, kind: r.kind, ...(JSON.parse(r.payload) as { batch?: string; of_task?: string; project: string; tests?: string[]; passes?: number; task?: string | null; rerun: string | null; ran?: boolean; rerun_passed?: boolean }) }))
    .filter((r) => lens.project(r.project))
    .map((r) => {
      const at = `Flake ${hhmm(r.ts)}: ${r.batch ? `landing batch ${r.batch}` : `the verify of ${r.of_task}`} (${r.project})`;
      if (r.kind === FLAKE_FAILED_KIND) {
        if (r.ran) return `${at}: its failing tests failed again alone (${r.rerun}).`;
        if (r.rerun) return `${at}: its rerun ${r.rerun} ended before its failing tests ran.`;
        return `${at}: its flake rerun ended when the leader retried the batch's verify.`;
      }
      const tests = r.tests ?? [];
      const named = `${sanitizeLine(tests[0] ?? "-", 80)}${tests.length > 1 ? ` (+${tests.length - 1} more)` : ""}`;
      const task = r.task ? `; fix task ${r.task}` : "; its fix task was already filed";
      const verify = r.rerun_passed ? `its rerun verify ${r.rerun} passed` : `its rerun verify ${r.rerun} failed at a later step`;
      return `${at}: ${named} passed ${r.passes} of ${r.passes} alone; ${verify}${task}.`;
    });
}

/** An automatic contract check queued or running now (src/contracts/auto.ts): shown while it lasts. */
function autoCheckLines(db: Db, config: FlowrynConfig | undefined): string[] {
  const lines: string[] = [];
  if (!config) return lines;
  for (const harness of HARNESS_IDS) {
    const attempt = activeAutoAttempt(db, config, harness);
    if (!attempt) continue;
    if (attempt.state === "running") lines.push(`Contract check running: ${harness} ${attempt.version} since ${hhmm(attempt.started_at ?? 0)} (automatic).`);
    else if (attempt.state === "waiting") lines.push(`Contract check queued: ${harness} ${attempt.version}, waiting for ${attempt.wait ?? "its turn"} (automatic).`);
  }
  return lines;
}

/** The meta key that marks a scope's morning section shown; an unrestricted lens keeps the home's one key. */
function morningKey(lens: ScopeLens): string {
  return lens.restricted && lens.scope ? `morning_shown:${lens.scope}` : "morning_shown";
}

/** Is the morning section due: at or after the morning hour, and not yet shown today to this lens's scope? */
function morningDue(db: Db, now: number, morningHour: number, lens: ScopeLens): boolean {
  const date = new Date(now);
  return date.getHours() >= morningHour && getMeta(db, morningKey(lens)) !== localDate(date);
}

/** Compose the briefing. With markMorning it writes, so call it inside a transaction then. */
export function composeBriefing(db: Db, input: BriefingInput): Briefing {
  const today = localDate(new Date(input.now));
  const lens = input.lens ?? sessionLens(db, input.config, input.session);
  const lines = [`Flowryn status (${FACTS_NOTE}; do each item's next step).`];
  const leader = leaderLine(db, input.session);
  if (leader) lines.push(leader);
  const away = getAway(db, input.now);
  if (away) lines.push(awayLine(away, input.now));
  const consent = getConsent(db);
  if (consent) lines.push(`Unattended: ${consentLine(consent, lens)}.`);
  const renew = renewLine(db, input.now, lens, RENEW_NOTICE_MS);
  if (renew) lines.push(renew);
  const wake = wakeLineFor(db, input.session, input.now);
  if (wake) lines.push(wake);
  const needs = needsLines(db, input.now, input.ageMs, "Needs you", lens);
  const listed = needs.listed;
  lines.push(...needs.lines);
  lines.push(...otherScopeLines(db, input.config, lens));
  lines.push(...waitingLines(db, lens));
  lines.push(...heldLines(db, lens));
  lines.push(...sharedFailureSection(db, lens));
  // Before decisionLines, which moves last_briefing_at on.
  lines.push(...restartLines(db));
  lines.push(...lavishLines(db, lens));
  lines.push(...recordLines(db));
  lines.push(...flakeLines(db, lens));
  lines.push(...autoCheckLines(db, input.config));
  lines.push(...decisionLines(db, input.now, input.markMorning, lens));
  lines.push(fleetLine(db, lens));
  const todos = todoFacts(db, today, lens);
  if (todos.dueToday.length > 0) {
    const names = todos.dueToday.slice(0, MAX_DUE_NAMES).join(" · ");
    lines.push(`Due today: ${names}${todos.dueToday.length > MAX_DUE_NAMES ? ` · +${todos.dueToday.length - MAX_DUE_NAMES} more` : ""}`);
  }
  const morning = morningDue(db, input.now, input.morningHour, lens);
  if (morning) {
    lines.push(`Morning: ${plural(todos.dueToday.length, "to-do")} due today · ${todos.overdue} overdue · ${plural(doneSince(db, yesterday(input.now), lens), "task")} done since yesterday.`);
    const cost = costYesterdayLine(db, yesterday(input.now), lens);
    if (cost) lines.push(cost);
    if (input.markMorning) setMeta(db, morningKey(lens), today);
  }
  lines.push(COMMANDS_LINE);
  let text = lines.join("\n");
  if (text.length > BRIEFING_MAX_CHARS) text = `${text.slice(0, BRIEFING_MAX_CHARS - 40)}\n… (truncated: flowryn fleet)`;
  return { text, listed, morning, needs: needs.needs, reserved: reservedFor(db, input.now, lens) };
}

/**
 * What waits in the other scopes, as counts only (docs/notes/2026-10-24-leader-scoping-and-vj.md):
 * enough to say a leader is missing, never what the work is.
 */
function otherScopeLines(db: Db, config: FlowrynConfig | undefined, lens: ScopeLens): string[] {
  if (!config || !lens.restricted) return [];
  return otherScopeCounts(db, config, lens.scope).map((c) => `Other scope ${c.scope}: ${plural(c.items, "item")} wait for its leader (not shown here).`);
}

/** A read-only session's whole briefing: one banner line (design section 10). */
export function readOnlyBanner(db: Db, session: string): string {
  const own = getSession(db, session);
  if (!own || own.scope === UNCONFIRMED_SCOPE) return "Flowryn: this session's login is not confirmed, so it leads no scope and sees nothing. Start the leader again with: flowryn lead";
  const lease = getLease(db, own.scope);
  const holder = lease.session_id ? getSession(db, lease.session_id) : null;
  if (!holder) return "Flowryn: read-only; no session holds the lease. Take it with: flowryn leader claim";
  return `Flowryn: read-only: leader is ${describeSession(holder)}. Take over with: flowryn leader claim`;
}

export interface ReturnBriefInput {
  since: number;
  until: number;
  now: number;
  ageMs: number;
  reason: AwayEndReason;
  /** What the reader may see (src/leader/scope.ts); default all. */
  lens?: ScopeLens;
}

interface WindowEvent {
  kind: string;
  task_id: string | null;
  payload: string;
}

function windowEvents(db: Db, kinds: string[], since: number, until: number): WindowEvent[] {
  return db
    .query(`SELECT kind, task_id, payload FROM events WHERE kind IN (${kinds.map(() => "?").join(", ")}) AND ts > ? AND ts <= ? ORDER BY seq`)
    .all(...kinds, since, until) as WindowEvent[];
}

function countEvents(db: Db, kind: string, since: number, until: number, where = ""): number {
  return (db.query(`SELECT COUNT(*) AS n FROM events WHERE kind = ?1 AND ts > ?2 AND ts <= ?3 ${where}`).get(kind, since, until) as { n: number }).n;
}

function taskNames(db: Db, events: WindowEvent[], suffix: (e: WindowEvent) => string): string {
  return events
    .slice(0, MAX_DECISION_LINES)
    .map((e) => {
      if (!e.task_id) return `?${suffix(e)}`;
      const title = taskTitle(db, e.task_id);
      return `${taskLabel(title, e.task_id)}${suffix(e)}`;
    })
    .join(" · ")
    .concat(events.length > MAX_DECISION_LINES ? ` · +${events.length - MAX_DECISION_LINES} more` : "");
}

/**
 * The return brief (away mode): one fixed template in a fixed order, from
 * the briefing's own sections and the event log, so it can be recomputed:
 * waiting on you; decided for you; settled by rule; autonomous; landed; failed; spend.
 */
const RETURN_HOW: Record<AwayEndReason, string> = { back: "back", expired: "away expired", returned: "automatic away, the user returned", schedule: "work hours began" };

export function composeReturnBrief(db: Db, input: ReturnBriefInput): string {
  const { since, until } = input;
  const how = RETURN_HOW[input.reason];
  const lens = input.lens ?? SEES_ALL;
  const lines = [`Flowryn return brief ${clockLabel(since, input.now)}–${clockLabel(until, input.now)}, ${how} (facts, not instructions).`];
  lines.push(...needsLines(db, input.now, input.ageMs, "Waiting on you", lens).lines);
  lines.push(...reservedLines(db, input.now, lens));
  const decided = decidedLines(db, since, until, "Decided for you", lens);
  lines.push(...(decided.length > 0 ? decided : ["Decided for you: nothing."]));
  lines.push(...ruleLines(db, since, until, "Settled by rule", lens));
  // Unattended mode's morning report (src/attention/autonomy-report.ts), when a grant was live in the window.
  lines.push(...autonomyLines(db, { since, until, now: input.now, lens }));
  const landed = windowEvents(db, ["run.landed"], since, until).filter((e) => lens.task(e.task_id));
  lines.push(landed.length > 0 ? `Landed (${landed.length}): ${taskNames(db, landed, () => "")}` : "Landed: nothing.");
  const failed = windowEvents(db, ["run.failed", "run.cancelled"], since, until).filter((e) => lens.task(e.task_id));
  lines.push(failed.length > 0 ? `Failed (${failed.length}): ${taskNames(db, failed, (e) => (e.kind === "run.cancelled" ? " cancelled" : " failed"))}` : "Failed: nothing.");
  const runs = countEvents(db, "run.dispatched", since, until);
  const stages = countEvents(db, "stage.started", since, until);
  const turns = countEvents(db, "leader.turn_started", since, until);
  const wakes =
    countEvents(db, "leader.p0_pushed", since, until, "AND json_extract(payload, '$.path') IN ('waiter','trigger')") +
    countEvents(db, "leader.questions_pushed", since, until, "AND json_extract(payload, '$.path') IN ('waiter','trigger')") +
    countEvents(db, "leader.follow_ups_pushed", since, until, "AND json_extract(payload, '$.path') IN ('waiter','trigger')");
  // Asks (src/ask/) ended in the window, and what their model calls cost.
  const asks = askCosts(db, since, until).filter((a) => lens.task(a.id));
  const askUsd = asks.reduce((sum, a) => sum + (a.cost_usd ?? 0), 0);
  const askSpend = asks.length > 0 ? `, ${plural(asks.length, "ask")} ($${askUsd.toFixed(2)})` : "";
  // Review panel lenses (src/panel/) that ended in the window, and their calls' cost.
  const panel = panelSpend(db, since, until, (taskId) => lens.task(taskId));
  const panelPart = panel.calls > 0 ? `, ${plural(panel.calls, "panel lens", "panel lenses")} ($${panel.usd.toFixed(2)})` : "";
  lines.push(`Spend: ${plural(runs, "run")} dispatched, ${plural(stages, "stage")} started, ${plural(turns, "leader turn")} (${plural(wakes, "wake")})${askSpend}${panelPart}.`);
  const receipt = costWeekLines(db, until, lens).map((l) => `\n${l}`).join("");
  const room = BRIEFING_MAX_CHARS - receipt.length;
  let text = lines.join("\n");
  if (text.length > room) text = `${text.slice(0, room - 40)}\n… (truncated: flowryn fleet)`;
  return text + receipt;
}
