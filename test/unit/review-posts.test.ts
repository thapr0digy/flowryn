import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openItem } from "../../src/attention/items.ts";
import { findPost, groupReviewPosts, prDependencies, prSetOf, prTickets, reviewPosts, reviewPrRuns, reviewQueue, slackSafe, type Edge, type ReviewPost, type ReviewPr } from "../../src/attention/review-posts.ts";
import { migrate, openDb, tx, type Db } from "../../src/db/db.ts";
import { appendEvent } from "../../src/db/events.ts";
import type { PullRequest } from "../../src/forge/types.ts";
import { writeSnapshot } from "../../src/journal/snapshot.ts";
import { SEES_ALL, type ScopeLens } from "../../src/leader/scope.ts";
import { parseConfig } from "../../src/config/config.ts";
import { DEFAULT_REVIEWS, reviewsConfig } from "../../src/config/leader.ts";
import { prEvidenceFrom, recordPrEvidence } from "../../src/lifecycle/delivery.ts";

/**
 * Review posts (docs/notes/2026-12-16-flowryn-groups-ready-54.md): ready PRs grouped by ticket and by what waits
 * on what, ordered, with who to tag. The fixture is the user's #reviews channel on 2026-12-16.
 */

const WEB = "https://github.com";
const NOW = new Date(2026, 11, 16, 12, 0, 0).getTime();
const DAY = 86_400_000;

let dir: string;
let db: Db;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "fw-review-posts-"));
  db = openDb(join(dir, "flowryn.db"));
  migrate(db);
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

interface Seed {
  task: string;
  repo: string;
  number: number;
  title: string;
  checks?: "green" | "red" | "pending" | null;
  brief?: string;
  base?: string | null;
  head?: string;
  facts?: { author?: string; owners?: string[]; dependsOn?: string[]; pinned?: string[]; note?: string };
  itemKind?: "pr_ready" | "sensitive_action_waiting";
  state?: string;
  /** How long its ready item has been open (default a day). */
  waited?: number;
  draft?: boolean;
  /** Red check names (checks red); default one green `ci`. */
  red?: string[];
}

const url = (repo: string, n: number) => `${WEB}/acme/${repo}/pull/${n}`;

function seed(s: Seed): void {
  const run = `r-${s.task}`;
  const prUrl = url(s.repo, s.number);
  tx(db, () => {
    db.query("INSERT INTO projects (id, repo_url, path, default_branch, delivery_mode) VALUES (?1, ?2, ?3, 'main', 'direct-PR') ON CONFLICT(id) DO NOTHING").run(s.repo, `${WEB}/acme/${s.repo}.git`, join(dir, s.repo));
    db.query("INSERT INTO task_policy (task_id, project_id, kind, delivery_mode, yolo, sensitive, workflow, created_at) VALUES (?1, ?2, 'ship', 'direct-PR', 0, 0, 'feature', 0)").run(s.task, s.repo);
    db.query(
      `INSERT INTO runs (id, task_id, harness, harness_version, state, liveness, workflow, stage, worktree_path, branch, base_sha, token_hash, started_at, updated_at, base_branch)
       VALUES (?1, ?2, 'claude', '1', ?3, 'idle', 'feature', 'ship', ?4, ?5, 'abc', 'h', ?6, ?6, ?7)`,
    ).run(run, s.task, s.state ?? "ready", dir, s.head ?? `flowryn/${s.task}`, NOW - DAY, s.base ?? null);
    appendEvent(db, { source: "daemon", kind: "run.dispatched", runId: run, taskId: s.task, payload: { title: s.title, body: s.brief ?? "" }, ts: NOW - DAY });
    db.query("INSERT INTO artifacts (id, task_id, kind, ref, head_sha, created_at) VALUES (?1, ?2, 'pr', ?3, ?4, ?5)").run(`a-${s.task}`, s.task, prUrl, `${s.task}-head`, NOW - DAY);
    const pr: PullRequest = {
      number: s.number,
      url: prUrl,
      title: s.title,
      state: "open",
      draft: s.draft ?? false,
      headSha: `${s.task}-head`,
      headRef: s.head ?? `flowryn/${s.task}`,
      headRepo: `acme/${s.repo}`,
      baseRef: s.base ?? "main",
      mergeSha: null,
      mergedAt: null,
      mergeable: true,
    };
    const checks =
      s.checks === null
        ? null
        : s.red
          ? { state: "red" as const, checks: s.red.map((name) => ({ name, state: "red" as const, detail: "" })) }
          : { state: s.checks ?? "green", checks: [{ name: "ci", state: s.checks ?? "green", detail: "" }] };
    recordPrEvidence(db, run, prEvidenceFrom(pr, checks, NOW), NOW);
    const { seq } = appendEvent(db, { source: "daemon", kind: "run.ready", runId: run, taskId: s.task, ts: NOW - DAY });
    openItem(db, { kind: s.itemKind ?? "pr_ready", eventSeq: seq, taskId: s.task, runId: run, line: `${s.task} ready`, now: NOW - (s.waited ?? DAY) });
    if (s.facts) {
      const f = s.facts;
      db.query(
        `INSERT INTO review_facts (pr_url, task_id, run_id, head_sha, body_hash, author, depends_on, pins, pinned_prs, owners, owners_note, read_at)
         VALUES (?1, ?2, ?3, ?4, 'b', ?5, ?6, '[]', ?7, ?8, ?9, ?10)`,
      ).run(
        prUrl,
        s.task,
        run,
        `${s.task}-head`,
        f.author ?? "jg",
        JSON.stringify((f.dependsOn ?? []).map((ref) => ({ ref, why: "PR description" }))),
        JSON.stringify(f.pinned ?? []),
        JSON.stringify((f.owners ?? []).map((login) => ({ login, files: 1 }))),
        f.note ?? null,
        NOW - 3_600_000,
      );
    }
  });
}

