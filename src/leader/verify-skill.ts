import { FlowrynError } from "../api/errors.ts";
import { flowrynCheckout } from "../build-stamp.ts";
import { tx, type Db } from "../db/db.ts";
import { appendEvent } from "../db/events.ts";
import { requestCancel } from "../lifecycle/operations.ts";
import { recordPlan, type PlanPhase } from "../lifecycle/plans.ts";
import type { ProjectRow } from "../lifecycle/projects.ts";
import type { RunRow, RunWithPolicy } from "../lifecycle/runs.ts";
import type { GitRunner } from "../policy/landed.ts";
import { changedSinceFork, lineCountsSinceFork } from "../verify/changed.ts";
import { inVerifySkill, projectVerifySkills } from "../skills/project-verify.ts";
import { sameCheckout } from "../util/checkout.ts";
import { ulid } from "../util/ulid.ts";
import { openScout } from "./corrections.ts";
import { day, landedShips, previousWeeklyPass } from "./maintainability.ts";

/**
 * The weekly verify-skill refresh (docs/notes/2026-12-17-the-verifier-drives-n4.md). On the weekly corrections
 * pass's timer, right after the maintainability scouts, each code project whose primary checkout has a verify skill
 * (`.claude/skills/verify-<name>/`), that landed a ship in the week, with no refresh still open, gets one approved
 * one-phase plan: a `fix` ship that reads each feature guide against the code, runs Doctor and one live pass, and
 * records each guide clean, changed or blocked. It is a ship, not a scout, so its edits reach the default branch
 * through the project's merge gate; delivery refuses any change outside the skill (requireVerifySkillOnly). The
 * trigger, the file check and the scope are plain code; reading guides and driving the app are the model's part.
 *
 * The same pass also files, at most once a week, a write: an approved `fix` ship that writes a verify skill for the
 * busiest code project without one and proves it with one live pass. A project gets one automatic try, ever, and
 * Flowryn itself is never a candidate. A write for a project with no surface to drive ends in a `No surface:` report,
 * which closes the task without an item (closeNoSurfaceWrite).
 */

export const VERIFY_SKILL_FILER = "daemon (weekly verify-skill refresh)";
export const VERIFY_SKILL_WRITER = "daemon (weekly verify-skill write)";
export const VERIFY_SKILL_PASS_KIND = "verify_skill.pass";
/** The first line of a write's blocked report when the project has nothing to drive; Flowryn then cancels the task as a stop. */
export const NO_SURFACE_MARKER = "No surface:";
export const VERIFY_SKILL_NO_SURFACE_KIND = "verify_skill.no_surface";
/** Build, a one-lens review a small diff skips, ship: the built-in ship with no design stage. */
const VERIFY_SKILL_WORKFLOW = "fix";
/** Landed ships in the week a project needs before a write is worth its live run. */
const WRITE_MIN_SHIPS = 2;
/** The landed ships the brief names, newest last. */
const LANDED_LISTED_MAX = 30;
/** The repository-root files a write may add its pointer line to; a nested one is an ordinary out-of-scope path. */
const POINTER_FILES = ["CLAUDE.md", "AGENTS.md"];
/** Most lines a write adds across the pointer files. */
const WRITE_POINTER_LINES = 3;
/** Most paths a scope refusal names; the rest are counted. */
const SHOWN_PATHS = 5;

/** The refresh's brief: the template every refresh gets, filled in for its project, skills and week. */
export function refreshBrief(project: Pick<ProjectRow, "id">, skills: readonly string[], since: number, until: number, landed: readonly string[]): string {
  const dirs = skills.map((s) => s.replace(/\/SKILL\.md$/, "/"));
  return [
    `Refresh ${project.id}'s verify skill${skills.length === 1 ? "" : "s"} (${dirs.join(", ")}) against the code as of ${day(until)}: keep each feature guide true. Change only files under .claude/skills/verify-*/; Flowryn refuses a delivery that changes anything else.`,
    "",
    `${landed.length} ship${landed.length === 1 ? "" : "s"} landed since ${day(since)}: ${landed.slice(-LANDED_LISTED_MAX).join(", ")}. Read their changes first: they are what may have moved a route, a seed fact or a step.`,
    "",
    "For each skill:",
    "1. Read its SKILL.md and every guide in its features/ against the current code: each route still exists and is owned by one guide, each seed fact is still seeded, each Drive step still matches the screen it names, each gotcha still applies.",
    "2. Run its Launch and Doctor, then one live pass of each guide's Drive steps, by its own rules (its ports, its browser session, its evidence folder under $TMPDIR, never in the worktree), and its Cleanup at the end.",
    "3. Judge each guide: clean (code and live pass match), changed (you edited it: what and why), or blocked (the step and the output; a launch or Doctor failure blocks every guide).",
    "4. Edit only what is wrong: a moved route, a renamed control, a seed fact, a step. A route no guide owns: add it to a guide or the index's not-mapped list. A product bug you find is a line in the pull request, not a fix.",
    "5. Record today's date, the commit you checked and each guide's result in the skill's index (features/README.md, else the SKILL.md's Features part), so every week has a true record to commit.",
    "",
    "Put the per-guide table (guide, result, what changed or why blocked) in the pull request body. Never edit product code, tests, other docs or another skill's files.",
  ].join("\n");
}

