import { afterEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import type { FakeCheck } from "../helpers/fake-github.ts";
import type { FleetEnv } from "../helpers/fleet-env.ts";
import { waitUntil } from "../helpers/harness.ts";
import { makeShipEnv, type ShipEnv } from "../helpers/ship-env.ts";
import { useIntegrationTimeout } from "../helpers/integration-timeout.ts";

useIntegrationTimeout();

/**
 * The CI-wait watchdog end to end (task pipeline-watchdog-and-pt): a
 * no-mistakes ship through the real CLI, the fake Herdr and worker, a fake
 * GitHub whose PR has no checks (Actions off), and the test homes'
 * no-mistakes stand-in reporting the pipeline in its `ci` step past
 * `[validation] ci_wait_alert`. The daemon opens one decision reserved for
 * the user; the Claude leader relays the user's answer; the worker gets the
 * steer that carries it out.
 */

let ship: ShipEnv | null = null;

afterEach(async () => {
  await ship?.cleanup();
  ship = null;
});

const T = 120_000;

function rows<R>(f: FleetEnv, sql: string, ...params: string[]): R[] {
  const db = f.h.db();
  try {
    return db.query(sql).all(...params) as R[];
  } finally {
    db.close();
  }
}

interface Wait {
  id: string;
  state: string;
  answer: string | null;
  recommendation: string;
  question: string;
}

function ciWaits(f: FleetEnv, run: string): Wait[] {
  return rows<Wait>(f, "SELECT id, state, answer, recommendation, question FROM decisions WHERE origin = 'ci-wait' AND run_id = ?1 ORDER BY created_at", run);
}

function steers(f: FleetEnv, run: string): string[] {
  return rows<{ body: string }>(f, "SELECT body FROM messages WHERE run_id = ?1 ORDER BY created_at, id", run).map((m) => m.body);
}

/** A ship whose PR is open with no checks, its pipeline waiting in `ci` for 90 min, the worker waiting for `go` before it delivers. */
async function stalledShip(e: ShipEnv, opts: { checks?: FakeCheck[]; awaitDecision?: boolean; beforeStall?: () => void } = {}): Promise<{ task: string; run: string }> {
  const f = e.fleet;
  e.github.repo("acme/web").defaultChecks = opts.checks ?? [];
  const steps = ["Waits on CI", "FAKE: commit b.txt b", "FAKE: verb stage begin ship", "FAKE: push", `FAKE: pr ${e.github.apiUrl} acme/web`, "FAKE: wait-file go", "FAKE: deliver-pr", "FAKE: sleep 600000"].join("\n");
  const { task, run } = await f.dispatch(steps, { kind: "ship" });
  await waitUntil(() => e.github.repo("acme/web").prs.length === 1, 30_000, "the PR");
  opts.beforeStall?.();
  const branch = f.run(run).branch;
  writeFileSync(
    join(f.h.home, "nm-status"),
    [
      "run:",
      '  id: "01NMSTALL"',
      `  branch: ${branch}`,
      "  status: running",
      "  head: abc",
      `  pr: "${e.github.prUrl("acme/web", 1)}"`,
      "  active_steps[1]{step,status,active_for,last_activity,agent_pid,round}:",
      '    ci,running,1h30m,"1m ago: log: waiting for checks to register","",starting',
      "",
    ].join("\n"),
  );
  if (opts.awaitDecision ?? true) await waitUntil(() => ciWaits(f, run).length === 1, 30_000, "the CI-wait decision");
  return { task, run };
}

describe("the CI-wait watchdog", () => {
  test(
    "a stalled ship asks the user once; the leader relays accept-without-ci; the worker is told to end the wait and deliver; the merge prompt names the answer",
    async () => {
      ship = await makeShipEnv({ mode: "no-mistakes" });
      const e = ship;
      const f = e.fleet;
      const { task, run } = await stalledShip(e);
      const leader = await e.claude();
      await leader.start();
      const [d] = ciWaits(f, run);
      expect(d).toMatchObject({ state: "open", recommendation: "keep-waiting" });
      expect(d!.question).toContain("waited 90 min in CI with no checks registered");
      const item = rows<{ id: string; kind: string; line: string }>(f, "SELECT id, kind, line FROM items WHERE decision_id = ?1", d!.id)[0]!;
      expect(item.kind).toBe("worker_question");

      // Skipping CI waives a merge check: the leader cannot pick it by itself.
      const alone = await leader.runBash(`flowryn decide ${d!.id} accept-without-ci --rationale "CI is off" --json`, { approve: true });
      expect(alone.code).toBe(2);
      expect(alone.stdout).toContain("reserved_decision");

      // The user's word, through Claude's prompt.
      const relayed = await leader.runBash(`flowryn decide ${d!.id} accept-without-ci --by captain --json`, { approve: true });
      expect(relayed).toMatchObject({ prompted: true, ran: true, code: 0 });
      await waitUntil(() => steers(f, run).length === 1, 15_000, "the steer");
      expect(steers(f, run)[0]).toContain("no-mistakes axi abort");
      expect(ciWaits(f, run)[0]).toMatchObject({ state: "answered", answer: "accept-without-ci" });

      // The worker ends the wait (the stand-in's run ends) and delivers a PR with no checks.
      writeFileSync(join(f.h.home, "nm-status"), "run: null\n");
      writeFileSync(join(f.h.dataDir, task, "go"), "");
      await f.waitRun(run, (r) => r.state === "ready", "the delivery", 30_000);
      const no = await leader.runBash(`flowryn merge ${task} --json`, { approve: false });
      expect(no).toMatchObject({ prompted: true, ran: false });
      expect(leader.prompts.at(-1)).toContain(`the user accepted it without CI (${d!.id})`);
      // No second question for the same pipeline run.
      expect(ciWaits(f, run)).toHaveLength(1);
    },
    T,
  );

  test(
    "an open question is not dismissed; deferred, the leader dismisses it and tells the worker nothing",
    async () => {
      ship = await makeShipEnv({ mode: "no-mistakes" });
      const e = ship;
      const f = e.fleet;
      const { run } = await stalledShip(e);
      const leader = await e.claude();
      await leader.start();
      const [d] = ciWaits(f, run);
      const item = rows<{ id: string }>(f, "SELECT id FROM items WHERE decision_id = ?1", d!.id)[0]!;
      expect((await leader.runBash(`flowryn dismiss ${item.id} --json`, { approve: true })).code).toBe(2);
      expect(ciWaits(f, run)[0]!.state).toBe("open");
      expect((await leader.runBash(`flowryn decision defer ${d!.id} --until 2099-01-01 --json`, { approve: true })).code).toBe(0);
      const dismissed = await leader.runBash(`flowryn dismiss ${item.id} --json`, { approve: true });
      expect(dismissed.code).toBe(0);
      expect(ciWaits(f, run)[0]!.state).toBe("dismissed");
      expect(steers(f, run)).toEqual([]);
    },
    T,
  );
});

/** main on origin gains `no_ci: true` (CI off), as Flowryn's own .no-mistakes.yaml says. */
function mainSaysNoCi(f: FleetEnv): void {
  const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
  writeFileSync(join(f.repo, ".no-mistakes.yaml"), "# settings\nno_ci: true\n");
  for (const args of [["add", ".no-mistakes.yaml"], ["commit", "-q", "-m", "no_ci"], ["push", "-q", "origin", "main"]]) {
    const r = spawnSync("git", args, { cwd: f.repo, env });
    if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  }
}

interface Settled extends Wait {
  answered_by: string | null;
  answered_via: string | null;
  rationale: string | null;
}

describe("a no_ci project's CI wait", () => {
  test(
    "is accepted without CI by Flowryn: no item, a policy answer, the worker steered to deliver; the merge prompt names Flowryn; the user can still undo it",
    async () => {
      ship = await makeShipEnv({ mode: "no-mistakes" });
      const e = ship;
      const f = e.fleet;
      mainSaysNoCi(f);
      const { task, run } = await stalledShip(e);
      await waitUntil(() => steers(f, run).length === 1, 15_000, "the no_ci steer");
      const [d] = rows<Settled>(f, "SELECT id, state, answer, recommendation, question, answered_by, answered_via, rationale FROM decisions WHERE origin = 'ci-wait' AND run_id = ?1", run);
      expect(d).toMatchObject({ state: "answered", answer: "accept-without-ci", answered_by: "policy", answered_via: "no-ci", rationale: "no_ci project: verify is the merge gate" });
      expect(rows(f, "SELECT id FROM items WHERE decision_id = ?1", d!.id)).toEqual([]);
      const kinds = rows<{ kind: string; payload: string }>(f, "SELECT kind, payload FROM events WHERE kind IN ('decision.opened', 'decision.answered') AND payload LIKE ?1 ORDER BY seq", `%"${d!.id}"%`);
      expect(kinds.map((k) => k.kind)).toEqual(["decision.opened", "decision.answered"]);
      expect(JSON.parse(kinds[0]!.payload)).toMatchObject({ auto_answer: "accept-without-ci", why: "no_ci project: verify is the merge gate" });
      expect(steers(f, run)[0]).toStartWith(`Flowryn (a no_ci project: verify is the merge gate) accepted this ship without CI (${d!.id}).`);
      expect(steers(f, run)[0]).toContain("no-mistakes axi abort");

      writeFileSync(join(f.h.home, "nm-status"), "run: null\n");
      writeFileSync(join(f.h.dataDir, task, "go"), "");
      await f.waitRun(run, (r) => r.state === "ready", "the delivery", 30_000);
      const leader = await e.claude();
      await leader.start();
      const no = await leader.runBash(`flowryn merge ${task} --json`, { approve: false });
      expect(no).toMatchObject({ prompted: true, ran: false });
      expect(leader.prompts.at(-1)).toContain(`Flowryn accepted it without CI as a no_ci project (${d!.id})`);
      expect(ciWaits(f, run)).toHaveLength(1);
    },
    T,
  );

  test(
    "the user can undo Flowryn's answer while the run is live: the worker is steered to the new choice",
    async () => {
      ship = await makeShipEnv({ mode: "no-mistakes" });
      const e = ship;
      const f = e.fleet;
      mainSaysNoCi(f);
      const { run } = await stalledShip(e);
      await waitUntil(() => steers(f, run).length === 1, 15_000, "the no_ci steer");
      const [d] = ciWaits(f, run);
      const leader = await e.claude();
      await leader.start();
      const undo = await leader.runBash(`flowryn decide ${d!.id} merge-main --by captain --json`, { approve: true });
      expect(undo).toMatchObject({ prompted: true, ran: true, code: 0 });
      await waitUntil(() => steers(f, run).length === 2, 15_000, "the undo steer");
      expect(steers(f, run)[1]).toContain(`The user changed the answer to ${d!.id} from accept-without-ci (no-ci) to merge-main.`);
      expect(rows<Settled>(f, "SELECT id, state, answer, recommendation, question, answered_by, answered_via, rationale FROM decisions WHERE id = ?1", d!.id)[0]).toMatchObject({ answer: "merge-main", answered_by: "captain" });
    },
    T,
  );

  test(
    "a branch cut before main gained no_ci still asks the user (recommending merge-main)",
    async () => {
      ship = await makeShipEnv({ mode: "no-mistakes" });
      const e = ship;
      const f = e.fleet;
      const { run } = await stalledShip(e, { beforeStall: () => mainSaysNoCi(f) });
      const [d] = ciWaits(f, run);
      expect(d).toMatchObject({ state: "open", answer: null, recommendation: "merge-main" });
      expect(rows<{ kind: string }>(f, "SELECT kind FROM items WHERE decision_id = ?1", d!.id)).toEqual([{ kind: "worker_question" }]);
      expect(steers(f, run)).toEqual([]);
    },
    T,
  );

  test(
    "a PR with a pending check accepts nothing and asks nothing",
    async () => {
      ship = await makeShipEnv({ mode: "no-mistakes" });
      const e = ship;
      const f = e.fleet;
      mainSaysNoCi(f);
      const { run } = await stalledShip(e, { checks: [{ name: "ci/test", state: "pending" }], awaitDecision: false });
      await Bun.sleep(8_000);
      expect(ciWaits(f, run)).toEqual([]);
      expect(steers(f, run)).toEqual([]);
    },
    T,
  );
});
