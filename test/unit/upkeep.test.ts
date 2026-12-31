import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_TIMING } from "../../src/config/workers.ts";
import { DEFAULT_UPKEEP, type UpkeepConfig } from "../../src/config/upkeep.ts";
import { migrate, openDb, tx, type Db } from "../../src/db/db.ts";
import { appendEvent } from "../../src/db/events.ts";
import type { Delivered } from "../../src/lifecycle/delivery.ts";
import { getRun, getRunWithPolicy } from "../../src/lifecycle/runs.ts";
import { createSteer, type SteerBus } from "../../src/lifecycle/steers.ts";
import { MAX_CONFLICT_NUDGES, applyPrObservation, conflictAction, sendConflictBack } from "../../src/reconcile/delivery.ts";
import { Reconciler } from "../../src/reconcile/reconciler.ts";
import type { TerminalRuntime } from "../../src/runtime/terminal.ts";
import type { PullRequest } from "../../src/forge/types.ts";
import type { BuildPass } from "../../src/upkeep/build.ts";
import { sweepCandidates } from "../../src/upkeep/sweep.ts";
import { Upkeep, type UpkeepDeps } from "../../src/upkeep/upkeep.ts";
import { lastReproved, recordReproof, reproveDue, reproveDueAt, REPROVE_WINDOW_MS } from "../../src/verify/reprove.ts";
import { getProject, insertProject } from "../../src/lifecycle/projects.ts";
import { projectAt } from "../helpers/scratch-git.ts";

/**
 * The upkeep loop's own rules (spec 3, phase 3): which ended runs the sweep
 * asks to clean, the order and the waits of a pass, and when a conflicting PR
 * is nudged again or left to you. The hooks themselves have their own tests
 * (upkeep-sync, upkeep-build) and integration tests through the real daemon
 * (test/integration/upkeep.test.ts).
 */

const HOUR = 3_600_000;
let dir: string;
let db: Db;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "fw-upkeep-"));
  db = openDb(join(dir, "flowryn.db"));
  migrate(db);
  // Opted in, so the weekly maintainability scout files for it.
  tx(db, () => insertProject(db, { ...projectAt(join(dir, "p"), "p"), maintainability_scout: 1 }));
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

function seedRun(id: string, state: string, updatedAt: number, opts: { cleanup?: string | null; worktree?: string; exists?: boolean } = {}): string {
  const worktree = opts.worktree ?? join(dir, "wt", id);
  if (opts.exists !== false) mkdirSync(worktree, { recursive: true });
  tx(db, () => {
    db.query("INSERT OR IGNORE INTO task_policy (task_id, project_id, kind, delivery_mode, yolo, workflow, created_at) VALUES (?1, 'p', 'ship', 'direct-PR', 0, 'ship', 0)").run(`t-${id}`);
    db.query(
      `INSERT INTO runs (id, task_id, harness, harness_version, state, liveness, workflow, stage, worktree_path, branch, base_sha, token_hash, started_at, updated_at, cleanup)
       VALUES (?1, ?2, 'claude', 'v', ?3, 'dead', 'ship', 'ship', ?4, 'b', 's', ?1, 0, ?5, ?6)`,
    ).run(id, `t-${id}`, state, worktree, updatedAt, opts.cleanup ?? null);
  });
  return worktree;
}

