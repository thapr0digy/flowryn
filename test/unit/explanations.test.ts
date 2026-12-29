import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Args } from "../../src/api/verbs.ts";
import { closeDismissedPromptExplanations, explain, openExplanations, sweepExplanations, taskExplanations, type ExplanationRow, type NewExplanation } from "../../src/attention/explanations.ts";
import { resolveRunItems } from "../../src/attention/items.ts";
import { parseConfig } from "../../src/config/config.ts";
import { DEFAULT_TIMING } from "../../src/config/workers.ts";
import { workflowFor } from "../../src/config/workflows.ts";
import { migrate, openDb, tx, type Db } from "../../src/db/db.ts";
import { contractRevision } from "../../src/contracts/revision.ts";
import { appendEvent } from "../../src/db/events.ts";
import type { HarnessCheck } from "../../src/lifecycle/harness-gate.ts";
import { GIT_DEADLINE_CAUSE, gitDeferrals } from "../../src/lifecycle/launch-retry.ts";
import { LEADER_RUN_VERBS } from "../../src/lifecycle/leader-verbs.ts";
import { openBlockedPrompt } from "../../src/lifecycle/prompt-wedge.ts";
import { cancelRun, getRun } from "../../src/lifecycle/runs.ts";
import type { SteerBus } from "../../src/lifecycle/steers.ts";
import { Reconciler } from "../../src/reconcile/reconciler.ts";
import type { TerminalRuntime } from "../../src/runtime/terminal.ts";
import { GO_CACHE_TRIM_EVERY_MS, type GoCacheTrimResult } from "../../src/sched/go-cache.ts";
import type { HostVerdict } from "../../src/sched/host.ts";
import { grantLeases, releaseLeases } from "../../src/sched/pools.ts";
import { hostState, Scheduler } from "../../src/sched/scheduler.ts";
import { noteUsageLimit, resumeCommand } from "../../src/sched/usage.ts";

/**
 * Wait explanations (docs/notes/2026-10-12-next-steps-md-wz.md): each decision
 * kind is driven through the code that decides it, then the database file is
 * closed and opened again and `flowryn show` explains the decision from the
 * table alone ("replayed offline").
 */

const HOME = "/tmp/fw-explain";
const PROC_START = new Date(2026, 9, 12, 10, 0, 0).getTime();
const PS_LINE = "999999 Mon Oct 12 10:00:00 2026 claude\n";
const CONFIG = `[tools]\nclaude = "/bin/true"\n[capacity]\ngpu = 1\n[workflows.twopass]\nstages = [ { id = "build" }, { id = "check", pools = ["gpu"] }, { id = "ship", gate = "merge" } ]\n[workflows.gpuship]\nstages = [ { id = "build" }, { id = "ship", gate = "merge", pools = ["gpu"] } ]
[workflows.qapass]\nstages = [ { id = "build" }, { id = "qa", pools = ["docker_env"] }, { id = "ship", gate = "merge" } ]`;

let dir: string;
let db: Db;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "fw-explain-"));
  db = openDb(join(dir, "flowryn.db"));
  migrate(db);
  tx(db, () => {
    db.query("INSERT INTO projects (id, repo_url, path, default_branch, delivery_mode) VALUES ('web', '', ?1, 'main', 'local-only')").run(dir);
    for (const [task, run] of [["t1", "r1"], ["t2", "r2"], ["t3", "r3"]] as const) {
      db.query("INSERT INTO task_policy (task_id, project_id, kind, delivery_mode, yolo, workflow, created_at) VALUES (?1, 'web', 'ship', 'local-only', 0, 'fix', 0)").run(task);
      db.query(
        `INSERT INTO runs (id, task_id, harness, harness_version, state, liveness, workflow, stage, pane_id, agent_session, worktree_path, branch, base_sha,
           proc_pid, proc_start, proc_exe, token_hash, started_at, updated_at)
         VALUES (?1, ?2, 'claude', '1', 'running', 'busy', 'fix', 'build', ?3, 'sess', ?4, 'b', 'abc', 999999, ?5, 'claude', 'h', ?5, ?5)`,
      ).run(run, task, `w:${run.slice(1)}`, dir, PROC_START);
    }
  });
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

/** The offline replay: nothing kept in memory, the database file opened again. */
function reopen(): void {
  db.close();
  db = openDb(join(dir, "flowryn.db"));
}

function show(target: string, flags: { why?: boolean; timeline?: boolean; full?: boolean } = {}, now = Date.now()): Record<string, unknown> {
  const spec = LEADER_RUN_VERBS.find((v) => v.name === "show")!;
  const args: Args = { target, ...flags };
  const ctx = { db, config: parseConfig("", HOME), now, caller: { role: "human" as const, runId: null, taskId: null } };
  return (spec.read!(ctx, args) as { data: Record<string, unknown> }).data;
}

const dismiss = (itemId: string) => db.query("UPDATE items SET state = 'dismissed', resolved_by = 'dismissed by leader', resolved_at = 0 WHERE id = ?1").run(itemId);
const sweep = (now: number) => tx(db, () => sweepExplanations(db, now));

const rows = (runId: string) => db.query("SELECT * FROM explanations WHERE run_id = ?1 ORDER BY id").all(runId) as ExplanationRow[];

function reconciler(opts: { now: () => number; launches?: string[]; harnessGate?: (h: "claude" | "pi") => Promise<HarnessCheck>; foreground?: number; agentStatus?: () => string | null }) {
  const runtime = {
    processes: (paneId: string) => Promise.resolve({ paneId, shellPid: 1, foregroundGroup: opts.foreground ?? 1, processes: [] }),
    snapshotPanes: () => Promise.resolve([]),
    agentStatus: () => Promise.resolve(opts.agentStatus?.() ?? null),
  } as unknown as TerminalRuntime;
  return new Reconciler({
    db,
    runtime: () => runtime,
    hostsInUse: () => (runtime ? [runtime] : []),
    launch: (runId, mode) => opts.launches?.push(`${runId}:${mode}`),
    isLaunching: () => false,
    bus: { notify() {} } as unknown as SteerBus,
    timing: () => DEFAULT_TIMING,
    log: () => {},
    now: opts.now,
    ps: () => Promise.resolve(opts.foreground ? PS_LINE : ""),
    ...(opts.harnessGate ? { harnessGate: opts.harnessGate } : {}),
  });
}

