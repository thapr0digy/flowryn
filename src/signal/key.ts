import { createHash } from "node:crypto";
import { chmodSync, closeSync, fstatSync, lstatSync, mkdirSync, openSync, readSync, rmSync, constants } from "node:fs";
import { join } from "node:path";
import { FlowrynError } from "../api/errors.ts";
import { stateFiles } from "../config/paths.ts";
import { writeFileAtomic } from "../util/fsx.ts";

/**
 * The Signal service-account key (docs/notes/2026-12-29-signal-s-fixable-yy.md, Security): one file,
 * `<state_dir>/secrets/signal-key`, mode 0600, owned by you, read only by the daemon. Never in
 * config.toml, the database, events, items, logs or argv. A file that is not exactly that (another
 * mode or owner, a symlink, another shape) is refused, and no refusal ever carries the key's text.
 */

/** A Signal service-account key: `sigsvc_` and 52 base32 letters, with at most one trailing newline. */
export const KEY_SHAPE = /^sigsvc_[a-z2-7]{52}\n?$/;
/** Signal issues a service-account key for this long (assumed; Signal does not tell its clients). */
export const KEY_LIFETIME_DAYS = 90;
/** A key this old opens one item asking for the next one. */
export const KEY_WARN_DAYS = 80;
/** A key file is a line; anything much longer is not one, and is never read whole. */
const MAX_KEY_FILE_BYTES = 128;
const DAY_MS = 86_400_000;

export interface KeyFacts {
  /** The key's last four letters, for `flowryn signal key show`. */
  last4: string;
  /** When the file was written (its mtime). */
  setAt: number;
  /** The first 8 hex of the key's SHA-256: tells a replaced key from the one Signal refused, without keeping the key. */
  fingerprint: string;
}

export type KeyRead = { key: string; facts: KeyFacts } | { refused: string; fix: string };

export function signalKeyPath(stateDir: string): string {
  return join(stateFiles(stateDir).secrets, "signal-key");
}

export function fingerprintOf(key: string): string {
  return createHash("sha256").update(key).digest("hex").slice(0, 8);
}

function factsOf(key: string, setAt: number): KeyFacts {
  return { last4: key.slice(-4), setAt, fingerprint: fingerprintOf(key) };
}

/** How the user sets the key: every refusal and item that needs a new key names it. */
export const SET_FIX = "flowryn signal key set (in your own terminal)";

/**
 * The key and its facts, or why the file is refused and what fixes it. Never throws; a refusal never
 * holds the file's text. `ownerUid`: who must own the file (this process's user; a test names another).
 */
export function readKey(stateDir: string, ownerUid: number | null = typeof process.getuid === "function" ? process.getuid() : null): KeyRead {
  const path = signalKeyPath(stateDir);
  let fd: number;
  try {
    if (lstatSync(path).isSymbolicLink()) return { refused: "the key file is a symlink", fix: SET_FIX };
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { refused: "no key is set", fix: SET_FIX };
    return { refused: `the key file cannot be read (${code ?? "error"})`, fix: SET_FIX };
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) return { refused: "the key file is not a regular file", fix: SET_FIX };
    if (ownerUid !== null && stat.uid !== ownerUid) return { refused: "the key file is owned by another user", fix: SET_FIX };
    if ((stat.mode & 0o777) !== 0o600) return { refused: `the key file's mode is ${(stat.mode & 0o777).toString(8).padStart(4, "0")}, not 0600`, fix: `chmod 600 ${path}` };
    if (stat.size > MAX_KEY_FILE_BYTES) return { refused: "the key file does not hold a Signal service-account key", fix: SET_FIX };
    const buffer = Buffer.alloc(MAX_KEY_FILE_BYTES + 1);
    const length = readSync(fd, buffer, 0, buffer.length, 0);
    const text = buffer.subarray(0, length).toString("utf8");
    if (!KEY_SHAPE.test(text)) return { refused: "the key file does not hold a Signal service-account key", fix: SET_FIX };
    const key = text.trimEnd();
    return { key, facts: factsOf(key, stat.mtimeMs) };
  } catch (error) {
    return { refused: `the key file cannot be read (${(error as NodeJS.ErrnoException).code ?? "error"})`, fix: SET_FIX };
  } finally {
    closeSync(fd);
  }
}

/** Write the key, replacing any: the folder 0700, the file 0600, atomically. Throws on a value that is not a key (the error never holds it). */
export function writeKey(stateDir: string, key: string): KeyFacts {
  const value = key.trim();
  if (!KEY_SHAPE.test(value)) throw new FlowrynError("bad_args", "that is not a Signal service-account key (sigsvc_ and 52 letters a-z and 2-7); nothing was saved");
  const dir = stateFiles(stateDir).secrets;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  writeFileAtomic(signalKeyPath(stateDir), `${value}\n`, 0o600);
  return factsOf(value, Date.now());
}

/** Remove the key file; false when there was none. */
export function clearKey(stateDir: string): boolean {
  const path = signalKeyPath(stateDir);
  try {
    lstatSync(path);
  } catch {
    return false;
  }
  rmSync(path, { force: true });
  return true;
}

/** Whole days a key set at `setAt` has been held, at `now`. */
export function keyAgeDays(setAt: number, now: number): number {
  return Math.floor((now - setAt) / DAY_MS);
}

/** Days left to the assumed end of the key's life (negative once past it). */
export function keyDaysLeft(setAt: number, now: number): number {
  return KEY_LIFETIME_DAYS - keyAgeDays(setAt, now);
}
