import { askedItems, byValidator, changedDesignGates } from "../claims/carried.ts";
import type { Db } from "../db/db.ts";
import { plural } from "../util/plural.ts";
import { roundFindings, roundLenses, type RoundRow } from "./store.ts";

/**
 * Whether a panel pays off, per project, for `flowryn timings`. Plain counting over panel_rounds, panel_lenses,
 * panel_findings and gates; a lens whose findings are all answered not-a-problem, or that finds nothing, is the one
 * to trim or to give `when_changed` globs.
 * - The design panel (docs/notes/2026-11-29-phase-findings-travel-24.md): the designs it read, each lens's findings
 *   and how the designer answered them, and what a person still sent back at the design review after the panel.
 * - The review panel of a change (docs/notes/2026-12-23-review-panels-run-hs.md): the changes it read, and per lens
 *   the rounds it ran, skipped, and raised a finding in by severity, with its spend.
 */

export interface LensTally {
  lens: string;
  /** Rounds this lens read to the end. */
  read: number;
  /** Rounds it did not report in (failed or cancelled). */
  failed: number;
  /** Rounds it did not run in, as the change touched no file its `when_changed` names. */
  skipped: number;
  /** Rounds in which its own reply raised at least one finding, and at least one of each severity (before merging). */
  rounds_with: { any: number; blocker: number; major: number; minor: number };
  findings: number;
  fixed: number;
  not_a_problem: number;
  unanswered: number;
  /** What its calls cost, in USD, rounded to the cent. */
  cost_usd: number;
}

export interface DesignPanelReport {
  designs: string;
  lenses: LensTally[];
  gate: string;
}

export interface ReviewPanelReport {
  changes: string;
  lenses: LensTally[];
}

/**
 * Settled rounds of the project created at or after `since`, oldest first: the design panel's, or a change's. A round
 * settled before it was prepared (a small change, an empty or unreadable diff) has no head and is left out: no lens was asked.
 */
function settledRounds(db: Db, project: string, since: number, design: boolean): RoundRow[] {
  return db
    .query(
      `SELECT r.* FROM panel_rounds r JOIN task_policy p ON p.task_id = r.task_id
       WHERE p.project_id = ?1 AND (r.design IS NOT NULL) = ?3 AND r.state = 'settled' AND r.head_sha IS NOT NULL AND r.created_at >= ?2
       ORDER BY r.created_at, r.id`,
    )
    .all(project, since, design ? 1 : 0) as RoundRow[];
}

function parsedList(json: string | null): unknown[] {
  try {
    const list = JSON.parse(json ?? "[]") as unknown;
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

const severityOf = (finding: unknown): unknown => (typeof finding === "object" && finding !== null ? (finding as { severity?: unknown }).severity : null);

/** Each reviewer lens's tally over the rounds, by lens name. A lead and the checker are not reviewers and are left out. */
function lensTallies(db: Db, rounds: readonly RoundRow[]): LensTally[] {
  const tallies = new Map<string, LensTally>();
  const tally = (lens: string): LensTally => {
    const found = tallies.get(lens) ?? { lens, read: 0, failed: 0, skipped: 0, rounds_with: { any: 0, blocker: 0, major: 0, minor: 0 }, findings: 0, fixed: 0, not_a_problem: 0, unanswered: 0, cost_usd: 0 };
    tallies.set(lens, found);
    return found;
  };
  for (const round of rounds) {
    for (const l of roundLenses(db, round.id)) {
      if (l.role !== "reviewer") continue;
      const t = tally(l.lens);
      t.cost_usd += l.cost_usd ?? 0;
      if (l.state === "skipped") t.skipped++;
      else if (l.state === "failed" || l.state === "cancelled") t.failed++;
      if (l.state !== "done") continue;
      t.read++;
      const severities = new Set(parsedList(l.findings).map(severityOf));
      if (severities.size > 0) t.rounds_with.any++;
      for (const s of ["blocker", "major", "minor"] as const) if (severities.has(s)) t.rounds_with[s]++;
    }
    // A finding two lenses both raised counts for each: either alone would have caught it.
    for (const f of roundFindings(db, round.id)) {
      for (const lens of parsedList(f.lenses).map(String)) {
        const t = tally(lens);
        t.findings++;
        if (f.answer === "fixed") t.fixed++;
        else if (f.answer === "not-a-problem") t.not_a_problem++;
        else t.unanswered++;
      }
    }
  }
  return [...tallies.values()].map((t) => ({ ...t, cost_usd: Math.round(t.cost_usd * 100) / 100 })).toSorted((a, b) => a.lens.localeCompare(b.lens));
}

/** "; 2 lens calls did not report", or "" when every call reported. */
function failedClause(lenses: readonly LensTally[]): string {
  const failed = lenses.reduce((n, t) => n + t.failed, 0);
  return failed > 0 ? `; ${plural(failed, "lens call")} did not report` : "";
}

/** The project's design panel tally since `since`; null when no design round settled in the window. */
export function designPanelReport(db: Db, project: string, since: number): DesignPanelReport | null {
  const rounds = settledRounds(db, project, since, true);
  if (rounds.length === 0) return null;
  const lenses = lensTallies(db, rounds);
  const tasks = new Set(rounds.map((r) => r.task_id));
  const designs = `${plural(tasks.size, "design")} read by the panel (${plural(rounds.length, "round")})${failedClause(lenses)}`;
  return { designs, lenses, gate: gateLine(db, rounds) };
}

/** The project's review panel tally since `since`: the rounds prepared for its lenses; null when none settled in the window. */
export function reviewPanelReport(db: Db, project: string, since: number): ReviewPanelReport | null {
  const rounds = settledRounds(db, project, since, false);
  if (rounds.length === 0) return null;
  const lenses = lensTallies(db, rounds);
  const tasks = new Set(rounds.map((r) => r.task_id));
  const skipped = lenses.reduce((n, t) => n + t.skipped, 0);
  const changes = `${plural(tasks.size, "task")} reviewed by the panel (${plural(rounds.length, "round")})${skipped > 0 ? `; ${plural(skipped, "lens call", "lens calls")} skipped by when_changed` : ""}${failedClause(lenses)}`;
  return { changes, lenses };
}

/** What happened at the review each panel round's answers opened: passed, still open, or sent back (by a person, or by the gate validator); a pass a person reopened counts as sent back by them. */
function gateLine(db: Db, rounds: readonly RoundRow[]): string {
  const gated = rounds.filter((r) => r.gate_id !== null);
  const gateIds = new Set(gated.map((r) => r.gate_id!));
  const changed = [...new Set(gated.map((r) => r.task_id))].flatMap((task) => changedDesignGates(db, task)).filter((g) => gateIds.has(g.id));
  const byPerson = changed.filter((g) => !byValidator(g.by));
  const asks = byPerson.reduce((n, g) => n + askedItems(g.feedback).length, 0);
  const changedIds = new Set(changed.map((g) => g.id));
  const states = gated
    .filter((r) => !changedIds.has(r.gate_id!))
    .map((r) => (db.query("SELECT state FROM gates WHERE id = ?1").get(r.gate_id!) as { state: string } | null)?.state ?? "gone");
  const passed = states.filter((s) => s === "passed").length;
  const open = states.filter((s) => s === "open").length;
  const validator = changed.length - byPerson.length;
  return `${plural(gated.length, "design review")} opened after the panel: ${byPerson.length} sent back by a person (${plural(asks, "change")})${validator > 0 ? `, ${validator} by the gate validator` : ""}, ${passed} passed${open > 0 ? `, ${open} open` : ""}`;
}
