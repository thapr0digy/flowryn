import { runBounded } from "../runtime/bounded.ts";
import { forgeCaller, SpendLog } from "./spend.ts";
import {
  summarize,
  ForgeError,
  isForgeNotFound,
  type Annotation,
  type Check,
  type ChecksSummary,
  type CommitInfo,
  type FeedbackAuthor,
  MAX_FILE_TEXT_BYTES,
  MAX_LOG_BYTES,
  MAX_LOG_TAIL_BYTES,
  MAX_PR_COMMITS,
  type Forge,
  type IssueComment,
  type MergeResult,
  type PrFeedback,
  type PrRef,
  type PullRequest,
  type RepoRef,
  type Review,
  type ReviewComment,
  type ReviewThread,
  type RunBase,
  type SearchedPull,
} from "./types.ts";

/** A full commit SHA (SHA-1 or SHA-256), the only base a run's answer may hand to git. */
const FULL_SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

/**
 * GitHub's REST API (v3, api version 2022-11-28) for the calls Flowryn makes:
 * read a pull request, list a branch's pull requests, read a head's check runs
 * and commit statuses, read a PR's reviews and comments, and merge at an
 * exact head; GraphQL only for review threads' resolution, which REST lacks. Reads are conditional
 * (ETag / If-None-Match): an unchanged answer is a 304 that costs no rate
 * limit, which keeps the watcher's poll cheap (design section 4). The base
 * URL is configurable, so tests, the cleanup-guard fixtures and the lab point
 * the same code at a local fake forge.
 */

export type TokenSource = () => Promise<string | null>;

export interface GitHubOptions {
  apiUrl: string;
  webUrl: string;
  token: TokenSource;
  timeoutMs?: number;
  fetch?: typeof fetch;
  /** The daemon log, for the hourly spend lines (src/forge/spend.ts); none when absent. */
  log?: (line: string) => void;
  now?: () => number;
}

interface Cached {
  etag: string;
  body: unknown;
  /** The answer's size as sent, counted against MAX_CACHE_BYTES. */
  bytes: number;
}

/**
 * ETag cache entries, least recently used evicted first. The delivery watcher reads up to about
 * 10 URLs per watched PR (the pull, check runs and status, three feedback lists, its files and the
 * CODEOWNERS paths), so ~100 PRs touch ~1,000; twice that leaves room for a new head's URLs while
 * the old ones age out. This bounds the count only: a page of files with patches or a file's text
 * can be far larger than a pull, so MAX_CACHE_BYTES bounds the bytes.
 */
const MAX_CACHE = 2_000;
/** The cache's byte budget: ~1,000 watched answers of a typical 5 to 20 KB fit twice over. */
const MAX_CACHE_BYTES = 32 * 1024 * 1024;
/** An answer larger than this is not cached: it is read in full each time instead of pinning the budget. */
const MAX_CACHED_ANSWER_BYTES = 1024 * 1024;
const MAX_PAGES = 5;
const PER_PAGE = 100;
/** The most items list() reads. */
const MAX_LISTED = MAX_PAGES * PER_PAGE;
/** GitHub's search gives at most 1,000 results: ten pages of 100. */
const MAX_SEARCH_PAGES = 10;
const GH_TOKEN_TIMEOUT_MS = 5_000;
/** A failed `gh auth token` is asked again after this long, never sooner. */
export const GH_TOKEN_RETRY_MS = 5 * 60_000;

/** https://github.com/o/r(.git), git@github.com:o/r(.git) or ssh://git@github.com/o/r(.git) -> {owner, repo}. */
export function repoOf(url: string, webUrl = "https://github.com"): RepoRef | null {
  const host = hostOf(webUrl);
  const patterns = [
    new RegExp(`^https?://(?:[^@/]+@)?${escape(host)}/([^/\\s]+)/([^/\\s]+?)(?:\\.git)?/?$`),
    new RegExp(`^(?:ssh://)?git@${escape(host)}[:/]([^/\\s]+)/([^/\\s]+?)(?:\\.git)?/?$`),
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(url.trim());
    if (match) return { owner: match[1]!, repo: match[2]! };
  }
  return null;
}

/** <web_url>/<owner>/<repo>/pull/<n>[/...] -> the PR it names. */
export function parsePrUrl(url: string, webUrl = "https://github.com"): PrRef | null {
  const match = new RegExp(`^${escape(webUrl.replace(/\/+$/, ""))}/([^/\\s]+)/([^/\\s]+)/pull/(\\d+)(?:[/?#].*)?$`).exec(url.trim());
  if (!match) return null;
  return { owner: match[1]!, repo: match[2]!, number: Number(match[3]) };
}

