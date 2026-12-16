import { generationProblem, HcError, WORKER_LABEL, type HcEvent, type HcTransport } from "./client.ts";
import { WORKER_SPACE_NAME, workerDisplayName, type AppNamer } from "./app-names.ts";
import { psRunner, type PsRunner } from "../proc.ts";
import { PANE_SHELL_EXEC } from "../../lifecycle/pane-shell.ts";
import {
  RUN_TOKEN,
  foregroundHarness,
  type AgentLaunch,
  type HarnessProcess,
  type PaneInfo,
  type PaneProcess,
  type PaneProcesses,
  type Subscription,
  type TerminalError,
  type TerminalRuntime,
} from "../terminal.ts";

/**
 * The herdr-core runtime (docs/notes/2026-12-14-hc-backend-s5.md): Flowryn's
 * worker terminals in an hc core. Like the Herdr runtime it holds no state the
 * reconciler trusts; the core's facts are hints, re-read on every change.
 *
 * One terminal is one pane and one workspace: its name. hc starts a program
 * when it opens a terminal (`terminal.run`), and the launcher claims its
 * operation between opening a pane and starting the agent, so openWorkspace
 * only picks the name and keeps the launch's cwd, env and labels; startAgent
 * makes the one call. A daemon that dies in between leaves no terminal, which
 * operation recovery reads as a start that did not take.
 *
 * Spike findings carried here (docs/notes/2026-12-14-herdr-core-go-j2.md):
 * the env a worker needs goes in terminal.run's `env` and nowhere else (1,
 * 10); workers launch without `keep` (6), so a lost holder finishes the
 * terminal and the harness reads gone; every subscription re-pins the
 * generation and re-reads from its own snapshot (4, 6 of the proofs).
 */

export interface HcRuntimeOptions {
  ps?: PsRunner;
  pollMs?: number;
  /** The terminal size a worker starts with (no viewer is attached to set one). */
  size?: { cols: number; rows: number };
  /** Milliseconds since the epoch, for terminal names (tests pin it). */
  now?: () => number;
  /** Names a started worker's tab and space in Herdr.app; only the daemon's worker host has one. */
  appNamer?: AppNamer | null;
}

interface PendingLaunch {
  cwd: string;
  env: Record<string, string>;
  labels: Record<string, string>;
  /** The task's title, for its tab in Herdr.app. */
  title?: string;
}

const DEFAULT_SIZE = { cols: 200, rows: 50 };
/** Herdr.app's id for the one space every worker's tab lives in. */
const WORKER_SPACE = "flowryn";
/** The task id's share of a terminal name (see openWorkspace). */
const HC_SLUG_MAX = 12;
/** How long `terminal.send` may take: hc waits up to 60 s for a person's unsent draft, then ~3 s of quiet. */
const SEND_TIMEOUT_MS = 75_000;
/** How long `terminal.interrupt` watches for an effect, in seconds. */
const INTERRUPT_WATCH_S = 3;
/** Events that change what the reconciler would read about a terminal. */
const PANE_EVENTS = new Set(["created", "lost", "restarted", "keep", "finished", "removed", "status", "turn", "foreground", "labels"]);

const str = (value: unknown): string => (typeof value === "string" ? value : "");
const record = (value: unknown): Record<string, unknown> => (value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {});

function isNotFound(error: unknown): boolean {
  return error instanceof HcError && error.code === "not_found";
}

/** hc's status word as Herdr's: idle, working, done, blocked; `error` and no report are null, which holds. */
export function statusWord(terminal: Record<string, unknown>): string | null {
  const state = record(terminal.status).state;
  return typeof state === "string" && state !== "error" ? state : null;
}

function labelsOf(terminal: Record<string, unknown>): Record<string, string> {
  const labels: Record<string, string> = {};
  for (const [k, v] of Object.entries(record(terminal.labels))) if (typeof v === "string") labels[k] = v;
  return labels;
}

/** A live terminal's processes: hc runs the program with no shell, so the foreground leader is the program (or what it exec'd). */
export function terminalProcesses(name: string, terminal: Record<string, unknown>): PaneProcesses | null {
  if (terminal.state !== "live") return null;
  const fg = record(terminal.foreground);
  const pid = fg.pid;
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return { paneId: name, shellPid: null, foregroundGroup: null, processes: [] };
  const argv = Array.isArray(fg.argv) ? (fg.argv as unknown[]).map(String) : [];
  const process: PaneProcess = { pid, name: str(fg.name), argv0: argv[0] ?? "", argv, cwd: str(fg.cwd) };
  return { paneId: name, shellPid: null, foregroundGroup: pid, processes: [process] };
}

function paneInfo(terminal: Record<string, unknown>): PaneInfo {
  const name = str(terminal.name);
  return {
    paneId: name,
    workspaceId: name,
    cwd: str(terminal.cwd),
    foregroundCwd: str(record(terminal.foreground).cwd),
    agent: str(record(terminal.status).app) || null,
    agentStatus: statusWord(terminal),
    revision: null,
    tokens: labelsOf(terminal),
  };
}