describe("sweepCandidates", () => {
  test("failed and cancelled runs idle past the wait, with a worktree and no finished cleanup, oldest first", () => {
    const now = 100 * HOUR;
    seedRun("cancelled-old", "cancelled", now - 30 * HOUR);
    seedRun("failed-old", "failed", now - 25 * HOUR);
    seedRun("cancelled-young", "cancelled", now - 23 * HOUR);
    seedRun("landed-old", "landed", now - 30 * HOUR);
    seedRun("running-old", "running", now - 30 * HOUR);
    seedRun("cleaned-old", "cancelled", now - 30 * HOUR, { cleanup: "done" });
    seedRun("refused-old", "failed", now - 26 * HOUR, { cleanup: "refused" });
    seedRun("gone", "failed", now - 30 * HOUR, { exists: false });
    expect(sweepCandidates(db, now, 24)).toEqual(["cancelled-old", "refused-old", "failed-old"]);
  });

  test("0 hours turns the sweep off", () => {
    seedRun("cancelled-old", "cancelled", 0);
    expect(sweepCandidates(db, 100 * HOUR, 0)).toEqual([]);
  });

  test("a worktree an open run of the same path uses is never a candidate", () => {
    const shared = seedRun("old", "cancelled", 0);
    seedRun("live", "running", 0, { worktree: shared });
    expect(sweepCandidates(db, 100 * HOUR, 24)).toEqual([]);
  });
});

describe("conflictAction", () => {
  test("a new head is nudged; a head nudged before, or a run past the limit, is left to you", () => {
    expect(conflictAction([], "h1")).toBe("nudge");
    expect(conflictAction(["h1"], "h2")).toBe("nudge");
    expect(conflictAction(["h1"], "h1")).toBe("ask");
    expect(MAX_CONFLICT_NUDGES).toBe(3);
    expect(conflictAction(["h1", "h2"], "h3")).toBe("nudge");
    expect(conflictAction(["h1", "h2", "h3"], "h4")).toBe("ask");
  });
});

function conflictItems(): { id: string; state: string; line: string; resolved_by: string | null }[] {
  return db.query("SELECT id, state, line, resolved_by FROM items WHERE kind = 'pr_conflict' ORDER BY event_seq").all() as { id: string; state: string; line: string; resolved_by: string | null }[];
}

function conflictEvents(): number {
  return (db.query("SELECT COUNT(*) AS n FROM events WHERE kind = 'pr.conflict'").get() as { n: number }).n;
}

/** The leader dismisses every open pr_conflict item. */
function dismissConflicts(): void {
  db.query("UPDATE items SET state = 'dismissed' WHERE kind = 'pr_conflict' AND state IN ('open', 'presented')").run();
}

/** The real reconciler reads the run's pane with no harness process left in it. */
async function workerGone(): Promise<void> {
  const runtime = {
    processes: async (paneId: string) => ({ paneId, shellPid: 1, foregroundGroup: 1, processes: [] }),
    snapshotPanes: async () => [],
    agentStatus: async () => null,
  } as unknown as TerminalRuntime;
  const reconciler = new Reconciler({
    db,
    runtime: () => runtime,
    hostsInUse: () => [runtime],
    launch: () => {},
    isLaunching: () => false,
    bus: { notify() {}, hasWaiter: () => false } as unknown as SteerBus,
    timing: () => DEFAULT_TIMING,
    log: () => {},
    now: Date.now,
    ps: async () => "",
  });
  try {
    expect(await reconciler.reconcileRun(getRun(db, "r1")!, "steady")).toBe("dead");
  } finally {
    reconciler.stop();
  }
}

/**
 * The pr_conflict item once its nudges are spent: raised once per PR head
 * (open or dismissed holds), again for a new conflicting head or after the
 * worker dies; never again each pass while a resumed worker waits.
 */
