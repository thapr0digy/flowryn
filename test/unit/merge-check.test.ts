import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FlowrynError } from "../../src/api/errors.ts";
import { parseConfig, type FlowrynConfig } from "../../src/config/config.ts";
import { DEFAULT_GITHUB } from "../../src/config/delivery.ts";
import { migrate, openDb, tx, type Db } from "../../src/db/db.ts";
import { appendEvent } from "../../src/db/events.ts";
import { GitHubForge } from "../../src/forge/github.ts";
import type { HandlerCtx } from "../../src/api/verbs.ts";
import { MERGE_MAIN_KIND, sendBackForMovedMain } from "../../src/lifecycle/merge-main.ts";
import { getRunWithPolicy } from "../../src/lifecycle/runs.ts";
import { POLICY_VERBS } from "../../src/policy/verbs.ts";
import { gitRunner } from "../../src/policy/git.ts";
import { MERGE_REF_PREFIX, mergeCheckPolicy, mergeCheckRef } from "../../src/policy/merge-check.ts";
import { prepareDaemonMerge, type MergeServices } from "../../src/policy/merge-path.ts";
import { inertDelivery } from "../../src/policy/services.ts";
import type { GitRunner } from "../../src/policy/landed.ts";
import { AutoMerger, BASE_MERGE_BUSY_WAIT_MS, BASE_MERGED_KIND, createAutoMerge, getAutoMerge, liveAutoMerge, MAX_BASE_MERGES, MAX_MERGE_CHECKS, POLICY_REVERIFY_KIND, type AutoMergeRow } from "../../src/verify/auto-merge.ts";
import { behindBaseOnly } from "../../src/verify/route.ts";
import { verifyConfig } from "../../src/verify/config.ts";
import { verifyPolicyId } from "../../src/verify/policy.ts";
import { getRequest, markStarted } from "../../src/verify/queue.ts";
import { initialSteps } from "../../src/verify/runner.ts";
import { finishVerification, insertVerification, type Verification, type VerifyStep } from "../../src/verify/store.ts";
import { FakeGitHub } from "../helpers/fake-github.ts";
import { GIT_ENV, mergeOnOrigin, scratchRepos, sh } from "../helpers/scratch-git.ts";

/**
 * A PR merges as tested (docs/notes/2026-12-09-a-pr-merges-as.md): a direct PR whose last green run tested an older
 * main merges only after the project's merge_verify steps passed on its merge with today's main. Real git (a bare
 * origin the fake GitHub serves, the project's primary checkout, the ship's worktree) and the daemon's auto-merge
 * driving the shared merge gate. The runner is stood in for: a test starts and finishes the merge check's verification.
 */

const git = gitRunner(Bun.which("git") ?? "git", 30_000, GIT_ENV);
const REPO = "acme/web";
const WITH_CHECK = '[projects.web]\nverify = ["true"]\nmerge_verify = ["make ui-build", "go test ./ui"]\nauto_merge = true\n';
const WITHOUT_CHECK = '[projects.web]\nverify = ["true"]\nauto_merge = true\n';

let dir: string;
let db: Db;
let fake: FakeGitHub;
let primary: string;
let other: string;
let wt: string;
let prUrl: string;
let head: string;
let mainAtPr: string;
let configText: string;
let now: number;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "fw-merge-check-"));
  db = openDb(join(dir, "flowryn.db"));
  migrate(db);
  const repos = scratchRepos(dir);
  primary = repos.primary;
  other = repos.other;
  mainAtPr = sh(primary, ["rev-parse", "HEAD"]);
  wt = join(dir, "wt-t1");
  sh(primary, ["worktree", "add", "-q", "-b", "flowryn/t1", wt, "main"]);
  writeFileSync(join(wt, "b.txt"), "the PR's work\n");
  sh(wt, ["add", "."]);
  sh(wt, ["commit", "-q", "-m", "work"]);
  sh(wt, ["push", "-q", "origin", "flowryn/t1"]);
  head = sh(wt, ["rev-parse", "HEAD"]);
  fake = await FakeGitHub.start();
  fake.addRepo("acme", "web", { bare: repos.origin });
  const pr = fake.addPr(REPO, { headRef: "flowryn/t1" });
  prUrl = fake.prUrl(REPO, pr.number);
  configText = WITH_CHECK;
  now = 1_000_000;
  tx(db, () => {
    db.query("INSERT INTO projects (id, repo_url, path, default_branch, delivery_mode, yolo) VALUES ('web', 'https://github.com/acme/web', ?1, 'main', 'direct-PR', 1)").run(primary);
    db.query("INSERT INTO task_policy (task_id, project_id, kind, delivery_mode, yolo, sensitive, workflow, created_at) VALUES ('t1', 'web', 'ship', 'direct-PR', 1, 0, 'fix', 0)").run();
    db.query(
      `INSERT INTO runs (id, task_id, harness, harness_version, state, liveness, workflow, stage, stage_state, worktree_path, branch, base_sha, token_hash, started_at, updated_at)
       VALUES ('r1', 't1', 'claude', '2.1.281', 'ready', 'idle', 'fix', 'ship', 'done', ?1, 'flowryn/t1', ?2, 'x', 1, 1)`,
    ).run(wt, mainAtPr);
    db.query("INSERT INTO artifacts (id, task_id, kind, ref, head_sha, created_at) VALUES ('a1', 't1', 'pr', ?1, ?2, 1)").run(prUrl, head);
    appendEvent(db, { source: "cli", kind: "run.delivered", runId: "r1", taskId: "t1", payload: {}, ts: 1 });
  });
});

