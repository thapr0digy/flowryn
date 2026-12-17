import { createHash } from "node:crypto";
import { prDependencies, reviewSources, type ReviewSource } from "../attention/review-posts.ts";
import { tx, type Db } from "../db/db.ts";
import { appendEvent } from "../db/events.ts";
import { CODEOWNERS_PATHS, ownersOf, parseCodeowners, type CodeownersRule } from "../forge/codeowners.ts";
import { canonicalPrUrl, parsePrUrl } from "../forge/github.ts";
import { moduleRepo, pinnedShas, type GoPin } from "../forge/gomod.ts";
import { ForgeError, type Forge, type PrRef, type PullRequest, type RepoRef } from "../forge/types.ts";

/**
 * The delivery watcher's review-posts step (docs/notes/2026-12-16-flowryn-groups-ready-54.md): for each PR
 * waiting for the user's review, what the review posts need that the run's PR evidence lacks, kept in
 * review_facts so `flowryn reviews`, the briefing and the Herdr panel read it without a GitHub call. A PR is read
 * again only when its head or description changed, or its row is FACTS_STALE_MS old. CODEOWNERS is read from the
 * PR's base branch, never its head: a PR cannot pick its own reviewers. A go.mod pin names a commit, so it is
 * matched against the other waiting PRs' commits on every pass: a PR that becomes ready later is still found.
 */

export const FACTS_STALE_MS = 6 * 3_600_000;
export const CODEOWNERS_CACHE_MS = 3_600_000;
/** The most go.mod files of one PR read for pins, and the most pins kept. */
const MAX_GO_MODS = 3;
const MAX_PINS = 50;
const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;

export interface ReviewFactsDeps {
  db: Db;
  forge: Forge;
  webUrl: string;
  /** The pass's shared read of a PR (DeliveryWatcher.pullOf). */
  pullOf(ref: PrRef, url: string): Promise<PullRequest>;
  log(line: string): void;
  now(): number;
}

interface StoredFacts {
  pr_url: string;
  task_id: string | null;
  run_id: string | null;
  head_sha: string;
  body_hash: string;
  pins: string;
  pinned_prs: string;
  read_at: number;
}

/** A failure that says GitHub is away: the watcher backs off. Anything else costs only the fact it was for. */
function outage(error: unknown): boolean {
  return error instanceof ForgeError && (error.kind === "unreachable" || error.kind === "rate_limited" || error.kind === "auth");
}

function sameRepo(a: RepoRef, b: RepoRef): boolean {
  return a.owner.toLowerCase() === b.owner.toLowerCase() && a.repo.toLowerCase() === b.repo.toLowerCase();
}

export class ReviewFactsReader {
  private readonly codeowners = new Map<string, { at: number; rules: CodeownersRule[] | null }>();

  /** One pass: drop the rows of PRs no longer waiting, read what changed, then match go.mod pins. Throws only an outage. */
  async refresh(deps: ReviewFactsDeps): Promise<void> {
    const runs = reviewSources(deps.db, deps.webUrl).sources;
    this.dropGone(deps, runs);
    const stored = this.stored(deps.db);
    for (const run of runs) {
      const ref = parsePrUrl(run.url, deps.webUrl);
      if (!ref) continue;
      let pr: PullRequest;
      try {
        pr = await deps.pullOf(ref, run.url);
      } catch (error) {
        if (outage(error)) throw error;
        deps.log(`review posts: cannot read ${run.url} (${(error as Error).message})`);
        continue;
      }
      if (pr.state !== "open") continue;
      const bodyHash = createHash("sha256").update(pr.body ?? "").digest("hex").slice(0, 16);
      const row = stored.get(run.url);
      if (row && row.run_id === run.runId && row.head_sha === pr.headSha && row.body_hash === bodyHash && deps.now() - row.read_at < FACTS_STALE_MS) continue;
      await this.read(deps, run, ref, pr, bodyHash);
    }
    await this.matchPins(deps, runs);
  }

  private stored(db: Db): Map<string, StoredFacts> {
    const rows = db.query("SELECT pr_url, task_id, run_id, head_sha, body_hash, pins, pinned_prs, read_at FROM review_facts").all() as StoredFacts[];
    return new Map(rows.map((r) => [r.pr_url, r]));
  }

  private dropGone(deps: ReviewFactsDeps, runs: readonly ReviewSource[]): void {
    const live = new Set(runs.map((r) => r.url));
    const gone = [...this.stored(deps.db).keys()].filter((url) => !live.has(url));
    if (gone.length === 0) return;
    tx(deps.db, () => {
      for (const url of gone) deps.db.query("DELETE FROM review_facts WHERE pr_url = ?1").run(url);
      appendEvent(deps.db, { source: "github", kind: "review.facts_dropped", payload: { prs: gone }, ts: deps.now() });
    });
  }

