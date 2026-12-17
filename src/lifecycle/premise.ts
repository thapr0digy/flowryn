import type { Db } from "../db/db.ts";
import { appendEvent } from "../db/events.ts";
import { sanitizeBlock } from "../util/sanitize.ts";
import { normalizeHeading, ONLY_TODO, parseSections, PLACEHOLDER } from "./brief.ts";

/**
 * A repeat failure questions its premise (docs/notes/2026-12-17-a-repeat-failure-67.md). When a fix fails the same
 * gate again (a verify step after its send-back, the same red PR checks twice, a second review round with a major
 * finding), the leader's item asks what assumption both fixes shared, and the next send-back asks the worker to state
 * that assumption, test it with a run, and only then fix. Its next handoff must carry a `## Premise` section of four
 * labelled lines, or the call is refused. The existing repeat rules decide when; nothing here is a model's.
 */

export const PREMISE_QUESTION = "what assumption did both fixes share?";
export const PREMISE_ASKED_KIND = "premise.asked";
export const PREMISE_STATED_KIND = "premise.stated";
/** The labelled lines a `## Premise` section holds, in the order the worker writes them. */
export const PREMISE_LABELS = ["Premise", "Test", "Result", "Fix"] as const;
/** How much of a stated premise its event keeps: a last-stage handoff is checked, not kept, so the event is its record. */
const STATED_MAX_CHARS = 1024;

/** The one line an item or note gives a repeat: what failed again, and the question. */
export function repeatLine(what: string): string {
  return `${what} failed again after its fix: ${PREMISE_QUESTION}`;
}

/** The required section a repeat's send-back adds to the worker's text; `command` is how the worker comes back. */
export function premiseSection(what: string, command: string): string {
  return [
    `This is a repeat: ${what} failed again after a fix. Before another fix, find the assumption your last fix rested on and test it with a run.`,
    `Then ${command} with a handoff (--handoff-file; $FLOWRYN_BIN template handoff prints its shape) that adds a ## Premise section of four lines:`,
    "Premise: the assumption your last fix rested on",
    "Test: the command you ran to test it",
    "Result: what it showed",
    "Fix: the fix that follows",
    "Without it the call is refused.",
  ].join("\n");
}

/** Record that a send-back asked for the premise. Call inside the send-back's transaction. */
export function askPremise(db: Db, run: { id: string; task_id: string }, what: string, cause: "decline" | "panel", now: number): void {
  appendEvent(db, { source: "daemon", kind: PREMISE_ASKED_KIND, runId: run.id, taskId: run.task_id, payload: { what, cause }, ts: now });
}

/** What the run owes a premise for (its newest ask is not yet answered), or null. */
export function premiseOwed(db: Db, runId: string): string | null {
  const row = db
    .query(`SELECT kind, json_extract(payload, '$.what') AS what FROM events WHERE run_id = ?1 AND kind IN ('${PREMISE_ASKED_KIND}', '${PREMISE_STATED_KIND}') ORDER BY seq DESC LIMIT 1`)
    .get(runId) as { kind: string; what: unknown } | null;
  if (row?.kind !== PREMISE_ASKED_KIND) return null;
  return typeof row.what === "string" && row.what.length > 0 ? row.what : "your last fix's gate";
}

/** The `## Premise` section of a handoff, or null when it has none (a heading inside a fenced block is text). */
function premiseBody(text: string): string | null {
  return parseSections(text).find((s) => normalizeHeading(s.heading) === "premise")?.body ?? null;
}

/** Every problem with a handoff's `## Premise` section, one line each; empty when it passes. Plain parsing. */
export function premiseProblems(text: string): string[] {
  const body = premiseBody(text);
  if (body === null) return [`missing section: ## Premise (${PREMISE_LABELS.map((l) => `${l}:`).join(", ")})`];
  const problems: string[] = [];
  for (const label of PREMISE_LABELS) {
    const line = new RegExp(`^\\s*(?:[-*+]\\s+)?(?:\\*\\*)?${label}:(?:\\*\\*)?[ \\t]*(.*)$`, "im").exec(body);
    const value = line?.[1]?.trim() ?? null;
    if (value === null) problems.push(`## Premise has no "${label}:" line`);
    else if (value.length === 0 || PLACEHOLDER.test(value) || ONLY_TODO.test(value) || /^none\b/i.test(value)) problems.push(`## Premise "${label}:" is empty; write it`);
  }
  return problems;
}

/** Record the premise a handoff stated, answering the run's ask. Call inside the transaction that accepts the handoff. */
export function statePremise(db: Db, run: { id: string; task_id: string }, what: string, text: string, now: number): void {
  const premise = sanitizeBlock(premiseBody(text) ?? "").slice(0, STATED_MAX_CHARS);
  appendEvent(db, { source: "cli", kind: PREMISE_STATED_KIND, runId: run.id, taskId: run.task_id, payload: { what, premise }, ts: now });
}
