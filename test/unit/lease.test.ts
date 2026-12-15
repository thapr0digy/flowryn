import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { authorize, resolveCaller } from "../../src/api/auth.ts";
import { FlowrynError } from "../../src/api/errors.ts";
import type { VerbSpec } from "../../src/api/verbs.ts";
import { carry } from "../../src/attention/presentations.ts";
import { openItem } from "../../src/attention/items.ts";
import { tx, type Db } from "../../src/db/db.ts";
import { appendEvent } from "../../src/db/events.ts";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { leaderPane } from "../../src/cli/commands/lead.ts";
import { acceptPane, attachProcess, claim, closeSession, deadPaneSessions, getLease, getSession, hcLeaderAddresses, heartbeat, leaseState, openSession, release } from "../../src/lease/lease.ts";
import { PsUnavailable, type PsRunner } from "../../src/runtime/proc.ts";
import { makeHome, seedRun, type TestHome } from "../helpers/harness.ts";

let h: TestHome;
let db: Db;

beforeEach(() => {
  h = makeHome();
  db = h.db();
});

afterEach(() => {
  db.close();
  h.cleanup();
});

function spec(roles: VerbSpec["roles"], name = "verb"): VerbSpec {
  return { name, summary: "", positionals: [], flags: {}, kind: "mutation", roles };
}

function refusal(fn: () => void): string | null {
  try {
    fn();
    return null;
  } catch (error) {
    return error instanceof FlowrynError ? error.code : String(error);
  }
}

/** A ps that knows exactly these live processes (pid 4242 started at 1_000_000 ms, a claude). */
function ps(alive: boolean): PsRunner {
  return async (pids) => (alive && pids.includes(4242) ? "4242 Thu Sep 24 04:00:00 2026 claude\n" : "");
}

describe("leader sessions and roles", () => {
  test("a session token is a reader until its session holds the lease, then the leader; it ends with its session", () => {
    const a = tx(db, () => openSession(db, { harness: "claude", pane: "w1:p2", cwd: "/x", now: 1 }));
    expect(resolveCaller(db, a.token, null)).toMatchObject({ role: "reader", session: a.session });
    tx(db, () => claim(db, a.session, "test", 2));
    expect(resolveCaller(db, a.token, null)).toMatchObject({ role: "leader", session: a.session });
    tx(db, () => closeSession(db, a.session, "quit", 3));
    expect(getLease(db, "default").session_id).toBeNull();
    expect(refusal(() => resolveCaller(db, a.token, null))).toBe("bad_token");
  });

  test("a read-only session is refused leader mutations with not_leader and may read, claim and call hook verbs", () => {
    const a = tx(db, () => openSession(db, { harness: "claude", pane: "w1:p2", cwd: null, now: 1 }));
    const b = tx(db, () => openSession(db, { harness: "pi", pane: "w3:p1", cwd: null, now: 1 }));
    tx(db, () => claim(db, a.session, "test", 2));
    const reader = resolveCaller(db, b.token, null);
    expect(refusal(() => authorize(spec(["leader", "human"], "dispatch"), reader, db))).toBe("not_leader");
    expect(refusal(() => authorize(spec(["leader", "reader", "human"], "fleet"), reader, db))).toBeNull();
    expect(refusal(() => authorize(spec(["worker", "hook"], "hook.prompt"), reader, db))).toBeNull();
    expect(refusal(() => authorize(spec(["hook"], "hook.wait-p0"), reader, db))).toBeNull();
    const worker = seedRun(h);
    const workerCaller = resolveCaller(h.db(), worker.token, null);
    expect(refusal(() => authorize(spec(["hook"], "hook.wait-p0"), workerCaller, db))).toBe("worker_token");
  });
});

