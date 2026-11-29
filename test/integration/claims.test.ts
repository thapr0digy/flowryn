import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { makeFleetEnv, type FleetEnv } from "../helpers/fleet-env.ts";
import { useIntegrationTimeout } from "../helpers/integration-timeout.ts";

useIntegrationTimeout();

/**
 * Verifier stages through the CLI and a real daemon (docs/notes/2026-11-28-phase-adversarial-verifi-7e.md), on
 * the fixture workflow build → verify (verifier) → ship. One dispatch body scripts both sessions: `FAKE: in
 * <stage>` steps run only in the session launched at that stage, so the builder builds and the fresh verifier
 * judges. The brief's two numbered requirements are the claims.
 */

let fleet: FleetEnv | null = null;

afterEach(async () => {
  await fleet?.cleanup();
  fleet = null;
});

const WORKFLOW = '[workflows.verified]\nstages = [ { id = "build" }, { id = "verify", verifier = true }, { id = "ship", gate = "merge" } ]\n';

function script(c2: { verdict: "pass" | "fail"; why?: string }, afterVerify: string, beforeVerdict = ""): string {
  const claims = { claims: [{ id: "c1", verdict: "pass", how: "POST with an empty name", evidence: ["c1.txt"] }, { id: "c2", verdict: c2.verdict, how: "opened it at 390x844", ...(c2.why ? { why: c2.why } : {}), evidence: ["c2.png"] }] };
  return [
    "Fix the name form",
    "",
    "## Requirements",
    "1. Returns 400 on an empty name.",
    "2. The banner shows on a phone.",
    "",
    "FAKE: in build commit form.txt the form",
    "FAKE: in build stage-done",
    "FAKE: in verify write verify/r1/c1.txt HTTP/1.1 400 Bad Request",
    "FAKE: in verify write verify/r1/c2.png a screenshot",
    `FAKE: in verify write claims.json ${JSON.stringify(claims)}`,
    ...(beforeVerdict ? [beforeVerdict] : []),
    "FAKE: in verify stage-done --claims-file $FLOWRYN_REPORT_DIR/claims.json",
    afterVerify,
    "FAKE: sleep 120000",
  ].join("\n");
}

function one<T>(f: FleetEnv, sql: string, ...params: string[]): T | null {
  const db = f.h.db();
  try {
    return db.query(sql).get(...params) as T | null;
  } finally {
    db.close();
  }
}

function payloads(f: FleetEnv, run: string, kind: string): Record<string, unknown>[] {
  const db = f.h.db();
  try {
    return (db.query("SELECT payload FROM events WHERE run_id = ?1 AND kind = ?2 ORDER BY seq").all(run, kind) as { payload: string }[]).map((r) => JSON.parse(r.payload) as Record<string, unknown>);
  } finally {
    db.close();
  }
}

