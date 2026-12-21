import { tx, type Db } from "../db/db.ts";
import { appendEvent } from "../db/events.ts";
import { recordPlan, type PlanPhase } from "../lifecycle/plans.ts";
import { isDropped } from "../lifecycle/drop.ts";
import type { ProjectRow } from "../lifecycle/projects.ts";
import { TASK_ENDED } from "../lifecycle/runs.ts";
import { CHECKS_HEADING, CORRECT_SKILL_NAME, STALE_HEADING } from "../skills/correct.ts";
import { redactSecrets } from "../util/redact.ts";
import { sanitizeLine } from "../util/sanitize.ts";
import { parseEnforcers, provenCommits, splitRow } from "../verify/laws.ts";
import { MAIN_CI_EVENT } from "../watch/main-ci.ts";

/**
 * Corrections become checks (docs/notes/2026-11-22-phase-corrections-become-7t.md; plan p104,
 * proposal 9). Once a week the upkeep pass reads, per project, the corrections people made: the
 * user's answers to questions (`answered_by = captain`), the leader's and your own steers (not a
 * relay: a hold, a release or `steer --relay`, which correct nothing), the
 * user's words on review pages, review gates sent back with changes, and the lessons the leader
 * recorded from the user's chat corrections (`flowryn learn --correction`, new or confirmed again). A project
 * with at least CORRECTIONS_MIN of them gets one scout: a one-phase plan of workflow `corrections`
 * whose shared brief is that list. Its stage carries the correct skill. Grouping words into
 * mistake classes is judgement, so a model does that; everything else is plain code: the
 * gathering, the weekly timer, and the filing of the report's `## Checks to ship` entries as ships,
 * each of which must cite at least two ids from the list it was given and propose its laws row.
 *
 * Between weekly passes (docs/notes/2026-11-27-phase-corrections-become-jx.md), `classPass` files
 * the scout as soon as two corrections look like one class (repeatedClass: plain word overlap, or
 * a lesson confirmed again, which counts as two). Each scout's list starts where the project's
 * last scout's ended, with any older correction of the week a new one repeats. The
 * weekly pass also files, once per project, a sweep of its lessons into law, fact or stale.
 *
 * A break on main is a correction too (mainBreaksOf): the red CI results on a project's main
 * (`main_ci.result`) and the fixes filed for main (`dispatch --fixes-main`, `main.fix_filed`), read
 * as breaks, each counted once from its first red result until its red jobs are green again.
 */

export const CORRECTIONS_WINDOW_MS = 7 * 24 * 60 * 60_000;
/** A mistake class needs two corrections, so a project with fewer has nothing to group. */
export const CORRECTIONS_MIN = 2;
/** At most this many ships from one scout's report. */
export const CORRECTIONS_MAX_SHIPS = 5;
/** The plans' filed_by: only a scout of such a plan may file ships from its report. */
export const CORRECTIONS_FILER = "daemon (weekly corrections scout)";
/** The one-time learnings sweep's plans: each project's lessons sorted into law, fact or stale. */
export const SWEEP_FILER = "daemon (learnings sweep)";
export const CORRECTIONS_WORKFLOW = "corrections";
/** The checks a scout files: a test, lint or doc rule, never a screen, so the built-in `auto` workflow, not the project's default (which may be a design-review UI flow). */
export const FILED_CHECK_WORKFLOW = "auto";
export const CORRECTIONS_PASS_KIND = "corrections.pass";
/** A scout filed between weekly passes because a class reached two corrections. */
export const CORRECTIONS_CLASS_KIND = "corrections.class";
export const CORRECTIONS_SHIPS_KIND = "corrections.ships_filed";
/** A sweep scout's report: each listed lesson's bucket, recorded once. */
export const LEARNINGS_SWEPT_KIND = "learnings.swept";
/** One correction's words in the list, after sanitising. */
const TEXT_MAX = 600;
/** The newest this many per project; a busier week is cut from the oldest end, and the list says so. */
const LIST_MAX = 150;
const TITLE_MAX = 120;
/** A refused entry's title in the report-ready line: enough to tell entries apart, short enough to keep the reasons readable. */
const REFUSED_TITLE_MAX = 60;
/** A ship's own words from the report: generous, under the backlog's body cap with the footer. */
const SHIP_BODY_MAX = 3_000;
/** A ship filed as a fix for a break on main (`dispatch --fixes-main`): `{project, task, title, broke, by}`. */
export const MAIN_FIX_EVENT = "main.fix_filed";
/** An evidence id as the list prints it: a decision, a steer, a lesson, a send-back gate, a review-page message (gate.seq), or a break on main (its event's seq). */
const EVIDENCE_ID = /^(?:[qk]\d+|m\d+|l\d+|g\d+(?:\.\d+)?|e\d+)$/;
const LIST_LINE = /^- ([a-z]\d+(?:\.\d+)?) · ([^·]+) · /;
/** An entry's labelled lines; an entry must say more than these. */
const FIELD_LINE = /^(?:evidence|enforcer|past mistake|law):/i;

export type CorrectionSource = "answer" | "steer" | "page" | "send-back" | "lesson" | "main-ci" | "main-fix";

export interface Correction {
  id: string;
  source: CorrectionSource;
  at: number;
  task: string | null;
  text: string;
  /** A lesson learned again in the window: one correction made twice, a class by itself. */
  again?: true;
  /** A break on main: the words compared for a class (failing job and test names, the fix's words), not the line's framing. */
  names?: string;
  /** A break on main: its red checks (jobs). Two breaks of one job are one class. */
  checks?: string[];
}

