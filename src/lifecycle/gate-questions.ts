import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { extname } from "node:path";
import { isAtOrUnder } from "../runtime/paths.ts";
import { FlowrynError } from "../api/errors.ts";
import { findOpenRunItem, openItem, resolveDecisionItems } from "../attention/items.ts";
import type { Db } from "../db/db.ts";
import { appendEvent, type EventSource } from "../db/events.ts";
import { OTHER_ANSWER, type GateQuestions } from "../lavish/questions.ts";
import { MOUNT_SNIPPET, pageMountsWidget, type WidgetState } from "../lavish/widget.ts";
import { sanitizeBlock, sanitizeLine } from "../util/sanitize.ts";
import { nextRunDecisionId, optionCostsOf, type DecisionRow } from "./decisions.ts";
import { conversationPath } from "./review-chat.ts";
import { taskTitle, type RunRow } from "./runs.ts";

/**
 * A review gate's questions (design: "A design's open questions become
 * Flowryn decisions"). `stage done --questions-file` opens one run-scoped
 * decision per question, bound to the gate, in the transaction that opens the
 * gate. The leader decides them, unless the review is the user's own
 * (a visual change, `design_gate = "user"`, a plan, a sensitive task): those are
 * reserved, and the leader relays them when the user cannot open the page. The page asks them too, through
 * the widget Flowryn writes beside it, and the daemon's lavish-axi poll
 * records the answers (src/lavish/poller.ts). The first answer counts, from
 * either side. Answers are held while the gate is open and reach the worker
 * with the verdict; a gate passes only once every question is answered, and
 * changes close the ones still open.
 */

export const GATE_QUESTION_RESERVED = "a review question for the user";
const MAX_PAGE_BYTES = 5 * 1024 * 1024;
/** What the gate keeps of the user's "anything else" box, all Sends together. */
const MAX_GATE_COMMENT = 4_000;
/** What the verdict steer quotes of it, so the steer keeps its pointers and the next stage's instructions. */
const MAX_QUOTED_COMMENT = 2_000;

export interface GateRef {
  id: string;
  stage: string;
  review_url: string | null;
}

/**
 * Check a gate's review page: a regular .html file (no symlink) under the
 * run's report directory, mounting the widget when the gate carries
 * questions. Returns its real path, which the daemon polls and beside which
 * it writes the widget.
 */
export function checkReviewPage(page: string, reportDir: string, opts: { widget: boolean } = { widget: true }): string {
  let real: string;
  let root: string;
  try {
    if (lstatSync(page).isSymbolicLink()) throw new FlowrynError("bad_args", `--page ${page} is a symlink; name the page itself`);
    real = realpathSync(page);
    root = realpathSync(reportDir);
  } catch (error) {
    if (error instanceof FlowrynError) throw error;
    throw new FlowrynError("bad_args", `cannot read --page ${page}: ${(error as NodeJS.ErrnoException).code ?? (error as Error).message}`);
  }
  if (!isAtOrUnder(real, root)) throw new FlowrynError("bad_args", `--page ${page} is outside $FLOWRYN_REPORT_DIR`, `write it under ${reportDir}`);
  if (extname(real).toLowerCase() !== ".html") throw new FlowrynError("bad_args", "--page must be the review page's .html file");
  const st = statSync(real);
  if (!st.isFile() || st.size > MAX_PAGE_BYTES) throw new FlowrynError("bad_args", `--page ${page} is not a regular file of at most 5 MB`);
  if (opts.widget && !pageMountsWidget(readFileSync(real, "utf8"))) throw new FlowrynError("bad_args", "the review page does not mount Flowryn's widget (its Approve button, and any questions)", `add ${MOUNT_SNIPPET}`);
  return real;
}

