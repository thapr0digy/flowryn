import { FlowrynError } from "../api/errors.ts";
import { stringArg, type VerbSpec } from "../api/verbs.ts";
import { lastRaisedRunItem, openItem, resolveItem, resolveRunItems } from "../attention/items.ts";
import type { Db } from "../db/db.ts";
import { appendEvent } from "../db/events.ts";
import { signatureLabel, type FailureSignature } from "../forge/failure-signature.ts";
import type { BacklogTask } from "../journal/tasks-axi.ts";
import { heldBy, holdRun, releaseRun, rewordHold, storedHoldReason, withResumeNote } from "../lifecycle/hold.ts";
import { hasLanded, takenIds } from "../lifecycle/plans.ts";
import { getRunWithPolicy, isTerminal, TASK_ENDED, taskTitle, type RunWithPolicy } from "../lifecycle/runs.ts";
import { sendBack } from "../lifecycle/send-back.ts";
import type { ScopeLens } from "../leader/scope.ts";
import { workerSlot } from "../sched/pools.ts";
import { sanitizeLine } from "../util/sanitize.ts";
import { MAIN_CI_EVENT } from "../watch/main-ci.ts";

/**
 * A red check that is main's, not the PR's (docs/notes/2026-12-05-a-red-check-uq.md). Each red check's failure
 * signature (src/forge/failure-signature.ts) is kept in check_failures, per PR and for each project's main. A
 * signature also on main's latest red read, or on two open PRs that do not touch the paths it names, is a shared
 * failure, recorded once while open. Then:
 * - one shared_failure item asks the leader to file a fix ship and link it (`flowryn shared-failure link`), never
 *   two for one failure;
 * - a delivered PR whose only red checks are shared failures is held for them (by the daemon, `--until task:<fix>`
 *   once a fix is linked) with a checks_held info line, instead of a checks_red item that sends it back; a PR with
 *   a red check of its own is handled as before, and so is the linked fix's own PR red on the failure it fixes (one
 *   already held is released: releaseOwnFix);
 * - when the fix task lands (or main reads green again after the failure was on main), each held PR is released and
 *   sent back to merge origin/main, so its checks run again on the new head; a green run auto-merges as any
 *   delivery does. Holding never merges anything.
 * - after the fix, a PR head polled red before it landed predates it: it opens no new shared failure and does not count
 *   toward one; its PR is sent back once to merge origin/main (askMainMerge). Heads first seen after the fix that still
 *   fail the same way are a new shared failure.
 */

/** Who a shared failure's hold is recorded by: the daemon's own, released by it. */
export const SHARED_HOLD_BY = "daemon";
const RECORDED_EVENT = "shared_failure.recorded";
const FIXED_EVENT = "shared_failure.fixed";
const LINKED_EVENT = "shared_failure.linked";
const HELD_EVENT = "pr.checks_shared";
/** A PR's recorded red-check signatures changed (a new head, a new failure, or none any more). */
const FAILURES_EVENT = "pr.check_failures";
const RELEASED_EVENT = "run.shared_released";
const MAIN = "main";
const OPEN_RUN = `r.state NOT IN (${TASK_ENDED.map((s) => `'${s}'`).join(",")})`;
/** Fleet and briefing lines show at most this many shared failures. */
const MAX_LINES = 5;

/** A failed check's signature as one PR sees it: whether its diff touches a path the failure names. */
export interface RedCheckFailure extends FailureSignature {
  touched: boolean;
}

export interface SharedFailureRow {
  id: number;
  project_id: string;
  check_name: string;
  failure_key: string;
  lines: string;
  first_seen: number;
  fix_task: string | null;
  on_main: number;
  state: "open" | "fixed";
  fixed_at: number | null;
  fixed_by: string | null;
}

/** "sf3": how a shared failure is named in items, lines and verbs. */
export function sharedName(id: number): string {
  return `sf${id}`;
}

function parseShared(ref: string): number | null {
  const m = /^sf(\d+)$/.exec(ref.trim());
  return m ? Number(m[1]) : null;
}

function linesOf(row: Pick<SharedFailureRow, "lines">): string[] {
  try {
    const parsed = JSON.parse(row.lines) as unknown;
    return Array.isArray(parsed) ? parsed.filter((l): l is string => typeof l === "string") : [];
  } catch {
    return [];
  }
}

function labelOf(row: SharedFailureRow, width = 120): string {
  return signatureLabel({ check: row.check_name, lines: linesOf(row) }, width);
}