/** The write's brief: the template every write gets, filled in for its project and week. */
export function writeBrief(project: Pick<ProjectRow, "id">, ships: readonly string[], since: number, until: number): string {
  return [
    `Write a verify skill for ${project.id} as of ${day(until)}: the steps an agent follows to start the app, drive it the way a user does and prove a change works. Then run it once for real. Change only files under .claude/skills/verify-*/, plus one pointer line in the root CLAUDE.md or AGENTS.md; Flowryn refuses a delivery that changes anything else.`,
    "",
    `${ships.length} ship${ships.length === 1 ? "" : "s"} landed since ${day(since)} with no skill to check them: ${ships.slice(-LANDED_LISTED_MAX).join(", ")}.`,
    "",
    "1. Work it out from the repo. Find the surface a user touches (web UI, CLI or TUI, API, desktop app), how it starts locally (the repo's own dev command), how an agent can drive it (existing harnesses first: Playwright specs, chrome-devtools-axi for a web UI, a PTY or tmux session for a CLI, curl for an API), what evidence it can capture, and whether two instances can run side by side.",
    '2. No surface, no skill. If there is nothing an agent can drive (configuration code, a library with no runnable entry point), make no commits. End the build stage blocked, with a report whose first line is exactly "No surface: <why, in one line>", then the checks the project does have. Flowryn closes the task itself and never files it again.',
    `3. Write the skill at .claude/skills/verify-<name>/, where <name> is a short name for the project (such as ${project.id}). Its SKILL.md has frontmatter (name, and a description naming the app, its surface and when to use it) and these sections: Launch (from an empty data directory to usable, with migrations and seed data, and how to tell it is ready), Doctor (one read-only check that this instance is worth driving), Drive (real selectors, commands and routes from this repo), Evidence (the proof standards: the real user path, the action and the state it leads to, side effects checked), Cleanup (removes the instances and scratch state it made, never the evidence) and Helpers (each script executable, its use shown). Add features/README.md and one guide for each of the 3 to 5 main user-facing features, each with the parts Sub-features, How to get to it, Driving it and Gotchas.`,
    "4. Write Flowryn's rules into the skill, because unattended workers follow it:",
    "   - serve on 127.0.0.1, on a free port from 8082 to 8089, never 8081;",
    "   - label any container it starts with flowryn.run=$FLOWRYN_RUN;",
    "   - use its own browser session;",
    "   - keep evidence under $TMPDIR, never in the worktree;",
    "   - stop only what it started, never by process name;",
    "   - every command is one plain command a worker runs in its own Bash call: no &&, ;, |, $(, backticks, eval, export, cd, or a variable set for a later step. State kept between steps lives in a helper script, not in shell variables.",
    "5. Prove it once. Run the skill's own Launch, Doctor, the Drive steps of one guide, Evidence and Cleanup. After Cleanup, check that the evidence still exists. Fix what fails, and run Cleanup after every failed try. Note what ran, what it proved and every step you did not exercise: a skill that was never run is a draft.",
    "6. Add one pointer line to the root CLAUDE.md (or to AGENTS.md when CLAUDE.md only imports it) naming the skill and when to use it. Change nothing else in that file. With neither file, create CLAUDE.md holding only that line.",
    "7. Put the proof in the pull request body: the commands run, the result of each step, where the evidence is, and anything left unproved. A product bug you find is a line there, not a fix. Never edit product code, tests, other docs or another skill's files.",
  ].join("\n");
}

export type VerifySkillTaskKind = "refresh" | "write";

