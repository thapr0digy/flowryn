import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseConfig, type FlowrynConfig } from "../../src/config/config.ts";
import { migrate, openDb, tx, type Db } from "../../src/db/db.ts";
import { appendEvent } from "../../src/db/events.ts";
import { gitRunner } from "../../src/policy/git.ts";
import type { GitRunner } from "../../src/policy/landed.ts";
import { pushAfterLanding, verifyConfig } from "../../src/verify/config.ts";
import { LandingPush } from "../../src/verify/landing-push.ts";
import { LandingQueue } from "../../src/verify/landing-queue.ts";
import { GIT_ENV, mergeOnOrigin, scratchRepos, sh } from "../helpers/scratch-git.ts";

/**
 * Push after landing (docs/notes/2026-11-28-push-main-to-5z.md), with real git: a bare local
 * repository is the remote, the primary checkout is the project. No network.
 */

const git = gitRunner(Bun.which("git") ?? "git", 30_000, GIT_ENV);

let dir: string;
let db: Db;
let origin: string;
let primary: string;
let other: string;
let landings: number;
let logs: string[];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "fw-land-push-"));
  db = openDb(join(dir, "flowryn.db"));
  migrate(db);
  ({ origin, primary, other } = scratchRepos(dir));
  landings = 0;
  logs = [];
  tx(db, () => db.query("INSERT INTO projects (id, repo_url, path, default_branch, delivery_mode, yolo) VALUES ('web', '', ?1, 'main', 'local-only', 1)").run(primary));
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

function config(push: string | null = "origin"): FlowrynConfig {
  return parseConfig(`[projects.web]\nverify = ["bun test"]\nlanding = "batch"\n${push === null ? "" : `push_after_landing = "${push}"\n`}`, dir);
}

function pusher(cfg = config(), netGit: GitRunner = git): LandingPush {
  return new LandingPush({ db, config: () => cfg, git, netGit, now: () => 1_000, log: (m) => logs.push(m) });
}

/** A commit on local main, as a landing batch's fast-forward leaves it. */
function commitOnMain(file: string, text: string): string {
  mkdirSync(join(primary, file, ".."), { recursive: true });
  writeFileSync(join(primary, file), text);
  sh(primary, ["add", file]);
  sh(primary, ["commit", "-q", "-m", `land ${file}`]);
  return sh(primary, ["rev-parse", "refs/heads/main"]);
}

/** One landing entry of project web moved to landed, with its landing.landed event. */
function landed(): number {
  const n = ++landings;
  return tx(db, () => {
    db.query("INSERT INTO landing_queue (id, project_id, run_id, task_id, ref, entered_head, head_sha, state, enqueued_at, state_since, updated_at) VALUES (?1, 'web', ?2, ?3, 'b', 'h', 'h', 'landed', 0, 0, 0)").run(`lq${n}`, `r${n}`, `t${n}`);
    return appendEvent(db, { source: "daemon", kind: "landing.landed", runId: `r${n}`, taskId: `t${n}`, payload: { landing: `lq${n}`, from: "landing" }, ts: 1_000 }).seq;
  });
}

const originMain = (): string => sh(origin, ["rev-parse", "refs/heads/main"]);

function events(kind: string): Record<string, unknown>[] {
  return (db.query("SELECT payload FROM events WHERE kind = ?1 ORDER BY seq").all(kind) as { payload: string }[]).map((e) => JSON.parse(e.payload) as Record<string, unknown>);
}

function openItems(): { line: string }[] {
  return db.query("SELECT COALESCE(full_line, line) AS line FROM items WHERE kind = 'landing_push_held' AND state IN ('open','presented') ORDER BY opened_at").all() as { line: string }[];
}

function owners(): { task_id: string; run_id: string }[] {
  return db.query("SELECT task_id, run_id FROM items WHERE kind = 'landing_push_held' AND state IN ('open','presented')").all() as { task_id: string; run_id: string }[];
}

const attempts = (): number => events("landing.pushed").length + events("landing.push_current").length + events("landing.push_held").length;

