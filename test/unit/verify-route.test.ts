import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Args, HandlerCtx } from "../../src/api/verbs.ts";
import { openItem } from "../../src/attention/items.ts";
import { premiseOwed } from "../../src/lifecycle/premise.ts";
import { TASK_CAPPED_KIND } from "../../src/cost/cap.ts";
import { stageStartedReply } from "../../src/policy/gates.ts";
import { POLICY_VERBS } from "../../src/policy/verbs.ts";
import { parseConfig, type FlowrynConfig } from "../../src/config/config.ts";
import { migrate, openDb, tx, type Db } from "../../src/db/db.ts";
import { appendEvent } from "../../src/db/events.ts";
import { getRunWithPolicy, type RunWithPolicy } from "../../src/lifecycle/runs.ts";
import { gitRunner } from "../../src/policy/git.ts";
import { inertDelivery } from "../../src/policy/services.ts";
import { AutoMerger, BASE_MERGE_BUSY_WAIT_MS, getAutoMerge, startAutoMerge, type AutoMergeRow } from "../../src/verify/auto-merge.ts";
import { verifyConfig } from "../../src/verify/config.ts";
import { verifyPolicyId } from "../../src/verify/policy.ts";
import { getRequest, insertRequest, markStarted } from "../../src/verify/queue.ts";
import { admitRequest } from "../../src/verify/start.ts";
import { cleanTail, MAX_BEHIND_BASE_STEERS, MAX_VERIFY_SEND_BACKS, routeManualVerifies } from "../../src/verify/route.ts";
import { TRAIN_RANK } from "../../src/verify/landing-queue.ts";
import type { LawResult } from "../../src/verify/laws.ts";
import { initialSteps } from "../../src/verify/runner.ts";
import { finishVerification, insertVerification, type Verification, type VerifyStep } from "../../src/verify/store.ts";

/**
 * Verify failures route themselves (task no-idle-workers-23, phase 3;
 * docs/notes/2026-11-06-no-idle-workers-23.md): one automatic re-run after a
 * timeout, a real failure sent back with its sanitised tail, and the leader
 * for a second timeout, the same step failing again, or a fourth send-back;
 * on the auto-merge's path and a leader's own `flowryn verify`.
 */

const dirs: string[] = [];
const dbs: Db[] = [];
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "fl-vr-"));
  dirs.push(dir);
  return dir;
}

const STEPS = ["bun test", "oxlint"];
const PR_URL = "https://github.com/acme/web/pull/7";
const HEAD = "a".repeat(40);
const HEAD2 = "b".repeat(40);
const POLICY = verifyPolicyId({ steps: STEPS, binary: null });
const AUTO = `[projects.web]\nverify = ${JSON.stringify(STEPS)}\nauto_merge = true\n`;
/** Not yolo and auto_verify off: deliveries get no auto-merge row, so only a leader's verify runs. */
const MANUAL = `[projects.web]\nverify = ${JSON.stringify(STEPS)}\nauto_verify = false\n`;
const NOW = 1_000_000;

interface Fixture {
  db: Db;
  root: string;
  cfg: FlowrynConfig;
  run(): RunWithPolicy;
}

/** A ship of project web delivered at HEAD (state ready), or still working (running). */
function fixture(projects: string, state: "ready" | "running" | "failed" = "ready"): Fixture {
  const root = tempDir();
  const db = openDb(join(root, "flowryn.db"));
  dbs.push(db);
  migrate(db);
  tx(db, () => {
    db.query("INSERT INTO projects (id, repo_url, path, default_branch, delivery_mode, yolo) VALUES ('web', 'https://github.com/acme/web', '/p', 'main', 'direct-PR', 1)").run();
    db.query("INSERT INTO task_policy (task_id, project_id, kind, delivery_mode, yolo, sensitive, workflow, created_at) VALUES ('t1', 'web', 'ship', 'direct-PR', 1, 0, 'fix', 0)").run();
    db.query(
      `INSERT INTO runs (id, task_id, harness, harness_version, state, liveness, workflow, stage, stage_state, worktree_path, branch, base_sha, token_hash, started_at, updated_at)
       VALUES ('r1', 't1', 'claude', '2.1.281', ?1, 'idle', 'fix', 'ship', 'done', '/tmp/wt', 'flowryn/t1', 'abc', 'x', 1000, 1000)`,
    ).run(state);
    db.query("INSERT INTO artifacts (id, task_id, kind, ref, head_sha, created_at) VALUES ('a1', 't1', 'pr', ?1, ?2, 1000)").run(PR_URL, HEAD);
    const event = appendEvent(db, { source: "cli", kind: "run.delivered", runId: "r1", taskId: "t1", payload: {}, ts: 1000 });
    if (state === "ready") openItem(db, { kind: "pr_ready", eventSeq: event.seq, taskId: "t1", runId: "r1", line: "PR ready: t1 (web)", now: 1000 });
  });
  return { db, root, cfg: parseConfig(projects, tempDir()), run: () => getRunWithPolicy(db, "r1")! };
}

/** Deliver again at `head` (the worker's fix), back in state ready. */
function redeliver(f: Fixture, head: string, at: number): void {
  tx(f.db, () => {
    f.db.query("UPDATE runs SET state = 'ready' WHERE id = 'r1'").run();
    f.db.query("INSERT INTO artifacts (id, task_id, kind, ref, head_sha, created_at) VALUES (?1, 't1', 'pr', ?2, ?3, ?4)").run(`a${at}`, PR_URL, head, at);
  });
}

let started = 0;
/** A verification of `head`, started from a request of `source` (a leader's verify is cli). */
function verification(f: Fixture, head: string, source: "cli" | "auto"): Verification {
  return tx(f.db, () => {
    const at = NOW + ++started;
    const request = insertRequest(f.db, { project_id: "web", pr_url: PR_URL, task_id: "t1", head_sha: head, policy_id: POLICY, pr_number: 7, head_ref: "flowryn/t1", worktree: null, source, path: "/opt/bin", now: at });
    const v = insertVerification(f.db, {
      project_id: "web",
      pr_url: PR_URL,
      task_id: "t1",
      head_sha: head,
      steps: initialSteps(STEPS),
      policy_id: POLICY,
      dir: (id) => join(f.root, id),
      worktree: (id) => join(f.root, id, "wt"),
      project_path: "/p",
      source: source === "cli" ? "cli" : "daemon",
      now: at,
    });
    markStarted(f.db, request, v.id, at);
    return v;
  });
}

const TIMED_OUT = { exit: 143, attempts: 2, hangs: 2, detail: "hung twice: killed at 5 min both times" };

/** Finish `v` with step `index` failed as `over` says, writing `log` as its output. */
function fail(f: Fixture, v: Verification, index: number, over: Partial<VerifyStep> = {}, log = "boom\n"): void {
  mkdirSync(join(f.root, v.id), { recursive: true });
  const steps = v.steps.map((s, i) => (i < index ? { ...s, state: "passed" as const, exit: 0 } : i === index ? { ...s, state: "failed" as const, exit: 1, ...over } : s));
  writeFileSync(join(f.root, v.id, steps[index]!.log), log);
  tx(f.db, () => finishVerification(f.db, v, { state: "failed", steps, tests: null, detail: `${steps[index]!.name} failed`, binary: null }, NOW + ++started));
}