function posts(lens: ScopeLens = SEES_ALL, slackIds: Record<string, string> = {}): ReviewPost[] {
  return reviewPosts(db, { lens, webUrl: WEB, now: NOW, reviews: { ...DEFAULT_REVIEWS, slack_ids: slackIds } });
}

function queue(lens: ScopeLens = SEES_ALL): { posts: ReviewPost[]; drafts: number } {
  return reviewQueue(db, { lens, webUrl: WEB, now: NOW, reviews: DEFAULT_REVIEWS });
}

/** A PR GitHub's search found that no live Flowryn run holds (src/watch/review-search.ts writes these). */
function seedGithub(g: { owner?: string; repo: string; number: number; title: string; body?: string; draft?: boolean; red?: string[]; task?: string; age?: number }): void {
  const prUrl = `${WEB}/${g.owner ?? "acme"}/${g.repo}/pull/${g.number}`;
  const pr: PullRequest = {
    number: g.number,
    url: prUrl,
    title: g.title,
    state: "open",
    draft: g.draft ?? false,
    headSha: `${g.repo}-${g.number}-head`,
    headRef: `fix/${g.number}`,
    headRepo: `${g.owner ?? "acme"}/${g.repo}`,
    baseRef: "main",
    mergeSha: null,
    mergedAt: null,
    mergeable: true,
  };
  const checks = g.red
    ? { state: "red" as const, checks: g.red.map((name) => ({ name, state: "red" as const, detail: "" })) }
    : { state: "green" as const, checks: [{ name: "ci", state: "green" as const, detail: "" }] };
  db.query(
    `INSERT INTO review_github_prs (pr_url, task_id, title, tickets, draft, changes_requested, base_ref, evidence, created_at, read_at)
     VALUES (?1, ?2, ?3, ?4, ?5, 0, 'main', ?6, ?7, ?8)`,
  ).run(prUrl, g.task ?? null, g.title, JSON.stringify(prTickets(g.title, g.body ?? null)), g.draft ? 1 : 0, g.draft ? null : JSON.stringify(prEvidenceFrom(pr, checks, NOW)), NOW - (g.age ?? DAY), NOW);
}

const link = (repo: string, n: number) => `<${url(repo, n)}|github.com/acme/${repo}/pull/${n}>`;

/** The user's #reviews channel on 2026-12-16. */
function seedToday(): void {
  seed({ task: "t-cloud-2879", repo: "cloud", number: 2879, title: "[SEC-276] Lock the tenant export", facts: { owners: ["alice"] } });
  seed({ task: "t-box-1498", repo: "box", number: 1498, title: "[SEC-276] Lock the box export", facts: { owners: ["bob"] } });
  seed({ task: "t-publicapi-342", repo: "publicapi", number: 342, title: "[SEC-342] Rate limit the token route", facts: { owners: ["carol"] } });
  seed({ task: "t-cloud-2919", repo: "cloud", number: 2919, title: "[SEC-342] Rate limit the console route", facts: { owners: ["alice"] } });
  seed({ task: "t-devops-1807", repo: "devops", number: 1807, title: "[SEC-226] Rotate the runner keys", facts: { owners: ["acme/devops"] } });
  seed({ task: "t-ansible-31", repo: "ansible-runner", number: 31, title: "[SEC-226] Read the new runner keys", facts: { owners: [] , note: "no CODEOWNERS" } });
  seed({ task: "t-common-2160", repo: "common", number: 2160, title: "[SEC-224] Shared TLS settings", facts: { owners: ["dave"] } });
  seed({ task: "t-gateway-77", repo: "gateway", number: 77, title: "[SEC-224] Use the shared TLS settings", facts: { owners: ["erin"], pinned: [url("common", 2160)] } });
  seed({ task: "t-box-1501", repo: "box", number: 1501, title: "[SEC-224] Use the shared TLS settings", facts: { owners: ["bob"], pinned: [url("common", 2160)] } });
  seed({ task: "t-cloud-2930", repo: "cloud", number: 2930, title: "[SEC-343] Drop the old session table", facts: { owners: ["alice"] } });
}

