import { openItem, resolveItem, type ItemKind } from "../attention/items.ts";
import type { FlowrynConfig } from "../config/config.ts";
import { githubConfig } from "../config/delivery.ts";
import type { SignalFixesConfig } from "../config/signal-fixes.ts";
import { tx, type Db } from "../db/db.ts";
import { appendEvent } from "../db/events.ts";
import { fixBrief, fixTitle, pickShips, type FixProject, type FixRow, type FixShip, type LedgerEntry, type OutsideReason, type Picked, type RuleInput } from "../leader/signal-fixes.ts";
import { projectRepo } from "../lifecycle/delivery.ts";
import { recordPlan } from "../lifecycle/plans.ts";
import { getProject, listProjects } from "../lifecycle/projects.ts";
import { sha256Hex } from "../util/hash.ts";
import { fixWorkflow, taskOpen } from "../verify/flake.ts";

/**
 * Filing Signal's fixable vulnerabilities as ships (docs/notes/2026-12-29-signal-s-fixable-yy.md), the
 * I/O half of the rule in src/leader/signal-fixes.ts. After each good read the watch
 * (src/signal/watch.ts) calls fileSignalFixes: every ship the rule picks becomes an approved
 * one-phase plan on the flaky-test path (recordPlan, the fix workflow), with its ledger rows and a
 * `signal_fix.filed` event in one transaction; then the outside and stuck lists settle their items.
 * `flowryn signal fixes` runs the same rule over the last read without filing (ruleInput, pickShips).
 */

export const SIGNAL_FILED_KIND = "signal_fix.filed";
export const SIGNAL_LISTED_KIND = "signal_fix.listed";
export const SIGNAL_CLEARED_KIND = "signal_fix.cleared";
export const SIGNAL_FILED_BY = "daemon (signal fixes)";

/** Every project with the key Signal's rows are matched on: its lower-case owner/name, or null with no GitHub repository. Filing and scoping both use it. */
export function fixProjects(db: Db, config: FlowrynConfig): FixProject[] {
  const webUrl = githubConfig(config).web_url;
  return listProjects(db).map((project) => {
    const ref = projectRepo(project, webUrl);
    return { id: project.id, repo: ref ? `${ref.owner}/${ref.repo}`.toLowerCase() : null, mode: project.delivery_mode };
  });
}

/** What the rule reads from the database: the projects, the ledger with each task's landing, and the projects with a Signal fix still open. */
export function ruleInput(db: Db, config: FlowrynConfig, settings: SignalFixesConfig, now: number): RuleInput {
  const projects = fixProjects(db, config);
  const ledger = db
    .query(
      `SELECT project_id, fix_key, to_version, task_id, filed_at,
         (SELECT MAX(ts) FROM events e WHERE e.kind = 'run.landed' AND e.task_id = s.task_id) AS landed_at
       FROM signal_fixes s ORDER BY id`,
    )
    .all() as LedgerEntry[];
  const openProjects = new Set<string>();
  const seen = new Set<string>();
  for (const entry of ledger) {
    if (seen.has(entry.task_id)) continue;
    seen.add(entry.task_id);
    if (taskOpen(db, entry.task_id)) openProjects.add(entry.project_id);
  }
  return { projects, ledger, openProjects, now, settings };
}

export interface FiledReport {
  filed: string[];
  picked: Picked;
}

/** One ship filed: its approved plan, ledger rows and event in one transaction. Returns its task id. */
function fileShip(db: Db, config: FlowrynConfig, settings: SignalFixesConfig, ship: FixShip, now: number): string {
  return tx(db, () => {
    const project = getProject(db, ship.project);
    if (!project) throw new Error(`project ${ship.project} is gone`);
    const title = fixTitle(ship);
    const workflow = fixWorkflow(config, project);
    const plan = recordPlan(db, { project, title, phases: [{ title, body: fixBrief(ship, settings), workflow, harness: null, after: null }], sourceTask: null, gateId: null, workflow, filedBy: SIGNAL_FILED_BY, state: "approved", now });
    const task = plan.phases[0]!.task_id;
    for (const pkg of ship.packages) {
      db.query(
        `INSERT INTO signal_fixes (project_id, fix_key, package, to_version, from_version, advisories, severity, major, signal_group, task_id, filed_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)`,
      ).run(project.id, pkg.key, pkg.package, pkg.to, pkg.from[0]!, JSON.stringify(pkg.advisories), pkg.severity, pkg.major ? 1 : 0, pkg.group, task, now);
    }
    appendEvent(db, {
      source: "daemon",
      kind: SIGNAL_FILED_KIND,
      taskId: task,
      payload: { plan: plan.id, project: project.id, repo: ship.repo, major: ship.major, packages: ship.packages.map((p) => ({ package: p.package, ecosystem: p.ecosystem, from: p.from[0], to: p.to })) },
      ts: now,
    });
    return task;
  });
}

