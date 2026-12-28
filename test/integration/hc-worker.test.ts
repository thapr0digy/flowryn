/**
 * Workers on herdr-core (`[workers] terminal = "hc"`, docs/notes/2026-12-14-hc-backend-s5.md)
 * against the fake host speaking hc's API (test/helpers/fake-herdr.ts, dialect "hc"). The daemon,
 * pane shell, journal and process table are real; no real hc is reached.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeFleetEnv, type FleetEnv } from "../helpers/fleet-env.ts";
import { waitUntil } from "../helpers/harness.ts";
import { useIntegrationTimeout } from "../helpers/integration-timeout.ts";
import { FLOWRYN_TERMINAL } from "../../src/runtime/hc/client.ts";

useIntegrationTimeout();

const envs: FleetEnv[] = [];
async function fleet(options: Parameters<typeof makeFleetEnv>[0] = {}): Promise<FleetEnv> {
  const env = await makeFleetEnv({ ...options, terminal: "hc" });
  envs.push(env);
  return env;
}
afterEach(async () => {
  for (const env of envs.splice(0)) await env.cleanup();
});

const delivered = (r: { state: string }) => r.state === "landed" || r.state === "cleaned";

describe("a worker on hc", () => {
  test(
    "a scout launches in a labelled terminal with only its run's env, delivers, and its terminal is removed",
    async () => {
      const env = await fleet();
      const { task, run } = await env.dispatch("Scout\nFAKE: sleep 300\nFAKE: deliver summary.md fine on hc\nFAKE: sleep 30000");
      const cleaned = await env.waitRun(run, (r) => r.state === "cleaned", "the scout cleaned up");
      expect(cleaned.herdr_session).toStartWith("hc:");
      expect(cleaned.pane_id).toMatch(FLOWRYN_TERMINAL);
      expect(cleaned.pane_id!.length).toBeLessThanOrEqual(32);
      expect(cleaned.pane_id).toStartWith(`flowryn-${task.toLowerCase().slice(0, 4)}`);
      const launch = env.herdr.calls.find((c) => c.method === "terminal.run")!;
      const params = launch.params as { argv: string[]; env: Record<string, string>; labels: Record<string, string>; keep: boolean; no_parent: boolean };
      // Findings 1, 10: the run's env is passed in terminal.run; 6: no keep.
      expect(params.env.FLOWRYN_RUN).toBe(run);
      expect(params.keep).toBe(false);
      expect(params.no_parent).toBe(true);
      expect(params.labels).toMatchObject({ flowryn: "worker", flowryn_run: run });
      // The pane shell execs the harness: <pane-shell> --exec claude <args>.
      expect(params.argv[0]).toEndWith("pane-shell");
      expect(params.argv.slice(1, 3)).toEqual(["--exec", "claude"]);
      // Never a leader token.
      expect(Object.values(params.env)).not.toContain(env.leader);
      // Every terminal call named one of Flowryn's terminals, and lists and subscriptions filtered on the worker label.
      for (const c of env.herdr.calls) {
        if (c.method === "terminal.list" || c.method === "events.subscribe") expect(c.params.labels).toEqual({ flowryn: "worker" });
        else if (c.method.startsWith("terminal.")) expect(String(c.params.terminal ?? c.params.name)).toMatch(FLOWRYN_TERMINAL);
      }
      // Cleanup commits `cleaned` before it closes the workspace (src/lifecycle/landing.ts), so wait for the close.
      await waitUntil(() => !env.herdr.panes.has(cleaned.pane_id!), 5_000, "the terminal removed");
      expect(env.herdr.calls.map((c) => c.method)).toContain("terminal.rm");
    },
    { timeout: 30_000 },
  );

  test(
    "with Herdr.app open, the launch puts the worker in its task's own space and names that space after the task; the tab and the terminal's name stay as they were",
    async () => {
      // A Herdr.app home with its socket (the app is open) and a herdr-app that records its argv: never the real app.
      const app = mkdtempSync(join(tmpdir(), "fw-herdr-app-"));
      writeFileSync(join(app, "herdr-app.sock"), "");
      const recorder = join(app, "herdr-app");
      writeFileSync(recorder, `#!/bin/sh\nprintf '%s\\n' "$1 $2 $3" >> ${JSON.stringify(join(app, "calls.log"))}\necho '{}'\n`);
      chmodSync(recorder, 0o755);
      try {
        const env = await fleet({ tools: [`herdr_app = ${JSON.stringify(recorder)}`], daemonEnv: { HERDR_APP_HOME: app } });
        const { task, run } = await env.dispatch("Scout the login page\nFAKE: sleep 30000");
        await env.waitRun(run, (r) => r.pane_id !== null, "the worker's terminal");
        const calls = join(app, "calls.log");
        await waitUntil(() => existsSync(calls) && readFileSync(calls, "utf8").trim() !== "", 10_000, "the space named");
        expect(readFileSync(calls, "utf8").trim().split("\n")).toEqual([`do space.rename ${JSON.stringify({ id: task, name: `${task} · Scout the login page` })}`]);
        const launch = env.herdr.calls.find((c) => c.method === "terminal.run")!;
        expect((launch.params as { labels: Record<string, string> }).labels).toMatchObject({ "herdr.space": task, "herdr.tab": task });
        expect(env.run(run).pane_id).toMatch(FLOWRYN_TERMINAL);
      } finally {
        rmSync(app, { recursive: true, force: true });
      }
    },
    { timeout: 30_000 },
  );

  test(
    "a lost holder ends the terminal without keep: the worker reads gone and is resumed in a new terminal",
    async () => {
      const env = await fleet();
      const { run } = await env.dispatch("Scout\nFAKE: sleep 3000\nFAKE: deliver r.md resumed on hc");
      const busy = await env.waitRun(run, (r) => r.liveness === "busy", "busy");
      env.herdr.loseHolder(busy.pane_id!);
      const ready = await env.waitRun(run, delivered, "the resumed run to deliver", 30_000);
      expect(ready.resume_count).toBe(1);
      expect(ready.pane_id).not.toBe(busy.pane_id);
      expect(env.events(run)).toContain("run.auto_resumed");
    },
    { timeout: 45_000 },
  );

  test(
    "a core restart ends the event stream: the watcher resubscribes from a fresh snapshot and the worker carries on",
    async () => {
      const env = await fleet();
      const { run } = await env.dispatch("Scout\nFAKE: wait-file go\nFAKE: deliver r.md through a restart");
      const busy = await env.waitRun(run, (r) => r.liveness === "busy", "busy");
      await waitUntil(() => env.herdr.subscriberCount() > 0, 10_000, "the event subscription up");
      const subscribes = env.herdr.calls.filter((c) => c.method === "events.subscribe").length;
      env.herdr.restartCore();
      await waitUntil(() => env.herdr.calls.filter((c) => c.method === "events.subscribe").length > subscribes && env.herdr.subscriberCount() > 0, 35_000, "resubscribed");
      await Bun.write(`${env.h.dataDir}/${busy.task_id}/go`, "");
      const ready = await env.waitRun(run, delivered, "the run to deliver", 20_000);
      expect(ready.resume_count).toBe(0);
      expect(ready.pane_id).toBe(busy.pane_id);
    },
    { timeout: 60_000 },
  );
});

/** One worker slot held by a fix's build, and an auto ship whose design is done and whose build waits on it, parked. */
async function parkedBehindHolder() {
  const env = await fleet({ mode: "local-only", extraConfig: "[capacity]\nworker = 1\n[sched]\npass_ms = 500\npark_after_ms = 500\n" });
  const dispatch = async (workflow: string, body: string) => {
    const result = await env.json(["dispatch", "web", "--kind", "ship", "--workflow", workflow, "--body-file", "-"], { stdin: body });
    expect(result.code).toBe(0);
    return result.reply.data as { task: string; run: string };
  };
  const holder = await dispatch("fix", "Hold the slot\nFAKE: sleep 120000");
  await env.waitRun(holder.run, (r) => r.liveness === "busy" && r.stage_state === "active", "the holder building");
  // The design runs on a research slot; its build then waits for the worker slot with its worker idle.
  const { task, run } = await dispatch("auto", "Park me\nFAKE: stage-done\nFAKE: commit p.txt built after the park\nFAKE: sleep 120000");
  const parked = await env.waitRun(run, (r) => r.liveness === "parked", "the waiting run parked", 30_000);
  return { env, holder, task, run, parked };
}

