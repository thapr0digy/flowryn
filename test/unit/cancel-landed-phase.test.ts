import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Envelope, Reply } from "../../src/api/envelope.ts";
import { Gateway } from "../../src/api/gateway.ts";
import type { DaemonServices } from "../../src/api/verbs.ts";
import { inertAttention } from "../../src/attention/services.ts";
import { defaultConfig } from "../../src/config/config.ts";
import { inertRestart } from "../../src/daemon/restart.ts";
import { migrate, openDb, tx, type Db } from "../../src/db/db.ts";
import type { PullRequest } from "../../src/forge/types.ts";
import { Journal } from "../../src/journal/journal.ts";
import { BacklogWatcher } from "../../src/journal/watcher.ts";
import { inertLavish } from "../../src/lavish/services.ts";
import { recordDelivery } from "../../src/lifecycle/delivery.ts";
import { inertFleet } from "../../src/lifecycle/fleet-services.ts";
import { LEADER_RUN_VERBS } from "../../src/lifecycle/leader-verbs.ts";
import { phasesOf, waitingOn } from "../../src/lifecycle/plans.ts";
import { cancelRun, getRunWithPolicy } from "../../src/lifecycle/runs.ts";
import { gitRunner } from "../../src/policy/git.ts";
import { inertDelivery } from "../../src/policy/services.ts";
import { inertSched } from "../../src/sched/services.ts";
import { ulid } from "../../src/util/ulid.ts";
import { PROTO } from "../../src/version.ts";
import { scratchRepos, sh } from "../helpers/scratch-git.ts";

/**
 * Law (l85): cancelling a plan phase whose work is already on main is refused.
 * A hand-merged phase that is then cancelled ends `cancelled`, which hasLanded
 * never counts, so the plan's next phase waits for good. The cancel proves
 * the delivered head on the base first: proven, the run lands (cleanup
 * follows, then the next phase is ready) and nothing is cancelled.
 */

const PR_URL = "https://github.com/acme/web/pull/7";

let dir: string;
let db: Db;
let now: number;
let repos: { origin: string; primary: string; other: string };
let cleaned: string[];
let gateway: Gateway;
let services: DaemonServices;

function pr(head: string): PullRequest {
  return { number: 7, url: PR_URL, title: "t", state: "open", draft: false, headSha: head, headRef: "phase-1", headRepo: "acme/web", baseRef: "main", mergeSha: null, mergedAt: null, mergeable: true };
}

/** Phase 1's work: one commit on its branch, pushed to origin. */
function phaseOneHead(): string {
  sh(repos.other, ["checkout", "-q", "-b", "phase-1"]);
  writeFileSync(join(repos.other, "phase1.txt"), "phase 1\n");
  sh(repos.other, ["add", "."]);
  sh(repos.other, ["commit", "-q", "-m", "phase 1"]);
  sh(repos.other, ["push", "-q", "origin", "phase-1"]);
  return sh(repos.other, ["rev-parse", "HEAD"]);
}

/** What a hand merge does: phase 1's branch merged into origin's main. */
function mergeByHand(): void {
  sh(repos.other, ["checkout", "-q", "main"]);
  sh(repos.other, ["merge", "-q", "--no-ff", "-m", "merge phase 1 by hand", "phase-1"]);
  sh(repos.other, ["push", "-q", "origin", "main"]);
}

function deliver(delivery: "pr" | "local", head: string): void {
  tx(db, () => {
    const run = getRunWithPolicy(db, "r1")!;
    recordDelivery(db, run, delivery === "pr" ? { kind: "pr", pr: pr(head), checks: null, url: PR_URL } : { kind: "local", head, commits: 1 }, "socket", now);
    db.query("UPDATE runs SET stage_state = 'done' WHERE id = 'r1'").run();
  });
}

function seed(mode: "no-mistakes" | "local-only"): void {
  tx(db, () => {
    db.query("INSERT INTO projects (id, repo_url, path, default_branch, delivery_mode) VALUES ('web', 'https://github.com/acme/web', ?1, 'main', ?2)").run(repos.primary, mode);
    db.query("INSERT INTO plans (id, project_id, title, state, filed_by, created_at) VALUES ('pl1', 'web', 'Two phases', 'approved', 'leader', 0)").run();
    db.query(
      `INSERT INTO plan_phases (plan_id, phase_no, task_id, title, body, workflow, blocked_by) VALUES
         ('pl1', 1, 't1', 'Phase 1', 'b', 'fix', '[]'), ('pl1', 2, 't2', 'Phase 2', 'b', 'fix', '["t1"]')`,
    ).run();
    for (const task of ["t1", "t2"]) {
      db.query("INSERT INTO task_policy (task_id, project_id, kind, delivery_mode, yolo, workflow, created_at) VALUES (?1, 'web', 'ship', ?2, 0, 'fix', ?3)").run(task, mode, now);
    }
    db.query(
      `INSERT INTO runs (id, task_id, harness, harness_version, state, liveness, workflow, stage, stage_state, worktree_path, branch, base_sha, token_hash, started_at, updated_at)
       VALUES ('r1', 't1', 'claude', 'v', 'running', 'busy', 'fix', 'build', 'active', ?1, 'phase-1', 's', 'h', ?2, ?2)`,
    ).run(repos.other, now);
  });
}