afterEach(async () => {
  await fake.stop();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

function config(): FlowrynConfig {
  return parseConfig(configText, dir);
}

function services(): MergeServices {
  const forge = new GitHubForge({ apiUrl: fake.apiUrl, webUrl: fake.webUrl, token: async () => "t0ken" });
  return { db, config, delivery: inertDelivery({ git, fetchGit: git, forge: () => forge, github: () => ({ ...DEFAULT_GITHUB, api_url: fake.apiUrl }) }), now: () => now, log: () => {} };
}

function merger(): { auto: AutoMerger; kicks: number[] } {
  const kicks: number[] = [];
  return { auto: new AutoMerger({ ...services(), netGit: git, kickScheduler: () => kicks.push(1) }), kicks };
}

/** The head's own verify passed (the local green the gate asks of a project with verify steps), and its auto-merge waits on checks. */
function deliveredGreen(): AutoMergeRow {
  headVerified();
  return tx(db, () => createAutoMerge(db, config(), getRunWithPolicy(db, "r1")!, { ref: prUrl, head, prNumber: 1, headRef: "flowryn/t1", worktree: null }, now));
}

function headVerified(): void {
  const policy = verifyPolicyId(verifyConfig(config(), "web")!);
  tx(db, () => {
    const v = insertVerification(db, { project_id: "web", pr_url: prUrl, task_id: "t1", head_sha: head, steps: [], policy_id: policy, dir: (id) => join(dir, "v", id), worktree: (id) => join(dir, `vwt-${id}`), project_path: primary, source: "daemon", now });
    finishVerification(db, v, { state: "passed", steps: [], tests: null, detail: null, binary: null }, now + 1);
  });
}

/** What the verify runner does with the merge check's request: start it, then finish it passed or failed at its first step. */
function runCheck(row: AutoMergeRow, state: "passed" | "failed"): Verification {
  const request = getRequest(db, row.check_request!)!;
  return tx(db, () => {
    const v = insertVerification(db, { project_id: "web", pr_url: request.pr_url, task_id: "t1", head_sha: request.head_sha, steps: initialSteps(["make ui-build", "go test ./ui"]), policy_id: request.policy_id, dir: (id) => join(dir, "v", id), worktree: (id) => join(dir, `vwt-${id}`), project_path: primary, source: "daemon", now });
    markStarted(db, request, v.id, now);
    mkdirSync(v.dir, { recursive: true });
    const steps = v.steps.map((s, i) => (state === "failed" && i === 0 ? { ...s, state: "failed" as const, exit: 2 } : { ...s, state: "passed" as const, exit: 0 }));
    if (state === "failed") writeFileSync(join(v.dir, steps[0]!.log), "ui/app.ts: Property 'slot' does not exist\n");
    finishVerification(db, v, { state, steps, tests: null, detail: state === "failed" ? "`make ui-build` exited 2" : null, binary: null }, now + 1);
    return v;
  });
}

function mergeRequested(): Record<string, unknown> | null {
  const row = db.query("SELECT payload FROM events WHERE kind = 'merge.requested' AND task_id = 't1'").get() as { payload: string } | null;
  return row ? (JSON.parse(row.payload) as Record<string, unknown>) : null;
}

function mergeCheckRequests(): number {
  return (db.query(`SELECT COUNT(*) AS n FROM verify_queue WHERE pr_url LIKE '${MERGE_REF_PREFIX}%'`).get() as { n: number }).n;
}

async function gateRefusal(): Promise<FlowrynError | null> {
  try {
    await prepareDaemonMerge(services(), "t1");
    return null;
  } catch (error) {
    if (error instanceof FlowrynError) return error;
    throw error;
  }
}

/** `flowryn merge t1` from your terminal, through the merge verb's prepare; its refusal (null when the gate passed) and the scheduler kicks. */
async function handMerge(): Promise<{ refusal: FlowrynError | null; kicks: number }> {
  let kicks = 0;
  const ctx = { ...services(), caller: { role: "human", runId: null, taskId: null }, sched: { kick: () => kicks++ } } as unknown as HandlerCtx;
  const merge = POLICY_VERBS.find((v) => v.name === "merge")!;
  try {
    await merge.prepare!(ctx, { task: "t1" });
    return { refusal: null, kicks };
  } catch (error) {
    if (error instanceof FlowrynError) return { refusal: error, kicks };
    throw error;
  }
}

function mergeMainEvents(): Record<string, unknown>[] {
  return (db.query("SELECT payload FROM events WHERE kind = ?1 AND run_id = 'r1' ORDER BY seq").all(MERGE_MAIN_KIND) as { payload: string }[]).map((e) => JSON.parse(e.payload) as Record<string, unknown>);
}

async function gateCode(): Promise<string> {
  return (await gateRefusal())?.code ?? "passed";
}

describe("the merge gate's merge check", () => {
  test("assumption: a PR whose last green run tested today's main merges as before, with no re-test", async () => {
    fake.setRunBase(REPO, head, mainAtPr);
    const row = deliveredGreen();
    await merger().auto.pass();
    expect(getAutoMerge(db, row.id)!.state).toMatch(/^(merging|merged)$/);
    expect(fake.pr(REPO, 1).merged).toBe(true);
    expect(mergeRequested()).toMatchObject({ merge_check: "unmoved" });
    expect(mergeCheckRequests()).toBe(0);
  });

  test("assumption: main moved since the PR's last green run: the merge is built on today's main and its steps are queued, not merged", async () => {
    fake.setRunBase(REPO, head, mainAtPr);
    const main = mergeOnOrigin(other, "z.txt", "landed meanwhile\n");
    const row = deliveredGreen();
    const { auto, kicks } = merger();
    await auto.pass();
    const checking = getAutoMerge(db, row.id)!;
    expect(checking).toMatchObject({ state: "merge_checking", check_main: main });
    expect(fake.pr(REPO, 1).merged).toBe(false);
    expect(mergeRequested()).toBeNull();
    // The candidate is the PR head merged into today's main (main first, as GitHub's merge commit), only in the object store.
    expect(sh(primary, ["rev-parse", `${checking.check_head}^1`, `${checking.check_head}^2`]).split("\n")).toEqual([main, head]);
    expect(getRequest(db, checking.check_request!)).toMatchObject({ pr_url: mergeCheckRef(prUrl), head_sha: checking.check_head, policy_id: mergeCheckPolicy(config(), "web"), pr_number: null, worktree: null, source: "auto", state: "queued" });
    expect(kicks.length).toBeGreaterThan(0);
    // The merge gate itself refuses the same merge while the check has not passed.
    expect(await gateCode()).toBe("merge_check_required");
  });

  test("a passed merge check lets the gate merge, and the merge request names it", async () => {
    fake.setRunBase(REPO, head, mainAtPr);
    mergeOnOrigin(other, "z.txt", "landed meanwhile\n");
    const row = deliveredGreen();
    const { auto } = merger();
    await auto.pass();
    const v = runCheck(getAutoMerge(db, row.id)!, "passed");
    await auto.pass();
    expect(fake.pr(REPO, 1).merged).toBe(true);
    expect(mergeRequested()).toMatchObject({ merge_check: v.id });
  });

  test("a failing merge check refuses the merge and sends the PR back with the failing step", async () => {
    fake.setRunBase(REPO, head, mainAtPr);
    const main = mergeOnOrigin(other, "z.txt", "landed meanwhile\n");
    const row = deliveredGreen();
    const { auto } = merger();
    await auto.pass();
    const v = runCheck(getAutoMerge(db, row.id)!, "failed");
    // Any caller of the gate (the merge verb too) reads the failed check of this exact merge as such.
    expect(await gateCode()).toBe("merge_check_failed");
    await auto.pass();
    expect(getAutoMerge(db, row.id)).toMatchObject({ state: "sent_back", reason: "merge_check_failed" });
    expect(getAutoMerge(db, row.id)!.detail).toContain(`merge check ${v.id} of the merge with main ${main.slice(0, 8)} failed: \`make ui-build\` exited 2`);
    expect(fake.pr(REPO, 1).merged).toBe(false);
    expect(db.query("SELECT COUNT(*) AS n FROM merges").get()).toEqual({ n: 0 });
    const sent = db.query("SELECT payload FROM events WHERE kind = 'verify.sent_back' AND run_id = 'r1'").get() as { payload: string };
    expect(JSON.parse(sent.payload)).toMatchObject({ verification: v.id, step: "make ui-build", exit: 2, merge_check: true, main });
    expect(getRunWithPolicy(db, "r1")!.state).not.toBe("ready");
  });

  test("assumption: no run GitHub can name a base for counts as moved, never as a pass", async () => {
    const row = deliveredGreen();
    await merger().auto.pass();
    expect(getAutoMerge(db, row.id)!.state).toBe("merge_checking");
    expect(fake.pr(REPO, 1).merged).toBe(false);
  });

  test("a PR that conflicts with today's main is sent back to merge it, with the files", async () => {
    fake.setRunBase(REPO, head, mainAtPr);
    mergeOnOrigin(other, "b.txt", "main's own b\n");
    const row = deliveredGreen();
    await merger().auto.pass();
    expect(getAutoMerge(db, row.id)).toMatchObject({ state: "sent_back", reason: "merge_conflict" });
    const nudged = db.query("SELECT payload FROM events WHERE kind = 'run.conflict_nudged' AND run_id = 'r1'").get() as { payload: string };
    expect(JSON.parse(nudged.payload)).toMatchObject({ files: ["b.txt"] });
    expect(mergeCheckRequests()).toBe(0);
  });

  test(`main moving under every check: after ${MAX_MERGE_CHECKS} the PR is sent back to merge main by Flowryn`, async () => {
    fake.setRunBase(REPO, head, mainAtPr);
    mergeOnOrigin(other, "z.txt", "landed meanwhile\n");
    const row = deliveredGreen();
    tx(db, () => {
      for (let i = 0; i < MAX_MERGE_CHECKS; i++) appendEvent(db, { source: "daemon", kind: "auto_merge.merge_check_queued", runId: "r1", taskId: "t1", payload: { auto_merge: row.id }, ts: now });
    });
    const { auto, kicks } = merger();
    await auto.pass();
    expect(getAutoMerge(db, row.id)).toMatchObject({ state: "sent_back", reason: "merge_check_raced" });
    expect(mergeCheckRequests()).toBe(0);
    expect(getRunWithPolicy(db, "r1")).toMatchObject({ state: "running", stage: "ship" });
    expect(mergeMainEvents()).toEqual([expect.objectContaining({ cause: "merge_check", head })]);
    expect(kicks.length).toBeGreaterThan(0);
  });

  test("assumption: the moved-main send-back takes only the delivery the refusal read: not another head, not a held ship", () => {
    const ask = { why: "Main moved.", head, source: "daemon" as const };
    expect(tx(db, () => sendBackForMovedMain(db, "r1", { ...ask, head: "f00d" }, now))).toBe(false);
    db.query("UPDATE runs SET held_at = 1, held_reason = 'r' WHERE id = 'r1'").run();
    expect(tx(db, () => sendBackForMovedMain(db, "r1", ask, now))).toBe(false);
    expect(getRunWithPolicy(db, "r1")!.state).toBe("ready");
    expect(mergeMainEvents()).toEqual([]);
    db.query("UPDATE runs SET held_at = NULL, held_reason = NULL WHERE id = 'r1'").run();
    expect(tx(db, () => sendBackForMovedMain(db, "r1", ask, now))).toBe(true);
    expect(getRunWithPolicy(db, "r1")!.state).toBe("running");
  });

  test("the refusal names the auto-merge's re-test only while the task has a live auto-merge", async () => {
    fake.setRunBase(REPO, head, mainAtPr);
    mergeOnOrigin(other, "z.txt", "landed meanwhile\n");
    const byHand = "merge origin/main into the branch and deliver again (its CI then runs on today's main)";
    headVerified();
    const without = await gateRefusal();
    expect(without?.code).toBe("merge_check_required");
    expect(without?.help).toBe(byHand);
    tx(db, () => createAutoMerge(db, config(), getRunWithPolicy(db, "r1")!, { ref: prUrl, head, prNumber: 1, headRef: "flowryn/t1", worktree: null }, now));
    const withAuto = await gateRefusal();
    expect(withAuto?.code).toBe("merge_check_required");
    expect(withAuto?.help).toBe(`the auto-merge re-tests it (flowryn show t1); by hand: ${byHand}`);
  });

  test("a hand merge refused because main moved, with no live auto-merge, sends the ship back to merge main", async () => {
    fake.setRunBase(REPO, head, mainAtPr);
    mergeOnOrigin(other, "z.txt", "landed meanwhile\n");
    headVerified();
    const { refusal, kicks } = await handMerge();
    expect(refusal?.code).toBe("merge_check_required");
    expect(refusal?.help).toBe("flowryn show t1");
    expect(getRunWithPolicy(db, "r1")).toMatchObject({ state: "running", stage: "ship" });
    expect(mergeMainEvents()).toEqual([expect.objectContaining({ cause: "merge_check", head })]);
    expect(kicks).toBe(1);
    expect(fake.pr(REPO, 1).merged).toBe(false);
  });

  test("a hand merge of a PR into its own base sends nothing back: merging main would not clear the refusal", async () => {
    db.query("UPDATE runs SET base_branch = 'release/x' WHERE id = 'r1'").run();
    fake.pr(REPO, 1).baseRef = "release/x";
    fake.setRunBase(REPO, head, mainAtPr);
    mergeOnOrigin(other, "z.txt", "landed meanwhile\n");
    headVerified();
    const { refusal, kicks } = await handMerge();
    expect(refusal?.code).toBe("merge_check_required");
    expect(refusal?.message).not.toContain("sent it back");
    expect(getRunWithPolicy(db, "r1")!.state).toBe("ready");
    expect(mergeMainEvents()).toEqual([]);
    expect(kicks).toBe(0);
  });

  test.each([
    ["no pull_request run at the head", () => {}],
    ["a run GitHub names no base for", () => fake.setRunBase(REPO, head, null)],
    ["one run on today's main and one with no base named", () => (fake.setRunBase(REPO, head, mainAtPr), fake.setRunBase(REPO, head, null, "lint"))],
  ])("a hand merge refused with %s sends nothing back: main is not known to have moved", async (_, seedRuns) => {
    seedRuns();
    headVerified();
    const { refusal, kicks } = await handMerge();
    expect(refusal?.code).toBe("merge_check_required");
    expect(refusal?.message).not.toContain("sent it back");
    expect(getRunWithPolicy(db, "r1")!.state).toBe("ready");
    expect(mergeMainEvents()).toEqual([]);
    expect(kicks).toBe(0);
  });

  test("with a live auto-merge, a hand merge refused because main moved sends nothing back: the auto-merge re-tests it", async () => {
    fake.setRunBase(REPO, head, mainAtPr);
    mergeOnOrigin(other, "z.txt", "landed meanwhile\n");
    deliveredGreen();
    const { refusal } = await handMerge();
    expect(refusal?.code).toBe("merge_check_required");
    expect(getRunWithPolicy(db, "r1")!.state).toBe("ready");
    expect(mergeMainEvents()).toEqual([]);
  });

  test("a hand merge refused for a red check sends nothing back, though main moved too", async () => {
    fake.setRunBase(REPO, head, mainAtPr);
    mergeOnOrigin(other, "z.txt", "landed meanwhile\n");
    headVerified();
    fake.setChecks(REPO, head, [{ name: "ci", state: "red" }]);
    const { refusal } = await handMerge();
    expect(refusal?.code).toBe("red_checks");
    expect(getRunWithPolicy(db, "r1")!.state).toBe("ready");
    expect(mergeMainEvents()).toEqual([]);
  });

  test("a failing merge check's send-back names the project's own default branch", async () => {
    db.query("UPDATE projects SET default_branch = 'master' WHERE id = 'web'").run();
    fake.pr(REPO, 1).baseRef = "master";
    fake.setRunBase(REPO, head, mainAtPr);
    mergeOnOrigin(other, "z.txt", "landed meanwhile\n");
    sh(other, ["push", "-q", "origin", "main:master"]);
    const row = deliveredGreen();
    const { auto } = merger();
    await auto.pass();
    runCheck(getAutoMerge(db, row.id)!, "failed");
    await auto.pass();
    expect(getAutoMerge(db, row.id)).toMatchObject({ state: "sent_back", reason: "merge_check_failed" });
    const note = (db.query("SELECT stage_note FROM runs WHERE id = 'r1'").get() as { stage_note: string }).stage_note;
    expect(note).toContain("Merge origin/master into your branch");
    expect(note).not.toContain("origin/main");
  });

  test("a landing-queue project with merge_verify keeps the queue's own test and never reads GitHub's runs", async () => {
    configText = WITH_CHECK.replace("auto_merge = true\n", 'auto_merge = true\nlanding = "queue"\n');
    mergeOnOrigin(other, "z.txt", "landed meanwhile\n");
    expect(mergeCheckPolicy(config(), "web")).toBeNull();
    expect(await gateCode()).not.toMatch(/^merge_check_/);
    expect(fake.count("GET", "actions/runs")).toBe(0);
  });

  test("assumption: a project without merge_verify keeps today's behaviour and never reads GitHub's runs", async () => {
    configText = WITHOUT_CHECK;
    mergeOnOrigin(other, "z.txt", "landed meanwhile\n");
    const row = deliveredGreen();
    await merger().auto.pass();
    expect(getAutoMerge(db, row.id)!.state).toMatch(/^(merging|merged)$/);
    expect(fake.pr(REPO, 1).merged).toBe(true);
    expect(fake.count("GET", "actions/runs")).toBe(0);
    expect(mergeRequested()!.merge_check).toBeUndefined();
  });
});

describe("[projects.<id>] merge_verify", () => {
  test("it needs verify steps, takes light_verify's grammar, and leaves the verify policy as it was", () => {
    expect(() => verifyConfig(parseConfig('[projects.web]\nmerge_verify = ["true"]\n', dir), "web")).toThrow("merge_verify needs verify steps");
    expect(() => verifyConfig(parseConfig('[projects.web]\nverify = ["true"]\nmerge_verify = [{ run = "go test ./ui", rerun_failed = "go test {failed}" }]\n', dir), "web")).toThrow(/merge_verify cannot take rerun_failed/);
    const plain = verifyPolicyId(verifyConfig(parseConfig('[projects.web]\nverify = ["true"]\n', dir), "web")!);
    expect(verifyPolicyId(verifyConfig(parseConfig(WITH_CHECK, dir), "web")!)).toBe(plain);
  });

  test("assumption: its policy never matches a verify or light check with the same steps", () => {
    const same = parseConfig('[projects.web]\nverify = ["true"]\nlight_verify = ["make ui-build"]\nmerge_verify = ["make ui-build"]\n', dir);
    const policy = mergeCheckPolicy(same, "web");
    expect(policy).not.toBeNull();
    expect(policy).not.toBe(verifyPolicyId(verifyConfig(parseConfig('[projects.web]\nverify = ["make ui-build"]\n', dir), "web")!));
    expect(mergeCheckPolicy(parseConfig('[projects.web]\nverify = ["true"]\n', dir), "web")).toBeNull();
  });
});

/**
 * A verify that failed only behind main merges main itself (docs/notes/2026-12-10-an-auto-merge-3i.md): the same
 * real-git fixture, with the gate's own line in the failed step's log.
 */
describe("a verify that failed only because main moved", () => {
  const GATE = "make gitleaks-changed BASE=main";
  const behindLine = (n: number) => `make gitleaks-changed: HEAD lacks ${n} commits of origin/main: git merge origin/main (never rebase), then rerun\n`;

  /** The row's own verify, started from its request and finished failed with each step's log. */
  function failVerify(row: AutoMergeRow, logs: Record<string, string>): Verification {
    const request = getRequest(db, row.request_id!)!;
    return tx(db, () => {
      const v = insertVerification(db, { project_id: "web", pr_url: request.pr_url, task_id: "t1", head_sha: request.head_sha, steps: initialSteps(Object.keys(logs)), policy_id: request.policy_id, dir: (id) => join(dir, "v", id), worktree: (id) => join(dir, `vwt-${id}`), project_path: primary, source: "daemon", now });
      markStarted(db, request, v.id, now);
      mkdirSync(v.dir, { recursive: true });
      const steps = v.steps.map((s) => {
        writeFileSync(join(v.dir, s.log), logs[s.name]!);
        return logs[s.name] === "" ? { ...s, state: "passed" as const, exit: 0 } : { ...s, state: "failed" as const, exit: 2 };
      });
      finishVerification(db, v, { state: "failed", steps, tests: null, detail: `\`${GATE}\` exited 2`, binary: null }, now + 1);
      return v;
    });
  }

  function delivered(): AutoMergeRow {
    configText = WITHOUT_CHECK;
    return tx(db, () => createAutoMerge(db, config(), getRunWithPolicy(db, "r1")!, { ref: prUrl, head, prNumber: 1, headRef: "flowryn/t1", worktree: null }, now));
  }

  function events(kind: string): Record<string, unknown>[] {
    return (db.query("SELECT payload FROM events WHERE kind = ?1 AND task_id = 't1' ORDER BY seq").all(kind) as { payload: string }[]).map((e) => JSON.parse(e.payload) as Record<string, unknown>);
  }

  function originHead(): string {
    return sh(primary, ["ls-remote", "origin", "refs/heads/flowryn/t1"]).split(/\s+/)[0]!;
  }

  test("a verify that failed only behind main is merged with main, pushed and verified again with no send-back", async () => {
    const main = mergeOnOrigin(other, "z.txt", "landed meanwhile\n");
    const row = delivered();
    const v = failVerify(row, { [GATE]: behindLine(1) });
    const { auto, kicks } = merger();
    await auto.pass();
    expect(getAutoMerge(db, row.id)).toMatchObject({ state: "superseded", reason: "base_merged" });
    const merged = originHead();
    expect(merged).not.toBe(head);
    expect(sh(wt, ["rev-parse", "HEAD"])).toBe(merged);
    sh(primary, ["fetch", "-q", "origin"]);
    expect(sh(primary, ["rev-parse", `${merged}^1`, `${merged}^2`]).split("\n")).toEqual([head, main]);
    expect(events(BASE_MERGED_KIND)).toEqual([expect.objectContaining({ auto_merge: row.id, from: head, to: merged, base: "main", verification: v.id, attempt: 1 })]);
    expect(events("run.head_carried")).toEqual([expect.objectContaining({ from: head, to: merged, via: "auto_merge" })]);
    expect(db.query("SELECT carried_from FROM artifacts WHERE task_id = 't1' AND head_sha = ?1").get(merged)).toEqual({ carried_from: head });
    expect(events("verify.sent_back")).toEqual([]);
    expect(events("run.sent_back")).toEqual([]);
    expect(getRunWithPolicy(db, "r1")!.state).toBe("ready");
    const next = liveAutoMerge(db, "r1")!;
    expect(next).toMatchObject({ head_sha: merged, state: "queued", merge: 1 });
    expect(getRequest(db, next.request_id!)).toMatchObject({ head_sha: merged, pr_url: prUrl, state: "queued" });
    expect(kicks.length).toBeGreaterThan(0);
  });

  test("a verify_stale re-verify of a head now behind main goes through the same merge of main, with no send-back", async () => {
    configText = WITHOUT_CHECK;
    const row = deliveredGreen();
    configText = '[projects.web]\nverify = ["true", "make lint"]\nauto_merge = true\n';
    mergeOnOrigin(other, "z.txt", "landed meanwhile\n");
    await merger().auto.pass();
    const reverifying = getAutoMerge(db, row.id)!;
    expect(reverifying.state).toBe("queued");
    failVerify(reverifying, { [GATE]: behindLine(1) });
    await merger().auto.pass();
    expect(getAutoMerge(db, row.id)).toMatchObject({ state: "superseded", reason: "base_merged" });
    expect(events(BASE_MERGED_KIND)).toHaveLength(1);
    expect(events("run.sent_back")).toEqual([]);
    expect(liveAutoMerge(db, "r1")).toMatchObject({ head_sha: originHead(), state: "queued" });
  });

  test("a behind-main failure whose merge conflicts is undone and sent back with the files", async () => {
    mergeOnOrigin(other, "b.txt", "main's own b\n");
    const row = delivered();
    failVerify(row, { [GATE]: behindLine(1) });
    await merger().auto.pass();
    expect(getAutoMerge(db, row.id)).toMatchObject({ state: "sent_back", reason: "merge_conflict" });
    expect(events("run.conflict_nudged")).toEqual([expect.objectContaining({ files: ["b.txt"] })]);
    expect(sh(wt, ["status", "--porcelain"])).toBe("");
    expect(sh(wt, ["rev-parse", "HEAD"])).toBe(head);
    expect(originHead()).toBe(head);
    expect(events(BASE_MERGED_KIND)).toEqual([]);
  });

  test(`after ${MAX_BASE_MERGES} merges of main for a task the next behind-main failure steers the worker to merge main`, async () => {
    mergeOnOrigin(other, "z.txt", "landed meanwhile\n");
    const row = delivered();
    tx(db, () => {
      for (let i = 0; i < MAX_BASE_MERGES; i++) appendEvent(db, { source: "daemon", kind: BASE_MERGED_KIND, runId: "r1", taskId: "t1", payload: {}, ts: now });
    });
    failVerify(row, { [GATE]: behindLine(1) });
    await merger().auto.pass();
    expect(getAutoMerge(db, row.id)).toMatchObject({ state: "sent_back", reason: "behind_base" });
    expect(events("verify.sent_back")).toEqual([expect.objectContaining({ step: GATE, behind_base: "main", base_merge: `after ${MAX_BASE_MERGES} merges of origin/main for this task` })]);
    expect(originHead()).toBe(head);
  });

  test("a failure with another step red takes today's route, with no merge", async () => {
    mergeOnOrigin(other, "z.txt", "landed meanwhile\n");
    const row = delivered();
    failVerify(row, { [GATE]: behindLine(1), "make lint": "lint: a.ts:1 unused\n" });
    await merger().auto.pass();
    expect(getAutoMerge(db, row.id)).toMatchObject({ state: "sent_back", reason: "verify_failed" });
    expect(events("verify.sent_back")[0]).not.toHaveProperty("base_merge");
    expect(originHead()).toBe(head);
  });

  test("a head that already holds main takes today's route, saying why: git, not the gate's line, decides", async () => {
    const row = delivered();
    failVerify(row, { [GATE]: behindLine(2) });
    await merger().auto.pass();
    expect(getAutoMerge(db, row.id)).toMatchObject({ state: "sent_back", reason: "verify_failed" });
    expect(events("verify.sent_back")).toEqual([expect.objectContaining({ base_merge: "the head already holds origin/main" })]);
    expect(events("verify.sent_back")[0]).not.toHaveProperty("behind_base");
  });

  test("a worker still ending its turn is waited for, then main is merged; one busy past the wait is steered to merge it", async () => {
    mergeOnOrigin(other, "z.txt", "landed meanwhile\n");
    const row = delivered();
    failVerify(row, { [GATE]: behindLine(1) });
    db.query("UPDATE runs SET liveness = 'busy' WHERE id = 'r1'").run();
    await merger().auto.pass();
    expect(getAutoMerge(db, row.id)!.state).toBe("verifying");
    expect(events("verify.sent_back")).toEqual([]);
    expect(originHead()).toBe(head);
    db.query("UPDATE runs SET liveness = 'idle' WHERE id = 'r1'").run();
    await merger().auto.pass();
    expect(getAutoMerge(db, row.id)).toMatchObject({ state: "superseded", reason: "base_merged" });
    expect(events("verify.sent_back")).toEqual([]);

    const next = liveAutoMerge(db, "r1")!;
    mergeOnOrigin(other, "y.txt", "landed again\n");
    failVerify(next, { [GATE]: behindLine(1) });
    db.query("UPDATE runs SET liveness = 'busy' WHERE id = 'r1'").run();
    now += BASE_MERGE_BUSY_WAIT_MS + 1;
    await merger().auto.pass();
    expect(getAutoMerge(db, next.id)).toMatchObject({ state: "sent_back", reason: "behind_base" });
    expect(events("verify.sent_back")).toEqual([expect.objectContaining({ base_merge: "the worker is busy" })]);
  });

  test("a worktree with uncommitted changes is not moved: the worker is steered to merge main, saying why", async () => {
    mergeOnOrigin(other, "z.txt", "landed meanwhile\n");
    const row = delivered();
    failVerify(row, { [GATE]: behindLine(1) });
    writeFileSync(join(wt, "b.txt"), "half-done\n");
    await merger().auto.pass();
    expect(getAutoMerge(db, row.id)).toMatchObject({ state: "sent_back", reason: "behind_base" });
    expect(events("verify.sent_back")).toEqual([expect.objectContaining({ behind_base: "main", base_merge: "the worktree has 1 uncommitted change(s)" })]);
    expect(originHead()).toBe(head);
  });

  test("a pushed merge the watcher carried first still counts toward the cap, and is carried once", async () => {
    mergeOnOrigin(other, "z.txt", "landed meanwhile\n");
    const row = delivered();
    failVerify(row, { [GATE]: behindLine(1) });
    // The watcher sees the pushed head before the auto-merger's transaction: its carry and its hook's supersede land first.
    const watcherFirst: GitRunner = async (args, cwd) => {
      const result = await git(args, cwd);
      if (args[0] === "push" && result.code === 0) {
        const to = sh(wt, ["rev-parse", "HEAD"]);
        tx(db, () => {
          db.query("INSERT INTO artifacts (id, task_id, kind, ref, head_sha, created_at, carried_from) VALUES ('a2', 't1', 'pr', ?1, ?2, ?3, ?4)").run(prUrl, to, now, head);
          db.query("UPDATE auto_merges SET state = 'superseded', reason = 'redelivered' WHERE id = ?1").run(row.id);
        });
      }
      return result;
    };
    await new AutoMerger({ ...services(), netGit: watcherFirst, kickScheduler: () => {} }).pass();
    const merged = originHead();
    expect(events(BASE_MERGED_KIND)).toEqual([expect.objectContaining({ to: merged, attempt: 1, carried_by: "watcher" })]);
    expect(db.query("SELECT COUNT(*) AS n FROM artifacts WHERE task_id = 't1' AND head_sha = ?1").get(merged)).toEqual({ n: 1 });
    expect(events("run.head_carried")).toEqual([]);
    expect(events("verify.sent_back")).toEqual([]);
  });

  test("assumption: the gate's line counts only for the run's own base, every failed step, and a step that ended on its own", () => {
    const at = (logs: string[], over: Partial<VerifyStep> = {}): Verification => {
      const vdir = mkdtempSync(join(dir, "behind-"));
      const steps = logs.map((text, i) => {
        writeFileSync(join(vdir, `${i}.log`), text);
        return { name: `s${i}`, state: "failed" as const, exit: 2, ms: 1, log: `${i}.log`, tests: null, detail: null, ...over };
      });
      return { state: "failed", steps, dir: vdir } as unknown as Verification;
    };
    expect(behindBaseOnly(at([behindLine(3)]), "main")).toBe(true);
    expect(behindBaseOnly(at(["make x: HEAD lacks 1 commit of main: git merge main\n"]), "main")).toBe(true);
    expect(behindBaseOnly(at([behindLine(3)]), "release")).toBe(false);
    expect(behindBaseOnly(at(["make x: HEAD lacks 1 commits of origin/feature: merge it\n"]), "main")).toBe(false);
    expect(behindBaseOnly(at([behindLine(3), "FAIL a.test.ts\n"]), "main")).toBe(false);
    expect(behindBaseOnly(at([behindLine(3)], { hangs: 1, attempts: 1 }), "main")).toBe(false);
    expect(behindBaseOnly(at([""]), "main")).toBe(false);
  });
});

describe("a merge refused only because the verify steps changed (verify_stale)", () => {
  const CHANGED = '[projects.web]\nverify = ["true", "make lint"]\nauto_merge = true\n';
  const policyOf = (text: string) => verifyPolicyId(verifyConfig(parseConfig(text, dir), "web")!);

  /** A green delivery under today's steps, then the [projects.web] verify steps change under it. */
  function greenThenChanged(): AutoMergeRow {
    configText = WITHOUT_CHECK;
    const row = deliveredGreen();
    expect(row.state).toBe("waiting_checks");
    configText = CHANGED;
    return row;
  }

  function reverifies(): Record<string, unknown>[] {
    return (db.query("SELECT payload FROM events WHERE kind = ?1 AND task_id = 't1' ORDER BY seq").all(POLICY_REVERIFY_KIND) as { payload: string }[]).map((e) => JSON.parse(e.payload) as Record<string, unknown>);
  }

  function heldItems(): { line: string }[] {
    return db.query("SELECT line FROM items WHERE kind = 'auto_merge_held' AND run_id = 'r1'").all() as { line: string }[];
  }

  /** The row waits on checks again on its old-policy pass, as if its re-verify had been lost. */
  function backToWaiting(row: AutoMergeRow): void {
    tx(db, () => db.query("UPDATE auto_merges SET state = 'waiting_checks', request_id = NULL, verification_id = ?2 WHERE id = ?1").run(row.id, row.verification_id));
  }

  test("assumption: the gate refuses a head that passed only under the old steps verify_stale, not head_moved", async () => {
    greenThenChanged();
    expect(await gateCode()).toBe("verify_stale");
  });

  test("it queues one verify of the same head under today's policy, with no hold and no merge", async () => {
    const row = greenThenChanged();
    const { auto, kicks } = merger();
    await auto.pass();
    const after = getAutoMerge(db, row.id)!;
    expect(after).toMatchObject({ state: "queued", head_sha: head, verification_id: null });
    expect(getRequest(db, after.request_id!)).toMatchObject({ head_sha: head, pr_url: prUrl, policy_id: policyOf(CHANGED), source: "auto", state: "queued" });
    expect(reverifies()).toEqual([expect.objectContaining({ auto_merge: row.id, head, policy: policyOf(CHANGED), state: "queued", request: after.request_id, made: true })]);
    expect(String(reverifies()[0]!.refusal)).toContain("another verify policy");
    expect(heldItems()).toEqual([]);
    expect(fake.pr(REPO, 1).merged).toBe(false);
    expect(kicks.length).toBeGreaterThan(0);
  });

  test("a verify of that head and policy already running is followed, not queued twice", async () => {
    const row = greenThenChanged();
    const running = tx(db, () => insertVerification(db, { project_id: "web", pr_url: prUrl, task_id: "t1", head_sha: head, steps: initialSteps(["true", "make lint"]), policy_id: policyOf(CHANGED), dir: (id) => join(dir, "v", id), worktree: (id) => join(dir, `vwt-${id}`), project_path: primary, source: "cli", now }));
    await merger().auto.pass();
    expect(getAutoMerge(db, row.id)).toMatchObject({ state: "verifying", verification_id: running.id });
    expect(db.query("SELECT COUNT(*) AS n FROM verify_queue WHERE policy_id = ?1").get(policyOf(CHANGED))).toEqual({ n: 0 });
    expect(reverifies()).toEqual([expect.objectContaining({ state: "verifying", verification: running.id, made: false })]);
  });

  test("a second verify_stale at the same head and policy holds with the item, saying the re-verify already ran", async () => {
    const row = greenThenChanged();
    await merger().auto.pass();
    backToWaiting(row);
    await merger().auto.pass();
    const held = getAutoMerge(db, row.id)!;
    expect(held).toMatchObject({ state: "held", reason: "verify_stale" });
    expect(held.detail).toStartWith("one automatic re-verify of this head under today's verify policy already ran; ");
    expect(heldItems()).toHaveLength(1);
    expect(reverifies()).toHaveLength(1);
    expect(db.query("SELECT COUNT(*) AS n FROM verify_queue WHERE policy_id = ?1").get(policyOf(CHANGED))).toEqual({ n: 1 });
  });

  test("steps that change again at the same head get their own re-verify", async () => {
    const row = greenThenChanged();
    await merger().auto.pass();
    backToWaiting(row);
    const again = '[projects.web]\nverify = ["true", "make lint", "make vet"]\nauto_merge = true\n';
    configText = again;
    await merger().auto.pass();
    expect(getAutoMerge(db, row.id)).toMatchObject({ state: "queued" });
    expect(reverifies().map((e) => e.policy)).toEqual([policyOf(CHANGED), policyOf(again)]);
    expect(heldItems()).toEqual([]);
  });

  test("its re-verify passing lets the gate merge the head", async () => {
    const row = greenThenChanged();
    await merger().auto.pass();
    const request = getRequest(db, getAutoMerge(db, row.id)!.request_id!)!;
    tx(db, () => {
      const v = insertVerification(db, { project_id: "web", pr_url: prUrl, task_id: "t1", head_sha: head, steps: [], policy_id: request.policy_id, dir: (id) => join(dir, "v", id), worktree: (id) => join(dir, `vwt-${id}`), project_path: primary, source: "daemon", now });
      markStarted(db, request, v.id, now);
      finishVerification(db, v, { state: "passed", steps: [], tests: null, detail: null, binary: null }, now + 1);
    });
    await merger().auto.pass();
    expect(getAutoMerge(db, row.id)!.state).toMatch(/^(merging|merged)$/);
    expect(fake.pr(REPO, 1).merged).toBe(true);
    expect(heldItems()).toEqual([]);
  });
});
