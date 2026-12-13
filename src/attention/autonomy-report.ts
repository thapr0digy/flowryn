import type { Db } from "../db/db.ts";
import type { ScopeLens } from "../leader/scope.ts";
import { LEADER_AWAY_VIA } from "../lifecycle/decisions.ts";
import { taskTitle } from "../lifecycle/runs.ts";
import { autonomyLine, autonomyRenewRef, grantSpan, latestAutonomy, projectsOf, RENEW_NOTICE_MS, spanLabel, stampOf, type AutonomyRow } from "../policy/autonomy.ts";
import { sanitizeLine } from "../util/sanitize.ts";

/**
 * The morning report of unattended mode (docs/notes/2026-11-05-unattended-mode-one-9e.md): the
 * return brief's "Autonomous" section and `flowryn show autonomy`, one fixed template from the
 * event log and the records it points at: each review gate passed (page and spec), each
 * decision taken (question, choice, the worker's why), each merge (PR and commit) and each
 * parked task (why, and the command that moves it). Everything printed is sanitised.
 */

/** Lines per group; the rest is counted. */
export const MAX_AUTONOMY_LINES = 20;

interface Ev {
  task_id: string | null;
  payload: string;
  ts: number;
}

function events(db: Db, kind: string, since: number, until: number): Ev[] {
  return db.query("SELECT task_id, payload, ts FROM events WHERE kind = ?1 AND ts > ?2 AND ts <= ?3 ORDER BY seq").all(kind, since, until) as Ev[];
}

function payload(e: Ev): Record<string, unknown> {
  return JSON.parse(e.payload) as Record<string, unknown>;
}

function named(db: Db, taskId: string | null): string {
  if (!taskId) return "?";
  const title = taskTitle(db, taskId);
  return `${sanitizeLine(title, 60)}${title === taskId ? "" : ` (${taskId})`}`;
}

function group(heading: string, lines: string[]): string[] {
  if (lines.length === 0) return [`${heading}: none.`];
  const shown = lines.slice(0, MAX_AUTONOMY_LINES);
  return [`${heading} (${lines.length}):`, ...shown, ...(lines.length > shown.length ? [`+${lines.length - shown.length} more: flowryn show autonomy`] : [])];
}

/**
 * The renew offer for the latest grant, or null: once it has expired (for `shownFor` after), and
 * from RENEW_NOTICE_MS before its end for a grant longer than that. A line, never a question:
 * only the user's answer to `flowryn chat-question autonomy-renew:...` renews it.
 */
export function renewLine(db: Db, now: number, lens: Pick<ScopeLens, "project">, shownFor: number): string | null {
  const row = latestAutonomy(db);
  // A standing consent's grant comes back with the next away: nothing to renew.
  if (!row || row.from_consent || (row.ended_at !== null && row.end_reason !== "expired")) return null;
  if (!projectsOf(row).every((p) => lens.project(p))) return null;
  const span = grantSpan(row);
  const ends = stampOf(row.expires_at).replace("T", " ");
  const ask = `ask the user: flowryn chat-question ${autonomyRenewRef(row)} (then flowryn grant use <grant>)`;
  if (row.expires_at <= now) {
    return now - row.expires_at <= shownFor ? `Unattended mode ${row.id} ended at ${ends}. To renew it for ${spanLabel(span)} on the same projects, ${ask}.` : null;
  }
  if (span > RENEW_NOTICE_MS && row.expires_at - now <= RENEW_NOTICE_MS) return `Unattended mode ${row.id} ends at ${ends}. If the user wants it renewed for ${spanLabel(span)} from their answer on the same projects, ${ask}.`;
  return null;
}

/** The grants that were live at some point in the window. */
export function grantsIn(db: Db, since: number, until: number): AutonomyRow[] {
  return db.query("SELECT * FROM autonomy_grants WHERE started_at <= ?2 AND (ended_at IS NULL OR ended_at > ?1) ORDER BY started_at").all(since, until) as AutonomyRow[];
}

/** A parked gate's next step: the user's approve while it is open, else what became of it. */
function gateParkNext(db: Db, gateId: string, taskId: string | null): string {
  const gate = db.query("SELECT g.state, a.channel FROM gates g LEFT JOIN approvals a ON a.id = g.approval_id WHERE g.id = ?1").get(gateId) as { state: string; channel: string | null } | null;
  if (!gate || gate.state === "open") return `; pass or send back: flowryn approve ${taskId ?? "<task>"} --gate <stage>`;
  if (gate.state === "changes") return "; sent back since";
  return gate.channel === "autonomous" ? "; the leader passed it while you were away (Gates passed)" : "; passed since";
}

/**
 * The section for the window, or nothing when no grant was live in it. `lens` filters what a
 * scoped leader sees, as the rest of the brief does.
 */
