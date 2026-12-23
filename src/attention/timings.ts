import { FlowrynError } from "../api/errors.ts";
import { stringArg, type ReadCtx, type VerbSpec } from "../api/verbs.ts";
import type { Db } from "../db/db.ts";
import { normalizedTitle } from "../journal/diff.ts";
import { readSnapshot } from "../journal/snapshot.ts";
import { getProject } from "../lifecycle/projects.ts";
import { designPanelReport, reviewPanelReport, type DesignPanelReport, type ReviewPanelReport } from "../panel/report.ts";
import { RUN_SENT_BACK_KIND } from "../lifecycle/send-back.ts";
import { SENT_BACK_KIND } from "../verify/route.ts";
import { reuseTally } from "../verify/store.ts";
import { firstSeqAtOrAfter, formatDuration, parseSince, percentile } from "./stats.ts";

/**
 * `flowryn timings <project>` (docs/notes/2026-11-28-a-flowryn-verb-at.md):
 * how long each run in the window took, stage by stage, to ready, to landed
 * and to pushed, with medians and p90s. Read only, from the event log: only
 * event kinds, timestamps, the stage name, a send-back's cause and launch, and
 * a conflict send-back's file paths are read, never other payload.
 * The `design_panel` and `review_panel` sections (src/panel/report.ts) count from the panel and gate tables,
 * and `verify_reuse` (src/verify/store.ts reuseTally) from the verifications table.
 */

const DEFAULT_SINCE = "7d";
/** Runs read per report, newest first; a hit cap is a line in `gaps`. */
export const MAX_RUNS = 200;
/** Push events read per report (one per landed batch at most). */
const MAX_PUSHES = 5_000;
/** The event push-on-landing appends after it pushes a project's main (payload.project names it). */
export const PUSHED_KIND = "landing.pushed";
/** Stage columns in workflow order; a stage no run in the window had is left out. */
const STAGE_ORDER = ["investigate", "design", "build", "review", "qa", "ship"];
const KINDS = ["ship", "scout"] as const;
const TITLE_CHARS = 60;

interface RunIdentity {
  run: string;
  task: string;
  /** The task's kind: ship or scout. */
  kind: string;
  workflow: string;
  state: string;
}

interface RunFacts extends RunIdentity {
  startedAt: number;
  endedAt: number | null;
}

/** One run's spans, in ms; null where the run never reached that point. */
export interface RunTiming extends RunIdentity {
  /** Summed spans per stage (a stage run twice, like ship after a send-back, adds up). */
  stages: Map<string, number>;
  /** Stages still running at report time. */
  openStages: Set<string>;
  toReady: number | null;
  toLanded: number | null;
  toPushed: number | null;
  sendBacks: number;
  /** Each send-back's cause (the kind of the event that sent it back), in order. */
  sendBackCauses: string[];
  /** Send-backs whose worker came back in its own stored session (a relaunch, or a steer to a live one). */
  resumed: number;
  total: number | null;
  /** Review panel lens time, summed over every lens call (they run in parallel, so this is worker time, not wall time); null with none. */
  panel: number | null;
}

interface EventRow {
  kind: string;
  ts: number;
  stage: string | null;
  /** A run.sent_back's cause and launch (src/lifecycle/send-back.ts); null on other kinds. */
  cause?: string | null;
  launch?: string | null;
}

/** A review panel lens's call (src/panel/store.ts): each start has one end, a retry's included. */
export const LENS_STARTED_KIND = "panel.lens_started";
export const LENS_ENDED_KIND = "panel.lens_ended";
const READ_KINDS = ["run.launched", "run.delivered", "run.landed", "stage.started", "stage.done", "stage.delivered", SENT_BACK_KIND, RUN_SENT_BACK_KIND, LENS_STARTED_KIND, LENS_ENDED_KIND];
/** A path in this many conflict send-backs in the window is a merge hotspot. */
export const HOTSPOT_MIN = 2;
const MAX_HOTSPOTS = 10;

