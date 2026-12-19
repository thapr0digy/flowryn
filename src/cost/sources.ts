import { dirname, join } from "node:path";
import type { FlowrynConfig } from "../config/config.ts";
import { grantsConfig } from "../config/leader.ts";
import type { Db } from "../db/db.ts";
import { sessionProjectsDir } from "../leader/login.ts";
import { panelLensCosts } from "../panel/view.ts";
import { askCosts } from "../ask/store.ts";
import { taskTitles } from "../attention/timings.ts";
import type { ScopeLens } from "../leader/scope.ts";
import { claudeProjectSlug } from "../policy/grants.ts";

/**
 * What `flowryn cost` reads (docs/notes/2026-12-02-flowryn-cost-53.md), from
 * Flowryn's own records only: each run's Claude sessions (one per
 * `run.worker_started`) and the folder their transcripts are in, its stage
 * starts, each Claude leader session, and the dollars the panel, the gate
 * validator and asks reported for their own `claude -p` calls. Plain SQLite
 * reads; the transcripts are read by the caller (src/cost/report.ts).
 */

export interface SessionRef {
  session: string;
  /** The Claude projects folder its `<session>.jsonl` is in. */
  dir: string;
}

export interface RunSource {
  run: string;
  task: string;
  project: string;
  /** False for a task's later runs: their whole cost is a retry. */
  first: boolean;
  sessions: SessionRef[];
  /** Stage starts, oldest first; a response counts to the last stage started at or before it. */
  stages: { stage: string; at: number }[];
  /** Its sessions' resumes and compactions (a `run.worker_started` of source resume or compact), oldest first. */
  restarts: Restart[];
}

/** A session started again: Flowryn resumed it (a stage relaunch, a death), or Claude compacted it. */
export interface Restart {
  session: string;
  at: number;
  why: "relaunch" | "compaction";
}

/** A worker-start hook's `source` that restarts a session: resume (Flowryn resumed it) or compact. */
const RESTART_SOURCES = new Map<string, Restart["why"]>([
  ["resume", "relaunch"],
  ["compact", "compaction"],
]);

/** One Claude conversation of a leader session: a /clear starts another under the same L<n>. */
export interface LeaderSource {
  /** Flowryn's leader session id (L<n>). */
  session: string;
  ref: SessionRef;
}

export type ReportedKind = "panel" | "validator" | "ask";

/** Dollars a `claude -p` call reported for itself, which no run transcript holds. */
export interface ReportedCost {
  kind: ReportedKind;
  task: string;
  project: string;
  usd: number;
  at: number;
}

export interface CostSources {
  since: number;
  until: number;
  project: string | null;
  runs: RunSource[];
  leaders: LeaderSource[];
  reported: ReportedCost[];
  titles: Record<string, string>;
  gaps: string[];
}

export interface SourceQuery {
  since: number;
  until: number;
  /** Only this project's tasks; also leaves the leader out, which is no project's. */
  project?: string | null;
  /** Only these tasks (the daemon's alert pass); also leaves the leader out. */
  tasks?: readonly string[] | null;
  lens: ScopeLens;
}

interface RunRow {
  run: string;
  task: string;
  project: string;
  harness: string;
  account: string | null;
  transcript_path: string | null;
  agent_session: string | null;
  earlier: number;
}

function runsOf(db: Db, q: SourceQuery): RunRow[] {
  const rows = db
    .query(
      `SELECT r.id AS run, r.task_id AS task, tp.project_id AS project, r.harness, r.account, r.transcript_path, r.agent_session,
         (SELECT COUNT(*) FROM runs e WHERE e.task_id = r.task_id AND (e.started_at < r.started_at OR (e.started_at = r.started_at AND e.rowid < r.rowid))) AS earlier
       FROM runs r JOIN task_policy tp ON tp.task_id = r.task_id
       WHERE r.started_at < $until AND (r.ended_at IS NULL OR r.ended_at >= $since)
         AND ($project IS NULL OR tp.project_id = $project)
       ORDER BY r.started_at, r.rowid`,
    )
    .all({ since: q.since, until: q.until, project: q.project ?? null }) as RunRow[];
  const only = q.tasks ? new Set(q.tasks) : null;
  return rows.filter((r) => (only === null || only.has(r.task)) && q.lens.task(r.task));
}

/** The folder Claude keeps a session's transcript in: the recorded transcript's, else the account's projects folder for its cwd. */
function folderOf(config: FlowrynConfig, recorded: string | null, account: string | null, cwd: string | null): string | null {
  if (recorded) return dirname(recorded);
  if (!cwd) return null;
  return join(sessionProjectsDir(config, account, grantsConfig(config).claude_projects_dir), claudeProjectSlug(cwd));
}

/** A run's sessions and their restarts, from its worker-start events. */
function sessionsOf(db: Db, config: FlowrynConfig, r: RunRow): { sessions: SessionRef[]; restarts: Restart[] } {
  const started = db
    .query(
      `SELECT json_extract(payload, '$.session') AS session, json_extract(payload, '$.cwd') AS cwd, json_extract(payload, '$.source') AS source, ts AS at
       FROM events WHERE run_id = ?1 AND kind = 'run.worker_started' ORDER BY seq`,
    )
    .all(r.run) as { session: string | null; cwd: string | null; source: string | null; at: number }[];
  const out = new Map<string, SessionRef>();
  const cwd = started.findLast((s) => s.cwd)?.cwd ?? null;
  for (const s of [...started, { session: r.agent_session, cwd }]) {
    if (!s.session || out.has(s.session)) continue;
    const dir = folderOf(config, r.transcript_path, r.account, s.cwd ?? cwd);
    if (dir) out.set(s.session, { session: s.session, dir });
  }
  const restarts = started.flatMap((s): Restart[] => {
    const why = s.source ? RESTART_SOURCES.get(s.source) : undefined;
    return s.session && why ? [{ session: s.session, at: s.at, why }] : [];
  });
  return { sessions: [...out.values()], restarts };
}

