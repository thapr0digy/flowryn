import type { ReviewsConfig } from "../config/leader.ts";
import type { Db } from "../db/db.ts";
import { canonicalPrUrl, parsePrUrl, repoOf } from "../forge/github.ts";
import type { RepoRef } from "../forge/types.ts";
import { readSnapshot } from "../journal/snapshot.ts";
import type { ScopeLens } from "../leader/scope.ts";
import { deliveredOf, prEvidence, type PrEvidence } from "../lifecycle/delivery.ts";
import { taskTitle } from "../lifecycle/runs.ts";
import { runTicketKeys, titleKeys } from "../lifecycle/ticket.ts";
import { ageLabel } from "../util/age.ts";
import { sanitizeLine } from "../util/sanitize.ts";
import { DAEMON_MERGING_SQL } from "./items.ts";

/**
 * Review posts (docs/notes/2026-12-16-flowryn-groups-ready-54.md): the PRs waiting for the user's review,
 * grouped the way they are posted together in Slack. PRs that share a ticket, or that wait on one another,
 * are one post; waiting orders it. Who to tag comes from the repository's CODEOWNERS, else from who
 * reviewed its delivered PRs lately. Plain rules over Flowryn's records and what the delivery watcher read
 * (src/watch/review-facts.ts); no model. Flowryn prints the posts; it never posts them.
 */

/** Most people a PR names, and a post. */
export const MAX_PR_TAGS = 3;
export const MAX_POST_TAGS = 4;
/** Recent reviewers are those of the last this long. */
export const RECENT_REVIEWS_MS = 30 * 86_400_000;
/** The most of a PR description read for its dependencies, and the most references taken from it. */
const MAX_BODY_CHARS = 64 * 1024;
const MAX_BODY_REFS = 20;
const MAX_TITLE_CHARS = 120;

/** A delivered PR run waiting for the user: an open ready item, a ready run, no daemon merge under way. */
export interface ReviewPrRun {
  item: string;
  runId: string;
  taskId: string;
  projectId: string;
  url: string;
  baseBranch: string | null;
  /** When its ready item opened: a post's age, for the queue. */
  openedAt: number;
}

/** The runs whose PRs wait for the user's review; local-only branches are not PRs and are left out. */
export function reviewPrRuns(db: Db): ReviewPrRun[] {
  const rows = db
    .query(
      `SELECT i.id AS item, i.run_id, i.task_id, i.opened_at, p.project_id, r.base_branch FROM items i
       JOIN runs r ON r.id = i.run_id JOIN task_policy p ON p.task_id = i.task_id
       WHERE i.kind IN ('pr_ready','sensitive_action_waiting') AND i.state IN ('open','presented') AND r.state = 'ready'
         AND NOT ${DAEMON_MERGING_SQL}
       ORDER BY i.opened_at`,
    )
    .all() as { item: string; run_id: string; task_id: string; opened_at: number; project_id: string; base_branch: string | null }[];
  const seen = new Set<string>();
  const out: ReviewPrRun[] = [];
  for (const row of rows) {
    const delivered = deliveredOf(db, row.task_id);
    if (!delivered || delivered.kind !== "pr" || seen.has(delivered.ref)) continue;
    seen.add(delivered.ref);
    out.push({ item: row.item, runId: row.run_id, taskId: row.task_id, projectId: row.project_id, url: delivered.ref, baseBranch: row.base_branch, openedAt: row.opened_at });
  }
  return out;
}

/** Where a review PR came from: a Flowryn run waiting for review, or only GitHub's search (src/watch/review-search.ts). */
export type PrSource = "task" | "github";

/** One PR waiting for the user's review, from either source. */
export interface ReviewSource {
  url: string;
  source: PrSource;
  item: string | null;
  runId: string | null;
  taskId: string | null;
  projectId: string | null;
  baseBranch: string | null;
  openedAt: number;
}