describe("grouping today's ready PRs", () => {
  test("PRs sharing a ticket are one post, each post its own ticket; SEC-343 stands alone", () => {
    seedToday();
    const byId = Object.fromEntries(posts().map((p) => [p.id, p.prs.map((x) => x.ref)]));
    expect(byId).toEqual({
      "SEC-224": ["common#2160", "box#1501", "gateway#77"],
      "SEC-226": ["ansible-runner#31", "devops#1807"],
      "SEC-276": ["box#1498", "cloud#2879"],
      "SEC-342": ["cloud#2919", "publicapi#342"],
      "SEC-343": ["cloud#2930"],
    });
  });

  test("go.mod pins order SEC-224: common merges first, gateway and box after it", () => {
    seedToday();
    const post = posts().find((p) => p.id === "SEC-224")!;
    expect(post.order).toBe("in order");
    expect(post.prs.map((p) => [p.ref, p.step, p.after])).toEqual([
      ["common#2160", 1, []],
      ["box#1501", 2, ["common#2160 (go.mod pin)"]],
      ["gateway#77", 2, ["common#2160 (go.mod pin)"]],
    ]);
    // The user's #reviews format (2026-12-16): keys, summary, order, colon; one Slack link a PR in merge order.
    expect(post.slack.split("\n")).toEqual([
      "[SEC-224] Shared TLS settings (merge in this order):",
      `• common: ${link("common", 2160)}`,
      `• box: ${link("box", 1501)}`,
      `• gateway: ${link("gateway", 77)}`,
    ]);
  });

  test("a post with no order has no order note; no checks, counts or GitHub logins in the Slack text", () => {
    seedToday();
    const post = posts().find((p) => p.id === "SEC-276")!;
    expect(post.order).toBe("any order");
    expect(post.tag).toEqual(["@bob", "@alice"]);
    expect(post.slack.split("\n")).toEqual(["[SEC-276] Lock the box export:", `• box: ${link("box", 1498)}`, `• cloud: ${link("cloud", 2879)}`]);
  });

  test("a post in one repository has no repo prefix; a PR with no ticket says [No ticket]", () => {
    seed({ task: "t-a", repo: "cloud", number: 1, title: "[SEC-9] Part one", facts: { owners: [] } });
    seed({ task: "t-b", repo: "cloud", number: 2, title: "[SEC-9] Part two", facts: { owners: [] } });
    seed({ task: "t-c", repo: "box", number: 3, title: "Tidy the logs.", facts: { owners: [] } });
    const all = posts();
    expect(all.find((p) => p.id === "SEC-9")!.slack.split("\n")).toEqual(["[SEC-9] Part one:", `• ${link("cloud", 1)}`, `• ${link("cloud", 2)}`]);
    expect(all.find((p) => p.id === "box#3")!.slack).toBe(`[No ticket] Tidy the logs:\n• ${link("box", 3)}`);
  });

  test("terminal tags: CODEOWNERS per PR, deduplicated, a team kept whole", () => {
    seedToday();
    const all = posts();
    expect(all.find((p) => p.id === "SEC-342")!.tag).toEqual(["@alice", "@carol"]);
    expect(all.find((p) => p.id === "SEC-226")!.tag).toEqual(["@acme/devops"]);
  });
});

describe("the Slack tag", () => {
  const IDS = { frank: "U0FRANK1", alice: "U0ALICE1", "acme-bot": "U0BOT" };

  test("a devops or signal PR whose one suggested reviewer is a person with a Slack ID tags them, last line <@ID>", () => {
    seed({ task: "t-d", repo: "devops", number: 1807, title: "[SEC-226] Rotate the runner keys", facts: { owners: ["frank"] } });
    seed({ task: "t-s", repo: "signal", number: 501, title: "[SEC-500] Show the scan", facts: { owners: ["Alice"] } });
    const all = posts(SEES_ALL, IDS);
    expect(all.find((p) => p.id === "SEC-226")!.slack.split("\n").at(-1)).toBe("<@U0FRANK1>");
    expect(all.find((p) => p.id === "SEC-500")!.slack.split("\n").at(-1)).toBe("<@U0ALICE1>");
  });

  test("no tag: another repo, a team, several suggested people, or a login with no Slack ID", () => {
    seed({ task: "t-c", repo: "cloud", number: 1, title: "[SEC-1] Cloud", facts: { owners: ["frank"] } });
    seed({ task: "t-t", repo: "devops", number: 2, title: "[SEC-2] Team", facts: { owners: ["acme/devops"] } });
    seed({ task: "t-m", repo: "devops", number: 3, title: "[SEC-3] Many", facts: { owners: ["frank", "alice"] } });
    seed({ task: "t-n", repo: "signal", number: 4, title: "[SEC-4] No ID", facts: { owners: ["gina"] } });
    for (const post of posts(SEES_ALL, IDS)) {
      expect(post.slack).not.toMatch(/<@|@frank|@alice|@gina|@acme\/devops/);
      expect(post.tag.length).toBeGreaterThan(0);
    }
  });

  test("a post spanning repos tags the first qualifying PR in merge order", () => {
    seed({ task: "t-c", repo: "cloud", number: 1, title: "[SEC-7] Cloud", facts: { owners: ["alice"] } });
    seed({ task: "t-d", repo: "devops", number: 9, title: "[SEC-7] Devops", facts: { owners: ["frank"] } });
    const [post] = posts(SEES_ALL, IDS);
    expect(post!.slack.split("\n")).toEqual(["[SEC-7] Cloud:", `• cloud: ${link("cloud", 1)}`, `• devops: ${link("devops", 9)}`, "<@U0FRANK1>"]);
  });

  test("[reviews] config: Slack member IDs only, logins only, repo and check names only; defaults: signal and devops, check-common-pin", () => {
    const config = (toml: string) => parseConfig(toml, "/tmp/fl-home");
    expect(reviewsConfig(config(""))).toEqual({ slack_ids: {}, tag_repos: ["signal", "devops"], pin_checks: ["check-common-pin"], orgs: [] });
    expect(reviewsConfig(config('[reviews]\nslack_ids = { frank = "U0FRANK1" }\ntag_repos = ["infra"]\npin_checks = ["ci / pin"]\norgs = ["acme"]\n'))).toEqual({
      slack_ids: { frank: "U0FRANK1" },
      tag_repos: ["infra"],
      pin_checks: ["ci / pin"],
      orgs: ["acme"],
    });
    expect(() => reviewsConfig(config('[reviews]\norgs = ["acme/web"]\n'))).toThrow(/orgs must be a list of GitHub org names/);
    expect(() => reviewsConfig(config('[reviews]\npin_checks = ["<!here>"]\n'))).toThrow(/pin_checks must be a list of check names/);
    expect(() => reviewsConfig(config('[reviews]\nslack_ids = { frank = "<!here>" }\n'))).toThrow(/slack_ids\.frank must be a Slack member ID/);
    expect(() => reviewsConfig(config('[reviews]\nslack_ids = { "acme/devops" = "S0TEAM" }\n'))).toThrow(/teams are never tagged/);
    expect(() => reviewsConfig(config('[reviews]\ntag_repos = "signal"\n'))).toThrow(/tag_repos must be a list/);
    expect(() => reviewsConfig(config('[reviews]\nslack_names = {}\n'))).toThrow(/not a known setting/);
  });
});

