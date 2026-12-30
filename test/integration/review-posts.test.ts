import { afterEach, describe, expect, test } from "bun:test";
import { tx } from "../../src/db/db.ts";
import { appendEvent } from "../../src/db/events.ts";
import { openItem } from "../../src/attention/items.ts";
import { prEvidenceFrom, recordPrEvidence } from "../../src/lifecycle/delivery.ts";
import type { PullRequest } from "../../src/forge/types.ts";
import { FakeGitHub } from "../helpers/fake-github.ts";
import { cli, cliJson, makeHome, seedLeader, startDaemon, waitUntil, type DaemonProc, type TestHome } from "../helpers/harness.ts";
import { useIntegrationTimeout } from "../helpers/integration-timeout.ts";

/**
 * `flowryn reviews` end to end (docs/notes/2026-12-16-flowryn-groups-ready-54.md): the daemon's delivery watcher reads
 * CODEOWNERS from the fake GitHub, and the CLI prints the posts as TOON, JSON, and as text to paste into Slack.
 */

useIntegrationTimeout();

const homes: TestHome[] = [];
const daemons: DaemonProc[] = [];
const fakes: FakeGitHub[] = [];
afterEach(async () => {
  for (const d of daemons.splice(0)) await d.kill9().catch(() => {});
  for (const f of fakes.splice(0)) await f.stop();
  for (const h of homes.splice(0)) h.cleanup();
});

function seedReady(h: TestHome, github: FakeGitHub, task: string, repo: string, number: number, title: string): void {
  const pr = github.addPr(`acme/${repo}`, { number, headRef: `flowryn/${task}`, headSha: `${task}-head`, title, files: ["api/a.go"], author: "jg" });
  const url = github.prUrl(`acme/${repo}`, number);
  const db = h.db();
  const now = Date.now();
  tx(db, () => {
    db.query("INSERT INTO projects (id, repo_url, path, default_branch, delivery_mode) VALUES (?1, ?2, '/tmp/x', 'main', 'direct-PR') ON CONFLICT(id) DO NOTHING").run(repo, `https://github.com/acme/${repo}.git`);
    db.query("INSERT INTO task_policy (task_id, project_id, kind, delivery_mode, yolo, workflow, created_at) VALUES (?1, ?2, 'ship', 'direct-PR', 0, 'fix', ?3)").run(task, repo, now);
    db.query(
      `INSERT INTO runs (id, task_id, harness, harness_version, state, liveness, workflow, stage, worktree_path, branch, base_sha, token_hash, started_at, updated_at)
       VALUES (?1, ?2, 'claude', '1', 'ready', 'idle', 'fix', 'ship', '/tmp/wt', ?3, 'abc', 'h', ?4, ?4)`,
    ).run(`r-${task}`, task, `flowryn/${task}`, now);
    db.query("INSERT INTO artifacts (id, task_id, kind, ref, head_sha, created_at) VALUES (?1, ?2, 'pr', ?3, ?4, ?5)").run(`a-${task}`, task, url, pr.headSha, now);
    const read: PullRequest = { number, url, title, state: "open", draft: false, headSha: pr.headSha, headRef: pr.headRef, headRepo: `acme/${repo}`, baseRef: "main", mergeSha: null, mergedAt: null, mergeable: true };
    recordPrEvidence(db, `r-${task}`, prEvidenceFrom(read, { state: "green", checks: [{ name: "ci/test", state: "green", detail: "success" }] }, now), now);
    const { seq } = appendEvent(db, { source: "daemon", kind: "run.ready", runId: `r-${task}`, taskId: task, ts: now });
    openItem(db, { kind: "pr_ready", eventSeq: seq, taskId: task, runId: `r-${task}`, line: `${task} ready`, now });
  });
  db.close();
}