interface GithubPrRow {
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

function githubPrRows(db: Db): GithubPrRow[] {
  return db.query("SELECT pr_url, task_id, title, tickets, draft, changes_requested, base_ref, evidence, created_at FROM review_github_prs ORDER BY created_at").all() as GithubPrRow[];
}

/** The project whose GitHub repository a PR is in, if one is: a GitHub-only PR is scoped by it. */
function projectOfRepo(db: Db, repo: RepoRef, webUrl: string): string | null {
  const projects = db.query("SELECT id, repo_url FROM projects WHERE removed_at IS NULL").all() as { id: string; repo_url: string }[];
  const owner = repo.owner.toLowerCase();
  const name = repo.repo.toLowerCase();
  return projects.find((p) => {
    const r = repoOf(p.repo_url, webUrl);
    return r !== null && r.owner.toLowerCase() === owner && r.repo.toLowerCase() === name;
  })?.id ?? null;
}

/**
 * Every PR waiting for review: the Flowryn runs' (reviewPrRuns), then the user's other open PRs GitHub's search
 * found (review_github_prs). A PR both name is the run's. Drafts are not; they are only counted.
 */
export function reviewSources(db: Db, webUrl: string): { sources: ReviewSource[]; drafts: ReviewSource[] } {
  const sources: ReviewSource[] = [];
  const drafts: ReviewSource[] = [];
  const seen = new Set<string>();
  for (const run of reviewPrRuns(db)) {
    seen.add(run.url.toLowerCase());
    const source: ReviewSource = { url: run.url, source: "task", item: run.item, runId: run.runId, taskId: run.taskId, projectId: run.projectId, baseBranch: run.baseBranch, openedAt: run.openedAt };
    (prEvidence(db, run.runId)?.draft ? drafts : sources).push(source);
  }
  for (const row of githubPrRows(db)) {
    if (seen.has(row.pr_url.toLowerCase())) continue;
    const ref = parsePrUrl(row.pr_url, webUrl);
    if (!ref) continue;
    const source: ReviewSource = { url: row.pr_url, source: "github", item: null, runId: null, taskId: row.task_id, projectId: projectOfRepo(db, ref, webUrl), baseBranch: row.base_ref, openedAt: row.created_at };
    (row.draft ? drafts : sources).push(source);
  }
  return { sources, drafts };
}

/** What a caller's lens lets it see: a run's PR by its task, a GitHub-only PR by its repository's project (else only an unscoped caller). */
function seenBy(lens: ScopeLens, source: ReviewSource): boolean {
  if (source.source === "task") return lens.task(source.taskId);
  return source.projectId ? lens.project(source.projectId) : !lens.restricted;
}

/** A Jira link's key (`https://acme.atlassian.net/browse/SEC-286`): a PR with no key in its title names its ticket so. */
const JIRA_BROWSE_LINK = /https?:\/\/[A-Za-z0-9.-]+\/browse\/([A-Z][A-Z0-9]+-\d+)\b/;

/** A PR's tickets: the keys in its title, else the first Jira link in its description. */
export function prTickets(title: string, body: string | null): string[] {
  const fromTitle = [...new Set(titleKeys(title))];
  if (fromTitle.length > 0) return fromTitle;
  const link = JIRA_BROWSE_LINK.exec((body ?? "").slice(0, MAX_BODY_CHARS));
  return link ? [link[1]!] : [];
}

export type CheckWord = "green" | "red" | "pending" | "none" | "unknown";

/** One PR, as the grouping reads it. */
export interface ReviewPr {
  url: string;
  owner: string;
  repo: string;
  number: number;
  source: PrSource;
  /** Its Flowryn ready item; null for a GitHub-only PR. */
  item: string | null;
  /** The task that delivered it, if one did. */
  task: string | null;
  project: string | null;
  title: string;
  tickets: string[];
  checks: { state: CheckWord; line: string; red: string[] };
  /** A reviewer's changes request that is not yet answered (pr_feedback, or GitHub's search for a GitHub-only PR). */
  changesRequested: boolean;
  openedAt: number;
  headRef: string | null;
  baseBranch: string | null;
  author: string | null;
  /** Who owns its changed files by CODEOWNERS; null until the watcher read it. */
  owners: string[] | null;
  /** Why the owners are thin: "no CODEOWNERS", "files not read". */
  ownersNote: string | null;
  readAt: number | null;
}

/** `before` merges first; `why` says how Flowryn knows. URLs are canonical PR URLs. */
export interface Edge {
  before: string;
  after: string;
  why: string;
}

export interface PostPr {
  ref: string;
  repo: string;
  url: string;
  source: PrSource;
  project: string | null;
  title: string;
  step: number;
  checks: string;
  state: CheckWord;
  after: string[];
  item: string | null;
  task: string | null;
}

/** Where a post's PRs came from, so a PR Flowryn did not deliver is visible as such. */
export type PostSource = "task" | "GitHub only" | "task + GitHub";

/** Where a post stands in the #reviews queue: put in the channel, the one to post now, or waiting (and why). */
export type PostState = "posted" | "next" | "waiting";

export interface ReviewPost {
  id: string;
  tickets: string[];
  title: string;
  order: "in order" | "any order" | "unclear (cycle)";
  source: PostSource;
  prs: PostPr[];
  tag: string[];
  tag_from: string;
  read: string;
  /** The highest Jira priority among its tickets, or "none" (then `priority_note` says why). */
  priority: string;
  priority_note: string | null;
  /** How long its oldest PR has waited for review. */
  age: string;
  state: PostState;
  /** Why a waiting post is not next: what blocks it, or the post ahead of it. */
  why: string | null;
  /** When it was put in #reviews, while its PR set is unchanged. */
  posted: { link: string; at: number } | null;
  slack: string;
}

interface Group {
  prs: ReviewPr[];
  steps: Map<string, number>;
  after: Map<string, Edge[]>;
  ordered: boolean;
  cycle: boolean;
}

function refLabel(pr: Pick<ReviewPr, "repo" | "number">): string {
  return `${pr.repo}#${pr.number}`;
}

/** Longest-path steps: a PR with nothing before it is step 1. PRs left in a cycle share the step after the rest. */
function steps(members: readonly ReviewPr[], edges: readonly Edge[]): { steps: Map<string, number>; cycle: boolean } {
  const indegree = new Map(members.map((p) => [p.url, 0]));
  for (const e of edges) indegree.set(e.after, (indegree.get(e.after) ?? 0) + 1);
  const step = new Map<string, number>();
  const ready = members.filter((p) => indegree.get(p.url) === 0).map((p) => p.url);
  for (const url of ready) step.set(url, 1);
  while (ready.length > 0) {
    const url = ready.shift()!;
    for (const e of edges.filter((x) => x.before === url)) {
      step.set(e.after, Math.max(step.get(e.after) ?? 0, step.get(url)! + 1));
      const left = indegree.get(e.after)! - 1;
      indegree.set(e.after, left);
      if (left === 0) ready.push(e.after);
    }
  }
  const cycle = members.some((p) => indegree.get(p.url)! > 0);
  if (cycle) {
    const last = Math.max(0, ...step.values());
    for (const p of members) if (indegree.get(p.url)! > 0) step.set(p.url, last + 1);
  }
  return { steps: step, cycle };
}

/**
 * Group PRs into posts: a shared ticket key or a dependency edge joins two PRs; edges also order them. Only
 * edges between two PRs of the set count. Within a post, PRs sort by step, then repository, then number.
 */
export function groupReviewPosts(prs: readonly ReviewPr[], edges: readonly Edge[]): Group[] {
  const index = new Map(prs.map((p, i) => [p.url.toLowerCase(), i]));
  const parent = prs.map((_, i) => i);
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i]!)));
  const join = (a: number, b: number) => {
    parent[find(a)] = find(b);
  };
  const byTicket = new Map<string, number>();
  prs.forEach((p, i) => {
    for (const t of p.tickets) {
      const first = byTicket.get(t);
      if (first === undefined) byTicket.set(t, i);
      else join(first, i);
    }
  });
  const kept = new Map<string, Edge>();
  for (const e of edges) {
    const a = index.get(e.before.toLowerCase());
    const b = index.get(e.after.toLowerCase());
    if (a === undefined || b === undefined || a === b || kept.has(`${a} ${b}`)) continue;
    kept.set(`${a} ${b}`, { ...e, before: prs[a]!.url, after: prs[b]!.url });
    join(a, b);
  }
  const groups = new Map<number, ReviewPr[]>();
  prs.forEach((p, i) => groups.set(find(i), [...(groups.get(find(i)) ?? []), p]));
  return [...groups.values()].map((members) => {
    const urls = new Set(members.map((m) => m.url));
    const own = [...kept.values()].filter((e) => urls.has(e.before));
    const order = steps(members, own);
    const after = new Map<string, Edge[]>();
    for (const e of own) after.set(e.after, [...(after.get(e.after) ?? []), e]);
    const sorted = members.toSorted((a, b) => order.steps.get(a.url)! - order.steps.get(b.url)! || a.repo.localeCompare(b.repo) || a.number - b.number);
    return { prs: sorted, steps: order.steps, after, ordered: own.length > 0, cycle: order.cycle };
  });
}