describe("dependency edges", () => {
  test("a task dep joins and orders PRs with no shared ticket", () => {
    seed({ task: "t-a", repo: "api", number: 1, title: "Add the field" });
    seed({ task: "t-b", repo: "web", number: 2, title: "Show the field" });
    writeSnapshot(db, "backlog", "h", [
      { id: "t-a", title: "a", state: "in_flight", kind: null, repo: null, priority: null, body: "", created: null, closed: null, deps: [], hold: null, links: [] },
      { id: "t-b", title: "b", state: "in_flight", kind: null, repo: null, priority: null, body: "", created: null, closed: null, deps: ["t-a"], hold: null, links: [] },
    ]);
    const [post] = posts();
    expect(post!.prs.map((p) => [p.ref, p.step, p.after])).toEqual([
      ["api#1", 1, []],
      ["web#2", 2, ["api#1 (task order)"]],
    ]);
  });

  test("a dispatch --after watch and a stacked base order PRs", () => {
    seed({ task: "t-a", repo: "api", number: 1, title: "Base", head: "flowryn/t-a" });
    seed({ task: "t-b", repo: "api", number: 2, title: "Stacked", base: "flowryn/t-a" });
    seed({ task: "t-c", repo: "web", number: 3, title: "After" });
    db.query("INSERT INTO watches (id, task_id, waiter_task, project_id, kind, target, created_at) VALUES ('w1', 'w-task', 't-c', 'web', 'pr', ?1, 0)").run(`${url("api", 2)}/files`);
    const [post] = posts();
    expect(post!.prs.map((p) => [p.ref, p.step, p.after])).toEqual([
      ["api#1", 1, []],
      ["api#2", 2, ["api#1 (stacked)"]],
      ["web#3", 3, ["api#2 (dispatch --after)"]],
    ]);
  });

  test("a cycle reads unclear and still lists every PR", () => {
    seed({ task: "t-a", repo: "api", number: 1, title: "One", facts: { dependsOn: [url("web", 2)] } });
    seed({ task: "t-b", repo: "web", number: 2, title: "Two", facts: { dependsOn: [url("api", 1)] } });
    const [post] = posts();
    expect(post!.order).toBe("unclear (cycle)");
    expect(post!.prs).toHaveLength(2);
    expect(post!.slack.split("\n")[0]).toContain("(merge order unclear)");
  });

  test("a PR naming two tickets joins a PR of either; the post names both", () => {
    seed({ task: "t-a", repo: "gateway", number: 812, title: "[SEC-224] [SEC-231] Gateway skips a bad peer" });
    seed({ task: "t-b", repo: "box", number: 1502, title: "[SEC-231] Box keeps its config" });
    const [post] = posts();
    expect(post!.tickets).toEqual(["SEC-224", "SEC-231"]);
    expect(post!.prs.map((p) => p.ref)).toEqual(["box#1502", "gateway#812"]);
  });

  test("an edge to a PR not waiting for review is ignored", () => {
    seed({ task: "t-a", repo: "api", number: 1, title: "One", facts: { dependsOn: [url("web", 99)] } });
    expect(posts()[0]!.order).toBe("any order");
  });
});