/** The one spelling Flowryn records: <web_url>/<owner>/<repo>/pull/<n>. */
export function canonicalPrUrl(ref: PrRef, webUrl = "https://github.com"): string {
  return `${webUrl.replace(/\/+$/, "")}/${ref.owner}/${ref.repo}/pull/${ref.number}`;
}

function hostOf(webUrl: string): string {
  return webUrl.replace(/^https?:\/\//, "").replace(/\/.*$/, "");
}

function escape(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** A check run: completed with success, neutral or skipped is green; still running is pending; anything else is red. */
function checkRunState(run: { status?: unknown; conclusion?: unknown }): Check["state"] {
  if (run.status !== "completed") return "pending";
  return run.conclusion === "success" || run.conclusion === "neutral" || run.conclusion === "skipped" ? "green" : "red";
}

type CheckRunJson = {
  id?: unknown;
  name?: unknown;
  status?: unknown;
  conclusion?: unknown;
  head_sha?: unknown;
  started_at?: unknown;
  app?: { slug?: unknown } | null;
  output?: { annotations_count?: unknown } | null;
  check_suite?: { id?: unknown } | null;
};

/**
 * One check run per app and name: the latest. A head gets several runs of the
 * same check (a pull_request_target workflow on opened, edited and synchronize;
 * a re-run), and the older ones may have failed or been cancelled; GitHub's PR
 * page judges by the newest, and so does this. Newest is the later started_at,
 * then the higher id (GitHub's ids only grow).
 */
class LatestRuns {
  private readonly runs = new Map<string, { check: Check; startedAt: number }>();

  add(check: Check, startedAt: number): void {
    const key = `${check.app ?? ""}\u0000${check.name}`;
    const held = this.runs.get(key);
    if (held && (held.startedAt > startedAt || (held.startedAt === startedAt && (held.check.id ?? 0) > (check.id ?? 0)))) return;
    this.runs.set(key, { check, startedAt });
  }

  checks(): Check[] {
    return [...this.runs.values()].map((run) => run.check);
  }
}

/**
 * GitHub's GraphQL endpoint beside a REST base: Enterprise serves REST at
 * <host>/api/v3 and GraphQL at <host>/api/graphql; api.github.com (and the
 * fake forge) at <api_url>/graphql.
 */
export function graphqlUrl(apiUrl: string): string {
  const base = apiUrl.replace(/\/+$/, "");
  return base.endsWith("/api/v3") ? `${base.slice(0, -"/api/v3".length)}/api/graphql` : `${base}/graphql`;
}

const REVIEW_THREADS_QUERY =
  "query($owner:String!,$name:String!,$number:Int!,$after:String){repository(owner:$owner,name:$name){pullRequest(number:$number){reviewThreads(first:100,after:$after){nodes{isResolved comments(first:1){nodes{databaseId}}}pageInfo{hasNextPage endCursor}}}}}";

function authorOf(raw: { user?: { login?: unknown; type?: unknown } | null; author_association?: unknown }): FeedbackAuthor {
  return { login: str(raw.user?.login), bot: raw.user?.type === "Bot", association: str(raw.author_association) };
}

function idOf(raw: { id?: unknown }, what: string): number {
  if (typeof raw.id !== "number") throw new ForgeError("protocol", `${what} has no numeric id`);
  return raw.id;
}

function statusState(state: unknown): Check["state"] {
  if (state === "success") return "green";
  if (state === "pending") return "pending";
  return "red";
}

export class GitHubForge implements Forge {
  private readonly opts: GitHubOptions;
  private readonly cache = new Map<string, Cached>();
  private cacheBytes = 0;
  private readonly fetcher: typeof fetch;
  private readonly spend: SpendLog;

  constructor(opts: GitHubOptions) {
    this.opts = { ...opts, apiUrl: opts.apiUrl.replace(/\/+$/, ""), webUrl: opts.webUrl.replace(/\/+$/, "") };
    this.fetcher = opts.fetch ?? fetch;
    this.spend = new SpendLog(opts.log ?? (() => {}), opts.now ?? Date.now);
  }

  /** Requests made and 304s answered, for the watcher's log and the tests. */
  readonly stats = { requests: 0, notModified: 0 };

  private async headers(extra: Record<string, string> = {}): Promise<Record<string, string>> {
    const headers: Record<string, string> = { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "flowryn", ...extra };
    const token = await this.opts.token();
    if (token) headers.Authorization = `Bearer ${token}`;
    return headers;
  }

  /** One fetch, accounted for: the request count, the spend tally and its rate-limit remaining; a failed fetch is `unreachable`. */
  private async send(url: string, init: RequestInit, what: string): Promise<{ response: Response; tally: ReturnType<SpendLog["sent"]> }> {
    this.stats.requests++;
    const tally = this.spend.sent(forgeCaller());
    let response: Response;
    try {
      response = await this.fetcher(url, init);
    } catch (error) {
      throw new ForgeError("unreachable", `${what}: ${(error as Error).message}`);
    }
    const remaining = Number(response.headers.get("x-ratelimit-remaining") ?? "");
    if (response.headers.has("x-ratelimit-remaining") && Number.isFinite(remaining)) tally.remaining = remaining;
    return { response, tally };
  }

  private async request(method: string, path: string, body?: unknown, url = `${this.opts.apiUrl}${path}`, fresh = false): Promise<{ status: number; body: unknown; headers: Headers }> {
    const cached = method === "GET" && !fresh ? this.cache.get(url) : undefined;
    const headers = await this.headers(cached ? { "If-None-Match": cached.etag } : body === undefined ? {} : { "Content-Type": "application/json" });
    const { response, tally } = await this.send(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(this.opts.timeoutMs ?? 15_000) }, `${method} ${path}`);
    // The deadline covers the body too: a stalled body is a failed request, never a raw AbortError.
    let text: string;
    try {
      text = await response.text();
    } catch (error) {
      throw new ForgeError("unreachable", `${method} ${path}: reading the answer: ${(error as Error).message}`, response.status);
    }
    if (response.status === 304 && cached) {
      this.stats.notModified++;
      tally.notModified++;
      // A hit counts as a use: the URLs read every pass are the last to be evicted.
      this.remember(url, cached);
      return { status: 200, body: cached.body, headers: response.headers };
    }
    let parsed: unknown = null;
    if (text.length > 0) {
      try {
        parsed = JSON.parse(text);
      } catch {
        if (response.ok) throw new ForgeError("protocol", `${method} ${path}: the answer is not JSON`, response.status);
      }
    }
    if (response.ok && method === "GET") {
      const etag = response.headers.get("etag");
      if (etag) this.remember(url, { etag, body: parsed, bytes: Buffer.byteLength(text) });
    }
    if (method !== "GET") this.forget(path);
    if (!response.ok) throw this.errorFor(method, path, response, parsed);
    return { status: response.status, body: parsed, headers: response.headers };
  }

  /** Stores (or refreshes) an entry as the most recently used, then evicts the least recently used until under both bounds. */
  private remember(url: string, entry: Cached): void {
    this.drop(url);
    if (entry.bytes > MAX_CACHED_ANSWER_BYTES) return;
    this.cache.set(url, entry);
    this.cacheBytes += entry.bytes;
    for (const oldest of this.cache.keys()) {
      if (this.cache.size <= MAX_CACHE && this.cacheBytes <= MAX_CACHE_BYTES) break;
      this.drop(oldest);
    }
  }

  private drop(url: string): void {
    const entry = this.cache.get(url);
    if (!entry) return;
    this.cache.delete(url);
    this.cacheBytes -= entry.bytes;
  }

  /** A mutation invalidates every cached read of the same repository, so the next read sees it. */
  private forget(path: string): void {
    const repo = /^\/repos\/[^/]+\/[^/]+/.exec(path)?.[0];
    if (!repo) return;
    for (const url of this.cache.keys()) if (url.startsWith(`${this.opts.apiUrl}${repo}/`)) this.drop(url);
  }

  private errorFor(method: string, path: string, response: Response, body: unknown): ForgeError {
    const message = `${method} ${path}: ${response.status} ${str((body as { message?: unknown } | null)?.message) || response.statusText}`;
    const remaining = response.headers.get("x-ratelimit-remaining");
    const reset = Number(response.headers.get("x-ratelimit-reset") ?? "");
    const retryAfter = Number(response.headers.get("retry-after") ?? "");
    if (response.status === 429 || (response.status === 403 && (remaining === "0" || Number.isFinite(retryAfter) && retryAfter > 0))) {
      const retryAt = Number.isFinite(retryAfter) && retryAfter > 0 ? Date.now() + retryAfter * 1000 : Number.isFinite(reset) && reset > 0 ? reset * 1000 : null;
      return new ForgeError("rate_limited", message, response.status, retryAt);
    }
    if (response.status === 404) return new ForgeError("not_found", message, 404);
    if (response.status === 401 || response.status === 403) return new ForgeError("auth", message, response.status);
    if (response.status === 409) return new ForgeError("conflict", message, 409);
    if (response.status === 405 || response.status === 422) return new ForgeError("refused", message, response.status);
    return new ForgeError("unreachable", message, response.status);
  }

  private toPull(raw: unknown): PullRequest {
    const pr = raw as Record<string, any> | null;
    if (!pr || typeof pr.number !== "number" || !pr.head || typeof pr.head.sha !== "string") throw new ForgeError("protocol", "a pull request answer is missing number or head.sha");
    const merged = pr.merged === true || (typeof pr.merged_at === "string" && pr.merged_at.length > 0);
    const base = pr.base?.repo?.full_name ? String(pr.base.repo.full_name).split("/") : [];
    const url = base.length === 2 ? `${this.opts.webUrl}/${base[0]}/${base[1]}/pull/${pr.number}` : str(pr.html_url);
    return {
      number: pr.number,
      url,
      title: str(pr.title),
      state: merged ? "merged" : pr.state === "open" ? "open" : "closed",
      draft: pr.draft === true,
      headSha: pr.head.sha,
      headRef: str(pr.head.ref),
      headRepo: str(pr.head.repo?.full_name),
      baseRef: str(pr.base?.ref),
      // An open PR's merge_commit_sha is GitHub's test merge, not a landing: only a merged PR's counts.
      mergeSha: merged && typeof pr.merge_commit_sha === "string" && pr.merge_commit_sha.length > 0 ? pr.merge_commit_sha : null,
      mergedAt: merged ? str(pr.merged_at) || null : null,
      // Only a single-PR answer carries it; a list answer and a closed PR read null.
      mergeable: !merged && pr.state === "open" && typeof pr.mergeable === "boolean" ? pr.mergeable : null,
      ...(typeof pr.user?.login === "string" ? { author: pr.user.login } : {}),
      ...("body" in pr ? { body: typeof pr.body === "string" ? pr.body : null } : {}),
    };
  }

  async pullCommits(ref: PrRef): Promise<CommitInfo[]> {
    const items = await this.list(`/repos/${enc(ref.owner)}/${enc(ref.repo)}/pulls/${ref.number}/commits`, "a pull request's commit list");
    // GitHub lists at most MAX_PR_COMMITS; a full last page cannot prove there are no more.
    if (items.length >= MAX_PR_COMMITS) throw new ForgeError("refused", `${ref.owner}/${ref.repo}#${ref.number} has ${MAX_PR_COMMITS} or more commits, more than GitHub lists`);
    return items.map((item) => {
      if (typeof item.sha !== "string" || typeof item.commit?.message !== "string") throw new ForgeError("protocol", "a pull request commit is missing sha or commit.message");
      return { sha: item.sha, message: item.commit.message, authorEmail: str(item.commit.author?.email), committerEmail: str(item.commit.committer?.email) };
    });
  }

  async pull(ref: PrRef, opts: { fresh?: boolean } = {}): Promise<PullRequest> {
    const path = `/repos/${enc(ref.owner)}/${enc(ref.repo)}/pulls/${ref.number}`;
    const { body } = await this.request("GET", path, undefined, `${this.opts.apiUrl}${path}`, opts.fresh ?? false);
    return this.toPull(body);
  }

  async pullsForBranch(repo: RepoRef, branch: string): Promise<PullRequest[]> {
    const head = encodeURIComponent(`${repo.owner}:${branch}`);
    const { body } = await this.request("GET", `/repos/${enc(repo.owner)}/${enc(repo.repo)}/pulls?state=all&head=${head}&per_page=${PER_PAGE}&sort=created&direction=desc`);
    if (!Array.isArray(body)) throw new ForgeError("protocol", "a pull request list is not a list");
    return body.map((pr) => this.toPull(pr)).filter((pr) => pr.headRef === branch);
  }

  async checks(repo: RepoRef, sha: string): Promise<ChecksSummary> {
    const latest = new LatestRuns();
    let seen = 0;
    let headSha = "";
    const base = `/repos/${enc(repo.owner)}/${enc(repo.repo)}/commits/${enc(sha)}`;
    for (let page = 1; page <= MAX_PAGES; page++) {
      const { body } = await this.request("GET", `${base}/check-runs?per_page=${PER_PAGE}&page=${page}`);
      const runs = (body as { check_runs?: unknown; total_count?: unknown } | null)?.check_runs;
      if (!Array.isArray(runs)) throw new ForgeError("protocol", "check runs answer has no check_runs list");
      for (const run of runs as CheckRunJson[]) {
        headSha ||= str(run.head_sha);
        const check: Check = { name: str(run.name) || "check", state: checkRunState(run), detail: str(run.conclusion) || str(run.status) };
        if (typeof run.id === "number") check.id = run.id;
        if (typeof run.app?.slug === "string") check.app = run.app.slug;
        if (typeof run.output?.annotations_count === "number") check.annotations = run.output.annotations_count;
        if (typeof run.check_suite?.id === "number") check.suite = run.check_suite.id;
        latest.add(check, Date.parse(str(run.started_at)) || 0);
        seen++;
      }
      const total = Number((body as { total_count?: unknown }).total_count ?? runs.length);
      if (runs.length < PER_PAGE || seen >= total) break;
    }
    const checks = latest.checks();
    const { body } = await this.request("GET", `${base}/status`);
    const statuses = (body as { statuses?: unknown } | null)?.statuses;
    if (Array.isArray(statuses)) {
      for (const status of statuses as { context?: unknown; state?: unknown }[]) {
        checks.push({ name: str(status.context) || "status", state: statusState(status.state), detail: str(status.state) });
      }
    }
    headSha ||= str((body as { sha?: unknown } | null)?.sha);
    return headSha ? { ...summarize(checks), headSha } : summarize(checks);
  }

  /**
   * One page of the head's pull_request runs (the newest 100 is every workflow's newest in practice), the newest of
   * each workflow kept, its base read from the pull_requests entry for this head; anything else reads as no base.
   */
  async runBases(repo: RepoRef, headSha: string): Promise<RunBase[]> {
    const newest = new Map<string, RunBase>();
    for (const run of await this.headRuns(repo, headSha, "pull_request")) {
      if (typeof run.id !== "number") continue;
      const workflow = String(run.workflow_id ?? run.name ?? "");
      const pr = (Array.isArray(run.pull_requests) ? (run.pull_requests as Record<string, any>[]) : []).find((p) => p?.head?.sha === headSha);
      const base = pr?.base?.sha;
      const found: RunBase = { workflow, runId: run.id, createdAt: str(run.created_at), baseSha: typeof base === "string" && FULL_SHA.test(base) ? base : null };
      const kept = newest.get(workflow);
      if (!kept || found.createdAt > kept.createdAt || (found.createdAt === kept.createdAt && found.runId > kept.runId)) newest.set(workflow, found);
    }
    return [...newest.values()];
  }

  async runSuites(repo: RepoRef, headSha: string, event: string): Promise<Set<number>> {
    const suites = new Set<number>();
    for (const run of await this.headRuns(repo, headSha, event)) {
      if (typeof run.check_suite_id === "number") suites.add(run.check_suite_id);
    }
    return suites;
  }

  /** One page of the workflow runs `event` triggered at `headSha` (the newest 100), only those whose head is that commit. */
  private async headRuns(repo: RepoRef, headSha: string, event: string): Promise<Record<string, any>[]> {
    const { body } = await this.request("GET", `/repos/${enc(repo.owner)}/${enc(repo.repo)}/actions/runs?head_sha=${enc(headSha)}&event=${enc(event)}&per_page=${PER_PAGE}`);
    const runs = (body as { workflow_runs?: unknown } | null)?.workflow_runs;
    if (!Array.isArray(runs)) throw new ForgeError("protocol", "a workflow runs answer has no workflow_runs list");
    return (runs as Record<string, any>[]).filter((run) => run?.head_sha === headSha);
  }

  async annotations(repo: RepoRef, checkRunId: number): Promise<Annotation[]> {
    const { body } = await this.request("GET", `/repos/${enc(repo.owner)}/${enc(repo.repo)}/check-runs/${checkRunId}/annotations?per_page=${PER_PAGE}`);
    if (!Array.isArray(body)) throw new ForgeError("protocol", "an annotations answer is not a list");
    return (body as { annotation_level?: unknown; message?: unknown }[]).map((a) => ({ level: str(a.annotation_level), message: str(a.message) }));
  }

  async merge(ref: PrRef, sha: string, method: string, title: string): Promise<MergeResult> {
    const { body } = await this.request("PUT", `/repos/${enc(ref.owner)}/${enc(ref.repo)}/pulls/${ref.number}/merge`, { sha, merge_method: method, commit_title: title });
    const answer = body as { merged?: unknown; sha?: unknown; message?: unknown } | null;
    return { merged: answer?.merged === true, sha: typeof answer?.sha === "string" ? answer.sha : null, message: str(answer?.message) };
  }

  async setBase(ref: PrRef, base: string): Promise<PullRequest> {
    const { body } = await this.request("PATCH", `/repos/${enc(ref.owner)}/${enc(ref.repo)}/pulls/${ref.number}`, { base });
    return this.toPull(body);
  }

  /** Every item of a paged REST list, up to MAX_PAGES pages; each page is a conditional read. */
  private async list(path: string, what: string): Promise<Record<string, any>[]> {
    const items: Record<string, any>[] = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const { body } = await this.request("GET", `${path}?per_page=${PER_PAGE}&page=${page}`);
      if (!Array.isArray(body)) throw new ForgeError("protocol", `${what} is not a list`);
      items.push(...(body as Record<string, any>[]));
      if (body.length < PER_PAGE) break;
    }
    return items;
  }

  async feedback(ref: PrRef): Promise<PrFeedback> {
    const repo = `/repos/${enc(ref.owner)}/${enc(ref.repo)}`;
    const [reviews, comments, issueComments] = await Promise.all([
      this.list(`${repo}/pulls/${ref.number}/reviews`, "a reviews answer"),
      this.list(`${repo}/pulls/${ref.number}/comments`, "a review comments answer"),
      this.list(`${repo}/issues/${ref.number}/comments`, "an issue comments answer"),
    ]);
    return {
      reviews: reviews.map(
        (r): Review => ({ id: idOf(r, "a review"), author: authorOf(r), state: str(r.state), body: str(r.body), at: str(r.submitted_at), url: str(r.html_url) }),
      ),
      reviewComments: comments.map(
        (c): ReviewComment => ({
          id: idOf(c, "a review comment"),
          author: authorOf(c),
          body: str(c.body),
          at: str(c.created_at),
          url: str(c.html_url),
          path: str(c.path),
          line: typeof c.line === "number" ? c.line : typeof c.original_line === "number" ? c.original_line : null,
          inReplyTo: typeof c.in_reply_to_id === "number" ? c.in_reply_to_id : null,
        }),
      ),
      issueComments: issueComments.map((c): IssueComment => ({ id: idOf(c, "an issue comment"), author: authorOf(c), body: str(c.body), at: str(c.created_at), url: str(c.html_url) })),
    };
  }

  async pullFiles(ref: PrRef): Promise<string[]> {
    const items = await this.list(`/repos/${enc(ref.owner)}/${enc(ref.repo)}/pulls/${ref.number}/files`, "a pull request's file list");
    // A list as long as list() reads at most may have been cut off: never pass a partial list.
    if (items.length >= MAX_LISTED) throw new ForgeError("refused", `${ref.owner}/${ref.repo}#${ref.number} changes ${MAX_LISTED} or more files, more than are read`);
    return items.map((item) => str(item.filename)).filter((f) => f.length > 0);
  }

  async searchPulls(query: string): Promise<{ pulls: SearchedPull[]; complete: boolean }> {
    const pulls = new Map<string, SearchedPull>();
    let total = 0;
    let incomplete = false;
    for (let page = 1; page <= MAX_SEARCH_PAGES; page++) {
      const { body } = await this.request("GET", `/search/issues?q=${encodeURIComponent(query)}&per_page=${PER_PAGE}&page=${page}`);
      const answer = body as { total_count?: unknown; incomplete_results?: unknown; items?: unknown } | null;
      if (!answer || typeof answer.total_count !== "number" || !Array.isArray(answer.items)) throw new ForgeError("protocol", "a search answer has no total_count or items");
      total = answer.total_count;
      incomplete ||= answer.incomplete_results === true;
      for (const item of answer.items as Record<string, any>[]) {
        const pull = this.toSearchedPull(item);
        if (pull) pulls.set(pull.url.toLowerCase(), pull);
      }
      if (answer.items.length < PER_PAGE || pulls.size >= total) break;
    }
    return { pulls: [...pulls.values()], complete: !incomplete && pulls.size >= total };
  }

  /** A search item that is a PR, or null (an issue, or one with no repository). */
  private toSearchedPull(item: Record<string, any>): SearchedPull | null {
    if (typeof item.number !== "number" || !item.pull_request) return null;
    const repo = /\/repos\/([^/]+)\/([^/]+)$/.exec(str(item.repository_url));
    if (!repo) return null;
    const owner = decodeURIComponent(repo[1]!);
    const name = decodeURIComponent(repo[2]!);
    const created = Date.parse(str(item.created_at));
    return {
      url: `${this.opts.webUrl}/${owner}/${name}/pull/${item.number}`,
      owner,
      repo: name,
      number: item.number,
      title: str(item.title),
      body: typeof item.body === "string" ? item.body : null,
      draft: item.draft === true,
      author: typeof item.user?.login === "string" ? item.user.login : null,
      createdAt: Number.isFinite(created) ? created : 0,
    };
  }

  /**
   * The contents API's JSON answer (base64 text, up to 1 MB, through the same conditional read as every GET);
   * a directory or a file over MAX_FILE_TEXT_BYTES is not read as text.
   */
  async fileText(repo: RepoRef, path: string, ref: string): Promise<string | null> {
    const filePath = path.split("/").map(encodeURIComponent).join("/");
    let body: unknown;
    try {
      ({ body } = await this.request("GET", `/repos/${enc(repo.owner)}/${enc(repo.repo)}/contents/${filePath}?ref=${encodeURIComponent(ref)}`));
    } catch (error) {
      if (isForgeNotFound(error)) return null;
      throw error;
    }
    const file = body as { type?: unknown; size?: unknown; encoding?: unknown; content?: unknown } | null;
    if (!file || Array.isArray(body) || file.type !== "file") return null;
    if (typeof file.size === "number" && file.size > MAX_FILE_TEXT_BYTES) throw new ForgeError("refused", `${repo.owner}/${repo.repo}:${path} is ${file.size} bytes, more than ${MAX_FILE_TEXT_BYTES} are read`);
    if (file.encoding !== "base64" || typeof file.content !== "string") throw new ForgeError("protocol", `${repo.owner}/${repo.repo}:${path} is not base64 text`);
    const text = Buffer.from(file.content, "base64");
    if (text.length > MAX_FILE_TEXT_BYTES) throw new ForgeError("refused", `${repo.owner}/${repo.repo}:${path} is more than ${MAX_FILE_TEXT_BYTES} bytes`);
    return text.toString("utf8");
  }

  /**
   * GitHub answers a job's log with a redirect to short-lived signed storage on another host: the token goes only to
   * the API (the first request, redirect not followed), and the signed URL is read with no credential at all.
   */
  async jobLogTail(repo: RepoRef, jobId: number): Promise<string | null> {
    const path = `/repos/${enc(repo.owner)}/${enc(repo.repo)}/actions/jobs/${jobId}/logs`;
    const signal = AbortSignal.timeout(this.opts.timeoutMs ?? 15_000);
    const fetchOnce = async (url: string, headers: Record<string, string>): Promise<Response> => (await this.send(url, { method: "GET", headers, redirect: "manual", signal }, `GET ${path}`)).response;
    let response = await fetchOnce(`${this.opts.apiUrl}${path}`, await this.headers());
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel();
      const location = response.headers.get("location") ?? "";
      if (!this.signedLogUrl(location)) throw new ForgeError("protocol", `GET ${path}: the log redirect is not an https URL`);
      response = await fetchOnce(location, { "User-Agent": "flowryn" });
    }
    if (response.status === 404 || response.status === 410) {
      await response.body?.cancel();
      return null;
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw this.errorFor("GET", path, response, null);
    }
    return readTail(response, MAX_LOG_TAIL_BYTES, MAX_LOG_BYTES, path);
  }

  /** Where a log redirect may point: https anywhere (GitHub's signed storage), or the API's own origin (a fake forge). */
  private signedLogUrl(location: string): boolean {
    try {
      const url = new URL(location);
      return url.protocol === "https:" || url.origin === new URL(this.opts.apiUrl).origin;
    } catch {
      return false;
    }
  }

  async reviewThreads(ref: PrRef): Promise<ReviewThread[]> {
    const threads: ReviewThread[] = [];
    let after: string | null = null;
    for (let page = 1; page <= MAX_PAGES; page++) {
      const variables = { owner: ref.owner, name: ref.repo, number: ref.number, after };
      const { body } = await this.request("POST", "/graphql", { query: REVIEW_THREADS_QUERY, variables }, graphqlUrl(this.opts.apiUrl));
      const answer = body as { data?: any; errors?: { type?: unknown; message?: unknown }[] } | null;
      if (Array.isArray(answer?.errors) && answer.errors.length > 0) {
        const first = answer.errors[0]!;
        throw new ForgeError(first.type === "NOT_FOUND" ? "not_found" : "protocol", `POST /graphql reviewThreads: ${str(first.message) || "an error"}`);
      }
      const connection = answer?.data?.repository?.pullRequest?.reviewThreads;
      if (!connection || !Array.isArray(connection.nodes)) throw new ForgeError("protocol", "a reviewThreads answer has no nodes list");
      for (const node of connection.nodes as { isResolved?: unknown; comments?: { nodes?: { databaseId?: unknown }[] } }[]) {
        const root = node.comments?.nodes?.[0]?.databaseId;
        threads.push({ resolved: node.isResolved === true, rootCommentId: typeof root === "number" ? root : null });
      }
      if (connection.pageInfo?.hasNextPage !== true || typeof connection.pageInfo?.endCursor !== "string") break;
      after = connection.pageInfo.endCursor;
    }
    return threads;
  }
}