describe("the lease (design section 10)", () => {
  test("a claim moves it: epoch + 1, a new approval key, a banner for the old holder, its carries re-queued", () => {
    const a = tx(db, () => openSession(db, { harness: "claude", pane: "w1:p2", cwd: null, now: 1 }));
    const b = tx(db, () => openSession(db, { harness: "pi", pane: "w3:p1", cwd: null, now: 1 }));
    const first = tx(db, () => claim(db, a.session, "vacant", 2));
    expect(first).toMatchObject({ epoch: 1, previous: null });
    const item = tx(db, () => openItem(db, { kind: "yolo_merged", eventSeq: appendEvent(db, { source: "cli", kind: "t", payload: {} }).seq, line: "merged" }));
    tx(db, () => carry(db, { itemId: item, session: a.session, turn: 3, path: "digest", now: 3 }));
    const second = tx(db, () => claim(db, b.session, "explicit", 4));
    expect(second).toMatchObject({ epoch: 2, previous: a.session });
    expect(second.approvalKey).not.toBe(first.approvalKey);
    expect(getLease(db, "default")).toMatchObject({ session_id: b.session, harness: "pi", pane_id: "w3:p1", epoch: 2 });
    expect(getSession(db, a.session)!.banner).toBe("Flowryn: leadership moved to pi in pane w3:p1; this session is read-only.");
    expect(getSession(db, b.session)!.brief_pending).toBe(1);
    expect(db.query("SELECT state FROM presentations WHERE item_id = ?1").get(item)).toEqual({ state: "lost" });
    expect(release(db, a.session, "not mine", 5)).toBe(false);
    expect(tx(db, () => release(db, b.session, "quit", 5))).toBe(true);
    expect(getLease(db, "default")).toMatchObject({ session_id: null, epoch: 2 });
  });

  test("stale needs both a silent heartbeat and the holder's process gone; a live silent holder is never taken over", async () => {
    const a = tx(db, () => openSession(db, { harness: "claude", pane: null, cwd: null, now: 0 }));
    const b = tx(db, () => openSession(db, { harness: "claude", pane: null, cwd: null, now: 0 }));
    tx(db, () => claim(db, a.session, "vacant", 0));
    const staleMs = 600_000;
    // No process recorded: it cannot be proven gone.
    expect((await leaseState(db, b.session, 10 * staleMs, staleMs, ps(false))).state).toBe("held");
    tx(db, () => attachProcess(db, a.session, { pid: 4242, start: new Date(2026, 8, 24, 4, 0, 0).getTime(), exe: "claude" }, 0));
    tx(db, () => heartbeat(db, a.session, 1_000));
    expect((await leaseState(db, b.session, 2_000, staleMs, ps(false))).state).toBe("held");
    expect((await leaseState(db, b.session, 1_000 + staleMs, staleMs, ps(true))).state).toBe("held");
    expect(await leaseState(db, b.session, 1_000 + staleMs, staleMs, ps(false))).toEqual({ state: "stale", epoch: 1 });
    expect((await leaseState(db, a.session, 1_000 + staleMs, staleMs, ps(false))).state).toBe("mine");
    // ps cannot answer: the holder is not proven gone.
    expect(await leaseState(db, b.session, 1_000 + staleMs, staleMs, () => Promise.reject(new PsUnavailable("/bin/ps exited 124: ps did not finish within 5000 ms")))).toEqual({ state: "held", epoch: 1 });
    tx(db, () => closeSession(db, a.session, "quit", 5));
    expect((await leaseState(db, b.session, 6, staleMs, ps(true))).state).toBe("vacant");
  });

  describe("a session in the holder's own pane (a pane runs one harness)", () => {
    const staleMs = 600_000;
    const started = new Date(2026, 8, 24, 4, 0, 0).getTime();

    function holderIn(pane: string | null): { holder: string; newcomer: (newPane: string | null) => string } {
      const a = tx(db, () => openSession(db, { harness: "claude", pane, cwd: null, now: 0 }));
      tx(db, () => claim(db, a.session, "vacant", 0));
      tx(db, () => attachProcess(db, a.session, { pid: 4242, start: started, exe: "claude" }, 0));
      tx(db, () => heartbeat(db, a.session, 1_000));
      return { holder: a.session, newcomer: (newPane) => tx(db, () => openSession(db, { harness: "claude", pane: newPane, cwd: null, now: 2_000 })).session };
    }

    test("same pane and the holder's process proven gone: stale at once, with no stale_ms wait", async () => {
      const { newcomer } = holderIn("wG:p1");
      expect(await leaseState(db, newcomer("wG:p1"), 2_000, staleMs, ps(false))).toEqual({ state: "stale", epoch: 1 });
    });

    test("same pane but the holder still running: held", async () => {
      const { newcomer } = holderIn("wG:p1");
      expect((await leaseState(db, newcomer("wG:p1"), 2_000, staleMs, ps(true))).state).toBe("held");
    });

    test("same pane but the process check is unknown (ps unreadable, or no pid recorded): held", async () => {
      const { holder, newcomer } = holderIn("wG:p1");
      const b = newcomer("wG:p1");
      expect((await leaseState(db, b, 2_000, staleMs, () => Promise.reject(new PsUnavailable("ps timed out")))).state).toBe("held");
      db.query("UPDATE leader_sessions SET proc_pid = NULL WHERE session_id = ?1").run(holder);
      expect((await leaseState(db, b, 2_000, staleMs, ps(false))).state).toBe("held");
    });

    test("another pane with a recent heartbeat: held, and ps is never run", async () => {
      const { newcomer } = holderIn("wG:p1");
      let calls = 0;
      const counting: PsRunner = async () => {
        calls++;
        return "";
      };
      expect((await leaseState(db, newcomer("wH:p2"), 2_000, staleMs, counting)).state).toBe("held");
      expect(calls).toBe(0);
    });

    test("no pane recorded on either side is not the same pane", async () => {
      const { newcomer } = holderIn(null);
      expect((await leaseState(db, newcomer(null), 2_000, staleMs, ps(false))).state).toBe("held");
    });

    test("an unconfirmed-scope session in the holder's pane never sees it stale", async () => {
      const { newcomer } = holderIn("wG:p1");
      const b = newcomer("wG:p1");
      db.query("UPDATE leader_sessions SET scope = '' WHERE session_id = ?1").run(b);
      expect((await leaseState(db, b, 2_000, staleMs, ps(false))).state).toBe("held");
    });

    test("deadPaneSessions lists the pane's other open non-holder sessions whose process is proven gone", async () => {
      const { newcomer } = holderIn("wG:p1");
      const old = newcomer("wG:p1");
      tx(db, () => attachProcess(db, old, { pid: 4242, start: started, exe: "claude" }, 0));
      newcomer("wG:p1"); // no process recorded: never proven gone
      const elsewhere = newcomer("wH:p2");
      tx(db, () => attachProcess(db, elsewhere, { pid: 4242, start: started, exe: "claude" }, 0));
      const me = newcomer("wG:p1");
      expect(await deadPaneSessions(db, me, ps(false))).toEqual([old]);
      expect(await deadPaneSessions(db, me, ps(true))).toEqual([]);
      expect(await deadPaneSessions(db, me, () => Promise.reject(new PsUnavailable("ps timed out")))).toEqual([]);
    });
  });
});

