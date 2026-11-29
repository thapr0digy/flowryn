import type { Db } from "../db/db.ts";
import { shortDuration as span } from "../reconcile/waits.ts";
import { roundFindings, roundLenses, roundsOfTask, type FindingRow, type LensRow, type RoundRow } from "./store.ts";

/**
 * How review panels show (docs/notes/2026-11-28-phase-fan-out-p9.md): one fleet line per round that is still
 * reading or whose findings wait for the builder's answers, a task's rounds in `show`, and their spend in
 * the brief.
 */

/**
 * How far a round's lenses are: "2 of 4 lenses ended; running security 60s; waiting tests". With `now` each running lens
 * shows how long it has run (fleet); without it the text stays the same while lenses run (the stage's wait reason).
 */
export function lensSummary(lenses: readonly Pick<LensRow, "lens" | "state" | "started_at">[], now?: number): string {
  const ended = lenses.filter((l) => l.state === "done" || l.state === "failed" || l.state === "cancelled").length;
  const running = lenses.filter((l) => l.state === "running").map((l) => `${l.lens} ${now !== undefined && l.started_at !== null ? span(now - l.started_at) : ""}`.trim());
  const queued = lenses.filter((l) => l.state === "queued").map((l) => l.lens);
  return [`${ended} of ${lenses.length} lenses ended`, ...(running.length > 0 ? [`running ${running.join(", ")}`] : []), ...(queued.length > 0 ? [`waiting ${queued.join(", ")}`] : [])].join("; ");
}

/** Rounds reading now, and settled rounds of live runs still at that stage with unanswered findings. */
export function panelLines(db: Db, now: number, visible: (taskId: string) => boolean): string[] {
  const rows = db
    .query(
      `SELECT pr.* FROM panel_rounds pr JOIN runs r ON r.id = pr.run_id
       WHERE r.state NOT IN ('cleaned','failed','cancelled') AND (pr.state IN ('queued','running')
         OR (pr.state = 'settled' AND r.stage = pr.stage AND EXISTS (SELECT 1 FROM panel_findings f WHERE f.round_id = pr.id AND f.answer IS NULL)))
       ORDER BY pr.created_at, pr.id`,
    )
    .all() as RoundRow[];
  return rows
    .filter((r) => visible(r.task_id))
    .map((r) => {
      const where = `${r.task_id} review panel (${r.stage} r${r.round_no})`;
      if (r.state !== "settled") return `${where}: ${lensSummary(roundLenses(db, r.id), now)}`;
      const open = roundFindings(db, r.id).filter((f) => f.answer === null).length;
      return `${where}: ${open} finding${open === 1 ? "" : "s"} waiting for the builder's answers`;
    });
}

/** One finding as `show` and the worker's `stage show` list it: id, severity, file:line, lenses, text and its answer. */
export function findingLine(f: FindingRow, line: (text: string, max: number) => string): string {
  const answer = f.answer ? ` → ${f.answer}: ${line(f.why ?? "", 100)}` : " → unanswered";
  return `${f.id} ${f.severity} ${f.file}${f.line !== null ? `:${f.line}` : ""} [${(JSON.parse(f.lenses) as string[]).join(", ")}] ${line(f.finding, 500)}${answer}`;
}

/** A task's rounds for `show`, newest first: each lens's state, count and spend; each finding with its answer. */
export function panelView(db: Db, taskId: string, line: (text: string, max: number) => string): Record<string, unknown>[] {
  return roundsOfTask(db, taskId).map((r) => {
    const lenses = roundLenses(db, r.id).map((l) => {
      const found = l.state === "done" && l.findings && l.is_lead === 0 ? `, ${(JSON.parse(l.findings) as unknown[]).length} found` : "";
      const cost = l.cost_usd !== null ? `, $${l.cost_usd.toFixed(2)}` : "";
      const why = l.reason && l.state !== "done" ? ` (${line(l.reason, 80)})` : "";
      return `${l.lens}${l.is_lead === 1 ? " (lead)" : ""}: ${l.state}${found}${cost}${why}`;
    });
    const findings = roundFindings(db, r.id).map((f) => findingLine(f, line));
    return {
      round: `${r.id} · stage ${r.stage} r${r.round_no} · ${r.state}${r.head_sha ? ` at ${r.head_sha.slice(0, 7)}` : ""}${r.note ? ` · ${line(r.note, 100)}` : ""}`,
      lenses,
      findings,
      ...(r.dir ? { dir: r.dir } : {}),
    };
  });
}

/** `show`'s panels field: present only when the task had a round. */
export function panelsField(db: Db, taskId: string, line: (text: string, max: number) => string): { panels?: Record<string, unknown>[] } {
  const rounds = panelView(db, taskId, line);
  return rounds.length > 0 ? { panels: rounds } : {};
}

/** Lens calls that ended in the window, and their spend (the brief's spend line). */
export function panelSpend(db: Db, since: number, until: number, visible: (taskId: string) => boolean): { calls: number; usd: number } {
  const rows = db
    .query("SELECT r.task_id, l.cost_usd FROM panel_lenses l JOIN panel_rounds r ON r.id = l.round_id WHERE l.ended_at >= ?1 AND l.ended_at < ?2 AND l.state IN ('done','failed')")
    .all(since, until) as { task_id: string; cost_usd: number | null }[];
  const shown = rows.filter((r) => visible(r.task_id));
  return { calls: shown.length, usd: shown.reduce((sum, r) => sum + (r.cost_usd ?? 0), 0) };
}
