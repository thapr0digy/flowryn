import type { FlowrynConfig } from "../config/config.ts";
import type { AwayConfig } from "../config/leader.ts";
import type { Db } from "../db/db.ts";
import { getMeta, setMeta } from "../db/db.ts";
import { appendEvent, type EventSource } from "../db/events.ts";
import { allLeases, getSession } from "../lease/lease.ts";
import { AUTONOMY_MAX_MS, canonicalTerms, endAutonomy, endConsentAutonomy, getConsent, liveAutonomy, splitProjects, startAutonomy, termsHash, type AutonomyRow } from "../policy/autonomy.ts";
import { sanitizeLine } from "../util/sanitize.ts";
import type { ItemKind } from "./items.ts";
import { nextWorkStart, workWindow, type WorkHours } from "./work-hours.ts";

/**
 * Away mode (autonomy spec 2, ship B): `flowryn away` stores a posture, an
 * expiry and your words in the meta table; `flowryn back` or the expiry ends
 * it. It no longer changes what wakes the leader (LEADER_ROUTE in items.ts:
 * every action item wakes an idle leader once you are not at the composer);
 * away counts as not at the composer, so items reach the leader, and you in
 * the remote-control chat, without waiting on the composer hold, and your
 * return brings a brief. It changes delivery, and two decision rules:
 * deadline defaults (attention/deadline-defaults.ts) answer an opted-in
 * question, and the review-gate validator (attention/gate-validator.ts)
 * checks an opted-in review, only while an away you started yourself is on
 * (userStartedAway: your terminal, or your chat answer to the Claude leader;
 * never automatic away, a leader's own away or inactivity). No
 * approval, gate or merge rule reads it: unattended mode (`away --autonomous`,
 * src/policy/autonomy.ts) is its own standing approval that only rides along
 * with it. After `[away]
 * auto_after_min` with no input from you, the daemon starts it by itself
 * (autoAway, `by: "auto"`), and your next own message ends that one.
 */

const AWAY_KEY = "away";
const LAST_KEY = "away_last";

/** Your words are kept to one line of this many characters. */
export const AWAY_WORDS_MAX = 500;
/** `--until` reaches at most this far ahead. */
export const AWAY_MAX_MS = 7 * 24 * 60 * 60_000;

export interface AwayPosture {
  since: number;
  until: number;
  words: string | null;
  /** Whose away it is: human (your terminal), CHAT_AWAY_BY (your chat answer), leader, or the daemon's AUTO_AWAY_BY and SCHEDULE_AWAY_BY. A leader's `away` that keeps the end keeps it (startAway). */
  by: string;
  /** The start of an expired away whose unshown brief this one folded in: the return brief starts here. */
  brief_since?: number;
}

/** back: `flowryn back`; expired: its expiry; returned: your own message ended an automatic away; schedule: work hours began (scheduleAway). */
export type AwayEndReason = "back" | "expired" | "returned" | "schedule";

/** The `by` of an away the daemon started after your inactivity (autoAway). */
export const AUTO_AWAY_BY = "auto";
/**
 * The `by` of an away the daemon started outside `[away] work_hours` (scheduleAway). Not yours on its own: a leader can
 * edit the config. Beside an unattended-mode grant (only your word makes one), it lets the leader judge design reviews (leaderAwayGrant).
 */
export const SCHEDULE_AWAY_BY = "schedule";
/** The `by` of an away the Claude leader started on your chat answer (a grant its own hooks minted). */
export const CHAT_AWAY_BY = "captain-chat";
/**
 * The `by` values of an away you started yourself: your terminal (the human role) or your chat
 * answer. Automatic away (`auto`), the work-hours schedule's (`schedule`) and a leader's own
 * `away` (`leader`) never count (docs/notes/2026-11-08-unattended-loops-answer-4y.md). The leader's gate judgement is
 * the exception: there any away but the automatic one counts, beside an unattended-mode grant (leaderAwayGrant).
 */