describe("a run waiting for a worker slot on hc (docs/notes/2026-12-28-a-run-waiting-3s.md)", () => {
  test(
    "cancelling a parked run ends it with no worker to stop",
    async () => {
      const { env, task, run } = await parkedBehindHolder();
      expect((await env.json(["cancel", task])).code).toBe(0);
      await env.waitRun(run, (r) => r.state === "cancelled", "the parked run cancelled");
      expect(env.herdr.calls.filter((c) => c.method === "terminal.run" && (c.params as { env: Record<string, string> }).env.FLOWRYN_RUN === run)).toHaveLength(1);
    },
    { timeout: 90_000 },
  );

  test(
    "its idle worker's terminal is removed after park_after_ms and the run reads parked; the grant resumes the same session in a new terminal",
    async () => {
      const { env, holder, task, run, parked } = await parkedBehindHolder();
      expect(parked).toMatchObject({ stage: "build", stage_state: "waiting", pending_launch: "relaunch", state: "running" });
      await waitUntil(() => !env.herdr.panes.has(parked.pane_id!), 10_000, "the parked worker's terminal removed");
      const shown = (await env.json(["show", task])).reply.data as { liveness?: string; run?: { liveness?: string } };
      expect(shown.liveness ?? shown.run?.liveness).toBe("parked");

      // The slot frees: the grant relaunches the stored session in a new terminal, and it goes on with the build.
      expect((await env.json(["cancel", holder.task])).code).toBe(0);
      const resumed = await env.waitRun(run, (r) => r.stage_state === "active" && r.pane_id !== parked.pane_id && (r.liveness === "busy" || r.liveness === "idle"), "the build resumed", 30_000);
      expect(resumed.agent_session).toBe(parked.agent_session);
      const launches = env.herdr.calls.filter((c) => c.method === "terminal.run" && (c.params as { env: Record<string, string> }).env.FLOWRYN_RUN === run);
      expect(launches).toHaveLength(2);
      const argv = (launches[1]!.params as { argv: string[] }).argv;
      expect(argv[argv.indexOf("--resume") + 1]).toBe(parked.agent_session!);
      expect(env.events(run)).toEqual(expect.arrayContaining(["run.worker_retired", "run.relaunch"]));
    },
    { timeout: 90_000 },
  );
});

