import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { rewakeLine } from "../../src/attention/router.ts";
import { tx } from "../../src/db/db.ts";
import { claim } from "../../src/lease/lease.ts";
import { readProcessTable } from "../../src/runtime/proc.ts";
import { useIntegrationTimeout } from "../helpers/integration-timeout.ts";
import { endLeaderEnvs, makeLeaderEnv, type LeaderEnv } from "../helpers/leader-env.ts";
import { waitUntil } from "../helpers/harness.ts";

useIntegrationTimeout();

/**
 * A Claude leader started in a herdr-core terminal (docs/notes/2026-12-14-leader-on-hc-sn.md): the
 * daemon records the terminal only in its own core, and its rewake reaches that one terminal through
 * the real hc client, with the core's idle guard. The fake core plays hc; the leader's process is this
 * test's own (its process group in front, as `flowryn lead`'s group is in front of the harness).
 */

let env: LeaderEnv | null = null;
afterEach(async () => {
  env = null;
  await endLeaderEnvs();
}, 30_000);

const EMPTY = ["● Done.", "─".repeat(40), "> ", "─".repeat(40), "  ? for shortcuts"].join("\n");
const GRACE_CONFIG = "[leader]\nwaiter_grace_ms = 300";

/** Open a leader session in an hc terminal of the fake core, attach this process as its harness, and give it the lease, idle and you away. */
async function hcLeader(e: LeaderEnv, screen: string, socket = e.hc!.socket): Promise<{ session: string; address: string }> {
  const ownGroup = (await readProcessTable()).find((r) => r.pid === process.pid)!.pgid;
  const address = e.hc!.addLeaderTerminal(ownGroup, "idle", screen);
  const opened = await e.openSession("claude", `hc:${address}`, socket);
  const attached = await e.call("lead.attach", { pid: process.pid }, opened.token);
  expect(attached.ok).toBe(true);
  e.withDb((db) =>
    tx(db, () => {
      claim(db, opened.session, "vacant", Date.now());
      db.query("UPDATE leader_sessions SET user_inactive_since = ?2, has_ui = 1 WHERE session_id = ?1").run(opened.session, Date.now() - 60_000);
    }),
  );
  return { session: opened.session, address };
}

const events = (e: LeaderEnv, kind: string) => e.withDb((db) => db.query("SELECT payload FROM events WHERE kind = ?1 ORDER BY seq").all(kind) as { payload: string }[]).map((r) => JSON.parse(r.payload) as Record<string, unknown>);

describe("a leader in a herdr-core terminal", () => {
  test(
    "no waiter and a P0: the wake line is pasted into the leader's terminal with if: idle, and nothing of Flowryn's own is touched",
    async () => {
      env = await makeLeaderEnv({ hc: true, extraConfig: GRACE_CONFIG });
      const e = env;
      const { session, address } = await hcLeader(e, EMPTY);
      expect(e.withDb((db) => (db.query("SELECT pane_id FROM leader_sessions WHERE session_id = ?1").get(session) as { pane_id: string }).pane_id)).toBe(`hc:${address}`);
      const item = await e.openP0("FLOWRYN-MARK-HC wake the leader");
      await waitUntil(() => e.hc!.sentTo(address).length > 0, 20_000, "the rewake pasted into the leader's terminal");
      expect(e.hc!.sentTo(address)).toEqual([rewakeLine([item])]);
      const send = e.hc!.calls.find((c) => c.method === "terminal.send")!;
      expect(send.params).toMatchObject({ terminal: address, if: "idle" });
      // Status, screen and the paste only: never a kill, rm, interrupt or label of the user's terminal.
      expect(new Set(e.hc!.calls.map((c) => c.method))).toEqual(new Set(["terminal.get", "terminal.read", "terminal.send"]));
      expect(events(e, "leader.rewake_typed")).toEqual([expect.objectContaining({ session, pane: `hc:${address}`, items: [item] })]);
    },
    60_000,
  );

  test(
    "text in the composer (hc reads no dim placeholder): no keys, and the reason is kept for leader status",
    async () => {
      env = await makeLeaderEnv({ hc: true, extraConfig: GRACE_CONFIG });
      const e = env;
      const { session, address } = await hcLeader(e, EMPTY.replace("> ", '> Try "refactor"'));
      await e.openP0("FLOWRYN-MARK-HC2 wake the leader");
      await waitUntil(() => events(e, "leader.rewake_blocked").some((p) => p.session === session), 20_000, "the rewake refused for the composer");
      expect(String(events(e, "leader.rewake_blocked").at(-1)!.reason)).toContain("herdr-core cannot tell a placeholder from a draft");
      expect(e.hc!.sentTo(address)).toEqual([]);
    },
    60_000,
  );

  test(
    "a terminal in another core: no pane is recorded, the refusal is an event and in lead.open's reply, and nothing is read",
    async () => {
      env = await makeLeaderEnv({ hc: true, extraConfig: GRACE_CONFIG });
      const e = env;
      const reply = await e.call("lead.open", { harness: "claude", pane: "hc:t1", "pane-socket": join(e.h.home, "lab.sock"), cwd: e.h.home }, null);
      expect(reply.ok).toBe(true);
      const data = reply.data as { session: string; pane_refused?: string };
      expect(data.pane_refused).toContain("not Flowryn's");
      expect(e.withDb((db) => db.query("SELECT pane_id FROM leader_sessions WHERE session_id = ?1").get(data.session))).toEqual({ pane_id: null });
      expect(events(e, "leader.pane_refused")).toEqual([expect.objectContaining({ session: data.session, pane: "hc:t1" })]);
      expect(e.hc!.calls.filter((c) => c.method.startsWith("terminal."))).toEqual([]);
    },
    60_000,
  );
});
