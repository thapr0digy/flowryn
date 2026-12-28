import { closeSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { realUnder } from "../runtime/paths.ts";
import { FlowrynError } from "../api/errors.ts";
import { stringArg, type Args, type HandlerCtx } from "../api/verbs.ts";
import { grantsConfig } from "../config/leader.ts";
import type { MergeConfig } from "../config/merge.ts";
import { sessionProjectsDir } from "../leader/login.ts";
import { getSession } from "../lease/lease.ts";
import { findAttempt, type ApprovalAction } from "./approvals.ts";
import { tx, getMeta, setMeta, type Db } from "../db/db.ts";
import { appendEvent } from "../db/events.ts";
import { sanitizeBlock, sanitizeLine } from "../util/sanitize.ts";
import { discardBindsProblem, discardFacts, type DiscardFacts } from "./discard-facts.ts";
import { findRun } from "../lifecycle/runs.ts";
import { countSenders, senderOf } from "./notifications.ts";
import { bindingRef, chatForm, mapAnswer, mapTypedAnswer, normalizeQuestion, questionsHash, sameQuestion, typedPair, type ChatForm, type ChatQuestion, type GrantAction, type Answered } from "./chat-questions.ts";

/**
 * Chat-answer grants (docs/notes/2026-10-10-chat-answers-authorise-5g.md): your answer to a
 * leader AskUserQuestion, in a binding form (chat-questions.ts), authorises exactly the action it
 * names, once, within this turn and at most GRANT_TTL_MS. Only the Claude leader's own hooks make
 * one: PreToolUse records the question (and denies one that brings its own answers), PostToolUse
 * reads your answer. The hook token is the leader's token too, so before a grant is used the
 * daemon also finds the question and your answer in Claude's own transcript, a file the leader
 * cannot write (src/policy/static.ts). Plain code: no model reads an answer. A background notice
 * Claude injects as a user turn holds a grant rather than voiding it; the transcript must then show
 * it as a notice, and nothing you typed, after your answer (docs/notes/2026-10-17-chat-answers-survive-es.md).
 * A two-option item may also be answered by typing "pass" or "changes: <text>" as your next prompt
 * (docs/notes/2026-11-30-accept-the-user-bk.md): the prompt hook mints the same grant.
 */

/** A grant lives until the turn ends, and at most this long (the user's choice, q43). */
export const GRANT_TTL_MS = 10 * 60_000;
/** How much of the transcript's end the check reads: the answer is a few tool calls back. */
export const TRANSCRIPT_TAIL_BYTES = 16 * 1024 * 1024;
/** Clock skew allowed between Claude's transcript timestamps and the hook's. */
const SKEW_MS = 60_000;
/** What a refusal that a repin fixes tells the leader to pass on (docs/notes/2026-10-11-flowryn-leader-repin-xv.md). */
export const REPIN_FIX = "run flowryn leader repin in your terminal";
/** Why your next message ends a grant, at the prompt hook and at use alike. */
export const NEW_MESSAGE = "the user sent a new message";
const REPIN_HELP = "the user runs: flowryn leader repin (in their own terminal, not the leader's)";

/** When the session's directory was last repinned from your terminal; nothing from before it counts. */
export function pinnedAt(db: Db, session: string): number | null {
  return (db.query("SELECT pinned_at FROM leader_sessions WHERE session_id = ?1").get(session) as { pinned_at: number | null } | null)?.pinned_at ?? null;
}

export interface GrantRow {
  id: string;
  session_id: string;
  tool_use_id: string;
  item: string;
  action: GrantAction;
  task_id: string | null;
  choice: string;
  words: string | null;
  question: string;
  answer: string;
  binds: string | null;
  transcript_path: string;
  created_at: number;
  expires_at: number;
  verified_at: number | null;
  consumed_at: number | null;
  consumed_by: string | null;
  voided_at: number | null;
  void_reason: string | null;
  /** Background notices that arrived after the answer; each must be one in Claude's transcript. */
  held_prompts: number;
}

function nextGrantId(db: Db): string {
  const next = Number(getMeta(db, "next_grant_no") ?? "1");
  setMeta(db, "next_grant_no", String(next + 1));
  return `c${next}`;
}

export function getGrant(db: Db, id: string): GrantRow | null {
  return db.query("SELECT * FROM captain_grants WHERE id = ?1").get(id) as GrantRow | null;
}

/** The questions of an AskUserQuestion input, normalized; null when the input is not one. */
function questionsOf(input: unknown): ChatQuestion[] | null {
  const raw = input && typeof input === "object" ? (input as Record<string, unknown>).questions : undefined;
  if (!Array.isArray(raw)) return null;
  const out: ChatQuestion[] = [];
  for (const q of raw) {
    const n = normalizeQuestion(q);
    if (!n) return null;
    out.push(n);
  }
  return out;
}

function nonEmpty(value: unknown): boolean {
  return value !== undefined && value !== null && (typeof value !== "object" || Object.keys(value as object).length > 0);
}

// --- PreToolUse -----------------------------------------------------------------------------

/**
 * The leader is about to ask. A question that starts like a binding one must be exactly the form
 * Flowryn writes now; the call must not carry its own answers (or Claude would skip the dialog);
 * each item at most once. Returns the reason to deny it, or null. A call with no binding question
 * is not recorded and grants nothing. Call inside a transaction.
 */
export function preAsk(db: Db, a: { session: string; toolUseId: string; input: unknown; merge: MergeConfig; now: number }): string | null {
  const input = (a.input && typeof a.input === "object" ? a.input : {}) as Record<string, unknown>;
  const questions = questionsOf(input);
  if (!questions) return null;
  const refs = questions.map((q) => bindingRef(q.question));
  if (refs.every((r) => r === null)) return null;
  const deny = (why: string) => {
    appendEvent(db, { source: "hook", kind: "chat.question_denied", payload: { session: a.session, tool_use: a.toolUseId, items: refs.filter((r) => r !== null), why }, ts: a.now });
    return `Flowryn: ${why}`;
  };
  if (nonEmpty(input.answers) || nonEmpty(input.annotations)) return deny("a binding question may not carry its own answers; ask it with questions only, so the user answers");
  if (!a.toolUseId) return deny("no tool use id, so no answer could be bound to this question");
  if (a.toolUseId.startsWith(TYPED_PREFIX)) return deny(`tool use ${a.toolUseId} is not Claude's`);
  const seen = new Set<string>();
  for (let i = 0; i < questions.length; i++) {
    const ref = refs[i];
    if (!ref) continue;
    if (seen.has(ref)) return deny(`${ref} is asked twice in one call`);
    seen.add(ref);
    let form: ChatForm;
    try {
      form = chatForm(db, ref, a.merge, a.now);
    } catch (error) {
      if (error instanceof FlowrynError) return deny(`${ref} cannot be asked: ${error.message}`);
      throw error;
    }
    if (!sameQuestion(questions[i]!, form.question)) {
      return deny(`the question for ${ref} must be exactly what \`flowryn chat-question ${ref.replace(/^merge:/, "merge:")}\` prints, unchanged (labels and descriptions included): ${JSON.stringify(form.question)}`);
    }
  }
  if (db.query("SELECT 1 FROM chat_questions WHERE tool_use_id = ?1").get(a.toolUseId)) return deny(`tool use ${a.toolUseId} was already asked`);
  db.query("INSERT INTO chat_questions (tool_use_id, session_id, input_hash, refs, created_at) VALUES (?1, ?2, ?3, ?4, ?5)").run(
    a.toolUseId,
    a.session,
    questionsHash(questions),
    JSON.stringify([...seen]),
    a.now,
  );
  appendEvent(db, { source: "hook", kind: "chat.question_asked", payload: { session: a.session, tool_use: a.toolUseId, items: [...seen] }, ts: a.now });
  return null;
}

// --- PostToolUse ----------------------------------------------------------------------------

export interface PostAsk {
  session: string;
  toolUseId: string;
  input: unknown;
  response: unknown;
  /** The harness's own session id and transcript, from the hook payload. */
  claudeSession: string;
  transcriptPath: string;
  /** `[merge]`: the away form's text depends on it. */
  merge: MergeConfig;
  /** Items whose live facts no longer match what the user was shown, with why: they grant nothing. */
  stale?: ReadonlyMap<string, string>;
  now: number;
}

/** A question line that names your answer and what it does. */
function grantLine(g: GrantRow): string {
  const what =
    g.action === "decide"
      ? `your answer to ${g.item} is "${g.choice}"`
      : g.action === "gate"
        ? `${g.choice} for gate ${g.item}`
        : g.action === "divergence"
          ? `${g.choice} for ${g.item}`
          : g.action === "autonomy"
            ? `start unattended mode (${g.item})`
          : g.action === "autonomy-renew"
            ? `renew unattended mode for the same span from now (${g.item})`
            : g.action === "away"
              ? `start away as yours (${g.item}), so Flowryn decides for you meanwhile`
            : g.action === "unattended"
              ? `give the standing consent that every away also starts unattended mode (${g.item})`
            : g.action === "allow-red"
              ? `merge ${g.task_id} at ${g.binds?.slice(0, 8) ?? "?"}, waiving only "${sanitizeLine(g.choice, 120)}"`
            : g.action === "discard"
              ? `discard the unlanded work of ${g.task_id} at ${g.binds?.slice(0, 8) ?? "?"}; it cannot be undone`
            : `merge ${g.task_id} at ${g.binds?.slice(0, 8) ?? "?"}`;
  return `Grant ${g.id}: ${what}. Run it now: flowryn grant use ${g.id}${g.action === "gate" && g.choice === "changes" && !g.words ? " --body-file - (the user's words: what to change)" : ""}. It ends with this turn.`;
}

/**
 * The user answered. For each binding question this tool call recorded, map the answer to a
 * choice and mint a grant. Returns the lines the leader sees beside the tool result. Call inside
 * a transaction.
 */
/** A discard item whose snapshot was recorded again after the question was asked: the user saw an older one. */
function discardRecordedSince(db: Db, form: ChatForm, askedAt: number): boolean {
  if (form.action !== "discard" || !form.task) return false;
  const run = findRun(db, form.task);
  const recorded = run ? discardFacts(db, run.id) : null;
  return recorded !== null && recorded.observed_at > askedAt;
}

export function postAsk(db: Db, a: PostAsk): string[] {
  const questions = questionsOf(a.input);
  if (!questions) return [];
  const refs = questions.map((q) => bindingRef(q.question));
  if (refs.every((r) => r === null)) return [];
  const asked = db.query("SELECT * FROM chat_questions WHERE tool_use_id = ?1").get(a.toolUseId) as {
    session_id: string;
    input_hash: string;
    created_at: number;
    answered_at: number | null;
  } | null;
  const ignore = (why: string) => {
    appendEvent(db, { source: "hook", kind: "chat.answer_ignored", payload: { session: a.session, tool_use: a.toolUseId, items: refs.filter((r) => r !== null), why }, ts: a.now });
    return [`Flowryn: this answer grants nothing (${why}).`];
  };
  if (!asked || asked.session_id !== a.session) return ignore("Flowryn did not see this question asked");
  if (asked.answered_at !== null) return ignore("this question was already answered");
  if (asked.input_hash !== questionsHash(questions)) return ignore("the questions changed after they were asked");
  const pin = pinnedAt(db, a.session);
  if (pin !== null && asked.created_at < pin) return ignore("it was asked before the leader was repinned; ask again");
  if (basename(a.transcriptPath) !== `${a.claudeSession}.jsonl`) return ignore("the transcript does not belong to this session");
  db.query("UPDATE chat_questions SET answered_at = ?2 WHERE tool_use_id = ?1").run(a.toolUseId, a.now);
  const response = (a.response && typeof a.response === "object" ? a.response : {}) as Record<string, unknown>;
  const answers = (response.answers && typeof response.answers === "object" ? response.answers : {}) as Record<string, unknown>;
  const annotations = (response.annotations && typeof response.annotations === "object" ? response.annotations : {}) as Record<string, unknown>;
  const lines: string[] = [];
  for (let i = 0; i < questions.length; i++) {
    const ref = refs[i];
    if (!ref) continue;
    const q = questions[i]!;
    const answer = typeof answers[q.question] === "string" ? (answers[q.question] as string) : null;
    const note = (annotations[q.question] as { notes?: unknown } | undefined)?.notes;
    const notes = typeof note === "string" && note.trim().length > 0 ? sanitizeBlock(note).trim().slice(0, 2_000) : null;
    const refuse = (why: string) => {
      appendEvent(db, { source: "hook", kind: "grant.refused", payload: { session: a.session, tool_use: a.toolUseId, item: ref, why }, ts: a.now });
      lines.push(`Flowryn: no grant for ${ref} (${why}).`);
    };
    if (answer === null) {
      refuse("no answer");
      continue;
    }
    const stale = a.stale?.get(ref);
    if (stale) {
      refuse(stale);
      continue;
    }
    let form: ChatForm;
    try {
      form = chatForm(db, ref, a.merge, a.now);
    } catch (error) {
      if (!(error instanceof FlowrynError)) throw error;
      refuse(error.message);
      continue;
    }
    if (!sameQuestion(q, form.question) || discardRecordedSince(db, form, asked.created_at)) {
      refuse("its facts changed while the user answered; ask again");
      continue;
    }
    const mapped = mapAnswer(form, sanitizeBlock(answer), notes);
    if (mapped.kind === "none") {
      refuse(mapped.why);
      continue;
    }
    lines.push(recordAnswer(db, { session: a.session, toolUseId: a.toolUseId, transcriptPath: a.transcriptPath, now: a.now }, form, mapped, answer));
  }
  return lines;
}

/**
 * A mapped answer to one item becomes a grant, or a recorded decline: the later answer replaces any
 * earlier live grant for the item. Returns the line the leader sees. Call inside a transaction.
 */
function recordAnswer(db: Db, a: { session: string; toolUseId: string; transcriptPath: string; now: number; via?: "typed" }, form: ChatForm, mapped: Answered, answer: string): string {
  const ref = form.ref;
  const via = a.via ? { via: a.via } : {};
  replaceEarlierGrants(db, a.session, ref, a.now);
  if (mapped.kind === "declined") {
    appendEvent(db, { source: "hook", kind: "grant.declined", taskId: form.task, payload: { session: a.session, tool_use: a.toolUseId, item: ref, answer: mapped.label, ...via }, ts: a.now });
    return `Flowryn: the user answered "${mapped.label}" to ${ref}; nothing is granted.`;
  }
  const id = nextGrantId(db);
  db.query(
    `INSERT INTO captain_grants (id, session_id, tool_use_id, item, action, task_id, choice, words, question, answer, binds, transcript_path, created_at, expires_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)`,
  ).run(id, a.session, a.toolUseId, ref, form.action, form.task, mapped.choice, mapped.words, form.question.question, answer, form.binds, a.transcriptPath, a.now, a.now + GRANT_TTL_MS);
  appendEvent(db, {
    source: "hook",
    kind: "grant.recorded",
    taskId: form.task,
    payload: { grant: id, session: a.session, tool_use: a.toolUseId, item: ref, action: form.action, choice: mapped.choice, words: mapped.words, answer: sanitizeLine(answer, 300), binds: form.binds, ...via },
    ts: a.now,
  });
  return grantLine(getGrant(db, id)!);
}

// --- typed answers ------------------------------------------------------------------------------

/**
 * Typed answers (docs/notes/2026-11-30-accept-the-user-bk.md): `flowryn chat-question` records the
 * item it printed as this Claude leader session's pending one; the user's next prompt, read by the
 * prompt hook, may answer it by typing "pass" or "changes: <text>". The grant is the same chat-answer
 * grant; its tool use is `typed:...`, and its use finds the shown question and the typed answer in
 * Claude's transcript instead of an AskUserQuestion call.
 */
export const PENDING_TTL_MS = 60 * 60_000;
const TYPED_PREFIX = "typed:";

interface PendingRow {
  session_id: string;
  item: string;
  question_hash: string;
  created_at: number;
}

/** A grant from a typed answer, not an AskUserQuestion. */
function isTyped(g: Pick<GrantRow, "tool_use_id">): boolean {
  return g.tool_use_id.startsWith(TYPED_PREFIX);
}

/**
 * `chat-question` printed this form to the Claude leader session: it is the session's pending item
 * when the user may type its answer (two options, one of them yes). Returns whether it was recorded.
 * Call inside a transaction.
 */
export function recordPending(db: Db, a: { session: string; form: ChatForm; now: number }): boolean {
  if (!typedPair(a.form)) {
    db.query("DELETE FROM chat_pending WHERE session_id = ?1").run(a.session);
    return false;
  }
  db.query(
    `INSERT INTO chat_pending (session_id, item, question_hash, created_at) VALUES (?1, ?2, ?3, ?4)
     ON CONFLICT (session_id) DO UPDATE SET item = excluded.item, question_hash = excluded.question_hash, created_at = excluded.created_at`,
  ).run(a.session, a.form.ref, questionsHash([a.form.question]), a.now);
  appendEvent(db, { source: "hook", kind: "chat.pending", taskId: a.form.task, payload: { session: a.session, item: a.form.ref }, ts: a.now });
  return true;
}

/**
 * Whether the leader session holding this token has a live pending item, so its next prompt may be
 * a typed answer. The prompt hook then waits for a slow daemon (src/cli/commands/hook.ts): the
 * daemon mints the grant whether or not the hook is still there to hand its line to the leader.
 */
export function typedAnswerPending(db: Db, tokenHash: string, now: number): boolean {
  const session = db.query("SELECT session_id FROM leader_sessions WHERE token_hash = ?1 AND ended_at IS NULL").get(tokenHash) as { session_id: string } | null;
  return session !== null && livePending(db, session.session_id, now) !== null;
}

/** The session's pending item while it is under PENDING_TTL_MS old, else null. */
function livePending(db: Db, session: string, now: number): PendingRow | null {
  const pending = db.query("SELECT * FROM chat_pending WHERE session_id = ?1").get(session) as PendingRow | null;
  return pending && pending.created_at + PENDING_TTL_MS > now ? pending : null;
}

/** Whether a whole prompt reads as a typed answer at all, so a refusal is worth telling the leader. */
function looksTyped(prompt: string): boolean {
  return /^\s*(pass|changes\s*:[\s\S]*)\s*$/i.test(prompt);
}

/**
 * The prompt hook: if this session has a live pending item and the whole prompt answers it, mint
 * the grant AskUserQuestion would and return the leader's line. Anything else mints nothing and
 * leaves the pending item. Only the Claude leader session calls it (never a reader or a worker).
 * Call inside a transaction, after the session's earlier grants were voided.
 */
export function typedAnswer(db: Db, a: { session: string; prompt: string; claudeSession: string; transcriptPath: string; merge: MergeConfig; now: number }): string[] {
  const pending = livePending(db, a.session, a.now);
  if (!pending) return [];
  const toolUseId = `${TYPED_PREFIX}${a.session}:${pending.created_at}`;
  const refuse = (why: string): string[] => {
    db.query("DELETE FROM chat_pending WHERE session_id = ?1").run(a.session);
    appendEvent(db, { source: "hook", kind: "grant.refused", payload: { session: a.session, tool_use: toolUseId, item: pending.item, why, via: "typed" }, ts: a.now });
    return [`Flowryn: no grant for ${pending.item} (${why}).`];
  };
  let form: ChatForm;
  try {
    form = chatForm(db, pending.item, a.merge, a.now);
  } catch (error) {
    if (!(error instanceof FlowrynError)) throw error;
    return looksTyped(a.prompt) ? refuse(error.message) : [];
  }
  const mapped = mapTypedAnswer(form, sanitizeBlock(a.prompt));
  if (!mapped) return [];
  if (questionsHash([form.question]) !== pending.question_hash) return refuse(`its facts changed since it was shown; ask again: flowryn chat-question ${pending.item}`);
  const pin = pinnedAt(db, a.session);
  if (pin !== null && pending.created_at < pin) return refuse("it was shown before the leader was repinned; ask again");
  if (basename(a.transcriptPath) !== `${a.claudeSession}.jsonl`) return refuse("the transcript does not belong to this session");
  db.query("DELETE FROM chat_pending WHERE session_id = ?1").run(a.session);
  db.query("INSERT INTO chat_questions (tool_use_id, session_id, input_hash, refs, created_at, answered_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)").run(
    toolUseId,
    a.session,
    pending.question_hash,
    JSON.stringify([pending.item]),
    pending.created_at,
    a.now,
  );
  return [recordAnswer(db, { session: a.session, toolUseId, transcriptPath: a.transcriptPath, now: a.now, via: "typed" }, form, mapped, a.prompt.trim())];
}

// --- voids ------------------------------------------------------------------------------------

function voidRows(db: Db, rows: { id: string; task_id: string | null }[], reason: string, now: number): number {
  for (const row of rows) {
    db.query("UPDATE captain_grants SET voided_at = ?2, void_reason = ?3 WHERE id = ?1 AND consumed_at IS NULL AND voided_at IS NULL").run(row.id, now, reason);
    appendEvent(db, { source: "hook", kind: "grant.voided", taskId: row.task_id, payload: { grant: row.id, why: reason }, ts: now });
  }
  return rows.length;
}

/** The user answered the same item again in this session: the later answer is the one that counts. */
function replaceEarlierGrants(db: Db, session: string, item: string, now: number): number {
  const rows = db.query("SELECT id, task_id FROM captain_grants WHERE session_id = ?1 AND item = ?2 AND consumed_at IS NULL AND voided_at IS NULL").all(session, item) as { id: string; task_id: string | null }[];
  return voidRows(db, rows, "a later answer replaced it", now);
}

/** The turn ended (Stop, your next message, the session's end): its grants end with it. Call inside a transaction. */
export function voidSessionGrants(db: Db, session: string, reason: string, now: number): number {
  const rows = db.query("SELECT id, task_id FROM captain_grants WHERE session_id = ?1 AND consumed_at IS NULL AND voided_at IS NULL").all(session) as { id: string; task_id: string | null }[];
  return voidRows(db, rows, reason, now);
}

/**
 * A background notice arrived (the prompt hook saw only notice blocks): the session's live grants
 * are held, not voided. Each counts one more notice its use must find in Claude's transcript, and
 * must be checked again. Call inside a transaction.
 */
export function holdSessionGrants(db: Db, session: string, now: number): number {
  const rows = db.query("SELECT id, task_id FROM captain_grants WHERE session_id = ?1 AND consumed_at IS NULL AND voided_at IS NULL AND expires_at > ?2").all(session, now) as { id: string; task_id: string | null }[];
  for (const row of rows) {
    db.query("UPDATE captain_grants SET held_prompts = held_prompts + 1, verified_at = NULL WHERE id = ?1").run(row.id);
    appendEvent(db, { source: "hook", kind: "grant.held", taskId: row.task_id, payload: { grant: row.id, why: "a background notice arrived" }, ts: now });
  }
  return rows.length;
}

/** A confirmed prompt answered the same item: your later word wins, and the chat grant ends. */
export function voidItemGrants(db: Db, item: string, reason: string, now: number): number {
  const rows = db.query("SELECT id, task_id FROM captain_grants WHERE item = ?1 AND consumed_at IS NULL AND voided_at IS NULL").all(item) as { id: string; task_id: string | null }[];
  return voidRows(db, rows, reason, now);
}

// --- use ----------------------------------------------------------------------------------------

export interface GrantAsk {
  session: string;
  item: string;
  /** The choice the command carries; a grant for another choice refuses it. */
  choice: string;
  /** `flowryn grant use <id>`: that grant only. */
  grantId: string | null;
  /**
   * What the command would act on now, compared with what the answer bound: a merge's or
   * allow-red's head, a discard's live worktree facts. Undefined: nothing to compare.
   */
  head?: string | null;
  discard?: DiscardFacts;
}

function normalChoice(choice: string): string {
  return choice.split(",").map((p) => p.trim()).filter((p) => p.length > 0).join(", ");
}

/** "a, b" and "a,b" are one multi choice. */
function sameChoice(a: string, b: string): boolean {
  return normalChoice(a) === normalChoice(b);
}

function liveState(g: GrantRow, now: number): string | null {
  if (g.consumed_at !== null) return `grant ${g.id} was already used (${g.consumed_by ?? "?"})`;
  if (g.voided_at !== null) return `grant ${g.id} was voided: ${g.void_reason ?? "?"}`;
  if (g.expires_at <= now) return `grant ${g.id} expired`;
  return null;
}

/**
 * The grant a command would use: the one named (`grant use`), or a live one of this session for
 * the item. None: null. A live grant for another choice, or a named one for another item,
 * session or choice, is refused. Throws approval_required or grant_mismatch.
 */
export function findGrant(db: Db, ask: GrantAsk, now: number): GrantRow | null {
  if (ask.grantId) {
    const g = getGrant(db, ask.grantId);
    if (!g) throw new FlowrynError("not_found", `no grant ${ask.grantId}`);
    if (g.session_id !== ask.session) throw new FlowrynError("approval_required", `grant ${g.id} belongs to another leader session`);
    const dead = liveState(g, now);
    if (dead) throw new FlowrynError("approval_required", dead, `ask the user again: flowryn chat-question ${g.item}`);
    if (g.item !== ask.item || !sameChoice(g.choice, ask.choice)) throw new FlowrynError("grant_mismatch", `grant ${g.id} is for ${g.item} = ${g.choice}, not ${ask.item} = ${ask.choice}`);
    return g;
  }
  const live = (db.query("SELECT * FROM captain_grants WHERE session_id = ?1 AND item = ?2 AND consumed_at IS NULL AND voided_at IS NULL ORDER BY created_at DESC").all(ask.session, ask.item) as GrantRow[]).filter(
    (g) => g.expires_at > now,
  );
  if (live.length === 0) return null;
  const match = live.find((g) => sameChoice(g.choice, ask.choice));
  if (match) return match;
  throw new FlowrynError("grant_mismatch", `the user's chat answer to ${ask.item} was "${live[0]!.choice}" (grant ${live[0]!.id}), not "${ask.choice}"`, `flowryn grant use ${live[0]!.id}`);
}

/** The last bytes of a file, split into whole lines. */
export function tailLines(path: string, bytes: number): string[] {
  const size = statSync(path).size;
  const start = Math.max(0, size - bytes);
  const fd = openSync(path, "r");
  try {
    const buffer = Buffer.alloc(size - start);
    readSync(fd, buffer, 0, buffer.length, start);
    const lines = buffer.toString("utf8").split("\n");
    if (start > 0) lines.shift();
    return lines;
  } finally {
    closeSync(fd);
  }
}

/** The folder Claude keeps a directory's transcripts in: every character but A-Z, a-z and 0-9 becomes '-'. */
export function claudeProjectSlug(cwd: string): string {
  return cwd.replace(/[^A-Za-z0-9]/g, "-");
}

function sameDir(a: string, b: string): boolean {
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return false;
  }
}