describe("which PRs count", () => {
  test("only ready runs with an open ready item and no daemon merge", () => {
    seed({ task: "t-ready", repo: "api", number: 1, title: "Ready" });
    seed({ task: "t-sensitive", repo: "api", number: 2, title: "Sensitive", itemKind: "sensitive_action_waiting" });
    seed({ task: "t-running", repo: "api", number: 3, title: "Running", state: "running" });
    seed({ task: "t-merging", repo: "api", number: 4, title: "Merging" });
    db.query(
      `INSERT INTO auto_merges (id, run_id, task_id, project_id, ref, head_sha, state, created_at, state_since, updated_at)
       VALUES ('am1', 'r-t-merging', 't-merging', 'api', ?1, 'x', 'merging', 0, 0, 0)`,
    ).run(url("api", 4));
    expect(reviewPrRuns(db).map((r) => r.taskId).toSorted()).toEqual(["t-ready", "t-sensitive"]);
  });

  test("a scoped lens filters PRs before grouping: another scope's PR is neither shown nor joins a post", () => {
    seed({ task: "t-mine", repo: "api", number: 1, title: "[SEC-9] Mine" });
    seed({ task: "t-theirs", repo: "web", number: 2, title: "[SEC-9] Theirs" });
    const lens: ScopeLens = { ...SEES_ALL, restricted: true, task: (t) => t === "t-mine" };
    expect(posts(lens).map((p) => p.prs.map((x) => x.ref))).toEqual([["api#1"]]);
  });
});

describe("tags and their fallback", () => {
  test("no CODEOWNERS: recent reviewers of the repository, bots and the author left out", () => {
    seed({ task: "t-a", repo: "api", number: 1, title: "One", facts: { author: "jg", owners: [], note: "no CODEOWNERS" } });
    const feedback = (task: string, prUrl: string, author: string, at: number, key: string) =>
      db
        .query(
          `INSERT INTO pr_feedback (task_id, run_id, pr_url, key, kind, author, url, written_at, tracked, state, seen_at)
           VALUES (?1, 'r-old', ?2, ?3, 'review', ?4, ?2, ?5, 1, 'baseline', ?5)`,
        )
        .run(task, prUrl, key, author, at);
    feedback("old1", url("api", 90), "frank", NOW - DAY, "k1");
    feedback("old1", url("api", 90), "frank", NOW - DAY, "k2");
    feedback("old2", url("api", 91), "gina", NOW - DAY, "k3");
    feedback("old2", url("api", 91), "dependabot[bot]", NOW - DAY, "k4");
    feedback("old2", url("api", 91), "jg", NOW - DAY, "k5");
    feedback("old3", url("api", 92), "hal", NOW - 40 * DAY, "k6");
    feedback("old4", url("web", 93), "ivy", NOW - DAY, "k7");
    const [post] = posts();
    expect(post!.tag).toEqual(["@frank", "@gina"]);
    expect(post!.tag_from).toBe("recent reviewers (no CODEOWNERS)");
  });

  test("nothing read yet says so", () => {
    seed({ task: "t-a", repo: "api", number: 1, title: "One" });
    expect(posts()[0]!).toMatchObject({ tag: [], tag_from: "not read yet", read: "not read yet" });
  });

  test("at most 3 names a PR and 4 a post", () => {
    seed({ task: "t-a", repo: "api", number: 1, title: "[SEC-1] A", facts: { owners: ["a1", "a2", "a3", "a4"] } });
    seed({ task: "t-b", repo: "web", number: 2, title: "[SEC-1] B", facts: { owners: ["b1", "b2"] } });
    expect(posts()[0]!.tag).toEqual(["@a1", "@a2", "@a3", "@b1"]);
  });

  test("a ticket only in the brief still groups; checks show in the terminal view, never in the Slack text", () => {
    seed({ task: "t-a", repo: "api", number: 1, title: "Fix the thing", brief: "Ticket: SEC-77", checks: "red" });
    seed({ task: "t-b", repo: "web", number: 2, title: "[SEC-77] Fix it too", checks: null });
    const [post] = posts();
    expect(post!.prs.map((p) => [p.ref, p.state])).toEqual([
      ["api#1", "red"],
      ["web#2", "unknown"],
    ]);
    expect(post!.slack).not.toMatch(/red|unknown|checks/);
  });
});

