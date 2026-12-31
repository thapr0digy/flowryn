import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Args, HandlerCtx } from "../../src/api/verbs.ts";
import { composeBriefing } from "../../src/attention/briefing.ts";
import { TASK_CAPPED_KIND } from "../../src/cost/cap.ts";
import { migrate, openDb, tx, type Db } from "../../src/db/db.ts";
import { appendEvent } from "../../src/db/events.ts";
import { failureSignature } from "../../src/forge/failure-signature.ts";
import { GitHubForge } from "../../src/forge/github.ts";
import type { ChecksSummary, PullRequest } from "../../src/forge/types.ts";
import { recordDelivery } from "../../src/lifecycle/delivery.ts";
import { holdRun, releaseRun } from "../../src/lifecycle/hold.ts";
import { getRun, getRunWithPolicy } from "../../src/lifecycle/runs.ts";
import { sendBack } from "../../src/lifecycle/send-back.ts";
import { POLICY_VERBS } from "../../src/policy/verbs.ts";
import { applyPrObservation, RED_SENT_BACK_KIND, type Applied } from "../../src/reconcile/delivery.ts";
import { linkFix, settleSharedFailures, sharedFailureLines, type RedCheckFailure } from "../../src/reconcile/shared-failures.ts";
import { DeliveryWatcher } from "../../src/watch/delivery.ts";
import { recordMainCi } from "../../src/watch/main-ci.ts";
import { FakeGitHub } from "../helpers/fake-github.ts";

/**
 * A red check that is main's, not the PR's (docs/notes/2026-12-05-a-red-check-uq.md): two PRs red on the same
 * ui-check line neither touches make one shared failure and one fix item, and both are held instead of sent back;
 * when the fix lands both are sent back to merge origin/main. A PR with a red check of its own is sent back as before.
 */

const UI = "ui browser 1/8";
const POSTURE_LOG = "ui-check: 1 failure(s) over 40 screens:\n  /posture L13: heading overflows at 1440 (took 412ms)\n";
const OWN_LOG = "(fail) web/src/login.test.ts > signs in [3.10ms]\n";
/** A PR Validation title check's failure, the same on every PR whose title lacks the prefix. */
const TITLE_LOG = "##[error]PR title must start with a ticket key or [No ticket]\n##[error]Process completed with exit code 1.\n";
const ALL = { project: () => true, task: () => true };

let dir: string;
let db: Db;
let clock: number;

function failure(check: string, log: string, touched = false): RedCheckFailure {
  return { ...failureSignature(check, log)!, touched };
}

function head(task: string, n = 1): string {
  return `${task}${String(n)}`.padEnd(40, "a").replace(/[^0-9a-f]/g, "b");
}

/** One poll of a delivered PR: red on `red`, with the signatures its logs gave; `sendBackRed` as `[upkeep] send_back_red` (off unless asked). */
function observe(task: string, red: string[], failures: RedCheckFailure[], sha = head(task), carriedFrom?: string, pending: string[] = [], sendBackRed = false, onGitHub: Partial<PullRequest> = {}): Applied {
  const run = getRunWithPolicy(db, `r-${task}`)!;
  const url = `https://github.com/acme/web/pull/${task}`;
  const pr: PullRequest = { number: 1, url, title: `work ${task}`, state: "open", draft: false, headSha: sha, headRef: task, headRepo: "acme/web", baseRef: "main", mergeSha: null, mergedAt: null, mergeable: true, ...onGitHub };
  const state = red.length > 0 ? "red" : pending.length > 0 ? "pending" : "green";
  const checks: ChecksSummary = { state, checks: [...red.map((name) => ({ name, state: "red" as const, detail: "failure" })), ...pending.map((name) => ({ name, state: "pending" as const, detail: "in_progress" })), { name: "lint", state: "green", detail: "success" }] };
  const delivered = { kind: "pr" as const, ref: url, head: sha, at: clock - 60_000, ...(carriedFrom ? { carriedFrom } : {}) };
  const applied = tx(db, () => applyPrObservation(db, run, delivered, { pr, checks, failures }, new Set(), clock, { nudgeConflicts: false, sendBackRed }));
  clock += 1_000;
  return applied;
}

function openItems(kind: string): { task_id: string | null; line: string }[] {
  return db.query("SELECT task_id, line FROM items WHERE kind = ?1 AND state IN ('open','presented') ORDER BY opened_at, id").all(kind) as { task_id: string | null; line: string }[];
}

function sharedRows(): { id: number; state: string; fix_task: string | null; on_main: number }[] {
  return db.query("SELECT id, state, fix_task, on_main FROM shared_failures ORDER BY id").all() as { id: number; state: string; fix_task: string | null; on_main: number }[];
}

function eventCount(kind: string): number {
  return (db.query("SELECT COUNT(*) AS n FROM events WHERE kind = ?1").get(kind) as { n: number }).n;
}

