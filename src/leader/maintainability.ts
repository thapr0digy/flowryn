import { existsSync } from "node:fs";
import { join } from "node:path";
import { tx, type Db } from "../db/db.ts";
import { appendEvent } from "../db/events.ts";
import { normalizedTitle } from "../journal/diff.ts";
import { readSnapshot } from "../journal/snapshot.ts";
import { recordPlan, type PlanPhase } from "../lifecycle/plans.ts";
import type { ProjectRow } from "../lifecycle/projects.ts";
import { sanitizeLine } from "../util/sanitize.ts";
import { contentWords, CORRECTIONS_PASS_KIND, openScout, sectionEntries, wordsOverlap, type FiledChecks } from "./corrections.ts";
import { TASK_ENDED } from "../lifecycle/runs.ts";

/**
 * The weekly maintainability scout (docs/notes/2026-12-01-a-weekly-maintainability-45.md). It rides
 * the weekly corrections pass's timer (src/upkeep/upkeep.ts runs it whenever that pass ran): each
 * opted-in code project that landed a ship since the previous weekly pass, with no maintainability scout still open, gets one
 * scout whose brief names the exact tool runs for its languages (git growth, golangci-lint, oxlint)
 * and asks for duplication, the largest and most complex code and its growth, dead code, repeated
 * bug patterns and needless options. Judging which code repeats a pattern is the model's part;
 * the timer, the tool list, the ranking and the filing are plain code. At delivery, its
 * `## Fixes to ship` entries are ranked by kind, and the top MAINTAINABILITY_MAX_SHIPS not already
 * covered by an open task become `fix` ships; the rest stay in the report.
 */

export const MAINTAINABILITY_FILER = "daemon (weekly maintainability scout)";
export const MAINTAINABILITY_PASS_KIND = "maintainability.pass";
export const MAINTAINABILITY_FIXES_KIND = "maintainability.fixes_filed";
/** The report section whose entries Flowryn files as ships. */
export const FIXES_HEADING = "Fixes to ship";
/** At most this many ships a week per project: enough to act on, few enough to review. */
export const MAINTAINABILITY_MAX_SHIPS = 3;
/** The kinds of fix, in the order they are filed: a repeated bug pattern is a bug in waiting, then duplication the user asked about most. */
export const FIX_KINDS = ["pattern", "duplication", "dead code", "complexity", "option"] as const;
export type FixKind = (typeof FIX_KINDS)[number];
/** The scout's own workflow (built-in, ends in no gate) and its ships'. */
const SCOUT_WORKFLOW = "scout";
const FIX_WORKFLOW = "fix";
/** The landed ships the brief names, newest last. */
const LANDED_LISTED_MAX = 30;
const TITLE_MAX = 120;
const SHIP_BODY_MAX = 3_000;
/** A `Where:` location: a path with a line number. */
const LOCATION = /([\w@./+-]+\.[\w]+):(\d+)/g;
/** The line a filed fix's body carries, so a later report's same fix is seen as a duplicate. */
const KEY_LINE = /^Maintainability fix: (.+)$/m;
const FIELD_LINE = /^(?:kind|where):/i;