/** Finish `v` with every step passed. */
function pass(f: Fixture, v: Verification): void {
  tx(f.db, () => finishVerification(f.db, v, { state: "passed", steps: v.steps.map((s) => ({ ...s, state: "passed" as const, exit: 0 })), tests: null, detail: null, binary: null }, NOW + ++started));
}

function merger(f: Fixture): { auto: AutoMerger; kicks: number[]; notified: string[] } {
  const kicks: number[] = [];
  const notified: string[] = [];
  const auto = new AutoMerger({ db: f.db, config: () => f.cfg, delivery: inertDelivery(), netGit: gitRunner("git"), now: () => NOW + BASE_MERGE_BUSY_WAIT_MS + 100_000, log: () => {}, kickScheduler: () => kicks.push(1), notify: (r) => notified.push(r) });
  return { auto, kicks, notified };
}

/** The auto-merge row for the current delivery, verifying `v`. */
function verifying(f: Fixture, head: string, v: Verification): AutoMergeRow {
  const row = tx(f.db, () => startAutoMerge(f.db, f.cfg, f.run(), { ref: PR_URL, head, prNumber: 7, headRef: "flowryn/t1", worktree: null }, NOW))!;
  following(f, row, v);
  return getAutoMerge(f.db, row.id)!;
}

/** The row follows `v`, as the runner's admission of its request makes it (fromQueued). */
function following(f: Fixture, row: Pick<AutoMergeRow, "id">, v: Verification): void {
  tx(f.db, () => f.db.query("UPDATE auto_merges SET state = 'verifying', verification_id = ?2, request_id = NULL WHERE id = ?1").run(row.id, v.id));
}

function events(db: Db, kind: string): Record<string, unknown>[] {
  return (db.query("SELECT payload FROM events WHERE kind = ?1 ORDER BY seq").all(kind) as { payload: string }[]).map((e) => JSON.parse(e.payload) as Record<string, unknown>);
}

function openKinds(db: Db, kind: string): string[] {
  return (db.query("SELECT line FROM items WHERE kind = ?1 AND state IN ('open','presented')").all(kind) as { line: string }[]).map((i) => i.line);
}

/** What a sent-back ship's stage start says (the send-back's steer). */
function stageNote(db: Db): string {
  return (db.query("SELECT stage_note FROM runs WHERE id = 'r1'").get() as { stage_note: string | null }).stage_note ?? "";
}

/** The cost pass found the task past its cap. */
function overCap(f: Fixture): void {
  tx(f.db, () => appendEvent(f.db, { source: "daemon", kind: TASK_CAPPED_KIND, taskId: "t1", payload: { usd: 31, cap: 30 }, ts: NOW }));
}

describe("a leader's reply for a run held at its cost cap", () => {
  test("decline and gate changes name the release, not a wait for capacity", async () => {
    const f = fixture(MANUAL);
    overCap(f);
    const decline = POLICY_VERBS.find((verb) => verb.name === "decline")!;
    const ctx = { db: f.db, now: () => NOW, caller: { role: "leader", runId: null, taskId: null }, sched: { passNow: async () => {} } } as unknown as HandlerCtx;
    const result = tx(f.db, () => decline.apply!(ctx, { task: "t1", body: "Look again." } as Args, undefined));
    expect(f.run()).toMatchObject({ stage_state: "waiting", held_at: NOW });
    const declined = (await decline.settle!(ctx, result)).data.steer;
    const changed = (await stageStartedReply(ctx, { data: { task: "t1" } })).data.stage_now;
    for (const reply of [declined, changed]) {
      expect(reply).toContain("flowryn release t1");
      expect(reply).not.toContain("capacity");
    }
  });
});

describe("the auto-merge's verify", () => {
  test("a verify timeout gets one automatic re-run at the same head; a second timeout is held for the leader", async () => {
    const f = fixture(AUTO);
    const v = verification(f, HEAD, "auto");
    const row = verifying(f, HEAD, v);
    fail(f, v, 0, TIMED_OUT);
    const { auto, kicks } = merger(f);
    await auto.pass();
    const after = getAutoMerge(f.db, row.id)!;
    expect(after.state).toBe("queued");
    expect(getRequest(f.db, after.request_id!)).toMatchObject({ head_sha: HEAD, state: "queued", source: "auto", pr_number: 7 });
    expect(events(f.db, "verify.auto_rerun")).toEqual([expect.objectContaining({ of: v.id, step: "bun test", head: HEAD, request: after.request_id })]);
    expect(kicks.length).toBe(1);
    expect(f.run().state).toBe("ready");

    const rerun = verification(f, HEAD, "auto");
    following(f, row, rerun);
    fail(f, rerun, 0, TIMED_OUT);
    await auto.pass();
    expect(getAutoMerge(f.db, row.id)).toMatchObject({ state: "held", reason: "verify_timeout" });
    expect(openKinds(f.db, "auto_merge_held")[0]).toContain("again after one automatic re-run");
    expect(events(f.db, "verify.escalated")).toEqual([expect.objectContaining({ verification: rerun.id, code: "verify_timeout", path: "auto_merge", auto_merge: row.id })]);
    expect(events(f.db, "verify.auto_rerun")).toHaveLength(1);
  });

  test("a real failure sends back the sanitised tail; the same step failing at a new head goes to the leader", async () => {
    const f = fixture(AUTO);
    const v = verification(f, HEAD, "auto");
    const row = verifying(f, HEAD, v);
    fail(f, v, 0, { exit: 2 }, `${Array.from({ length: 50 }, (_, i) => `line ${i}`).join("\n")}\n\u001b[31mFAIL\u001b[0m token ghp_${"x".repeat(36)} leaked\u0007\n`);
    const { auto, kicks } = merger(f);
    await auto.pass();
    expect(getAutoMerge(f.db, row.id)).toMatchObject({ state: "sent_back", reason: "verify_failed" });
    expect(f.run().state).toBe("running");
    expect(kicks.length).toBe(1);
    const steer = stageNote(f.db);
    expect(steer).toContain(`step \`bun test\` exited 2. Its log: ${join(f.root, v.id, "1-bun-test.log")}`);
    expect(steer).toContain("FAIL token [redacted] leaked");
    expect(steer).not.toContain("ghp_");
    expect(steer).not.toContain("\u001b");
    expect(steer).not.toContain("line 9\n");
    // A first failure is no repeat: no premise asked.
    expect(steer).not.toContain("## Premise");
    expect(events(f.db, "verify.sent_back")).toEqual([expect.objectContaining({ verification: v.id, step: "bun test", exit: 2, head: HEAD, path: "auto_merge", auto_merge: row.id })]);

    // The worker's fix at a new head fails the same step: the leader's now.
    redeliver(f, HEAD2, NOW + 10);
    const v2 = verification(f, HEAD2, "auto");
    const row2 = verifying(f, HEAD2, v2);
    fail(f, v2, 0, { exit: 2 });
    await auto.pass();
    expect(getAutoMerge(f.db, row2.id)).toMatchObject({ state: "held", reason: "verify_failed" });
    expect(getAutoMerge(f.db, row2.id)!.detail).toContain(`the same step failed after its send-back at ${HEAD.slice(0, 8)} (verify ${v.id})`);
    expect(f.run().state).toBe("ready");
    // A repeat: the leader's item opens with the step and the premise question, and the event marks it.
    const held = openKinds(f.db, "auto_merge_held");
    expect(held).toHaveLength(1);
    expect(held[0]).toContain("Auto-merge held: t1 (t1): `bun test` failed again after its fix: what assumption did both fixes share? verify");
    expect(events(f.db, "verify.escalated")).toEqual([expect.objectContaining({ verification: v2.id, step: "bun test", repeat: true })]);

    // The leader's decline asks the worker for the premise of its last fix; a delivery without it is refused.
    const decline = POLICY_VERBS.find((verb) => verb.name === "decline")!;
    const ctx = { db: f.db, now: () => NOW + 20, caller: { role: "leader" } } as unknown as HandlerCtx;
    tx(f.db, () => decline.apply!(ctx, { task: "t1", body: "Look again." } as Args, undefined));
    expect(stageNote(f.db)).toContain("This is a repeat: `bun test` failed again after a fix.");
    expect(premiseOwed(f.db, f.run().id)).toBe("`bun test`");
  });

  test("a different step failing at a new head is sent back again, up to MAX_VERIFY_SEND_BACKS, then escalates", async () => {
    const many = `[projects.web]\nverify = ${JSON.stringify(["s1", "s2", "s3", "s4"])}\nauto_merge = true\n`;
    const f = fixture(many);
    const policy = verifyPolicyId({ steps: ["s1", "s2", "s3", "s4"], binary: null });
    const { auto } = merger(f);
    const heads = ["1", "2", "3", "4"].map((c) => c.repeat(40));
    for (const [i, head] of heads.entries()) {
      redeliver(f, head, NOW + 100 + i);
      const v = tx(f.db, () =>
        insertVerification(f.db, { project_id: "web", pr_url: PR_URL, task_id: "t1", head_sha: head, steps: initialSteps(["s1", "s2", "s3", "s4"]), policy_id: policy, dir: (id) => join(f.root, id), worktree: (id) => join(f.root, id, "wt"), project_path: "/p", source: "daemon", now: NOW + i }),
      );
      const row = verifying(f, head, v);
      fail(f, v, i);
      await auto.pass();
      expect(getAutoMerge(f.db, row.id)!.state).toBe(i < MAX_VERIFY_SEND_BACKS ? "sent_back" : "held");
    }
    expect(events(f.db, "verify.sent_back").map((e) => e.step)).toEqual(["s1", "s2", "s3"]);
    expect(openKinds(f.db, "auto_merge_held")[0]).toContain("after 3 verify send-backs");
  });
});

