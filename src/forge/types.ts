/**
 * The forge (design section 6, rank 1: a system of record). v1 speaks to
 * GitHub only; the interface is what the named-head gate, the watcher, the
 * merge gate and the cleanup guard need, so a test or a fixture can put a
 * fake forge behind it.
 */

export interface RepoRef {
  owner: string;
  repo: string;
}

export interface PrRef extends RepoRef {
  number: number;
}

export type PrState = "open" | "closed" | "merged";

export interface PullRequest {
  number: number;
  /** The canonical web URL, <web_url>/<owner>/<repo>/pull/<n>. */
  url: string;
  title: string;
  state: PrState;
  draft: boolean;
  headSha: string;
  headRef: string;
  /** owner/repo the head branch lives in (a fork differs from the base repo). */
  headRepo: string;
  baseRef: string;
  /** Set only once the PR reads merged: the merge commit, the proof that it landed. */
  mergeSha: string | null;
  mergedAt: string | null;
  /**
   * GitHub's word on an open PR: false when it conflicts with its base, true
   * when it merges cleanly, null while GitHub is still computing it (or for a
   * PR that is not open).
   */
  mergeable: boolean | null;
  /** The login that opened the PR; absent when the forge did not say. */
  author?: string;
  /** The PR's description; absent when the forge did not say, null when it is empty. */
  body?: string | null;
}

export type CheckState = "green" | "red" | "pending";

export interface Check {
  name: string;
  state: CheckState;
  /** The forge's own word: a check run's conclusion or status, a commit status's state. */
  detail: string;
  /** A check run's id (a commit status has none), for its annotations. */
  id?: number;
  /** The app that made the check run, such as github-actions. */
  app?: string;
  /** How many annotations the check run has. */
  annotations?: number;
  /** The check run's check suite id: what ties it to the workflow run, and so the event, that made it. */
  suite?: number;
}

export interface Annotation {
  level: string;
  message: string;
}

export interface ChecksSummary {
  /** red if any is red, else pending if any is pending, else green; none when the head has no checks. */
  state: CheckState | "none";
  checks: Check[];
  /** The commit the checks are for, when the forge said: what a branch name was read as. */
  headSha?: string;
}

/** Who wrote a review or a comment. */
export interface FeedbackAuthor {
  login: string;
  /** A GitHub App or bot account (user.type Bot). */
  bot: boolean;
  /** GitHub's author_association: OWNER, MEMBER, COLLABORATOR, CONTRIBUTOR, NONE… */
  association: string;
}

/** A submitted PR review. */
export interface Review {
  id: number;
  author: FeedbackAuthor;
  /** APPROVED, CHANGES_REQUESTED, COMMENTED, DISMISSED or PENDING. */
  state: string;
  body: string;
  /** submitted_at, ISO 8601. */
  at: string;
  url: string;
}

/** An inline review comment, on a line of the diff. */
export interface ReviewComment {
  id: number;
  author: FeedbackAuthor;
  body: string;
  at: string;
  url: string;
  path: string;
  line: number | null;
  /** The comment this one replies to; null for the first comment of a thread. */
  inReplyTo: number | null;
}

/** A comment on the PR's conversation tab. */
export interface IssueComment {
  id: number;
  author: FeedbackAuthor;
  body: string;
  at: string;
  url: string;
}

/** Everything reviewers wrote on a PR, as the three REST lists give it. */
export interface PrFeedback {
  reviews: Review[];
  reviewComments: ReviewComment[];
  issueComments: IssueComment[];
}

/** An inline review thread: whether it is resolved, named by its first comment. */
export interface ReviewThread {
  resolved: boolean;
  rootCommentId: number | null;
}

export interface MergeResult {
  /** The forge said it merged; the proof is still the PR reading merged with a merge commit. */
  merged: boolean;
  sha: string | null;
  message: string;
}

export type ForgeErrorKind = "unreachable" | "rate_limited" | "not_found" | "auth" | "refused" | "conflict" | "protocol";

export class ForgeError extends Error {
  readonly kind: ForgeErrorKind;
  readonly status: number | null;
  /** When a rate limit ends (ms), if the forge said. */
  readonly retryAt: number | null;

  constructor(kind: ForgeErrorKind, message: string, status: number | null = null, retryAt: number | null = null) {
    super(message);
    this.name = "ForgeError";
    this.kind = kind;
    this.status = status;
    this.retryAt = retryAt;
  }
}

/** The failures that mean GitHub cannot be asked: down, rate-limited, refusing the token, or answering nonsense. The watchers back off on these. */
export function isForgeOutage(error: unknown): error is ForgeError {
  return error instanceof ForgeError && (error.kind === "unreachable" || error.kind === "rate_limited" || error.kind === "auth" || error.kind === "protocol");
}

/** GitHub answered that the thing asked for does not exist. */
export function isForgeNotFound(error: unknown): error is ForgeError {
  return error instanceof ForgeError && error.kind === "not_found";
}

/** A commit as the merge gate reads it: from the forge for a PR, from git for a local delivery. */
export interface CommitInfo {
  sha: string;
  message: string;
  authorEmail: string;
  committerEmail: string;
}