export function day(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** Each project's ships that landed in [since, until), oldest first. */
export function landedShips(db: Db, since: number, until: number): Map<string, string[]> {
  const rows = db
    .query(
      `SELECT tp.project_id AS project, e.task_id FROM events e JOIN task_policy tp ON tp.task_id = e.task_id
       WHERE e.kind = 'run.landed' AND tp.kind = 'ship' AND e.ts >= ?1 AND e.ts < ?2 ORDER BY e.ts, e.seq`,
    )
    .all(since, until) as { project: string; task_id: string }[];
  const out = new Map<string, string[]>();
  for (const { project, task_id } of rows) {
    const tasks = out.get(project) ?? [];
    if (!tasks.includes(task_id)) tasks.push(task_id);
    out.set(project, tasks);
  }
  return out;
}

/**
 * The Go lint, bounded so a week's drift scouts cannot swap the shared Mac (at 01:00 on 2026-12-21 one
 * whole-repo lint reached 5.2 GB beside another lint and the Docker VM): a heap cap, only the packages
 * this week's changes touched (the heap is the loaded package graph, so never `./...`), and one
 * machine-wide `lockf` lock in every run's writable `$FLOWRYN_LOCK_DIR`, so no two lints overlap.
 */
const GO_LINT_RUNS = [
  "`GO_PKGS=$(git diff --name-only --diff-filter=d $BASE HEAD -- '*.go' | grep -Ev '(^|/)(testdata|vendor|[._][^/]*)/' | grep -Ev \"^(\\.git$(git ls-files '*/go.mod' | sed 's|/go.mod$||;s/^/|/' | tr -d '\\n'))/\" | xargs -n1 dirname | sort -u | sed 's|^|./|')`: the Go packages this week's changes touched, leaving out the testdata, vendor, dot or underscore directories and nested modules that Go itself skips; set it in the same shell call as the lint. When it is empty, skip the Go lint.",
  "`GOMEMLIMIT=2560MiB /usr/bin/lockf -k \"$FLOWRYN_LOCK_DIR/golangci-lint.lock\" golangci-lint run --new-from-rev=$BASE --enable dupl,gocognit,unused ${GO_PKGS:?no changed Go packages}` (with the repo's own config, when it has one): duplication, cognitive complexity and unused code in this week's changes. It waits for any other lint holding the lock, so run it with the Bash tool's longest timeout (or in the background and wait for it): waiting for the lock is not a time failure. Run it once: a memory or time failure is a line in the report, never a retry.",
];

/** The tool runs the brief names: git always, a linter for each language whose manifest the primary checkout has. */
export function toolRuns(project: Pick<ProjectRow, "id" | "path">, since: number): string[] {
  const base = `BASE=$(git rev-list -1 --before=${new Date(since).toISOString()} HEAD)`;
  const runs = [
    `\`${base}\`: the head a week ago.`,
    "`git diff --numstat $BASE HEAD`: each file's growth this week.",
    "`git ls-files -z | xargs -0 wc -l | sort -rn | head -40`: the largest files (leave out generated, vendored and fixture files).",
    `\`$FLOWRYN_BIN cost --project ${project.id} --since ${day(since)} --top 10\`: the 10 costliest tasks this week at API list prices and each one's main driver (long context, carried context, an idle, relaunch, compaction or other cache miss, fan-out, retries).`,
  ];
  if (existsSync(join(project.path, "go.mod"))) runs.push(...GO_LINT_RUNS);
  if (existsSync(join(project.path, "package.json"))) runs.push("`npx oxlint`: unused code and suspicious patterns.");
  return runs;
}

/** The scout's brief: the template every maintainability scout gets, filled in for its project and week. */
export function scoutBrief(project: Pick<ProjectRow, "id" | "path">, since: number, until: number, landed: readonly string[]): string {
  const listed = landed.slice(-LANDED_LISTED_MAX);
  return [
    `Maintainability drift in ${project.id}, ${day(since)} to ${day(until)}: measure it, report it, and propose the smallest fixes. Change no code.`,
    "",
    `${landed.length} ship${landed.length === 1 ? "" : "s"} landed this week${landed.length > listed.length ? ` (the newest ${listed.length})` : ""}: ${listed.join(", ")}. Read their changes first.`,
    "",
    "Run these and use their numbers (a tool that is not installed is a line in the report, not a stop):",
    ...toolRuns(project, since).map((r) => `- ${r}`),
    "",
    "Find, each with file:line and the smallest refactor that removes it:",
    "- duplication: code that repeats what an existing function does, and that function to fold it into;",
    "- the 10 largest or most complex functions and files, with their growth this week;",
    "- dead or unused code: exports, options, branches and files nothing reaches;",
    "- repeated bug patterns: the same mistake in several places (one handler fixed, its siblings not);",
    "- needless options or config: a setting the code could decide itself.",
    "",
    "Report with ## Short answer (at most 15 lines), then ## Measures (the largest and most complex functions and files with their growth, each linter's counts by rule, and the 10 costliest tasks with each one's cost and main driver), then",
    `## ${FIXES_HEADING} (at most 10 entries, the most valuable first), each one:`,
    "",
    "    ### <the fix, one line>",
    `    Kind: ${FIX_KINDS.join(" | ")}`,
    "    Where: path/to/file.ts:120, path/to/other.ts:88",
    "    <what is wrong, the existing code to fold into, and the smallest refactor>",
    "",
    `then ## Not filed (what you saw but would not fix now, and why). Flowryn files the top ${MAINTAINABILITY_MAX_SHIPS} as fix ships, ranked by kind (${FIX_KINDS.join(", ")}) and then by your order, and skips any an open task already covers; the rest stay in this report.`,
  ].join("\n");
}

export interface MaintainabilityPass {
  /** The previous weekly pass, where this one's week starts; null on the first pass, which only starts the clock. */
  since: number | null;
  until: number;
  filed: { project: string; plan: string; task: string; landed: number }[];
  skipped: { project: string; why: string }[];
}

/** When the weekly corrections pass ran before `now`, or null when none did. */
export function previousWeeklyPass(db: Db, now: number): number | null {
  const row = db.query("SELECT MAX(ts) AS ts FROM events WHERE kind = ?1 AND ts < ?2").get(CORRECTIONS_PASS_KIND, now) as { ts: number | null };
  return row.ts;
}

/** Why a project gets no scout and no fix ships, or null when it opted in. */
function notOptedIn(project: ProjectRow): string | null {
  return project.maintainability_scout ? null : `not opted in (flowryn project set ${project.id} --maintainability-scout on)`;
}

/**
 * File the week's maintainability scouts: one approved one-phase scout plan per code project, not
 * removed and opted in (`maintainability_scout`), that landed a ship since the previous weekly pass,
 * with no maintainability scout still open. One that landed a ship but is not opted in is skipped
 * with that reason. Call it when the weekly corrections pass ran, so it shares that pass's timer. The first
 * weekly pass ever files nothing: it has no week behind it, and a fresh daemon whose first pass a
 * landing kicked would otherwise scout that one landing. One transaction and one event.
 */
export function maintainabilityPass(db: Db, projects: readonly ProjectRow[], now: number): MaintainabilityPass {
  return tx(db, () => {
    const since = previousWeeklyPass(db, now);
    const pass: MaintainabilityPass = { since, until: now, filed: [], skipped: [] };
    if (since === null) {
      appendEvent(db, { source: "daemon", kind: MAINTAINABILITY_PASS_KIND, payload: { ...pass }, ts: now });
      return pass;
    }
    const landed = landedShips(db, since, now);
    for (const project of projects) {
      if (project.removed_at != null || project.kind === "notes") continue;
      const ships = landed.get(project.id) ?? [];
      if (ships.length === 0) continue;
      const optedOut = notOptedIn(project);
      if (optedOut) {
        pass.skipped.push({ project: project.id, why: optedOut });
        continue;
      }
      const open = openScout(db, project.id, MAINTAINABILITY_FILER);
      if (open) {
        pass.skipped.push({ project: project.id, why: `${open}, the last maintainability scout, has not reported` });
        continue;
      }
      const title = `Maintainability drift (${project.id}, week to ${day(now)})`;
      const phase: PlanPhase = { title, body: scoutBrief(project, since, now, ships), workflow: SCOUT_WORKFLOW, harness: null, after: null };
      const plan = recordPlan(db, { project, title, phases: [phase], sourceTask: null, gateId: null, workflow: SCOUT_WORKFLOW, filedBy: MAINTAINABILITY_FILER, state: "approved", now });
      pass.filed.push({ project: project.id, plan: plan.id, task: plan.phases[0]!.task_id, landed: ships.length });
    }
    appendEvent(db, { source: "daemon", kind: MAINTAINABILITY_PASS_KIND, payload: { ...pass }, ts: now });
    return pass;
  });
}

// --- the scout's report ---------------------------------------------------------------------

export interface FixEntry {
  title: string;
  kind: string;
  /** `path:line` locations from the `Where:` line. */
  where: string[];
  body: string;
}

export function parseFixes(report: string): FixEntry[] {
  return sectionEntries(report, FIXES_HEADING).map((entry) => {
    const field = (name: string) => entry.find((l) => l.trim().toLowerCase().startsWith(`${name}:`))?.trim().slice(name.length + 1).trim() ?? "";
    const where = [...field("where").matchAll(LOCATION)].map((m) => `${m[1]}:${m[2]}`);
    return { title: sanitizeLine(entry[0]!.replace(/^###\s*/, ""), TITLE_MAX), kind: field("kind").toLowerCase(), where: [...new Set(where)], body: entry.slice(1).join("\n").trim() };
  });
}

/** Whether a task is a maintainability scout, whose report files fixes. */
export function isMaintainabilityScout(db: Db, taskId: string): boolean {
  return db.query("SELECT 1 FROM plan_phases ph JOIN plans pl ON pl.id = ph.plan_id WHERE ph.task_id = ?1 AND pl.filed_by = ?2").get(taskId, MAINTAINABILITY_FILER) !== null;
}

/** A fix's identity across weeks: its kind and its first file. */
function fixKey(entry: FixEntry): string {
  return `${entry.kind} in ${entry.where[0]!.replace(/:\d+$/, "")}`;
}

/** A project's open tasks (not dropped, not landed or stopped), with their titles and, for a filed fix, its key. */
function openTasks(db: Db, project: string): { id: string; title: string; key: string | null }[] {
  const rows = db
    .query(
      `SELECT tp.task_id, ph.title, ph.body,
         (SELECT r.state FROM runs r WHERE r.task_id = tp.task_id ORDER BY r.started_at DESC, r.rowid DESC LIMIT 1) AS state
       FROM task_policy tp LEFT JOIN plan_phases ph ON ph.task_id = tp.task_id
       WHERE tp.project_id = ?1 AND NOT EXISTS (SELECT 1 FROM drops d WHERE d.task_id = tp.task_id)`,
    )
    .all(project) as { task_id: string; title: string | null; body: string | null; state: string | null }[];
  const backlog = new Map((readSnapshot(db, "backlog")?.tasks ?? []).map((t) => [t.id, t]));
  return rows
    .filter((r) => r.state === null || !(TASK_ENDED as readonly string[]).includes(r.state))
    .filter((r) => backlog.get(r.task_id)?.state !== "done")
    .map((r) => {
      const task = backlog.get(r.task_id);
      return { id: r.task_id, title: r.title ?? (task ? normalizedTitle(task) : r.task_id), key: KEY_LINE.exec(r.body ?? "")?.[1] ?? null };
    });
}

function refusal(entry: FixEntry): string | null {
  if (entry.title.length === 0) return "no title";
  if (!(FIX_KINDS as readonly string[]).includes(entry.kind)) return `Kind: must be one of ${FIX_KINDS.join(", ")}`;
  if (entry.where.length === 0) return "no Where: line with a file:line";
  if (!entry.body.split("\n").some((l) => l.trim().length > 0 && !FIELD_LINE.test(l.trim()))) return "no words under the title";
  return null;
}

/** What a fix duplicates (one filed for the same kind and file, or whose title says the same thing), as the refusal names it, or null. */
function duplicateOf(entry: FixEntry, covers: readonly { label: string; title: string; key: string | null }[]): string | null {
  const key = fixKey(entry);
  const words = contentWords(entry.title);
  return covers.find((t) => t.key === key || wordsOverlap(words, contentWords(t.title)))?.label ?? null;
}

function shipBody(entry: FixEntry, scoutTask: string): string {
  const words = entry.body.length > SHIP_BODY_MAX ? `${entry.body.slice(0, SHIP_BODY_MAX)}\n[cut at ${SHIP_BODY_MAX} characters]` : entry.body;
  return [
    words,
    "",
    `Filed by the weekly maintainability scout ${scoutTask}; its report has the measures. Make the smallest refactor that removes this: behaviour stays the same, the existing tests pass, and a test covers any code you fold together.`,
    "",
    `Maintainability fix: ${fixKey(entry)}`,
  ].join("\n");
}

/**
 * File a maintainability scout's fixes as `fix` ships of its project: the valid entries ranked by
 * FIX_KINDS (then the report's order), each one an open task already covers skipped, the first
 * MAINTAINABILITY_MAX_SHIPS filed as one approved plan of independent phases; the rest stay in the
 * report. A project opted out since its scout was filed gets none: each valid entry is refused with that
 * reason. Records MAINTAINABILITY_FIXES_KIND whenever the report had entries. Call inside the
 * delivery's transaction.
 */
export function fileFixes(db: Db, input: { project: ProjectRow; scoutTask: string; runId: string; report: string; now: number }): FiledChecks | null {
  const entries = parseFixes(input.report);
  if (entries.length === 0) return null;
  const refused: FiledChecks["refused"] = [];
  const valid: FixEntry[] = [];
  const optedOut = notOptedIn(input.project);
  for (const entry of entries) {
    const why = refusal(entry) ?? optedOut;
    if (why) refused.push({ title: entry.title || "(untitled)", why });
    else valid.push(entry);
  }
  const ranked = valid.toSorted((a, b) => FIX_KINDS.indexOf(a.kind as FixKind) - FIX_KINDS.indexOf(b.kind as FixKind));
  const covers = openTasks(db, input.project.id).map((t) => ({ label: `open task ${t.id}`, title: t.title, key: t.key }));
  const phases: PlanPhase[] = [];
  for (const entry of ranked) {
    const covered = duplicateOf(entry, covers);
    if (covered) refused.push({ title: entry.title, why: `${covered} covers it` });
    else if (phases.length >= MAINTAINABILITY_MAX_SHIPS) refused.push({ title: entry.title, why: `over ${MAINTAINABILITY_MAX_SHIPS} fixes from one report; kept in the report` });
    else {
      phases.push({ title: entry.title, body: shipBody(entry, input.scoutTask), workflow: FIX_WORKFLOW, harness: null, after: [] });
      // A later entry for the same fix in this report is a duplicate too.
      covers.push({ label: `its entry "${sanitizeLine(entry.title, 40)}"`, title: entry.title, key: fixKey(entry) });
    }
  }
  const plan =
    phases.length > 0
      ? recordPlan(db, { project: input.project, title: `Maintainability fixes from ${input.scoutTask}`, phases, sourceTask: null, gateId: null, workflow: FIX_WORKFLOW, filedBy: `maintainability scout (${input.scoutTask})`, state: "approved", now: input.now })
      : null;
  const filed: FiledChecks = { plan: plan?.id ?? null, ships: plan?.phases.map((p) => p.task_id) ?? [], refused };
  appendEvent(db, { source: "cli", kind: MAINTAINABILITY_FIXES_KIND, runId: input.runId, taskId: input.scoutTask, payload: { ...filed, project: input.project.id }, ts: input.now });
  return filed;
}