function enc(part: string): string {
  return encodeURIComponent(part);
}

/**
 * The last `keep` bytes of a body, read as it streams; null once it passes `max` (the read stops there). The text
 * may start mid-line, and a cut multi-byte character decodes as a replacement character, never an error.
 */
async function readTail(response: Response, keep: number, max: number, path: string): Promise<string | null> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let kept = 0;
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > max) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
      kept += value.byteLength;
      while (chunks.length > 1 && kept - chunks[0]!.byteLength >= keep) kept -= chunks.shift()!.byteLength;
    }
  } catch (error) {
    throw new ForgeError("unreachable", `GET ${path}: reading the log: ${(error as Error).message}`, response.status);
  }
  const joined = new Uint8Array(kept);
  let at = 0;
  for (const chunk of chunks) {
    joined.set(chunk, at);
    at += chunk.byteLength;
  }
  return new TextDecoder().decode(joined.subarray(Math.max(0, kept - keep)));
}

/** A token is only ever sent to GitHub's own API: api.github.com, or an Enterprise API on the web host. */
export function sendsToken(apiUrl: string, webUrl: string): boolean {
  const apiHost = hostOf(apiUrl);
  return apiHost === "api.github.com" || apiHost === hostOf(webUrl);
}

export interface GhToken {
  token: string | null;
  /** Why there is none, without the output (it may hold a token). */
  why: string;
}

