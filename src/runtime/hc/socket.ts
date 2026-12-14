import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { FlowrynConfig } from "../../config/config.ts";
import { hcConfig } from "../../config/workers.ts";
import type { SocketResolution } from "../herdr/socket.ts";

/** The default session's name: the core Herdr.app starts and shows. */
const DEFAULT_SESSION = "default";

/**
 * The default core's socket, where hc itself puts it: under
 * `$XDG_RUNTIME_DIR/herdr-core/` when that is set, else in the session's
 * state folder (`$XDG_STATE_HOME`, default `~/.local/state`). Seen live: a
 * scratch core with XDG_RUNTIME_DIR set listens at `<runtime>/herdr-core/<session>.sock`;
 * the user's default core, started by Herdr.app with neither set, at
 * `~/.local/state/herdr-core/default/default.sock`.
 */
export function defaultHcSocket(env: Record<string, string | undefined> = process.env): string {
  if (env.XDG_RUNTIME_DIR) return join(env.XDG_RUNTIME_DIR, "herdr-core", `${DEFAULT_SESSION}.sock`);
  const state = env.XDG_STATE_HOME || join(homedir(), ".local", "state");
  return join(state, "herdr-core", DEFAULT_SESSION, `${DEFAULT_SESSION}.sock`);
}

/**
 * Which hc socket flowrynd drives: `[hc] socket`, else the default core's.
 * Nothing is run: any `hc` command starts a stopped core (spike finding 2),
 * so a missing socket means the core is not running, and Flowryn waits for
 * Herdr.app (or the user) to start it.
 */
export function resolveHcSocket(config: FlowrynConfig, env: Record<string, string | undefined> = process.env): SocketResolution {
  const socket = hcSocketPath(config, env);
  if (!existsSync(socket)) return { socket: null, reason: `no herdr-core socket at ${socket} (start Herdr.app; flowryn never starts a core)` };
  return { socket, reason: null };
}

/** The hc socket path flowrynd uses, whether or not a core listens there: `[hc] socket`, else the default core's. */
export function hcSocketPath(config: FlowrynConfig, env: Record<string, string | undefined> = process.env): string {
  return hcConfig(config).socket ?? defaultHcSocket(env);
}

/** Do two socket paths name one socket? Compared by real path, so a symlinked state folder still matches. */
export function sameSocket(a: string, b: string): boolean {
  return realOrResolved(a) === realOrResolved(b);
}

/** A path's real path, or its absolute form when it does not exist (a core not started yet). */
function realOrResolved(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}
