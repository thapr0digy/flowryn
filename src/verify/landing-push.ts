import { openItem, resolveItem } from "../attention/items.ts";
import type { FlowrynConfig } from "../config/config.ts";
import { tx, type Db } from "../db/db.ts";
import { appendEvent } from "../db/events.ts";
import { getProject, type ProjectRow } from "../lifecycle/projects.ts";
import { isRememberPath, pushedPathsLogArgs } from "../policy/global-laws.ts";
import type { GitRunner } from "../policy/landed.ts";
import { redactSecrets } from "../util/redact.ts";
import { sanitizeLine } from "../util/sanitize.ts";
import { pushAfterLanding } from "./config.ts";

/**
 * Push after landing (docs/notes/2026-11-28-push-main-to-5z.md): for a project with
 * `push_after_landing = "<remote>"`, once a landing entry lands on local main (landing.landed),
 * the daemon fetches the remote's default branch and, when it is an ancestor of local main,
 * pushes main's tip there. Plain git, no model.
 *
 * - One attempt per landing: each attempt event (landing.pushed, landing.push_current or
 *   landing.push_held) records the newest landing.landed seq it covers as `landed_seq`, read before
 *   main's tip. A project is due when a landing.landed is newer than that, so a refusal is never
 *   retried until the next landing, and a landing that lands mid-attempt starts another attempt
 *   when this one ends.
 * - Fast-forward only: the remote branch must be an ancestor of the tip pushed, the refspec has no
 *   `+` and no force flag, and only `<tip>:refs/heads/<default branch>` goes out (no tags).
 * - The remote moved (a merge on GitHub), a `.remember/` path in the pushed commits (a global law,
 *   held here even without the laws file), or a git error: no push, one landing_push_held item.
 * - The landing never waits: the queue starts a project's attempt and does not await it.
 */

/** Why main was not pushed. */
export type PushHold = "diverged" | "remember" | "error";

export type PushOutcome = { kind: "pushed"; from: string; to: string } | { kind: "current"; head: string } | { kind: "held"; why: PushHold; line: string } | { kind: "idle" };

export interface LandingPushDeps {
  db: Db;
  config(): FlowrynConfig;
  /** Local reads, with the daemon's usual deadline. */
  git: GitRunner;
  /** The fetch and the push, with a deadline long enough for the network. */
  netGit: GitRunner;
  now(): number;
  log(message: string): void;
}

const ATTEMPT_KINDS = ["landing.pushed", "landing.push_current", "landing.push_held"] as const;
const ITEM_LINE_CHARS = 200;

export class LandingPush {
  private readonly deps: LandingPushDeps;
  private readonly running = new Map<string, Promise<PushOutcome>>();

  constructor(deps: LandingPushDeps) {
    this.deps = deps;
  }

  /**
   * Start an attempt for each opted-in project a landing made due and none is running for. The
   * landing queue does not await it; a test does.
   */
  kick(): Promise<PushOutcome[]> {
    const started: Promise<PushOutcome>[] = [];
    for (const project of this.dueProjects()) {
      if (this.running.has(project.id)) continue;
      const covered = lastLanded(this.deps.db, project.id);
      const attempt = this.push(project.id, covered)
        .catch((error: unknown): PushOutcome => {
          this.deps.log(`landing push ${project.id}: ${(error as Error).stack ?? String(error)}`);
          return { kind: "idle" };
        })
        .then(async (outcome) => {
          this.running.delete(project.id);
          // Nothing awaits the queue's kick: a failure here is logged, never an unhandled rejection in the daemon.
          try {
            if (lastLanded(this.deps.db, project.id) > covered) await this.kick();
          } catch (error) {
            this.deps.log(`landing push ${project.id}: ${(error as Error).stack ?? String(error)}`);
          }
          return outcome;
        });
      this.running.set(project.id, attempt);
      started.push(attempt);
    }
    return Promise.all(started);
  }

  /** Projects with a remote set and a landing newer than their last attempt. */
  private dueProjects(): ProjectRow[] {
    const { db } = this.deps;
    const config = this.deps.config();
    const projects = db.query("SELECT id FROM projects ORDER BY id").all() as { id: string }[];
    return projects
      .filter(({ id }) => pushAfterLanding(config, id) !== null && lastLanded(db, id) > lastAttempt(db, id))
      .map(({ id }) => getProject(db, id))
      .filter((p): p is ProjectRow => p !== null);
  }

  /** One attempt for the project, covering landings up to `landedSeq`: fetch, check, push, and its event (and item) recorded. */
  private async push(projectId: string, landedSeq: number): Promise<PushOutcome> {
    const { db } = this.deps;
    const project = getProject(db, projectId);
    const remote = pushAfterLanding(this.deps.config(), projectId);
    if (!project || remote === null) return { kind: "idle" };
    const outcome = await this.attempt(project, remote);
    tx(db, () => this.record(project, remote, outcome, landedSeq));
    return outcome;
  }

