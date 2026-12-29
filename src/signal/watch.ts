import { openItem, resolveItem } from "../attention/items.ts";
import type { FlowrynConfig } from "../config/config.ts";
import { githubConfig } from "../config/delivery.ts";
import { signalFixesConfig, type SignalFixesConfig } from "../config/signal-fixes.ts";
import { getMeta, setMeta, tx, type Db } from "../db/db.ts";
import { appendEvent } from "../db/events.ts";
import { repoOf } from "../forge/github.ts";
import { checkRows, type FixRow } from "../leader/signal-fixes.ts";
import type { ScopeLens } from "../leader/scope.ts";
import { listProjects } from "../lifecycle/projects.ts";
import { readFixes, type FetchFn, type FixesRead } from "./client.ts";
import { KEY_LIFETIME_DAYS, KEY_WARN_DAYS, keyAgeDays, keyDaysLeft, readKey, type KeyFacts } from "./key.ts";

/**
 * The daemon's read of Signal's fixable vulnerabilities (docs/notes/2026-12-29-signal-s-fixable-yy.md),
 * on the upkeep loop (src/upkeep/upkeep.ts): at most every `[signal_fixes] interval_ms` (an hour), and
 * at once after the key file changes. Read only: nothing is filed yet. Plain code: each pass reads the
 * key file, decides from the last pass in `meta` whether a request is due, and settles the one
 * `signal_key` item to the key's state:
 *
 * - no key, or a key file Flowryn refuses (mode, owner, symlink, shape): no request; an item names the fix;
 * - 401 or 403: no request again until the key file's fingerprint changes; an item says why;
 * - 6 failed reads in a row (network, 5xx, bad JSON, over size, a redirect): an item, closed by a good read;
 * - 429: the next read waits for Retry-After as well as the hour; no item;
 * - a key 80 days old: an item to issue the next one.
 *
 * An item never reopens for the same state: one dismissed stays dismissed until the state changes.
 * The key is in no log line, event, item or meta value: only its fingerprint (8 hex of its SHA-256).
 */

export const SIGNAL_PASS_KIND = "signal_fix.pass";
export const SIGNAL_KEY_KIND = "signal_fix.key";
export const FAILURES_BEFORE_ITEM = 6;

const META = {
  refused: "signal_key_refused",
  lastPass: "signal_last_pass",
  lastRead: "signal_last_read",
  problem: "signal_key_problem",
} as const;

const SET_KEY = "flowryn signal key set (in your own terminal)";

export interface KeyRefusal {
  fingerprint: string;
  status: 401 | 403;
  at: number;
}

export interface LastPass {
  at: number;
  outcome: "read" | "refused" | "limited" | "failed";
  why: string | null;
  failures_in_row: number;
  /** A 429's Retry-After, as a time; 0 when none. */
  retry_at: number;
  /** The key the request used. */
  fingerprint: string;
}

export interface LastRead {
  at: number;
  rows: FixRow[];
  bad_shape: Record<string, number>;
  total: number | null;
  pulls_complete: boolean;
  pages: number;
  truncated: boolean;
}

type ProblemReason = "unreadable" | "refused" | "failing" | "expiring";

interface Problem {
  reason: ProblemReason;
  /** What tells one state of this reason from another (the refusal's words, the key's fingerprint); never the key. */
  identity: string;
  line: string;
}

interface RecordedProblem {
  reason: ProblemReason;
  identity: string;
  item: string;
}

export interface SignalPassReport {
  outcome: "off" | "no_key" | "waiting_for_new_key" | "not_due" | LastPass["outcome"];
  requested: boolean;
  /** The open signal_key item after the pass, or null. */
  item: string | null;
}

export interface SignalWatchDeps {
  db: Db;
  config(): FlowrynConfig;
  now(): number;
  log(message: string): void;
  /** Tests stand a fake Signal in; the daemon uses fetch. */
  fetch?: FetchFn;
}

function readJson<T>(db: Db, key: string): T | null {
  const value = getMeta(db, key);
  if (value === null || value === "") return null;
  try {
    return JSON.parse(value) as T;
  } catch {
    return null;
  }
}

function writeJson(db: Db, key: string, value: unknown): void {
  setMeta(db, key, value === null ? "" : JSON.stringify(value));
}

export function lastPass(db: Db): LastPass | null {
  return readJson<LastPass>(db, META.lastPass);
}

export function lastRead(db: Db): LastRead | null {
  return readJson<LastRead>(db, META.lastRead);
}

