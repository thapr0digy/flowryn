import { chmodSync, closeSync, copyFileSync, existsSync, lstatSync, mkdtempSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { FlowrynError } from "../api/errors.ts";
import { leaderDir } from "../bridges/files.ts";
import { loadConfig, parseConfig, type FlowrynConfig } from "../config/config.ts";
import { redactConfig } from "../config/effective.ts";
import { configPath, expandHome, globalLawsPath, stateFiles } from "../config/paths.ts";
import { parseTomlText } from "../config/toml-parse.ts";
import { integrityProblems, LATEST_SCHEMA_VERSION, openDb, schemaVersion } from "../db/db.ts";
import { runBounded } from "../runtime/bounded.ts";
import { ensureDir } from "../util/fsx.ts";
import { tryExclusiveLock } from "../util/flock.ts";
import { PROTO, VERSION } from "../version.ts";

/**
 * `flowryn export` / `flowryn import` (docs/notes/2026-11-28-flowryn-export-import-by.md):
 * a Flowryn home in one local tar bundle, for a new machine. The bundle holds
 * config.toml, the leader's preferences.md, laws.md, the backlog and to-do
 * files (and tasks-axi's done-archive.md beside the backlog), a consistent
 * copy of flowryn.db (VACUUM INTO, safe while the daemon runs) and, with
 * --with-data, the data directory. Shipped leader files are not in it:
 * `flowryn lead` writes them again. Nothing is uploaded; the bundle is 0600.
 *
 * Import places the files before any daemon starts, so it writes no live
 * state: a database from an older build migrates on the daemon's first start.
 */

export const BUNDLE_FORMAT = 1;

/** Every file a bundle may hold besides the data directory, by its name in the bundle; any other name is refused. */
export const BUNDLE_FILES = ["manifest.json", "config.toml", "preferences.md", "laws.md", "flowryn.db", "backlog.md", "todos.md", "done-archive.md"] as const;
export type BundleFile = (typeof BUNDLE_FILES)[number];
type HomeFile = Exclude<BundleFile, "manifest.json">;
const REQUIRED: readonly BundleFile[] = ["manifest.json", "flowryn.db"];

/** tar of the small files alone; with the data directory it may move tens of GB. */
const TAR_MS = 10 * 60_000;
const DATA_TAR_MS = 6 * 60 * 60_000;
/** A listing of a bundle with a large data directory runs to many MB of names. */
const LISTING_MAX_BYTES = 256 * 1024 * 1024;
/** macOS tar would add `._name` AppleDouble entries for files with extended attributes; the bundle holds the files alone. */
const TAR_ENV = { ...process.env, COPYFILE_DISABLE: "1" };

export interface Manifest {
  format: number;
  flowryn: string;
  proto: number;
  migration: number;
  created_at: string;
  files: BundleFile[];
  /** The data directory's name in the bundle, or null without --with-data. */
  data: string | null;
}

/** Where each bundle file lives in a home: read from on export, written to on import. */
function homePaths(home: string, config: FlowrynConfig): Record<HomeFile, string> {
  return {
    "config.toml": configPath(home),
    "preferences.md": join(leaderDir(home), "preferences.md"),
    "laws.md": globalLawsPath(home),
    "flowryn.db": stateFiles(config.state_dir).db,
    "backlog.md": config.tasks.backlog,
    "todos.md": config.tasks.todos,
    // tasks-axi prune archives done tasks beside the backlog.
    "done-archive.md": join(dirname(config.tasks.backlog), "done-archive.md"),
  };
}

function tarBinary(): string {
  const tar = Bun.which("tar");
  if (!tar) throw new FlowrynError("tool_missing", "tar is not on PATH; export and import need it");
  return tar;
}

async function runTar(tar: string, args: string[], label: string, timeoutMs: number, maxOutputBytes?: number): Promise<string> {
  const result = await runBounded([tar, ...args], { label, timeoutMs, env: TAR_ENV, ...(maxOutputBytes ? { maxOutputBytes } : {}) });
  if (result.code !== 0) throw new FlowrynError("bundle_failed", `${label} failed (exit ${result.code}): ${(result.stderr || result.spawnError || "no output").trim().slice(0, 500)}`);
  return result.stdout;
}

function isTable(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The dotted keys whose values the config redaction rule hides (src/config/effective.ts): names only, never values. */
export function secretKeys(configText: string): string[] {
  const raw = parseTomlText(configText);
  const redacted = redactConfig(raw);
  const out: string[] = [];
  const walk = (a: unknown, b: unknown, path: string): void => {
    if (isTable(a) && isTable(b)) for (const key of Object.keys(a)) walk(a[key], b[key], path ? `${path}.${key}` : key);
    else if (Array.isArray(a) && Array.isArray(b)) a.forEach((item, i) => walk(item, b[i], `${path}[${i}]`));
    else if (JSON.stringify(a) !== JSON.stringify(b)) out.push(path);
  };
  walk(raw, redacted, "");
  return out;
}

/** Every absolute (or ~/) path in config.toml that does not exist here, as `key: path`. */
export function missingPaths(configText: string): string[] {
  const out: string[] = [];
  const walk = (value: unknown, path: string): void => {
    if (isTable(value)) for (const [key, child] of Object.entries(value)) walk(child, path ? `${path}.${key}` : key);
    else if (Array.isArray(value)) value.forEach((item, i) => walk(item, `${path}[${i}]`));
    else if (typeof value === "string" && (value.startsWith("/") || value.startsWith("~/")) && !existsSync(expandHome(value))) out.push(`${path}: ${value}`);
  };
  walk(parseTomlText(configText), "");
  return out;
}

export interface BundleEntries {
  files: BundleFile[];
  dataRoot: string | null;
}

function invalid(message: string): FlowrynError {
  return new FlowrynError("bundle_invalid", message, "use a bundle written by flowryn export");
}

/**
 * Check a bundle's member names before anything is extracted: only the known
 * file names at the top, and at most one data directory whose members stay
 * inside it (no absolute path, no `..`, `.` or empty component).
 */
export function checkEntries(names: readonly string[]): BundleEntries {
  const files = new Set<BundleFile>();
  let dataRoot: string | null = null;
  for (const name of names) {
    if (name.length === 0) continue;
    const parts = (name.endsWith("/") ? name.slice(0, -1) : name).split("/");
    if (name.startsWith("/") || parts.some((p) => p === "" || p === "." || p === "..")) throw invalid(`the bundle holds an unsafe member name: ${JSON.stringify(name)}`);
    const top = parts[0]!;
    if (parts.length === 1 && !name.endsWith("/") && (BUNDLE_FILES as readonly string[]).includes(top)) {
      if (files.has(top as BundleFile)) throw invalid(`the bundle holds ${top} twice`);
      files.add(top as BundleFile);
      continue;
    }
    if ((BUNDLE_FILES as readonly string[]).includes(top)) throw invalid(`the bundle's ${top} is not a plain file`);
    if (dataRoot !== null && dataRoot !== top) throw invalid(`the bundle holds an unexpected member: ${JSON.stringify(name)}`);
    dataRoot = top;
  }
  for (const required of REQUIRED) if (!files.has(required)) throw invalid(`the bundle has no ${required}`);
  return { files: BUNDLE_FILES.filter((f) => files.has(f)), dataRoot };
}

function readManifest(path: string, entries: BundleEntries): Manifest {
  let manifest: Manifest;
  try {
    manifest = JSON.parse(readFileSync(path, "utf8")) as Manifest;
  } catch (error) {
    throw invalid(`the bundle's manifest.json is not JSON: ${(error as Error).message}`);
  }
  if (!isTable(manifest) || manifest.format !== BUNDLE_FORMAT) throw invalid(`the bundle's format is ${JSON.stringify((manifest as { format?: unknown })?.format)}, this build reads ${BUNDLE_FORMAT}`);
  if (!Number.isInteger(manifest.migration)) throw invalid("the bundle's manifest names no migration");
  const listed = entries.files.filter((f) => f !== "manifest.json");
  if (!Array.isArray(manifest.files) || JSON.stringify([...manifest.files].toSorted()) !== JSON.stringify(listed.toSorted())) {
    throw invalid(`the bundle holds ${listed.join(", ")} but its manifest names ${JSON.stringify(manifest.files)}`);
  }
  if ((manifest.data ?? null) !== entries.dataRoot) throw invalid(`the bundle's data directory is ${JSON.stringify(entries.dataRoot)} but its manifest names ${JSON.stringify(manifest.data)}`);
  return manifest;
}

function tooNew(found: number): FlowrynError {
  return new FlowrynError("import_refused", `the bundle's database is at migration ${found}, newer than this build's ${LATEST_SCHEMA_VERSION}`, "install the same or a newer flowryn, then import again");
}

/** Create `path` (refused if it exists) readable by you alone. */
function createPrivate(path: string): void {
  try {
    closeSync(openSync(path, "wx", 0o600));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new FlowrynError("already_exists", `${path} already exists; export never overwrites a file`, "name a new file");
    throw new FlowrynError("bad_args", `cannot create ${path}: ${(error as NodeJS.ErrnoException).code ?? (error as Error).message}`);
  }
}

export interface ExportResult {
  bundle: string;
  bytes: number;
  files: BundleFile[];
  data: string | null;
  migration: number;
  /** config.toml keys that look like secrets: copied as they are, named here without their values. */
  secretKeys: string[];
}

export async function exportHome(home: string, out: string, options: { withData: boolean; now?: Date }): Promise<ExportResult> {
  const { config, exists } = loadConfig(home);
  const paths = homePaths(home, config);
  if (!existsSync(paths["flowryn.db"])) throw new FlowrynError("not_found", `no state database at ${paths["flowryn.db"]}; nothing to export`);
  const dataRoot = options.withData ? basename(config.data_dir) : null;
  if (dataRoot !== null) {
    if (!existsSync(config.data_dir)) throw new FlowrynError("not_found", `data_dir ${config.data_dir} does not exist`);
    if ((BUNDLE_FILES as readonly string[]).includes(dataRoot)) throw new FlowrynError("bad_args", `data_dir's name ${dataRoot} clashes with a bundle file name`);
  }
  const tar = tarBinary();
  const staging = mkdtempSync(join(tmpdir(), "flowryn-export-"));
  try {
    const files: BundleFile[] = [];
    for (const name of Object.keys(paths) as HomeFile[]) {
      const target = join(staging, name);
      if (name === "flowryn.db") {
        const db = openDb(paths[name], { readonly: true });
        try {
          db.query("VACUUM INTO ?1").run(target);
        } finally {
          db.close();
        }
      } else if (existsSync(paths[name])) copyFileSync(paths[name], target);
      else continue;
      files.push(name);
    }
    const copy = openDb(join(staging, "flowryn.db"), { readonly: true });
    const migration = schemaVersion(copy);
    copy.close();
    const manifest: Manifest = { format: BUNDLE_FORMAT, flowryn: VERSION, proto: PROTO, migration, created_at: (options.now ?? new Date()).toISOString(), files, data: dataRoot };
    writeFileSync(join(staging, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });

    createPrivate(out);
    try {
      const members = ["-C", staging, "manifest.json", ...files, ...(dataRoot ? ["-C", dirname(config.data_dir), dataRoot] : [])];
      await runTar(tar, ["-cf", out, ...members], "flowryn export (tar)", dataRoot ? DATA_TAR_MS : TAR_MS);
      chmodSync(out, 0o600);
    } catch (error) {
      rmSync(out, { force: true });
      throw error;
    }
    return { bundle: out, bytes: statSync(out).size, files, data: dataRoot, migration, secretKeys: exists ? secretKeys(readFileSync(paths["config.toml"], "utf8")) : [] };
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

export interface ImportResult {
  manifest: Manifest;
  imported: string[];
  /** What was in the way, kept beside it as `<path>.replaced-<ms>`. */
  replaced: string[];
  /** Absolute paths config.toml names that do not exist on this machine, as `key: path`. */
  missingPaths: string[];
  /** The data directory placed, or null. */
  data: string | null;
}

function isEmptyDir(path: string): boolean {
  return !existsSync(path) || (statSync(path).isDirectory() && readdirSync(path).length === 0);
}

function isWithin(dir: string, path: string): boolean {
  const rel = relative(dir, path);
  return rel !== "" && rel.split(sep)[0] !== ".." && !isAbsolute(rel);
}

/** Move `path` aside to `<path><suffix>` when it exists; returns the new name. */
function moveAside(path: string, suffix: string): string | null {
  if (!existsSync(path)) return null;
  renameSync(path, `${path}${suffix}`);
  return `${path}${suffix}`;
}

/**
 * Restore a bundle into `home`. Refused while a daemon holds the target
 * state directory's lock, when that directory already has a database (or,
 * with a data directory in the bundle, a non-empty data_dir) unless `force`,
 * and for a database from a newer migration than this build. Whatever is
 * replaced is kept beside it, never deleted; a file inside a data directory
 * this import just placed came from the same bundle and is overwritten. The caller checks the daemon's
 * socket first (src/cli/commands/bundle.ts).
 */
export async function importHome(home: string, bundle: string, options: { force: boolean; now?: number }): Promise<ImportResult> {
  if (!existsSync(bundle) || !statSync(bundle).isFile()) throw new FlowrynError("not_found", `no bundle at ${bundle}`);
  const tar = tarBinary();
  const listing = await runTar(tar, ["-tf", bundle], "flowryn import (tar list)", DATA_TAR_MS, LISTING_MAX_BYTES);
  const entries = checkEntries(listing.split("\n"));
  ensureDir(home);
  const staging = mkdtempSync(join(home, ".import-"));
  let dataStage: string | null = null;
  try {
    await runTar(tar, ["-xf", bundle, "-C", staging, ...entries.files], "flowryn import (tar extract)", DATA_TAR_MS);
    for (const name of entries.files) {
      const st = lstatSync(join(staging, name), { throwIfNoEntry: false });
      if (!st?.isFile()) throw invalid(`the bundle's ${name} is not a plain file`);
    }
    const manifest = readManifest(join(staging, "manifest.json"), entries);
    if (manifest.migration > LATEST_SCHEMA_VERSION) throw tooNew(manifest.migration);
    const probe = openDb(join(staging, "flowryn.db"), { readonly: true });
    try {
      const found = schemaVersion(probe);
      if (found > LATEST_SCHEMA_VERSION) throw tooNew(found);
      const problems = integrityProblems(probe);
      if (problems.length > 0) throw invalid(`the bundle's flowryn.db fails its integrity check: ${problems[0]}`);
    } finally {
      probe.close();
    }
    const configText = entries.files.includes("config.toml") ? readFileSync(join(staging, "config.toml"), "utf8") : "";
    const config = parseConfig(configText, home);
    const targets = homePaths(home, config);
    const files = stateFiles(config.state_dir);

    ensureDir(config.state_dir);
    const lock = tryExclusiveLock(files.lock);
    if (!lock) throw new FlowrynError("import_refused", `a daemon holds ${files.lock}`, "stop it first: flowryn daemon stop");
    try {
      if (!options.force && existsSync(files.db)) {
        throw new FlowrynError("import_refused", `${files.db} already exists`, "flowryn import <file> --force moves it (and whatever else the bundle replaces) aside");
      }
      if (entries.dataRoot !== null && !options.force && !isEmptyDir(config.data_dir)) {
        throw new FlowrynError("import_refused", `data_dir ${config.data_dir} is not empty`, "flowryn import <file> --force moves it aside");
      }
      if (entries.dataRoot !== null) {
        ensureDir(dirname(config.data_dir));
        dataStage = mkdtempSync(join(dirname(config.data_dir), ".flowryn-import-"));
        await runTar(tar, ["-xf", bundle, "-C", dataStage, entries.dataRoot], "flowryn import (tar extract data)", DATA_TAR_MS);
      }

      const suffix = `.replaced-${options.now ?? Date.now()}`;
      const replaced: string[] = [];
      const imported: string[] = [];
      const placedData = dataStage !== null ? config.data_dir : null;
      const aside = (path: string): void => {
        if (placedData !== null && isWithin(placedData, path)) {
          rmSync(path, { force: true });
          return;
        }
        const moved = moveAside(path, suffix);
        if (moved) replaced.push(moved);
      };
      if (dataStage !== null && entries.dataRoot !== null) {
        aside(config.data_dir);
        renameSync(join(dataStage, entries.dataRoot), config.data_dir);
        imported.push(config.data_dir);
      }
      ensureDir(config.data_dir);
      for (const name of entries.files) {
        if (name === "manifest.json") continue;
        const target = targets[name];
        ensureDir(dirname(target));
        aside(target);
        if (name === "flowryn.db") for (const extra of ["-wal", "-shm"]) aside(target + extra);
        copyFileSync(join(staging, name), target);
        chmodSync(target, 0o600);
        imported.push(target);
      }
      return { manifest, imported, replaced, missingPaths: missingPaths(configText), data: dataStage ? config.data_dir : null };
    } finally {
      lock.release();
    }
  } finally {
    rmSync(staging, { recursive: true, force: true });
    if (dataStage !== null) rmSync(dataStage, { recursive: true, force: true });
  }
}
