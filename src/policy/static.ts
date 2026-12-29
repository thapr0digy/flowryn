import { basename, join } from "node:path";
import type { FlowrynConfig } from "../config/config.ts";
import { globalLawsPath, stateFiles } from "../config/paths.ts";
import { BROWSER_SESSION_VAR } from "../runtime/child-env.ts";
import { KILL_BY_NAME } from "./toolkit.ts";

/**
 * The toolkit's static layers (toolkit-enforcement scout, section 2 L3 and L4;
 * ship 2): the same rules as src/policy/toolkit.ts, written in Claude's own
 * settings syntax, for the per-run worker settings and the leader settings.
 * They back the hook up when it cannot run, and a bare MCP server name hides
 * that server's tools from the model (verified live on Claude 2.1.295 in
 * bypassPermissions: claude-in-chrome 22 tools to 0, Atlassian 21 to 0).
 * Pure: the lists come from Flowryn's paths alone. The PostToolUse rules (toolkit.ts
 * POST_TOOL_RULES, config-reload) have no static layer: they act after a call instead of
 * denying one, which Claude's settings cannot say. Nor does review-page-away: it denies
 * `lavish-axi <page>` only while `flowryn away` is on, a state Claude's settings cannot read.
 * Nor does leader-prompt: its allows and its one deny need real paths (a registered checkout,
 * a symlink resolved), which a Claude settings prefix cannot check, and its away gate pass needs the
 * away flag and the daemon's answer. No static `Bash(flowryn gate pass *)` rule either way: an ask
 * would prompt while the user is away (M0 c08), an allow would skip them at the Mac.
 * Nor does em-dash: half of what it checks is the text of a body file the hook reads, which a
 * settings rule cannot see, and the hook's denial already holds with the daemon down.
 * Nor does rm-target: a settings prefix cannot tell a `${NAME:?}`-led target from an unguarded
 * one, so any `Bash(rm *$*)` pattern would deny the guarded calls the rule asks for.
 */

/** MCP servers the browser, jira, github and sqlite rules deny, by their known names; the hook's patterns catch the rest. */
export const DENIED_MCP_SERVERS = [
  "mcp__claude-in-chrome",
  "mcp__playwright",
  "mcp__plugin_playwright_playwright",
  "mcp__puppeteer",
  "mcp__chrome-devtools",
  "mcp__claude_ai_Atlassian_MCP",
  "mcp__plugin_atlassian_atlassian",
  "mcp__atlassian",
  "mcp__github",
  "mcp__plugin_github_github",
  "mcp__sqlite",
] as const;

/**
 * Bash backstops: plain prefixes only (the hook's normalizer does the rest).
 * `Bash(gh *)` also matches a bare `gh`, and never `gh-axi` (verified live).
 * No blanket sqlite3 deny: q31 allows sqlite3 writes.
 */
export const DENIED_BASH_PREFIXES = [
  "gh",
  "hub",
  "jira",
  "jira-cli",
  "git worktree add",
  "git worktree remove",
  "git worktree move",
  "git worktree prune",
  // The global laws (src/policy/global-laws.ts). No `git rebase`: the hook allows its --abort and --quit.
  "git push --force",
  "git push -f",
  "git push --force-with-lease",
  "git tag -f",
  "git tag --force",
  "git tag -d",
  "git tag --delete",
] as const;

/** The script-edit rule's plain in-place edits; the hook catches the rest (`sed -i.bak`, wrappers, scripts that write). */
const IN_PLACE_EDIT_PREFIXES = ["sed -i", "gsed -i", "perl -i", "perl -pi", "ruby -i", "ruby -pi"] as const;

/** The browser-session rule's plain forms; the hook catches the rest (`env NAME=`, `env -u`, `declare`, wrappers). */
const BROWSER_SESSION_PREFIXES = [`${BROWSER_SESSION_VAR}=`, `export ${BROWSER_SESSION_VAR}=`, `unset ${BROWSER_SESSION_VAR}`] as const;

/**
 * Workers only: the process-kill rule's backstop, for the commands that kill by name, the
 * script-edit rule's, for plain in-place edits, the hc rule's, and the browser-session rule's. The
 * hook's normalizer catches the rest (`kill $(pgrep …)`, negative pids, wrappers, scripts that
 * write); a leader and the user keep them.
 */
export function workerBashDenies(): string[] {
  return [...[...KILL_BY_NAME, ...IN_PLACE_EDIT_PREFIXES, "hc"].map((prefix) => `Bash(${prefix} *)`), ...BROWSER_SESSION_PREFIXES.map((prefix) => `Bash(${prefix}*)`)];
}

/** A backstop for the jira rule's Skill check; Claude accepts it without voiding the file (verified live). */
export const DENIED_SKILLS = ["Skill(atlassian:*)"] as const;