function runsInWindow(db: Db, project: string, kind: string | null, since: number, gaps: string[]): RunFacts[] {
  const rows = db
    .query(
      `SELECT r.id AS run, r.task_id AS task, p.kind, r.workflow, r.state, r.started_at AS startedAt, r.ended_at AS endedAt
       FROM runs r JOIN task_policy p ON p.task_id = r.task_id
       WHERE p.project_id = $project AND ($kind IS NULL OR p.kind = $kind)
         AND (r.started_at >= $since OR r.ended_at >= $since OR r.ended_at IS NULL)
         AND NOT EXISTS (SELECT 1 FROM events e WHERE e.run_id = r.id AND e.kind = 'run.landed' AND e.ts < $since)
       ORDER BY r.started_at DESC LIMIT $limit`,
    )
    .all({ project, kind, since, limit: MAX_RUNS }) as RunFacts[];
  if (rows.length === MAX_RUNS) gaps.push(`runs: capped at the newest ${MAX_RUNS}; narrow --since`);
  return rows;
}

/** Push times for the project at or after the window's first event, ascending. */
function pushTimes(db: Db, project: string, firstSeq: number, gaps: string[]): number[] {
  const rows = db
    .query(`SELECT ts FROM events WHERE seq >= ?1 AND kind = ?2 AND json_extract(payload, '$.project') = ?3 ORDER BY seq LIMIT ?4`)
    .all(firstSeq, PUSHED_KIND, project, MAX_PUSHES) as { ts: number }[];
  if (rows.length === MAX_PUSHES) gaps.push(`pushes: capped at ${MAX_PUSHES} events`);
  return rows.map((r) => r.ts);
}

function runEvents(db: Db, run: string): EventRow[] {
  return db
    .query(
      `SELECT kind, ts, CASE WHEN kind LIKE 'stage.%' THEN json_extract(payload, '$.stage') END AS stage,
         CASE WHEN kind = '${RUN_SENT_BACK_KIND}' THEN json_extract(payload, '$.cause') END AS cause,
         CASE WHEN kind = '${RUN_SENT_BACK_KIND}' THEN json_extract(payload, '$.launch') END AS launch
       FROM events WHERE run_id = ?1 AND kind IN (${READ_KINDS.map(() => "?").join(",")}) ORDER BY seq`,
    )
    .all(run, ...READ_KINDS) as EventRow[];
}

/**
 * A run's timing from its events. A stage span opens at stage.started and
 * closes at that stage's stage.done, any stage.delivered (delivery ends the
 * run's stages), the next stage.started, or the run's end; one still open at `now` is counted to now
 * and marked open. Gate waits between stages count only in the total.
 */
