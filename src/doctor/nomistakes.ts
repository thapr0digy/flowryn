import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { resolveTool, type FlowrynConfig } from "../config/config.ts";
import { stateFiles } from "../config/paths.ts";
import { upkeepConfig } from "../config/upkeep.ts";
import { openDb } from "../db/db.ts";
import { noMistakesSettingsPath } from "../harness/claude/nomistakes-settings.ts";
import { noMistakesProjects, type NmProject } from "../lifecycle/projects.ts";
import { gitRunner } from "../policy/git.ts";
import type { GitRunner } from "../policy/landed.ts";
import type { Check } from "./doctor.ts";

/**
 * `flowryn doctor`'s word on no-mistakes' CI conflict repair: with
 * `auto_fix.ci` above 0 its CI monitor rebases and force-pushes a PR that
 * starts to conflict with its base, racing `[upkeep] nudge_conflicts` (which
 * sends the ship back to merge instead). The effective value is the repo's
 * `.no-mistakes.yaml` on the default branch over `$NM_HOME/config.yaml`
 * (default `~/.no-mistakes/config.yaml`) over no-mistakes' own default.
 * It also checks that no-mistakes' claude agent hides PR attribution
 * (`attributionCheck`) and starts with Flowryn's lean settings file
 * (`leanSettingsCheck`). Read-only: it never edits either file.
 */

/** no-mistakes' default `auto_fix.ci` (its config sample, v1.84.0), when neither file sets it. */
export const NM_DEFAULT_AUTO_FIX_CI = 3;

/** One config layer's word on `auto_fix.ci`: where it was read, and what it says. */
export type AutoFixLayer = { where: string; state: "absent" } | { where: string; state: "set"; value: number } | { where: string; state: "invalid"; detail: string };

/** Read `auto_fix.ci` from one YAML file's text. */
export function readAutoFixCi(where: string, text: string | null): AutoFixLayer {
  if (text === null) return { where, state: "absent" };
  let doc: unknown;
  try {
    doc = Bun.YAML.parse(text);
  } catch (error) {
    return { where, state: "invalid", detail: `does not parse as YAML (${(error as Error).message.split("\n")[0]})` };
  }
  const autoFix = doc !== null && typeof doc === "object" ? (doc as Record<string, unknown>).auto_fix : undefined;
  if (autoFix === undefined || autoFix === null) return { where, state: "absent" };
  if (typeof autoFix !== "object" || Array.isArray(autoFix)) return { where, state: "invalid", detail: "auto_fix is not a mapping" };
  const ci = (autoFix as Record<string, unknown>).ci;
  if (ci === undefined || ci === null) return { where, state: "absent" };
  if (typeof ci !== "number" || !Number.isInteger(ci) || ci < 0) return { where, state: "invalid", detail: `auto_fix.ci is ${JSON.stringify(ci)}, not a whole number` };
  return { where, state: "set", value: ci };
}

/** The check for one project: the repo layer over the global one over the default. */
export function autoFixCheck(project: NmProject, repo: AutoFixLayer, global: AutoFixLayer): Check {
  const check = `no-mistakes auto_fix.ci (${project.id})`;
  const fix = `add \`auto_fix: { ci: 0 }\` to .no-mistakes.yaml on ${project.default_branch}`;
  for (const layer of [repo, global]) {
    if (layer.state === "invalid") return { check, status: "warn", detail: `${layer.where} ${layer.detail}, so the effective value is unknown; ${fix}` };
  }
  const effective = repo.state === "set" ? repo : global.state === "set" ? global : null;
  const value = effective?.value ?? NM_DEFAULT_AUTO_FIX_CI;
  const from = effective ? effective.where : `no-mistakes' default; neither ${repo.where} nor ${global.where} sets it`;
  if (value === 0) return { check, status: "ok", detail: `0 (from ${from}): a conflicting PR parks for the conflict nudge` };
  const line = repo.state === "set" ? `set \`ci: 0\` under auto_fix in .no-mistakes.yaml on ${project.default_branch}` : fix;
  return {
    check,
    status: "warn",
    detail: `${value} (from ${from}) while [upkeep] nudge_conflicts is on: no-mistakes' CI monitor rebases and force-pushes a PR that conflicts, racing the nudge; ${line}`,
  };
}

