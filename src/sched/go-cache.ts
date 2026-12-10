import { lstat, readdir, realpath, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, sep } from "node:path";
import { findOpenItem, setItemLine } from "../attention/items.ts";
import { getMeta, setMeta, tx, type Db } from "../db/db.ts";
import { appendEvent } from "../db/events.ts";
import { runBounded } from "../runtime/bounded.ts";
import { HOST_DISK_ITEM } from "./host.ts";

/**
 * The Go build cache trim (docs/notes/2026-12-10-a-low-mac-tb.md): while the host check holds on a low
 * Mac disk, delete the regular files under Go's build cache that nobody touched for a day. Go refreshes
 * an entry's mtime when it uses one (at most hourly), so an old file is an unused one, and a build that
 * wanted it rebuilds it. Plain file walking in-process; only `go env GOCACHE` runs a command.
 */

/** Files older than this are deleted. */
export const GO_CACHE_TRIM_AGE_MS = 24 * 3_600_000;
/** At most one trim starts in this long, counted from the last one's start. */
export const GO_CACHE_TRIM_EVERY_MS = 3_600_000;
/** A trim stops after this long with what it freed so far. */
export const GO_CACHE_TRIM_DEADLINE_MS = 10 * 60_000;
const GO_ENV_TIMEOUT_MS = 5_000;
const META_KEY = "go_cache_trim";
const GB = 1024 ** 3;

/** What one trim did: what it freed, or why it skipped or failed. */
export interface GoCacheTrimResult {
  /** The cache root walked (its real path), or the directory that was refused or missing; null when none was found. */
  dir: string | null;
  bytes_freed: number;
  files: number;
  /** Entries that vanished or could not be read or deleted mid-walk (a running build): left alone. */
  errors: number;
  /** The deadline or a daemon stop ended the walk early. */
  cut_off: boolean;
  /** Why nothing was walked (no go, no cache, a refused root); null when the walk ran. */
  skipped: string | null;
  /** An unexpected error; null when none. */
  failure: string | null;
  /** How the directory was found when `go env GOCACHE` did not answer; null when it did. */
  note: string | null;
}

/** A recorded trim: its result and when it started (the rate limit). */
export interface GoCacheTrim extends GoCacheTrimResult {
  at: number;
}

type Found<T> = T | { skipped: string };

/** Go's default build cache (os.UserCacheDir + go-build) for `home`. */
export function defaultGoCache(home: string, platform: NodeJS.Platform = process.platform, xdgCacheHome = process.env.XDG_CACHE_HOME): string {
  if (platform === "darwin") return join(home, "Library", "Caches", "go-build");
  return xdgCacheHome && isAbsolute(xdgCacheHome) ? join(xdgCacheHome, "go-build") : join(home, ".cache", "go-build");
}

/** Where Go keeps its build cache: `go env GOCACHE`, or Go's default when that does not answer; skipped without go. */
export async function goCacheDir(go: string | null, home: string): Promise<Found<{ dir: string; note: string | null }>> {
  if (!go) return { skipped: "no go on PATH" };
  const result = await runBounded([go, "env", "GOCACHE"], { label: "go env GOCACHE", timeoutMs: GO_ENV_TIMEOUT_MS });
  const printed = result.code === 0 ? result.stdout.trim() : "";
  if (printed === "off") return { skipped: "GOCACHE is off" };
  if (printed && !isAbsolute(printed)) return { skipped: `GOCACHE is not an absolute path (${printed.slice(0, 200)})` };
  if (printed) return { dir: printed, note: null };
  const why = result.timedOut ? `no answer in ${GO_ENV_TIMEOUT_MS / 1000} s` : `exit ${result.code}`;
  return { dir: defaultGoCache(home), note: `go env GOCACHE did not answer (${why}); used Go's default` };
}

/** Whether `path` is `other` or one of its ancestors. */
function coversPath(path: string, other: string): boolean {
  return other === path || other.startsWith(path.endsWith(sep) ? path : path + sep);
}

/**
 * The real path of the cache directory, the only tree a trim walks. Refused when it is the home
 * directory or an ancestor of it (so "/"); skipped when it does not exist or is not a directory.
 */
export async function cacheRoot(dir: string, home: string): Promise<Found<{ root: string }>> {
  if (!isAbsolute(dir)) return { skipped: `the Go build cache ${dir} is not an absolute path` };
  let root: string;
  try {
    root = await realpath(dir);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return { skipped: code === "ENOENT" ? `no Go build cache at ${dir}` : `the Go build cache ${dir} cannot be read (${code ?? (error as Error).message})` };
  }
  const realHome = await realpath(home).catch(() => home);
  if (coversPath(root, realHome)) return { skipped: `refused: the Go build cache ${root} is the home directory or above it` };
  if (!(await lstat(root)).isDirectory()) return { skipped: `the Go build cache ${root} is not a directory` };
  return { root };
}

export interface WalkOptions {
  /** Files whose mtime is before this (ms since the epoch) are deleted. */
  olderThan: number;
  /** The walk stops once now() is past this. */
  deadline: number;
  signal: AbortSignal;
  now(): number;
}

/**
 * Delete the regular files under `root` whose mtime is before `olderThan`. Never follows a symlink
 * (every entry is lstat'd; a link is neither descended into nor deleted), never leaves root's device,
 * never removes a directory. Stops at the deadline or the signal, keeping what it freed.
 */
