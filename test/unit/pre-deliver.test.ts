import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FlowrynError } from "../../src/api/errors.ts";
import { parseConfig, type FlowrynConfig } from "../../src/config/config.ts";
import { migrate, openDb, tx, type Db } from "../../src/db/db.ts";
import type { ProjectRow } from "../../src/lifecycle/projects.ts";
import type { RunWithPolicy } from "../../src/lifecycle/runs.ts";
import { lightVerifyConfig, verifyConfig } from "../../src/verify/config.ts";
import { verifyPolicyId } from "../../src/verify/policy.ts";
import { requireLightCheck, type PreDeliverDeps } from "../../src/verify/pre-deliver.ts";
import { cancelRequest, getRequest, queuedRequests } from "../../src/verify/queue.ts";
import type { VerifyDeps } from "../../src/verify/runner.ts";
import { finishVerification, insertVerification, type VerifyStep } from "../../src/verify/store.ts";

/**
 * The light check before `deliver` (src/verify/pre-deliver.ts), its decisions alone: a pass at the head
 * delivers, a failing step is refused with its last lines, a timeout is run once more and an error is
 * the leader's (the landing line's rules, route.ts), a cancelled check and a pending one are refused with why. The worker holds no validation slot here,
 * so a check waits its turn in the queue (the in-slot start is driven end to end in
 * test/integration/pre-deliver.test.ts and test/integration/landing-batch.test.ts).
 */

const HEAD = "a".repeat(40);
const LIGHT = "make lint-changed";

let dir: string;
let db: Db;
let kicks = 0;
let config: FlowrynConfig;
const now = () => 1_000_000;
const run = { id: "r1", task_id: "t1", branch: "flowryn/t1", worktree_path: "/wt/t1" } as RunWithPolicy;
const project = { id: "web", path: "/repo/web" } as ProjectRow;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "fw-pre-deliver-"));
  db = openDb(join(dir, "flowryn.db"));
  migrate(db);
  kicks = 0;
  config = parseConfig(`[projects.web]\nverify = ["make test"]\nlight_verify = [${JSON.stringify(LIGHT)}]\n`, dir);
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

function deps(over: Partial<PreDeliverDeps> = {}): PreDeliverDeps {
  return {
    db,
    config: () => config,
    git: async () => ({ code: 0, stdout: `${HEAD}\n`, stderr: "" }),
    now,
    verify: { root: join(dir, "verify") } as VerifyDeps,
    kick: () => kicks++,
    sleep: async () => {},
    waitMs: 0,
    ...over,
  };
}

const policy = () => verifyPolicyId(lightVerifyConfig(verifyConfig(config, "web")!)!);

/** A finished light check at HEAD: `state`, with a failing step that ended at its deadline when `timedOut`. */
function ended(state: "passed" | "failed" | "error", opts: { timedOut?: boolean; log?: string } = {}): string {
  return tx(db, () => {
    const step: VerifyStep = { name: LIGHT, state: state === "passed" ? "passed" : "failed", exit: state === "passed" ? 0 : 2, ms: 5, log: "1-lint.log", tests: null, detail: opts.timedOut ? "killed at its deadline" : null, group: 0, ...(opts.timedOut ? { hangs: 1, attempts: 1 } : {}) };
    const v = insertVerification(db, { project_id: "web", pr_url: `local:${run.branch}`, task_id: "t1", head_sha: HEAD, steps: [step], resumed_from: null, policy_id: policy(), dir: (id) => join(dir, id), worktree: (id) => join(dir, `${id}-wt`), project_path: project.path, source: "daemon", now: now() });
    if (opts.log !== undefined) {
      mkdirSync(v.dir, { recursive: true });
      writeFileSync(join(v.dir, step.log), opts.log);
    }
    finishVerification(db, v, { state, steps: [step], tests: null, detail: state === "error" ? "verify failed: boom" : null, binary: null }, now());
    return v.id;
  });
}

async function refusal(d = deps()): Promise<FlowrynError> {
  try {
    await requireLightCheck(d, run, project);
  } catch (error) {
    return error as FlowrynError;
  }
  throw new Error("delivered");
}