const FENCE = /^\s*(```|~~~)/;
const SECTION_HEADING = /^\s{0,3}#{1,6}\s*(?:dependencies|depends on)\b/i;
const ANY_HEADING = /^\s{0,3}#{1,6}\s/;
const SECTION_LINE = /^\s*(?:[-*+]\s*)?(?:\*\*|__)?(?:dependencies|depends on)(?:\*\*|__)?\s*:/i;
const PR_REFERENCE = /(https?:\/\/[^\s)>\]]+\/pull\/\d+)|(?<![\w/.-])(?:([A-Za-z0-9_.-]+)\/)?([A-Za-z0-9_.-]+)?#(\d+)\b/g;

/**
 * The PRs a description says this one depends on: references on a `Depends on:` / `Dependencies:` line or under a
 * Dependencies heading, as a full URL, `owner/repo#n`, `repo#n` (same owner) or `#n` (same repository). Code blocks
 * and every other line are ignored. Canonical URLs, this PR itself left out.
 */
export function prDependencies(body: string, self: RepoRef & { number: number }, webUrl: string): string[] {
  const found = new Set<string>();
  let fenced = false;
  let inSection = false;
  for (const line of body.slice(0, MAX_BODY_CHARS).split("\n")) {
    if (FENCE.test(line)) {
      fenced = !fenced;
      continue;
    }
    if (fenced) continue;
    if (ANY_HEADING.test(line)) {
      inSection = SECTION_HEADING.test(line);
      continue;
    }
    if (!inSection && !SECTION_LINE.test(line)) continue;
    for (const m of line.matchAll(PR_REFERENCE)) {
      const ref = m[1] ? parsePrUrl(m[1], webUrl) : { owner: m[2] ?? self.owner, repo: m[3] ?? self.repo, number: Number(m[4]) };
      if (!ref || (m[2] && !m[3])) continue;
      if (ref.owner.toLowerCase() === self.owner.toLowerCase() && ref.repo.toLowerCase() === self.repo.toLowerCase() && ref.number === self.number) continue;
      found.add(canonicalPrUrl(ref, webUrl));
      if (found.size >= MAX_BODY_REFS) return [...found];
    }
  }
  return [...found];
}

/** A title made safe to paste into Slack: no `<!channel>`-style tokens or `<url|text>` links, no `@here`, `@channel` or `@everyone`. */
export function slackSafe(text: string): string {
  return text
    .replace(/<[!@#][^>]*>/g, "")
    .replace(/[<>]/g, "")
    .replace(/@(here|channel|everyone)\b/gi, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

/** A PR link in Slack's own syntax, shown without its scheme; a character that would end the link is dropped. */
function slackLink(url: string): string {
  const safe = url.replace(/[<>|\s]/g, "");
  return `<${safe}|${safe.replace(/^https?:\/\//, "")}>`;
}

/**
 * The text one post is pasted as, the way the user posts in #reviews: `[KEYS] summary:` (with `(merge in this order)`
 * when a PR waits on another), one bullet a PR in merge order (`repo: ` when the post spans repositories), and a
 * last `<@ID>` line only when `mention` names someone. No checks, counts or GitHub logins.
 */
export function slackText(post: Pick<ReviewPost, "tickets" | "title" | "order" | "prs">, mention: string | null): string {
  const keys = post.tickets.length > 0 ? post.tickets.map((t) => `[${t}]`).join(" ") : "[No ticket]";
  const order = post.order === "in order" ? " (merge in this order)" : post.order === "unclear (cycle)" ? " (merge order unclear)" : "";
  const summary = slackSafe(post.title).replace(/[\s:.]+$/, "");
  const lines = [`${slackSafe(keys)} ${summary}${order}:`];
  const manyRepos = new Set(post.prs.map((p) => p.repo)).size > 1;
  for (const pr of post.prs) lines.push(`• ${manyRepos ? `${pr.repo}: ` : ""}${slackLink(pr.url)}`);
  if (mention) lines.push(`<@${mention}>`);
  return lines.join("\n");
}

/**
 * Who the pasted post tags, by the user's rule: the first PR in merge order that is in a `tag_repos` repository and
 * whose suggested reviewer is one person (not a team, not several), when that login has a Slack member ID.
 */
function mentionOf(prs: readonly { repo: string; names: readonly string[] }[], reviews: ReviewsConfig): string | null {
  const repos = new Set(reviews.tag_repos.map((r) => r.toLowerCase()));
  // GitHub logins ignore case; so does the lookup.
  const ids = new Map(Object.entries(reviews.slack_ids).map(([login, id]) => [login.toLowerCase(), id]));
  for (const pr of prs) {
    if (!repos.has(pr.repo.toLowerCase()) || pr.names.length !== 1 || pr.names[0]!.includes("/")) continue;
    const id = ids.get(pr.names[0]!.toLowerCase());
    if (id) return id;
  }
  return null;
}

function checksOf(evidence: ReturnType<typeof prEvidence>): ReviewPr["checks"] {
  if (!evidence?.checks) return { state: "unknown", line: "checks unknown", red: [] };
  return { state: evidence.checks.state, line: sanitizeLine(evidence.checks.line, 80), red: evidence.checks.red.map((name) => sanitizeLine(name, 80)) };
}

/** A changes request no reply, approval or dismissal has answered yet. */
function changesRequested(db: Db, prUrl: string): boolean {
  return db.query("SELECT 1 FROM pr_feedback WHERE pr_url = ?1 AND kind = 'changes' AND state IN ('baseline','held','sent','escalated') LIMIT 1").get(prUrl) !== null;
}

interface FactsRow {
  pr_url: string;
  author: string | null;
  depends_on: string;
  pinned_prs: string;
  owners: string;
  owners_note: string | null;
  read_at: number;
}

/** Leading `[KEY]` tags off a title: the post names its tickets once. */
function bareTitle(title: string): string {
  return title.replace(/^(?:\s*\[[A-Z][A-Z0-9]+-\d+\])+\s*[:-]?\s*/, "").trim() || title;
}

/** The PRs of the review set as the grouping reads them, and the edges between them. */
function reviewInputs(db: Db, sources: readonly ReviewSource[], webUrl: string): { prs: ReviewPr[]; edges: Edge[] } {
  const facts = new Map(
    (db.query("SELECT pr_url, author, depends_on, pinned_prs, owners, owners_note, read_at FROM review_facts").all() as FactsRow[]).map((r) => [r.pr_url, r]),
  );
  const github = new Map(githubPrRows(db).map((r) => [r.pr_url, r]));
  const prs: ReviewPr[] = [];
  const dependsOn = new Map<string, { ref: string; why: string }[]>();
  for (const source of sources) {
    const ref = parsePrUrl(source.url, webUrl);
    if (!ref) continue;
    const found = source.source === "github" ? github.get(source.url) : undefined;
    const evidence = source.runId ? prEvidence(db, source.runId) : found?.evidence ? (JSON.parse(found.evidence) as PrEvidence) : null;
    const title = sanitizeLine(evidence?.title || found?.title || (source.taskId ? taskTitle(db, source.taskId) : ""), 200);
    let tickets: string[];
    if (found) tickets = JSON.parse(found.tickets) as string[];
    else {
      const ticket = source.runId ? runTicketKeys(db, source.runId) : null;
      const fromTitle = [...new Set(titleKeys(title))];
      tickets = fromTitle.length > 0 ? fromTitle : ticket ? [ticket.key] : [];
    }
    const row = facts.get(source.url);
    prs.push({
      url: source.url,
      owner: ref.owner,
      repo: ref.repo,
      number: ref.number,
      source: source.source,
      item: source.item,
      task: source.taskId,
      project: source.projectId,
      title,
      tickets,
      checks: checksOf(evidence),
      changesRequested: found ? found.changes_requested === 1 : changesRequested(db, source.url),
      openedAt: source.openedAt,
      headRef: evidence?.head_ref ?? null,
      baseBranch: source.baseBranch,
      author: row?.author ?? null,
      owners: row ? (JSON.parse(row.owners) as { login: string }[]).map((o) => o.login) : null,
      ownersNote: row?.owners_note ?? null,
      readAt: row?.read_at ?? null,
    });
    if (row) {
      const pinned = (JSON.parse(row.pinned_prs) as string[]).map((url) => ({ ref: url, why: "go.mod pin" }));
      dependsOn.set(source.url, [...(JSON.parse(row.depends_on) as { ref: string; why: string }[]), ...pinned]);
    }
  }
  return { prs, edges: edgesOf(db, prs, dependsOn, webUrl) };
}

/** Every way Flowryn knows one review PR waits on another: task order, a `--after` watch, a stacked base, the PR's own words. */
function edgesOf(db: Db, prs: readonly ReviewPr[], dependsOn: ReadonlyMap<string, { ref: string; why: string }[]>, webUrl: string): Edge[] {
  const byTask = new Map(prs.filter((p) => p.task !== null).map((p) => [p.task!, p]));
  const edges: Edge[] = [];
  for (const task of readSnapshot(db, "backlog")?.tasks ?? []) {
    const after = byTask.get(task.id);
    if (!after) continue;
    for (const dep of task.deps) {
      const before = byTask.get(dep);
      if (before) edges.push({ before: before.url, after: after.url, why: "task order" });
    }
  }
  const watches = db.query("SELECT waiter_task, target FROM watches WHERE kind = 'pr'").all() as { waiter_task: string; target: string }[];
  for (const w of watches) {
    const after = byTask.get(w.waiter_task);
    const target = parsePrUrl(w.target, webUrl);
    if (after && target) edges.push({ before: canonicalPrUrl(target, webUrl), after: after.url, why: "dispatch --after" });
  }
  for (const after of prs) {
    if (!after.baseBranch) continue;
    const before = prs.find((p) => p !== after && p.headRef === after.baseBranch && p.owner === after.owner && p.repo === after.repo);
    if (before) edges.push({ before: before.url, after: after.url, why: "stacked" });
  }
  for (const [url, deps] of dependsOn) for (const d of deps) edges.push({ before: d.ref, after: url, why: d.why });
  return edges;
}

/** Who reviewed this repository's delivered PRs lately (Flowryn's own records), most reviews first; bots and the author left out. */
function recentReviewers(db: Db, webUrl: string, pr: Pick<ReviewPr, "owner" | "repo" | "author">, now: number): string[] {
  const prefix = `${webUrl.replace(/\/+$/, "")}/${pr.owner}/${pr.repo}/pull/`;
  const rows = db
    .query(
      `SELECT author, COUNT(*) AS n FROM pr_feedback WHERE kind = 'review' AND substr(pr_url, 1, length(?1)) = ?1 AND written_at > ?2
       GROUP BY author ORDER BY n DESC, author`,
    )
    .all(prefix, now - RECENT_REVIEWS_MS) as { author: string }[];
  const self = pr.author?.toLowerCase();
  return rows.map((r) => r.author).filter((a) => /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/.test(a) && a.toLowerCase() !== self);
}

/** Jira's default priorities and its classic scheme's, most critical first; any other name ranks after these, and a post with none goes last. */
const PRIORITY_RANK: Readonly<Record<string, number>> = {
  highest: 0,
  blocker: 0,
  high: 1,
  critical: 1,
  medium: 2,
  major: 2,
  low: 3,
  minor: 3,
  lowest: 4,
  trivial: 4,
};
const OTHER_PRIORITY = 5;
const NO_PRIORITY = 6;

interface PriorityRow {
  priority: string | null;
  error: string | null;
}

/** A post's priority: the highest among its tickets; with none, why (no ticket, Jira not read, not read yet). */
function priorityOf(rows: ReadonlyMap<string, PriorityRow>, tickets: readonly string[]): { priority: string; note: string | null; rank: number } {
  if (tickets.length === 0) return { priority: "none", note: "no ticket", rank: NO_PRIORITY };
  let best: { priority: string; rank: number } | null = null;
  for (const t of tickets) {
    const priority = rows.get(t)?.priority;
    if (!priority) continue;
    const rank = PRIORITY_RANK[priority.toLowerCase()] ?? OTHER_PRIORITY;
    if (!best || rank < best.rank) best = { priority, rank };
  }
  if (best) return { ...best, note: null };
  const read = tickets.map((t) => rows.get(t)).filter((r): r is PriorityRow => r !== undefined);
  const note = read.find((r) => r.error)?.error ?? (read.length > 0 ? "no priority set in Jira" : "priority not read yet");
  return { priority: "none", note, rank: NO_PRIORITY };
}

/**
 * What keeps a post from being posted: an unanswered changes request, checks not green (drafts are never in a post). A PR whose only
 * red checks are pin checks (`[reviews] pin_checks`) is ready while the PR it waits on is in the same post: that
 * check stays red until the pinned PR merges.
 */
function blockersOf(group: Group, pinChecks: readonly string[]): string[] {
  const pins = pinChecks.map((p) => p.toLowerCase());
  const out: string[] = [];
  for (const p of group.prs) {
    const ref = refLabel(p);
    if (p.changesRequested) out.push(`${ref} has changes requested`);
    if (p.checks.state === "pending") out.push(`${ref} checks pending`);
    else if (p.checks.state === "unknown") out.push(`${ref} checks not read`);
    else if (p.checks.state === "red") {
      const waitsInPost = (group.after.get(p.url) ?? []).length > 0;
      const red = p.checks.red.filter((name) => !(waitsInPost && pins.some((pin) => name.toLowerCase().includes(pin))));
      if (red.length > 0 || p.checks.red.length === 0) out.push(`${ref} checks red${red.length > 0 ? `: ${red.join(", ")}` : ""}`);
    }
  }
  return out;
}

/** The PRs a post was posted with: when they change (one added, closed or merged), the post is queued again. */
export function prSetOf(post: Pick<ReviewPost, "prs">): string {
  return JSON.stringify(post.prs.map((p) => p.url.toLowerCase()).toSorted());
}

type PostDraft = Omit<ReviewPost, "state" | "why" | "posted">;

function postSource(prs: readonly ReviewPr[]): PostSource {
  const task = prs.some((p) => p.source === "task");
  const github = prs.some((p) => p.source === "github");
  return task && github ? "task + GitHub" : task ? "task" : "GitHub only";
}

function postOf(db: Db, group: Group, webUrl: string, now: number, reviews: ReviewsConfig, priorities: ReadonlyMap<string, PriorityRow>): { post: PostDraft; rank: number; since: number; blockers: string[] } {
  const tickets = [...new Set(group.prs.flatMap((p) => p.tickets))].toSorted((a, b) => a.localeCompare(b, "en", { numeric: true }));
  const tag: string[] = [];
  const sources = new Set<string>();
  const notes = new Set<string>();
  const suggested: { repo: string; names: string[] }[] = [];
  // A PR the watcher has not read yet names nobody: its code owners are not known, so a fallback could be wrong.
  for (const pr of group.prs.filter((p) => p.owners !== null)) {
    const owners = pr.owners!.slice(0, MAX_PR_TAGS);
    const names = owners.length > 0 ? owners : recentReviewers(db, webUrl, pr, now).slice(0, MAX_PR_TAGS);
    suggested.push({ repo: pr.repo, names });
    if (names.length > 0) sources.add(owners.length > 0 ? "code owners" : "recent reviewers");
    if (owners.length === 0 && pr.ownersNote) notes.add(pr.ownersNote);
    for (const name of names) if (!tag.includes(`@${name}`) && tag.length < MAX_POST_TAGS) tag.push(`@${name}`);
  }
  const unread = group.prs.some((p) => p.readAt === null);
  const found = sources.size > 0 ? [...sources].join(", ") : unread ? "not read yet" : "none found";
  const tagFrom = notes.size > 0 ? `${found} (${[...notes].join(", ")})` : found;
  const reads = group.prs.map((p) => p.readAt);
  const read = reads.some((r) => r === null) ? "not read yet" : `${ageLabel(now, Math.min(...(reads as number[])))} ago`;
  const first = group.prs[0]!;
  const prs: PostPr[] = group.prs.map((p) => ({
    ref: refLabel(p),
    repo: p.repo,
    url: p.url,
    source: p.source,
    project: p.project,
    title: p.title,
    step: group.steps.get(p.url)!,
    checks: p.checks.line,
    state: p.checks.state,
    after: (group.after.get(p.url) ?? []).map((e) => {
      const before = group.prs.find((x) => x.url === e.before)!;
      return `${refLabel(before)} (${e.why})`;
    }),
    item: p.item,
    task: p.task,
  }));
  const since = Math.min(...group.prs.map((p) => p.openedAt));
  const priority = priorityOf(priorities, tickets);
  const post = {
    id: tickets[0] ?? refLabel(first),
    tickets,
    title: sanitizeLine(bareTitle(first.title), MAX_TITLE_CHARS),
    order: group.cycle ? ("unclear (cycle)" as const) : group.ordered ? ("in order" as const) : ("any order" as const),
    source: postSource(group.prs),
    prs,
    tag,
    tag_from: tagFrom,
    read,
    priority: priority.priority,
    priority_note: priority.note,
    age: ageLabel(now, since),
  };
  return { post: { ...post, slack: slackText(post, mentionOf(suggested, reviews)) }, rank: priority.rank, since, blockers: blockersOf(group, reviews.pin_checks) };
}

/**
 * The review posts a caller may see, as the #reviews queue: most critical Jira priority first, then the longest
 * waiting. A posted post keeps its place as `posted` while its PR set is the one it was posted with; the first
 * unposted post with nothing blocking it is `next`; every other is `waiting`, with why. Each PR is filtered
 * through the caller's lens before grouping, so a scoped leader never sees, or is grouped by, another scope's PR.
 */
export function reviewPosts(db: Db, opts: ReviewQueueOptions): ReviewPost[] {
  return reviewQueue(db, opts).posts;
}

interface ReviewQueueOptions {
  lens: ScopeLens;
  webUrl: string;
  now: number;
  reviews: ReviewsConfig;
}

/** The posts, and how many of the caller's waiting PRs are drafts (left out of every post). */
export function reviewQueue(db: Db, opts: ReviewQueueOptions): { posts: ReviewPost[]; drafts: number } {
  const { sources, drafts } = reviewSources(db, opts.webUrl);
  const { prs, edges } = reviewInputs(db, sources.filter((s) => seenBy(opts.lens, s)), opts.webUrl);
  return { posts: postsOf(db, prs, edges, opts), drafts: drafts.filter((s) => seenBy(opts.lens, s)).length };
}

function postsOf(db: Db, prs: readonly ReviewPr[], edges: readonly Edge[], opts: ReviewQueueOptions): ReviewPost[] {
  const priorities = new Map((db.query("SELECT key, priority, error FROM ticket_priority").all() as (PriorityRow & { key: string })[]).map((r) => [r.key, r]));
  const posted = new Map(
    (db.query("SELECT post_id, pr_set, link, posted_at FROM review_posted").all() as { post_id: string; pr_set: string; link: string; posted_at: number }[]).map((r) => [r.post_id, r]),
  );
  const ranked = groupReviewPosts(prs, edges)
    .map((g) => postOf(db, g, opts.webUrl, opts.now, opts.reviews, priorities))
    .toSorted((a, b) => a.rank - b.rank || a.since - b.since || a.post.id.localeCompare(b.post.id, "en", { numeric: true }));
  let next: string | null = null;
  return ranked.map(({ post, blockers }) => {
    const record = posted.get(post.id);
    if (record && record.pr_set === prSetOf(post)) return { ...post, state: "posted", why: null, posted: { link: record.link, at: record.posted_at } };
    const changed = record ? "its PRs changed since it was posted" : null;
    if (blockers.length > 0) return { ...post, state: "waiting", why: [...blockers, ...(changed ? [changed] : [])].join("; "), posted: null };
    if (next === null) {
      next = post.id;
      return { ...post, state: "next", why: changed, posted: null };
    }
    return { ...post, state: "waiting", why: [`after ${next}`, ...(changed ? [changed] : [])].join("; "), posted: null };
  });
}

/** The Jira tickets of every post waiting for review: the watcher reads their priorities. */
export function reviewTickets(db: Db, webUrl: string): string[] {
  const { prs } = reviewInputs(db, reviewSources(db, webUrl).sources, webUrl);
  return [...new Set(prs.flatMap((p) => p.tickets))];
}

/** The post a reference names: a ticket key, a PR URL, `repo#n` or `owner/repo#n`. */
export function findPost(posts: readonly ReviewPost[], reference: string): ReviewPost | null {
  const wanted = reference.trim().toLowerCase();
  return (
    posts.find(
      (post) =>
        post.id.toLowerCase() === wanted ||
        post.tickets.some((t) => t.toLowerCase() === wanted) ||
        post.prs.some((p) => p.url.toLowerCase() === wanted || p.ref.toLowerCase() === wanted || p.url.toLowerCase().endsWith(`/${wanted.replace("#", "/pull/")}`)),
    ) ?? null
  );
}
