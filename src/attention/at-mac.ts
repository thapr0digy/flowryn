import { existsSync, readFileSync } from "node:fs";
import { openDb, type Db } from "../db/db.ts";
import { runBounded } from "../runtime/bounded.ts";
import { AUTO_AWAY_BY, getAway } from "./away.ts";

/**
 * Are you at this Mac? (docs/notes/2026-11-30-open-review-pages-q5.md). Review pages open in the
 * browser only when you are: a tab opened on an empty desk is a tab you never see. Plain code over
 * two machine signals and the away flag, never a model:
 *
 * - `flowryn away` (yours, or the leader's on your words) means away whatever the keyboard says;
 *   automatic away does not count, since it only says you have not typed to the leader.
 * - The screen is locked: `IOConsoleLocked = Yes` on the IORegistry root (or a console session's
 *   `CGSSessionScreenIsLocked`).
 * - No keyboard or mouse input for IDLE_AWAY_MS: IOHIDSystem's `HIDIdleTime` (nanoseconds).
 *
 * Both are IORegistry reads (`/usr/sbin/ioreg`), which answer from the daemon's launchd context
 * with no desktop session of its own. A signal that cannot be read is not evidence of absence:
 * with neither readable you count as here, as before this check, and the caller logs why.
 */

/** Ten minutes without input: a short pause to read or think is not leaving; a meeting or the evening is. */
export const IDLE_AWAY_MS = 10 * 60_000;
const IOREG = "/usr/sbin/ioreg";
const IOREG_TIMEOUT_MS = 5_000;

export interface MacSignals {
  /** Time since the last keyboard or mouse input; null when unreadable. */
  idleMs: number | null;
  /** The screen is locked; null when unreadable. */
  locked: boolean | null;
  /** Why a signal could not be read, if one could not. */
  problem: string | null;
}

export type AtMac = { here: true; unknown: string | null } | { here: false; why: string };

/** Pure: the verdict from the away flag and the machine's signals. */
export function judgeAtMac(input: { awayFlag: boolean; signals: MacSignals }): AtMac {
  const { idleMs, locked, problem } = input.signals;
  if (input.awayFlag) return { here: false, why: "away: flowryn away is on" };
  if (locked === true) return { here: false, why: "screen locked" };
  if (idleMs !== null && idleMs >= IDLE_AWAY_MS) return { here: false, why: `away: idle ${Math.floor(idleMs / 60_000)}m` };
  return { here: true, unknown: idleMs === null && locked === null ? (problem ?? "no presence signal") : null };
}

/** An away you (or the leader, on your words) set is on; automatic away is not. */
export function awayFlagOn(db: Db, now: number): boolean {
  const away = getAway(db, now);
  return away !== null && away.by !== AUTO_AWAY_BY;
}

/**
 * awayFlagOn read from flowryn.db opened read-only, for a hook process (the review-page-away
 * rule, src/policy/toolkit.ts): one meta row, no ioreg. Null when the database cannot be read.
 */
export function readAwayFlag(dbPath: string, now: number): boolean | null {
  let db: Db | null = null;
  try {
    db = openDb(dbPath, { readonly: true });
    return awayFlagOn(db, now);
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

/** Pure: `HIDIdleTime` from `ioreg -c IOHIDSystem` output, in ms; null when absent. */
export function parseIdleMs(text: string): number | null {
  const match = /"HIDIdleTime" = (\d+)/.exec(text);
  return match ? Math.floor(Number(match[1]) / 1_000_000) : null;
}

/** Pure: the lock state from `ioreg -n Root -d1` output; null when neither key is there. */
export function parseLocked(text: string): boolean | null {
  if (/"CGSSessionScreenIsLocked"\s*=\s*Yes/.test(text)) return true;
  const consoleLock = /"IOConsoleLocked" = (Yes|No)/.exec(text);
  return consoleLock ? consoleLock[1] === "Yes" : null;
}

/** Read both signals from the IORegistry, each through runBounded. */
export async function readMacSignals(): Promise<MacSignals> {
  const [hid, root] = await Promise.all([
    runBounded([IOREG, "-c", "IOHIDSystem", "-d", "4", "-r", "-k", "HIDIdleTime"], { label: "ioreg idle", timeoutMs: IOREG_TIMEOUT_MS, stderr: "ignore" }),
    runBounded([IOREG, "-n", "Root", "-d", "1"], { label: "ioreg lock", timeoutMs: IOREG_TIMEOUT_MS, stderr: "ignore" }),
  ]);
  const idleMs = hid.code === 0 ? parseIdleMs(hid.stdout) : null;
  const locked = root.code === 0 ? parseLocked(root.stdout) : null;
  const problems = [idleMs === null ? `idle time unreadable (ioreg exited ${hid.code})` : null, locked === null ? `lock state unreadable (ioreg exited ${root.code})` : null].filter((p) => p !== null);
  return { idleMs, locked, problem: problems.length > 0 ? problems.join("; ") : null };
}

/**
 * FLOWRYN_OPENER=record:<path>: the machine's signals come from `<path>.at-mac`, never ioreg.
 * Absent: here. `locked`: the screen is locked. `idle <minutes>`: no input for that long.
 */
export function recordedMacSignals(path: string): MacSignals {
  const file = `${path}.at-mac`;
  const text = existsSync(file) ? readFileSync(file, "utf8").trim() : "";
  if (text === "locked") return { idleMs: 0, locked: true, problem: null };
  const idle = /^idle (\d+)$/.exec(text);
  return { idleMs: idle ? Number(idle[1]) * 60_000 : 0, locked: false, problem: null };
}
