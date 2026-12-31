import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gitRunner } from "../../src/policy/git.ts";
import { changedInWorktree } from "../../src/verify/changed.ts";
import { RISKY_PATHS, riskyFiles } from "../../src/verify/risk.ts";

const hit = (f: string) => riskyFiles(RISKY_PATHS, [f]).length === 1;

test.each(["db/migrations/a/1.ts", "x/y.sql", "src/Auth/x.ts", "Data/Migrations/1.cs", "src/login/page.tsx", "src/crypto.ts",
  "auth.config.ts", "src/sched/scheduler.ts", ".github/workflows/ci.yml", "test/unit/session.test.ts"])("%s is risky", (f) => expect(hit(f)).toBe(true));
test.each(["src/hooks/useAuth.ts", "src/author.ts", "src/authors/x.ts", "docs/auth/x.md", "docs/site/auth.ts", "src/auth/README.md"])("%s is not", (f) => expect(hit(f)).toBe(false));
test("a project's own globs ignore case too, and only matching files are returned", () =>
  expect(riskyFiles(["src/db/Schema.ts"], ["src/db/schema.ts", "a.ts"])).toEqual(["src/db/schema.ts"]));
test("a glob config accepted never throws here", () => expect(() => riskyFiles(["src/[A-_]x.ts"], ["src/Bx.ts"])).not.toThrow());

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): void {
  const r = Bun.spawnSync(["git", ...args], { cwd, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
}

function write(repo: string, file: string, text = "changed\n"): void {
  mkdirSync(dirname(join(repo, file)), { recursive: true });
  writeFileSync(join(repo, file), text);
}

function commit(repo: string, message: string): void {
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", message);
}

/** A repository on a feature branch off `main`, which holds b.ts, src/auth.ts and an ignore rule for *.log. */
function repository(): string {
  const repo = mkdtempSync(join(tmpdir(), "fl-risk-"));
  dirs.push(repo);
  git(repo, "init", "-q", "-b", "main");
  write(repo, ".gitignore", "*.log\n");
  write(repo, "b.ts", "b\n");
  write(repo, "src/auth.ts", "export const auth = 1;\n");
  commit(repo, "init");
  git(repo, "checkout", "-q", "-b", "feature");
  return repo;
}

const changed = (repo: string, base = "main") => changedInWorktree(gitRunner("git"), repo, base);

describe("changedInWorktree", () => {
  test("committed, uncommitted and untracked files are each listed once", async () => {
    const repo = repository();
    write(repo, "a.ts");
    commit(repo, "add a");
    write(repo, "a.ts", "changed again\n");
    write(repo, "b.ts");
    write(repo, "db/migrations/2.ts");
    expect(await changed(repo)).toEqual({ files: ["a.ts", "b.ts", "db/migrations/2.ts"], base: "main" });
  });

  test("a rename lists the old path", async () => {
    const repo = repository();
    git(repo, "mv", "src/auth.ts", "src/x.ts");
    commit(repo, "rename");
    expect(await changed(repo)).toEqual({ files: ["src/auth.ts", "src/x.ts"], base: "main" });
  });

  test("an uncommitted rename lists the old path", async () => {
    const repo = repository();
    git(repo, "mv", "src/auth.ts", "src/x.ts");
    expect(await changed(repo)).toEqual({ files: ["src/auth.ts", "src/x.ts"], base: "main" });
  });

  test("an ignored file is not listed", async () => {
    const repo = repository();
    write(repo, "debug.log");
    expect(await changed(repo)).toEqual({ files: [], base: "main" });
  });

  test("no merge base is an error", async () => {
    expect(await changed(repository(), "nowhere")).toEqual({ error: expect.any(String) });
  });

  test.each(["diff --name-only --no-renames -z HEAD", "ls-files"])("a failed %s is an error, not a partial list", async (failing) => {
    const repo = repository();
    write(repo, "a.ts");
    commit(repo, "add a");
    const real = gitRunner("git");
    const broken: typeof real = async (args, cwd) =>
      args.join(" ").startsWith(failing) ? { code: 124, stdout: "", stderr: "cut off" } : real(args, cwd);
    expect(await changedInWorktree(broken, repo, "main")).toEqual({ error: expect.stringContaining("cut off") });
  });
});