describe("push after landing", () => {
  test("a fast-forward: main's tip is pushed to the remote with the pushed range in landing.pushed", async () => {
    const before = originMain();
    const tip = commitOnMain("b.txt", "two\n");
    const seq = landed();
    const [outcome] = await pusher().kick();
    expect(outcome).toEqual({ kind: "pushed", from: before, to: tip });
    expect(originMain()).toBe(tip);
    expect(events("landing.pushed")).toEqual([{ project: "web", remote: "origin", branch: "main", landed_seq: seq, from: before, to: tip }]);
    expect(openItems()).toEqual([]);
  });

  test("a batch of several landings is one attempt, and no landing since means no attempt", async () => {
    commitOnMain("b.txt", "two\n");
    landed();
    landed();
    const push = pusher();
    expect(await push.kick()).toHaveLength(1);
    expect(await push.kick()).toEqual([]);
    expect(attempts()).toBe(1);
  });

  test("a landing that lands while an attempt runs is pushed when that attempt ends", async () => {
    const first = commitOnMain("b.txt", "two\n");
    landed();
    let second = "";
    const netGit: GitRunner = async (args, cwd) => {
      if (args[0] === "push" && !second) {
        second = commitOnMain("c.txt", "three\n");
        landed();
      }
      return git(args, cwd);
    };
    const [outcome] = await pusher(config(), netGit).kick();
    expect(outcome).toMatchObject({ kind: "pushed", to: first });
    expect(originMain()).toBe(second);
    expect(events("landing.pushed").map((e) => e.to)).toEqual([first, second]);
  });

  test("a diverged remote: no push, one item naming both heads and the merge, retried on the next landing", async () => {
    const theirs = mergeOnOrigin(other, "gh.txt", "merged on GitHub\n");
    const tip = commitOnMain("b.txt", "two\n");
    landed();
    const push = pusher();
    const [outcome] = await push.kick();
    expect(outcome).toMatchObject({ kind: "held", why: "diverged" });
    expect(originMain()).toBe(theirs);
    expect(openItems()).toEqual([{ line: `web: main not pushed to origin: origin/main (${theirs.slice(0, 8)}) is not in main (${tip.slice(0, 8)}). Next: merge origin/main into main, then push.` }]);
    // No new landing: no retry.
    expect(await push.kick()).toEqual([]);
    // The leader merges origin/main; the next landing pushes and resolves the item.
    sh(primary, ["merge", "-q", "--no-edit", "origin/main"]);
    const merged = commitOnMain("c.txt", "three\n");
    landed();
    expect((await push.kick())[0]).toMatchObject({ kind: "pushed", from: theirs, to: merged });
    expect(originMain()).toBe(merged);
    expect(openItems()).toEqual([]);
  });

  test("a hold's item sits on its newest landing's task and run, and a different hold replaces it on the newer landing", async () => {
    const hook = join(origin, "hooks", "pre-receive");
    writeFileSync(hook, "#!/bin/sh\nexit 1\n");
    chmodSync(hook, 0o755);
    commitOnMain("b.txt", "two\n");
    landed();
    landed();
    const push = pusher();
    await push.kick();
    expect(owners()).toEqual([{ task_id: "t2", run_id: "r2" }]);
    rmSync(hook);
    mergeOnOrigin(other, "gh.txt", "merged on GitHub\n");
    commitOnMain("c.txt", "three\n");
    landed();
    expect((await push.kick())[0]).toMatchObject({ kind: "held", why: "diverged" });
    expect(openItems()).toHaveLength(1);
    expect(owners()).toEqual([{ task_id: "t3", run_id: "r3" }]);
  });

  test("a .remember/ path in the pushed range is refused with an item, even with no laws file", async () => {
    const before = originMain();
    commitOnMain(".remember/now.md", "notes\n");
    commitOnMain("b.txt", "two\n");
    landed();
    const [outcome] = await pusher().kick();
    expect(outcome).toMatchObject({ kind: "held", why: "remember" });
    expect(originMain()).toBe(before);
    expect(openItems()[0]!.line).toContain("carry .remember/now.md");
  });

  test("a .remember/ path deeper in the tree counts too", async () => {
    const before = originMain();
    commitOnMain("pkg/.remember/today.md", "notes\n");
    landed();
    expect((await pusher().kick())[0]).toMatchObject({ kind: "held", why: "remember" });
    expect(originMain()).toBe(before);
  });

  test("a push error (the remote refuses): an item with the error's first line, no retry until the next landing", async () => {
    const before = originMain();
    const hook = join(origin, "hooks", "pre-receive");
    writeFileSync(hook, "#!/bin/sh\necho 'denied by the test remote' >&2\nexit 1\n");
    chmodSync(hook, 0o755);
    commitOnMain("b.txt", "two\n");
    landed();
    const push = pusher();
    const [outcome] = await push.kick();
    expect(outcome).toMatchObject({ kind: "held", why: "error" });
    expect(originMain()).toBe(before);
    const [item] = openItems();
    expect(item!.line).toStartWith("web: main not pushed to origin: git push origin failed: ");
    expect(item!.line).toEndWith("It tries again after the next landing.");
    expect(await push.kick()).toEqual([]);
    expect(attempts()).toBe(1);
  });

  test("a fetch error (no such remote): an item, nothing pushed", async () => {
    commitOnMain("b.txt", "two\n");
    landed();
    const [outcome] = await pusher(config("upstream")).kick();
    expect(outcome).toMatchObject({ kind: "held", why: "error" });
    expect(openItems()[0]!.line).toContain("git fetch upstream failed");
  });

  test("a remote already at main's tip: landing.push_current, and an open push item resolves", async () => {
    commitOnMain("b.txt", "two\n");
    landed();
    const hook = join(origin, "hooks", "pre-receive");
    writeFileSync(hook, "#!/bin/sh\nexit 1\n");
    chmodSync(hook, 0o755);
    const push = pusher();
    await push.kick();
    expect(openItems()).toHaveLength(1);
    rmSync(hook);
    sh(primary, ["push", "-q", "origin", "main"]);
    landed();
    expect((await push.kick())[0]).toMatchObject({ kind: "current" });
    expect(openItems()).toEqual([]);
  });

  test("a project without push_after_landing is never pushed", async () => {
    const before = originMain();
    commitOnMain("b.txt", "two\n");
    landed();
    expect(await pusher(config(null)).kick()).toEqual([]);
    expect(originMain()).toBe(before);
    expect(attempts()).toBe(0);
  });

  test("the landing never waits on the push: the queue's pass returns while the push is still running", async () => {
    commitOnMain("b.txt", "two\n");
    landed();
    const { promise: hanging, resolve: release } = Promise.withResolvers<void>();
    const netGit: GitRunner = async (args, cwd) => {
      await hanging;
      return git(args, cwd);
    };
    const cfg = config();
    const queue = new LandingQueue({ db, config: () => cfg, git, netGit, now: () => 1_000, log: (m) => logs.push(m), kickScheduler: () => {} });
    await queue.pass();
    expect(attempts()).toBe(0);
    release();
    // The attempt the pass started is the one running: a second kick starts none.
    expect(await queue.pushes.kick()).toEqual([]);
    for (let i = 0; i < 100 && attempts() === 0; i++) await Bun.sleep(20);
    expect(events("landing.pushed")).toHaveLength(1);
  });

  test("a database gone mid-attempt (the daemon stopping) is logged, never a rejected kick", async () => {
    commitOnMain("b.txt", "two\n");
    landed();
    const { promise: hanging, resolve: release } = Promise.withResolvers<void>();
    const netGit: GitRunner = async (args, cwd) => {
      await hanging;
      return git(args, cwd);
    };
    const running = pusher(config(), netGit).kick();
    db.close();
    release();
    expect(await running).toEqual([{ kind: "idle" }]);
    expect(logs.some((m) => m.startsWith("landing push web: "))).toBe(true);
    db = openDb(join(dir, "flowryn.db"));
  });

  test("only the default branch at the checked tip goes out, with no force and no tags", async () => {
    const seen: string[][] = [];
    const netGit: GitRunner = (args, cwd) => {
      seen.push(args);
      return git(args, cwd);
    };
    sh(primary, ["tag", "v9.9.9"]);
    const tip = commitOnMain("b.txt", "two\n");
    landed();
    await pusher(config(), netGit).kick();
    const push = seen.find((a) => a[0] === "push")!;
    expect(push).toEqual(["push", "--porcelain", "--no-follow-tags", "origin", `${tip}:refs/heads/main`]);
    expect(seen.flat().some((a) => a.startsWith("+") || a.startsWith("--force"))).toBe(false);
    expect(sh(origin, ["tag", "--list"])).toBe("");
  });
});

describe("push_after_landing config", () => {
  test("names a remote; unset is off", () => {
    expect(pushAfterLanding(config(), "web")).toBe("origin");
    expect(pushAfterLanding(config(null), "web")).toBeNull();
  });

  for (const bad of ["--upload-pack=touch /tmp/x", "https://example.com/r.git", "origin main", "+origin", ""]) {
    test(`refuses ${JSON.stringify(bad)}: a remote name is never read as a flag, URL or refspec`, () => {
      const cfg = parseConfig(`[projects.web]\nverify = ["bun test"]\npush_after_landing = ${JSON.stringify(bad)}\n`, dir);
      expect(() => verifyConfig(cfg, "web")).toThrow(/push_after_landing must name/);
      expect(pushAfterLanding(cfg, "web")).toBeNull();
    });
  }
});
