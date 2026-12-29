import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { realTasksAxi, waitUntil } from "../helpers/harness.ts";
import { makeShipEnv, type ShipEnv } from "../helpers/ship-env.ts";
import { useIntegrationTimeout } from "../helpers/integration-timeout.ts";

useIntegrationTimeout();

/**
 * M4 delivery against a fake GitHub (design section 17, the M4 exit's forge
 * cases): the named-head gate at deliver, the merge gate (green, red, a
 * waiver, pending checks, a head that moved, an unproven merge, a refused
 * merge, yolo and sensitive work), local-only merges into the primary
 * checkout, no-mistakes status, decline, and cleanup with and without a
 * discard approval. Every ship here ends cleaned or is shown not to.
 */

let env: ShipEnv | null = null;

afterEach(async () => {
  await env?.cleanup();
  env = null;
});

function git(cwd: string, args: string[]): string {
  const result = Bun.spawnSync(["git", ...args], {
    cwd,
    stdin: "ignore",
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" },
  });
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`);
  return result.stdout.toString().trim();
}

const PR_STEPS = (api: string) => `FAKE: commit fix.txt fixed\nFAKE: push\nFAKE: pr ${api} acme/web\n`;

async function shipPr(e: ShipEnv, extra = "FAKE: deliver-pr\n"): Promise<{ task: string; run: string }> {
  return e.fleet.dispatch(`Fix the login loop\n${PR_STEPS(e.github.apiUrl)}${extra}FAKE: sleep 120000`, { kind: "ship" });
}

async function delivered(e: ShipEnv, run: string): Promise<void> {
  await e.fleet.waitRun(run, (r) => r.state === "ready", "the run ready");
}

function errorCode(reply: Record<string, unknown>): string {
  return (reply.error as { code?: string } | undefined)?.code ?? "";
}

function openItems(e: ShipEnv, kind: string): { id: string; line: string }[] {
  const db = e.fleet.h.db();
  try {
    return db.query("SELECT id, line FROM items WHERE kind = ?1 AND state IN ('open','presented')").all(kind) as { id: string; line: string }[];
  } finally {
    db.close();
  }
}

async function taskState(e: ShipEnv, task: string): Promise<string> {
  const proc = Bun.spawnSync([realTasksAxi(), "show", task, "--file", e.fleet.h.backlog], { stdin: "ignore" });
  return /^\s*state:\s*(\S+)/m.exec(proc.stdout.toString())?.[1] ?? "?";
}

function discardApprovals(e: ShipEnv, task: string): { channel: string; consumed: boolean }[] {
  const db = e.fleet.h.db();
  try {
    const rows = db.query("SELECT channel, consumed_at FROM approvals WHERE task_id = ?1 AND action = 'discard' ORDER BY created_at").all(task) as { channel: string; consumed_at: number | null }[];
    return rows.map((r) => ({ channel: r.channel, consumed: r.consumed_at !== null }));
  } finally {
    db.close();
  }
}

/** A fresh index.lock in the worktree: not provably stale, so a cleanup refuses and leaves everything as it was. */
function holdIndexLock(worktree: string): string {
  const lock = git(worktree, ["rev-parse", "--path-format=absolute", "--git-path", "index.lock"]);
  writeFileSync(lock, "");
  return lock;
}

async function abandonedShip(e: ShipEnv): Promise<{ task: string; run: string }> {
  const shipped = await e.fleet.dispatch("Abandon\nFAKE: commit wip.txt work in progress\nFAKE: sleep 120000", { kind: "ship" });
  await e.fleet.waitRun(shipped.run, (r) => r.worker_started_at !== null, "worker started");
  await waitUntil(() => git(e.fleet.run(shipped.run).worktree_path, ["log", "--oneline", "-1"]).includes("wip.txt"), 10_000, "the commit");
  return shipped;
}

async function waitCleaned(e: ShipEnv, run: string, task: string): Promise<void> {
  const done = await e.fleet.waitRun(run, (r) => r.state === "cleaned", "cleaned", 30_000);
  expect(done.cleanup).toBe("done");
  expect(existsSync(done.worktree_path)).toBe(false);
  expect(git(e.fleet.repo, ["branch", "--list", done.branch])).toBe("");
  await waitUntil(async () => (await taskState(e, task)) === "done", 20_000, `${task} done in the backlog`);
}

describe("the named-head gate at deliver", () => {
  test(
    "green: verified, approved in your shell, merged, proven, cleaned, and done in the backlog",
    async () => {
      env = await makeShipEnv({ mode: "direct-PR" });
      const e = env;
      const { task, run } = await shipPr(e);
      const [reply] = await e.replies(task, 1);
      expect(reply!.code).toBe(0);
      expect(reply!.reply.data).toMatchObject({ state: "ready", pr: "https://github.com/acme/web/pull/1" });
      await delivered(e, run);
      expect(openItems(e, "pr_ready")[0]!.line).toContain("PR ready: Fix the login loop (web), green");

      const refused = await e.fleet.json(["merge", task]);
      expect(refused.code).toBe(2);
      expect(errorCode(refused.reply)).toBe("approval_required");

      expect((await e.approve(task)).ok).toBe(true);
      const shown = await e.fleet.json(["show", task]);
      expect((shown.reply.data as { delivery: Record<string, string> }).delivery).toMatchObject({ pr: "https://github.com/acme/web/pull/1", pr_state: "open", checks: "green (1)" });
      expect((shown.reply.data as { delivery: Record<string, string> }).delivery.approval).toContain("cli-tty");
      const merged = await e.fleet.json(["merge", task]);
      expect(merged.code).toBe(0);
      expect(merged.reply.data).toMatchObject({ state: "merged", channel: "cli-tty" });
      await waitCleaned(e, run, task);
      expect(git(e.fleet.origin!, ["show", "main:fix.txt"])).toBe("fixed");
      const after = await e.fleet.json(["show", task]);
      expect((after.reply.data as { delivery: Record<string, string> }).delivery.merge).toMatch(/^mg1 merged at [0-9a-f]{12} via cli-tty/);
      expect(openItems(e, "pr_ready")).toHaveLength(0);
    },
    { timeout: 90_000 },
  );

  test(
    "head mismatch: a HEAD that is not the PR head is refused; after a push the same PR is accepted",
    async () => {
      env = await makeShipEnv({ mode: "direct-PR" });
      const e = env;
      const { task, run } = await shipPr(e, "FAKE: commit later.txt local only\nFAKE: deliver-pr\nFAKE: push\nFAKE: deliver-pr\n");
      const [first, second] = await e.replies(task, 2);
      expect(first!.code).toBe(2);
      expect(errorCode(first!.reply)).toBe("head_mismatch");
      expect(second!.code).toBe(0);
      await delivered(e, run);
      expect(openItems(e, "divergence")).toHaveLength(0);
    },
    { timeout: 60_000 },
  );

  test(
    "a ticketed task's PR title must start with its key: refused with the exact edit, accepted once fixed",
    async () => {
      env = await makeShipEnv({ mode: "direct-PR" });
      const e = env;
      const { task, run } = await e.fleet.dispatch(`[SEC-227] Fix the login loop\n${PR_STEPS(e.github.apiUrl)}FAKE: deliver-pr\nFAKE: wait-file go\nFAKE: deliver-pr\nFAKE: sleep 120000`, { kind: "ship" });
      const [refused] = await e.replies(task, 1);
      expect(errorCode(refused!.reply)).toBe("delivery_refused");
      const error = refused!.reply.error as { message: string; help?: string };
      expect(error.message).toContain('does not start with "[SEC-227] "');
      expect(error.help).toContain(`gh-axi pr edit 1 --title "[SEC-227] fake PR for ${e.fleet.run(run).branch}"`);
      expect(openItems(e, "divergence")).toHaveLength(0);

      e.github.pr("acme/web", 1).title = `[SEC-227] Fix the login loop`;
      writeFileSync(join(e.fleet.h.dataDir, task, "go"), "");
      const [, accepted] = await e.replies(task, 2);
      expect(accepted!.code).toBe(0);
      await delivered(e, run);
    },
    { timeout: 60_000 },
  );

  test(
    "a Signal fix's PR body must hold its Updates lines: refused with the edit, accepted once fixed",
    async () => {
      env = await makeShipEnv({ mode: "direct-PR" });
      const e = env;
      const { task, run } = await e.fleet.dispatch(`Upgrade vite\n${PR_STEPS(e.github.apiUrl)}FAKE: wait-file ledger\nFAKE: deliver-pr\nFAKE: wait-file go\nFAKE: deliver-pr\nFAKE: sleep 120000`, { kind: "ship" });
      await waitUntil(() => existsSync(join(e.fleet.h.dataDir, task, "pr-url")), 20_000, "the PR");
      const db = e.fleet.h.db();
      try {
        // The ledger row the daemon writes when it files a Signal fix (src/signal/fixes.ts).
        db.query(
          `INSERT INTO signal_fixes (project_id, fix_key, package, to_version, from_version, advisories, severity, major, signal_group, task_id, filed_at)
           VALUES ('web', 'acme/web|npm|vite', 'vite', '8.3.7', '8.3.4', '[]', 'critical', 0, 'abc0000000000001', ?1, ?2)`,
        ).run(task, Date.now());
      } finally {
        db.close();
      }
      writeFileSync(join(e.fleet.h.dataDir, task, "ledger"), "");
      const [refused] = await e.replies(task, 1);
      expect(errorCode(refused!.reply)).toBe("delivery_refused");
      const error = refused!.reply.error as { message: string; help?: string };
      expect(error.message).toContain('lacks a line Signal reads to show Fix ready: "Updates `vite` from 8.3.4 to 8.3.7"');
      expect(error.help).toContain("gh-axi pr edit 1 --body-file <file>");
      expect(openItems(e, "divergence")).toHaveLength(0);

      e.github.pr("acme/web", 1).body = "Upgrade for Signal.\n\nUpdates `vite` from 8.3.4 to 8.3.7\n";
      writeFileSync(join(e.fleet.h.dataDir, task, "go"), "");
      const [, accepted] = await e.replies(task, 2);
      expect(accepted!.code).toBe(0);
      await delivered(e, run);
    },
    { timeout: 60_000 },
  );

  test(
    "a draft PR is refused and recorded as a divergence; a head that is not on the remote too",
    async () => {
      env = await makeShipEnv({ mode: "direct-PR" });
      const e = env;
      const { task } = await e.fleet.dispatch(`Draft\nFAKE: commit fix.txt fixed\nFAKE: push\nFAKE: pr ${e.github.apiUrl} acme/web draft\nFAKE: deliver-pr\nFAKE: sleep 120000`, { kind: "ship" });
      const [draft] = await e.replies(task, 1);
      expect(errorCode(draft!.reply)).toBe("pr_draft");
      await waitUntil(() => openItems(e, "divergence").some((i) => i.line.includes("draft")), 5_000, "a draft divergence");

      const second = await e.fleet.dispatch(`Gone\n${PR_STEPS(e.github.apiUrl)}FAKE: wait-file go\nFAKE: deliver-pr\nFAKE: sleep 120000`, { kind: "ship" });
      await waitUntil(() => existsSync(join(e.fleet.h.dataDir, second.task, "pr-url")), 20_000, "the second PR");
      const branch = e.fleet.run(second.run).branch;
      git(e.fleet.origin!, ["update-ref", "-d", `refs/heads/${branch}`]);
      writeFileSync(join(e.fleet.h.dataDir, second.task, "go"), "");
      const [gone] = await e.replies(second.task, 1);
      expect(errorCode(gone!.reply)).toBe("head_not_on_remote");
      expect(e.fleet.run(second.run).state).toBe("running");
      await waitUntil(() => openItems(e, "divergence").some((i) => i.line.includes("not the head")), 5_000, "a head divergence");
    },
    { timeout: 90_000 },
  );
});

describe("the merge gate", () => {
  test(
    "a PR whose commit carries a Claude co-author trailer is refused, naming the commit and the fresh-branch fix; one without merges",
    async () => {
      env = await makeShipEnv({ mode: "direct-PR" });
      const e = env;
      e.github.repo("acme/web").defaultChecks = [{ name: "ci/test", state: "green" }];
      const tainted = await e.fleet.dispatch(
        `Trailer\nFAKE: commit fix.txt fixed\nFAKE: wait-file go\nFAKE: push\nFAKE: pr ${e.github.apiUrl} acme/web\nFAKE: deliver-pr\nFAKE: sleep 120000`,
        { kind: "ship" },
      );
      // Wait on the commit itself, read from refs. A polled `git status` takes the worktree's index.lock
      // for its refresh, and a worker `git add` that meets it fails: the commit never came and this timed out.
      // git commit moves HEAD before it releases index.lock, so the commit is done only once the lock is gone too.
      await waitUntil(() => {
        const path = e.fleet.run(tainted.run).worktree_path;
        return Boolean(path)
          && existsSync(join(path, "fix.txt"))
          && git(path, ["log", "-1", "--format=%s"]) === "fake: fix.txt"
          && !existsSync(git(path, ["rev-parse", "--path-format=absolute", "--git-path", "index.lock"]));
      }, 20_000, "the worker's first commit");
      const wt = e.fleet.run(tainted.run).worktree_path;
      writeFileSync(join(wt, "more.txt"), "more\n");
      git(wt, ["add", "more.txt"]);
      git(wt, ["commit", "-q", "-m", "more\n\nCo-Authored-By:  Claude Opus 5.5 <NoReply@Anthropic.com>"]);
      const sha = git(wt, ["rev-parse", "HEAD"]);
      writeFileSync(join(e.fleet.h.dataDir, tainted.task, "go"), "");
      await delivered(e, tainted.run);
      expect((await e.approve(tainted.task)).ok).toBe(true);
      const refused = await e.fleet.json(["merge", tainted.task]);
      expect(refused.code).toBe(2);
      expect(errorCode(refused.reply)).toBe("ai_attribution");
      const error = refused.reply.error as { message: string; help: string };
      expect(error.message).toContain(sha.slice(0, 8));
      expect(error.help).toContain("never force-pushed");
      expect(error.help).toContain("new PR");
      expect(e.github.repo("acme/web").prs.find((p) => p.headRef === e.fleet.run(tainted.run).branch)?.merged).toBe(false);

      const clean = await shipPr(e);
      await delivered(e, clean.run);
      expect((await e.approve(clean.task)).ok).toBe(true);
      const merged = await e.fleet.json(["merge", clean.task]);
      expect(merged.code).toBe(0);
      expect(merged.reply.data).toMatchObject({ state: "merged" });
      await waitCleaned(e, clean.run, clean.task);
    },
    { timeout: 120_000 },
  );

  test(
    "red: refused; one failing check waived in your shell merges; two cannot be waived",
    async () => {
      // The waiver is for a red PR that stays delivered: the red send-back would take it back to work first.
      env = await makeShipEnv({ mode: "direct-PR", extraConfig: "[upkeep]\nsend_back_red = false\n" });
      const e = env;
      e.github.repo("acme/web").defaultChecks = [
        { name: "ci/test", state: "green" },
        { name: "lint", state: "red" },
      ];
      const { task, run } = await shipPr(e);
      await delivered(e, run);
      await waitUntil(() => openItems(e, "checks_red").length === 1, 10_000, "a checks_red item");
      expect((await e.approve(task)).ok).toBe(true);
      const red = await e.fleet.json(["merge", task]);
      expect(red.code).toBe(2);
      expect(errorCode(red.reply)).toBe("red_checks");
      expect((red.reply.error as { help: string }).help).toContain("--allow-red lint");

      const wrongWaiver = await e.approve(task, { allowRed: "ci/test" });
      expect(errorCode(wrongWaiver as never)).toBe("bad_args");
      expect((await e.approve(task, { allowRed: "lint" })).ok).toBe(true);
      const waived = await e.fleet.json(["merge", task]);
      expect(waived.code).toBe(0);
      expect(waived.reply.data).toMatchObject({ state: "merged", waived: "lint" });
      await waitCleaned(e, run, task);

      e.github.repo("acme/web").defaultChecks = [
        { name: "lint", state: "red" },
        { name: "ci/test", state: "red" },
      ];
      const two = await shipPr(e);
      await delivered(e, two.run);
      const refused = await e.approve(two.task, { allowRed: "lint" });
      expect(errorCode(refused as never)).toBe("red_checks");
    },
    { timeout: 120_000 },
  );

  test(
    "pending checks refuse; a head pushed after delivery refuses the merge and is a divergence",
    async () => {
      env = await makeShipEnv({ mode: "direct-PR" });
      const e = env;
      e.github.repo("acme/web").defaultChecks = [{ name: "ci/test", state: "pending" }];
      const { task, run } = await shipPr(e);
      await delivered(e, run);
      expect((await e.approve(task)).ok).toBe(true);
      const pending = await e.fleet.json(["merge", task]);
      expect(errorCode(pending.reply)).toBe("checks_pending");

      e.github.repo("acme/web").defaultChecks = [{ name: "ci/test", state: "green" }];
      const wt = e.fleet.run(run).worktree_path;
      writeFileSync(join(wt, "more.txt"), "more\n");
      git(wt, ["add", "more.txt"]);
      git(wt, ["commit", "-q", "-m", "more"]);
      git(wt, ["push", "-q", "origin", "HEAD"]);
      const moved = await e.fleet.json(["merge", task]);
      expect(moved.code).toBe(2);
      expect(errorCode(moved.reply)).toBe("head_moved");
      await waitUntil(() => openItems(e, "divergence").some((i) => i.line.includes("head moved")), 10_000, "a head-moved divergence");
      // A commit on top of the delivered head: git says it descends, so the divergence is not tagged as a rewrite.
      const movedLine = openItems(e, "divergence").find((i) => i.line.includes("head moved"))!.line;
      expect(movedLine).not.toContain("history rewritten");
      expect(movedLine).not.toContain("ancestry unknown");
      // The approval was for the old head; approving the new head needs a new delivery first.
      const again = await e.approve(task);
      expect(errorCode(again as never)).toBe("head_moved");
    },
    { timeout: 90_000 },
  );

  test(
    "unproven: GitHub accepts the merge but the PR does not read merged; the task is not landed until it does, then it is cleaned",
    async () => {
      env = await makeShipEnv({ mode: "direct-PR" });
      const e = env;
      e.github.repo("acme/web").mergeMode = "accept-unproven";
      const { task, run } = await shipPr(e);
      await delivered(e, run);
      expect((await e.approve(task)).ok).toBe(true);
      const merge = await e.fleet.json(["merge", task]);
      expect(merge.code).toBe(2);
      expect(errorCode(merge.reply)).toBe("not_landed");
      const merging = e.fleet.run(run);
      expect(merging.state).toBe("merging");
      expect(existsSync(merging.worktree_path)).toBe(true);
      expect(openItems(e, "unproven_merge")).toHaveLength(1);
      await Bun.sleep(1_000);
      expect(e.fleet.run(run).state).toBe("merging");

      e.github.prove("acme/web", 1);
      await waitCleaned(e, run, task);
      expect(openItems(e, "unproven_merge")).toHaveLength(0);
    },
    { timeout: 90_000 },
  );

  test(
    "a merge GitHub refuses leaves the run ready, and the approval is used up",
    async () => {
      env = await makeShipEnv({ mode: "direct-PR" });
      const e = env;
      e.github.repo("acme/web").mergeMode = "refuse";
      const { task, run } = await shipPr(e);
      await delivered(e, run);
      expect((await e.approve(task)).ok).toBe(true);
      const refused = await e.fleet.json(["merge", task]);
      expect(errorCode(refused.reply)).toBe("merge_refused");
      expect(e.fleet.run(run).state).toBe("ready");
      expect(errorCode((await e.fleet.json(["merge", task])).reply)).toBe("approval_required");
    },
    { timeout: 60_000 },
  );

  test(
    "a PR you merge on GitHub lands the task and it is cleaned; a PR closed unmerged is a P1",
    async () => {
      env = await makeShipEnv({ mode: "direct-PR" });
      const e = env;
      const { task, run } = await shipPr(e);
      await delivered(e, run);
      const head = e.github.pr("acme/web", 1).headSha;
      const response = await fetch(`${e.github.apiUrl}/repos/acme/web/pulls/1/merge`, { method: "PUT", body: JSON.stringify({ sha: head, merge_method: "squash" }) });
      expect(response.status).toBe(200);
      await waitCleaned(e, run, task);

      const second = await shipPr(e);
      await delivered(e, second.run);
      await fetch(`${e.github.apiUrl}/repos/acme/web/pulls/2`, { method: "PATCH", body: JSON.stringify({ state: "closed" }) });
      await waitUntil(() => openItems(e, "pr_closed").length === 1, 10_000, "a pr_closed item");
      expect(e.fleet.run(second.run).state).toBe("ready");
    },
    { timeout: 90_000 },
  );

  test(
    "yolo merges green work without a human record; sensitive work still needs one",
    async () => {
      // The merge verb under yolo: opted out of the daemon's auto-merge on green checks (docs/notes/2026-12-02-a-yolo-pr-kc.md).
      env = await makeShipEnv({ mode: "direct-PR", yolo: true, extraConfig: "[projects.web]\nauto_merge = false\n" });
      const e = env;
      const { task, run } = await shipPr(e);
      await delivered(e, run);
      const merged = await e.fleet.json(["merge", task]);
      expect(merged.code).toBe(0);
      expect(merged.reply.data).toMatchObject({ channel: "yolo" });
      await waitCleaned(e, run, task);
      const db = e.fleet.h.db();
      expect((db.query("SELECT line FROM items WHERE kind = 'yolo_merged'").get() as { line: string }).line).toContain("Merged under yolo");
      db.close();

      const body = `Secret\n${PR_STEPS(e.github.apiUrl)}FAKE: deliver-pr\nFAKE: sleep 120000`;
      // On a yolo project only you, at your terminal, mark a task sensitive.
      const sensitive = await e.call("dispatch", { project: "web", kind: "ship", harness: "claude", sensitive: true, body });
      const s = sensitive.data as { task: string; run: string };
      await delivered(e, s.run);
      expect(openItems(e, "sensitive_action_waiting")).toHaveLength(1);
      const refused = await e.fleet.json(["merge", s.task]);
      expect(errorCode(refused.reply)).toBe("approval_required");
      expect((refused.reply.error as { message: string }).message).toContain("sensitive");
      expect((await e.approve(s.task)).ok).toBe(true);
      expect((await e.fleet.json(["merge", s.task])).code).toBe(0);
    },
    { timeout: 120_000 },
  );
});

describe("no-mistakes, local-only, decline and cleanup", () => {
  test(
    "no-mistakes: an active pipeline run makes the run validating; the contract names the pipeline",
    async () => {
      env = await makeShipEnv({ mode: "no-mistakes" });
      const e = env;
      const { task, run } = await e.fleet.dispatch(`Pipeline\nFAKE: commit fix.txt fixed\nFAKE: verb stage begin ship\nFAKE: wait-file go\n${`FAKE: push\nFAKE: pr ${e.github.apiUrl} acme/web\n`}FAKE: deliver-pr\nFAKE: sleep 120000`, { kind: "ship" });
      const started = await e.fleet.waitRun(run, (r) => r.worker_started_at !== null, "worker started");
      // The task file names the pipeline (before its stage, "do not run it yet"; in it, how to drive it); the contract no longer does.
      expect(readFileSync(join(e.fleet.h.stateDir, "runs", run, "task.md"), "utf8")).toContain("no-mistakes");
      const statusFile = join(e.fleet.h.home, "nm-status");
      writeFileSync(statusFile, `run:\n  id: "01NM"\n  branch: ${started.branch}\n  status: running\n  head: "abc"\n  pr: ""\n`);
      await e.fleet.waitRun(run, (r) => r.state === "validating", "validating", 10_000);
      writeFileSync(statusFile, `run:\n  id: "01NM"\n  branch: ${started.branch}\n  status: completed\n  head: "abc"\n  pr: ""\noutcome: passed\n`);
      await e.fleet.waitRun(run, (r) => r.state === "running", "running again", 10_000);
      writeFileSync(join(e.fleet.h.dataDir, task, "go"), "");
      await delivered(e, run);
      expect((await e.approve(task)).ok).toBe(true);
      expect((await e.fleet.json(["merge", task])).code).toBe(0);
      await waitCleaned(e, run, task);
    },
    { timeout: 90_000 },
  );

  test(
    "local-only: delivered as a branch, fast-forwarded into the primary checkout's main, cleaned; a diverged main refuses",
    async () => {
      env = await makeShipEnv({ mode: "local-only" });
      const e = env;
      const { task, run } = await e.fleet.dispatch("Local fix\nFAKE: commit local.txt landed\nFAKE: deliver-local\nFAKE: sleep 120000", { kind: "ship" });
      const [reply] = await e.replies(task, 1);
      expect(reply!.code).toBe(0);
      expect(reply!.reply.data).toMatchObject({ state: "ready", commits: 1 });
      await delivered(e, run);
      expect(openItems(e, "pr_ready")[0]!.line).toContain("Branch ready to merge");
      expect(errorCode((await e.fleet.json(["merge", task])).reply)).toBe("approval_required");
      expect((await e.approve(task)).ok).toBe(true);
      const merged = await e.fleet.json(["merge", task]);
      expect(merged.code).toBe(0);
      await waitCleaned(e, run, task);
      expect(git(e.fleet.repo, ["show", "main:local.txt"])).toBe("landed");

      const second = await e.fleet.dispatch("Local two\nFAKE: commit two.txt two\nFAKE: deliver-local\nFAKE: sleep 120000", { kind: "ship" });
      await delivered(e, second.run);
      writeFileSync(join(e.fleet.repo, "main-moved.txt"), "moved\n");
      git(e.fleet.repo, ["add", "main-moved.txt"]);
      git(e.fleet.repo, ["commit", "-q", "-m", "main moved"]);
      expect((await e.approve(second.task)).ok).toBe(true);
      expect(errorCode((await e.fleet.json(["merge", second.task])).reply)).toBe("not_fast_forward");
    },
    { timeout: 90_000 },
  );

  test(
    "decline sends the worker your words and voids the approval",
    async () => {
      env = await makeShipEnv({ mode: "direct-PR" });
      const e = env;
      const { task, run } = await shipPr(e);
      await delivered(e, run);
      expect((await e.approve(task)).ok).toBe(true);
      const session = e.fleet.run(run).agent_session;
      const declined = await e.fleet.json(["decline", task, "--body-file", "-"], { stdin: "Rename the flag." });
      expect(declined.code).toBe(0);
      expect(e.fleet.run(run).state).toBe("running");
      const db = e.fleet.h.db();
      const standing = db.query("SELECT COUNT(*) AS n FROM approvals WHERE task_id = ?1 AND consumed_at IS NULL").get(task) as { n: number };
      db.close();
      expect(standing.n).toBe(0);
      // The delivery freed the worker slot: your words reach the worker's own session, relaunched, as its task file's note.
      const taskFile = join(e.fleet.h.stateDir, "runs", run, "task.md");
      await waitUntil(() => existsSync(taskFile) && readFileSync(taskFile, "utf8").includes("Rename the flag."), 15_000, "your words in the relaunched session's task file");
      expect(e.fleet.events(run)).toContain("run.relaunch");
      expect(e.fleet.events(run)).not.toContain("run.fresh_worker");
      expect(e.fleet.run(run).agent_session).toBe(session);
    },
    { timeout: 60_000 },
  );

  test(
    "cleanup refuses unlanded work, and discards it only with your discard approval",
    async () => {
      env = await makeShipEnv({ mode: "direct-PR" });
      const e = env;
      const { task, run } = await e.fleet.dispatch("Abandon\nFAKE: commit wip.txt work in progress\nFAKE: sleep 120000", { kind: "ship" });
      await e.fleet.waitRun(run, (r) => r.worker_started_at !== null, "worker started");
      await waitUntil(() => git(e.fleet.run(run).worktree_path, ["log", "--oneline", "-1"]).includes("wip.txt"), 10_000, "the commit");
      const early = await e.fleet.json(["cleanup", task]);
      expect(errorCode(early.reply)).toBe("not_ready");
      expect((await e.fleet.json(["cancel", task])).code).toBe(0);
      const refused = await e.fleet.json(["cleanup", task]);
      expect(refused.code).toBe(2);
      expect(errorCode(refused.reply)).toBe("cleanup_refused");
      expect(existsSync(e.fleet.run(run).worktree_path)).toBe(true);
      expect(errorCode((await e.fleet.json(["cleanup", task, "--discard"])).reply)).toBe("approval_required");
      expect((await e.approve(task, { discard: true })).ok).toBe(true);
      const discarded = await e.fleet.json(["cleanup", task, "--discard"]);
      expect(discarded.code).toBe(0);
      expect(discarded.reply.data).toMatchObject({ removed: true, reason: "discard_approved" });
      expect(existsSync(e.fleet.run(run).worktree_path)).toBe(false);
      expect(e.fleet.run(run).state).toBe("cancelled");
    },
    { timeout: 90_000 },
  );

  test(
    "a discard approval from your shell survives a refused cleanup once, and a removal uses it up",
    async () => {
      env = await makeShipEnv({ mode: "direct-PR" });
      const e = env;
      const { task, run } = await abandonedShip(e);
      expect((await e.fleet.json(["cancel", task])).code).toBe(0);
      expect((await e.approve(task, { discard: true })).ok).toBe(true);
      const worktree = e.fleet.run(run).worktree_path;
      const lock = holdIndexLock(worktree);
      const refused = await e.fleet.json(["cleanup", task, "--discard"]);
      expect(errorCode(refused.reply)).toBe("cleanup_refused");
      expect((refused.reply.error as { message: string }).message).toContain("lock_not_provably_stale");
      expect(existsSync(worktree)).toBe(true);
      expect(discardApprovals(e, task)).toEqual([{ channel: "cli-tty", consumed: false }]);

      rmSync(lock);
      const discarded = await e.fleet.json(["cleanup", task, "--discard"]);
      expect(discarded.code).toBe(0);
      expect(discarded.reply.data).toMatchObject({ removed: true, reason: "discard_approved" });
      expect(existsSync(worktree)).toBe(false);
      expect(discardApprovals(e, task)).toEqual([{ channel: "cli-tty", consumed: true }]);
    },
    { timeout: 90_000 },
  );

  test(
    "a Claude prompt you answered for a discard is recorded and used up only when the cleanup removes the worktree",
    async () => {
      env = await makeShipEnv({ mode: "direct-PR" });
      const e = env;
      const { task, run } = await abandonedShip(e);
      expect((await e.fleet.json(["cancel", task])).code).toBe(0);
      const leader = await e.claude();
      await leader.start();
      const worktree = e.fleet.run(run).worktree_path;
      const lock = holdIndexLock(worktree);
      const refused = await leader.runBash(`flowryn cleanup ${task} --discard --json`, { approve: true });
      expect(refused).toMatchObject({ prompted: true, ran: true, code: 2 });
      expect(JSON.parse(refused.stdout).error.code).toBe("cleanup_refused");
      expect(existsSync(worktree)).toBe(true);
      expect(discardApprovals(e, task)).toEqual([]);
      const db = e.fleet.h.db();
      const unmatched = db.query("SELECT COUNT(*) AS n FROM approval_attempts WHERE task_id = ?1 AND action = 'discard' AND matched_at IS NULL").get(task) as { n: number };
      db.close();
      expect(unmatched.n).toBe(1);

      rmSync(lock);
      const discarded = await leader.runBash(`flowryn cleanup ${task} --discard --json`, { approve: true });
      expect(discarded).toMatchObject({ prompted: true, ran: true, code: 0 });
      expect(JSON.parse(discarded.stdout).data).toMatchObject({ removed: true, reason: "discard_approved" });
      expect(existsSync(worktree)).toBe(false);
      expect(discardApprovals(e, task)).toEqual([{ channel: "claude-ask", consumed: true }]);
    },
    { timeout: 90_000 },
  );
});