/** Why a grant cannot be used; `voids` when the grant must also end (you sent a new message). */
export interface TranscriptProblem {
  why: string;
  voids: boolean;
}

/**
 * Claude's own record of the question and answer: the transcript the session started with,
 * directly in Claude's project folder for the directory `flowryn lead` opened the session in,
 * holding the AskUserQuestion tool use with the same questions and no answers of its own and,
 * after the question was recorded, its tool result with the same answer. After that answer's line
 * it holds no message you sent (that voids the grant) and at least as many background notices as
 * the prompt hook held the grant for (fewer: Claude has not written them yet, so a retry may pass).
 * Returns why it fails, or null.
 */
export function transcriptProblem(
  g: GrantRow,
  check: { sessionTranscript: string | null; projectsDir: string; cwd: string | null; askedAt: number; inputHash: string; pinnedAt?: number | null },
): TranscriptProblem | null {
  const why = transcriptRecord(g, check);
  return typeof why === "string" ? { why, voids: false } : laterMessages(g, why.lines.slice(why.answerLine + 1));
}

/** After your answer: nothing you typed, and every notice the grant was held for. */
function laterMessages(g: GrantRow, after: readonly string[]): TranscriptProblem | null {
  const later = countSenders(after);
  if (later.you > 0) return { why: NEW_MESSAGE, voids: true };
  if (later.notices < g.held_prompts) {
    return { why: `Claude's transcript does not yet show ${g.held_prompts - later.notices} of the ${g.held_prompts} messages that arrived after the answer as background notices; retry in a moment`, voids: false };
  }
  return null;
}

