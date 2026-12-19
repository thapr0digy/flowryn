import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { attributionCheck, autoFixChecks, globalConfigPath, leanSettingsCheck, nmSettingsLine, readAutoFixCi, settingsChecks, userClaudeSettingsPath } from "../../src/doctor/nomistakes.ts";
import { noMistakesClaudeSettings } from "../../src/harness/claude/nomistakes-settings.ts";
import type { NmProject } from "../../src/lifecycle/projects.ts";
import { gitRunner } from "../../src/policy/git.ts";
import { GIT_ENV, scratchRepos, sh } from "../helpers/scratch-git.ts";

/**
 * `flowryn doctor` warns when no-mistakes' CI monitor would rebase and
 * force-push a conflicting PR (an effective `auto_fix.ci` above 0) while the
 * conflict nudge is on. Fixtures: a global config in a scratch NM_HOME and a
 * repo whose default branch carries (or not) a `.no-mistakes.yaml`.
 */

let dir: string;
let globalPath: string;
let project: NmProject;
let primary: string;
let other: string;
const git = gitRunner("git", 10_000, GIT_ENV);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "fw-doctor-nm-"));
  mkdirSync(join(dir, "nm-home"));
  globalPath = globalConfigPath({ NM_HOME: join(dir, "nm-home") });
  ({ primary, other } = scratchRepos(dir));
  project = { id: "web", path: primary, default_branch: "main" };
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** Commit `.no-mistakes.yaml` on origin's main (from the other clone) and fetch it into the project. */
function repoConfig(text: string): void {
  writeFileSync(join(other, ".no-mistakes.yaml"), text);
  sh(other, ["add", "."]);
  sh(other, ["commit", "-q", "-m", "no-mistakes config"]);
  sh(other, ["push", "-q", "origin", "main"]);
  sh(primary, ["fetch", "-q", "origin"]);
}

const GLOBAL_SAMPLE = "auto_fix:\n  rebase: 3\n  lint: 3\n  test: 3\n  review: 0\n  document: 3\n  ci: 3\n";

describe("no-mistakes' auto_fix.ci in doctor", () => {
  test("the global 3 with no repo override warns, naming where it came from and the line to add", async () => {
    writeFileSync(globalPath, GLOBAL_SAMPLE);
    const [check] = await autoFixChecks(true, [project], globalPath, git);
    expect(check).toEqual({
      check: "no-mistakes auto_fix.ci (web)",
      status: "warn",
      detail: `3 (from ${globalPath}) while [upkeep] nudge_conflicts is on: no-mistakes' CI monitor rebases and force-pushes a PR that conflicts, racing the nudge; add \`auto_fix: { ci: 0 }\` to .no-mistakes.yaml on main`,
    });
  });

  test("the repo's ci: 0 on origin's default branch overrides the global 3", async () => {
    writeFileSync(globalPath, GLOBAL_SAMPLE);
    repoConfig("no_ci: true\nauto_fix:\n  ci: 0\nrebase:\n  strategy: merge\n");
    const [check] = await autoFixChecks(true, [project], globalPath, git);
    expect(check).toMatchObject({ status: "ok", detail: "0 (from .no-mistakes.yaml on origin/main): a conflicting PR parks for the conflict nudge" });
  });

  test("a repo value above 0 overrides a global 0, and the line says to change it", async () => {
    writeFileSync(globalPath, "auto_fix:\n  ci: 0\n");
    repoConfig("auto_fix: { ci: 2 }\n");
    const [check] = await autoFixChecks(true, [project], globalPath, git);
    expect(check!.status).toBe("warn");
    expect(check!.detail).toStartWith("2 (from .no-mistakes.yaml on origin/main)");
    expect(check!.detail).toEndWith("set `ci: 0` under auto_fix in .no-mistakes.yaml on main");
  });

  test("neither file sets it: no-mistakes' default of 3 warns", async () => {
    repoConfig("no_ci: true\n");
    const [check] = await autoFixChecks(true, [project], globalPath, git);
    expect(check!.status).toBe("warn");
    expect(check!.detail).toStartWith(`3 (from no-mistakes' default; neither .no-mistakes.yaml on origin/main nor ${globalPath} sets it)`);
  });

  test("a file that does not parse, or a value that is not a whole number, warns that the value is unknown", async () => {
    writeFileSync(globalPath, "auto_fix: [unclosed\n");
    const [broken] = await autoFixChecks(true, [project], globalPath, git);
    expect(broken!.status).toBe("warn");
    expect(broken!.detail).toContain(`${globalPath} does not parse as YAML`);
    expect(readAutoFixCi("f", "auto_fix:\n  ci: lots\n")).toEqual({ where: "f", state: "invalid", detail: 'auto_fix.ci is "lots", not a whole number' });
  });

  test("nothing with the nudge off or no no-mistakes project; it never writes the user's config", async () => {
    writeFileSync(globalPath, GLOBAL_SAMPLE);
    expect(await autoFixChecks(false, [project], globalPath, git)).toEqual([]);
    expect(await autoFixChecks(true, [], globalPath, git)).toEqual([]);
    await autoFixChecks(true, [project], globalPath, git);
    expect(readFileSync(globalPath, "utf8")).toBe(GLOBAL_SAMPLE);
  });

  test("a checkout with no default branch to read says so", async () => {
    const [check] = await autoFixChecks(true, [{ ...project, default_branch: "trunk" }], globalPath, git);
    expect(check!.status).toBe("warn");
    expect(check!.detail).toContain("has no trunk or origin/trunk to read .no-mistakes.yaml from");
  });

  test("the global config is $NM_HOME/config.yaml, else ~/.no-mistakes/config.yaml", () => {
    expect(globalConfigPath({ NM_HOME: "/x/nm" })).toBe("/x/nm/config.yaml");
    expect(globalConfigPath({ HOME: "/home/u" })).toBe("/home/u/.no-mistakes/config.yaml");
  });
});