  private async attempt(project: ProjectRow, remote: string): Promise<PushOutcome> {
    const { git, netGit } = this.deps;
    const branch = project.default_branch;
    const tracking = `refs/remotes/${remote}/${branch}`;
    const tip = await this.sha(project, `refs/heads/${branch}`);
    if (typeof tip !== "string") return this.held(project, remote, "error", `cannot read local ${branch}: ${tip.error}`);
    // No `+`: a remote branch that was rewritten fails the fetch and holds, never moves the tracking ref back.
    const fetched = await netGit(["fetch", "--quiet", "--no-tags", remote, `refs/heads/${branch}:${tracking}`], project.path);
    if (fetched.code !== 0) return this.held(project, remote, "error", `git fetch ${remote} failed: ${firstLine(fetched)}`);
    const theirs = await this.sha(project, tracking);
    if (typeof theirs !== "string") return this.held(project, remote, "error", `cannot read ${remote}/${branch}: ${theirs.error}`);
    if (theirs === tip) return { kind: "current", head: tip };
    if ((await git(["merge-base", "--is-ancestor", theirs, tip], project.path)).code !== 0) {
      return this.held(project, remote, "diverged", `${remote}/${branch} (${short(theirs)}) is not in ${branch} (${short(tip)}). Next: merge ${remote}/${branch} into ${branch}, then push`);
    }
    const paths = await git(pushedPathsLogArgs([tip], [theirs]), project.path);
    if (paths.code !== 0) return this.held(project, remote, "error", `cannot list the paths of ${short(theirs)}..${short(tip)}: ${firstLine(paths)}`);
    const carried = paths.stdout.split("\n").find(isRememberPath);
    if (carried) return this.held(project, remote, "remember", `its commits since ${short(theirs)} carry ${carried}; .remember/ never leaves this machine. Next: take it out of ${branch}, then push`);
    // The tip read above, not the branch name: the range checked is exactly the range pushed.
    const pushed = await netGit(["push", "--porcelain", "--no-follow-tags", remote, `${tip}:refs/heads/${branch}`], project.path);
    if (pushed.code !== 0) return this.held(project, remote, "error", `git push ${remote} failed: ${firstLine(pushed)}`);
    return { kind: "pushed", from: theirs, to: tip };
  }

  private held(project: ProjectRow, remote: string, why: PushHold, detail: string): PushOutcome {
    const again = why === "error" ? " It tries again after the next landing." : "";
    return { kind: "held", why, line: sanitizeLine(`${project.id}: ${project.default_branch} not pushed to ${remote}: ${redactSecrets(detail)}.${again}`, ITEM_LINE_CHARS) };
  }

  /** The attempt's event; a hold opens one item per project (replacing an older one), a push or an up-to-date remote resolves it. Call inside a transaction. */
  private record(project: ProjectRow, remote: string, outcome: PushOutcome, landedSeq: number): void {
    const { db } = this.deps;
    const now = this.deps.now();
    const base = { project: project.id, remote, branch: project.default_branch, landed_seq: landedSeq };
    const open = openPushItem(db, project.id);
    if (outcome.kind === "idle") return;
    if (outcome.kind === "pushed") appendEvent(db, { source: "daemon", kind: "landing.pushed", payload: { ...base, from: outcome.from, to: outcome.to }, ts: now });
    if (outcome.kind === "current") appendEvent(db, { source: "daemon", kind: "landing.push_current", payload: { ...base, head: outcome.head }, ts: now });
    if (outcome.kind !== "held") {
      if (open) resolveItem(db, open.id, "landing.pushed", now);
      this.deps.log(`landing push ${project.id}: ${outcome.kind === "pushed" ? `pushed ${short(outcome.from)}..${short(outcome.to)} to ${remote}` : `${remote} already at ${short(outcome.head)}`}`);
      return;
    }
    const seq = appendEvent(db, { source: "daemon", kind: "landing.push_held", payload: { ...base, why: outcome.why, line: outcome.line }, ts: now }).seq;
    this.deps.log(`landing push ${outcome.line}`);
    if (open?.line === outcome.line) return;
    if (open) resolveItem(db, open.id, "landing.push_held", now);
    openItem(db, { kind: "landing_push_held", eventSeq: seq, line: outcome.line, now });
  }

  private async sha(project: ProjectRow, ref: string): Promise<string | { error: string }> {
    const read = await this.deps.git(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], project.path);
    const sha = read.stdout.trim();
    return read.code === 0 && /^[0-9a-f]{40,64}$/.test(sha) ? sha : { error: firstLine(read) };
  }
}

function lastLanded(db: Db, projectId: string): number {
  const row = db
    .query("SELECT MAX(e.seq) AS seq FROM events e JOIN landing_queue l ON l.id = json_extract(e.payload, '$.landing') WHERE e.kind = 'landing.landed' AND l.project_id = ?1")
    .get(projectId) as { seq: number | null };
  return row.seq ?? 0;
}

function lastAttempt(db: Db, projectId: string): number {
  const row = db
    .query(`SELECT MAX(json_extract(payload, '$.landed_seq')) AS seq FROM events WHERE kind IN (${ATTEMPT_KINDS.map((k) => `'${k}'`).join(",")}) AND json_extract(payload, '$.project') = ?1`)
    .get(projectId) as { seq: number | null };
  return row.seq ?? 0;
}

/** The project's open landing_push_held item: its line starts with the project id. */
function openPushItem(db: Db, projectId: string): { id: string; line: string } | null {
  return db
    .query("SELECT id, COALESCE(full_line, line) AS line FROM items WHERE kind = 'landing_push_held' AND state IN ('open','presented') AND substr(line, 1, length(?1)) = ?1 ORDER BY opened_at LIMIT 1")
    .get(`${projectId}: `) as { id: string; line: string } | null;
}

function firstLine(result: { code: number; stdout: string; stderr: string }): string {
  return (result.stderr || result.stdout).trim().split("\n")[0] || `git exited ${result.code}`;
}

function short(sha: string): string {
  return sha.slice(0, 8);
}