function getShared(db: Db, id: number): SharedFailureRow | null {
  return db.query("SELECT * FROM shared_failures WHERE id = ?1").get(id) as SharedFailureRow | null;
}

function openShared(db: Db, projectId: string, key: string): SharedFailureRow | null {
  return db.query("SELECT * FROM shared_failures WHERE project_id = ?1 AND failure_key = ?2 AND state = 'open'").get(projectId, key) as SharedFailureRow | null;
}

/** Record a red check's signature for a source; false when the same head, key and touch are recorded already. */
function upsertFailure(db: Db, source: string, projectId: string, runId: string | null, head: string, f: FailureSignature & { touched?: boolean }, now: number): boolean {
  const touched = f.touched ? 1 : 0;
  const same = db.query("SELECT 1 FROM check_failures WHERE source = ?1 AND check_name = ?2 AND head_sha = ?3 AND failure_key = ?4 AND touched = ?5").get(source, f.check, head, f.key, touched);
  if (same) return false;
  db.query(
    `INSERT INTO check_failures (source, check_name, project_id, run_id, head_sha, failure_key, lines, touched, seen_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
     ON CONFLICT(source, check_name) DO UPDATE SET project_id = excluded.project_id, run_id = excluded.run_id, head_sha = excluded.head_sha,
       failure_key = excluded.failure_key, lines = excluded.lines, touched = excluded.touched, seen_at = excluded.seen_at`,
  ).run(source, f.check, projectId, runId, head, f.key, JSON.stringify(f.lines), touched, now);
  return true;
}

/** A PR read green, or with no checks: its red-check records go, with an event when there were any. Call inside a transaction. */
export function clearPrFailures(db: Db, run: RunWithPolicy, prUrl: string, now: number): void {
  const { changes } = db.query("DELETE FROM check_failures WHERE source = ?1").run(prUrl);
  if (changes > 0) appendEvent(db, { source: "github", kind: FAILURES_EVENT, runId: run.id, taskId: run.task_id, payload: { pr: prUrl, failures: [] }, ts: now });
}

/**
 * Record main's latest settled read: its red checks' signatures replace the last read's (a read is of main's current
 * head, so a stale nightly never counts), and an open shared failure among them is marked seen on main. Call inside
 * a transaction, beside the read's own main_ci.result event, which names the failures' keys.
 */
export function recordMainFailures(db: Db, projectId: string, head: string, failures: readonly FailureSignature[], now: number): void {
  db.query("DELETE FROM check_failures WHERE source = ?1 AND project_id = ?2").run(MAIN, projectId);
  for (const f of failures) {
    upsertFailure(db, MAIN, projectId, null, head, f, now);
    db.query("UPDATE shared_failures SET on_main = 1 WHERE project_id = ?1 AND failure_key = ?2 AND state = 'open'").run(projectId, f.key);
  }
}

/** The head of the project's newest main read, when that read was green and came after `since`. */
function mainGreenSince(db: Db, projectId: string, since: number): string | null {
  const row = db
    .query("SELECT ts, json_extract(payload, '$.state') AS state, json_extract(payload, '$.sha') AS sha FROM events WHERE kind = ?1 AND json_extract(payload, '$.project') = ?2 ORDER BY seq DESC LIMIT 1")
    .get(MAIN_CI_EVENT, projectId) as { ts: number; state: string; sha: string } | null;
  return row && row.state === "green" && row.ts >= since ? row.sha : null;
}

/** The newest fixed shared failure for a signature: a red read recorded at or before its fix predates the fix. */
function latestFix(db: Db, projectId: string, key: string): SharedFailureRow | null {
  return db
    .query("SELECT * FROM shared_failures WHERE project_id = ?1 AND failure_key = ?2 AND state = 'fixed' ORDER BY fixed_at DESC, id DESC LIMIT 1")
    .get(projectId, key) as SharedFailureRow | null;
}

/** What a PR's red check is to main: an open shared failure to hold for, or a fixed one its head predates. */
interface SharedVerdict {
  kind: "open" | "needs_main";
  failure: SharedFailureRow;
}

/**
 * The shared failure behind a PR's red check: the open one for its signature; else, when its head was recorded red
 * before that signature's last fix landed, the fix (the PR needs main); else one recorded now when the signature is on
 * main or on two open PRs that do not touch it, counting only reads recorded after the last fix.
 */
