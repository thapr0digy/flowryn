import type { Db } from "../db/db.ts";
import { appendEvent } from "../db/events.ts";
import { heldRuns } from "../lifecycle/hold.ts";
import { cancelledResume, queuedWork } from "../lifecycle/queue-view.ts";
import { isTerminal, taskTitle } from "../lifecycle/runs.ts";
import { ageLabel } from "../util/age.ts";
import { sanitizeLine } from "../util/sanitize.ts";
import { findOpenItem, openItem, resolveItem } from "./items.ts";

/**
 * Parked work beside free worker slots (docs/notes/2026-12-03-a-free-worker-gf.md): tasks the leader cancelled or
 * held sit outside every ready list, so nothing pointed the leader back at them once capacity freed up. One
 * parked_idle item lists them while worker slots are free; the newest parked.idle event remembers what it said.
 */

const PARKED_IDLE_EVENT = "parked.idle";
const CLEARED_EVENT = "parked.idle_cleared";

export interface ParkedTask {
  taskId: string;
  title: string;
  how: "cancelled" | "held";
  since: number;
  reason: string | null;
  /** The command that brings it back. */
  resume: string;
}

/** Who asked for the run's newest cancel. */
function cancelledBy(db: Db, runId: string): string | null {
  const row = db.query("SELECT requested_by FROM operations WHERE run_id = ?1 AND kind = 'cancel' ORDER BY created_at DESC, rowid DESC LIMIT 1").get(runId) as {
    requested_by: string;
  } | null;
  return row?.requested_by ?? null;
}

/** Who held the run, from its newest run.held event; an event without `by` counts as nobody's. */
function heldBy(db: Db, runId: string): string | null {
  const row = db.query("SELECT json_extract(payload, '$.by') AS by FROM events WHERE run_id = ?1 AND kind = 'run.held' ORDER BY seq DESC LIMIT 1").get(runId) as {
    by: string | null;
  } | null;
  return row?.by ?? null;
}

function leaderCancelled(db: Db): ParkedTask[] {
  const out: ParkedTask[] = [];
  for (const q of queuedWork(db)) {
    // Only a cancel's park: a decision's, a watch's or a failure's hold has its own way back.
    const resume = q.status === "held" ? cancelledResume(db, q, q.project) : null;
    if (resume === null) continue;
    const run = db.query("SELECT id, ended_at FROM runs WHERE task_id = ?1 ORDER BY started_at DESC, rowid DESC LIMIT 1").get(q.id) as { id: string; ended_at: number | null } | null;
    if (!run || run.ended_at === null || cancelledBy(db, run.id) !== "leader") continue;
    out.push({ taskId: q.id, title: q.title, how: "cancelled", since: run.ended_at, reason: q.hold?.reason ?? null, resume });
  }
  return out;
}

function leaderHeld(db: Db): ParkedTask[] {
  return heldRuns(db)
    .filter((r) => !isTerminal(r.state) && heldBy(db, r.id) === "leader")
    .map((r) => ({ taskId: r.task_id, title: taskTitle(db, r.task_id), how: "held" as const, since: r.held_at!, reason: r.held_reason, resume: `flowryn release ${r.task_id} --body-file -` }));
}

/** Tasks the leader cancelled or held at least `minAgeMs` ago, newest first; a task in both lists counts once, as cancelled. */
export function parkedByLeader(db: Db, now: number, minAgeMs: number): ParkedTask[] {
  const cancelled = leaderCancelled(db);
  const seen = new Set(cancelled.map((p) => p.taskId));
  return [...cancelled, ...leaderHeld(db).filter((p) => !seen.has(p.taskId))]
    .filter((p) => now - p.since >= minAgeMs)
    .toSorted((a, b) => b.since - a.since || a.taskId.localeCompare(b.taskId));
}

interface Reported {
  tasks: string[];
  free: number;
}

/** What the newest parked.idle event reported; null when none did, a clearing came after it, or its payload cannot be read. */
function lastReported(db: Db): Reported | null {
  const row = db.query("SELECT kind, payload FROM events WHERE kind IN (?1, ?2) ORDER BY seq DESC LIMIT 1").get(PARKED_IDLE_EVENT, CLEARED_EVENT) as {
    kind: string;
    payload: string;
  } | null;
  if (!row || row.kind === CLEARED_EVENT) return null;
  try {
    const payload = JSON.parse(row.payload) as Partial<Reported>;
    return Array.isArray(payload.tasks) && typeof payload.free === "number" ? { tasks: payload.tasks, free: payload.free } : null;
  } catch {
    return null;
  }
}

function sameTasks(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((id, i) => id === b[i]);
}

function line(parked: readonly ParkedTask[], free: number, cap: number, now: number): string {
  const each = parked.map((p) => {
    const why = p.reason ? `: ${sanitizeLine(p.reason, 160)}` : "";
    return `[${p.taskId}] ${sanitizeLine(p.title, 80)} (${p.how} ${ageLabel(now, p.since)} ago${why}) → ${p.resume}`;
  });
  return `${parked.length} parked task(s) while ${free} of ${cap} worker slots are free: ${each.join("; ")}`;
}

/** Whether a pass has anything to do: with every worker slot leased and no item open, nothing opens or closes. */
export function parkedWorkDue(db: Db, unleasedSlots: number): boolean {
  return unleasedSlots > 0 || findOpenItem(db, "parked_idle", null) !== null;
}

export interface ParkedWorkInput {
  /** parkedByLeader's list. */
  parked: readonly ParkedTask[];
  /** Free worker slots; 0 while the host check holds grants. */
  free: number;
  cap: number;
  now: number;
}

/**
 * One pass of the rule; call inside a transaction. An open item whose task set no longer matches the last report
 * closes. A new one opens when something is parked, a worker slot is free, and the set differs from the last report
 * or more slots are free than it said: so a dismissal holds until one of those changes, and a full pool closes
 * nothing. A set that changed with nothing opened clears the report (parked.idle_cleared), so the same tasks parked
 * again later are news again.
 */
export function syncParkedWork(db: Db, input: ParkedWorkInput): { opened: string | null; resolved: number } {
  const { parked, free, cap, now } = input;
  const open = findOpenItem(db, "parked_idle", null);
  const tasks = parked.map((p) => p.taskId).toSorted();
  const last = lastReported(db);
  const changed = last === null || !sameTasks(tasks, last.tasks);
  if (open && !changed) return { opened: null, resolved: 0 };
  const opens = tasks.length > 0 && free > 0 && (changed || free > (last?.free ?? 0));
  const why = tasks.length === 0 ? "nothing parked" : "parked set changed";
  let resolved = 0;
  if (open) {
    resolved = resolveItem(db, open.id, why, now);
    appendEvent(db, { source: "daemon", kind: CLEARED_EVENT, payload: { item: open.id, why }, ts: now });
  } else if (changed && last !== null && !opens) {
    appendEvent(db, { source: "daemon", kind: CLEARED_EVENT, payload: { item: null, why }, ts: now });
  }
  if (!opens) return { opened: null, resolved };
  const event = appendEvent(db, { source: "daemon", kind: PARKED_IDLE_EVENT, payload: { tasks, free, cap }, ts: now });
  return { opened: openItem(db, { kind: "parked_idle", eventSeq: event.seq, line: line(parked, free, cap, now), now }), resolved };
}
