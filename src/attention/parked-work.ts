import type { Db } from "../db/db.ts";
import { appendEvent } from "../db/events.ts";
import { readSnapshot } from "../journal/snapshot.ts";
import type { BacklogTask } from "../journal/tasks-axi.ts";
import { prEvidence } from "../lifecycle/delivery.ts";
import { isDropped } from "../lifecycle/drop.ts";
import { heldBy, heldRuns, landedResumeTask, resumeNoteOf, resumeTaskOf } from "../lifecycle/hold.ts";
import { blockersOf, hasLanded } from "../lifecycle/plans.ts";
import { cancelledResume, queuedWork } from "../lifecycle/queue-view.ts";
import { isTerminal, taskTitle } from "../lifecycle/runs.ts";
import { ageLabel } from "../util/age.ts";
import { sanitizeLine } from "../util/sanitize.ts";
import { findOpenItem, openItem, resolveItem } from "./items.ts";

/**
 * Parked work beside free worker slots (docs/notes/2026-12-03-a-free-worker-gf.md): tasks the leader paused sit
 * outside every ready list, so nothing pointed the leader back at them once they could go on. One parked_idle item
 * lists the pauses ready to resume while worker slots are free; the newest parked.idle event remembers what it said.
 * A cancel or hold with no resume condition is a stop and is never listed; a pause still blocked is not either.
 */

const PARKED_IDLE_EVENT = "parked.idle";
const CLEARED_EVENT = "parked.idle_cleared";
const NOTHING_READY = "nothing ready to resume";
const MORE_READY = "more parked work ready to resume";

export interface ParkedTask {
  taskId: string;
  title: string;
  how: "cancelled" | "held";
  since: number;
  /** The stored reason; it starts with the resume condition. */
  reason: string;
  /** The command that brings it back. */
  resume: string;
  /** A held task's red PR checks as last read ("PR checks red at <head>: <checks>"), else null: they raise no item while held. */
  checks: string | null;
}

/** A leader park before its blockers are checked. */
interface Park extends ParkedTask {
  note: string;
  /** Its backlog blockers that have not landed. */
  waits: readonly string[];
}

/** Who asked for the run's newest cancel. */
function cancelledBy(db: Db, runId: string): string | null {
  const row = db.query("SELECT requested_by FROM operations WHERE run_id = ?1 AND kind = 'cancel' ORDER BY created_at DESC, rowid DESC LIMIT 1").get(runId) as {
    requested_by: string;
  } | null;
  return row?.requested_by ?? null;
}

function leaderCancelled(db: Db): Park[] {
  const out: Park[] = [];
  for (const q of queuedWork(db)) {
    // Only a cancel's park: a decision's, a watch's or a failure's hold has its own way back.
    const resume = q.status === "held" ? cancelledResume(db, q, q.project) : null;
    const note = resumeNoteOf(q.hold?.reason ?? null);
    if (resume === null || note === null) continue;
    const run = db.query("SELECT id, ended_at FROM runs WHERE task_id = ?1 ORDER BY started_at DESC, rowid DESC LIMIT 1").get(q.id) as { id: string; ended_at: number | null } | null;
    if (!run || run.ended_at === null || cancelledBy(db, run.id) !== "leader") continue;
    out.push({ taskId: q.id, title: q.title, how: "cancelled", since: run.ended_at, reason: q.hold!.reason!, note, resume, checks: null, waits: q.waits });
  }
  return out;
}

function leaderHeld(db: Db, backlog: BacklogTask[] | null): Park[] {
  const out: Park[] = [];
  for (const r of heldRuns(db)) {
    const note = resumeNoteOf(r.held_reason);
    if (isTerminal(r.state) || note === null || heldBy(db, r.id) !== "leader") continue;
    const task = backlog?.find((t) => t.id === r.task_id);
    const waits = task ? blockersOf(task).filter((dep) => !hasLanded(db, dep, backlog)) : [];
    const resume = landedResumeTask(db, r, backlog) === null ? `flowryn release ${r.task_id} --body-file -` : `flowryn release ${r.task_id} (no body: Flowryn tells it to merge main)`;
    out.push({ taskId: r.task_id, title: taskTitle(db, r.task_id), how: "held", since: r.held_at!, reason: r.held_reason!, note, resume, checks: redChecks(db, r.id), waits });
  }
  return out;
}

/** The run's PR checks as last read, when they were red. */
function redChecks(db: Db, runId: string): string | null {
  const pr = prEvidence(db, runId);
  return pr?.checks?.state === "red" ? `PR checks red at ${pr.head.slice(0, 8)}: ${pr.checks.red.join(", ")}` : null;
}

/**
 * Whether nothing holds the pause any more: no backlog blocker still to land, no open decision on its task, and a
 * `task:<id>` resume condition landed (or dropped: it can no longer happen, so the leader decides). A condition in
 * words cannot be checked, so it counts; the item quotes it.
 */
function ready(db: Db, park: Park, backlog: BacklogTask[] | null): boolean {
  if (park.waits.length > 0) return false;
  if (db.query("SELECT 1 FROM decisions WHERE task_id = ?1 AND state = 'open' LIMIT 1").get(park.taskId)) return false;
  const waitsFor = resumeTaskOf(park.note);
  return waitsFor === null || hasLanded(db, waitsFor, backlog) || isDropped(db, waitsFor);
}