export function keyRefusal(db: Db): KeyRefusal | null {
  return readJson<KeyRefusal>(db, META.refused);
}

function unreadableProblem(refused: string, fix: string): Problem {
  return { reason: "unreadable", identity: refused, line: `Signal fixes cannot read Signal: ${refused}; ${fix}` };
}

function refusedProblem(refusal: KeyRefusal): Problem {
  return {
    reason: "refused",
    identity: refusal.fingerprint,
    line: `Signal refused the key (${refusal.status}): expired, revoked, outside its address list or missing items:read. Flowryn sends no request until the key changes: ${SET_KEY}`,
  };
}

function failingProblem(failures: number, why: string | null): Problem {
  return { reason: "failing", identity: "failing", line: `Signal fixes: ${failures} reads of Signal failed in a row (last: ${why ?? "unknown"}); flowryn signal fixes shows the last read` };
}

function expiringProblem(facts: KeyFacts, now: number): Problem | null {
  const age = keyAgeDays(facts.setAt, now);
  if (age < KEY_WARN_DAYS) return null;
  return { reason: "expiring", identity: facts.fingerprint, line: `The Signal key was set ${age} days ago (Signal keys last ${KEY_LIFETIME_DAYS}): issue the next key in Signal, then ${SET_KEY}` };
}

/** The key's state when no request settles it: failing reads first, else an old key. */
function standingProblem(last: LastPass | null, facts: KeyFacts, now: number): Problem | null {
  if (last && last.failures_in_row >= FAILURES_BEFORE_ITEM) return failingProblem(last.failures_in_row, last.why);
  return expiringProblem(facts, now);
}

export class SignalWatch {
  private readonly deps: SignalWatchDeps;

  constructor(deps: SignalWatchDeps) {
    this.deps = deps;
  }

  /** One pass: settle the key's item, and read Signal when a read is due. `stop` ends a read under way. */
  async pass(stop?: AbortSignal): Promise<SignalPassReport> {
    const { db } = this.deps;
    const now = this.deps.now();
    const settings = signalFixesConfig(this.deps.config());
    if (!settings) return { outcome: "off", requested: false, item: this.settle(null, "[signal_fixes] url is unset") };
    const key = readKey(this.deps.config().state_dir);
    if ("refused" in key) return { outcome: "no_key", requested: false, item: this.settle(unreadableProblem(key.refused, key.fix)) };
    const refusal = keyRefusal(db);
    let replaced = false;
    if (refusal) {
      if (refusal.fingerprint === key.facts.fingerprint) return { outcome: "waiting_for_new_key", requested: false, item: this.settle(refusedProblem(refusal)) };
      replaced = true;
      tx(db, () => {
        writeJson(db, META.refused, null);
        appendEvent(db, { source: "daemon", kind: SIGNAL_KEY_KIND, payload: { state: "replaced" }, ts: now });
      });
      this.deps.log("signal: the key file changed since Signal refused the key; reading Signal again");
    }
    const last = lastPass(db);
    if (!replaced && !this.due(last, key.facts, settings, now)) return { outcome: "not_due", requested: false, item: this.settle(standingProblem(last, key.facts, now)) };
    const read = await readFixes(settings.url, key.key, stop, this.deps.fetch, this.deps.now);
    if ("failed" in read && read.failed === "stopped") return { outcome: "not_due", requested: true, item: null };
    const recorded = this.record(read, last, key.facts);
    const problem = recorded.outcome === "refused" ? refusedProblem(keyRefusal(db)!) : standingProblem(recorded, key.facts, this.deps.now());
    return { outcome: recorded.outcome, requested: true, item: this.settle(problem) };
  }

  /** A read is due an interval after the last (and after a 429's Retry-After), or at once for a key not yet used. */
  private due(last: LastPass | null, facts: KeyFacts, settings: SignalFixesConfig, now: number): boolean {
    if (!last || last.fingerprint !== facts.fingerprint) return true;
    return now >= Math.max(last.at + settings.interval_ms, last.retry_at);
  }

