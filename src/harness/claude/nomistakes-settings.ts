import { dirname, join } from "node:path";
import type { FlowrynConfig } from "../../config/config.ts";
import type { Db } from "../../db/db.ts";
import { noMistakesProjects } from "../../lifecycle/projects.ts";
import { ensureDir, writeIfChanged } from "../../util/fsx.ts";
import { claudeUserDirs, NO_ATTRIBUTION, promptCacheTtl } from "./adapter.ts";
import { leanSettings, type LeanSources } from "./lean.ts";

/**
 * The Claude settings file no-mistakes' `claude -p` sessions start with
 * (docs/notes/2026-12-02-cheaper-models-where-5y.md): the worker's lean start
 * (src/harness/claude/lean.ts), the 5-minute prompt cache, and no PR
 * attribution. no-mistakes reads it only when the user's
 * ~/.no-mistakes/config.yaml passes it (`agent_args_override.claude:
 * [--settings, <path>]`); Flowryn never writes that file, and the doctor says
 * when the line is missing. No hooks, permissions or env: it cannot widen what
 * no-mistakes' sessions may do.
 */

export function noMistakesSettingsPath(stateDir: string): string {
  return join(stateDir, "no-mistakes", "claude-settings.json");
}

/**
 * The settings, read fresh from the user's Claude config. Its sessions are
 * short (a median of 7 responses), so the 1-hour cache a subscription picks by
 * default never pays back its doubled write price.
 */
export function noMistakesClaudeSettings(sources: LeanSources): Record<string, unknown> {
  // deniedTools is a worker permission, merged by workerSettings; it is no settings key, and no-mistakes' file carries no permissions.
  const { deniedTools: _deniedTools, ...lean } = leanSettings(sources);
  return { ...lean, ...promptCacheTtl("5m"), attribution: { ...NO_ATTRIBUTION } };
}

/**
 * Rewrite the file when its content changed. no-mistakes' daemon runs Claude
 * with the user's own login, so the user's default Claude dirs are read, never
 * a worker account's. A malformed user config keeps the last file and logs why:
 * a stale file loads extra plugins, never fewer, and the next launch retries.
 */
export function refreshNoMistakesSettings(config: FlowrynConfig, db: Db, log: (message: string) => void, env: NodeJS.ProcessEnv): void {
  const path = noMistakesSettingsPath(config.state_dir);
  try {
    const sources = { ...claudeUserDirs({ config_dir: null, pin_login: false }, env), projects: noMistakesProjects(db).map((p) => p.path) };
    ensureDir(dirname(path), 0o700);
    writeIfChanged(path, JSON.stringify(noMistakesClaudeSettings(sources), null, 2) + "\n");
  } catch (error) {
    log(`no-mistakes settings: ${path} was not refreshed: ${(error as Error).message}`);
  }
}
