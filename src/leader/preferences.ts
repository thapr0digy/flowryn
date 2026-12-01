import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Db } from "../db/db.ts";
import { getMeta, setMeta } from "../db/db.ts";
import { appendEvent } from "../db/events.ts";
import { findOpenItem, openItem, resolveItems, type ItemKind } from "../attention/items.ts";
import { isValidIsoDate, localDate } from "../lifecycle/dates.ts";
import { PREFERENCES_MAX_CHARS } from "../bridges/skill.ts";

/**
 * Keeping the user's preferences.md pruned (docs/notes/2026-11-30-keep-the-leader-p5.md).
 * A list line that ends `(until YYYY-MM-DD)` is time-boxed: once that date is
 * before today (local date, the rule learnings expire by) it stays out of the
 * leader's system prompt. The file itself is the user's and is never rewritten;
 * instead the leader gets one item listing the lines that dropped, and one
 * while the file is over its budget. Plain date comparisons, no model.
 */

const UNTIL_LINE = /^\s*[-*+]\s.*\(until (\S+)\)\s*$/;
const EXPIRED_KIND: ItemKind = "preferences_expired";
const BUDGET_KIND: ItemKind = "preferences_over_budget";
const REPORTED_META = "preferences_expired_reported";

export interface LivePreferences {
  /** The file without its expired lines, trimmed at the end. */
  text: string;
  /** The expired lines, as written. */
  expired: string[];
}

/** Split preferences.md into what the system prompt keeps and the time-boxed lines whose date has passed. */
export function livePreferences(text: string, now: number): LivePreferences {
  const today = localDate(new Date(now));
  const kept: string[] = [];
  const expired: string[] = [];
  for (const line of text.split("\n")) {
    const until = UNTIL_LINE.exec(line)?.[1];
    if (until !== undefined && isValidIsoDate(until) && until < today) expired.push(line);
    else kept.push(line);
  }
  return { text: kept.join("\n").trimEnd(), expired };
}

/** The live preferences of a leader directory; null when there is no preferences.md. */
export function readLivePreferences(leaderDir: string, now: number): LivePreferences | null {
  const path = join(leaderDir, "preferences.md");
  return existsSync(path) ? livePreferences(readFileSync(path, "utf8"), now) : null;
}

function overBudgetLine(chars: number): string {
  return `preferences.md is ${chars.toLocaleString("en-US")} chars, over ${PREFERENCES_MAX_CHARS.toLocaleString("en-US")}: merge or drop lines`;
}

function expiredLine(lines: string[]): string {
  return `preferences.md lines past their (until) date no longer apply: stop following them and delete them from the file: ${lines.map((l) => l.trim()).join(" · ")}`;
}

function reported(db: Db): string[] {
  const raw = getMeta(db, REPORTED_META);
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((l): l is string => typeof l === "string") : [];
  } catch {
    return [];
  }
}

/** One open item while the live file is over budget; resolved once it is under. */
function checkBudget(db: Db, live: LivePreferences | null, now: number): void {
  const chars = live?.text.length ?? 0;
  const open = findOpenItem(db, BUDGET_KIND, null);
  if (chars > PREFERENCES_MAX_CHARS) {
    if (open) return;
    const event = appendEvent(db, { source: "hook", kind: "leader.preferences_over_budget", payload: { chars, max: PREFERENCES_MAX_CHARS }, ts: now });
    openItem(db, { kind: BUDGET_KIND, eventSeq: event.seq, line: overBudgetLine(chars), now });
  } else if (open) {
    appendEvent(db, { source: "hook", kind: "leader.preferences_within_budget", payload: { chars, max: PREFERENCES_MAX_CHARS }, ts: now });
    resolveItems(db, BUDGET_KIND, null, "preferences.within_budget", now);
  }
}

/**
 * Expired lines are reported once, when they first drop: a new item lists every
 * expired line still in the file. A partial delete narrows the open item to the
 * lines still there; once the leader deletes them all, the item resolves.
 */
function checkExpired(db: Db, live: LivePreferences | null, now: number): void {
  const expired = live?.expired ?? [];
  const before = reported(db);
  const fresh = expired.filter((l) => !before.includes(l));
  const gone = before.filter((l) => !expired.includes(l));
  if (fresh.length === 0 && gone.length === 0) return;
  setMeta(db, REPORTED_META, JSON.stringify(expired));
  if (fresh.length > 0) {
    resolveItems(db, EXPIRED_KIND, null, "preferences.expired", now);
    const event = appendEvent(db, { source: "hook", kind: "leader.preferences_expired", payload: { lines: fresh, still_in_file: expired.length }, ts: now });
    openItem(db, { kind: EXPIRED_KIND, eventSeq: event.seq, line: expiredLine(expired), now });
    return;
  }
  const event = appendEvent(db, { source: "hook", kind: "leader.preferences_pruned", payload: { removed: gone.length, still_in_file: expired.length }, ts: now });
  if (!findOpenItem(db, EXPIRED_KIND, null)) return;
  resolveItems(db, EXPIRED_KIND, null, "preferences.pruned", now);
  if (expired.length > 0) openItem(db, { kind: EXPIRED_KIND, eventSeq: event.seq, line: expiredLine(expired), now });
}

/** Raise or resolve the preferences items for a leader session's start. Inside a transaction. */
export function checkPreferences(db: Db, leaderDir: string, now: number): void {
  const live = readLivePreferences(leaderDir, now);
  checkBudget(db, live, now);
  checkExpired(db, live, now);
}
