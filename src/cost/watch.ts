import { openItem } from "../attention/items.ts";
import type { FlowrynConfig } from "../config/config.ts";
import { upkeepConfig } from "../config/upkeep.ts";
import { tx, type Db } from "../db/db.ts";
import { appendEvent } from "../db/events.ts";
import { SEES_ALL } from "../leader/scope.ts";
import { localDayStart, localYesterday } from "../lifecycle/dates.ts";
import { sanitizeLine } from "../util/sanitize.ts";
import { buildReport, readSessions, type TaskCost } from "./report.ts";
import { costSources } from "./sources.ts";
import { TranscriptReader } from "./transcript.ts";

/**
 * The daemon's cost pass (docs/notes/2026-12-02-flowryn-cost-53.md), at most
 * hourly on the upkeep loop (src/upkeep/upkeep.ts). Two plain-code steps:
 *
 * - Once a day, yesterday's cost and its costliest tasks, recorded as one
 *   `cost.day` event; the morning briefing shows it (src/attention/briefing.ts).
 * - Each task with a run live now or ended since the last pass whose whole cost
 *   passes `[upkeep] task_cost_alert_usd` raises one `task_cost_high` item,
 *   once per task. Its transcripts are read incrementally: a long run's file is
 *   parsed from where the last pass stopped.
 */

export const COST_CHECK_MS = 60 * 60_000;
export const COST_DAY_KIND = "cost.day";
export const TASK_COST_KIND = "cost.task_over";
/** Tasks a `cost.day` event names, for the briefing's top 3 after a scope's filter. */
const DAY_TOP = 10;

export interface CostDay {
  date: string;
  usd: number;
  workers_usd: number;
  leader_usd: number;
  top: { task: string; title: string; usd: number }[];
}

export interface CostPassReport {
  day: CostDay | null;
  alerted: { task: string; usd: number; item: string }[];
}

export interface CostWatchDeps {
  db: Db;
  config(): FlowrynConfig;
  now(): number;
  log(message: string): void;
}

/** How a cost line names a task: its title and id, or the bare id when it has no title. */
export function costTaskLabel(t: { task: string; title: string }): string {
  return t.title === t.task ? t.task : `${sanitizeLine(t.title, 40)} (${t.task})`;
}

/** The newest recorded day, or null when none is. */
export function lastCostDay(db: Db): CostDay | null {
  const row = db.query("SELECT payload FROM events WHERE kind = ?1 ORDER BY seq DESC LIMIT 1").get(COST_DAY_KIND) as { payload: string } | null;
  return row ? (JSON.parse(row.payload) as CostDay) : null;
}

export class CostWatch {
  private readonly deps: CostWatchDeps;
  /** Kept between passes, so a live run's transcript is read from where the last pass stopped. */
  private readonly reader = new TranscriptReader();

  constructor(deps: CostWatchDeps) {
    this.deps = deps;
  }

  async pass(): Promise<CostPassReport> {
    return { day: await this.day(), alerted: await this.alerts() };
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
      const line = `${costTaskLabel(t)} has cost $${t.usd.toFixed(2)} at API list prices, over [upkeep] task_cost_alert_usd $${threshold}${driver}. flowryn cost --project ${t.project}`;
      return openItem(this.deps.db, { kind: "task_cost_high", eventSeq: event.seq, taskId: t.task, line, now });
    });
  }
}