describe("pr_conflict once per head", () => {
  const PR = "https://github.com/acme/p/pull/7";
  const H1 = "1".repeat(40);
  const H2 = "2".repeat(40);
  let at = 1_000;

  beforeEach(() => {
    seedRun("r1", "ready", 0);
    tx(db, () => {
      for (const head of ["n1", "n2", "n3"]) {
        appendEvent(db, { source: "github", kind: "run.conflict_nudged", runId: "r1", taskId: "t-r1", payload: { pr: PR, head, base: "main" }, ts: at++ });
      }
    });
  });

  function ask(head: string): boolean {
    const run = getRunWithPolicy(db, "r1")!;
    const delivered: Delivered = { kind: "pr", ref: PR, head, at: 0 };
    return tx(db, () => sendConflictBack(db, run, delivered, { url: PR, base: "main", head, source: "github" }, "Fix it", at++));
  }

  test("control: the first ask at a head opens one item and its event", () => {
    expect(ask(H1)).toBe(false);
    expect(conflictItems()).toHaveLength(1);
    expect(conflictItems()[0]!.line).toContain("after 3 nudges");
    expect(conflictEvents()).toBe(1);
  });

  test("still open at the same head: no second item", () => {
    ask(H1);
    ask(H1);
    expect(conflictItems()).toHaveLength(1);
    expect(conflictEvents()).toBe(1);
  });

  test("same head after a dismiss: no new item, no new event", () => {
    ask(H1);
    dismissConflicts();
    ask(H1);
    ask(H1);
    expect(conflictItems().map((i) => i.state)).toEqual(["dismissed"]);
    expect(conflictEvents()).toBe(1);
  });

  test("a resumed run waiting for its grant with the leader's steer: no new item at the same head", () => {
    ask(H1);
    dismissConflicts();
    tx(db, () => {
      db.query("UPDATE runs SET liveness = 'dead', pending_launch = 'resume', waiting_since = ?1 WHERE id = 'r1'").run(at);
      createSteer(db, getRunWithPolicy(db, "r1")!, "Merge origin/main, resolve the conflicts, deliver again.", at++, null, false, false, "leader");
    });
    ask(H1);
    expect(conflictItems()).toHaveLength(1);
    expect(conflictEvents()).toBe(1);
  });

  test("a new conflicting head: exactly one new item; an open one for the old head is resolved", () => {
    ask(H1);
    ask(H2);
    ask(H2);
    const list = conflictItems();
    expect(list).toHaveLength(2);
    expect(list[0]).toMatchObject({ state: "resolved", resolved_by: "new head" });
    expect(list[1]!.state).toBe("open");
    expect(list[1]!.line).toContain(`at ${H2.slice(0, 8)}`);
  });

  test("a new conflicting head after a dismiss: one new item", () => {
    ask(H1);
    dismissConflicts();
    ask(H2);
    ask(H2);
    expect(conflictItems().map((i) => i.state)).toEqual(["dismissed", "open"]);
  });

  test("the worker died again with no new head: one new item at the same head", () => {
    ask(H1);
    dismissConflicts();
    tx(db, () => appendEvent(db, { source: "reconciler", kind: "run.died", runId: "r1", taskId: "t-r1", payload: { resume_count: 1 }, ts: at++ }));
    ask(H1);
    ask(H1);
    expect(conflictItems().map((i) => i.state)).toEqual(["dismissed", "open"]);
  });

  test("the worker died with the item still open at the same head: it is replaced as `worker died`, not `new head`", () => {
    ask(H1);
    tx(db, () => appendEvent(db, { source: "reconciler", kind: "run.died", runId: "r1", taskId: "t-r1", payload: { resume_count: 1 }, ts: at++ }));
    ask(H1);
    expect(conflictItems().map((i) => [i.state, i.resolved_by])).toEqual([["resolved", "worker died"], ["open", null]]);
  });

  /** A worker process starts for the delivered run, as the launcher records it. */
  function launchWorker(): void {
    tx(db, () => {
      db.query("UPDATE runs SET liveness = 'idle', pane_id = 'w:1', agent_session = 's', proc_pid = 999999, proc_start = 1, proc_exe = 'claude', worker_started_at = 1 WHERE id = 'r1'").run();
      appendEvent(db, { source: "daemon", kind: "run.launched", runId: "r1", taskId: "t-r1", payload: { mode: "resume" }, ts: at++ });
    });
  }

  test("the delivered run's resumed worker dies without a new head: one new item", async () => {
    ask(H1);
    dismissConflicts();
    launchWorker();
    ask(H1);
    expect(conflictItems()).toHaveLength(1);
    await workerGone();
    ask(H1);
    ask(H1);
    expect(conflictItems().map((i) => i.state)).toEqual(["dismissed", "open"]);
  });

  test("a resumed worker launched before the item dies without a new head: one new item", async () => {
    launchWorker();
    ask(H1);
    dismissConflicts();
    await workerGone();
    ask(H1);
    ask(H1);
    expect(conflictItems().map((i) => i.state)).toEqual(["dismissed", "open"]);
  });

  test("a next resume that reads dead while it waits for its grant is not a second death", async () => {
    launchWorker();
    ask(H1);
    dismissConflicts();
    await workerGone();
    ask(H1);
    dismissConflicts();
    db.query("UPDATE runs SET liveness = 'starting' WHERE id = 'r1'").run();
    await workerGone();
    ask(H1);
    expect(conflictItems().map((i) => i.state)).toEqual(["dismissed", "dismissed"]);
  });

  test("the delivering worker's normal exit raises nothing", async () => {
    launchWorker();
    tx(db, () => appendEvent(db, { source: "cli", kind: "run.delivered", runId: "r1", taskId: "t-r1", payload: {}, ts: at++ }));
    ask(H1);
    dismissConflicts();
    await workerGone();
    ask(H1);
    expect(conflictItems().map((i) => i.state)).toEqual(["dismissed"]);
  });

  test("a resumed worker that delivered or was retired before it exits raises nothing", async () => {
    for (const kind of ["run.delivered", "run.worker_retired"]) {
      ask(H1);
      dismissConflicts();
      launchWorker();
      tx(db, () => appendEvent(db, { source: "daemon", kind, runId: "r1", taskId: "t-r1", payload: {}, ts: at++ }));
      await workerGone();
      ask(H1);
      expect(conflictItems().map((i) => i.state)).toEqual(["dismissed"]);
    }
  });

  /** One watcher read of the PR at H1. */
  function observe(mergeable: boolean | null): void {
    const delivered: Delivered = { kind: "pr", ref: PR, head: H1, at: 0 };
    const pr: PullRequest = { number: 7, url: PR, title: "t", state: "open", draft: false, headSha: H1, headRef: "b", headRepo: "acme/p", baseRef: "main", mergeSha: null, mergedAt: null, mergeable };
    tx(db, () => applyPrObservation(db, getRunWithPolicy(db, "r1")!, delivered, { pr, checks: null }, new Set(), at++, { nudgeConflicts: true }));
  }

  test.each([
    ["open", "resolved"],
    ["dismissed", "dismissed"],
  ])("a mergeable read of an %s item lets a later conflict at the same head ask once more", (before, after) => {
    observe(false);
    if (before === "dismissed") dismissConflicts();
    observe(true);
    observe(true);
    observe(false);
    observe(false);
    expect(conflictItems().map((i) => i.state)).toEqual([after, "open"]);
    expect(db.query("SELECT COUNT(*) AS n FROM events WHERE kind = 'pr.mergeable'").get()).toEqual({ n: 1 });
  });

  test("a read whose mergeable GitHub is still computing keeps the dismissal", () => {
    observe(false);
    dismissConflicts();
    observe(null);
    observe(false);
    expect(conflictItems().map((i) => i.state)).toEqual(["dismissed"]);
  });
});