function scheduler(opts: {
  now: () => number;
  host?: HostVerdict | ((previous: HostVerdict | null) => HostVerdict);
  launches?: string[];
  quotaPercent?: number;
  harnessVersion?: () => Promise<string | null>;
  trimGoCache?: (signal: AbortSignal) => Promise<GoCacheTrimResult>;
  extraConfig?: string;
}) {
  const config = parseConfig(CONFIG + (opts.extraConfig ?? ""), HOME);
  return new Scheduler({
    db,
    config: () => config,
    now: opts.now,
    log: () => {},
    launch: (runId, mode) => {
      opts.launches?.push(`${runId}:${mode}`);
      db.query("UPDATE runs SET pending_launch = NULL WHERE id = ?1").run(runId);
    },
    isLaunching: () => false,
    exitWorker: async () => ({ ok: true }),
    closeWorkspace: async () => {},
    notify: () => {},
    startDeps: { db, config: () => config, runtime: () => null, harnessVersion: opts.harnessVersion ?? (async () => "1"), git: async () => null, now: opts.now },
    kickJournal: () => {},
    host: async (_cfg, previous) => (typeof opts.host === "function" ? opts.host(previous) : (opts.host ?? ({ ok: true, reason: "test" } as HostVerdict))),
    quota: async () => ({ state: "known", percent: opts.quotaPercent ?? 80, window: "five_hour", resets_at: null }),
    ...(opts.trimGoCache ? { trimGoCache: opts.trimGoCache } : {}),
  });
}

/** r2 waits to start the check stage, which needs the one gpu slot; `holder` holds it. */
function waitForGpu(holder: string | null, at: number, runId = "r2"): void {
  waitForStage(runId, "twopass", "check", at);
  if (holder) tx(db, () => grantLeases(db, holder, holder.replace("r", "t"), "check", ["gpu"], { gpu: 1 }, at));
}

/** `runId` waits to start `stage` of `workflow`. */
function waitForStage(runId: string, workflow: string, stage: string, at: number): void {
  const def = JSON.stringify(workflowFor(parseConfig(CONFIG, HOME), workflow, "ship"));
  tx(db, () => {
    db.query("UPDATE runs SET workflow = ?4, workflow_def = ?2, stage = ?5, stage_state = 'waiting', waiting_since = ?1 WHERE id = ?3").run(at, def, runId, workflow, stage);
  });
}

/** One capacity explanation for r1, with what a test changes. */
const base = (over: Partial<NewExplanation> = {}): NewExplanation => ({
  run: { id: "r1", task_id: "t1", stage: "build" },
  kind: "capacity",
  rule: "capacity.pools_full",
  reason: "no free slot in gpu",
  facts: [{ name: "pool gpu", value: "1/1 held by t3", at: 100 }],
  unblock: [{ by: "flowryn", action: "grants when a slot frees" }],
  source: "daemon",
  now: 100,
  ...over,
});

describe("recording an explanation (dedupe)", () => {
  test("an unchanged observation read again writes nothing, even observed later; a changed fact supersedes the open row", () => {
    expect(tx(db, () => explain(db, base()))).toBe(1);
    expect(tx(db, () => explain(db, base({ now: 200, facts: [{ name: "pool gpu", value: "1/1 held by t3", at: 200 }] })))).toBeNull();
    expect(rows("r1")).toHaveLength(1);
    const second = tx(db, () => explain(db, base({ now: 300, facts: [{ name: "pool gpu", value: "1/1 held by t2", at: 300 }] })));
    expect(second).toBe(2);
    expect(rows("r1").map((r) => [r.id, r.closed_by, r.closed_at])).toEqual([
      [1, "superseded by x2", 300],
      [2, null, null],
    ]);
    // One event per row written, none for the unchanged read.
    expect(db.query("SELECT COUNT(*) AS n FROM events WHERE kind = 'run.explained' AND run_id = 'r1'").get()).toEqual({ n: 2 });
  });

  test("kinds are independent: a dialog row does not supersede a capacity row; a settled decision is recorded closed", () => {
    tx(db, () => explain(db, base()));
    tx(db, () => explain(db, base({ kind: "dialog", rule: "dialog.confirmed", reason: "a dialog" })));
    tx(db, () => explain(db, base({ kind: "resume", rule: "resume.auto", reason: "resumed", unblock: [], settled: "resumed" })));
    expect(openExplanations(db, "r1").map((r) => r.rule)).toEqual(["dialog.confirmed", "capacity.pools_full"]);
    expect(rows("r1").find((r) => r.rule === "resume.auto")).toMatchObject({ closed_by: "resumed" });
  });
});