/**
 * no-mistakes' PR step runs `claude -p` with the operator's settings only, so
 * doctor warns until the user's Claude settings or a --settings (inline or
 * Flowryn's file) in no-mistakes' global config hide PR attribution
 * (docs/notes/2026-11-08-never-commit-claude-ks.md).
 */
const OFF = JSON.stringify({ attribution: { commit: "", pr: "" } });
const ON = JSON.stringify({ attribution: { pr: "made by a bot" } });
const NM = "/nm/config.yaml";
const USER = "/home/u/.claude/settings.json";
const FLOWRYN = "/h/state/no-mistakes/claude-settings.json";
const FLOWRYN_FILE = JSON.stringify(noMistakesClaudeSettings({ settingsDir: "/nowhere/.claude", storeDir: "/nowhere", projects: [] }));
/** A fake file reader: Flowryn's settings file exists, any other path does not. */
const read = (path: string) => ({ where: path, text: path === FLOWRYN ? FLOWRYN_FILE : null });
const check = (nm: string | null, user: string | null) => attributionCheck({ where: NM, text: nm }, { where: USER, text: user }, FLOWRYN, read);
const override = (json: string) => `agent_args_override:\n  claude: ['--settings', '${json}']\n`;

describe("no-mistakes' PR attribution in doctor", () => {
  test("the advised line passes Flowryn's settings file, which hides attribution", () => {
    expect(nmSettingsLine(FLOWRYN)).toBe(`agent_args_override: { claude: ["--settings", "${FLOWRYN}"] }`);
    expect(JSON.parse(FLOWRYN_FILE).attribution).toEqual({ commit: "", pr: "" });
  });

  test("the user's settings with attribution.pr \"\" pass with no override (this machine's setup)", () => {
    expect(check(GLOBAL_SAMPLE, JSON.stringify({ model: "opus", attribution: { commit: "", pr: "", sessionUrl: false } }))).toEqual({
      check: "no-mistakes PR attribution",
      status: "ok",
      detail: `${USER} hides PR attribution for no-mistakes' claude agent`,
    });
    expect(check(null, OFF).status).toBe("ok");
  });

  test("neither file hiding it warns with both fixes", () => {
    const absent = check(null, null);
    expect(absent.status).toBe("warn");
    expect(absent.detail).toStartWith(`neither ${USER} nor a claude --settings in ${NM} sets attribution.pr`);
    expect(absent.detail).toContain('writes "Generated with Claude Code" into PR bodies and merge refuses them');
    expect(absent.detail).toContain(`set "attribution": {"commit": "", "pr": ""} in ${USER}`);
    expect(absent.detail).toContain(`add \`${nmSettingsLine(FLOWRYN)}\` to ${NM}`);
    expect(check(GLOBAL_SAMPLE, ON).detail).toStartWith(`${USER} sets attribution.pr to "made by a bot"`);
    expect(check(GLOBAL_SAMPLE, "{not json").status).toBe("warn");
  });

  test("the advised override line, pasted into the config, passes whatever the user's settings say", () => {
    const advised = check(null, null).detail.match(/`(agent_args_override: .*?)`/)![1]!;
    expect(check(`${GLOBAL_SAMPLE}${advised}\n`, ON)).toEqual({
      check: "no-mistakes PR attribution",
      status: "ok",
      detail: `${NM} passes claude --settings hiding PR attribution`,
    });
    const block = `agent_args_override:\n  claude:\n    - --model\n    - sonnet\n    - --settings\n    - '${OFF}'\n`;
    expect(check(block, null).status).toBe("ok");
  });

  test("an override outranks the user's settings: one that turns PR attribution on warns", () => {
    expect(check(override(ON), OFF).detail).toStartWith(`the claude --settings value in ${NM} sets attribution.pr to "made by a bot"`);
    expect(check(override(JSON.stringify({ model: "sonnet" })), OFF).status).toBe("ok");
  });

  test("a settings file path is read as a file: a missing or non-JSON one warns; bad inline JSON or bad YAML warns", () => {
    expect(check(`agent_args_override:\n  claude: [--settings, ${FLOWRYN}]\n`, ON).status).toBe("ok");
    expect(check("agent_args_override:\n  claude: [--settings, /nm/claude.json]\n", OFF).detail).toStartWith(`the claude --settings file /nm/claude.json named in ${NM} does not exist`);
    const notJson = attributionCheck({ where: NM, text: `agent_args_override:\n  claude: [--settings, ${FLOWRYN}]\n` }, { where: USER, text: OFF }, FLOWRYN, (p) => ({ where: p, text: "{nope" }));
    expect(notJson.detail).toStartWith(`the claude --settings file ${FLOWRYN} named in ${NM} is not valid JSON`);
    expect(check(override("{nope"), OFF).detail).toStartWith(`the claude --settings value in ${NM} is not valid JSON`);
    expect(check("agent_args_override: [unclosed\n", OFF).detail).toStartWith(`${NM} does not parse as YAML`);
  });

  test("two checks only when a project delivers through no-mistakes; they never write any file", () => {
    const userPath = join(dir, "settings.json");
    writeFileSync(globalPath, GLOBAL_SAMPLE);
    writeFileSync(userPath, OFF);
    const settingsPath = join(dir, "claude-settings.json");
    expect(settingsChecks([], globalPath, userPath, settingsPath)).toEqual([]);
    expect(settingsChecks([project], globalPath, userPath, settingsPath)).toMatchObject([
      { check: "no-mistakes PR attribution", status: "ok" },
      { check: "no-mistakes lean settings", status: "warn" },
    ]);
    expect(readFileSync(globalPath, "utf8")).toBe(GLOBAL_SAMPLE);
    expect(readFileSync(userPath, "utf8")).toBe(OFF);
    expect(existsSync(settingsPath)).toBe(false);
  });

  test("the user's Claude settings are $CLAUDE_CONFIG_DIR/settings.json, else ~/.claude/settings.json", () => {
    expect(userClaudeSettingsPath({ CLAUDE_CONFIG_DIR: "/x/cc", HOME: "/home/u" })).toBe("/x/cc/settings.json");
    expect(userClaudeSettingsPath({ HOME: "/home/u" })).toBe("/home/u/.claude/settings.json");
  });
});

