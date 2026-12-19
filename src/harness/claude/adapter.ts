import { homedir } from "node:os";
import { basename, join } from "node:path";
import { CLAUDE_CREDENTIAL_ENV } from "../../config/accounts.ts";
import type { WorkersConfig } from "../../config/workers.ts";
import type { PaneProcess } from "../../runtime/terminal.ts";
import { HOOK_SIGNALS, type HarnessAdapter, type HookName, type LaunchPlan, type RunContext, type Trust } from "../types.ts";
import { workerTmpEnv } from "../../lifecycle/run-tmp.ts";
import { claudeConfigDir, checkOrRegisterTrust } from "./trust.ts";
import { leanSettings, type LeanSettings } from "./lean.ts";
import { AUTO_BACKGROUND_ENV, WORKER_WAIT_MS } from "./wait.ts";

/** Claude's Notification types about a claude.ai usage limit ending (Claude Code 2.1.234 and later). */
export const USAGE_NOTIFICATIONS = "quota_auto_resume_fired|quota_auto_resume_stale|quota_auto_resume_disabled";

/** Claude's Notification type when a permission dialog waits for an answer (cutover C2, spike c12). */
export const PROMPT_NOTIFICATIONS = "permission_prompt";

/** The asyncRewake waiter's timeout: 8 h, re-armed by every turn start and Stop (design section 5, M0 c01). */
export const WAITER_TIMEOUT_S = 28_800;

/**
 * Claude's commit and PR attribution, switched off in every settings file
 * Flowryn writes (docs/notes/2026-11-08-never-commit-claude-ks.md): an empty
 * string hides it (Claude Code 2.1.319's schema; `includeCoAuthoredBy` is
 * deprecated), and a --settings file outranks the user's own settings.
 * `sessionUrl` is left alone: the Claude-Session line is a link, not a co-author.
 */
export const NO_ATTRIBUTION = { commit: "", pr: "" } as const;

/**
 * Claude's prompt-cache TTLs, for the main conversation and for everything
 * else (subagents, helpers), as Claude Code 2.1.334's `promptCacheTtl` and
 * `subagentPromptCacheTtl` settings. Unset, an interactive session on a
 * subscription writes the 1-hour cache, billed at twice the base input rate
 * against 1.25 times for 5 minutes. A worker is busy between its requests, so
 * it takes 5 minutes; only the leader, idle between event-driven wakes, keeps
 * 1 hour (docs/notes/2026-12-02-the-right-cache-wy.md).
 */
export function promptCacheTtl(main: "5m" | "1h"): { promptCacheTtl: "5m" | "1h"; subagentPromptCacheTtl: "5m" } {
  return { promptCacheTtl: main, subagentPromptCacheTtl: "5m" };
}

/**
 * The context a worker's Claude compacts at, in tokens (task a-fresh-leader-7i): Claude's
 * `autoCompactWindow` setting (Claude Code 2.1.334: "Auto-compact summarizes the conversation as
 * the context nears this size, or your model's maximum context window if that is smaller"; at
 * least 100k). A worker on a 1M-context model otherwise re-reads up to its full window on every
 * response. Steers it had not acknowledged ring again after the compaction (hook worker-start).
 */
export const WORKER_COMPACT_WINDOW = 300_000;

/** Claude's default model for a subagent whose definition names none (Claude Code 2.1.334; `inherit` keeps the session's). */
export const SUBAGENT_MODEL_ENV = "CLAUDE_CODE_SUBAGENT_MODEL";

