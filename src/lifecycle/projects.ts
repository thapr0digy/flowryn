import { existsSync, realpathSync } from "node:fs";
import { basename, isAbsolute } from "node:path";
import { FlowrynError } from "../api/errors.ts";
import { appendEvent, type EventSource } from "../db/events.ts";
import type { Db } from "../db/db.ts";
import { boolArg, intArg, stringArg, type Args, type HandlerCtx, type VerbSpec } from "../api/verbs.ts";
import { slugify } from "./ids.ts";
import { defaultAutonomy, workflowFor } from "../config/workflows.ts";
import type { FlowrynConfig } from "../config/config.ts";
import { lensFor, projectScopeById, requireInScope } from "../leader/scope.ts";
import { normalizeRemote } from "../config/accounts.ts";
import { relinkWorktrees } from "./relink.ts";
import { landingMode, verifyConfig } from "../verify/config.ts";
import { suggestProjectVerify } from "../verify/recommended.ts";

export const DELIVERY_MODES = ["no-mistakes", "direct-PR", "local-only"] as const;
export const HARNESSES = ["claude", "pi"] as const;
export const AUTONOMY = ["plan", "manual"] as const;
/**
 * What a project holds: code, or notes (docs/notes/2026-10-30-notes-projects-non-8d.md):
 * prose in any git repository, a remote optional, always delivered locally,
 * its tasks running the draft workflow unless told otherwise.
 */
export const PROJECT_KINDS = ["code", "notes"] as const;
export type ProjectKind = (typeof PROJECT_KINDS)[number];
/** The workflow a notes project's ships run unless --workflow names another. */
export const NOTES_WORKFLOW = "draft";
/** The workflow a new project of this kind, or one switched to it, runs unless --workflow names another. */
export function defaultWorkflow(kind: ProjectKind): string {
  return kind === "notes" ? NOTES_WORKFLOW : "fix";
}
/** The words `project set --yolo` and `--maintainability-scout` take. */
export const ON_OFF = ["on", "off"] as const;
const WORKFLOW_ID = /^[a-z][a-z0-9-]{0,31}$/;
export const PROJECT_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;

export interface ProjectRow {
  id: string;
  repo_url: string;
  path: string;
  default_branch: string;
  delivery_mode: (typeof DELIVERY_MODES)[number];
  yolo: number;
  priority: number;
  harness: (typeof HARNESSES)[number];
  workflow: string;
  autonomy: (typeof AUTONOMY)[number];
  kind: ProjectKind;
  /** 1 when the weekly maintainability scout runs here (src/leader/maintainability.ts); off by default. */
  maintainability_scout: number;
  /** Set by `project rm` (src/lifecycle/project-rm.ts): the row stays for history, and live work skips it. */
  removed_at?: number | null;
  removed_reason?: string | null;
}

function oneOf<T extends string>(value: string | undefined, allowed: readonly T[], flag: string): T | undefined {
  if (value === undefined) return undefined;
  if (!(allowed as readonly string[]).includes(value)) {
    throw new FlowrynError("invalid_project", `--${flag} must be one of ${allowed.join(", ")}`);
  }
  return value as T;
}

function priorityArg(args: Args): number | undefined {
  const value = intArg(args, "priority");
  if (value === undefined) return undefined;
  if (value < 0 || value > 4) throw new FlowrynError("invalid_project", "--priority must be 0 (highest) to 4");
  return value;
}

/** A project's workflow is what its ships run: one that exists and ends in the merge gate. */
function workflowArg(args: Args, config: FlowrynConfig): string | undefined {
  const value = stringArg(args, "workflow");
  if (value === undefined) return undefined;
  if (!WORKFLOW_ID.test(value)) throw new FlowrynError("invalid_project", "--workflow must be a workflow id such as fix or feature");
  try {
    workflowFor(config, value, "ship");
  } catch (error) {
    throw new FlowrynError("invalid_project", `--workflow: ${(error as Error).message}`);
  }
  return value;
}

