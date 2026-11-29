import { DESIGN_SKILL, isVerifier, type WorkflowDef } from "../config/workflows.ts";
import type { Db } from "../db/db.ts";
import { QA_SKILL, stageSkill } from "../lifecycle/stages.ts";
import { sanitizeLine } from "../util/sanitize.ts";
import { MAX_CLAIM_CHARS } from "./extract.ts";

/**
 * Acceptance claims a task carries from its design (docs/notes/2026-11-29-phase-findings-travel-24.md): each
 * design-panel finding the designer answered fixed, and each change a reviewer sent back at the design review.
 * Plain code reads them from Flowryn's own records (panel_findings, gates) on every read, so the builder's task
 * file, the QA checklist rule and a verifier's round all see the same numbered list. Only the task's own design
 * counts: a plan's design spans phases, and its findings would ask every phase to prove work it did not do.
 */

export type CarriedSource = "design-panel" | "design-review";

export interface CarriedClaim {
  /** 1..N, design review asks first, then fixed panel findings: "design claim N" in the task file, the QA checklist and the verifier's claim text. */
  n: number;
  source: CarriedSource;
  /** "Design claim N (where it came from): what must hold", one line of at most MAX_CLAIM_CHARS. */
  text: string;
}

/** A task carries at most this many; `cut` says how many more its design produced. */
export const MAX_CARRIED = 20;
const FINDING_CHARS = 180;
const WHY_CHARS = 90;
/** A list item in a reviewer's words: "- ", "* ", "• ", "1. " or "1) ". */
const LIST_ITEM = /^\s*(?:[-*•]|\d{1,3}[.)])\s+(.*)$/;

interface FixedFinding {
  round_id: string;
  id: string;
  lenses: string;
  finding: string;
  why: string | null;
}

interface ChangedGate {
  id: string;
  run_id: string;
  stage: string;
  feedback: string;
  replaced_by: string | null;
  workflow: string;
}

/** Each design-panel finding the designer answered fixed, oldest round first, in finding order. */
function fixedFindings(db: Db, taskId: string): FixedFinding[] {
  return db
    .query(
      `SELECT f.round_id, f.id, f.lenses, f.finding, f.why FROM panel_findings f JOIN panel_rounds r ON r.id = f.round_id
       WHERE r.task_id = ?1 AND r.design IS NOT NULL AND f.answer = 'fixed'
       ORDER BY r.created_at, r.round_no, CAST(substr(f.id, 2) AS INTEGER)`,
    )
    .all(taskId) as FixedFinding[];
}

/**
 * The task's design review gates a reviewer sent back with words: a person's or the gate validator's `gate changes`,
 * a revival that carried the person's words, or a person's `gate reopen` of a review the validator or the evidence
 * gate passed (its words are in the gate.reopened event). A review closed by a promotion, or replaced without words,
 * asked nothing.
 */
export function changedDesignGates(db: Db, taskId: string): (ChangedGate & { by: string })[] {
  const rows = db
    .query(
      `SELECT g.id AS id, g.run_id, g.stage, g.feedback, g.replaced_by, r.workflow,
         (SELECT json_extract(e.payload, '$.by') FROM events e WHERE e.task_id = ?1 AND e.kind = 'gate.changes' AND json_extract(e.payload, '$.gate') = g.id LIMIT 1) AS by,
         COALESCE(g.closed_at, g.opened_at) AS at
       FROM gates g JOIN runs r ON r.id = g.run_id
       WHERE r.task_id = ?1 AND g.kind = 'review' AND g.state = 'changes' AND g.feedback IS NOT NULL
       UNION ALL
       SELECT g.id AS id, g.run_id, g.stage, json_extract(e.payload, '$.words') AS feedback, NULL AS replaced_by, r.workflow,
         json_extract(e.payload, '$.by') AS by, e.ts AS at
       FROM events e JOIN gates g ON g.id = json_extract(e.payload, '$.gate') JOIN runs r ON r.id = g.run_id
       WHERE e.task_id = ?1 AND e.kind = 'gate.reopened' AND r.task_id = ?1 AND g.kind = 'review' AND json_extract(e.payload, '$.words') IS NOT NULL
       ORDER BY at, id`,
    )
    .all(taskId) as (ChangedGate & { by: string | null })[];
  return rows
    .filter((g) => stageSkill(db, { id: g.run_id, workflow: g.workflow }, g.stage) === DESIGN_SKILL)
    .filter((g) => g.by !== null || (g.replaced_by !== null && g.feedback !== `replaced by run ${g.replaced_by}`))
    .map((g) => ({ ...g, by: g.by ?? "person (review revived)" }));
}