function shellQuote(text: string): string {
  return `'${text.replace(/'/g, `'\\''`)}'`;
}

function hookCommand(bin: string, hook: string): string {
  return `${shellQuote(bin)} hook ${hook} --harness claude`;
}

/**
 * The per-run settings file carrying the worker hooks. It is passed with
 * --settings, which scopes it to this one session and merges it with the
 * user's own hooks (M0 c11); nothing is written to global settings.
 *
 * When the user runs Claude's Bash sandbox, a worker's `$FLOWRYN_BIN` calls
 * run inside it, while hooks do not. Found live in M2: the sandbox refused the
 * daemon socket, so every worker verb failed. The settings therefore allow
 * this one socket, and writes to the run's spool and report directories (for a
 * ship, also what a commit in its linked worktree writes, while the project's
 * git hooks and config stay denied); they change nothing when the sandbox is
 * off. `deny` is the toolkit's static layer (src/policy/static.ts): Claude
 * permission rules that hold in bypassPermissions, and hide a denied MCP
 * server's tools from the model. `subagentModel` is the model the worker's
 * subagents run on when their definition names none ([workers.claude]
 * subagent_model, docs/notes/2026-12-02-cheaper-models-where-5y.md): Claude's
 * CLAUDE_CODE_SUBAGENT_MODEL, set without its _FORCE so an agent that pins its
 * own model (Explore on Haiku) keeps it. `autoCompactWindow` caps the context it grows to
 * (WORKER_COMPACT_WINDOW). `lean` switches off the user's plugins, skills, MCP servers and
 * claude.ai connectors workers do not use, and auto-memory; its denied tools join `deny`
 * (src/harness/claude/lean.ts).
 */
export function workerSettings(
  bin: string,
  access: { socket: string; writable: string[]; readOnly?: string[]; deny?: string[]; subagentModel?: string; lean?: LeanSettings } = { socket: "", writable: [] },
): Record<string, unknown> {
  const command = (hook: string) => ({ type: "command", command: hookCommand(bin, hook) });
  const waiter = { ...command("wait-steer"), asyncRewake: true, timeout: WAITER_TIMEOUT_S };
  const { deniedTools = [], ...leanKeys } = access.lean ?? {};
  const deny = [...(access.deny ?? []), ...deniedTools];
  return {
    ...leanKeys,
    attribution: { ...NO_ATTRIBUTION },
    ...promptCacheTtl("5m"),
    autoCompactWindow: WORKER_COMPACT_WINDOW,
    ...(access.subagentModel ? { env: { [SUBAGENT_MODEL_ENV]: access.subagentModel } } : {}),
    ...(deny.length > 0 ? { permissions: { deny } } : {}),
    hooks: {
      SessionStart: [{ hooks: [command("worker-start")] }],
      // The waiter is armed at every turn start as well as every Stop: Claude fires no hook on an
      // interrupt (M0 c04), so a turn a waiter woke and Flowryn then interrupted would otherwise
      // leave no waiter to deliver an idle steer. The newest waiter supersedes the older ones, and
      // the daemon fires one only while the worker is idle.
      UserPromptSubmit: [{ hooks: [command("prompt"), waiter] }],
      PreToolUse: [{ matcher: "*", hooks: [command("pre-tool")] }],
      PostToolUse: [{ matcher: "*", hooks: [command("post-tool")] }],
      // Claude fires PostToolUseFailure, not PostToolUse, for a tool that failed (a command exiting non-zero): it ends the tool's clock too.
      PostToolUseFailure: [{ matcher: "*", hooks: [command("tool-failed")] }],
      // Claude denied a call without running it: a blocked prompt's follow-up steer (docs/notes/2026-11-08-keep-workers-off-pp.md).
      PermissionDenied: [{ matcher: "*", hooks: [command("permission-denied")] }],
      Stop: [{ hooks: [command("stop"), waiter] }],
      StopFailure: [{ hooks: [command("stop-failure")] }],
      SessionEnd: [{ hooks: [command("session-end")] }],
      // Claude continued after a usage limit reset: Flowryn's pause on Claude work lifts (design section 16).
      // permission_prompt: a confirmation dialog is waiting mid-run (cutover C2, spike c12).
      Notification: [{ matcher: `${USAGE_NOTIFICATIONS}|${PROMPT_NOTIFICATIONS}`, hooks: [command("notify")] }],
    },
    ...(access.socket
      ? { sandbox: { network: { allowUnixSockets: [access.socket] }, filesystem: { allowWrite: access.writable, denyWrite: access.readOnly ?? [] } } }
      : {}),
  };
}

function sharedArgs(run: RunContext, config: WorkersConfig, settingsPath: string): string[] {
  const claude = config.claude;
  const args = ["--settings", settingsPath, "--append-system-prompt-file", run.contractFile, "--permission-mode", claude.permission_mode];
  if (run.stagePlugin) args.push("--plugin-dir", run.stagePlugin);
  if (claude.model) args.push("--model", claude.model);
  if (claude.effort) args.push("--effort", claude.effort);
  args.push(...claude.extra_args);
  return args;
}

/**
 * The login's environment. A pinned login unsets the credentials Claude ranks
 * above it, and Claude's default login unsets CLAUDE_CONFIG_DIR: an empty
 * value is not unset to Claude (2.1.x reads it as a relative config
 * directory), and a pane can only be given values, so the worker pane shell
 * unsets the names in FLOWRYN_UNSET before Claude is typed (src/lifecycle/pane-shell.ts).
 */
export function loginEnv(claude: WorkersConfig["claude"]): Record<string, string> {
  const env: Record<string, string> = {};
  if (claude.config_dir) env.CLAUDE_CONFIG_DIR = claude.config_dir;
  if (claude.pin_login) env.FLOWRYN_UNSET = [...CLAUDE_CREDENTIAL_ENV, ...(claude.config_dir ? [] : ["CLAUDE_CONFIG_DIR"])].join(" ");
  return env;
}

/**
 * The worker login's own Claude config: `storeDir` holds .claude.json (the trust store and the
 * user's MCP servers), `settingsDir` holds settings.json and skills/. A config directory
 * (`config_dir`, or an inherited CLAUDE_CONFIG_DIR when the login is not pinned) holds both;
 * Claude's default login keeps them in HOME and HOME/.claude.
 */
export function claudeUserDirs(claude: Pick<WorkersConfig["claude"], "config_dir" | "pin_login">, env: NodeJS.ProcessEnv = process.env): { storeDir: string; settingsDir: string } {
  const configDir = claude.config_dir ?? (claude.pin_login ? null : env.CLAUDE_CONFIG_DIR || null);
  if (configDir) return { storeDir: configDir, settingsDir: configDir };
  const home = claude.pin_login ? homedir() : claudeConfigDir(env);
  return { storeDir: home, settingsDir: join(home, ".claude") };
}

function plan(run: RunContext, config: WorkersConfig, sessionArgs: string[], prompt: string): LaunchPlan {
  const settingsPath = join(run.runDir, "claude-settings.json");
  // Claude's sandbox sets TMPDIR from CLAUDE_CODE_TMPDIR, so both name the run's own directory (src/lifecycle/run-tmp.ts).
  // No tool call blocks past WORKER_WAIT_MS: a longer one moves to the background (src/harness/claude/wait.ts).
  const env: Record<string, string> = { ...workerTmpEnv("claude", run.tmpDir), ...loginEnv(config.claude), [AUTO_BACKGROUND_ENV]: String(WORKER_WAIT_MS) };
  const subagentModel = config.claude.subagent_model;
  const lean = leanSettings({ ...claudeUserDirs(config.claude), projects: [run.worktree] });
  const settings = workerSettings(run.flowrynBin, { socket: run.daemonSocket, writable: run.writable, readOnly: run.readOnly, deny: run.permissionsDeny, subagentModel, lean });
  return {
    kind: "claude",
    args: [...sessionArgs, ...sharedArgs(run, config, settingsPath), prompt],
    env,
    files: [{ path: settingsPath, content: JSON.stringify(settings, null, 2) + "\n", mode: 0o600 }],
    subagentModel,
  };
}

export const RESUME_PROMPT = "Flowryn restarted you after your process stopped. Continue your task from where you left off.";

export const claudeAdapter: HarnessAdapter = {
  id: "claude",
  busySource: "hooks",
  interruptVia: "keys",

  launch(run, config) {
    return plan(run, config, ["--session-id", run.sessionId], run.promptLine);
  },

  /** claude --resume <session_id> in the same worktree (design section 5). */
  resume(run, config) {
    return plan(run, config, ["--resume", run.sessionId], run.resumePrompt ?? RESUME_PROMPT);
  },

  async preTrust(run, config): Promise<Trust> {
    return checkOrRegisterTrust({
      worktree: run.worktree,
      project: run.projectPath,
      // A pinned default login has CLAUDE_CONFIG_DIR unset, so Claude reads ~/.claude.json whatever the daemon's own environment says.
      storeDir: claudeUserDirs(config.claude).storeDir,
      mode: config.claude.pretrust,
    });
  },

  /** Claude's foreground process reports argv0 `claude` (its process title is its version, M0 h02). */
  matchesProcess(process: PaneProcess, binary: string): boolean {
    const names = new Set(["claude", basename(binary)]);
    return names.has(basename(process.argv0)) || names.has(basename(process.argv[0] ?? ""));
  },

  parseVersion(output: string): string | null {
    return /(\d+\.\d+\.\d+)/.exec(output)?.[1] ?? null;
  },

  translate(hook: HookName) {
    return HOOK_SIGNALS[hook];
  },
};