function onOff(value: string | undefined, flag: string): number | undefined {
  if (value === undefined) return undefined;
  if (value === "on") return 1;
  if (value === "off") return 0;
  throw new FlowrynError("invalid_project", `--${flag} must be on or off`);
}

/** A notes project never pushes: its mode stays local-only. */
function requireNotesLocal(kind: ProjectKind, mode: ProjectRow["delivery_mode"], id: string): void {
  if (kind === "notes" && mode !== "local-only") {
    throw new FlowrynError("invalid_project", `project ${id} is a notes project, so its mode must be local-only`, "notes are delivered locally; register a code project to open pull requests");
  }
}

/** Any project, removed ones too: history (runs, plans, events) still resolves the project it named. */
export function getProject(db: Db, id: string): ProjectRow | null {
  return db.query("SELECT * FROM projects WHERE id = ?1").get(id) as ProjectRow | null;
}

/** A project new work may start on: registered and not removed. */
export function requireActiveProject(db: Db, id: string): ProjectRow {
  const project = getProject(db, id);
  if (!project) throw new FlowrynError("not_found", `no project ${id}`, "flowryn project list");
  if (project.removed_at != null) throw new FlowrynError("not_found", `project ${id} was removed`, "flowryn project list --all");
  return project;
}

/** Insert a project row and its event (call inside a transaction). */
export function insertProject(db: Db, row: ProjectRow): void {
  db.query(
    `INSERT INTO projects (id, repo_url, path, default_branch, delivery_mode, yolo, priority, harness, workflow, autonomy, kind, maintainability_scout)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)`,
  ).run(row.id, row.repo_url, row.path, row.default_branch, row.delivery_mode, row.yolo, row.priority, row.harness, row.workflow, row.autonomy, row.kind, row.maintainability_scout);
  appendEvent(db, { source: "cli", kind: "project.added", payload: { ...row } });
}

/** Each registered project's delivery mode, for the config checks that depend on it. */
export function deliveryModes(db: Db): Record<string, string> {
  const rows = db.query("SELECT id, delivery_mode FROM projects WHERE removed_at IS NULL").all() as { id: string; delivery_mode: string }[];
  return Object.fromEntries(rows.map((r) => [r.id, r.delivery_mode]));
}

/** A project no-mistakes delivers for: the doctor checks its config, and no-mistakes' lean settings exempt its own .claude/ and .mcp.json. */
export interface NmProject {
  id: string;
  path: string;
  default_branch: string;
}

/** Projects that deliver through no-mistakes: by their own mode, or by a task's override on a run that has not ended. */
export function noMistakesProjects(db: Db): NmProject[] {
  return db
    .query(
      `SELECT id, path, default_branch FROM projects
        WHERE removed_at IS NULL
          AND (delivery_mode = 'no-mistakes'
               OR id IN (SELECT p.project_id FROM task_policy p JOIN runs r ON r.task_id = p.task_id
                          WHERE p.delivery_mode = 'no-mistakes' AND r.state NOT IN ('landed', 'cleaned', 'failed', 'cancelled')))
        ORDER BY id`,
    )
    .all() as NmProject[];
}

/** Which tasks a mode follow looks at: one project's, or one task. */
export type ModeScope = { projectId: string } | { taskId: string };

export interface StaleTaskMode {
  task_id: string;
  project_id: string;
  stored: string;
  mode: ProjectRow["delivery_mode"];
}

/**
 * Ship tasks whose stored delivery mode is not their project's, with no
 * override (`dispatch --mode` keeps its reason in `mode_reason`) and no run
 * that has delivered: a delivered run keeps the mode it delivered under, so a
 * landing in flight is never reshaped (docs/notes/2026-12-09-a-task-s-55.md).
 */
