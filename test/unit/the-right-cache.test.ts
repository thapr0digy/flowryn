import { describe, expect, test } from "bun:test";
import { leaderSettings } from "../../src/bridges/claude/settings.ts";
import { parseConfig } from "../../src/config/config.ts";
import { workersConfig } from "../../src/config/workers.ts";
import { claudeAdapter, workerSettings } from "../../src/harness/claude/adapter.ts";
import { noMistakesClaudeSettings } from "../../src/harness/claude/nomistakes-settings.ts";
import type { RunContext } from "../../src/harness/types.ts";

/**
 * The right cache for each session (docs/notes/2026-12-02-the-right-cache-wy.md): a worker's settings
 * file asks Claude for the 5-minute prompt cache, the leader's for the 1-hour one on its own
 * conversation, and every subagent stays on 5 minutes. no-mistakes' sessions, through Flowryn's
 * settings file, take 5 minutes too.
 */

const CONTEXT: RunContext = {
  runId: "r01X",
  taskId: "t-1",
  kind: "ship",
  worktree: "/w",
  projectPath: "/p",
  runDir: "/state/runs/r01X",
  sessionId: "00000000-0000-4000-8000-000000000000",
  instructionsFile: "/state/runs/r01X/task.md",
  contractFile: "/state/runs/r01X/contract.md",
  promptLine: "Flowryn ship t-1.",
  flowrynBin: "/bin/flowryn",
  binary: "/bin/claude",
  daemonSocket: "/h/run/s.sock",
  tmpDir: "/tmp/fw-501/r01X",
  writable: [],
  readOnly: [],
  permissionsDeny: [],
};

const NO_TOOLKIT = { permissionsDeny: [], denyWrite: [] };

function cacheKeys(settings: Record<string, unknown>) {
  return { promptCacheTtl: settings.promptCacheTtl, subagentPromptCacheTtl: settings.subagentPromptCacheTtl };
}

describe("the prompt cache each Claude session writes", () => {
  test("a launched and a resumed worker both ask for the 5-minute cache, for itself and its subagents", () => {
    const workers = workersConfig(parseConfig('[tools]\nclaude = "/bin/true"\n', "/tmp/fw-right-cache"));
    for (const plan of [claudeAdapter.launch(CONTEXT, workers), claudeAdapter.resume(CONTEXT, workers)]) {
      const file = plan.files.find((f) => f.path.endsWith("claude-settings.json"))!;
      expect(cacheKeys(JSON.parse(file.content))).toEqual({ promptCacheTtl: "5m", subagentPromptCacheTtl: "5m" });
    }
  });

  test("settings built without run access (a caller of its own) still ask for 5 minutes", () => {
    expect(cacheKeys(workerSettings("/bin/flowryn"))).toEqual({ promptCacheTtl: "5m", subagentPromptCacheTtl: "5m" });
  });

  test("the leader keeps the 1-hour cache on its own conversation; its subagents take 5 minutes", () => {
    expect(cacheKeys(leaderSettings({ bin: "/bin/flowryn", socket: "/s", toolkit: NO_TOOLKIT, subagentModel: "sonnet" }))).toEqual({ promptCacheTtl: "1h", subagentPromptCacheTtl: "5m" });
  });

  test("no-mistakes' short claude -p sessions take the 5-minute cache, for themselves and their subagents", () => {
    const settings = noMistakesClaudeSettings({ settingsDir: "/nowhere/.claude", storeDir: "/nowhere", projects: [] });
    expect(cacheKeys(settings)).toEqual({ promptCacheTtl: "5m", subagentPromptCacheTtl: "5m" });
  });
});
