import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "../../src/config/config.ts";
import { workersConfig } from "../../src/config/workers.ts";
import { migrate, openDb, tx, type Db } from "../../src/db/db.ts";
import { claudeAdapter, claudeUserDirs } from "../../src/harness/claude/adapter.ts";
import { leanSettings, WORKER_KEEPS } from "../../src/harness/claude/lean.ts";
import { noMistakesSettingsPath, refreshNoMistakesSettings } from "../../src/harness/claude/nomistakes-settings.ts";
import { noMistakesProjects } from "../../src/lifecycle/projects.ts";
import type { RunContext } from "../../src/harness/types.ts";

// A worker starts without the user's plugins, skills, MCP servers and claude.ai connectors it never uses
// (docs/notes/2026-12-14-leaner-worker-starting-ve.md). Every case builds its own user config in a temp dir.

const roots: string[] = [];
const dbs: Db[] = [];
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function json(path: string, value: unknown): void {
  writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value));
}

function userConfig(files: { settings?: unknown; store?: unknown; skills?: string[]; project?: { settings?: unknown; skills?: string[]; mcp?: unknown } } = {}) {
  const root = mkdtempSync(join(tmpdir(), "lean-worker-"));
  roots.push(root);
  const settingsDir = join(root, "home", ".claude");
  const storeDir = join(root, "home");
  const worktree = join(root, "wt");
  mkdirSync(settingsDir, { recursive: true });
  mkdirSync(worktree, { recursive: true });
  if (files.settings !== undefined) json(join(settingsDir, "settings.json"), files.settings);
  if (files.store !== undefined) json(join(storeDir, ".claude.json"), files.store);
  for (const name of files.skills ?? []) mkdirSync(join(settingsDir, "skills", name), { recursive: true });
  if (files.project?.settings !== undefined) {
    mkdirSync(join(worktree, ".claude"), { recursive: true });
    json(join(worktree, ".claude", "settings.json"), files.project.settings);
  }
  for (const name of files.project?.skills ?? []) mkdirSync(join(worktree, ".claude", "skills", name), { recursive: true });
  if (files.project?.mcp !== undefined) json(join(worktree, ".mcp.json"), files.project.mcp);
  return { settingsDir, storeDir, worktree, projects: [worktree] };
}

/**
 * A user config plus three projects: one delivering by no-mistakes, one direct-PR with a live
 * task that overrides to no-mistakes, and one direct-PR whose only no-mistakes task has landed.
 * Each project's .mcp.json names a server the user's own config names too.
 */
function nmFixture() {
  const sources = userConfig({
    settings: { enabledPlugins: { "security-guidance@anthropic-plugin-directory": true, "superpowers@anthropic-plugin-directory": true } },
    store: { mcpServers: { "nm-own": {}, "override-own": {}, "direct-only": {} } },
    project: { mcp: { mcpServers: { "nm-own": {} } } },
  });
  const root = join(sources.worktree, "..");
  const overrideProject = join(root, "override");
  const directProject = join(root, "direct");
  for (const [dir, server] of [[overrideProject, "override-own"], [directProject, "direct-only"]] as const) {
    mkdirSync(dir, { recursive: true });
    json(join(dir, ".mcp.json"), { mcpServers: { [server]: {} } });
  }
  const db = openDb(join(root, "flowryn.db"));
  dbs.push(db);
  migrate(db);
  const project = db.query("INSERT INTO projects (id, repo_url, path, default_branch, delivery_mode) VALUES (?1, 'https://example.test/r.git', ?2, 'main', ?3)");
  const task = db.query("INSERT INTO task_policy (task_id, project_id, kind, delivery_mode, yolo, workflow, created_at) VALUES (?1, ?2, 'ship', 'no-mistakes', 0, 'fix', 1)");
  const run = db.query(
    `INSERT INTO runs (id, task_id, harness, harness_version, state, liveness, workflow, stage, worktree_path, branch, base_sha, token_hash, started_at, updated_at)
     VALUES (?1, ?2, 'claude', '2.1.353', ?3, 'busy', 'fix', 'build', '/tmp/wt', ?1, 'abc', ?1, 1, 1)`,
  );
  tx(db, () => {
    project.run("a-nm", sources.worktree, "no-mistakes");
    project.run("b-override", overrideProject, "direct-PR");
    project.run("c-direct", directProject, "direct-PR");
    task.run("live-override", "b-override");
    run.run("r01LIVE", "live-override", "running");
    task.run("landed-override", "c-direct");
    run.run("r01LANDED", "landed-override", "landed");
  });
  const config = { ...defaultConfig(root), state_dir: join(root, "state") };
  return { db, config, sources, env: { HOME: sources.storeDir }, nmProject: sources.worktree, overrideProject };
}

