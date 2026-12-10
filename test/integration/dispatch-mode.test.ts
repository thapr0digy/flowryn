import { afterEach, describe, expect, test } from "bun:test";
import { makeFleetEnv, type FleetEnv } from "../helpers/fleet-env.ts";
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