export function staleTaskModes(db: Db, scope: ModeScope): StaleTaskMode[] {
  const [column, value] = "taskId" in scope ? ["tp.task_id", scope.taskId] : ["tp.project_id", scope.projectId];
  return db
    .query(
      `SELECT tp.task_id, tp.project_id, tp.delivery_mode AS stored, p.delivery_mode AS mode
         FROM task_policy tp JOIN projects p ON p.id = tp.project_id
        WHERE ${column} = ?1 AND tp.kind = 'ship' AND tp.mode_reason IS NULL AND tp.delivery_mode != p.delivery_mode
          AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.task_id = tp.task_id AND r.state IN ('ready', 'merging', 'landed', 'cleaned'))
        ORDER BY tp.task_id`,
    )
    .all(value) as StaleTaskMode[];
}

/**
 * A task with no override delivers by its project's mode as it is now, not as
 * it was when the task was filed. Brings each stale task in `scope` up to its
 * project's mode, one `task.mode_followed` event each (call inside a
 * transaction). Returns the task ids it changed.
 */
export function followProjectMode(db: Db, scope: ModeScope, by: "deliver" | "start" | "project set", now: number, source: EventSource): string[] {
  const stale = staleTaskModes(db, scope);
  for (const task of stale) {
    db.query("UPDATE task_policy SET delivery_mode = ?2 WHERE task_id = ?1").run(task.task_id, task.mode);
    appendEvent(db, { source, kind: "task.mode_followed", taskId: task.task_id, payload: { project: task.project_id, from: task.stored, to: task.mode, by }, ts: now });
  }
  return stale.map((task) => task.task_id);
}

/** The mode a run delivers by now: its project's when its task follows it, else the task's own. Reads only. */
export function deliveryModeNow(db: Db, run: { task_id: string; delivery_mode: string }): string {
  return staleTaskModes(db, { taskId: run.task_id })[0]?.mode ?? run.delivery_mode;
}

/**
 * A delivered local branch lands only on a local-only project, or under the task's own
 * override: a local delivery made before its project moved to a PR mode is refused at
 * the merge gate and stays ready (docs/notes/2026-12-09-a-task-s-55.md).
 */
export function requireLocalLanding(db: Db, taskId: string): void {
  const row = db
    .query("SELECT tp.project_id, tp.mode_reason, p.delivery_mode AS mode FROM task_policy tp JOIN projects p ON p.id = tp.project_id WHERE tp.task_id = ?1")
    .get(taskId) as { project_id: string; mode_reason: string | null; mode: ProjectRow["delivery_mode"] } | null;
  if (!row || row.mode === "local-only" || row.mode_reason !== null) return;
  throw new FlowrynError("delivery_refused", `${taskId} delivered a local branch but ${row.project_id} now ships through ${row.mode}`, `send it back so it delivers a PR: flowryn decline ${taskId}`);
}

/** The projects live work runs on; `removed: true` adds the ones `project rm` removed. */
export function listProjects(db: Db, opts: { removed?: boolean } = {}): ProjectRow[] {
  const where = opts.removed ? "" : "WHERE removed_at IS NULL ";
  return db.query(`SELECT * FROM projects ${where}ORDER BY priority, id`).all() as ProjectRow[];
}

function projectView(p: ProjectRow): Record<string, unknown> {
  return {
    id: p.id,
    kind: p.kind,
    path: p.path,
    repo: p.repo_url || "-",
    branch: p.default_branch,
    mode: p.delivery_mode,
    yolo: p.yolo ? "on" : "off",
    priority: p.priority,
    harness: p.harness,
    workflow: p.workflow,
    autonomy: p.autonomy,
    maintainability_scout: p.maintainability_scout ? "on" : "off",
  };
}

export interface RepoFacts {
  path: string;
  repoUrl: string | null;
  defaultBranch: string | null;
}

async function git(ctx: HandlerCtx, cwd: string, args: string[]): Promise<string | null> {
  const result = await ctx.runTool("git", ["-C", cwd, ...args]);
  return result.exitCode === 0 ? result.stdout.trim() : null;
}

