import type { Db } from "../db/db.ts";
import { requiredBodyLines } from "../leader/signal-fixes.ts";

/**
 * A Signal-fix task's PR body lines (docs/notes/2026-12-29-signal-s-fixable-yy.md): the worker is told
 * them up front (src/harness/contract-text.ts) and deliver refuses a PR without them
 * (src/lifecycle/delivery.ts). They come from the task's ledger rows (signal_fixes), so a task
 * without any is no Signal fix and owes no line.
 */

/** The PR body lines a Signal-fix task's PR must hold; empty for any other task. */
export function signalFixBodyLines(db: Db, taskId: string): string[] {
  const rows = db.query("SELECT package, from_version, to_version, major FROM signal_fixes WHERE task_id = ?1 ORDER BY id").all(taskId) as { package: string; from_version: string; to_version: string; major: number }[];
  if (rows.length === 0) return [];
  return requiredBodyLines({ packages: rows.map((r) => ({ package: r.package, from: [r.from_version], to: r.to_version })), major: rows.some((r) => r.major === 1) });
}

/** The required lines the body lacks: each must be a whole line of it (spaces at its end aside), as Signal reads it. */
export function missingBodyLines(body: string | null | undefined, required: readonly string[]): string[] {
  const lines = new Set((body ?? "").split(/\r?\n/).map((line) => line.trimEnd()));
  return required.filter((line) => !lines.has(line));
}