  /** Record one read: the pass in meta, a good read's rows, a refusal, and one signal_fix.pass event of counts. */
  private record(read: FixesRead, previous: LastPass | null, facts: KeyFacts): LastPass {
    const { db } = this.deps;
    const now = this.deps.now();
    const failures = previous?.failures_in_row ?? 0;
    const base = { at: now, fingerprint: facts.fingerprint, retry_at: 0 };
    let pass: LastPass;
    let counts: Record<string, unknown>;
    let checked: ReturnType<typeof checkRows> | null = null;
    if ("rows" in read) {
      checked = checkRows(read.rows);
      pass = { ...base, outcome: "read", why: null, failures_in_row: 0 };
      const bad = Object.values(checked.bad_shape).reduce((sum, n) => sum + n, 0);
      counts = { rows: checked.rows.length, bad_shape: bad, total: read.total, pages: read.pages, pulls_complete: read.pullsComplete, truncated: read.truncated };
      this.deps.log(`signal: read ${checked.rows.length} rows in ${read.pages} page${read.pages === 1 ? "" : "s"}${bad > 0 ? `; ${bad} refused by shape (${Object.keys(checked.bad_shape).join(", ")})` : ""}${read.pullsComplete ? "" : "; Signal's pull-request listing was partial"}${read.truncated ? "; more pages than Flowryn reads" : ""}`);
    } else if ("refused" in read) {
      pass = { ...base, outcome: "refused", why: `Signal answered ${read.refused}`, failures_in_row: 0 };
      counts = { status: read.refused };
      this.deps.log(`signal: Signal refused the key (${read.refused}); no request until the key file changes`);
    } else if ("limited" in read) {
      pass = { ...base, outcome: "limited", why: "Signal answered 429", failures_in_row: failures, retry_at: read.limited === null ? 0 : now + read.limited };
      counts = { retry_after_ms: read.limited };
      this.deps.log(`signal: Signal asked Flowryn to wait (429${read.limited === null ? "" : `, ${Math.ceil(read.limited / 1000)} s`}); the next read waits for it`);
    } else {
      pass = { ...base, outcome: "failed", why: read.failed, failures_in_row: failures + 1 };
      counts = { why: read.failed, failures_in_row: failures + 1 };
      this.deps.log(`signal: reading Signal failed (${read.failed}); ${failures + 1} in a row`);
    }
    tx(db, () => {
      writeJson(db, META.lastPass, pass);
      if (checked && "rows" in read) writeJson(db, META.lastRead, { at: now, rows: checked.rows, bad_shape: checked.bad_shape, total: read.total, pulls_complete: read.pullsComplete, pages: read.pages, truncated: read.truncated } satisfies LastRead);
      if ("refused" in read) {
        writeJson(db, META.refused, { fingerprint: facts.fingerprint, status: read.refused, at: now } satisfies KeyRefusal);
        appendEvent(db, { source: "daemon", kind: SIGNAL_KEY_KIND, payload: { state: "refused", status: read.refused }, ts: now });
      }
      appendEvent(db, { source: "daemon", kind: SIGNAL_PASS_KIND, payload: { outcome: pass.outcome, ...counts }, ts: now });
    });
    return pass;
  }

  /**
   * Bring the one signal_key item to `problem`: nothing when it is the state already recorded (an
   * item you dismissed stays dismissed), else the old item resolved and, for a problem, a new one.
   * Returns the open item, or null.
   */
  private settle(problem: Problem | null, clearedBy = "Signal read again"): string | null {
    const { db } = this.deps;
    const now = this.deps.now();
    const recorded = readJson<RecordedProblem>(db, META.problem);
    if (!problem && !recorded) return null;
    if (problem && recorded && recorded.reason === problem.reason && recorded.identity === problem.identity) return this.openOrNull(recorded.item);
    return tx(db, () => {
      if (recorded) resolveItem(db, recorded.item, problem ? `superseded: ${problem.reason}` : clearedBy, now);
      if (!problem) {
        writeJson(db, META.problem, null);
        appendEvent(db, { source: "daemon", kind: SIGNAL_KEY_KIND, payload: { problem: null, was: recorded!.reason }, ts: now });
        return null;
      }
      const event = appendEvent(db, { source: "daemon", kind: SIGNAL_KEY_KIND, payload: { problem: problem.reason }, ts: now });
      const item = openItem(db, { kind: "signal_key", eventSeq: event.seq, line: problem.line, now });
      writeJson(db, META.problem, { reason: problem.reason, identity: problem.identity, item } satisfies RecordedProblem);
      this.deps.log(`signal: ${problem.line} (${item})`);
      return item;
    });
  }

  private openOrNull(item: string): string | null {
    const row = this.deps.db.query("SELECT 1 FROM items WHERE id = ?1 AND state IN ('open','presented')").get(item);
    return row ? item : null;
  }
}