/** The question and answer in Claude's transcript, with the lines and the answer's index; or why not. */
function transcriptRecord(
  g: GrantRow,
  check: { sessionTranscript: string | null; projectsDir: string; cwd: string | null; askedAt: number; inputHash: string; pinnedAt?: number | null },
): string | { lines: string[]; answerLine: number } {
  const pin = check.pinnedAt ?? null;
  if (!check.sessionTranscript || check.sessionTranscript !== g.transcript_path) return "the transcript is not the one this leader session started with";
  if (!realUnder(g.transcript_path, check.projectsDir)) return `the transcript is not inside Claude's projects directory (${check.projectsDir})`;
  if (!check.cwd) return `the leader session has no working directory to find its transcript by; ${REPIN_FIX}`;
  if (!sameDir(dirname(g.transcript_path), join(check.projectsDir, claudeProjectSlug(check.cwd)))) return `the transcript is not in Claude's project folder for the leader's directory (${check.cwd}); ${REPIN_FIX}`;
  if (pin !== null && (g.created_at < pin || check.askedAt < pin)) return "it was asked before the leader was repinned";
  // After a repin no answer line older than the repin counts, whatever the skew allowance.
  const answeredFrom = pin === null ? check.askedAt - SKEW_MS : Math.max(check.askedAt - SKEW_MS, pin);
  const claudeSession = basename(g.transcript_path).replace(/\.jsonl$/, "");
  let lines: string[];
  try {
    lines = tailLines(g.transcript_path, TRANSCRIPT_TAIL_BYTES);
  } catch {
    return "the transcript cannot be read";
  }
  return isTyped(g) ? typedRecord(g, lines, claudeSession, answeredFrom) : askedRecord(g, lines, claudeSession, answeredFrom, check.inputHash);
}

