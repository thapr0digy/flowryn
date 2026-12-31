import { percentile } from "../attention/stats.ts";
import { priceOf, sumTokens, TOKEN_KINDS, usdByKind, zeroTokens, type TokenKind, type Tokens } from "./prices.ts";
import type { CostSources, ReportedKind, SessionRef } from "./sources.ts";
import { contextOf, mtimeOf, WAIT_KINDS, type ModelResponse, type TranscriptReader, type WaitKind } from "./transcript.ts";

/**
 * `flowryn cost` (docs/notes/2026-12-02-flowryn-cost-53.md): dollars at API
 * list prices (src/cost/prices.ts) per task, stage, model and leader wake, from
 * the session transcripts that src/cost/sources.ts names. Plain arithmetic, the
 * November usage analysis's method: responses deduplicated by message id,
 * subagents counted to their parent session, a leader wake a run of responses
 * with no gap over 4 minutes, and each task's main driver the largest of the
 * DRIVERS shares it can be pinned on.
 */

/**
 * A response that read more than this much context counts its cache reads as "long context". Under the 150k a
 * worker compacts at (WORKER_COMPACT_WINDOW), so the driver can fire for a worker at all, and over
 * CARRIED_CONTEXT_TOKENS, or it would always outweigh carried context.
 */
export const LONG_CONTEXT_TOKENS = 125_000;
/** A response that wrote more than this to the cache while reading under half its context missed the cache. */
export const MISS_WRITE_TOKENS = 50_000;
/** A stage whose session's first response read more than this started carrying the last stage's context. */
export const CARRIED_CONTEXT_TOKENS = 100_000;
export const CACHE_TTL_5M_MS = 5 * 60_000;
export const CACHE_TTL_1H_MS = 60 * 60_000;
/** A gap longer than this between a leader's responses ends a wake (the November analysis's split). */
export const WAKE_GAP_MS = 4 * 60_000;
/** A wake with this many responses or fewer looked and slept: a quiet wake. */
export const QUIET_WAKE_RESPONSES = 3;

export const DRIVERS = ["long context", "carried context", "idle cache miss", "relaunch cache miss", "compaction cache miss", "other cache miss", "fan-out", "retries"] as const;
export type Driver = (typeof DRIVERS)[number];

export const zeroDrivers = (): Record<Driver, number> => Object.fromEntries(DRIVERS.map((d) => [d, 0])) as Record<Driver, number>;

/** Why a response missed the cache: its first response after a relaunch or compaction, a gap past the cache lifetime, or none of these. */
export type MissReason = "relaunch" | "compaction" | "idle" | "other";

const MISS_DRIVER: Record<MissReason, Driver> = { relaunch: "relaunch cache miss", compaction: "compaction cache miss", idle: "idle cache miss", other: "other cache miss" };

/** What one main-thread response adds to its task's miss and carried-context shares. */
export interface ResponseShare {
  miss?: MissReason;
  /** An idle miss's wait: what the response followed (ModelResponse.after), a new turn when unknown. */
  wait?: WaitKind;
  /** The context its stage started with in this session, when over CARRIED_CONTEXT_TOKENS. */
  carried?: number;
}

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
  /** The cache-write dollars of its idle misses (the "idle cache miss" driver), kept apart from the main driver pick. */
  idle: number;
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
  /** Its idle misses' cache-write dollars, whatever its main driver. */
  idle_usd: number;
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
  /** Workers' idle misses by what they waited on, costliest first (docs/notes/2026-12-31-a-worker-s-b7.md). */
  idle_misses: { wait: WaitKind; usd: number; misses: number }[];
  leader: LeaderCost | null;
  gaps: string[];
}

/** The index of the stage a time counts to: the last one started at or before it, else the first; -1 with no stage starts. */
function stageIndexAt(stages: readonly { at: number }[], ts: number): number {
  let index = stages.length > 0 ? 0 : -1;
  for (const [i, s] of stages.entries()) {
    if (s.at > ts) break;
    index = i;
  }
  return index;
}