describe("a leader's terminal (docs/notes/2026-12-14-leader-on-hc-sn.md)", () => {
  test("acceptPane: a Herdr pane as given; an hc terminal only in Flowryn's own core, by real path; else none, with why", () => {
    const dir = mkdtempSync(join(tmpdir(), "fw-pane-"));
    try {
      const socket = join(dir, "default.sock");
      writeFileSync(socket, "");
      symlinkSync(dir, join(dir, "link"));
      expect(acceptPane(null, null, socket)).toEqual({ pane: null, refused: null });
      expect(acceptPane("w1:p2", null, socket)).toEqual({ pane: "w1:p2", refused: null });
      expect(acceptPane("hc:t7", socket, socket)).toEqual({ pane: "hc:t7", refused: null });
      expect(acceptPane("hc:t7", join(dir, "link", "default.sock"), socket)).toEqual({ pane: "hc:t7", refused: null });
      expect(acceptPane("hc:t7", join(dir, "lab.sock"), socket).refused).toContain("not Flowryn's");
      expect(acceptPane("hc:t7", null, socket).refused).toContain("HC_TERMINAL_SOCKET");
      expect(acceptPane("hc:vps/t3", socket, socket).refused).toContain("not a local herdr-core terminal address");
      expect(acceptPane("hc:", socket, socket).pane).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("hcLeaderAddresses: the hc terminals of open sessions only", () => {
    const open = (pane: string | null) => tx(db, () => openSession(db, { harness: "claude", pane, cwd: "/x", now: 1 }).session);
    open("hc:t7");
    open("w1:p2");
    open(null);
    const ended = open("hc:t9");
    tx(db, () => closeSession(db, ended, "quit", 2));
    expect([...hcLeaderAddresses(db)]).toEqual(["t7"]);
  });

  test("leaderPane: an hc terminal (with its socket) before a Herdr pane; none outside both", () => {
    expect(leaderPane({ HC_TERMINAL_ID: "t7", HC_TERMINAL_SOCKET: "/s.sock", HERDR_PANE_ID: "w1:p2" })).toEqual({ pane: "hc:t7", "pane-socket": "/s.sock" });
    expect(leaderPane({ HC_TERMINAL_ID: "t7" })).toEqual({ pane: "hc:t7" });
    expect(leaderPane({ HERDR_PANE_ID: "w1:p2" })).toEqual({ pane: "w1:p2" });
    expect(leaderPane({})).toEqual({});
  });
});