describe("lean worker settings", () => {
  test("a non-allow-listed MCP server is denied and the allow-listed one kept", () => {
    const sources = userConfig({ store: { mcpServers: { context: { command: "ctx" }, other: { command: "x" } }, projects: {} } });
    expect(leanSettings(sources).deniedMcpServers).toEqual([{ serverName: "other" }]);
  });

  test("user plugins not kept are switched off; remember, security-guidance, a disabled one and an @inline plugin are not named", () => {
    const sources = userConfig({
      settings: {
        enabledPlugins: {
          "superpowers@anthropic-plugin-directory": true,
          "claude-security@anthropic-plugin-directory": true,
          "remember@claude-plugins-official": true,
          "security-guidance@anthropic-plugin-directory": true,
          "data-engineering@claude-plugins-official": false,
          "flowryn-stages@inline": true,
        },
      },
    });
    expect(leanSettings(sources).enabledPlugins).toEqual({
      "superpowers@anthropic-plugin-directory": false,
      "claude-security@anthropic-plugin-directory": false,
    });
  });

  test("user skills not kept are off; allow-listed skills, a linked one, synced claude.ai skills and a project skill of the same name are not", () => {
    const sources = userConfig({ skills: ["design-gap-check", "visual-qa", "find-skills", "synced", "shared-name"], project: { skills: ["shared-name"] } });
    symlinkSync(join(sources.settingsDir, "skills", "visual-qa"), join(sources.settingsDir, "skills", "linked-extra"));
    expect(leanSettings(sources).skillOverrides).toEqual({ "find-skills": "off", "linked-extra": "off" });
  });

  test("the project's own plugins and MCP servers stay on even when the user's config also names them", () => {
    const sources = userConfig({
      settings: { enabledPlugins: { "superpowers@anthropic-plugin-directory": true } },
      store: { mcpServers: { easel: {} } },
      project: { settings: { enabledPlugins: { "superpowers@anthropic-plugin-directory": true } }, mcp: { mcpServers: { easel: {} } } },
    });
    const lean = leanSettings(sources);
    expect(lean).not.toHaveProperty("enabledPlugins");
    expect(lean).not.toHaveProperty("deniedMcpServers");
  });

  test("with several projects (no-mistakes' file), each one's own plugins, skills and MCP servers stay on", () => {
    const sources = userConfig({
      settings: { enabledPlugins: { "superpowers@anthropic-plugin-directory": true, "hookify@anthropic-plugin-directory": true, "other@x": true } },
      store: { mcpServers: { easel: {}, gitlab: {}, stray: {} } },
      skills: ["first-skill", "second-skill", "stray-skill"],
      project: { settings: { enabledPlugins: { "superpowers@anthropic-plugin-directory": true } }, skills: ["first-skill"], mcp: { mcpServers: { easel: {} } } },
    });
    const second = join(sources.worktree, "..", "second");
    mkdirSync(join(second, ".claude", "skills", "second-skill"), { recursive: true });
    json(join(second, ".claude", "settings.local.json"), { enabledPlugins: { "hookify@anthropic-plugin-directory": true } });
    json(join(second, ".mcp.json"), { mcpServers: { gitlab: {} } });
    const missing = join(sources.worktree, "..", "removed-checkout");
    const lean = leanSettings({ ...sources, projects: [sources.worktree, second, missing] });
    expect(lean.enabledPlugins).toEqual({ "other@x": false });
    expect(lean.skillOverrides).toEqual({ "stray-skill": "off" });
    expect(lean.deniedMcpServers).toEqual([{ serverName: "stray" }]);
    expect(leanSettings({ ...sources, projects: [] }).deniedMcpServers).toEqual([{ serverName: "easel" }, { serverName: "gitlab" }, { serverName: "stray" }]);
  });

  test("claude.ai connectors and synced claude.ai skills are always off, and no keep names a connector", () => {
    expect(leanSettings(userConfig())).toEqual({ disableClaudeAiConnectors: true, syncClaudeAiSkills: false });
    expect(WORKER_KEEPS.filter((k) => /claude[._ ]ai/i.test(k.name))).toEqual([]);
    expect(WORKER_KEEPS.every((k) => k.reason.length > 0)).toBe(true);
  });

  test("a malformed user settings file or a non-object key fails with its path, never a silent fat worker", () => {
    const bad = userConfig({ settings: "{ not json" });
    expect(() => leanSettings(bad)).toThrow(join(bad.settingsDir, "settings.json"));
    const array = userConfig({ store: [] });
    expect(() => leanSettings(array)).toThrow("is not a JSON object");
    const key = userConfig({ settings: { enabledPlugins: ["superpowers"] } });
    expect(() => leanSettings(key)).toThrow(`non-object "enabledPlugins"`);
  });

  test("a config directory holds both the store and the settings; Claude's default login keeps them in HOME and HOME/.claude", () => {
    const base = workersConfig(defaultConfig("/h")).claude;
    expect(claudeUserDirs({ ...base, config_dir: "/acct" }, { HOME: "/home/u" })).toEqual({ storeDir: "/acct", settingsDir: "/acct" });
    expect(claudeUserDirs(base, { HOME: "/home/u", CLAUDE_CONFIG_DIR: "/inherited" })).toEqual({ storeDir: "/inherited", settingsDir: "/inherited" });
    expect(claudeUserDirs({ ...base, pin_login: false }, { HOME: "/home/u" })).toEqual({ storeDir: "/home/u", settingsDir: "/home/u/.claude" });
  });

  test("no-mistakes' settings file: lean keys, 5-minute cache, no attribution, nothing that widens its sessions", () => {
    const { db, config, sources, env, nmProject, overrideProject } = nmFixture();
    const logs: string[] = [];
    refreshNoMistakesSettings(config, db, (m) => logs.push(m), env);
    const path = noMistakesSettingsPath(config.state_dir);
    expect(logs).toEqual([]);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(join(config.state_dir, "no-mistakes")).mode & 0o777).toBe(0o700);
    const settings = JSON.parse(readFileSync(path, "utf8"));
    expect(Object.keys(settings).toSorted()).toEqual(["attribution", "deniedMcpServers", "disableClaudeAiConnectors", "enabledPlugins", "promptCacheTtl", "subagentPromptCacheTtl", "syncClaudeAiSkills"]);
    // security-guidance is kept; the no-mistakes project's and a live override's own servers are never denied; a direct-PR project's are.
    expect(settings.enabledPlugins).toEqual({ "superpowers@anthropic-plugin-directory": false });
    expect(settings.deniedMcpServers).toEqual([{ serverName: "direct-only" }]);
    expect(settings.attribution).toEqual({ commit: "", pr: "" });
    expect(settings.promptCacheTtl).toBe("5m");
    expect(noMistakesProjects(db).map((p) => p.path)).toEqual([nmProject, overrideProject]);
    expect(sources.settingsDir).toBe(join(env.HOME!, ".claude"));
  });

  test("no-mistakes' settings file is rewritten only when it changes, and a malformed user config keeps the last one", () => {
    const { db, config, sources, env } = nmFixture();
    const path = noMistakesSettingsPath(config.state_dir);
    const logs: string[] = [];
    refreshNoMistakesSettings(config, db, (m) => logs.push(m), env);
    const first = statSync(path).ino;
    refreshNoMistakesSettings(config, db, (m) => logs.push(m), env);
    expect(statSync(path).ino).toBe(first);
    mkdirSync(join(sources.settingsDir, "skills", "new-skill"), { recursive: true });
    refreshNoMistakesSettings(config, db, (m) => logs.push(m), env);
    const before = readFileSync(path, "utf8");
    expect(JSON.parse(before).skillOverrides).toEqual({ "new-skill": "off" });
    json(join(sources.settingsDir, "settings.json"), "{ not json");
    refreshNoMistakesSettings(config, db, (m) => logs.push(m), env);
    expect(readFileSync(path, "utf8")).toBe(before);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain(`${path} was not refreshed`);
    expect(logs[0]).toContain(join(sources.settingsDir, "settings.json"));
  });

  test("the worker's per-run settings file carries the lean keys at launch and at resume", () => {
    const sources = userConfig();
    const workers = workersConfig({ ...defaultConfig("/h"), extra: { workers: { claude: { config_dir: sources.storeDir } } } });
    // config_dir holds settings.json and skills/ directly.
    mkdirSync(join(sources.storeDir, "skills", "find-skills"), { recursive: true });
    writeFileSync(join(sources.storeDir, "settings.json"), JSON.stringify({ enabledPlugins: { "hookify@anthropic-plugin-directory": true } }));
    const run = {
      runId: "r01X", taskId: "t", kind: "ship", worktree: sources.worktree, projectPath: sources.worktree, runDir: "/state/runs/r01X", sessionId: "s",
      instructionsFile: "/i", contractFile: "/c", promptLine: "p", flowrynBin: "/bin/flowryn", binary: "claude", daemonSocket: "/s", tmpDir: "/tmp/x",
      writable: [], readOnly: [], permissionsDeny: [],
    } as RunContext;
    for (const plan of [claudeAdapter.launch(run, workers), claudeAdapter.resume(run, workers)]) {
      const settings = JSON.parse(plan.files.find((f) => f.path.endsWith("claude-settings.json"))!.content);
      expect(settings.disableClaudeAiConnectors).toBe(true);
      expect(settings.enabledPlugins).toEqual({ "hookify@anthropic-plugin-directory": false });
      expect(settings.skillOverrides).toEqual({ "find-skills": "off" });
      expect(settings.hooks.SessionStart).toBeDefined();
    }
  });
});