/** `gh auth token` for the web host (the user's own gh login), bounded by runBounded. */
export async function ghAuthToken(gh: string, webUrl: string, timeoutMs = GH_TOKEN_TIMEOUT_MS): Promise<GhToken> {
  const result = await runBounded([gh, "auth", "token", "--hostname", hostOf(webUrl)], { label: "gh auth token", timeoutMs, stderr: "ignore" });
  const token = result.code === 0 ? result.stdout.trim() : "";
  if (token.length > 0) return { token, why: "" };
  if (result.timedOut) return { token: null, why: `gh auth token took over ${timeoutMs / 1000} s` };
  if (result.spawnError) return { token: null, why: `gh auth token did not start: ${result.spawnError}` };
  return { token: null, why: result.code === 0 ? "gh auth token printed nothing" : `gh auth token exited ${result.code}` };
}

export interface TokenSourceOptions {
  ghTimeoutMs?: number;
  retryMs?: number;
  now?: () => number;
  /** The daemon log: one line when requests start going without a token, one when a token is back. */
  log?: (line: string) => void;
}

/**
 * The daemon's token: the first set variable in [github] token_env, else
 * `gh auth token` for the web host. A token gh gives is kept; a failed lookup
 * (the keychain locked with no desktop session, gh logged out) is asked again
 * after GH_TOKEN_RETRY_MS, never sooner, and lookups under way are shared. A
 * token is only ever sent to GitHub's own API (sendsToken); an api_url
 * anywhere else (the fake forge in tests and the lab) gets none, so a
 * credential never reaches it. No token works for a public repository, at
 * GitHub's unauthenticated limit of 60 requests an hour: the log says so once
 * per spell, naming the host, never the token.
 */