function sharedFor(db: Db, run: RunWithPolicy, prUrl: string, f: RedCheckFailure, now: number): SharedVerdict | null {
  const open = openShared(db, run.project_id, f.key);
  if (open) return { kind: "open", failure: open };
  const fix = latestFix(db, run.project_id, f.key);
  const fixedAt = fix?.fixed_at ?? null;
  if (fix && fixedAt !== null && db.query("SELECT 1 FROM check_failures WHERE source = ?1 AND check_name = ?2 AND seen_at <= ?3").get(prUrl, f.check, fixedAt)) {
    return { kind: "needs_main", failure: fix };
  }
  const onMain = db.query("SELECT 1 FROM check_failures WHERE source = ?1 AND project_id = ?2 AND failure_key = ?3 AND (?4 IS NULL OR seen_at > ?4)").get(MAIN, run.project_id, f.key, fixedAt) !== null;
  const prs = db
    .query(
      `SELECT cf.source, r.task_id FROM check_failures cf JOIN runs r ON r.id = cf.run_id
       WHERE cf.project_id = ?1 AND cf.failure_key = ?2 AND cf.source != ?3 AND cf.touched = 0 AND (?4 IS NULL OR cf.seen_at > ?4) AND ${OPEN_RUN} ORDER BY cf.seen_at`,
    )
    .all(run.project_id, f.key, MAIN, fixedAt) as { source: string; task_id: string }[];
  if (!onMain && prs.length < 2) return null;
  const { lastInsertRowid } = db
    .query("INSERT INTO shared_failures (project_id, check_name, failure_key, lines, first_seen, on_main) VALUES (?1, ?2, ?3, ?4, ?5, ?6)")
    .run(run.project_id, f.check, f.key, JSON.stringify(f.lines), now, onMain ? 1 : 0);
  const row = getShared(db, Number(lastInsertRowid))!;
  const event = appendEvent(db, {
    source: "github",
    kind: RECORDED_EVENT,
    runId: run.id,
    taskId: run.task_id,
    payload: { failure: row.id, project: run.project_id, check: f.check, key: f.key, on_main: onMain ? 1 : 0, prs: prs.map((p) => p.source) },
    ts: now,
  });
  const where = onMain ? `on ${run.project_id} main` : `on ${prs.length} PRs that do not touch it (${prs.map((p) => p.task_id).join(", ")})`;
  openItem(db, {
    kind: "shared_failure",
    eventSeq: event.seq,
    taskId: run.task_id,
    runId: null,
    line: `Shared red check ${sharedName(row.id)} ${where}: file one fix ship, then flowryn shared-failure link ${sharedName(row.id)} <task>; its PRs are held, not sent back. ${labelOf(row, 80)}`,
    now,
  });
  return { kind: "open", failure: row };
}

/** The run's unreleased shared-failure holds, oldest first. */
function holdsOf(db: Db, runId: string): SharedFailureRow[] {
  return db
    .query("SELECT s.* FROM shared_failure_holds h JOIN shared_failures s ON s.id = h.failure_id WHERE h.run_id = ?1 AND h.released_at IS NULL ORDER BY s.id")
    .all(runId) as SharedFailureRow[];
}

/** The reason a run held for shared failures carries: `task:<fix>` as its resume note when one fix is linked for all of them. */
function holdReason(failures: readonly SharedFailureRow[]): string {
  const fixes = [...new Set(failures.map((f) => f.fix_task))];
  const names = failures.map((f) => sharedName(f.id)).join(", ");
  const until = fixes.length === 1 && fixes[0] ? `task:${fixes[0]}` : `a fix for ${names} lands (none linked yet)`;
  const why = `main's red check, not this PR's (${failures.map((f) => labelOf(f, 80)).join("; ")}): held instead of sent back; released to merge origin/main when the fix lands`;
  return withResumeNote(why, until);
}

/** Whether the run is held by the daemon (never the leader's own hold) for shared failures still open on it. */
export function heldBySharedFailure(db: Db, runId: string): boolean {
  const run = db.query("SELECT held_at FROM runs WHERE id = ?1").get(runId) as { held_at: number | null } | null;
  return run?.held_at != null && heldBy(db, runId) === SHARED_HOLD_BY && holdsOf(db, runId).length > 0;
}

/** Re-word a run's shared-failure hold to what it now waits for. */
function rewordSharedHold(db: Db, runId: string, now: number): void {
  const run = getRunWithPolicy(db, runId);
  if (run) rewordHold(db, run, holdReason(holdsOf(db, runId)), now);
}