/** The repo's `.no-mistakes.yaml` on its default branch: origin's, else the local branch. Null text when the file is not there. */
export async function readRepoConfig(git: GitRunner, project: NmProject): Promise<{ where: string; text: string | null } | { where: string; error: string }> {
  for (const ref of [`origin/${project.default_branch}`, project.default_branch]) {
    if ((await git(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], project.path)).code !== 0) continue;
    const where = `.no-mistakes.yaml on ${ref}`;
    if ((await git(["cat-file", "-e", `${ref}:.no-mistakes.yaml`], project.path)).code !== 0) return { where, text: null };
    const shown = await git(["show", `${ref}:.no-mistakes.yaml`], project.path);
    return shown.code === 0 ? { where, text: shown.stdout } : { where, error: `cannot be read (git exit ${shown.code})` };
  }
  return { where: `${project.path}`, error: `has no ${project.default_branch} or origin/${project.default_branch} to read .no-mistakes.yaml from` };
}

/** `$NM_HOME/config.yaml`, no-mistakes' global config. */
export function globalConfigPath(env: NodeJS.ProcessEnv): string {
  return join(env.NM_HOME || join(env.HOME || homedir(), ".no-mistakes"), "config.yaml");
}

function readGlobal(path: string): AutoFixLayer {
  if (!existsSync(path)) return { where: path, state: "absent" };
  try {
    return readAutoFixCi(path, readFileSync(path, "utf8"));
  } catch (error) {
    return { where: path, state: "invalid", detail: `cannot be read (${(error as Error).message})` };
  }
}

/** One check per no-mistakes project while the conflict nudge is on; none otherwise. */
export async function autoFixChecks(nudgeConflicts: boolean, projects: readonly NmProject[], globalPath: string, git: GitRunner): Promise<Check[]> {
  if (!nudgeConflicts || projects.length === 0) return [];
  const global = readGlobal(globalPath);
  const checks: Check[] = [];
  for (const project of projects) {
    const read = await readRepoConfig(git, project);
    const repo: AutoFixLayer = "error" in read ? { where: read.where, state: "invalid", detail: read.error } : readAutoFixCi(read.where, read.text);
    checks.push(autoFixCheck(project, repo, global));
  }
  return checks;
}

/**
 * The one line the doctor advises for no-mistakes' global config: its claude
 * agent starts with Flowryn's settings file (src/harness/claude/nomistakes-settings.ts),
 * which hides PR attribution (docs/notes/2026-11-08-never-commit-claude-ks.md),
 * switches off unused plugins and takes the 5-minute cache
 * (docs/notes/2026-12-02-cheaper-models-where-5y.md). no-mistakes runs
 * `claude -p` with only the operator's own settings otherwise; a --settings
 * flag outranks every other settings source.
 */
export function nmSettingsLine(settingsPath: string): string {
  return `agent_args_override: { claude: ["--settings", ${JSON.stringify(settingsPath)}] }`;
}

/** `agent_args_override` is global, so the advised line reaches repos Flowryn does not manage, which it cannot exempt. */
export const NM_SETTINGS_SCOPE = "it applies to every repo no-mistakes runs: one Flowryn does not manage also loses the user's plugins and skills, and any of its MCP servers named like one of the user's";

/** The user's Claude settings, which no-mistakes' `claude -p` loads: `$CLAUDE_CONFIG_DIR/settings.json`, else `~/.claude/settings.json`. */
export function userClaudeSettingsPath(env: NodeJS.ProcessEnv): string {
  return env.CLAUDE_CONFIG_DIR ? join(env.CLAUDE_CONFIG_DIR, "settings.json") : join(env.HOME || homedir(), ".claude", "settings.json");
}

