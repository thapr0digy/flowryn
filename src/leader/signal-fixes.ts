import { SEVERITIES, type Severity } from "../config/signal-fixes.ts";
import { isRecord } from "../util/record.ts";

/**
 * Signal's fixable vulnerabilities (docs/notes/2026-12-29-signal-s-fixable-yy.md): the rule half,
 * pure, no I/O. Signal's rows carry the repositories' own data, so each field must match a fixed
 * pattern or a closed set, or the whole row is dropped (counted `bad_shape`). What passes cannot hold
 * a space, quote, backtick or newline, so it is inert wherever it is shown or written.
 */

export const ECOSYSTEMS = ["npm", "Go", "PyPI", "Maven", "NuGet", "RubyGems", "crates.io", "Packagist", "Pub", "Hex", "GitHub Actions"] as const;
export type Ecosystem = (typeof ECOSYSTEMS)[number];
export const DISTANCES = ["patch", "minor", "major", "unknown"] as const;
export type Distance = (typeof DISTANCES)[number];
export const SECURITY_UPDATES = ["on", "off", "unknown"] as const;

/** Advisory ids kept per row; the rest are counted. */
export const MAX_ADVISORIES = 10;
const MAX_MANIFEST_PATHS = 20;
const MAX_VERSIONS = 20;

const PACKAGE = /^[A-Za-z0-9@][A-Za-z0-9@/._+:-]{0,213}$/;
const VERSION = /^v?[0-9]+(\.[0-9]+){0,3}([-+][0-9A-Za-z.-]{1,40})?$/;
const REPO = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;
const MANIFEST_PATH = /^[A-Za-z0-9._/@+-]{1,200}$/;
const ADVISORY = [/^GHSA(-[23456789cfghjmpqrvwx]{4}){3}$/, /^CVE-[0-9]{4}-[0-9]{4,7}$/, /^GO-[0-9]{4}-[0-9]{4,7}$/, /^PYSEC-[0-9]{4}-[0-9]{1,7}$/];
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
  advisories: string[];
  /** Valid advisory ids past the first MAX_ADVISORIES. */
  advisories_more: number;
  severity: Severity;
  due: string | null;
  first_seen: string;
  fix_pr: { number: number; opened: string } | null;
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

function list<T>(value: unknown, max: number, each: (item: unknown) => item is T): T[] | null {
  if (!Array.isArray(value) || value.length > max || !value.every(each)) return null;
  return value as T[];
}

function fixPr(value: unknown): FixRow["fix_pr"] | undefined {
  if (value === null || value === undefined) return null;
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
  const versions = list(raw.versions, MAX_VERSIONS, validVersion);
  if (!versions || versions.length === 0) return { bad: "versions" };
  if (!validVersion(raw.min_safe)) return { bad: "min_safe" };
  if (!oneOf(raw.distance, DISTANCES)) return { bad: "distance" };
  const manifests = list(raw.manifest_paths ?? [], MAX_MANIFEST_PATHS, validManifestPath);
  if (!manifests) return { bad: "manifest_paths" };
  if (!Array.isArray(raw.advisories) || !raw.advisories.every(validAdvisory)) return { bad: "advisories" };
  if (!oneOf(raw.severity, SEVERITIES)) return { bad: "severity" };
  const due = raw.due ?? null;
  if (due !== null && !timestamp(due)) return { bad: "due" };
  if (!timestamp(raw.first_seen)) return { bad: "first_seen" };
  const pr = fixPr(raw.fix_pr);
  if (pr === undefined) return { bad: "fix_pr" };
  if (!oneOf(raw.security_updates, SECURITY_UPDATES)) return { bad: "security_updates" };
  const advisories = raw.advisories as string[];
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
      manifest_paths: [...manifests],
      advisories: advisories.slice(0, MAX_ADVISORIES),
      advisories_more: Math.max(0, advisories.length - MAX_ADVISORIES),
      severity: raw.severity,
      due,
      first_seen: raw.first_seen,
      fix_pr: pr,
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
