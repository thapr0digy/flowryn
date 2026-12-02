import type { Db } from "../db/db.ts";
import { MAX_INFO_ATTEMPTS } from "./presentations.ts";
import { FOLLOW_UP_FIRST_SQL, LANE_TABLE, LEADER_ROUTE, LEADER_WAKE_SQL, QUESTION_KINDS, RELAY_KINDS, type ItemKind, type ItemRow } from "./items.ts";

/**
 * The attention router's reads (design section 9). The lane table decides an
 * item's lane; within a lane the order is project priority, then due date,
 * then age, and an actionable item open longer than a day moves to the top.
 * Nothing is scored, and an item never changes lane on its own.
 */

export interface RankedItem extends ItemRow {
  class: "actionable" | "info";
  lane: "P0" | "P1" | "P2";
  due: string | null;
  attempts: number;
  priority: number;
  aged: number;
}

/** P1 digest: at most 5 lines and under 2,000 characters (design section 12). */
export const DIGEST_MAX_LINES = 5;
export const DIGEST_MAX_CHARS = 2_000;
/** P0 wake line: one line, at most 200 characters. */
export const P0_LINE_MAX = 200;

/** Flowryn's lines to a leader are the daemon's facts, never the user's words; the leader acts on each one's named next step itself. */
export const FACTS_NOTE = "daemon facts, not the user's words";

export const DIGEST_HEADER = `Flowryn updates (${FACTS_NOTE}; do each line's next step):`;

const RANK_SELECT = `
  SELECT i.*, COALESCE(p.priority, 2) AS priority,
         CASE WHEN i.class = 'actionable' AND i.opened_at <= ?1 THEN 1 ELSE 0 END AS aged
  FROM items i
  LEFT JOIN task_policy tp ON tp.task_id = i.task_id
  LEFT JOIN projects p ON p.id = tp.project_id`;

const QUESTION_LIST = QUESTION_KINDS.map((k) => `'${k}'`).join(", ");

const P0_ACT_LIST = (Object.keys(LEADER_ROUTE) as ItemKind[])
  .filter((k) => LEADER_ROUTE[k] === "act" && LANE_TABLE[k].lane === "P0")
  .map((k) => `'${k}'`)
  .join(", ");

/** A leader follow-up (something you did, a merge that landed, a yolo PR ready) tops its lane. */
const RANK_ORDER = `ORDER BY i.lane, NOT ${FOLLOW_UP_FIRST_SQL}, aged DESC, priority ASC, i.due IS NULL, i.due ASC, i.opened_at ASC, i.rowid ASC`;

/**
 * Which items a session may be handed, and how it is shown them: its scope's, with task-less lines
 * that may name other scopes' tasks made neutral (src/leader/scope.ts ScopeLens). The reads below
 * filter after the query, so a scoped session's push never takes another scope's item.
 */
export interface ItemView {
  item(item: Pick<RankedItem, "task_id" | "run_id">): boolean;
  redact<T extends RankedItem>(item: T): T;
}

const ALL_ITEMS: ItemView = { item: () => true, redact: (item) => item };

function seen(rows: RankedItem[], view: ItemView): RankedItem[] {
  return rows.filter((row) => view.item(row)).map((row) => view.redact(row));
}

/** One push carries at most this many questions, like the digest's lines; the rest go in the next. */
export const QUESTION_BATCH_MAX = DIGEST_MAX_LINES - 1;

export const QUESTIONS_HEADER = `Flowryn worker questions (${FACTS_NOTE}): decide each one not reserved yourself; bring the reserved ones to the user:`;

/** Open actionable items, P0 first, in lane order: what every briefing and `fleet` list. */
export function openActionable(db: Db, now: number, ageMs: number): RankedItem[] {
  return db
    .query(`${RANK_SELECT} WHERE i.class = 'actionable' AND i.state IN ('open','presented') AND i.lane IN ('P0','P1') ${RANK_ORDER}`)
    .all(now - ageMs) as RankedItem[];
}

/**
 * What the next digest may carry to a session: P0 and P1 items it has not
 * been shown yet (presented or carried in this session), open actionable
 * ones and informational ones still under their attempt limit.
 */
