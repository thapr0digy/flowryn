import { existsSync } from "node:fs";
import { findOpenItem } from "../attention/items.ts";
import type { Db } from "../db/db.ts";
import { normalizedTitle } from "../journal/diff.ts";
import { readSnapshot } from "../journal/snapshot.ts";
import type { BacklogTask } from "../journal/tasks-axi.ts";
import { blockersOf, hasLanded, phaseOfTask, shownPhase } from "./plans.ts";
import { getProject } from "./projects.ts";
import { openRunForTask } from "./runs.ts";
import { phaseReadiness } from "./stacks.ts";
import { blockerLabel, watchOfTask } from "./watches.ts";

/**
 * Queued work: what fleet, show, the board and the briefing all mean by
 * "Queued", so their lists and counts agree. A task is queued when the
 * backlog snapshot has it Queued, it is not a standalone decision's task
 * (those belong to `flowryn decision list`) or a watch's (the waiting task
 * shows it in words), and it has no open run (a run
 * that started before the snapshot caught up is in flight, not queued).
 * Hand-added backlog tasks with no Flowryn policy count too.
 */

export type QueuedStatus = "ready" | "waiting" | "held";

export interface QueuedTask {
  id: string;
  title: string;
  kind: string;
  project: string;
  priority: number | null;
  /** When it was filed (its policy row, else local midnight of the backlog's created date); null when neither says. */
  createdAt: number | null;
  /** The backlog's created date (YYYY-MM-DD) when that is all there is: the age is then day-precise. */
  createdDay: string | null;
  status: QueuedStatus;
  /** on | off | "on (autonomy off)" | - (hand-added: Flowryn did not file it). */
  auto: string;
  blockedBy: string[];
  /** The blockers that have not landed yet. */
  waits: string[];
  /** The same, as the user reads them: a watch's event ("PR #112 to merge") in place of its task id. */
  waitLabels: string[];
  hold: BacklogTask["hold"];
  /** What starts it: a command, "starts by itself", "unhold", or "-". */
  next: string;
  /** flowryn | imported | backlog (hand-added). */
  filed: "flowryn" | "imported" | "backlog";
  importSource: string | null;
  /** The plan phase it is, when it is one. */
  plan: { id: string; phase: number; of: number; title: string } | null;
  body: string;
  /** The task's policy, when Flowryn filed it. */
  policy: QueuedPolicy | null;
}

export interface QueuedPolicy {
  project_id: string;
  kind: string;
  delivery_mode: string;
  mode_reason: string | null;
  workflow: string;
  auto: number;
  created_at: number;
  import_source: string | null;
  base_branch: string | null;
}

const STATUS_RANK: Record<QueuedStatus, number> = { ready: 0, waiting: 1, held: 2 };

function policyOf(db: Db, taskId: string): QueuedPolicy | null {
  return db
    .query("SELECT project_id, kind, delivery_mode, mode_reason, workflow, auto, created_at, import_source, base_branch FROM task_policy WHERE task_id = ?1")
    .get(taskId) as QueuedPolicy | null;
}

const DAY_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;

/** A backlog date is a local calendar day (tasks-axi writes the local date), not UTC midnight. */
function createdOf(policy: QueuedPolicy | null, task: BacklogTask): { at: number | null; day: string | null } {
  if (policy) return { at: policy.created_at, day: null };
  const day = task.created ? DAY_ONLY.exec(task.created) : null;
  if (!day) return { at: null, day: null };
  return { at: new Date(Number(day[1]), Number(day[2]) - 1, Number(day[3])).getTime(), day: task.created };
}

function hasAnyRun(db: Db, taskId: string): boolean {
  return db.query("SELECT 1 FROM runs WHERE task_id = ?1 LIMIT 1").get(taskId) !== null;
}

function isQueued(db: Db, task: BacklogTask): boolean {
  // A dropped task leaves the queue at once, before the journal's rm reaches the backlog snapshot.
  return (
    task.state === "queued" &&
    task.kind !== "decision" &&
    task.kind !== "watch" &&
    watchOfTask(db, task.id) === null &&
    openRunForTask(db, task.id) === null &&
    db.query("SELECT 1 FROM drops WHERE task_id = ?1").get(task.id) === null
  );
}

/** One queued backlog task, described. */
function describe(db: Db, task: BacklogTask, backlog: BacklogTask[]): QueuedTask {
  const policy = policyOf(db, task.id);
  const phase = phaseOfTask(db, task.id);
  const project = policy ? policy.project_id : (task.repo ?? "-");
  const blockedBy = blockersOf(task);
  const waits = blockedBy.filter((dep) => !hasLanded(db, dep, backlog));
  // A stacked plan's phase is ready once all but one blocker landed and that one delivered its PR (src/lifecycle/stacks.ts);
  // a phase whose blocker the leader holds, or whose touches overlap a running sibling's, waits on it, landed or not.
  const readiness = phase === null ? null : phaseReadiness(db, task.id, backlog, JSON.parse(phase.blocked_by) as string[]);
  const phaseWait = readiness && !readiness.ready && (readiness.held || readiness.overlap) ? readiness.waiting[0] : undefined;
  if (phaseWait && !waits.includes(phaseWait)) waits.push(phaseWait);
  const stacks = waits.length > 0 && readiness?.ready === true;
  const status: QueuedStatus = task.hold ? "held" : waits.length > 0 && !stacks ? "waiting" : "ready";
  // The scheduler's own rule (autoDispatch): an approved plan's phase with auto on and no run ever, in a project whose autonomy is plan.
  const autonomous = policy !== null && policy.auto === 1 && getProject(db, project)?.autonomy === "plan";
  const startsByItself = autonomous && phase !== null && phase.plan_state === "approved" && !hasAnyRun(db, task.id);
  const created = createdOf(policy, task);
  const auto = policy === null ? "-" : policy.auto === 0 ? "off" : autonomous ? "on" : "on (autonomy off)";
  return {
    id: task.id,
    title: normalizedTitle(task),
    kind: policy?.kind ?? task.kind ?? "-",
    project,
    priority: task.priority,
    createdAt: created.at,
    createdDay: created.day,
    status,
    auto,
    blockedBy,
    waits,
    waitLabels: waits.map((dep) => blockerLabel(db, dep)),
    hold: task.hold,
    next: nextStep(db, task, policy, status, startsByItself, project),
    filed: policy === null ? "backlog" : policy.import_source ? "imported" : "flowryn",
    importSource: policy?.import_source ?? null,
    plan: phase ? { id: phase.plan_id, phase: shownPhase(phase).no, of: shownPhase(phase).of, title: phase.plan_title } : null,
    body: task.body,
    policy,
  };
}

