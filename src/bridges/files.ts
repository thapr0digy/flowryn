import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { ensureDir, writeIfChanged } from "../util/fsx.ts";
import { VERSION } from "../version.ts";
import { leaderSettings } from "./claude/settings.ts";
import { SKILL_NAME, skillMarkdown } from "./skill.ts";
import { CORRECT_SKILL_NAME } from "../skills/correct.ts";
import { skillMarkdown as workerSkillMarkdown, STAGE_SKILLS } from "../skills/stages.ts";
import { toolMap } from "../policy/toolkit.ts";
import { readLivePreferences } from "../leader/preferences.ts";
import type { StaticLayers } from "../policy/static.ts";
import { LEADER_PLUGIN_NAME } from "../config/leader.ts";
// Embedded by `bun build --compile` (a $bunfs path there); the source path in development.
import leaderExtensionAsset from "./pi/flowryn-leader.ts" with { type: "file" };

/**
 * The leader files (design section 15): the Claude settings file, the flowryn
 * skill and the correct skill (as a Claude plugin and as Pi skills), the Pi leader extension, a
 * `flowryn` command on PATH, and the appended system prompt (cutover C3: the
 * terse style block, the shipped leader rules, your own `preferences.md` and the toolkit's tool map, concatenated into
 * `system-prompt.md`), all under `<home>/leader/`. `flowryn lead` rewrites
 * them on every launch, so they always match the binary that runs;
 * `preferences.md` itself is yours, written by the retired cutover import or the
 * leader, never by `lead`; its lines past an `(until YYYY-MM-DD)` date are left
 * out of the prompt (src/leader/preferences.ts).
 */

export interface LeaderFiles {
  dir: string;
  claudeSettings: string;
  claudePlugin: string;
  piExtension: string;
  skillDir: string;
  /** The correct skill's directory (src/skills/correct.ts), a second Pi --skill. */
  correctSkillDir: string;
  /** The style block file, or null when [style] terse = false. */
  style: string | null;
  /** The file the harness appends to its system prompt: the style block, your preferences and the tool map. */
  appendPrompt: string;
  /** A directory holding a `flowryn` command, put first on the leader's PATH. */
  binDir: string;
  /** The absolute flowryn command the hooks and the extension run. */
  bin: string;
}

export interface LeaderFilesInput {
  home: string;
  /** The daemon socket the leader's Bash tool must reach. */
  socket: string;
  /** How to run this flowryn: the compiled binary, or bun plus the entry script. */
  command: string[];
  /** The style block ([style], design section 11), or null when it is off. */
  style: string | null;
  /** The toolkit's static layer for the Claude settings (src/policy/static.ts). */
  toolkit: StaticLayers;
  /** [leader] disable_plugins, for the Claude settings file (src/config/leader.ts). */
  disabledPlugins?: readonly string[];
  /** [leader] subagent_model, for the Claude settings file (src/config/leader.ts). */
  subagentModel: string;
  /** [leader] wake_seconds, stated in leader rule 11 (src/config/leader.ts). */
  wakeSeconds: number;
}

/**
 * The general leader rules, each learned from a correction (docs/notes/2026-11-29-phase-general-leader-sn.md).
 * Shipped text in system-prompt.md, not the skill (its 6,000-character budget); the user's
 * preferences.md follows them, so a preference of theirs wins. Rule 11 states [leader] wake_seconds,
 * the one delay the leader's pre-tool hook lets a ScheduleWakeup ask for.
 */
export function leaderRules(wakeSeconds: number): string {
  return [
    "# Leader rules (built in; your preferences below override them)",
    "1. Before relaying a worker's recommended wait, timeout, threshold, default or cap, check its cost: what waits behind it, how often it fires, what breaks if it is wrong. Say the cost, and disagree when warranted.",
    "2. Name work by its feature name, never a bare plan or task ID; an ID goes only in parentheses.",
    "3. While the user is away under autonomy, never park a worker on a chat question the grant covers: decide it after a second look, record why, and list it in the return brief. Questions outside the grant and what needs the user's own hands wait.",
    "4. Answer a q<N> before dismissing its item.",
    "5. Review and design pages: Lavish while the user is at the keyboard, private claude.ai artifacts while away.",
    "6. Visual UI changes: show the design and wait for the user's go while they are at the Mac; while away under a grant, rule 3 applies.",
    "7. Designs take the simplest option that is still security conscious; before adding infrastructure (keys, services, credentials), ask for the simplest secure alternative.",
    "8. Gap-check every design before presenting it (the design-gap-check skill, when installed).",
    "9. A project with a push remote: see that main is pushed after landings (push_after_landing does it); there, a CI result on its main wakes you as a main_ci item; elsewhere, read main's CI yourself. Fix a red one with dispatch --fixes-main <what broke>.",
    "10. Small edits go through Edit or Write; for a bulk or repeated edit, write a script, prove it on one file, then run it. Commit the script when a reviewer would rerun it.",
    `11. Flowryn wakes you within about a minute of each event you would poll for (a ready PR, a landing, a gate, an item or question, a phase start). When you run a loop, schedule every wake-up at exactly ${wakeSeconds} s (Flowryn refuses any other delay); end it with stop: true.`,
    "12. Independent changes ship as parallel PRs off main; chain only work that builds on other work.",
    "13. Settle a choice by running a prototype, not by asking.",
  ].join("\n");
}

