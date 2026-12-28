/**
 * Structured briefs (docs/notes/2026-11-05-workers-get-rich-hx.md). A ship's
 * or a scout's dispatched body, a stage handoff, a design stage's build
 * spec and a scout's report are Markdown documents with fixed `## ` sections. This is the plain
 * parser that checks them: no model, only headings, bodies and placeholders.
 */

export type DocKind = "ship" | "scout" | "handoff" | "spec" | "report";

interface SectionDef {
  /** The heading as the template writes it. */
  title: string;
  /** Other headings accepted for it, normalized. */
  aliases?: string[];
  /** "None: <reason>" is a valid body (a docs-only change has no threat surface). */
  noneOk?: boolean;
}

const SHIP: SectionDef[] = [
  { title: "Intent", aliases: ["user's intent", "users intent", "the user's intent", "captain's intent"] },
  { title: "Context", aliases: ["context and sources"] },
  { title: "Requirements" },
  { title: "Constraints" },
  { title: "Security", aliases: ["security bar"], noneOk: true },
  { title: "Out of scope", aliases: ["non-goals"], noneOk: true },
  { title: "Verification", aliases: ["definition of done"] },
];

const SCOUT: SectionDef[] = [
  { title: "Intent", aliases: ["user's intent", "users intent", "the user's intent", "captain's intent"] },
  { title: "Context", aliases: ["context and sources"] },
  { title: "Questions", aliases: ["what the report must answer"] },
  { title: "Out of scope", aliases: ["non-goals"], noneOk: true },
];

const HANDOFF: SectionDef[] = [
  { title: "Done", aliases: ["what was done"], noneOk: true },
  { title: "Deviations", aliases: ["deviations from the spec"], noneOk: true },
  { title: "Risks", aliases: ["open risks"], noneOk: true },
];

const SPEC: SectionDef[] = [
  { title: "Approach" },
  { title: "Files and interfaces" },
  { title: "Data and schema", noneOk: true },
  { title: "Error handling" },
  { title: "Security", noneOk: true },
  { title: "Test plan" },
  { title: "Rejected alternatives", noneOk: true },
];

/** A scout's report (docs/notes/2026-11-22-phase-reports-the-3k.md): reportProblems adds its size rules. */
const REPORT: SectionDef[] = [{ title: "Short answer" }];

export const DOC_SECTIONS: Readonly<Record<DocKind, readonly SectionDef[]>> = { ship: SHIP, scout: SCOUT, handoff: HANDOFF, spec: SPEC, report: REPORT };

export interface Section {
  heading: string;
  body: string;
}

