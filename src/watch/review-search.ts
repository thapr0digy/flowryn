import { prTickets } from "../attention/review-posts.ts";
import { tx, type Db } from "../db/db.ts";
import { appendEvent } from "../db/events.ts";
import { parsePrUrl, repoOf } from "../forge/github.ts";
import { ForgeError, type ChecksSummary, type Forge, type PrRef, type PullRequest, type SearchedPull } from "../forge/types.ts";
import { prEvidenceFrom } from "../lifecycle/delivery.ts";
import { sanitizeLine } from "../util/sanitize.ts";

/**
 * The review queue's second source (docs/notes/2026-12-16-flowryn-groups-ready-54.md): every open PR the user
 * authored in their orgs, found by GitHub's search, so a PR no Flowryn task delivered still reaches #reviews. A PR a
 * live Flowryn run holds is left to that run. Each other PR's head, base and checks are read (conditional reads)
 * and kept in review_github_prs as the PR evidence a run would have; `flowryn reviews` reads only that table.
 */

/** The search runs at most this often: the user's open PRs change slowly, and each one costs a few reads. */
export const REVIEW_SEARCH_MS = 5 * 60_000;

/** A run in these states still owns its PR: Flowryn is working on it, it waits in Ready to merge, or it is merging. */
const LIVE_RUN_STATES = "('launching','running','validating','ready','merging')";

export interface ReviewSearchDeps {
  db: Db;
  forge: Forge;
  webUrl: string;
  /** `[reviews] orgs`; empty: the owners of the projects' GitHub repositories. */
  orgs: readonly string[];
  /** The pass's shared read of a PR (DeliveryWatcher.pullOf). */
  pullOf(ref: PrRef, url: string): Promise<PullRequest>;
  log(line: string): void;
  now(): number;
}

interface StoredRow {
  pr_url: string;
  task_id: string | null;
  title: string;
  tickets: string;
  draft: number;
  changes_requested: number;
  base_ref: string | null;
  evidence: string | null;
  created_at: number;
}

/** The orgs searched: the configured ones, else every owner of a project's repository on this forge. */
export function reviewOrgs(db: Db, configured: readonly string[], webUrl: string): string[] {
  if (configured.length > 0) return [...configured];
  const owners = new Map<string, string>();
  for (const { repo_url } of db.query("SELECT repo_url FROM projects WHERE removed_at IS NULL").all() as { repo_url: string }[]) {
    const repo = repoOf(repo_url, webUrl);
    if (repo && !owners.has(repo.owner.toLowerCase())) owners.set(repo.owner.toLowerCase(), repo.owner);
  }
  return [...owners.values()].toSorted();
}

/** The task that delivered a PR, and whether one of its runs still owns it. */
function flowrynTaskOf(db: Db, url: string): { taskId: string | null; live: boolean } {
  const row = db.query("SELECT task_id FROM artifacts WHERE kind = 'pr' AND lower(ref) = lower(?1) ORDER BY created_at DESC LIMIT 1").get(url) as { task_id: string } | null;
  if (!row) return { taskId: null, live: false };
  const live = db.query(`SELECT 1 FROM runs WHERE task_id = ?1 AND state IN ${LIVE_RUN_STATES} LIMIT 1`).get(row.task_id) !== null;
  return { taskId: row.task_id, live };
}

function outage(error: unknown): boolean {
  return error instanceof ForgeError && (error.kind === "unreachable" || error.kind === "rate_limited" || error.kind === "auth");
}

/** One search's answer, or null with a log line when GitHub refused it (an org the token cannot search): that org's stored rows stay as they were. An outage is thrown. */
async function searchOrNull(deps: ReviewSearchDeps, query: string): Promise<Awaited<ReturnType<Forge["searchPulls"]>> | null> {
  try {
    return await deps.forge.searchPulls(query);
  } catch (error) {
    if (outage(error)) throw error;
    deps.log(`review search: cannot search ${sanitizeLine(query, 200)} (${(error as Error).message})`);
    return null;
  }
}

/** A row's content, for telling a changed row from a reread one. */
function contentOf(row: StoredRow): string {
  const evidence = row.evidence ? (JSON.parse(row.evidence) as { observed_at?: number }) : null;
  if (evidence) delete evidence.observed_at;
  return JSON.stringify({ ...row, evidence });
}

export class ReviewSearch {
  private lastAt: number | null = null;