describe("dialog: a blocked-dialog hold", () => {
  test("a confirmed dialog is explained offline with its prompt, pane and who can answer it; hook activity closes it with the item", () => {
    const t = Date.now();
    tx(db, () => openBlockedPrompt(db, getRun(db, "r1")!, { suspected: false, screen: "Bash command\n  rm -rf build\nDo you want to proceed?\n 1. Yes\n 2. No", harness: "claude", lastHook: t - 5_000 }, t));
    reopen();
    const view = show("t1", {}, t + 60_000);
    // Claude denies the dialog itself in 120 s and Flowryn steers: the next step is Flowryn's, and the leader has none.
    expect(view.waiting).toMatch(/^a confirmation dialog is up in pane w:1 \(since \d\d:\d\d\); next: Claude denies the dialog by itself .* Leave it: do not steer, stop or answer it\. \(flowryn\)$/);
    const [why] = show("t1", { why: true }, t + 60_000).waiting as Record<string, unknown>[];
    expect(why).toMatchObject({ id: "x1", kind: "dialog", rule: "dialog.confirmed", stage: "build", operation: "-" });
    expect(why!.facts).toEqual([expect.stringMatching(/^prompt: Bash command rm -rf build Do you want to proceed\? \(observed \d\d:\d\d:\d\d, 60s ago\)$/), expect.stringMatching(/^last hook: .* \(observed .*65s ago\)$/)]);
    expect((why!.unblock as string[]).map((u) => u.split(":")[0])).toEqual(["flowryn", "captain"]);
    expect((why!.unblock as string[])[1]).toBe("captain: only you can answer the dialog in pane w:1 (Flowryn never answers it), if you want the command to run");
    expect(db.query("SELECT line FROM items WHERE kind = 'blocked_prompt'").get()).toEqual({ line: expect.stringContaining("Claude denies it within about 2 min and Flowryn steers the worker, so leave it") });

    tx(db, () => resolveRunItems(db, "r1", ["blocked_prompt"], "hook post-tool", t + 61_000));
    expect(show("t1").waiting).toBeUndefined();
    expect(show("t1", { timeline: true }).timeline).toEqual([expect.stringMatching(/^x1 \d\d:\d\d dialog\.confirmed \[build\]: a confirmation dialog is up in pane w:1 → hook post-tool \d\d:\d\d$/)]);
  });

  test("a suspected Claude dialog also leaves the next step to Flowryn; a Pi stall still asks the captain first", () => {
    const t = Date.now();
    tx(db, () => openBlockedPrompt(db, getRun(db, "r1")!, { suspected: true, screen: null, harness: "claude", lastHook: t - 5_000 }, t));
    tx(db, () => openBlockedPrompt(db, getRun(db, "r2")!, { suspected: true, screen: null, harness: "pi", lastHook: t - 5_000 }, t));
    reopen();
    const actors = (task: string) => ((show(task, { why: true }, t + 1_000).waiting as Record<string, unknown>[])[0]!.unblock as string[]).map((u) => u.split(":")[0]);
    expect(actors("t1")).toEqual(["flowryn", "captain"]);
    expect(actors("t2")).toEqual(["captain", "flowryn"]);
    const lines = db.query("SELECT run_id, line FROM items WHERE kind = 'blocked_prompt' ORDER BY run_id").all() as { run_id: string; line: string }[];
    expect(lines[0]!.line).toEndWith("look at pane w:1; Claude denies it within about 2 min and Flowryn steers the worker, so leave it");
    expect(lines[1]!.line).not.toContain("Claude denies");
  });

  test("the trust wedge seen on every reconciler pass is one explanation; the worker-start hook closes it", async () => {
    let clock = Date.now();
    db.query("UPDATE runs SET launched_at = ?1, liveness = 'starting' WHERE id = 'r1'").run(clock);
    clock += DEFAULT_TIMING.trust_wedge_ms + 1_000;
    const rec = reconciler({ now: () => clock, foreground: 999999 });
    for (let pass = 0; pass < 3; pass++) {
      await rec.reconcileRun(getRun(db, "r1")!, "steady");
      clock += 10_000;
    }
    rec.stop();
    expect(rows("r1").map((r) => [r.rule, r.closed_at])).toEqual([["dialog.trust", null]]);
    reopen();
    const [why] = show("r1", { why: true }).waiting as Record<string, unknown>[];
    expect(why).toMatchObject({ rule: "dialog.trust", reason: "the worker has not started 30s after its launch; a dialog may hold pane w:1, or its hooks may not reach Flowryn" });
    expect(why!.unblock).toEqual(["captain: accept or answer the dialog in pane w:1", "flowryn: clears it when any hook of the worker arrives"]);
    tx(db, () => resolveRunItems(db, "r1", ["trust_dialog"], "run.worker_started", clock));
    expect(rows("r1")[0]).toMatchObject({ closed_by: "run.worker_started" });
  });
  test("a dismissed trust item does not close the row; the next item for the same wait takes over its link and closes it", async () => {
    let clock = Date.now();
    db.query("UPDATE runs SET launched_at = ?1, liveness = 'starting' WHERE id = 'r1'").run(clock);
    clock += DEFAULT_TIMING.trust_wedge_ms + 1_000;
    const rec = reconciler({ now: () => clock, foreground: 999999 });
    await rec.reconcileRun(getRun(db, "r1")!, "steady");
    const first = rows("r1")[0]!.item_id!;
    dismiss(first);
    expect(sweep(clock)).toBe(0);
    clock += 10_000;
    await rec.reconcileRun(getRun(db, "r1")!, "steady");
    rec.stop();
    const [row] = rows("r1");
    expect(rows("r1")).toHaveLength(1);
    expect(row!.item_id).not.toBe(first);
    expect(row!.closed_at).toBeNull();
    // The relink is a mutation, so it has its event.
    const relinked = db.query("SELECT payload FROM events WHERE run_id = 'r1' AND kind = 'run.explanation_relinked'").all() as { payload: string }[];
    expect(relinked.map((e) => JSON.parse(e.payload))).toEqual([{ explanation: row!.id, from: first, item: row!.item_id }]);
    tx(db, () => resolveRunItems(db, "r1", ["trust_dialog"], "run.worker_started", clock));
    expect(rows("r1")[0]).toMatchObject({ closed_by: "run.worker_started" });
  });

  test("a dismissed prompt item keeps its row while the dialog is up, though liveness leaves blocked_dialog; Herdr reading it gone closes it", async () => {
    let clock = Date.now();
    let herdr: string | null = "blocked";
    db.query("UPDATE runs SET worker_started_at = started_at, last_hook_at = ?1, busy_until = ?2 WHERE id = 'r1'").run(clock, clock + 3_600_000);
    tx(db, () => openBlockedPrompt(db, getRun(db, "r1")!, { suspected: false, screen: "Do you want to proceed?", harness: "claude", lastHook: clock }, clock));
    dismiss(rows("r1")[0]!.item_id!);
    const rec = reconciler({ now: () => clock, foreground: 999999, agentStatus: () => herdr });
    clock += 1_000;
    await rec.reconcileRun(getRun(db, "r1")!, "steady");
    expect(getRun(db, "r1")!.liveness).toBe("busy");
    expect(sweep(clock)).toBe(0);
    expect(show("t1").waiting).toMatch(/^a confirmation dialog is up in pane w:1/);
    herdr = "working";
    clock += 1_000;
    await rec.reconcileRun(getRun(db, "r1")!, "steady");
    rec.stop();
    expect(rows("r1")[0]).toMatchObject({ closed_by: "item dismissed; dialog gone", closed_at: clock });
    expect(show("t1").waiting).toBeUndefined();
  });

  test("a dismissed prompt item's row closes on the worker's next hook", () => {
    const t = Date.now();
    tx(db, () => openBlockedPrompt(db, getRun(db, "r1")!, { suspected: false, screen: "Do you want to proceed?", harness: "claude", lastHook: t }, t));
    dismiss(rows("r1")[0]!.item_id!);
    db.query("UPDATE runs SET liveness = 'busy' WHERE id = 'r1'").run();
    expect(sweep(t + 1_000)).toBe(0);
    tx(db, () => closeDismissedPromptExplanations(db, "r1", "hook post-tool", "hook", t + 2_000));
    expect(rows("r1")[0]).toMatchObject({ closed_by: "item dismissed; hook post-tool", closed_at: t + 2_000 });
  });

  test("a dismissed prompt item's row closes on the sweep once its worker died or a new one is starting", async () => {
    const t = Date.now();
    tx(db, () => openBlockedPrompt(db, getRun(db, "r1")!, { suspected: false, screen: "Do you want to proceed?", harness: "claude", lastHook: t }, t));
    dismiss(rows("r1")[0]!.item_id!);
    expect(sweep(t + 1_000)).toBe(0);
    // The worker dies and resumes once: the death path resolves only open blocked_prompt items, so the dismissed one is the sweep's.
    const rec = reconciler({ now: () => t + 2_000 });
    await rec.reconcileRun(getRun(db, "r1")!, "steady");
    rec.stop();
    expect(getRun(db, "r1")!.liveness).toBe("starting");
    expect(sweep(t + 3_000)).toBe(1);
    expect(rows("r1").find((r) => r.kind === "dialog")).toMatchObject({ closed_by: "item dismissed; no longer waiting", closed_at: t + 3_000 });
  });
});

