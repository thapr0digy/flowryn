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
  const assistant = (ms: number, block: Record<string, unknown>) => line({ type: "assistant", timestamp: at(ms), message: { id: "msg_2", content: [block] } });
  /** The shape spike c18 saw: the reply's request line, its blocks, then the first call's start and result. */
  function transcript(opts: { request?: boolean } = {}): string {
    const file = join(dir, "session.jsonl");
    const lines = [
      line({ type: "api-request", querySource: "repl_main_thread", timestamp: at(-60_000) }),
      line({ type: "user", timestamp: at(-1_000), message: { content: [{ type: "tool_result", tool_use_id: "toolu_prev" }] } }),
      ...(opts.request === false ? [] : [line({ type: "api-request", querySource: "repl_main_thread", timestamp: at(0) })]),
      assistant(2_000, { type: "thinking" }),
      assistant(3_000, { type: "tool_use", id: "toolu_A", input: { command: "sleep 268; tail -1 x.log" } }),
      assistant(4_000, { type: "tool_use", id: "toolu_B", input: { command: "sleep 268; tail -1 y.log" } }),
      line({ type: "call-started", toolUseId: "toolu_A", timestamp: at(4_100) }),
      line({ type: "user", timestamp: at(272_000), message: { content: [{ type: "tool_result", tool_use_id: "toolu_A" }] } }),
    ];
    writeFileSync(file, lines.join("\n") + "\n");
    return file;
  }
  const now = T1 + 272_100;

  test("a later call in a reply: from the reply's request line", () => {
    expect(replyElapsedMs({ transcript_path: transcript(), tool_use_id: "toolu_B" }, now)).toBe(272_100);
  });

  test("print mode's request line counts the same", () => {
    const file = transcript();
    writeFileSync(file, readFileSync(file, "utf8").replaceAll("repl_main_thread", "sdk"));
    expect(replyElapsedMs({ transcript_path: file, tool_use_id: "toolu_B" }, now)).toBe(272_100);
  });

  test("no request line in the reply: its message's earliest line, never the reply before", () => {
    expect(replyElapsedMs({ transcript_path: transcript({ request: false }), tool_use_id: "toolu_B" }, now)).toBe(270_100);
  });

  test("cannot tell: the call not yet written, no transcript, a folder, no id", () => {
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