describe("the light check before deliver", () => {
  test("a project with no light check delivers with none", async () => {
    config = parseConfig(`[projects.web]\nverify = ["make test"]\n`, dir);
    expect(await requireLightCheck(deps(), run, project)).toBeNull();
    expect(queuedRequests(db)).toHaveLength(0);
  });

  test("a head whose light check passed is delivered with it, and nothing is queued", async () => {
    const id = ended("passed");
    expect(await requireLightCheck(deps(), run, project)).toEqual({ head: HEAD, verification: id });
    expect(queuedRequests(db)).toHaveLength(0);
  });

  test("a head with no light check queues one under the light policy and the branch's ref, and is refused as pending", async () => {
    const error = await refusal();
    expect(error.code).toBe("checks_pending");
    expect(error.message).toContain("must pass its light check before it is delivered; it is queued (vq1, 1 of 1)");
    const [request] = queuedRequests(db);
    expect(request).toMatchObject({ pr_url: "local:flowryn/t1", head_sha: HEAD, policy_id: policy(), worktree: "/wt/t1", task_id: "t1" });
    expect(kicks).toBe(1);
    // A second call waits on the same request: it queues no other.
    expect((await refusal()).code).toBe("checks_pending");
    expect(queuedRequests(db)).toHaveLength(1);
    expect(kicks).toBe(1);
  });

  test("a failing step is refused with its last lines, and nothing is queued again at that head", async () => {
    ended("failed", { log: "lint: one.go:3: unused import\n" });
    const error = await refusal();
    expect(error.code).toBe("verify_failed");
    expect(error.message).toContain(`step \`${LIGHT}\` exited 2`);
    expect(error.message).toContain("lint: one.go:3: unused import");
    expect(error.help).toContain("deliver again");
    expect(queuedRequests(db)).toHaveLength(0);
  });

  test("a timeout runs once more, as the landing line's light check does, then the worker is told to report", async () => {
    const first = ended("failed", { timedOut: true });
    expect((await refusal()).code).toBe("checks_pending");
    expect(queuedRequests(db)).toHaveLength(1);
    expect(db.query("SELECT json_extract(payload, '$.of') AS of FROM events WHERE kind = 'verify.auto_rerun'").get()).toEqual({ of: first });
    tx(db, () => cancelRequest(db, queuedRequests(db)[0]!, "test: taken", now()));
    ended("failed", { timedOut: true });
    const error = await refusal();
    expect(error.code).toBe("verify_failed");
    expect(error.message).toContain("again after one automatic re-run");
    expect(error.help).toContain("report blocked");
  });

  test("a check that ended in an error is the leader's: the worker is told to report, and nothing is queued", async () => {
    ended("error");
    const error = await refusal();
    expect(error.code).toBe("verify_failed");
    expect(error.message).toContain("ended in an error");
    expect(error.help).toContain("report blocked");
    expect(queuedRequests(db)).toHaveLength(0);
  });

  test("a check the queue cancelled is refused with its reason", async () => {
    let calls = 0;
    // The queue cancels the request between this call's polls, as it does when the worktree's head moved.
    const sleep = async () => {
      calls++;
      const queued = queuedRequests(db)[0];
      if (queued) tx(db, () => cancelRequest(db, queued, "the head moved from aaaaaaaa to bbbbbbbb", now()));
    };
    const error = await refusal(deps({ sleep, waitMs: 60_000, now: () => 1_000_000 + calls }));
    expect(error.code).toBe("verify_cancelled");
    expect(error.message).toContain("the head moved");
    expect(getRequest(db, "vq1")?.state).toBe("cancelled");
  });

  test("a worktree whose head cannot be read is refused before anything is queued", async () => {
    const error = await refusal(deps({ git: async () => ({ code: 128, stdout: "", stderr: "fatal: not a git repository" }) }));
    expect(error.code).toBe("delivery_refused");
    expect(queuedRequests(db)).toHaveLength(0);
  });
});