let extensionSource: string | null = null;

export async function leaderExtensionSource(): Promise<string> {
  if (extensionSource === null) extensionSource = await Bun.file(leaderExtensionAsset as unknown as string).text();
  return extensionSource;
}

export function leaderDir(home: string): string {
  return join(home, "leader");
}

export async function writeLeaderFiles(input: LeaderFilesInput): Promise<LeaderFiles> {
  const dir = leaderDir(input.home);
  ensureDir(dir, 0o700);
  const binDir = join(dir, "bin");
  ensureDir(binDir, 0o700);
  const bin = join(binDir, "flowryn");
  writeIfChanged(bin, `#!/bin/sh\nexec ${input.command.map((c) => JSON.stringify(c)).join(" ")} "$@"\n`, 0o700);

  const claudeSettings = join(dir, "claude-settings.json");
  writeIfChanged(claudeSettings, JSON.stringify(leaderSettings({ bin, socket: input.socket, toolkit: input.toolkit, disabledPlugins: input.disabledPlugins, subagentModel: input.subagentModel }), null, 2) + "\n");

  const skill = skillMarkdown();
  const skillDir = join(dir, "skills", SKILL_NAME);
  ensureDir(skillDir, 0o700);
  writeIfChanged(join(skillDir, "SKILL.md"), skill);

  const claudePlugin = join(dir, "claude-plugin");
  ensureDir(join(claudePlugin, ".claude-plugin"), 0o700);
  ensureDir(join(claudePlugin, "skills", SKILL_NAME), 0o700);
  writeIfChanged(
    join(claudePlugin, ".claude-plugin", "plugin.json"),
    JSON.stringify({ name: LEADER_PLUGIN_NAME, version: VERSION, description: "The Flowryn leader skill, loaded only by flowryn lead" }, null, 2) + "\n",
  );
  writeIfChanged(join(claudePlugin, "skills", SKILL_NAME, "SKILL.md"), skill);

  // The correct skill: the same text the workers get, so a leader that sees a correction repeat turns it into a check.
  const correct = workerSkillMarkdown(STAGE_SKILLS.find((s) => s.name === CORRECT_SKILL_NAME)!);
  const correctSkillDir = join(dir, "skills", CORRECT_SKILL_NAME);
  ensureDir(correctSkillDir, 0o700);
  writeIfChanged(join(correctSkillDir, "SKILL.md"), correct);
  ensureDir(join(claudePlugin, "skills", CORRECT_SKILL_NAME), 0o700);
  writeIfChanged(join(claudePlugin, "skills", CORRECT_SKILL_NAME, "SKILL.md"), correct);

  const piExtension = join(dir, "flowryn-leader.ts");
  writeIfChanged(piExtension, await leaderExtensionSource());

  const stylePath = join(dir, "style.md");
  let style: string | null = null;
  if (input.style) {
    writeIfChanged(stylePath, input.style + "\n");
    style = stylePath;
  } else if (existsSync(stylePath)) rmSync(stylePath, { force: true });

  // The user's preferences (cutover C3) are theirs: written by the retired import or the leader, never by lead.
  // A time-boxed line past its (until) date stays out of the prompt; the session-start hook lists it for deletion.
  const preferences = readLivePreferences(dir, Date.now())?.text ?? null;
  const appendPath = join(dir, "system-prompt.md");
  // The leader rules and the tool map are always there, even with [style] terse = false: they are rules, not style.
  const parts = [input.style, leaderRules(input.wakeSeconds), preferences, toolMap("leader")].filter((p): p is string => typeof p === "string" && p.length > 0);
  writeIfChanged(appendPath, parts.join("\n\n") + "\n");

  return { dir, claudeSettings, claudePlugin, piExtension, skillDir, correctSkillDir, style, appendPrompt: appendPath, binDir, bin };
}