export class HcRuntime implements TerminalRuntime {
  readonly transport: HcTransport;
  private readonly ps: PsRunner;
  private readonly pollMs: number;
  private readonly size: { cols: number; rows: number };
  private readonly now: () => number;
  private readonly appNamer: AppNamer | null;
  private readonly pending = new Map<string, PendingLaunch>();
  private opened = 0;

  constructor(transport: HcTransport, options: HcRuntimeOptions = {}) {
    this.transport = transport;
    this.ps = options.ps ?? psRunner;
    this.pollMs = options.pollMs ?? 200;
    this.size = options.size ?? DEFAULT_SIZE;
    this.now = options.now ?? Date.now;
    this.appNamer = options.appNamer ?? null;
  }

  /** `hc:<socket>`: the prefix names the host in runs.herdr_session, so a run's host is known without a migration. */
  get endpoint(): string {
    return `hc:${this.transport.socketPath}`;
  }

  async ping(): Promise<void> {
    const problem = generationProblem(await this.transport.call("hello", { generation: 1 }, 3_000));
    if (problem) throw problem;
  }

  /** The core's version and generation, for doctor. */
  async hello(): Promise<{ version: string | null; generation: unknown }> {
    const result = await this.transport.call("hello", { generation: 1 }, 3_000);
    const problem = generationProblem(result);
    if (problem) throw problem;
    return { version: typeof result.version === "string" ? result.version : null, generation: result.generation };
  }

  /**
   * Pick the worker terminal's name, `flowryn-<label>-<base36 ms><nn>`, and keep
   * the launch's cwd, env and labels for startAgent. Nothing is called: hc
   * starts the program when it opens the terminal. The label is the task id;
   * it is also the worker's tab id in Herdr.app (`herdr.tab`), and `title`,
   * when given, names that tab once the terminal runs (app-names.ts).
   */
  async openWorkspace(cwd: string, label: string, env: Record<string, string> = {}, title?: string): Promise<{ workspaceId: string; rootPaneId: string }> {
    // hc names are at most 32 characters (seen live): `flowryn-` (8), the slug (at most 12), `-`, 8 of base36 time, 2 of counter.
    const slug =
      label
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .slice(0, HC_SLUG_MAX)
        .replace(/^-+|-+$/g, "") || "worker";
    // The counter keeps two launches in one millisecond apart; hc refuses a live duplicate (name_taken) anyway.
    const name = `flowryn-${slug}-${this.now().toString(36).slice(-8)}${(++this.opened % 1296).toString(36).padStart(2, "0")}`;
    this.pending.set(name, { cwd, env: { ...env }, labels: { ...WORKER_LABEL, "herdr.space": WORKER_SPACE, "herdr.tab": label }, title });
    return { workspaceId: name, rootPaneId: name };
  }

  /** Name the terminal's run: a label on the launch still to come, or `terminal.label` on one already running. */
  async tagPane(paneId: string, runId: string, _title: string): Promise<void> {
    const pending = this.pending.get(paneId);
    if (pending) {
      pending.labels[RUN_TOKEN] = runId;
      return;
    }
    await this.transport.call("terminal.label", { terminal: paneId, labels: { [RUN_TOKEN]: runId } });
  }

  /**
   * Start the harness in its terminal: `terminal.run` of `<shell> <kind>
   * <args>` with the launch's env (findings 1, 10: nothing else reaches it),
   * no parent and no notes, and no `keep` (finding 6).
   */
  async startAgent(paneId: string, launch: AgentLaunch): Promise<void> {
    await this.run(paneId, [launch.shell, PANE_SHELL_EXEC, launch.kind, ...launch.args]);
  }

  /**
   * `terminal.run` of `argv` in a terminal openWorkspace named; the terminal contract suite's probes use it too.
   * A launch with a title then has its Herdr.app tab named, without waiting: a name never holds up or fails a start.
   */
  async run(paneId: string, argv: string[]): Promise<void> {
    const pending = this.pending.get(paneId);
    if (!pending) throw new HcError("invalid_params", `no launch is open for ${paneId}: openWorkspace first`);
    this.pending.delete(paneId);
    await this.transport.call(
      "terminal.run",
      { argv, name: paneId, cwd: pending.cwd, env: pending.env, labels: pending.labels, no_parent: true, no_notify: true, keep: false, size: this.size },
      30_000,
    );
    const tab = pending.labels["herdr.tab"];
    if (this.appNamer && pending.title !== undefined && tab) {
      void this.appNamer.show({ space: WORKER_SPACE, tab, spaceName: WORKER_SPACE_NAME, tabName: workerDisplayName(tab, pending.title) });
    }
  }