/** Read what git knows about a checkout: its top level, origin URL and default branch. */
export async function inspectRepo(ctx: HandlerCtx, rawPath: string): Promise<RepoFacts> {
  if (!isAbsolute(rawPath)) throw new FlowrynError("invalid_project", "project path must be absolute");
  if (!existsSync(rawPath)) throw new FlowrynError("invalid_project", `no such directory: ${rawPath}`);
  const path = realpathSync(rawPath);
  const top = await git(ctx, path, ["rev-parse", "--show-toplevel"]);
  if (!top) throw new FlowrynError("invalid_project", `${path} is not a git checkout`);
  if (realpathSync(top) !== path) {
    throw new FlowrynError("invalid_project", `${path} is inside the checkout ${top}; register the top level`, `flowryn project add ${top}`);
  }
  const repoUrl = await git(ctx, path, ["remote", "get-url", "origin"]);
  const originHead = await git(ctx, path, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]);
  const defaultBranch = originHead ? originHead.replace(/^origin\//, "") : await git(ctx, path, ["symbolic-ref", "--short", "HEAD"]);
  return { path, repoUrl, defaultBranch };
}

const projectAdd: VerbSpec = {
  name: "project add",
  summary: "Register a repository checkout as a project",
  positionals: [{ name: "path", required: true, help: "absolute path of the primary checkout" }],
  flags: {
    id: { type: "string", help: "project id (default: the directory name)" },
    "repo-url": { type: "string", help: "remote URL (default: origin)", placeholder: "url" },
    "default-branch": { type: "string", help: "default branch (default: origin/HEAD)", placeholder: "branch" },
    mode: { type: "string", help: "delivery mode: no-mistakes, direct-PR or local-only", placeholder: "mode", values: DELIVERY_MODES },
    yolo: { type: "boolean", help: "merge green, non-sensitive work without a human record" },
    priority: { type: "int", help: "0 (highest) to 4; default 2", placeholder: "n" },
    harness: { type: "string", help: "worker harness: claude or pi", placeholder: "harness", values: HARNESSES },
    workflow: { type: "string", help: "its ships' workflow: fix (default), feature, feature-ui (with review and visual QA), auto (no design gate), or one from [workflows]", placeholder: "workflow", complete: "workflow" },
    autonomy: { type: "string", help: "plan (phases start by themselves once their blockers land) or manual; default [autonomy]", placeholder: "mode", values: AUTONOMY },
    kind: { type: "string", help: "code (default) or notes: prose in any git repository, delivered locally through the draft workflow", placeholder: "kind", values: PROJECT_KINDS },
  },
  kind: "mutation",
  roles: ["leader", "human"],
  scope: { kind: "self" },
  prepare: (ctx, args) => inspectRepo(ctx, stringArg(args, "path")!),
  apply(ctx, args, prepared) {
    const facts = prepared as RepoFacts;
    const id = stringArg(args, "id") ?? slugify(basename(facts.path), 6);
    if (!PROJECT_ID.test(id)) throw new FlowrynError("invalid_project", "--id must be lowercase letters, digits and dashes");
    const existing = getProject(ctx.db, id);
    if (existing) throw new FlowrynError("already_exists", existing.removed_at != null ? `project ${id} was removed; its id stays taken by its history` : `project ${id} already exists`, existing.removed_at != null ? "pass another --id" : `flowryn project set ${id} ...`);
    const byPath = ctx.db.query("SELECT id FROM projects WHERE path = ?1 AND removed_at IS NULL").get(facts.path) as { id: string } | null;
    if (byPath) throw new FlowrynError("already_exists", `${facts.path} is already project ${byPath.id}`);
    const kind = oneOf(stringArg(args, "kind"), PROJECT_KINDS, "kind") ?? "code";
    const mode = oneOf(stringArg(args, "mode"), DELIVERY_MODES, "mode") ?? (kind === "notes" ? "local-only" : "no-mistakes");
    requireNotesLocal(kind, mode, id);
    landingMode(ctx.config(), id, mode);
    const repoUrl = stringArg(args, "repo-url") ?? facts.repoUrl ?? "";
    if (repoUrl === "" && mode !== "local-only") {
      throw new FlowrynError("invalid_project", `${facts.path} has no origin remote`, "pass --repo-url, or --mode local-only (or --kind notes)");
    }
    const defaultBranch = stringArg(args, "default-branch") ?? facts.defaultBranch;
    if (!defaultBranch) throw new FlowrynError("invalid_project", "cannot tell the default branch", "pass --default-branch <branch>");
    const row: ProjectRow = {
      id,
      repo_url: repoUrl,
      path: facts.path,
      default_branch: defaultBranch,
      delivery_mode: mode,
      yolo: boolArg(args, "yolo") ? 1 : 0,
      priority: priorityArg(args) ?? 2,
      harness: oneOf(stringArg(args, "harness"), HARNESSES, "harness") ?? "claude",
      workflow: workflowArg(args, ctx.config()) ?? defaultWorkflow(kind),
      autonomy: oneOf(stringArg(args, "autonomy"), AUTONOMY, "autonomy") ?? defaultAutonomy(ctx.config()),
      kind,
      maintainability_scout: 0,
    };
    insertProject(ctx.db, row);
    // A scoped leader registers only its own scope's projects; refusing rolls the insert back.
    requireInScope(ctx.config(), ctx.caller, projectScopeById(ctx.db, ctx.config(), id), `project ${id}`);
    // A code project with no verify steps yet gets the lean block for its stack; config.toml stays the user's to edit.
    if (kind === "code" && !verifyConfig(ctx.config(), id)) {
      const suggestion = suggestProjectVerify(row);
      return {
        data: { project: projectView(row), stack: suggestion.stacks.join(", ") || "unknown", verify_suggestion: suggestion.toml },
        hints: ["add verify_suggestion to config.toml, then reload: flowryn daemon restart", `flowryn project set ${id} --mode <mode>`],
      };
    }
    return { data: { project: projectView(row) }, hints: ["flowryn project list", `flowryn project set ${id} --mode <mode>`] };
  },
};