/** Edit config.toml and have the daemon read it (SIGHUP), as you would. */
async function editConfig(env: FleetEnv, edit: (text: string) => string): Promise<void> {
  const file = join(env.h.home, "config.toml");
  const before = ((await env.json(["config"])).reply.data as { daemon_reload?: string }).daemon_reload;
  writeFileSync(file, edit(readFileSync(file, "utf8")));
  process.kill(env.daemon.pid, "SIGHUP");
  await waitUntil(async () => {
    const reload = ((await env.json(["config"])).reply.data as { daemon_reload?: string }).daemon_reload;
    return reload !== undefined && reload !== before;
  }, 10_000, "the daemon to read the edited config");
}

describe("one project on hc beside the rest on Herdr ([projects.<id>] terminal)", () => {
  test(
    "a reload moves the project's next launch to hc; the run already on Herdr stays there, and losing the hc holder resumes only the hc run",
    async () => {
      const env = await makeFleetEnv({ hcBeside: true });
      envs.push(env);
      const hc = env.hc!;
      const first = await env.dispatch("Scout\nFAKE: wait-file go\nFAKE: deliver a.md on herdr");
      const onHerdr = await env.waitRun(first.run, (r) => r.liveness === "busy", "the first run busy on Herdr");
      expect(onHerdr.herdr_session).not.toStartWith("hc:");
      // Nothing uses hc yet: Flowryn has not called it.
      expect(hc.calls).toEqual([]);

      await editConfig(env, (text) => `${text}\n[projects.web]\nterminal = "hc"\n`);
      const second = await env.dispatch("Scout\nFAKE: sleep 3000\nFAKE: deliver b.md on hc");
      const onHc = await env.waitRun(second.run, (r) => r.liveness === "busy", "the second run busy on hc");
      expect(onHc.herdr_session).toStartWith("hc:");
      expect(onHc.pane_id).toMatch(FLOWRYN_TERMINAL);
      await waitUntil(() => hc.subscriberCount() > 0, 10_000, "hc's event subscription up");

      hc.loseHolder(onHc.pane_id!);
      const resumed = await env.waitRun(second.run, delivered, "the hc run resumed and delivered", 30_000);
      expect(resumed.resume_count).toBe(1);
      expect(resumed.herdr_session).toStartWith("hc:");

      // The Herdr run was read on Herdr throughout: never unsure, never relaunched.
      const still = env.run(first.run);
      expect(still.resume_count).toBe(0);
      expect(still.pane_id).toBe(onHerdr.pane_id);
      expect(still.liveness).toBe("busy");
      await Bun.write(`${env.h.dataDir}/${onHerdr.task_id}/go`, "");
      const done = await env.waitRun(first.run, delivered, "the Herdr run delivered", 20_000);
      expect(done.herdr_session).toBe(onHerdr.herdr_session);
      expect(env.events(first.run)).not.toContain("run.auto_resumed");
    },
    { timeout: 75_000 },
  );
});