/** Open a gate's questions as decisions, reserved when the review is the user's own. Call inside the transaction that opens the gate. */
export function openGateQuestions(db: Db, run: RunRow, gate: GateRef, page: string, parsed: GateQuestions, usersReview: boolean, now: number): string[] {
  db.query("UPDATE gates SET page_path = ?2, decided = ?3 WHERE id = ?1").run(gate.id, page, JSON.stringify(parsed.decided));
  const title = taskTitle(db, run.task_id);
  const ids: string[] = [];
  for (const q of parsed.questions) {
    const id = nextRunDecisionId(db);
    db.query(
      `INSERT INTO decisions (id, task_id, run_id, question, options, blocking, state, origin, key, recommendation, reserved_reason, created_at, kind, gate_id, note, blocks, consequences, downside)
       VALUES (?1, ?2, ?3, ?4, ?5, 0, 'open', ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16)`,
    ).run(id, run.task_id, run.id, q.question, JSON.stringify(q.options), `gate:${gate.id}`, q.key, q.recommend.join(", "), usersReview ? GATE_QUESTION_RESERVED : null, now, q.kind, gate.id, q.why, q.blocks, JSON.stringify(q.consequences), q.downside);
    const event = appendEvent(db, { source: "cli", kind: "decision.opened", runId: run.id, taskId: run.task_id, payload: { decision: id, gate: gate.id, key: q.key, kind: q.kind, options: q.options, blocks: q.blocks }, ts: now });
    const choices = q.kind === "text" ? "free answer" : q.options.join(" | ");
    const item = openItem(db, {
      kind: "worker_question",
      eventSeq: event.seq,
      taskId: run.task_id,
      runId: run.id,
      line: `Review question ${id} on ${title} (${gate.stage} gate ${gate.id}): "${sanitizeLine(q.question, 120)}" [${choices}] recommends ${q.recommend.join(", ")}; ${usersReview ? `answer on the review page or relay: flowryn decide ${id} <choice> --by captain` : `decide it: flowryn decide ${id} <choice> --rationale -`}`,
      now,
    });
    db.query("UPDATE items SET decision_id = ?2 WHERE id = ?1").run(item, id);
    ids.push(id);
  }
  return ids;
}

export function gateQuestions(db: Db, gateId: string): DecisionRow[] {
  return db.query("SELECT * FROM decisions WHERE gate_id = ?1 ORDER BY created_at, CAST(substr(id, 2) AS INTEGER)").all(gateId) as DecisionRow[];
}

function openIds(db: Db, gateId: string): string[] {
  return gateQuestions(db, gateId)
    .filter((d) => d.state === "open")
    .map((d) => d.id);
}

/** A review gate passes only once its questions are answered (the user's answer to q3: refuse). */
export function requireGateAnswered(db: Db, gate: { id: string; stage: string }): void {
  const open = openIds(db, gate.id);
  if (open.length === 0) return;
  throw new FlowrynError(
    "questions_open",
    `the ${gate.stage} review still has ${open.length} open question${open.length === 1 ? "" : "s"} (${open.join(", ")}); the gate passes once each is answered`,
    `answer on the review page, or relay the user's words: flowryn decide ${open[0]} <choice> --by captain`,
  );
}

/** The gate's questions for an approval prompt: the answers it carries, or what still blocks it. */
export function gateQuestionsLine(db: Db, gateId: string): string | null {
  const all = gateQuestions(db, gateId);
  if (all.length === 0) return null;
  const open = all.filter((d) => d.state === "open").map((d) => d.id);
  if (open.length > 0) return `${open.length} question${open.length === 1 ? "" : "s"} still open (${open.join(", ")}); it will be refused`;
  return `answers ${all.map((d) => `${d.id} = ${sanitizeLine(d.answer ?? "-", 60)}`).join("; ")}`;
}

/**
 * The answers the verdict steer carries to the worker (held while the gate was
 * open), and the page's conversation: a pointer to its file once the review
 * had one (the worker saw each message as it came), else the user's comment.
 */
