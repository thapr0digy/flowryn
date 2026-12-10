import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeFleetEnv, type FleetEnv } from "../helpers/fleet-env.ts";
import { waitUntil } from "../helpers/harness.ts";
import { sh } from "../helpers/scratch-git.ts";
import { makeShipEnv, type ShipEnv } from "../helpers/ship-env.ts";
import { useIntegrationTimeout } from "../helpers/integration-timeout.ts";

useIntegrationTimeout();

const envs: FleetEnv[] = [];
afterEach(async () => {
  for (const env of envs.splice(0)) await env.cleanup();
});

describe("dispatch --fixes-main (a break on main is a correction)", () => {
  test("a ship that fixes main records what broke with its task and title, now or queued; the corrections list shows it", async () => {
    const env = await makeFleetEnv({ mode: "no-mistakes", origin: true });
    envs.push(env);
    const now = await env.json(["dispatch", "web", "--kind", "ship", "--fixes-main", "nightly: TestScanWorker timeout", "--body-file", "-"], { stdin: "Fix the nightly scan worker timeout\nFAKE: sleep 60000" });
    expect(now.code).toBe(0);
    const task = (now.reply.data as { task: string }).task;
    const queued = await env.json(["dispatch", "web", "--kind", "ship", "--blocked-by", task, "--fixes-main", "lint", "--body-file", "-"], { stdin: "Fix lint on main" });
    expect(queued.code).toBe(0);
    const db = env.h.db();
    const events = (db.query("SELECT task_id, payload FROM events WHERE kind = 'main.fix_filed' ORDER BY seq").all() as { task_id: string; payload: string }[]).map((e) => ({ task: e.task_id, ...JSON.parse(e.payload) }));
    db.close();
    expect(events).toEqual([
      { task, project: "web", title: "Fix the nightly scan worker timeout", broke: "nightly: TestScanWorker timeout", by: "leader" },
      { task: (queued.reply.data as { task: string }).task, project: "web", title: "Fix lint on main", broke: "lint", by: "leader" },
    ]);
    const list = await env.json(["corrections", "web"]);
    expect((list.reply.data as { corrections: { source: string; task: string }[] }).corrections.map((c) => [c.source, c.task])).toEqual([
      ["main-fix", task],
      ["main-fix", (queued.reply.data as { task: string }).task],
    ]);
  });

  test("a scout or an ask fixes nothing, and what broke must be said, in one line: refused before anything is filed", async () => {
    const env = await makeFleetEnv({ mode: "no-mistakes", origin: true });
    envs.push(env);
    for (const [kind, broke] of [
      ["scout", "lint"],
      ["ask", "lint"],
      ["ship", "  "],
      ["ship", "x".repeat(201)],
    ] as const) {
      const refused = await env.json(["dispatch", "web", "--kind", kind, "--fixes-main", broke, "--body-file", "-"], { stdin: "Look at lint" });
      expect(refused.code).toBe(3);
      expect(JSON.stringify(refused.reply)).toContain("--fixes-main");
    }
    const db = env.h.db();
    expect(db.query("SELECT COUNT(*) AS n FROM events WHERE kind IN ('main.fix_filed', 'run.dispatched')").get()).toEqual({ n: 0 });
    db.close();
  });
});

