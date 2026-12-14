import type { FlowrynConfig } from "../config/config.ts";
import { workersConfig, type TerminalBackend } from "../config/workers.ts";
import { HcClient } from "./hc/client.ts";
import { HcRuntime } from "./hc/runtime.ts";
import { resolveHcSocket } from "./hc/socket.ts";
import { HerdrClient } from "./herdr/client.ts";
import { HerdrRuntime } from "./herdr/runtime.ts";
import { resolveHerdrSocket, type HerdrLister } from "./herdr/socket.ts";
import type { TerminalRuntime } from "./terminal.ts";

/**
 * The one place a terminal host is chosen and built, from `[workers] terminal`.
 * Kept apart from src/runtime/terminal.ts because it imports the hosts, and
 * the hosts import that file.
 */
export interface OpenedTerminalRuntime {
  backend: TerminalBackend;
  /** Null when the host cannot be reached yet; `reason` says why. */
  runtime: TerminalRuntime | null;
  reason: string | null;
}

/** The host worker terminals run in. */
export async function openTerminalRuntime(config: FlowrynConfig, log: (line: string) => void, lister?: HerdrLister): Promise<OpenedTerminalRuntime> {
  const backend = workersConfig(config).terminal;
  if (backend === "hc") {
    const found = resolveHcSocket(config);
    if (!found.socket) return { backend, runtime: null, reason: found.reason };
    return { backend, runtime: new HcRuntime(new HcClient(found.socket, { log })), reason: null };
  }
  return openHerdrRuntime(config, log, lister);
}

/**
 * Herdr, whatever `[workers] terminal` says: the leader runs in a Herdr pane
 * and Herdr shows its notifications until the leader moves (plan p365 phase
 * 5), so the leader's rewake and the notifier use this one. With workers on
 * Herdr the daemon uses one object for both.
 */
export async function openHerdrRuntime(config: FlowrynConfig, log: (line: string) => void, lister?: HerdrLister): Promise<OpenedTerminalRuntime> {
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

/** Why a run recorded on `endpoint` cannot be read through `runtime`: it lives on another host. Null when it can (or the record names none). */
export function otherHost(endpoint: string | null, runtime: TerminalRuntime): string | null {
  const recorded = endpointBackend(endpoint);
  const current = endpointBackend(runtime.endpoint);
  return recorded && current && recorded !== current ? `the run is on ${recorded}, and workers now run on ${current}` : null;
}

/** The runtime that reaches a run recorded on `endpoint`: the current one, or, for a run left on the other host by a `[workers] terminal` flip, one built at its endpoint. */
export function runtimeForRun<R extends TerminalRuntime | null>(endpoint: string | null, runtime: R): TerminalRuntime | R {
  return endpoint && runtime && otherHost(endpoint, runtime) ? runtimeAt(endpoint) : runtime;
}
