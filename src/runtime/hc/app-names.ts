import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { runCommand, type CommandResult } from "../../policy/command.ts";
import { sanitizeLine } from "../../util/sanitize.ts";

/**
 * Names a worker's space in Herdr.app (docs/notes/2026-12-14-hc-backend-s5.md, "Names in
 * Herdr.app"). Each task has its own space, whose id is the task id (`herdr.space`). herdr-core has
 * no display name: the app names an unnamed space after its first terminal's folder (a pool slot
 * such as `workflows-3`), so the name is the app's own `space.rename` command, run through its CLI.
 * The tab stays unnamed: the Agents list shows `<space> · <tab>`, and an unnamed tab shows the
 * agent's own title or nothing, never the space's name twice.
 */

/** The longest name a worker's space gets. */
export const MAX_SPACE_NAME = 60;

const TICKET_KEY = /^[a-z]+-\d+(?=-|$)/;
// Bidi overrides and zero-width characters: sanitizeLine keeps them, and they could reorder or hide a row.
const FORMAT_CHARS = /\p{Cf}/gu;

/**
 * `<short id> · <title>`, at most MAX_SPACE_NAME characters. The short id is the task id's ticket key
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
  return name.length <= MAX_SPACE_NAME ? name : `${name.slice(0, MAX_SPACE_NAME - 1).trimEnd()}…`;
}

export interface AppNameTarget {
  /** The space's id: the task id, never a title. */
  space: string;
  name: string;
}

export interface AppNamer {
  /** Name the space. Never throws; a name that would not take is logged once. */
  show(target: AppNameTarget): Promise<void>;
}

/** When to try after a terminal starts: Herdr.app shows a new labelled terminal, and its space, a moment later. */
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
 * The namer the daemon's worker host uses: `herdr-app do space.rename`, one JSON object in argv
 * (no shell), tried on NAME_DELAYS_MS until the space exists. Nothing runs while Herdr.app's socket
 * is absent: the app is closed, and `herdr-app` alone would open its window.
 */
export function herdrAppNamer(options: HerdrAppNamerOptions): AppNamer | null {
  const bin = options.bin;
  if (!bin) return null;
  const socket = join(options.home ?? herdrAppHome(), "herdr-app.sock");
  const run = options.run ?? ((argv: string[]) => runCommand(argv, { timeoutMs: CALL_TIMEOUT_MS }));
  const sleep = options.sleep ?? ((ms: number) => Bun.sleep(ms));
  const delays = options.delaysMs ?? NAME_DELAYS_MS;
  return {
    async show(target) {
      let last: string | null = null;
      for (const delay of delays) {
        await sleep(delay);
        if (!existsSync(socket)) return;
        try {
          last = failure(await run([bin, "do", "space.rename", JSON.stringify({ id: target.space, name: target.name })]));
          if (last === null) return;
        } catch (error) {
          last = sanitizeLine((error as Error).message, MAX_ERROR_CHARS);
        }
      }
      options.log(`herdr.app: could not name space ${target.space}: ${last ?? "no try ran"}`);
    },
  };
}