function call(verb: string, args: Record<string, unknown>): Promise<Reply> {
  const env: Envelope = { proto: PROTO, ulid: ulid(), verb, args, token: null, channel: "tty" };
  return gateway.handle(env);
}

function state(): string {
  return (db.query("SELECT state FROM runs WHERE id = 'r1'").get() as { state: string }).state;
}

/** What phase 2 still waits for, by the plan's own blockers. */
function phaseTwoWaitsOn(): string[] {
  const phase = phasesOf(db, "pl1").find((p) => p.task_id === "t2")!;
  return waitingOn(db, "t2", null, JSON.parse(phase.blocked_by) as string[]);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "fw-cancel-landed-"));
  repos = scratchRepos(dir);
  db = openDb(join(dir, "flowryn.db"));
  migrate(db);
  now = Date.now();
  cleaned = [];
  const config = defaultConfig(dir);
  const files = () => ({ backlog: join(dir, "b.md"), todos: join(dir, "t.md") });
  const journal = new Journal({ db, files, runner: () => null });
  const info = () => ({ pid: 1, version: "t", proto: PROTO, instance: "i", startedAt: 0, execPath: "/bin/flowryn", socket: "/s", stateDir: dir });
  services = {
    db,
    config: () => config,
    journal,
    watcher: new BacklogWatcher({ db, journal, files, runner: () => null }),
    now: () => now,
    log: () => {},
    info,
    requestShutdown: () => {},
    runTool: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    fleet: inertFleet({
      // The worker stops at once: a cancel that goes through ends the run cancelled.
      driveCancel: async () => {
        tx(db, () => cancelRun(db, getRunWithPolicy(db, "r1")!, "you cancelled it", "cli", now));
        return { ok: true, phase: "confirmed", evidence: "process" };
      },
    }),
    attention: inertAttention(),
    delivery: inertDelivery({
      git: gitRunner(Bun.which("git") ?? "git", 30_000, { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" }),
      // The real cleanup proves the merge and removes the worktree; its end is the run cleaned.
      cleanup: async (runId) => {
        cleaned.push(runId);
        db.query("UPDATE runs SET state = 'cleaned', cleanup = 'removed' WHERE id = ?1").run(runId);
        return { run: runId, verdict: "allow" } as never;
      },
    }),
    sched: inertSched(),
    restart: inertRestart(db, info),
    lavish: inertLavish(),
  };
  const verbs = new Map(LEADER_RUN_VERBS.map((v) => [v.name, v]));
  gateway = new Gateway({ services, lookup: (v) => verbs.get(v) });
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("cancelling a plan phase whose work is on main is refused", () => {
  test("a PR phase merged by hand into origin's main: the cancel is refused, the run lands, phase 2 is ready", async () => {
    seed("no-mistakes");
    const head = phaseOneHead();
    deliver("pr", head);
    mergeByHand();
    const main = sh(repos.origin, ["rev-parse", "main"]);

    const reply = await call("cancel", { target: "t1" });

    expect(reply.ok).toBe(false);
    expect(reply.error).toMatchObject({ code: "run_not_active", message: `t1 is already on main at ${main.slice(0, 8)}: it landed and cleanup follows; nothing was cancelled` });
    expect(db.query("SELECT COUNT(*) AS n FROM operations WHERE run_id = 'r1' AND kind = 'cancel'").get()).toEqual({ n: 0 });
    expect(cleaned).toEqual(["r1"]);
    expect(state()).toBe("cleaned");
    expect(phaseTwoWaitsOn()).toEqual([]);
  });

  test("a local-only phase merged by hand into the local main: refused the same way", async () => {
    seed("local-only");
    const head = phaseOneHead();
    deliver("local", head);
    sh(repos.primary, ["fetch", "-q", "origin", "phase-1"]);
    sh(repos.primary, ["merge", "-q", "--no-ff", "-m", "merge phase 1 by hand", "FETCH_HEAD"]);
    const main = sh(repos.primary, ["rev-parse", "main"]);

    const reply = await call("cancel", { target: "t1" });

    expect(reply.error).toMatchObject({ code: "run_not_active", message: `t1 is already on main at ${main.slice(0, 8)}: it landed and cleanup follows; nothing was cancelled` });
    expect(phaseTwoWaitsOn()).toEqual([]);
  });

  test("control: a delivered phase not on main is cancelled, and phase 2 waits for it", async () => {
    seed("no-mistakes");
    deliver("pr", phaseOneHead());

    const reply = await call("cancel", { target: "t1" });

    expect(reply.ok).toBe(true);
    expect(state()).toBe("cancelled");
    expect(cleaned).toEqual([]);
    expect(phaseTwoWaitsOn()).toEqual(["t1"]);
  });
});