function clean(text: string): string {
  return sanitizeLine(redactSecrets(text), TEXT_MAX);
}

/** The corrections made in a project in [since, until), oldest first. */
export function correctionsOf(db: Db, project: string, since: number, until: number): Correction[] {
  const out: Correction[] = [];
  const answers = db
    .query(
      `SELECT d.id, d.task_id, d.question, d.answer, d.note, d.answered_at FROM decisions d JOIN task_policy tp ON tp.task_id = d.task_id
       WHERE tp.project_id = ?1 AND d.answered_by = 'captain' AND d.answered_at >= ?2 AND d.answered_at < ?3`,
    )
    .all(project, since, until) as { id: string; task_id: string; question: string; answer: string | null; note: string | null; answered_at: number }[];
  for (const d of answers) {
    const words = `${sanitizeLine(d.question, 200)} → ${d.answer ?? "-"}${d.note ? `: ${d.note}` : ""}`;
    out.push({ id: d.id, source: "answer", at: d.answered_at, task: d.task_id, text: clean(words) });
  }
  const steers = db
    .query(
      `SELECT m.id, m.body, m.created_at, r.task_id FROM events e JOIN messages m ON m.id = json_extract(e.payload, '$.steer')
       JOIN runs r ON r.id = m.run_id JOIN task_policy tp ON tp.task_id = r.task_id
       WHERE e.kind = 'steer.created' AND e.ts >= ?2 AND e.ts < ?3 AND json_extract(e.payload, '$.by') IN ('leader', 'human')
         AND json_extract(e.payload, '$.relay') IS NULL AND tp.project_id = ?1
         AND NOT EXISTS (SELECT 1 FROM events h WHERE h.kind IN ('run.held', 'run.released') AND h.run_id = m.run_id AND json_extract(h.payload, '$.steer') = m.id)`,
    )
    .all(project, since, until) as { id: string; body: string; created_at: number; task_id: string }[];
  for (const s of steers) out.push({ id: s.id, source: "steer", at: s.created_at, task: s.task_id, text: clean(s.body) });
  const pages = db
    .query(
      `SELECT rm.gate_id, rm.seq, rm.body, rm.created_at, r.task_id FROM review_messages rm JOIN gates g ON g.id = rm.gate_id
       JOIN runs r ON r.id = g.run_id JOIN task_policy tp ON tp.task_id = r.task_id
       WHERE rm.author = 'user' AND rm.created_at >= ?2 AND rm.created_at < ?3 AND tp.project_id = ?1`,
    )
    .all(project, since, until) as { gate_id: string; seq: number; body: string; created_at: number; task_id: string }[];
  for (const p of pages) out.push({ id: `${p.gate_id}.${p.seq}`, source: "page", at: p.created_at, task: p.task_id, text: clean(p.body) });
  // A review gate sent back with the user's words; a merge gate's changes are failed checks, already enforced.
  const sendBacks = db
    .query(
      `SELECT g.id, g.feedback, g.closed_at, r.task_id FROM gates g JOIN runs r ON r.id = g.run_id JOIN task_policy tp ON tp.task_id = r.task_id
       WHERE g.kind = 'review' AND g.state = 'changes' AND g.replaced_by IS NULL AND g.feedback IS NOT NULL AND g.feedback <> 'promoted to a ship'
         AND g.closed_at >= ?2 AND g.closed_at < ?3 AND tp.project_id = ?1`,
    )
    .all(project, since, until) as { id: string; feedback: string; closed_at: number; task_id: string }[];
  for (const g of sendBacks) out.push({ id: g.id, source: "send-back", at: g.closed_at, task: g.task_id, text: clean(g.feedback) });
  // A lesson confirmed again is the same correction made once more: the strongest sign of a class.
  const lessons = db
    .query(
      `SELECT id, text, created_at, reinforced_at FROM learnings
       WHERE project = ?1 AND correction = 1 AND (archive_reason IS NULL OR archive_reason NOT IN ('unlearned', 'replaced'))
         AND ((created_at >= ?2 AND created_at < ?3) OR (reinforced_at > created_at AND reinforced_at >= ?2 AND reinforced_at < ?3))`,
    )
    .all(project, since, until) as { id: number; text: string; created_at: number; reinforced_at: number }[];
  for (const l of lessons) {
    const again = l.reinforced_at > l.created_at && l.reinforced_at >= since;
    const text = clean(l.text);
    out.push(again ? { id: `l${l.id}`, source: "lesson", at: l.reinforced_at, task: null, text, again: true } : { id: `l${l.id}`, source: "lesson", at: l.created_at, task: null, text });
  }
  out.push(...mainBreaksOf(db, project, since, until));
  return out.toSorted((a, b) => a.at - b.at || a.id.localeCompare(b.id));
}

/** The runner's label on a failing line (src/forge/failure-signature.ts): the same in every break, so not part of its words. */
const RUNNER_LABEL = /^(?:FAIL|FAILED|fail|not ok) /;
/** A failing job's or test's name, the fix's words: one line each. */
const NAME_MAX = 200;

/** A break on main being read: its opening red result, its failing jobs with their tests, the jobs not yet green again, and the fixes filed while it was open. */
interface MainBreak {
  seq: number;
  at: number;
  sha: string;
  tests: Map<string, Set<string>>;
  stillRed: Set<string>;
  fixes: { task: string; title: string; broke: string }[];
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((s): s is string => typeof s === "string") : [];
}