/** The text of a message entry: a typed prompt (a string or text parts) or a queued one. */
export function messageText(entry: Record<string, unknown>): string | null {
  if (entry.type === "attachment") {
    const prompt = (entry.attachment as { prompt?: unknown } | undefined)?.prompt;
    return typeof prompt === "string" ? prompt : null;
  }
  const content = (entry.message as { content?: unknown } | undefined)?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return null;
  return content.map((p) => (p && typeof p === "object" && (p as { type?: unknown }).type === "text" ? String((p as { text?: unknown }).text ?? "") : "")).join("");
}

/** An assistant entry's text, as the user saw it in chat. */
function assistantText(entry: Record<string, unknown>): string {
  return entry.type === "assistant" ? (messageText(entry) ?? "") : "";
}

/**
 * A typed answer in Claude's transcript: after the question was recorded, the leader's chat text
 * shows the question exactly as Flowryn wrote it, and then the last message you sent is the
 * answer, word for word, with that question in the leader's last chat text before it. Messages after it are judged by laterMessages.
 */
function typedRecord(g: GrantRow, lines: string[], claudeSession: string, answeredFrom: number): string | { lines: string[]; answerLine: number } {
  let shown = false;
  let lastText = "";
  let answerLine = -1;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    let entry: Record<string, unknown>;
    try {
      entry = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (!entry || typeof entry !== "object" || entry.sessionId !== claudeSession) continue;
    const at = typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : Number.NaN;
    if (!Number.isFinite(at) || at < answeredFrom) continue;
    const text = assistantText(entry);
    if (text.trim()) lastText = text;
    if (text.includes(g.question)) shown = true;
    if (lastText.includes(g.question) && senderOf(entry) === "you" && messageText(entry)?.trim() === g.answer) answerLine = i;
  }
  if (!shown) return "Claude's transcript does not show the question in chat as `flowryn chat-question` wrote it";
  if (answerLine < 0) return "Claude's transcript has no such answer typed by the user";
  return { lines, answerLine };
}

