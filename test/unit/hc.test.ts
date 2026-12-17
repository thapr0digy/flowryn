/**
 * The herdr-core client and runtime (src/runtime/hc/, docs/notes/2026-12-14-hc-backend-s5.md)
 * against the test fake in its hc dialect (test/helpers/fake-herdr.ts) and, for a broken peer, a raw
 * socket. No real hc is reached.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { HcClient, HcError, refusal, type HcEvent } from "../../src/runtime/hc/client.ts";
import { HcRuntime, statusWord, terminalProcesses } from "../../src/runtime/hc/runtime.ts";
import type { AppNameTarget } from "../../src/runtime/hc/app-names.ts";
import { TerminalError } from "../../src/runtime/terminal.ts";
import { FakeHerdr } from "../helpers/fake-herdr.ts";

const dirs: string[] = [];
const fakes: FakeHerdr[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "fw-hc-"));
  dirs.push(dir);
  return dir;
}
afterEach(async () => {
  for (const f of fakes.splice(0)) await f.stop();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function core(): Promise<{ fake: FakeHerdr; client: HcClient; runtime: HcRuntime }> {
  const dir = tempDir();
  // The fake harness runs under this bun.
  const fake = await FakeHerdr.start(join(dir, "hc.sock"), { env: { PATH: `${dirname(process.execPath)}:/usr/bin:/bin` }, logDir: dir, dialect: "hc" });
  fakes.push(fake);
  const client = new HcClient(fake.socket);
  return { fake, client, runtime: new HcRuntime(client, { now: () => 1_700_000_000_000 }) };
}

/** A peer that answers every request line with `reply(request)` (raw lines), and keeps the connection open. */
async function rawPeer(reply: (request: { id: number; method: string }) => string[]): Promise<{ path: string; close(): void }> {
  const path = join(tempDir(), "raw.sock");
  const conns: net.Socket[] = [];
  const server = net.createServer((conn) => {
    conns.push(conn);
    conn.setEncoding("utf8");
    conn.on("error", () => conn.destroy());
    let buffer = "";
    conn.on("data", (chunk: string) => {
      buffer += chunk;
      let newline: number;
      while ((newline = buffer.indexOf("\n")) !== -1) {
        const request = JSON.parse(buffer.slice(0, newline)) as { id: number; method: string };
        buffer = buffer.slice(newline + 1);
        for (const line of reply(request)) conn.write(line);
      }
    });
  });
  await new Promise<void>((done) => server.listen(path, () => done()));
  return {
    path,
    close: () => {
      for (const c of conns) c.destroy();
      server.close();
    },
  };
}

const ok = (id: number, result: Record<string, unknown>) => JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n";
const event = (seq: number, type = "status", terminal = "t1") => JSON.stringify({ jsonrpc: "2.0", method: "event", params: { type, terminal, seq, data: {} } }) + "\n";