export const USER_AWAY_BYS: readonly string[] = ["human", CHAT_AWAY_BY];

/** Pure: this posture is an away you started yourself. */
export function userStarted(posture: Pick<AwayPosture, "by"> | null): boolean {
  return posture !== null && USER_AWAY_BYS.includes(posture.by);
}

/**
 * Pure: an away a person set, you or a leader (any `by` but the schedule's and the automatic one).
 * It ends after a work start only when somebody chose that end (defaultAwayEnd stops at one), so a
 * work start does not end it early (endAtWorkStart).
 */
export function personSet(posture: Pick<AwayPosture, "by">): boolean {
  return posture.by !== SCHEDULE_AWAY_BY && posture.by !== AUTO_AWAY_BY;
}

/** The away you started yourself, live now, or null (none, expired, automatic, or the leader's own). */
export function userStartedAway(db: Db, now: number): AwayPosture | null {
  const away = getAway(db, now);
  return away && userStarted(away) ? away : null;
}

export interface AwayEnded {
  since: number;
  ended_at: number;
  reason: AwayEndReason;
  /** The return brief waits for your next message (an expiry, or your return); `back` prints it at once. */
  brief_pending: boolean;
}

/**
 * The items only you can move: they count toward the away suggestion and
 * brief. A yolo, non-sensitive PR merges without you, and a report waits on
 * you only when it opened a decision reserved for you. What wakes the leader
 * no longer depends on away: every action item does (LEADER_ROUTE in items.ts).
 */
export const AWAY_WAKE_KINDS: readonly ItemKind[] = ["gate_ready", "pass_requested", "checks_red", "failed_twice", "pr_ready", "report_ready", "user_acted", "landed", "auto_merge_held", "landing_batch_held", "landing_push_held"];

/**
 * SQL for "item `i` wakes the leader while away", with `?<since>` the away
 * start: only items opened since then.
 */
export function awayWakeSql(sinceParam: string): string {
  return `(${sinceParam} IS NOT NULL AND i.opened_at >= ${sinceParam} AND (
      i.kind IN ('gate_ready','pass_requested','checks_red','failed_twice','user_acted','landed','auto_merge_held','landing_batch_held','landing_push_held')
      OR (i.kind = 'pr_ready' AND EXISTS (SELECT 1 FROM task_policy ap WHERE ap.task_id = i.task_id AND ap.yolo = 0))
      OR (i.kind = 'report_ready' AND EXISTS (SELECT 1 FROM decisions ad WHERE ad.origin = i.task_id AND ad.state = 'open' AND ad.reserved_reason IS NOT NULL))))`;
}