export function gateAnswersNote(db: Db, gateId: string): string | null {
  const all = gateQuestions(db, gateId);
  const notes = (db.query("SELECT notes_path FROM gates WHERE id = ?1").get(gateId) as { notes_path: string | null } | null)?.notes_path ?? null;
  const parts: string[] = [];
  const answered = all.filter((d) => d.state === "answered");
  if (answered.length > 0) {
    const list = answered.map((d) => {
      const own = (d.answer ?? "").split(", ").includes(OTHER_ANSWER) && d.kind !== "text";
      const whose = d.answered_by === "captain" ? "their" : "your leader's";
      return `${d.id} (${d.key ?? "-"}) = ${sanitizeLine(d.answer ?? "-", 1_000)}${d.rationale ? ` [${whose} ${own ? "words" : "note"}: ${sanitizeLine(d.rationale, 2_000)}]` : ""}`;
    });
    const by = answered.every((d) => d.answered_by === "captain") ? "The user's answers" : "The answers";
    parts.push(`${by} to your review questions: ${list.join("; ")}.`);
  }
  const dismissed = all.filter((d) => d.state === "dismissed").map((d) => d.id);
  if (dismissed.length > 0) parts.push(`Closed unanswered: ${dismissed.join(", ")}.`);
  const conversation = conversationPath(db, gateId);
  if (conversation) {
    parts.push(`The review page's conversation with you is in ${conversation}.`);
    if (notes) parts.push(`Everything the page sent, in full: read ${notes}.`);
    return parts.join(" ");
  }
  const comment = (db.query("SELECT comment FROM gates WHERE id = ?1").get(gateId) as { comment: string | null } | null)?.comment ?? null;
  if (comment && comment.length > MAX_QUOTED_COMMENT) {
    const rest = notes ? `the full text is in ${notes}` : "the rest was not kept";
    parts.push(`The user also wrote on the review page: """${comment.slice(0, MAX_QUOTED_COMMENT)}""" [cut; ${rest}]`);
  } else if (comment) parts.push(`The user also wrote on the review page: """${comment}"""`);
  if (notes) parts.push(`The user also left notes on the review page: read ${notes}.`);
  return parts.length > 0 ? parts.join(" ") : null;
}

/** What closes a gate's questions unanswered: the review sent back, the run cancelled or ended for good, or the scout promoted. */
export type GateQuestionsCloser = "gate changes" | "run cancelled" | "run ended" | "promoted";

const CLOSERS: Record<GateQuestionsCloser, { why: string; resolvedBy: string }> = {
  "gate changes": { why: "the review was sent back", resolvedBy: "gate.changes" },
  "run cancelled": { why: "the run was cancelled", resolvedBy: "run.cancelled" },
  "run ended": { why: "the run ended for good", resolvedBy: "run.ended" },
  promoted: { why: "the scout was promoted to a ship", resolvedBy: "run.promoted" },
};

/** The gate closed without them: the questions still open close unanswered. Call inside a transaction. */
export function dismissGateQuestions(db: Db, run: RunRow, gateId: string, now: number, by: GateQuestionsCloser, source: EventSource): string[] {
  const { why, resolvedBy } = CLOSERS[by];
  const open = openIds(db, gateId);
  for (const id of open) {
    db.query("UPDATE decisions SET state = 'dismissed', answered_at = ?2, answered_via = ?3 WHERE id = ?1").run(id, now, by);
    appendEvent(db, { source, kind: "decision.dismissed", runId: run.id, taskId: run.task_id, payload: { decision: id, gate: gateId, why }, ts: now });
    resolveDecisionItems(db, id, `${resolvedBy} ${gateId}`, now);
  }
  return open;
}

/**
 * The run was cancelled, or ended for good (cleaned up, or replaced by a new
 * run of its task): its open review questions close unanswered. A failed run
 * keeps them open until then, since a resume brings its gate back and the
 * gate still refuses a pass until the user answers. Call inside a transaction.
 */
export function dismissRunQuestions(db: Db, run: RunRow, now: number, by: "run cancelled" | "run ended", source: EventSource): string[] {
  const gates = db.query("SELECT DISTINCT gate_id FROM decisions WHERE run_id = ?1 AND gate_id IS NOT NULL AND state = 'open'").all(run.id) as { gate_id: string }[];
  return gates.flatMap((g) => dismissGateQuestions(db, run, g.gate_id, now, by, source));
}

/** A new run of the task replaces its earlier ones: their open review questions close unanswered. Call inside a transaction. */
export function dismissEarlierRunsQuestions(db: Db, taskId: string, newRunId: string, now: number, source: EventSource): string[] {
  const runs = db.query("SELECT DISTINCT r.* FROM runs r JOIN decisions d ON d.run_id = r.id WHERE r.task_id = ?1 AND r.id != ?2 AND d.gate_id IS NOT NULL AND d.state = 'open'").all(taskId, newRunId) as RunRow[];
  return runs.flatMap((run) => dismissRunQuestions(db, run, now, "run ended", source));
}

/** Record where the notes a poll took from the review page went. Call inside a transaction. */
export function recordGateNotes(db: Db, gateId: string, path: string, prompts: number, now: number): void {
  const gate = db.query("SELECT run_id FROM gates WHERE id = ?1").get(gateId) as { run_id: string } | null;
  if (!gate) return;
  db.query("UPDATE gates SET notes_path = ?2 WHERE id = ?1").run(gateId, path);
  appendEvent(db, { source: "daemon", kind: "gate.notes", runId: gate.run_id, payload: { gate: gateId, prompts, path }, ts: now });
}

