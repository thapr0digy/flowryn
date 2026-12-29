import { SEVERITIES, type Severity } from "../config/signal-fixes.ts";
import { isRecord } from "../util/record.ts";

/**
 * Signal's fixable vulnerabilities (docs/notes/2026-12-29-signal-s-fixable-yy.md): the rule half,
 * pure, no I/O. Signal's rows carry the repositories' own data, so each field must match a fixed
 * pattern or a closed set, or the whole row is dropped (counted `bad_shape`); an advisory id or a
 * manifest path that does not is only left out of its list, and counted. What passes cannot hold a
 * space, quote, backtick or newline, so it is inert wherever it is shown or written.
 */

export const ECOSYSTEMS = ["npm", "Go", "PyPI", "Maven", "NuGet", "RubyGems", "crates.io", "Packagist", "Pub", "Hex", "GitHub Actions"] as const;
export type Ecosystem = (typeof ECOSYSTEMS)[number];
export const DISTANCES = ["patch", "minor", "major", "unknown"] as const;
export type Distance = (typeof DISTANCES)[number];
export const SECURITY_UPDATES = ["on", "off", "unknown"] as const;

/** Advisory ids and manifest paths kept per row; the rest are counted. */
export const MAX_ADVISORIES = 10;
export const MAX_MANIFEST_PATHS = 20;
const MAX_VERSIONS = 20;

const PACKAGE = /^[A-Za-z0-9@][A-Za-z0-9@/._+:-]{0,213}$/;
/** SemVer, Go pseudo-versions with `+incompatible`, Maven `.Final`, RubyGems `.rc1`, PyPI `rc1` and `.post1`; at most 64 characters. */
const VERSION = /^(?=.{1,64}$)v?[0-9]+(\.[0-9]+){0,3}([-+.]?[0-9A-Za-z][0-9A-Za-z.+-]*)?$/;
const REPO = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;
const MANIFEST_PATH = /^[A-Za-z0-9._/@+-]{1,200}$/;
const ADVISORY = [/^GHSA(-[23456789cfghjmpqrvwx]{4}){3}$/, /^CVE-[0-9]{4}-[0-9]{4,7}$/, /^GO-[0-9]{4}-[0-9]{4,7}$/, /^PYSEC-[0-9]{4}-[0-9]{1,7}$/, /^RUSTSEC-[0-9]{4}-[0-9]{4}$/];
const GROUP = /^[0-9a-f]{16}$/;
const FINDING = /^finding:[0-9]{1,19}$/;
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;

export interface FixRow {
  finding: string;
  group: string;
  repo: string;
  ecosystem: Ecosystem;
  package: string;
  /** The versions in use, from the lockfiles. */
  versions: string[];
  /** The lowest safe version, from Signal's advisories (never "latest"). */
  min_safe: string;
  distance: Distance;
  manifest_paths: string[];
  /** Manifest paths left out: past the first MAX_MANIFEST_PATHS, or of another shape. */
  manifest_paths_more: number;
  advisories: string[];
  /** Advisory ids left out: past the first MAX_ADVISORIES, or of another shape. */
  advisories_more: number;
  severity: Severity;
  due: string | null;
  first_seen: string;
  fix_pr: { number: number; opened: string } | null;
  /** False when Signal did not read all of the repository's open pull requests: a null `fix_pr` is then "cannot tell". */
  pulls_read: boolean;
  security_updates: (typeof SECURITY_UPDATES)[number];
}

/** A row that passed, or the name of the first field that did not (never its value). */
export type RowCheck = { row: FixRow } | { bad: string };

function oneOf<T extends string>(value: unknown, allowed: readonly T[]): value is T {
  return typeof value === "string" && (allowed as readonly string[]).includes(value);
}

function matches(value: unknown, pattern: RegExp): value is string {
  return typeof value === "string" && pattern.test(value);
}

function timestamp(value: unknown): value is string {
  return matches(value, TIMESTAMP) && Number.isFinite(Date.parse(value));
}

export function validPackage(value: unknown): value is string {
  return matches(value, PACKAGE) && !value.split("/").includes("..");
}

export function validVersion(value: unknown): value is string {
  return matches(value, VERSION);
}

export function validAdvisory(value: unknown): value is string {
  return typeof value === "string" && ADVISORY.some((pattern) => pattern.test(value));
}

