/**
 * The hook's read of a post's body files for the em-dash rule (readPostedFiles, src/cli/commands/hook.ts):
 * a regular file is read; anything it must not read or cannot is left out (unchecked, as before the rule),
 * and nothing it is handed can block the hook.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readPostedFiles } from "../../src/cli/commands/hook.ts";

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