/** A red result's failing jobs (`red`) and each read failure's lines, added to its break. Older events carry neither, or only the failures. */
function addFailures(open: MainBreak, payload: { red?: unknown; failures?: unknown }): void {
  const testsOf = (check: string) => {
    const name = sanitizeLine(check, NAME_MAX);
    const tests = open.tests.get(name) ?? new Set<string>();
    open.tests.set(name, tests);
    open.stillRed.add(name);
    return tests;
  };
  for (const check of strings(payload.red)) testsOf(check);
  for (const failure of Array.isArray(payload.failures) ? (payload.failures as { check?: unknown; lines?: unknown }[]) : []) {
    if (typeof failure?.check !== "string") continue;
    const tests = testsOf(failure.check);
    for (const line of strings(failure.lines)) tests.add(sanitizeLine(line.replace(RUNNER_LABEL, ""), NAME_MAX));
  }
}

function nameOf(value: unknown): string {
  return sanitizeLine(typeof value === "string" ? value : "", NAME_MAX);
}

function fixOf(payload: { task?: unknown; title?: unknown; broke?: unknown }): { task: string; title: string; broke: string } {
  return { task: nameOf(payload.task), title: nameOf(payload.title), broke: nameOf(payload.broke) };
}

function breakCorrection(b: MainBreak): Correction {
  const jobs = [...b.tests].map(([check, tests]) => (tests.size > 0 ? `${check}: ${[...tests].join("; ")}` : check)).join(" · ");
  const fixes = b.fixes.map((f) => `fixed by ${f.task}: ${f.title} (${f.broke})`);
  const text = [`main red at ${b.sha.slice(0, 8)}${jobs ? `: ${jobs}` : ""}`, ...fixes].join(" · ");
  const names = [jobs, ...b.fixes.map((f) => `${f.broke} ${f.title}`)].join(" ");
  return { id: `e${b.seq}`, source: "main-ci", at: b.at, task: null, text: clean(text), names: clean(names), checks: [...b.tests.keys()] };
}

/**
 * Whether a result closes its open break: every job that went red there is green in it. An older
 * green result names no jobs and closes it, and so does any green result once the break is a
 * window old (a red job renamed or removed is never seen green again).
 */
function closes(open: MainBreak, payload: { state?: unknown; green?: unknown }, at: number): boolean {
  if (!Array.isArray(payload.green) || at - open.at >= CORRECTIONS_WINDOW_MS) return payload.state === "green";
  for (const check of strings(payload.green)) open.stillRed.delete(sanitizeLine(check, NAME_MAX));
  return payload.state === "green" && open.stillRed.size === 0;
}

/**
 * The breaks on a project's main in [since, until): a red CI result while none is open opens a
 * break, counted once until every job that went red in it is green again (a green push does not
 * close a break of a nightly it never ran) or, once it is a window old, until any green result, its later red results' failures joining it. A fix
 * filed for main while a break is open joins that break; one filed while none is, or for a main
 * never read, is a break of its own. A break opened before `since` is left out, with all that
 * joined it: an earlier list had it. Plain code over the events both already append.
 */
export function mainBreaksOf(db: Db, project: string, since: number, until: number): Correction[] {
  const rows = db
    .query("SELECT seq, ts, kind, payload FROM events WHERE kind IN (?1, ?2) AND ts < ?4 AND json_extract(payload, '$.project') = ?3 ORDER BY seq")
    .all(MAIN_CI_EVENT, MAIN_FIX_EVENT, project, until) as { seq: number; ts: number; kind: string; payload: string }[];
  const breaks: MainBreak[] = [];
  const out: Correction[] = [];
  let open: MainBreak | null = null;
  for (const row of rows) {
    const payload = JSON.parse(row.payload) as Record<string, unknown>;
    if (row.kind === MAIN_FIX_EVENT) {
      const fix = fixOf(payload);
      if (open) open.fixes.push(fix);
      else if (row.ts >= since) out.push({ id: `e${row.seq}`, source: "main-fix", at: row.ts, task: fix.task || null, text: clean(`fix for main: ${fix.broke} · ${fix.title}`), names: clean(`${fix.broke} ${fix.title}`) });
      continue;
    }
    if (open && closes(open, payload, row.ts)) open = null;
    if (payload.state !== "red") continue;
    if (open === null) {
      open = { seq: row.seq, at: row.ts, sha: typeof payload.sha === "string" ? payload.sha : "", tests: new Map(), stillRed: new Set(), fixes: [] };
      breaks.push(open);
    }
    addFailures(open, payload);
  }
  return [...breaks.filter((b) => b.at >= since).map(breakCorrection), ...out];
}

const SOURCE_LABEL: Record<CorrectionSource, string> = {
  answer: "user's answer",
  steer: "steer",
  page: "review page",
  "send-back": "sent back",
  lesson: "lesson",
  "main-ci": "main CI red",
  "main-fix": "fix for main",
};
const MAIN_SOURCES: readonly CorrectionSource[] = ["main-ci", "main-fix"];
/** The list's source for a lesson learned again: one id that stands for two corrections. */
const AGAIN_LABEL = "lesson learned again";

/** How many corrections a list holds: a lesson learned again counts twice. */
function timesCorrected(all: readonly Correction[]): number {
  return all.reduce((n, c) => n + (c.again ? 2 : 1), 0);
}