function parse<T>(raw: string | null): T | null {
  if (raw === null || raw === "") return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

/** The end of an away or unattended mode that names no `--until`: `[away] default_hours` from now, or the next work start if sooner. */
export function defaultAwayEnd(cfg: Pick<AwayConfig, "default_hours" | "work_hours">, now: number): number {
  const end = now + cfg.default_hours * 60 * 60_000;
  return cfg.work_hours ? Math.min(end, nextWorkStart(cfg.work_hours, now)) : end;
}

/** The stored posture, expired or not. */
export function storedAway(db: Db): AwayPosture | null {
  return parse<AwayPosture>(getMeta(db, AWAY_KEY));
}

/** You are away now: a stored posture that has not expired. An expired one is ended by the next expireAway. */
export function getAway(db: Db, now: number): AwayPosture | null {
  const away = storedAway(db);
  return away && away.until > now ? away : null;
}

/** The last away that ended, for `back` (a reprint) and the next message (an expiry's brief). */
export function lastAway(db: Db): AwayEnded | null {
  return parse<AwayEnded>(getMeta(db, LAST_KEY));
}

/**
 * The live away that already ends at `until` or later, so an end nobody named keeps its end; null with none. The automatic
 * away never counts: it ends at your next message, so its notional end is not one to keep.
 */
export function heldAway(db: Db, until: number, now: number): AwayPosture | null {
  const away = getAway(db, now);
  return away && away.by !== AUTO_AWAY_BY && away.until >= until ? away : null;
}

/**
 * Start away, or extend it (a new expiry, words and `by`; the start stays). A
 * start after an expiry whose brief was never shown carries that away's start
 * for its brief. `since` backdates a new start (autoAway: when you went
 * inactive). `keepLonger` (an end nobody named: `away` with no `--until`, or the end of a grant
 * away rides along with) never shortens a live away, the schedule's included; only an explicit
 * `--until` or `back` does (heldAway). A leader that keeps an away's end this way keeps its `by`
 * too, so yours stays yours. Call inside a transaction.
 */
export function startAway(
  db: Db,
  input: { until: number; words: string | null; by: string; now: number; since?: number; source?: "cli" | "daemon"; keepLonger?: boolean },
): { posture: AwayPosture; extended: boolean } {
  const current = getAway(db, input.now);
  const unshown = current ? null : foldPendingBrief(db, input.now);
  const words = input.words === null ? (current?.words ?? null) : sanitizeLine(input.words, AWAY_WORDS_MAX) || null;
  const briefSince = current ? current.brief_since : unshown?.since;
  const held = input.keepLonger ? heldAway(db, input.until, input.now) : null;
  const by = held && input.by === "leader" ? held.by : input.by;
  const posture: AwayPosture = { since: current?.since ?? Math.min(input.since ?? input.now, input.now), until: held?.until ?? input.until, words, by, ...(briefSince === undefined ? {} : { brief_since: briefSince }) };
  setMeta(db, AWAY_KEY, JSON.stringify(posture));
  const payload = { since: posture.since, until: posture.until, by: input.by, words, ...(unshown ? { folded: true } : {}) };
  appendEvent(db, { source: input.source ?? "cli", kind: current ? "away.extended" : "away.started", payload, ts: input.now });
  return { posture, extended: current !== null };
}

/**
 * Before a new away starts: end an expired one, and if an expired away's
 * brief was never shown, take it so the new away's one brief covers both.
 */
function foldPendingBrief(db: Db, now: number): AwayEnded | null {
  expireAway(db, now);
  const last = lastAway(db);
  if (!last?.brief_pending) return null;
  setMeta(db, LAST_KEY, JSON.stringify({ ...last, brief_pending: false }));
  return last;
}

/** End away. An expiry ends at its own time and leaves the brief for your next message. Call inside a transaction. */
export function endAway(db: Db, reason: AwayEndReason, now: number): AwayEnded | null {
  const away = storedAway(db);
  if (!away) return null;
  const ended: AwayEnded = { since: away.brief_since ?? away.since, ended_at: Math.min(away.until, now), reason, brief_pending: reason !== "back" };
  setMeta(db, AWAY_KEY, "");
  setMeta(db, LAST_KEY, JSON.stringify(ended));
  appendEvent(db, { source: END_SOURCE[reason], kind: "away.ended", payload: { since: ended.since, ended_at: ended.ended_at, reason }, ts: now });
  // Unattended mode the standing consent started for this away ends with it, however it ends.
  endConsentAutonomy(db, reason, now);
  return ended;
}

/**
 * Away brings unattended mode (docs/notes/2026-12-08-away-brings-unattended-et.md): while the user's
 * standing consent stands and any away is on, a grant for the consent's projects that still take
 * one (projectRefusal) is live until that away ends; with none left, the consent's grant ends. A grant the user made directly is left alone
 * while it lasts. When the away's end moves, the consent's grant is replaced with the new end.
 * Ending is endAway's (every away end goes through it). Idempotent: the daemon's attention tick
 * runs it, and the away verbs at once. Returns the grant it started, or null. Call inside a transaction.
 */
export function followConsent(db: Db, config: FlowrynConfig, now: number, source: EventSource = "daemon"): AutonomyRow | null {
  const consent = getConsent(db);
  const away = consent ? getAway(db, now) : null;
  if (!consent || !away) return null;
  const live = liveAutonomy(db, now);
  if (live && !live.from_consent) return null;
  const { accepted } = splitProjects(db, config, consent.projects);
  if (accepted.length === 0) {
    endConsentAutonomy(db, "superseded", now);
    return null;
  }
  const terms = canonicalTerms(accepted, Math.min(away.until, now + AUTONOMY_MAX_MS));
  if (terms.until <= now || live?.terms_hash === termsHash(terms)) return null;
  return startAutonomy(db, { terms, channel: consent.channel, actor: consent.actor, grantId: consent.grant, words: consent.words, now, fromConsent: true, source });
}

const END_SOURCE: Record<AwayEndReason, "cli" | "daemon" | "hook"> = { back: "cli", expired: "daemon", returned: "hook", schedule: "daemon" };

/**
 * End away and unattended mode the way `flowryn back` does: `back` (the verb, which prints the
 * brief at once) or `schedule` (the work-hours start, whose brief rides your next message).
 * `ended` is null when no away was on. Call inside a transaction.
 */
export function endAwayAsBack(db: Db, reason: "back" | "schedule", now: number): { ended: AwayEnded | null; autonomy: AutonomyRow | null } {
  expireAway(db, now);
  const autonomy = endAutonomy(db, now, reason);
  const ended = getAway(db, now) ? endAway(db, reason, now) : null;
  return { ended, autonomy };
}

/**
 * Start away by itself once you have been inactive `afterMs` (`[away]
 * auto_after_min`; 0 never): the lease holder's `user_inactive_since`, set by
 * Claude's idle_prompt or the Pi extension, is at least that old and no away
 * is on. It starts when you went inactive, so the brief covers the whole
 * absence. It runs until your next own message (endAutoAway), `flowryn back`
 * or AWAY_MAX_MS. After `back` it stays off for the rest of that inactive
 * spell. Null when it did not start. Call inside a transaction.
 */
export function autoAway(db: Db, input: { afterMs: number; now: number }): AwayPosture | null {
  const inactiveSince = holderInactiveSince(db);
  if (input.afterMs <= 0 || inactiveSince === null || input.now - inactiveSince < input.afterMs) return null;
  if (getAway(db, input.now)) return null;
  const last = lastAway(db);
  if (last?.reason === "back" && last.ended_at >= inactiveSince) return null;
  return startAway(db, { until: input.now + AWAY_MAX_MS, words: null, by: AUTO_AWAY_BY, now: input.now, since: inactiveSince, source: "daemon" }).posture;
}

/**
 * When you went inactive in the lease holders' sessions (one per scope); null with no open holder
 * (nobody could be woken) or while you are active in any of them. Inactive in all: since the latest.
 */
export function holderInactiveSince(db: Db): number | null {
  const sessions = allLeases(db)
    .map((l) => (l.session_id ? getSession(db, l.session_id) : null))
    .filter((s): s is NonNullable<typeof s> => s !== null && s.ended_at === null);
  if (sessions.length === 0 || sessions.some((s) => s.user_inactive_since === null)) return null;
  return Math.max(...sessions.map((s) => s.user_inactive_since!));
}

/** Your own message (or Pi's report that you are active) ends an automatic away; its brief rides your next message. A manual one stays. Call inside a transaction. */
export function endAutoAway(db: Db, now: number): AwayEnded | null {
  return getAway(db, now)?.by === AUTO_AWAY_BY ? endAway(db, "returned", now) : null;
}

/** End away if its expiry has passed (the daemon's pass, and any away verb). The schedule's own away runs to the work start, so it ends as `schedule`. Call inside a transaction. */
export function expireAway(db: Db, now: number): AwayEnded | null {
  const away = storedAway(db);
  return away && away.until <= now ? endAway(db, away.by === SCHEDULE_AWAY_BY ? "schedule" : "expired", now) : null;
}

const SCHEDULE_KEY = "away_schedule";

/**
 * Work hours (`[away] work_hours`/`work_days`, docs/notes/2026-12-07-work-hours-the-mv.md), on
 * the daemon's attention tick. At a work start, once (the meta key holds the last boundary
 * seen, so the first pass after a missed one applies it, even in the off hours after it): an
 * away begun before it ends as `flowryn back` ends one (endAwayAsBack), unattended mode too
 * (unless a person set it to end after that work start: it holds to its own end),
 * its brief left for your next message. Outside work hours: unless you ran `back`
 * since the last boundary, or an away that is not automatic is on, away runs to the next work
 * start, by the schedule. So your own away or back holds until the next boundary. A schedule
 * turned on mid-window acts from its next boundary; null clears the key. It never starts
 * unattended mode itself: only the user's standing consent does (followConsent). Call inside a transaction.
 */
export function scheduleAway(db: Db, input: { work: WorkHours | null; now: number }): "started" | "ended" | null {
  const seen = getMeta(db, SCHEDULE_KEY);
  if (input.work === null) {
    if (seen) setMeta(db, SCHEDULE_KEY, "");
    return null;
  }
  const window = workWindow(input.work, input.now);
  if (seen !== String(window.since)) setMeta(db, SCHEDULE_KEY, String(window.since));
  const workStart = window.working ? window.since : workWindow(input.work, window.since - 1).since;
  const endedAtStart = seen && Number(seen) < workStart ? endAtWorkStart(db, workStart, input.now) : false;
  const quiet = endedAtStart ? "ended" : null;
  if (window.working) return quiet;
  const last = lastAway(db);
  if (last?.reason === "back" && last.ended_at >= window.since) return quiet;
  const away = getAway(db, input.now);
  if (away && away.by !== AUTO_AWAY_BY) return quiet;
  startAway(db, { until: window.next, words: null, by: SCHEDULE_AWAY_BY, now: input.now, source: "daemon" });
  return "started";
}

/**
 * A work start: an away begun before it ends as `back` ends one, and unattended mode with it. True when anything was on.
 * One set by a person (not the schedule's, not automatic) to end after the work start holds to its own end, unattended mode with it.
 */
function endAtWorkStart(db: Db, workStart: number, now: number): boolean {
  const away = storedAway(db);
  if (away && away.since >= workStart) return false;
  if (away && personSet(away) && away.until > workStart) return false;
  const { ended, autonomy } = endAwayAsBack(db, "schedule", now);
  return Boolean(ended || autonomy || away);
}

/** The schedule and its next switch, for the away and back replies and `fleet`; null with no schedule. */
export function scheduleStatus(work: WorkHours | null, now: number): { work_hours: string; next: string } | null {
  if (work === null) return null;
  const window = workWindow(work, now);
  return { work_hours: work.label, next: `${window.working ? "away" : "back"} at ${clockLabel(window.next, now)}` };
}

/** The expired away whose brief waits for your next message, taken once. Call inside a transaction. */
export function takePendingBrief(db: Db, now: number): AwayEnded | null {
  const last = lastAway(db);
  if (!last?.brief_pending) return null;
  setMeta(db, LAST_KEY, JSON.stringify({ ...last, brief_pending: false }));
  appendEvent(db, { source: "hook", kind: "away.brief_shown", payload: { since: last.since, ended_at: last.ended_at }, ts: now });
  return last;
}

/**
 * Parse `--until`: `HH:MM` (the next time the clock reads it), `+7d`, `+8h`,
 * `+90m`, `2h30m` or `1d12h` (from now), or a local date and time
 * (`2026-10-06 08:00`, `2026-10-06T08:00`). Null when it is none of these.
 */
export function parseUntil(text: string, now: number): number | null {
  const value = text.trim().toLowerCase();
  const clock = /^(\d{1,2}):(\d{2})$/.exec(value);
  if (clock) {
    const [h, m] = [Number(clock[1]), Number(clock[2])];
    if (h > 23 || m > 59) return null;
    const d = new Date(now);
    const at = new Date(d.getFullYear(), d.getMonth(), d.getDate(), h, m).getTime();
    return at > now ? at : new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1, h, m).getTime();
  }
  const span = /^\+?(?:(\d{1,2})d)?(?:(\d{1,3})h)?(?:(\d{1,4})m)?$/.exec(value);
  if (span && (span[1] !== undefined || span[2] !== undefined || span[3] !== undefined)) return now + ((Number(span[1] ?? 0) * 24 + Number(span[2] ?? 0)) * 60 + Number(span[3] ?? 0)) * 60_000;
  const stamp = /^(\d{4})-(\d{2})-(\d{2})[t ](\d{2}):(\d{2})$/.exec(value);
  if (stamp) {
    const [y, mo, d, h, mi] = stamp.slice(1).map(Number) as [number, number, number, number, number];
    const at = new Date(y, mo - 1, d, h, mi);
    if (at.getFullYear() !== y || at.getMonth() !== mo - 1 || at.getDate() !== d || at.getHours() !== h || at.getMinutes() !== mi) return null;
    return at.getTime();
  }
  return null;
}

