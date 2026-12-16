import { resolveTool, type FlowrynConfig } from "../config/config.ts";
import { herdrAppNamer } from "./hc/app-names.ts";
import type { Db } from "../db/db.ts";
import { TERMINAL_STATES } from "../lifecycle/runs.ts";
import { configuredTerminals, terminalFor, workersConfig, type TerminalBackend } from "../config/workers.ts";
import { HcClient } from "./hc/client.ts";
import { HcRuntime } from "./hc/runtime.ts";
import { hcSocketPath } from "./hc/socket.ts";
import { HerdrClient } from "./herdr/client.ts";
import { HerdrRuntime } from "./herdr/runtime.ts";
import { resolveHerdrSocket, type HerdrLister } from "./herdr/socket.ts";
import type { TerminalRuntime } from "./terminal.ts";

/**
 * The one place a terminal host is chosen and built. Kept apart from
 * src/runtime/terminal.ts because it imports the hosts, and the hosts import
 * that file. While workers move to herdr-core (plan p365) both hosts can be in
 * use at once: a project's new terminals open on its `[projects.<id>] terminal`
 * (else `[workers] terminal`), and a run is always read on the host it started
 * on (docs/notes/2026-12-14-opt-in-live-db.md).
 */
export interface OpenedTerminalRuntime {
  backend: TerminalBackend;
  /** Null when the host cannot be reached yet; `reason` says why. */
  runtime: TerminalRuntime | null;
  reason: string | null;
}

/**
 * Which host to reach: a run's (its recorded endpoint, runs.herdr_session, else its task's project's), or the
 * one a project's next terminal opens on. Every worker-side `runtime(at)` dependency takes one.
 */
export type HostKey = { herdr_session: string | null; task_id: string } | { project_id: string };

/** A project's next terminal: a fresh launch, a stage's new worker, a relaunch or a resume. */
export function newTerminal(projectId: string): HostKey {
  return { project_id: projectId };
}

/** Open one host from the config. Never starts an hc core: it only looks for the socket (spike finding 2). */
export async function openHost(config: FlowrynConfig, backend: TerminalBackend, log: (line: string) => void, lister?: HerdrLister): Promise<OpenedTerminalRuntime> {
  return backend === "hc" ? openHcRuntime(config, log) : openHerdrRuntime(config, log, lister);
}

/**
 * herdr-core's socket path is known without asking anything (`[hc] socket`, else the default core's), so its
 * host always exists: a core that is not running fails each call with `unreachable`, an outage like any other.
 * So a null host is always Herdr's (no socket found), and hostOf can name it.
 */
function openHcRuntime(config: FlowrynConfig, log: (line: string) => void, leaders?: () => ReadonlySet<string>): OpenedTerminalRuntime {
  const appNamer = herdrAppNamer({ bin: resolveTool(config, "herdr_app"), log });
  return { backend: "hc", runtime: new HcRuntime(new HcClient(hcSocketPath(config), { log, leaders }), { appNamer }), reason: null };
}

/** The backend a looked-up host belongs to: from its endpoint; a missing host is Herdr's (hc's always exists). */
export function hostOf(runtime: TerminalRuntime | null): TerminalBackend {
  return endpointBackend(runtime?.endpoint ?? null) ?? "herdr";
}

async function openHerdrRuntime(config: FlowrynConfig, log: (line: string) => void, lister?: HerdrLister): Promise<OpenedTerminalRuntime> {
  const found = await resolveHerdrSocket(config, lister);
  if (!found.socket) return { backend: "herdr", runtime: null, reason: found.reason };
  return { backend: "herdr", runtime: new HerdrRuntime(new HerdrClient(found.socket, { log })), reason: null };
}

/** The host a run's recorded endpoint (runs.herdr_session) names: hc endpoints carry an `hc:` prefix, Herdr's are a bare socket path. */
export function endpointBackend(endpoint: string | null): TerminalBackend | null {
  if (!endpoint) return null;
  return endpoint.startsWith("hc:") ? "hc" : "herdr";
}

/** The runtime for a recorded endpoint (a contract run's manifest, its evidence): `hc:<socket>` is herdr-core, anything else a Herdr socket. */
export function runtimeAt(endpoint: string): TerminalRuntime {
  return endpointBackend(endpoint) === "hc" ? new HcRuntime(new HcClient(endpoint.slice("hc:".length))) : new HerdrRuntime(new HerdrClient(endpoint));
}

export interface TerminalHostsDeps {
  /** Read only: a run's project (task_policy), and the hosts of runs not yet ended. */
  db: Db;
  config(): FlowrynConfig;
  log(line: string): void;
  /** How long a missing host waits before it is looked for again on a synchronous read. */
  retryMs: number;
  now(): number;
  lister?: HerdrLister;
  /** The hc addresses of open leader sessions on this core: the only terminals of the user's the hc host may read and type into (LEADER_METHODS). */
  leaders?: () => ReadonlySet<string>;
}