/** A PR's red checks that are main's, by check name: `shared` behind an open shared failure, `needsMain` behind a fixed one its head predates. */
export interface SharedChecks {
  shared: Map<string, SharedFailureRow>;
  needsMain: Map<string, SharedFailureRow>;
}

/** Whether the PR's newest red-check record is of this head with exactly these red check names (sorted). */
function recordedRedAt(db: Db, runId: string, prUrl: string, head: string, red: readonly string[]): boolean {
  const last = db
    .query(`SELECT json_extract(payload, '$.head') AS head, json_extract(payload, '$.red') AS red FROM events WHERE run_id = ?1 AND kind = '${FAILURES_EVENT}' AND json_extract(payload, '$.pr') = ?2 ORDER BY seq DESC LIMIT 1`)
    .get(runId, prUrl) as { head: string | null; red: string | null } | null;
  return last?.head === head && last.red === JSON.stringify(red);
}

/** Whether the run's task is the failure's linked fix: its own red check there is its own, never held waiting on itself. */
function isOwnFix(run: RunWithPolicy, failure: SharedFailureRow): boolean {
  return failure.fix_task === run.task_id;
}

/**
 * A delivered PR's red checks, as applyPrObservation reads them (src/reconcile/delivery.ts): records their
 * signatures and returns the shared failure behind each red check that is one (sharedFor). A check with no
 * signature, one this PR's diff touches, or one whose shared failure is linked to this PR's own task as its fix, is
 * never shared for it. Call inside a transaction.
 */
export function sharedRedChecks(db: Db, run: RunWithPolicy, prUrl: string, head: string, red: readonly string[], failures: readonly RedCheckFailure[], now: number): SharedChecks {
  const ofRed = failures.filter((f) => red.includes(f.check));
  const signed = ofRed.map((f) => f.check);
  const { changes } = db
    .query(
      `DELETE FROM check_failures WHERE source = ?1 AND (check_name NOT IN (SELECT value FROM json_each(?2)) OR (head_sha != ?3 AND check_name NOT IN (SELECT value FROM json_each(?4))))`,
    )
    .run(prUrl, JSON.stringify(red), head, JSON.stringify(signed));
  const changed = ofRed.filter((f) => upsertFailure(db, prUrl, run.project_id, run.id, head, f, now));
  const redNames = [...new Set(red)].toSorted();
  if (changes > 0 || changed.length > 0 || !recordedRedAt(db, run.id, prUrl, head, redNames)) {
    const recorded = ofRed.map((f) => ({ check: f.check, key: f.key, touched: f.touched }));
    appendEvent(db, { source: "github", kind: FAILURES_EVENT, runId: run.id, taskId: run.task_id, payload: { pr: prUrl, head, red: redNames, failures: recorded }, ts: now });
  }
  const checks: SharedChecks = { shared: new Map(), needsMain: new Map() };
  for (const f of ofRed) {
    if (f.touched) continue;
    const verdict = sharedFor(db, run, prUrl, f, now);
    if (verdict && !isOwnFix(run, verdict.failure)) (verdict.kind === "open" ? checks.shared : checks.needsMain).set(f.check, verdict.failure);
  }
  return checks;
}

/** What one checks_held item is raised for: the head, the shared failures it is red on (by id) and the fix linked to each. */
interface HeldCause {
  head: string;
  failures: number[];
  fixes: (string | null)[];
}

function heldCause(head: string, failures: readonly SharedFailureRow[]): HeldCause {
  const byId = failures.toSorted((a, b) => a.id - b.id);
  return { head, failures: byId.map((f) => f.id), fixes: byId.map((f) => f.fix_task) };
}

/** Whether a pr.checks_shared payload was recorded for this cause. */
function sameCause(payload: Record<string, unknown>, cause: HeldCause): boolean {
  return payload.head === cause.head && JSON.stringify(payload.failures) === JSON.stringify(cause.failures) && JSON.stringify(payload.fixes) === JSON.stringify(cause.fixes);
}

/**
 * Hold a delivered PR whose only red checks are shared failures (sharedRedChecks covered every one): a daemon hold
 * until the fix lands, no checks_red item, and one checks_held info line per cause (head, shared failures, linked
 * fixes) since the run's last release, dismissed or not. A worker still in its slot is
 * steered to stop; a retired one gets no steer (its release sends it back). Returns false, and does nothing, for a
 * run the leader holds, or one whose hold for this head the leader lifted: the PR is handled as before.
 * Call inside a transaction.
 */
