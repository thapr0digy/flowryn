import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { cacheRoot, defaultGoCache, goCacheDir, GO_CACHE_TRIM_AGE_MS, trimDir, trimGoCache, trimSummary } from "../../src/sched/go-cache.ts";

// The Go build cache trim (docs/notes/2026-12-10-a-low-mac-tb.md). Every tree here is a temp dir standing in
// for GOCACHE; `go` is a stand-in script that prints it. Nothing reads or deletes this machine's real cache.

const NOW = Date.now();
const DAY = GO_CACHE_TRIM_AGE_MS;
let dir: string;
let cache: string;
let outside: string;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "fw-go-cache-")));
  cache = join(dir, "home", "go-build");
  outside = join(dir, "outside");
  mkdirSync(cache, { recursive: true });
  mkdirSync(outside);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** A file of `bytes` at `path`, last modified `ageMs` before NOW. */
function file(path: string, ageMs: number, bytes = 4096): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "x".repeat(bytes));
  const at = new Date(NOW - ageMs);
  utimesSync(path, at, at);
  return path;
}

function goPrinting(text: string, code = 0): string {
  const path = join(dir, "go");
  writeFileSync(path, `#!/bin/sh\nprintf '%s\\n' '${text}'\nexit ${code}\n`);
  chmodSync(path, 0o755);
  return path;
}

const walk = (root: string, overrides: Partial<Parameters<typeof trimDir>[1]> = {}) =>
  trimDir(root, { olderThan: NOW - DAY, deadline: NOW + 60_000, signal: new AbortController().signal, now: () => NOW, ...overrides });

describe("the walk", () => {
  test("files unused for over a day are deleted and counted; fresh files and every directory stay", async () => {
    const old = [file(join(cache, "ab", "old-a"), DAY + 60_000), file(join(cache, "cd", "old-d"), 3 * DAY)];
    const fresh = file(join(cache, "ab", "fresh-a"), DAY - 60_000);
    const freed = await walk(cache);
    expect(freed).toMatchObject({ files: 2, errors: 0, cut_off: false });
    expect(freed.bytes_freed).toBeGreaterThanOrEqual(2 * 4096);
    expect(old.map(existsSync)).toEqual([false, false]);
    expect(existsSync(fresh)).toBe(true);
    expect([join(cache, "ab"), join(cache, "cd")].map(existsSync)).toEqual([true, true]);
  });

  test("a symlink inside the cache is never followed nor deleted: the old files it points at stay", async () => {
    const target = file(join(outside, "keep"), 10 * DAY);
    const nested = file(join(outside, "sub", "keep-too"), 10 * DAY);
    symlinkSync(outside, join(cache, "to-dir"));
    symlinkSync(target, join(cache, "to-file"));
    const freed = await walk(cache);
    expect(freed.files).toBe(0);
    expect([target, nested, join(cache, "to-dir"), join(cache, "to-file")].map(existsSync)).toEqual([true, true, true, true]);
  });

  test("past its deadline the walk stops, cut off, with what it freed so far", async () => {
    const files = [file(join(cache, "a"), 2 * DAY), file(join(cache, "b"), 2 * DAY), file(join(cache, "c"), 2 * DAY)];
    let clock = NOW;
    // The first entry is checked at the deadline itself, the second one past it.
    const freed = await walk(cache, { deadline: NOW, now: () => clock++ });
    expect(freed).toMatchObject({ files: 1, cut_off: true });
    expect(files.filter(existsSync)).toHaveLength(2);
  });

  test("an aborted signal (a daemon stop) cuts the walk off before it deletes anything", async () => {
    const old = file(join(cache, "a"), 2 * DAY);
    const abort = new AbortController();
    abort.abort();
    expect(await walk(cache, { signal: abort.signal })).toMatchObject({ files: 0, cut_off: true });
    expect(existsSync(old)).toBe(true);
  });
});

