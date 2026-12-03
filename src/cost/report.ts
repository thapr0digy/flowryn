import { priceOf, sumTokens, TOKEN_KINDS, usdByKind, zeroTokens, type TokenKind, type Tokens } from "./prices.ts";
import type { CostSources, ReportedKind, SessionRef } from "./sources.ts";
import { contextOf, mtimeOf, type ModelResponse, type TranscriptReader } from "./transcript.ts";

/**
 * `flowryn cost` (docs/notes/2026-12-02-flowryn-cost-53.md): dollars at API
 * list prices (src/cost/prices.ts) per task, stage, model and leader wake, from
 * the session transcripts that src/cost/sources.ts names. Plain arithmetic, the
 * November usage analysis's method: responses deduplicated by message id,
 * subagents counted to their parent session, a leader wake a run of responses
 * with no gap over 4 minutes, and each task's main driver the largest of four
 * shares it can be pinned on.
 */

/** A response that read more than this much context counts its cache reads as "long context". */
export const LONG_CONTEXT_TOKENS = 300_000;
/** A gap longer than this between a leader's responses ends a wake (the November analysis's split). */
export const WAKE_GAP_MS = 4 * 60_000;
/** A wake with this many responses or fewer looked and slept: a quiet wake. */
export const QUIET_WAKE_RESPONSES = 3;

export const DRIVERS = ["long context", "cache churn", "fan-out", "retries"] as const;
export type Driver = (typeof DRIVERS)[number];

/** What one transcript read returned, by `sessionKey`. Null: the transcript is not there. */
export type SessionUsage = Map<string, ModelResponse[] | null>;

export function sessionKey(ref: SessionRef): string {
  return `${ref.dir}/${ref.session}`;
}

/** Read every session the sources name, skipping transcripts untouched since the window began. */
export async function readSessions(sources: CostSources, reader: TranscriptReader): Promise<SessionUsage> {
  const refs = [...sources.runs.flatMap((r) => r.sessions), ...sources.leaders.map((l) => l.ref)];
  const out: SessionUsage = new Map();
  for (const ref of refs) {
    const key = sessionKey(ref);
    if (out.has(key)) continue;
    const mtime = mtimeOf(`${ref.dir}/${ref.session}.jsonl`);
    if (mtime === null) out.set(key, null);
    else if (mtime < sources.since) out.set(key, []);
    else out.set(key, await reader.session(ref.dir, ref.session));
  }
  return out;
}

interface Tally {
  usd: number;
  byKind: Tokens;
  responses: number;
}

const tally = (): Tally => ({ usd: 0, byKind: zeroTokens(), responses: 0 });

function addUsd(t: Tally, byKind: Tokens): void {
  for (const kind of TOKEN_KINDS) t.byKind[kind] += byKind[kind];
  t.usd += sumTokens(byKind);
  t.responses++;
}

interface TaskTally extends Tally {
  project: string;
  stages: Map<string, number>;
  drivers: Record<Driver, number>;
  sessions: Set<string>;
}

export interface TaskCost {
  task: string;
  title: string;
  project: string;
  usd: number;
  /** The stage that cost most. */
  stage: string;
  driver: Driver | "-";
  /** The driver's dollars. */
  driver_usd: number;
  sessions: number;
  responses: number;
}

export interface LeaderCost {
  sessions: number;
  wakes: number;
  usd: number;
  per_wake_median: number;
  per_wake_p90: number;
  /** Wakes of QUIET_WAKE_RESPONSES responses or fewer, and their dollars. */
  quiet_wakes: number;
  quiet_usd: number;
  cache_write_usd: number;
}

export interface CostReport {
  usd: number;
  workers_usd: number;
  leader_usd: number;
  reported_usd: Record<ReportedKind, number>;
  by_kind: Record<TokenKind, number>;
  tasks: TaskCost[];
  stages: { stage: string; usd: number; pct: number }[];
  models: { model: string; usd: number; pct: number; responses: number }[];
  leader: LeaderCost | null;
  gaps: string[];
}

/** The stage a response counts to: the last one started at or before it, else the first one. */
export function stageAt(stages: readonly { stage: string; at: number }[], ts: number): string {
  let stage = stages[0]?.stage ?? "-";
  for (const s of stages) {
    if (s.at > ts) break;
    stage = s.stage;
  }
  return stage;
}