/** Tasks the leader paused at least `minAgeMs` ago that are ready to resume, newest first; a task in both lists counts once, as cancelled. */
export function resumableParks(db: Db, now: number, minAgeMs: number): ParkedTask[] {
  const backlog = readSnapshot(db, "backlog")?.tasks ?? null;
  const cancelled = leaderCancelled(db);
  const seen = new Set(cancelled.map((p) => p.taskId));
  return [...cancelled, ...leaderHeld(db, backlog).filter((p) => !seen.has(p.taskId))]
    .filter((p) => now - p.since >= minAgeMs && ready(db, p, backlog))
    .toSorted((a, b) => b.since - a.since || a.taskId.localeCompare(b.taskId))
    .map(({ taskId, title, how, since, reason, resume, checks }) => ({ taskId, title, how, since, reason, resume, checks }));
}

interface LastRaise {
  /** The pauses it listed (pauseKey); null when a clearing came after it or its payload cannot be read. */
  pauses: string[] | null;
  at: number;
}

/** The newest parked.idle event, or null when none was ever raised. */
function lastRaise(db: Db): LastRaise | null {
  const raised = db.query("SELECT seq, ts, payload FROM events WHERE kind = ?1 ORDER BY seq DESC LIMIT 1").get(PARKED_IDLE_EVENT) as {
    seq: number;
    ts: number;
    payload: string;
  } | null;
  if (!raised) return null;
  const cleared = db.query("SELECT 1 FROM events WHERE kind = ?1 AND seq > ?2 LIMIT 1").get(CLEARED_EVENT, raised.seq) !== null;
  return { pauses: cleared ? null : pausesOf(raised.payload), at: raised.ts };
}

function pausesOf(payload: string): string[] | null {
  try {
    const pauses = (JSON.parse(payload) as { pauses?: unknown }).pauses;
    return Array.isArray(pauses) && pauses.every((t) => typeof t === "string") ? pauses : null;
  } catch {
    return null;
  }
}

/** One pause of a task: re-parking the same task makes a new one. */
function pauseKey(park: ParkedTask): string {
  return `${park.taskId}@${park.since}`;
}

function line(parked: readonly ParkedTask[], free: number, cap: number, now: number): string {
  const each = parked.map((p) => {
    const checks = p.checks === null ? "" : `; ${sanitizeLine(p.checks, 120)}`;
    return `[${p.taskId}] ${sanitizeLine(p.title, 80)} (${p.how} ${ageLabel(now, p.since)} ago: ${sanitizeLine(p.reason, 160)}${checks}) → ${p.resume}`;
  });
  return `${parked.length} parked task(s) ready to resume while ${free} of ${cap} worker slots are free: ${each.join("; ")}`;
}

/** Whether a pass has anything to do: a free slot, an open item, or a report an empty set would clear. */
export function parkedWorkDue(db: Db, unleasedSlots: number): boolean {
  return unleasedSlots > 0 || findOpenItem(db, "parked_idle", null) !== null || (lastRaise(db)?.pauses ?? null) !== null;
}

export interface ParkedWorkInput {
  /** resumableParks' list. */
  parked: readonly ParkedTask[];
  /** Free worker slots; 0 while the host check holds grants. */
  free: number;
  cap: number;
  now: number;
  /** After a raise, how long news waits before the next one. */
  quietMs: number;
}

/**
 * One pass of the rule; call inside a transaction. Nothing ready: an open item closes and the report clears
 * (parked.idle_cleared), so the same tasks ready again later are news. Otherwise an item opens only when a pause not
 * in the last report is ready (a task paused again is a new pause), a slot is free and the last raise is at least quietMs old; it lists every ready task
 * and replaces an open one. An unchanged or shrinking set, more free slots, or a full pool raise nothing, so a
 * dismissal holds until something new is ready.
 */
export function syncParkedWork(db: Db, input: ParkedWorkInput): { opened: string | null; resolved: number } {
  const { parked, free, cap, now, quietMs } = input;
  const open = findOpenItem(db, "parked_idle", null);
  const tasks = parked.map((p) => p.taskId).toSorted();
  const pauses = parked.map(pauseKey).toSorted();
  const last = lastRaise(db);
  if (tasks.length === 0) {
    const resolved = open ? resolveItem(db, open.id, NOTHING_READY, now) : 0;
    if (open || last?.pauses) appendEvent(db, { source: "daemon", kind: CLEARED_EVENT, payload: { item: open?.id ?? null, why: NOTHING_READY }, ts: now });
    return { opened: null, resolved };
  }
  const reported = last?.pauses ?? [];
  const news = pauses.some((key) => !reported.includes(key));
  const quiet = last !== null && now - last.at < quietMs;
  if (!news || free <= 0 || quiet) return { opened: null, resolved: 0 };
  let resolved = 0;
  if (open) {
    resolved = resolveItem(db, open.id, MORE_READY, now);
    appendEvent(db, { source: "daemon", kind: CLEARED_EVENT, payload: { item: open.id, why: MORE_READY }, ts: now });
  }
  const event = appendEvent(db, { source: "daemon", kind: PARKED_IDLE_EVENT, payload: { tasks, pauses, free, cap }, ts: now });
  return { opened: openItem(db, { kind: "parked_idle", eventSeq: event.seq, line: line(parked, free, cap, now), now }), resolved };
}