  /** One search, at most every REVIEW_SEARCH_MS. Throws only an outage (the watcher backs off). */
  async refresh(deps: ReviewSearchDeps): Promise<void> {
    const now = deps.now();
    if (this.lastAt !== null && now - this.lastAt < REVIEW_SEARCH_MS) return;
    this.lastAt = now;
    const orgs = reviewOrgs(deps.db, deps.orgs, deps.webUrl);
    const found = new Map<string, SearchedPull>();
    const changes = new Set<string>();
    const completeOrgs = new Set<string>();
    for (const org of orgs) {
      const open = await searchOrNull(deps, `is:pr is:open author:@me org:${org}`);
      const asked = open && (await searchOrNull(deps, `is:pr is:open author:@me org:${org} review:changes_requested`));
      if (!open || !asked) continue;
      if (open.complete) completeOrgs.add(org.toLowerCase());
      for (const pull of open.pulls) found.set(pull.url.toLowerCase(), pull);
      for (const pull of asked.pulls) changes.add(pull.url.toLowerCase());
    }
    const rows: StoredRow[] = [];
    for (const pull of found.values()) {
      const row = await this.rowOf(deps, pull, changes.has(pull.url.toLowerCase()));
      if (row) rows.push(row);
    }
    this.store(deps, orgs, rows, completeOrgs);
  }

  /** The row for one searched PR, or null when a live run owns it or it is no longer open. */
  private async rowOf(deps: ReviewSearchDeps, pull: SearchedPull, changesRequested: boolean): Promise<StoredRow | null> {
    const { taskId, live } = flowrynTaskOf(deps.db, pull.url);
    if (live) return null;
    const title = sanitizeLine(pull.title, 200);
    const base = { pr_url: pull.url, task_id: taskId, title, tickets: JSON.stringify(prTickets(title, pull.body)), changes_requested: changesRequested ? 1 : 0, created_at: pull.createdAt };
    if (pull.draft) return { ...base, draft: 1, base_ref: null, evidence: null };
    const ref = parsePrUrl(pull.url, deps.webUrl);
    if (!ref) return null;
    let pr: PullRequest;
    try {
      pr = await deps.pullOf(ref, pull.url);
    } catch (error) {
      if (outage(error)) throw error;
      deps.log(`review search: cannot read ${pull.url} (${(error as Error).message})`);
      return { ...base, draft: 0, base_ref: null, evidence: null };
    }
    if (pr.state !== "open") return null;
    let checks: ChecksSummary | null = null;
    try {
      checks = await deps.forge.checks(ref, pr.headSha);
    } catch (error) {
      if (outage(error)) throw error;
      deps.log(`review search: cannot read the checks of ${pull.url} (${(error as Error).message})`);
    }
    return { ...base, draft: pr.draft ? 1 : 0, base_ref: pr.baseRef || null, evidence: JSON.stringify(prEvidenceFrom(pr, checks, deps.now())) };
  }

  /** Write what changed: new and changed rows, and the PRs no longer found in an org whose search read every result, or in an org no longer searched. */
  private store(deps: ReviewSearchDeps, orgs: readonly string[], rows: readonly StoredRow[], completeOrgs: ReadonlySet<string>): void {
    const { db } = deps;
    const stored = new Map(
      (db.query("SELECT pr_url, task_id, title, tickets, draft, changes_requested, base_ref, evidence, created_at FROM review_github_prs").all() as StoredRow[]).map((r) => [r.pr_url, r]),
    );
    const changed = rows.filter((r) => {
      const old = stored.get(r.pr_url);
      return !old || contentOf(old) !== contentOf(r);
    });
    const kept = new Set(rows.map((r) => r.pr_url));
    // An incomplete or refused search cannot prove its org's PRs closed: they stay until that org's search reads every result.
    const searched = new Set(orgs.map((org) => org.toLowerCase()));
    const provenGone = (url: string) => {
      const owner = parsePrUrl(url, deps.webUrl)?.owner.toLowerCase();
      return owner === undefined || !searched.has(owner) || completeOrgs.has(owner);
    };
    const gone = [...stored.keys()].filter((url) => !kept.has(url) && provenGone(url));
    const complete = completeOrgs.size === searched.size;
    if (changed.length === 0 && gone.length === 0) return;
    const now = deps.now();
    tx(db, () => {
      const upsert = db.query(
        `INSERT INTO review_github_prs (pr_url, task_id, title, tickets, draft, changes_requested, base_ref, evidence, created_at, read_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
         ON CONFLICT(pr_url) DO UPDATE SET task_id = ?2, title = ?3, tickets = ?4, draft = ?5, changes_requested = ?6, base_ref = ?7, evidence = ?8,
           created_at = ?9, read_at = ?10`,
      );
      for (const r of changed) upsert.run(r.pr_url, r.task_id, r.title, r.tickets, r.draft, r.changes_requested, r.base_ref, r.evidence, r.created_at, now);
      for (const url of gone) db.query("DELETE FROM review_github_prs WHERE pr_url = ?1").run(url);
      appendEvent(db, {
        source: "github",
        kind: "review.github_read",
        payload: { orgs, found: rows.length, drafts: rows.filter((r) => r.draft === 1).length, changed: changed.map((r) => r.pr_url), gone, complete },
        ts: now,
      });
    });
  }
}
