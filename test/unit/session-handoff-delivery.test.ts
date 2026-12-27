import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { FlowrynError } from "../../src/api/errors.ts";
import { migrate, openDb, type Db } from "../../src/db/db.ts";
import { GitHubForge } from "../../src/forge/github.ts";
import { verifyLocalDelivery, verifyPrDelivery, type DeliveryDeps } from "../../src/lifecycle/delivery.ts";
import { getRunWithPolicy } from "../../src/lifecycle/runs.ts";
import { gitRunner } from "../../src/policy/git.ts";
import { SESSION_BOOKKEEPING } from "../../src/policy/landed.ts";
import { FakeGitHub } from "../helpers/fake-github.ts";
import { GIT_ENV, projectAt, scratchRepos, sh } from "../helpers/scratch-git.ts";

/**
 * Both delivery gates refuse a head that adds or changes an agent's session handoff
 * (docs/notes/2026-12-26-a-worker-s-vn.md): no-mistakes' document step once committed
 * one onto main, and a pull then overwrote the leader's own.
 */

const REPO = "acme/web";
const BRANCH = "flowryn/t1";

let dir: string;
let db: Db;
let fake: FakeGitHub;
let primary: string;
let worktree: string;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "session-handoff-"));
  db = openDb(join(dir, "flowryn.db"));
  migrate(db);
  const repos = scratchRepos(dir);
  primary = repos.primary;
  worktree = join(dir, "wt-t1");
  fake = await FakeGitHub.start();
  fake.addRepo("acme", "web", { bare: repos.origin });
  db.query("INSERT INTO projects (id, repo_url, path, default_branch, delivery_mode) VALUES ('web', 'https://github.com/acme/web', ?1, 'main', 'direct-PR')").run(primary);
  db.query("INSERT INTO task_policy (task_id, project_id, kind, delivery_mode, yolo, sensitive, workflow, created_at) VALUES ('t1', 'web', 'ship', 'direct-PR', 0, 0, 'fix', 0)").run();
  db.query(
    `INSERT INTO runs (id, task_id, harness, harness_version, state, liveness, workflow, stage, stage_state, worktree_path, branch, base_sha, token_hash, started_at, updated_at)
     VALUES ('r1', 't1', 'claude', '2.1.281', 'working', 'idle', 'fix', 'ship', 'running', ?1, ?2, ?3, 'x', 1, 1)`,
  ).run(worktree, BRANCH, sh(primary, ["rev-parse", "HEAD"]));
});

afterEach(async () => {
  await fake.stop();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

/** Commit `files` and push: `-f` adds what an ignore rule would hide, as a pipeline's commit did. */
function commitFiles(cwd: string, files: Record<string, string>): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), text);
  }
  sh(cwd, ["add", "-A", "-f"]);
  sh(cwd, ["commit", "-q", "-m", "change"]);
  sh(cwd, ["push", "-q", "origin", "HEAD"]);
}

function untrackHandoff(): void {
  sh(worktree, ["rm", "-q", "--cached", SESSION_BOOKKEEPING]);
  writeFileSync(join(worktree, ".gitignore"), `${SESSION_BOOKKEEPING}\n`);
  sh(worktree, ["add", ".gitignore"]);
  sh(worktree, ["commit", "-q", "-m", "untrack"]);
  sh(worktree, ["push", "-q", "origin", "HEAD"]);
}

function startWork(from = "main"): void {
  sh(primary, ["worktree", "add", "-q", "-b", BRANCH, worktree, from]);
}

function targetBase(base: string): void {
  db.query("UPDATE runs SET base_branch = ?1 WHERE id = 'r1'").run(base);
}

type Gate = (deps: DeliveryDeps) => Promise<{ kind: string }>;

const project = () => ({ ...projectAt(primary), repo_url: "https://github.com/acme/web" });
const run = () => getRunWithPolicy(db, "r1")!;

const throughPr: Gate = (deps) => {
  const pr = fake.repo(REPO).prs[0] ?? fake.addPr(REPO, { headRef: BRANCH, baseRef: run().base_branch ?? "main" });
  return verifyPrDelivery(deps, run(), project(), fake.prUrl(REPO, pr.number));
};
const throughLocal: Gate = (deps) => verifyLocalDelivery(deps, run(), project());

describe.each([
  ["pr", throughPr],
  ["local", throughLocal],
] as const)("deliver --%s never accepts the session handoff", (kind, gate) => {
  function deliver(): Promise<{ kind: string }> {
    const forge = new GitHubForge({ apiUrl: fake.apiUrl, webUrl: fake.webUrl, token: async () => null });
    return gate({ db, git: gitRunner("git", 10_000, GIT_ENV), forge, webUrl: fake.webUrl, now: () => 1, sleep: async () => {} });
  }

  async function refusal(): Promise<FlowrynError> {
    const error = await deliver().then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(FlowrynError);
    expect((error as FlowrynError).code).toBe("delivery_refused");
    return error as FlowrynError;
  }

  test("a branch that adds it is refused with the fix, and delivers once it is removed", async () => {
    startWork();
    commitFiles(worktree, { "src/a.ts": "x\n", [SESSION_BOOKKEEPING]: "# Session State\n" });
    const refused = await refusal();
    expect(refused.message).toContain(".claude/SESSION.md");
    expect(refused.help).toContain("git rm --cached .claude/SESSION.md");
    untrackHandoff();
    expect((await deliver()).kind).toBe(kind);
  });

  test("a branch that changes one its base tracks is refused; one that removes it delivers", async () => {
    commitFiles(primary, { [SESSION_BOOKKEEPING]: "landed by mistake\n" });
    startWork();
    commitFiles(worktree, { [SESSION_BOOKKEEPING]: "the agent's newer notes\n" });
    expect((await refusal()).message).toContain(".claude/SESSION.md");
    untrackHandoff();
    expect((await deliver()).kind).toBe(kind);
  });

  test("a run on another base branch is compared with that base, not with main", async () => {
    sh(primary, ["checkout", "-q", "-b", "release"]);
    commitFiles(primary, { [SESSION_BOOKKEEPING]: "already on release\n" });
    targetBase("release");
    startWork("release");
    commitFiles(worktree, { "src/a.ts": "x\n" });
    expect((await deliver()).kind).toBe(kind);
  });

  test("a branch changing other files, other .claude/ files included, delivers", async () => {
    startWork();
    commitFiles(worktree, { "src/a.ts": "x\n", ".claude/skills/verify-web/SKILL.md": "skill\n", "docs/SESSION.md": "a doc of that name elsewhere\n" });
    expect((await deliver()).kind).toBe(kind);
  });

  test("a head whose base cannot be read is refused, never passed", async () => {
    targetBase("no-such-base");
    startWork();
    commitFiles(worktree, { "src/a.ts": "x\n" });
    expect((await refusal()).message).toContain("no-such-base");
  });
});
