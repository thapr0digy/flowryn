import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reviewPosts, reviewQueue } from "../../src/attention/review-posts.ts";
import { DEFAULT_REVIEWS } from "../../src/config/leader.ts";
import { migrate, openDb, tx, type Db } from "../../src/db/db.ts";
import { GitHubForge } from "../../src/forge/github.ts";
import { SEES_ALL } from "../../src/leader/scope.ts";
import { recordDelivery } from "../../src/lifecycle/delivery.ts";
import { getRunWithPolicy } from "../../src/lifecycle/runs.ts";
import { DeliveryWatcher } from "../../src/watch/delivery.ts";
import { FACTS_STALE_MS } from "../../src/watch/review-facts.ts";
import { ForgeError, type Forge } from "../../src/forge/types.ts";
import { REVIEW_SEARCH_MS, ReviewSearch } from "../../src/watch/review-search.ts";
import { FakeGitHub } from "../helpers/fake-github.ts";

/**
 * The delivery watcher's review-posts step (docs/notes/2026-12-16-flowryn-groups-ready-54.md): what a ready PR's
 * post needs is read from GitHub (the fake forge) once per head and description, CODEOWNERS from the base branch.
 */

const MIN = 60_000;
const COMMON_HEAD = "abcdef1234567890abcdef1234567890abcdef12";

let dir: string;
let fake: FakeGitHub;
let db: Db;
let now: number;
let forge: GitHubForge;
let logs: string[];

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "fw-review-facts-"));
  fake = await FakeGitHub.start();
  db = openDb(join(dir, "flowryn.db"));
  migrate(db);
  now = 10_000_000;
  logs = [];
  forge = new GitHubForge({ apiUrl: fake.apiUrl, webUrl: fake.webUrl, token: async () => null });
});

afterEach(async () => {
  db.close();
  await fake.stop();
  rmSync(dir, { recursive: true, force: true });
});

async function deliver(task: string, repo: string, number: number, pr: { headSha: string; title: string; body?: string; files?: string[]; author?: string; commits?: { sha: string }[] }): Promise<void> {
  if (!fake.repos.has(`acme/${repo}`)) fake.addRepo("acme", repo);
  fake.addPr(`acme/${repo}`, {
    number,
    headRef: `flowryn/${task}`,
    headSha: pr.headSha,
    title: pr.title,
    body: pr.body ?? null,
    files: pr.files ?? [],
    author: pr.author ?? "jg",
    ...(pr.commits ? { commits: pr.commits.map((c) => ({ sha: c.sha, message: "m", authorEmail: "a@x", committerEmail: "a@x" })) } : {}),
  });
  tx(db, () => {
    db.query("INSERT INTO projects (id, repo_url, path, default_branch, delivery_mode) VALUES (?1, ?2, ?3, 'main', 'direct-PR') ON CONFLICT(id) DO NOTHING").run(repo, `https://github.com/acme/${repo}`, dir);
    db.query("INSERT INTO task_policy (task_id, project_id, kind, delivery_mode, yolo, workflow, created_at) VALUES (?1, ?2, 'ship', 'direct-PR', 0, 'fix', ?3)").run(task, repo, now);
    db.query(
      `INSERT INTO runs (id, task_id, harness, harness_version, state, liveness, workflow, stage, stage_state, worktree_path, branch, base_sha, token_hash, started_at, updated_at)
       VALUES (?1, ?2, 'claude', 'v', 'running', 'idle', 'fix', 'ship', 'done', ?3, ?4, 's', ?1, ?5, ?5)`,
    ).run(`r-${task}`, task, dir, `flowryn/${task}`, now);
  });
  const read = await forge.pull({ owner: "acme", repo, number });
  tx(db, () => recordDelivery(db, getRunWithPolicy(db, `r-${task}`)!, { kind: "pr", pr: read, checks: null, url: fake.prUrl(`acme/${repo}`, number) }, "socket", now));
}

function watcher(orgs?: string[]): DeliveryWatcher {
  return new DeliveryWatcher({
    ...(orgs ? { reviewOrgs: () => orgs } : {}),
    db,
    forge: () => forge,
    webUrl: () => fake.webUrl,
    git: async () => ({ code: 0, stdout: "", stderr: "" }),
    noMistakes: () => null,
    nmTimeoutMs: () => 5_000,
    validationStuckMs: () => 30 * MIN,
    pollMs: () => MIN,
    ciWaitAlertMin: () => 0,
    inFlight: new Set(),
    cleanup: () => {},
    nudgeConflicts: () => false,
    kickScheduler: () => {},
    steerReviews: () => false,
    log: (line) => logs.push(line),
    now: () => now,
  });
}