/** An AskUserQuestion call and its answer in Claude's transcript. */
function askedRecord(g: GrantRow, lines: string[], claudeSession: string, answeredFrom: number, inputHash: string): string | { lines: string[]; answerLine: number } {
  let asked = false;
  let prefilled = false;
  let answerLine = -1;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line.includes(g.tool_use_id)) continue;
    let entry: Record<string, unknown>;
    try {
      entry = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (entry.sessionId !== claudeSession) continue;
    const at = typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : Number.NaN;
    const content = ((entry.message as { content?: unknown } | undefined)?.content ?? []) as unknown[];
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      const p = part as Record<string, unknown>;
      if (entry.type === "assistant" && p.type === "tool_use" && p.id === g.tool_use_id && p.name === "AskUserQuestion") {
        const qs = questionsOf(p.input);
        if (qs && questionsHash(qs) === inputHash) asked = true;
        const input = (p.input && typeof p.input === "object" ? p.input : {}) as Record<string, unknown>;
        if (nonEmpty(input.answers) || nonEmpty(input.annotations)) prefilled = true;
      }
      if (entry.type === "user" && p.type === "tool_result" && p.tool_use_id === g.tool_use_id) {
        const result = entry.toolUseResult as { answers?: Record<string, unknown> } | undefined;
        if (result?.answers?.[g.question] === g.answer && Number.isFinite(at) && at >= answeredFrom && answerLine < 0) answerLine = i;
      }
    }
  }
  if (prefilled) return "the question carried its own answers";
  if (!asked) return "Claude's transcript has no such question";
  if (answerLine < 0) return "Claude's transcript has no such answer from the user";
  return { lines, answerLine };
}