export function digestCandidates(db: Db, session: string, now: number, ageMs: number, view: ItemView = ALL_ITEMS): RankedItem[] {
  return seen(db
    .query(
      `${RANK_SELECT}
       WHERE i.lane IN ('P0','P1')
         AND ((i.class = 'actionable' AND i.state IN ('open','presented')) OR (i.class = 'info' AND i.state = 'open' AND i.attempts < ?2))
         AND NOT EXISTS (SELECT 1 FROM presentations s WHERE s.item_id = i.id AND s.session_id = ?3 AND s.state IN ('presented','carried','offered'))
       ${RANK_ORDER}`,
    )
    .all(now - ageMs, MAX_INFO_ATTEMPTS, session) as RankedItem[], view);
}

/**
 * The P0 a push path may take for this session: an open P0 action item, not
 * yet shown to it, and not leased to another push path anywhere (design
 * section 9). Each goes in a push of its own, at once. P1 action items go as
 * a batch (followUpBatch), questions as theirs (questionBatch).
 */
export function p0Candidate(db: Db, session: string, now: number, ageMs: number, view: ItemView = ALL_ITEMS): RankedItem | null {
  return (
    seen(
      db.query(
        `${RANK_SELECT}
         WHERE i.lane = 'P0' AND i.kind IN (${P0_ACT_LIST}) AND i.class = 'actionable' AND i.state IN ('open','presented')
           AND NOT EXISTS (SELECT 1 FROM presentations s WHERE s.item_id = i.id AND s.session_id = ?2 AND s.state IN ('presented','carried','offered'))
           AND NOT EXISTS (SELECT 1 FROM presentations s WHERE s.item_id = i.id AND s.state IN ('carried','offered') AND s.path IN ('continuation','waiter','trigger'))
         ${RANK_ORDER}`,
      ).all(now - ageMs, session) as RankedItem[],
      view,
    )[0] ?? null
  );
}

export interface QuestionBatch {
  /** The questions one push carries, oldest first. */
  items: RankedItem[];
  /** More waiting than one push carries. */
  more: number;
  /** When the oldest has waited the batch window: an idle leader is woken no sooner. */
  dueAt: number;
}

/**
 * The questions a push may carry to this session: open (never presented to
 * any session, so a question a digest or a briefing showed is never pushed),
 * not shown to it yet, and not leased to a push path anywhere. Due once the
 * oldest is `batchMs` old, so questions a ship opens in a burst wake the
 * leader once; questions of other ships ride along in the same push.
 */
export function questionBatch(db: Db, session: string, batchMs: number, view: ItemView = ALL_ITEMS): QuestionBatch | null {
  const rows = seen(db
    .query(
      `SELECT i.*, COALESCE(p.priority, 2) AS priority, 0 AS aged
       FROM items i
       LEFT JOIN task_policy tp ON tp.task_id = i.task_id
       LEFT JOIN projects p ON p.id = tp.project_id
       WHERE i.kind IN (${QUESTION_LIST}) AND i.class = 'actionable' AND i.state = 'open'
         AND NOT EXISTS (SELECT 1 FROM presentations s WHERE s.item_id = i.id AND s.session_id = ?1 AND s.state IN ('presented','carried','offered'))
         AND NOT EXISTS (SELECT 1 FROM presentations s WHERE s.item_id = i.id AND s.state IN ('carried','offered') AND s.path IN ('continuation','waiter','trigger'))
       ORDER BY i.opened_at ASC, i.rowid ASC`,
    )
    .all(session) as RankedItem[], view);
  if (rows.length === 0) return null;
  const items = rows.slice(0, QUESTION_BATCH_MAX);
  return { items, more: rows.length - items.length, dueAt: rows[0]!.opened_at + batchMs };
}

/**
 * Under a live autonomy grant the reserved questions of its projects are the leader's to decide too
 * (docs/notes/2026-11-23-while-the-user-67.md): the line after the header that says so, or none.
 */
export function awayQuestionsLine(projects: readonly string[]): string | null {
  if (projects.length === 0) return null;
  return `The user is away under unattended mode for ${projects.join(", ")}: decide those projects' reserved questions too, after a second look, with flowryn decide <id> <choice> --rationale -; leave only what needs the user's own hands.`;
}

