import { spawn, type ChildProcess } from "node:child_process";
import { accessSync, appendFileSync, chmodSync, constants, existsSync, openSync, closeSync, readFileSync } from "node:fs";
import net from "node:net";
import { basename, join, resolve } from "node:path";
import { killGroup } from "./kill-group.ts";

/**
 * A stand-in for Herdr's socket API (protocol 17) for tests that cannot reach
 * a real Herdr: the methods Flowryn's runtime calls, with the reply shapes the
 * lab showed (docs/m2-notes.md). agent.start spawns the fake harness as a real
 * process in its own process group, so the daemon's process-table identity
 * checks run for real. The pane's "shell" is this test process.
 */

export const FAKE_HARNESS = resolve(import.meta.dir, "fake-harness.ts");

/** Herdr 0.7.5 protocol 17's pane.read source enum: the underscore form, never the CLI's kebab flag. */
const PANE_READ_SOURCES = new Set(["visible", "recent", "recent_unwrapped", "detection"]);

interface FakePane {
  paneId: string;
  workspaceId: string;
  cwd: string;
  env: Record<string, string>;
  tokens: Record<string, string>;
  title: string | null;
  revision: number;
  child: ChildProcess | null;
  kind: string | null;
  args: string[];
  starts: number;
  /** Text pane.send_text typed into the composer, not yet submitted with Enter. */
  typed: string;
  /** pane.process_info reads still to answer with the handoff reply (see `handoffReads`). */
  handoff: number;
  /** When the pane's last harness exited (see `exitLagMs`). */
  exitedAt: number | null;
  /** hc only: the terminal's address (`t7`); its name is paneId. */
  address?: string;
  /** hc only: how the terminal finished, once it has. */
  finish?: HcFinish | null;
  /** hc only: the argv terminal.run was given. */
  argv?: string[];
  /** hc only: a terminal this fake did not start (a leader in your own terminal): its foreground process. */
  foregroundPid?: number;
  /** hc only: every line terminal.send pasted and submitted. */
  sent?: string[];
}

interface FakeWorkspace {
  workspaceId: string;
  cwd: string;
  label: string;
  panes: string[];
  nextPane: number;
}

export interface FakeHerdrOptions {
  /** Environment every harness inherits (the test's clean env). */
  env: Record<string, string>;
  /** Where each harness's stdout and stderr go. */
  logDir: string;
  /** A fake harness script per kind in place of FAKE_HARNESS (the contract tests' instruction-following workers). */
  harnessScripts?: Partial<Record<string, string>>;
  /**
   * The server's own shell (a pane's shell when its workspace env names no
   * SHELL) shows this startup prompt and eats the first character typed at it,
   * as oh-my-zsh's update prompt did (seen 2026-10-17): agent.start's typed
   * command then runs without it, and no harness starts.
   */
  serverShellPrompt?: string;
  /**
   * `hc` serves herdr-core's API instead (hc 0.1.23, protocol generation 1,
   * docs/notes/2026-12-14-hc-backend-s5.md): newline JSON-RPC 2.0, one
   * terminal per launch keyed by its name, seq-numbered events after a
   * snapshot, heartbeats. The same pane store and harness spawning serve both.
   */
  dialect?: "herdr" | "hc";
}

/** A herdr-core terminal's end: why it finished, as `terminal.get` reports it. */
interface HcFinish {
  reason: "exited" | "killed" | "holder_lost";
  exit_code: number | null;
  signal: number | null;
  at: number;
}

const HC_HARNESS_KINDS = new Set(["claude", "pi"]);
const hcFailure = (kind: string, message: string) => Object.assign(new Error(message), { code: kind });

/** Signal a running harness and its process group (it leads one: spawned detached). */
function signalHarness(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  killGroup(child.pid, signal);
}