function seedTask(task: string, state: string, stage: string): void {
  db.query("INSERT INTO task_policy (task_id, project_id, kind, delivery_mode, yolo, workflow, created_at) VALUES (?1, 'web', 'ship', 'direct-PR', 1, 'fix', ?2)").run(task, clock);
  db.query(
    `INSERT INTO runs (id, task_id, harness, harness_version, state, liveness, workflow, stage, worktree_path, branch, base_sha, token_hash, started_at, updated_at)
     VALUES (?1, ?2, 'claude', 'v', ?3, 'idle', 'fix', ?4, '/w', ?2, 's', ?1, ?5, ?5)`,
  ).run(`r-${task}`, task, state, stage, clock);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "fw-shared-failures-"));
  db = openDb(join(dir, "flowryn.db"));
  migrate(db);
  clock = 50_000_000;
  tx(db, () => {
    db.query("INSERT INTO projects (id, repo_url, path, default_branch, delivery_mode) VALUES ('web', 'u', '/p', 'main', 'direct-PR')").run();
    for (const task of ["a1", "b2", "c3"]) seedTask(task, "ready", "ship");
    seedTask("fix9", "running", "build");
  });
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("a red check two PRs share", () => {
  test("holds both PRs instead of sending them back, with one shared failure and one fix item; the fix landing sends both back to merge origin/main", () => {
    observe("a1", [UI], [failure(UI, POSTURE_LOG)]);
    // One PR alone is not evidence: it is red as any PR is.
    expect(openItems("checks_red").map((i) => i.task_id)).toEqual(["a1"]);
    expect(sharedRows()).toEqual([]);

    observe("b2", [UI], [failure(UI, POSTURE_LOG.replace("412ms", "388ms"))]);
    observe("a1", [UI], [failure(UI, POSTURE_LOG)]);
    expect(sharedRows()).toEqual([{ id: 1, state: "open", fix_task: null, on_main: 0 }]);
    expect(openItems("shared_failure")).toHaveLength(1);
    expect(openItems("shared_failure")[0]!.line).toContain("flowryn shared-failure link sf1 <task>");
    expect(openItems("checks_red")).toEqual([]);
    expect(openItems("checks_held").map((i) => i.task_id)).toEqual(["b2", "a1"]);
    for (const task of ["a1", "b2"]) {
      const run = getRun(db, `r-${task}`)!;
      expect(run.state).toBe("ready");
      expect(run.held_at).not.toBeNull();
      expect(run.held_reason).toContain("a fix for sf1 lands");
    }

    // Polling again changes nothing and opens nothing.
    const events = (db.query("SELECT COUNT(*) AS n FROM events").get() as { n: number }).n;
    observe("a1", [UI], [failure(UI, POSTURE_LOG)]);
    observe("b2", [UI], [failure(UI, POSTURE_LOG)]);
    expect((db.query("SELECT COUNT(*) AS n FROM events").get() as { n: number }).n).toBe(events);
    expect(openItems("shared_failure")).toHaveLength(1);

    tx(db, () => linkFix(db, 1, "fix9", "leader", clock));
    expect(openItems("shared_failure")).toEqual([]);
    expect(getRun(db, "r-a1")!.held_reason).toContain("resume when: task:fix9");
    expect(sharedFailureLines(db, ALL)).toEqual([`sf1 (web) ${UI}: /posture L13: heading overflows at 1440 (took <time>) · fix fix9 · held: b2, a1`]);
    const briefing = composeBriefing(db, { now: clock, ageMs: 0, session: null, morningHour: 8, markMorning: false }).text;
    expect(briefing).toContain("Shared red checks (1):");
    expect(briefing).not.toContain("Held by the leader");

    // Not landed yet: nothing is released.
    expect(tx(db, () => settleSharedFailures(db, [], clock))).toEqual([]);
    tx(db, () => db.query("UPDATE runs SET state = 'cleaned' WHERE id = 'r-fix9'").run());
    expect(tx(db, () => settleSharedFailures(db, [], clock)).toSorted()).toEqual(["r-a1", "r-b2"]);
    expect(sharedRows()[0]!.state).toBe("fixed");
    for (const task of ["a1", "b2"]) {
      const run = getRun(db, `r-${task}`)!;
      expect(run.held_at).toBeNull();
      expect(run.state).toBe("running");
      expect(run.stage_note).toContain("git merge origin/main");
      expect(run.stage_note).toContain(`let the failed checks (${UI}) run again`);
      expect(run.stage_note).toContain("never rebase or force-push)");
    }
    expect(eventCount("run.shared_released")).toBe(2);
    expect(openItems("checks_held")).toEqual([]);
    expect(sharedFailureLines(db, ALL)).toEqual([]);
  });

  test("the fix landing sends a held PR back to merge the project's own default branch, through the shared merge-main path", () => {
    db.query("UPDATE projects SET default_branch = 'master' WHERE id = 'web'").run();
    observe("a1", [UI], [failure(UI, POSTURE_LOG)]);
    observe("b2", [UI], [failure(UI, POSTURE_LOG)]);
    // The first PR is held at its next read, once the second made the failure shared.
    observe("a1", [UI], [failure(UI, POSTURE_LOG)]);
    tx(db, () => linkFix(db, 1, "fix9", "leader", clock));
    tx(db, () => db.query("UPDATE runs SET state = 'cleaned' WHERE id = 'r-fix9'").run());
    expect(tx(db, () => settleSharedFailures(db, [], clock)).toSorted()).toEqual(["r-a1", "r-b2"]);
    for (const task of ["a1", "b2"]) {
      const run = getRun(db, `r-${task}`)!;
      expect(run).toMatchObject({ held_at: null, state: "running" });
      expect(run.stage_note).toContain("origin/master");
      expect(run.stage_note).not.toContain("origin/main");
    }
  });

  test("a PR with a red check of its own besides the shared one is sent back as before", () => {
    observe("a1", [UI], [failure(UI, POSTURE_LOG)]);
    observe("b2", [UI], [failure(UI, POSTURE_LOG)]);
    observe("c3", [UI, "unit"], [failure(UI, POSTURE_LOG), failure("unit", OWN_LOG)]);
    expect(getRun(db, "r-c3")!.held_at).toBeNull();
    const red = openItems("checks_red").filter((i) => i.task_id === "c3");
    expect(red).toHaveLength(1);
    expect(red[0]!.line).toContain(`${UI} as main's sf1`);
    expect(openItems("shared_failure")).toHaveLength(1);
  });

  test("the linked fix's own PR red on the failures it fixes is not held on them: its red is its own, others stay held", () => {
    const unit = failure("unit", OWN_LOG);
    for (const task of ["a1", "b2"]) observe(task, [UI, "unit"], [failure(UI, POSTURE_LOG), unit]);
    observe("a1", [UI, "unit"], [failure(UI, POSTURE_LOG), unit]);
    expect(sharedRows().map((r) => r.id)).toEqual([1, 2]);
    tx(db, () => {
      linkFix(db, 1, "fix9", "leader", clock);
      linkFix(db, 2, "fix9", "leader", clock);
    });

    tx(db, () => db.query("UPDATE runs SET state = 'ready', stage = 'ship' WHERE id = 'r-fix9'").run());
    observe("fix9", [UI, "unit"], [failure(UI, POSTURE_LOG), unit]);
    expect(getRun(db, "r-fix9")!.held_at).toBeNull();
    expect(openItems("checks_held").map((i) => i.task_id)).not.toContain("fix9");
    const red = openItems("checks_red").filter((i) => i.task_id === "fix9");
    expect(red).toHaveLength(1);
    expect(red[0]!.line).not.toContain("as main's");
    for (const task of ["a1", "b2"]) expect(getRun(db, `r-${task}`)!.held_reason).toContain("resume when: task:fix9");
  });

  test("a PR already held when it is linked as the fix is released, and its next red read sends it back; the other stays held for it", () => {
    observe("a1", [UI], [failure(UI, POSTURE_LOG)]);
    observe("b2", [UI], [failure(UI, POSTURE_LOG)]);
    observe("a1", [UI], [failure(UI, POSTURE_LOG)]);
    expect(getRun(db, "r-a1")!.held_at).not.toBeNull();

    tx(db, () => linkFix(db, 1, "a1", "leader", clock));
    expect(getRun(db, "r-a1")!.held_at).toBeNull();
    expect(openItems("checks_held").map((i) => i.task_id)).toEqual(["b2"]);
    expect(getRun(db, "r-b2")!.held_reason).toContain("resume when: task:a1");

    expect(observe("a1", [UI], [failure(UI, POSTURE_LOG)], head("a1"), undefined, [], true).nudged).toBe(true);
    const run = getRun(db, "r-a1")!;
    expect(run.held_at).toBeNull();
    expect(run.state).toBe("running");
    expect(run.stage_note).toContain("has failing checks at");
    expect(eventCount(RED_SENT_BACK_KIND)).toBe(1);
    expect(getRun(db, "r-b2")!.held_at).not.toBeNull();
  });

  test("two PRs held for the same two failures, each linked as the fix of one, are both released and sent back; a third stays held", () => {
    const both = [failure(UI, POSTURE_LOG), failure("unit", OWN_LOG)];
    for (const task of ["a1", "b2", "c3", "a1"]) observe(task, [UI, "unit"], both);
    for (const task of ["a1", "b2", "c3"]) expect(getRun(db, `r-${task}`)!.held_at).not.toBeNull();
    tx(db, () => linkFix(db, 1, "a1", "leader", clock));
    expect(getRun(db, "r-a1")!.held_at).toBeNull();
    tx(db, () => linkFix(db, 2, "c3", "leader", clock));
    expect(getRun(db, "r-c3")!.held_at).toBeNull();
    for (const task of ["a1", "c3"]) {
      expect(observe(task, [UI, "unit"], both, head(task), undefined, [], true).nudged).toBe(true);
      expect(getRun(db, `r-${task}`)!.held_at).toBeNull();
      expect(getRun(db, `r-${task}`)!.state).toBe("running");
    }
    expect(openItems("checks_held").map((i) => i.task_id)).toEqual(["b2"]);
    expect(getRun(db, "r-b2")!.held_at).not.toBeNull();
  });

  test("a linked fix held for another failure is released once the check it fixes reads red too", () => {
    const both = [failure(UI, POSTURE_LOG), failure("unit", OWN_LOG)];
    for (const task of ["a1", "b2"]) observe(task, [UI, "unit"], both);
    tx(db, () => linkFix(db, 1, "c3", "leader", clock));
    observe("c3", ["unit"], [failure("unit", OWN_LOG)], head("c3"), undefined, [UI], true);
    expect(getRun(db, "r-c3")!.held_at).not.toBeNull();
    expect(tx(db, () => settleSharedFailures(db, [], clock))).toEqual([]);

    observe("c3", [UI, "unit"], both, head("c3"), undefined, [], true);
    expect(tx(db, () => settleSharedFailures(db, [], clock))).toEqual(["r-c3"]);
    expect(observe("c3", [UI, "unit"], both, head("c3"), undefined, [], true).nudged).toBe(true);
    expect(getRun(db, "r-c3")!.state).toBe("running");
  });

  test("a fix recorded as waiting on itself before this rule is released by the next settle, the others are not", () => {
    for (const task of ["a1", "b2", "a1"]) observe(task, [UI], [failure(UI, POSTURE_LOG)]);
    db.query("UPDATE shared_failures SET fix_task = 'a1' WHERE id = 1").run();
    expect(tx(db, () => settleSharedFailures(db, [], clock))).toEqual(["r-a1"]);
    expect(getRun(db, "r-a1")!.held_at).toBeNull();
    expect(getRun(db, "r-b2")!.held_at).not.toBeNull();
    expect(sharedRows()[0]!.state).toBe("open");
    expect(tx(db, () => settleSharedFailures(db, [], clock))).toEqual([]);
  });

  test("a red check with no readable signature is the PR's own", () => {
    observe("a1", [UI], [failure(UI, POSTURE_LOG)]);
    observe("b2", [UI], [failure(UI, POSTURE_LOG)]);
    observe("c3", [UI, "build"], [failure(UI, POSTURE_LOG)]);
    expect(getRun(db, "r-c3")!.held_at).toBeNull();
    expect(openItems("checks_red").map((i) => i.task_id)).toContain("c3");
  });

  test("PRs whose diffs touch the failing path never make it shared", () => {
    const log = "(fail) web/tests/posture.spec.ts > overflows\n";
    observe("a1", ["e2e"], [failure("e2e", log, true)]);
    observe("b2", ["e2e"], [failure("e2e", log, true)]);
    expect(sharedRows()).toEqual([]);
    expect(openItems("checks_red")).toHaveLength(2);
  });

  test("a hold the leader lifted is not put back at the same head", () => {
    observe("a1", [UI], [failure(UI, POSTURE_LOG)]);
    observe("b2", [UI], [failure(UI, POSTURE_LOG)]);
    expect(getRun(db, "r-b2")!.held_at).not.toBeNull();
    tx(db, () => releaseRun(db, getRunWithPolicy(db, "r-b2")!, "send it back anyway", "leader", clock));
    observe("b2", [UI], [failure(UI, POSTURE_LOG)]);
    expect(getRun(db, "r-b2")!.held_at).toBeNull();
    expect(openItems("checks_red").map((i) => i.task_id)).toContain("b2");
  });

  test("a hold the leader lifted is no longer a shared-failure hold: a later green read passes and the PR is not listed held", () => {
    observe("a1", [UI], [failure(UI, POSTURE_LOG)]);
    observe("b2", [UI], [failure(UI, POSTURE_LOG)]);
    observe("a1", [UI], [failure(UI, POSTURE_LOG)]);
    tx(db, () => releaseRun(db, getRunWithPolicy(db, "r-b2")!, "carry on", "leader", clock));
    expect(sharedFailureLines(db, ALL)[0]).toEndWith("held: a1");
    expect(() => observe("b2", [], [])).not.toThrow();
    expect(getRun(db, "r-b2")!.held_at).toBeNull();
    expect(eventCount("run.released")).toBe(1);
  });

  test("a PR's signature from an old head no longer counts once that check is red at a new head without one", () => {
    observe("a1", [UI], [failure(UI, POSTURE_LOG)]);
    observe("a1", [UI], [], head("a1", 2));
    observe("b2", [UI], [failure(UI, POSTURE_LOG)]);
    expect(sharedRows()).toEqual([]);
    expect(getRun(db, "r-b2")!.held_at).toBeNull();
    expect(openItems("checks_red").map((i) => i.task_id)).toContain("b2");
  });

  test("a held PR read green again is released with nothing to redo", () => {
    observe("a1", [UI], [failure(UI, POSTURE_LOG)]);
    observe("b2", [UI], [failure(UI, POSTURE_LOG)]);
    observe("a1", [UI], [failure(UI, POSTURE_LOG)]);
    observe("b2", [], []);
    const run = getRun(db, "r-b2")!;
    expect(run.held_at).toBeNull();
    expect(run.state).toBe("ready");
    expect(openItems("checks_held").map((i) => i.task_id)).toEqual(["a1"]);
  });

  test("a held PR raises its held item once per cause: a dismissal sticks, a fix link raises one more, a new head another", () => {
    const heldItems = () => db.query("SELECT state, resolved_by FROM items WHERE kind = 'checks_held' AND task_id = 'b2' ORDER BY opened_at, id").all() as { state: string; resolved_by: string | null }[];
    observe("a1", [UI], [failure(UI, POSTURE_LOG)]);
    observe("b2", [UI], [failure(UI, POSTURE_LOG)]);
    observe("b2", [UI], [failure(UI, POSTURE_LOG)]);
    expect(heldItems()).toEqual([{ state: "open", resolved_by: null }]);

    // The leader dismisses it; the same head and red set, pass after pass, raise nothing and log nothing.
    dismiss("b2", "checks_held");
    const held = eventCount("pr.checks_shared");
    observe("b2", [UI], [failure(UI, POSTURE_LOG)]);
    observe("b2", [UI], [failure(UI, POSTURE_LOG)]);
    expect(heldItems()).toHaveLength(1);
    expect(eventCount("pr.checks_shared")).toBe(held);

    // Linking the fix changes what it waits for: one more item, then silence again.
    tx(db, () => linkFix(db, 1, "fix9", "leader", clock));
    observe("b2", [UI], [failure(UI, POSTURE_LOG)]);
    observe("b2", [UI], [failure(UI, POSTURE_LOG)]);
    expect(heldItems().map((i) => i.state)).toEqual(["dismissed", "open"]);
    expect(openItems("checks_held").find((i) => i.task_id === "b2")!.line).toContain("fix: fix9");

    // A new head red the same way replaces it.
    observe("b2", [UI], [failure(UI, POSTURE_LOG)], head("b2", 2));
    expect(heldItems()).toEqual([
      { state: "dismissed", resolved_by: "dismissed by leader" },
      { state: "resolved", resolved_by: "new head" },
      { state: "open", resolved_by: null },
    ]);
    expect(getRun(db, "r-b2")!.held_at).not.toBeNull();
  });
});