/** "22:41", or "Oct 6 08:00" when it is not on `now`'s day. */
export function clockLabel(ts: number, now: number): string {
  const d = new Date(ts);
  const hm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  const n = new Date(now);
  const sameDay = d.getFullYear() === n.getFullYear() && d.getMonth() === n.getMonth() && d.getDate() === n.getDate();
  return sameDay ? hm : `${d.toLocaleDateString("en-US", { month: "short", day: "numeric" })} ${hm}`;
}

/** The one line the briefing and `fleet` carry while you are away. */
export function awayLine(away: AwayPosture, now: number): string {
  if (away.by === AUTO_AWAY_BY)
    return `Away (automatic: no input from the user since ${clockLabel(away.since, now)}); the user's next message ends it. Items that need the user wake the leader; flowryn back ends it.`;
  if (away.by === SCHEDULE_AWAY_BY) return `Away (outside work hours) until ${clockLabel(away.until, now)}. Items that need the user wake the leader; flowryn back ends it.`;
  const words = away.words ? `: "${sanitizeLine(away.words, 120)}"` : "";
  return `Away since ${clockLabel(away.since, now)} until ${clockLabel(away.until, now)}${words}. Items that need the user wake the leader; flowryn back ends it.`;
}

const SUGGESTED_KEY = "away_suggested";