export class FakeHerdr {
  readonly socket: string;
  readonly calls: { method: string; params: Record<string, unknown> }[] = [];
  readonly workspaces = new Map<string, FakeWorkspace>();
  readonly panes = new Map<string, FakePane>();
  /** Methods made to fail with `{code}` while set (for example agent_pane_busy once). */
  readonly failNext = new Map<string, string[]>();
  /** Agent statuses to report for panes regardless of their process: Herdr's own inference, which can be stale. */
  readonly statusOverride = new Map<string, string>();
  /** What pane.read returns for a pane (a worker's screen with a dialog on it). */
  readonly screens = new Map<string, string>();
  /**
   * How events.subscribe is answered: `answer` (Herdr's acknowledgement, the
   * default), `silent` (the connection stays open and nothing comes back), or
   * a function giving the raw first line (a malformed peer).
   */
  subscribeReply: "answer" | "silent" | ((id: unknown) => string) = "answer";
  /**
   * How many pane.process_info reads after each agent.start answer Herdr
   * 0.7.5's shell-to-job handoff reply, `{pane_id, shell_pid}` with no
   * foreground group or process list (M0 h02), before the pane is read as usual.
   */
  handoffReads = 0;
  /**
   * For this long after a pane's harness exits, pane.process_info still reads
   * its group in the foreground (with no process in it), as Herdr can before
   * the pane's shell takes the terminal back: the pane does not read idle.
   */
  exitLagMs = 0;
  /** While set, agent.start answers but no harness starts, and the pane shows this text: a launch the pane's shell broke. */
  startFailure: string | null = null;
  /** While set, agent.start answers but its harness waits for `releaseStarts()`: a launch caught mid-way. */
  holdStarts = false;
  /** The focused workspace. Herdr's list order is `workspaces`' insertion order. */
  focusedWorkspace: string | null = null;
  /** Runs right after a workspace closes, before the reply: a user's focus change while Flowryn closes one. */
  afterClose: ((workspaceId: string) => void) | null = null;
  private readonly heldStarts: { pane: FakePane; kind: string; args: string[] }[] = [];
  /** Every harness this server spawned and that has not exited, whichever pane holds it now. */
  private readonly harnesses = new Set<ChildProcess>();
  private stopped = false;
  private readonly subscribers = new Set<net.Socket>();
  private readonly connections = new Set<net.Socket>();
  private readonly server: net.Server;
  private readonly options: FakeHerdrOptions;
  private nextWorkspace = 1;

  private constructor(socket: string, options: FakeHerdrOptions) {
    this.socket = socket;
    this.options = options;
    this.server = net.createServer((conn) => this.accept(conn));
  }

  static async start(socket: string, options: FakeHerdrOptions): Promise<FakeHerdr> {
    const fake = new FakeHerdr(socket, options);
    await new Promise<void>((done, fail) => {
      fake.server.once("error", fail);
      fake.server.listen(socket, () => done());
    });
    chmodSync(socket, 0o600);
    return fake;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heldStarts.splice(0);
    for (const pane of this.panes.values()) this.killChild(pane, "SIGKILL");
    // A pane started again keeps only its newest harness: an older one still running is ended here too.
    for (const child of this.harnesses) signalHarness(child, "SIGKILL");
    // server.close waits for every open connection, so a client still holding one would stall the stop.
    for (const conn of this.connections) conn.destroy();
    await new Promise<void>((done) => this.server.close(() => done()));
  }

  /** The harness process in a pane, if any is alive. */
  harnessPid(paneId: string): number | null {
    const child = this.panes.get(paneId)?.child;
    return child && child.exitCode === null && child.signalCode === null ? (child.pid ?? null) : null;
  }

  /** Kill a pane's harness the way a crash would, leaving the pane as a husk. */
  killHarness(paneId: string, signal: NodeJS.Signals = "SIGKILL"): void {
    const pane = this.panes.get(paneId);
    if (pane) this.killChild(pane, signal);
  }

  /**
   * A Herdr server restart (seen live 2026-10-14): every harness dies, and
   * each pane comes back under its old id with a fresh shell that carries the
   * server's environment only, not the env its workspace.create gave it.
   */
  restartServer(): void {
    for (const pane of this.panes.values()) {
      this.killChild(pane, "SIGKILL");
      pane.env = {};
    }
  }

  /** Every pane with a harness in it. */
  livePanes(): string[] {
    return [...this.panes.values()].filter((p) => this.harnessPid(p.paneId) !== null).map((p) => p.paneId);
  }

  /** How many event subscriptions are open (the daemon's HerdrWatcher holds one while connected). */
  subscriberCount(): number {
    return this.subscribers.size;
  }

  /** A pane for a process this fake did not start (a leader in your terminal), reporting `status`. */
  addPaneWithStatus(cwd: string, status: string): string {
    const ws = this.createWorkspace(cwd, "leader");
    const paneId = ws.panes[0]!;
    this.statusOverride.set(paneId, status);
    return paneId;
  }

  /** The user focusing a workspace (Herdr's workspace.focus). */
  focusWorkspace(workspaceId: string): void {
    if (!this.workspaces.has(workspaceId)) throw new Error(`no workspace ${workspaceId}`);
    this.focusedWorkspace = workspaceId;
  }

  /** What pane.read returns for a pane (a worker's screen with a dialog on it). */
  setScreen(paneId: string, text: string): void {
    this.screens.set(paneId, text);
  }

