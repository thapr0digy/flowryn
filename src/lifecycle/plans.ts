import { FlowrynError } from "../api/errors.ts";
import { ID as ACCOUNT_ID, resolveAccount } from "../config/accounts.ts";
import { checkModelName, checkPins } from "../config/model-choice.ts";
import { phaseKind } from "../config/workflows.ts";
import type { FlowrynConfig } from "../config/config.ts";
import type { Db } from "../db/db.ts";
import { getMeta, setMeta } from "../db/db.ts";
import { appendEvent } from "../db/events.ts";
import type { BacklogTask } from "../journal/tasks-axi.ts";
import { recordIntent } from "../journal/journal.ts";
import { readSnapshot } from "../journal/snapshot.ts";
import { sanitizeBlock } from "../util/sanitize.ts";
import { MAX_BACKLOG_BODY, mintTaskId } from "./ids.ts";
import type { ProjectRow } from "./projects.ts";
import { parseTouches } from "./touches.ts";

/**
 * Plans (design section 11): a phased feature is a plan, filed as ship tasks
 * chained with blocked-by. A plan is usually the output of a design stage, so
 * approving the design approves the plan: a plan a worker hands in with
 * `stage done --plan-file` waits (pending) on that review gate and reaches the
 * backlog only when a human channel passes it. A plan the leader files with
 * `flowryn plan` is approved as it is filed, like a dispatch. The phases of an
 * approved plan start by themselves once their blockers have landed (the
 * scheduler), never on an open PR.
 */

export interface PlanPhase {
  title: string;
  body: string;
  workflow: string | null;
  harness: "claude" | "pi" | null;
  /** The account the phase runs on (an `account:` line); null: resolved by the project's rules when it starts. */
  account?: string | null;
  /** The phase's own model and effort (`model:` and `effort:` lines); null: the plan's, else not chosen. */
  model?: string | null;
  effort?: string | null;
  /**
   * Earlier phases of the same plan this one waits for, by number; null: the one before it; []: none
   * (`after: none`). In a plan a design hands in, phase 1 is the design task and its first section is
   * phase 2; otherwise phase 1 is the first section (`recordPlan`).
   */
  after: number[] | null;
  /** The repo paths the phase expects to change (`touches:` globs, src/lifecycle/touches.ts); null: not declared. */
  touches?: string[] | null;
}

export interface PlanRow {
  id: string;
  project_id: string;
  title: string;
  state: "pending" | "approved" | "discarded" | "dropped";
  /** 1: a stacked plan (docs/notes/2026-10-27-stack-a-plan-4y.md): a phase may start on the open PR of the one task it still waits for. */
  stack: number;
  source_task: string | null;
  gate_id: string | null;
  filed_by: string;
  created_at: number;
  approved_at: number | null;
  approved_via: string | null;
  /** The design task's own touches (JSON array), on a plan a design handed in; null: not declared (absent in a home older than migration 75). */
  source_touches?: string | null;
}

export interface PhaseRow {
  plan_id: string;
  phase_no: number;
  task_id: string;
  title: string;
  body: string;
  workflow: string;
  harness: string | null;
  account: string | null;
  model: string | null;
  effort: string | null;
  blocked_by: string;
  /** JSON array of the phase's touches globs; null: not declared (absent in a home older than migration 75). */
  touches?: string | null;
}

export const MAX_PHASES = 20;
const MAX_PHASE_BODY = 64_000;
const MAX_TITLE = 120;
const DIRECTIVE = /^(workflow|harness|account|model|effort|after|touches):\s*(.+)$/i;
const WORKFLOW_ID = /^[a-z][a-z0-9-]{0,31}$/;
const STACK_LINE = /^stack:\s*(.*?)\s*$/i;
const TOUCHES_LINE = /^touches:\s*(.*?)\s*$/i;

function cleanTitle(heading: string): string {
  const title = heading.replace(/^phase\s+\d+\s*[:.\-–—]\s*/i, "").replace(/\s+/g, " ").trim();
  return title.length > MAX_TITLE ? `${title.slice(0, MAX_TITLE - 1).trimEnd()}…` : title;
}