export interface VerifySkillPass {
  /** The previous weekly pass, where this one's week starts; null on the first pass, which files nothing. */
  since: number | null;
  until: number;
  /** A write's `skills` is empty: it has none yet. */
  filed: { project: string; kind: VerifySkillTaskKind; plan: string; task: string; skills: string[] }[];
  skipped: { project: string; why: string }[];
}

interface WriteCandidate {
  project: ProjectRow;
  ships: string[];
}

/**
 * File the week's verify-skill tasks, for code projects not removed that landed a ship (not a verify-skill task)
 * since the previous weekly pass. A project whose primary checkout has a verify skill gets a refresh, unless one is
 * still open (skipped with the reason). Of the projects without one, the busiest write candidate (writeCandidate),
 * ties by id, gets a write. Each is an approved one-phase `fix` plan. A quiet week files nothing. Call it when the
 * weekly corrections pass ran, so it shares that pass's timer. `checkout` is the running Flowryn's own, so it never
 * writes for itself; null excludes nothing. One transaction and one event.
 */
export function verifySkillPass(db: Db, projects: readonly ProjectRow[], now: number, checkout: string | null = flowrynCheckout()): VerifySkillPass {
  return tx(db, () => {
    const since = previousWeeklyPass(db, now);
    const pass: VerifySkillPass = { since, until: now, filed: [], skipped: [] };
    if (since !== null) fileWeek(db, projects, since, now, checkout, pass);
    appendEvent(db, { source: "daemon", kind: VERIFY_SKILL_PASS_KIND, payload: { ...pass }, ts: now });
    return pass;
  });
}

/** The refreshes, then the one write, for the week [since, now), into `pass`. */
function fileWeek(db: Db, projects: readonly ProjectRow[], since: number, now: number, checkout: string | null, pass: VerifySkillPass): void {
  const landed = landedShips(db, since, now);
  const candidates: WriteCandidate[] = [];
  for (const project of projects) {
    if (project.removed_at != null || project.kind === "notes") continue;
    const ships = (landed.get(project.id) ?? []).filter((task) => verifySkillTaskKind(db, task) === null);
    if (ships.length === 0) continue;
    const skills = projectVerifySkills(project.path);
    if (skills.length === 0) {
      if (writeCandidate(db, project, ships, checkout)) candidates.push({ project, ships });
      continue;
    }
    const open = openScout(db, project.id, VERIFY_SKILL_FILER);
    if (open) {
      pass.skipped.push({ project: project.id, why: `${open}, the last verify-skill refresh, is still open` });
      continue;
    }
    const title = `Refresh the verify skill (${project.id}, week to ${day(now)})`;
    pass.filed.push({ ...fileVerifySkillTask(db, project, "refresh", title, refreshBrief(project, skills, since, now, ships), now), skills });
  }
  const busiest = candidates.toSorted((a, b) => b.ships.length - a.ships.length || (a.project.id < b.project.id ? -1 : 1))[0];
  if (!busiest) return;
  const title = `Write a verify skill (${busiest.project.id}, week to ${day(now)})`;
  pass.filed.push({ ...fileVerifySkillTask(db, busiest.project, "write", title, writeBrief(busiest.project, busiest.ships, since, now), now), skills: [] });
}

/**
 * A project without a verify skill is worth a write when it landed at least WRITE_MIN_SHIPS ships this week, is not
 * the running Flowryn's own checkout, and never had a write filed, in any state: one automatic try per project.
 */
function writeCandidate(db: Db, project: ProjectRow, ships: readonly string[], checkout: string | null): boolean {
  if (ships.length < WRITE_MIN_SHIPS) return false;
  if (checkout !== null && sameCheckout(project.path, checkout)) return false;
  return db.query("SELECT 1 FROM plans WHERE project_id = ?1 AND filed_by = ?2").get(project.id, VERIFY_SKILL_WRITER) === null;
}

const FILER_OF: Record<VerifySkillTaskKind, string> = { refresh: VERIFY_SKILL_FILER, write: VERIFY_SKILL_WRITER };

function fileVerifySkillTask(db: Db, project: ProjectRow, kind: VerifySkillTaskKind, title: string, body: string, now: number): { project: string; kind: VerifySkillTaskKind; plan: string; task: string } {
  const phase: PlanPhase = { title, body, workflow: VERIFY_SKILL_WORKFLOW, harness: null, after: null };
  const plan = recordPlan(db, { project, title, phases: [phase], sourceTask: null, gateId: null, workflow: VERIFY_SKILL_WORKFLOW, filedBy: FILER_OF[kind], state: "approved", now });
  return { project: project.id, kind, plan: plan.id, task: plan.phases[0]!.task_id };
}

