import { sanitizeLine } from "../util/sanitize.ts";

/**
 * The acceptance claims a verifier stage judges (docs/notes/2026-11-28-phase-adversarial-verifi-7e.md), taken
 * from the task's brief by plain code, so the verifier can neither skip one nor take the builder's word for
 * what "done" means. A ship brief's numbered `## Requirements` (or `## Acceptance`) items, and each clause of
 * the text after an `Acceptance:` to its paragraph's end (a plan phase's line). Fenced code is skipped.
 */

export type ClaimSource = "requirements" | "acceptance";

export interface ExtractedClaim {
  text: string;
  source: ClaimSource;
}

export const MAX_CLAIMS = 20;
export const MAX_CLAIM_CHARS = 300;

const HEADING = /^\s{0,3}#{1,6}\s+(.*?)\s*#*\s*$/;
const CLAIM_HEADING = /^(requirements|acceptance(\s+criteria)?)\b/i;
const NUMBERED = /^\s{0,3}\d{1,3}[.)]\s+(.*)$/;
/** "Acceptance:" at a line's start or after a sentence (a plan phase writes it inline), and what follows it. */
const ACCEPTANCE_LINE = /(?:^|[\s.;(])(?:\*\*)?acceptance(?:\s+criteria)?(?:\*\*)?\s*:(?:\*\*)?\s*(.*)$/i;
const FENCE = /^\s{0,3}(```|~~~)/;

/** The brief's claims, in order, deduplicated, each one line of at most MAX_CLAIM_CHARS; at most MAX_CLAIMS (`cut` says how many more there were). */
export function extractClaims(brief: string): { claims: ExtractedClaim[]; cut: number } {
  const found: ExtractedClaim[] = [];
  let inFence = false;
  let section: ClaimSource | null = null;
  let item: string[] | null = null;
  let paragraph: string[] | null = null;
  const endItem = (): void => {
    if (item) found.push({ text: item.join(" "), source: "requirements" });
    item = null;
  };
  const endParagraph = (): void => {
    if (paragraph) for (const clause of clauses(paragraph.join(" "))) found.push({ text: clause, source: "acceptance" });
    paragraph = null;
  };
  for (const line of brief.split(/\r?\n/)) {
    if (FENCE.test(line)) {
      endItem();
      endParagraph();
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const heading = HEADING.exec(line);
    if (heading) {
      endItem();
      endParagraph();
      section = CLAIM_HEADING.test(heading[1]!) ? "requirements" : null;
      continue;
    }
    if (line.trim() === "") {
      endItem();
      endParagraph();
      continue;
    }
    const acceptance = ACCEPTANCE_LINE.exec(line);
    if (acceptance) {
      endItem();
      endParagraph();
      paragraph = [acceptance[1]!];
      continue;
    }
    if (paragraph) {
      paragraph.push(line.trim());
      continue;
    }
    if (section === null) continue;
    const numbered = NUMBERED.exec(line);
    if (numbered) {
      endItem();
      item = [numbered[1]!];
      continue;
    }
    if (item) item.push(line.trim());
  }
  endItem();
  endParagraph();
  const seen = new Set<string>();
  const claims: ExtractedClaim[] = [];
  for (const c of found) {
    const text = sanitizeLine(c.text, MAX_CLAIM_CHARS);
    if (text.length === 0 || seen.has(text.toLowerCase())) continue;
    seen.add(text.toLowerCase());
    claims.push({ text, source: c.source });
  }
  return { claims: claims.slice(0, MAX_CLAIMS), cut: Math.max(0, claims.length - MAX_CLAIMS) };
}

/** An acceptance paragraph's clauses: split on semicolons and sentence ends, trailing full stops dropped. */
function clauses(text: string): string[] {
  return text
    .split(/;\s+|(?<=[.!?])\s+(?=[A-Z0-9`"(])/)
    .map((c) => c.trim().replace(/[.;]+$/, "").trim())
    .filter((c) => c.length > 0);
}
