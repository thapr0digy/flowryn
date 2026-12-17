/**
 * Loaded before every test file (bunfig.toml `[test] preload`): the suite
 * never posts a real notification and never opens a browser tab. It sets
 * FLOWRYN_NOTIFY=off for this process and anything it spawns; in this
 * process, any spawn of osascript or /usr/bin/open throws and is counted; every daemon the harness starts keeps
 * FLOWRYN_NOTIFY=off (it refuses to start one without it) and a recording
 * macOS channel (test/helpers/harness.ts). test/unit/notify-guard.test.ts
 * checks all three.
 *
 * It also pins TZ=UTC, explicitly rather than relying on bun test's own
 * internal UTC default, so a helper that spawns with `process.env` directly
 * (several tests build git envs this way) still agrees with the daemons and
 * CLIs spawned through the harness's own env (test/helpers/harness.ts). See
 * test/unit/tz.test.ts. And it points HERDR_APP_HOME at a folder that does
 * not exist, so no test names a tab in this machine's Herdr.app.
 */
import { afterAll } from "bun:test";
import { realpathSync } from "node:fs";

process.env.FLOWRYN_NOTIFY = "off";
process.env.TZ = "UTC";
// Nor this machine's Herdr.app: its space namer (src/runtime/hc/app-names.ts) runs only while the app's
// socket exists, and this home has none, in this process and every daemon the harness starts.
process.env.HERDR_APP_HOME = "/nonexistent/flowryn-test-herdr-app";

export const OSASCRIPT = "/usr/bin/osascript";
/** Review pages open through it (src/lavish/opener.ts); refused like osascript. */
export const OPEN = "/usr/bin/open";
/** Whether you are at the Mac is read through it (src/attention/at-mac.ts); tests use a fake. */
export const IOREG = "/usr/sbin/ioreg";

/**
 * The real treehouse, as PATH finds it before any test changes PATH: only a test home's stand-in
 * (test/helpers/fake-treehouse.ts) runs, so a pool call never reaches this machine's worktrees.
 */
const REAL_TREEHOUSE = ((): string | null => {
  const found = Bun.which("treehouse");
  if (!found) return null;
  try {
    return realpathSync(found);
  } catch {
    return found;
  }
})();

function isRealTreehouse(command: string): boolean {
  if (command === "treehouse") return true;
  if (!REAL_TREEHOUSE || !command.endsWith("/treehouse")) return false;
  try {
    return realpathSync(command) === REAL_TREEHOUSE;
  } catch {
    return false;
  }
}

const guard = globalThis as { __flowrynOsascriptSpawns?: string[] };
guard.__flowrynOsascriptSpawns ??= [];

function commandOf(args: unknown[]): string | null {
  const first = args[0];
  if (Array.isArray(first)) return typeof first[0] === "string" ? first[0] : null;
  if (first && typeof first === "object" && Array.isArray((first as { cmd?: unknown }).cmd)) return String((first as { cmd: unknown[] }).cmd[0]);
  return null;
}

function refuse(args: unknown[]): void {
  const command = commandOf(args);
  if (command === OSASCRIPT || command?.endsWith("/osascript") || command === "osascript") {
    guard.__flowrynOsascriptSpawns!.push(JSON.stringify(args[0]));
    throw new Error("the test suite never runs osascript: a real macOS notification would reach your Mac");
  }
  if (command && isRealTreehouse(command)) {
    guard.__flowrynOsascriptSpawns!.push(JSON.stringify(args[0]));
    throw new Error("the test suite never runs the real treehouse: a pool call would reach this machine's worktrees");
  }
  if (command === OPEN || command === "open") {
    guard.__flowrynOsascriptSpawns!.push(JSON.stringify(args[0]));
    throw new Error("the test suite never runs open: a real browser tab would open on your Mac");
  }
  if (command === IOREG || command === "ioreg") {
    guard.__flowrynOsascriptSpawns!.push(JSON.stringify(args[0]));
    throw new Error("the test suite never runs ioreg: whether you are at the Mac comes from a fake (src/attention/at-mac.ts)");
  }
}

const spawn = Bun.spawn;
const spawnSync = Bun.spawnSync;
(Bun as unknown as { spawn: unknown }).spawn = (...args: unknown[]) => {
  refuse(args);
  return (spawn as (...a: unknown[]) => unknown)(...args);
};
(Bun as unknown as { spawnSync: unknown }).spawnSync = (...args: unknown[]) => {
  refuse(args);
  return (spawnSync as (...a: unknown[]) => unknown)(...args);
};

/** The osascript and open spawns refused in this process so far (the guard test asserts there are none). */
export function refusedOsascriptSpawns(): readonly string[] {
  return guard.__flowrynOsascriptSpawns!;
}

// A notifier swallows a failing channel, so a refused spawn would not fail its own test: the run fails here instead.
afterAll(() => {
  const spawns = guard.__flowrynOsascriptSpawns!;
  if (spawns.length > 0) throw new Error(`osascript, open, ioreg or treehouse spawn(s) refused in this test process so far: ${spawns.length} (${spawns.join("; ")})`);
});