/**
 * The newest pull_request workflow run of one workflow at a PR head, and the base commit it tested the head merged
 * with: GitHub keeps the base main had when the run started (read live on slidehq/signal, 2026-12-09). Null when
 * GitHub does not say (a merged or closed PR's runs, a fork's).
 */
export interface RunBase {
  workflow: string;
  runId: number;
  createdAt: string;
  baseSha: string | null;
}

/** GitHub's cap on a PR's commit list (REST: pulls/{n}/commits). */
export const MAX_PR_COMMITS = 250;

export interface Forge {
  /** `fresh`: skip the conditional (ETag) read, for a caller that doubts a cached answer. */
  pull(ref: PrRef, opts?: { fresh?: boolean }): Promise<PullRequest>;
  /** PRs whose head is `branch` in this repo, newest first, any state. */
  pullsForBranch(repo: RepoRef, branch: string): Promise<PullRequest[]>;
  checks(repo: RepoRef, sha: string): Promise<ChecksSummary>;
  /** The newest pull_request workflow run of each workflow at `headSha`, with the base it tested (the merge gate's merge check). */
  runBases(repo: RepoRef, headSha: string): Promise<RunBase[]>;
  /** The check suite ids of the workflow runs at `headSha` that `event` (such as pull_request_target) triggered. */
  runSuites(repo: RepoRef, headSha: string, event: string): Promise<Set<number>>;
  /** A check run's annotations: how the merge gate tells a job GitHub never started from one that failed. */
  annotations(repo: RepoRef, checkRunId: number): Promise<Annotation[]>;
  /** Merge at exactly `sha`: the forge refuses when the head moved (design section 7: bound to the head). */
  merge(ref: PrRef, sha: string, method: string, title: string): Promise<MergeResult>;
  /**
   * A PR's commits, oldest first (what a squash merge reads its co-authors from).
   * GitHub lists at most MAX_PR_COMMITS; a PR with more throws a `refused` error, never a partial list.
   */
  pullCommits(ref: PrRef): Promise<CommitInfo[]>;
  /** Point an open PR at another base branch (a stacked PR whose base landed); the PR as GitHub has it after. */
  setBase(ref: PrRef, base: string): Promise<PullRequest>;
  /** A PR's reviews, inline review comments and conversation comments (src/forge/feedback.ts reads them). */
  feedback(ref: PrRef): Promise<PrFeedback>;
  /** A PR's inline review threads and whether each is resolved: only GitHub's GraphQL API says. */
  reviewThreads(ref: PrRef): Promise<ReviewThread[]>;
  /**
   * The tail of an Actions job's log (a check run's id is its job's), at most MAX_LOG_TAIL_BYTES, for its failure
   * signature (src/forge/failure-signature.ts); null when GitHub no longer keeps it or it is longer than is read.
   */
  jobLogTail(repo: RepoRef, jobId: number): Promise<string | null>;
  /** The paths a PR changes; a PR with more files than the forge reads throws a `refused` error, never a partial list. */
  pullFiles(ref: PrRef): Promise<string[]>;
  /**
   * A file's text at a branch or commit (CODEOWNERS, go.mod); null when there is no such file. A file over
   * MAX_FILE_TEXT_BYTES throws a `refused` error, never a cut-off text.
   */
  fileText(repo: RepoRef, path: string, ref: string): Promise<string | null>;
  /**
   * The PRs a search names (`is:pr is:open author:@me org:acme`), every page GitHub gives up to its 1,000-result
   * cap. `complete` is false when GitHub said its answer is incomplete or more exist than were read.
   */
  searchPulls(query: string): Promise<{ pulls: SearchedPull[]; complete: boolean }>;
}

/** A PR as the issue search lists it: no head, base or checks (a `pull` read gives those). */
export interface SearchedPull {
  /** The canonical web URL, <web_url>/<owner>/<repo>/pull/<n>. */
  url: string;
  owner: string;
  repo: string;
  number: number;
  title: string;
  body: string | null;
  draft: boolean;
  author: string | null;
  /** When it was opened, ms since the epoch. */
  createdAt: number;
}

/** The largest file `fileText` reads: CODEOWNERS and go.mod files are far smaller. */
export const MAX_FILE_TEXT_BYTES = 256 * 1024;

/** The most of a job log's tail kept: the failing lines a test runner prints come last. */
export const MAX_LOG_TAIL_BYTES = 512 * 1024;
/** A job log longer than this is not read at all. */
export const MAX_LOG_BYTES = 32 * 1024 * 1024;

/** Summarise checks: red if any is red, else pending if any is pending, else green, or none. */
export function summarize(checks: Check[]): ChecksSummary {
  const state = checks.length === 0 ? "none" : checks.some((c) => c.state === "red") ? "red" : checks.some((c) => c.state === "pending") ? "pending" : "green";
  return { state, checks };
}

/** "green", "pending: ci/test", "red: lint, ci/test": one line for a prompt, a digest or `show`. */
export function checksLine(summary: ChecksSummary): string {
  if (summary.state === "none") return "no checks";
  if (summary.state === "green") return `green (${summary.checks.length})`;
  const names = summary.checks.filter((c) => c.state === summary.state).map((c) => c.name);
  return `${summary.state}: ${names.slice(0, 4).join(", ")}${names.length > 4 ? ` +${names.length - 4}` : ""}`;
}