export function holdForShared(db: Db, run: RunWithPolicy, prUrl: string, head: string, failures: readonly SharedFailureRow[], title: string, now: number): boolean {
  const fresh = getRunWithPolicy(db, run.id) ?? run;
  if (fresh.held_at !== null && !heldBySharedFailure(db, run.id)) return false;
  if (fresh.held_at === null && liftedByOthers(db, run.id, head)) return false;
  const holding = new Set(holdsOf(db, run.id).map((f) => f.id));
  const added = failures.filter((f) => !holding.has(f.id));
  for (const f of added) {
    db.query("INSERT INTO shared_failure_holds (failure_id, run_id, held_at) VALUES (?1, ?2, ?3) ON CONFLICT(failure_id, run_id) DO UPDATE SET held_at = excluded.held_at, released_at = NULL").run(f.id, run.id, now);
  }
  const reason = holdReason(holdsOf(db, run.id));
  const cause = heldCause(head, failures);
  // Once per cause since the last release: a dismissed (or retention-closed) item counts as raised.
  const last = lastRaisedRunItem(db, "checks_held", run.id, ["run.released"]);
  const raised = last !== null && sameCause(last.payload, cause);
  if (fresh.held_at !== null && added.length === 0 && fresh.held_reason === storedHoldReason(reason) && raised) return true;
  const event = appendEvent(db, { source: "github", kind: HELD_EVENT, runId: run.id, taskId: run.task_id, payload: { pr: prUrl, ...cause, added: added.map((f) => f.id) }, ts: now });
  if (fresh.held_at === null) {
    const live = fresh.liveness !== "dead" && workerSlot(db, run.id) !== null;
    holdRun(db, fresh, reason, SHARED_HOLD_BY, now, { steer: live });
  } else rewordHold(db, fresh, reason, now);
  resolveRunItems(db, run.id, ["checks_red"], "held for a shared failure", now);
  if (raised) return true;
  resolveRunItems(db, run.id, ["checks_held"], last?.payload.head === head ? "new cause" : "new head", now);
  const names = failures.map((f) => sharedName(f.id));
  const fixes = [...new Set(failures.map((f) => f.fix_task ?? "none linked"))].join(", ");
  openItem(db, {
    kind: "checks_held",
    eventSeq: event.seq,
    taskId: run.task_id,
    runId: run.id,
    line: `PR checks red at ${head.slice(0, 8)} only on main's shared failure ${names.join(", ")}: ${title} (${run.project_id}) held, not sent back, until its fix lands (fix: ${fixes})`,
    now,
  });
  return true;
}

/** Whether the run's red at this head was main's shared failure: held for one there, or sent back to merge main for one. */
export function redForSharedAt(db: Db, runId: string, head: string): boolean {
  return (
    db.query(`SELECT 1 FROM events WHERE run_id = ?1 AND kind IN ('${HELD_EVENT}', '${RELEASED_EVENT}') AND json_extract(payload, '$.head') = ?2 LIMIT 1`).get(runId, head) !== null
  );
}

/** Whether someone other than the daemon released the run after it was held for shared failures at this head. */
function liftedByOthers(db: Db, runId: string, head: string): boolean {
  const held = db.query(`SELECT seq FROM events WHERE run_id = ?1 AND kind = '${HELD_EVENT}' AND json_extract(payload, '$.head') = ?2 ORDER BY seq DESC LIMIT 1`).get(runId, head) as { seq: number } | null;
  if (!held) return false;
  return db.query("SELECT 1 FROM events WHERE run_id = ?1 AND kind = 'run.released' AND seq > ?2 AND json_extract(payload, '$.by') IS NOT ?3 LIMIT 1").get(runId, held.seq, SHARED_HOLD_BY) !== null;
}

/** A held PR read green again (a re-run): its shared-failure hold lifts with nothing to redo. Call inside a transaction. */
export function releaseOnGreen(db: Db, run: RunWithPolicy, now: number): void {
  if (!heldBySharedFailure(db, run.id)) return;
  releaseRun(db, run, "the PR's checks read green again; carry on", SHARED_HOLD_BY, now, { steer: false });
  resolveRunItems(db, run.id, ["checks_held"], "checks green", now);
}

