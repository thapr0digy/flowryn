import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { awayFlagOn, IDLE_AWAY_MS, judgeAtMac, parseIdleMs, parseLocked, readAwayFlag, type MacSignals } from "../../src/attention/at-mac.ts";
import { AUTO_AWAY_BY, CHAT_AWAY_BY, startAway } from "../../src/attention/away.ts";
import { migrate, openDb, tx, type Db } from "../../src/db/db.ts";

/**
 * Are you at the Mac (src/attention/at-mac.ts, docs/notes/2026-11-30-open-review-pages-q5.md): the
 * verdict, the away flag and the ioreg parsers. The parsers read excerpts of real ioreg output from
 * this Mac (macOS 27.2); no test runs ioreg (the preload refuses it).
 */

const signals = (s: Partial<MacSignals>): MacSignals => ({ idleMs: 0, locked: false, problem: null, ...s });

describe("the verdict", () => {
  test("the away flag means away whatever the keyboard says", () => {
    expect(judgeAtMac({ awayFlag: true, signals: signals({}) })).toEqual({ here: false, why: "away: flowryn away is on" });
  });

  test("a locked screen is away, however recent the input", () => {
    expect(judgeAtMac({ awayFlag: false, signals: signals({ locked: true }) })).toEqual({ here: false, why: "screen locked" });
  });

  test("idle threshold is ten minutes: just under is here, at it is away, in whole minutes", () => {
    expect(IDLE_AWAY_MS).toBe(600_000);
    expect(judgeAtMac({ awayFlag: false, signals: signals({ idleMs: IDLE_AWAY_MS - 1 }) })).toEqual({ here: true, unknown: null });
    expect(judgeAtMac({ awayFlag: false, signals: signals({ idleMs: IDLE_AWAY_MS }) })).toEqual({ here: false, why: "away: idle 10m" });
    expect(judgeAtMac({ awayFlag: false, signals: signals({ idleMs: 42 * 60_000 + 59_000 }) })).toEqual({ here: false, why: "away: idle 42m" });
  });

  test("one signal unreadable still judges by the other; neither readable counts as here, saying why", () => {
    expect(judgeAtMac({ awayFlag: false, signals: signals({ idleMs: null, locked: true, problem: "idle time unreadable" }) })).toEqual({ here: false, why: "screen locked" });
    expect(judgeAtMac({ awayFlag: false, signals: signals({ idleMs: 3_600_000, locked: null, problem: "lock state unreadable" }) })).toEqual({ here: false, why: "away: idle 60m" });
    expect(judgeAtMac({ awayFlag: false, signals: signals({ idleMs: 5_000, locked: null, problem: "lock state unreadable" }) })).toEqual({ here: true, unknown: null });
    expect(judgeAtMac({ awayFlag: false, signals: { idleMs: null, locked: null, problem: "ioreg missing" } })).toEqual({ here: true, unknown: "ioreg missing" });
  });
});

describe("the away flag", () => {
  let dir: string;
  let db: Db;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "fl-at-mac-"));
    db = openDb(join(dir, "flowryn.db"));
    migrate(db);
  });

  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test("yours, your chat answer's and the leader's away count; automatic away and an expired one do not", () => {
    const now = Date.now();
    expect(awayFlagOn(db, now)).toBe(false);
    for (const by of ["human", CHAT_AWAY_BY, "leader"]) {
      tx(db, () => startAway(db, { until: now + 60_000, words: null, by, now }));
      expect(awayFlagOn(db, now)).toBe(true);
    }
    expect(awayFlagOn(db, now + 60_000)).toBe(false);
    tx(db, () => startAway(db, { until: now + 60_000, words: null, by: AUTO_AWAY_BY, now }));
    expect(awayFlagOn(db, now)).toBe(false);
  });

  test("a hook reads the same flag from the database file, read-only; an unreadable file is null (fail open)", () => {
    const now = Date.now();
    const path = join(dir, "flowryn.db");
    expect(readAwayFlag(path, now)).toBe(false);
    tx(db, () => startAway(db, { until: now + 60_000, words: null, by: "human", now }));
    expect(readAwayFlag(path, now)).toBe(true);
    tx(db, () => startAway(db, { until: now + 60_000, words: null, by: AUTO_AWAY_BY, now }));
    expect(readAwayFlag(path, now)).toBe(false);
    expect(readAwayFlag(join(dir, "missing.db"), now)).toBeNull();
  });
});

describe("the ioreg parsers", () => {
  const HID = `+-o IOHIDSystem  <class IOHIDSystem, id 0x100000832, registered, matched, active, busy 0 (31 ms), retain 12>
    {
      "IOClass" = "IOHIDSystem"
      "HIDIdleTime" = 2300821070500
      "IOProviderClass" = "IOResources"
    }`;
  const ROOT_UNLOCKED = `+-o Root  <class IORegistryEntry, id 0x100000100, retain 32>
    {
      "IOConsoleLocked" = No
      "IOConsoleUsers" = ({"kCGSSessionOnConsoleKey"=Yes,"kCGSSessionIDKey"=257,"kCGSSessionUserIDKey"=501})
    }`;

  test("HIDIdleTime is nanoseconds; absent is null", () => {
    expect(parseIdleMs(HID)).toBe(2_300_821);
    expect(parseIdleMs("+-o IOHIDSystem\n{}")).toBeNull();
  });

  test("the lock: IOConsoleLocked, or a console session's CGSSessionScreenIsLocked; neither key is null", () => {
    expect(parseLocked(ROOT_UNLOCKED)).toBe(false);
    expect(parseLocked(ROOT_UNLOCKED.replace('"IOConsoleLocked" = No', '"IOConsoleLocked" = Yes'))).toBe(true);
    expect(parseLocked(ROOT_UNLOCKED.replace('"kCGSSessionIDKey"=257', '"kCGSSessionIDKey"=257,"CGSSessionScreenIsLocked"=Yes'))).toBe(true);
    expect(parseLocked("+-o Root\n{}")).toBeNull();
  });
});