export function tokenSource(env: NodeJS.ProcessEnv, names: string[], gh: string | null, apiUrl: string, webUrl: string, opts: TokenSourceOptions = {}): TokenSource {
  const trusted = sendsToken(apiUrl, webUrl);
  const apiHost = hostOf(apiUrl);
  const now = opts.now ?? Date.now;
  const retryMs = opts.retryMs ?? GH_TOKEN_RETRY_MS;
  const log = opts.log ?? (() => {});
  let found: string | null = null;
  let failedAt = Number.NEGATIVE_INFINITY;
  let why = gh ? "" : `${names.length > 0 ? `none of ${names.join(", ")} is set` : "no token variable is named"} and gh is not found`;
  let lookup: Promise<void> | null = null;
  let warned = false;
  const fromGh = async (): Promise<string | null> => {
    if (found || !gh || now() - failedAt < retryMs) return found;
    lookup ??= ghAuthToken(gh, webUrl, opts.ghTimeoutMs)
      .then((answer) => {
        found = answer.token;
        if (!found) {
          failedAt = now();
          why = `${answer.why}; asked again every ${retryMs / 60_000} min`;
        }
      })
      .finally(() => {
        lookup = null;
      });
    await lookup;
    return found;
  };
  return async () => {
    if (!trusted) return null;
    for (const name of names) {
      const value = env[name];
      if (value && value.length > 0) return value;
    }
    const token = await fromGh();
    if (!token && !warned) {
      warned = true;
      log(`github: requests to ${apiHost} go without a token, at GitHub's limit of 60 an hour (${why})`);
    } else if (token && warned) {
      warned = false;
      log(`github: requests to ${apiHost} carry a token again (gh auth token)`);
    }
    return token;
  };
}