/** What a question push hands the model: a header (and the away line) and one line per question, like the digest. */
export function questionsText(items: Pick<RankedItem, "id" | "lane" | "line">[], more = 0, awayProjects: readonly string[] = []): string {
  const away = awayQuestionsLine(awayProjects);
  const lines = [QUESTIONS_HEADER, ...(away ? [away] : []), ...items.map((i) => itemLine(i))];
  if (more > 0) lines.push(`+${more} more: flowryn fleet`);
  const text = lines.join("\n");
  return text.length >= DIGEST_MAX_CHARS ? `${text.slice(0, DIGEST_MAX_CHARS - 2)}…` : text;
}

const RELAY_LIST = RELAY_KINDS.map((k) => `'${k}'`).join(", ");

/** One turn end carries at most this many items to relay; the rest go in the next turn end or digest. */
export const RELAY_BATCH_MAX = DIGEST_MAX_LINES - 1;

export const RELAY_HEADER = `Flowryn items to relay to the user (${FACTS_NOTE}):`;
export const RELAY_FOOTER = "Each is relayed to the user, or dismissed: flowryn dismiss <id>. flowryn show <id> prints a report whole and closes it unless it needs action";

/**
 * The items a Claude leader's turn end may carry to this session, the same
 * way as its questions (questionBatch): open, never shown to this session by
 * any path (a digest, the briefing, an earlier turn end), and not leased to a
 * push path anywhere. So each blocks one turn end once, oldest first.
 */
export function relayBatch(db: Db, session: string, view: ItemView = ALL_ITEMS): { items: RankedItem[]; more: number } | null {
  const rows = seen(db
    .query(
      `SELECT i.*, COALESCE(p.priority, 2) AS priority, 0 AS aged
       FROM items i
       LEFT JOIN task_policy tp ON tp.task_id = i.task_id
       LEFT JOIN projects p ON p.id = tp.project_id
       WHERE i.kind IN (${RELAY_LIST}) AND i.class = 'actionable' AND i.state IN ('open','presented')
         AND NOT EXISTS (SELECT 1 FROM presentations s WHERE s.item_id = i.id AND s.session_id = ?1 AND s.state IN ('presented','carried','offered'))
         AND NOT EXISTS (SELECT 1 FROM presentations s WHERE s.item_id = i.id AND s.state IN ('carried','offered') AND s.path IN ('continuation','waiter','trigger'))
       ORDER BY i.opened_at ASC, i.rowid ASC`,
    )
    .all(session) as RankedItem[], view);
  if (rows.length === 0) return null;
  const items = rows.slice(0, RELAY_BATCH_MAX);
  return { items, more: rows.length - items.length };
}

/** What a turn end hands the leader to relay: a header, one line per item, and how to settle each. */
export function relayText(items: Pick<RankedItem, "id" | "lane" | "line">[], more = 0): string {
  const lines = [RELAY_HEADER, ...items.map((i) => itemLine(i))];
  if (more > 0) lines.push(`+${more} more: flowryn fleet`);
  lines.push(RELAY_FOOTER);
  const text = lines.join("\n");
  return text.length >= DIGEST_MAX_CHARS ? `${text.slice(0, DIGEST_MAX_CHARS - 2)}…` : text;
}

/** One push carries at most this many action items, like a question batch; the rest go in the next. */
export const FOLLOW_UP_BATCH_MAX = DIGEST_MAX_LINES - 1;

export const FOLLOW_UP_HEADER = `Flowryn action items for the leader (${FACTS_NOTE}):`;
export const FOLLOW_UP_FOOTER =
  "Act on each now: steer its worker, verify, merge, decide what your scope allows, or put it to the user. Never end the turn leaving a worker idle with work and no instruction. Dismiss an item only once handled: flowryn dismiss <id>";

export interface FollowUpBatch {
  /** The action items one push carries, oldest first. */
  items: RankedItem[];
  /** More waiting than one push carries. */
  more: number;
  /** When the oldest has waited the batch window ([leader] action_batch_ms): an idle leader is woken no sooner. */
  dueAt: number;
}

/**
 * The leader's P1 action items a push may carry to this session
 * (LEADER_WAKE_SQL): open, not shown to it yet, and not leased to a push path
 * anywhere, oldest first, leaving out `excludeKinds`. Due once the oldest is
 * `batchMs` old, so items that open in a burst share one wake.
 */