describe("flowryn reviews", () => {
  test("the watcher reads CODEOWNERS from the base branch; the CLI prints the post, its JSON, and Slack text with the Slack name", async () => {
    const github = await FakeGitHub.start();
    fakes.push(github);
    github.addRepo("acme", "cloud");
    github.addRepo("acme", "box");
    github.setFile("acme/cloud", "main", ".github/CODEOWNERS", "* @alice\n");
    github.setFile("acme/box", "main", "CODEOWNERS", "/api/ @bob\n");
    const h = makeHome({ extraConfig: `[github]\napi_url = ${JSON.stringify(github.apiUrl)}\npoll_ms = 300\n[reviews]\nslack_ids = { bob = "U0BOB1" }\ntag_repos = ["box"]\n` });
    homes.push(h);
    const env = { FLOWRYN_TOKEN: seedLeader(h) };
    seedReady(h, github, "t-cloud", "cloud", 2879, "[SEC-276] Lock the tenant export");
    seedReady(h, github, "t-box", "box", 1498, "[SEC-276] Lock the box export @here <!channel>");
    daemons.push(await startDaemon(h));

    let posts: { id: string; tag: string[]; prs: { ref: string }[] }[] = [];
    await waitUntil(
      async () => {
        const reply = await cliJson(h, ["reviews"], { env });
        posts = ((reply.reply.data as { posts?: typeof posts } | undefined)?.posts ?? []) as typeof posts;
        return posts.length === 1 && posts[0]!.tag.length === 2;
      },
      20_000,
      "the post with both code owners",
    );
    expect(posts[0]).toMatchObject({ id: "SEC-276", tag: ["@bob", "@alice"], prs: [{ ref: "box#1498" }, { ref: "cloud#2879" }] });

    const slack = await cli(h, ["reviews", "SEC-276", "--slack"], { env });
    expect(slack.code).toBe(0);
    expect(slack.stdout).toBe(
      [
        "[SEC-276] Lock the box export here:",
        "• box: <https://github.com/acme/box/pull/1498|github.com/acme/box/pull/1498>",
        "• cloud: <https://github.com/acme/cloud/pull/2879|github.com/acme/cloud/pull/2879>",
        // box is a tag repo here and bob, its one code owner, has a Slack ID; alice has none.
        "<@U0BOB1>",
        "",
      ].join("\n"),
    );

    const toon = await cli(h, ["reviews"], { env });
    expect(toon.stdout).toContain("tag[2]: @bob,@alice");

    const brief = await cliJson(h, ["brief"], { env });
    expect((brief.reply.data as { posts: { id: string }[] }).posts.map((p) => p.id)).toEqual(["SEC-276"]);

    const missing = await cliJson(h, ["reviews", "SEC-9"], { env });
    expect(missing.reply.error).toMatchObject({ code: "not_found" });

    // The queue: one post at a time, recorded when posted. Jira is not reachable here, so the post says why it has no priority.
    const next = await cli(h, ["reviews", "next"], { env });
    expect(next.stdout).toBe(slack.stdout);
    // The daemon reads Jira in the background, so the first posts say "priority not read yet".
    let listed: Record<string, unknown> | undefined;
    await waitUntil(
      async () => {
        const reply = await cliJson(h, ["reviews"], { env });
        listed = (reply.reply.data as { posts?: Record<string, unknown>[] } | undefined)?.posts?.[0];
        return listed !== undefined && listed.priority_note !== "priority not read yet";
      },
      20_000,
      "the post's priority read",
    );
    expect(listed).toMatchObject({ state: "next", priority: "none", priority_note: "Jira not read: jira-axi is not available in tests" });
    const badLink = await cliJson(h, ["reviews", "posted", "SEC-276", "--link", "https://evil.example/archives/C1/p1765900000000001"], { env });
    expect(badLink.reply.error).toMatchObject({ code: "bad_args" });
    const link = "https://acme.slack.com/archives/C0123ABC/p1765900000123456";
    const posted = await cliJson(h, ["reviews", "posted", "SEC-276", "--link", link], { env });
    expect(posted.reply.data).toMatchObject({ post: "SEC-276", link });
    expect((await cli(h, ["reviews", "next"], { env })).stdout).toBe("No review post is ready.\n");
    const after = await cliJson(h, ["reviews"], { env });
    expect((after.reply.data as { posts: Record<string, unknown>[] }).posts[0]).toMatchObject({ state: "posted", posted: { link } });

    // Only GitHub's own API host is asked, and only for what the step reads.
    expect(github.requests.some((r) => r.path.startsWith("/repos/acme/cloud/contents/.github/CODEOWNERS?ref=main"))).toBe(true);
    expect(github.requests.some((r) => r.path.includes("/contents/") && !r.path.includes("ref=main"))).toBe(false);
  });
});