function releaseText(failure: SharedFailureRow, fixedBy: string, checks: string): string {
  return [
    `Main's shared red check ${sharedName(failure.id)} (${labelOf(failure, 100)}) is fixed: ${fixedBy}.`,
    `Merge origin/main into your branch with a new commit (git fetch origin, then git merge origin/main), push, and let the failed checks (${checks}) run again on the new head; then deliver again.`,
    "Never rebase or force-push.",
  ].join(" ");
}

/**
 * Mark a shared failure fixed and release the runs held only for it: a delivered one is sent back to merge
 * origin/main (sendBack, so a retired worker returns through the scheduler's grant), any other is steered with the
 * same instruction. A run still held for another open shared failure stays held. Returns the runs released.
 * Call inside a transaction.
 */
function fixShared(db: Db, failure: SharedFailureRow, fixedBy: string, now: number): string[] {
  db.query("UPDATE shared_failures SET state = 'fixed', fixed_at = ?2, fixed_by = ?3 WHERE id = ?1").run(failure.id, now, fixedBy);
  const event = appendEvent(db, { source: "daemon", kind: FIXED_EVENT, payload: { failure: failure.id, project: failure.project_id, fix: failure.fix_task, by: fixedBy }, ts: now });
  for (const item of fixItems(db, failure.id)) resolveItem(db, item, FIXED_EVENT, now);
  const held = db.query("SELECT run_id FROM shared_failure_holds WHERE failure_id = ?1 AND released_at IS NULL ORDER BY held_at, run_id").all(failure.id) as { run_id: string }[];
  db.query("UPDATE shared_failure_holds SET released_at = ?2 WHERE failure_id = ?1 AND released_at IS NULL").run(failure.id, now);
  const released: string[] = [];
  for (const { run_id } of held) {
    const run = getRunWithPolicy(db, run_id);
    if (!run || isTerminal(run.state) || run.held_at === null || heldBy(db, run.id) !== SHARED_HOLD_BY) continue;
    if (holdsOf(db, run.id).length > 0) {
      rewordSharedHold(db, run.id, now);
      continue;
    }
    const red = redRecord(db, run.id, failure);
    const text = releaseText(failure, fixedBy, red.checks);
    resolveRunItems(db, run.id, ["checks_held"], FIXED_EVENT, now);
    if (run.state === "ready") {
      releaseRun(db, run, text, SHARED_HOLD_BY, now, { steer: false });
      sendBackToMerge(db, getRunWithPolicy(db, run.id)!, failure, text, { fixed_seq: event.seq, head: red.head }, now);
    } else {
      releaseRun(db, run, text, SHARED_HOLD_BY, now);
      appendEvent(db, { source: "daemon", kind: RELEASED_EVENT, runId: run.id, taskId: run.task_id, payload: { failure: failure.id, fix: failure.fix_task, fixed_seq: event.seq, head: red.head, via: "steer" }, ts: now });
    }
    released.push(run.id);
  }
  return released;
}

/**
 * Lift the shared-failure hold from the failure's own linked fix, held for it or recorded red on it: it has a red check
 * of its own, so all its red checks take the normal path at the next read, whatever else it was held for. Returns the
 * runs released. Call inside a transaction.
 */
function releaseOwnFix(db: Db, failure: SharedFailureRow, now: number): string[] {
  const own = db
    .query(
      `SELECT r.id AS run_id FROM runs r WHERE r.task_id = ?1 AND r.held_at IS NOT NULL AND (
         EXISTS (SELECT 1 FROM shared_failure_holds h WHERE h.run_id = r.id AND h.failure_id = ?2 AND h.released_at IS NULL)
         OR EXISTS (SELECT 1 FROM check_failures cf WHERE cf.run_id = r.id AND cf.project_id = ?3 AND cf.failure_key = ?4))`,
    )
    .all(failure.fix_task, failure.id, failure.project_id, failure.failure_key) as { run_id: string }[];
  const released: string[] = [];
  for (const { run_id } of own) {
    const run = getRunWithPolicy(db, run_id);
    if (!run || isTerminal(run.state) || !heldBySharedFailure(db, run_id)) continue;
    const text = `Your task is the linked fix of main's shared red check ${sharedName(failure.id)} (${labelOf(failure, 100)}), so that red check is yours to fix; carry on.`;
    releaseRun(db, run, text, SHARED_HOLD_BY, now, { steer: run.state !== "ready" });
    resolveRunItems(db, run_id, ["checks_held"], LINKED_EVENT, now);
    released.push(run_id);
  }
  return released;
}