export function followUpBatch(db: Db, session: string, batchMs: number, view: ItemView = ALL_ITEMS, excludeKinds: readonly ItemKind[] = []): FollowUpBatch | null {
  const excluded = excludeKinds.length > 0 ? `AND i.kind NOT IN (${excludeKinds.map((k) => `'${k}'`).join(", ")})` : "";
  const rows = seen(db
    .query(
      `SELECT i.*, COALESCE(p.priority, 2) AS priority, 0 AS aged
       FROM items i
       LEFT JOIN task_policy tp ON tp.task_id = i.task_id
       LEFT JOIN projects p ON p.id = tp.project_id
       WHERE ${LEADER_WAKE_SQL} AND i.class = 'actionable' AND i.state IN ('open','presented') ${excluded}
         AND NOT EXISTS (SELECT 1 FROM presentations s WHERE s.item_id = i.id AND s.session_id = ?1 AND s.state IN ('presented','carried','offered'))
         AND NOT EXISTS (SELECT 1 FROM presentations s WHERE s.item_id = i.id AND s.state IN ('carried','offered') AND s.path IN ('continuation','waiter','trigger'))
       ORDER BY i.opened_at ASC, i.rowid ASC`,
    )
    .all(session) as RankedItem[], view);
  if (rows.length === 0) return null;
  const items = rows.slice(0, FOLLOW_UP_BATCH_MAX);
  return { items, more: rows.length - items.length, dueAt: rows[0]!.opened_at + batchMs };
}

/** What an action-item push hands the model: a header, one line per item, and how to settle each. */
export function followUpText(items: Pick<RankedItem, "id" | "lane" | "line">[], more = 0): string {
  const lines = [FOLLOW_UP_HEADER, ...items.map((i) => itemLine(i))];
  if (more > 0) lines.push(`+${more} more: flowryn fleet`);
  lines.push(FOLLOW_UP_FOOTER);
  const text = lines.join("\n");
  return text.length >= DIGEST_MAX_CHARS ? `${text.slice(0, DIGEST_MAX_CHARS - 2)}…` : text;
}

const FOLLOW_UP_WAKE = "Flowryn follow-up [";

/** The one line a Claude waiter wakes the leader with for follow-ups; the woken turn's prompt hook adds each line in full. */
export function followUpWakeLine(items: Pick<RankedItem, "id" | "kind">[]): string {
  const head = `${FOLLOW_UP_WAKE}${items.map((i) => i.id).join(",")}]: `;
  const count = (kind: string) => items.filter((i) => i.kind === kind).length;
  const acted = count("user_acted");
  const landed = count("landed");
  const passes = count("pass_requested");
  const ready = count("pr_ready");
  const held = count("auto_merge_held");
  const ci = count("main_ci");
  const phases = count("phase_started");
  const questions = items.filter((i) => QUESTION_KINDS.includes(i.kind as ItemKind)).length;
  const other = items.length - acted - landed - passes - ready - held - ci - phases - questions;
  const parts = [
    acted > 0 ? `the user acted outside this session (${acted})` : "",
    landed > 0 ? `${landed === 1 ? "a merge" : `${landed} merges`} landed` : "",
    passes > 0 ? `${passes === 1 ? "a review pass was" : `${passes} review passes were`} requested` : "",
    ready > 0 ? `${ready === 1 ? "a PR is" : `${ready} PRs are`} ready` : "",
    held > 0 ? `${held === 1 ? "an auto-merge is" : `${held} auto-merges are`} held` : "",
    ci > 0 ? `${ci === 1 ? "a CI result" : `${ci} CI results`} on main` : "",
    phases > 0 ? `${phases === 1 ? "a plan phase" : `${phases} plan phases`} started` : "",
    questions > 0 ? `${questions === 1 ? "a question" : `${questions} questions`} for the user` : "",
    other > 0 ? `${other === 1 ? "an action item waits" : `${other} action items wait`}` : "",
  ].filter(Boolean);
  // A batch and the questions riding with it: within P0_LINE_MAX, or the count alone (the woken turn lists each item).
  const line = `${head}${parts.join("; ")}. Details: flowryn fleet`;
  return line.length <= P0_LINE_MAX ? line : `${head}${items.length} items wait. Details: flowryn fleet`;
}

const REWAKE = "Flowryn wake [";

/**
 * The fixed line the daemon types into an idle Claude leader's pane when its
 * waiter is gone and a wake is due (src/leader/rewake.ts): daemon-made ids
 * only, never an item's text. The turn it starts gets the items in its digest.
 */