/** After a good read: file what the rule picks, then settle the outside and stuck items. A ship that fails to file is logged and tried at the next read. */
export function fileSignalFixes(db: Db, config: FlowrynConfig, settings: SignalFixesConfig, rows: readonly FixRow[], now: number, log: (line: string) => void): FiledReport {
  const picked = pickShips(rows, ruleInput(db, config, settings, now));
  const filed: string[] = [];
  for (const ship of picked.ships) {
    try {
      const task = fileShip(db, config, settings, ship, now);
      filed.push(task);
      log(`signal: filed ${task} in ${ship.project}: ${ship.packages.map((p) => `${p.package} to ${p.to}`).join(", ")}`);
    } catch (error) {
      log(`signal: filing a fix in ${ship.project} failed, tried again at the next read: ${(error as Error).message}`);
    }
  }
  settleLists(db, picked, now);
  return { filed, picked };
}

// --- the outside and stuck items (rule 9: an item opens once per fact) ---------------------------

const OUTSIDE_WORDS: Record<OutsideReason, string> = {
  no_project: "no project",
  local_only: "local-only",
  skipped: "in skip_projects",
  pulls_unread: "pull requests not all read",
};

interface NewestItem {
  id: string;
  state: string;
  event_seq: number;
  hash: string | null;
}

/**
 * Bring one list's item to `entries` (sorted): an empty list clears the newest item (one
 * `signal_fix.cleared` event, and the item resolved if still open or presented); a list whose hash
 * is the newest uncleared item's changes nothing, whatever that item's state (a dismissed one stays
 * dismissed); any other list opens a new item with its own `signal_fix.listed` event and resolves an
 * open or presented one as replaced. A line is never rewritten. Call inside a transaction.
 */
function settleList(db: Db, kind: ItemKind, taskId: string | null, entries: readonly string[], line: string, now: number): void {
  const newest = db
    .query(
      `SELECT i.id, i.state, i.event_seq, json_extract(e.payload, '$.hash') AS hash
       FROM items i JOIN events e ON e.seq = i.event_seq
       WHERE i.kind = ?1 AND i.task_id IS ?2 AND e.kind = '${SIGNAL_LISTED_KIND}' ORDER BY i.event_seq DESC LIMIT 1`,
    )
    .get(kind, taskId) as NewestItem | null;
  const cleared = newest
    ? !!db.query(`SELECT 1 FROM events WHERE kind = '${SIGNAL_CLEARED_KIND}' AND json_extract(payload, '$.kind') = ?1 AND task_id IS ?2 AND seq > ?3 LIMIT 1`).get(kind, taskId, newest.event_seq)
    : true;
  const live = newest !== null && !cleared;
  if (entries.length === 0) {
    if (!live) return;
    appendEvent(db, { source: "daemon", kind: SIGNAL_CLEARED_KIND, taskId, payload: { kind }, ts: now });
    resolveItem(db, newest.id, "Signal no longer lists it", now);
    return;
  }
  const hash = sha256Hex(entries.join("\n"));
  if (live && newest.hash === hash) return;
  const event = appendEvent(db, { source: "daemon", kind: SIGNAL_LISTED_KIND, taskId, payload: { kind, hash, count: entries.length }, ts: now });
  if (newest) resolveItem(db, newest.id, "replaced", now);
  openItem(db, { kind, eventSeq: event.seq, line, taskId, now });
}

/** The outside list's item, and one stuck item per merged ship Signal still lists. */
function settleLists(db: Db, picked: Picked, now: number): void {
  tx(db, () => {
    const outside = picked.outside.map((o) => `${o.repo} (${OUTSIDE_WORDS[o.reason]})`);
    const outsideLine = `Signal fixes: ${outside.length} repositor${outside.length === 1 ? "y has" : "ies have"} fixable vulnerabilities Flowryn does not file: ${outside.join(", ")}; register a direct-PR or no-mistakes project for one to have it fixed, or leave it`;
    settleList(db, "signal_outside", null, outside, outsideLine, now);
    const listed = new Set<string>();
    for (const ship of picked.stuck) {
      listed.add(ship.task);
      const line = `Signal fix ${ship.task} (${ship.project}) merged over 48 h ago, but Signal still lists ${ship.packages.length === 1 ? "its upgrade" : `${ship.packages.length} of its upgrades`} unfixed: ${ship.packages.join(", ")}; check that main holds the upgrade and Signal's next dependency round`;
      settleList(db, "signal_fix_stuck", ship.task, ship.packages, line, now);
    }
    const shown = db.query("SELECT DISTINCT task_id FROM items WHERE kind = 'signal_fix_stuck' AND task_id IS NOT NULL").all() as { task_id: string }[];
    for (const { task_id } of shown) {
      if (!listed.has(task_id) && !picked.stuck_unknown.includes(task_id)) settleList(db, "signal_fix_stuck", task_id, [], "", now);
    }
  });
}