  private async get(paneId: string): Promise<Record<string, unknown> | null> {
    try {
      return await this.transport.call("terminal.get", { terminal: paneId });
    } catch (error) {
      if (isNotFound(error)) return null;
      throw error;
    }
  }

  /** The terminal's foreground, or null when it finished or is gone: the harness with it. */
  async processes(paneId: string): Promise<PaneProcesses | null> {
    const terminal = await this.get(paneId);
    return terminal ? terminalProcesses(paneId, terminal) : null;
  }

  harnessProcess(paneId: string, matches: (p: PaneProcess) => boolean, waitMs = 0): Promise<HarnessProcess | null> {
    return foregroundHarness((pane) => this.processes(pane), paneId, matches, { waitMs, pollMs: this.pollMs, ps: this.ps });
  }

  /** The harness's own OSC 7501 report: rank-5 evidence, a hint only. */
  async agentStatus(paneId: string): Promise<string | null> {
    const terminal = await this.get(paneId);
    return terminal && terminal.state === "live" ? statusWord(terminal) : null;
  }

  /** The screen plus `lines` of history. hc returns soft-wrapped lines whole (checked live); it has no ANSI read, which only the leader's rewake asks for. */
  async readPane(paneId: string, lines: number, _opts: { ansi?: boolean } = {}): Promise<string | null> {
    try {
      const result = await this.transport.call("terminal.read", { terminal: paneId, lines });
      return typeof result.text === "string" ? result.text : null;
    } catch (error) {
      if (isNotFound(error)) return null;
      throw error;
    }
  }

  /** The stop key: Esc for a program that reports status, as Herdr sends (spike proof 1). */
  async sendInterrupt(paneId: string): Promise<void> {
    await this.transport.call("terminal.interrupt", { terminal: paneId, timeout: INTERRUPT_WATCH_S }, (INTERRUPT_WATCH_S + 5) * 1_000);
  }

  /**
   * Paste one line and submit it. hc waits for a person's draft to clear and
   * refuses a blocked program (no `force`), so a steer pointer is never typed
   * into a dialog. `ifIdle` makes the core check the status as it types
   * (`if: "idle"`), so a turn started since the caller's read wins.
   */
  async typeLine(paneId: string, line: string, opts: { ifIdle?: boolean } = {}): Promise<void> {
    // oxlint-disable-next-line no-control-regex -- one line of plain text, nothing the terminal would interpret
    if (/[\u0000-\u001f\u007f]/.test(line)) throw new HcError("invalid_params", "typeLine takes one line of plain text");
    await this.transport.call("terminal.send", { terminal: paneId, text: line, ...(opts.ifIdle ? { if: "idle" } : {}) }, SEND_TIMEOUT_MS);
  }

  /** End the terminal's program, then remove the terminal; one already gone is not an error. */
  async closeWorkspace(workspaceId: string, timeoutMs?: number): Promise<void> {
    this.pending.delete(workspaceId);
    const deadline = timeoutMs === undefined ? undefined : Date.now() + timeoutMs;
    const left = () => (deadline === undefined ? undefined : Math.max(1, deadline - Date.now()));
    try {
      const terminal = await this.transport.call("terminal.get", { terminal: workspaceId }, left());
      if (terminal.state !== "finished") await this.transport.call("terminal.kill", { terminal: workspaceId }, left());
      await this.transport.call("terminal.rm", { terminal: workspaceId }, left());
    } catch (error) {
      if (!isNotFound(error)) throw error;
    }
  }

  async snapshotPanes(): Promise<PaneInfo[]> {
    const result = await this.transport.call("terminal.list", { labels: { ...WORKER_LABEL } });
    const terminals = Array.isArray(result.terminals) ? (result.terminals as unknown[]).map(record) : [];
    return terminals.filter((t) => str(t.name) !== "").map(paneInfo);
  }

  /**
   * Follow Flowryn's worker terminals. Events name a terminal by address
   * (`t7`); Flowryn's pane id is its name, so the snapshot and each `created`
   * event fill the address-to-name map for this subscription alone.
   */
  subscribe(onPane: (paneId: string) => void, onClose: (error: TerminalError | null) => void): Promise<Subscription> {
    const names = new Map<string, string>();
    const remember = (terminal: Record<string, unknown>) => {
      const address = str(terminal.address);
      const name = str(terminal.name);
      if (address && name) names.set(address, name);
    };
    return this.transport.subscribe(
      { ...WORKER_LABEL },
      (snapshot) => snapshot.terminals.forEach(remember),
      (event: HcEvent) => {
        if (event.type === "created") remember({ address: event.terminal, name: event.data.name });
        const name = event.terminal ? names.get(event.terminal) : undefined;
        if (!name || !PANE_EVENTS.has(event.type)) return;
        onPane(name);
        if (event.type === "removed") names.delete(event.terminal!);
      },
      onClose,
    );
  }
}