const facts = (url: string) => db.query("SELECT * FROM review_facts WHERE pr_url = ?1").get(url) as Record<string, unknown> | null;
const contentReads = () => fake.count("GET", "/contents/");

describe("review facts", () => {
  test("a ready PR's owners come from CODEOWNERS on its base branch, never its head; read again only when the head moves", async () => {
    fake.addRepo("acme", "cloud");
    fake.setFile("acme/cloud", "main", ".github/CODEOWNERS", "* @acme/core\n/api/ @alice @jg\n");
    fake.setFile("acme/cloud", "h1", ".github/CODEOWNERS", "* @mallory\n");
    await deliver("t1", "cloud", 2879, { headSha: "h1", title: "[SEC-276] Lock it", files: ["api/a.go", "api/b.go", "README.md"] });
    const w = watcher();
    await w.pass();
    const url = fake.prUrl("acme/cloud", 2879);
    expect(JSON.parse(String(facts(url)!.owners))).toEqual([
      { login: "alice", files: 2 },
      { login: "acme/core", files: 1 },
    ]);
    expect(facts(url)!.author).toBe("jg");
    const reads = contentReads();
    now += MIN;
    await w.pass();
    expect(contentReads()).toBe(reads);
    fake.pr("acme/cloud", 2879).headSha = "h2";
    now += MIN;
    await w.pass();
    expect(facts(url)!.head_sha).toBe("h2");
  });

  test("no CODEOWNERS anywhere says so; the row is read again after FACTS_STALE_MS", async () => {
    await deliver("t1", "box", 1498, { headSha: "h1", title: "One", files: ["a.go"] });
    const w = watcher();
    await w.pass();
    const url = fake.prUrl("acme/box", 1498);
    expect(facts(url)!.owners_note).toBe("no CODEOWNERS");
    expect(contentReads()).toBe(3);
    const first = Number(facts(url)!.read_at);
    now += FACTS_STALE_MS + MIN;
    await w.pass();
    expect(Number(facts(url)!.read_at)).toBeGreaterThan(first);
  });

  test("the description's dependencies and a go.mod pin to another ready PR's commit order the post", async () => {
    await deliver("t-common", "common", 2160, { headSha: COMMON_HEAD, title: "[SEC-224] Shared TLS", commits: [{ sha: COMMON_HEAD }] });
    fake.addRepo("acme", "gateway");
    fake.setFile("acme/gateway", "g1", "go.mod", `module github.com/acme/gateway\nrequire github.com/acme/common v0.0.0-20261215103000-${COMMON_HEAD.slice(0, 12)}\n`);
    await deliver("t-gateway", "gateway", 77, { headSha: "g1", title: "[SEC-224] Use it", files: ["go.mod", "main.go"] });
    await deliver("t-web", "web", 5, { headSha: "w1", title: "Show it", body: "## Dependencies\n- acme/gateway#77\n" });
    await watcher().pass();
    const [post] = reviewPosts(db, { lens: SEES_ALL, webUrl: fake.webUrl, now, reviews: DEFAULT_REVIEWS });
    expect(post!.prs.map((p) => [p.ref, p.step, p.after])).toEqual([
      ["common#2160", 1, []],
      ["gateway#77", 2, ["common#2160 (go.mod pin)"]],
      ["web#5", 3, ["gateway#77 (PR description)"]],
    ]);
  });

  test("a row goes once its run is no longer waiting for review", async () => {
    await deliver("t1", "box", 1, { headSha: "h1", title: "One" });
    const w = watcher();
    await w.pass();
    const url = fake.prUrl("acme/box", 1);
    expect(facts(url)).not.toBeNull();
    tx(db, () => db.query("UPDATE items SET state = 'resolved' WHERE task_id = 't1'").run());
    now += MIN;
    await w.pass();
    expect(facts(url)).toBeNull();
  });

  test("the user's open PRs in the projects' orgs join the queue: one no task delivered, read and owned like a run's; drafts only counted; a closed one goes", async () => {
    fake.viewer = "jg";
    await deliver("t1", "cloud", 1, { headSha: "h1", title: "[SEC-1] By a task" });
    fake.addRepo("acme", "web");
    fake.setFile("acme/web", "main", ".github/CODEOWNERS", "* @alice\n");
    const byHand = fake.addPr("acme/web", { headRef: "fix/rce", headSha: "w1", author: "jg", title: "Bump Next.js", body: "https://slide-team.atlassian.net/browse/SEC-286", files: ["package.json"] });
    fake.addPr("acme/web", { headRef: "wip", headSha: "w2", author: "jg", title: "[SEC-2] WIP", draft: true });
    const asked = fake.addPr("acme/web", { headRef: "asked", headSha: "w3", author: "jg", title: "[SEC-3] Changes asked" });
    fake.addReview("acme/web", asked.number, { login: "alice", state: "CHANGES_REQUESTED" });
    fake.addPr("acme/web", { headRef: "theirs", headSha: "w4", author: "bob", title: "[SEC-4] Not mine" });
    const w = watcher();
    await w.pass();
    const searches = () => fake.count("GET", "/search/issues");
    expect(searches()).toBe(2);
    const { posts, drafts } = reviewQueue(db, { lens: SEES_ALL, webUrl: fake.webUrl, now, reviews: DEFAULT_REVIEWS });
    expect(drafts).toBe(1);
    expect(posts.map((p) => [p.id, p.source, p.prs.map((x) => x.ref)]).toSorted()).toEqual([
      ["SEC-1", "task", ["cloud#1"]],
      ["SEC-286", "GitHub only", [`web#${byHand.number}`]],
      ["SEC-3", "GitHub only", [`web#${asked.number}`]],
    ]);
    expect(posts.find((p) => p.id === "SEC-286")).toMatchObject({ tag: ["@alice"], tag_from: "code owners" });
    expect(posts.find((p) => p.id === "SEC-3")!.why).toContain("has changes requested");
    // The task's own PR is left to its run, never stored twice.
    expect(db.query("SELECT pr_url FROM review_github_prs WHERE pr_url = ?1").get(fake.prUrl("acme/cloud", 1))).toBeNull();

    now += MIN;
    await w.pass();
    expect(searches()).toBe(2);

    fake.pr("acme/web", byHand.number).state = "closed";
    now += REVIEW_SEARCH_MS;
    await w.pass();
    expect(searches()).toBe(4);
    expect(db.query("SELECT pr_url FROM review_github_prs WHERE pr_url = ?1").get(fake.prUrl("acme/web", byHand.number))).toBeNull();
    expect(facts(fake.prUrl("acme/web", byHand.number))).toBeNull();
    expect(db.query("SELECT COUNT(*) AS n FROM events WHERE kind = 'review.github_read'").get()).toEqual({ n: 2 });
  });

  test("an org GitHub refuses to search costs only that org: its rows stay, the other orgs are stored and drop what closed, and the watcher does not back off", async () => {
    fake.viewer = "jg";
    fake.addRepo("acme", "web");
    const mine = fake.addPr("acme/web", { headRef: "fix", headSha: "w1", author: "jg", title: "[SEC-7] Mine" });
    const kept = "https://github.com/typo-org/svc/pull/9";
    const merged = fake.prUrl("acme/web", 99);
    const seedRow = db.query("INSERT INTO review_github_prs (pr_url, task_id, title, tickets, draft, changes_requested, base_ref, evidence, created_at, read_at) VALUES (?1, NULL, 'Seeded', '[]', 0, 0, NULL, NULL, ?2, ?2)");
    seedRow.run(kept, now);
    seedRow.run(merged, now);
    await deliver("t1", "box", 1, { headSha: "h1", title: "One" });
    const w = watcher(["typo-org", "acme"]);
    await w.pass();
    expect(db.query("SELECT pr_url FROM review_github_prs ORDER BY pr_url").all()).toEqual([{ pr_url: fake.prUrl("acme/web", mine.number) }, { pr_url: kept }]);
    expect(logs.some((l) => l.includes("cannot search") && l.includes("org:typo-org"))).toBe(true);
    expect(logs.some((l) => l.includes("GitHub failed"))).toBe(false);
    expect(facts(fake.prUrl("acme/box", 1))).not.toBeNull();
  });

  test("GitHub away backs the step off with the rest of the watcher, and costs no row", async () => {
    await deliver("t1", "box", 1, { headSha: "h1", title: "One" });
    fake.unreachable = true;
    await watcher().pass();
    expect(db.query("SELECT COUNT(*) AS n FROM review_facts").get()).toEqual({ n: 0 });
    expect(logs.some((l) => l.includes("GitHub failed"))).toBe(true);
  });

  test("a malformed search answer (a protocol error) is an outage the search throws, not one org's refusal", async () => {
    const malformed = new ForgeError("protocol", "a search answer has no total_count or items");
    const answeringNonsense = { searchPulls: () => Promise.reject(malformed) } as unknown as Forge;
    const deps = { db, forge: answeringNonsense, webUrl: fake.webUrl, orgs: ["acme"], pullOf: () => Promise.reject(new Error("not read")), log: (line: string) => logs.push(line), now: () => now };
    await expect(new ReviewSearch().refresh(deps)).rejects.toBe(malformed);
    expect(logs.some((l) => l.includes("cannot search"))).toBe(false);
  });
});
