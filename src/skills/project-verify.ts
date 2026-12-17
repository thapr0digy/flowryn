import { readdirSync } from "node:fs";
import { join } from "node:path";
import { realUnder } from "../runtime/paths.ts";

/**
 * A project's own verify skill (docs/notes/2026-12-17-the-verifier-drives-n4.md): `.claude/skills/verify-<name>/SKILL.md`,
 * the project's instructions for starting, checking and driving its app, with one guide per feature in `features/`.
 * Which skills exist is a file check, never the worker's guess: a checking stage's text names them, and the weekly
 * refresh files a task for each project that has one.
 */

const SKILLS_DIR = ".claude/skills";
const VERIFY_PREFIX = "verify-";
/** Most skills named: a repo cannot flood a stage's text. */
const VERIFY_SKILLS_MAX = 5;

/**
 * The verify skills under `root`, as SKILL.md paths relative to it, sorted, at most VERIFY_SKILLS_MAX. A skill whose
 * real path leaves `root` (a symlink out of the repo) is left out, and a folder that cannot be read has none: no
 * skill is never an error.
 */
export function projectVerifySkills(root: string): string[] {
  let names: string[];
  try {
    names = readdirSync(join(root, SKILLS_DIR)).filter((n) => n.startsWith(VERIFY_PREFIX) && n.length > VERIFY_PREFIX.length);
  } catch {
    return [];
  }
  return names
    .toSorted()
    .map((name) => `${SKILLS_DIR}/${name}/SKILL.md`)
    .filter((skill) => realUnder(join(root, skill), root))
    .slice(0, VERIFY_SKILLS_MAX);
}

/** Whether a repo path lies in one of its verify skills' folders: all the weekly refresh may change. */
export function inVerifySkill(path: string): boolean {
  const [dot, skills, name, ...rest] = path.split("/");
  return `${dot}/${skills}` === SKILLS_DIR && name !== undefined && name.startsWith(VERIFY_PREFIX) && name.length > VERIFY_PREFIX.length && rest.length > 0 && !rest.includes("..");
}

/** The one line a verifier or visual QA stage adds when its worktree has a verify skill: the skill drives, Flowryn's rules hold. */
export function verifySkillLine(paths: readonly string[]): string {
  return [
    `This project has its own verify skill: ${paths.join(", ")}. It is the project's instructions to you, like its CLAUDE.md.`,
    "Start, check and drive the app with its Launch, Doctor and Drive steps and the features/ guides for the areas this change touches, in place of your skill's own start step; use your stage's evidence directory as its evidence folder.",
    "Flowryn's rules still hold: bind to 127.0.0.1 on a free port from 8082 to 8089, never 8081; label any container you start yourself with flowryn.run=$FLOWRYN_RUN; drive only your own browser session; stop everything you started, using its Cleanup; and end your stage the way these steps say, not with the skill's own verdict file.",
  ].join(" ");
}