function day(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** The list a corrections scout groups: one line per correction, its id first. */
export function correctionsList(project: string, since: number, until: number, all: Correction[]): string {
  const kept = all.slice(-LIST_MAX);
  const cut = all.length - kept.length;
  const lines = [
    `# Corrections in ${project}, ${day(since)} to ${day(until)}`,
    "",
    `${all.length} corrections${cut > 0 ? ` (the oldest ${cut} left out)` : ""}: the user's answers to questions, steers from the leader or the user, the user's review-page words, review gates sent back, lessons recorded from the user's chat corrections (a lesson learned again is one correction made twice and counts as two), and breaks on main (a red CI result until its red jobs are green again, with the fixes filed for it, or a fix filed for main on its own). Each line: id · source · date · task · words. A check to ship cites these ids.`,
    "",
    ...kept.map((c) => `- ${c.id} · ${c.again ? AGAIN_LABEL : SOURCE_LABEL[c.source]} · ${day(c.at)} · ${c.task ?? "-"} · ${c.text}`),
  ];
  return lines.join("\n");
}

/** What a class of breaks on main asks of the scout: a check before merge, not after landing. */
const MAIN_BREAK_BRIEF = `Lines from ${SOURCE_LABEL["main-ci"]} or ${SOURCE_LABEL["main-fix"]} are mistakes that got past the merge gate: for each such class ask which check before merge would have caught it. Its enforcer runs on the worker or at the merge gate (a test verify runs, a verify step), never only after landing. `;

function scoutBody(project: string, since: number, until: number, all: readonly Correction[], repeat: readonly string[] | null): string {
  const breaks = all.some((c) => MAIN_SOURCES.includes(c.source)) ? MAIN_BREAK_BRIEF : "";
  return [
    `Corrections become checks: ${project}, ${day(since)} to ${day(until)}.`,
    "",
    `The plan's shared brief lists the ${all.length} corrections people made in ${project} since its last corrections scout (at most a week), with any older one in the week that a new one repeats. ${repeat ? `Filed early: ${repeat.length === 1 ? `${repeat[0]} was learned again` : `${repeat.join(" and ")} look like one class`}; start there. ` : ""}${breaks}Follow the correct skill your stage names: group them into mistake classes (two corrections or more), skip classes the project's checks already enforce, and pick each class's highest enforcer (architecture, type or lint, test, doc). Read the code and find a commit that made the mistake, so its ship can prove the check fails there and passes on HEAD.`,
    "",
    `Report with ## Short answer (at most 15 lines), then ## ${CHECKS_HEADING} (at most ${CORRECTIONS_MAX_SHIPS} entries, each with an Evidence: line citing two or more ids from the list and a Law: line, the laws row its ship adds), then ## Classes not filed. Flowryn files each valid entry as a ship of ${project}. Change no code.`,
  ].join("\n");
}

/** When the project's last corrections scout was filed: its list ended there, so the next one starts there. */
function coveredUntil(db: Db, project: string): number {
  const row = db.query("SELECT MAX(created_at) AS at FROM plans WHERE project_id = ?1 AND filed_by = ?2").get(project, CORRECTIONS_FILER) as { at: number | null };
  return row.at ?? 0;
}

/**
 * A project's next scout list: its corrections since its last scout (at most a week back), plus
 * every older correction of the week that a new one repeats (sameClass), so a class split by a
 * scout's filing is still seen; and the repeat that files a scout early, or null.
 */
function nextList(db: Db, project: string, now: number): { since: number; all: Correction[]; repeat: string[] | null } {
  const lookback = now - CORRECTIONS_WINDOW_MS;
  const since = Math.max(lookback, coveredUntil(db, project));
  const week = correctionsOf(db, project, lookback, now);
  const words = new Map(week.map((c) => [c.id, wordsOf(c)]));
  const fresh = week.filter((c) => c.at >= since);
  const repeated = (old: Correction) => fresh.some((c) => sameClass(old, c, words));
  return { since, all: week.filter((c) => c.at >= since || repeated(c)), repeat: repeatedClass(week, since) };
}

/** File one corrections scout: a one-phase approved plan whose shared brief is the list. */
function fileScout(db: Db, project: ProjectRow, since: number, now: number, all: Correction[], repeat: readonly string[] | null): { plan: string; task: string } {
  const title = repeat ? `Corrections become checks (${project.id}, a repeat on ${day(now)})` : `Corrections become checks (${project.id}, week to ${day(now)})`;
  const phase: PlanPhase = { title, body: scoutBody(project.id, since, now, all, repeat), workflow: CORRECTIONS_WORKFLOW, harness: null, after: null };
  const plan = recordPlan(db, { project, title, phases: [phase], sourceTask: null, gateId: null, workflow: CORRECTIONS_WORKFLOW, filedBy: CORRECTIONS_FILER, state: "approved", now });
  db.query("UPDATE plans SET preamble = ?2 WHERE id = ?1").run(plan.id, correctionsList(project.id, since, now, all));
  return { plan: plan.id, task: plan.phases[0]!.task_id };
}

/** Words that say nothing about the mistake, left out when corrections are compared. */
const STOPWORDS = new Set(
  "the and for that this with not but are was were has have had you your its from into onto one all any can could should must will would just also than then them they their what when where which who why how been being does did done only user again please dont isnt there here more less like very some such each other about over under same still back want need make keep take use".split(" "),
);
/** Two corrections are one class when they share this many content words... */
const CLASS_SHARED_MIN = 3;
/** ...and the shared words are at least this share of the shorter one's. */
const CLASS_SHARE_MIN = 0.5;

/** A correction's content words: lower case, three letters or more, no stopword or id, a plural's s cut. */
export function contentWords(text: string): Set<string> {
  const words = new Set<string>();
  const plain = text.toLowerCase().replace(/['’]s\b/g, "").replace(/['’]/g, "");
  for (const [raw] of plain.matchAll(/[a-z][a-z0-9-]{2,}/g)) {
    if (STOPWORDS.has(raw) || /^[a-z]\d+$/.test(raw)) continue;
    words.add(raw.length > 3 && raw.endsWith("s") && !raw.endsWith("ss") ? raw.slice(0, -1) : raw);
  }
  return words;
}

/**
 * Two corrections of one class, at least one made at or after `since`, found by plain code, or
 * null: a lesson learned again (one correction made twice), else the first two corrections from
 * different tasks whose content words overlap (CLASS_SHARED_MIN shared, CLASS_SHARE_MIN of the
 * shorter). Two corrections in one
 * task are one incident relayed (an answer and the steer that passes it on), not a repeat. This
 * only decides when the scout starts: a false match costs one scout run, whose model groups the
 * list; a missed one waits for the weekly pass.
 */
export function repeatedClass(all: readonly Correction[], since: number): string[] | null {
  const again = all.find((c) => c.again && c.at >= since);
  if (again) return [again.id];
  const words = new Map(all.map((c) => [c.id, wordsOf(c)]));
  for (let i = 0; i < all.length; i++) {
    for (let j = i + 1; j < all.length; j++) {
      if (all[i]!.at < since && all[j]!.at < since) continue;
      if (sameClass(all[i]!, all[j]!, words)) return [all[i]!.id, all[j]!.id];
    }
  }
  return null;
}

/** Words every break or fix on main may say ("fix the red main", "flaky failing test"): nothing about which one. */
const BREAK_FRAMING = ["fix", "fixe", "fixed", "main", "red", "break", "broke", "broken", "flaky", "fail", "failed", "failing", "failure"];

/** The words a correction is compared by: a break on main's names (jobs, tests, the fix's words) without its framing; else its text's. */
function wordsOf(c: Correction): Set<string> {
  const words = contentWords(c.names ?? c.text);
  if (c.names !== undefined) for (const w of BREAK_FRAMING) words.delete(w);
  return words;
}

/** Two corrections from different tasks whose content words overlap, or two breaks on main of one job. */
function sameClass(x: Correction, y: Correction, words: ReadonlyMap<string, Set<string>>): boolean {
  if (x.id === y.id || (x.task !== null && x.task === y.task)) return false;
  if (x.checks?.some((check) => y.checks?.includes(check))) return true;
  return wordsOverlap(words.get(x.id)!, words.get(y.id)!);
}

/** Two texts say the same thing: CLASS_SHARED_MIN content words shared, and at least CLASS_SHARE_MIN of the shorter one's. */
export function wordsOverlap(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  const shared = [...a].filter((w) => b.has(w)).length;
  return shared >= CLASS_SHARED_MIN && shared >= CLASS_SHARE_MIN * Math.min(a.size, b.size);
}

/** The latest scout of a project, filed by `filer`, that has not ended, or null. */
export function openScout(db: Db, project: string, filer: string = CORRECTIONS_FILER): string | null {
  const tasks = db
    .query(`SELECT ph.task_id FROM plan_phases ph JOIN plans pl ON pl.id = ph.plan_id WHERE pl.project_id = ?1 AND pl.filed_by = ?2 AND pl.state = 'approved' ORDER BY pl.created_at DESC`)
    .all(project, filer) as { task_id: string }[];
  for (const { task_id } of tasks) {
    if (isDropped(db, task_id)) continue;
    const latest = db.query("SELECT state FROM runs WHERE task_id = ?1 ORDER BY started_at DESC, rowid DESC LIMIT 1").get(task_id) as { state: string } | null;
    if (!latest || !(TASK_ENDED as readonly string[]).includes(latest.state)) return task_id;
  }
  return null;
}

/**
 * When the next weekly pass is due: a week after the last pass's event (its only state), or 0 when
 * none ran. No index serves events by kind, so the upkeep loop keeps the answer until it is due.
 */
export function correctionsDueAt(db: Db): number {
  const last = db.query("SELECT ts FROM events WHERE kind = ?1 ORDER BY seq DESC LIMIT 1").get(CORRECTIONS_PASS_KIND) as { ts: number } | null;
  return last ? last.ts + CORRECTIONS_WINDOW_MS : 0;
}

export interface CorrectionsPass {
  since: number;
  until: number;
  filed: { project: string; plan: string; task: string; corrections: number }[];
  skipped: { project: string; why: string }[];
  /** Learnings sweeps filed this pass: once per project, ever. */
  swept: { project: string; plan: string; task: string; lessons: number }[];
}

/**
 * The weekly pass: due once CORRECTIONS_WINDOW_MS has passed since the last one (the first pass
 * runs at once), it files a corrections scout for each project with enough corrections since its
 * last scout (at most a week back) and none still open, and a learnings sweep for each project not
 * swept before. One transaction and one event, whatever it filed. Null when not due.
 */
export function correctionsPass(db: Db, projects: readonly ProjectRow[], now: number): CorrectionsPass | null {
  if (now < correctionsDueAt(db)) return null;
  return tx(db, () => {
    const pass: CorrectionsPass = { since: now - CORRECTIONS_WINDOW_MS, until: now, filed: [], skipped: [], swept: [] };
    for (const project of projects) {
      if (project.removed_at != null) continue;
      const sweep = fileSweep(db, project, now);
      if (sweep) pass.swept.push({ project: project.id, ...sweep });
      const { since, all } = nextList(db, project.id, now);
      if (all.length === 0) continue;
      if (timesCorrected(all) < CORRECTIONS_MIN) {
        pass.skipped.push({ project: project.id, why: `${all.length} correction, fewer than ${CORRECTIONS_MIN}` });
        continue;
      }
      const open = openScout(db, project.id);
      if (open) {
        pass.skipped.push({ project: project.id, why: `${open}, the last corrections scout, has not reported` });
        continue;
      }
      pass.filed.push({ project: project.id, ...fileScout(db, project, since, now, all, null), corrections: all.length });
    }
    appendEvent(db, { source: "daemon", kind: CORRECTIONS_PASS_KIND, payload: { ...pass }, ts: now });
    return pass;
  });
}

export interface ClassPass {
  filed: { project: string; plan: string; task: string; corrections: number; repeat: string[] }[];
}

/**
 * Between weekly passes: a project with no corrections scout open whose corrections since its last
 * scout (at most a week back) hold a repeated class (repeatedClass) gets its scout now. One event
 * when it filed any; nothing recorded otherwise, so it can run often. Never moves the weekly pass.
 */
export function classPass(db: Db, projects: readonly ProjectRow[], now: number): ClassPass {
  const pass: ClassPass = { filed: [] };
  // The reads run outside a write transaction: most hours nothing repeats and nothing is written.
  const found = projects.flatMap((project) => {
    if (project.removed_at != null || openScout(db, project.id)) return [];
    const { since, all, repeat } = nextList(db, project.id, now);
    return repeat ? [{ project, since, all, repeat }] : [];
  });
  if (found.length === 0) return pass;
  return tx(db, () => {
    for (const { project, since, all, repeat } of found) {
      if (openScout(db, project.id) || coveredUntil(db, project.id) > since) continue;
      pass.filed.push({ project: project.id, ...fileScout(db, project, since, now, all, repeat), corrections: all.length, repeat });
    }
    if (pass.filed.length > 0) appendEvent(db, { source: "daemon", kind: CORRECTIONS_CLASS_KIND, payload: { ...pass }, ts: now });
    return pass;
  });
}

// --- the learnings sweep --------------------------------------------------------------------

/** A project's lessons in use (not set aside), oldest first. */
function lessonsOf(db: Db, project: string): { id: number; text: string; created_at: number; correction: number }[] {
  return db.query("SELECT id, text, created_at, correction FROM learnings WHERE project = ?1 AND archived_at IS NULL ORDER BY id").all(project) as { id: number; text: string; created_at: number; correction: number }[];
}

/** The list a sweep sorts: one line per lesson, in the corrections list's shape so its ids are read the same way. */
export function sweepList(project: string, lessons: readonly { id: number; text: string; created_at: number; correction: number }[]): string {
  const kept = lessons.slice(-LIST_MAX);
  const cut = lessons.length - kept.length;
  return [
    `# Lessons of ${project}`,
    "",
    `${lessons.length} lessons in use${cut > 0 ? ` (the oldest ${cut} left out)` : ""}, from \`flowryn learnings\`. Each line: id · lesson or correction · date learned · - · words. A law to ship cites these ids.`,
    "",
    ...kept.map((l) => `- l${l.id} · ${l.correction ? "correction" : "lesson"} · ${day(l.created_at)} · - · ${clean(l.text)}`),
  ].join("\n");
}

function sweepBody(project: string, count: number): string {
  return [
    `Sort ${project}'s lessons: law, fact or stale. This sweep runs once per project.`,
    "",
    `The plan's shared brief lists its ${count} lessons. Follow the correct skill your stage names ("As the learnings sweep"): a lesson that is a rule a check could enforce is a law; one that is still true but no rule is a fact; one the code no longer bears out is stale. Read the code and the project's AGENTS.md laws table before you decide: a rule already in the table is a fact here.`,
    "",
    `Report with ## Short answer (at most 15 lines), then ## ${CHECKS_HEADING} (at most ${CORRECTIONS_MAX_SHIPS} entries, each citing the lessons it enforces on its Evidence: line and its laws row on a Law: line), then ## ${STALE_HEADING} (one line each: - l<N>: why). Every other lesson stays as a fact. Change no code.`,
  ].join("\n");
}

/** File a project's learnings sweep, unless one was ever filed or it has no lesson. */
function fileSweep(db: Db, project: ProjectRow, now: number): { plan: string; task: string; lessons: number } | null {
  if (db.query("SELECT 1 FROM plans WHERE project_id = ?1 AND filed_by = ?2 LIMIT 1").get(project.id, SWEEP_FILER)) return null;
  const lessons = lessonsOf(db, project.id);
  if (lessons.length === 0) return null;
  const title = `Sort ${project.id}'s lessons: law, fact or stale`;
  const phase: PlanPhase = { title, body: sweepBody(project.id, lessons.length), workflow: CORRECTIONS_WORKFLOW, harness: null, after: null };
  const plan = recordPlan(db, { project, title, phases: [phase], sourceTask: null, gateId: null, workflow: CORRECTIONS_WORKFLOW, filedBy: SWEEP_FILER, state: "approved", now });
  db.query("UPDATE plans SET preamble = ?2 WHERE id = ?1").run(plan.id, sweepList(project.id, lessons));
  return { plan: plan.id, task: plan.phases[0]!.task_id, lessons: lessons.length };
}

// --- the scout's report ---------------------------------------------------------------------

export interface CheckEntry {
  title: string;
  evidence: string[];
  /** The `Law:` line's table row, its cells split as the laws step splits them; null when it has none. */
  law: string[] | null;
  body: string;
}

/** A report's `## <heading>` section: its lines up to the next `##`, or null when it has none. */
export function section(report: string, heading: string): string[] | null {
  const lines = report.split("\n");
  const start = lines.findIndex((l) => l.trim().toLowerCase() === `## ${heading.toLowerCase()}`);
  if (start < 0) return null;
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((l) => /^##\s/.test(l));
  return end < 0 ? rest : rest.slice(0, end);
}

/** The `### <title>` entries of a report's `## <heading>` section, each as its lines, the title line first. */
export function sectionEntries(report: string, heading: string): string[][] {
  const entries: string[][] = [];
  for (const line of section(report, heading) ?? []) {
    if (/^###\s/.test(line)) entries.push([line]);
    else if (entries.length > 0) entries[entries.length - 1]!.push(line);
  }
  return entries;
}

/** The `## Checks to ship` entries of a report: `### <title>`, then `Evidence:` and `Law:` lines and the words. */
export function parseChecks(report: string): CheckEntry[] {
  return sectionEntries(report, CHECKS_HEADING).map((entry) => {
    const evidenceLine = entry.find((l) => /^evidence:/i.test(l.trim()));
    const evidence = evidenceLine ? [...new Set(evidenceLine.trim().slice("evidence:".length).split(/[,\s]+/).map((id) => id.trim()).filter(Boolean))] : [];
    const lawLine = entry.find((l) => /^law:/i.test(l.trim()))?.trim().slice("law:".length).trim();
    const law = lawLine?.startsWith("|") ? splitRow(lawLine) : null;
    return { title: sanitizeLine(entry[0]!.replace(/^###\s*/, ""), TITLE_MAX), evidence, law, body: entry.slice(1).join("\n").trim() };
  });
}

/** The sweep report's `## Stale lessons` lines: `- l<N>: why`, each id once, in order. */
export function parseStale(report: string): { id: string; why: string }[] {
  const out = new Map<string, string>();
  for (const line of section(report, STALE_HEADING) ?? []) {
    const m = /^\s*[-*]\s*`?(l\d+)`?\s*[:·—-]?\s*(.*)$/.exec(line);
    if (m && !out.has(m[1]!)) out.set(m[1]!, sanitizeLine(m[2]!, TITLE_MAX));
  }
  return [...out].map(([id, why]) => ({ id, why }));
}

/** The ids a scout was given, from the lines of its plan's shared brief, each with the corrections it stands for (a lesson learned again, two). */
export function listedIds(list: string): Map<string, number> {
  const ids = new Map<string, number>();
  for (const line of list.split("\n")) {
    const m = LIST_LINE.exec(line);
    if (m) ids.set(m[1]!, m[2]!.trim() === AGAIN_LABEL ? 2 : 1);
  }
  return ids;
}

/** The corrections scout or learnings sweep a task is, with its list, or null for any other task. */
export function correctionsPlanOf(db: Db, taskId: string): { preamble: string; sweep: boolean } | null {
  const row = db
    .query("SELECT pl.preamble, pl.filed_by FROM plan_phases ph JOIN plans pl ON pl.id = ph.plan_id WHERE ph.task_id = ?1 AND pl.filed_by IN (?2, ?3)")
    .get(taskId, CORRECTIONS_FILER, SWEEP_FILER) as { preamble: string | null; filed_by: string } | null;
  return row ? { preamble: row.preamble ?? "", sweep: row.filed_by === SWEEP_FILER } : null;
}

export interface FiledChecks {
  plan: string | null;
  ships: string[];
  refused: { title: string; why: string }[];
  /** A sweep's buckets: each listed lesson in exactly one. */
  swept?: LessonBuckets;
}

export interface LessonBuckets {
  /** Lessons a filed ship enforces. */
  law: string[];
  /** Lessons proposed for `flowryn unlearn`, with why. */
  stale: { id: string; why: string }[];
  /** Every other listed lesson: left as it is. */
  fact: string[];
}

/** Why an entry's `Law:` row is not one the laws step could check once its ship lands, or null. */
function lawRefusal(law: string[] | null): string | null {
  if (law === null) return "no Law: line (| rule | enforced by | proven on |)";
  if (law.length !== 3 || law.some((cell) => cell.length === 0)) return "its Law: row needs three cells: rule, enforced by, proven on";
  const parsed = parseEnforcers(law[1]!);
  if ("error" in parsed) return `its Law: row's Enforced by: ${parsed.error}`;
  if (parsed.enforcers.length === 0) return "its Law: row's Enforced by names nothing verify can run or confirm";
  if (provenCommits(law[2]!).length === 0) return "its Law: row's Proven on names no commit the check fails at";
  return null;
}

function refusal(entry: CheckEntry, listed: Map<string, number>, min: number): string | null {
  if (entry.title.length === 0) return "no title";
  if (!entry.body.split("\n").some((l) => l.trim().length > 0 && !FIELD_LINE.test(l.trim()))) return "no words under the title";
  const bad = entry.evidence.filter((id) => !EVIDENCE_ID.test(id) || !listed.has(id));
  if (bad.length > 0) return `cites ids not in its list: ${bad.slice(0, 5).join(", ")}`;
  const cited = entry.evidence.reduce((n, id) => n + listed.get(id)!, 0);
  if (cited < min) return min === 1 ? "cites no lesson from its list" : `cites ${cited} correction${cited === 1 ? "" : "s"}; a class needs ${min}`;
  return lawRefusal(entry.law);
}

/** Each listed lesson's bucket: law when a filed ship cites it, else stale when the report says so, else fact. */
function bucketsOf(listed: ReadonlyMap<string, number>, cited: Set<string>, stale: readonly { id: string; why: string }[]): LessonBuckets {
  const staleKept = stale.filter((s) => listed.has(s.id) && !cited.has(s.id));
  const staleIds = new Set(staleKept.map((s) => s.id));
  const ids = [...listed.keys()];
  return { law: ids.filter((id) => cited.has(id)), stale: staleKept, fact: ids.filter((id) => !cited.has(id) && !staleIds.has(id)) };
}

/**
 * File a corrections scout's checks as ships of its project: one approved plan, its phases
 * independent of each other, its shared brief the scout's list (so each ship reads the words it
 * cites). An entry citing fewer than two listed ids (one lesson, for a sweep), with no checkable
 * `Law:` row, or past CORRECTIONS_MAX_SHIPS, is refused. Records CORRECTIONS_SHIPS_KIND whenever
 * the report had entries. A sweep's report also sorts every listed lesson into one bucket, recorded
 * once as LEARNINGS_SWEPT_KIND (a run delivers once). Call inside the delivery's transaction.
 */
export function fileChecks(
  db: Db,
  input: { project: ProjectRow; scoutTask: string; runId: string; plan: { preamble: string; sweep: boolean }; report: string; skillPath: string | null; now: number },
): FiledChecks | null {
  const entries = parseChecks(input.report);
  if (entries.length === 0 && !input.plan.sweep) return null;
  const listed = listedIds(input.plan.preamble);
  const refused: FiledChecks["refused"] = [];
  const phases: PlanPhase[] = [];
  const cited = new Set<string>();
  for (const entry of entries) {
    const why = refusal(entry, listed, input.plan.sweep ? 1 : CORRECTIONS_MIN);
    if (why) refused.push({ title: entry.title || "(untitled)", why });
    else if (phases.length >= CORRECTIONS_MAX_SHIPS) refused.push({ title: entry.title, why: `over ${CORRECTIONS_MAX_SHIPS} checks from one report` });
    else {
      phases.push({ title: entry.title, body: shipBody(entry, input.scoutTask, input.skillPath, input.plan.sweep), workflow: FILED_CHECK_WORKFLOW, harness: null, after: [] });
      for (const id of entry.evidence) cited.add(id);
    }
  }
  let plan: { id: string; phases: { task_id: string }[] } | null = null;
  if (phases.length > 0) {
    plan = recordPlan(db, { project: input.project, title: `Checks from ${input.scoutTask}`, phases, sourceTask: null, gateId: null, workflow: FILED_CHECK_WORKFLOW, filedBy: `corrections scout (${input.scoutTask})`, state: "approved", now: input.now });
    db.query("UPDATE plans SET preamble = ?2 WHERE id = ?1").run(plan.id, input.plan.preamble);
  }
  const filed: FiledChecks = { plan: plan?.id ?? null, ships: plan?.phases.map((p) => p.task_id) ?? [], refused };
  if (entries.length > 0) appendEvent(db, { source: "cli", kind: CORRECTIONS_SHIPS_KIND, runId: input.runId, taskId: input.scoutTask, payload: { ...filed, project: input.project.id }, ts: input.now });
  if (input.plan.sweep) {
    filed.swept = bucketsOf(listed, cited, parseStale(input.report));
    appendEvent(db, { source: "cli", kind: LEARNINGS_SWEPT_KIND, runId: input.runId, taskId: input.scoutTask, payload: { project: input.project.id, plan: filed.plan, ...filed.swept }, ts: input.now });
  }
  return filed;
}

function shipBody(entry: CheckEntry, scoutTask: string, skillPath: string | null, sweep: boolean): string {
  const words = entry.body.length > SHIP_BODY_MAX ? `${entry.body.slice(0, SHIP_BODY_MAX)}\n[cut at ${SHIP_BODY_MAX} characters]` : entry.body;
  const skill = skillPath ? `the ${CORRECT_SKILL_NAME} skill (${skillPath})` : `the ${CORRECT_SKILL_NAME} skill`;
  const by = sweep ? `the learnings sweep ${scoutTask}; the lessons it cites` : `the weekly corrections scout ${scoutTask}; the corrections it cites`;
  return [
    words,
    "",
    `Filed by ${by} are in this plan's shared brief. Build this check with ${skill}: prove it fails on the past mistake's commit and passes on HEAD, and add its Law: row to the project's AGENTS.md rule↔enforcer table (Enforced by as you built it, Proven on the commit you proved it on), in this change.`,
  ].join("\n");
}

/** The report-ready item's words for what a scout filed (checks, or a maintainability scout's fixes), each refusal with its reason, all on one line. */
export function filedNote(filed: FiledChecks | null, noun: "check" | "fix" = "check"): string {
  if (!filed) return "";
  const refused = filed.refused.map((r) => `${sanitizeLine(r.title, REFUSED_TITLE_MAX)}: ${sanitizeLine(r.why, TITLE_MAX)}`).join(" · ");
  const ships = `${filed.ships.length} ${filed.ships.length === 1 ? noun : `${noun}${noun === "fix" ? "es" : "s"}`} filed as ships${filed.plan ? ` (${filed.plan})` : ""}${filed.refused.length > 0 ? `, ${filed.refused.length} refused: ${refused}` : ""}`;
  const stale = filed.swept && filed.swept.stale.length > 0 ? `; ${filed.swept.stale.length} stale lesson${filed.swept.stale.length === 1 ? "" : "s"} proposed for flowryn unlearn: ${filed.swept.stale.map((s) => s.id).join(", ")}` : "";
  return `; ${ships}${stale}`;
}
