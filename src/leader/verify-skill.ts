import { FlowrynError } from "../api/errors.ts";
import { tx, type Db } from "../db/db.ts";
import { appendEvent } from "../db/events.ts";
import { recordPlan, type PlanPhase } from "../lifecycle/plans.ts";
import type { ProjectRow } from "../lifecycle/projects.ts";
import type { RunWithPolicy } from "../lifecycle/runs.ts";
import type { GitRunner } from "../policy/landed.ts";
import { changedSinceFork } from "../verify/changed.ts";
import { inVerifySkill, projectVerifySkills } from "../skills/project-verify.ts";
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
 */

export const VERIFY_SKILL_FILER = "daemon (weekly verify-skill refresh)";
export const VERIFY_SKILL_PASS_KIND = "verify_skill.pass";
/** Build, a one-lens review a small diff skips, ship: the built-in ship with no design stage. */
const REFRESH_WORKFLOW = "fix";
/** The landed ships the brief names, newest last. */
const LANDED_LISTED_MAX = 30;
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

export interface VerifySkillPass {
  /** The previous weekly pass, where this one's week starts; null on the first pass, which files nothing. */
  since: number | null;
  until: number;
  filed: { project: string; plan: string; task: string; skills: string[] }[];
  skipped: { project: string; why: string }[];
}

/**
 * File the week's verify-skill refreshes: one approved one-phase `fix` plan per code project, not removed, whose
 * primary checkout has a verify skill and that landed a ship since the previous weekly pass, with no refresh still
 * open (skipped with the reason). A quiet week files nothing: no landed code, no drifted guide. Call it when the
 * weekly corrections pass ran, so it shares that pass's timer. One transaction and one event.
 */
export function verifySkillPass(db: Db, projects: readonly ProjectRow[], now: number): VerifySkillPass {
  return tx(db, () => {
    const since = previousWeeklyPass(db, now);
    const pass: VerifySkillPass = { since, until: now, filed: [], skipped: [] };
    const landed = since === null ? new Map<string, string[]>() : landedShips(db, since, now);
    for (const project of projects) {
      if (since === null || project.removed_at != null || project.kind === "notes") continue;
      const ships = (landed.get(project.id) ?? []).filter((task) => !isVerifySkillRefresh(db, task));
      if (ships.length === 0) continue;
      const skills = projectVerifySkills(project.path);
      if (skills.length === 0) continue;
      const open = openScout(db, project.id, VERIFY_SKILL_FILER);
      if (open) {
        pass.skipped.push({ project: project.id, why: `${open}, the last verify-skill refresh, is still open` });
        continue;
      }
      const title = `Refresh the verify skill (${project.id}, week to ${day(now)})`;
      const phase: PlanPhase = { title, body: refreshBrief(project, skills, since, now, ships), workflow: REFRESH_WORKFLOW, harness: null, after: null };
      const plan = recordPlan(db, { project, title, phases: [phase], sourceTask: null, gateId: null, workflow: REFRESH_WORKFLOW, filedBy: VERIFY_SKILL_FILER, state: "approved", now });
      pass.filed.push({ project: project.id, plan: plan.id, task: plan.phases[0]!.task_id, skills });
    }
    appendEvent(db, { source: "daemon", kind: VERIFY_SKILL_PASS_KIND, payload: { ...pass }, ts: now });
    return pass;
  });
}

/** Whether a task is a weekly verify-skill refresh, whose delivery may change only the skill. */
export function isVerifySkillRefresh(db: Db, taskId: string): boolean {
  return db.query("SELECT 1 FROM plan_phases ph JOIN plans pl ON pl.id = ph.plan_id WHERE ph.task_id = ?1 AND pl.filed_by = ?2").get(taskId, VERIFY_SKILL_FILER) !== null;
}

/** A refresh's delivery changes only files under `.claude/skills/verify-<name>/` against its base; any other task passes. */
export async function requireVerifySkillOnly(db: Db, git: GitRunner, run: RunWithPolicy, base: string): Promise<void> {
  if (!isVerifySkillRefresh(db, run.task_id)) return;
  const changed = await changedSinceFork(git, run.worktree_path, base);
  if ("error" in changed) throw new FlowrynError("verify_skill_scope", `cannot list what your branch changes against ${base}: ${changed.error}`);
  const outside = changed.files.filter((path) => !inVerifySkill(path));
  if (outside.length === 0) return;
  const more = outside.length > SHOWN_PATHS ? ` (+${outside.length - SHOWN_PATHS} more)` : "";
  throw new FlowrynError(
    "verify_skill_scope",
    `a verify-skill refresh changes only its skill, but your branch also changes ${outside.slice(0, SHOWN_PATHS).join(", ")}${more}`,
    "drop those changes from your branch (only files under .claude/skills/verify-*/ may differ from where it forks), then deliver again; a product bug goes in the pull request body",
  );
}