/** The stage a response counts to (stageIndexAt's rule), or "-" for a run with no stage starts. */
export function stageAt(stages: readonly { stage: string; at: number }[], ts: number): string {
  return stages[stageIndexAt(stages, ts)]?.stage ?? "-";
}

/** A response whose context passed LONG_CONTEXT_TOKENS: its cache reads' dollars. */
function longContextUsd(r: ModelResponse, byKind: Tokens): number {
  return contextOf(r) > LONG_CONTEXT_TOKENS ? byKind.cache_read : 0;
}

const written = (r: ModelResponse): number => r.tokens.cache_write_5m + r.tokens.cache_write_1h;

/** A response that is not its session's first, wrote over MISS_WRITE_TOKENS and read under half its context rebuilt a cache it lost. */
function missed(r: ModelResponse, prev: ModelResponse | undefined): boolean {
  return prev !== undefined && written(r) > MISS_WRITE_TOKENS && r.tokens.cache_read < contextOf(r) / 2;
}

/** The cache lifetime a response wrote for: 1 h when it wrote more 1h than 5m tokens. */
const cacheTtl = (r: ModelResponse): number => (r.tokens.cache_write_1h > r.tokens.cache_write_5m ? CACHE_TTL_1H_MS : CACHE_TTL_5M_MS);

/**
 * One session's cache misses and carried context, by response id, over its whole transcript (the window's first
 * response needs the one before it). Main-thread responses only; a subagent's are its fan-out.
 * - A miss's reason, first match wins: the first response at or after a relaunch restart, then a compaction one,
 *   then a gap since the previous response over the cache lifetime, else other.
 * - Carried: each stage's first response in this session; when its context is over CARRIED_CONTEXT_TOKENS, every
 *   response of that stage in this session carries it.
 */
export function sessionShares(
  responses: readonly ModelResponse[],
  restarts: readonly { at: number; why: "relaunch" | "compaction" }[],
  stages: readonly { at: number }[],
): Map<string, ResponseShare> {
  const main = responses.filter((r) => !r.sub).toSorted((a, b) => a.ts - b.ts);
  const firstAfter = new Map<string, "relaunch" | "compaction">();
  for (const why of ["relaunch", "compaction"] as const) {
    for (const restart of restarts.filter((x) => x.why === why)) {
      const first = main.find((r) => r.ts >= restart.at);
      if (first && !firstAfter.has(first.id)) firstAfter.set(first.id, why);
    }
  }
  const out = new Map<string, ResponseShare>();
  const stageContext = new Map<number, number>();
  main.forEach((r, i) => {
    const share: ResponseShare = {};
    const prev = main[i - 1];
    if (missed(r, prev)) share.miss = firstAfter.get(r.id) ?? (r.ts - prev!.ts > cacheTtl(r) ? "idle" : "other");
    if (share.miss === "idle") share.wait = r.after ?? "new turn";
    const stage = stageIndexAt(stages, r.ts);
    if (!stageContext.has(stage)) stageContext.set(stage, contextOf(r));
    const carried = stageContext.get(stage)!;
    if (stage >= 0 && carried > CARRIED_CONTEXT_TOKENS) share.carried = carried;
    if (share.miss || share.carried) out.set(r.id, share);
  });
  return out;
}

