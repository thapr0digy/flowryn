import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FlowrynError } from "../../src/api/errors.ts";
import { leaderSettings } from "../../src/bridges/claude/settings.ts";
import { writeLeaderFiles } from "../../src/bridges/files.ts";
import { leaderSubagentModel } from "../../src/config/leader.ts";
import { accountsConfig } from "../../src/config/accounts.ts";
import { parseConfig } from "../../src/config/config.ts";
import { NO_PINS, resolveModelChoice, type ModelPins } from "../../src/config/model-choice.ts";
import { DEFAULT_WORKFLOWS, phaseKind, workflowFor, workflowsConfig } from "../../src/config/workflows.ts";
import { DEFAULT_SUBAGENT_MODEL, workersConfig } from "../../src/config/workers.ts";
import { claudeAdapter, SUBAGENT_MODEL_ENV, workerSettings } from "../../src/harness/claude/adapter.ts";
import type { RunContext } from "../../src/harness/types.ts";

/**
 * Cheaper models where the work allows (docs/notes/2026-12-02-cheaper-models-where-5y.md): a worker's
 * subagents default to Sonnet through its settings file, the `scout` workflow defaults to Sonnet and
 * `deep-scout` stays on Opus.
 */

const HOME = "/tmp/fw-cheaper-models";

function config(text: string) {
  return parseConfig(`[tools]\nclaude = "/bin/true"\npi = "/bin/true"\n${text}`, HOME);
}

// The user's own shape: every Claude run pinned to Opus by its account.
const OPUS_ACCOUNT = '[accounts.claude]\nharness = "claude"\nmodel = "claude-opus-5-5"\neffort = "high"\n';

function choose(text: string, workflow: string, pins: ModelPins = NO_PINS, stage?: { id: string; model?: string }) {
  const c = config(text);
  const account = accountsConfig(c).accounts["claude"]!;
  return resolveModelChoice(c, { pins, workflow: workflowsConfig(c)[workflow] ?? null, account, stage: stage ?? null });
}

