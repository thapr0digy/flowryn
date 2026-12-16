import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { runCommand, type CommandResult } from "../../policy/command.ts";
import { sanitizeLine } from "../../util/sanitize.ts";

/**
 * Names a worker's tab and space in Herdr.app (docs/notes/2026-12-14-hc-backend-s5.md, "Names in
 * Herdr.app"). herdr-core has no display name: the app reads `herdr.space`/`herdr.tab` as ids and
 * names an unnamed space after its first terminal's folder (a pool slot such as `workflows-3`), so
 * names are the app's own `space.rename`/`tab.rename` commands, run through its CLI.
 */

/** The name of the one space every worker's tab lives in (its id is `herdr.space=flowryn`). */
export const WORKER_SPACE_NAME = "Flowryn";

/** The longest name a worker's tab gets. */
export const MAX_TAB_NAME = 60;

const TICKET_KEY = /^[a-z]+-\d+(?=-|$)/;
// Bidi overrides and zero-width characters: sanitizeLine keeps them, and they could reorder or hide a row.
const FORMAT_CHARS = /\p{Cf}/gu;

/**
 * `<short id> · <title>`, at most MAX_TAB_NAME characters. The short id is the task id's ticket key
 * (`sec-241` of `sec-241-release-2m`), else the whole id; a title that repeats the key drops it.
 * The title is the leader's or user's text, so escapes, control and format characters go.
 */
export function workerDisplayName(taskId: string, title: string): string {
  const short = TICKET_KEY.exec(taskId)?.[0] ?? taskId;
  let clean = sanitizeLine(title.replace(FORMAT_CHARS, ""), Number.MAX_SAFE_INTEGER);
  if (clean.toLowerCase().startsWith(short.toLowerCase())) {
    const rest = clean.slice(short.length);
    if (rest === "" || /^[\s:·-]/.test(rest)) clean = rest.replace(/^[\s:·-]+/, "");
  }
  const name = clean === "" || clean === taskId ? short : `${short} · ${clean}`;
  return name.length <= MAX_TAB_NAME ? name : `${name.slice(0, MAX_TAB_NAME - 1).trimEnd()}…`;
}

export interface AppNameTarget {
  space: string;
  tab: string;
  spaceName: string;
  tabName: string;
}

export interface AppNamer {
  /** Name the tab, then its space. Never throws; a name that would not take is logged once. */
  show(target: AppNameTarget): Promise<void>;
}

/** When to try after a terminal starts: Herdr.app shows a new labelled terminal a moment later. */
export const NAME_DELAYS_MS = [1_000, 2_000, 7_000, 20_000];
const CALL_TIMEOUT_MS = 10_000;
const MAX_ERROR_CHARS = 200;

export interface HerdrAppNamerOptions {
  /** The `herdr-app` binary; null when it is not installed (no namer). */
  bin: string | null;
  log: (line: string) => void;
  /** Herdr.app's home: `$HERDR_APP_HOME`, else `~/.config/herdr-app`. Its socket says the app is running. */
  home?: string;
  run?: (argv: string[]) => Promise<CommandResult>;
  sleep?: (ms: number) => Promise<void>;
  /** The wait before each try (the first included). */
  delaysMs?: number[];
}

export function herdrAppHome(env: Record<string, string | undefined> = process.env): string {
  return env.HERDR_APP_HOME || join(homedir(), ".config", "herdr-app");
}

/** Why one `herdr-app do` failed; null when it worked (exit 0 and no `{error}`). */
function failure(result: CommandResult): string | null {
  const error = (() => {
    try {
      const value = JSON.parse(result.stdout) as unknown;
      return value !== null && typeof value === "object" && "error" in value ? String((value as { error: unknown }).error) : null;
    } catch {
      return null;
    }
  })();
  if (result.code === 0 && error === null) return null;
  return sanitizeLine(error ?? (result.stderr || result.stdout || `exit ${result.code}`), MAX_ERROR_CHARS);
}

/**
 * The namer the daemon's worker host uses: `herdr-app do tab.rename`, then `space.rename`, each one
 * JSON object in argv (no shell), tried on NAME_DELAYS_MS until the tab exists. Nothing runs while
 * Herdr.app's socket is absent: the app is closed, and `herdr-app` alone would open its window.
 */
export function herdrAppNamer(options: HerdrAppNamerOptions): AppNamer | null {
  const bin = options.bin;
  if (!bin) return null;
  const socket = join(options.home ?? herdrAppHome(), "herdr-app.sock");
  const run = options.run ?? ((argv: string[]) => runCommand(argv, { timeoutMs: CALL_TIMEOUT_MS }));
  const sleep = options.sleep ?? ((ms: number) => Bun.sleep(ms));
  const delays = options.delaysMs ?? NAME_DELAYS_MS;
  const rename = (command: string, id: string, name: string) => run([bin, "do", command, JSON.stringify({ id, name })]).then(failure);
  return {
    async show(target) {
      let last: string | null = null;
      for (const delay of delays) {
        await sleep(delay);
        if (!existsSync(socket)) return;
        try {
          last = await rename("tab.rename", target.tab, target.tabName);
          if (last !== null) continue;
          last = await rename("space.rename", target.space, target.spaceName);
          if (last === null) return;
          // The tab took its name, so the space exists: its failure will not change on a retry.
          options.log(`herdr.app: named tab ${target.tab}, not space ${target.space}: ${last}`);
          return;
        } catch (error) {
          last = sanitizeLine((error as Error).message, MAX_ERROR_CHARS);
        }
      }
      options.log(`herdr.app: could not name tab ${target.tab}: ${last ?? "no try ran"}`);
    },
  };
}