/**
 * Before a command uses a grant (outside its transaction): find it, and check it against Claude's
 * transcript. A refusal is recorded as an event in its own transaction, then thrown. Returns the
 * grant id to take in the command's transaction, or null when no grant applies.
 */
export function prepareGrant(ctx: { db: Db; now(): number }, ask: GrantAsk, projectsDir: string): string | null {
  const now = ctx.now();
  const refuse = (error: FlowrynError, grant: string | null): never => {
    tx(ctx.db, () => appendEvent(ctx.db, { source: "cli", kind: "grant.refused", payload: { grant, session: ask.session, item: ask.item, choice: ask.choice, why: error.message }, ts: now }));
    throw error;
  };
  let g: GrantRow | null;
  try {
    g = findGrant(ctx.db, ask, now);
  } catch (error) {
    if (error instanceof FlowrynError) return refuse(error, ask.grantId);
    throw error;
  }
  if (!g) return null;
  if ((g.action === "merge" || g.action === "allow-red") && ask.head !== undefined && ask.head !== g.binds) {
    return refuse(new FlowrynError("approval_required", `grant ${g.id} was for head ${g.binds?.slice(0, 8) ?? "?"}; the head is now ${ask.head?.slice(0, 8) ?? "?"}`, `ask the user again: flowryn chat-question ${g.item}`), g.id);
  }
  if (g.action === "discard") {
    const moved = ask.discard ? discardBindsProblem(g.id, g.binds, ask.discard) : `grant ${g.id} cannot be checked against the worktree`;
    if (moved) return refuse(new FlowrynError("approval_required", moved, `ask the user again: flowryn chat-question ${g.item}`), g.id);
  }
  if (g.verified_at === null) {
    const session = ctx.db.query("SELECT transcript_path, cwd, pinned_at FROM leader_sessions WHERE session_id = ?1").get(g.session_id) as { transcript_path: string | null; cwd: string | null; pinned_at: number | null } | null;
    const asked = ctx.db.query("SELECT created_at, input_hash FROM chat_questions WHERE tool_use_id = ?1").get(g.tool_use_id) as { created_at: number; input_hash: string } | null;
    const problem = asked
      ? transcriptProblem(g, { sessionTranscript: session?.transcript_path ?? null, projectsDir, cwd: session?.cwd ?? null, askedAt: asked.created_at, inputHash: asked.input_hash, pinnedAt: session?.pinned_at ?? null })
      : { why: "the question was never recorded", voids: false };
    if (problem?.voids) {
      tx(ctx.db, () => voidRows(ctx.db, [g!], problem.why, now));
      return refuse(new FlowrynError("approval_required", `grant ${g.id} was voided: ${problem.why}`, `ask the user again: flowryn chat-question ${g.item}`), g.id);
    }
    if (problem) return refuse(new FlowrynError("approval_required", `grant ${g.id} cannot be used: ${problem.why}`, problem.why.endsWith(REPIN_FIX) ? REPIN_HELP : undefined), g.id);
    // A notice the prompt hook held the grant for since this check read the transcript is not checked: verify nothing.
    const verified = tx(ctx.db, () => {
      const changed = ctx.db.query("UPDATE captain_grants SET verified_at = ?2 WHERE id = ?1 AND held_prompts = ?3 AND voided_at IS NULL").run(g!.id, now, g!.held_prompts).changes;
      if (changed > 0) appendEvent(ctx.db, { source: "cli", kind: "grant.verified", taskId: g!.task_id, payload: { grant: g!.id, held: g!.held_prompts }, ts: now });
      return changed > 0;
    });
    if (!verified) return refuse(new FlowrynError("approval_required", `grant ${g.id} cannot be used: a message arrived while its transcript was checked; retry in a moment`), g.id);
  }
  return g.id;
}

