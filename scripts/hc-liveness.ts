/**
 * Liveness before and after a project moves to herdr-core
 * (docs/notes/2026-12-14-opt-in-live-db.md). Reads flowryn.db read-only and
 * prints, per terminal host, each metric's count and its rate per 100
 * launches, for two windows. Plain SQL over existing tables; no new events.
 *
 *   bun scripts/hc-liveness.ts --before 2026-12-07..2026-12-14 --after 2026-12-14..2026-12-21 [--project flowryn] [--db <path>]
 *
 * Windows are local dates, from inclusive, to exclusive. A run's host is its
 * recorded endpoint (`runs.herdr_session`): `hc:` is hc, anything else Herdr.
 *
 * Exit: 0 no regression; 1 the after window regressed (rule in `regressed`);
 * 2 bad arguments or no database; 3 the before window has no launches, so
 * there is no baseline to compare with.
 */
import { existsSync } from "node:fs";
import { parseArgs } from "node:util";
import { loadConfig } from "../src/config/config.ts";
import { stateFiles } from "../src/config/paths.ts";
import { openDb, type Db } from "../src/db/db.ts";

export const HOSTS = ["herdr", "hc"] as const;
export type Host = (typeof HOSTS)[number];

export const METRICS = ["blocked", "idle", "relaunches", "escalations", "unsure"] as const;
export type Metric = (typeof METRICS)[number];

export type Counts = { launches: number } & Record<Metric, number>;
export type HostCounts = Record<Host, Counts>;

export interface Window {
  from: number;
  to: number;
}

/** Each run with its host, for project ?3 or all. */
const RUN_HOSTS = `WITH r AS (
  SELECT runs.id, CASE WHEN runs.herdr_session LIKE 'hc:%' THEN 'hc' ELSE 'herdr' END AS host
  FROM runs JOIN task_policy tp ON tp.task_id = runs.task_id
  WHERE ?3 IS NULL OR tp.project_id = ?3)`;

const itemsOpened = (kinds: string[]) =>
  `SELECT r.host, COUNT(*) AS n FROM items i JOIN r ON r.id = i.run_id WHERE i.kind IN (${kinds.map((k) => `'${k}'`).join(",")}) AND i.opened_at >= ?1 AND i.opened_at < ?2 GROUP BY r.host`;

/** Each metric's count per host, in the window [?1, ?2). */
const QUERIES: Record<keyof Counts, string> = {
  launches: "SELECT r.host, COUNT(*) AS n FROM events e JOIN r ON r.id = e.run_id WHERE e.kind = 'run.launched' AND e.ts >= ?1 AND e.ts < ?2 GROUP BY r.host",
  blocked: itemsOpened(["blocked_prompt", "prompt_repeat", "trust_dialog"]),
  idle: itemsOpened(["worker_stalled", "steer_unacked"]),
  relaunches: "SELECT r.host, COUNT(*) AS n FROM operations o JOIN r ON r.id = o.run_id WHERE o.requested_by = 'reconciler' AND o.created_at >= ?1 AND o.created_at < ?2 GROUP BY r.host",
  escalations: itemsOpened(["operation_escalated"]),
  unsure: "SELECT r.host, COUNT(*) AS n FROM events e JOIN r ON r.id = e.run_id WHERE e.kind = 'run.liveness' AND json_extract(e.payload, '$.to') = 'unknown' AND e.ts >= ?1 AND e.ts < ?2 GROUP BY r.host",
};

const zeroCounts = (): Counts => ({ launches: 0, blocked: 0, idle: 0, relaunches: 0, escalations: 0, unsure: 0 });

/** One window's counts, per host, for one project or all. */
export function livenessCounts(db: Db, window: Window, project: string | null): HostCounts {
  const out: HostCounts = { herdr: zeroCounts(), hc: zeroCounts() };
  for (const [metric, sql] of Object.entries(QUERIES) as [keyof Counts, string][]) {
    for (const row of db.query(`${RUN_HOSTS} ${sql}`).all(window.from, window.to, project) as { host: Host; n: number }[]) out[row.host][metric] = row.n;
  }
  return out;
}

/** A metric's count per 100 launches; null when the window has no launches. */
export function per100(counts: Counts, metric: Metric): number | null {
  return counts.launches === 0 ? null : (counts[metric] * 100) / counts.launches;
}

export type Verdict = { kind: "clean" } | { kind: "regressed"; reasons: string[] } | { kind: "no_baseline" };

