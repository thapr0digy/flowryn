import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "../../src/config/config.ts";
import { workersConfig } from "../../src/config/workers.ts";
import { claudeAdapter, claudeUserDirs } from "../../src/harness/claude/adapter.ts";
import { leanSettings, WORKER_KEEPS } from "../../src/harness/claude/lean.ts";
import type { RunContext } from "../../src/harness/types.ts";

// A worker starts without the user's plugins, skills, MCP servers and claude.ai connectors it never uses
// (docs/notes/2026-12-14-leaner-worker-starting-ve.md). Every case builds its own user config in a temp dir.

const roots: string[] = [];
afterEach(() => {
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
  return { settingsDir, storeDir, worktree };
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
