/**
 * Workers on herdr-core (`[workers] terminal = "hc"`, docs/notes/2026-12-14-hc-backend-s5.md)
 * against the fake host speaking hc's API (test/helpers/fake-herdr.ts, dialect "hc"). The daemon,
 * pane shell, journal and process table are real; no real hc is reached.
 */
import { afterEach, describe, expect, test } from "bun:test";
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
      expect(env.herdr.calls.map((c) => c.method)).toContain("terminal.rm");
      await waitUntil(() => !env.herdr.panes.has(cleaned.pane_id!), 5_000, "the terminal removed");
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
