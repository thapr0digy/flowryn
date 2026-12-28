import { describe, expect, test } from "bun:test";
import { docProblems } from "../../src/lifecycle/brief.ts";
import { reproOutcome, reproProblems } from "../../src/lifecycle/repro.ts";

/** A bug fix's `## Repro` section (docs/notes/2026-12-28-reproduce-first-fix.md). */

const REST = "## Done\nFixed it.\n\n## Deviations\nNone.\n\n## Risks\nNone.\n\n";
const fenced = (text: string, mark = "```") => `${mark}\n${text}\n${mark}`;
const repro = (o: { command?: string; before?: string; after?: string } = {}) =>
  `${REST}## Repro\nCommand: ${o.command ?? "bun test test/lease.test.ts"}\nBefore:\n${o.before ?? fenced("(fail) a second grant is refused")}\nAfter:\n${o.after ?? fenced("(pass) a second grant is refused")}`;

describe("the three forms pass", () => {
  test.each([
    ["reproduced", repro()],
    ["reproduced", repro().replace("Command: bun", "- **Command:** bun")],
    ["not_reproduced", `${REST}## Repro\nNot reproduced: 200 runs under load; ran the unit test instead`],
    ["not_reproduced", `${REST}## Repro\nNot reproduced:\n200 runs under load`],
    ["not_a_bug", `${REST}## Repro\nNot a bug: a docs refresh`],
  ] as const)("%s", (outcome, text) => {
    expect(reproProblems(text)).toEqual([]);
    expect(reproOutcome(text)).toBe(outcome);
  });
});

describe("each rule refuses with its own words", () => {
  test.each([
    ["missing section: ## Repro", REST],
    ["missing section: ## Repro", `${REST}${fenced("## Repro\nNot a bug: docs")}`],
    ["holds none of its three forms", `${REST}## Repro\nI ran it and it was fine.`],
    ["mixes its forms", `${repro()}\nNot a bug: docs`],
    ["mixes its forms", `${REST}## Repro\nNot a bug: docs\nNot reproduced: tried`],
    ['no "Command:" line', repro().replace("Command: bun test test/lease.test.ts\n", "")],
    ['"Command:" is empty', repro({ command: "{{the command}}" })],
    ['no "After:" line', repro().split("After:")[0]!],
    ['"Before:" needs its output in a fenced block', repro({ before: "it failed" })],
    ['"Before:" is empty', repro({ before: "```\n\n```" })],
    ['"After:" has a fenced block that never closes', repro({ after: "```\n(pass) it" })],
    ["are the same output", repro({ after: fenced("(fail) a second grant is refused") })],
    ['"Not reproduced:" gives no reason', `${REST}## Repro\nNot reproduced: todo`],
    ['"Not a bug:" gives no reason', `${REST}## Repro\nNot a bug: <what the task is>`],
    ['"Not a bug:" gives no reason', `${REST}## Repro\nNot a bug:`],
  ])("%s", (words, text) => {
    expect(reproProblems(text).join("; ")).toContain(words);
  });

  test("every problem is named at once", () => {
    expect(reproProblems(repro({ command: "none", before: "x", after: "y" }))).toHaveLength(3);
  });
});

describe("assumption: program output is text, whatever it holds", () => {
  test("labels inside a fenced block are output", () => {
    const text = repro({ before: fenced("After: 3 retries\nNot a bug: says the log") });
    expect(reproProblems(text)).toEqual([]);
    expect(reproOutcome(text)).toBe("reproduced");
  });

  test("a longer fence holds a shorter one", () => {
    expect(reproProblems(repro({ before: fenced("got:\n```\nAfter: x\n```", "````") }))).toEqual([]);
  });

  test("a line that looks like a template slot passes both checks", () => {
    const text = repro({ before: fenced("{{ user.name }}") });
    expect(reproProblems(text)).toEqual([]);
    expect(docProblems("handoff", text)).toEqual([]);
  });

  test("a slot left in any other extra section is still refused", () => {
    expect(docProblems("handoff", `${REST}## Notes\n{{write this}}`)).toEqual([expect.stringContaining('section "Notes"')]);
  });
});
