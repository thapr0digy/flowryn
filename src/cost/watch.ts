import { openItem } from "../attention/items.ts";
import { firstWorkDay } from "../attention/work-hours.ts";
import type { FlowrynConfig } from "../config/config.ts";
import { awayConfig } from "../config/leader.ts";
import { upkeepConfig } from "../config/upkeep.ts";
import { tx, type Db } from "../db/db.ts";
import { appendEvent } from "../db/events.ts";
import { SEES_ALL } from "../leader/scope.ts";
import { localDate, localDayStart, localYesterday } from "../lifecycle/dates.ts";
import { taskLabel } from "../attention/validator-report.ts";
import { buildReport, readSessions, type CostReport, type Driver, type TaskCost } from "./report.ts";
import { costSources } from "./sources.ts";
import { TranscriptReader } from "./transcript.ts";

/**
 * The daemon's cost pass (docs/notes/2026-12-02-flowryn-cost-53.md), at most
 * hourly on the upkeep loop (src/upkeep/upkeep.ts). Two plain-code steps:
 *
 * - Once a day, yesterday's cost and its costliest tasks, recorded as one
 *   `cost.day` event; the morning briefing shows it (src/attention/briefing.ts).
 * - On the first work day of a week, the 7 days before it, recorded as one
 *   `cost.week` event; the first return brief after it shows it
 *   (docs/notes/2026-12-14-weekly-cost-receipt-mb.md).
 * - Each task with a run live now or ended since the last pass whose whole cost
 *   passes `[upkeep] task_cost_alert_usd` raises one `task_cost_high` item,
 *   once per task. Its transcripts are read incrementally: a long run's file is
 *   parsed from where the last pass stopped.
 */

export const COST_CHECK_MS = 60 * 60_000;
export const COST_DAY_KIND = "cost.day";
export const TASK_COST_KIND = "cost.task_over";
export const COST_WEEK_KIND = "cost.week";
/** Tasks a `cost.day` or `cost.week` event names, for a brief's top 3 after a scope's filter. */
const DAY_TOP = 10;
const WEEK_DAYS = 7;

export interface CostDay {
  date: string;
  usd: number;
  workers_usd: number;
  leader_usd: number;
  top: { task: string; title: string; usd: number }[];
}

/** The weekly receipt: numbers, dates, task ids and driver names only, never transcript text or titles. */
export interface CostWeek {
  /** The first work day it was recorded for (local YYYY-MM-DD). */
  date: string;
  since: number;
  until: number;
  /** Runs the window's sources named; 0 means no block in the brief. */
  runs: number;
  usd: number;
  workers_usd: number;
  leader_usd: number;
  /** Cache reads plus writes as a whole percent of the total. */
  cache_pct: number;
  /** How many gaps the report listed (unread transcripts, unpriced models). */
  gaps: number;
  top: { task: string; usd: number; driver: Driver | "-" }[];
  leader: { wakes: number; quiet_wakes: number; quiet_usd: number } | null;
}

export interface CostPassReport {
  day: CostDay | null;
  week: CostWeek | null;
  alerted: { task: string; usd: number; item: string }[];
}

export interface CostWatchDeps {
  db: Db;
  config(): FlowrynConfig;
  now(): number;
  log(message: string): void;
}


function lastCostEvent<T>(db: Db, kind: string): { value: T; ts: number } | null {
  const row = db.query("SELECT payload, ts FROM events WHERE kind = ?1 ORDER BY seq DESC LIMIT 1").get(kind) as { payload: string; ts: number } | null;
  return row ? { value: JSON.parse(row.payload) as T, ts: row.ts } : null;
}

/** The newest recorded day, or null when none is. */
export function lastCostDay(db: Db): CostDay | null {
  return lastCostEvent<CostDay>(db, COST_DAY_KIND)?.value ?? null;
}

/** The newest weekly receipt and when it was recorded, or null when none is. */
export function lastCostWeek(db: Db): { week: CostWeek; recorded_at: number } | null {
  const last = lastCostEvent<CostWeek>(db, COST_WEEK_KIND);
  return last ? { week: last.value, recorded_at: last.ts } : null;
}

/** A report as the weekly receipt stores it. */
function weekReceipt(date: string, since: number, until: number, runs: number, report: CostReport): CostWeek {
  const cache = report.by_kind.cache_read + report.by_kind.cache_write_5m + report.by_kind.cache_write_1h;
  return {
    date,
    since,
    until,
    runs,
    usd: report.usd,
    workers_usd: report.workers_usd,
    leader_usd: report.leader_usd,
    cache_pct: report.usd > 0 ? Math.round((100 * cache) / report.usd) : 0,
    gaps: report.gaps.length,
    top: report.tasks.map((t) => ({ task: t.task, usd: t.usd, driver: t.driver })),
    leader: report.leader ? { wakes: report.leader.wakes, quiet_wakes: report.leader.quiet_wakes, quiet_usd: report.leader.quiet_usd } : null,
  };
}