/** Use the prepared grant, in the command's transaction: still live and verified, or refused. */
export function takeGrant(db: Db, id: string, usedBy: string, now: number): GrantRow {
  const g = getGrant(db, id);
  if (!g) throw new FlowrynError("not_found", `no grant ${id}`);
  const dead = liveState(g, now);
  if (dead) throw new FlowrynError("approval_required", dead);
  if (g.verified_at === null) throw new FlowrynError("approval_required", `grant ${id} is not verified`);
  const pin = pinnedAt(db, g.session_id);
  if (pin !== null && g.created_at < pin) throw new FlowrynError("approval_required", `grant ${id} was made before the leader was repinned`);
  db.query("UPDATE captain_grants SET consumed_at = ?2, consumed_by = ?3 WHERE id = ?1").run(id, now, usedBy);
  // The item is answered: the user's next prompt no longer answers it by typing.
  db.query("DELETE FROM chat_pending WHERE session_id = ?1 AND item = ?2").run(g.session_id, g.item);
  appendEvent(db, { source: "cli", kind: "grant.used", taskId: g.task_id, payload: { grant: id, item: g.item, choice: g.choice, by: usedBy }, ts: now });
  return { ...g, consumed_at: now, consumed_by: usedBy };
}

/** Grants for `flowryn show`: one line each, newest first. */
export function grantLines(db: Db, where: { item?: string; task?: string; session?: string }, now: number): string[] {
  const rows = (where.item
    ? db.query("SELECT * FROM captain_grants WHERE item = ?1 ORDER BY created_at DESC LIMIT 10").all(where.item)
    : where.session
      ? db.query("SELECT * FROM captain_grants WHERE session_id = ?1 ORDER BY created_at DESC LIMIT 10").all(where.session)
      : db.query("SELECT * FROM captain_grants WHERE task_id = ?1 ORDER BY created_at DESC LIMIT 10").all(where.task ?? "")) as GrantRow[];
  return rows.map((g) => {
    const state = g.consumed_at !== null ? `used by ${g.consumed_by ?? "?"}` : g.voided_at !== null ? `voided: ${g.void_reason ?? "?"}` : g.expires_at <= now ? "expired" : "live";
    const words = g.words ? ` · words "${sanitizeLine(g.words, 80)}"` : "";
    return `${g.id} · ${g.item} = ${g.choice} · answer "${sanitizeLine(g.answer, 60)}"${words} · leader ${g.session_id} · ${new Date(g.created_at).toISOString()} · ${state}`;
  });
}