/** A file's path and text, null when it does not exist. */
export interface ReadFile {
  where: string;
  text: string | null;
}

/** The value after the last `--settings` in an agent's extra args. */
function settingsArg(args: readonly string[]): string | null {
  const at = args.lastIndexOf("--settings");
  return at >= 0 && at + 1 < args.length ? args[at + 1]! : null;
}

/** A Claude settings object's `attribution.pr` when it is a string. */
function prAttribution(settings: unknown): string | undefined {
  const attribution = settings !== null && typeof settings === "object" ? (settings as Record<string, unknown>).attribution : undefined;
  const pr = attribution !== null && typeof attribution === "object" ? (attribution as Record<string, unknown>).pr : undefined;
  return typeof pr === "string" ? pr : undefined;
}

function parseJson(text: string | null): unknown {
  if (text === null) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export function readOptional(path: string): ReadFile {
  try {
    return { where: path, text: existsSync(path) ? readFileSync(path, "utf8") : null };
  } catch {
    return { where: path, text: null };
  }
}

const firstLine = (error: unknown) => (error as Error).message.split("\n")[0];

/** The value after the last `--settings` in no-mistakes' `agent_args_override.claude` (global-only, so no repo layer); null when none. */
function nmClaudeSettingsValue(nmConfig: ReadFile): { value: string | null } | { error: string } {
  let doc: unknown;
  try {
    doc = nmConfig.text === null ? undefined : Bun.YAML.parse(nmConfig.text);
  } catch (error) {
    return { error: `${nmConfig.where} does not parse as YAML (${firstLine(error)})` };
  }
  const overrides = doc !== null && typeof doc === "object" ? (doc as Record<string, unknown>).agent_args_override : undefined;
  const claudeArgs = overrides !== null && typeof overrides === "object" ? (overrides as Record<string, unknown>).claude : undefined;
  const args = Array.isArray(claudeArgs) && claudeArgs.every((arg) => typeof arg === "string") ? (claudeArgs as string[]) : [];
  return { value: settingsArg(args) };
}

/**
 * Doctor's word on no-mistakes' PR attribution: ok when the PR attribution
 * no-mistakes' `claude -p` ends up with is "". A `--settings` value in
 * `agent_args_override.claude`, inline JSON or a file's path (Claude takes
 * either), decides when it sets `attribution.pr`; otherwise the user's Claude
 * settings do. `settingsPath` is Flowryn's file, the advised fix.
 */
export function attributionCheck(nmConfig: ReadFile, userSettings: ReadFile, settingsPath: string, read: (path: string) => ReadFile = readOptional): Check {
  const check = "no-mistakes PR attribution";
  const fix = `set "attribution": {"commit": "", "pr": ""} in ${userSettings.where}, or add \`${nmSettingsLine(settingsPath)}\` to ${nmConfig.where} (${NM_SETTINGS_SCOPE})`;
  const warn = (why: string): Check => ({
    check,
    status: "warn",
    detail: `${why}, so its PR step writes "Generated with Claude Code" into PR bodies and merge refuses them (ai_attribution); ${fix}`,
  });
  const arg = nmClaudeSettingsValue(nmConfig);
  if ("error" in arg) return warn(arg.error);
  let overridePr: string | undefined;
  if (arg.value !== null) {
    const inline = arg.value.trimStart().startsWith("{");
    const named = inline ? null : read(arg.value);
    if (named && named.text === null) return warn(`the claude --settings file ${arg.value} named in ${nmConfig.where} does not exist`);
    try {
      overridePr = prAttribution(JSON.parse(named ? named.text! : arg.value));
    } catch (error) {
      return warn(`the claude --settings ${inline ? "value in" : `file ${arg.value} named in`} ${nmConfig.where} is not valid JSON (${firstLine(error)})`);
    }
  }
  if (overridePr !== undefined) {
    return overridePr === "" ? { check, status: "ok", detail: `${nmConfig.where} passes claude --settings hiding PR attribution` } : warn(`the claude --settings value in ${nmConfig.where} sets attribution.pr to ${JSON.stringify(overridePr)}`);
  }
  const userPr = prAttribution(parseJson(userSettings.text));
  if (userPr === "") return { check, status: "ok", detail: `${userSettings.where} hides PR attribution for no-mistakes' claude agent` };
  return warn(userPr === undefined ? `neither ${userSettings.where} nor a claude --settings in ${nmConfig.where} sets attribution.pr` : `${userSettings.where} sets attribution.pr to ${JSON.stringify(userPr)}`);
}

/**
 * Doctor's word on no-mistakes' lean start: ok when the last claude
 * `--settings` in no-mistakes' config is Flowryn's file and the file is there.
 * Without it each `claude -p` loads every plugin, skill and MCP server the user
 * turned on, and a subscription writes the 1-hour cache its short sessions never use.
 */
export function leanSettingsCheck(nmConfig: ReadFile, settingsPath: string, read: (path: string) => ReadFile = readOptional): Check {
  const check = "no-mistakes lean settings";
  const fix = `add \`${nmSettingsLine(settingsPath)}\` to ${nmConfig.where} (${NM_SETTINGS_SCOPE})`;
  const arg = nmClaudeSettingsValue(nmConfig);
  if ("error" in arg) return { check, status: "warn", detail: `${arg.error}; ${fix}` };
  if (arg.value !== settingsPath) {
    return { check, status: "warn", detail: `no-mistakes' claude agent starts with every plugin the user turned on and the 1-hour cache; ${fix}` };
  }
  if (read(settingsPath).text === null) {
    return { check, status: "warn", detail: `${nmConfig.where} names ${settingsPath}, which does not exist, so no-mistakes' claude runs fail; flowryn daemon restart writes it` };
  }
  return { check, status: "ok", detail: `${nmConfig.where} passes ${settingsPath}: unused plugins off, 5-minute cache` };
}

/** The attribution and lean-settings checks when any project delivers through no-mistakes; none otherwise. */
export function settingsChecks(projects: readonly NmProject[], globalPath: string, userSettingsPath: string, settingsPath: string): Check[] {
  if (projects.length === 0) return [];
  const nmConfig = readOptional(globalPath);
  return [attributionCheck(nmConfig, readOptional(userSettingsPath), settingsPath), leanSettingsCheck(nmConfig, settingsPath)];
}

/** The projects that deliver through no-mistakes, from the database read-only; none when it does not exist or cannot say. */
function nmProjects(config: FlowrynConfig): NmProject[] {
  const { db: dbPath } = stateFiles(config.state_dir);
  if (!existsSync(dbPath)) return [];
  const db = openDb(dbPath, { readonly: true });
  try {
    return noMistakesProjects(db);
  } catch {
    return [];
  } finally {
    db.close();
  }
}

/** The doctor's entry: PR attribution and lean settings, then auto_fix.ci by the config's switch, from the database's projects and this machine's git. */
export async function nmChecks(config: FlowrynConfig, env: NodeJS.ProcessEnv): Promise<Check[]> {
  const projects = nmProjects(config);
  const globalPath = globalConfigPath(env);
  const checks = settingsChecks(projects, globalPath, userClaudeSettingsPath(env), noMistakesSettingsPath(config.state_dir));
  let nudge: boolean;
  try {
    nudge = upkeepConfig(config).nudge_conflicts;
  } catch {
    return checks;
  }
  const gitPath = resolveTool(config, "git");
  if (!nudge || !gitPath) return checks;
  return [...checks, ...(await autoFixChecks(nudge, projects, globalPath, gitRunner(gitPath, 10_000)))];
}