/**
 * Parse a plan: an optional `# title`, then one `## <phase>` section per
 * phase. A section may start with `workflow: <id>`, `harness: claude|pi`,
 * `account: <id>`, `model: <model>`, `effort: <level>`, `after: <n>[, <n>]|none`
 * and `touches: <glob>[, <glob>]` lines; the rest is the phase's task. Each phase waits for
 * the one before it unless `after` says otherwise. A `stack: on` line before the first `##` stacks the plan;
 * a `touches:` line there declares the design task's own touches (a plan a design hands in).
 * Phase numbers are checked against the plan's numbering by `recordPlan`, which knows whether phase 1 is a design task.
 */
export function parsePlan(text: string): { title: string | null; phases: PlanPhase[]; stack: boolean; sourceTouches: string[] | null } {
  const lines = sanitizeBlock(text).split("\n");
  let title: string | null = null;
  let stack = false;
  let sourceTouches: string[] | null = null;
  const phases: PlanPhase[] = [];
  let current: { heading: string; lines: string[] } | null = null;
  const finish = () => {
    if (!current) return;
    const out: PlanPhase = { title: cleanTitle(current.heading), body: "", workflow: null, harness: null, account: null, model: null, effort: null, after: null, touches: null };
    const rest = [...current.lines];
    while (rest.length > 0 && rest[0]!.trim() === "") rest.shift();
    while (rest.length > 0) {
      const match = DIRECTIVE.exec(rest[0]!.trim());
      if (!match) break;
      rest.shift();
      const [, key, value] = match;
      const v = value!.trim();
      if (key!.toLowerCase() === "workflow") {
        if (!WORKFLOW_ID.test(v)) throw new FlowrynError("bad_args", `plan phase "${out.title}": workflow ${v} is not a workflow id`);
        out.workflow = v;
      } else if (key!.toLowerCase() === "harness") {
        if (v !== "claude" && v !== "pi") throw new FlowrynError("bad_args", `plan phase "${out.title}": harness must be claude or pi`);
        out.harness = v;
      } else if (key!.toLowerCase() === "account") {
        if (!ACCOUNT_ID.test(v)) throw new FlowrynError("bad_args", `plan phase "${out.title}": account ${v} is not an account id`);
        out.account = v;
      } else if (key!.toLowerCase() === "model") {
        out.model = checkModelName(v, `plan phase "${out.title}": model`);
      } else if (key!.toLowerCase() === "effort") {
        // Checked against the harness once the phase's account is known (checkPhaseAccounts).
        out.effort = v;
      } else if (key!.toLowerCase() === "touches") {
        out.touches = parseTouches(v, `plan phase "${out.title}"`);
      } else if (v.toLowerCase() === "none") {
        out.after = [];
      } else {
        const numbers = v.split(/[,\s]+/).filter(Boolean).map(Number);
        if (numbers.length === 0 || numbers.some((n) => !Number.isInteger(n) || n < 1)) throw new FlowrynError("bad_args", `plan phase "${out.title}": after takes phase numbers, such as after: 1, or none`);
        out.after = numbers;
      }
    }
    out.body = rest.join("\n").trim();
    if (out.title.length === 0) throw new FlowrynError("bad_args", "a plan phase needs a title after ##");
    if (out.body.length > MAX_PHASE_BODY) throw new FlowrynError("bad_args", `plan phase "${out.title}" is over ${MAX_PHASE_BODY} characters`);
    phases.push(out);
  };
  for (const line of lines) {
    const h2 = /^##\s+(.+?)\s*#*\s*$/.exec(line);
    const h1 = /^#\s+(.+?)\s*#*\s*$/.exec(line);
    if (h2) {
      finish();
      current = { heading: h2[1]!, lines: [] };
    } else if (h1 && !current && title === null) title = cleanTitle(h1[1]!);
    else if (current) current.lines.push(line);
    else {
      const stackLine = STACK_LINE.exec(line.trim());
      const touchesLine = TOUCHES_LINE.exec(line.trim());
      if (stackLine) {
        const v = stackLine[1]!.toLowerCase();
        if (v !== "on" && v !== "off") throw new FlowrynError("bad_args", `the plan's stack line takes on or off, not ${JSON.stringify(stackLine[1])}`);
        stack = v === "on";
      } else if (touchesLine) sourceTouches = parseTouches(touchesLine[1]!, "the plan's design task");
    }
  }
  finish();
  if (phases.length === 0) throw new FlowrynError("bad_args", "the plan has no phases: one ## section per phase");
  if (phases.length > MAX_PHASES) throw new FlowrynError("bad_args", `a plan holds at most ${MAX_PHASES} phases`);
  // The loosest bound (a design's plan, whose phase 1 is the design task); recordPlan checks the exact one.
  phases.forEach((p, i) => checkAfter(p, i, 1));
  return { title, phases, stack, sourceTouches };
}