describe("the #reviews queue", () => {
  const priority = (key: string, value: string | null, error: string | null = null) =>
    db.query("INSERT INTO ticket_priority (key, priority, error, read_at) VALUES (?1, ?2, ?3, ?4)").run(key, value, error, NOW);
  const markPosted = (post: ReviewPost) =>
    db.query("INSERT INTO review_posted (post_id, pr_set, link, posted_by, posted_at) VALUES (?1, ?2, 'https://acme.slack.com/archives/C1/p1765900000000001', 'leader', ?3)").run(post.id, prSetOf(post), NOW);

  test("most critical Jira priority first, then the longest waiting; no ticket or no Jira read goes last, saying why", () => {
    seed({ task: "t-1", repo: "cloud", number: 1, title: "[SEC-1] Low and old", waited: 5 * DAY });
    seed({ task: "t-2", repo: "cloud", number: 2, title: "[SEC-2] Highest and new", waited: 3_600_000 });
    seed({ task: "t-3", repo: "cloud", number: 3, title: "[SEC-3] High", waited: DAY });
    seed({ task: "t-4", repo: "cloud", number: 4, title: "[SEC-4] Also high, older", waited: 2 * DAY });
    seed({ task: "t-5", repo: "box", number: 5, title: "No ticket at all", waited: 9 * DAY });
    seed({ task: "t-6", repo: "box", number: 6, title: "[SEC-6] Jira was down", waited: 8 * DAY });
    priority("SEC-1", "Low");
    priority("SEC-2", "Highest");
    priority("SEC-3", "High");
    priority("SEC-4", "High");
    priority("SEC-6", null, "Jira not read: acli: not logged in");
    const all = posts();
    expect(all.map((p) => [p.id, p.priority])).toEqual([
      ["SEC-2", "Highest"],
      ["SEC-4", "High"],
      ["SEC-3", "High"],
      ["SEC-1", "Low"],
      ["box#5", "none"],
      ["SEC-6", "none"],
    ]);
    expect(all.find((p) => p.id === "box#5")!.priority_note).toBe("no ticket");
    expect(all.find((p) => p.id === "SEC-6")!.priority_note).toBe("Jira not read: acli: not logged in");
    expect(all.map((p) => p.state)).toEqual(["next", "waiting", "waiting", "waiting", "waiting", "waiting"]);
    expect(all[1]!.why).toBe("after SEC-2");
  });

  test("Jira's classic scheme ranks like its default one: Blocker with Highest, Trivial with Lowest, both ahead of an unknown name", () => {
    seed({ task: "t-1", repo: "cloud", number: 1, title: "[SEC-1] Trivial and old", waited: 5 * DAY });
    seed({ task: "t-2", repo: "cloud", number: 2, title: "[SEC-2] Blocker and new", waited: 3_600_000 });
    seed({ task: "t-3", repo: "cloud", number: 3, title: "[SEC-3] Major", waited: DAY });
    seed({ task: "t-4", repo: "cloud", number: 4, title: "[SEC-4] Custom", waited: 9 * DAY });
    priority("SEC-1", "Trivial");
    priority("SEC-2", "Blocker");
    priority("SEC-3", "Major");
    priority("SEC-4", "Someday");
    expect(posts().map((p) => p.id)).toEqual(["SEC-2", "SEC-3", "SEC-1", "SEC-4"]);
  });

  test("a posted post stays out of the queue: the next one moves up", () => {
    seed({ task: "t-1", repo: "cloud", number: 1, title: "[SEC-1] First" });
    seed({ task: "t-2", repo: "cloud", number: 2, title: "[SEC-2] Second", waited: 3_600_000 });
    markPosted(posts()[0]!);
    const [first, second] = posts();
    expect(first).toMatchObject({ id: "SEC-1", state: "posted", posted: { link: "https://acme.slack.com/archives/C1/p1765900000000001", at: NOW } });
    expect(second).toMatchObject({ id: "SEC-2", state: "next", why: null });
  });

  test("a PR added to a posted post, or one of its PRs closed or merged, queues it again", () => {
    seed({ task: "t-1", repo: "cloud", number: 1, title: "[SEC-1] Cloud" });
    seed({ task: "t-2", repo: "box", number: 2, title: "[SEC-1] Box" });
    markPosted(posts()[0]!);
    expect(posts()[0]!.state).toBe("posted");
    seed({ task: "t-3", repo: "web", number: 3, title: "[SEC-1] Web too" });
    expect(posts()[0]).toMatchObject({ state: "next", why: "its PRs changed since it was posted" });
    db.query("DELETE FROM review_posted").run();
    markPosted(posts()[0]!);
    expect(posts()[0]!.state).toBe("posted");
    // box#2 merges: its run is no longer ready, so the post's PR set shrinks.
    db.query("UPDATE runs SET state = 'done' WHERE id = 'r-t-2'").run();
    expect(posts()[0]).toMatchObject({ state: "next", why: "its PRs changed since it was posted" });
    expect(posts()[0]!.prs.map((p) => p.ref)).toEqual(["cloud#1", "web#3"]);
  });

  test("a draft is in no post, only counted; not ready: an open changes request, pending or red checks; next is the first ready post", () => {
    seed({ task: "t-1", repo: "cloud", number: 1, title: "[SEC-1] Draft", draft: true, waited: 9 * DAY });
    seed({ task: "t-2", repo: "cloud", number: 2, title: "[SEC-2] Changes asked", waited: 8 * DAY });
    db.query(
      "INSERT INTO pr_feedback (task_id, run_id, pr_url, key, kind, author, url, written_at, tracked, state, seen_at) VALUES ('t-2', 'r-t-2', ?1, 'review:1', 'changes', 'bob', 'u', 0, 1, 'sent', 0)",
    ).run(url("cloud", 2));
    seed({ task: "t-3", repo: "cloud", number: 3, title: "[SEC-3] Pending", checks: "pending", waited: 7 * DAY });
    seed({ task: "t-4", repo: "cloud", number: 4, title: "[SEC-4] Red", red: ["lint"], waited: 6 * DAY });
    seed({ task: "t-5", repo: "cloud", number: 5, title: "[SEC-5] Fine", waited: DAY });
    const byId = Object.fromEntries(posts().map((p) => [p.id, [p.state, p.why]]));
    expect(queue().drafts).toBe(1);
    expect(byId).toEqual({
      "SEC-2": ["waiting", "cloud#2 has changes requested"],
      "SEC-3": ["waiting", "cloud#3 checks pending"],
      "SEC-4": ["waiting", "cloud#4 checks red: lint"],
      "SEC-5": ["next", null],
    });
  });

  test("red only on check-common-pin is ready while the common PR it waits on is in the same post", () => {
    seed({ task: "t-c", repo: "common", number: 1, title: "[SEC-9] Shared" });
    seed({ task: "t-g", repo: "gateway", number: 2, title: "[SEC-9] Use it", red: ["ci / check-common-pin"], facts: { pinned: [url("common", 1)] } });
    expect(posts()[0]).toMatchObject({ id: "SEC-9", state: "next" });
    seed({ task: "t-b", repo: "box", number: 3, title: "[SEC-10] Pinned to a common PR not waiting here", red: ["ci / check-common-pin"] });
    expect(posts().find((p) => p.id === "SEC-10")).toMatchObject({ state: "waiting", why: "box#3 checks red: ci / check-common-pin" });
  });
});

