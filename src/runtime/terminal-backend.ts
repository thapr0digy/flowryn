import type { FlowrynConfig } from "../config/config.ts";
import { workersConfig, type TerminalBackend } from "../config/workers.ts";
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

export async function openTerminalRuntime(config: FlowrynConfig, log: (line: string) => void, lister?: HerdrLister): Promise<OpenedTerminalRuntime> {
  const backend = workersConfig(config).terminal;
  const found = await resolveHerdrSocket(config, lister);
  if (!found.socket) return { backend, runtime: null, reason: found.reason };
  return { backend, runtime: new HerdrRuntime(new HerdrClient(found.socket, { log })), reason: null };
}