describe("hc client: what it will send", () => {
  test("only the allowed methods, only on Flowryn's own terminals, lists and subscriptions only on the worker label", () => {
    for (const method of ["server.stop", "server.restart", "machine.add", "file.write", "doc.edit", "templates.run"]) expect(refusal(method, {})?.code).toBe("method_refused");
    expect(refusal("terminal.send", { terminal: "t1" })?.code).toBe("method_refused");
    expect(refusal("terminal.send", { terminal: "my-shell" })?.code).toBe("method_refused");
    expect(refusal("terminal.run", { name: "leader" })?.code).toBe("method_refused");
    expect(refusal("terminal.list", {})?.code).toBe("method_refused");
    expect(refusal("terminal.list", { labels: { flowryn: "leader" } })?.code).toBe("method_refused");
    expect(refusal("events.subscribe", { labels: {} })?.code).toBe("method_refused");
    expect(refusal("terminal.send", { terminal: "flowryn-ab12-xyz" })).toBeNull();
    expect(refusal("terminal.list", { labels: { flowryn: "worker" } })).toBeNull();
    expect(refusal("hello", { generation: 1 })).toBeNull();
  });

  test("a leader's terminal: only status, screen and a pasted line, and only an address in the leader set", () => {
    const leaders = new Set(["t7"]);
    for (const method of ["terminal.get", "terminal.read", "terminal.send"]) {
      expect(refusal(method, { terminal: "t7" }, leaders)).toBeNull();
      expect(refusal(method, { terminal: "t8" }, leaders)?.code).toBe("method_refused");
      expect(refusal(method, { terminal: "t7" })?.code).toBe("method_refused");
    }
    for (const method of ["terminal.interrupt", "terminal.kill", "terminal.rm", "terminal.label"]) expect(refusal(method, { terminal: "t7" }, leaders)?.code).toBe("method_refused");
    expect(refusal("terminal.run", { name: "t7" }, leaders)?.code).toBe("method_refused");
    expect(refusal("terminal.list", { labels: {} }, leaders)?.code).toBe("method_refused");
  });

  test("the client reads its leader set on each call, and still refuses a kill of a leader's terminal before sending", async () => {
    const { fake } = await core();
    const address = fake.addLeaderTerminal(process.pid, "idle", "> ");
    let leaders: ReadonlySet<string> = new Set();
    const client = new HcClient(fake.socket, { leaders: () => leaders });
    await expect(client.call("terminal.get", { terminal: address })).rejects.toMatchObject({ code: "method_refused" });
    leaders = new Set([address]);
    expect((await client.call("terminal.get", { terminal: address })).address).toBe(address);
    const before = fake.calls.length;
    await expect(client.call("terminal.kill", { terminal: address })).rejects.toMatchObject({ code: "method_refused" });
    expect(fake.calls.length).toBe(before);
  });

  test("a refused call sends nothing", async () => {
    let requests = 0;
    const peer = await rawPeer((r) => {
      requests++;
      return [ok(r.id, {})];
    });
    try {
      await expect(new HcClient(peer.path).call("terminal.kill", { terminal: "t3" })).rejects.toMatchObject({ code: "method_refused" });
      expect(requests).toBe(0);
    } finally {
      peer.close();
    }
  });

  test("errors: the core's data.kind, rpc_<code> without one, unreachable for a missing socket", async () => {
    const peer = await rawPeer((r) =>
      r.method === "hello"
        ? [JSON.stringify({ jsonrpc: "2.0", id: r.id, error: { code: -32601, message: "no such method" } }) + "\n"]
        : [JSON.stringify({ jsonrpc: "2.0", id: r.id, error: { code: -32000, message: "gone", data: { kind: "not_found" } } }) + "\n"],
    );
    try {
      await expect(new HcClient(peer.path).call("terminal.get", { terminal: "flowryn-x-1" })).rejects.toMatchObject({ code: "not_found" });
      await expect(new HcClient(peer.path).call("hello", {})).rejects.toMatchObject({ code: "rpc_-32601" });
    } finally {
      peer.close();
    }
    await expect(new HcClient(join(tempDir(), "absent.sock")).call("hello", {})).rejects.toMatchObject({ code: "unreachable" });
    expect(new HcError("x", "y")).toBeInstanceOf(TerminalError);
  });

  test("a notification on a request connection is skipped; a reply to another id is protocol", async () => {
    const peer = await rawPeer((r) => [JSON.stringify({ jsonrpc: "2.0", method: "heartbeat", params: {} }) + "\n", ok(r.id, { generation: 1 })]);
    try {
      expect(await new HcClient(peer.path).call("hello", {})).toEqual({ generation: 1 });
    } finally {
      peer.close();
    }
    const wrong = await rawPeer((r) => [ok(r.id + 1000, {})]);
    try {
      await expect(new HcClient(wrong.path).call("hello", {})).rejects.toMatchObject({ code: "protocol" });
    } finally {
      wrong.close();
    }
  });
});

