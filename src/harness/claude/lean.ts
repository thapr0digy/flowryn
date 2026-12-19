import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * A worker's lean start (docs/notes/2026-12-14-leaner-worker-starting-ve.md): the per-run
 * settings switch off every plugin, personal skill and MCP server the user's own Claude config
 * turns on that is not kept here, and every claude.ai connector and synced claude.ai skill.
 * Their listings were re-read on every worker response. It also switches off the Claude Code
 * bundled skills and built-in plugins no stage or brief uses, the Artifact tools and auto-memory
 * (same note, "Claude Code's own"). The worker's stage plugin and the project's
 * own .claude/ and .mcp.json are never touched. A worker that calls something left out gets
 * Claude's own error.
 */
export interface WorkerKeep {
  kind: "plugin" | "skill" | "mcp";
  /** A plugin's name (its id before `@`), a skill's directory name, or an MCP server's name. */
  name: string;
  reason: string;
}

/** The one allow-list: what workers called in the 14 days to 2026-12-14 or briefs name. */
export const WORKER_KEEPS: readonly WorkerKeep[] = [
  { kind: "plugin", name: "remember", reason: "writes the user's daily history (.remember/) from worker sessions" },
  { kind: "plugin", name: "security-guidance", reason: "hook only, no listing: warns on insecure code patterns as a worker edits" },
  { kind: "skill", name: "design-gap-check", reason: "the design stage runs it; briefs name it" },
  { kind: "skill", name: "visual-qa", reason: "briefs name it for UI work" },
  { kind: "skill", name: "polish-review", reason: "briefs name it for UI polish passes" },
  { kind: "skill", name: "state-machine-audit", reason: "briefs name it for audits" },
  { kind: "skill", name: "design-taste-frontend", reason: "feature-ui design briefs name it for the look" },
  { kind: "mcp", name: "context", reason: "read-only company lookups (Jira, Slack, GitHub, SQL) appsec-signal and console workers call" },
];

/**
 * Claude Code's bundled skills no stage skill, worker contract or brief uses (checked against 2.1.353).
 * Not here, so kept: code-review, security-review and claude-api (briefs name them), and
 * workflow-authoring (switched off, Claude Code inlines its 21k-char reference into the Workflow tool).
 * A name a later Claude Code drops is an ignored override key.
 */
export const BUNDLED_SKILLS_OFF: readonly { name: string; reason: string }[] = [
  { name: "dataviz", reason: "charts for the user's own sessions; workers report, they do not chart" },
  { name: "update-config", reason: "edits Claude Code settings; a worker's settings are Flowryn's" },
  { name: "keybindings-help", reason: "interactive keybindings" },
  { name: "simplify", reason: "a user slash command; the ship stage reviews through no-mistakes" },
  { name: "ship-local", reason: "user-typed only; Flowryn's ship stage ships" },
  { name: "steward", reason: "user-typed only; Flowryn watches the PR" },
  { name: "fewer-permission-prompts", reason: "edits the user's allowlist" },
  { name: "claude-approvals", reason: "GitHub approvals policy setup" },
  { name: "loop", reason: "a leader's loop, never a worker's" },
  { name: "schedule", reason: "cloud scheduled tasks" },
  { name: "eval-builder", reason: "code-review evals" },
  { name: "run", reason: "stage skills say how to run the app" },
  { name: "init", reason: "writes a CLAUDE.md; projects keep their own" },
  { name: "claude-in-chrome", reason: "workers drive the browser with chrome-devtools-axi" },
  { name: "computer-use", reason: "desktop control" },
  { name: "artifact-design", reason: "claude.ai artifacts are off for workers" },
  { name: "artifact-diagramming", reason: "claude.ai artifacts are off for workers" },
  { name: "artifact-capabilities", reason: "claude.ai artifacts are off for workers" },
  { name: "deep-research", reason: "multi-agent research the user starts" },
  { name: "design-sync", reason: "design-tool sync the user starts" },
  { name: "verify", reason: "Flowryn's verify and verifier stages check work" },
  { name: "debug", reason: "Claude Code session debugging" },
  { name: "batch", reason: "parallel worktree fan-out; Flowryn dispatches workers" },
  { name: "run-skill-generator", reason: "writes run skills for the user" },
];

/** Claude Code's built-in plugins workers never use; the others (sec-default, telemetry, privacy, ...) are not named. */
export const BUILT_IN_PLUGINS_OFF: readonly { id: string; reason: string }[] = [
  { id: "cc-plugin-easel@builtin", reason: "the easel chart MCP server and its instructions" },
  { id: "cc-plugin-plugin-authoring@builtin", reason: "the plugin-authoring skill" },
];

/**
 * Tools denied to workers. `Artifact` drops both the claude-artifacts MCP server (its tool schemas,
 * instructions and deferred names) and the built-in Artifact tool; denying the server alone brings
 * the tool back, larger. A worker's page reaches the user away through its leader.
 */
export const WORKER_DENIED_TOOLS: readonly string[] = ["Artifact"];

