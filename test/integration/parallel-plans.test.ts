import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { waitUntil } from "../helpers/harness.ts";
import { sh } from "../helpers/scratch-git.ts";
import { makeShipEnv, type ShipEnv } from "../helpers/ship-env.ts";
import { useIntegrationTimeout } from "../helpers/integration-timeout.ts";

useIntegrationTimeout();

/**
 * Parallel plan phases (docs/notes/2026-11-29-phase-parallel-plan-8v.md) end to end: a real daemon,
 * fake workers that deliver --local, and a yolo local-only project with `landing = "batch"`. Two
 * independent phases of one plan run at once and land in one batch; two whose touches overlap take
 * turns, the second starting only once the first has landed.
 */

let env: ShipEnv | null = null;
const dirs: string[] = [];

afterEach(async () => {
  await env?.cleanup();
  env = null;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
}, 30_000);

const PASS = "printf ' 1 pass\\n 0 fail\\n 1 expect() calls\\nRan 1 tests across 1 file. [1.00ms]\\n'";

function query<T>(e: ShipEnv, sql: string, ...params: string[]): T[] {
  const db = e.fleet.h.db();
  try {
    return db.query(sql).all(...params) as T[];
  } finally {
    db.close();
  }
}

function runOf(e: ShipEnv, task: string): { id: string; state: string } | null {
  return query<{ id: string; state: string }>(e, "SELECT id, state FROM runs WHERE task_id = ?1 ORDER BY started_at DESC LIMIT 1", task)[0] ?? null;
}

/** Hold every verify on a file. */
function gated(): { step: string; open(): void } {
  const dir = mkdtempSync(join(tmpdir(), "fw-parallel-gate-"));
  dirs.push(dir);
  const gate = join(dir, "go");
  return { step: `while [ ! -f ${gate} ]; do sleep 0.1; done; ${PASS}`, open: () => writeFileSync(gate, "") };
}

/** A phase that waits for its report dir's `go` file, then commits `file` and delivers locally. */
function phase(title: string, touches: string, file: string): string {
  return [`## ${title}`, "after: none", `touches: ${touches}`, "FAKE: wait-file go", `FAKE: commit ${file} ${title}`, "FAKE: deliver-local"].join("\n");
}

function release(e: ShipEnv, task: string): void {
  mkdirSync(join(e.fleet.h.dataDir, task), { recursive: true });
  writeFileSync(join(e.fleet.h.dataDir, task, "go"), "");
}

async function filePlan(e: ShipEnv, text: string): Promise<{ plan: string; tasks: string[]; hints: string[] }> {
  const filed = await e.fleet.json(["plan", "web", "--body-file", "-"], { stdin: text });
  if (filed.code !== 0) throw new Error(`plan: ${JSON.stringify(filed.reply)}`);
  const data = filed.reply.data as { plan: string; phases: { task: string }[] };
  return { plan: data.plan, tasks: data.phases.map((p) => p.task), hints: (filed.reply.hints ?? []) as string[] };
}

/** A plain ship that delivers at once: its batch holds the landing line on the gate. */
async function blocker(e: ShipEnv): Promise<string> {
  const dispatched = await e.fleet.json(["dispatch", "web", "--kind", "ship", "--harness", "claude", "--body-file", "-"], { env: { FLOWRYN_TOKEN: e.leaderToken() }, stdin: "first\nFAKE: commit first.txt first\nFAKE: deliver-local\n" });
  if (dispatched.code !== 0) throw new Error(`dispatch: ${JSON.stringify(dispatched.reply)}`);
  const { task, run } = dispatched.reply.data as { task: string; run: string };
  await e.fleet.waitRun(run, (r) => r.state === "ready", "first delivered");
  await waitUntil(() => query(e, "SELECT 1 FROM landing_queue WHERE task_id = ?1 AND batch_id IS NOT NULL", task).length > 0, 60_000, "the first batch");
  return task;
}