interface OpenGateRow {
  id: string;
  run_id: string;
  stage: string;
  state: string;
  task_id: string;
  run_state: string;
}

function liveGate(db: Db, gateId: string): OpenGateRow | null {
  return db.query("SELECT g.id, g.run_id, g.stage, g.state, r.task_id, r.state AS run_state FROM gates g JOIN runs r ON r.id = g.run_id WHERE g.id = ?1").get(gateId) as OpenGateRow | null;
}

/**
 * Keep what the user wrote in the review page's "anything else" box, verbatim
 * (only control characters are cleaned), appended to the gate's comment for
 * the verdict steer. Only while the gate is open. Call inside a transaction.
 */
export function recordGateComment(db: Db, gateId: string, text: string, now: number): "recorded" | "late" | "stale" | "empty" {
  const gate = liveGate(db, gateId);
  if (!gate) return "stale";
  if (gate.state !== "open") return "late";
  const said = sanitizeBlock(text).trim();
  if (said.length === 0) return "empty";
  const before = (db.query("SELECT comment FROM gates WHERE id = ?1").get(gateId) as { comment: string | null }).comment;
  const joined = (before ? `${before}\n\n${said}` : said).slice(0, MAX_GATE_COMMENT);
  db.query("UPDATE gates SET comment = ?2 WHERE id = ?1").run(gateId, joined);
  appendEvent(db, { source: "daemon", kind: "gate.comment", runId: gate.run_id, taskId: gate.task_id, payload: { gate: gateId, text: said }, ts: now });
  return "recorded";
}

export type PassRequest = { outcome: "requested" | "already" | "late" | "stale" } | { outcome: "questions_open"; open: string[] };

/**
 * The user pressed "Send and pass" on the review page without the right pass
 * code (with it, src/policy/page-pass.ts passes the gate through the page
 * channel): this opens one P1 for the leader to confirm it with the user,
 * once every question is answered. Call inside a transaction, after the
 * Send's answers.
 */
export function requestGatePass(db: Db, gateId: string, now: number): PassRequest {
  const gate = liveGate(db, gateId);
  if (!gate || ["cleaned", "failed", "cancelled"].includes(gate.run_state)) return { outcome: "stale" };
  if (gate.state !== "open") return { outcome: "late" };
  const open = openIds(db, gateId);
  if (open.length > 0) return { outcome: "questions_open", open };
  if (findOpenRunItem(db, "pass_requested", gate.run_id)) return { outcome: "already" };
  const event = appendEvent(db, { source: "daemon", kind: "gate.pass_requested", runId: gate.run_id, taskId: gate.task_id, payload: { gate: gateId, stage: gate.stage, via: "lavish" }, ts: now });
  openItem(db, {
    kind: "pass_requested",
    eventSeq: event.seq,
    taskId: gate.task_id,
    runId: gate.run_id,
    // The command comes first: an item line is cut at MAX_LINE_CHARS, and a long title must not cut it.
    line: `Pass requested on the review page (not an approval): flowryn gate pass ${gate.task_id} --gate-id ${gateId}, or the user runs flowryn approve ${gate.task_id} --gate ${gate.stage}. ${gate.stage} review of ${sanitizeLine(taskTitle(db, gate.task_id), 60)}`,
    now,
  });
  return { outcome: "requested" };
}

/** The user ended the review page's Lavish session: stop polling it. Call inside a transaction. */
export function recordLavishEnded(db: Db, gateId: string, now: number): void {
  const gate = db.query("SELECT run_id, lavish_ended FROM gates WHERE id = ?1").get(gateId) as { run_id: string; lavish_ended: number } | null;
  if (!gate || gate.lavish_ended === 1) return;
  db.query("UPDATE gates SET lavish_ended = 1 WHERE id = ?1").run(gateId);
  appendEvent(db, { source: "daemon", kind: "gate.lavish_ended", runId: gate.run_id, payload: { gate: gateId }, ts: now });
}

interface GateWidgetRow {
  id: string;
  run_id: string;
  stage: string;
  state: "open" | "passed" | "changes";
  page_path: string;
  decided: string | null;
  one_click: number;
  task_id: string;
}