function context(): RunContext {
  return {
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
}

function settingsEnv(text: string): Record<string, string> | undefined {
  const workers = workersConfig(config(text));
  const plans = [claudeAdapter.launch(context(), workers), claudeAdapter.resume(context(), workers)];
  const envs = plans.map((plan) => (JSON.parse(plan.files.find((f) => f.path.endsWith("claude-settings.json"))!.content) as { env?: Record<string, string> }).env);
  expect(envs[1]).toEqual(envs[0]);
  // The plan reports what its settings file gave the subagents: the one source the launch records for show.
  for (const plan of plans) expect(plan.subagentModel).toBe(envs[0]?.[SUBAGENT_MODEL_ENV]);
  return envs[0];
}

describe("a worker's subagents run on [workers.claude] subagent_model", () => {
  test("assumption: with no key, a launched or resumed worker's settings name Sonnet as its subagents' model", () => {
    expect(DEFAULT_SUBAGENT_MODEL).toBe("sonnet");
    expect(settingsEnv("")).toEqual({ [SUBAGENT_MODEL_ENV]: "sonnet" });
  });

  test("assumption: Claude Code reads CLAUDE_CODE_SUBAGENT_MODEL, and Flowryn never sets its _FORCE (an agent that pins its model keeps it)", () => {
    expect(SUBAGENT_MODEL_ENV).toBe("CLAUDE_CODE_SUBAGENT_MODEL");
    expect(JSON.stringify(workerSettings("/bin/flowryn", { socket: "/s", writable: [], subagentModel: "sonnet" }))).not.toContain("_FORCE");
  });

  test("the key takes Haiku, a full id, or inherit (the worker's own model)", () => {
    expect(settingsEnv('[workers.claude]\nsubagent_model = "haiku"')).toEqual({ [SUBAGENT_MODEL_ENV]: "haiku" });
    expect(settingsEnv('[workers.claude]\nsubagent_model = "claude-haiku-5-5"')).toEqual({ [SUBAGENT_MODEL_ENV]: "claude-haiku-5-5" });
    expect(settingsEnv('[workers.claude]\nsubagent_model = "inherit"')).toEqual({ [SUBAGENT_MODEL_ENV]: "inherit" });
  });

  test("a bad value refuses the config instead of reaching the settings file", () => {
    expect(() => workersConfig(config('[workers.claude]\nsubagent_model = ""'))).toThrow(/subagent_model must be a non-empty string/);
    expect(() => workersConfig(config('[workers.claude]\nsubagent_model = "a b"'))).toThrow(/subagent_model: "a b" is not a model name/);
    expect(() => workersConfig(config("[workers.claude]\nsubagent_model = 3"))).toThrow(/subagent_model must be a non-empty string/);
  });

  test("settings written without a subagent model (a caller of its own) carry no env at all", () => {
    expect(workerSettings("/bin/flowryn")).not.toHaveProperty("env");
  });
});

function leaderEnv(text: string): unknown {
  return leaderSettings({ bin: "/bin/flowryn", socket: "/s", toolkit: { permissionsDeny: [], denyWrite: [] }, subagentModel: leaderSubagentModel(config(text)) }).env;
}

describe("a Claude leader's subagents run on [leader] subagent_model", () => {
  test("assumption: with no key, the leader's settings name Sonnet, and never the _FORCE that would beat an Agent call's own model", () => {
    expect(leaderEnv("")).toEqual({ [SUBAGENT_MODEL_ENV]: DEFAULT_SUBAGENT_MODEL });
    expect(JSON.stringify(leaderEnv(""))).not.toContain("_FORCE");
  });

  test("the key takes Haiku, a full id, or inherit (the leader's own model), apart from the workers' key", () => {
    expect(leaderEnv('[leader]\nsubagent_model = "haiku"')).toEqual({ [SUBAGENT_MODEL_ENV]: "haiku" });
    expect(leaderEnv('[leader]\nsubagent_model = "claude-opus-5-5"')).toEqual({ [SUBAGENT_MODEL_ENV]: "claude-opus-5-5" });
    expect(leaderEnv('[leader]\nsubagent_model = "inherit"\n[workers.claude]\nsubagent_model = "haiku"')).toEqual({ [SUBAGENT_MODEL_ENV]: "inherit" });
    expect(settingsEnv('[leader]\nsubagent_model = "inherit"')).toEqual({ [SUBAGENT_MODEL_ENV]: "sonnet" });
  });

  test("a bad value is config_invalid, naming the leader's key, before any session starts", () => {
    for (const bad of ['""', '"a b"', "3"]) {
      let thrown: unknown;
      try {
        leaderSubagentModel(config(`[leader]\nsubagent_model = ${bad}`));
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(FlowrynError);
      expect((thrown as FlowrynError).code).toBe("config_invalid");
      expect((thrown as FlowrynError).message).toContain("[leader] subagent_model");
    }
  });

  test("flowryn lead's settings file carries it", async () => {
    const home = mkdtempSync(join(tmpdir(), "fw-leader-subagent-"));
    try {
      const files = await writeLeaderFiles({ home, command: ["flowryn"], socket: join(home, "s"), style: null, toolkit: { permissionsDeny: [], denyWrite: [] }, subagentModel: "haiku", wakeSeconds: 270 });
      expect(JSON.parse(readFileSync(files.claudeSettings, "utf8")).env).toEqual({ [SUBAGENT_MODEL_ENV]: "haiku" });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("scouts by workflow", () => {
  test("assumption: the account pins Opus, yet a plain scout runs on Sonnet (the workflow's default beats the account's)", () => {
    expect(choose(OPUS_ACCOUNT, "scout")).toMatchObject({ model: "sonnet", model_source: "workflow scout", effort: "high" });
  });

  test("deep-scout runs on Opus whatever the account's model is", () => {
    expect(choose('[accounts.claude]\nharness = "claude"\nmodel = "haiku"\n', "deep-scout")).toMatchObject({ model: "opus", model_source: "workflow deep-scout" });
  });

  test("deep-scout is a scout: a report, no merge; a plan phase on it is a scout phase", () => {
    const c = config("");
    expect(workflowFor(c, "deep-scout", "scout").stages.map((s) => s.id)).toEqual(["investigate"]);
    expect(() => workflowFor(c, "deep-scout", "ship")).toThrow(/does not end in the merge gate/);
    expect(phaseKind("deep-scout")).toBe("scout");
  });

  test("the task's own model and a stage's own model still win over a scout's default", () => {
    expect(choose(OPUS_ACCOUNT, "scout", { model: "opus", effort: null })).toMatchObject({ model: "opus", model_source: "dispatch" });
    expect(choose(OPUS_ACCOUNT, "scout", NO_PINS, { id: "investigate", model: "fable" })).toMatchObject({ model: "fable", model_source: "stage investigate" });
  });

  test("a Pi scout ignores the Claude default", () => {
    const c = config('[accounts.pi]\nharness = "pi"\nprovider = "x"\nmodel = "x/y"\n');
    const account = accountsConfig(c).accounts["pi"]!;
    expect(resolveModelChoice(c, { pins: NO_PINS, workflow: workflowsConfig(c).scout!, account })).toMatchObject({ model: "x/y" });
  });

  test("a [workflows.scout.claude] table that sets only effort keeps the built-in Sonnet default", () => {
    expect(workflowsConfig(config('[workflows.scout.claude]\neffort = "high"')).scout!.models).toEqual({ claude: { model: "sonnet", effort: "high" } });
    expect(choose(`${OPUS_ACCOUNT}[workflows.scout.claude]\neffort = "medium"`, "scout")).toMatchObject({ model: "sonnet", effort: "medium", effort_source: "workflow scout" });
  });

  test("config can move a scout back: its own model wins, and a rewritten scout with stages keeps the default unless it sets one", () => {
    expect(workflowsConfig(config('[workflows.scout.claude]\nmodel = "opus"')).scout!.models).toEqual({ claude: { model: "opus", effort: null } });
    const rewritten = workflowsConfig(config('[workflows.scout]\nstages = [{ id = "look" }]')).scout!;
    expect(rewritten.stages.map((s) => s.id)).toEqual(["look"]);
    expect(rewritten.models).toEqual(DEFAULT_WORKFLOWS.scout!.models!);
  });

  test("ship workflows gain no model default: their stages keep the account's", () => {
    for (const id of ["feature", "feature-ui", "auto", "fix", "corrections", "draft"]) expect(DEFAULT_WORKFLOWS[id]!.models).toBeUndefined();
    expect(choose(OPUS_ACCOUNT, "feature")).toMatchObject({ model: "claude-opus-5-5", model_source: "account claude" });
  });
});
