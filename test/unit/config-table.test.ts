import { describe, expect, test } from "bun:test";
import { defaultConfig, parseConfig, table, type FlowrynConfig } from "../../src/config/config.ts";
import { cleanupConfig, githubConfig } from "../../src/config/delivery.ts";
import { awayConfig, leaderTiming, notifyConfig } from "../../src/config/leader.ts";
import { hcConfig, herdrConfig } from "../../src/config/workers.ts";
import { capacityConfig } from "../../src/config/workflows.ts";
import { FlowrynError } from "../../src/api/errors.ts";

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

// Each reader below held its own private copy of the check before it was folded into table().
describe("every folded section reader still refuses a non-table with its own section name", () => {
  test("parseConfig: [tasks] and [tools]", () => {
    expectNotATable(() => parseConfig("tasks = 1\n", HOME), "[tasks]");
    expectNotATable(() => parseConfig('tools = ["x"]\n', HOME), "[tools]");
  });

  const readers: [string, string, (config: FlowrynConfig) => unknown][] = [
    ["github", "[github]", githubConfig],
    ["cleanup", "[cleanup]", cleanupConfig],
    ["leader", "[leader]", leaderTiming],
    ["notify", "[notify]", notifyConfig],
    ["away", "[away]", awayConfig],
    ["herdr", "[herdr]", herdrConfig],
    ["hc", "[hc]", hcConfig],
    ["capacity", "[capacity]", capacityConfig],
  ];
  for (const [key, where, read] of readers) {
    test(`${where}`, () => {
      expectNotATable(() => read(withExtra({ [key]: [1] })), where);
      expect(() => read(withExtra({}))).not.toThrow();
    });
  }

  test("[capacity.host], a nested table", () => {
    expectNotATable(() => capacityConfig(withExtra({ capacity: { host: "x" } })), "[capacity.host]");
  });
});