export interface StaticPaths {
  /** Flowryn's own backlog and to-do files ([tasks]). */
  backlog: string;
  todos: string;
  /** Flowryn's database. */
  db: string;
  /** The global laws file, the user's alone to write. */
  laws: string;
  /** The daemon's secrets folder (the Signal key): no agent reads it (the signal-key rule). */
  secrets: string;
}

export interface StaticLayers {
  /** Claude `permissions.deny` entries. */
  permissionsDeny: string[];
  /** Claude `sandbox.filesystem.denyWrite` paths (only when the user's Claude sandbox is on). */
  denyWrite: string[];
}

/** Claude's absolute-path form: `//abs/path` is the path `/abs/path`. */
function absoluteRule(tool: string, path: string): string {
  return `${tool}(/${path})`;
}

export function staticLayers(paths: StaticPaths): StaticLayers {
  return {
    permissionsDeny: [
      ...DENIED_MCP_SERVERS,
      ...DENIED_BASH_PREFIXES.map((prefix) => `Bash(${prefix} *)`),
      `Bash(sqlite3 *${basename(paths.db)}*)`,
      ...DENIED_SKILLS,
      // Edit rules cover every file-editing tool (Edit, Write, MultiEdit, NotebookEdit).
      absoluteRule("Edit", paths.backlog),
      absoluteRule("Edit", paths.todos),
      absoluteRule("Edit", paths.laws),
      // Claude applies Read denies to its file tools and to its Bash sandbox, so a shell line the hook cannot read is held too.
      absoluteRule("Read", `${paths.secrets}/**`),
    ],
    denyWrite: [paths.backlog, paths.todos, `${paths.backlog}.lock`, `${paths.todos}.lock`, paths.laws],
  };
}

/**
 * Browser profile folders under a home, where a browser keeps its history: the address the daemon
 * opened a review tab at carries that tab's pass key (src/policy/pass-key.ts), so a worker may not
 * read them. Claude also applies Read denies to its Bash sandbox. Chrome for Testing and the
 * profile chrome-devtools-axi launches (under ~/.cache) are other folders and stay readable.
 */
export const BROWSER_PROFILE_DIRS = [
  "Library/Application Support/Google/Chrome",
  "Library/Application Support/Google/Chrome Beta",
  "Library/Application Support/Google/Chrome Canary",
  "Library/Application Support/Chromium",
  "Library/Application Support/BraveSoftware",
  "Library/Application Support/Microsoft Edge",
  "Library/Application Support/Arc",
  "Library/Application Support/Vivaldi",
  "Library/Application Support/Firefox",
  "Library/Safari",
] as const;

/** Claude `permissions.deny` entries keeping a worker out of the browser profiles under `home`. */
export function browserProfileReads(home: string): string[] {
  return BROWSER_PROFILE_DIRS.map((dir) => absoluteRule("Read", `${join(home, dir)}/**`));
}

/** The static layers for a config's own backlog, to-dos, database, global laws file and secrets folder. */
export function configStaticLayers(config: Pick<FlowrynConfig, "tasks" | "state_dir" | "home">): StaticLayers {
  const state = stateFiles(config.state_dir);
  return staticLayers({ backlog: config.tasks.backlog, todos: config.tasks.todos, db: state.db, laws: globalLawsPath(config.home), secrets: state.secrets });
}

/**
 * The leader's static layers: the toolkit's, plus a deny on writing Claude's own transcripts.
 * A chat-answer grant counts only once the daemon finds your answer in the leader's transcript
 * (src/policy/grants.ts), so the leader must not be able to write one. Only `.jsonl` files: the
 * same directory holds Claude's memory notes, which the leader may keep writing. Bash cannot
 * write there either inside Claude's sandbox, whose write allow-list leaves `~/.claude` out.
 * One settings file serves every leader of the home, so it names every Claude account's folder.
 *
 * With more than one scope (docs/notes/2026-10-24-leader-scoping-and-vj.md) a leader also may not
 * read Flowryn's backlog, to-dos or database: they hold every scope's tasks, and a leader reads its
 * own through the flowryn verbs. The hook's scope-paths rule (src/policy/toolkit.ts) backs this up
 * for the shell and covers the other scope's folders, and the code a `[scopes.<id>] reads` makes
 * read-only; those stores stay denied whatever a scope reads, so this layer has nothing to add.
 */
export function leaderStaticLayers(config: Pick<FlowrynConfig, "tasks" | "state_dir" | "home">, claudeProjectsDirs: string | readonly string[], options: { multiScope?: boolean } = {}): StaticLayers {
  const base = configStaticLayers(config);
  const dirs = [...new Set(typeof claudeProjectsDirs === "string" ? [claudeProjectsDirs] : claudeProjectsDirs)];
  const reads = options.multiScope ? [config.tasks.backlog, config.tasks.todos, stateFiles(config.state_dir).db].map((path) => absoluteRule("Read", path)) : [];
  return { permissionsDeny: [...base.permissionsDeny, ...dirs.map((dir) => absoluteRule("Edit", `${dir}/**/*.jsonl`)), ...reads], denyWrite: base.denyWrite };
}