/**
 * The after window regressed when any metric's per-100 rate is more than 50%
 * above the before window's and at least 2 events more, or when any operation
 * escalated on hc. "2 events more" is against the count the before rate
 * predicts for the after window's launches. A before window with no launches
 * is no baseline, never clean.
 */
export function regressed(before: Counts, after: Counts, hcEscalations: number): Verdict {
  const reasons: string[] = [];
  if (hcEscalations > 0) reasons.push(`${hcEscalations} operation(s) escalated on hc`);
  if (before.launches === 0) return reasons.length > 0 ? { kind: "regressed", reasons } : { kind: "no_baseline" };
  for (const metric of METRICS) {
    const was = per100(before, metric)!;
    const now = per100(after, metric);
    if (now === null) continue;
    const expected = (before[metric] * after.launches) / before.launches;
    if (now > was * 1.5 && after[metric] - expected >= 2) reasons.push(`${metric}: ${was.toFixed(1)} -> ${now.toFixed(1)} per 100 launches (${before[metric]} -> ${after[metric]})`);
  }
  return reasons.length > 0 ? { kind: "regressed", reasons } : { kind: "clean" };
}

/** `YYYY-MM-DD..YYYY-MM-DD` in local time, from inclusive, to exclusive. */
export function parseWindow(text: string): Window {
  const match = /^(\d{4})-(\d{2})-(\d{2})\.\.(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (!match) throw new Error(`a window is YYYY-MM-DD..YYYY-MM-DD, not ${JSON.stringify(text)}`);
  const [, y1, m1, d1, y2, m2, d2] = match.map(Number);
  const from = new Date(y1!, m1! - 1, d1!).getTime();
  const to = new Date(y2!, m2! - 1, d2!).getTime();
  if (!(to > from)) throw new Error(`the window ${text} ends before it starts`);
  return { from, to };
}

function table(label: string, counts: HostCounts): string {
  const lines = [`${label}`];
  for (const host of HOSTS) {
    const c = counts[host];
    const cells = METRICS.map((m) => {
      const rate = per100(c, m);
      return `${m} ${c[m]} (${rate === null ? "n/a" : rate.toFixed(1)})`;
    });
    lines.push(`  ${host.padEnd(5)} ${c.launches} launches; ${cells.join(", ")}`);
  }
  return lines.join("\n");
}

/** The whole host's totals: what the project ran on, whichever host that was. */
function total(counts: HostCounts): Counts {
  const sum = zeroCounts();
  for (const host of HOSTS) for (const key of Object.keys(sum) as (keyof Counts)[]) sum[key] += counts[host][key];
  return sum;
}

function main(argv: string[]): number {
  let args;
  try {
    args = parseArgs({ args: argv, options: { before: { type: "string" }, after: { type: "string" }, project: { type: "string" }, db: { type: "string" } }, strict: true }).values;
  } catch (error) {
    console.error((error as Error).message);
    return 2;
  }
  if (!args.before || !args.after) {
    console.error("usage: bun scripts/hc-liveness.ts --before <from>..<to> --after <from>..<to> [--project <id>] [--db <path>]");
    return 2;
  }
  let before: Window, after: Window;
  try {
    before = parseWindow(args.before);
    after = parseWindow(args.after);
  } catch (error) {
    console.error((error as Error).message);
    return 2;
  }
  const path = args.db ?? stateFiles(loadConfig().config.state_dir).db;
  if (!existsSync(path)) {
    console.error(`no database at ${path}`);
    return 2;
  }
  const db = openDb(path, { readonly: true });
  try {
    const project = args.project ?? null;
    const was = livenessCounts(db, before, project);
    const now = livenessCounts(db, after, project);
    console.log(`project: ${project ?? "all"}; counts with the rate per 100 launches in brackets`);
    console.log(table(`before ${args.before}`, was));
    console.log(table(`after  ${args.after}`, now));
    const verdict = regressed(total(was), total(now), now.hc.escalations);
    if (verdict.kind === "no_baseline") {
      console.log("no baseline: the before window has no launches");
      return 3;
    }
    if (verdict.kind === "regressed") {
      console.log(`REGRESSION:\n  ${verdict.reasons.join("\n  ")}`);
      return 1;
    }
    console.log("no regression");
    return 0;
  } finally {
    db.close();
  }
}

if (import.meta.main) process.exit(main(Bun.argv.slice(2)));
