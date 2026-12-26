import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { FlowrynError } from "../../src/api/errors.ts";
import { requireNoSessionHandoff, SESSION_HANDOFF } from "../../src/lifecycle/delivery.ts";
import { gitRunner } from "../../src/policy/git.ts";
import { GIT_ENV, sh } from "../helpers/scratch-git.ts";

/**
 * The deliver gate refuses a head that adds or changes an agent's session handoff
 * (docs/notes/2026-12-26-a-worker-s-vn.md): no-mistakes' document step once committed
 * one onto main, and a pull then overwrote the leader's own.
 */

const git = gitRunner("git", 10_000, GIT_ENV);
let dir: string;
let repo: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "session-handoff-"));
  repo = join(dir, "repo");
  mkdirSync(repo);
  sh(repo, ["init", "-q", "-b", "main"]);
  writeFileSync(join(repo, "a.txt"), "one\n");
  sh(repo, ["add", "."]);
  sh(repo, ["commit", "-q", "-m", "one"]);
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

function write(path: string, text: string): void {
  mkdirSync(dirname(join(repo, path)), { recursive: true });
  writeFileSync(join(repo, path), text);
}

/** Commit on `branch` (made from main when new): `-f` adds what an ignore rule would hide, as a pipeline's commit did. */
function commitOn(branch: string, change: () => void): void {
  const exists = Bun.spawnSync(["git", "rev-parse", "--verify", "-q", `refs/heads/${branch}`], { cwd: repo, env: { ...process.env, ...GIT_ENV } }).exitCode === 0;
  sh(repo, ["checkout", "-q", ...(exists ? [] : ["-b"]), branch]);
  change();
  sh(repo, ["add", "-A", "-f"]);
  sh(repo, ["commit", "-q", "-m", branch]);
}

async function refusal(): Promise<FlowrynError | null> {
  return requireNoSessionHandoff(git, { worktree_path: repo }, "main").then(
    () => null,
    (e: unknown) => e as FlowrynError,
  );
}

describe("a delivered head never carries the session handoff", () => {
  test("a branch that adds it is refused, naming the file", async () => {
    commitOn("work", () => {
      write("src/a.ts", "x\n");
      write(SESSION_HANDOFF, "# Session State\n");
    });
    const refused = await refusal();
    expect(refused).toBeInstanceOf(FlowrynError);
    expect(refused!.code).toBe("delivery_refused");
    expect(refused!.message).toContain(SESSION_HANDOFF);
  });

  test("a branch that changes one its base already tracks is refused", async () => {
    commitOn("main", () => write(SESSION_HANDOFF, "landed by mistake\n"));
    commitOn("work", () => write(SESSION_HANDOFF, "the agent's newer notes\n"));
    expect((await refusal())?.code).toBe("delivery_refused");
  });

  test("a branch that removes one its base tracks passes: the fix itself delivers", async () => {
    commitOn("main", () => write(SESSION_HANDOFF, "landed by mistake\n"));
    sh(repo, ["checkout", "-q", "-b", "work"]);
    sh(repo, ["rm", "-q", "--cached", SESSION_HANDOFF]);
    write(".gitignore", `${SESSION_HANDOFF}\n`);
    sh(repo, ["add", ".gitignore"]);
    sh(repo, ["commit", "-q", "-m", "untrack"]);
    expect(await refusal()).toBeNull();
  });

  test("a branch changing other files, other .claude/ files included, passes", async () => {
    commitOn("work", () => {
      write("src/a.ts", "x\n");
      write(".claude/skills/verify-web/SKILL.md", "skill\n");
      write("docs/SESSION.md", "a doc of that name elsewhere\n");
    });
    expect(await refusal()).toBeNull();
  });

  test("a head whose base cannot be read is refused, never passed", async () => {
    commitOn("work", () => write("src/a.ts", "x\n"));
    expect((await requireNoSessionHandoff(git, { worktree_path: repo }, "no-such-base").catch((e: unknown) => e as FlowrynError))?.code).toBe("delivery_refused");
  });
});