/** A phase's `after` numbers name only earlier phases; `offset` is 1 when phase 1 is the design task the plan came from. */
function checkAfter(phase: PlanPhase, index: number, offset: number): void {
  for (const n of phase.after ?? []) {
    if (n > index + offset) throw new FlowrynError("bad_args", `plan phase "${phase.title}": after names phase ${n}, which is not an earlier phase${offset === 1 ? " (phase 1 is the design task, its first section phase 2)" : ""}`);
  }
}

/** 1 when phase 1 of the plan's numbering is the design task it came from (its first section is phase 2), else 0. */
export function planOffset(sourceTask: string | null): number {
  return sourceTask ? 1 : 0;
}

/** A phase's number and its plan's count in the numbering the user sees. */
export function shownPhase(phase: { phase_no: number; phases: number; source_task: string | null }): { no: number; of: number } {
  const offset = planOffset(phase.source_task);
  return { no: phase.phase_no + offset, of: phase.phases + offset };
}

/** The plan's nodes in the numbering the user sees: the design task (when there is one) then each phase. */
export interface PlanNode {
  no: number;
  task: string;
  /** Blockers inside the plan, as node numbers. */
  after: number[];
  touches: string[] | null;
}

export function planNodes(plan: Pick<PlanRow, "source_task" | "source_touches">, phases: PhaseRow[]): PlanNode[] {
  const offset = planOffset(plan.source_task);
  const nodes: PlanNode[] = plan.source_task ? [{ no: 1, task: plan.source_task, after: [], touches: plan.source_touches ? (JSON.parse(plan.source_touches) as string[]) : null }] : [];
  for (const phase of phases) nodes.push({ no: phase.phase_no + offset, task: phase.task_id, after: [], touches: phase.touches ? (JSON.parse(phase.touches) as string[]) : null });
  const noOf = new Map(nodes.map((n) => [n.task, n.no]));
  for (const phase of phases) {
    const node = nodes.find((n) => n.task === phase.task_id)!;
    node.after = (JSON.parse(phase.blocked_by) as string[]).map((t) => noOf.get(t)).filter((n): n is number => n !== undefined);
  }
  return nodes;
}

/** Each node's wave: 1 with no blocker in the plan, else one past its latest blocker's. Nodes run in number order, so blockers come first. */
export function planWaves(nodes: PlanNode[]): Map<number, number> {
  const wave = new Map<number, number>();
  for (const node of nodes) wave.set(node.no, 1 + Math.max(0, ...node.after.map((n) => wave.get(n) ?? 0)));
  return wave;
}

/** Each node's blockers in the plan, direct or not. Nodes run in number order, so blockers come first. */
export function planAncestors(nodes: PlanNode[]): Map<number, Set<number>> {
  const ancestors = new Map<number, Set<number>>();
  for (const node of nodes) {
    const set = new Set<number>();
    for (const n of node.after) {
      set.add(n);
      for (const a of ancestors.get(n) ?? []) set.add(a);
    }
    ancestors.set(node.no, set);
  }
  return ancestors;
}

/**
 * Pairs of nodes the plan lets run at once (neither waits, directly or not, for the other)
 * where either side declares no touches: nothing checks them for overlap.
 */
function unguardedPairs(nodes: PlanNode[]): [number, number][] {
  const ancestors = planAncestors(nodes);
  const pairs: [number, number][] = [];
  nodes.forEach((x, i) => {
    for (const y of nodes.slice(i + 1)) {
      if (ancestors.get(y.no)!.has(x.no) || ancestors.get(x.no)!.has(y.no)) continue;
      if (x.touches === null || y.touches === null) pairs.push([x.no, y.no]);
    }
  });
  return pairs;
}