/** `flowryn show c<N>`: one grant in full. */
export function grantView(g: GrantRow, now: number): Record<string, unknown> {
  return {
    grant: g.id,
    item: g.item,
    action: g.action,
    task: g.task_id ?? "-",
    choice: g.choice,
    answer: sanitizeBlock(g.answer),
    words: g.words ? sanitizeBlock(g.words) : "-",
    question: sanitizeBlock(g.question),
    binds: g.binds ?? "-",
    session: g.session_id,
    tool_use: g.tool_use_id,
    created: new Date(g.created_at).toISOString(),
    expires: new Date(g.expires_at).toISOString(),
    verified: g.verified_at ? new Date(g.verified_at).toISOString() : "-",
    held: g.held_prompts > 0 ? `across ${g.held_prompts} background notice${g.held_prompts === 1 ? "" : "s"}` : "-",
    state: g.consumed_at !== null ? `used by ${g.consumed_by ?? "?"}` : g.voided_at !== null ? `voided: ${g.void_reason ?? "?"}` : g.expires_at <= now ? "expired" : "live",
  };
}

// --- the commands' side -----------------------------------------------------------------------

/**
 * `flowryn grant use <id>` passes its grant to the command it runs under this argument. It is not
 * a flag: the daemon refuses any argument a verb does not declare, so no CLI call can carry it.
 */
export const GRANT_ARG = "__grant";

/** The Claude leader session behind a call, or null for any other caller. */
export function claudeLeaderSession(ctx: Pick<HandlerCtx, "db" | "caller">): string | null {
  if (ctx.caller.role !== "leader" || !ctx.caller.session) return null;
  return getSession(ctx.db, ctx.caller.session)?.harness === "claude" ? ctx.caller.session : null;
}

/**
 * A command's prepare step: the chat-answer grant it would use, checked against Claude's
 * transcript, or null (another caller, no grant, or a confirmed prompt for the same command,
 * which wins). A grant for another choice of the same item refuses the command.
 */
export function prepareCaptainGrant(ctx: HandlerCtx, args: Args, ask: { item: string; choice: string; head?: string | null; discard?: DiscardFacts }, attempt: { action: ApprovalAction; task: string; allowRed?: string | null } | null): string | null {
  const named = stringArg(args, GRANT_ARG) ?? null;
  const session = claudeLeaderSession(ctx);
  if (!session) {
    if (named) throw new FlowrynError("role_refused", "only the Claude leader session that asked uses a chat-answer grant");
    return null;
  }
  if (!named && attempt && findAttempt(ctx.db, { session, action: attempt.action, task: attempt.task, now: ctx.now(), ...(attempt.allowRed !== undefined ? { allowRed: attempt.allowRed } : {}) })) return null;
  // The leader's own login's projects folder (docs/notes/2026-10-24-leader-scoping-and-vj.md); the implicit account keeps [grants].
  const projectsDir = sessionProjectsDir(ctx.config(), getSession(ctx.db, session)?.account ?? null, grantsConfig(ctx.config()).claude_projects_dir);
  return prepareGrant(ctx, { session, item: ask.item, choice: ask.choice, grantId: named, ...(ask.head !== undefined ? { head: ask.head } : {}), ...(ask.discard ? { discard: ask.discard } : {}) }, projectsDir);
}

/** Who answered, for an approval row or an event: you, through a chat answer the leader asked. */
export function grantActor(g: GrantRow): string {
  return `${process.env.USER || process.env.LOGNAME || "you"} (chat answer ${g.id}, leader ${g.session_id})`;
}
