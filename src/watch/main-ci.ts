import { openItem, resolveItem } from "../attention/items.ts";
import { getMeta, setMeta, tx, type Db } from "../db/db.ts";
import { appendEvent } from "../db/events.ts";
import { repoOf } from "../forge/github.ts";
import { redCheckSignatures, type FailureSignature } from "../forge/failure-signature.ts";
import { checksLine, type ChecksSummary, type Forge } from "../forge/types.ts";
import { recordMainFailures } from "../reconcile/shared-failures.ts";
import { getProject, type ProjectRow } from "../lifecycle/projects.ts";
import type { GitRunner } from "../policy/landed.ts";
import { sanitizeLine } from "../util/sanitize.ts";
import { newestLanding } from "../verify/landing-push.ts";

/**
 * CI on main (docs/notes/2026-12-02-the-leader-wakes-xn.md): for each project
 * that pushes main after a landing (`[projects.<id>] push_after_landing`), the
 * delivery watcher reads the checks on that remote's default branch through
 * the forge it already polls with (conditional reads), and each settled result
 * opens one main_ci item, which wakes the leader. The leader's loop no longer
 * polls CI on a timer.
 *
 * - A result is settled when no check is pending: green or red. A push and a
 *   scheduled (nightly) run both add check runs on the branch's head, so each
 *   new set of finished checks is a new result; the same set read again is not.
 * - The first result ever read for a project is a baseline: recorded, and it
 *   wakes the leader only when red.
 * - A newer result resolves the project's open main_ci item (red, then green
 *   again, wakes the leader to say CI recovered).
 * - The item rides on the task of the project's newest landing-queue landing
 *   (newestLanding, as landing_push_held does), so a scoped leader sees only
 *   its own projects' results; task-less before the project's first landing.
 */

export const MAIN_CI_EVENT = "main_ci.result";
const LINE_CHARS = 200;

export interface MainCiDeps {
  db: Db;
  forge(): Forge;
  webUrl(): string;
  git: GitRunner;
  /** The remote a project pushes main to after a landing, or null when it does not. */
  pushRemote(projectId: string): string | null;
  now(): number;
  log(line: string): void;
}

/**
 * Read the default branch's checks of every project that pushes after
 * landing. A remote that is not on the forge skips its project; a forge
 * failure throws, so the watcher backs off as for any other GitHub read.
 */
export async function watchMainCi(deps: MainCiDeps): Promise<void> {
  const ids = deps.db.query("SELECT id FROM projects ORDER BY id").all() as { id: string }[];
  for (const { id } of ids) {
    const remote = deps.pushRemote(id);
    const project = remote === null ? null : getProject(deps.db, id);
    if (!project || remote === null) continue;
    const url = await deps.git(["remote", "get-url", remote], project.path);
    const repo = url.code === 0 ? repoOf(url.stdout.trim(), deps.webUrl()) : null;
    if (!repo) {
      deps.log(`main CI ${id}: remote ${remote} is not a ${deps.webUrl()} repository; not read`);
      continue;
    }
    // A branch name is a ref GitHub reads its head's checks by; the answer names the commit.
    const summary = await deps.forge().checks(repo, project.default_branch);
    // A new red result's logs say which tests failed: a PR red the same way is red on main's failure, not its own.
    const failures = summary.state === "red" && isNewMainResult(deps.db, project.id, summary) ? await redCheckSignatures(deps.forge(), repo, summary, deps.log) : [];
    tx(deps.db, () => recordMainCi(deps.db, project, summary, deps.now(), failures));
  }
}

/** Whether a read of main is a settled result not recorded yet: only then are its red checks' logs worth reading. */
function isNewMainResult(db: Db, projectId: string, summary: ChecksSummary): boolean {
  if ((summary.state !== "green" && summary.state !== "red") || !summary.headSha) return false;
  return getMeta(db, metaKey(projectId)) !== signature(summary);
}

/** What identifies one result: the commit and each finished check (a re-run or a scheduled run adds new ids). */
function signature(summary: ChecksSummary): string {
  const checks = summary.checks.map((c) => `${c.id ?? c.name}:${c.state}`).toSorted();
  return `${summary.headSha} ${checks.join(",")}`;
}

function metaKey(projectId: string): string {
  return `main_ci:${projectId}`;
}

/** The project's open main_ci item, found through its event's project. */
function openMainCiItem(db: Db, projectId: string): string | null {
  const row = db
    .query(`SELECT i.id FROM items i JOIN events e ON e.seq = i.event_seq WHERE i.kind = 'main_ci' AND i.state IN ('open','presented') AND json_extract(e.payload, '$.project') = ?1 ORDER BY i.opened_at LIMIT 1`)
    .get(projectId) as { id: string } | null;
  return row?.id ?? null;
}

/**
 * Record one read of the project's main: a new settled result appends its
 * event and, unless it is a green baseline, opens the main_ci item (resolving
 * the older one). Returns the item opened, or null. Call inside a transaction.
 */
export function recordMainCi(db: Db, project: Pick<ProjectRow, "id" | "default_branch">, summary: ChecksSummary, now: number, failures: readonly FailureSignature[] = []): string | null {
  if (!isNewMainResult(db, project.id, summary)) return null;
  const key = metaKey(project.id);
  const last = getMeta(db, key);
  setMeta(db, key, signature(summary));
  const sha = summary.headSha!;
  const short = sha.slice(0, 8);
  // The red and green checks' names and failing lines make a break on main a correction (src/leader/corrections.ts, mainBreaksOf).
  const named = (state: string) => summary.checks.filter((c) => c.state === state).map((c) => c.name);
  const event = appendEvent(db, {
    source: "github",
    kind: MAIN_CI_EVENT,
    payload: { project: project.id, branch: project.default_branch, sha, state: summary.state, checks: summary.checks.length, red: named("red"), green: named("green"), failures: failures.map((f) => ({ check: f.check, key: f.key, lines: f.lines })) },
    ts: now,
  });
  // Main's red checks' signatures, for the shared red checks (src/reconcile/shared-failures.ts).
  recordMainFailures(db, project.id, sha, summary.state === "red" ? failures : [], now);
  if (last === null && summary.state === "green") return null;
  const older = openMainCiItem(db, project.id);
  if (older) resolveItem(db, older, MAIN_CI_EVENT, now);
  const next = summary.state === "red" ? "; file a fix ship (--fixes-main) unless one is in flight" : "";
  const line = sanitizeLine(`CI on ${project.id} ${project.default_branch} at ${short}: ${checksLine(summary)}${next}`, LINE_CHARS);
  return openItem(db, { kind: "main_ci", eventSeq: event.seq, taskId: newestLanding(db, project.id)?.task_id ?? null, line, now });
}