describe("a leader's own flowryn verify", () => {
  test("a failure at the delivered head sends the ship back with the step and its tail", () => {
    const f = fixture(MANUAL);
    const v = verification(f, HEAD, "cli");
    fail(f, v, 1, { exit: 1 }, "src/a.ts: 1 error\n");
    const kicks: number[] = [];
    const judged = routeManualVerifies({ db: f.db, config: () => f.cfg, now: () => NOW + 500_000, log: () => {}, kickScheduler: () => kicks.push(1) });
    expect(judged).toEqual([v.id]);
    expect(f.run().state).toBe("running");
    expect(kicks.length).toBe(1);
    expect(stageNote(f.db)).toContain("Your leader's verify: the daemon's flowryn verify");
    expect(stageNote(f.db)).toContain("src/a.ts: 1 error");
    expect(events(f.db, "verify.sent_back")).toEqual([expect.objectContaining({ verification: v.id, step: "oxlint", path: "manual" })]);
  });

  test("a failure while the worker still works steers the live worker and carries it at once", async () => {
    const f = fixture(MANUAL, "running");
    const v = verification(f, HEAD, "cli");
    fail(f, v, 0, { exit: 1 });
    const { auto, notified } = merger(f);
    await auto.pass();
    expect(f.run().state).toBe("running");
    const steer = f.db.query("SELECT id, body, decision_id, urgent, end_turn FROM messages WHERE run_id = 'r1'").get() as { id: string; body: string; decision_id: string | null; urgent: number; end_turn: number };
    expect(steer).toMatchObject({ decision_id: null, urgent: 0, end_turn: 0 });
    expect(steer.body).toContain("step `bun test` exited 1");
    expect(notified).toEqual(["r1"]);
    expect(events(f.db, "verify.sent_back")[0]).toMatchObject({ steer: steer.id, path: "manual" });
    // Judged once: the next pass sends nothing more.
    await auto.pass();
    expect(f.db.query("SELECT COUNT(*) AS n FROM messages").get()).toEqual({ n: 1 });
  });

  test("a failure with no live run escalates to the leader with a verify_failed item", async () => {
    const f = fixture(MANUAL, "failed");
    const v = verification(f, HEAD, "cli");
    fail(f, v, 0, { exit: 1 });
    await merger(f).auto.pass();
    expect(f.db.query("SELECT COUNT(*) AS n FROM messages").get()).toEqual({ n: 0 });
    const [line] = openKinds(f.db, "verify_failed");
    expect(line).toContain(`flowryn verify show ${v.id}`);
    expect(line).toContain("its run is gone");
    expect(events(f.db, "verify.escalated")).toEqual([expect.objectContaining({ verification: v.id, code: "verify_failed", path: "manual" })]);
  });

  test("a timeout re-runs once as the leader's own request; the second timeout opens verify_failed", async () => {
    const f = fixture(MANUAL);
    const v = verification(f, HEAD, "cli");
    fail(f, v, 0, TIMED_OUT);
    const { auto, kicks } = merger(f);
    await auto.pass();
    const [rerun] = events(f.db, "verify.auto_rerun");
    expect(getRequest(f.db, rerun!.request as string)).toMatchObject({ source: "cli", head_sha: HEAD, path: "/opt/bin", state: "queued" });
    expect(kicks.length).toBe(1);
    expect(f.run().state).toBe("ready");

    const again = verification(f, HEAD, "cli");
    fail(f, again, 0, TIMED_OUT);
    await auto.pass();
    expect(openKinds(f.db, "verify_failed")[0]).toContain("again after one automatic re-run");
    expect(f.run().state).toBe("ready");
  });

  test("the auto-merge's own verifies, a landing train's and older ones are not the manual router's", async () => {
    const f = fixture(MANUAL);
    const auto = verification(f, HEAD, "auto");
    fail(f, auto, 0, { exit: 1 });
    const judged = routeManualVerifies({ db: f.db, config: () => f.cfg, now: () => NOW + 500_000, log: () => {}, kickScheduler: () => {} });
    expect(judged).toEqual([]);
    expect(f.run().state).toBe("ready");
    // A landing train's candidate verify: an auto request at TRAIN_RANK on a candidate sha no row follows.
    const candidate = tx(f.db, () => {
      const at = NOW + ++started;
      const request = insertRequest(f.db, { project_id: "web", pr_url: PR_URL, task_id: "t1", head_sha: HEAD2, policy_id: POLICY, pr_number: null, head_ref: null, worktree: null, source: "auto", path: "/opt/bin", rank: TRAIN_RANK, now: at });
      const v = insertVerification(f.db, { project_id: "web", pr_url: PR_URL, task_id: "t1", head_sha: HEAD2, steps: initialSteps(STEPS), policy_id: POLICY, dir: (id) => join(f.root, id), worktree: (id) => join(f.root, id, "wt"), project_path: "/p", source: "daemon", now: at });
      markStarted(f.db, request, v.id, at);
      return v;
    });
    fail(f, candidate, 0, { exit: 1 });
    expect(routeManualVerifies({ db: f.db, config: () => f.cfg, now: () => NOW + 500_000, log: () => {}, kickScheduler: () => {} })).toEqual([]);
    expect(f.run().state).toBe("ready");
    expect(events(f.db, "verify.sent_back")).toEqual([]);
    expect(events(f.db, "verify.escalated")).toEqual([]);
    // A failure from before the first pass's lookback is history, not routed.
    const old = fixture(MANUAL);
    const v = verification(old, HEAD, "cli");
    fail(old, v, 0, { exit: 1 });
    expect(routeManualVerifies({ db: old.db, config: () => old.cfg, now: () => NOW + 60 * 60_000, log: () => {}, kickScheduler: () => {} })).toEqual([]);
  });

  test("a leader's verify an auto-merge row followed is judged by the row alone: its timeout re-runs once, no verify_failed", async () => {
    const f = fixture(AUTO);
    const v = verification(f, HEAD, "cli");
    const row = verifying(f, HEAD, v);
    fail(f, v, 0, TIMED_OUT);
    const { auto } = merger(f);
    await auto.pass();
    expect(getAutoMerge(f.db, row.id)!.state).toBe("queued");
    expect(events(f.db, "verify.auto_rerun")).toEqual([expect.objectContaining({ of: v.id })]);
    expect(events(f.db, "verify.escalated")).toEqual([]);
    expect(openKinds(f.db, "verify_failed")).toEqual([]);
    await auto.pass();
    expect(events(f.db, "verify.escalated")).toEqual([]);
    expect(openKinds(f.db, "verify_failed")).toEqual([]);
  });

  test("when routing a leader's failure throws, the leader is told with the error instead of nobody", () => {
    const f = fixture(MANUAL);
    f.db.run("CREATE TRIGGER no_send_back BEFORE INSERT ON events WHEN NEW.kind = 'verify.sent_back' BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END");
    const v = verification(f, HEAD, "cli");
    fail(f, v, 0, { exit: 1 });
    const logged: string[] = [];
    const judged = routeManualVerifies({ db: f.db, config: () => f.cfg, now: () => NOW + 500_000, log: (m) => logged.push(m), kickScheduler: () => {} });
    expect(judged).toEqual([v.id]);
    expect(logged.join("\n")).toContain("disk I/O error");
    expect(events(f.db, "verify.escalated")).toEqual([expect.objectContaining({ verification: v.id, code: "verify_failed", path: "manual", route_error: "disk I/O error" })]);
    const [line] = openKinds(f.db, "verify_failed");
    expect(line).toContain("disk I/O error");
    expect(line).toContain(`flowryn verify show ${v.id}`);
    expect(routeManualVerifies({ db: f.db, config: () => f.cfg, now: () => NOW + 600_000, log: () => {}, kickScheduler: () => {} })).toEqual([]);
    expect(events(f.db, "verify.escalated")).toHaveLength(1);
  });

  test("a later verify of the same PR supersedes an earlier failure: it is skipped, with its reason", () => {
    const f = fixture(MANUAL);
    const v = verification(f, HEAD, "cli");
    fail(f, v, 0, { exit: 1 });
    verification(f, HEAD, "cli");
    routeManualVerifies({ db: f.db, config: () => f.cfg, now: () => NOW + 500_000, log: () => {}, kickScheduler: () => {} });
    expect(f.run().state).toBe("ready");
    expect(events(f.db, "verify.route_skipped")[0]).toMatchObject({ verification: v.id });
  });

  // Every auto-merge pass runs this read. Without an index on finished_at it scanned the whole table
  // (61 MB live, 0.5 to 4 s per pass; docs/notes/2026-12-29-the-daemon-reads-2a.md). A plan, not a timing.
  test("its read of verifications finished since the mark seeks verifications_finished, never scans the table", () => {
    const f = fixture(MANUAL);
    const statements: string[] = [];
    const query = f.db.query.bind(f.db);
    f.db.query = ((sql: string) => {
      statements.push(sql);
      return query(sql);
    }) as typeof f.db.query;
    routeManualVerifies({ db: f.db, config: () => f.cfg, now: () => NOW + 500_000, log: () => {}, kickScheduler: () => {} });
    f.db.query = query;

    const sinceMark = statements.filter((sql) => /FROM verifications WHERE .*finished_at >= \?1/s.test(sql));
    expect(sinceMark).toHaveLength(1);
    const plan = (f.db.query(`EXPLAIN QUERY PLAN ${sinceMark[0]}`).all(0) as { detail: string }[]).map((r) => r.detail).join("\n");
    expect(plan).toContain("SEARCH verifications USING INDEX verifications_finished (finished_at>?)");
    expect(plan).not.toContain("SCAN verifications");
  });
});