describe("a verifier stage", () => {
  test(
    "acceptance (false fixture): one claim is false, the fresh verifier fails it with evidence, and the task goes back to the builder's own session",
    async () => {
      fleet = await makeFleetEnv({ extraConfig: WORKFLOW });
      const f = fleet;
      const body = script({ verdict: "fail", why: "the banner is cut off at 390 px" }, "FAKE: in build sleep 120000");
      const dispatched = await f.json(["dispatch", "web", "--kind", "ship", "--workflow", "verified", "--body-file", "-"], { stdin: body });
      expect(dispatched.code).toBe(0);
      const { task, run } = dispatched.reply.data as { task: string; run: string };
      const builder = (await f.waitRun(run, (r) => r.agent_session !== null && r.worker_started_at !== null, "the builder")).agent_session!;

      // The verifier is a fresh session; the builder's is parked while it works.
      await f.waitRun(run, (r) => r.stage === "verify" && r.agent_session !== builder && r.parked_session === builder, "the fresh verifier", 30_000);
      // Its verdict sends the run back to build, and the builder's own session resumes.
      await f.waitRun(run, (r) => r.stage === "build" && r.agent_session === builder && r.parked_session === null && r.pending_launch === null && r.worker_started_at !== null, "the builder back in build", 30_000);

      expect(one<{ state: string; head_sha: string | null }>(f, "SELECT state, head_sha FROM claim_rounds WHERE run_id = ?1", run)).toMatchObject({ state: "failed" });
      expect(one<{ head_sha: string | null }>(f, "SELECT head_sha FROM claim_rounds WHERE run_id = ?1", run)!.head_sha).toMatch(/^[0-9a-f]{40}$/);
      expect(payloads(f, run, "run.fresh_worker")).toEqual([{ stage: "verify", parked: true }]);
      expect(payloads(f, run, "run.relaunch").at(-1)).toMatchObject({ stage: "build", session: builder });
      expect(payloads(f, run, "stage.requested").at(-1)).toMatchObject({ stage: "build", from: "verify", builder_resumed: true });

      // The builder's task file carries the failed claim, the verifier's reason and the evidence path; never the verifier's own steps.
      const report = join(f.h.dataDir, task);
      const taskFile = readFileSync(join(f.h.stateDir, "runs", run, "task.md"), "utf8");
      expect(taskFile).toContain("Flowryn stage build (1 of 3");
      expect(taskFile).toContain("failed 1 of 2 claims");
      expect(taskFile).toContain(`c2: The banner shows on a phone. — the banner is cut off at 390 px (tried: opened it at 390x844; evidence: ${report}/verify/r1/c2.png)`);
      expect(existsSync(join(report, "verify", "r1", "c2.png"))).toBe(true);

      const shown = JSON.stringify((await f.json(["show", task])).reply.data);
      expect(shown).toContain("cr1 · stage verify r1 · failed");
      expect(shown).toContain("c2: The banner shows on a phone. → fail: the banner is cut off at 390 px");
    },
    { timeout: 120_000 },
  );

  test(
    "acceptance (true fixture): every claim holds, so ship starts in the builder's session and the task delivers",
    async () => {
      fleet = await makeFleetEnv({ extraConfig: WORKFLOW });
      const f = fleet;
      const dispatched = await f.json(["dispatch", "web", "--kind", "ship", "--workflow", "verified", "--body-file", "-"], { stdin: script({ verdict: "pass" }, "FAKE: in ship deliver-local") });
      expect(dispatched.code).toBe(0);
      const { task, run } = dispatched.reply.data as { task: string; run: string };
      const builder = (await f.waitRun(run, (r) => r.agent_session !== null && r.worker_started_at !== null, "the builder")).agent_session!;
      const delivered = await f.waitRun(run, (r) => r.state === "ready", "the delivery", 60_000);
      expect(delivered).toMatchObject({ stage: "ship", agent_session: builder, parked_session: null });
      expect(one<{ state: string }>(f, "SELECT state FROM claim_rounds WHERE run_id = ?1", run)).toEqual({ state: "passed" });
      expect(payloads(f, run, "claims.settled")).toEqual([expect.objectContaining({ outcome: "passed", passed: 2, failed: 0, untestable: 0 })]);
      const shown = JSON.stringify((await f.json(["show", task])).reply.data);
      expect(shown).toContain("cr1 · stage verify r1 · passed");
    },
    { timeout: 120_000 },
  );

  test(
    "a tracked edit the builder left uncommitted is the round's starting point: the launcher records its diff's hash and the verdict still routes",
    async () => {
      fleet = await makeFleetEnv({ extraConfig: WORKFLOW });
      const f = fleet;
      const body = script({ verdict: "pass" }, "FAKE: in ship sleep 120000").replace("FAKE: in build stage-done", "FAKE: in build scratch form.txt the builder's uncommitted edit\nFAKE: in build stage-done");
      const { run } = (await f.json(["dispatch", "web", "--kind", "ship", "--workflow", "verified", "--body-file", "-"], { stdin: body })).reply.data as { run: string };
      const shipping = await f.waitRun(run, (r) => r.stage === "ship", "ship after the verdict", 60_000);
      const diff = Bun.spawnSync(["git", "diff", "--no-color", "--no-ext-diff", "HEAD"], { cwd: shipping.worktree_path });
      expect(diff.stdout.toString()).toContain("+the builder's uncommitted edit");
      const expected = createHash("sha256").update(diff.stdout).digest("hex");
      expect(one<{ state: string; tree_sha: string | null }>(f, "SELECT state, tree_sha FROM claim_rounds WHERE run_id = ?1", run)).toEqual({ state: "passed", tree_sha: expected });
    },
    { timeout: 120_000 },
  );

  test(
    "a verifier that commits is refused: it never changes what it judges, and the round stays open",
    async () => {
      fleet = await makeFleetEnv({ extraConfig: WORKFLOW });
      const f = fleet;
      const body = script({ verdict: "pass" }, "FAKE: in verify sleep 120000", "FAKE: in verify commit form.txt fixed by the verifier");
      const { task, run } = (await f.json(["dispatch", "web", "--kind", "ship", "--workflow", "verified", "--body-file", "-"], { stdin: body })).reply.data as { task: string; run: string };
      const repliesFile = join(f.h.dataDir, task, "fake-replies.jsonl");
      const deadline = Date.now() + 60_000;
      const claimsReply = (): { code: number; reply: string } | undefined =>
        existsSync(repliesFile)
          ? readFileSync(repliesFile, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { args: string[]; code: number; reply: string }).find((r) => r.args.includes("--claims-file"))
          : undefined;
      while (!claimsReply() && Date.now() < deadline) await Bun.sleep(200);
      const refused = JSON.parse(claimsReply()!.reply) as { error: { code: string; message: string } };
      expect(refused.error.code).toBe("verifier_changed_tree");
      expect(refused.error.message).toContain("where your stage started");
      expect(one<{ state: string }>(f, "SELECT state FROM claim_rounds WHERE run_id = ?1", run)).toEqual({ state: "open" });
      expect(f.run(run)).toMatchObject({ stage: "verify", stage_state: "active" });
    },
    { timeout: 120_000 },
  );
});