/** A gate's widget state, or null when it has no page. */
export function widgetState(db: Db, gateId: string): { page: string; state: WidgetState } | null {
  const gate = db.query("SELECT g.id, g.run_id, g.stage, g.state, g.page_path, g.decided, g.pass_key_hash IS NOT NULL AS one_click, r.task_id FROM gates g JOIN runs r ON r.id = g.run_id WHERE g.id = ?1 AND g.page_path IS NOT NULL").get(gateId) as GateWidgetRow | null;
  if (!gate) return null;
  const questions = gateQuestions(db, gateId).map((d) => ({
    id: d.id,
    key: d.key ?? d.id,
    kind: d.kind ?? "single",
    question: d.question,
    options: JSON.parse(d.options) as string[],
    recommend: d.kind === "text" ? [d.recommendation ?? ""] : (d.recommendation ?? "").split(", ").filter((r) => r.length > 0),
    ...optionCostsOf(d),
    blocks: d.blocks ?? "-",
    why: d.note,
    state: d.state,
    answer: d.answer,
    via: d.answered_via === "lavish" ? "the review page" : d.answered_via ? "your leader" : null,
  }));
  return { page: gate.page_path, state: { gate: gate.id, task: gate.task_id, stage: gate.stage, gateState: gate.state, oneClick: gate.one_click === 1, decided: gate.decided ? JSON.parse(gate.decided) : [], questions } };
}

export interface PolledGate {
  id: string;
  page_path: string;
  /** The worker's page, when page_path is the daemon's copy that must be hosted before a poll (src/lavish/snapshot.ts). */
  source_page: string | null;
}

export const LIVE_RUN = "r.state NOT IN ('cleaned','failed','cancelled')";
/** The review of run `r` has not moved on: no later run of its task started, and the task was not dropped. */
export const TASK_STILL_ON_RUN =
  "NOT EXISTS (SELECT 1 FROM runs later WHERE later.task_id = r.task_id AND (later.started_at > r.started_at OR (later.started_at = r.started_at AND later.rowid > r.rowid))) AND NOT EXISTS (SELECT 1 FROM drops dropped WHERE dropped.task_id = r.task_id)";
/** A run a review page can still bring back: live, or failed (resumed while its worktree remains, else carried on by a new run while the task is still on it). */
const PAGE_RUN = `r.state NOT IN ('cleaned','cancelled') AND (r.state != 'failed' OR COALESCE(r.cleanup, '') != 'done' OR (${TASK_STILL_ON_RUN}))`;

/**
 * Gates whose page the daemon polls: open on a live run with a known page,
 * and the user has not ended the session. Every review page is listened to
 * while its gate is open, with or without questions, so Lavish never shows
 * the page's agent as not listening while the review waits. A failed run's
 * page is listened to as well: a message there resumes its worker while its
 * worktree remains, else starts a new run of the task at the gated stage
 * (src/lifecycle/review-chat.ts) unless a later run or a drop moved the task
 * on. A cancelled run's page is not.
 */
export function gatesToPoll(db: Db): PolledGate[] {
  return db
    .query(
      `SELECT g.id, g.page_path, g.source_page FROM gates g JOIN runs r ON r.id = g.run_id
       WHERE g.state = 'open' AND ${PAGE_RUN} AND g.page_path IS NOT NULL AND g.lavish_ended = 0 ORDER BY g.opened_at`,
    )
    .all() as PolledGate[];
}

/** Feedback that opens with one of these words may read as the user passing the review; it is surfaced, never acted on. */
const PASS_WORDS = /^\s*(pass(ed)?|approved?|lgtm|looks good|ship it|go ahead)\b/i;
/** A clause after the pass word that still asks for changes makes the feedback changes, not a pass. */
const CHANGES_CLAUSE = /\b(but|once|except|until|after)\b/i;

export function readsAsPass(text: string): boolean {
  return PASS_WORDS.test(text) && !CHANGES_CLAUSE.test(text);
}

/** Gates with a widget (every review page: its Approve, and its questions) whose state may still change, for the widget writer. */
export function gatesWithWidget(db: Db, alsoIds: Iterable<string>): string[] {
  const open = (
    db
      .query(`SELECT g.id FROM gates g JOIN runs r ON r.id = g.run_id WHERE g.state = 'open' AND ${LIVE_RUN} AND g.page_path IS NOT NULL`)
      .all() as { id: string }[]
  ).map((g) => g.id);
  return [...new Set([...open, ...alsoIds])];
}