/** The incident of 2026-12-10: a1 and b2 make sf1; c3, held by the leader then, is red at its old head too; fix9 lands. */
function landFixWithLeaderHeldPr(): void {
  tx(db, () => holdRun(db, getRunWithPolicy(db, "r-c3")!, "waiting on review", "leader", clock, { steer: false }));
  observe("a1", [UI], [failure(UI, POSTURE_LOG)]);
  observe("b2", [UI], [failure(UI, POSTURE_LOG)]);
  observe("a1", [UI], [failure(UI, POSTURE_LOG)]);
  observe("c3", [UI], [failure(UI, POSTURE_LOG)]);
  tx(db, () => linkFix(db, 1, "fix9", "leader", clock));
  tx(db, () => db.query("UPDATE runs SET state = 'cleaned' WHERE id = 'r-fix9'").run());
  expect(tx(db, () => settleSharedFailures(db, [], clock)).toSorted()).toEqual(["r-a1", "r-b2"]);
  clock += 1_000;
  tx(db, () => releaseRun(db, getRunWithPolicy(db, "r-c3")!, "carry on", "leader", clock, { steer: false }));
}

/** The task's send-backs to merge origin/main for a fixed shared failure. */
function releasedFor(task: string): { via: string | null; head: string | null }[] {
  return db.query("SELECT json_extract(payload, '$.via') AS via, json_extract(payload, '$.head') AS head FROM events WHERE kind = 'run.shared_released' AND task_id = ?1 ORDER BY seq").all(task) as {
    via: string | null;
    head: string | null;
  }[];
}