describe("hc subscription (spike finding 4)", () => {
  test("hello pins generation 1: another generation is refused before any event", async () => {
    const peer = await rawPeer((r) => [r.method === "hello" ? ok(r.id, { generation: 2 }) : ok(r.id, { seq: 0, terminals: [] })]);
    try {
      await expect(new HcClient(peer.path).subscribe({ flowryn: "worker" }, () => {}, () => {}, () => {})).rejects.toMatchObject({ code: "unsupported_generation" });
    } finally {
      peer.close();
    }
  });

  test("the snapshot comes first; seq that does not rise ends the stream with protocol", async () => {
    let sub = 0;
    const peer = await rawPeer((r) => {
      if (r.method === "hello") return [ok(r.id, { generation: 1 })];
      sub = r.id;
      return [ok(r.id, { seq: 5, terminals: [{ address: "t1", name: "flowryn-a-1" }] }), event(6), event(6)];
    });
    try {
      const order: string[] = [];
      const closed = new Promise<HcError | null>((done) => {
        void new HcClient(peer.path).subscribe(
          { flowryn: "worker" },
          (s) => order.push(`snapshot ${s.seq}`),
          (e: HcEvent) => order.push(`event ${e.seq}`),
          done,
        );
      });
      expect((await closed)?.code).toBe("protocol");
      expect(order).toEqual(["snapshot 5", "event 6"]);
      expect(sub).toBeGreaterThan(0);
    } finally {
      peer.close();
    }
  });

  test("missed ends the stream so the watcher resubscribes for a fresh snapshot", async () => {
    const peer = await rawPeer((r) => (r.method === "hello" ? [ok(r.id, { generation: 1 })] : [ok(r.id, { seq: 0, terminals: [] }), JSON.stringify({ jsonrpc: "2.0", method: "missed", params: {} }) + "\n"]));
    try {
      const closed = new Promise<HcError | null>((done) => void new HcClient(peer.path).subscribe({ flowryn: "worker" }, () => {}, () => {}, done));
      expect((await closed)?.code).toBe("missed");
    } finally {
      peer.close();
    }
  });

  test("silence past the heartbeat window ends the stream with timeout", async () => {
    const peer = await rawPeer((r) => (r.method === "hello" ? [ok(r.id, { generation: 1 })] : [ok(r.id, { seq: 0, terminals: [] })]));
    try {
      const closed = new Promise<HcError | null>((done) => void new HcClient(peer.path, { silenceMs: 150 }).subscribe({ flowryn: "worker" }, () => {}, () => {}, done));
      expect((await closed)?.code).toBe("timeout");
    } finally {
      peer.close();
    }
  });

  test("a core restart closes the stream; a new subscription starts from the new core's seq, never compared with the old", async () => {
    const { fake, runtime } = await core();
    const closes: (TerminalError | null)[] = [];
    await runtime.subscribe(() => {}, (e) => closes.push(e));
    const { rootPaneId } = await runtime.openWorkspace("/tmp", "T1", {});
    await runtime.run(rootPaneId, ["/bin/sleep", "30"]);
    fake.restartCore();
    await waitFor(() => closes.length === 1);
    expect(closes[0]?.code).toBe("closed");
    const seen: string[] = [];
    await runtime.subscribe((pane) => seen.push(pane), () => {});
    fake.setStatus(rootPaneId, "idle");
    await waitFor(() => seen.length > 0);
    expect(seen).toEqual([rootPaneId]);
    await runtime.closeWorkspace(rootPaneId);
  });
});