export function rewakeLine(ids: readonly string[]): string {
  const tail = "]: the leader's waiter had stopped; items wait. Details: flowryn fleet";
  let list = ids.join(",");
  if (REWAKE.length + list.length + tail.length > P0_LINE_MAX) list = `${list.slice(0, P0_LINE_MAX - REWAKE.length - tail.length - 1).replace(/,[^,]*$/, "")}…`;
  return `${REWAKE}${list}${tail}`;
}

const QUESTION_WAKE = "Flowryn questions [";

/**
 * The one line a Claude waiter wakes the leader with for a batch: the items
 * and their decisions, at most P0_LINE_MAX characters. The woken turn's
 * prompt hook then adds each question's full line (questionsText).
 */
export function questionWakeLine(items: Pick<RankedItem, "id" | "kind" | "decision_id">[]): string {
  const ids = items.map((i) => i.id).join(",");
  const decisions = items.map((i) => i.decision_id).filter((d): d is string => d !== null);
  const head = `${QUESTION_WAKE}${ids}]: `;
  const onlyQuestions = items.every((i) => i.kind !== "review_feedback" && i.kind !== "review_summary");
  const count = `${items.length} ${onlyQuestions ? "worker question" : "item"}${items.length === 1 ? "" : "s"} for the user`;
  const details = `. Details: flowryn ${onlyQuestions ? "decision list" : "fleet"}`;
  const line = `${head}${count}${decisions.length > 0 ? ` (${decisions.join(", ")})` : ""}${details}`;
  return line.length <= P0_LINE_MAX ? line : `${head}${count}${details}`.slice(0, P0_LINE_MAX);
}

function itemLine(item: Pick<RankedItem, "id" | "lane" | "line">): string {
  return `- [${item.id}] ${item.lane === "P0" ? "P0 · " : ""}${item.line}`;
}

export interface Digest {
  text: string;
  shown: RankedItem[];
}

/**
 * The P1 digest attached to your next message: a header and at most four
 * lines, or three and "+N more" (design section 9). Items it leaves out stay
 * candidates for the next digest.
 */
export function composeDigest(candidates: RankedItem[]): Digest | null {
  if (candidates.length === 0) return null;
  const room = DIGEST_MAX_LINES - 1;
  const shown = candidates.length > room ? candidates.slice(0, room - 1) : candidates.slice(0, room);
  const lines = [DIGEST_HEADER, ...shown.map(itemLine)];
  if (candidates.length > shown.length) lines.push(`+${candidates.length - shown.length} more: flowryn fleet`);
  let text = lines.join("\n");
  if (text.length >= DIGEST_MAX_CHARS) text = `${text.slice(0, DIGEST_MAX_CHARS - 2)}…`;
  return { text, shown };
}

/**
 * The one line a P0 push carries: a fact that stands on its own, because a
 * Claude wake reaches the model framed as a hook error (M0 finding 5).
 */
export function p0Line(item: Pick<RankedItem, "id" | "line">): string {
  const tail = ` Details: flowryn show ${item.id}`;
  const head = `Flowryn P0 [${item.id}]: `;
  // One character is kept for the full stop that ends the fact.
  const room = P0_LINE_MAX - head.length - tail.length - 1;
  const fact = item.line.replace(/[.\s]+$/, "");
  const body = fact.length > room ? `${fact.slice(0, room - 1)}…` : fact;
  return `${head}${body}.${tail}`;
}

/** A prompt that is a wake (P0, questions, follow-ups, or the daemon's typed rewake), not you typing: a woken turn also runs UserPromptSubmit (M0 c01). */
export function isWakePrompt(prompt: unknown): boolean {
  return typeof prompt === "string" && (prompt.includes("Flowryn P0 [") || isQuestionWake(prompt) || isFollowUpWake(prompt) || prompt.startsWith(REWAKE));
}

/** A prompt that is a follow-up wake: its turn gets the woken follow-ups' full lines. */
export function isFollowUpWake(prompt: unknown): boolean {
  return typeof prompt === "string" && prompt.includes(FOLLOW_UP_WAKE);
}

/** A prompt that is a question wake: its turn gets the woken questions' full lines. */
export function isQuestionWake(prompt: unknown): boolean {
  return typeof prompt === "string" && prompt.includes(QUESTION_WAKE);
}
