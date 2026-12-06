import { createHash } from "node:crypto";
import { sanitizeLine } from "../util/sanitize.ts";
import type { ChecksSummary, Forge, RepoRef } from "./types.ts";

/**
 * A failed check's failure signature (docs/notes/2026-12-05-a-red-check-uq.md): the check's name and the failing
 * tests or screen lines its job log names, with what differs from run to run (timestamps, ports, shas, durations,
 * temp paths, line numbers) taken out. Two checks that fail the same way have the same signature, so a failure
 * that is main's, not a PR's, is recognised by plain matching, never by a model.
 *
 * The log is untrusted text from GitHub: only its tail is read (src/forge/github.ts caps it), it is matched by fixed
 * patterns line by line, and only the normalised lines are kept, each cut to a line's length.
 */

export interface FailureSignature {
  /** The check (job) name, as GitHub lists it (untrusted: sanitised wherever it is shown). */
  check: string;
  /** What identifies the failure: a hash of the check and its normalised lines. */
  key: string;
  /** The normalised failing lines, sorted, at most MAX_SIGNATURE_LINES. */
  lines: string[];
  /** File paths the failing lines name: a PR whose diff touches one may have caused the failure itself. */
  paths: string[];
}

/** The most failing lines one signature keeps; past it the rest are counted in the last line. */
export const MAX_SIGNATURE_LINES = 20;
/** The most lines of the log tail read. */
const MAX_LOG_LINES = 5_000;
const LINE_CHARS = 200;
const KEY_HEX = 16;

/** GitHub's per-line timestamp prefix, and its workflow markers. */
const LOG_PREFIX = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z ?/;
const ERROR_MARKER = /^##\[error\](.+)$/;
/** The runner's own last word on a failed step: it says nothing about which test failed. */
const GENERIC_ERROR = /^Process completed with exit code \d+\.?$/;
/** A summary line that introduces a block of indented failures ("ui-check: 2 failure(s) over 40 screens:"). */
const FAILURE_BLOCK = /\b\d+ failures?(?:\(s\))?\b.*:$/i;
const INDENTED = /^\s{2,}(\S.*)$/;

/** One fixed pattern per test runner: its failing-test line, and how the name is shown. */
const FAIL_LINES: readonly { pattern: RegExp; label: string }[] = [
  { pattern: /^\s*--- FAIL: (\S+)/, label: "FAIL" },
  { pattern: /^\(fail\) (.+?)(?: \[[\d.]+m?s\])?$/, label: "fail" },
  { pattern: /^\s*(?:✕|×|✗|✘)\s+(.+?)(?:\s+\(\d+(?:\.\d+)?\s*m?s\))?$/, label: "fail" },
  { pattern: /^not ok \d+ - (.+)$/, label: "not ok" },
  { pattern: /^FAILED (\S+)/, label: "FAILED" },
  { pattern: /^\s*\d+\) \[[^\]]+\] › (.+)$/, label: "fail" },
];

/** Run-specific noise, replaced by a fixed word so the same failure reads the same on every run. */
const NOISE: readonly [RegExp, string][] = [
  [/\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:?\d\d)?/g, "<time>"],
  [/\b(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]):\d+/g, "$1:<port>"],
  [/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<uuid>"],
  [/\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,64}\b/g, "<sha>"],
  [/(?:\/private)?\/(?:tmp|var\/folders)\/\S+/g, "<tmp>"],
  [/\b\d+(?:\.\d+)?\s?(?:ms|s)\b/g, "<time>"],
  [/(\.[a-z]{1,5}):\d+(?::\d+)?\b/g, "$1"],
];