/** The filing hint for a plan's unguarded pairs, or null when every pair that can run at once declares touches. */
export function unguardedHint(db: Db, planId: string): string | null {
  const plan = getPlan(db, planId);
  if (!plan) return null;
  const pairs = unguardedPairs(planNodes(plan, phasesOf(db, planId)));
  if (pairs.length === 0) return null;
  const shown = pairs.slice(0, 3).map(([a, b]) => `${a} and ${b}`).join(", ");
  const more = pairs.length > 3 ? ` (and ${pairs.length - 3} more)` : "";
  return `phases ${shown}${more} can run at once but do not both declare touches:, so nothing checks them for overlapping files`;
}

/** The next free plan id (`p<N>`), reserved as it is read. Call inside a transaction. */
export function nextPlanId(db: Db): string {
  const next = Number(getMeta(db, "next_plan_no") ?? "1");
  setMeta(db, "next_plan_no", String(next + 1));
  return `p${next}`;
}

/** Task ids already used or reserved: the policy table, the backlog, pending adds and plan phases. */
export function takenIds(db: Db): (id: string) => boolean {
  const ids = new Set<string>();
  // drops is included so a dropped task's id, gone from the backlog, is never re-minted.
  // decisions and watches are included so a pruned Done decision or watch task's id is never
  // re-minted: neither task has a task_policy row, and a Done task eventually drops out of the backlog.
  for (const row of db.query("SELECT task_id FROM task_policy UNION SELECT task_id FROM plan_phases UNION SELECT task_id FROM decisions UNION SELECT task_id FROM drops UNION SELECT task_id FROM watches").all() as { task_id: string }[]) ids.add(row.task_id);
  for (const task of readSnapshot(db, "backlog")?.tasks ?? []) ids.add(task.id);
  for (const row of db.query("SELECT task_id FROM intents WHERE state = 'pending' AND task_id IS NOT NULL").all() as { task_id: string }[]) ids.add(row.task_id);
  return (id) => ids.has(id);
}

export interface NewPlan {
  project: ProjectRow;
  title: string;
  phases: PlanPhase[];
  /** The design task the plan came from: phase 1 waits for it to land. */
  sourceTask: string | null;
  /** The design task's own touches (a `touches:` line before the first `##`); only with a sourceTask. */
  sourceTouches?: string[] | null;
  gateId: string | null;
  workflow: string;
  harness?: "claude" | "pi" | null;
  /** The phases' account (plan --account); a phase's own account: or harness: line wins. */
  account?: string | null;
  /** The phases' model and effort (plan --model/--effort); a phase's own lines win. */
  model?: string | null;
  effort?: string | null;
  /** A stacked plan: a phase may start on the open PR of the one task it still waits for. */
  stack?: boolean;
  /** Extra blockers phase 1 waits for (a dispatch with --blocked-by). */
  blockedBy?: string[];
  /** A dispatch's per-task delivery mode (cutover C3), carried into the plan.filed event. */
  override?: { mode: ProjectRow["delivery_mode"]; reason: string } | null;
  filedBy: string;
  state: "pending" | "approved";
  now: number;
}

/**
 * What a phase starts on: its account: line takes that account's own harness,
 * its harness: line that harness's account; otherwise the plan's account and
 * harness.
 */
function phaseAccount(phase: PlanPhase, plan: { account?: string | null; harness?: "claude" | "pi" | null }): { account: string | null; harness: "claude" | "pi" | null } {
  return {
    account: phase.account ?? (phase.harness ? null : (plan.account ?? null)),
    harness: phase.harness ?? (phase.account ? null : (plan.harness ?? null)),
  };
}

/** A phase's model and effort: its own lines, else the plan's. */
function phasePins(phase: PlanPhase, plan: { model?: string | null; effort?: string | null }): { model: string | null; effort: string | null } {
  return { model: phase.model ?? plan.model ?? null, effort: phase.effort ?? plan.effort ?? null };
}