/** The run's PR's recorded red checks, named for the worker, and the head they were read at (null when none is recorded). */
function redRecord(db: Db, runId: string, failure: SharedFailureRow): { checks: string; head: string | null } {
  const rows = db.query("SELECT check_name, head_sha FROM check_failures WHERE run_id = ?1 ORDER BY check_name").all(runId) as { check_name: string; head_sha: string }[];
  return { checks: rows.map((c) => c.check_name).join(", ") || failure.check_name, head: rows[0]?.head_sha ?? null };
}

/** Send a ready run back to merge origin/main for a fixed shared failure, recorded as RELEASED_EVENT with `extra` and the head it was red at. */
function sendBackToMerge(db: Db, run: RunWithPolicy, failure: SharedFailureRow, text: string, extra: { head: string | null } & Record<string, unknown>, now: number): void {
  const name = sharedName(failure.id);
  sendBack(
    db,
    run,
    { text, feedback: `main's shared failure ${name} is fixed`, why: `the fix for ${name} landed`, event: { source: "daemon", kind: RELEASED_EVENT, payload: { failure: failure.id, fix: failure.fix_task, ...extra } } },
    now,
  );
}

/** Whether the run was already sent back or steered to merge origin/main for a fixed shared failure at this head. */
function toldToMergeAt(db: Db, runId: string, head: string): boolean {
  return db.query(`SELECT 1 FROM events WHERE run_id = ?1 AND kind = '${RELEASED_EVENT}' AND json_extract(payload, '$.head') = ?2 LIMIT 1`).get(runId, head) !== null;
}

/**
 * A delivered PR whose only red checks are shared failures already fixed, at a head recorded red before the fix
 * landed (sharedRedChecks' needsMain): the head predates the fix, so the PR is sent back once to merge origin/main,
 * marked by RELEASED_EVENT with `via: needs_main`, instead of opening a new shared failure. Returns false, and does
 * nothing, for a held run or one already told to merge at this head (here or by fixShared): the PR is handled as
 * before, so a PR delivered red again at the same head reaches the leader. Call inside a transaction, on a run in
 * state `ready`; the caller kicks the scheduler after the commit.
 */
export function askMainMerge(db: Db, run: RunWithPolicy, head: string, fixed: readonly SharedFailureRow[], now: number): boolean {
  const fresh = getRunWithPolicy(db, run.id) ?? run;
  const failure = fixed[0];
  if (!failure || fresh.held_at !== null || toldToMergeAt(db, run.id, head)) return false;
  const text = releaseText(failure, failure.fixed_by ?? "its fix landed", redRecord(db, run.id, failure).checks);
  sendBackToMerge(db, fresh, failure, text, { head, via: "needs_main" }, now);
  return true;
}

/** The open shared_failure items asking for this failure's fix. */
function fixItems(db: Db, failureId: number): string[] {
  return (
    db
      .query(`SELECT i.id FROM items i JOIN events e ON e.seq = i.event_seq WHERE i.kind = 'shared_failure' AND i.state IN ('open','presented') AND e.kind = '${RECORDED_EVENT}' AND json_extract(e.payload, '$.failure') = ?1`)
      .all(failureId) as { id: string }[]
  ).map((r) => r.id);
}

/**
 * Release what a fix unblocks: each open shared failure whose fix task has landed, or that was seen on main and main
 * has read green since, is fixed (fixShared); any other lets go of its own fix (releaseOwnFix). Returns the runs
 * released, for the scheduler. Call inside a transaction.
 */
export function settleSharedFailures(db: Db, backlog: BacklogTask[] | null, now: number): string[] {
  const open = db.query("SELECT * FROM shared_failures WHERE state = 'open' ORDER BY id").all() as SharedFailureRow[];
  return open.flatMap((row) => {
    if (row.fix_task && hasLanded(db, row.fix_task, backlog)) return fixShared(db, row, `its fix ${row.fix_task} landed`, now);
    const green = row.on_main === 1 ? mainGreenSince(db, row.project_id, row.first_seen) : null;
    return green ? fixShared(db, row, `main read green at ${green.slice(0, 8)}`, now) : releaseOwnFix(db, row, now);
  });
}

/**
 * Link a fix task to an open shared failure: its fix item closes, the fix's own run is no longer held, and the
 * other runs held for it wait for `task:<fix>`.
 * Call inside a transaction.
 */