function stagesOf(db: Db, run: string): { stage: string; at: number }[] {
  return db
    .query(`SELECT json_extract(payload, '$.stage') AS stage, ts AS at FROM events WHERE run_id = ?1 AND kind = 'stage.started' ORDER BY seq`)
    .all(run)
    .filter((s): s is { stage: string; at: number } => typeof (s as { stage: unknown }).stage === "string");
}

/**
 * A leader session's Claude conversations that may have a response in the window, oldest first: each its
 * `leader.session_started` events name, live from its start until the next names another, then the row's latest
 * (the only one a session recorded before those events named theirs).
 */
function conversationsOf(db: Db, session: string, latest: string, q: SourceQuery): string[] {
  const started = db
    .query(
      `SELECT json_extract(payload, '$.harness_session') AS conversation, ts AS at FROM events
       WHERE kind = 'leader.session_started' AND json_extract(payload, '$.session') = ?1 AND json_extract(payload, '$.harness_session') IS NOT NULL ORDER BY seq`,
    )
    .all(session) as { conversation: string; at: number }[];
  const live = started.filter((s, i) => {
    const next = started.slice(i + 1).find((n) => n.conversation !== s.conversation);
    return s.at < q.until && (next === undefined || next.at > q.since);
  });
  return [...new Set([...live.map((s) => s.conversation), latest])];
}

function leadersOf(db: Db, config: FlowrynConfig, q: SourceQuery): LeaderSource[] {
  const rows = db
    .query(
      `SELECT session_id, harness_session, transcript_path, cwd, account, scope FROM leader_sessions
       WHERE harness = 'claude' AND harness_session IS NOT NULL AND (ended_at IS NULL OR ended_at >= ?1) AND COALESCE(started_at, 0) < ?2
       ORDER BY session_id`,
    )
    .all(q.since, q.until) as { session_id: string; harness_session: string; transcript_path: string | null; cwd: string | null; account: string | null; scope: string }[];
  const out: LeaderSource[] = [];
  for (const row of rows) {
    if (q.lens.restricted && row.scope !== q.lens.scope) continue;
    // A /clear keeps the cwd and login, so every conversation's transcript is in the latest one's folder.
    const dir = folderOf(config, row.transcript_path, row.account, row.cwd);
    if (!dir) continue;
    for (const conversation of conversationsOf(db, row.session_id, row.harness_session, q)) out.push({ session: row.session_id, ref: { session: conversation, dir } });
  }
  return out;
}

function reportedOf(db: Db, q: SourceQuery): ReportedCost[] {
  const projectOf = db.query("SELECT project_id AS project FROM task_policy WHERE task_id = ?1");
  const panel = panelLensCosts(db, q.since, q.until).flatMap((l): ReportedCost[] => {
    const row = projectOf.get(l.task_id) as { project: string } | null;
    return l.cost_usd === null || !row ? [] : [{ kind: "panel", task: l.task_id, project: row.project, usd: l.cost_usd, at: l.ended_at }];
  });
  const validator = db
    .query(
      `SELECT 'validator' AS kind, v.task_id AS task, tp.project_id AS project, v.cost_usd AS usd, v.ended_at AS at
         FROM gate_validations v JOIN task_policy tp ON tp.task_id = v.task_id
         WHERE v.cost_usd IS NOT NULL AND v.ended_at >= ?1 AND v.ended_at < ?2`,
    )
    .all(q.since, q.until) as ReportedCost[];
  const asks = askCosts(db, q.since, q.until).flatMap((a): ReportedCost[] => (a.cost_usd === null ? [] : [{ kind: "ask", task: a.id, project: a.project_id, usd: a.cost_usd, at: a.ended_at }]));
  const rows = [...panel, ...validator, ...asks];
  const only = q.tasks ? new Set(q.tasks) : null;
  return rows.filter((r) => (q.project == null || r.project === q.project) && (only === null || only.has(r.task)) && q.lens.task(r.task));
}

/** How many runs, on any harness, were at work in the window. */
export function runCount(db: Db, q: SourceQuery): number {
  return runsOf(db, q).length;
}

/** Everything a cost report reads besides the transcripts themselves. */
export function costSources(db: Db, config: FlowrynConfig, q: SourceQuery): CostSources {
  const gaps: string[] = [];
  const runs: RunSource[] = [];
  let pi = 0;
  for (const r of runsOf(db, q)) {
    // Only Claude writes the transcripts read here; a Pi run's usage is not counted.
    if (r.harness !== "claude") {
      pi++;
      continue;
    }
    runs.push({ run: r.run, task: r.task, project: r.project, first: r.earlier === 0, ...sessionsOf(db, config, r), stages: stagesOf(db, r.run) });
  }
  if (pi > 0) gaps.push(`${pi} run${pi === 1 ? "" : "s"} on a harness other than Claude not counted (no Claude transcript)`);
  const leaders = q.project == null && !q.tasks ? leadersOf(db, config, q) : [];
  const tasks = new Set(runs.map((r) => r.task));
  const titles: Record<string, string> = {};
  for (const [id, title] of taskTitles(db)) if (tasks.has(id)) titles[id] = title;
  return { since: q.since, until: q.until, project: q.project ?? null, runs, leaders, reported: reportedOf(db, q), titles, gaps };
}
