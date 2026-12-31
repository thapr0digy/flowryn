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
import { capLifted, capMark, TASK_CAPPED_KIND, TASK_UNCAPPED_KIND } from "./cap.ts";
import { buildReport, readSessions, type CostReport, type Driver, type TaskCost } from "./report.ts";
import { costSources, runCount } from "./sources.ts";
import { TranscriptReader } from "./transcript.ts";

/**
 * The daemon's cost pass (docs/notes/2026-12-02-flowryn-cost-53.md), on every
 * upkeep pass (src/upkeep/upkeep.ts). Plain-code steps:
 *
 * - Once a day, yesterday's cost and its costliest tasks, recorded as one
 *   `cost.day` event; the morning briefing shows it (src/attention/briefing.ts).
 * - On the first work day of a week, the 7 days before it, recorded as one
 *   `cost.week` event; the first return brief of that week shows it
 *   (docs/notes/2026-12-14-weekly-cost-receipt-mb.md).
 * - Each task with a run live now or ended since the last pass whose whole cost
 *   passes `[upkeep] task_cost_alert_usd` raises one `task_cost_high` item,
 *   once per task. Its transcripts are read incrementally: a long run's file is
 *   parsed from where the last pass stopped.
 * - The same totals keep the cost cap's marks (src/cost/cap.ts): a task whose
 *   cost reaches `[upkeep] task_cost_cap_usd` gets one `cost.task_capped`; a
 *   capped task the cap changed under is measured again, and one now under it
 *   (or cap 0) gets `cost.task_uncapped`. A lifted task is never marked again.
 */

/** A run that ended within two of these still has its task's cost checked. */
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
  /** Runs on any harness at work in the window; 0 means no block in the brief. */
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
  /** Tasks newly marked at or over the cost cap, and tasks a changed cap left under it. */
  capped: { task: string; usd: number }[];
  uncapped: string[];
}

export interface CostWatchDeps {
  db: Db;
  config(): FlowrynConfig;
  now(): number;
  log(message: string): void;
}


function lastCostEvent<T>(db: Db, kind: string): T | null {
  const row = db.query("SELECT payload FROM events WHERE kind = ?1 ORDER BY seq DESC LIMIT 1").get(kind) as { payload: string } | null;
  return row ? (JSON.parse(row.payload) as T) : null;
}

/** The newest recorded day, or null when none is. */
export function lastCostDay(db: Db): CostDay | null {
  return lastCostEvent<CostDay>(db, COST_DAY_KIND);
}

