import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalPrUrl, GitHubForge, parsePrUrl, repoOf } from "../../src/forge/github.ts";
import { checksLine, ForgeError } from "../../src/forge/types.ts";
import { FakeGitHub, NOT_STARTED_MESSAGE } from "../helpers/fake-github.ts";

function git(cwd: string, args: string[]): string {
  const result = Bun.spawnSync(["git", ...args], {
    cwd,
    stdin: "ignore",
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" },
  });
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`);
  return result.stdout.toString().trim();
}

let dir = "";
let fake: FakeGitHub;
let forge: GitHubForge;
let bare = "";
let clone = "";

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "fw-forge-"));
  bare = join(dir, "origin.git");
  clone = join(dir, "clone");
  git(dir, ["init", "-q", "--bare", "-b", "main", bare]);
  git(dir, ["clone", "-q", bare, clone]);
  writeFileSync(join(clone, "a.txt"), "a\n");
  git(clone, ["add", "."]);
  git(clone, ["commit", "-q", "-m", "init"]);
  git(clone, ["push", "-q", "origin", "HEAD:main"]);
  git(clone, ["checkout", "-q", "-b", "flowryn/t1"]);
  writeFileSync(join(clone, "b.txt"), "b\n");
  git(clone, ["add", "."]);
  git(clone, ["commit", "-q", "-m", "work"]);
  git(clone, ["push", "-q", "origin", "flowryn/t1"]);
  fake = await FakeGitHub.start();
  fake.addRepo("acme", "web", { bare });
  forge = new GitHubForge({ apiUrl: fake.apiUrl, webUrl: fake.webUrl, token: async () => "t0ken" });
});

afterEach(async () => {
  await fake.stop();
  rmSync(dir, { recursive: true, force: true });
});

function addPrs(fullName: string, numbers: number[]): void {
  for (const number of numbers) fake.addPr(fullName, { number, headRef: `b${number}`, headSha: "a".repeat(40) });
}

function range(count: number): number[] {
  return Array.from({ length: count }, (_, i) => i + 1);
}

function pull(number: number, repo = "many") {
  return forge.pull({ owner: "acme", repo, number });
}

async function openPr(title = "work"): Promise<number> {
  const response = await fetch(`${fake.apiUrl}/repos/acme/web/pulls`, { method: "POST", body: JSON.stringify({ title, head: "flowryn/t1", base: "main" }) });
  expect(response.status).toBe(201);
  return ((await response.json()) as { number: number }).number;
}

describe("GitHub forge client", () => {
  test("reads a pull request and follows its pushed head", async () => {
    const number = await openPr();
    const head = git(clone, ["rev-parse", "HEAD"]);
    const pr = await forge.pull({ owner: "acme", repo: "web", number });
    expect(pr).toMatchObject({ number, url: "https://github.com/acme/web/pull/1", state: "open", draft: false, headSha: head, headRef: "flowryn/t1", baseRef: "main", mergeSha: null });
    writeFileSync(join(clone, "c.txt"), "c\n");
    git(clone, ["add", "."]);
    git(clone, ["commit", "-q", "-m", "more"]);
    git(clone, ["push", "-q", "origin", "flowryn/t1"]);
    expect((await forge.pull({ owner: "acme", repo: "web", number })).headSha).toBe(git(clone, ["rev-parse", "HEAD"]));
  });

  test("a PR's commits read back oldest first with message and emails, and its body; 250 or more commits refuse", async () => {
    const number = await openPr();
    const commits = await forge.pullCommits({ owner: "acme", repo: "web", number });
    expect(commits.map((c) => [c.sha, c.message.trim()])).toEqual([[git(clone, ["rev-parse", "HEAD"]), "work"]]);
    expect(commits[0]!.authorEmail).toContain("@");
    expect((await forge.pull({ owner: "acme", repo: "web", number })).body).toBeNull();

    fake.addRepo("acme", "big", { bare: null });
    const many = Array.from({ length: 250 }, (_, i) => ({ sha: i.toString(16).padStart(40, "0"), message: `c${i}` }));
    const big = fake.addPr("acme/big", { headRef: "b", headSha: "f".repeat(40), body: "Generated with Claude Code", commits: many });
    expect((await forge.pull({ owner: "acme", repo: "big", number: big.number })).body).toBe("Generated with Claude Code");
    await expect(forge.pullCommits({ owner: "acme", repo: "big", number: big.number })).rejects.toMatchObject({ kind: "refused" });
    big.commits = many.slice(0, 249);
    expect(await forge.pullCommits({ owner: "acme", repo: "big", number: big.number })).toHaveLength(249);
  });

  test("a check run carries its id, app and annotation count, and its annotations read back", async () => {
    await openPr();
    const head = git(clone, ["rev-parse", "HEAD"]);
    fake.setChecks("acme/web", head, [
      { name: "build", state: "red", notStarted: true },
      { name: "legacy", state: "red", status: true },
    ]);
    const summary = await forge.checks({ owner: "acme", repo: "web" }, head);
    const build = summary.checks.find((c) => c.name === "build")!;
    expect(build).toMatchObject({ state: "red", detail: "failure", app: "github-actions", annotations: 2 });
    expect(typeof build.id).toBe("number");
    expect(summary.checks.find((c) => c.name === "legacy")).toEqual({ name: "legacy", state: "red", detail: "failure" });
    expect(await forge.annotations({ owner: "acme", repo: "web" }, build.id!)).toEqual([
      { level: "failure", message: NOT_STARTED_MESSAGE },
      { level: "notice", message: "The ubuntu-latest label will migrate to a newer image." },
    ]);
    await expect(forge.annotations({ owner: "acme", repo: "web" }, 1)).rejects.toMatchObject({ kind: "not_found" });
  });

  test("a job's log is read through GitHub's redirect with no token on the signed URL; a missing log is null (docs/notes/2026-12-05-a-red-check-uq.md)", async () => {
    await openPr();
    const head = git(clone, ["rev-parse", "HEAD"]);
    fake.setChecks("acme/web", head, [{ name: "ui", state: "red", log: "ui-check: 1 failure(s) over 9 screens:\n  /posture L13: overflow\n" }, { name: "lint", state: "red" }]);
    const summary = await forge.checks({ owner: "acme", repo: "web" }, head);
    const ui = summary.checks.find((c) => c.name === "ui")!;
    expect(await forge.jobLogTail({ owner: "acme", repo: "web" }, ui.id!)).toContain("/posture L13");
    expect(fake.logReads).toEqual([{ jobId: ui.id!, authorization: null }]);
    expect(await forge.jobLogTail({ owner: "acme", repo: "web" }, summary.checks.find((c) => c.name === "lint")!.id!)).toBeNull();
  });

  test("a job log redirect to plain http off the API's origin is refused before it is fetched", async () => {
    const fetched: string[] = [];
    const fetcher = (async (url: string | URL | Request) => {
      fetched.push(String(url));
      return new Response(null, { status: 302, headers: { Location: "http://evil.example/log" } });
    }) as typeof fetch;
    const strict = new GitHubForge({ apiUrl: fake.apiUrl, webUrl: fake.webUrl, token: async () => "t0ken", fetch: fetcher });
    await expect(strict.jobLogTail({ owner: "acme", repo: "web" }, 7)).rejects.toMatchObject({ kind: "protocol" });
    expect(fetched).toEqual([`${fake.apiUrl}/repos/acme/web/actions/jobs/7/logs`]);
  });

  test("a long job log keeps only its tail", async () => {
    await openPr();
    const head = git(clone, ["rev-parse", "HEAD"]);
    const filler = `${"x".repeat(1023)}\n`.repeat(1024);
    fake.setChecks("acme/web", head, [{ name: "ui", state: "red", log: `FIRST\n${filler}LAST\n` }]);
    const id = (await forge.checks({ owner: "acme", repo: "web" }, head)).checks[0]!.id!;
    const tail = (await forge.jobLogTail({ owner: "acme", repo: "web" }, id))!;
    expect(tail).toEndWith("LAST\n");
    expect(tail).not.toContain("FIRST");
    expect(tail.length).toBeLessThanOrEqual(512 * 1024 + 64 * 1024);
  });

  test("a PR's changed files read back; 500 or more refuse", async () => {
    fake.addRepo("acme", "files", { bare: null });
    const small = fake.addPr("acme/files", { headRef: "s", headSha: "1".repeat(40), files: ["src/a.ts", "tests/ui/check.mjs"] });
    expect(await forge.pullFiles({ owner: "acme", repo: "files", number: small.number })).toEqual(["src/a.ts", "tests/ui/check.mjs"]);
    const big = fake.addPr("acme/files", { headRef: "b", headSha: "2".repeat(40), files: Array.from({ length: 500 }, (_, i) => `f${i}.ts`) });
    await expect(forge.pullFiles({ owner: "acme", repo: "files", number: big.number })).rejects.toMatchObject({ kind: "refused" });
  });

  test("a PR search reads past its first page until every result is read; only the query's PRs come back (docs/notes/2026-12-16-flowryn-groups-ready-54.md)", async () => {
    fake.addRepo("acme", "many");
    fake.addRepo("other", "lib");
    for (let i = 0; i < 105; i++) fake.addPr("acme/many", { headRef: `b${i}`, headSha: "3".repeat(40), author: "me", title: `[SEC-${i + 1}] Change ${i}`, createdAt: "2026-12-10T09:00:00Z" });
    fake.addPr("acme/many", { headRef: "theirs", headSha: "4".repeat(40), author: "someone" });
    fake.addPr("other/lib", { headRef: "elsewhere", headSha: "5".repeat(40), author: "me" });
    fake.addPr("acme/many", { headRef: "draft", headSha: "6".repeat(40), author: "me", draft: true, body: "WIP" });
    const before = fake.requests.length;
    const { pulls, complete } = await forge.searchPulls("is:pr is:open author:@me org:acme");
    expect(complete).toBe(true);
    expect(pulls.length).toBe(106);
    expect(fake.requests.slice(before).map((r) => new URL(`http://x${r.path}`).searchParams.get("page"))).toEqual(["1", "2"]);
    const draft = pulls.find((p) => p.draft)!;
    expect(draft).toMatchObject({ owner: "acme", repo: "many", body: "WIP", author: "me" });
    expect(draft.url).toBe(`${fake.webUrl}/acme/many/pull/${draft.number}`);
    expect(pulls.find((p) => p.title === "[SEC-1] Change 0")!.createdAt).toBe(Date.parse("2026-12-10T09:00:00Z"));
  });

  test("a file's text reads back at a ref; a missing one is null; one over 256 KiB refuses (docs/notes/2026-12-16-flowryn-groups-ready-54.md)", async () => {
    fake.setFile("acme/web", "main", ".github/CODEOWNERS", "* @alice\n");
    fake.setFile("acme/web", "abc123", "svc/go.mod", "module x\n");
    expect(await forge.fileText({ owner: "acme", repo: "web" }, ".github/CODEOWNERS", "main")).toBe("* @alice\n");
    expect(await forge.fileText({ owner: "acme", repo: "web" }, "svc/go.mod", "abc123")).toBe("module x\n");
    expect(await forge.fileText({ owner: "acme", repo: "web" }, ".github/CODEOWNERS", "abc123")).toBeNull();
    expect(await forge.fileText({ owner: "acme", repo: "web" }, "CODEOWNERS", "main")).toBeNull();
    fake.setFile("acme/web", "main", "big", "x".repeat(256 * 1024 + 1));
    await expect(forge.fileText({ owner: "acme", repo: "web" }, "big", "main")).rejects.toMatchObject({ kind: "refused" });
  });

  test("an unchanged read is a 304 from the ETag cache", async () => {
    const number = await openPr();
    await forge.pull({ owner: "acme", repo: "web", number });
    await forge.pull({ owner: "acme", repo: "web", number });
    expect(forge.stats.notModified).toBe(1);
    expect(fake.requests.filter((r) => r.status === 304)).toHaveLength(1);
  });

  describe("the ETag cache holds the watched set (docs/notes/2026-12-28-the-github-etag-w8.md)", () => {
    // Repositories without a bare clone, so the fake answers without running git.
    beforeEach(() => {
      fake.addRepo("acme", "many");
    });

    test("a 304 keeps its entry: a URL read every pass stays cached however many others are read once", async () => {
      addPrs("acme/many", range(2_500));
      await pull(1);
      for (let n = 2; n <= 2_500; n++) {
        await pull(1);
        await pull(n);
      }
      expect(forge.stats.notModified).toBe(2_499);
    });

    test("1,000 URLs read in turn, the watcher's reads of about 100 PRs, are all 304s the second time round", async () => {
      addPrs("acme/many", range(1_000));
      for (let n = 1; n <= 1_000; n++) await pull(n);
      for (let n = 1; n <= 1_000; n++) await pull(n);
      expect(forge.stats.notModified).toBe(1_000);
    });

    test("a mutation drops the cached reads of its own repository only: the next read there is a full answer, never a stale 304", async () => {
      fake.addRepo("acme", "lib");
      addPrs("acme/many", [1]);
      addPrs("acme/lib", [2]);
      await pull(1);
      await pull(2, "lib");
      await forge.setBase({ owner: "acme", repo: "many", number: 1 }, "main");
      await pull(1);
      await pull(2, "lib");
      expect(forge.stats.notModified).toBe(1);
      expect(fake.requests.filter((r) => r.status === 304).map((r) => r.path)).toEqual(["/repos/acme/lib/pulls/2"]);
    });

    test("large answers evict older entries by bytes: 40 answers of 900 KB keep the newest within 32 MB", async () => {
      for (const number of range(40)) fake.addPr("acme/many", { number, headRef: `b${number}`, headSha: "a".repeat(40), body: "x".repeat(900 * 1024) });
      for (let n = 1; n <= 40; n++) await pull(n);
      await pull(40);
      await pull(1);
      expect(fake.requests.filter((r) => r.status === 304).map((r) => r.path)).toEqual(["/repos/acme/many/pulls/40"]);
    });

    test("an answer over 1 MB is read but not cached: the next read is a full answer", async () => {
      fake.addPr("acme/many", { number: 1, headRef: "b1", headSha: "a".repeat(40), body: "x".repeat(1024 * 1024) });
      expect((await pull(1)).number).toBe(1);
      expect((await pull(1)).number).toBe(1);
      expect(forge.stats.notModified).toBe(0);
    });
  });

  test("a fresh read skips the ETag: a full answer, never a 304 (docs/notes/2026-11-07-fix-a-held-ss.md)", async () => {
    const number = await openPr();
    await forge.pull({ owner: "acme", repo: "web", number });
    const pr = await forge.pull({ owner: "acme", repo: "web", number }, { fresh: true });
    expect(pr.number).toBe(number);
    expect(forge.stats.notModified).toBe(0);
    expect(fake.requests.filter((r) => r.status === 304)).toHaveLength(0);
  });

  test("checks: check runs and commit statuses in one summary", async () => {
    await openPr();
    const head = git(clone, ["rev-parse", "HEAD"]);
    expect(checksLine(await forge.checks({ owner: "acme", repo: "web" }, head))).toBe("green (1)");
    fake.setChecks("acme/web", head, [
      { name: "ci/test", state: "green" },
      { name: "lint", state: "red" },
      { name: "deploy", state: "pending", status: true },
    ]);
    const summary = await forge.checks({ owner: "acme", repo: "web" }, head);
    expect(summary.state).toBe("red");
    expect(summary.checks.map((c) => `${c.name}:${c.state}`).toSorted()).toEqual(["ci/test:green", "deploy:pending", "lint:red"]);
    fake.setChecks("acme/web", head, []);
    expect((await forge.checks({ owner: "acme", repo: "web" }, head)).state).toBe("none");
  });

  test("checks: each check is judged by its latest run for the head (docs/notes/2026-12-02-pr-check-reads-5q.md)", async () => {
    await openPr();
    const head = git(clone, ["rev-parse", "HEAD"]);
    const read = async () => {
      const summary = await forge.checks({ owner: "acme", repo: "web" }, head);
      return { state: summary.state, checks: summary.checks.map((c) => `${c.name}:${c.detail}`).toSorted() };
    };

    fake.setChecks("acme/web", head, [
      { name: "pr-title", state: "red" },
      { name: "pr-description", state: "red", cancelled: true },
      { name: "pr-title", state: "green" },
      { name: "pr-description", state: "green" },
    ]);
    expect(await read()).toEqual({ state: "green", checks: ["pr-description:success", "pr-title:success"] });

    fake.setChecks("acme/web", head, [
      { name: "pr-title", state: "green" },
      { name: "pr-title", state: "red" },
    ]);
    expect(await read()).toEqual({ state: "red", checks: ["pr-title:failure"] });

    fake.setChecks("acme/web", head, [
      { name: "pr-title", state: "red", cancelled: true },
      { name: "pr-title", state: "pending" },
    ]);
    expect(await read()).toEqual({ state: "pending", checks: ["pr-title:in_progress"] });

    // A lone cancelled run, with nothing newer, is still red.
    fake.setChecks("acme/web", head, [{ name: "pr-title", state: "red", cancelled: true }]);
    expect(await read()).toEqual({ state: "red", checks: ["pr-title:cancelled"] });
  });

  test("assumption: a head's newest pull_request run per workflow names the main it tested; none named reads null (docs/notes/2026-12-09-a-pr-merges-as.md)", async () => {
    const number = await openPr();
    const head = git(clone, ["rev-parse", "HEAD"]);
    const ref = { owner: "acme", repo: "web", number };
    expect(await forge.runBases(ref, head)).toEqual([]);
    const older = "a".repeat(40);
    const newer = "b".repeat(40);
    fake.setRunBase("acme/web", head, older);
    fake.setRunBase("acme/web", head, newer);
    fake.setRunBase("acme/web", head, null, "lint");
    fake.setRunBase("acme/web", head, "not-a-sha", "docs");
    const bases = await forge.runBases(ref, head);
    expect(bases.map((b) => [b.workflow, b.baseSha]).toSorted()).toEqual([
      ["ci", newer],
      ["docs", null],
      ["lint", null],
    ]);
    expect(fake.requests.find((r) => r.path.includes("actions/runs"))?.path).toContain(`head_sha=${head}`);
  });

  test("a check run carries its check suite id, and runSuites lists the suites of one event's runs at that head only", async () => {
    const number = await openPr();
    const head = git(clone, ["rev-parse", "HEAD"]);
    const ref = { owner: "acme", repo: "web", number };
    fake.setChecks("acme/web", head, [
      { name: "unit", state: "red" },
      { name: "pr-title", state: "red", event: "pull_request_target" },
    ]);
    fake.setChecks("acme/web", "c".repeat(40), [{ name: "pr-title", state: "red", event: "pull_request_target" }]);
    fake.setRunBase("acme/web", head, "a".repeat(40));
    const { checks } = await forge.checks(ref, head);
    const suiteOf = (name: string): number | undefined => checks.find((c) => c.name === name)?.suite;
    expect(typeof suiteOf("unit")).toBe("number");
    expect(suiteOf("pr-title")).not.toBe(suiteOf("unit"));

    expect(await forge.runSuites(ref, head, "pull_request_target")).toEqual(new Set([suiteOf("pr-title")!]));
    expect(await forge.runSuites(ref, head, "pull_request")).toEqual(new Set([suiteOf("unit")!]));
    expect(await forge.runSuites(ref, head, "push")).toEqual(new Set());
    expect(fake.requests.findLast((r) => r.path.includes("actions/runs"))?.path).toContain(`head_sha=${head}&event=push`);
    // The pull_request run list still gives the merge check its bases.
    expect((await forge.runBases(ref, head)).map((b) => b.baseSha)).toEqual(["a".repeat(40)]);
  });

  test("lists a branch's pull requests", async () => {
    const number = await openPr();
    const list = await forge.pullsForBranch({ owner: "acme", repo: "web" }, "flowryn/t1");
    expect(list.map((p) => p.number)).toEqual([number]);
    expect(await forge.pullsForBranch({ owner: "acme", repo: "web" }, "other")).toEqual([]);
  });

  test("merges only at the named head, lands on the base branch, and then reads merged", async () => {
    const number = await openPr("ship it");
    const ref = { owner: "acme", repo: "web", number };
    await forge.pull(ref);
    const wrong = await forge.merge(ref, "0".repeat(40), "squash", "ship it").catch((e: unknown) => e);
    expect(wrong).toBeInstanceOf(ForgeError);
    expect((wrong as ForgeError).kind).toBe("conflict");
    const head = git(clone, ["rev-parse", "HEAD"]);
    const merged = await forge.merge(ref, head, "squash", "ship it");
    expect(merged.merged).toBe(true);
    const after = await forge.pull(ref);
    expect(after.state).toBe("merged");
    expect(after.mergeSha).toBe(merged.sha);
    expect(git(bare, ["rev-parse", "refs/heads/main"])).toBe(merged.sha!);
    expect(git(bare, ["show", "main:b.txt"])).toBe("b");
  });

  test("an unreachable or rate-limited forge is a typed error", async () => {
    const number = await openPr();
    fake.unreachable = true;
    const down = await forge.pull({ owner: "acme", repo: "web", number }).catch((e: unknown) => e);
    expect((down as ForgeError).kind).toBe("unreachable");
    fake.unreachable = false;
    fake.rateLimited = true;
    const limited = await forge.pull({ owner: "acme", repo: "web", number: 99 }).catch((e: unknown) => e);
    expect((limited as ForgeError).kind).toBe("rate_limited");
    expect((limited as ForgeError).retryAt).toBeGreaterThan(Date.now());
    fake.rateLimited = false;
    const missing = await forge.pull({ owner: "acme", repo: "web", number: 99 }).catch((e: unknown) => e);
    expect((missing as ForgeError).kind).toBe("not_found");
  });

  test("repository and PR URLs", () => {
    for (const url of ["https://github.com/acme/web", "https://github.com/acme/web.git", "git@github.com:acme/web.git", "ssh://git@github.com/acme/web.git", "https://x-token@github.com/acme/web.git"]) {
      expect(repoOf(url)).toEqual({ owner: "acme", repo: "web" });
    }
    expect(repoOf("/tmp/origin.git")).toBeNull();
    expect(repoOf("https://gitlab.com/acme/web")).toBeNull();
    expect(parsePrUrl("https://github.com/acme/web/pull/42")).toEqual({ owner: "acme", repo: "web", number: 42 });
    expect(parsePrUrl("https://github.com/acme/web/pull/42/files")).toEqual({ owner: "acme", repo: "web", number: 42 });
    expect(parsePrUrl("https://github.com/acme/web/issues/42")).toBeNull();
    expect(canonicalPrUrl({ owner: "acme", repo: "web", number: 7 })).toBe("https://github.com/acme/web/pull/7");
  });
});