  /** Herdr's own agent_status inference for a pane (M0 c12: "blocked" during a dialog, "working" during a tool). */
  setStatus(paneId: string, status: string): void {
    this.statusOverride.set(paneId, status);
    const pane = this.panes.get(paneId);
    if (pane?.address) this.emitHc("status", pane, { status: { state: status } });
  }

  /** Add a pane Flowryn did not create, carrying a run's label, to exercise the orphan scan. */
  addForeignPane(tokens: Record<string, string>, cwd: string): string {
    const ws = this.createWorkspace(cwd, "foreign");
    const pane = this.panes.get(ws.panes[0]!)!;
    pane.tokens = { ...tokens };
    return pane.paneId;
  }

  private killChild(pane: FakePane, signal: NodeJS.Signals): void {
    const child = pane.child;
    if (child && this.harnessPid(pane.paneId) !== null) signalHarness(child, signal);
  }

  // --- herdr-core (dialect "hc") ----------------------------------------------------------------

  /** hc: the protocol generation `hello` speaks; another one is refused as unsupported_generation. */
  hcGeneration = 1;
  private hcSeq = 0;
  private nextAddress = 1;
  private heartbeat: ReturnType<typeof setInterval> | null = null;

  private get hc(): boolean {
    return this.options.dialect === "hc";
  }

  /**
   * hc: a core restart (spike x05a). Terminals and their programs live on;
   * every event stream ends, and seq starts again from 0.
   */
  restartCore(): void {
    for (const sub of this.subscribers) sub.destroy();
    this.subscribers.clear();
    this.hcSeq = 0;
  }

  /** hc: the terminal's holder dies (spike x05c). Without keep the program goes with it and the terminal finishes `holder_lost`. */
  loseHolder(name: string): void {
    const pane = this.panes.get(name);
    if (!pane) throw new Error(`no terminal ${name}`);
    pane.finish = { reason: "holder_lost", exit_code: null, signal: 9, at: Date.now() };
    this.killChild(pane, "SIGKILL");
  }

  /** The hc name of the terminal a run's harness runs in, by its flowryn_run label. */
  terminalOf(runId: string): string | null {
    return [...this.panes.values()].find((p) => p.tokens.flowryn_run === runId)?.paneId ?? null;
  }

  private hcState(pane: FakePane): "live" | "finished" {
    return pane.finish || (pane.child && this.harnessPid(pane.paneId) === null) ? "finished" : "live";
  }

  private hcView(pane: FakePane): Record<string, unknown> {
    const pid = pane.foregroundPid ?? this.harnessPid(pane.paneId);
    const state = this.hcState(pane);
    const override = this.statusOverride.get(pane.paneId);
    const status = state === "finished" ? null : override ? { state: override, app: pane.kind ?? "" } : pid !== null && pane.kind ? { state: "working", app: pane.kind } : null;
    const finish = pane.finish ?? (state === "finished" ? { reason: "exited", exit_code: pane.child?.exitCode ?? null, signal: null, at: pane.exitedAt ?? Date.now() } : null);
    return {
      address: pane.address,
      name: pane.paneId,
      argv: pane.argv ?? [],
      cwd: pane.cwd,
      labels: pane.tokens,
      state,
      pid: pane.child?.pid ?? null,
      foreground: pid !== null ? { pid, name: pane.kind ?? "", argv: [pane.kind ?? "", ...pane.args], cwd: pane.cwd } : null,
      status,
      reported: status !== null,
      turn: pane.revision,
      keep: false,
      reason: finish?.reason ?? null,
      exit_code: finish?.exit_code ?? null,
      signal: finish?.signal ?? null,
      finished_ms: finish?.at ?? null,
      created_ms: 0,
      screen: "exact",
      cols: 200,
      rows: 50,
    };
  }

  private emitHc(type: string, pane: FakePane, data: Record<string, unknown> = {}): void {
    if (!this.hc) return;
    const line = JSON.stringify({ jsonrpc: "2.0", method: "event", params: { type, terminal: pane.address, seq: ++this.hcSeq, data } }) + "\n";
    for (const sub of this.subscribers) sub.write(line);
  }

  /** A terminal by its name or its address (`t7`), as hc takes either. */
  private hcTerminal(name: unknown): FakePane {
    const pane = this.panes.get(String(name)) ?? [...this.panes.values()].find((p) => p.address === String(name));
    if (!pane) throw hcFailure("not_found", `no terminal ${JSON.stringify(name)}`);
    return pane;
  }