/**
 * Each phase's account is checked at filing, so a phase outside the project's scope refuses now, not
 * when it would start; so are its model and effort, against that account (and again when it starts).
 */
export function checkPhaseAccounts(
  config: FlowrynConfig,
  project: ProjectRow,
  phases: PlanPhase[],
  plan: { account?: string | null; harness?: "claude" | "pi" | null; model?: string | null; effort?: string | null } = {},
): void {
  for (const phase of phases) checkPins(phasePins(phase, plan), resolveAccount(config, project, phaseAccount(phase, plan)), `plan phase "${phase.title}"`);
}

/** Record a plan and its phases (task ids minted now, so a replay names the same tasks). Call inside a transaction. */
export function recordPlan(db: Db, p: NewPlan): { id: string; phases: PhaseRow[] } {
  if (p.stack) checkStackable(p.project, p.override?.mode ?? p.project.delivery_mode);
  if (p.sourceTouches && !p.sourceTask) throw new FlowrynError("bad_args", "a touches: line before the first ## declares a design task's own touches; this plan has no design task, so put touches: in each phase");
  const offset = planOffset(p.sourceTask);
  p.phases.forEach((phase, i) => checkAfter(phase, i, offset));
  const id = nextPlanId(db);
  db.query("INSERT INTO plans (id, project_id, title, state, source_task, gate_id, filed_by, created_at, stack, source_touches) VALUES (?1, ?2, ?3, 'pending', ?4, ?5, ?6, ?7, ?8, ?9)").run(
    id,
    p.project.id,
    p.title,
    p.sourceTask,
    p.gateId,
    p.filedBy,
    p.now,
    p.stack ? 1 : 0,
    p.sourceTouches ? JSON.stringify(p.sourceTouches) : null,
  );
  const taken = takenIds(db);
  const minted: string[] = [];
  const rows: PhaseRow[] = [];
  // Phase n of the plan's numbering: the design task when offset is 1 and n is 1, else a minted section.
  const taskOf = (n: number): string => (offset === 1 && n === 1 ? p.sourceTask! : minted[n - 1 - offset]!);
  p.phases.forEach((phase, i) => {
    const taskId = mintTaskId(phase.title, (candidate) => taken(candidate) || minted.includes(candidate));
    minted.push(taskId);
    // after: none waits for no phase of the plan, but still for the blockers the plan was filed behind (dispatch --blocked-by).
    const deps = phase.after ? (phase.after.length > 0 ? phase.after.map(taskOf) : [...(p.blockedBy ?? [])]) : i > 0 ? [minted[i - 1]!] : [...(p.sourceTask ? [p.sourceTask] : []), ...(p.blockedBy ?? [])];
    const request = phaseAccount(phase, p);
    const pins = phasePins(phase, p);
    const row: PhaseRow = { plan_id: id, phase_no: i + 1, task_id: taskId, title: phase.title, body: phase.body.length > 0 ? phase.body : phase.title, workflow: phase.workflow ?? p.workflow, harness: request.harness, account: request.account, model: pins.model, effort: pins.effort, blocked_by: JSON.stringify([...new Set(deps)]), touches: phase.touches ? JSON.stringify(phase.touches) : null };
    db.query("INSERT INTO plan_phases (plan_id, phase_no, task_id, title, body, workflow, harness, blocked_by, account, model, effort, touches) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)").run(
      row.plan_id,
      row.phase_no,
      row.task_id,
      row.title,
      row.body,
      row.workflow,
      row.harness,
      row.blocked_by,
      row.account,
      row.model,
      row.effort,
      row.touches ?? null,
    );
    rows.push(row);
  });
  const touches = p.sourceTouches != null || rows.some((r) => r.touches !== null);
  appendEvent(db, { source: "cli", kind: "plan.filed", payload: { plan: id, project: p.project.id, phases: rows.map((r) => r.task_id), source: p.sourceTask, gate: p.gateId, by: p.filedBy, ...(p.stack ? { stack: true } : {}), ...(touches ? { touches: true } : {}), ...(p.override ? { mode: p.override.mode, mode_reason: p.override.reason } : {}) }, ts: p.now });
  if (p.state === "approved") approvePlan(db, id, p.filedBy, p.now);
  return { id, phases: rows };
}