const SETTABLE: Record<string, keyof ProjectRow> = {
  mode: "delivery_mode",
  yolo: "yolo",
  priority: "priority",
  harness: "harness",
  workflow: "workflow",
  autonomy: "autonomy",
  "default-branch": "default_branch",
  "repo-url": "repo_url",
  kind: "kind",
  "maintainability-scout": "maintainability_scout",
};

const projectSet: VerbSpec = {
  name: "project set",
  summary: "Change a project's kind, delivery mode, yolo posture, priority, defaults, weekly maintainability scout or checkout path",
  positionals: [{ name: "id", required: true, help: "project id", complete: "project" }],
  flags: {
    mode: { type: "string", help: "no-mistakes, direct-PR or local-only", placeholder: "mode", values: DELIVERY_MODES },
    yolo: { type: "string", help: "on or off", placeholder: "on|off", values: ON_OFF },
    priority: { type: "int", help: "0 (highest) to 4", placeholder: "n" },
    harness: { type: "string", help: "claude or pi", placeholder: "harness", values: HARNESSES },
    workflow: { type: "string", help: "its ships' workflow: fix, feature, feature-ui (with review and visual QA), auto (no design gate), or one from [workflows]", placeholder: "workflow", complete: "workflow" },
    autonomy: { type: "string", help: "plan or manual", placeholder: "mode", values: AUTONOMY },
    "default-branch": { type: "string", help: "default branch", placeholder: "branch" },
    "repo-url": { type: "string", help: "remote URL", placeholder: "url" },
    kind: { type: "string", help: "code or notes (notes: local-only); a change of kind resets the workflow to fix or draft unless --workflow names one", placeholder: "kind", values: PROJECT_KINDS },
    "maintainability-scout": { type: "string", help: "on or off: the weekly maintainability scout, and the fix ships it files, run here (default off)", placeholder: "on|off", values: ON_OFF },
    path: { type: "string", help: "the checkout's new absolute path after you moved it; relinks every task worktree (run it again to retry)", placeholder: "path" },
  },
  kind: "mutation",
  roles: ["leader", "human"],
  scope: { kind: "project", arg: "id" },
  async prepare(ctx, args) {
    const path = stringArg(args, "path");
    return path === undefined ? null : await inspectRepo(ctx, path);
  },
  apply(ctx, args, prepared) {
    const id = stringArg(args, "id")!;
    const current = requireActiveProject(ctx.db, id);
    const updates: Partial<ProjectRow> = {};
    const moved = prepared as RepoFacts | null;
    if (moved) updates.path = moved.path;
    const mode = oneOf(stringArg(args, "mode"), DELIVERY_MODES, "mode");
    if (mode) updates.delivery_mode = mode;
    const yolo = onOff(stringArg(args, "yolo"), "yolo");
    if (yolo !== undefined) updates.yolo = yolo;
    const scout = onOff(stringArg(args, "maintainability-scout"), "maintainability-scout");
    if (scout !== undefined) updates.maintainability_scout = scout;
    const priority = priorityArg(args);
    if (priority !== undefined) updates.priority = priority;
    const harness = oneOf(stringArg(args, "harness"), HARNESSES, "harness");
    if (harness) updates.harness = harness;
    const workflow = workflowArg(args, ctx.config());
    if (workflow) updates.workflow = workflow;
    const autonomy = oneOf(stringArg(args, "autonomy"), AUTONOMY, "autonomy");
    if (autonomy) updates.autonomy = autonomy;
    const branch = stringArg(args, "default-branch");
    if (branch) updates.default_branch = branch;
    const repoUrl = stringArg(args, "repo-url");
    if (repoUrl) updates.repo_url = repoUrl;
    const kind = oneOf(stringArg(args, "kind"), PROJECT_KINDS, "kind");
    if (kind) {
      updates.kind = kind;
      if (kind !== current.kind && !workflow) updates.workflow = defaultWorkflow(kind);
    }
    const changed = Object.entries(updates).filter(([key, value]) => current[key as keyof ProjectRow] !== value);
    if (Object.keys(updates).length === 0) {
      throw new FlowrynError("bad_args", "nothing to change", `flags: ${[...Object.keys(SETTABLE), "path"].map((f) => `--${f}`).join(" ")}`);
    }
    const next = { ...current, ...updates };
    if (moved) requireSameRepository(ctx.db, next, moved);
    requireNotesLocal(next.kind, next.delivery_mode, id);
    landingMode(ctx.config(), id, next.delivery_mode);
    if (next.repo_url === "" && next.delivery_mode !== "local-only") {
      throw new FlowrynError("invalid_project", `project ${id} has no remote, so its mode must stay local-only`, "pass --repo-url too");
    }
    const columns = new Set<string>([...Object.values(SETTABLE), "path"]);
    const scopeBefore = moved ? projectScopeById(ctx.db, ctx.config(), id) : null;
    for (const [column, value] of changed) {
      // Column names come from SETTABLE (and path), never from input; values are bound parameters.
      if (!columns.has(column)) throw new Error(`refusing to update unexpected column ${column}`);
      ctx.db.query(`UPDATE projects SET ${column} = ?2 WHERE id = ?1`).run(id, value as string | number);
    }
    // A new path may match another scope's [scopes] paths: refusing rolls the update back.
    if (moved && projectScopeById(ctx.db, ctx.config(), id) !== scopeBefore) {
      throw new FlowrynError("invalid_project", `${moved.path} is outside project ${id}'s scope ${scopeBefore ?? "(none)"}`, `add its folder to [scopes.${scopeBefore ?? "<scope>"}] paths, or set [projects.${id}] scope`);
    }
    appendEvent(ctx.db, {
      source: "cli",
      kind: "project.updated",
      payload: { id, changes: Object.fromEntries(changed.map(([key, value]) => [key, { from: current[key as keyof ProjectRow], to: value }])) },
    });
    const data: Record<string, unknown> = { project: projectView(next), changed: changed.map(([key]) => key) };
    // --mode, changed or restated, brings the project's undelivered tasks without an override up to it.
    if (mode) data.followed = followProjectMode(ctx.db, { projectId: id }, "project set", ctx.now(), "cli");
    if (moved) data.relink = { from: current.path, to: moved.path };
    return { data, hints: ["flowryn project list"] };
  },
  /** After the new path is committed: relink the project's worktrees to it (idempotent, so a replay or a rerun retries). */
  async settle(ctx, result) {
    const relink = result.data.relink as { from: string; to: string } | undefined;
    if (!relink) return result;
    const project = (result.data.project as { id: string }).id;
    const outcome = await relinkWorktrees(ctx, project, relink.to, relink.from !== relink.to);
    const hints = [...(result.hints ?? [])];
    if (outcome.worktrees.some((w) => w.result === "failed")) hints.unshift(`fix what failed, then flowryn project set ${project} --path ${relink.to} again`);
    for (const live of outcome.live) hints.push(`${live.task}'s worker still has the old path in its sandbox: flowryn cancel ${live.task}, then flowryn resume ${live.task}`);
    return { ...result, data: { ...result.data, worktrees: outcome.worktrees, live: outcome.live.map((l) => l.task) }, hints };
  },
};