/** The newest weekly receipt, or null when none is. */
export function lastCostWeek(db: Db): CostWeek | null {
  return lastCostEvent<CostWeek>(db, COST_WEEK_KIND);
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
    return { day: await this.day(), week: await this.week(), ...(await this.taskCosts()) };
  }

  /** On the first work day of a week, record the 7 days before it once; null on any other day or once recorded. */
  private async week(): Promise<CostWeek | null> {
    const now = this.deps.now();
    const date = localDate(new Date(now));
    if (!firstWorkDay(awayConfig(this.deps.config()).work_hours, now)) return null;
    if (lastCostWeek(this.deps.db)?.date === date) return null;
    const until = localDayStart(now);
    const since = localDayStart(now, WEEK_DAYS);
    const query = { since, until, lens: SEES_ALL };
    const sources = costSources(this.deps.db, this.deps.config(), query);
    const report = buildReport(sources, await readSessions(sources, new TranscriptReader()), DAY_TOP);
    // Recorded even with no runs, so the pass does not price the week again on every pass; the brief skips it.
    const week = weekReceipt(date, since, until, runCount(this.deps.db, query), report);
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

  /** Tasks with a run live now or ended in the last two hours. */
  private recentTasks(now: number): string[] {
    const rows = this.deps.db.query("SELECT DISTINCT task_id AS task FROM runs WHERE ended_at IS NULL OR ended_at >= ?1").all(now - 2 * COST_CHECK_MS) as { task: string }[];
    return rows.map((r) => r.task);
  }

  /** Tasks whose newest cap mark says capped: a changed cap may move them, live or not. */
  private markedTasks(): string[] {
    const rows = this.deps.db
      .query(
        `SELECT task_id AS task FROM events e WHERE kind = '${TASK_CAPPED_KIND}' AND seq = (
           SELECT MAX(seq) FROM events m WHERE m.task_id = e.task_id AND m.kind IN ('${TASK_CAPPED_KIND}', '${TASK_UNCAPPED_KIND}'))`,
      )
      .all() as { task: string }[];
    return rows.map((r) => r.task);
  }

  private alerted(task: string): boolean {
    return this.deps.db.query("SELECT 1 FROM items WHERE kind = 'task_cost_high' AND task_id = ?1 LIMIT 1").get(task) !== null;
  }

  /** The earliest start of any run of these tasks, so the report covers each task's whole cost; `now` for none. */
  private firstStart(tasks: readonly string[], now: number): number {
    if (tasks.length === 0) return now;
    const row = this.deps.db.query(`SELECT MIN(started_at) AS first FROM runs WHERE task_id IN (${tasks.map(() => "?").join(",")})`).get(...tasks) as { first: number | null };
    return Math.min(now, row.first ?? now);
  }

  /** The task-cost step: alerts over `task_cost_alert_usd` and the cap's marks for `task_cost_cap_usd`, from one report. */
  private async taskCosts(): Promise<Pick<CostPassReport, "alerted" | "capped" | "uncapped">> {
    const { task_cost_alert_usd: threshold, task_cost_cap_usd: cap } = upkeepConfig(this.deps.config());
    const now = this.deps.now();
    const recent = this.recentTasks(now);
    const marked = this.markedTasks();
    const uncapped: string[] = [];
    // Cap off: every capped task is let go; nothing needs measuring for that.
    if (cap <= 0) for (const task of marked) uncapped.push(this.uncap(task, 0));
    const alertTasks = threshold > 0 ? recent.filter((t) => !this.alerted(t)) : [];
    // A task marked under this cap is measured again only while it may still spend; a changed cap measures every marked one.
    const capTasks = cap > 0 ? [...new Set([...recent, ...marked.filter((t) => capMark(this.deps.db, t)?.cap !== cap)])].filter((t) => !capLifted(this.deps.db, t)) : [];
    const tasks = [...new Set([...alertTasks, ...capTasks])];
    const sources = costSources(this.deps.db, this.deps.config(), { since: this.firstStart(tasks, now), until: now, tasks, lens: SEES_ALL });
    this.reader.retainSessions(sources.runs.flatMap((r) => r.sessions));
    if (tasks.length === 0) return { alerted: [], capped: [], uncapped };
    const report = buildReport(sources, await readSessions(sources, this.reader), tasks.length);
    const byTask = new Map(report.tasks.map((t) => [t.task, t]));
    const alerted: CostPassReport["alerted"] = [];
    for (const task of alertTasks) {
      const t = byTask.get(task);
      if (t && t.usd >= threshold) alerted.push({ task, usd: t.usd, item: this.raise(t, threshold) });
    }
    if (alerted.length > 0) this.deps.log(`cost: ${alerted.map((a) => `${a.task} $${a.usd}`).join(", ")} over [upkeep] task_cost_alert_usd ($${threshold})`);
    const capped: CostPassReport["capped"] = [];
    for (const task of capTasks) {
      const usd = byTask.get(task)?.usd ?? 0;
      const mark = capMark(this.deps.db, task);
      if (mark?.cap === cap && usd <= mark.usd) continue;
      if (usd >= cap) capped.push({ task, usd: this.markCapped(task, usd, cap) });
      else if (mark !== null) uncapped.push(this.uncap(task, cap));
    }
    if (capped.length > 0) this.deps.log(`cost: ${capped.map((c) => `${c.task} $${c.usd}`).join(", ")} at or over [upkeep] task_cost_cap_usd ($${cap}): new fix rounds wait for the leader`);
    return { alerted, capped, uncapped };
  }

  private markCapped(task: string, usd: number, cap: number): number {
    tx(this.deps.db, () => appendEvent(this.deps.db, { source: "daemon", kind: TASK_CAPPED_KIND, taskId: task, payload: { usd, cap }, ts: this.deps.now() }));
    return usd;
  }

  private uncap(task: string, cap: number): string {
    const usd = capMark(this.deps.db, task)?.usd ?? null;
    tx(this.deps.db, () => appendEvent(this.deps.db, { source: "daemon", kind: TASK_UNCAPPED_KIND, taskId: task, payload: { usd, cap }, ts: this.deps.now() }));
    return task;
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