interface Loop {
  upkeep: Upkeep;
  calls: string[];
  /** Projects re-proved, in order. */
  reproved: string[];
  busy: string | null;
  config: UpkeepConfig;
  /** The projects' ids. */
  projects: string[];
  logs: string[];
  costPasses: number;
}

function loop(over: Partial<UpkeepConfig> = {}, build: BuildPass = { outcome: "skipped", reason: "the daemon runs this commit" }, reprove?: UpkeepDeps["reprove"], cost?: UpkeepDeps["cost"]): Loop {
  const l: Loop = { upkeep: null as unknown as Upkeep, calls: [], reproved: [], busy: null, config: { ...DEFAULT_UPKEEP, ...over }, projects: ["web"], logs: [], costPasses: 0 };
  l.upkeep = new Upkeep({
    db,
    config: () => l.config,
    now: () => 100 * HOUR,
    log: (message) => l.logs.push(message),
    cost: async () => {
      l.costPasses += 1;
      return cost ? cost() : { day: null, week: null, alerted: [], capped: [], uncapped: [] };
    },
    signalFixes: async () => ({ outcome: "off", requested: false, item: null }),
    // No project has a checkout here, so a sync is a quiet skip.
    git: async (args) => {
      l.calls.push(`git ${args[0]}`);
      return { code: 1, stdout: "", stderr: "" };
    },
    // A seeded project's own row; any other id a stand-in with no checkout.
    projects: () => l.projects.map((id) => getProject(db, id) ?? ({ id, path: join(dir, "missing"), default_branch: "main" } as never)),
    builder: {
      pass: async () => {
        l.calls.push("build");
        return build;
      },
    },
    busy: () => l.busy,
    sweep: async (runId) => {
      l.calls.push(`sweep ${runId}`);
      return { outcome: "removed", reason: "landed", task: `t-${runId}` };
    },
    reprove: async (project, signal) => {
      if (reprove) return reprove(project, signal);
      l.reproved.push(project.id);
      return { project: project.id, head: "abc123", skipped: null, laws: [{ rule: "Tests stay", state: "unproven", detail: "bun test ./a.test.ts passes at 1a2b3c4: it no longer fails where the mistake was" }] };
    },
  });
  return l;
}