/**
 * The daemon's terminal hosts, one per backend, opened on first use and kept
 * (a changed `[herdr]` or `[hc] socket` takes a daemon restart, as before).
 * A missing host is looked for again: at once by `resolve` (the event watcher,
 * with its own backoff), and in the background at most every `retryMs` by the
 * synchronous reads, so a read never blocks on a lookup.
 */
export class TerminalHosts {
  private readonly deps: TerminalHostsDeps;
  private readonly open = new Map<TerminalBackend, TerminalRuntime>();
  private readonly lookedUp = new Map<TerminalBackend, number>();
  private readonly lookups = new Map<TerminalBackend, Promise<TerminalRuntime | null>>();

  constructor(deps: TerminalHostsDeps) {
    this.deps = deps;
  }

  /** The host for a backend, or null while it cannot be reached (a background lookup starts when one is due). */
  host(backend: TerminalBackend): TerminalRuntime | null {
    const found = this.open.get(backend);
    if (found) return found;
    if (backend === "hc") return this.keep(openHcRuntime(this.deps.config(), this.deps.log, this.deps.leaders).runtime!);
    if (this.deps.now() - (this.lookedUp.get(backend) ?? -Infinity) >= this.deps.retryMs) void this.resolve(backend);
    return null;
  }

  private keep(runtime: TerminalRuntime): TerminalRuntime {
    this.open.set(hostOf(runtime), runtime);
    this.deps.log(`${hostOf(runtime)}: ${runtime.endpoint}`);
    return runtime;
  }

  /** Look for a backend's host now; the open host when there is one. One lookup at a time per backend. */
  resolve(backend: TerminalBackend): Promise<TerminalRuntime | null> {
    const found = this.open.get(backend);
    if (found) return Promise.resolve(found);
    // hc needs no lookup (openHcRuntime), and is built in one place, with the leader allowance.
    if (backend === "hc") return Promise.resolve(this.host("hc"));
    const running = this.lookups.get(backend);
    if (running) return running;
    this.lookedUp.set(backend, this.deps.now());
    const lookup = openHost(this.deps.config(), backend, this.deps.log, this.deps.lister)
      .then((opened) => {
        if (opened.runtime && !this.open.has(backend)) this.keep(opened.runtime);
        return this.open.get(backend) ?? null;
      })
      .catch((error: unknown) => {
        this.deps.log(`${backend}: ${(error as Error).message}`);
        return null;
      })
      .finally(() => this.lookups.delete(backend));
    this.lookups.set(backend, lookup);
    return lookup;
  }

  /**
   * The host for a key. A project's next terminal opens on its `[projects.<id>] terminal`, else `[workers]
   * terminal`. A run lives on the host its recorded endpoint names, else (nothing launched yet) its project's.
   * An hc run recorded on another socket than the open one (a lab core, `[hc] socket` changed since) is reached
   * at its own socket. A Herdr run goes to the open Herdr, as before phase 3, since Herdr's socket path may move.
   */
  lookup(at: HostKey): TerminalRuntime | null {
    const workers = workersConfig(this.deps.config());
    if ("project_id" in at) return this.host(terminalFor(workers, at.project_id));
    const recorded = endpointBackend(at.herdr_session);
    if (!recorded) {
      const policy = this.deps.db.query("SELECT project_id FROM task_policy WHERE task_id = ?1").get(at.task_id) as { project_id: string } | null;
      return this.host(policy ? terminalFor(workers, policy.project_id) : workers.terminal);
    }
    const host = this.host(recorded);
    if (recorded === "hc" && host && at.herdr_session !== host.endpoint) return runtimeAt(at.herdr_session!);
    return host;
  }

  /** Every backend in use: the ones the config names and the ones runs not yet ended are on (a flip leaves them there). */
  inUse(): TerminalBackend[] {
    const used = configuredTerminals(workersConfig(this.deps.config()));
    const live = this.deps.db.query(`SELECT DISTINCT herdr_session AS endpoint FROM runs WHERE herdr_session IS NOT NULL AND state NOT IN (${TERMINAL_STATES.map((s) => `'${s}'`).join(",")})`).all() as { endpoint: string }[];
    for (const { endpoint } of live) used.add(endpointBackend(endpoint)!);
    return [...used].toSorted();
  }

  /** The reachable hosts among those in use, for the orphan scan. */
  openInUse(): TerminalRuntime[] {
    return this.inUse().flatMap((backend) => this.host(backend) ?? []);
  }
}