describe("after a shared failure's fix lands", () => {
  const E2E_LOG = "(fail) web/tests/checkout.spec.ts > pays\n";

  test("a PR red at a head seen before the fix landed opens no new shared failure and is sent back once to merge origin/main", () => {
    landFixWithLeaderHeldPr();
    observe("c3", [UI], [failure(UI, POSTURE_LOG)]);
    expect(sharedRows()).toEqual([{ id: 1, state: "fixed", fix_task: "fix9", on_main: 0 }]);
    const run = getRun(db, "r-c3")!;
    expect(run.held_at).toBeNull();
    expect(run.state).toBe("running");
    expect(run.stage_note).toContain("git merge origin/main");
    expect(run.stage_note).toContain("never rebase or force-push)");
    expect(releasedFor("c3")).toEqual([{ via: "needs_main", head: head("c3") }]);
    expect(openItems("shared_failure")).toEqual([]);
    expect(openItems("checks_held")).toEqual([]);
    expect(openItems("checks_red")).toEqual([]);
  });

  test("delivered again red at the same head, the PR is the leader's: checks_red, no second send-back", () => {
    landFixWithLeaderHeldPr();
    observe("c3", [UI], [failure(UI, POSTURE_LOG)]);
    tx(db, () => db.query("UPDATE runs SET state = 'ready' WHERE id = 'r-c3'").run());
    observe("c3", [UI], [failure(UI, POSTURE_LOG)]);
    expect(releasedFor("c3")).toHaveLength(1);
    expect(openItems("checks_red").map((i) => i.task_id)).toEqual(["c3"]);
    expect(sharedRows()).toHaveLength(1);
  });

  test("the fix-landing send-back counts as the once: a released PR polled red at its old head is the leader's", () => {
    landFixWithLeaderHeldPr();
    expect(releasedFor("a1")).toEqual([{ via: null, head: head("a1") }]);
    tx(db, () => db.query("UPDATE runs SET state = 'ready' WHERE id = 'r-a1'").run());
    observe("a1", [UI], [failure(UI, POSTURE_LOG)]);
    expect(releasedFor("a1")).toHaveLength(1);
    expect(openItems("checks_red").map((i) => i.task_id)).toEqual(["a1"]);
    expect(sharedRows()).toHaveLength(1);
  });

  test("PR heads first seen after the fix still failing the same way open a new shared failure; stale heads do not count toward it", () => {
    landFixWithLeaderHeldPr();
    tx(db, () => db.query("UPDATE runs SET state = 'ready' WHERE id IN ('r-a1', 'r-b2')").run());
    // One fresh head beside two stale ones is not evidence.
    observe("a1", [UI], [failure(UI, POSTURE_LOG)], head("a1", 2));
    expect(sharedRows()).toHaveLength(1);
    expect(openItems("checks_red").map((i) => i.task_id)).toEqual(["a1"]);
    observe("b2", [UI], [failure(UI, POSTURE_LOG)], head("b2", 2));
    expect(sharedRows()).toEqual([
      { id: 1, state: "fixed", fix_task: "fix9", on_main: 0 },
      { id: 2, state: "open", fix_task: null, on_main: 0 },
    ]);
    expect(getRun(db, "r-b2")!.held_at).not.toBeNull();
    expect(openItems("shared_failure")).toHaveLength(1);
  });

  test("a different failing check after the fix opens a new shared failure at the old heads", () => {
    landFixWithLeaderHeldPr();
    tx(db, () => db.query("UPDATE runs SET state = 'ready' WHERE id IN ('r-a1', 'r-b2')").run());
    observe("a1", ["e2e"], [failure("e2e", E2E_LOG)]);
    observe("b2", ["e2e"], [failure("e2e", E2E_LOG)]);
    expect(sharedRows().map((r) => r.state)).toEqual(["fixed", "open"]);
    expect(getRun(db, "r-b2")!.held_at).not.toBeNull();
  });
});