export class CostWatch {
  private readonly deps: CostWatchDeps;
  /** Kept between passes, so a live run's transcript is read from where the last pass stopped. */
  private readonly reader = new TranscriptReader();

  constructor(deps: CostWatchDeps) {
    this.deps = deps;
  }

  async pass(): Promise<CostPassReport> {
    return { day: await this.day(), week: await this.week(), alerted: await this.alerts() };
  }

  /** On the first work day of a week, record the 7 days before it once; null on any other day or once recorded. */
  private async week(): Promise<CostWeek | null> {
    const now = this.deps.now();
    const date = localDate(new Date(now));
    if (!firstWorkDay(awayConfig(this.deps.config()).work_hours, now)) return null;
    if (lastCostWeek(this.deps.db)?.week.date === date) return null;
    const until = localDayStart(now);
    const since = localDayStart(now, WEEK_DAYS);
    const sources = costSources(this.deps.db, this.deps.config(), { since, until, lens: SEES_ALL });
    const report = buildReport(sources, await readSessions(sources, new TranscriptReader()), DAY_TOP);
    // Recorded even with no runs, so the pass does not price the week again each hour; the brief skips it.
    const week = weekReceipt(date, since, until, sources.runs.length, report);
    tx(this.deps.db, () => appendEvent(this.deps.db, { source: "daemon", kind: COST_WEEK_KIND, payload: { ...week }, ts: this.deps.now() }));
    return week;
  }

  /** Record yesterday's cost once; null when it is already recorded. */
  private async day(): Promise<CostDay | null> {
    const now = this.deps.now();
    const until = localDayStart(now);
    const since = localDayStart(now, 1);
    const date = localYesterday(now);
    if (lastCostDay(this.deps.db)?.date === date) return null;
    const sources = costSources(this.deps.db, this.deps.config(), { since, until, lens: SEES_ALL });
    // A fresh reader: a day's transcripts are read once, not kept.
    const report = buildReport(sources, await readSessions(sources, new TranscriptReader()), DAY_TOP);
    const day: CostDay = { date, usd: report.usd, workers_usd: report.workers_usd, leader_usd: report.leader_usd, top: report.tasks.map((t) => ({ task: t.task, title: t.title, usd: t.usd })) };
    tx(this.deps.db, () => appendEvent(this.deps.db, { source: "daemon", kind: COST_DAY_KIND, payload: { ...day }, ts: this.deps.now() }));
    return day;
  }

  /** Tasks recently at work, not yet alerted on, with their first run's start. */
  private candidates(now: number): { tasks: string[]; since: number } {
    const rows = this.deps.db
      .query(
        `SELECT r.task_id AS task, (SELECT MIN(f.started_at) FROM runs f WHERE f.task_id = r.task_id) AS first
         FROM runs r WHERE (r.ended_at IS NULL OR r.ended_at >= ?1)
           AND NOT EXISTS (SELECT 1 FROM items i WHERE i.kind = 'task_cost_high' AND i.task_id = r.task_id)
         GROUP BY r.task_id`,
      )
      .all(now - 2 * COST_CHECK_MS) as { task: string; first: number }[];
    return { tasks: rows.map((r) => r.task), since: Math.min(now, ...rows.map((r) => r.first)) };
  }

  private async alerts(): Promise<CostPassReport["alerted"]> {
    const threshold = upkeepConfig(this.deps.config()).task_cost_alert_usd;
    if (threshold <= 0) return [];
    const now = this.deps.now();
    const { tasks, since } = this.candidates(now);
    const sources = costSources(this.deps.db, this.deps.config(), { since, until: now, tasks, lens: SEES_ALL });
    this.reader.retainSessions(sources.runs.flatMap((r) => r.sessions));
    if (tasks.length === 0) return [];
    const report = buildReport(sources, await readSessions(sources, this.reader), tasks.length);
    const alerted: CostPassReport["alerted"] = [];
    for (const t of report.tasks.filter((row) => row.usd >= threshold)) alerted.push({ task: t.task, usd: t.usd, item: this.raise(t, threshold) });
    if (alerted.length > 0) this.deps.log(`cost: ${alerted.map((a) => `${a.task} $${a.usd}`).join(", ")} over [upkeep] task_cost_alert_usd ($${threshold})`);
    return alerted;
  }

  private raise(t: TaskCost, threshold: number): string {
    const now = this.deps.now();
    return tx(this.deps.db, () => {
      const event = appendEvent(this.deps.db, { source: "daemon", kind: TASK_COST_KIND, taskId: t.task, payload: { usd: t.usd, threshold, driver: t.driver, driver_usd: t.driver_usd, stage: t.stage }, ts: now });
      const driver = t.driver === "-" ? "" : `; main driver: ${t.driver} ($${t.driver_usd.toFixed(2)})`;
      const line = `${taskLabel(t.title, t.task)} has cost $${t.usd.toFixed(2)} at API list prices, over [upkeep] task_cost_alert_usd $${threshold}${driver}. flowryn cost --project ${t.project}`;
      return openItem(this.deps.db, { kind: "task_cost_high", eventSeq: event.seq, taskId: t.task, line, now });
    });
  }
}