  private async read(deps: ReviewFactsDeps, run: ReviewSource, ref: PrRef, pr: PullRequest, bodyHash: string): Promise<void> {
    const author = pr.author && LOGIN.test(pr.author) ? pr.author : null;
    const files = await this.filesOf(deps, ref);
    const rules = await this.codeownersOf(deps, ref, pr.baseRef);
    const owners = rules && files ? ownersOf(rules, files, author) : [];
    const note = rules === null ? "no CODEOWNERS" : files === null ? "files not read" : null;
    const dependsOn = prDependencies(pr.body ?? "", ref, deps.webUrl).map((url) => ({ ref: url, why: "PR description" }));
    const pins = await this.pinsOf(deps, run, ref, pr, files ?? []);
    const now = deps.now();
    tx(deps.db, () => {
      deps.db
        .query(
          `INSERT INTO review_facts (pr_url, task_id, run_id, head_sha, body_hash, author, depends_on, pins, pinned_prs, owners, owners_note, read_at)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, '[]', ?9, ?10, ?11)
           ON CONFLICT(pr_url) DO UPDATE SET task_id = ?2, run_id = ?3, head_sha = ?4, body_hash = ?5, author = ?6, depends_on = ?7, pins = ?8,
             pinned_prs = '[]', owners = ?9, owners_note = ?10, read_at = ?11`,
        )
        .run(run.url, run.taskId, run.runId, pr.headSha, bodyHash, author, JSON.stringify(dependsOn), JSON.stringify(pins), JSON.stringify(owners), note, now);
      appendEvent(deps.db, {
        source: "github",
        kind: "review.facts_read",
        runId: run.runId,
        taskId: run.taskId,
        payload: { pr: run.url, head: pr.headSha, depends_on: dependsOn.length, pins: pins.length, owners: owners.length, note },
        ts: now,
      });
    });
  }

  /** The PR's changed files; null when GitHub will not list them all (never a partial list). */
  private async filesOf(deps: ReviewFactsDeps, ref: PrRef): Promise<string[] | null> {
    try {
      return await deps.forge.pullFiles(ref);
    } catch (error) {
      if (outage(error)) throw error;
      deps.log(`review posts: cannot list the files of ${ref.owner}/${ref.repo}#${ref.number} (${(error as Error).message})`);
      return null;
    }
  }

  /** A file's text, or null with a log line when it cannot be read; an outage is thrown. */
  private async textOf(deps: ReviewFactsDeps, repo: RepoRef, path: string, ref: string): Promise<string | null> {
    try {
      return await deps.forge.fileText(repo, path, ref);
    } catch (error) {
      if (outage(error)) throw error;
      deps.log(`review posts: ${repo.owner}/${repo.repo} ${path} at ${ref} not read (${(error as Error).message})`);
      return null;
    }
  }

  /** The repository's CODEOWNERS rules on `base`, from the first place GitHub looks that has one; null when none does. */
  private async codeownersOf(deps: ReviewFactsDeps, repo: RepoRef, base: string): Promise<CodeownersRule[] | null> {
    const key = `${repo.owner}/${repo.repo}\u0000${base}`.toLowerCase();
    const cached = this.codeowners.get(key);
    if (cached && deps.now() - cached.at < CODEOWNERS_CACHE_MS) return cached.rules;
    let rules: CodeownersRule[] | null = null;
    for (const path of CODEOWNERS_PATHS) {
      const text = await this.textOf(deps, repo, path, base);
      if (text !== null) {
        rules = parseCodeowners(text);
        break;
      }
    }
    this.codeowners.set(key, { at: deps.now(), rules });
    return rules;
  }

  /** The pins of every go.mod the PR changes, read at its head. */
  private async pinsOf(deps: ReviewFactsDeps, run: ReviewSource, ref: PrRef, pr: PullRequest, files: readonly string[]): Promise<GoPin[]> {
    const pins: GoPin[] = [];
    for (const path of files.filter((f) => f === "go.mod" || f.endsWith("/go.mod")).slice(0, MAX_GO_MODS)) {
      const text = await this.textOf(deps, ref, path, pr.headSha);
      if (text === null) continue;
      for (const pin of pinnedShas(text)) if (moduleRepo(pin.module, deps.webUrl) && pins.length < MAX_PINS) pins.push(pin);
    }
    if (pins.length > 0) deps.log(`review posts: ${run.url} pins ${pins.length} commit(s) in go.mod`);
    return pins;
  }

  /**
   * Each row's pins matched against the other waiting PRs in the pinned module's repository, by their commits (one
   * conditional read of a candidate's commit list per pass); a row is written only when what it resolves to changed.
   */
  private async matchPins(deps: ReviewFactsDeps, runs: readonly ReviewSource[]): Promise<void> {
    const commits = new Map<string, Promise<string[]>>();
    for (const row of this.stored(deps.db).values()) {
      const pins = JSON.parse(row.pins) as GoPin[];
      if (pins.length === 0 && row.pinned_prs === "[]") continue;
      const found = new Set<string>();
      for (const pin of pins) {
        const pinned = moduleRepo(pin.module, deps.webUrl);
        if (!pinned) continue;
        for (const other of runs) {
          const otherRef = parsePrUrl(other.url, deps.webUrl);
          if (!otherRef || other.url === row.pr_url || !sameRepo(otherRef, pinned)) continue;
          if ((await this.commitsOf(deps, otherRef, other.url, commits)).some((sha) => sha.startsWith(pin.sha))) found.add(canonicalPrUrl(otherRef, deps.webUrl));
        }
      }
      const resolved = JSON.stringify([...found].toSorted());
      if (resolved === row.pinned_prs) continue;
      tx(deps.db, () => {
        deps.db.query("UPDATE review_facts SET pinned_prs = ?2 WHERE pr_url = ?1").run(row.pr_url, resolved);
        appendEvent(deps.db, { source: "github", kind: "review.pins_matched", runId: row.run_id, taskId: row.task_id, payload: { pr: row.pr_url, pinned_prs: [...found] }, ts: deps.now() });
      });
    }
  }

  private commitsOf(deps: ReviewFactsDeps, ref: PrRef, url: string, commits: Map<string, Promise<string[]>>): Promise<string[]> {
    const known = commits.get(url);
    if (known) return known;
    const read = deps.forge.pullCommits(ref).then(
      (list) => list.map((c) => c.sha),
      (error: unknown) => {
        if (outage(error)) throw error;
        deps.log(`review posts: cannot list the commits of ${url} (${(error as Error).message})`);
        return [] as string[];
      },
    );
    commits.set(url, read);
    return read;
  }
}