/** The dollars of a carried stage's reads that re-read the carried prefix: the cache-read dollars of min(carried, read) tokens. */
function carriedUsd(r: ModelResponse, byKind: Tokens, carried: number): number {
  const read = r.tokens.cache_read;
  return read > 0 ? (byKind.cache_read * Math.min(carried, read)) / read : 0;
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

/** Every priced response goes through one ledger: the report's total and per-model tallies, and the models it could not price. */
class Ledger {
  readonly total = tally();
  readonly models = new Map<string, Tally>();
  readonly unpriced = new Map<string, number>();

  /** The response's dollars by token kind, added to the total and its model; null for a model the price table does not know. */
  add(r: ModelResponse): Tokens | null {
    const price = priceOf(r.model);
    if (!price) {
      this.unpriced.set(r.model, (this.unpriced.get(r.model) ?? 0) + 1);
      return null;
    }
    const byKind = usdByKind(price, r.tokens);
    addUsd(this.total, byKind);
    const model = this.models.get(r.model) ?? tally();
    addUsd(model, byKind);
    this.models.set(r.model, model);
    return byKind;
  }
}

export function buildReport(sources: CostSources, usage: SessionUsage, top: number): CostReport {
  const inWindow = (r: ModelResponse) => r.ts >= sources.since && r.ts < sources.until;
  const ledger = new Ledger();
  const { total, models, unpriced } = ledger;
  const missing = new Set<string>();
  const stages = new Map<string, number>();
  const tasks = new Map<string, TaskTally>();
  const taskOf = (task: string, project: string): TaskTally => {
    let t = tasks.get(task);
    if (!t) {
      t = { ...tally(), project, stages: new Map(), drivers: zeroDrivers(), idle: 0, sessions: new Set() };
      tasks.set(task, t);
    }
    return t;
  };
  const counted = new Set<string>();
  let workers = 0;
  const idle = new Map<WaitKind, { usd: number; misses: number }>(WAIT_KINDS.map((w) => [w, { usd: 0, misses: 0 }]));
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
      // An older daemon's sources have no restarts: its misses then read as idle or other.
      const restarts = (run.restarts ?? []).filter((x) => x.session === ref.session);
      const shares = sessionShares(responses, restarts, run.stages);
      for (const r of responses) {
        if (!inWindow(r)) continue;
        const byKind = ledger.add(r);
        if (!byKind) continue;
        const usd = sumTokens(byKind);
        task.sessions.add(key);
        addUsd(task, byKind);
        const stage = stageAt(run.stages, r.ts);
        task.stages.set(stage, (task.stages.get(stage) ?? 0) + usd);
        stages.set(stage, (stages.get(stage) ?? 0) + usd);
        task.drivers["long context"] += longContextUsd(r, byKind);
        const share = shares.get(r.id);
        const rewrite = byKind.cache_write_5m + byKind.cache_write_1h;
        if (share?.miss) task.drivers[MISS_DRIVER[share.miss]] += rewrite;
        if (share?.wait) {
          const kind = idle.get(share.wait)!;
          kind.usd += rewrite;
          kind.misses++;
          task.idle += rewrite;
        }
        if (share?.carried) task.drivers["carried context"] += carriedUsd(r, byKind, share.carried);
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
  const leader = leaderCost(sources, usage, inWindow, ledger, missing);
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
    idle_misses: [...idle.entries()].map(([wait, k]) => ({ wait, usd: round2(k.usd), misses: k.misses })).toSorted((a, b) => b.usd - a.usd),
    gaps,
  };
}

function taskRow(task: string, t: TaskTally, title: string): TaskCost {
  const top = [...t.stages.entries()].toSorted((a, b) => b[1] - a[1])[0];
  const { driver, usd } = mainDriver(t.drivers);
  return { task, title, project: t.project, usd: round2(t.usd), stage: top?.[0] ?? "-", driver, driver_usd: round2(usd), idle_usd: round2(t.idle), sessions: t.sessions.size, responses: t.responses };
}

function leaderCost(
  sources: CostSources,
  usage: SessionUsage,
  inWindow: (r: ModelResponse) => boolean,
  ledger: Ledger,
  missing: Set<string>,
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
      const byKind = ledger.add(r);
      if (!byKind) return 0;
      cacheWrite += byKind.cache_write_5m + byKind.cache_write_1h;
      return sumTokens(byKind);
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
    per_wake_median: round2(percentile(sorted, 0.5) ?? 0),
    per_wake_p90: round2(percentile(sorted, 0.9) ?? 0),
    quiet_wakes: quiet,
    quiet_usd: round2(quietUsd),
    cache_write_usd: round2(cacheWrite),
  };
}