/** A response whose context passed LONG_CONTEXT_TOKENS: its cache reads' dollars, the November analysis's "over 300k" share. */
function longContextUsd(r: ModelResponse, byKind: Tokens): number {
  return contextOf(r) > LONG_CONTEXT_TOKENS ? byKind.cache_read : 0;
}

/** The largest of a task's driver shares, or "-" when none has any. */
export function mainDriver(drivers: Record<Driver, number>): { driver: Driver | "-"; usd: number } {
  let best: Driver | "-" = "-";
  let usd = 0;
  for (const d of DRIVERS) {
    if (drivers[d] > usd) {
      best = d;
      usd = drivers[d];
    }
  }
  return { driver: best, usd };
}

const round2 = (n: number): number => Math.round(n * 100) / 100;

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))]!;
}

/** Split a leader's responses into wakes at gaps over WAKE_GAP_MS. */
export function wakesOf(responses: readonly ModelResponse[]): ModelResponse[][] {
  const sorted = responses.toSorted((a, b) => a.ts - b.ts);
  const wakes: ModelResponse[][] = [];
  for (const r of sorted) {
    const last = wakes.at(-1);
    if (last && r.ts - last.at(-1)!.ts <= WAKE_GAP_MS) last.push(r);
    else wakes.push([r]);
  }
  return wakes;
}

/** Price one response; null for a model the price table does not know. */
function priced(r: ModelResponse, unpriced: Map<string, number>): { byKind: Tokens } | null {
  const price = priceOf(r.model);
  if (!price) {
    unpriced.set(r.model, (unpriced.get(r.model) ?? 0) + 1);
    return null;
  }
  return { byKind: usdByKind(price, r.tokens) };
}

export function buildReport(sources: CostSources, usage: SessionUsage, top: number): CostReport {
  const inWindow = (r: ModelResponse) => r.ts >= sources.since && r.ts < sources.until;
  const unpriced = new Map<string, number>();
  const missing = new Set<string>();
  const total = tally();
  const models = new Map<string, Tally>();
  const stages = new Map<string, number>();
  const tasks = new Map<string, TaskTally>();
  const taskOf = (task: string, project: string): TaskTally => {
    let t = tasks.get(task);
    if (!t) {
      t = { ...tally(), project, stages: new Map(), drivers: { "long context": 0, "cache churn": 0, "fan-out": 0, retries: 0 }, sessions: new Set() };
      tasks.set(task, t);
    }
    return t;
  };
  const counted = new Set<string>();
  let workers = 0;
  for (const run of sources.runs) {
    for (const ref of run.sessions) {
      const key = sessionKey(ref);
      // A session two runs name (a resumed one) counts once, to the first.
      if (counted.has(key)) continue;
      counted.add(key);
      const responses = usage.get(key);
      if (responses === null || responses === undefined) {
        missing.add(key);
        continue;
      }
      const task = taskOf(run.task, run.project);
      for (const r of responses) {
        if (!inWindow(r)) continue;
        const p = priced(r, unpriced);
        if (!p) continue;
        const usd = sumTokens(p.byKind);
        task.sessions.add(key);
        addUsd(task, p.byKind);
        addUsd(total, p.byKind);
        const model = models.get(r.model) ?? tally();
        addUsd(model, p.byKind);
        models.set(r.model, model);
        const stage = stageAt(run.stages, r.ts);
        task.stages.set(stage, (task.stages.get(stage) ?? 0) + usd);
        stages.set(stage, (stages.get(stage) ?? 0) + usd);
        task.drivers["long context"] += longContextUsd(r, p.byKind);
        task.drivers["cache churn"] += p.byKind.cache_write_5m + p.byKind.cache_write_1h;
        if (r.sub) task.drivers["fan-out"] += usd;
        if (!run.first) task.drivers.retries += usd;
        workers += usd;
      }
    }
  }
  const reportedUsd: Record<ReportedKind, number> = { panel: 0, validator: 0, ask: 0 };
  for (const c of sources.reported) {
    reportedUsd[c.kind] += c.usd;
    total.usd += c.usd;
    if (c.kind === "ask") continue;
    const task = taskOf(c.task, c.project);
    task.usd += c.usd;
    task.stages.set(c.kind, (task.stages.get(c.kind) ?? 0) + c.usd);
    stages.set(c.kind, (stages.get(c.kind) ?? 0) + c.usd);
  }
  const leader = leaderCost(sources, usage, inWindow, unpriced, missing, total, models);
  const gaps = [...sources.gaps];
  if (missing.size > 0) gaps.push(`${missing.size} session transcript${missing.size === 1 ? "" : "s"} not found (removed, or on another account's login)`);
  for (const [model, n] of unpriced) gaps.push(`${n} response${n === 1 ? "" : "s"} on ${model} not priced (not in the price table)`);
  const pct = (usd: number) => (total.usd > 0 ? Math.round((1000 * usd) / total.usd) / 10 : 0);
  return {
    usd: round2(total.usd),
    workers_usd: round2(workers),
    leader_usd: round2(leader?.usd ?? 0),
    reported_usd: { panel: round2(reportedUsd.panel), validator: round2(reportedUsd.validator), ask: round2(reportedUsd.ask) },
    by_kind: Object.fromEntries(TOKEN_KINDS.map((k) => [k, round2(total.byKind[k])])) as Record<TokenKind, number>,
    tasks: [...tasks.entries()]
      .map(([task, t]) => taskRow(task, t, sources.titles[task] ?? task))
      .filter((t) => t.usd > 0)
      .toSorted((a, b) => b.usd - a.usd)
      .slice(0, top),
    stages: [...stages.entries()].toSorted((a, b) => b[1] - a[1]).map(([stage, usd]) => ({ stage, usd: round2(usd), pct: pct(usd) })),
    models: [...models.entries()].toSorted((a, b) => b[1].usd - a[1].usd).map(([model, m]) => ({ model, usd: round2(m.usd), pct: pct(m.usd), responses: m.responses })),
    leader,
    gaps,
  };
}

