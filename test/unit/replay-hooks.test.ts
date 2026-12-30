import { describe, expect, test } from "bun:test";
import { changedVerdicts, recordedCommands, replayedRules } from "../../scripts/replay-hooks.ts";
import type { ToolkitVerdict } from "../../src/policy/toolkit.ts";

const PATHS = { home: "/u", flowrynBacklog: "/u/b.md", flowrynTodos: "/u/t.md", flowrynDb: "/u/f.db" };
const refusing = (rules: Record<string, string>) => (call: { toolInput: Record<string, unknown> }) => {
  const rule = rules[String(call.toolInput.command)];
  return rule ? ({ rule } as unknown as ToolkitVerdict) : null;
};

describe("the hook replay (docs/notes/2026-12-29-flowryn-review-fixes.md)", () => {
  test("a transcript's Bash commands are read once each; other tools and a half-written line are not", () => {
    const line = (name: string, input: object) => JSON.stringify({ cwd: "/w", message: { content: [{ type: "text", text: "x" }, { type: "tool_use", name, input }] } });
    const text = [line("Bash", { command: "ls" }), line("Read", { file_path: "/a" }), line("Bash", { command: "ls" }), line("Bash", { command: "pwd" }), '{"name":"Bash","mess'].join("\n");
    expect(recordedCommands(text)).toEqual([{ command: "ls", cwd: "/w" }, { command: "pwd", cwd: "/w" }]);
  });

  test("each rule's newly refused and newly allowed commands are told apart; one moved between rules counts for both", () => {
    const commands = ["same", "eased", "tightened", "moved", "free"].map((command) => ({ command, cwd: "/w" }));
    const changes = changedVerdicts(commands, refusing({ same: "a", eased: "a", moved: "a" }), refusing({ same: "a", tightened: "b", moved: "b" }), PATHS);
    const seen = [...changes].map(([rule, c]) => [rule, c.refused.map((r) => r.command), c.allowed.map((r) => r.command)]);
    expect(seen).toEqual([["a", [], ["eased", "moved"]], ["b", ["tightened", "moved"], []]]);
  });

  test("a note says which rules were replayed on lines of their own", () => {
    expect(replayedRules("# T\n\nReplay: script-edit, rebase\n\nA Replay: hc inside a sentence\nReplay: tags\n")).toEqual(["script-edit", "rebase", "tags"]);
  });
});