/** A row as `flowryn signal fixes` lists it. */
export interface ShownFix {
  repo: string;
  package: string;
  ecosystem: string;
  from: string;
  to: string;
  distance: string;
  severity: string;
  advisories: string;
  fix_pr: string;
  first_seen: string;
}

function shownFix(row: FixRow): ShownFix {
  return {
    repo: row.repo,
    package: row.package,
    ecosystem: row.ecosystem,
    from: row.versions.join(" "),
    to: row.min_safe,
    distance: row.distance,
    severity: row.severity,
    advisories: `${row.advisories.join(" ")}${row.advisories_more > 0 ? ` +${row.advisories_more}` : ""}`,
    fix_pr: row.fix_pr ? `#${row.fix_pr.number}` : "-",
    first_seen: row.first_seen,
  };
}

/** The owner/name a project's repo_url names on GitHub, lower-cased; null for one that names none. */
export function projectRepo(repoUrl: string, webUrl: string): string | null {
  const ref = repoOf(repoUrl, webUrl);
  return ref ? `${ref.owner}/${ref.repo}`.toLowerCase() : null;
}

/** A restricted caller sees the rows of repositories its scope's projects hold; everyone else sees all. */
function visibleRows(db: Db, config: FlowrynConfig, lens: ScopeLens, rows: FixRow[]): FixRow[] {
  if (!lens.restricted) return rows;
  const webUrl = githubConfig(config).web_url;
  const seen = new Set(listProjects(db).filter((p) => lens.project(p.id)).map((p) => projectRepo(p.repo_url, webUrl)).filter((r): r is string => r !== null));
  return rows.filter((row) => seen.has(row.repo.toLowerCase()));
}

/** The key's state in words a leader may see: never its letters. */
function keyState(db: Db, config: FlowrynConfig): string {
  const key = readKey(config.state_dir);
  if ("refused" in key) return `${key.refused}; ${key.fix}`;
  const refusal = keyRefusal(db);
  if (refusal && refusal.fingerprint === key.facts.fingerprint) return `refused by Signal (${refusal.status}) on ${new Date(refusal.at).toISOString()}; ${SET_KEY}`;
  return "set";
}

/** `flowryn signal fixes`: the last read and the key's state. Pure reads (the key file's stat and the database). */
export function signalFixesReport(db: Db, config: FlowrynConfig, now: number, lens: ScopeLens): Record<string, unknown> {
  const settings = signalFixesConfig(config);
  if (!settings) return { state: "off: [signal_fixes] url is unset" };
  const pass = lastPass(db);
  const read = lastRead(db);
  const rows = read ? visibleRows(db, config, lens, read.rows) : [];
  const nextAt = pass ? Math.max(pass.at + settings.interval_ms, pass.retry_at) : now;
  return {
    state: "on (read only: nothing is filed yet)",
    url: settings.url,
    key: keyState(db, config),
    last_pass: pass ? { at: new Date(pass.at).toISOString(), outcome: pass.outcome, why: pass.why ?? "-", failures_in_row: pass.failures_in_row } : "none yet",
    next_read: new Date(Math.max(nextAt, now)).toISOString(),
    last_read: read
      ? { at: new Date(read.at).toISOString(), rows: read.rows.length, shown: rows.length, bad_shape: read.bad_shape, total: read.total ?? "-", pulls_complete: read.pulls_complete, pages: read.pages, truncated: read.truncated }
      : "none yet",
    rows: rows.map(shownFix),
  };
}

/** `flowryn signal key show`: your terminal only. The last four letters, when it was set, days left, and whether it is refused. */
export function signalKeyReport(db: Db, config: FlowrynConfig, now: number): Record<string, unknown> {
  const key = readKey(config.state_dir);
  if ("refused" in key) return { key: key.refused, fix: key.fix };
  const refusal = keyRefusal(db);
  const refused = refusal && refusal.fingerprint === key.facts.fingerprint ? `yes: Signal answered ${refusal.status} on ${new Date(refusal.at).toISOString()}` : "no";
  return {
    key: `sigsvc_…${key.facts.last4}`,
    set_on: new Date(key.facts.setAt).toISOString().slice(0, 10),
    days_left: keyDaysLeft(key.facts.setAt, now),
    lifetime: `${KEY_LIFETIME_DAYS} days (assumed)`,
    refused_by_signal: refused,
  };
}
