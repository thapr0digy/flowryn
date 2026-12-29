import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HiddenLine, SIGNAL_CLI_VERBS } from "../../src/cli/commands/signal.ts";
import { clearKey, fingerprintOf, keyDaysLeft, readKey, signalKeyPath, writeKey } from "../../src/signal/key.ts";
import { testSignalKey } from "../helpers/fake-signal.ts";

/** The Signal key file (docs/notes/2026-12-29-signal-s-fixable-yy.md, Security). */

const KEY = testSignalKey();

let stateDir: string;
beforeEach(() => {
  stateDir = mkdtempSync(join(tmpdir(), "fw-signal-key-"));
});
afterEach(() => rmSync(stateDir, { recursive: true, force: true }));

function refusal(dir = stateDir, uid?: number): string {
  const read = uid === undefined ? readKey(dir) : readKey(dir, uid);
  if (!("refused" in read)) throw new Error("the key was read");
  expect(`${read.refused} ${read.fix}`).not.toContain(KEY.slice(7));
  return read.refused;
}

describe("the key file", () => {
  test("writeKey makes the folder 0700 and the file 0600; readKey reads it back with its facts", () => {
    const facts = writeKey(stateDir, `  ${KEY}\n`);
    expect(statSync(join(stateDir, "secrets")).mode & 0o777).toBe(0o700);
    expect(statSync(signalKeyPath(stateDir)).mode & 0o777).toBe(0o600);
    expect(readFileSync(signalKeyPath(stateDir), "utf8")).toBe(`${KEY}\n`);
    const read = readKey(stateDir);
    expect(read).toMatchObject({ key: KEY, facts: { last4: KEY.slice(-4), fingerprint: fingerprintOf(KEY) } });
    expect(facts.fingerprint).toBe(fingerprintOf(KEY));
    expect(fingerprintOf(KEY)).toMatch(/^[0-9a-f]{8}$/);
  });

  test("a value that is not a key is refused, and the error does not hold it", () => {
    expect(() => writeKey(stateDir, "sigsvc_short")).toThrow("not a Signal service-account key");
    expect(() => writeKey(stateDir, `${KEY}x`)).toThrow("not a Signal service-account key");
    try {
      writeKey(stateDir, `${KEY}!`);
    } catch (error) {
      expect((error as Error).message).not.toContain(KEY.slice(7));
    }
  });

  test("no file, mode 0644, a symlink, a bad shape and another owner are each refused, never with the key's text", () => {
    expect(refusal()).toBe("no key is set");
    writeKey(stateDir, KEY);
    const path = signalKeyPath(stateDir);
    chmodSync(path, 0o644);
    expect(refusal()).toBe("the key file's mode is 0644, not 0600");
    const fix = readKey(stateDir);
    expect("fix" in fix && fix.fix).toBe(`chmod 600 ${path}`);
    chmodSync(path, 0o600);
    expect(refusal(stateDir, (process.getuid?.() ?? 0) + 1)).toBe("the key file is owned by another user");

    const elsewhere = join(stateDir, "real-key");
    writeFileSync(elsewhere, `${KEY}\n`, { mode: 0o600 });
    rmSync(path);
    symlinkSync(elsewhere, path);
    expect(refusal()).toBe("the key file is a symlink");

    rmSync(path);
    writeFileSync(path, `${KEY} trailing words\n`, { mode: 0o600 });
    expect(refusal()).toBe("the key file does not hold a Signal service-account key");
    writeFileSync(path, `${KEY}\n`.repeat(4), { mode: 0o600 });
    expect(refusal()).toBe("the key file does not hold a Signal service-account key");
  });

  test("a folder in place of the file is refused", () => {
    mkdirSync(signalKeyPath(stateDir), { recursive: true });
    expect(refusal()).toBe("the key file is not a regular file");
  });

  test("clearKey removes the file and says whether there was one", () => {
    expect(clearKey(stateDir)).toBe(false);
    writeKey(stateDir, KEY);
    expect(clearKey(stateDir)).toBe(true);
    expect(refusal()).toBe("no key is set");
  });

  test("days left count down from the assumed 90", () => {
    const day = 86_400_000;
    expect(keyDaysLeft(0, 10 * day)).toBe(80);
    expect(keyDaysLeft(0, 95 * day)).toBe(-5);
  });
});

describe("key set reads with echo off: the typed line", () => {
  test("Enter ends it; a paste arrives in chunks", () => {
    const line = new HiddenLine();
    expect(line.feed(KEY.slice(0, 20))).toBeUndefined();
    expect(line.feed(`${KEY.slice(20)}\r`)).toBe(KEY);
  });

  test("Backspace and Ctrl-U edit it; Ctrl-C and Ctrl-D cancel it; a bracketed paste's markers are dropped", () => {
    const edited = new HiddenLine();
    expect(edited.feed("abx\u007fc\r")).toBe("abc");
    const cleared = new HiddenLine();
    expect(cleared.feed("junk\u0015ok\n")).toBe("ok");
    expect(new HiddenLine().feed("abc\u0003")).toBeNull();
    expect(new HiddenLine().feed("\u0004")).toBeNull();
    expect(new HiddenLine().feed(`\u001b[200~${KEY}\u001b[201~\r`)).toBe(KEY);
  });
});

test.each(["signal key set", "signal key clear"])("%s is refused unless stdin and stdout are both a terminal", async (name) => {
  const verb = SIGNAL_CLI_VERBS.find((v) => v.name === name)!;
  writeFileSync(join(stateDir, "config.toml"), `state_dir = ${JSON.stringify(stateDir)}\n`);
  writeKey(stateDir, KEY);
  for (const [stdinIsTty, stdoutIsTty] of [[true, false], [false, true], [false, false]] as const) {
    let out = "";
    await verb.local!({}, { stdout: (text) => (out += text), stderr: () => {}, json: true, env: { FLOWRYN_HOME: stateDir }, stdinIsTty, stdoutIsTty });
    expect(JSON.parse(out)).toMatchObject({ ok: false, error: { code: "human_only" } });
    expect(readFileSync(signalKeyPath(stateDir), "utf8")).toBe(`${KEY}\n`);
  }
});
