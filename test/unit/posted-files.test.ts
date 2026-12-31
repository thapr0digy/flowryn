/**
 * The hook's read of a post's body files for the em-dash rule (readPostedFiles, src/cli/commands/hook.ts):
 * a regular file is read; anything it must not read or cannot is left out (unchecked, as before the rule),
 * and nothing it is handed can block the hook.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readPostedFiles, replyElapsedMs, REPLY_SCAN_BYTES } from "../../src/cli/commands/hook.ts";

let dir = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "fl-posted-files-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("readPostedFiles: what the em-dash rule gets to check", () => {
  test("a regular file is read; a missing one is left out", () => {
    const body = join(dir, "body.md");
    writeFileSync(body, "Fixed the race \u2014 see the test.\n");
    const texts = readPostedFiles([body, join(dir, "missing.md")]);
    expect(texts.get(body)).toBe("Fixed the race \u2014 see the test.\n");
    expect(texts.has(join(dir, "missing.md"))).toBe(false);
  });

  test("a link is read through to its file", () => {
    const body = join(dir, "body.md");
    writeFileSync(body, "a \u2014 b");
    symlinkSync(body, join(dir, "link.md"));
    expect(readPostedFiles([join(dir, "link.md")]).get(join(dir, "link.md"))).toBe("a \u2014 b");
  });

  test("a folder is not read, and a file over 1 MiB is left out", () => {
    writeFileSync(join(dir, "big.md"), "a".repeat(1024 * 1024 + 1));
    expect(readPostedFiles([dir, join(dir, "big.md")]).size).toBe(0);
  });

  test("a named pipe nobody writes to is left out without blocking the hook", () => {
    const fifo = join(dir, "body.fifo");
    expect(Bun.spawnSync(["mkfifo", fifo]).exitCode).toBe(0);
    expect(readPostedFiles([fifo]).size).toBe(0);
  }, 5_000);
});

describe("replyElapsedMs: how long a worker's reply has run, for the cache-wait rule", () => {
  const T1 = Date.parse("2026-12-30T06:16:40.445Z");
  const at = (ms: number) => new Date(T1 + ms).toISOString();
  const line = (entry: Record<string, unknown>) => JSON.stringify(entry);
  const assistant = (ms: number, block: Record<string, unknown>, id = "msg_2") => line({ type: "assistant", timestamp: at(ms), message: { id, content: [block] } });
  const result = (ms: number, id: string) => line({ type: "user", timestamp: at(ms), message: { content: [{ type: "tool_result", tool_use_id: id }] } });
  /** The shape spike c18 saw: the reply's request line, its blocks, then the first call's start and result. */
  function transcript(opts: { request?: boolean } = {}): string {
    const file = join(dir, "session.jsonl");
    const lines = [
      line({ type: "api-request", querySource: "repl_main_thread", timestamp: at(-60_000) }),
      assistant(-50_000, { type: "tool_use", id: "toolu_prev", input: { command: "git status" } }, "msg_1"),
      result(-1_000, "toolu_prev"),
      ...(opts.request === false ? [] : [line({ type: "api-request", querySource: "repl_main_thread", timestamp: at(0) })]),
      assistant(2_000, { type: "thinking" }),
      assistant(3_000, { type: "tool_use", id: "toolu_A", input: { command: "sleep 268; tail -1 x.log" } }),
      assistant(4_000, { type: "tool_use", id: "toolu_B", input: { command: "sleep 268; tail -1 y.log" } }),
      line({ type: "call-started", toolUseId: "toolu_A", timestamp: at(4_100) }),
      result(272_000, "toolu_A"),
    ];
    writeFileSync(file, lines.join("\n") + "\n");
    return file;
  }
  const now = T1 + 272_100;

  test("a later call in a reply: from the reply's request line", () => {
    expect(replyElapsedMs({ transcript_path: transcript(), tool_use_id: "toolu_B" }, now)).toBe(272_100);
  });

  /** The order a real transcript has when each result is written before the reply's next call. */
  function interleaved(before: string[]): string {
    const file = join(dir, "interleaved.jsonl");
    const lines = [
      assistant(-50_000, { type: "tool_use", id: "toolu_prev", input: { command: "git status" } }, "msg_1"),
      result(-1_000, "toolu_prev"),
      ...before,
      assistant(45_000, { type: "tool_use", id: "toolu_A", input: { command: "git status" } }),
      result(46_000, "toolu_A"),
      assistant(47_000, { type: "tool_use", id: "toolu_B", input: { command: "bun test" } }),
      result(247_000, "toolu_B"),
      assistant(247_050, { type: "tool_use", id: "toolu_C", input: { command: "bun run build" } }),
    ];
    writeFileSync(file, lines.join("\n") + "\n");
    return file;
  }

  test("earlier calls' results between the reply's lines do not end it", () => {
    const file = interleaved([line({ type: "api-request", querySource: "repl_main_thread", timestamp: at(0) })]);
    expect(replyElapsedMs({ transcript_path: file, tool_use_id: "toolu_B" }, T1 + 47_100)).toBe(47_100);
    expect(replyElapsedMs({ transcript_path: file, tool_use_id: "toolu_C" }, T1 + 247_100)).toBe(247_100);
  });

  test("interleaved results and no request line: the message's earliest line, after a reply or a prompt", () => {
    const prompt = line({ type: "user", timestamp: at(-500), message: { content: "go on" } });
    for (const before of [[], [prompt]]) {
      expect(replyElapsedMs({ transcript_path: interleaved(before), tool_use_id: "toolu_C" }, T1 + 247_100)).toBe(202_100);
    }
  });

  test("no request line in the reply: its message's earliest line, never the reply before", () => {
    expect(replyElapsedMs({ transcript_path: transcript({ request: false }), tool_use_id: "toolu_B" }, now)).toBe(270_100);
  });

  describe("a reply's first call, not yet written when the hook runs (spike c18)", () => {
    const request = (ms: number) => line({ type: "api-request", querySource: "repl_main_thread", timestamp: at(ms) });
    const earlier = [request(-60_000), assistant(-50_000, { type: "tool_use", id: "toolu_prev", input: { command: "git status" } }, "msg_1")];
    const first = (lines: string[], input: Record<string, unknown> = {}) => {
      const file = join(dir, "first.jsonl");
      writeFileSync(file, lines.join("\n") + "\n");
      return replyElapsedMs({ transcript_path: file, tool_use_id: "toolu_new", ...input }, T1 + 45_100);
    };

    test("from its reply's request line, also with its thinking written after it", () => {
      const open = [...earlier, result(-1_000, "toolu_prev"), request(0)];
      expect(first(open)).toBe(45_100);
      expect(first([...open, assistant(45_000, { type: "thinking" })])).toBe(45_100);
    });

    test("cannot tell while the newest request line is an earlier reply's", () => {
      expect(first(earlier)).toBeUndefined();
      expect(first([...earlier, result(-1_000, "toolu_prev")])).toBeUndefined();
      expect(first([request(-60_000), assistant(-50_000, { type: "text" }, "msg_1"), line({ type: "user", timestamp: at(0), message: { content: "go on" } })])).toBeUndefined();
    });

    test("a subagent's call is not timed by the main thread's request", () => {
      expect(first([...earlier, result(-1_000, "toolu_prev"), request(0)], { agent_id: "agent_1" })).toBeUndefined();
    });
  });

  test("cannot tell: a later call not yet written, no transcript, a folder, no id", () => {
    const file = transcript();
    expect(replyElapsedMs({ transcript_path: file, tool_use_id: "toolu_C" }, now)).toBeUndefined();
    expect(replyElapsedMs({ transcript_path: join(dir, "missing.jsonl"), tool_use_id: "toolu_B" }, now)).toBeUndefined();
    expect(replyElapsedMs({ transcript_path: dir, tool_use_id: "toolu_B" }, now)).toBeUndefined();
    expect(replyElapsedMs({ transcript_path: file }, now)).toBeUndefined();
  });

  test("reads only the transcript's end: a call older than the scan is not found", () => {
    const file = transcript();
    writeFileSync(file, readFileSync(file, "utf8") + `${line({ type: "attachment", pad: "x".repeat(REPLY_SCAN_BYTES) })}\n`);
    expect(replyElapsedMs({ transcript_path: file, tool_use_id: "toolu_B" }, now)).toBeUndefined();
  });
});