describe("through the delivery watcher and a fake GitHub", () => {
  const MIN = 60_000;
  let fake: FakeGitHub;
  let forge: GitHubForge;

  beforeEach(async () => {
    fake = await FakeGitHub.start();
    fake.addRepo("acme", "web");
    forge = new GitHubForge({ apiUrl: fake.apiUrl, webUrl: fake.webUrl, token: async () => "t0ken" });
    for (const [n, task, extra] of [[1, "a1", null], [2, "b2", null], [3, "c3", "unit"]] as const) {
      const sha = head(task);
      fake.addPr("acme/web", { number: n, headRef: task, headSha: sha, files: [`src/${task}.ts`] });
      fake.setChecks("acme/web", sha, [
        { name: UI, state: "red", log: `2026-12-05T10:00:0${n}.1Z ${POSTURE_LOG.replace("412ms", `${400 + n}ms`).replace("\n  ", `\n2026-12-05T10:00:0${n}.2Z   `)}` },
        ...(extra ? [{ name: extra, state: "red" as const, log: OWN_LOG }] : []),
        { name: "lint", state: "green" as const },
      ]);
      tx(db, () => db.query("UPDATE runs SET state = 'running', stage_state = 'done' WHERE task_id = ?1").run(task));
      const pr = await forge.pull({ owner: "acme", repo: "web", number: n });
      tx(db, () => recordDelivery(db, getRunWithPolicy(db, `r-${task}`)!, { kind: "pr", pr, checks: null, url: fake.prUrl("acme/web", n) }, "socket", clock));
    }
  });

  afterEach(async () => {
    await fake.stop();
  });

  function watcher(sendBackRed = false): DeliveryWatcher {
    return new DeliveryWatcher({
      sendBackRed: () => sendBackRed,
      db,
      forge: () => forge,
      webUrl: () => fake.webUrl,
      git: async () => ({ code: 0, stdout: "", stderr: "" }),
      noMistakes: () => null,
      nmTimeoutMs: () => 5_000,
      validationStuckMs: () => 30 * MIN,
      pollMs: () => MIN,
      ciWaitAlertMin: () => 0,
      inFlight: new Set(),
      cleanup: () => {},
      nudgeConflicts: () => false,
      kickScheduler: () => {},
      steerReviews: () => true,
      log: () => {},
      now: () => clock,
    });
  }

  test("two PRs red on the same ui-check line are held, a third with its own failure is sent back; the fix landing releases the two", async () => {
    const w = watcher();
    await w.pass();
    clock += MIN;
    await w.pass();
    expect(sharedRows()).toEqual([{ id: 1, state: "open", fix_task: null, on_main: 0 }]);
    expect(openItems("shared_failure")).toHaveLength(1);
    expect(openItems("checks_held").map((i) => i.task_id).toSorted()).toEqual(["a1", "b2"]);
    expect(openItems("checks_red").map((i) => i.task_id)).toEqual(["c3"]);
    expect(getRun(db, "r-c3")!.held_at).toBeNull();
    // The token went to the API only: no signed log URL was read with it.
    expect(fake.logReads.length).toBeGreaterThanOrEqual(4);
    expect(fake.logReads.every((r) => r.authorization === null)).toBe(true);

    tx(db, () => linkFix(db, 1, "fix9", "leader", clock));
    tx(db, () => db.query("UPDATE runs SET state = 'cleaned' WHERE id = 'r-fix9'").run());
    clock += MIN;
    await w.pass();
    expect(sharedRows()[0]!.state).toBe("fixed");
    for (const task of ["a1", "b2"]) {
      const run = getRun(db, `r-${task}`)!;
      expect(run.held_at).toBeNull();
      expect(run.state).toBe("running");
      expect(run.stage_note).toContain("git merge origin/main");
    }
    // Holding and releasing never merged anything.
    expect(fake.count("PUT", "/merge")).toBe(0);
  });

  test("two PRs red only on a pull_request_target title check that main never runs are not shared: both go back as their own red", async () => {
    for (const task of ["a1", "b2"]) fake.setChecks("acme/web", head(task), [{ name: "pr-title", state: "red", event: "pull_request_target", log: TITLE_LOG }, { name: "lint", state: "green" }]);
    fake.setChecks("acme/web", head("c3"), [{ name: "lint", state: "green" }]);
    const w = watcher(true);
    await w.pass();
    clock += MIN;
    await w.pass();
    expect(sharedRows()).toEqual([]);
    expect(openItems("checks_held")).toEqual([]);
    expect(openItems("shared_failure")).toEqual([]);
    expect(eventCount(RED_SENT_BACK_KIND)).toBe(2);
    expect(openItems("checks_sent_back").map((i) => i.task_id).toSorted()).toEqual(["a1", "b2"]);
    for (const task of ["a1", "b2"]) {
      const run = getRun(db, `r-${task}`)!;
      expect(run.held_at).toBeNull();
      expect(run.stage_note).toContain("has failing checks at");
      expect(run.stage_note).toContain("pr-title");
    }
    // Its red is the PR's own whatever its log says, so no log was read for it.
    expect(fake.logReads).toEqual([]);
  });

  test("a pull_request_target check beside a shared pull_request one: the PR is not held and its checks_red names the shared one as main's", async () => {
    fake.setChecks("acme/web", head("c3"), [
      { name: UI, state: "red", log: POSTURE_LOG },
      { name: "pr-title", state: "red", event: "pull_request_target", log: TITLE_LOG },
    ]);
    const w = watcher();
    await w.pass();
    clock += MIN;
    await w.pass();
    expect(sharedRows()).toEqual([{ id: 1, state: "open", fix_task: null, on_main: 0 }]);
    expect(openItems("checks_held").map((i) => i.task_id).toSorted()).toEqual(["a1", "b2"]);
    expect(getRun(db, "r-c3")!.held_at).toBeNull();
    const [red] = openItems("checks_red");
    expect(red?.task_id).toBe("c3");
    expect(red?.line).toContain(`${UI} as main's sf1`);
    expect(red?.line).toContain("pr-title");
    expect(red?.line).not.toContain("pr-title as main's");
  });

  test("the run list unreadable: no red check of a workflow run is shared that pass, so a pull_request_target one never holds two PRs", async () => {
    for (const task of ["a1", "b2"]) fake.setChecks("acme/web", head(task), [{ name: "pr-title", state: "red", event: "pull_request_target", log: TITLE_LOG }]);
    fake.setChecks("acme/web", head("c3"), [{ name: "lint", state: "green" }]);
    fake.runsDown = true;
    const w = watcher(true);
    await w.pass();
    fake.runsDown = false;
    clock += MIN;
    await w.pass();
    expect(sharedRows()).toEqual([]);
    expect(openItems("checks_held")).toEqual([]);
    expect(openItems("checks_sent_back").map((i) => i.task_id).toSorted()).toEqual(["a1", "b2"]);
    for (const task of ["a1", "b2"]) expect(getRun(db, `r-${task}`)!.held_at).toBeNull();
    expect(fake.logReads).toEqual([]);
  });

  test("the run list unreadable once: that pass's verdict is not kept, so the next pass asks GitHub again and then keeps its answer", async () => {
    fake.setChecks("acme/web", head("a1"), [{ name: "pr-title", state: "red", event: "pull_request_target", log: TITLE_LOG }]);
    for (const task of ["b2", "c3"]) fake.setChecks("acme/web", head(task), [{ name: "lint", state: "green" }]);
    const runReads = () => fake.count("GET", "/actions/runs");
    fake.runsDown = true;
    const w = watcher();
    await w.pass();
    const failed = runReads();
    expect(failed).toBeGreaterThan(0);
    fake.runsDown = false;
    clock += MIN;
    await w.pass();
    expect(runReads()).toBe(failed + 1);
    clock += MIN;
    await w.pass();
    expect(runReads()).toBe(failed + 1);
  });

  test("send_back_red: a pass while a check runs sends nothing back but tells the leader; the next pass after it finishes sends the ship back once", async () => {
    for (const task of ["a1", "b2"]) fake.setChecks("acme/web", head(task), [{ name: "lint", state: "green" }]);
    const running = [{ name: "unit", state: "red" as const, log: OWN_LOG }, { name: "e2e", state: "pending" as const }];
    fake.setChecks("acme/web", head("c3"), running);
    const w = watcher(true);
    await w.pass();
    expect(getRun(db, "r-c3")!.state).toBe("ready");
    expect(eventCount(RED_SENT_BACK_KIND)).toBe(0);
    expect(openItems("checks_red").map((i) => i.task_id)).toEqual(["c3"]);

    // One poll later, not five: a red read with a check still running is read again.
    fake.setChecks("acme/web", head("c3"), [running[0]!, { name: "e2e", state: "green" }]);
    clock += MIN;
    await w.pass();
    expect(getRun(db, "r-c3")!.state).toBe("running");
    expect(getRun(db, "r-c3")!.stage_note).toContain("has failing checks at");
    expect(eventCount(RED_SENT_BACK_KIND)).toBe(1);
    for (const task of ["a1", "b2"]) expect(getRun(db, `r-${task}`)!.state).toBe("ready");
    expect(openItems("checks_red")).toEqual([]);

    clock += MIN;
    await w.pass();
    expect(eventCount(RED_SENT_BACK_KIND)).toBe(1);
  });
});

/** One settled read of web's main at `at`, red on the posture line or green. */
function readMain(state: "red" | "green", at: string): void {
  const summary: ChecksSummary = { state, headSha: at, checks: [{ name: UI, state, detail: state === "red" ? "failure" : "success", id: at.charCodeAt(0) }] };
  tx(db, () => recordMainCi(db, { id: "web", default_branch: "main" }, summary, clock, state === "red" ? [failureSignature(UI, POSTURE_LOG)!] : []));
  clock += 1_000;
}

/** The leader's `flowryn dismiss` of a task's open checks_red item, as src/attention/verbs.ts writes it. */
function dismiss(task: string, kind = "checks_red"): void {
  db.query("UPDATE items SET state = 'dismissed', resolved_by = 'dismissed by leader', resolved_at = ?2 WHERE kind = ?3 AND task_id = ?1 AND state IN ('open','presented')").run(task, clock, kind);
}

function itemStates(task: string): { state: string; resolved_by: string | null }[] {
  return db.query("SELECT state, resolved_by FROM items WHERE kind = 'checks_red' AND task_id = ?1 ORDER BY opened_at, id").all(task) as { state: string; resolved_by: string | null }[];
}