export function autonomyLines(db: Db, input: { since: number; until: number; now: number; lens: ScopeLens }): string[] {
  const { since, until, lens } = input;
  const grants = grantsIn(db, since, until);
  if (grants.length === 0) return [];
  const mine = (e: Ev) => lens.task(e.task_id);
  const gates = events(db, "autonomy.gate_passed", since, until)
    .filter(mine)
    .map((e) => {
      const p = payload(e);
      const page = typeof p.review_url === "string" ? p.review_url : typeof p.page === "string" ? p.page : "no page";
      const spec = typeof p.spec_path === "string" ? `; spec ${sanitizeLine(p.spec_path, 200)}` : "";
      const by = p.by === "leader" ? " by the leader (your design review, judged while you were away)" : "";
      const why = typeof p.rationale === "string" && p.rationale ? `; why: ${sanitizeLine(p.rationale, 160)}` : "";
      return `- ${named(db, e.task_id)}: ${sanitizeLine(String(p.stage ?? "?"), 30)} review ${sanitizeLine(String(p.gate ?? "?"), 12)} passed${by}; page ${sanitizeLine(page, 200)}${spec}${why}`;
    });
  const decided = events(db, "autonomy.decided", since, until)
    .filter(mine)
    .map((e) => {
      const p = payload(e);
      const d = db.query("SELECT id, question, answer, note, state, answered_by FROM decisions WHERE id = ?1").get(String(p.decision ?? "")) as { id: string; question: string; answer: string | null; note: string | null; state: string; answered_by: string | null } | null;
      if (!d) return `- [${sanitizeLine(String(p.decision ?? "?"), 12)}] ${named(db, e.task_id)} → ${sanitizeLine(String(p.choice ?? "?"), 60)}`;
      const changed = d.answered_by === "captain" ? `; the user changed it to ${sanitizeLine(d.answer ?? "?", 60)}` : `; undo: flowryn decide ${d.id} <choice> --by captain`;
      const why = d.note?.trim() || "no reason given";
      const rule = typeof p.rule === "string" ? `; was ${Array.isArray(p.classes) ? sanitizeLine(p.classes.map(String).join(", "), 60) : "protected"}, decided by the ${sanitizeLine(p.rule, 30)} rule` : "";
      return `- [${d.id}] ${named(db, e.task_id)}: "${sanitizeLine(d.question, 100)}" → ${sanitizeLine(String(p.choice ?? "?"), 60)}; why: ${sanitizeLine(why, 120)}${rule}${changed}`;
    });
  const merges = (
    db
      .query(
        `SELECT m.task_id, m.pr_url, m.head_sha, m.state, m.merge_sha FROM merges m JOIN approvals a ON a.id = m.approval_id
         WHERE a.channel = 'autonomous' AND m.requested_at > ?1 AND m.requested_at <= ?2 ORDER BY m.requested_at`,
      )
      .all(since, until) as { task_id: string; pr_url: string; head_sha: string; state: string; merge_sha: string | null }[]
  )
    .filter((m) => lens.task(m.task_id))
    .map((m) => `- ${named(db, m.task_id)}: ${sanitizeLine(m.pr_url, 200)} ${m.merge_sha ? `merged as ${m.merge_sha.slice(0, 12)}` : `${m.state} at ${m.head_sha.slice(0, 12)}`}`);
  const parkEvents = events(db, "autonomy.parked", since, until).filter(mine);
  const lastParkOfGate = new Map(parkEvents.flatMap((e) => (typeof payload(e).gate === "string" ? [[payload(e).gate as string, e] as const] : [])));
  const parked = parkEvents
    .filter((e) => typeof payload(e).gate !== "string" || lastParkOfGate.get(payload(e).gate as string) === e)
    .map((e) => {
      const p = payload(e);
      const what = typeof p.decision === "string" ? p.decision : typeof p.gate === "string" ? p.gate : "?";
      const d = typeof p.decision === "string" ? (db.query("SELECT state, answer, answered_via FROM decisions WHERE id = ?1").get(p.decision) as { state: string; answer: string | null; answered_via: string | null } | null) : null;
      const answered = d?.answered_via === LEADER_AWAY_VIA ? `; the leader answered ${sanitizeLine(d.answer ?? "?", 60)} while you were away (Decided for you)` : "; answered since";
      const next = typeof p.decision === "string" ? (d?.state === "open" ? `; answer: flowryn decide ${p.decision} <choice> --by captain` : answered) : gateParkNext(db, String(p.gate ?? ""), e.task_id);
      return `- ${named(db, e.task_id)} on ${sanitizeLine(what, 12)}: ${sanitizeLine(String(p.why ?? "?"), 160)}${next}`;
    });
  return [
    `Autonomous (${grants.map((g) => autonomyLine(g, input.now, lens)).join("; ")}):`,
    ...group("Gates passed", gates),
    ...group("Decided", decided),
    ...group("Merged", merges),
    ...group("Parked", parked),
    // After what it did: the offer to renew, when the window's own last grant expired.
    ...[grants.at(-1)?.id === latestAutonomy(db)?.id ? renewLine(db, input.now, lens, Number.POSITIVE_INFINITY) : null].filter((l): l is string => l !== null),
  ];
}