export function validManifestPath(value: unknown): value is string {
  if (!matches(value, MANIFEST_PATH) || value.startsWith("/")) return false;
  return value.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

/** The first `max` items that pass, and how many were left out. */
function keptOf<T>(items: unknown[], max: number, each: (item: unknown) => item is T): { kept: T[]; more: number } {
  const kept = items.filter(each).slice(0, max);
  return { kept, more: items.length - kept.length };
}

function fixPr(value: unknown): FixRow["fix_pr"] | undefined {
  if (value === null) return null;
  if (!isRecord(value)) return undefined;
  const { number, opened } = value;
  if (typeof number !== "number" || !Number.isInteger(number) || number < 1 || !timestamp(opened)) return undefined;
  return { number, opened };
}

/** Check one of Signal's rows field by field (the spec's Security patterns); the first bad field drops it. */
export function validRow(raw: unknown): RowCheck {
  if (!isRecord(raw)) return { bad: "row" };
  if (!matches(raw.finding, FINDING)) return { bad: "finding" };
  if (!matches(raw.group, GROUP)) return { bad: "group" };
  if (!matches(raw.repo, REPO)) return { bad: "repo" };
  if (!oneOf(raw.ecosystem, ECOSYSTEMS)) return { bad: "ecosystem" };
  if (!validPackage(raw.package)) return { bad: "package" };
  const versions = raw.versions;
  if (!Array.isArray(versions) || versions.length === 0 || versions.length > MAX_VERSIONS || !versions.every(validVersion)) return { bad: "versions" };
  if (!validVersion(raw.min_safe)) return { bad: "min_safe" };
  if (!oneOf(raw.distance, DISTANCES)) return { bad: "distance" };
  if (!Array.isArray(raw.manifest_paths)) return { bad: "manifest_paths" };
  if (!Array.isArray(raw.advisories)) return { bad: "advisories" };
  if (!oneOf(raw.severity, SEVERITIES)) return { bad: "severity" };
  const due = raw.due;
  if (due !== null && !timestamp(due)) return { bad: "due" };
  if (!timestamp(raw.first_seen)) return { bad: "first_seen" };
  const pr = fixPr(raw.fix_pr);
  if (pr === undefined) return { bad: "fix_pr" };
  if (typeof raw.pulls_read !== "boolean") return { bad: "pulls_read" };
  if (!oneOf(raw.security_updates, SECURITY_UPDATES)) return { bad: "security_updates" };
  const manifests = keptOf(raw.manifest_paths, MAX_MANIFEST_PATHS, validManifestPath);
  const advisories = keptOf(raw.advisories, MAX_ADVISORIES, validAdvisory);
  return {
    row: {
      finding: raw.finding,
      group: raw.group,
      repo: raw.repo,
      ecosystem: raw.ecosystem,
      package: raw.package,
      versions: [...versions],
      min_safe: raw.min_safe,
      distance: raw.distance,
      manifest_paths: manifests.kept,
      manifest_paths_more: manifests.more,
      advisories: advisories.kept,
      advisories_more: advisories.more,
      severity: raw.severity,
      due,
      first_seen: raw.first_seen,
      fix_pr: pr,
      pulls_read: raw.pulls_read,
      security_updates: raw.security_updates,
    },
  };
}

export interface CheckedRows {
  rows: FixRow[];
  /** Rows dropped, by the first field that failed. */
  bad_shape: Record<string, number>;
}

/** Every row checked: those that passed, in Signal's order, and the refusals counted by field. */
export function checkRows(raw: readonly unknown[]): CheckedRows {
  const rows: FixRow[] = [];
  const bad: Record<string, number> = {};
  for (const item of raw) {
    const checked = validRow(item);
    if ("row" in checked) rows.push(checked.row);
    else bad[checked.bad] = (bad[checked.bad] ?? 0) + 1;
  }
  return { rows, bad_shape: bad };
}

/** How many repositories have a row Signal could not check for a fix PR (`pulls_read` false): each is outside until its pull requests are read. */
export function pullsUnread(rows: readonly FixRow[]): number {
  return new Set(rows.filter((row) => !row.pulls_read).map((row) => row.repo.toLowerCase())).size;
}