export function linkFix(db: Db, failureId: number, task: string, by: string, now: number): SharedFailureRow {
  const row = getShared(db, failureId);
  if (!row) throw new FlowrynError("not_found", `no shared failure ${sharedName(failureId)}`, "flowryn fleet");
  if (row.state !== "open") throw new FlowrynError("bad_args", `${sharedName(failureId)} is already fixed (${row.fixed_by ?? "-"})`);
  if (!takenIds(db)(task)) throw new FlowrynError("not_found", `no task ${sanitizeLine(task, 60)}`, "flowryn dispatch <project> --body-file - to file the fix first");
  const project = db.query("SELECT project_id FROM task_policy WHERE task_id = ?1").get(task) as { project_id: string } | null;
  if (project && project.project_id !== row.project_id) throw new FlowrynError("bad_args", `${task} is a ${project.project_id} task; ${sharedName(failureId)} fails on ${row.project_id}`);
  db.query("UPDATE shared_failures SET fix_task = ?2 WHERE id = ?1").run(failureId, task);
  appendEvent(db, { source: "cli", kind: LINKED_EVENT, taskId: task, payload: { failure: failureId, project: row.project_id, fix: task, was: row.fix_task, by }, ts: now });
  for (const item of fixItems(db, failureId)) resolveItem(db, item, LINKED_EVENT, now);
  const linked = getShared(db, failureId)!;
  releaseOwnFix(db, linked, now);
  const held = db.query("SELECT run_id FROM shared_failure_holds WHERE failure_id = ?1 AND released_at IS NULL").all(failureId) as { run_id: string }[];
  for (const { run_id } of held) {
    if (heldBySharedFailure(db, run_id)) rewordSharedHold(db, run_id, now);
  }
  return linked;
}

/** One line per open shared failure the lens sees, for `flowryn fleet` and the briefing: its fix and the PRs held behind it. */
export function sharedFailureLines(db: Db, lens: Pick<ScopeLens, "project">): string[] {
  const rows = (db.query("SELECT * FROM shared_failures WHERE state = 'open' ORDER BY first_seen, id").all() as SharedFailureRow[]).filter((r) => lens.project(r.project_id));
  const lines = rows.slice(0, MAX_LINES).map((row) => {
    const held = (db.query("SELECT r.task_id FROM shared_failure_holds h JOIN runs r ON r.id = h.run_id WHERE h.failure_id = ?1 AND h.released_at IS NULL ORDER BY h.held_at").all(row.id) as { task_id: string }[]).map((r) => r.task_id);
    const fix = row.fix_task ? `fix ${row.fix_task}` : `no fix linked: flowryn shared-failure link ${sharedName(row.id)} <task>`;
    return `${sharedName(row.id)} (${row.project_id}) ${labelOf(row, 100)} · ${fix} · held: ${held.length > 0 ? held.join(", ") : "none"}`;
  });
  if (rows.length > MAX_LINES) lines.push(`+${rows.length - MAX_LINES} more shared failures`);
  return lines;
}

/** `flowryn shared-failure link <sfN> <task>`: name the task that fixes a shared red check. */
const link: VerbSpec = {
  name: "shared-failure link",
  summary: "Link the fix task of a red check shared by main or several PRs: its held PRs are released when that task lands",
  positionals: [
    { name: "failure", required: true, help: "the shared failure, sf<N> (flowryn fleet lists them)" },
    { name: "task", required: true, help: "the task that fixes it", complete: "task" },
  ],
  flags: {},
  kind: "mutation",
  roles: ["leader", "human"],
  scope: { kind: "ref", arg: "task" },
  apply(ctx, args) {
    const ref = stringArg(args, "failure")!;
    const id = parseShared(ref);
    if (id === null) throw new FlowrynError("bad_args", `${sanitizeLine(ref, 40)} is not a shared failure: name one as sf<N>`, "flowryn fleet");
    const task = stringArg(args, "task")!;
    linkFix(ctx.db, id, task, ctx.caller.role, ctx.now());
    const held = (ctx.db.query("SELECT COUNT(*) AS n FROM shared_failure_holds WHERE failure_id = ?1 AND released_at IS NULL").get(id) as { n: number }).n;
    return { data: { failure: sharedName(id), fix: task, title: sanitizeLine(taskTitle(ctx.db, task), 80), held }, hints: [`flowryn show ${task}`, "flowryn fleet"] };
  },
};

export const SHARED_FAILURE_VERBS: VerbSpec[] = [link];