export function timeRun(facts: RunFacts, events: readonly EventRow[], pushes: readonly number[], now: number): RunTiming {
  const stages = new Map<string, number>();
  const openStages = new Set<string>();
  const addSpan = (stage: string, from: number, to: number) => stages.set(stage, (stages.get(stage) ?? 0) + Math.max(0, to - from));
  let open: { stage: string; at: number } | null = null;
  let launched: number | null = null;
  let delivered: number | null = null;
  let landed: number | null = null;
  const causes: string[] = [];
  let resumed = 0;
  // A send-back appends run.sent_back beside its cause's event at the same instant; a verify.sent_back with none
  // (older history, or a failure steered to a worker still at work) counts as one sent back by verify.
  const marked = new Set(events.filter((e) => e.kind === RUN_SENT_BACK_KIND).map((e) => e.ts));
  // Lens calls overlap, so their total is the sum of the ends less the sum of the starts; one still open counts to the run's end or now.
  let lensOpen = 0;
  let lensMs: number | null = null;
  for (const e of events) {
    if (e.kind === LENS_STARTED_KIND) {
      lensOpen++;
      lensMs = (lensMs ?? 0) - e.ts;
      continue;
    }
    if (e.kind === LENS_ENDED_KIND && lensOpen > 0) {
      lensOpen--;
      lensMs = (lensMs ?? 0) + e.ts;
      continue;
    }
    if (e.kind === "stage.started" && e.stage) {
      if (open) addSpan(open.stage, open.at, e.ts);
      open = { stage: e.stage, at: e.ts };
    } else if ((e.kind === "stage.done" && open?.stage === e.stage) || (e.kind === "stage.delivered" && open)) {
      addSpan(open.stage, open.at, e.ts);
      open = null;
    } else if (e.kind === "run.launched") launched ??= e.ts;
    else if (e.kind === "run.delivered") delivered ??= e.ts;
    else if (e.kind === "run.landed") landed ??= e.ts;
    else if (e.kind === RUN_SENT_BACK_KIND) {
      causes.push(e.cause ?? "unknown");
      if (e.launch === "relaunch" || e.launch === "steer") resumed++;
    } else if (e.kind === SENT_BACK_KIND && !marked.has(e.ts)) causes.push(SENT_BACK_KIND);
  }
  if (open) {
    if (facts.endedAt === null && landed === null) openStages.add(open.stage);
    addSpan(open.stage, open.at, landed ?? facts.endedAt ?? now);
  }
  if (lensMs !== null && lensOpen > 0) lensMs += lensOpen * (facts.endedAt ?? now);
  const pushed = landed === null ? undefined : pushes.find((t) => t >= landed);
  return {
    run: facts.run,
    task: facts.task,
    kind: facts.kind,
    workflow: facts.workflow,
    state: facts.state,
    stages,
    openStages,
    toReady: launched !== null && delivered !== null ? delivered - launched : null,
    toLanded: delivered !== null && landed !== null ? landed - delivered : null,
    toPushed: landed !== null && pushed !== undefined ? pushed - landed : null,
    sendBacks: causes.length,
    sendBackCauses: causes,
    resumed,
    total: landed !== null ? landed - facts.startedAt : null,
    panel: lensMs,
  };
}

export interface SummaryRow {
  measure: string;
  n: number;
  median: string;
  p90: string;
}

function summaryRow(measure: string, values: readonly number[]): SummaryRow {
  const sorted = values.toSorted((a, b) => a - b);
  return { measure, n: sorted.length, median: formatDuration(percentile(sorted, 0.5)), p90: formatDuration(percentile(sorted, 0.9)) };
}

const present = (values: readonly (number | null)[]): number[] => values.filter((v): v is number => v !== null);

/** One summary row per workflow, in name order, over the runs that have the measure. */
function byWorkflow(timings: readonly RunTiming[], measure: string, value: (t: RunTiming) => number | null): SummaryRow[] {
  const groups = new Map<string, number[]>();
  for (const t of timings) {
    const v = value(t);
    if (v === null) continue;
    const list = groups.get(t.workflow) ?? [];
    list.push(v);
    groups.set(t.workflow, list);
  }
  return [...groups.entries()].toSorted(([a], [b]) => a.localeCompare(b)).map(([workflow, values]) => summaryRow(`${measure} (${workflow})`, values));
}

/**
 * Medians and p90s over finished spans only: build (runs whose build stage
 * closed) and start→landed by workflow; ready→landed, landed→pushed (when any
 * run was pushed) and the send-back rate over ship tasks only, since a
 * scout's report lands the moment it is delivered.
 */
export function summarize(timings: readonly RunTiming[]): { summary: SummaryRow[]; send_backs: string } {
  const ships = timings.filter((t) => t.kind === "ship");
  const summary = [
    ...byWorkflow(timings, "build", (t) => (t.openStages.has("build") ? null : (t.stages.get("build") ?? null))),
    ...byWorkflow(timings, "start→landed", (t) => t.total),
    summaryRow("ready→landed", present(ships.map((t) => t.toLanded))),
  ];
  const pushed = present(ships.map((t) => t.toPushed));
  if (pushed.length > 0) summary.push(summaryRow("landed→pushed", pushed));
  const delivered = ships.filter((t) => t.toReady !== null || t.sendBacks > 0);
  const sentBack = delivered.filter((t) => t.sendBacks > 0);
  const total = delivered.reduce((sum, t) => sum + t.sendBacks, 0);
  const rate = delivered.length > 0 ? `${Math.round((100 * sentBack.length) / delivered.length)}%` : "-";
  const resumed = delivered.reduce((sum, t) => sum + t.resumed, 0);
  const how = total > 0 ? `: ${causeCounts(delivered.flatMap((t) => t.sendBackCauses))}; ${resumed} came back in the worker's own session` : "";
  return { summary, send_backs: `${sentBack.length} of ${delivered.length} delivered ship runs sent back (${rate}); ${total} send-backs${how}` };
}