/** Whether a gate.changes `by` is the gate validator (a model), not a person or the leader relaying one. */
export function byValidator(by: string): boolean {
  return by.startsWith("validator ");
}

/** A reviewer's words as separate asks: each list item (wrapped lines joined) when the words are a list, else the words whole. */
export function askedItems(words: string): string[] {
  const items: string[] = [];
  let current: string[] | null = null;
  for (const line of words.split(/\r?\n/)) {
    const item = LIST_ITEM.exec(line);
    if (item) {
      if (current) items.push(current.join(" "));
      current = [item[1]!];
    } else if (current && line.trim() !== "") current.push(line.trim());
    else if (current) {
      items.push(current.join(" "));
      current = null;
    }
  }
  if (current) items.push(current.join(" "));
  const asks = items.map((i) => sanitizeLine(i, MAX_CLAIM_CHARS)).filter((i) => i.length > 0);
  if (asks.length > 0) return asks;
  const whole = sanitizeLine(words, MAX_CLAIM_CHARS);
  return whole.length > 0 ? [whole] : [];
}

function lensesOf(f: FixedFinding): string {
  try {
    const lenses = JSON.parse(f.lenses) as unknown;
    return Array.isArray(lenses) ? lenses.map(String).join("+") : "";
  } catch {
    return "";
  }
}

/** The claims the task's design produced, numbered 1..N, at most MAX_CARRIED: a reviewer's asks first, so the cap cuts panel findings first. */
export function carriedClaims(db: Db, taskId: string): { claims: CarriedClaim[]; cut: number } {
  const found: { source: CarriedSource; ref: string; body: string }[] = [];
  for (const g of changedDesignGates(db, taskId)) {
    const who = byValidator(g.by) ? "the gate validator" : "the reviewer";
    for (const ask of askedItems(g.feedback)) found.push({ source: "design-review", ref: `design review ${g.id}`, body: `the build does what ${who} asked: ${ask}` });
  }
  for (const f of fixedFindings(db, taskId)) {
    const lenses = lensesOf(f);
    const why = f.why ? `; the design's fix: ${sanitizeLine(f.why, WHY_CHARS)}` : "";
    found.push({ source: "design-panel", ref: `design panel ${f.round_id} ${f.id}${lenses ? `, ${lenses}` : ""}`, body: `the build does not have this problem: ${sanitizeLine(f.finding, FINDING_CHARS)}${why}` });
  }
  const claims = found.slice(0, MAX_CARRIED).map((c, i) => ({ n: i + 1, source: c.source, text: sanitizeLine(`Design claim ${i + 1} (${c.ref}): ${c.body}`, MAX_CLAIM_CHARS) }));
  return { claims, cut: Math.max(0, found.length - MAX_CARRIED) };
}

export type CheckedBy = "verifier" | "qa" | null;

/** Who checks the carried claims in a workflow: its verifier stage, else its QA stage (its checklist), else nobody after the build. */
export function claimsCheckedBy(def: Pick<WorkflowDef, "stages">): CheckedBy {
  if (def.stages.some(isVerifier)) return "verifier";
  return def.stages.some((s) => s.skill === QA_SKILL) ? "qa" : null;
}

/** The task file's section for the builder: the numbered claims and who checks them. Null with none. */
export function carriedSection(carried: { claims: readonly CarriedClaim[]; cut: number }, checkedBy: CheckedBy): string | null {
  if (carried.claims.length === 0) return null;
  const who =
    checkedBy === "verifier"
      ? "A verifier stage tries to disprove each one in the running app, beside the brief's own claims."
      : checkedBy === "qa"
        ? 'The QA stage checks each one: its checklist carries every claim as an item ending "(source: design claim N)".'
        : "No verifier or QA stage runs in this workflow: prove each one in your tests.";
  const more = carried.cut > 0 ? `\n(${carried.cut} more past these were not carried.)` : "";
  return `### Acceptance claims from the design (${carried.claims.length})\nEach design-panel finding answered fixed and each change sent back at the design review. Build so every one holds. ${who}\n${carried.claims.map((c) => `- ${c.text}`).join("\n")}${more}`;
}
