import { describe, expect, test } from "bun:test";
import { outcomeOf, promptLineOf } from "../../src/lifecycle/prompt-wedge.ts";

function failed(error: string) {
  return outcomeOf("Bash", { hook: "tool-failed", tool: "Bash", error });
}

describe("outcomeOf: a failed held tool reads denied on Claude's denial wording", () => {
  test.each([
    ["2.1.319", "Permission for this tool use was denied."],
    ["2.1.353", "Permission for this command was denied by a built-in Claude Code safety check, not by the user."],
  ])("Claude %s's wording is denied", (_version, error) => {
    expect(failed(error)).toBe("denied");
  });

  test("any other error text reads as answered (the command ran and failed)", () => {
    expect(failed("rm: build: No such file or directory")).toBe("answered");
  });
});

describe("promptLineOf", () => {
  test("anchors on the dialog question and takes the command above it, not the Yes/No footer", () => {
    const screen = ["some earlier output", "$ git push --force-with-lease origin HEAD", "", "Do you want to proceed?", "❯ 1. Yes", "  2. No", ""].join("\n");
    expect(promptLineOf(screen)).toBe("some earlier output $ git push --force-with-lease origin HEAD Do you want to proceed?");
  });

  test("takes at most 3 non-empty lines above the question", () => {
    const screen = ["l1", "l2", "l3", "l4", "Do you want to proceed?", "❯ 1. Yes", "  2. No"].join("\n");
    expect(promptLineOf(screen)).toBe("l2 l3 l4 Do you want to proceed?");
  });

  test("falls back to the last-lines heuristic when there is no dialog question", () => {
    const screen = ["first", "second", "allow this tool to run?"].join("\n");
    expect(promptLineOf(screen)).toBe("allow this tool to run?");
  });

  test("a null screen yields no prompt text", () => {
    expect(promptLineOf(null)).toBe("");
  });

  test("uses the LAST dialog question, not a stale one earlier in the scrollback", () => {
    const screen = [
      "$ git push --force-with-lease origin HEAD",
      "Do you want to proceed?",
      "❯ 1. Yes",
      "  2. No",
      "(declined)",
      "$ rm -rf build",
      "Do you want to proceed?",
      "❯ 1. Yes",
      "  2. No",
    ].join("\n");
    const result = promptLineOf(screen);
    expect(result).toContain("rm -rf build");
    expect(result).not.toContain("git push");
  });
});