/** A new path for a project must be the same repository: the origin its remote will be (this call's --repo-url, else the stored one), and no other project's checkout. */
function requireSameRepository(db: Db, project: ProjectRow, moved: RepoFacts): void {
  const other = db.query("SELECT id FROM projects WHERE path = ?1 AND id != ?2 AND removed_at IS NULL").get(moved.path, project.id) as { id: string } | null;
  if (other) throw new FlowrynError("already_exists", `${moved.path} is already project ${other.id}`);
  if (project.repo_url !== "" && moved.repoUrl && normalizeRemote(moved.repoUrl) !== normalizeRemote(project.repo_url)) {
    throw new FlowrynError("invalid_project", `${moved.path}'s origin is ${moved.repoUrl}, not project ${project.id}'s ${project.repo_url}`, "give the path of the same repository's checkout");
  }
}

const projectList: VerbSpec = {
  name: "project list",
  summary: "List registered projects",
  positionals: [],
  flags: {
    all: { type: "boolean", help: "removed projects too" },
  },
  kind: "read",
  roles: ["leader", "reader", "human"],
  scope: { kind: "list" },
  read(ctx, args) {
    const lens = lensFor(ctx.db, ctx.config, ctx.caller.scope);
    const all = boolArg(args, "all");
    const projects = listProjects(ctx.db, { removed: all })
      .filter((p) => lens.project(p.id))
      .map((p) => ({
      id: p.id,
      kind: p.kind,
      mode: p.delivery_mode,
      yolo: p.yolo ? "on" : "off",
      priority: p.priority,
      harness: p.harness,
      maintainability_scout: p.maintainability_scout ? "on" : "off",
      branch: p.default_branch,
      path: p.path,
      ...(all ? { removed: p.removed_at != null ? new Date(p.removed_at).toISOString() : "-" } : {}),
    }));
    return { data: { projects }, hints: projects.length === 0 ? ["flowryn project add <path>"] : ["flowryn project set <id> --mode <mode>"] };
  },
};

export const PROJECT_VERBS: VerbSpec[] = [projectAdd, projectSet, projectList];
