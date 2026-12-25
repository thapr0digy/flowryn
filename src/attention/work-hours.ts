import { FlowrynError } from "../api/errors.ts";

/**
 * Work hours (docs/notes/2026-12-07-work-hours-the-mv.md): `[away] work_hours = "09:00-17:00"`
 * and `[away] work_days = "mon-fri"`, local time. Pure calendar maths: the parsed schedule and,
 * for a moment, whether it is inside work hours, the boundary it last crossed and the next one.
 * The daemon's pass that acts on it is scheduleAway (src/attention/away.ts).
 */

export interface WorkHours {
  /** Minutes after local midnight; start is before end (no overnight window). */
  start: number;
  end: number;
  /** Indexed like Date.getDay(): 0 is Sunday. */
  days: readonly boolean[];
  /** The two settings as written, normalised: "09:00-17:00 mon-fri". */
  label: string;
}

export interface WorkWindow {
  /** Inside work hours now. */
  working: boolean;
  /** The latest work start (working) or work end (not) at or before now. */
  since: number;
  /** The first boundary after now: the work end (working) or the next work start (not). */
  next: number;
}

/** Day names in week order, for ranges: `mon-fri` runs forward through this list. */
const WEEK = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;
/** WEEK's index to Date.getDay(). */
const GET_DAY: Record<(typeof WEEK)[number], number> = { mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6, sun: 0 };

const HOURS_FORM = '"HH:MM-HH:MM" with the start before the end, e.g. "09:00-17:00"';
const DAYS_FORM = 'day names and forward ranges, comma separated, e.g. "mon-fri" or "mon,wed-fri"';

/**
 * The schedule `[away] work_hours` and `work_days` set; null when both are unset (no schedule).
 * Either alone, or a value that is not its form, is a config error: never a silent off.
 */
export function parseWorkHours(hours: unknown, days: unknown): WorkHours | null {
  if (hours === undefined && days === undefined) return null;
  if (hours === undefined || days === undefined) throw new FlowrynError("config_invalid", "[away] work_hours and work_days go together: set both, or neither");
  if (typeof hours !== "string") throw new FlowrynError("config_invalid", `[away] work_hours must be ${HOURS_FORM}`);
  if (typeof days !== "string") throw new FlowrynError("config_invalid", `[away] work_days must be ${DAYS_FORM}`);
  const span = /^(\d{1,2}):(\d{2})-(\d{1,2}):(\d{2})$/.exec(hours.trim());
  const [start, end] = span ? [clockMinutes(span[1]!, span[2]!), clockMinutes(span[3]!, span[4]!)] : [null, null];
  if (start === null || end === null || start >= end) throw new FlowrynError("config_invalid", `[away] work_hours ${JSON.stringify(hours.slice(0, 40))} is not ${HOURS_FORM}`);
  const on = parseDays(days);
  return { start, end, days: on, label: `${clock(start)}-${clock(end)} ${days.trim().toLowerCase().replace(/\s+/g, "")}` };
}

function clockMinutes(h: string, m: string): number | null {
  const [hh, mm] = [Number(h), Number(m)];
  return hh > 23 || mm > 59 ? null : hh * 60 + mm;
}

function clock(minutes: number): string {
  return `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
}

function parseDays(text: string): boolean[] {
  const on = Array.from({ length: 7 }, () => false);
  const refuse = () => new FlowrynError("config_invalid", `[away] work_days ${JSON.stringify(text.slice(0, 40))} is not ${DAYS_FORM}`);
  for (const part of text.toLowerCase().split(",")) {
    const ends = part.split("-").map((d) => WEEK.indexOf(d.trim() as (typeof WEEK)[number]));
    const [from, to] = [ends[0]!, ends.at(-1)!];
    if (ends.length > 2 || from < 0 || to < from) throw refuse();
    for (let i = from; i <= to; i++) on[GET_DAY[WEEK[i]!]] = true;
  }
  return on;
}

/** Local midnight `offset` days from `now`'s day, plus `minutes`; local, so a daylight-saving day keeps its clock times. */
function localAt(now: number, offset: number, minutes: number): number {
  const d = new Date(now);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + offset, Math.floor(minutes / 60), minutes % 60).getTime();
}

/**
 * Is `now`'s local day the first work day of its week: a work day after a day off.
 * Monday with no schedule, or when every day is a work day (no day off to follow).
 */
export function firstWorkDay(work: WorkHours | null, now: number): boolean {
  const today = new Date(localAt(now, 0, 0)).getDay();
  if (!work || work.days.every(Boolean)) return today === 1;
  return work.days[today]! && !work.days[new Date(localAt(now, -1, 0)).getDay()]!;
}

/** The first work start after `now`. */
export function nextWorkStart(work: WorkHours, now: number): number {
  const window = workWindow(work, now);
  return window.working ? workWindow(work, window.next).next : window.next;
}

/** Where `now` falls in the schedule. A week either side always holds a boundary: some day is a work day. */
export function workWindow(work: WorkHours, now: number): WorkWindow {
  let since: { ts: number; working: boolean } | null = null;
  let next: number | null = null;
  for (let offset = -8; offset <= 8 && next === null; offset++) {
    if (!work.days[new Date(localAt(now, offset, 0)).getDay()]) continue;
    for (const [minutes, working] of [[work.start, true], [work.end, false]] as const) {
      const ts = localAt(now, offset, minutes);
      if (ts <= now) since = { ts, working };
      else next ??= ts;
    }
  }
  if (since === null || next === null) throw new Error("work hours: no boundary within a week (no work day)");
  return { working: since.working, since: since.ts, next };
}