describe("hc runtime", () => {
  test("openWorkspace calls nothing; startAgent is one terminal.run with the launch's env, labels, no keep", async () => {
    const { fake, runtime } = await core();
    const cwd = tempDir();
    const { workspaceId, rootPaneId } = await runtime.openWorkspace(cwd, "T-42", { FLOWRYN_RUN: "r1" });
    expect(workspaceId).toBe(rootPaneId);
    expect(rootPaneId).toMatch(/^flowryn-t-42-[a-z0-9]+$/);
    expect(fake.calls).toEqual([]);
    await runtime.tagPane(rootPaneId, "r1", "title");
    expect(fake.calls).toEqual([]);
    await runtime.startAgent(rootPaneId, { kind: "claude", name: "claude", args: ["--x"], shell: "/state/pane-shell" });
    const [run] = fake.calls;
    expect(run!.method).toBe("terminal.run");
    expect(run!.params).toMatchObject({
      argv: ["/state/pane-shell", "--exec", "claude", "--x"],
      name: rootPaneId,
      cwd,
      env: { FLOWRYN_RUN: "r1" },
      labels: { flowryn: "worker", flowryn_run: "r1", "herdr.tab": "T-42" },
      keep: false,
      no_parent: true,
      no_notify: true,
    });
    // A second start of the same launch has nothing pending.
    await expect(runtime.run(rootPaneId, ["/bin/true"])).rejects.toMatchObject({ code: "invalid_params" });
    await runtime.closeWorkspace(rootPaneId);
  });

  test("startAgent puts the worker in its task's own Herdr.app space and names it after the task; the terminal's name stays as before", async () => {
    const { fake, client } = await core();
    const named: AppNameTarget[] = [];
    const runtime = new HcRuntime(client, { now: () => 1_700_000_000_000, appNamer: { show: async (t) => void named.push(t) } });
    const { rootPaneId } = await runtime.openWorkspace("/tmp", "sec-241-release-2m", { FLOWRYN_RUN: "r1" }, "SEC-241: Release secrets via a release environment");
    expect(named).toEqual([]);
    await runtime.startAgent(rootPaneId, { kind: "claude", name: "claude", args: [], shell: "/bin/sh" });
    expect(named).toEqual([{ space: "sec-241-release-2m", name: "sec-241 · Release secrets via a release environment" }]);
    const run = fake.calls.find((c) => c.method === "terminal.run")!;
    expect(run.params.name).toBe(rootPaneId);
    expect(rootPaneId).toMatch(/^flowryn-sec-241-rele-[a-z0-9]{10}$/);
    expect(run.params.labels).toEqual({ flowryn: "worker", "herdr.space": "sec-241-release-2m", "herdr.tab": "sec-241-release-2m" });
    // Run end removes the terminal and asks nothing of Herdr.app: the app closes a space whose only tab went.
    await runtime.closeWorkspace(rootPaneId);
    expect(fake.calls.map((c) => c.method)).toContain("terminal.rm");
    expect(named).toHaveLength(1);
  });

  test("two tasks get two spaces; a second start of the same task (a resume) lands in its space again and names it again", async () => {
    const { fake, client } = await core();
    const named: AppNameTarget[] = [];
    const runtime = new HcRuntime(client, { appNamer: { show: async (t) => void named.push(t) } });
    const start = async (task: string, title: string) => {
      const { rootPaneId } = await runtime.openWorkspace("/tmp", task, {}, title);
      await runtime.startAgent(rootPaneId, { kind: "claude", name: "claude", args: [], shell: "/bin/sh" });
      return rootPaneId;
    };
    const panes = [await start("sec-241-release-2m", "Release secrets"), await start("fix-login-ab", "Fix login"), await start("sec-241-release-2m", "Release secrets")];
    const spaces = fake.calls.filter((c) => c.method === "terminal.run").map((c) => (c.params.labels as Record<string, string>)["herdr.space"]);
    const expected = ["sec-241-release-2m", "fix-login-ab", "sec-241-release-2m"];
    expect(spaces).toEqual(expected);
    expect(named.map((t) => t.space)).toEqual(expected);
    expect(named[1]!.name).toBe("fix-login-ab · Fix login");
    for (const pane of panes) await runtime.closeWorkspace(pane);
  });

  test("a task title with escape, control and bidi characters reaches the Herdr.app space cleaned", async () => {
    const { client } = await core();
    const named: AppNameTarget[] = [];
    const runtime = new HcRuntime(client, { appNamer: { show: async (t) => void named.push(t) } });
    const { rootPaneId } = await runtime.openWorkspace("/tmp", "fix-login-ab", {}, "Fix\u001b[31m login\u0007\u202e evil\u200b\nnow");
    await runtime.startAgent(rootPaneId, { kind: "claude", name: "claude", args: [], shell: "/bin/sh" });
    expect(named[0]!.name).toBe("fix-login-ab · Fix login evil now");
    await runtime.closeWorkspace(rootPaneId);
  });

  test("a launch without a title (the contract suite's probes) names nothing", async () => {
    const { client } = await core();
    const named: AppNameTarget[] = [];
    const runtime = new HcRuntime(client, { appNamer: { show: async (t) => void named.push(t) } });
    const { rootPaneId } = await runtime.openWorkspace("/tmp", "t", {});
    await runtime.run(rootPaneId, ["/bin/sh", "-c", "sleep 30"]);
    expect(named).toEqual([]);
    await runtime.closeWorkspace(rootPaneId);
  });

  test("two launches in one millisecond get different names; a long task id still fits hc's 32", async () => {
    const { runtime } = await core();
    const a = await runtime.openWorkspace("/", "t", {});
    const b = await runtime.openWorkspace("/", "t", {});
    expect(a.rootPaneId).not.toBe(b.rootPaneId);
    const long = await runtime.openWorkspace("/", "Very-Long-Task-Id-For-A-Feature-x9", {});
    expect(long.rootPaneId.length).toBeLessThanOrEqual(32);
    expect(long.rootPaneId).toMatch(/^flowryn-very-long-ta-[a-z0-9]{10}$/);
  });

  test("processes: the live foreground is the program; a finished or removed terminal reads null (harness gone)", async () => {
    const { fake, runtime } = await core();
    const { rootPaneId } = await runtime.openWorkspace("/tmp", "t", {});
    await runtime.startAgent(rootPaneId, { kind: "claude", name: "claude", args: ["FAKE: sleep 30000"], shell: "/bin/sh" });
    await waitFor(() => fake.harnessPid(rootPaneId) !== null);
    const live = await runtime.processes(rootPaneId);
    expect(live).toMatchObject({ paneId: rootPaneId, shellPid: null, foregroundGroup: fake.harnessPid(rootPaneId) });
    fake.loseHolder(rootPaneId);
    await waitFor(async () => (await runtime.processes(rootPaneId)) === null);
    expect(await runtime.agentStatus(rootPaneId)).toBeNull();
    await runtime.closeWorkspace(rootPaneId);
    expect(fake.panes.has(rootPaneId)).toBe(false);
    expect(await runtime.processes(rootPaneId)).toBeNull();
    // Closing a gone terminal again is not an error.
    await runtime.closeWorkspace(rootPaneId);
  });

  test("status: hc's word as Herdr's; error and no report hold (null)", () => {
    expect(statusWord({ status: { state: "blocked" } })).toBe("blocked");
    expect(statusWord({ status: { state: "error" } })).toBeNull();
    expect(statusWord({ status: null })).toBeNull();
    expect(terminalProcesses("n", { state: "finished" })).toBeNull();
    expect(terminalProcesses("n", { state: "live", foreground: null })).toEqual({ paneId: "n", shellPid: null, foregroundGroup: null, processes: [] });
  });

  test("typeLine refuses control characters before any call; a blocked program refuses the send", async () => {
    const { fake, runtime } = await core();
    const { rootPaneId } = await runtime.openWorkspace("/tmp", "t", {});
    await runtime.run(rootPaneId, ["/bin/sleep", "30"]);
    const before = fake.calls.length;
    await expect(runtime.typeLine(rootPaneId, "a\nb")).rejects.toMatchObject({ code: "invalid_params" });
    expect(fake.calls.length).toBe(before);
    fake.setStatus(rootPaneId, "blocked");
    await expect(runtime.typeLine(rootPaneId, "go on")).rejects.toMatchObject({ code: "blocked" });
    expect(fake.calls.at(-1)!.params.force).toBeUndefined();
    await runtime.closeWorkspace(rootPaneId);
  });

  test("typeLine with ifIdle sends hc's `if: idle`; a terminal no longer idle refuses it with status_mismatch", async () => {
    const { fake } = await core();
    const address = fake.addLeaderTerminal(process.pid, "idle", "> ");
    const runtime = new HcRuntime(new HcClient(fake.socket, { leaders: () => new Set([address]) }));
    await runtime.typeLine(address, "wake", { ifIdle: true });
    expect(fake.calls.at(-1)!.params).toMatchObject({ terminal: address, text: "wake", if: "idle" });
    await runtime.typeLine(address, "plain");
    expect(fake.calls.at(-1)!.params.if).toBeUndefined();
    fake.setStatus(address, "working");
    await expect(runtime.typeLine(address, "late", { ifIdle: true })).rejects.toMatchObject({ code: "status_mismatch" });
    expect(fake.sentTo(address)).toEqual(["wake", "plain"]);
  });

  test("snapshotPanes lists only worker-labelled terminals, by name", async () => {
    const { runtime } = await core();
    const { rootPaneId } = await runtime.openWorkspace("/tmp", "t", {});
    await runtime.tagPane(rootPaneId, "r9", "");
    await runtime.run(rootPaneId, ["/bin/sleep", "30"]);
    const panes = await runtime.snapshotPanes();
    expect(panes).toHaveLength(1);
    expect(panes[0]).toMatchObject({ paneId: rootPaneId, tokens: { flowryn_run: "r9" } });
    await runtime.closeWorkspace(rootPaneId);
  });

  test("ping and hello pin the generation", async () => {
    const { fake, runtime } = await core();
    expect(await runtime.hello()).toEqual({ version: "0.1.23-fake", generation: 1 });
    fake.hcGeneration = 2;
    await expect(runtime.ping()).rejects.toMatchObject({ code: "unsupported_generation" });
  });
});

async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("timed out");
    await Bun.sleep(20);
  }
}