describe("a task verify's flake rerun (docs/notes/2026-11-28-a-task-verify-5s.md)", () => {
  /** MANUAL with rerun_failed on the test step: the policy is the same (rerun_failed is not part of it). */
  const FLAKY = `[projects.web]\nverify = [{ run = "bun test", rerun_failed = "bun test {failed}" }, "oxlint"]\nauto_verify = false\n`;
  const RED_LOG = ["test/unit/a.test.ts:", "(pass) a > works [1.00ms]", "(fail) a > races [12.50ms]", "", "1 tests failed:", "(fail) a > races [12.50ms]", " 1 pass", " 1 fail"].join("\n");
  const TEST = "test/unit/a.test.ts > a > races";
  const COMMAND = "bun test test/unit/a.test.ts";
  const route = (f: Fixture, at = NOW + 500_000) => routeManualVerifies({ db: f.db, config: () => f.cfg, now: () => at, log: () => {}, kickScheduler: () => {} });
  /** The runner's admission of the rerun's request: the verification it runs. */
  const admit = (f: Fixture, requestId: string) => tx(f.db, () => admitRequest(f.db, getRequest(f.db, requestId)!, verifyConfig(f.cfg, "web")!, { validation: 5 }, join(f.root, "v"), "/p", NOW + ++started));
  /** Finish the rerun: every step passed, or its first (the rerun) failed with exit 1 and the rest never ran. */
  const finish = (f: Fixture, v: Verification, state: "passed" | "failed") => {
    const steps = v.steps.map((s, i): VerifyStep => (state === "passed" ? { ...s, state: "passed", exit: 0, ms: 5 } : i === 0 ? { ...s, state: "failed", exit: 1, ms: 5 } : s));
    tx(f.db, () => finishVerification(f.db, v, { state, steps, tests: null, detail: null, binary: null }, NOW + ++started));
  };

  /** A leader's verify red at `bun test` with `log`, routed once: the request of the rerun it queued ("" when none). */
  function redVerify(f: Fixture, log = RED_LOG): { red: Verification; request: string } {
    const red = verification(f, HEAD, "cli");
    fail(f, red, 0, { exit: 1 }, log);
    expect(route(f)).toEqual([red.id]);
    const [rerun] = events(f.db, "verify.flake_rerun");
    return { red, request: (rerun?.request as string | undefined) ?? "" };
  }

  test("A task verify's lone failing test is rerun alone before it is reported red", () => {
    const f = fixture(FLAKY);
    expect(verifyPolicyId(verifyConfig(f.cfg, "web")!)).toBe(POLICY);
    const { red, request } = redVerify(f);
    // Not sent back, not escalated: its failing test file reruns first, at the same head, as the leader's own request.
    expect(f.run().state).toBe("ready");
    expect(events(f.db, "verify.sent_back")).toEqual([]);
    expect(events(f.db, "verify.escalated")).toEqual([]);
    expect(events(f.db, "verify.flake_rerun")).toEqual([expect.objectContaining({ of_task: "t1", project: "web", ref: PR_URL, head: HEAD, of: red.id, step: "bun test", command: COMMAND, targets: ["test/unit/a.test.ts"], tests: [TEST], passes: 3 })]);
    expect(getRequest(f.db, request)).toMatchObject({ state: "queued", source: "cli", head_sha: HEAD, policy_id: POLICY, path: "/opt/bin" });
    // The runner runs only the failing file, 3 times, in the failed step's place.
    const rerun = admit(f, request);
    expect(rerun.steps[0]).toMatchObject({ name: "bun test", rerun: { of: red.id, command: COMMAND, passes: 3, tests: [TEST] } });
    expect(rerun.steps.slice(1).every((s) => !s.rerun)).toBe(true);
  });

  test("green: the verify passes, with a verify.flake event, a flaky_tests row and one fix task, as for a batch", () => {
    const f = fixture(FLAKY);
    const { red, request } = redVerify(f);
    const rerun = admit(f, request);
    finish(f, rerun, "passed");
    expect(route(f, NOW + 600_000)).toEqual([rerun.id]);
    const [flake] = events(f.db, "verify.flake");
    expect(flake).toMatchObject({ of_task: "t1", project: "web", head: HEAD, of: red.id, rerun: rerun.id, step: "bun test", command: COMMAND, tests: [TEST], rerun_passed: true });
    const task = flake!.task as string;
    expect(f.db.query("SELECT test, target, flakes, last_verification, task_id FROM flaky_tests").all()).toEqual([{ test: TEST, target: "test/unit/a.test.ts", flakes: 1, last_verification: red.id, task_id: task }]);
    expect(f.db.query("SELECT filed_by FROM plans").all()).toEqual([{ filed_by: "daemon (flaky tests in the verify of task t1)" }]);
    expect(f.run().state).toBe("ready");
    expect(events(f.db, "verify.sent_back")).toEqual([]);
    expect(events(f.db, "verify.flake_rerun_failed")).toEqual([]);
    // Judged once.
    expect(route(f, NOW + 700_000)).toEqual([]);
    expect(events(f.db, "verify.flake")).toHaveLength(1);
  });

  test("files that broke together outside any test are one fault of the machine: no row and no fix task; one alone, or a named test beside them, is filed", () => {
    const unnamed = (file: string) => [`${file}:`, "(fail) (unnamed) [3.00ms]", ""];
    const filed = (log: string[]) => {
      const f = fixture(FLAKY);
      const { request } = redVerify(f, [...log, " 1 pass", " 2 fail"].join("\n"));
      finish(f, admit(f, request), "passed");
      route(f, NOW + 600_000);
      const [flake] = events(f.db, "verify.flake");
      return { rows: f.db.query("SELECT target FROM flaky_tests ORDER BY target").all(), task: flake!.task !== null, environment: (flake!.environment as string[] | undefined)?.length ?? 0 };
    };
    const [a, b] = ["test/unit/a.test.ts", "test/unit/b.test.ts"];
    expect(filed([...unnamed(a!), ...unnamed(b!)])).toEqual({ rows: [], task: false, environment: 2 });
    expect(filed(unnamed(a!))).toEqual({ rows: [{ target: a }], task: true, environment: 0 });
    expect(filed([...unnamed(a!), ...unnamed(b!), "test/unit/c.test.ts:", "(fail) c > races [1.00ms]", ""])).toEqual({ rows: [{ target: "test/unit/c.test.ts" }], task: true, environment: 2 });
  });

  test("red: the verify stays red and is sent back from the rerun, with no second rerun at that head", () => {
    const f = fixture(FLAKY);
    const { red, request } = redVerify(f);
    const rerun = admit(f, request);
    mkdirSync(join(f.root, rerun.id), { recursive: true });
    writeFileSync(join(f.root, rerun.id, rerun.steps[0]!.log), `--- flowryn: flake rerun 1 of 3\n${RED_LOG}\n`);
    finish(f, rerun, "failed");
    expect(route(f, NOW + 600_000)).toEqual([rerun.id]);
    expect(events(f.db, "verify.flake_rerun_failed")).toEqual([expect.objectContaining({ of_task: "t1", of: red.id, rerun: rerun.id, ran: true })]);
    expect(events(f.db, "verify.flake")).toEqual([]);
    expect(events(f.db, "verify.flake_rerun")).toHaveLength(1);
    expect(events(f.db, "verify.sent_back")).toEqual([expect.objectContaining({ verification: rerun.id, step: "bun test", path: "manual" })]);
    expect(f.run().state).toBe("running");
    expect(f.db.query("SELECT COUNT(*) AS n FROM flaky_tests").get()).toEqual({ n: 0 });
  });

  /** An auto-merge's verify red at `bun test` with RED_LOG, judged by its row once: the row and the rerun's request. */
  async function redAutoVerify(f: Fixture): Promise<{ red: Verification; row: AutoMergeRow; request: string; auto: AutoMerger; kicks: number[] }> {
    const red = verification(f, HEAD, "auto");
    const row = verifying(f, HEAD, red);
    fail(f, red, 0, { exit: 1 }, RED_LOG);
    const { auto, kicks } = merger(f);
    await auto.pass();
    const [rerun] = events(f.db, "verify.flake_rerun");
    return { red, row, request: (rerun?.request as string | undefined) ?? "", auto, kicks };
  }
  const FLAKY_AUTO = FLAKY.replace("auto_verify = false", "auto_merge = true");

  test("An auto-merge verify's lone failing test is rerun alone before it is reported red", async () => {
    const f = fixture(FLAKY_AUTO);
    const { red, row, request, auto, kicks } = await redAutoVerify(f);
    expect(events(f.db, "verify.flake_rerun")).toEqual([expect.objectContaining({ of_task: "t1", ref: PR_URL, head: HEAD, of: red.id, step: "bun test", command: COMMAND, tests: [TEST], request })]);
    expect(getAutoMerge(f.db, row.id)).toMatchObject({ state: "queued", request_id: request, verification_id: null });
    expect(getRequest(f.db, request)).toMatchObject({ state: "queued", source: "auto", head_sha: HEAD, policy_id: POLICY });
    expect(events(f.db, "verify.sent_back")).toEqual([]);
    expect(f.run().state).toBe("ready");
    expect(kicks.length).toBe(1);
    // Green alone: the flake is recorded as a task verify's, and the row goes on to the merge.
    const rerun = admit(f, request);
    expect(rerun.steps[0]).toMatchObject({ name: "bun test", rerun: { of: red.id, command: COMMAND } });
    finish(f, rerun, "passed");
    following(f, row, rerun);
    await auto.pass();
    expect(getAutoMerge(f.db, row.id)!.state).toBe("waiting_checks");
    expect(events(f.db, "verify.flake")).toEqual([expect.objectContaining({ of_task: "t1", of: red.id, rerun: rerun.id, tests: [TEST], rerun_passed: true })]);
    expect(events(f.db, "verify.sent_back")).toEqual([]);
  });

  test("an auto-merge's red rerun is sent back from the rerun, with no second rerun at that head", async () => {
    const f = fixture(FLAKY_AUTO);
    const { red, row, request, auto } = await redAutoVerify(f);
    const rerun = admit(f, request);
    mkdirSync(join(f.root, rerun.id), { recursive: true });
    writeFileSync(join(f.root, rerun.id, rerun.steps[0]!.log), `--- flowryn: flake rerun 1 of 3\n${RED_LOG}\n`);
    finish(f, rerun, "failed");
    following(f, row, rerun);
    await auto.pass();
    expect(getAutoMerge(f.db, row.id)).toMatchObject({ state: "sent_back", reason: "verify_failed" });
    expect(events(f.db, "verify.flake_rerun_failed")).toEqual([expect.objectContaining({ of_task: "t1", of: red.id, rerun: rerun.id, ran: true })]);
    expect(events(f.db, "verify.flake_rerun")).toHaveLength(1);
    expect(events(f.db, "verify.sent_back")).toEqual([expect.objectContaining({ verification: rerun.id, path: "auto_merge", auto_merge: row.id })]);
    expect(f.run().state).toBe("running");
  });

  test("no rerun: a log that names no test is refused and sent back; a step without rerun_failed is sent back as before", () => {
    const f = fixture(FLAKY);
    const v = verification(f, HEAD, "cli");
    fail(f, v, 0, { exit: 1 }, "error: something broke\n");
    route(f);
    expect(events(f.db, "verify.flake_refused")).toEqual([expect.objectContaining({ of_task: "t1", of: v.id, tests: [] })]);
    expect(events(f.db, "verify.sent_back")).toEqual([expect.objectContaining({ verification: v.id })]);

    const plain = fixture(MANUAL);
    const w = verification(plain, HEAD, "cli");
    fail(plain, w, 0, { exit: 1 }, RED_LOG);
    route(plain);
    expect(events(plain.db, "verify.flake_rerun")).toEqual([]);
    expect(events(plain.db, "verify.flake_refused")).toEqual([]);
    expect(events(plain.db, "verify.sent_back")).toEqual([expect.objectContaining({ verification: w.id })]);
  });

  describe("the laws step's lone failed law test", () => {
    const LAW_TEST = "bun test test/unit/shared-failures.test.ts";
    const LAW_COMMAND = "bun test ./test/unit/shared-failures.test.ts";
    const failedLaw = (rule: string, rerun?: LawResult["rerun"]): LawResult => ({ rule, state: "failed", detail: `${LAW_TEST} timed out`, ...(rerun ? { rerun } : {}) });
    const LONE = [{ rule: "ok", state: "passed", detail: "passed" }, failedLaw("held PRs", { command: LAW_COMMAND, test: LAW_TEST })] satisfies LawResult[];

    /** A leader's verify red at the laws step (after `bun test` and `oxlint`) with `laws`, routed once: the rerun's request ("" when none). */
    function redLaws(f: Fixture, laws: LawResult[]): { red: Verification; request: string } {
      const red = tx(f.db, () => {
        const v = verification(f, HEAD, "cli");
        const steps = initialSteps(STEPS, [], true, true);
        f.db.query("UPDATE verifications SET steps = ?2 WHERE id = ?1").run(v.id, JSON.stringify(steps));
        return { ...v, steps };
      });
      fail(f, red, 2, { exit: 1, laws }, "--- bun test exited 1\n");
      route(f);
      const [rerun] = events(f.db, "verify.flake_rerun");
      return { red, request: (rerun?.request as string | undefined) ?? "" };
    }

    test("passes on its rerun alone: the verify is green, with the flake recorded", () => {
      const f = fixture(MANUAL);
      const { red, request } = redLaws(f, LONE);
      expect(events(f.db, "verify.sent_back")).toEqual([]);
      expect(events(f.db, "verify.flake_rerun")).toEqual([expect.objectContaining({ of: red.id, step: "flowryn:laws", command: LAW_COMMAND, targets: [LAW_TEST], tests: [LAW_TEST] })]);
      const rerun = admit(f, request);
      expect(rerun.steps[2]).toMatchObject({ name: "flowryn:laws", rerun: { of: red.id, command: LAW_COMMAND, passes: 3, tests: [LAW_TEST] } });
      tx(f.db, () => finishVerification(f.db, rerun, { state: "passed", steps: rerun.steps.map((s) => ({ ...s, state: "passed" as const, exit: 0 })), tests: null, detail: null, binary: null }, NOW + ++started));
      expect(route(f, NOW + 600_000)).toEqual([rerun.id]);
      expect(events(f.db, "verify.flake")).toEqual([expect.objectContaining({ of: red.id, rerun: rerun.id, step: "flowryn:laws", tests: [LAW_TEST], rerun_passed: true })]);
      expect(events(f.db, "verify.sent_back")).toEqual([]);
      expect(f.run().state).toBe("ready");
    });

    test("fails again on its rerun: the verify stays red and is sent back", () => {
      const f = fixture(MANUAL);
      const { red, request } = redLaws(f, LONE);
      const rerun = admit(f, request);
      fail(f, rerun, 2, { exit: 1 }, "--- flowryn: flake rerun 1 of 3\n(fail) held PRs [5000.00ms]\n");
      expect(route(f, NOW + 600_000)).toEqual([rerun.id]);
      expect(events(f.db, "verify.flake_rerun_failed")).toEqual([expect.objectContaining({ of: red.id, rerun: rerun.id, ran: true })]);
      expect(events(f.db, "verify.flake")).toEqual([]);
      expect(events(f.db, "verify.sent_back")).toEqual([expect.objectContaining({ verification: rerun.id, step: "flowryn:laws" })]);
      expect(f.run().state).toBe("running");
    });

    test("two laws failed by the same test are one failing test: it is rerun once", () => {
      const f = fixture(MANUAL);
      const { red } = redLaws(f, [...LONE, failedLaw("also held", { command: LAW_COMMAND, test: LAW_TEST })]);
      expect(events(f.db, "verify.flake_rerun")).toEqual([expect.objectContaining({ of: red.id, command: LAW_COMMAND, targets: [LAW_TEST], tests: [LAW_TEST] })]);
      expect(events(f.db, "verify.flake_refused")).toEqual([]);
      expect(events(f.db, "verify.sent_back")).toEqual([]);
    });

    test("one failed law test beside a law that failed another way earns no rerun", () => {
      const f = fixture(MANUAL);
      const { red } = redLaws(f, [...LONE, failedLaw("a new law needs Proven on")]);
      expect(events(f.db, "verify.flake_rerun")).toEqual([]);
      expect(events(f.db, "verify.flake_refused")).toEqual([expect.objectContaining({ of: red.id, tests: [LAW_TEST] })]);
    });

    test("no rerun for laws failed by two tests, or a law that failed without a test failing", () => {
      const two = fixture(MANUAL);
      const { red } = redLaws(two, [...LONE, failedLaw("other", { command: "bun test ./b.test.ts", test: "bun test b.test.ts" })]);
      expect(events(two.db, "verify.flake_rerun")).toEqual([]);
      expect(events(two.db, "verify.flake_refused")).toEqual([expect.objectContaining({ of: red.id, tests: [LAW_TEST, "bun test b.test.ts"] })]);
      expect(events(two.db, "verify.sent_back")).toEqual([expect.objectContaining({ verification: red.id })]);

      const plain = fixture(MANUAL);
      const { red: unproven } = redLaws(plain, [failedLaw("a new law needs Proven on")]);
      expect(events(plain.db, "verify.flake_rerun")).toEqual([]);
      expect(events(plain.db, "verify.flake_refused")).toEqual([]);
      expect(events(plain.db, "verify.sent_back")).toEqual([expect.objectContaining({ verification: unproven.id })]);
    });
  });
});

