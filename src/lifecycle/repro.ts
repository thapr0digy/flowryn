import type { Db } from "../db/db.ts";
import { appendEvent } from "../db/events.ts";
import { normalizeHeading, ONLY_TODO, parseSections, PLACEHOLDER, REPRO_HEADING } from "./brief.ts";

/**
 * A bug fix shows its repro (docs/notes/2026-12-28-reproduce-first-fix.md): the handoff that ends a
 * flowryn-bug-fix stage carries a `## Repro` section with the command and its output before and after the fix, or
 * says why there is none. Plain code checks the shape and never runs the command; whether the output is honest is
 * not something it can tell, which is why the fails-before verify step stays.
 */

export const REPRO_STATED_KIND = "repro.stated";
export type ReproOutcome = "reproduced" | "not_reproduced" | "not_a_bug";

/** The three forms, as a refusal's hint gives them. */
export const REPRO_FORMS =
  'a ## Repro section: "Command:", then "Before:" and "After:" each followed by its output in a fenced block; or "Not reproduced: <what you tried>"; or "Not a bug: <what the task is>"';

const LABELS = ["Command", "Before", "After", "Not reproduced", "Not a bug"] as const;
type Label = (typeof LABELS)[number];
const LABEL_LINE = new RegExp(`^\\s*(?:[-*+]\\s+)?(?:\\*\\*)?(${LABELS.join("|")}):(?:\\*\\*)?[ \\t]*(.*)$`, "i");
/** A whole value that is still a slot from the forms above. */
const ANGLE_SLOT = /^<[^>]*>$/;

/** What follows a label: its words, and its first fenced block (`closed` false when the block never ends). */
interface Labelled {
  words: string;
  output: string | null;
  closed: boolean;
}

/** The section's labels, read outside fenced blocks only: output that holds "After:" is output. The first of each label counts. */
function readLabels(body: string): Map<Label, Labelled> {
  const found = new Map<Label, Labelled>();
  let current: Labelled | null = null;
  let fence: string | null = null;
  let block: string[] = [];
  for (const line of body.split("\n")) {
    const mark = /^\s{0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence !== null) {
      if (mark && mark[1]![0] === fence[0] && mark[1]!.length >= fence.length && mark[2]!.trim() === "") {
        if (current && current.output === null) Object.assign(current, { output: block.join("\n"), closed: true });
        fence = null;
      } else block.push(line);
      continue;
    }
    if (mark) {
      fence = mark[1]!;
      block = [];
      continue;
    }
    const label = LABEL_LINE.exec(line);
    if (label) {
      const name = LABELS.find((l) => l.toLowerCase() === label[1]!.toLowerCase())!;
      current = { words: label[2]!.trim(), output: null, closed: true };
      if (!found.has(name)) found.set(name, current);
    } else if (current && line.trim() !== "") current.words = `${current.words} ${line.trim()}`.trim();
  }
  if (fence !== null && current && current.output === null) Object.assign(current, { output: block.join("\n"), closed: false });
  return found;
}

function isBlank(words: string): boolean {
  return words.length === 0 || PLACEHOLDER.test(words) || ANGLE_SLOT.test(words) || ONLY_TODO.test(words) || /^none\b/i.test(words);
}

/** The labels of a handoff's `## Repro` section, or null when it has none (a heading inside a fenced block is text). */
function reproLabels(text: string): Map<Label, Labelled> | null {
  const section = parseSections(text).find((s) => normalizeHeading(s.heading) === REPRO_HEADING);
  return section ? readLabels(section.body) : null;
}

function outputProblem(label: "Before" | "After", found: Labelled | undefined): string | null {
  if (!found) return `## Repro has no "${label}:" line`;
  if (found.output === null) return `## Repro "${label}:" needs its output in a fenced block`;
  if (!found.closed) return `## Repro "${label}:" has a fenced block that never closes`;
  return found.output.trim() === "" ? `## Repro "${label}:" is empty; paste the output` : null;
}

/** Every problem with a handoff's `## Repro` section, one line each; empty when it passes. Plain parsing. */
export function reproProblems(text: string): string[] {
  const labels = reproLabels(text);
  if (labels === null) return ["missing section: ## Repro"];
  const reasons = (["Not reproduced", "Not a bug"] as const).filter((l) => labels.has(l));
  const reproduced = labels.has("Command") || labels.has("Before") || labels.has("After");
  if (reasons.length + (reproduced ? 1 : 0) === 0) return ["## Repro holds none of its three forms"];
  if (reasons.length + (reproduced ? 1 : 0) > 1) return ["## Repro mixes its forms; use one"];
  if (!reproduced) {
    const label = reasons[0]!;
    return isBlank(labels.get(label)!.words) ? [`## Repro "${label}:" gives no reason; write it`] : [];
  }
  const command = labels.get("Command");
  const [before, after] = [labels.get("Before"), labels.get("After")];
  const problems = [
    command === undefined ? '## Repro has no "Command:" line' : isBlank(command.words || command.output?.trim() || "") ? '## Repro "Command:" is empty; write it' : null,
    outputProblem("Before", before),
    outputProblem("After", after),
  ].filter((p) => p !== null);
  if (problems.length === 0 && before!.output!.trim() === after!.output!.trim()) problems.push('## Repro "Before:" and "After:" are the same output: the fix changed nothing it shows');
  return problems;
}

/** Which form a handoff that passed reproProblems used. */
export function reproOutcome(text: string): ReproOutcome {
  const labels = reproLabels(text);
  if (labels?.has("Not a bug")) return "not_a_bug";
  return labels?.has("Not reproduced") ? "not_reproduced" : "reproduced";
}

/** Record the outcome a handoff stated, never its output. Call inside the transaction that accepts the handoff. */
export function stateRepro(db: Db, run: { id: string; task_id: string }, stage: string, text: string, now: number): void {
  appendEvent(db, { source: "cli", kind: REPRO_STATED_KIND, runId: run.id, taskId: run.task_id, payload: { stage, outcome: reproOutcome(text) }, ts: now });
}

const OUTCOME_WORDS: Readonly<Record<ReproOutcome, string>> = {
  reproduced: "reproduced before the fix, gone after it (the worker's own output)",
  not_reproduced: "not reproduced; the build handoff says what was tried",
  not_a_bug: "not a bug, says the worker",
};

/** `flowryn show`'s line for the run's newest repro outcome; no field when none was stated. */
export function reproField(db: Db, runId: string): { repro?: string } {
  const row = db.query(`SELECT json_extract(payload, '$.outcome') AS outcome FROM events WHERE run_id = ?1 AND kind = '${REPRO_STATED_KIND}' ORDER BY seq DESC LIMIT 1`).get(runId) as { outcome: ReproOutcome } | null;
  return row ? { repro: OUTCOME_WORDS[row.outcome] } : {};
}