/**
 * What brings back a task parked by a cancel: `flowryn resume` while its run's worktree stands (it unholds the task
 * and restarts the worker in place), else a fresh dispatch, since resume refuses a cleaned run. Null for any other
 * hold (a failure's park, a decision's or a watch's), whose next step stays "unhold".
 */
export function cancelledResume(db: Db, task: Pick<BacklogTask, "id" | "hold">, project: string): string | null {
  if (task.hold?.kind !== "parked") return null;
  const latest = db.query("SELECT state, cleanup, worktree_path FROM runs WHERE task_id = ?1 ORDER BY started_at DESC, rowid DESC LIMIT 1").get(task.id) as {
    state: string;
    cleanup: string | null;
    worktree_path: string;
  } | null;
  if (latest === null) return null;
  const cancelled = latest.state === "cancelled" || (latest.state === "cleaned" && task.hold.reason?.startsWith("cancelled:") === true);
  if (!cancelled) return null;
  return latest.state === "cancelled" && latest.cleanup !== "done" && existsSync(latest.worktree_path) ? `flowryn resume ${task.id}` : `flowryn dispatch ${project} --task ${task.id}`;
}

function nextStep(db: Db, task: BacklogTask, policy: QueuedPolicy | null, status: QueuedStatus, startsByItself: boolean, project: string): string {
  const taskId = task.id;
  if (status === "held") return cancelledResume(db, task, project) ?? "unhold";
  // A hand-added task has no Flowryn policy, so dispatch --task cannot start it.
  if (policy === null) return "-";
  if (status === "waiting") return startsByItself ? "starts when unblocked" : "dispatch when unblocked";
  if (!startsByItself) return `flowryn dispatch ${project} --task ${taskId}`;
  const blocked = findOpenItem(db, "phase_blocked", taskId);
  return blocked ? `cannot start (${blocked.id})` : "starts by itself";
}

function byStatusPriorityAge(a: QueuedTask, b: QueuedTask): number {
  return (
    STATUS_RANK[a.status] - STATUS_RANK[b.status] ||
    (a.priority ?? 99) - (b.priority ?? 99) ||
    (a.createdAt ?? Number.MAX_SAFE_INTEGER) - (b.createdAt ?? Number.MAX_SAFE_INTEGER) ||
    a.id.localeCompare(b.id)
  );
}

/** Every queued task: ready first, then waiting, then held; within each, by priority then age. */
export function queuedWork(db: Db): QueuedTask[] {
  const backlog = readSnapshot(db, "backlog")?.tasks ?? [];
  return backlog.filter((t) => isQueued(db, t)).map((t) => describe(db, t, backlog)).toSorted(byStatusPriorityAge);
}

/** One task, when it is queued; null otherwise. */
export function queuedTask(db: Db, taskId: string): QueuedTask | null {
  const backlog = readSnapshot(db, "backlog")?.tasks ?? [];
  const task = backlog.find((t) => t.id === taskId);
  return task && isQueued(db, task) ? describe(db, task, backlog) : null;
}

/** "3 (1 ready, 1 waiting, 1 held)", leaving out zero parts; "0" for none. */
export function queuedSummary(queued: QueuedTask[]): string {
  if (queued.length === 0) return "0";
  const parts = (["ready", "waiting", "held"] as const).map((s) => [s, queued.filter((q) => q.status === s).length] as const).filter(([, n]) => n > 0);
  return `${queued.length} (${parts.map(([s, n]) => `${n} ${s}`).join(", ")})`;
}

/** How long it has been queued: "4m", "2h", "3d"; for a day-precise backlog date, "today" or whole days. */
export function queuedAge(now: number, q: QueuedTask, age: (now: number, since: number) => string): string {
  if (q.createdAt === null) return "-";
  if (q.createdDay === null) return age(now, q.createdAt);
  const today = new Date(now);
  const days = Math.round((new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime() - q.createdAt) / 86_400_000);
  return days <= 0 ? "today" : `${days}d`;
}

/** The fleet's and board's `waits` cell: the unlanded blockers, the hold, or "-". */
export function waitsCell(q: QueuedTask): string {
  if (q.status === "held") return [q.hold?.kind, q.hold?.reason].filter((s) => s).join(": ") || "held";
  return q.waitLabels.length > 0 ? q.waitLabels.join(", ") : "-";
}