describe("dispatch --mode", () => {
  test("a no-mistakes project sends internal work direct-PR with a reason", async () => {
    const env = await makeFleetEnv({ mode: "no-mistakes", origin: true });
    envs.push(env);
    const noReason = await env.json(["dispatch", "web", "--kind", "ship", "--mode", "direct-PR", "--body-file", "-"], { stdin: "CI tweak\nFAKE: sleep 60000" });
    expect(noReason.code).toBe(3);
    const ok = await env.json(["dispatch", "web", "--kind", "ship", "--mode", "direct-PR", "--mode-reason", "internal CI config only", "--body-file", "-"], { stdin: "CI tweak\nFAKE: sleep 60000" });
    expect(ok.code).toBe(0);
    expect(ok.reply.data).toMatchObject({ mode: "direct-PR" });
    const task = (ok.reply.data as { task: string }).task;
    const shown = await env.json(["show", task]);
    expect(shown.reply.data).toMatchObject({ mode: "direct-PR (internal CI config only)" });
    // cutover C3 fix: the override is part of the dispatch event's audit trail, not just the live task_policy row.
    const run = (ok.reply.data as { run: string }).run;
    const db = env.h.db();
    const event = db.query("SELECT payload FROM events WHERE kind = 'run.dispatched' AND run_id = ?1").get(run) as { payload: string };
    db.close();
    expect(JSON.parse(event.payload)).toMatchObject({ mode: "direct-PR", mode_reason: "internal CI config only" });
  });

  test("dispatch with no --mode carries no mode/mode_reason in the dispatch event", async () => {
    const env = await makeFleetEnv({ mode: "no-mistakes", origin: true });
    envs.push(env);
    const ok = await env.json(["dispatch", "web", "--kind", "ship", "--body-file", "-"], { stdin: "plain task\nFAKE: sleep 60000" });
    expect(ok.code).toBe(0);
    const run = (ok.reply.data as { run: string }).run;
    const db = env.h.db();
    const event = db.query("SELECT payload FROM events WHERE kind = 'run.dispatched' AND run_id = ?1").get(run) as { payload: string };
    db.close();
    expect(JSON.parse(event.payload)).not.toHaveProperty("mode");
    expect(JSON.parse(event.payload)).not.toHaveProperty("mode_reason");
  });

  test("local-only on a project that is not local-only is refused", async () => {
    const env = await makeFleetEnv({ mode: "no-mistakes", origin: true });
    envs.push(env);
    const refused = await env.json(["dispatch", "web", "--kind", "ship", "--mode", "local-only", "--mode-reason", "x", "--body-file", "-"], { stdin: "x" });
    expect(refused.code).toBe(2);
  });
  test("a pushing mode on a local-only project with no remote is refused", async () => {
    const env = await makeFleetEnv();
    envs.push(env);
    for (const mode of ["direct-PR", "no-mistakes"]) {
      const refused = await env.json(["dispatch", "web", "--kind", "ship", "--mode", mode, "--mode-reason", "x", "--body-file", "-"], { stdin: "x" });
      expect(refused.code).toBe(2);
      expect(JSON.stringify(refused.reply)).toContain("has no remote");
    }
  });

  test("a queued dispatch (--blocked-by) carries the override in its plan.filed event", async () => {
    const env = await makeFleetEnv({ mode: "no-mistakes", origin: true });
    envs.push(env);
    const blocker = await env.json(["dispatch", "web", "--kind", "ship", "--body-file", "-"], { stdin: "first\nFAKE: sleep 60000" });
    expect(blocker.code).toBe(0);
    const queued = await env.json(["dispatch", "web", "--kind", "ship", "--blocked-by", (blocker.reply.data as { task: string }).task, "--mode", "direct-PR", "--mode-reason", "docs only", "--body-file", "-"], { stdin: "second" });
    expect(queued.code).toBe(0);
    const plan = (queued.reply.data as { plan: string }).plan;
    const db = env.h.db();
    const events = (db.query("SELECT payload FROM events WHERE kind = 'plan.filed'").all() as { payload: string }[]).map((e) => JSON.parse(e.payload) as Record<string, unknown>);
    db.close();
    expect(events.find((e) => e.plan === plan)).toMatchObject({ mode: "direct-PR", mode_reason: "docs only" });
  });
});

/**
 * A task delivers by its project's mode as it is now (docs/notes/2026-12-09-a-task-s-55.md): one filed
 * while the project was local-only cannot land locally once the project delivers by PR, unless it
 * carries an explicit override with a reason.
 */
/** A ship filed now on the local-only project that commits, waits for the test's go, then delivers --local. */
async function fileLocalShip(e: ShipEnv, extra: string[] = []): Promise<{ task: string; run: string }> {
  const body = "Local ship\nFAKE: commit one.txt one\nFAKE: wait-file go\nFAKE: deliver-local\nFAKE: sleep 120000";
  const filed = await e.fleet.json(["dispatch", "web", "--kind", "ship", "--harness", "claude", ...extra, "--body-file", "-"], { stdin: body });
  if (filed.code !== 0) throw new Error(`dispatch: ${JSON.stringify(filed.reply)}`);
  return filed.reply.data as { task: string; run: string };
}