/** Which verify-skill task a task is, refresh or write, by its plan's filer; null for any other task. */
export function verifySkillTaskKind(db: Db, taskId: string): VerifySkillTaskKind | null {
  const row = db
    .query("SELECT pl.filed_by FROM plan_phases ph JOIN plans pl ON pl.id = ph.plan_id WHERE ph.task_id = ?1 AND pl.filed_by IN (?2, ?3)")
    .get(taskId, VERIFY_SKILL_FILER, VERIFY_SKILL_WRITER) as { filed_by: string } | null;
  if (row === null) return null;
  return row.filed_by === VERIFY_SKILL_FILER ? "refresh" : "write";
}

/**
 * A write's `blocked` report whose first non-empty line starts with NO_SURFACE_MARKER ends the task: Flowryn
 * requests a daemon cancel with that line as its reason and no resume note, so it is a stop and no item reaches
 * the leader. The event is appended once per run, and a repeat report finds the open cancel. Call inside a
 * transaction. Returns whether the report closed the write; any other report changes nothing.
 */
export function closeNoSurfaceWrite(db: Db, run: RunRow, status: string, body: string, now: number): boolean {
  if (status !== "blocked") return false;
  const reason = body.split("\n").find((line) => line.trim().length > 0)?.trim() ?? "";
  if (!reason.startsWith(NO_SURFACE_MARKER) || verifySkillTaskKind(db, run.task_id) !== "write") return false;
  requestCancel(db, run, { id: ulid(now), by: "daemon", reason, source: "daemon", now });
  if (!db.query("SELECT 1 FROM events WHERE kind = ?1 AND run_id = ?2").get(VERIFY_SKILL_NO_SURFACE_KIND, run.id)) {
    appendEvent(db, { source: "daemon", kind: VERIFY_SKILL_NO_SURFACE_KIND, runId: run.id, taskId: run.task_id, payload: { task: run.task_id, run: run.id, reason }, ts: now });
  }
  return true;
}

/**
 * A verify-skill task's delivery changes only files under `.claude/skills/verify-<name>/` against its base; a write
 * may also add a pointer line (at most WRITE_POINTER_LINES, none removed) to the repository-root CLAUDE.md or
 * AGENTS.md. Any other task passes.
 */
export async function requireVerifySkillOnly(db: Db, git: GitRunner, run: RunWithPolicy, base: string): Promise<void> {
  const kind = verifySkillTaskKind(db, run.task_id);
  if (kind === null) return;
  const changed = await changedSinceFork(git, run.worktree_path, base);
  if ("error" in changed) throw new FlowrynError("verify_skill_scope", `cannot list what your branch changes against ${base}: ${changed.error}`);
  const outside = changed.files.filter((path) => !inVerifySkill(path));
  const pointers = kind === "write" ? outside.filter((path) => POINTER_FILES.includes(path)) : [];
  const stray = outside.filter((path) => !pointers.includes(path));
  if (stray.length > 0) {
    const more = stray.length > SHOWN_PATHS ? ` (+${stray.length - SHOWN_PATHS} more)` : "";
    throw new FlowrynError(
      "verify_skill_scope",
      `a verify-skill ${kind} changes only its skill${kind === "write" ? " and adds a pointer line to CLAUDE.md or AGENTS.md" : ""}, but your branch also changes ${stray.slice(0, SHOWN_PATHS).join(", ")}${more}`,
      `drop those changes from your branch (${kind === "write" ? `only the skill folder plus at most ${WRITE_POINTER_LINES} added lines in the root CLAUDE.md or AGENTS.md may differ` : "only files under .claude/skills/verify-*/ may differ"} from where it forks), then deliver again; a product bug goes in the pull request body`,
    );
  }
  if (pointers.length === 0) return;
  const counts = await lineCountsSinceFork(git, run.worktree_path, base, pointers);
  if ("error" in counts) throw new FlowrynError("verify_skill_scope", `cannot count what your branch changes in ${pointers.join(", ")}: ${counts.error}`);
  if (counts.removed === 0 && counts.added <= WRITE_POINTER_LINES) return;
  throw new FlowrynError(
    "verify_skill_scope",
    `a verify-skill write adds at most ${WRITE_POINTER_LINES} lines and removes none in ${pointers.join(" and ")}, but your branch adds ${counts.added} and removes ${counts.removed}`,
    "keep one pointer line in CLAUDE.md (or AGENTS.md) and revert every other change to it, then deliver again",
  );
}