describe("the upkeep pass", () => {
  test("the cost pass runs on every pass, so the cost cap reads within one interval; a failure is logged and the pass goes on (src/cost/watch.ts)", async () => {
    const l = loop();
    expect((await l.upkeep.pass()).cost).toEqual({ day: null, week: null, alerted: [], capped: [], uncapped: [] });
    expect((await l.upkeep.pass()).cost).toEqual({ day: null, week: null, alerted: [], capped: [], uncapped: [] });
    expect(l.costPasses).toBe(2);
    const failing = loop({}, undefined, undefined, async () => {
      throw new Error("transcripts unreadable");
    });
    expect((await failing.upkeep.pass()).cost).toBeNull();
    expect(failing.logs).toContain("upkeep: the cost pass failed: transcripts unreadable");
  });

  test("the weekly corrections pass runs on the first pass, then waits a week without reading events again (src/leader/corrections.ts)", async () => {
    const l = loop();
    const first = await l.upkeep.pass();
    expect(first.corrections).toEqual({ since: 100 * HOUR - 7 * 24 * HOUR, until: 100 * HOUR, filed: [], skipped: [], swept: [] });
    expect((await l.upkeep.pass()).corrections).toBeNull();
    expect(db.query("SELECT COUNT(*) AS n FROM events WHERE kind = 'corrections.pass'").get()).toEqual({ n: 1 });
  });

  test("on the same weekly timer, a maintainability scout and a verify-skill refresh are filed per code project that landed a ship, never twice in the week (src/leader/maintainability.ts, src/leader/verify-skill.ts)", async () => {
    const l = loop();
    l.projects = ["p", "web"];
    mkdirSync(join(dir, "p", ".claude", "skills", "verify-p"), { recursive: true });
    writeFileSync(join(dir, "p", ".claude", "skills", "verify-p", "SKILL.md"), "# Verify p\n");
    seedRun("landed-ship", "cleaned", 99 * HOUR);
    tx(db, () => {
      // Last week's pass, so this one is due now and has a week behind it.
      appendEvent(db, { source: "daemon", kind: "corrections.pass", payload: {}, ts: 100 * HOUR - 7 * 24 * HOUR });
      appendEvent(db, { source: "daemon", kind: "run.landed", runId: "landed-ship", taskId: "t-landed-ship", payload: {}, ts: 99 * HOUR });
    });
    const first = await l.upkeep.pass();
    expect(first.maintainability?.filed.map((f) => [f.project, f.landed])).toEqual([["p", 1]]);
    expect(first.verifySkill?.filed.map((f) => [f.project, f.skills])).toEqual([["p", [".claude/skills/verify-p/SKILL.md"]]]);
    const second = await l.upkeep.pass();
    expect(second.maintainability).toBeNull();
    expect(second.verifySkill).toBeNull();
    expect(db.query("SELECT COUNT(*) AS n FROM plans WHERE filed_by = 'daemon (weekly maintainability scout)'").get()).toEqual({ n: 1 });
    expect(db.query("SELECT COUNT(*) AS n FROM plans WHERE filed_by = 'daemon (weekly verify-skill refresh)'").get()).toEqual({ n: 1 });
    expect(db.query("SELECT COUNT(*) AS n FROM events WHERE kind = 'maintainability.pass'").get()).toEqual({ n: 1 });
    expect(db.query("SELECT COUNT(*) AS n FROM events WHERE kind = 'verify_skill.pass'").get()).toEqual({ n: 1 });
  });

  test("the weekly pass and the class check never run in one pass; the class check then runs at most hourly", async () => {
    const l = loop();
    const first = await l.upkeep.pass();
    expect(first.repeats).toBeNull();
    expect((await l.upkeep.pass()).repeats).toEqual({ filed: [] });
    expect((await l.upkeep.pass()).repeats).toBeNull();
  });

  test("laws are re-proved after the sweep, once a week: one event per project, an item for a law no longer proven; not while busy (src/verify/reprove.ts)", async () => {
    const l = loop();
    l.busy = "a cleanup is running";
    expect((await l.upkeep.pass()).reproving).toBeUndefined();
    expect(l.reproved).toEqual([]);
    l.busy = null;
    const report = await l.upkeep.pass();
    expect(l.reproved).toEqual(["web"]);
    expect((await report.reproving)!.map((r) => r.project)).toEqual(["web"]);
    expect(db.query("SELECT COUNT(*) AS n FROM events WHERE kind = 'laws.reproved'").get()).toEqual({ n: 1 });
    const item = db.query("SELECT kind, line FROM items WHERE kind = 'laws_unproven'").get() as { kind: string; line: string };
    expect(item.line).toStartWith("Laws no longer proven in web (1 of 1, re-proved at abc123): Tests stay: bun test ./a.test.ts passes at 1a2b3c4");
    expect((await l.upkeep.pass()).reproving).toBeUndefined();
    expect(l.reproved).toEqual(["web"]);
  });

  test("a re-prove runs on past its pass: later passes sweep and build meanwhile (a restart keeps the projects done), and start no second re-prove", async () => {
    let finish!: () => void;
    const held = new Promise<void>((resolve) => (finish = resolve));
    let starts = 0;
    const l = loop({}, undefined, async (project) => {
      starts++;
      await held;
      return { project: project.id, head: "abc123", skipped: null, laws: [] };
    });
    const first = await l.upkeep.pass();
    expect(first.reproving).toBeDefined();
    expect(l.calls.filter((c) => c === "build")).toHaveLength(1);
    seedRun("a", "cancelled", 0);
    const second = await l.upkeep.pass();
    expect(second.swept.map((s) => s.run)).toEqual(["a"]);
    expect(second.build).toEqual({ outcome: "skipped", reason: "the daemon runs this commit" });
    expect(l.calls.filter((c) => c === "build")).toHaveLength(2);
    expect(second.reproving).toBeUndefined();
    finish();
    expect(await first.reproving).toEqual([{ project: "web", head: "abc123", skipped: null, laws: [] }]);
    expect(starts).toBe(1);
  });

  test("each project's result is recorded as it finishes: a restart after web finished re-proves only api, and nothing more this week", async () => {
    let started!: () => void;
    const apiStarted = new Promise<void>((resolve) => (started = resolve));
    const before = loop({}, undefined, async (project, signal) => {
      before.reproved.push(project.id);
      if (project.id === "api") {
        started();
        await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve()));
      }
      return { project: project.id, head: "abc123", skipped: null, laws: [] };
    });
    before.projects = ["web", "api"];
    const report = await before.upkeep.pass();
    await apiStarted;
    await before.upkeep.stop();
    expect(await report.reproving).toBeUndefined();
    expect(before.reproved).toEqual(["web", "api"]);
    const recorded = db.query("SELECT json_extract(payload, '$.project') AS project FROM events WHERE kind = 'laws.reproved'").all();
    expect(recorded).toEqual([{ project: "web" }]);

    const after = loop();
    after.projects = ["web", "api"];
    const restarted = await after.upkeep.pass();
    expect((await restarted.reproving)!.map((r) => r.project)).toEqual(["api"]);
    expect(after.reproved).toEqual(["api"]);
    expect((await after.upkeep.pass()).reproving).toBeUndefined();
    expect(after.reproved).toEqual(["api"]);
  });

  test("a project is due a week after its own last result; a whole-run event from before per-project results counts for each project it lists", () => {
    appendEvent(db, { source: "daemon", kind: "laws.reproved", payload: { projects: [{ project: "web", head: null, skipped: "no AGENTS.md", laws: [] }] }, ts: HOUR });
    recordReproof(db, { project: "api", head: "abc123", skipped: null, laws: [] }, 2 * HOUR);
    const last = lastReproved(db);
    expect([...last]).toEqual([["web", HOUR], ["api", 2 * HOUR]]);
    expect(reproveDue(last, "web", HOUR + REPROVE_WINDOW_MS - 1)).toBe(false);
    expect(reproveDue(last, "web", HOUR + REPROVE_WINDOW_MS)).toBe(true);
    expect(reproveDue(last, "new", 3 * HOUR)).toBe(true);
    expect(reproveDueAt(db, ["web", "api"], 3 * HOUR)).toBe(HOUR + REPROVE_WINDOW_MS);
    expect(reproveDueAt(db, ["web", "api", "new"], 3 * HOUR)).toBe(3 * HOUR);
    expect(reproveDueAt(db, [], 3 * HOUR)).toBe(3 * HOUR + REPROVE_WINDOW_MS);
  });

  test("a project's next re-prove replaces its unproven-laws item instead of adding one, and resolves it once its laws are proven", () => {
    const unproven = { project: "web", head: "abc123", skipped: null, laws: [{ rule: "Tests stay", state: "unproven" as const, detail: "it no longer fails" }] };
    const first = recordReproof(db, unproven, HOUR);
    const second = recordReproof(db, unproven, 2 * HOUR);
    expect(db.query("SELECT id FROM items WHERE kind = 'laws_unproven' AND state IN ('open','presented')").all()).toEqual(second.map((id) => ({ id })));
    expect(first).not.toEqual(second);
    recordReproof(db, { ...unproven, laws: [{ rule: "Tests stay", state: "proven", detail: "fails at 1a2b3c4, passes at HEAD" }] }, 3 * HOUR);
    expect(db.query("SELECT COUNT(*) AS n FROM items WHERE kind = 'laws_unproven' AND state IN ('open','presented')").get()).toEqual({ n: 0 });
  });

  test("a law unproven before and unrun since stays in the unproven-laws item, week after week, beside a law freshly unproven and the could-not-run item; a clean re-prove resolves both", () => {
    const openLines = () => (db.query("SELECT COALESCE(full_line, line) AS line FROM items WHERE kind = 'laws_unproven' AND state IN ('open','presented')").all() as { line: string }[]).map((i) => i.line).toSorted();
    const setupFailed = { rule: "Tests stay", state: "unrun" as const, detail: "could not run: verify step make pg-test-up failed (exit 2): postgres unreachable" };
    recordReproof(db, { project: "web", head: "abc12345ff", skipped: null, laws: [{ rule: "Tests stay", state: "unproven", detail: "at HEAD: bun test test/a.test.ts fails" }, { rule: "Lint stays", state: "holds", detail: "verify step lint at HEAD" }] }, HOUR);

    const week2 = recordReproof(db, { project: "web", head: "def67890aa", skipped: null, laws: [setupFailed, { rule: "Lint stays", state: "unproven", detail: "at HEAD: verify step lint is not configured" }] }, 2 * HOUR);
    expect(week2).toHaveLength(2);
    expect(openLines()).toEqual([
      "Laws could not be re-proved in web (1 of 2, at def67890): verify step make pg-test-up failed (exit 2): postgres unreachable; flowryn laws web",
      "Laws no longer proven in web (2 of 2, re-proved at def67890): Tests stay: at HEAD: bun test test/a.test.ts fails (last re-proved at abc12345; could not run since); Lint stays: at HEAD: verify step lint is not configured; flowryn laws web",
    ]);

    recordReproof(db, { project: "web", head: "0011223344", skipped: null, laws: [setupFailed, { rule: "Lint stays", state: "holds", detail: "verify step lint at HEAD" }] }, 3 * HOUR);
    expect(openLines()).toEqual([
      "Laws could not be re-proved in web (1 of 2, at 00112233): verify step make pg-test-up failed (exit 2): postgres unreachable; flowryn laws web",
      "Laws no longer proven in web (1 of 2, re-proved at 00112233): Tests stay: at HEAD: bun test test/a.test.ts fails (last re-proved at abc12345; could not run since); flowryn laws web",
    ]);

    recordReproof(db, { project: "web", head: "5566778899", skipped: null, laws: [{ rule: "Tests stay", state: "proven", detail: "fails at 1a2b3c4, passes at HEAD" }, { rule: "Lint stays", state: "holds", detail: "verify step lint at HEAD" }] }, 4 * HOUR);
    expect(openLines()).toEqual([]);
  });

  test("an unrun law that was proven before opens no unproven-laws item", () => {
    recordReproof(db, { project: "web", head: "abc12345ff", skipped: null, laws: [{ rule: "Tests stay", state: "proven", detail: "fails at 1a2b3c4, passes at HEAD" }] }, HOUR);
    recordReproof(db, { project: "web", head: "def67890aa", skipped: null, laws: [{ rule: "Tests stay", state: "unrun", detail: "could not run: verify step make pg-test-up timed out" }] }, 2 * HOUR);
    expect(db.query("SELECT line FROM items WHERE kind = 'laws_unproven' AND state IN ('open','presented')").all()).toEqual([
      { line: "Laws could not be re-proved in web (1 of 1, at def67890): verify step make pg-test-up timed out; flowryn laws web" },
    ]);
  });

  test("in order: build after the syncs, then the sweep of each candidate", async () => {
    seedRun("a", "cancelled", 0);
    seedRun("b", "failed", HOUR);
    const l = loop();
    const report = await l.upkeep.pass();
    expect(l.calls).toEqual(["build", "sweep a", "sweep b"]);
    expect(report.swept).toEqual([
      { run: "a", outcome: "removed", reason: "landed" },
      { run: "b", outcome: "removed", reason: "landed" },
    ]);
  });

  test("each hook's switch: off means not asked", async () => {
    seedRun("a", "cancelled", 0);
    const l = loop({ build_after_merge: false, clean_ended_hours: 0, sync_primary: false });
    await l.upkeep.pass();
    expect(l.calls).toEqual([]);
  });

  test("a restart asked for, or a cleanup running, makes the pass wait", async () => {
    seedRun("a", "cancelled", 0);
    const l = loop();
    l.busy = "a restart is asked for or under way";
    const report = await l.upkeep.pass();
    expect(report.waited).toBe("a restart is asked for or under way");
    expect(l.calls).toEqual([]);
  });

  test("two asks at once run one pass", async () => {
    const l = loop();
    const [one, two] = [l.upkeep.pass(), l.upkeep.pass()];
    expect(one).toBe(two);
    await one;
    expect(l.calls).toEqual(["build"]);
  });

  test("a kick runs a pass soon; the timer runs one every interval", async () => {
    const l = loop({ interval_ms: 150 });
    l.upkeep.kick();
    await Bun.sleep(1_300);
    expect(l.calls).toEqual(["build"]);
    l.upkeep.start();
    await Bun.sleep(400);
    l.upkeep.stop();
    expect(l.calls.length).toBeGreaterThanOrEqual(3);
  });
});