/** The leader's `flowryn hold`. */
function hold(task: string): void {
  tx(db, () => holdRun(db, getRun(db, `r-${task}`)!, "resume when: task:fix9 lands", "leader", clock));
}

/**
 * A PR's own red checks (docs/notes/2026-12-10-a-held-task-bz.md): one item per head and failing set, a dismissal
 * sticks while the head, the set and the hold are unchanged, and a held task raises none until it is released.
 */
describe("a PR's own red checks", () => {
  test("same head and checks after a dismiss raise nothing", () => {
    observe("a1", ["unit"], []);
    expect(openItems("checks_red").map((i) => i.task_id)).toEqual(["a1"]);
    dismiss("a1");
    observe("a1", ["unit"], []);
    observe("a1", ["unit"], []);
    expect(openItems("checks_red")).toEqual([]);
    expect(eventCount("pr.checks_red")).toBe(1);
  });

  test("an open item is kept at the same head, and a set that only shrinks keeps it", () => {
    observe("a1", ["unit", "e2e"], []);
    observe("a1", ["unit", "e2e"], []);
    observe("a1", ["unit"], []);
    expect(itemStates("a1")).toEqual([{ state: "open", resolved_by: null }]);
  });

  test("a new failing check or a new head raises again after a dismiss", () => {
    observe("a1", ["unit"], []);
    dismiss("a1");
    observe("a1", ["unit", "e2e"], []);
    expect(openItems("checks_red")[0]!.line).toContain("unit, e2e");
    observe("a1", ["unit", "e2e"], [], head("a1", 2));
    expect(itemStates("a1")).toEqual([
      { state: "dismissed", resolved_by: "dismissed by leader" },
      { state: "resolved", resolved_by: "new head" },
      { state: "open", resolved_by: null },
    ]);
  });

  test("checks read green, then red again at the same head, raise again", () => {
    observe("a1", ["unit"], []);
    observe("a1", [], []);
    observe("a1", ["unit"], []);
    expect(itemStates("a1").map((i) => i.state)).toEqual(["resolved", "open"]);
  });

  test("a green read ends a dismissal: red again at the same head raises one item", () => {
    observe("a1", ["unit"], []);
    dismiss("a1");
    observe("a1", [], []);
    observe("a1", [], []);
    observe("a1", ["unit"], []);
    observe("a1", ["unit"], []);
    expect(itemStates("a1").map((i) => i.state)).toEqual(["dismissed", "open"]);
    expect(eventCount("pr.checks_green")).toBe(1);
  });

  test("a held task raises no item, and holding it resolves the open one", () => {
    observe("a1", ["lint"], []);
    hold("a1");
    expect(itemStates("a1")).toEqual([{ state: "resolved", resolved_by: "run.held" }]);
    observe("a1", ["lint"], []);
    observe("a1", ["lint"], [], head("a1", 2));
    expect(openItems("checks_red")).toEqual([]);
  });

  test("a PR held for main's shared failure still raises a red check of its own", () => {
    observe("a1", [UI], [failure(UI, POSTURE_LOG)]);
    observe("b2", [UI], [failure(UI, POSTURE_LOG)]);
    expect(getRun(db, "r-b2")!.held_at).not.toBeNull();
    observe("b2", [UI, "unit"], [failure(UI, POSTURE_LOG), failure("unit", OWN_LOG)], head("b2", 2));
    expect(openItems("checks_red").map((i) => i.task_id)).toContain("b2");
  });

  test("releasing the hold looks again: the same red raises once, even after a dismiss", () => {
    observe("a1", ["lint"], []);
    dismiss("a1");
    hold("a1");
    tx(db, () => releaseRun(db, getRun(db, "r-a1")!, "carry on", "leader", clock));
    observe("a1", ["lint"], []);
    observe("a1", ["lint"], []);
    expect(itemStates("a1").map((i) => i.state)).toEqual(["dismissed", "open"]);
  });
});

describe("a red check on main", () => {
  const sha = "d".repeat(40);

  test("one PR red the same way is held at once; main reading green again releases it", () => {
    readMain("red", sha);
    observe("a1", [UI], [failure(UI, POSTURE_LOG)]);
    expect(sharedRows()).toEqual([{ id: 1, state: "open", fix_task: null, on_main: 1 }]);
    expect(getRun(db, "r-a1")!.held_at).not.toBeNull();
    expect(openItems("checks_red")).toEqual([]);
    expect(openItems("shared_failure")[0]!.line).toContain("on web main");

    readMain("green", "e".repeat(40));
    expect(tx(db, () => settleSharedFailures(db, [], clock))).toEqual(["r-a1"]);
    expect(getRun(db, "r-a1")!.stage_note).toContain("main read green at eeeeeeee");
  });

  test("a PR red in another way than main is sent back", () => {
    readMain("red", sha);
    observe("a1", ["unit"], [failure("unit", OWN_LOG)]);
    expect(getRun(db, "r-a1")!.held_at).toBeNull();
    expect(sharedRows()).toEqual([]);
  });
});

/**
 * Two strikes (docs/notes/2026-12-14-two-strikes-the-ez.md): a PR whose checks fail the same way at two heads in a row
 * is held with one failed_twice item instead of a checks_red item the leader would send back a third time.
 */
const OTHER_LOG = "(fail) web/src/login.test.ts > signs out [1.20ms]\n";

/** The `unit` check's signature from its log. */
function own(log = OWN_LOG): RedCheckFailure[] {
  return [failure("unit", log)];
}

/** The leader's `flowryn decline <task> --body-file -`, through the verb. */
function decline(task: string, words: string): void {
  const verb = POLICY_VERBS.find((v) => v.name === "decline")!;
  const ctx = { db, now: () => clock, caller: { role: "leader" } } as unknown as HandlerCtx;
  tx(db, () => verb.apply!(ctx, { task, body: words } as Args, undefined));
  clock += 1_000;
}

/** The worker delivered again: the run is ready at its new head. */
function redelivered(task: string): void {
  tx(db, () => db.query("UPDATE runs SET state = 'ready' WHERE id = ?1").run(`r-${task}`));
}

/** Who holds the task's run now (the newest run.held's `by`), or null when it is not held. */
function heldBy(task: string): string | null {
  const row = db.query("SELECT json_extract(payload, '$.by') AS by FROM events WHERE run_id = ?1 AND kind = 'run.held' ORDER BY seq DESC LIMIT 1").get(`r-${task}`) as { by: string } | null;
  return getRun(db, `r-${task}`)!.held_at === null ? null : (row?.by ?? null);
}

/** The cost pass found the task past its cap. */
function overCap(task: string): void {
  tx(db, () => appendEvent(db, { source: "daemon", kind: TASK_CAPPED_KIND, taskId: task, payload: { usd: 31, cap: 30 }, ts: clock }));
}

/** The counted send-back of a delivery whose verify failed; whether it was held at the cost cap. */
function verifySendBack(task: string): boolean {
  const send = { text: "Fix the failing test.", feedback: "verify v1 failed", why: "verify v1 failed", event: { source: "daemon" as const, kind: "verify.sent_back", payload: {} } };
  return tx(db, () => sendBack(db, getRunWithPolicy(db, `r-${task}`)!, send, clock)).held;
}