describe("the user's open PRs no Flowryn task holds", () => {
  test("a PR with no Flowryn task appears, GitHub only, its ticket from a Jira link in its body; it ranks by that ticket's priority", () => {
    seed({ task: "t-1", repo: "cloud", number: 1, title: "[SEC-1] Cloud" });
    seedGithub({ owner: "slidehq", repo: "website-projectorca-src", number: 1, title: "Bump Next.js for the RCE fix", body: "Fixes https://slide-team.atlassian.net/browse/SEC-286 (critical)" });
    db.query("INSERT INTO ticket_priority (key, priority, error, read_at) VALUES ('SEC-286', 'Highest', NULL, ?1), ('SEC-1', 'Medium', NULL, ?1)").run(NOW);
    const [first, second] = posts();
    expect(first).toMatchObject({ id: "SEC-286", source: "GitHub only", priority: "Highest", state: "next", tickets: ["SEC-286"] });
    expect(first!.prs[0]).toMatchObject({ ref: "website-projectorca-src#1", source: "github", item: null, task: null, checks: "green (1)" });
    expect(first!.slack).toBe("[SEC-286] Bump Next.js for the RCE fix:\n• <https://github.com/slidehq/website-projectorca-src/pull/1|github.com/slidehq/website-projectorca-src/pull/1>");
    expect(second).toMatchObject({ id: "SEC-1", source: "task" });
  });

  test("a title's keys come first; a PR with no key is its own post, ranked last", () => {
    expect(prTickets("[SEC-9] Fix", "https://acme.atlassian.net/browse/SEC-10")).toEqual(["SEC-9"]);
    expect(prTickets("Fix", "see https://acme.atlassian.net/browse/SEC-10 and /browse/SEC-11")).toEqual(["SEC-10"]);
    expect(prTickets("Fix", "browse/SEC-10 with no link")).toEqual([]);
    seedGithub({ repo: "web", number: 5, title: "Tidy the footer", age: 30 * DAY });
    seedGithub({ repo: "web", number: 6, title: "Tidy the header", age: 20 * DAY });
    seedGithub({ repo: "web", number: 7, title: "[SEC-7] Fix login", age: DAY });
    db.query("INSERT INTO ticket_priority (key, priority, error, read_at) VALUES ('SEC-7', 'Low', NULL, ?1)").run(NOW);
    expect(posts().map((p) => [p.id, p.priority_note])).toEqual([
      ["SEC-7", null],
      ["web#5", "no ticket"],
      ["web#6", "no ticket"],
    ]);
  });

  test("a PR a task delivered joins as that task's: its run's PR wins over the search's row", () => {
    seed({ task: "t-1", repo: "cloud", number: 1, title: "[SEC-1] Cloud" });
    seedGithub({ repo: "cloud", number: 1, title: "[SEC-1] Cloud", task: "t-1" });
    seedGithub({ repo: "box", number: 2, title: "[SEC-1] Box, by hand" });
    const [post] = posts();
    expect(post).toMatchObject({ id: "SEC-1", source: "task + GitHub" });
    expect(post!.prs.map((p) => [p.ref, p.source])).toEqual([
      ["box#2", "github"],
      ["cloud#1", "task"],
    ]);
  });

  test("drafts are left out of every post and counted", () => {
    seedGithub({ repo: "web", number: 5, title: "[SEC-5] Draft", draft: true });
    seedGithub({ repo: "web", number: 6, title: "[SEC-5] Ready" });
    seed({ task: "t-1", repo: "cloud", number: 1, title: "[SEC-5] Task draft", draft: true });
    const { posts: all, drafts } = queue();
    expect(drafts).toBe(2);
    expect(all.map((p) => p.prs.map((x) => x.ref))).toEqual([["web#6"]]);
  });

  test("a scoped lens sees a GitHub-only PR only in its own project's repository; one in no project only an unscoped caller sees", () => {
    seed({ task: "t-1", repo: "cloud", number: 1, title: "[SEC-1] Cloud" });
    seedGithub({ repo: "cloud", number: 9, title: "[SEC-9] In the cloud project" });
    seedGithub({ repo: "elsewhere", number: 3, title: "[SEC-3] In no project" });
    const mine: ScopeLens = { ...SEES_ALL, restricted: true, task: () => false, project: (p) => p === "cloud" };
    expect(posts(mine).map((p) => p.id)).toEqual(["SEC-9"]);
    expect(posts().map((p) => p.id).toSorted()).toEqual(["SEC-1", "SEC-3", "SEC-9"]);
  });
});