function taskRow(task: string, t: TaskTally, title: string): TaskCost {
  const top = [...t.stages.entries()].toSorted((a, b) => b[1] - a[1])[0];
  const { driver, usd } = mainDriver(t.drivers);
  return { task, title, project: t.project, usd: round2(t.usd), stage: top?.[0] ?? "-", driver, driver_usd: round2(usd), sessions: t.sessions.size, responses: t.responses };
}

function leaderCost(
  sources: CostSources,
  usage: SessionUsage,
  inWindow: (r: ModelResponse) => boolean,
  unpriced: Map<string, number>,
  missing: Set<string>,
  total: Tally,
  models: Map<string, Tally>,
): LeaderCost | null {
  if (sources.leaders.length === 0) return null;
  const perWake: number[] = [];
  let usd = 0;
  let cacheWrite = 0;
  let quiet = 0;
  let quietUsd = 0;
  let sessions = 0;
  for (const leader of sources.leaders) {
    const responses = usage.get(sessionKey(leader.ref));
    if (responses === null || responses === undefined) {
      missing.add(sessionKey(leader.ref));
      continue;
    }
    const shown = responses.filter(inWindow);
    if (shown.length > 0) sessions++;
    const count = (r: ModelResponse): number => {
      const p = priced(r, unpriced);
      if (!p) return 0;
      cacheWrite += p.byKind.cache_write_5m + p.byKind.cache_write_1h;
      addUsd(total, p.byKind);
      const model = models.get(r.model) ?? tally();
      addUsd(model, p.byKind);
      models.set(r.model, model);
      return sumTokens(p.byKind);
    };
    // Wakes are the main thread's, as in the analysis; a subagent's dollars count to the leader, not to a wake.
    for (const r of shown.filter((x) => x.sub)) usd += count(r);
    for (const wake of wakesOf(shown.filter((x) => !x.sub))) {
      const wakeUsd = wake.reduce((sum, r) => sum + count(r), 0);
      perWake.push(wakeUsd);
      usd += wakeUsd;
      if (wake.length <= QUIET_WAKE_RESPONSES) {
        quiet++;
        quietUsd += wakeUsd;
      }
    }
  }
  const sorted = perWake.toSorted((a, b) => a - b);
  return {
    sessions,
    wakes: perWake.length,
    usd: round2(usd),
    per_wake_median: round2(percentile(sorted, 0.5)),
    per_wake_p90: round2(percentile(sorted, 0.9)),
    quiet_wakes: quiet,
    quiet_usd: round2(quietUsd),
    cache_write_usd: round2(cacheWrite),
  };
}