  /**
   * hc: a terminal of the user's own that this fake did not start, with no name and no Flowryn label (a
   * leader started in Herdr.app): `pid` in front, reporting `status`, showing `screen`. Returns its address.
   */
  addLeaderTerminal(pid: number, status: string, screen: string): string {
    const address = `t${this.nextAddress++}`;
    const pane: FakePane = { paneId: address, workspaceId: address, cwd: "/", env: {}, tokens: {}, title: null, revision: 0, child: null, kind: "flowryn", args: ["lead"], starts: 0, typed: "", handoff: 0, exitedAt: null, address, finish: null, argv: ["flowryn", "lead"], foregroundPid: pid, sent: [] };
    this.panes.set(address, pane);
    this.statusOverride.set(address, status);
    this.screens.set(address, screen);
    return address;
  }

  /** hc: the lines terminal.send pasted into a terminal, by name or address. */
  sentTo(terminal: string): string[] {
    return this.hcTerminal(terminal).sent ?? [];
  }

  private labelsMatch(pane: FakePane, labels: unknown): boolean {
    return Object.entries((labels as Record<string, string> | undefined) ?? {}).every(([k, v]) => pane.tokens[k] === v);
  }

  /** terminal.run: one workspace, one pane, named by the caller; a `<shell> --exec claude|pi <args>` argv starts the fake harness as that shell's exec would. */
  private hcRun(params: Record<string, unknown>): Record<string, unknown> {
    const name = String(params.name ?? "");
    // hc 0.1.23's own name rule (seen live).
    if (!/^[a-z0-9][a-z0-9_.-]{0,31}$/.test(name) || /^t\d+$/.test(name)) throw hcFailure("invalid_params", `bad name ${JSON.stringify(name)}: use 1-32 of a-z 0-9 - _ . starting with a letter or digit, not shaped like an id (t7)`);
    const existing = this.panes.get(name);
    if (existing && this.hcState(existing) === "live") throw hcFailure("name_taken", `a live terminal is already named ${JSON.stringify(name)}`);
    if (existing) this.panes.delete(name);
    const env = { ...(params.env as Record<string, string> | undefined) };
    // The pane shell's exec mode: the names in FLOWRYN_UNSET go, then it execs the harness.
    for (const unset of (env.FLOWRYN_UNSET ?? "").split(" ").filter(Boolean)) delete env[unset];
    delete env.FLOWRYN_UNSET;
    const argv = ((params.argv as string[]) ?? []).map(String);
    const pane: FakePane = { paneId: name, workspaceId: name, cwd: String(params.cwd ?? "/"), env, tokens: { ...(params.labels as Record<string, string> | undefined) }, title: null, revision: 0, child: null, kind: null, args: [], starts: 0, typed: "", handoff: 0, exitedAt: null, address: `t${this.nextAddress++}`, finish: null, argv };
    this.panes.set(name, pane);
    this.workspaces.set(name, { workspaceId: name, cwd: pane.cwd, label: name, panes: [name], nextPane: 2 });
    const kind = argv[1] === "--exec" ? (argv[2] ?? "") : "";
    if (HC_HARNESS_KINDS.has(kind)) {
      if (this.holdStarts) this.heldStarts.push({ pane, kind, args: argv.slice(3) });
      else this.startHarness(pane, kind, argv.slice(3));
    } else if (argv.length > 0) this.startProgram(pane, argv);
    this.emitHc("created", pane, this.hcView(pane));
    return this.hcView(pane);
  }