describe("text from a PR is untrusted", () => {
  test("titles lose control characters and Slack broadcast markup", () => {
    seed({ task: "t-a", repo: "api", number: 1, title: "[SEC-5] Fix \u001b[31m@here <!channel> <@U123> now @everyone <https://evil.example|see>" });
    const [post] = posts();
    expect(post!.title).not.toContain("\u001b");
    expect(post!.slack).not.toMatch(/@here|@channel|@everyone|<!|<@/);
    // Only Flowryn's own PR links are Slack links: the title's is plain text.
    expect(post!.slack.split("\n")[0]).not.toMatch(/[<>]/);
    expect(slackSafe("ping @Channel and <!subteam^S1>")).toBe("ping Channel and");
  });
});

describe("prDependencies", () => {
  const self = { owner: "acme", repo: "box", number: 5 };

  test("reads a Depends on line and a Dependencies section, in every reference form", () => {
    const body = [
      "Some text naming #9 that is not a dependency.",
      "Depends on: #6, common#2160",
      "## Dependencies",
      "- https://github.com/acme/gateway/pull/77",
      "- other-org/lib#3",
      "- #5 (itself)",
      "```",
      "#8 in a code block",
      "```",
      "## Testing",
      "#10",
    ].join("\n");
    expect(prDependencies(body, self, WEB)).toEqual([url("box", 6), url("common", 2160), url("gateway", 77), `${WEB}/other-org/lib/pull/3`]);
  });

  test("a bold Dependencies: line counts; a URL on another host does not", () => {
    expect(prDependencies("**Dependencies:** https://evil.example/acme/x/pull/1 and #7", self, WEB)).toEqual([url("box", 7)]);
  });
});

describe("groupReviewPosts", () => {
  const pr = (repo: string, number: number, tickets: string[] = []): ReviewPr => ({
    url: url(repo, number),
    owner: "acme",
    repo,
    number,
    source: "task",
    item: "i",
    task: `t-${repo}-${number}`,
    project: repo,
    title: "",
    tickets,
    checks: { state: "green", line: "", red: [] },
    changesRequested: false,
    openedAt: 0,
    headRef: null,
    baseBranch: null,
    author: null,
    owners: null,
    ownersNote: null,
    readAt: null,
  });

  test("steps are longest paths: a diamond puts the join last", () => {
    const [a, b, c, d] = [pr("a", 1), pr("b", 2), pr("c", 3), pr("d", 4)];
    const edges: Edge[] = [
      { before: a!.url, after: b!.url, why: "x" },
      { before: b!.url, after: d!.url, why: "x" },
      { before: a!.url, after: c!.url, why: "x" },
      { before: c!.url, after: d!.url, why: "x" },
      { before: a!.url, after: d!.url, why: "x" },
    ];
    const [group] = groupReviewPosts([d!, c!, b!, a!], edges);
    expect(group!.prs.map((p) => [p.repo, group!.steps.get(p.url)])).toEqual([
      ["a", 1],
      ["b", 2],
      ["c", 2],
      ["d", 3],
    ]);
  });
  test("a dependency written in another owner/repo case still joins and orders the PRs: GitHub names ignore case", () => {
    const [lib, app] = [pr("common", 2160), pr("app", 5)];
    const before = prDependencies("Depends on: ACME/Common#2160", { owner: "acme", repo: "app", number: 5 }, WEB)[0]!;
    expect(before).not.toBe(lib!.url);
    const [group, ...rest] = groupReviewPosts([app!, lib!], [{ before, after: app!.url, why: "description" }]);
    expect(rest).toEqual([]);
    expect(group!.prs.map((p) => [p.repo, group!.steps.get(p.url)])).toEqual([
      ["common", 1],
      ["app", 2],
    ]);
    expect(group!.after.get(app!.url)!.map((e) => e.before)).toEqual([lib!.url]);
  });
});

describe("findPost", () => {
  test("by ticket, repo#n, owner/repo#n or URL", () => {
    seedToday();
    const all = posts();
    expect(findPost(all, "sec-224")!.id).toBe("SEC-224");
    expect(findPost(all, "gateway#77")!.id).toBe("SEC-224");
    expect(findPost(all, "acme/box#1498")!.id).toBe("SEC-276");
    expect(findPost(all, url("cloud", 2930))!.id).toBe("SEC-343");
    expect(findPost(all, "nope#1")).toBeNull();
  });
});