export async function trimDir(root: string, opts: WalkOptions): Promise<Pick<GoCacheTrimResult, "bytes_freed" | "files" | "errors" | "cut_off">> {
  const { dev } = await lstat(root);
  const freed = { bytes_freed: 0, files: 0, errors: 0, cut_off: false };
  const dirs = [root];
  while (dirs.length > 0) {
    const dir = dirs.pop()!;
    let names: string[];
    try {
      names = await readdir(dir);
    } catch {
      freed.errors++;
      continue;
    }
    for (const name of names) {
      if (opts.signal.aborted || opts.now() > opts.deadline) return { ...freed, cut_off: true };
      const path = join(dir, name);
      try {
        const entry = await lstat(path);
        if (entry.dev !== dev) continue;
        if (entry.isDirectory()) dirs.push(path);
        else if (entry.isFile() && entry.mtimeMs < opts.olderThan) {
          await unlink(path);
          freed.files++;
          freed.bytes_freed += entry.blocks > 0 ? entry.blocks * 512 : entry.size;
        }
      } catch {
        freed.errors++;
      }
    }
  }
  return freed;
}

export interface TrimOptions {
  now(): number;
  signal: AbortSignal;
  /** The go binary; defaults to the one on PATH. */
  go?: string | null;
  home?: string;
}

/** One trim: find the cache, check it is safe, walk it. Never throws: an error is the result's failure. */
export async function trimGoCache(opts: TrimOptions): Promise<GoCacheTrimResult> {
  const empty: GoCacheTrimResult = { dir: null, bytes_freed: 0, files: 0, errors: 0, cut_off: false, skipped: null, failure: null, note: null };
  const home = opts.home ?? homedir();
  try {
    const found = await goCacheDir(opts.go === undefined ? Bun.which("go") : opts.go, home);
    if ("skipped" in found) return { ...empty, skipped: found.skipped };
    const base = { ...empty, dir: found.dir, note: found.note };
    const safe = await cacheRoot(found.dir, home);
    if ("skipped" in safe) return { ...base, skipped: safe.skipped };
    const start = opts.now();
    const walked = await trimDir(safe.root, { olderThan: start - GO_CACHE_TRIM_AGE_MS, deadline: start + GO_CACHE_TRIM_DEADLINE_MS, signal: opts.signal, now: opts.now });
    return { ...base, dir: safe.root, ...walked };
  } catch (error) {
    return { ...empty, failure: (error as Error).message.slice(0, 300) };
  }
}

/** A trim in plain words, for the leader's disk item and the log. */
export function trimSummary(trim: GoCacheTrimResult): string {
  if (trim.failure) return `failed: ${trim.failure}`;
  if (trim.skipped) return `skipped: ${trim.skipped}`;
  const freed = `freed ${(trim.bytes_freed / GB).toFixed(1)} GB (${trim.files} files unused for a day)`;
  const errors = trim.errors > 0 ? `; ${trim.errors} entries left alone (vanished or unreadable)` : "";
  return `${trim.cut_off ? "cut off early, " : ""}${freed}${errors}`;
}

/** The last recorded trim, or null. */
export function lastGoCacheTrim(db: Db): GoCacheTrim | null {
  const raw = getMeta(db, META_KEY);
  return raw ? (JSON.parse(raw) as GoCacheTrim) : null;
}

/** What separates the disk item's hold text from the trim it reports. */
const TRIM_MARK = " · Go build cache trim: ";

export interface GoCacheTrimmerDeps {
  db: Db;
  now(): number;
  log(message: string): void;
  /** Run one trim (trimGoCache in the daemon, a stand-in in tests). */
  run(signal: AbortSignal): Promise<GoCacheTrimResult>;
  /** A trim was recorded: look at the disk again. */
  done(): void;
}

/** Starts trims on a disk hold: one at a time, at most one an hour (the last start is kept in meta, so a restart keeps it). */
export class GoCacheTrimmer {
  private running: Promise<void> | null = null;
  private readonly abort = new AbortController();

  constructor(private readonly deps: GoCacheTrimmerDeps) {}

  /** Start a trim unless one is running, one started within the hour, or the trimmer stopped; whether one started. */
  maybeStart(): boolean {
    if (this.running || this.abort.signal.aborted) return false;
    const at = this.deps.now();
    const last = lastGoCacheTrim(this.deps.db);
    if (last && at - last.at < GO_CACHE_TRIM_EVERY_MS) return false;
    this.deps.log("sched: the Mac disk is low; trimming Go build cache files unused for a day");
    this.running = this.deps
      .run(this.abort.signal)
      .then((result) => this.record({ ...result, at }))
      .catch((error: unknown) => this.deps.log(`sched: recording the Go build cache trim failed: ${(error as Error).message}`))
      .finally(() => {
        this.running = null;
      });
    return true;
  }

  /** Abort a running trim and wait until it is recorded (call before the database closes). */
  async stop(): Promise<void> {
    this.abort.abort();
    await this.running;
  }

  private record(trim: GoCacheTrim): void {
    const { db } = this.deps;
    const summary = trimSummary(trim);
    tx(db, () => {
      setMeta(db, META_KEY, JSON.stringify(trim));
      appendEvent(db, { source: "daemon", kind: "sched.go_cache_trimmed", payload: trim, ts: this.deps.now() });
      const item = findOpenItem(db, HOST_DISK_ITEM, null);
      if (item) setItemLine(db, item.id, `${(item.full_line ?? item.line).split(TRIM_MARK)[0]}${TRIM_MARK}${summary}`);
    });
    this.deps.log(`sched: Go build cache trim ${summary}${trim.note ? ` (${trim.note})` : ""}`);
    this.deps.done();
  }
}