  /** hc: a program that is not a harness runs for real, in its own group, with the core's env under terminal.run's (finding 1); its output is the terminal's screen. */
  private startProgram(pane: FakePane, argv: string[]): void {
    if (this.stopped) return;
    const child = spawn(argv[0]!, argv.slice(1), { cwd: pane.cwd, env: { ...this.options.env, ...pane.env }, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    const screen = (chunk: Buffer) => this.screens.set(pane.paneId, (this.screens.get(pane.paneId) ?? "") + chunk.toString());
    child.stdout?.on("data", screen);
    child.stderr?.on("data", screen);
    child.on("error", () => {});
    this.harnesses.add(child);
    pane.child = child;
    pane.kind = basename(argv[0]!);
    pane.args = argv.slice(1);
    child.on("exit", (code, signal) => {
      this.harnesses.delete(child);
      pane.exitedAt = Date.now();
      pane.revision++;
      if (pane.child !== child) return;
      pane.finish ??= { reason: "exited", exit_code: code, signal: signal ? 9 : null, at: pane.exitedAt };
      this.emitHc("finished", pane, { reason: pane.finish.reason, exit_code: pane.finish.exit_code });
    });
  }

  private handleHc(method: string, params: Record<string, unknown>): Record<string, unknown> {
    switch (method) {
      case "hello":
        if (params.generation !== undefined && params.generation !== this.hcGeneration) throw hcFailure("unsupported_generation", `protocol generation ${String(params.generation)} not supported`);
        return { generation: this.hcGeneration, version: "0.1.23-fake", features: ["events", "status"], framed: false };
      case "terminal.run":
        return this.hcRun(params);
      case "terminal.get":
        return this.hcView(this.hcTerminal(params.terminal));
      case "terminal.list":
        return { terminals: [...this.panes.values()].filter((p) => p.address && (params.all === true || this.hcState(p) === "live") && this.labelsMatch(p, params.labels)).map((p) => this.hcView(p)), hidden_finished: 0, machines: [] };
      case "terminal.label": {
        const pane = this.hcTerminal(params.terminal);
        pane.tokens = { ...pane.tokens, ...(params.labels as Record<string, string> | undefined) };
        this.emitHc("labels", pane, { labels: pane.tokens });
        return this.hcView(pane);
      }
      case "terminal.read": {
        const pane = this.hcTerminal(params.terminal);
        const file = join(pane.env.FLOWRYN_REPORT_DIR ?? "", "fake-screen.txt");
        const text = this.screens.get(pane.paneId) ?? (existsSync(file) ? readFileSync(file, "utf8") : "");
        return { text, complete: true, how: "history", why: null };
      }
      case "terminal.send": {
        const pane = this.hcTerminal(params.terminal);
        const status = this.hcView(pane).status as { state?: string } | null;
        if (status?.state === "blocked" && params.force !== true) throw hcFailure("blocked", `${pane.address} is blocked`);
        // hc's `if`: checked as it types, so a turn that started since the caller's read wins.
        if (params.if !== undefined && status?.state !== params.if) throw hcFailure("status_mismatch", `${pane.address} is ${status?.state ?? "unreported"}, not ${String(params.if)}`);
        pane.sent?.push(String(params.text ?? ""));
        // A pasted, submitted line: the fake harness (FAKE: no-waiter) reads it as the line typed into its composer.
        if (pane.env.FLOWRYN_REPORT_DIR) appendFileSync(join(pane.env.FLOWRYN_REPORT_DIR, "fake-typed.txt"), String(params.text ?? "") + "\n");
        return { turn: pane.revision, started: true, status: "working" };
      }
      case "terminal.interrupt": {
        const pane = this.hcTerminal(params.terminal);
        const pid = this.harnessPid(pane.paneId);
        if (pid !== null) process.kill(pid, "SIGINT");
        return { key: "esc", outcome: pid === null ? "none" : "stopped" };
      }
      case "terminal.kill": {
        const pane = this.hcTerminal(params.terminal);
        if (this.hcState(pane) === "live") {
          pane.finish = { reason: "killed", exit_code: null, signal: 1, at: Date.now() };
          this.killChild(pane, "SIGKILL");
        }
        return this.hcView(pane);
      }
      case "terminal.rm": {
        const pane = this.hcTerminal(params.terminal);
        if (this.hcState(pane) === "live") throw hcFailure("live", `${pane.address} is still running`);
        this.panes.delete(pane.paneId);
        this.workspaces.delete(pane.paneId);
        this.emitHc("removed", pane);
        return { removed: pane.address };
      }
      default:
        throw hcFailure("unknown_method", `fake hc does not implement ${method}`);
    }
  }

  private acceptHc(conn: net.Socket, request: { id?: unknown; method?: string; params?: Record<string, unknown> }): void {
    const method = String(request.method ?? "");
    const params = request.params ?? {};
    this.calls.push({ method, params });
    const send = (message: Record<string, unknown>): void => {
      conn.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, ...message }) + "\n");
    };
    const fail = (kind: string, message: string) => send({ error: { code: -32000, message, data: { kind } } });
    const injected = this.failNext.get(method)?.shift();
    if (injected) return fail(injected, `injected ${injected}`);
    if (method === "events.subscribe") {
      if (this.subscribeReply === "silent") return;
      const terminals = [...this.panes.values()].filter((p) => p.address && this.hcState(p) === "live" && this.labelsMatch(p, params.labels)).map((p) => this.hcView(p));
      send({ result: { seq: this.hcSeq, terminals, channel: null } });
      this.subscribers.add(conn);
      this.heartbeat ??= setInterval(() => {
        const line = JSON.stringify({ jsonrpc: "2.0", method: "heartbeat", params: { seq: this.hcSeq } }) + "\n";
        for (const sub of this.subscribers) sub.write(line);
      }, 5_000);
      this.heartbeat.unref?.();
      return;
    }
    try {
      send({ result: this.handleHc(method, params) });
    } catch (error) {
      const e = error as { code?: string; message?: string };
      fail(e.code ?? "error", e.message ?? String(error));
    }
  }

  private accept(conn: net.Socket): void {
    let buffer = "";
    conn.setEncoding("utf8");
    conn.on("error", () => conn.destroy());
    this.connections.add(conn);
    conn.on("close", () => {
      this.connections.delete(conn);
      this.subscribers.delete(conn);
    });
    conn.on("data", (chunk: string) => {
      buffer += chunk;
      let newline: number;
      while ((newline = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        let request: { id?: string; method?: string; params?: Record<string, unknown> };
        try {
          request = JSON.parse(line);
        } catch {
          continue;
        }
        if (this.hc) {
          this.acceptHc(conn, request);
          continue;
        }
        const method = String(request.method ?? "");
        const params = request.params ?? {};
        this.calls.push({ method, params });
        if (method === "events.subscribe") {
          const reply = this.subscribeReply;
          if (reply === "silent") continue;
          if (reply !== "answer") {
            conn.write(reply(request.id));
            continue;
          }
          this.subscribers.add(conn);
          conn.write(JSON.stringify({ id: request.id, result: { type: "subscription_started" } }) + "\n");
          continue;
        }
        let reply: Record<string, unknown>;
        const injected = this.failNext.get(method)?.shift();
        if (injected) reply = { id: request.id, error: { code: injected, message: `injected ${injected}` } };
        else {
          try {
            reply = { id: request.id, result: this.handle(method, params) };
          } catch (error) {
            const e = error as { code?: string; message?: string };
            reply = { id: request.id, error: { code: e.code ?? "error", message: e.message ?? String(error) } };
          }
        }
        conn.write(JSON.stringify(reply) + "\n");
      }
    });
  }

  /** Spawn the harnesses `holdStarts` kept back, and stop holding. */
  releaseStarts(): void {
    this.holdStarts = false;
    for (const held of this.heldStarts.splice(0)) this.startHarness(held.pane, held.kind, held.args);
  }

  private emit(event: string, data: Record<string, unknown>): void {
    if (this.hc) return;
    const line = JSON.stringify({ event, data }) + "\n";
    for (const sub of this.subscribers) sub.write(line);
  }

  private paneView(pane: FakePane): Record<string, unknown> {
    const alive = this.harnessPid(pane.paneId) !== null;
    return {
      pane_id: pane.paneId,
      workspace_id: pane.workspaceId,
      cwd: pane.cwd,
      foreground_cwd: pane.cwd,
      agent: alive ? pane.kind : undefined,
      agent_status: this.statusOverride.get(pane.paneId) ?? (alive ? "working" : "unknown"),
      tokens: pane.tokens,
      title: pane.title,
      revision: pane.revision,
    };
  }

  private need(paneId: unknown): FakePane {
    const pane = this.panes.get(String(paneId));
    if (!pane) throw Object.assign(new Error(`pane ${String(paneId)} not found`), { code: "pane_not_found" });
    return pane;
  }

  /** workspace.create's env reaches the root pane's shell, so a worker workspace has one pane (M0 h06). */
  private createWorkspace(cwd: string, label: string, env: Record<string, string> = {}): FakeWorkspace {
    const workspaceId = `w${this.nextWorkspace++}`;
    const ws: FakeWorkspace = { workspaceId, cwd, label, panes: [], nextPane: 1 };
    this.workspaces.set(workspaceId, ws);
    this.addPane(ws, cwd, env);
    return ws;
  }

  private addPane(ws: FakeWorkspace, cwd: string, env: Record<string, string>): FakePane {
    const pane: FakePane = { paneId: `${ws.workspaceId}:p${ws.nextPane++}`, workspaceId: ws.workspaceId, cwd, env, tokens: {}, title: null, revision: 0, child: null, kind: null, args: [], starts: 0, typed: "", handoff: 0, exitedAt: null };
    this.panes.set(pane.paneId, pane);
    ws.panes.push(pane.paneId);
    return pane;
  }

  /**
   * Herdr 0.7.5 on any workspace close (M0 h07): focus moves to the workspace
   * that takes the closed one's slot, the new list's [min(index, length - 1)],
   * whether or not the closed one had it.
   */
  private removeWorkspace(ws: FakeWorkspace): void {
    const order = [...this.workspaces.keys()];
    const index = order.indexOf(ws.workspaceId);
    this.workspaces.delete(ws.workspaceId);
    const remaining = order.filter((id) => id !== ws.workspaceId);
    if (this.focusedWorkspace !== null) this.focusedWorkspace = remaining[Math.min(index, remaining.length - 1)] ?? null;
    this.afterClose?.(ws.workspaceId);
  }

  private closePane(pane: FakePane): void {
    this.killChild(pane, "SIGKILL");
    this.panes.delete(pane.paneId);
    const ws = this.workspaces.get(pane.workspaceId);
    if (ws) ws.panes = ws.panes.filter((p) => p !== pane.paneId);
    this.emit("pane_closed", { pane_id: pane.paneId });
  }

  private startHarness(pane: FakePane, kind: string, args: string[]): void {
    // A start that reaches a stopped server would spawn a harness nothing ends.
    if (this.stopped) return;
    const log = openSync(join(this.options.logDir, `${pane.paneId.replace(":", "-")}-${++pane.starts}.log`), "a");
    const child = spawn("bun", [this.options.harnessScripts?.[kind] ?? FAKE_HARNESS, kind, ...args], {
      cwd: pane.cwd,
      env: { ...this.options.env, ...pane.env },
      detached: true,
      stdio: ["ignore", log, log],
    });
    closeSync(log);
    this.harnesses.add(child);
    child.on("exit", () => this.harnesses.delete(child));
    pane.child = child;
    pane.kind = kind;
    pane.args = args;
    pane.revision++;
    child.on("exit", (code, signal) => {
      pane.exitedAt = Date.now();
      pane.revision++;
      if (pane.address && pane.child === child) {
        pane.finish ??= { reason: "exited", exit_code: code, signal: signal ? 9 : null, at: pane.exitedAt };
        this.emitHc("finished", pane, { reason: pane.finish.reason, exit_code: pane.finish.exit_code });
      }
      this.emit("pane.agent_status_changed", { pane_id: pane.paneId, agent_status: "unknown" });
    });
    this.emit("pane_updated", { pane: this.paneView(pane) });
  }

  /**
   * What the pane shows when the typed launch never reaches a harness, or
   * null when it starts. Herdr 0.7.5 starts a pane's shell from the SHELL its
   * workspace env names, else the server's own (spike h08).
   */
  private typedLaunchFailure(pane: FakePane, kind: string, args: string[]): string | null {
    if (this.startFailure !== null) return this.startFailure;
    const shell = pane.env.SHELL;
    if (shell) {
      try {
        accessSync(shell, constants.X_OK);
        return null;
      } catch {
        return `herdr: cannot start the pane shell ${shell}`;
      }
    }
    const prompt = this.options.serverShellPrompt;
    if (prompt === undefined) return null;
    const typed = [kind, ...args].join(" ");
    return `${prompt}\nzsh: command not found: ${typed.slice(1).split(" ")[0]}`;
  }

  private handle(method: string, params: Record<string, unknown>): Record<string, unknown> {
    switch (method) {
      case "ping":
        return { type: "pong" };
      case "workspace.create": {
        const ws = this.createWorkspace(String(params.cwd ?? "/"), String(params.label ?? ""), (params.env as Record<string, string>) ?? {});
        if (params.focus === true) this.focusedWorkspace = ws.workspaceId;
        return { type: "workspace_created", workspace: { workspace_id: ws.workspaceId }, root_pane: this.paneView(this.panes.get(ws.panes[0]!)!) };
      }
      case "workspace.close": {
        const ws = this.workspaces.get(String(params.workspace_id));
        if (!ws) throw Object.assign(new Error("workspace not found"), { code: "workspace_not_found" });
        for (const id of ws.panes) this.closePane(this.panes.get(id)!);
        this.removeWorkspace(ws);
        return { type: "ok" };
      }
      case "workspace.list":
        return {
          type: "workspace_list",
          workspaces: [...this.workspaces.values()].map((ws) => ({ workspace_id: ws.workspaceId, label: ws.label, focused: ws.workspaceId === this.focusedWorkspace, pane_count: ws.panes.length })),
        };
      case "workspace.focus": {
        const id = String(params.workspace_id);
        if (!this.workspaces.has(id)) throw Object.assign(new Error("workspace not found"), { code: "workspace_not_found" });
        this.focusedWorkspace = id;
        return { type: "ok" };
      }
      case "agent.start": {
        const pane = this.need(params.pane_id);
        if (this.harnessPid(pane.paneId) !== null) throw Object.assign(new Error(`agent target pane ${pane.paneId} is not an available shell`), { code: "agent_pane_busy" });
        const args = (params.args as string[]) ?? [];
        // oxlint-disable-next-line no-control-regex -- Herdr refuses control characters in agent arguments
        if (args.some((a) => /[\u0000-\u001f]/.test(a))) throw Object.assign(new Error("agent arguments cannot be encoded safely"), { code: "invalid_agent_argument" });
        const broken = this.typedLaunchFailure(pane, String(params.kind), args);
        if (broken !== null) {
          this.screens.set(pane.paneId, broken);
          return { type: "agent_started", agent: { pane_id: pane.paneId, launch_pending: true } };
        }
        pane.handoff = this.handoffReads;
        if (this.holdStarts) this.heldStarts.push({ pane, kind: String(params.kind), args });
        else this.startHarness(pane, String(params.kind), args);
        return { type: "agent_started", agent: { pane_id: pane.paneId, launch_pending: true } };
      }
      case "pane.process_info": {
        const pane = this.need(params.pane_id);
        if (pane.handoff > 0) {
          pane.handoff--;
          return { type: "pane_process_info", process_info: { pane_id: pane.paneId, shell_pid: process.pid } };
        }
        const pid = this.harnessPid(pane.paneId);
        if (pid === null && pane.child?.pid !== undefined && pane.exitedAt !== null && Date.now() - pane.exitedAt < this.exitLagMs) {
          return { type: "pane_process_info", process_info: { pane_id: pane.paneId, shell_pid: process.pid, foreground_process_group_id: pane.child.pid, foreground_processes: [] } };
        }
        const shell = { pid: process.pid, name: "zsh", argv0: "-zsh", argv: ["-zsh"], cmdline: "-zsh", cwd: pane.cwd };
        const harness = pid === null ? null : { pid, name: pane.kind, argv0: pane.kind, argv: [pane.kind, ...pane.args], cmdline: pane.kind, cwd: pane.cwd };
        return {
          type: "pane_process_info",
          process_info: { pane_id: pane.paneId, shell_pid: process.pid, foreground_process_group_id: pid ?? process.pid, foreground_processes: harness ? [harness] : [shell] },
        };
      }
      case "pane.get":
        return { type: "pane_info", pane: this.paneView(this.need(params.pane_id)) };
      case "pane.read": {
        const pane = this.need(params.pane_id);
        const source = String(params.source ?? "recent");
        if (!PANE_READ_SOURCES.has(source)) throw Object.assign(new Error(`pane.read: source must be one of ${[...PANE_READ_SOURCES].join(", ")}`), { code: "invalid_params" });
        const file = join(pane.env.FLOWRYN_REPORT_DIR ?? "", "fake-screen.txt");
        const text = this.screens.get(pane.paneId) ?? (existsSync(file) ? readFileSync(file, "utf8") : "");
        const lines = typeof params.lines === "number" ? params.lines : 60;
        return { type: "pane_read", read: { pane_id: pane.paneId, workspace_id: pane.workspaceId, tab_id: "t1", source, format: "text", text: text.split("\n").slice(-lines).join("\n"), revision: pane.revision, truncated: false } };
      }
      case "agent.get": {
        const pane = this.need(params.target);
        const override = this.statusOverride.get(pane.paneId);
        if (override) return { type: "agent_info", agent: { pane_id: pane.paneId, agent_status: override, revision: pane.revision } };
        if (this.harnessPid(pane.paneId) === null) throw Object.assign(new Error("agent not found"), { code: "agent_not_found" });
        return { type: "agent_info", agent: { pane_id: pane.paneId, agent_status: "working", revision: pane.revision } };
      }
      case "pane.send_keys": {
        const pane = this.need(params.pane_id);
        const pid = this.harnessPid(pane.paneId);
        if (pid !== null && (params.keys as string[]).includes("Escape")) process.kill(pid, "SIGINT");
        if ((params.keys as string[]).includes("Enter")) {
          // A submitted prompt: the fake harness (FAKE: no-waiter) reads it as the line typed into its composer.
          appendFileSync(join(pane.env.FLOWRYN_REPORT_DIR ?? "", "fake-typed.txt"), pane.typed + "\n");
          pane.typed = "";
        }
        return { type: "ok" };
      }
      case "pane.send_text": {
        const pane = this.need(params.pane_id);
        pane.typed += String(params.text ?? "");
        return { type: "ok" };
      }
      case "pane.report_metadata": {
        const pane = this.need(params.pane_id);
        pane.tokens = { ...pane.tokens, ...(params.tokens as Record<string, string> | undefined) };
        if (typeof params.title === "string") pane.title = params.title;
        return { type: "ok" };
      }
      case "pane.close": {
        const pane = this.need(params.pane_id);
        this.closePane(pane);
        // Closing a workspace's last pane closes the workspace (M0 h07).
        const ws = this.workspaces.get(pane.workspaceId);
        if (ws && ws.panes.length === 0) this.removeWorkspace(ws);
        return { type: "ok" };
      }
      case "notification.show":
        return { type: "ok" };
      case "session.snapshot":
        return { type: "session_snapshot", snapshot: { panes: [...this.panes.values()].map((p) => this.paneView(p)), agents: [] } };
      default:
        throw Object.assign(new Error(`fake Herdr does not implement ${method}`), { code: "unknown_method" });
    }
  }
}