describe("parallel plan phases", () => {
  test(
    "two independent phases run at once and land in one batch",
    async () => {
      const gate = gated();
      // Validation slots for the held landing verify and both phases: a fake worker does not redeliver after a ship-stage capacity wait.
      env = await makeShipEnv({ mode: "local-only", yolo: true, extraConfig: `[capacity]\nvalidation = 4\n[projects.web]\nverify = ${JSON.stringify([gate.step])}\nlanding = "batch"\nbatch_max = 4\n` });
      const e = env;
      const first = await blocker(e);
      const { plan, tasks, hints } = await filePlan(e, ["# Two at once", phase("API", "src/api/**", "api.txt"), phase("Page", "src/ui/**", "page.txt")].join("\n"));
      const [api, page] = tasks as [string, string];
      expect(hints.join("\n")).not.toContain("do not both declare touches");

      // Both start while neither has delivered.
      await waitUntil(() => runOf(e, api) !== null && runOf(e, page) !== null, 60_000, "both phases started");
      expect([runOf(e, api)!.state, runOf(e, page)!.state].every((s) => s !== "ready" && s !== "landed")).toBe(true);
      const shown = (await e.fleet.json(["show", plan])).reply.data as { graph: string[] };
      expect(shown.graph[0]).toStartWith("wave 1 1 API · touches src/api/**");
      expect(shown.graph[1]).toStartWith("       2 Page · touches src/ui/**");

      release(e, api);
      release(e, page);
      await waitUntil(() => query(e, "SELECT 1 FROM landing_queue WHERE task_id IN (?1, ?2) AND state = 'waiting'", api, page).length === 2, 60_000, "both phases in line");
      gate.open();
      await waitUntil(() => query(e, "SELECT 1 FROM landing_queue WHERE task_id IN (?1, ?2) AND state = 'landed'", api, page).length === 2, 120_000, "both phases landed");

      const built = query<{ payload: string }>(e, "SELECT payload FROM events WHERE kind = 'landing.batch_built' ORDER BY seq").map((r) => (JSON.parse(r.payload) as { members: { task: string }[] }).members.map((m) => m.task).toSorted());
      expect(built).toEqual([[first], [api, page].toSorted()]);
      expect(sh(e.fleet.repo, ["ls-tree", "--name-only", "main"]).split("\n")).toEqual(expect.arrayContaining(["first.txt", "api.txt", "page.txt"]));
    },
    { timeout: 240_000 },
  );

  test(
    "two phases whose touches overlap take turns: the second starts once the first has landed",
    async () => {
      env = await makeShipEnv({ mode: "local-only", yolo: true, extraConfig: `[projects.web]\nverify = ${JSON.stringify([PASS])}\nlanding = "batch"\n` });
      const e = env;
      const { plan, tasks } = await filePlan(e, ["# Shared files", phase("API", "src/api/**", "api.txt"), phase("API docs", "src/api/README.md", "docs.txt")].join("\n"));
      const [api, docs] = tasks as [string, string];

      await waitUntil(() => runOf(e, api) !== null, 60_000, "the first phase started");
      await Bun.sleep(1_500);
      expect(runOf(e, docs)).toBeNull();
      const shown = JSON.stringify((await e.fleet.json(["show", plan])).reply.data);
      expect(shown).toContain("to land: its touches src/api/README.md overlaps src/api/**");
      // A phase held by overlap is waiting, not stuck: no wait alarm for it.
      expect(query(e, "SELECT 1 FROM items WHERE kind = 'phase_blocked' AND task_id = ?1", docs)).toHaveLength(0);

      release(e, api);
      await waitUntil(() => runOf(e, docs) !== null, 120_000, "the second phase started");
      const landed = query<{ seq: number }>(e, "SELECT seq FROM events WHERE kind IN ('run.landed','run.cleaned') AND task_id = ?1 ORDER BY seq LIMIT 1", api)[0];
      const started = query<{ seq: number }>(e, "SELECT seq FROM events WHERE kind = 'phase.started' AND task_id = ?1", docs)[0];
      expect(landed).toBeDefined();
      expect(started!.seq).toBeGreaterThan(landed!.seq);
    },
    { timeout: 240_000 },
  );
});