/** The settings keys a lean start adds to a worker's per-run settings file (Claude Code 2.1.353). */
export interface LeanSettings {
  disableClaudeAiConnectors: true;
  syncClaudeAiSkills: false;
  autoMemoryEnabled: false;
  enabledPlugins?: Record<string, false>;
  skillOverrides?: Record<string, "off">;
  deniedMcpServers?: { serverName: string }[];
  /** Merged into `permissions.deny` by workerSettings, never written as a key of its own. */
  deniedTools: readonly string[];
}

export interface LeanSources {
  /** The directory holding the user's settings.json and skills/ (~/.claude, or CLAUDE_CONFIG_DIR). */
  settingsDir: string;
  /** The directory holding the user's .claude.json (home, or CLAUDE_CONFIG_DIR). */
  storeDir: string;
  /** Project roots (a worker's worktree; every no-mistakes project): their own .claude/ and .mcp.json are never switched off. */
  projects: readonly string[];
}

/** An `enabledPlugins` object that switches each id off: a --settings file beats the user's `true` key by key. */
export function pluginsOff(ids: readonly string[]): Record<string, false> {
  return Object.fromEntries(ids.map((id) => [id, false]));
}

type JsonObject = Record<string, unknown>;

/** A JSON object file; absent is null. Anything else fails the launch with the file's path, never a silent fat worker. */
function readObject(path: string): JsonObject | null {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  if (raw.trim() === "") return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`${path} is not valid JSON, so the lean settings cannot be built: ${(error as Error).message}`, { cause: error });
  }
  if (!isObject(parsed)) throw new Error(`${path} is not a JSON object, so the lean settings cannot be built`);
  return parsed;
}

function isObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** A key of `file` that must be an object when present (enabledPlugins, mcpServers). */
function objectKey(file: JsonObject | null, key: string, path: string): JsonObject {
  const value = file?.[key];
  if (value === undefined) return {};
  if (!isObject(value)) throw new Error(`${path} has a non-object "${key}" value, so the lean settings cannot be built`);
  return value;
}

/** The plugin ids a settings file turns on. */
function enabledPluginIds(path: string): string[] {
  return Object.entries(objectKey(readObject(path), "enabledPlugins", path))
    .filter(([, on]) => on === true)
    .map(([id]) => id);
}

/** Skill directories (or links to them) under `dir`; Claude's synced claude.ai skills are switched off as a whole. */
function skillNames(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => (entry.isDirectory() || entry.isSymbolicLink()) && !entry.name.startsWith(".") && entry.name !== "synced")
      .map((entry) => entry.name);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

function mcpServerNames(path: string): string[] {
  return Object.keys(objectKey(readObject(path), "mcpServers", path));
}

const pluginName = (id: string) => id.split("@")[0]!;

/**
 * The lean keys for one worker launch, read fresh from the user's config at each start (a
 * resume included). `keeps` replaces WORKER_KEEPS only in tests.
 */
export function leanSettings(sources: LeanSources, keeps: readonly WorkerKeep[] = WORKER_KEEPS): LeanSettings {
  const kept = (kind: WorkerKeep["kind"]) => new Set(keeps.filter((k) => k.kind === kind).map((k) => k.name));
  const projectPlugins = new Set<string>();
  const projectSkills = new Set<string>();
  const projectServers = new Set<string>();
  for (const root of sources.projects) {
    const projectClaude = join(root, ".claude");
    for (const id of [...enabledPluginIds(join(projectClaude, "settings.json")), ...enabledPluginIds(join(projectClaude, "settings.local.json"))]) projectPlugins.add(id);
    for (const name of skillNames(join(projectClaude, "skills"))) projectSkills.add(name);
    for (const name of mcpServerNames(join(root, ".mcp.json"))) projectServers.add(name);
  }

  const plugins = kept("plugin");
  const userPluginIds = enabledPluginIds(join(sources.settingsDir, "settings.json")).filter(
    (id) => !plugins.has(pluginName(id)) && !id.endsWith("@inline") && !projectPlugins.has(id),
  );
  const pluginIds = [...userPluginIds, ...BUILT_IN_PLUGINS_OFF.map((p) => p.id)];
  const skills = kept("skill");
  const skillOn = (name: string) => skills.has(name) || projectSkills.has(name);
  const userSkills = skillNames(join(sources.settingsDir, "skills"));
  const skillsOff = [...new Set([...userSkills, ...BUNDLED_SKILLS_OFF.map((s) => s.name)])].filter((name) => !skillOn(name));
  const servers = kept("mcp");
  const serversOff = mcpServerNames(join(sources.storeDir, ".claude.json")).filter((name) => !servers.has(name) && !projectServers.has(name));

  return {
    disableClaudeAiConnectors: true,
    syncClaudeAiSkills: false,
    autoMemoryEnabled: false,
    deniedTools: [...WORKER_DENIED_TOOLS],
    ...(pluginIds.length > 0 ? { enabledPlugins: pluginsOff(pluginIds) } : {}),
    ...(skillsOff.length > 0 ? { skillOverrides: Object.fromEntries(skillsOff.map((name) => [name, "off" as const])) } : {}),
    ...(serversOff.length > 0 ? { deniedMcpServers: serversOff.map((serverName) => ({ serverName })) } : {}),
  };
}