/** A worker's plan, pending on its design's review gate. Call inside a transaction. */
export function fileWorkerPlan(db: Db, config: FlowrynConfig, p: { project: ProjectRow; sourceTask: string; gateId: string; phases: { title: string | null; phases: PlanPhase[]; stack?: boolean; sourceTouches?: string[] | null }; workflow: string; now: number }): string {
  checkPhaseAccounts(config, p.project, p.phases.phases);
  // A new plan for the same gate replaces an earlier one (a worker that ran stage done twice).
  discardPlansOfGate(db, p.gateId, p.now);
  return recordPlan(db, {
    project: p.project,
    title: p.phases.title ?? `Phases after ${p.sourceTask}`,
    phases: p.phases.phases,
    stack: p.phases.stack ?? false,
    sourceTask: p.sourceTask,
    sourceTouches: p.phases.sourceTouches ?? null,
    gateId: p.gateId,
    workflow: p.workflow,
    filedBy: `worker (${p.sourceTask})`,
    state: "pending",
    now: p.now,
  }).id;
}

/**
 * Approve a plan: its phases become ship tasks in Queued, each blocked by the
 * ones it waits for, with auto set so they start by themselves (design
 * section 11). Call inside a transaction.
 */
export function approvePlan(db: Db, planId: string, via: string, now: number): void {
  const plan = db.query("SELECT * FROM plans WHERE id = ?1").get(planId) as PlanRow | null;
  if (!plan || plan.state !== "pending") return;
  const project = db.query("SELECT * FROM projects WHERE id = ?1").get(plan.project_id) as ProjectRow | null;
  if (!project) throw new FlowrynError("not_found", `project ${plan.project_id} is gone`);
  db.query("UPDATE plans SET state = 'approved', approved_at = ?2, approved_via = ?3 WHERE id = ?1").run(planId, now, via);
  for (const phase of phasesOf(db, planId)) {
    // A phase of a scout workflow (the weekly corrections scout) is a scout: it ends in a report, not a merge.
    const kind = phaseKind(phase.workflow);
    db.query(
      `INSERT OR IGNORE INTO task_policy (task_id, project_id, kind, delivery_mode, yolo, sensitive, workflow, auto, created_at)
       VALUES (?1, ?2, ?3, ?4, ?5, 0, ?6, 1, ?7)`,
    ).run(phase.task_id, project.id, kind, project.delivery_mode, project.yolo, phase.workflow, now);
    const flags: Record<string, string | true | string[]> = { kind, repo: project.id, body: phase.body.slice(0, MAX_BACKLOG_BODY) };
    const deps = JSON.parse(phase.blocked_by) as string[];
    if (deps.length > 0) flags["blocked-by"] = deps;
    recordIntent(db, { file: "backlog", verb: "add", taskId: phase.task_id, positional: [phase.task_id, phase.title], flags, now });
  }
  appendEvent(db, { source: "cli", kind: "plan.approved", payload: { plan: planId, via }, ts: now });
}

/** Changes were requested on the gate a plan waited on: the plan goes with the design. Call inside a transaction. */
export function discardPlansOfGate(db: Db, gateId: string, now: number): number {
  const rows = db.query("SELECT id FROM plans WHERE gate_id = ?1 AND state = 'pending'").all(gateId) as { id: string }[];
  for (const row of rows) {
    db.query("UPDATE plans SET state = 'discarded' WHERE id = ?1").run(row.id);
    appendEvent(db, { source: "cli", kind: "plan.discarded", payload: { plan: row.id, gate: gateId }, ts: now });
  }
  return rows.length;
}

export function phasesOf(db: Db, planId: string): PhaseRow[] {
  return db.query("SELECT * FROM plan_phases WHERE plan_id = ?1 ORDER BY phase_no").all(planId) as PhaseRow[];
}