/**
 * The idle_prompt signal may suggest away, never set it: your first message
 * after `suggestAfterMs` inactive, while not away, when an action item opened
 * in that time and still waits, gets one line, at most once a day. Call inside a transaction (it records the day).
 */
export function awaySuggestion(db: Db, input: { inactiveSince: number | null; now: number; suggestAfterMs: number; today: string }): string | null {
  if (input.inactiveSince === null || input.now - input.inactiveSince < input.suggestAfterMs) return null;
  if (getAway(db, input.now) || getMeta(db, SUGGESTED_KEY) === input.today) return null;
  const waited = db
    .query(`SELECT COUNT(*) AS n FROM items i WHERE i.class = 'actionable' AND i.state IN ('open','presented') AND ${awayWakeSql("?1")}`)
    .get(input.inactiveSince) as { n: number };
  if (waited.n === 0) return null;
  setMeta(db, SUGGESTED_KEY, input.today);
  appendEvent(db, { source: "hook", kind: "away.suggested", payload: { waited: waited.n, inactive_since: input.inactiveSince }, ts: input.now });
  const minutes = Math.round((input.now - input.inactiveSince) / 60_000);
  const span = minutes >= 60 ? `${Math.floor(minutes / 60)}h ${minutes % 60}m` : `${minutes}m`;
  return `Flowryn: the user was inactive ${span} while ${waited.n} item${waited.n === 1 ? "" : "s"} waited for them; \`flowryn away\` would bring them a brief of the absence on return, and while they are gone, even chatting through remote control, items wake the leader without waiting on the composer (a fact; suggest it, never set it).`;
}