/** Lets the task's worker go on to its delivery, once it has started and made its report directory. */
async function go(e: ShipEnv, task: string): Promise<void> {
  const dir = join(e.fleet.h.dataDir, task);
  await waitUntil(() => existsSync(dir), 30_000, `${task}'s worker started`);
  writeFileSync(join(dir, "go"), "");
}

function policyMode(e: ShipEnv, task: string): string {
  const db = e.fleet.h.db();
  try {
    return (db.query("SELECT delivery_mode FROM task_policy WHERE task_id = ?1").get(task) as { delivery_mode: string }).delivery_mode;
  } finally {
    db.close();
  }
}

describe("a task follows its project's delivery mode", () => {
  let ship: ShipEnv | null = null;
  afterEach(async () => {
    await ship?.cleanup();
    ship = null;
  }, 30_000);

  test("a task filed local-only is refused deliver --local once its project delivers by PR", async () => {
    ship = await makeShipEnv({ mode: "local-only" });
    const e = ship;
    const { task, run } = await fileLocalShip(e);
    expect(policyMode(e, task)).toBe("local-only");
    // The project moved to direct-PR after the task was filed, as appsec-signal did on 2026-12-02: its row is stale.
    const db = e.fleet.h.db();
    db.query("UPDATE projects SET delivery_mode = 'direct-PR' WHERE id = 'web'").run();
    db.close();
    await go(e, task);
    const [refused] = await e.replies(task, 1);
    expect(refused!.code).toBe(3);
    expect((refused!.reply.error as { message: string }).message).toContain("this task ships through direct-PR: deliver --pr <url>");
    expect(e.fleet.events(run)).not.toContain("run.delivered");
  });

  test("an explicit local-only override keeps delivering locally; project set moves only tasks without one", async () => {
    ship = await makeShipEnv({ mode: "local-only" });
    const e = ship;
    const pinned = await fileLocalShip(e, ["--mode", "local-only", "--mode-reason", "fixture repo, no PR flow"]);
    const plain = await fileLocalShip(e);
    const set = await e.fleet.json(["project", "set", "web", "--mode", "direct-PR"]);
    expect(set.code).toBe(0);
    expect((set.reply.data as { followed: string[] }).followed).toEqual([plain.task]);
    expect(policyMode(e, plain.task)).toBe("direct-PR");
    expect(policyMode(e, pinned.task)).toBe("local-only");
    await go(e, pinned.task);
    const [delivered] = await e.replies(pinned.task, 1);
    expect(delivered!.code).toBe(0);
    await e.fleet.waitRun(pinned.run, (r) => r.state === "ready", "the pinned task delivered locally");
  });

  test("a local delivery made while local-only is refused at landing once its project delivers by PR, unless overridden", async () => {
    ship = await makeShipEnv({ mode: "local-only" });
    const e = ship;
    const plain = await fileLocalShip(e);
    const pinned = await fileLocalShip(e, ["--mode", "local-only", "--mode-reason", "fixture repo, no PR flow"]);
    for (const t of [plain, pinned]) {
      await go(e, t.task);
      await e.fleet.waitRun(t.run, (r) => r.state === "ready", `${t.task} delivered locally`);
    }
    const db = e.fleet.h.db();
    db.query("UPDATE projects SET delivery_mode = 'direct-PR' WHERE id = 'web'").run();
    db.close();
    const mainBefore = sh(e.fleet.repo, ["rev-parse", "main"]);

    expect((await e.approve(plain.task)).ok).toBe(true);
    const refused = await e.call("merge", { task: plain.task });
    expect(refused.error).toMatchObject({ code: "delivery_refused" });
    expect(refused.error!.message).toContain(`${plain.task} delivered a local branch but web now ships through direct-PR`);
    expect(sh(e.fleet.repo, ["rev-parse", "main"])).toBe(mainBefore);
    expect(e.fleet.run(plain.run).state).toBe("ready");

    expect((await e.approve(pinned.task)).ok).toBe(true);
    expect((await e.call("merge", { task: pinned.task })).ok).toBe(true);
    await e.fleet.waitRun(pinned.run, (r) => r.state === "landed" || r.state === "cleaned", "the pinned task landed");
    expect(sh(e.fleet.repo, ["show", "main:one.txt"])).toBe("one");
  });
});