export function phaseOfTask(db: Db, taskId: string): (PhaseRow & { plan_title: string; plan_state: string; project_id: string; source_task: string | null; phases: number }) | null {
  return db
    .query(
      `SELECT ph.*, pl.title AS plan_title, pl.state AS plan_state, pl.project_id, pl.source_task,
              (SELECT MAX(x.phase_no) FROM plan_phases x WHERE x.plan_id = ph.plan_id) AS phases
       FROM plan_phases ph JOIN plans pl ON pl.id = ph.plan_id WHERE ph.task_id = ?1`,
    )
    .get(taskId) as (PhaseRow & { plan_title: string; plan_state: string; project_id: string; source_task: string | null; phases: number }) | null;
}

/**
 * What passing a gate would approve besides the stage: the pending plan it
 * carries, in one line ("plan p3, 2 phases: Cart API; Cart page"), or null.
 * Every gate prompt shows it, since approving the design approves the plan.
 */
export function pendingPlanLine(db: Db, gateId: string): string | null {
  const plan = db.query("SELECT id, stack FROM plans WHERE gate_id = ?1 AND state = 'pending'").get(gateId) as { id: string; stack: number } | null;
  if (!plan) return null;
  const phases = phasesOf(db, plan.id);
  const titles = phases.map((p) => p.title).join("; ");
  const count = `${phases.length} ${plan.stack ? "stacked " : ""}phase${phases.length === 1 ? "" : "s"}`;
  const immediate = phases.filter((p) => (JSON.parse(p.blocked_by) as string[]).length === 0).length;
  const when = plan.stack
    ? "start by themselves once the task before each delivers its PR"
    : immediate > 0
      ? `start by themselves: ${immediate === phases.length ? "all" : immediate} on approval${immediate === phases.length ? "" : ", the rest once their blockers land"}`
      : "start by themselves once this task lands";
  return `plan ${plan.id}, ${count} that ${when}: ${titles.length > 160 ? `${titles.slice(0, 159)}…` : titles}`;
}

/** Stacking stacks PRs: refused for work that lands locally (docs/notes/2026-10-27-stack-a-plan-4y.md). */
export function checkStackable(project: ProjectRow, mode: ProjectRow["delivery_mode"]): void {
  if (mode === "local-only") throw new FlowrynError("bad_args", `${project.id} ships local-only, which opens no PR to stack on; stack the plan only for a project that delivers PRs`);
}

export function getPlan(db: Db, id: string): PlanRow | null {
  return db.query("SELECT * FROM plans WHERE id = ?1").get(id) as PlanRow | null;
}

/**
 * Has a blocker landed? A task Flowryn ran has landed once its latest run is
 * cleaned (merge proven, then cleanup done; design section 11). Only the
 * latest run counts: a scout promoted to a ship keeps its cleaned scout run,
 * whose report landed, but the promotion starts the ship run in the same
 * transaction, so the task has landed only once that ship run lands. A task
 * Flowryn never ran has landed when the backlog shows it done; a watch
 * (src/lifecycle/watches.ts) as soon as it fires, before its done reaches
 * the backlog.
 */
export function hasLanded(db: Db, taskId: string, backlog: BacklogTask[] | null): boolean {
  if (db.query("SELECT 1 FROM watches WHERE task_id = ?1 AND state = 'fired'").get(taskId)) return true;
  const latest = db.query("SELECT state FROM runs WHERE task_id = ?1 ORDER BY started_at DESC, rowid DESC LIMIT 1").get(taskId) as { state: string } | null;
  if (latest) return latest.state === "cleaned";
  if (db.query("SELECT 1 FROM task_policy WHERE task_id = ?1").get(taskId)) return false;
  return (backlog ?? []).some((t) => t.id === taskId && t.state === "done");
}

/** The tasks a backlog task is blocked by: tasks-axi lists a dependency as `blocked-by:<id>`. */
export function blockersOf(task: BacklogTask): string[] {
  return task.deps.filter((d) => d.startsWith("blocked-by:")).map((d) => d.slice("blocked-by:".length)).filter((d) => d.length > 0);
}

/** The blockers a queued task still waits for: its backlog dependencies (your edits win), else the plan's. */
export function waitingOn(db: Db, taskId: string, backlog: BacklogTask[] | null, planDeps: string[]): string[] {
  const task = backlog?.find((t) => t.id === taskId);
  const deps = task ? blockersOf(task) : planDeps;
  return deps.filter((dep) => !hasLanded(db, dep, backlog));
}