describe("capacity: a scheduler wait", () => {
  test("a full pool over several passes is one explanation; a new holder is a second; the grant closes it, and the record replays offline", async () => {
    let clock = 1_000_000;
    const now = () => clock;
    waitForGpu("r3", clock);
    const s = scheduler({ now });
    for (let pass = 0; pass < 3; pass++) {
      await s.passNow();
      clock += 5_000;
    }
    expect(rows("r2").map((r) => [r.rule, r.reason, r.closed_at])).toEqual([["capacity.pools_full", "no free slot in gpu", null]]);
    s.stop();
    reopen();
    const [why] = show("t2", { why: true }, clock).waiting as Record<string, unknown>[];
    expect(why).toMatchObject({ kind: "capacity", rule: "capacity.pools_full", stage: "check" });
    expect(why!.facts).toEqual([expect.stringMatching(/^pool gpu: 1\/1 held by t3 \(observed \d\d:\d\d:\d\d, 15s ago\)$/)]);
    expect(why!.unblock).toEqual(["flowryn: grants when a slot in gpu frees (a holder's stage, run or job ends)", "captain: raise [capacity] gpu in config.toml"]);

    // The slot changes hands: a changed input, so one more row.
    tx(db, () => {
      releaseLeases(db, "r3", "t3", { keepWorker: true }, "test", clock);
      grantLeases(db, "r1", "t1", "check", ["gpu"], { gpu: 1 }, clock);
    });
    const s2 = scheduler({ now });
    await s2.passNow();
    expect(rows("r2").map((r) => [r.id, r.closed_by])).toEqual([
      [1, "superseded by x2"],
      [2, null],
    ]);
    expect(show("t2").waiting).toMatch(/^no free slot in gpu \(since \d\d:\d\d\); next: grants when a slot in gpu frees \(a holder's stage, run or job ends\) \(flowryn\)$/);

    tx(db, () => releaseLeases(db, "r1", "t1", { keepWorker: true }, "test", clock));
    clock += 5_000;
    await s2.passNow();
    s2.stop();
    expect(db.query("SELECT stage_state FROM runs WHERE id = 'r2'").get()).toEqual({ stage_state: "active" });
    expect(rows("r2").map((r) => r.closed_by)).toEqual(["superseded by x2", "granted"]);
    expect(show("t2").waiting).toBeUndefined();
    expect(show("t2", { timeline: true }).timeline).toEqual([expect.stringContaining("→ superseded by x2"), expect.stringContaining("→ granted")]);
    const full = show("t2", { timeline: true, full: true }).timeline as { facts: string[] }[];
    expect(full[0]!.facts[0]).toMatch(/^pool gpu: 1\/1 held by t3 /);
    expect(full[1]!.facts[0]).toMatch(/^pool gpu: 1\/1 held by t1 /);
  });

  test("the Claude usage pause: the captain's command is the way past it now; the host check: Flowryn grants once it passes", async () => {
    let clock = 2_000_000;
    waitForGpu(null, clock);
    tx(db, () => noteUsageLimit(db, "claude", "worker t1", "rate_limit", clock, { usage_backoff_ms: 60_000, usage_backoff_max_ms: 120_000 }));
    const s = scheduler({ now: () => clock });
    await s.passNow();
    s.stop();
    reopen();
    const [usage] = show("t2", { why: true }, clock).waiting as Record<string, unknown>[];
    expect(usage).toMatchObject({ rule: "capacity.usage_limit" });
    expect(usage!.reason).toMatch(/^the usage limit on account claude pauses its starts until \d\d:\d\d$/);
    expect(usage!.unblock).toEqual([expect.stringMatching(/^flowryn: lets one run on claude probe it after \d\d:\d\d$/), `captain: ${resumeCommand("claude")}`]);

    db.query("UPDATE runs SET harness = 'pi' WHERE id = 'r2'").run();
    clock += 1_000;
    const blocked = scheduler({ now: () => clock, host: { ok: false, reason: "free memory 1 GB under 8 GB" } as HostVerdict });
    await blocked.passNow();
    blocked.stop();
    const open = openExplanations(db, "r2");
    expect(open.map((r) => [r.rule, r.reason])).toEqual([["capacity.host_check", "the host check fails: free memory 1 GB under 8 GB"]]);
    expect(JSON.parse(open[0]!.unblock)).toEqual([{ by: "flowryn", action: "grants once the host check passes (2 GB free, system-wide memory free over 20%; heavy starts: load per core under 1.25, Docker VM CPU under 30%, swap-out under 5 MB/s, Mac disk over 15 GB free)" }]);
  });

  test("swap-out and load hold a heavy stage start but not a direct ship stage; a light grant's wait names only the holds it waits on", async () => {
    const clock = 5_000_000;
    const def = JSON.stringify(workflowFor(parseConfig(CONFIG, HOME), "gpuship", "ship"));
    db.query("UPDATE runs SET workflow = 'gpuship', workflow_def = ?2, stage = 'ship', stage_state = 'waiting', waiting_since = ?1 WHERE id IN ('r1', 'r3')").run(clock, def);
    db.query("UPDATE task_policy SET delivery_mode = 'no-mistakes' WHERE task_id = 't3'").run();
    waitForGpu(null, clock);
    const swapping: HostVerdict = { ok: false, sample: null, reason: "swapping out 153.6 MB/s, over 5 MB/s", holds: ["swap_out"] };
    const s = scheduler({ now: () => clock, host: swapping });
    await s.passNow();
    s.stop();
    const stageState = (runId: string) => (db.query("SELECT stage_state FROM runs WHERE id = ?1").get(runId) as { stage_state: string }).stage_state;
    expect([stageState("r1"), stageState("r2"), stageState("r3")]).toEqual(["active", "waiting", "waiting"]);
    for (const heavy of ["r2", "r3"]) expect(openExplanations(db, heavy).map((r) => [r.rule, r.reason])).toEqual([["capacity.host_check", "the host check fails: swapping out 153.6 MB/s, over 5 MB/s"]]);

    tx(db, () => releaseLeases(db, "r1", "t1", { keepWorker: true }, "test", clock));
    db.query("UPDATE runs SET stage_state = 'waiting' WHERE id = 'r1'").run();
    const problems = { memory: "3.1 GB available, under 8 GB", load: "load 2.57 per core, over 1.25", swap_out: "swapping out 153.6 MB/s, over 5 MB/s" };
    const short: HostVerdict = { ok: false, sample: null, reason: `${problems.memory}; ${problems.load}; ${problems.swap_out}`, holds: ["memory", "load", "swap_out"], problems };
    const s2 = scheduler({ now: () => clock + 60_000, host: short });
    await s2.passNow();
    s2.stop();
    expect(stageState("r1")).toBe("waiting");
    expect(openExplanations(db, "r1").map((r) => r.reason)).toEqual(["the host check fails: 3.1 GB available, under 8 GB"]);

    const loaded: HostVerdict = { ok: false, sample: null, reason: `${problems.load}; ${problems.swap_out}`, holds: ["load", "swap_out"], problems };
    const s3 = scheduler({ now: () => clock + 120_000, host: loaded });
    await s3.passNow();
    s3.stop();
    expect(stageState("r1")).toBe("active");
  });

  test("a nearly full Docker VM disk holds a docker_env stage, names what frees it, and lets other work start", async () => {
    let clock = 3_000_000;
    waitForStage("r2", "qapass", "qa", clock);
    waitForGpu(null, clock, "r3");
    const hold = "Docker VM disk 3.2 GB free, under 5 GB; run `docker builder prune` and remove leftover flowryn-* volumes";
    const full = scheduler({ now: () => clock, host: { ok: true, sample: null, reason: "ok", holds: [], docker_hold: hold } });
    await full.passNow();
    full.stop();
    const stages = () => db.query("SELECT id, stage_state FROM runs WHERE id IN ('r2', 'r3') ORDER BY id").all();
    expect(stages()).toEqual([
      { id: "r2", stage_state: "waiting" },
      { id: "r3", stage_state: "active" },
    ]);
    const [why] = show("t2", { why: true }, clock).waiting as Record<string, unknown>[];
    expect(why).toMatchObject({ rule: "capacity.docker_disk", reason: `Docker work waits: ${hold}` });
    expect(why!.unblock).toEqual(["flowryn: grants once the Docker VM's disk has over 6 GB free", expect.stringMatching(/^captain: docker builder prune; docker volume ls --filter name=flowryn- /)]);
    expect(hostState(db)).toMatchObject({ ok: true, docker_hold: hold });
    expect(db.query("SELECT COUNT(*) AS n FROM events WHERE kind = 'sched.docker_disk_held'").get()).toEqual({ n: 1 });

    clock += 60_000;
    const freed = scheduler({ now: () => clock, host: { ok: true, sample: null, reason: "ok", holds: [] } });
    await freed.passNow();
    freed.stop();
    expect(stages()).toEqual([
      { id: "r2", stage_state: "active" },
      { id: "r3", stage_state: "active" },
    ]);
    expect(hostState(db)?.docker_hold).toBeNull();
    expect(db.query("SELECT COUNT(*) AS n FROM events WHERE kind = 'sched.docker_disk_ok'").get()).toEqual({ n: 1 });
  });

  test("the scheduler keeps its last host sample for flowryn capacity, without sampling again", async () => {
    let clock = 4_500_000;
    let checks = 0;
    const sample = { free_mem_gb: 20, load_per_core: 0.3, source: "probe" as const, mem_free_pct: 43, swap: { out_bytes: null, at: clock, out_mb_s: 0, used_gb: 15, over_windows: 0 }, vm_cpu: null, vm_disk: null, disk: null, notes: [] };
    const s = scheduler({ now: () => clock, host: () => (checks++, { ok: true, sample, reason: "ok", holds: [] }) });
    expect(s.lastHostSample()).toBeNull();
    await s.hostCheck();
    clock += 60_000;
    expect(s.lastHostSample()).toEqual({ at: 4_500_000, sample });
    expect(checks).toBe(1);
    s.stop();
  });

  test("the host check is recorded when what holds it changes, so flowryn capacity names memory or VM pressure; each check gets the last verdict", async () => {
    let clock = 4_000_000;
    const held = (reason: string, holds: HostVerdict["holds"]): HostVerdict => ({ ok: false, sample: null, reason, holds });
    const sequence = [
      held("load 2.00 per core, over 1.5", ["load"]),
      held("system-wide memory free 15%, under 20%", ["mem_free"]),
      held("system-wide memory free 22%, not yet over 25%", ["mem_free"]),
      held("Docker VM CPU pressure 35.0% (some avg60), over 30%", ["vm_cpu"]),
    ];
    const seen: (HostVerdict | null)[] = [];
    const s = scheduler({ now: () => clock, host: (previous) => (seen.push(previous), sequence[seen.length - 1]!) });
    const recorded: string[] = [];
    const firstBlocked = clock;
    for (let i = 0; i < sequence.length; i++) {
      await s.hostCheck();
      recorded.push(hostState(db)!.reason);
      expect(hostState(db)!.since).toBe(firstBlocked);
      clock += 60_000;
    }
    s.stop();
    expect(seen).toEqual([null, ...sequence.slice(0, -1)]);
    expect(recorded).toEqual(["load 2.00 per core, over 1.5", "system-wide memory free 15%, under 20%", "system-wide memory free 15%, under 20%", "Docker VM CPU pressure 35.0% (some avg60), over 30%"]);
    expect(hostState(db)!.holds).toEqual(["vm_cpu"]);
  });

  test("a low Mac disk opens one leader item when its hold starts, none while it lasts, and resolves it when it ends", async () => {
    let clock = 4_200_000;
    const sequence: HostVerdict[] = [
      diskHeld("12.0", "under 15 GB"),
      diskHeld("17.0", "not yet over 20 GB"),
      diskHeld("16.0", "not yet over 20 GB", ["load"]),
      { ok: true, sample: null, reason: "ok", holds: [] },
    ];
    let pass = 0;
    const s = scheduler({ now: () => clock, host: () => sequence[pass++]! });
    for (let i = 0; i < sequence.length - 1; i++) {
      await s.hostCheck();
      clock += 60_000;
    }
    expect(diskItems()).toEqual([{ line: `${diskProblem("12.0", "under 15 GB")}: heavy starts wait until it is over 20 GB free; flowryn capacity`, state: "open", resolved_by: null }]);
    await s.hostCheck();
    s.stop();
    expect(diskItems()).toMatchObject([{ state: "resolved", resolved_by: "the Mac disk has room again" }]);
  });

  test("a disk hold starts one Go build cache trim: none while it runs or within the hour (a restart too), one after; the event and the disk item say what it freed", async () => {
    const start = 4_300_000;
    let clock = start;
    const stub = stubTrim();
    const first = scheduler({ now: () => clock, host: diskHeld("12.0", "under 15 GB"), trimGoCache: stub.run });
    await first.hostCheck();
    clock += 10_000;
    await first.hostCheck();
    expect(stub.runs).toHaveLength(1);
    stub.runs[0]!(trimmed(312.4 * GB));
    await settle();
    expect(goCacheTrims()).toMatchObject([{ at: start, bytes_freed: 312.4 * GB, files: 3 }]);
    expect(diskItemText()).toEndWith(" · Go build cache trim: freed 312.4 GB (3 files unused for a day)");
    clock = start + GO_CACHE_TRIM_EVERY_MS - 1;
    await first.hostCheck();
    await first.stop();
    const restarted = scheduler({ now: () => clock, host: diskHeld("12.0", "under 15 GB"), trimGoCache: stub.run });
    await restarted.hostCheck();
    expect(stub.runs).toHaveLength(1);
    // Past the hour, and past the 5 s the scheduler reuses a host verdict.
    clock = start + GO_CACHE_TRIM_EVERY_MS + 10_000;
    await restarted.hostCheck();
    expect(stub.runs).toHaveLength(2);
    stub.runs[1]!({ ...trimmed(0), skipped: "no go on PATH" });
    await restarted.stop();
    expect(goCacheTrims()).toHaveLength(2);
    expect(diskItemText()).toEndWith(" · Go build cache trim: skipped: no go on PATH");
    expect(diskItemText().split(" · Go build cache trim: ")).toHaveLength(2);
  });

  test("no Go build cache trim without a disk hold, or with [capacity.host] trim_go_cache = false", async () => {
    let clock = 4_400_000;
    const stub = stubTrim();
    const ok = scheduler({ now: () => clock, host: { ok: true, sample: null, reason: "ok", holds: [] }, trimGoCache: stub.run });
    await ok.hostCheck();
    await ok.stop();
    const off = scheduler({ now: () => clock, host: diskHeld("12.0", "under 15 GB"), trimGoCache: stub.run, extraConfig: "\n[capacity.host]\ntrim_go_cache = false\n" });
    clock += 10_000;
    await off.hostCheck();
    await off.stop();
    expect(stub.runs).toHaveLength(0);
    expect(goCacheTrims()).toHaveLength(0);
  });

  test("a waiting run whose worker dies with no launch pending is no scheduler candidate, so its capacity row is swept", async () => {
    const clock = 3_500_000;
    waitForGpu("r3", clock);
    const s = scheduler({ now: () => clock });
    await s.passNow();
    s.stop();
    expect(openExplanations(db, "r2")).toHaveLength(1);
    db.query("UPDATE runs SET liveness = 'dead', pending_launch = NULL WHERE id = 'r2'").run();
    expect(sweep(clock + 1_000)).toBe(1);
    expect(rows("r2")[0]).toMatchObject({ rule: "capacity.pools_full", closed_by: "no longer waiting" });
  });

  test("a run that stops waiting without a grant is swept on the next pass; a cancel closes its rows at once", async () => {
    let clock = 3_000_000;
    waitForGpu("r3", clock);
    waitForGpu(null, clock, "r1");
    const s = scheduler({ now: () => clock });
    await s.passNow();
    expect(openExplanations(db, "r1")).toHaveLength(1);
    expect(openExplanations(db, "r2")).toHaveLength(1);
    tx(db, () => cancelRun(db, getRun(db, "r1")!, "not needed", "cli", clock));
    expect(rows("r1")[0]).toMatchObject({ closed_by: "run.cancelled" });
    db.query("UPDATE runs SET stage_state = 'active' WHERE id = 'r2'").run();
    clock += 5_000;
    await s.passNow();
    s.stop();
    expect(rows("r2")[0]).toMatchObject({ closed_by: "no longer waiting" });
    expect(db.query("SELECT COUNT(*) AS n FROM events WHERE kind = 'run.explanations_closed'").get()).toEqual({ n: 1 });
  });
});

/** r2: a new Claude run waiting for its first launch. */
/** A Mac disk hold's problem as judgeHost words it, for `free` GB on /Users/me. */
function diskProblem(free: string, tail: string): string {
  return `Mac disk ${free} GB free (/Users/me), ${tail}; usually the Go build cache (auto-trimmed) or the Docker VM image (~/.colima)`;
}

/** A verdict held on the Mac disk, and on load too when `extra` names it. */
function diskHeld(free: string, tail: string, extra: HostVerdict["holds"] = []): HostVerdict {
  const problems = { disk: diskProblem(free, tail), ...(extra.length > 0 ? { load: "load 2.00 per core, over 1.5" } : {}) };
  return { ok: false, sample: null, reason: Object.values(problems).join("; "), holds: ["disk", ...extra], problems };
}

const GB = 1024 ** 3;

/** A trim that freed `bytes` from 3 files. */
function trimmed(bytes: number): GoCacheTrimResult {
  return { dir: "/Users/me/Library/Caches/go-build", bytes_freed: bytes, files: 3, errors: 0, cut_off: false, skipped: null, failure: null, note: null };
}

/** A stand-in trim: each run waits until the test finishes it with a result. */
function stubTrim(): { runs: ((result: GoCacheTrimResult) => void)[]; run: (signal: AbortSignal) => Promise<GoCacheTrimResult> } {
  const runs: ((result: GoCacheTrimResult) => void)[] = [];
  return { runs, run: () => new Promise<GoCacheTrimResult>((resolve) => runs.push(resolve)) };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

function goCacheTrims(): Record<string, unknown>[] {
  return (db.query("SELECT payload FROM events WHERE kind = 'sched.go_cache_trimmed' ORDER BY seq").all() as { payload: string }[]).map((row) => JSON.parse(row.payload) as Record<string, unknown>);
}

/** The open disk item's whole text. */
function diskItemText(): string {
  const row = db.query("SELECT line, full_line FROM items WHERE kind = 'host_disk_low'").get() as { line: string; full_line: string | null };
  return row.full_line ?? row.line;
}

function diskItems(): { line: string; state: string; resolved_by: string | null }[] {
  return db.query("SELECT line, state, resolved_by FROM items WHERE kind = 'host_disk_low'").all() as { line: string; state: string; resolved_by: string | null }[];
}

/** r2: a new Claude run waiting for its first launch. */
function freshLaunch(at: number): void {
  db.query("UPDATE runs SET state = 'launching', pending_launch = 'fresh', waiting_since = ?1, proc_pid = NULL, proc_start = NULL, proc_exe = NULL WHERE id = 'r2'").run(at);
}

describe("capacity: a pool held by a job", () => {
  test("a verify job's lease is named among the holders, as liveCounts counts it", async () => {
    const clock = 8_000_000;
    waitForGpu(null, clock);
    db.query("INSERT INTO job_leases (pool, kind, job_id, granted_at) VALUES ('gpu', 'verify', 'v3', ?1)").run(clock);
    const s = scheduler({ now: () => clock });
    await s.passNow();
    s.stop();
    const [row] = openExplanations(db, "r2");
    expect((JSON.parse(row!.facts) as { value: string }[]).map((f) => f.value)).toEqual(["1/1 held by verify v3"]);
  });
});

describe("capacity: the quota floor and the harness gate, across passes", () => {
  test("a new Claude run under the quota floor is one explanation over several passes, naming the reading and the captain's override", async () => {
    let clock = 5_000_000;
    freshLaunch(clock);
    const s = scheduler({ now: () => clock, quotaPercent: 2 });
    for (let pass = 0; pass < 3; pass++) {
      await s.passNow();
      clock += 5_000;
    }
    s.stop();
    expect(rows("r2").map((r) => [r.rule, r.reason, r.closed_at])).toEqual([["capacity.quota_floor", "the quota of account claude is 2%, under the 5% floor", null]]);
    reopen();
    const [why] = show("t2", { why: true }, clock).waiting as Record<string, unknown>[];
    expect(why!.facts).toEqual([expect.stringMatching(/^account: claude \(observed /), expect.stringMatching(/^quota remaining: 2% \(five_hour\) \(observed /), expect.stringMatching(/^floor: 5% \(observed /)]);
    expect(why!.unblock).toEqual(["flowryn: starts it once a quota reading is at or over the floor", `captain: ${resumeCommand("claude")}`]);
  });

  test("an untested harness version holds a launch: one explanation over several passes, with the contract command", async () => {
    let clock = 6_000_000;
    freshLaunch(clock);
    const s = scheduler({ now: () => clock });
    for (let pass = 0; pass < 3; pass++) {
      await s.passNow();
      clock += 5_000;
    }
    s.stop();
    const open = openExplanations(db, "r2");
    expect(open.map((r) => [r.rule, r.reason])).toEqual([["capacity.harness_unverified", "claude 1 has no passing contract run"]]);
    expect(rows("r2")).toHaveLength(1);
    expect(JSON.parse(open[0]!.unblock)).toEqual([
      { by: "flowryn", action: "launches it once claude 1 passes its contract suite" },
      { by: "captain", action: "flowryn doctor --contracts --harness claude" },
    ]);
  });

  test("a harness check that throws a different message each pass is still one explanation; the raw message is kept as a fact", async () => {
    let clock = 7_000_000;
    let calls = 0;
    freshLaunch(clock);
    const s = scheduler({
      now: () => clock,
      harnessVersion: async () => {
        calls++;
        throw Object.assign(new Error(`spawn claude: pid ${4000 + calls} timed out after ${1000 + calls} ms`), { code: "ETIMEDOUT" });
      },
    });
    for (let pass = 0; pass < 3; pass++) {
      await s.passNow();
      clock += 5_000;
    }
    s.stop();
    expect(calls).toBe(3);
    const all = rows("r2");
    expect(all.map((r) => [r.rule, r.reason, r.closed_at])).toEqual([["capacity.harness_unverified", "the harness cannot launch: checking claude failed (ETIMEDOUT)", null]]);
    const facts = JSON.parse(all[0]!.facts) as { name: string; value: string }[];
    expect(facts.map((f) => [f.name, f.value])).toEqual([
      ["claude", "checking claude failed (ETIMEDOUT)"],
      ["check error", "spawn claude: pid 4001 timed out after 1001 ms"],
    ]);
  });
});

/** One git-deadline deferral of r2's launch at `at`, as the launcher records it. */
function deferredByGit(at: number, attempt: number): void {
  tx(db, () =>
    appendEvent(db, { source: "daemon", kind: "run.launch_deferred", runId: "r2", taskId: "t2", payload: { mode: "fresh", cause: GIT_DEADLINE_CAUSE, step: "worktree add", deadline_ms: 10_000, attempt, of: 3 }, ts: at }),
  );
}

describe("capacity: a launch whose git was cut off at its deadline", () => {
  test("the retry waits the pass, doubled for each cut-off in a row, explained with the step and deadline; then it is granted", async () => {
    let clock = 9_000_000;
    freshLaunch(clock);
    db.query("INSERT INTO harness_contracts (harness, version, revision, passed_at) VALUES ('claude', '1', ?1, 0)").run(contractRevision("claude"));
    deferredByGit(clock - 40_000, 1);
    deferredByGit(clock, 2);
    const launches: string[] = [];
    // The default pass is 30 s: a second deferral in a row waits 60 s.
    clock += 59_000;
    const s = scheduler({ now: () => clock, launches });
    await s.passNow();
    expect(launches).toEqual([]);
    const [open] = openExplanations(db, "r2");
    expect(open).toMatchObject({ rule: "capacity.launch_retry" });
    expect(open!.reason).toMatch(/^its launch's git worktree add did not finish within 10000 ms \(2 of 3\); it retries at \d\d:\d\d$/);
    clock += 1_000;
    await s.passNow();
    s.stop();
    expect(launches).toEqual(["r2:fresh"]);
    expect(rows("r2").map((r) => [r.rule, r.closed_by])).toEqual([["capacity.launch_retry", "granted"]]);
  });

  test("deferrals before the run's last launch got past its git no longer hold it", async () => {
    const clock = 9_500_000;
    freshLaunch(clock);
    db.query("INSERT INTO harness_contracts (harness, version, revision, passed_at) VALUES ('claude', '1', ?1, 0)").run(contractRevision("claude"));
    deferredByGit(clock - 1_000, 1);
    tx(db, () => appendEvent(db, { source: "daemon", kind: "run.launching", runId: "r2", taskId: "t2", payload: { mode: "fresh" }, ts: clock - 500 }));
    expect(gitDeferrals(db, "r2")).toEqual({ count: 0, last: null });
    const launches: string[] = [];
    const s = scheduler({ now: () => clock, launches });
    await s.passNow();
    s.stop();
    expect(launches).toEqual(["r2:fresh"]);
  });
});

describe("show --timeline", () => {
  test("a target that is no task or run is not found, not an empty timeline", () => {
    const spec = LEADER_RUN_VERBS.find((v) => v.name === "show")!;
    const ctx = { db, config: parseConfig("", HOME), now: Date.now(), caller: { role: "human" as const, runId: null, taskId: null } };
    expect(() => spec.read!(ctx, { target: "nope-1", timeline: true })).toThrow(expect.objectContaining({ code: "not_found" }));
    expect(show("t1", { timeline: true }).timeline).toBe("no wait explanations recorded");
  });
});

describe("resume: an automatic resume, deferred or refused", () => {
  test("the automatic resume is recorded as a settled decision, explained offline in the timeline", async () => {
    const launches: string[] = [];
    const rec = reconciler({ now: Date.now, launches });
    await rec.reconcileRun(getRun(db, "r1")!, "steady");
    rec.stop();
    expect(launches).toEqual(["r1:resume"]);
    reopen();
    expect(show("t1").waiting).toBeUndefined();
    const [entry] = show("t1", { timeline: true, full: true }).timeline as { line: string; facts: string[]; unblock: string[] }[];
    expect(entry!.line).toMatch(/^x1 \d\d:\d\d resume\.auto \[build\]: the worker died; resumed once from its stored session → resumed \d\d:\d\d$/);
    expect(entry!.facts).toEqual([
      expect.stringMatching(/^process: pid 999999 gone; the pane holds only its shell \(observed /),
      "session: sess (observed -)",
      "automatic resumes so far: 0 (observed -)",
    ]);
    expect(entry!.unblock).toEqual([]);
  });

  test("a resume deferred on an untested harness waits with the contract command; the scheduler's launch closes it", async () => {
    let clock = 4_000_000;
    const rec = reconciler({ now: () => clock, harnessGate: async (harness) => ({ harness, state: "unverified", version: "1", revision: contractRevision(harness), stale: [] }) });
    await rec.reconcileRun(getRun(db, "r1")!, "steady");
    rec.stop();
    reopen();
    expect(show("t1", {}, clock).waiting).toMatch(
      /^the worker died; its one automatic resume waits: claude 1 has no passing contract run \(since \d\d:\d\d\); next: launches the resume once claude 1 passes its contract suite \(flowryn\)$/,
    );
    const [why] = show("t1", { why: true }, clock).waiting as Record<string, unknown>[];
    expect(why!.unblock).toEqual(["flowryn: launches the resume once claude 1 passes its contract suite", "captain: flowryn doctor --contracts --harness claude"]);

    db.query("INSERT INTO harness_contracts (harness, version, revision, passed_at) VALUES ('claude', '1', ?1, 0)").run(contractRevision("claude"));
    clock += 1_000;
    const launches: string[] = [];
    const s = scheduler({ now: () => clock, launches });
    await s.passNow();
    s.stop();
    expect(launches).toEqual(["r1:resume"]);
    expect(rows("r1").map((r) => [r.rule, r.closed_by])).toEqual([["resume.deferred", "granted"]]);
  });

  test("a resume deferred on a pass at an older contract revision names the stale revision", async () => {
    const rec = reconciler({ now: () => 4_000_000, harnessGate: async (harness) => ({ harness, state: "unverified", version: "1", revision: 2, stale: [1] }) });
    await rec.reconcileRun(getRun(db, "r1")!, "steady");
    rec.stop();
    reopen();
    expect(show("t1", {}, 4_000_000).waiting).toMatch(/^the worker died; its one automatic resume waits: claude 1 passed only at contract revision 1, not revision 2 /);
    const [why] = show("t1", { why: true }, 4_000_000).waiting as Record<string, unknown>[];
    expect((why!.facts as string[])[0]).toStartWith("claude version: 1: passed only at contract revision 1, not revision 2 (observed ");
  });

  test("a second death refuses another resume: the leader's commands are the way on, and flowryn resume closes it with the item", async () => {
    db.query("UPDATE runs SET resume_count = 1 WHERE id = 'r1'").run();
    const rec = reconciler({ now: Date.now });
    await rec.reconcileRun(getRun(db, "r1")!, "steady");
    rec.stop();
    reopen();
    expect(show("t1").waiting).toMatch(/^the worker died again after its one automatic resume; no second one \(since \d\d:\d\d\); next: flowryn resume t1 \(leader\)$/);
    const [why] = show("t1", { why: true }).waiting as Record<string, unknown>[];
    expect(why!.unblock).toEqual(["leader: flowryn resume t1", "leader: flowryn cancel t1"]);
    tx(db, () => resolveRunItems(db, "r1", ["failure_needs_you"], "run.resume_requested", Date.now()));
    expect(taskExplanations(db, "t1").map((r) => [r.rule, r.closed_by])).toEqual([["resume.refused", "run.resume_requested"]]);
  });

  test("a dismissed refusal keeps its row while the run is dead; the sweep closes it once the run is live again", async () => {
    db.query("UPDATE runs SET resume_count = 1 WHERE id = 'r1'").run();
    const rec = reconciler({ now: Date.now });
    await rec.reconcileRun(getRun(db, "r1")!, "steady");
    rec.stop();
    dismiss(rows("r1")[0]!.item_id!);
    expect(sweep(Date.now())).toBe(0);
    db.query("UPDATE runs SET liveness = 'busy' WHERE id = 'r1'").run();
    expect(sweep(Date.now())).toBe(1);
    expect(rows("r1")[0]).toMatchObject({ rule: "resume.refused", closed_by: "item dismissed; no longer waiting" });
  });
});