describe("two strikes on a PR's own red checks", () => {
  test("the same failure at a second head holds the run with one item naming both heads, and no checks_red", () => {
    observe("a1", ["unit"], own());
    expect(openItems("checks_red").map((i) => i.task_id)).toEqual(["a1"]);
    observe("a1", ["unit"], own(OWN_LOG.replace("3.10ms", "2.70ms")), head("a1", 2));
    expect(heldBy("a1")).toBe("two-strikes");
    expect(getRun(db, "r-a1")!.state).toBe("ready");
    expect(openItems("checks_red")).toEqual([]);
    const items = openItems("failed_twice");
    expect(items).toHaveLength(1);
    expect(items[0]!.line).toContain(`at ${head("a1").slice(0, 8)}, then ${head("a1", 2).slice(0, 8)}; what assumption did both fixes share?`);
    expect(items[0]!.line).toContain("unit: fail web/src/login.test.ts > signs in");
    expect(items[0]!.line).toContain("flowryn decline a1 --body-file -");
    expect(eventCount("pr.checks_twice")).toBe(1);

    // Polling the held PR again raises nothing more.
    observe("a1", ["unit"], own(), head("a1", 2));
    expect(openItems("failed_twice")).toHaveLength(1);
    expect(openItems("checks_red")).toEqual([]);
    expect(eventCount("pr.checks_twice")).toBe(1);
  });

  test("a different second failure is red as before: checks_red, no hold", () => {
    observe("a1", ["unit"], own());
    observe("a1", ["unit"], own(OTHER_LOG), head("a1", 2));
    expect(heldBy("a1")).toBeNull();
    expect(openItems("checks_red").map((i) => i.task_id)).toEqual(["a1"]);
    expect(openItems("failed_twice")).toEqual([]);
  });

  test("another red check beside the same one is a different failure", () => {
    observe("a1", ["unit"], own());
    observe("a1", ["unit", "e2e"], [...own(), failure("e2e", "(fail) web/tests/checkout.spec.ts > pays\n")], head("a1", 2));
    expect(heldBy("a1")).toBeNull();
    expect(openItems("checks_red")).toHaveLength(1);
  });

  test("a green read between the two red heads is no repeat", () => {
    observe("a1", ["unit"], own());
    observe("a1", [], [], head("a1", 2));
    observe("a1", ["unit"], own(), head("a1", 3));
    expect(heldBy("a1")).toBeNull();
    expect(openItems("checks_red")).toHaveLength(1);
  });

  test("the daemon's carry of the head (a clean merge of main) is not a second try", () => {
    observe("a1", ["unit"], own());
    observe("a1", ["unit"], own(), head("a1", 2), head("a1"));
    expect(heldBy("a1")).toBeNull();
    expect(openItems("checks_red")).toHaveLength(1);
  });

  test("a red check with no signature at either head is not comparable: checks_red as before", () => {
    observe("a1", ["unit"], []);
    observe("a1", ["unit"], [], head("a1", 2));
    expect(heldBy("a1")).toBeNull();
    observe("a1", ["unit"], own(), head("a1", 3));
    expect(heldBy("a1")).toBeNull();
    expect(openItems("checks_red")).toHaveLength(1);
  });

  test("a previous head also red on a check with no signature is not comparable: fixing it is progress, not a repeat", () => {
    observe("a1", ["unit", "vercel"], own());
    observe("a1", ["unit"], own(), head("a1", 2));
    expect(heldBy("a1")).toBeNull();
    expect(openItems("failed_twice")).toEqual([]);
    expect(openItems("checks_red").map((i) => i.task_id)).toEqual(["a1"]);
  });

  test("a check with no signature that turns red at the previous head on a later poll still counts there", () => {
    observe("a1", ["unit"], own());
    observe("a1", ["unit", "vercel"], own());
    observe("a1", ["unit"], own(), head("a1", 2));
    expect(heldBy("a1")).toBeNull();
    expect(openItems("failed_twice")).toEqual([]);
  });

  test("a second head read red while another check is still pending is not a strike yet; its settled read is", () => {
    observe("a1", ["unit"], own());
    observe("a1", ["unit"], own(), head("a1", 2), undefined, ["e2e"]);
    expect(heldBy("a1")).toBeNull();
    expect(openItems("failed_twice")).toEqual([]);
    observe("a1", ["unit", "e2e"], [...own(), failure("e2e", "(fail) web/tests/checkout.spec.ts > pays\n")], head("a1", 2));
    expect(heldBy("a1")).toBeNull();
    expect(openItems("checks_red")).toHaveLength(1);
  });

  test("a previous head last read while a check was still pending (sent back early) is compared by its known red", () => {
    observe("a1", ["unit"], own(), head("a1"), undefined, ["e2e"]);
    observe("a1", ["unit"], own(), head("a1", 2));
    expect(heldBy("a1")).toBe("two-strikes");
    expect(openItems("failed_twice")).toHaveLength(1);
  });

  test("a pending check that settles green at the second head makes the read a strike", () => {
    observe("a1", ["unit"], own());
    observe("a1", ["unit"], own(), head("a1", 2), undefined, ["e2e"]);
    observe("a1", ["unit"], own(), head("a1", 2));
    expect(heldBy("a1")).toBe("two-strikes");
    expect(openItems("failed_twice")).toHaveLength(1);
  });

  test("a green re-run while held lifts the hold with nothing to redo", () => {
    observe("a1", ["unit"], own());
    observe("a1", ["unit"], own(), head("a1", 2));
    observe("a1", [], [], head("a1", 2));
    expect(heldBy("a1")).toBeNull();
    expect(getRun(db, "r-a1")!.state).toBe("ready");
    expect(openItems("failed_twice")).toEqual([]);

    // The green read ended the repeat: a later decline carries the leader's words alone, and asks for no premise.
    decline("a1", "Try the other login path.");
    expect(getRun(db, "r-a1")!.stage_note).not.toContain("## Premise");
    expect(eventCount("premise.asked")).toBe(0);
  });

  test("the leader's decline lifts the hold and sends its words back; the next head is judged afresh", () => {
    observe("a1", ["unit"], own());
    observe("a1", ["unit"], own(), head("a1", 2));
    decline("a1", "Stub the session store instead of the clock.");
    const run = getRun(db, "r-a1")!;
    expect(run.held_at).toBeNull();
    expect(run.state).toBe("running");
    expect(run.stage_note).toContain("Stub the session store instead of the clock.");
    // A repeat: the worker states the premise of its last fix and tests it before another fix.
    expect(run.stage_note).toContain("This is a repeat: PR checks unit failed again after a fix.");
    expect(run.stage_note).toContain("## Premise section of four lines:\nPremise:");
    expect(eventCount("premise.asked")).toBe(1);
    expect(openItems("failed_twice")).toEqual([]);
    const released = db.query("SELECT json_extract(payload, '$.by') AS by FROM events WHERE run_id = 'r-a1' AND kind = 'run.released'").all();
    expect(released).toEqual([{ by: "leader" }]);

    // A third head failing in a new way is red as any is; one that passes is green.
    redelivered("a1");
    observe("a1", ["unit"], own(OTHER_LOG), head("a1", 3));
    expect(heldBy("a1")).toBeNull();
    expect(openItems("checks_red").map((i) => i.task_id)).toEqual(["a1"]);
    observe("a1", [], [], head("a1", 4));
    expect(openItems("checks_red")).toEqual([]);
    expect(heldBy("a1")).toBeNull();
  });

  test("past the task's cost cap, the leader's decline of the two-strikes hold is held at the cap with one item", () => {
    overCap("a1");
    observe("a1", ["unit"], own());
    observe("a1", ["unit"], own(), head("a1", 2));
    expect(heldBy("a1")).toBe("two-strikes");
    decline("a1", "Stub the session store instead of the clock.");
    expect(heldBy("a1")).toBe("cost-cap");
    expect(getRun(db, "r-a1")).toMatchObject({ state: "running", stage_state: "waiting" });
    expect(openItems("failed_twice")).toEqual([]);
    expect(openItems("cost_capped").map((i) => i.task_id)).toEqual(["a1"]);
    expect(eventCount("cost.cap_held")).toBe(1);
  });

  test("past the task's cost cap, a verify send-back during a shared-failure hold is held at the cap, and the shared fix landing does not release it", () => {
    for (const task of ["a1", "b2", "a1"]) observe(task, [UI], [failure(UI, POSTURE_LOG)]);
    tx(db, () => linkFix(db, 1, "fix9", "leader", clock));
    expect(heldBy("a1")).toBe("daemon");
    overCap("a1");
    expect(verifySendBack("a1")).toBe(true);
    expect(heldBy("a1")).toBe("cost-cap");

    tx(db, () => db.query("UPDATE runs SET state = 'cleaned' WHERE id = 'r-fix9'").run());
    expect(tx(db, () => settleSharedFailures(db, [], clock))).toEqual(["r-b2"]);
    expect(heldBy("a1")).toBe("cost-cap");
    expect(getRun(db, "r-a1")).toMatchObject({ state: "running", stage_state: "waiting" });
    expect(openItems("cost_capped").map((i) => i.task_id)).toEqual(["a1"]);
    expect(eventCount("cost.cap_held")).toBe(1);
    expect(openItems("checks_held")).toEqual([]);
  });

  test("past the task's cost cap, a verify send-back during a two-strikes hold is held at the cap with one item", () => {
    overCap("a1");
    observe("a1", ["unit"], own());
    observe("a1", ["unit"], own(), head("a1", 2));
    expect(heldBy("a1")).toBe("two-strikes");
    expect(verifySendBack("a1")).toBe(true);
    expect(heldBy("a1")).toBe("cost-cap");
    expect(getRun(db, "r-a1")).toMatchObject({ state: "running", stage_state: "waiting" });
    expect(openItems("failed_twice")).toEqual([]);
    expect(openItems("cost_capped").map((i) => i.task_id)).toEqual(["a1"]);
    expect(eventCount("cost.cap_held")).toBe(1);
  });

  test("a leader's own hold is left alone: the repeat raises nothing while it holds", () => {
    observe("a1", ["unit"], own());
    hold("a1");
    observe("a1", ["unit"], own(), head("a1", 2));
    expect(heldBy("a1")).toBe("leader");
    expect(openItems("failed_twice")).toEqual([]);
  });
});