describe("a verify that failed only because main moved (docs/notes/2026-12-24-a-verify-that-62.md)", () => {
  const BEHIND = "make secrets-changed: HEAD lacks 6 commits of origin/main: git merge origin/main (never rebase), then rerun\n";
  const heads = Array.from({ length: 8 }, (_, i) => String(i + 3).repeat(40));

  /** The worker is busy past the wait for its turn to end, so the auto-merger's own merge of main is skipped. */
  function busy(f: Fixture): void {
    tx(f.db, () => f.db.query("UPDATE runs SET liveness = 'busy', worktree_path = ?1 WHERE id = 'r1'").run(f.root));
  }

  /** Deliver `head`, verify it, and fail its first step with `log`: the row after one auto-merge pass. */
  async function failAt(f: Fixture, auto: AutoMerger, head: string, log: string, at: number): Promise<AutoMergeRow> {
    redeliver(f, head, at);
    const v = verification(f, head, "auto");
    const row = verifying(f, head, v);
    fail(f, v, 0, { exit: 2 }, log);
    await auto.pass();
    return getAutoMerge(f.db, row.id)!;
  }

  const items = (f: Fixture) => [...openKinds(f.db, "auto_merge_held"), ...openKinds(f.db, "verify_failed")];

  test("a failure only behind main steers the worker to merge main, marked behind_base, with no leader item", async () => {
    const f = fixture(AUTO);
    busy(f);
    const { auto, kicks } = merger(f);
    const row = await failAt(f, auto, HEAD, BEHIND, NOW + 1);
    expect(row).toMatchObject({ state: "sent_back", reason: "behind_base" });
    expect(f.run().state).toBe("running");
    expect(kicks.length).toBe(1);
    expect(items(f)).toEqual([]);
    expect(events(f.db, "verify.sent_back")).toEqual([expect.objectContaining({ step: "bun test", head: HEAD, path: "auto_merge", auto_merge: row.id, behind_base: "main", base_merge: "the worker is busy" })]);
    expect(events(f.db, "verify.escalated")).toEqual([]);
  });

  test("past the task's cost cap a behind-main send-back is not held; a real failure is", async () => {
    const f = fixture(AUTO);
    busy(f);
    overCap(f);
    const { auto } = merger(f);
    expect(await failAt(f, auto, HEAD, BEHIND, NOW + 1)).toMatchObject({ state: "sent_back", reason: "behind_base" });
    expect(f.run()).toMatchObject({ state: "running", held_at: null });
    expect(openKinds(f.db, "cost_capped")).toEqual([]);
    expect(await failAt(f, auto, HEAD2, "FAIL a.test.ts\n", NOW + 2)).toMatchObject({ state: "sent_back", reason: "verify_failed" });
    expect(f.run().held_at).not.toBeNull();
    expect(openKinds(f.db, "cost_capped")).toHaveLength(1);
  });

  test("the merge-main steer says merge, never rebase, and echoes none of the step's output", async () => {
    const f = fixture(AUTO);
    busy(f);
    await failAt(f, merger(f).auto, HEAD, `secret-ish ghp_${"x".repeat(36)}\n${BEHIND}`, NOW + 1);
    const steer = stageNote(f.db);
    expect(steer).toContain("failed only because your branch is behind origin/main");
    expect(steer).toContain("git merge origin/main; never rebase or force-push)");
    expect(steer).toContain("rerun the tests your change touches");
    expect(steer).toContain("deliver again");
    expect(steer).toContain(`after ${MAX_BEHIND_BASE_STEERS} of these in a row your leader hears of it`);
    expect(steer).not.toContain("HEAD lacks");
    expect(steer).not.toContain("ghp_");
    expect(steer).not.toContain("## Premise");
  });

  test("behind main again at a new head is steered again, never held as a failed fix (a-withdrawn-consent-54)", async () => {
    const f = fixture(AUTO);
    busy(f);
    const { auto } = merger(f);
    await failAt(f, auto, HEAD, BEHIND, NOW + 1);
    const second = await failAt(f, auto, HEAD2, BEHIND, NOW + 2);
    expect(second).toMatchObject({ state: "sent_back", reason: "behind_base" });
    expect(items(f)).toEqual([]);
    expect(events(f.db, "verify.escalated")).toEqual([]);
    expect(events(f.db, "verify.sent_back").map((e) => e.behind_base)).toEqual(["main", "main"]);
  });

  test("merge-main steers count as no fix attempt: a real failure after one is a first send-back, even at the same head", async () => {
    const f = fixture(AUTO);
    busy(f);
    const { auto } = merger(f);
    await failAt(f, auto, HEAD, BEHIND, NOW + 1);
    // The worker redelivers the same head (it found nothing to merge yet): its real failure is a first send-back.
    const real = await failAt(f, auto, HEAD, "boom\n", NOW + 2);
    expect(real).toMatchObject({ state: "sent_back", reason: "verify_failed" });
    expect(stageNote(f.db)).toContain("step `bun test` exited 2");
    // Behind main after that real send-back of the same step: a steer, not the repeat question.
    const behind = await failAt(f, auto, HEAD2, BEHIND, NOW + 3);
    expect(behind).toMatchObject({ state: "sent_back", reason: "behind_base" });
    expect(items(f)).toEqual([]);
  });

  test("merge-main steers do not use up MAX_VERIFY_SEND_BACKS", async () => {
    const many = `[projects.web]\nverify = ${JSON.stringify(["s1", "s2", "s3", "s4"])}\nauto_merge = true\n`;
    const f = fixture(many);
    busy(f);
    const policy = verifyPolicyId({ steps: ["s1", "s2", "s3", "s4"], binary: null });
    const { auto } = merger(f);
    // Between real failures of s1, s2 and s3, main moves twice; s4's real failure is still the leader's only as the fourth real one.
    const plan: [number, string][] = [[0, "boom\n"], [0, BEHIND], [1, "boom\n"], [1, BEHIND], [2, "boom\n"]];
    for (const [i, [index, log]] of plan.entries()) {
      redeliver(f, heads[i]!, NOW + 100 + i);
      const v = tx(f.db, () =>
        insertVerification(f.db, { project_id: "web", pr_url: PR_URL, task_id: "t1", head_sha: heads[i]!, steps: initialSteps(["s1", "s2", "s3", "s4"]), policy_id: policy, dir: (id) => join(f.root, id), worktree: (id) => join(f.root, id, "wt"), project_path: "/p", source: "daemon", now: NOW + i }),
      );
      const row = verifying(f, heads[i]!, v);
      fail(f, v, index, { exit: 2 }, log);
      await auto.pass();
      expect(getAutoMerge(f.db, row.id)!.state).toBe("sent_back");
    }
    expect(events(f.db, "verify.sent_back").filter((e) => !e.behind_base).map((e) => e.step)).toEqual(["s1", "s2", "s3"]);
    expect(items(f)).toEqual([]);
  });

  test("the fourth behind-main failure in a row goes to the leader with a plain reason; that item starts a fresh count", async () => {
    const f = fixture(AUTO);
    busy(f);
    const { auto } = merger(f);
    for (let i = 0; i < MAX_BEHIND_BASE_STEERS; i++) expect(await failAt(f, auto, heads[i]!, BEHIND, NOW + 1 + i)).toMatchObject({ state: "sent_back", reason: "behind_base" });
    const held = await failAt(f, auto, heads[MAX_BEHIND_BASE_STEERS]!, BEHIND, NOW + 10);
    expect(held).toMatchObject({ state: "held", reason: "verify_failed" });
    expect(held.detail).toContain(`behind origin/main again after ${MAX_BEHIND_BASE_STEERS} merge-main send-backs in a row`);
    const [line, ...rest] = items(f);
    expect(rest).toEqual([]);
    expect(line).toContain("merge-main send-backs in a row");
    expect(line).not.toContain("failed again after its fix");
    expect(events(f.db, "verify.escalated")).toEqual([expect.not.objectContaining({ repeat: true })]);
    // The leader has it now; once the worker redelivers, the next behind-main failure is steered again.
    const again = await failAt(f, auto, heads[MAX_BEHIND_BASE_STEERS + 1]!, BEHIND, NOW + 11);
    expect(again).toMatchObject({ state: "sent_back", reason: "behind_base" });
  });

  test("a behind line naming another branch is real work: today's send-back with the step's tail", async () => {
    const f = fixture(AUTO);
    busy(f);
    const row = await failAt(f, merger(f).auto, HEAD, BEHIND.replaceAll("origin/main", "origin/develop"), NOW + 1);
    expect(row).toMatchObject({ state: "sent_back", reason: "verify_failed" });
    expect(stageNote(f.db)).toContain("step `bun test` exited 2. Its log:");
    expect(stageNote(f.db)).toContain("Its last lines:");
    expect(events(f.db, "verify.sent_back")).toEqual([expect.not.objectContaining({ behind_base: expect.anything() })]);
  });

  test("a passed verify between steers ends the streak", async () => {
    const f = fixture(AUTO);
    busy(f);
    const { auto } = merger(f);
    for (let i = 0; i < MAX_BEHIND_BASE_STEERS; i++) expect(await failAt(f, auto, heads[i]!, BEHIND, NOW + 1 + i)).toMatchObject({ state: "sent_back", reason: "behind_base" });
    pass(f, verification(f, heads[MAX_BEHIND_BASE_STEERS]!, "auto"));
    expect(await failAt(f, auto, heads[MAX_BEHIND_BASE_STEERS + 1]!, BEHIND, NOW + 10)).toMatchObject({ state: "sent_back", reason: "behind_base" });
    expect(items(f)).toEqual([]);
  });

  test("a passed light check before each redelivery does not end the streak: the fourth still goes to the leader", async () => {
    const f = fixture(AUTO);
    busy(f);
    const { auto } = merger(f);
    const lightCheck = (head: string) =>
      tx(f.db, () =>
        insertVerification(f.db, { project_id: "web", pr_url: "local:flowryn/t1", task_id: "t1", head_sha: head, steps: initialSteps(["oxlint"]), policy_id: verifyPolicyId({ steps: ["oxlint"], binary: null }), dir: (id) => join(f.root, id), worktree: (id) => join(f.root, id, "wt"), project_path: "/p", source: "daemon", now: NOW + ++started }),
      );
    for (let i = 0; i < MAX_BEHIND_BASE_STEERS; i++) {
      pass(f, lightCheck(heads[i]!));
      expect(await failAt(f, auto, heads[i]!, BEHIND, NOW + 1 + i)).toMatchObject({ state: "sent_back", reason: "behind_base" });
    }
    pass(f, lightCheck(heads[MAX_BEHIND_BASE_STEERS]!));
    expect(await failAt(f, auto, heads[MAX_BEHIND_BASE_STEERS]!, BEHIND, NOW + 10)).toMatchObject({ state: "held", reason: "verify_failed" });
    expect(items(f)).toHaveLength(1);
  });

  test("another run's steers for the same task do not count toward this run's streak", async () => {
    const f = fixture(AUTO);
    busy(f);
    const { auto } = merger(f);
    tx(f.db, () => {
      for (let i = 0; i < MAX_BEHIND_BASE_STEERS; i++) appendEvent(f.db, { source: "daemon", kind: "verify.sent_back", runId: "r0", taskId: "t1", payload: { step: "bun test", head: heads[i]!, behind_base: "main" }, ts: NOW + i });
    });
    expect(await failAt(f, auto, HEAD, BEHIND, NOW + 10)).toMatchObject({ state: "sent_back", reason: "behind_base" });
    expect(items(f)).toEqual([]);
  });

  test("a landing-queue project's auto-verify failing behind main keeps today's route: the daemon tried no merge", async () => {
    const f = fixture(`${AUTO}landing = "queue"\n`);
    busy(f);
    const row = await failAt(f, merger(f).auto, HEAD, BEHIND, NOW + 1);
    expect(row).toMatchObject({ state: "sent_back", reason: "verify_failed" });
    expect(stageNote(f.db)).toContain("step `bun test` exited 2. Its log:");
    expect(events(f.db, "verify.sent_back")[0]).not.toHaveProperty("behind_base");
  });

  test("a leader's own verify failing only behind main keeps today's route", () => {
    const f = fixture(MANUAL);
    const v = verification(f, HEAD, "cli");
    fail(f, v, 0, { exit: 2 }, BEHIND);
    expect(routeManualVerifies({ db: f.db, config: () => f.cfg, now: () => NOW + 500_000, log: () => {}, kickScheduler: () => {} })).toEqual([v.id]);
    expect(f.run().state).toBe("running");
    expect(stageNote(f.db)).toContain("step `bun test` exited 2. Its log:");
    expect(stageNote(f.db)).toContain("Its last lines:");
    const [sent] = events(f.db, "verify.sent_back");
    expect(sent).toMatchObject({ verification: v.id, path: "manual" });
    expect(sent).not.toHaveProperty("behind_base");
  });

  test("assumption: a behind-main gate step with rerun_failed earns no flake rerun, so the router is reached", async () => {
    const f = fixture(`[projects.web]\nverify = [{ run = "bun test", rerun_failed = "bun test {failed}" }, "oxlint"]\nauto_merge = true\n`);
    busy(f);
    const row = await failAt(f, merger(f).auto, HEAD, BEHIND, NOW + 1);
    expect(row).toMatchObject({ state: "sent_back", reason: "behind_base" });
    expect(events(f.db, "verify.flake_rerun")).toEqual([]);
  });
});

describe("the log tail a send-back carries", () => {
  test("control characters and a token are cleaned, and only the last 40 lines kept", () => {
    const dir = tempDir();
    const log = join(dir, "step.log");
    const lines = Array.from({ length: 60 }, (_, i) => `line ${i}`);
    writeFileSync(log, `${lines.join("\n")}\n\u001b[1mAuthorization: Bearer abc.def.ghi\u001b[0m\u0000\nkey AKIA${"A".repeat(16)} and sk-${"z".repeat(24)} and github_pat_${"q".repeat(30)}\n`);
    const tail = cleanTail(log);
    expect(tail.split("\n")).toHaveLength(40);
    // Matching control characters is the point.
    // oxlint-disable-next-line no-control-regex
    expect(tail).not.toMatch(/[\u0000-\u0008\u000b-\u001f]/);
    expect(tail).toContain("Bearer [redacted]");
    expect(tail).not.toContain("abc.def.ghi");
    expect(tail).not.toContain("AKIA");
    expect(tail).not.toContain("sk-zzz");
    expect(tail).not.toContain("github_pat_");
    expect(tail).not.toContain("line 21\n");
  });
});
