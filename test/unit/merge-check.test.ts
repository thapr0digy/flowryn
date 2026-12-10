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
import { getRunWithPolicy } from "../../src/lifecycle/runs.ts";
import { gitRunner } from "../../src/policy/git.ts";
import { MERGE_REF_PREFIX, mergeCheckPolicy, mergeCheckRef } from "../../src/policy/merge-check.ts";
import { prepareDaemonMerge, type MergeServices } from "../../src/policy/merge-path.ts";
import { inertDelivery } from "../../src/policy/services.ts";
import { AutoMerger, createAutoMerge, getAutoMerge, MAX_MERGE_CHECKS, type AutoMergeRow } from "../../src/verify/auto-merge.ts";
import { verifyConfig } from "../../src/verify/config.ts";
import { verifyPolicyId } from "../../src/verify/policy.ts";
import { getRequest, markStarted } from "../../src/verify/queue.ts";
import { initialSteps } from "../../src/verify/runner.ts";
import { finishVerification, insertVerification, type Verification } from "../../src/verify/store.ts";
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
  return { auto: new AutoMerger({ ...services(), kickScheduler: () => kicks.push(1) }), kicks };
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

  test(`main moving under every check: after ${MAX_MERGE_CHECKS} the row holds`, async () => {
    fake.setRunBase(REPO, head, mainAtPr);
    mergeOnOrigin(other, "z.txt", "landed meanwhile\n");
    const row = deliveredGreen();
    tx(db, () => {
      for (let i = 0; i < MAX_MERGE_CHECKS; i++) appendEvent(db, { source: "daemon", kind: "auto_merge.merge_check_queued", runId: "r1", taskId: "t1", payload: { auto_merge: row.id }, ts: now });
    });
    await merger().auto.pass();
    expect(getAutoMerge(db, row.id)).toMatchObject({ state: "held", reason: "merge_check_raced" });
    expect(mergeCheckRequests()).toBe(0);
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