const PATH = /(?:^|[\s("'`])((?:[\w.-]+\/)*[\w-]+(?:\.[\w-]+)*\.(?:ts|tsx|js|jsx|mjs|cjs|go|py|rb|rs|java|kt|swift|css|scss|html|vue|svelte|sql|sh))\b/g;

/** One log line without GitHub's timestamp, escapes or control characters, its whitespace kept for indentation. */
function cleanLogLine(line: string): string {
  // oxlint-disable-next-line no-control-regex
  return line.replace(LOG_PREFIX, "").replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "").replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").replace(/\r$/, "");
}

/** A failing line with its run-specific noise taken out, on one line. */
export function normaliseFailure(line: string): string {
  let text = line;
  for (const [pattern, word] of NOISE) text = text.replace(pattern, word);
  return sanitizeLine(text, LINE_CHARS);
}

/** The failing lines a job log's tail names, in log order, before normalising. */
export function failingLines(log: string): string[] {
  const lines = log.split("\n").slice(-MAX_LOG_LINES).map(cleanLogLine);
  const out: string[] = [];
  let inBlock = false;
  for (const line of lines) {
    if (inBlock) {
      const indented = INDENTED.exec(line);
      if (indented) {
        out.push(indented[1]!);
        continue;
      }
      inBlock = false;
    }
    if (FAILURE_BLOCK.test(line.trim())) {
      inBlock = true;
      continue;
    }
    const error = ERROR_MARKER.exec(line.trim());
    if (error) {
      if (!GENERIC_ERROR.test(error[1]!.trim())) out.push(`error ${error[1]!.trim()}`);
      continue;
    }
    for (const { pattern, label } of FAIL_LINES) {
      const hit = pattern.exec(line);
      if (hit) {
        out.push(`${label} ${hit[1]!.trim()}`);
        break;
      }
    }
  }
  return out;
}

/** The file paths named in the failing lines, sorted. */
function pathsOf(lines: readonly string[]): string[] {
  const paths = new Set<string>();
  for (const line of lines) for (const m of line.matchAll(PATH)) if (!m[1]!.startsWith("<")) paths.add(m[1]!);
  return [...paths].toSorted();
}

/**
 * The signature of a failed check from its job log's tail, or null when the log names no failing line: a check that
 * failed without saying what failed is never matched with another (it may be the PR's own).
 */
export function failureSignature(check: string, log: string): FailureSignature | null {
  const raw = failingLines(log);
  const all = [...new Set(raw.map(normaliseFailure).filter((l) => l.length > 0))].toSorted();
  if (all.length === 0) return null;
  const lines = all.length > MAX_SIGNATURE_LINES ? [...all.slice(0, MAX_SIGNATURE_LINES - 1), `+${all.length - MAX_SIGNATURE_LINES + 1} more failing lines`] : all;
  const key = createHash("sha256").update(`${check}\n${all.join("\n")}`).digest("hex").slice(0, KEY_HEX);
  return { check, key, lines, paths: pathsOf(raw.map((l) => sanitizeLine(l, LINE_CHARS))) };
}

/** The most red checks of one head whose logs are read. */
export const MAX_LOGGED_CHECKS = 6;

/**
 * The failure signatures of a head's red Actions checks, read from their job logs (at most MAX_LOGGED_CHECKS). A log
 * that cannot be read is skipped with a log line: that check is then handled as any red check is.
 */
export async function redCheckSignatures(forge: Forge, repo: RepoRef, checks: ChecksSummary, log: (line: string) => void): Promise<FailureSignature[]> {
  const red = checks.checks.filter((c) => c.state === "red" && c.id !== undefined && c.app === "github-actions").slice(0, MAX_LOGGED_CHECKS);
  const out: FailureSignature[] = [];
  for (const check of red) {
    try {
      const text = await forge.jobLogTail(repo, check.id!);
      const signature = text === null ? null : failureSignature(check.name, text);
      if (signature) out.push(signature);
    } catch (error) {
      log(`shared red checks: cannot read the log of ${sanitizeLine(check.name, 60)} in ${repo.owner}/${repo.repo} (${(error as Error).message})`);
    }
  }
  return out;
}

/** Whether a PR's changed files touch a path the failure names (a path matches a changed file it ends). */
export function touchesFailure(signature: Pick<FailureSignature, "paths">, changed: readonly string[]): boolean {
  return signature.paths.some((p) => changed.some((file) => file === p || file.endsWith(`/${p}`) || p.endsWith(`/${file}`)));
}

/** "ui browser 1/8: /posture 1440 light: …": the check and its first line, for an item or a fleet line. */
export function signatureLabel(signature: { check: string; lines: readonly string[] }, width = 120): string {
  const more = signature.lines.length > 1 ? ` (+${signature.lines.length - 1})` : "";
  return sanitizeLine(`${signature.check}: ${signature.lines[0] ?? "-"}${more}`, width);
}