describe("the cache root", () => {
  test("the home directory, an ancestor of it and / are refused", async () => {
    const home = join(dir, "home");
    for (const root of [home, dir, "/"]) expect(await cacheRoot(root, home)).toEqual({ skipped: expect.stringContaining("refused") });
  });

  test("a cache reached through a symlink to home is refused by its real path", async () => {
    const home = join(dir, "home");
    symlinkSync(home, join(dir, "sneaky"));
    expect(await cacheRoot(join(dir, "sneaky"), home)).toEqual({ skipped: expect.stringContaining("refused") });
  });

  test("a missing or relative cache is a skip; a real one resolves to its real path", async () => {
    const home = join(dir, "home");
    expect(await cacheRoot(join(dir, "nope"), home)).toEqual({ skipped: `no Go build cache at ${join(dir, "nope")}` });
    expect(await cacheRoot("go-build", home)).toEqual({ skipped: expect.stringContaining("not an absolute path") });
    expect(await cacheRoot(cache, home)).toEqual({ root: cache });
  });
});

describe("finding the cache", () => {
  test("no go on PATH is a no-op skip", async () => {
    expect(await goCacheDir(null, dir)).toEqual({ skipped: "no go on PATH" });
    expect(await trimGoCache({ now: () => NOW, signal: new AbortController().signal, go: null, home: dir })).toMatchObject({ skipped: "no go on PATH", files: 0 });
  });

  test("go env GOCACHE's answer is used; off and a relative path are skips", async () => {
    expect(await goCacheDir(goPrinting(cache), dir)).toEqual({ dir: cache, note: null });
    expect(await goCacheDir(goPrinting("off"), dir)).toEqual({ skipped: "GOCACHE is off" });
    expect(await goCacheDir(goPrinting("rel/cache"), dir)).toEqual({ skipped: expect.stringContaining("not an absolute path") });
  });

  test("a go env that fails falls back to Go's default, with a note", async () => {
    const found = await goCacheDir(goPrinting("", 1), "/Users/me");
    expect(found).toEqual({ dir: defaultGoCache("/Users/me"), note: expect.stringContaining("used Go's default") });
    expect(defaultGoCache("/Users/me", "darwin")).toBe("/Users/me/Library/Caches/go-build");
    expect(defaultGoCache("/home/me", "linux", undefined)).toBe("/home/me/.cache/go-build");
    expect(defaultGoCache("/home/me", "linux", "/x/cache")).toBe("/x/cache/go-build");
  });
});

describe("one trim, end to end", () => {
  test("go points at the temp cache: old files go, fresh and outside files stay, and the summary names the GB freed", async () => {
    const old = file(join(cache, "00", "old"), 2 * DAY, 8192);
    const fresh = file(join(cache, "00", "fresh"), 60_000);
    const away = file(join(outside, "old"), 2 * DAY);
    symlinkSync(outside, join(cache, "01"));
    const trim = await trimGoCache({ now: () => NOW, signal: new AbortController().signal, go: goPrinting(cache), home: join(dir, "home") });
    expect(trim).toMatchObject({ dir: cache, files: 1, cut_off: false, skipped: null, failure: null, note: null });
    expect([old, fresh, away].map(existsSync)).toEqual([false, true, true]);
    expect(trimSummary(trim)).toBe(`freed ${(trim.bytes_freed / 1024 ** 3).toFixed(1)} GB (1 files unused for a day)`);
  });

  test("a cache that does not exist is a skip, and a go cache set to home is refused: nothing is deleted", async () => {
    const home = join(dir, "home");
    const kept = file(join(home, "old"), 10 * DAY);
    const signal = new AbortController().signal;
    expect(await trimGoCache({ now: () => NOW, signal, go: goPrinting(join(dir, "missing")), home })).toMatchObject({ skipped: expect.stringContaining("no Go build cache") });
    expect(await trimGoCache({ now: () => NOW, signal, go: goPrinting(home), home })).toMatchObject({ skipped: expect.stringContaining("refused") });
    expect(existsSync(kept)).toBe(true);
  });

  test("the summary says when it skipped, failed or was cut off", () => {
    const base = { dir: cache, bytes_freed: 3 * 1024 ** 3, files: 7, errors: 2, cut_off: true, skipped: null, failure: null, note: null };
    expect(trimSummary(base)).toBe("cut off early, freed 3.0 GB (7 files unused for a day); 2 entries left alone (vanished or unreadable)");
    expect(trimSummary({ ...base, skipped: "no go on PATH" })).toBe("skipped: no go on PATH");
    expect(trimSummary({ ...base, failure: "boom" })).toBe("failed: boom");
  });
});