/**
 * no-mistakes' claude agent starts lean, on the 5-minute cache, only when its
 * global config passes Flowryn's settings file (docs/notes/2026-12-02-cheaper-models-where-5y.md).
 */
describe("no-mistakes' lean settings in doctor", () => {
  const lean = (nm: string | null, reader = read) => leanSettingsCheck({ where: NM, text: nm }, FLOWRYN, reader);
  const advised = `add \`${nmSettingsLine(FLOWRYN)}\` to ${NM} (it applies to every repo no-mistakes runs: one Flowryn does not manage also loses the user's plugins and skills, and any of its MCP servers named like one of the user's)`;

  test("the advised line, pasted into the config, passes while the file exists", () => {
    const line = lean(null).detail.match(/`(agent_args_override: .*?)`/)![1]!;
    expect(lean(`${GLOBAL_SAMPLE}${line}\n`)).toEqual({ check: "no-mistakes lean settings", status: "ok", detail: `${NM} passes ${FLOWRYN}: unused plugins off, 5-minute cache` });
    expect(lean(`agent_args_override:\n  claude:\n    - --model\n    - sonnet\n    - --settings\n    - ${FLOWRYN}\n`).status).toBe("ok");
  });

  test("no override, inline JSON or another file warns with the advised line", () => {
    for (const nm of [null, GLOBAL_SAMPLE, override(OFF), "agent_args_override:\n  claude: [--settings, /nm/claude.json]\n"]) {
      expect(lean(nm)).toEqual({ check: "no-mistakes lean settings", status: "warn", detail: `no-mistakes' claude agent starts with every plugin the user turned on and the 1-hour cache; ${advised}` });
    }
    expect(lean("agent_args_override: [unclosed\n").detail).toEndWith(advised);
  });

  test("the override naming a file that is missing warns that its claude runs fail", () => {
    const missing = lean(`agent_args_override:\n  claude: [--settings, ${FLOWRYN}]\n`, (p) => ({ where: p, text: null }));
    expect(missing.status).toBe("warn");
    expect(missing.detail).toBe(`${NM} names ${FLOWRYN}, which does not exist, so no-mistakes' claude runs fail; flowryn daemon restart writes it`);
  });
});
