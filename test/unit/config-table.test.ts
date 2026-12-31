import { describe, expect, test } from "bun:test";
import { defaultConfig, parseConfig, table, type FlowrynConfig } from "../../src/config/config.ts";
import { briefsConfig } from "../../src/config/briefs.ts";
import { cleanupConfig, githubConfig } from "../../src/config/delivery.ts";
import { awayConfig, grantsConfig, leaderTiming, learningsConfig, notifyConfig, reviewConfig, reviewsConfig } from "../../src/config/leader.ts";
import { hcConfig, herdrConfig, timingConfig, tmpRoot, workersConfig } from "../../src/config/workers.ts";
import {
  capacityConfig,
  defaultAutonomy,
  parseFanout,
  projectMaxWorkers,
  projectReviewModel,
  projectRiskyPaths,
  projectWorkerLimits,
  schedTiming,
  styleBlock,
  workflowConfigProblems,
  workflowsConfig,
} from "../../src/config/workflows.ts";
import { FlowrynError } from "../../src/api/errors.ts";
import { configSectionProblems, effectiveConfig } from "../../src/config/effective.ts";

const HOME = "/tmp/fw-home";
const NOT_TABLES: [string, unknown][] = [
  ["null", null],
  ["an array", [1]],
  ["a string", "x"],
  ["a number", 3],
];

function expectNotATable(read: () => unknown, where: string): void {
  try {
    read();
  } catch (error) {
    expect(error).toBeInstanceOf(FlowrynError);
    expect((error as FlowrynError).code).toBe("config_invalid");
    expect((error as FlowrynError).message).toBe(`${where} must be a table`);
    return;
  }
  throw new Error(`expected ${where} to be refused as not a table`);
}

function withExtra(extra: Record<string, unknown>): FlowrynConfig {
  return { ...defaultConfig(HOME), extra };
}

describe("table: the one shared section check", () => {
  test("an absent section reads as an empty table", () => {
    expect(table(undefined, "[x]")).toEqual({});
  });

  test("a table comes back as itself", () => {
    const value = { a: 1 };
    expect(table(value, "[x]")).toBe(value);
  });

  for (const [name, value] of NOT_TABLES) {
    test(`${name} is refused as config_invalid naming the section`, () => {
      expectNotATable(() => table(value, "[x]"), "[x]");
    });
  }
});

// Each reader below used a private copy of the check before it was folded into table().
describe("every folded section reader still refuses a non-table with its own section name", () => {
  test("parseConfig: [tasks] and [tools]", () => {
    expectNotATable(() => parseConfig("tasks = 1\n", HOME), "[tasks]");
    expectNotATable(() => parseConfig('tools = ["x"]\n', HOME), "[tools]");
  });

  const sections: [string, (config: FlowrynConfig) => unknown][] = [
    ["briefs", briefsConfig],
    ["github", githubConfig],
    ["cleanup", cleanupConfig],
    ["leader", leaderTiming],
    ["notify", notifyConfig],
    ["away", awayConfig],
    ["learnings", learningsConfig],
    ["grants", (config) => grantsConfig(config)],
    ["reviews", reviewsConfig],
    ["review", reviewConfig],
    ["herdr", herdrConfig],
    ["hc", hcConfig],
    ["workers", workersConfig],
    ["workers", tmpRoot],
    ["projects", workersConfig],
    ["reconcile", timingConfig],
    ["capacity", capacityConfig],
    ["projects", (config) => projectMaxWorkers(config, "p")],
    ["projects", (config) => projectReviewModel(config, "p")],
    ["projects", projectWorkerLimits],
    ["workflows", workflowsConfig],
    ["autonomy", defaultAutonomy],
    ["sched", schedTiming],
    ["style", styleBlock],
  ];
  for (const [key, read] of sections) {
    test(`[${key}] through ${read.name || "its reader"}`, () => {
      expectNotATable(() => read(withExtra({ [key]: [1] })), `[${key}]`);
      expect(() => read(withExtra({}))).not.toThrow();
    });
  }

  const nested: [string, Record<string, unknown>, (config: FlowrynConfig) => unknown][] = [
    ["[reviews] slack_ids", { reviews: { slack_ids: "x" } }, reviewsConfig],
    ["[workers.claude]", { workers: { claude: "x" } }, workersConfig],
    ["[workers.pi]", { workers: { pi: "x" } }, workersConfig],
    ["[workers.pi] env", { workers: { pi: { env: "x" } } }, workersConfig],
    ["[projects.p]", { projects: { p: "x" } }, workersConfig],
    ["[projects.p]", { projects: { p: "x" } }, (config) => projectMaxWorkers(config, "p")],
    ["[projects.p]", { projects: { p: "x" } }, (config) => projectReviewModel(config, "p")],
    ["[capacity.host]", { capacity: { host: "x" } }, capacityConfig],
    ["[capacity.quota]", { capacity: { quota: "x" } }, capacityConfig],
    ["[workflows.custom]", { workflows: { custom: "x" } }, workflowsConfig],
    ["[workflows.custom.claude]", { workflows: { custom: { claude: "x" } } }, workflowsConfig],
    ["[workflows.custom] stage 1", { workflows: { custom: { stages: ["x"] } } }, workflowsConfig],
  ];
  for (const [where, extra, read] of nested) {
    test(`${where}, a nested table, through ${read.name || "its reader"}`, () => {
      expectNotATable(() => read(withExtra(extra)), where);
    });
  }

  test("a fan-out lens, a nested table", () => {
    expectNotATable(() => parseFanout(["x"], "[workflows.custom] review"), "[workflows.custom] review lens 1");
  });
});

const project = (line: string) => parseConfig(`[projects.p]\n${line}\n`, HOME);
const view = (config: FlowrynConfig) => (effectiveConfig(config, {}).sections.projects as Record<string, unknown>).p;

describe("[projects.<id>] risky_paths", () => {
  test("unset is empty; a list is read as written", () => {
    expect(projectRiskyPaths(project(""), "p")).toEqual([]);
    expect(projectRiskyPaths(project('risky_paths = ["src/a.ts"]'), "p")).toEqual(["src/a.ts"]);
  });

  test("an empty list and a bad glob are refused, the glob named", () => {
    expect(() => projectRiskyPaths(project("risky_paths = []"), "p")).toThrow("[projects.p] risky_paths must be a non-empty list of globs");
    expect(() => projectRiskyPaths(project('risky_paths = ["src/{a"]'), "p")).toThrow('glob "src/{a"');
  });

  test("the daemon's check knows the key and refuses a bad glob; the snapshot shows it only when set", () => {
    const good = project('risky_paths = ["src/a.ts"]');
    expect(configSectionProblems(good, {})).toEqual([]);
    expect(view(good)).toEqual({ verify: "none", risky_paths: ["src/a.ts"] });
    expect(view(project(""))).toEqual({ verify: "none" });
    const bad = project('risky_paths = ["src/{a"]');
    expect(configSectionProblems(bad, {})).toEqual([expect.stringContaining('glob "src/{a"')]);
    expect(workflowConfigProblems(bad)).toEqual([expect.stringContaining('glob "src/{a"')]);
  });
});