/** "verify.sent_back 3, run.conflict_nudged 2": each cause with its count, most first, then by name. */
function causeCounts(causes: readonly string[]): string {
  const counts = new Map<string, number>();
  for (const cause of causes) counts.set(cause, (counts.get(cause) ?? 0) + 1);
  return [...counts.entries()]
    .toSorted(([a, x], [b, y]) => y - x || a.localeCompare(b))
    .map(([cause, n]) => `${cause} ${n}`)
    .join(", ");
}

/**
 * Paths in HOTSPOT_MIN or more conflict send-backs of the project's runs in the window (`run.conflict_nudged`'s
 * files), most first: each wants a merge rule (a `.gitattributes` union, or a file regenerated after the merge),
 * as Signal's ui/budgets/*.kb has. Null when none.
 */
function conflictHotspots(db: Db, runs: readonly string[], since: number): string | null {
  if (runs.length === 0) return null;
  const rows = db
    .query(
      `SELECT f.value AS path, COUNT(*) AS n FROM events e, json_each(json_extract(e.payload, '$.files')) f
       WHERE e.kind = 'run.conflict_nudged' AND e.ts >= ?1 AND e.run_id IN (SELECT value FROM json_each(?2))
       GROUP BY f.value HAVING n >= ?3 ORDER BY n DESC, path LIMIT ?4`,
    )
    .all(since, JSON.stringify(runs), HOTSPOT_MIN, MAX_HOTSPOTS) as { path: string; n: number }[];
  if (rows.length === 0) return null;
  return `${rows.map((r) => `${r.path} ${r.n}`).join(", ")}: each conflicted in ${HOTSPOT_MIN} or more send-backs; give it a merge rule (.gitattributes merge=union, or regenerate it after the merge)`;
}

/** Each backlog task's title, by id: how timings and cost rows name a task. */
export function taskTitles(db: Db): Map<string, string> {
  const tasks = readSnapshot(db, "backlog")?.tasks ?? [];
  return new Map(tasks.map((t) => [t.id, normalizedTitle(t)]));
}

function clip(text: string): string {
  return text.length > TITLE_CHARS ? `${text.slice(0, TITLE_CHARS - 1)}…` : text;
}

/** One table row per run: every row has the same keys, so it prints as one TOON table. */
function taskRow(t: RunTiming, stageColumns: readonly string[], withPush: boolean, title: string, withPanel = false): Record<string, string | number> {
  const row: Record<string, string | number> = { task: t.task, title: clip(title), workflow: t.workflow, state: t.state };
  for (const stage of stageColumns) {
    const ms = t.stages.get(stage);
    row[stage] = ms === undefined ? "-" : `${formatDuration(ms)}${t.openStages.has(stage) ? "+" : ""}`;
  }
  row.to_ready = formatDuration(t.toReady);
  row.to_landed = formatDuration(t.toLanded);
  if (withPush) row.to_pushed = formatDuration(t.toPushed);
  row.send_backs = t.sendBacks;
  if (withPanel) row.panel = formatDuration(t.panel);
  row.total = formatDuration(t.total);
  return row;
}

export interface TimingsReport {
  window: { project: string; since: string; kind: string };
  tasks: Record<string, string | number>[];
  summary: SummaryRow[];
  send_backs: string;
  /** Whether the design panel pays off (src/panel/report.ts); only when a design round settled in the window. */
  design_panel?: DesignPanelReport;
  /** Per lens, whether the review panel of a change pays off (src/panel/report.ts); only when such a round settled in the window. */
  review_panel?: ReviewPanelReport;
  /** How often a verify reused a pass at the same tree (docs/notes/2026-11-25-skip-a-batch-z7.md); only when a verify finished in the window. */
  verify_reuse?: string;
  /** Paths that keep conflicting (docs/notes/2026-12-02-fewer-send-backs-uv.md); only when some did. */
  conflict_hotspots?: string;
  gaps: string[];
}