export function normalizeHeading(heading: string): string {
  return heading
    .toLowerCase()
    .replace(/[’`]/g, "'")
    .replace(/[*_:]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** A section with the index of its heading line. */
interface PlacedSection extends Section {
  line: number;
}

function scanSections(markdown: string): PlacedSection[] {
  const sections: PlacedSection[] = [];
  let current: PlacedSection | null = null;
  let fence: string | null = null;
  for (const [index, line] of markdown.split(/\r?\n/).entries()) {
    const fenceMark = /^\s{0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (fenceMark) {
      if (fence === null) fence = fenceMark[0]!;
      else if (fenceMark[0] === fence) fence = null;
    }
    const heading = fence === null && !fenceMark ? /^##\s+(.+?)\s*#*\s*$/.exec(line) : null;
    if (heading) {
      current = { heading: heading[1]!, body: "", line: index };
      sections.push(current);
      continue;
    }
    if (current) current.body += `${line}\n`;
  }
  return sections.map((s) => ({ ...s, body: s.body.trim() }));
}

/** The `## ` sections of a Markdown document, in order; a heading inside a fenced code block is text. */
export function parseSections(markdown: string): Section[] {
  return scanSections(markdown).map(({ heading, body }) => ({ heading, body }));
}

/** A template slot left as it was: a line that is wholly `{{...}}` (code with braces inside a line is text). */
export const PLACEHOLDER = /^\s*\{\{[^\n]*\}\}\s*$/m;
export const ONLY_TODO = /^(?:todo|tbd|tba|fixme|\.\.\.|…|-)\.?$/i;
const NONE_WITH_REASON = /^none\s*[:.—-]\s*\S/i;

/** A bug fix's extra handoff section (src/lifecycle/repro.ts), normalized: it holds program output and has its own check. */
export const REPRO_HEADING = "repro";

function sectionFor<S extends Section>(def: SectionDef, sections: S[]): S | undefined {
  const names = new Set([normalizeHeading(def.title), ...(def.aliases ?? []).map(normalizeHeading)]);
  return sections.find((s) => names.has(normalizeHeading(s.heading)));
}

/** Text in a section once its sub-headings and list markers are set aside. */
function substance(body: string): string {
  return body
    .split("\n")
    .filter((l) => !/^\s*#{3,}\s/.test(l))
    .join(" ")
    .replace(/^[\s>*+-]+/gm, "")
    .trim();
}

/**
 * Every problem with a document of this kind, one line each, in section order;
 * empty when it passes. A missing, empty or placeholder section is a problem;
 * a section that may be none must still say why ("None: docs only").
 */
export function docProblems(kind: DocKind, markdown: string): string[] {
  const sections = parseSections(markdown);
  const problems: string[] = [];
  const missing: string[] = [];
  for (const def of DOC_SECTIONS[kind]) {
    const found = sectionFor(def, sections);
    if (!found) {
      missing.push(def.title);
      continue;
    }
    const text = substance(found.body);
    if (text.length === 0) problems.push(`section "${def.title}" is empty`);
    else if (PLACEHOLDER.test(found.body)) problems.push(`section "${def.title}" still holds a template placeholder`);
    else if (ONLY_TODO.test(text)) problems.push(`section "${def.title}" says only "${text}"; write it`);
    else if (/^none\.?$/i.test(text)) {
      if (!def.noneOk || kind !== "handoff") problems.push(def.noneOk ? `section "${def.title}" says none: say why ("None: <reason>")` : `section "${def.title}" cannot be none`);
    } else if (NONE_WITH_REASON.test(text) && !def.noneOk) problems.push(`section "${def.title}" cannot be none`);
  }
  const required = new Set(DOC_SECTIONS[kind].flatMap((d) => [d.title, ...(d.aliases ?? [])].map(normalizeHeading)));
  for (const extra of sections) {
    const heading = normalizeHeading(extra.heading);
    if (!required.has(heading) && heading !== REPRO_HEADING && PLACEHOLDER.test(extra.body)) problems.push(`section "${extra.heading}" still holds a template placeholder: fill it or drop the section`);
  }
  if (missing.length > 0) problems.unshift(`missing section${missing.length === 1 ? "" : "s"}: ${missing.map((m) => `## ${m}`).join(", ")}`);
  return problems;
}

/** A report's `## Short answer` holds at most this many non-blank lines; a report this short needs none. */
export const REPORT_SHORT_ANSWER_LINES_MAX = 15;
/** The most a report's first screen (start to the end of the section after its short answer) may weigh, in UTF-8 bytes. */
export const REPORT_FIRST_SCREEN_BYTES_MAX = 6 * 1024;

function nonBlankLines(text: string): number {
  return text.split(/\r?\n/).filter((l) => l.trim() !== "").length;
}

/**
 * Every problem with a scout's report, one line each naming the rule; empty
 * when it passes (docs/notes/2026-11-22-phase-reports-the-3k.md). The leader
 * reads a report in a minute: a `## Short answer` of at most 15 lines, and a
 * first screen (the start through the section after the short answer, such
 * as a proposals table) of at most 6 KB; evidence goes in linked files. A
 * report of 15 lines or fewer is its own short answer and needs no heading.
 */
export function reportProblems(markdown: string): string[] {
  const sections = scanSections(markdown);
  const found = sectionFor(REPORT[0]!, sections);
  if (!found) {
    if (nonBlankLines(markdown) <= REPORT_SHORT_ANSWER_LINES_MAX) return firstScreenProblems(markdown, "the report");
    return [`no "## Short answer" section: a report over ${REPORT_SHORT_ANSWER_LINES_MAX} lines opens with one of at most ${REPORT_SHORT_ANSWER_LINES_MAX} lines`];
  }
  const problems = docProblems("report", markdown);
  const lines = nonBlankLines(found.body);
  if (lines > REPORT_SHORT_ANSWER_LINES_MAX) problems.push(`"## Short answer" is ${lines} lines: keep it to ${REPORT_SHORT_ANSWER_LINES_MAX} or fewer and move the rest to linked evidence files`);
  const end = sections[sections.indexOf(found) + 2]?.line;
  const firstScreen = end === undefined ? markdown : markdown.split(/(?<=\n)/).slice(0, end).join("");
  return [...problems, ...firstScreenProblems(firstScreen, 'the first screen (the start through the section after "## Short answer")')];
}

function firstScreenProblems(text: string, what: string): string[] {
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes <= REPORT_FIRST_SCREEN_BYTES_MAX) return [];
  return [`${what} is ${bytes} bytes: keep it to ${REPORT_FIRST_SCREEN_BYTES_MAX} (6 KB) and move evidence into linked files`];
}

/** The kind of brief a dispatch of this task kind must carry, or null when none is checked. */
export function briefKindFor(kind: string): DocKind | null {
  return kind === "ship" ? "ship" : kind === "scout" ? "scout" : null;
}
