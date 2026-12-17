import { PsUnavailable, readIdentity, type ProcIdentity, type PsRunner } from "./proc.ts";

/**
 * The terminal contract (docs/notes/2026-12-14-terminalruntime-seam-sb.md):
 * what a terminal host does for Flowryn's workers. The hosts are Herdr
 * (src/runtime/herdr) and herdr-core (src/runtime/hc,
 * docs/notes/2026-12-14-hc-backend-s5.md); `[workers] terminal` picks one,
 * and src/runtime/terminal-backend.ts builds it. Callers depend on this file,
 * never on a host's own module.
 *
 * "Pane" and "workspace" are Flowryn's words for a worker's terminal and the
 * group it is closed with (runs.pane_id, runs.workspace_id, the run.pane
 * event); a host without groups answers with the terminal itself.
 */

/** The metadata token that names a pane's run. A correlator only: a run is never adopted by label (section 6). */
export const RUN_TOKEN = "flowryn_run";

/**
 * A leader's terminal as leader_sessions.pane_id holds it: a Herdr pane id as
 * Herdr gives it (`w1:p2`), or `hc:<address>` for a herdr-core terminal
 * (docs/notes/2026-12-14-leader-on-hc-sn.md). The prefix names the host, as
 * runs.herdr_session's `hc:<socket>` does, so no column says it.
 */
export interface LeaderTerminal {
  host: "herdr" | "hc";
  /** What the host calls it: the Herdr pane id, or hc's terminal address. */
  address: string;
}

const LEADER_HC_PREFIX = "hc:";

export function leaderTerminal(paneId: string): LeaderTerminal {
  return paneId.startsWith(LEADER_HC_PREFIX) ? { host: "hc", address: paneId.slice(LEADER_HC_PREFIX.length) } : { host: "herdr", address: paneId };
}

export function hcLeaderPane(address: string): string {
  return `${LEADER_HC_PREFIX}${address}`;
}

export class TerminalError extends Error {
  /** The host's own error code, or `unreachable`, `timeout`, `protocol` for transport failures. */
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "TerminalError";
    this.code = code;
  }
}

export interface Subscription {
  close(): void;
  /** How many lines after the acknowledgement were neither an event nor an error, and were dropped. */
  ignored?(): number;
}

export interface PaneProcess {
  pid: number;
  name: string;
  argv0: string;
  argv: string[];
  cwd: string;
}

export interface PaneProcesses {
  paneId: string;
  /** The pane's shell; null when the host runs the program itself, with no shell (herdr-core). */
  shellPid: number | null;
  /** Null while the pane has no foreground job the host can name (the shell-to-job handoff, M0 h02): not started yet, never gone. */
  foregroundGroup: number | null;
  processes: PaneProcess[];
}

export interface PaneInfo {
  paneId: string;
  workspaceId: string;
  cwd: string;
  foregroundCwd: string;
  agent: string | null;
  agentStatus: string | null;
  revision: number | null;
  tokens: Record<string, string>;
}

export interface HarnessProcess {
  identity: ProcIdentity;
  process: PaneProcess;
}

export interface AgentLaunch {
  kind: "claude" | "pi";
  name: string;
  args: string[];
  /**
   * The worker pane shell (src/lifecycle/pane-shell.ts). Herdr's pane already
   * runs it, and Herdr types the launch into it; a host with no shell runs
   * `<shell> <kind> <args>`, so the same script applies FLOWRYN_UNSET and
   * restores SHELL before it execs the harness.
   */
  shell: string;
}

/**
 * The harness running in a pane: the leader of the foreground process group
 * when that is not the shell and `matches` accepts it, with its start time
 * from ps (no host reports one). Polls up to `waitMs`, through reads with no
 * foreground group yet, and through a ps that cannot answer: one still
 * failing at the deadline is thrown, never read as no process.
 */
export async function foregroundHarness(
  processes: (paneId: string) => Promise<PaneProcesses | null>,
  paneId: string,
  matches: (p: PaneProcess) => boolean,
  options: { waitMs: number; pollMs: number; ps: PsRunner },
): Promise<HarnessProcess | null> {
  const deadline = Date.now() + options.waitMs;
  for (;;) {
    const info = await processes(paneId);
    if (!info) return null;
    let psFailure: PsUnavailable | null = null;
    if (info.foregroundGroup !== null && info.foregroundGroup !== 0 && info.foregroundGroup !== info.shellPid) {
      const leader = info.processes.find((p) => p.pid === info.foregroundGroup);
      if (leader && matches(leader)) {
        try {
          const identity = await readIdentity(leader.pid, options.ps);
          if (identity) return { identity, process: leader };
        } catch (error) {
          if (!(error instanceof PsUnavailable)) throw error;
          psFailure = error;
        }
      }
    }
    if (Date.now() >= deadline) {
      if (psFailure) throw psFailure;
      return null;
    }
    await Bun.sleep(options.pollMs);
  }
}

export interface TerminalRuntime {
  /** Where the host is reached (Herdr: its API socket path), recorded on the run; null when unknown. */
  readonly endpoint: string | null;
  ping(): Promise<void>;
  /** A new workspace rooted at `cwd` whose root pane gets `env`; `title` is the task's, for a host that shows one (Herdr.app's space). */
  openWorkspace(cwd: string, label: string, env?: Record<string, string>, title?: string): Promise<{ workspaceId: string; rootPaneId: string }>;
  /** Name the pane's run, so the reconciler can find candidates. */
  tagPane(paneId: string, runId: string, title: string): Promise<void>;
  startAgent(paneId: string, launch: AgentLaunch): Promise<void>;
  /** The pane's foreground processes, or null when the pane no longer exists. */
  processes(paneId: string): Promise<PaneProcesses | null>;
  /** The harness process running in a pane, polled up to `waitMs`; null when none appeared. */
  harnessProcess(paneId: string, matches: (p: PaneProcess) => boolean, waitMs?: number): Promise<HarnessProcess | null>;
  /** The host's own agent status for a pane: rank-5 evidence, a hint only. */
  agentStatus(paneId: string): Promise<string | null>;
  /** The pane's recent text, unwrapped; null when the pane is gone. `ansi` keeps escape codes. */
  readPane(paneId: string, lines: number, opts?: { ansi?: boolean }): Promise<string | null>;
  /** The interrupt key (design section 5). */
  sendInterrupt(paneId: string): Promise<void>;
  /**
   * Type one line of plain text into the pane and submit it. `ifIdle`: a host
   * that can (herdr-core) types only while the pane still reads idle, and
   * fails `status_mismatch` otherwise; Herdr ignores it.
   */
  typeLine(paneId: string, line: string, opts?: { ifIdle?: boolean }): Promise<void>;
  /** Close a workspace; one already gone is not an error. */
  closeWorkspace(workspaceId: string, timeoutMs?: number): Promise<void>;
  snapshotPanes(): Promise<PaneInfo[]>;
  /** Follow pane changes: `onPane` names a pane to re-read; `onClose` ends the subscription. */
  subscribe(onPane: (paneId: string) => void, onClose: (error: TerminalError | null) => void): Promise<Subscription>;
  /** A host notification (design section 9); absent when the host has none. */
  notify?(title: string, body: string): Promise<void>;
}