/** "3 of 40 verifies reused a pass (8%), skipping 37m of steps"; null when none finished. */
function verifyReuseLine(db: Db, project: string, since: number): string | null {
  const { finished, reused, savedMs } = reuseTally(db, project, since);
  if (finished === 0) return null;
  return `${reused} of ${finished} verifies reused a pass (${Math.round((100 * reused) / finished)}%), skipping ${formatDuration(savedMs)} of steps`;
}

export function timingsReport(ctx: ReadCtx, project: string, sinceText: string, kind: string | null): TimingsReport {
  if (!getProject(ctx.db, project)) throw new FlowrynError("not_found", `no project ${project}`, "flowryn project list");
  if (kind !== null && !(KINDS as readonly string[]).includes(kind)) throw new FlowrynError("bad_args", `--kind ${kind} is not a task kind`, KINDS.join(" or "));
  const since = parseSince(sinceText, ctx.now);
  const gaps: string[] = [];
  const runs = runsInWindow(ctx.db, project, kind, since, gaps);
  const pushes = runs.length > 0 ? pushTimes(ctx.db, project, firstSeqAtOrAfter(ctx.db, since), gaps) : [];
  const timings = runs.map((r) => timeRun(r, runEvents(ctx.db, r.run), pushes, ctx.now));
  const seen = new Set(timings.flatMap((t) => [...t.stages.keys()]));
  const stageColumns = [...STAGE_ORDER.filter((s) => seen.has(s)), ...[...seen].filter((s) => !STAGE_ORDER.includes(s)).toSorted()];
  const withPush = timings.some((t) => t.toPushed !== null);
  const named = taskTitles(ctx.db);
  const { summary, send_backs } = summarize(timings);
  if (!withPush) gaps.push(`no ${PUSHED_KIND} events: landed→pushed is left out`);
  // Design panels read only ship tasks' designs; a scout-only report has none to count.
  const designPanel = kind === "scout" ? null : designPanelReport(ctx.db, project, since);
  const reviewPanel = kind === "scout" ? null : reviewPanelReport(ctx.db, project, since);
  const verifyReuse = verifyReuseLine(ctx.db, project, since);
  const hotspots = kind === "scout" ? null : conflictHotspots(ctx.db, runs.map((r) => r.run), since);
  return {
    window: { project, since: sinceText, kind: kind ?? "all" },
    tasks: timings.map((t) => taskRow(t, stageColumns, withPush, named.get(t.task) ?? t.task, timings.some((r) => r.panel !== null))),
    summary,
    send_backs,
    ...(designPanel ? { design_panel: designPanel } : {}),
    ...(reviewPanel ? { review_panel: reviewPanel } : {}),
    ...(verifyReuse ? { verify_reuse: verifyReuse } : {}),
    ...(hotspots ? { conflict_hotspots: hotspots } : {}),
    gaps,
  };
}

const timingsVerb: VerbSpec = {
  name: "timings",
  summary: "How long a project's work took, per run and as medians: each stage, to ready, to landed, to pushed, send-backs",
  positionals: [{ name: "project", required: true, help: "project id", complete: "project" }],
  flags: {
    since: { type: "string", help: "the window: 7d, 24h, 90m or YYYY-MM-DD (default 7d)", placeholder: "window" },
    kind: { type: "string", help: "only ship or scout tasks (default both)", placeholder: "kind" },
  },
  kind: "read",
  roles: ["leader", "reader", "human"],
  scope: { kind: "project", arg: "project" },
  read(ctx, args) {
    const report = timingsReport(ctx, stringArg(args, "project")!, stringArg(args, "since") ?? DEFAULT_SINCE, stringArg(args, "kind") ?? null);
    return { data: { ...report }, hints: ["flowryn show <task> --timeline", "flowryn stats --project <id>"] };
  },
};

export const TIMINGS_VERBS: VerbSpec[] = [timingsVerb];
