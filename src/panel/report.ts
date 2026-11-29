import { askedItems, byValidator, changedDesignGates } from "../claims/carried.ts";
import type { Db } from "../db/db.ts";
import { roundFindings, roundLenses, type RoundRow } from "./store.ts";

/**
 * Whether the design panel pays off, per project (docs/notes/2026-11-29-phase-findings-travel-24.md): the designs
 * it read, each lens's findings and how the designer answered them, and what a person still sent back at the
 * design review after the panel had read it. Plain counting over panel_rounds, panel_lenses, panel_findings and
 * gates, for `flowryn timings`; a lens whose findings are all answered not-a-problem, or that finds nothing, is the
 * one to trim.
 */

export interface LensTally {
  lens: string;
  /** Rounds this lens read to the end. */
  read: number;
  /** Rounds it did not report in (failed or cancelled). */
  failed: number;
  findings: number;
  fixed: number;
  not_a_problem: number;
  unanswered: number;
}

export interface DesignPanelReport {
  designs: string;
  lenses: LensTally[];
  gate: string;
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

/** Settled design rounds of the project created at or after `since`, oldest first. */
function designRounds(db: Db, project: string, since: number): RoundRow[] {
  return db
    .query(
      `SELECT r.* FROM panel_rounds r JOIN task_policy p ON p.task_id = r.task_id
       WHERE p.project_id = ?1 AND r.design IS NOT NULL AND r.state = 'settled' AND r.created_at >= ?2
       ORDER BY r.created_at, r.id`,
    )
    .all(project, since) as RoundRow[];
}

function lensList(json: string): string[] {
  try {
    const lenses = JSON.parse(json) as unknown;
    return Array.isArray(lenses) ? lenses.map(String) : [];
  } catch {
    return [];
  }
}

/** The project's design panel tally since `since`; null when no design round settled in the window. */
export function designPanelReport(db: Db, project: string, since: number): DesignPanelReport | null {
  const rounds = designRounds(db, project, since);
  if (rounds.length === 0) return null;
  const tallies = new Map<string, LensTally>();
  const tally = (lens: string): LensTally => {
    const found = tallies.get(lens) ?? { lens, read: 0, failed: 0, findings: 0, fixed: 0, not_a_problem: 0, unanswered: 0 };
    tallies.set(lens, found);
    return found;
  };
  for (const round of rounds) {
    for (const l of roundLenses(db, round.id)) {
      if (l.is_lead === 1) continue;
      if (l.state === "done") tally(l.lens).read++;
      else if (l.state === "failed" || l.state === "cancelled") tally(l.lens).failed++;
    }
    // A finding two lenses both raised counts for each: either alone would have caught it.
    for (const f of roundFindings(db, round.id)) {
      for (const lens of lensList(f.lenses)) {
        const t = tally(lens);
        t.findings++;
        if (f.answer === "fixed") t.fixed++;
        else if (f.answer === "not-a-problem") t.not_a_problem++;
        else t.unanswered++;
      }
    }
  }
  const tasks = new Set(rounds.map((r) => r.task_id));
  const failedCalls = [...tallies.values()].reduce((n, t) => n + t.failed, 0);
  const designs = `${plural(tasks.size, "design")} read by the panel (${plural(rounds.length, "round")})${failedCalls > 0 ? `; ${plural(failedCalls, "lens call")} did not report` : ""}`;
  return { designs, lenses: [...tallies.values()].toSorted((a, b) => a.lens.localeCompare(b.lens)), gate: gateLine(db, rounds) };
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