/**
 * The red send-back (docs/notes/2026-12-18-a-ship-worker-z3.md): with `[upkeep] send_back_red`, a delivered PR whose
 * checks all finished with a red one of its own sends its ship back with the failing checks' names, once per head;
 * a pending check or a green read sends nothing back, so the worker that ended its turn after deliver is woken only by a result.
 */
function runState(task: string): { state: string; stage_state: string; stage_note: string | null } {
  return db.query("SELECT state, stage_state, stage_note FROM runs WHERE id = ?1").get(`r-${task}`) as { state: string; stage_state: string; stage_note: string | null };
}

describe("the red send-back", () => {
  test("a red check with another still pending sends nothing back but tells the leader; once all finished, one send-back names the check and the PR and resolves the leader's item", () => {
    expect(observe("a1", ["unit"], own(), head("a1"), undefined, ["e2e"], true)).toEqual({ landed: false });
    expect(runState("a1").state).toBe("ready");
    expect(eventCount(RED_SENT_BACK_KIND)).toBe(0);
    expect(eventCount("run.stage_requested")).toBe(0);
    expect(openItems("checks_red").map((i) => i.task_id)).toEqual(["a1"]);

    expect(observe("a1", ["unit"], own(), head("a1"), undefined, [], true)).toEqual({ landed: false, nudged: true });
    const run = runState("a1");
    expect(run).toMatchObject({ state: "running", stage_state: "waiting" });
    expect(run.stage_note).toContain(`Your PR https://github.com/acme/web/pull/a1 has failing checks at ${head("a1").slice(0, 8)}: unit.`);
    expect(run.stage_note).toContain("then ship it again and deliver");
    // Names and the link only: no log line reaches the worker through the steer.
    expect(run.stage_note).not.toContain("login.test.ts");
    expect(eventCount(RED_SENT_BACK_KIND)).toBe(1);
    expect(openItems("checks_red")).toEqual([]);
    expect(openItems("checks_sent_back").map((i) => i.line)).toEqual([`PR checks failed at ${head("a1").slice(0, 8)}: a1 (web): unit; sent back to fix them and deliver again`]);
  });

  test("past the task's cost cap it is held with the cost_capped item alone", () => {
    overCap("a1");
    observe("a1", ["unit"], own(), head("a1"), undefined, [], true);
    expect(heldBy("a1")).toBe("cost-cap");
    expect(eventCount(RED_SENT_BACK_KIND)).toBe(1);
    expect(openItems("cost_capped")).toHaveLength(1);
    expect(openItems("checks_sent_back")).toEqual([]);
    expect(openItems("checks_red")).toEqual([]);
  });

  test("a check still pending with none red, or all green, sends nothing", () => {
    expect(observe("a1", [], [], head("a1"), undefined, ["unit"], true)).toEqual({ landed: false });
    expect(observe("a1", [], [], head("a1"), undefined, [], true)).toEqual({ landed: false });
    expect(runState("a1").state).toBe("ready");
    expect(eventCount(RED_SENT_BACK_KIND)).toBe(0);
    expect(openItems("checks_red")).toEqual([]);
    expect(openItems("checks_sent_back")).toEqual([]);
  });

  test("the same head delivered again still red is the leader's: a checks_red item, no second send-back", () => {
    observe("a1", ["unit"], own(), head("a1"), undefined, [], true);
    redelivered("a1");
    expect(observe("a1", ["unit"], own(), head("a1"), undefined, [], true)).toEqual({ landed: false });
    expect(runState("a1").state).toBe("ready");
    expect(eventCount(RED_SENT_BACK_KIND)).toBe(1);
    expect(openItems("checks_red").map((i) => i.task_id)).toEqual(["a1"]);
  });

  test("a second head failing the same way is held by two strikes, not sent back again", () => {
    observe("a1", ["unit"], own(), head("a1"), undefined, [], true);
    redelivered("a1");
    observe("a1", ["unit"], own(), head("a1", 2), undefined, [], true);
    expect(heldBy("a1")).toBe("two-strikes");
    expect(runState("a1").state).toBe("ready");
    expect(eventCount(RED_SENT_BACK_KIND)).toBe(1);
  });

  test("a head the worker did not deliver, or a draft, is not sent back: the red read is the leader's checks_red", () => {
    expect(observe("a1", ["unit"], own(), head("a1"), undefined, [], true, { headSha: head("a1", 2) })).toEqual({ landed: false });
    expect(observe("b2", ["unit"], own(OTHER_LOG), head("b2"), undefined, [], true, { draft: true })).toEqual({ landed: false });
    for (const task of ["a1", "b2"]) expect(runState(task).state).toBe("ready");
    expect(eventCount(RED_SENT_BACK_KIND)).toBe(0);
    expect(openItems("checks_red").map((i) => i.task_id)).toEqual(["a1", "b2"]);
  });

  test("a held run is not sent back; off, a red read is the leader's checks_red as before", () => {
    hold("a1");
    observe("a1", ["unit"], own(), head("a1"), undefined, [], true);
    expect(runState("a1").state).toBe("ready");
    // Another failure than a1's, or the two would make one shared failure.
    observe("b2", ["unit"], own(OTHER_LOG));
    expect(runState("b2").state).toBe("ready");
    expect(openItems("checks_red").map((i) => i.task_id)).toEqual(["b2"]);
    expect(eventCount(RED_SENT_BACK_KIND)).toBe(0);
  });
});
