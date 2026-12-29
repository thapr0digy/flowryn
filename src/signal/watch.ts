import { findOpenItem, openItem, resolveItem } from "../attention/items.ts";
import type { FlowrynConfig } from "../config/config.ts";
import { githubConfig } from "../config/delivery.ts";
import { signalFixesConfig, type SignalFixesConfig } from "../config/signal-fixes.ts";
import { getMeta, setMeta, tx, type Db } from "../db/db.ts";
import { appendEvent } from "../db/events.ts";
import { checkRows, pickShips, pullsUnread, type FixRow, type FixShip } from "../leader/signal-fixes.ts";
import type { ScopeLens } from "../leader/scope.ts";
import { projectRepo } from "../lifecycle/delivery.ts";
import { listProjects } from "../lifecycle/projects.ts";
import { readFixes, type FetchFn, type FixesRead } from "./client.ts";
import { fileSignalFixes, ruleInput } from "./fixes.ts";
import { KEY_LIFETIME_DAYS, KEY_WARN_DAYS, keyAgeDays, keyDaysLeft, readKey, SET_FIX, type KeyFacts } from "./key.ts";

/**
 * The daemon's read of Signal's fixable vulnerabilities (docs/notes/2026-12-29-signal-s-fixable-yy.md),
 * on the upkeep loop (src/upkeep/upkeep.ts): at most hourly (READ_INTERVAL_MS), and
 * at once after the key file or `[signal_fixes] url` changes. After a good read, src/signal/fixes.ts files
 * what the rule picks and settles the outside and stuck items. Plain code: each pass reads the
 * key file, decides from the last pass in `meta` whether a request is due, and settles the one
 * `signal_key` item to the key's state:
 *
 * - no key, or a key file Flowryn refuses (mode, owner, symlink, shape): no request; an item names the fix;
 * - 401 or 403: no request again until the key file is rewritten (the same key counts: what Signal refused
 *   may have been fixed there) or the url changes; an item says why;
 * - 6 failed reads in a row (network, 5xx, bad JSON, over size, a redirect): an item, closed by a good read;
 * - 429: the next read waits for Retry-After as well as the hour; no item;
 * - a key 80 days old: an item to issue the next one.
 *
 * An item never reopens for the same state: one dismissed stays dismissed until the state changes, and one
 * dismissed for a refusal or an old key stays so when another problem came and went (OUTLASTS_OTHERS).
 * The key is in no log line, event, item or meta value: only its fingerprint (8 hex of its SHA-256).
 */

export const SIGNAL_PASS_KIND = "signal_fix.pass";
export const SIGNAL_KEY_KIND = "signal_fix.key";
export const FAILURES_BEFORE_ITEM = 6;
/** Signal rescans dependencies hourly, so a read more often finds nothing new. */
export const READ_INTERVAL_MS = 3_600_000;

/** The next read: an hour after the last, and not before a 429's Retry-After. */
function nextReadAt(last: LastPass): number {
  return Math.max(last.at + READ_INTERVAL_MS, last.retry_at);
}

const META = {
  refused: "signal_key_refused",
  lastPass: "signal_last_pass",
  lastRead: "signal_last_read",
  problem: "signal_key_problem",
} as const;

/** What a request was made with: a change in any of it is a reason to read again at once. */
interface Access {
  /** The key the request used. */
  fingerprint: string;
  /** When its file was written: the same key saved again is a change. */
  key_set_at: number;
  url: string;
}

function accessOf(facts: KeyFacts, url: string): Access {
  return { fingerprint: facts.fingerprint, key_set_at: facts.setAt, url };
}

function sameAccess(a: Access, b: Access): boolean {
  return a.fingerprint === b.fingerprint && a.key_set_at === b.key_set_at && a.url === b.url;
}

export interface KeyRefusal extends Access {
  status: 401 | 403;
  at: number;
}

export interface LastPass extends Access {
  at: number;
  outcome: "read" | "refused" | "limited" | "failed";
  why: string | null;
  failures_in_row: number;
  /** A 429's Retry-After, as a time; 0 when none. */
  retry_at: number;
}

export interface LastRead {
  at: number;
  rows: FixRow[];
  bad_shape: Record<string, number>;
  total: number | null;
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

interface ProblemLog {
  current: RecordedProblem | null;
  /** The last problem of each OUTLASTS_OTHERS reason an item opened for. */
  opened: Partial<Record<ProblemReason, RecordedProblem>>;
}

/** Reasons whose identity (this refusal, this key) is one fact however often another problem interrupts it; the others are new each time. */
const OUTLASTS_OTHERS: ReadonlySet<ProblemReason> = new Set(["refused", "expiring"]);

/** What ended each problem, as its item's resolution. */
const CLEARED_BY: Record<ProblemReason, string> = {
  unreadable: "the key file is readable again",
  refused: "the key file or [signal_fixes] url changed",
  failing: "Signal read again",
  expiring: "the key file was written again",
};

export interface SignalPassReport {
  outcome: "off" | "no_key" | "waiting_for_new_key" | "not_due" | LastPass["outcome"];
  requested: boolean;
  /** The open signal_key item after the pass, or null. */
  item: string | null;
  /** The tasks this pass filed (src/signal/fixes.ts), when any. */
  filed?: string[];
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

type ReadPlan =
  | { state: "unreadable"; refused: string; fix: string }
  | { state: "refused"; refusal: KeyRefusal }
  /** `changed`: the key file or the url changed since Signal refused the key. */
  | { state: "scheduled"; at: number; key: string; facts: KeyFacts; last: LastPass | null; changed: boolean };

/** When Signal is next read, or why it is not: what a pass acts on and `flowryn signal fixes` shows. */
function planRead(db: Db, stateDir: string, url: string, now: number): ReadPlan {
  const key = readKey(stateDir);
  if ("refused" in key) return { state: "unreadable", ...key };
  const access = accessOf(key.facts, url);
  const refusal = keyRefusal(db);
  if (refusal && sameAccess(refusal, access)) return { state: "refused", refusal };
  const last = lastPass(db);
  const at = !refusal && last && sameAccess(last, access) ? nextReadAt(last) : now;
  return { state: "scheduled", at, ...key, last, changed: refusal !== null };
}

function unreadableProblem(refused: string, fix: string): Problem {
  return { reason: "unreadable", identity: refused, line: `Signal fixes cannot read Signal: ${refused}; ${fix}` };
}

function refusedProblem(refusal: KeyRefusal): Problem {
  return {
    reason: "refused",
    identity: String(refusal.at),
    line: `Signal refused the key (${refusal.status}): expired, revoked, outside its address list or missing items:read. Flowryn sends no request until the key is set again (the same key counts) or [signal_fixes] url changes: ${SET_FIX}`,
  };
}

function failingProblem(failures: number, why: string | null): Problem {
  return { reason: "failing", identity: "failing", line: `Signal fixes: ${failures} reads of Signal failed in a row (last: ${why ?? "unknown"}); flowryn signal fixes shows the last read` };
}

/** What to do about a key old enough to replace, or null for a younger one. */
function expiringWords(facts: KeyFacts, now: number): string | null {
  const age = keyAgeDays(facts.setAt, now);
  return age < KEY_WARN_DAYS ? null : `set ${age} days ago (Signal keys last ${KEY_LIFETIME_DAYS}): issue the next key in Signal, then ${SET_FIX}`;
}

function expiringProblem(facts: KeyFacts, now: number): Problem | null {
  const words = expiringWords(facts, now);
  return words === null ? null : { reason: "expiring", identity: facts.fingerprint, line: `The Signal key was ${words}` };
}

/** The key's state when no request settles it: failing reads first, else an old key. */
function standingProblem(last: LastPass | null, facts: KeyFacts, now: number): Problem | null {
  if (last && last.failures_in_row >= FAILURES_BEFORE_ITEM) return failingProblem(last.failures_in_row, last.why);
  return expiringProblem(facts, now);
}

/** `before` when it is this same problem and you dismissed its item; one only superseded opens again. */
function dismissedBefore(db: Db, before: RecordedProblem | undefined, problem: Problem): RecordedProblem | null {
  if (!before || before.identity !== problem.identity) return null;
  const item = db.query("SELECT state FROM items WHERE id = ?1").get(before.item) as { state: string } | null;
  return item?.state === "dismissed" ? before : null;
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
    const plan = planRead(db, this.deps.config().state_dir, settings.url, now);
    if (plan.state === "unreadable") return { outcome: "no_key", requested: false, item: this.settle(unreadableProblem(plan.refused, plan.fix)) };
    if (plan.state === "refused") return { outcome: "waiting_for_new_key", requested: false, item: this.settle(refusedProblem(plan.refusal)) };
    const { facts, last } = plan;
    if (plan.changed) {
      tx(db, () => {
        writeJson(db, META.refused, null);
        appendEvent(db, { source: "daemon", kind: SIGNAL_KEY_KIND, payload: { state: "replaced" }, ts: now });
      });
      this.deps.log("signal: the key file or [signal_fixes] url changed since Signal refused the key; reading Signal again");
    }
    if (now < plan.at) return { outcome: "not_due", requested: false, item: this.settle(standingProblem(last, facts, now)) };
    const read = await readFixes(settings.url, plan.key, stop, this.deps.fetch, this.deps.now);
    if ("failed" in read && read.failed === "stopped") return { outcome: "not_due", requested: true, item: null };
    const recorded = this.record(read, last, accessOf(facts, settings.url));
    const problem = recorded.outcome === "refused" ? refusedProblem(keyRefusal(db)!) : standingProblem(recorded, facts, this.deps.now());
    const item = this.settle(problem);
    const filed = recorded.outcome === "read" ? fileSignalFixes(db, this.deps.config(), settings, lastRead(db)!.rows, this.deps.now(), this.deps.log).filed : [];
    return { outcome: recorded.outcome, requested: true, item, ...(filed.length > 0 ? { filed } : {}) };
  }

  /** Record one read: the pass in meta, a good read's rows, a refusal, and one signal_fix.pass event of counts. */
  private record(read: FixesRead, previous: LastPass | null, access: Access): LastPass {
    const { db } = this.deps;
    const now = this.deps.now();
    const failures = previous?.failures_in_row ?? 0;
    const base = { ...access, at: now, retry_at: 0 };
    let pass: LastPass;
    let counts: Record<string, unknown>;
    let checked: ReturnType<typeof checkRows> | null = null;
    if ("rows" in read) {
      checked = checkRows(read.rows);
      pass = { ...base, outcome: "read", why: null, failures_in_row: 0 };
      const bad = Object.values(checked.bad_shape).reduce((sum, n) => sum + n, 0);
      const unread = pullsUnread(checked.rows);
      counts = { rows: checked.rows.length, bad_shape: bad, total: read.total, pages: read.pages, pulls_unread: unread, truncated: read.truncated };
      this.deps.log(`signal: read ${checked.rows.length} rows in ${read.pages} page${read.pages === 1 ? "" : "s"}${bad > 0 ? `; ${bad} refused by shape (${Object.keys(checked.bad_shape).join(", ")})` : ""}${unread > 0 ? `; Signal did not read every open pull request of ${unread} repositor${unread === 1 ? "y" : "ies"}` : ""}${read.truncated ? "; more pages than Flowryn reads" : ""}`);
    } else if ("refused" in read) {
      pass = { ...base, outcome: "refused", why: `Signal answered ${read.refused}`, failures_in_row: 0 };
      counts = { status: read.refused };
      this.deps.log(`signal: Signal refused the key (${read.refused}); no request until the key file or [signal_fixes] url changes`);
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
      if (checked && "rows" in read) writeJson(db, META.lastRead, { at: now, rows: checked.rows, bad_shape: checked.bad_shape, total: read.total, pages: read.pages, truncated: read.truncated } satisfies LastRead);
      if ("refused" in read) {
        writeJson(db, META.refused, { ...access, status: read.refused, at: now } satisfies KeyRefusal);
        appendEvent(db, { source: "daemon", kind: SIGNAL_KEY_KIND, payload: { state: "refused", status: read.refused }, ts: now });
      }
      appendEvent(db, { source: "daemon", kind: SIGNAL_PASS_KIND, payload: { outcome: pass.outcome, ...counts }, ts: now });
    });
    return pass;
  }

  /**
   * Bring the one signal_key item to `problem`: nothing when it is the state already recorded (an
   * item you dismissed stays dismissed), else the old item resolved and, for a problem you have not
   * dismissed before (dismissedBefore), a new one. `clearedBy` replaces the old problem's own ending
   * (CLEARED_BY). Returns the open item, or null.
   */
  private settle(problem: Problem | null, clearedBy?: string): string | null {
    const { db } = this.deps;
    const now = this.deps.now();
    const { current: recorded, opened } = readJson<ProblemLog>(db, META.problem) ?? { current: null, opened: {} };
    if (!problem && !recorded) return null;
    if (problem && recorded && recorded.reason === problem.reason && recorded.identity === problem.identity) return findOpenItem(db, "signal_key", null)?.id ?? null;
    return tx(db, () => {
      const dismissed = problem ? dismissedBefore(db, opened[problem.reason], problem) : null;
      if (!problem || dismissed) {
        writeJson(db, META.problem, { current: dismissed, opened } satisfies ProblemLog);
        if (recorded) {
          resolveItem(db, recorded.item, clearedBy ?? CLEARED_BY[recorded.reason], now);
          appendEvent(db, { source: "daemon", kind: SIGNAL_KEY_KIND, payload: { problem: null, was: recorded.reason }, ts: now });
        }
        return null;
      }
      if (recorded) resolveItem(db, recorded.item, `superseded: ${problem.reason}`, now);
      const event = appendEvent(db, { source: "daemon", kind: SIGNAL_KEY_KIND, payload: { problem: problem.reason }, ts: now });
      const item = openItem(db, { kind: "signal_key", eventSeq: event.seq, line: problem.line, now });
      const current: RecordedProblem = { reason: problem.reason, identity: problem.identity, item };
      writeJson(db, META.problem, { current, opened: OUTLASTS_OTHERS.has(problem.reason) ? { ...opened, [problem.reason]: current } : opened } satisfies ProblemLog);
      this.deps.log(`signal: ${problem.line} (${item})`);
      return item;
    });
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
  /** What the next pass does with the row: `file`, or the reason it skips it. */
  next: string;
}

function shownFix(row: FixRow, next: string): ShownFix {
  return {
    repo: row.repo,
    package: row.package,
    ecosystem: row.ecosystem,
    from: row.versions.join(" "),
    to: row.min_safe,
    distance: row.distance,
    severity: row.severity,
    advisories: [...row.advisories, ...(row.advisories_more > 0 ? [`+${row.advisories_more}`] : [])].join(" ") || "-",
    fix_pr: row.fix_pr ? `#${row.fix_pr.number}` : row.pulls_read ? "-" : "pulls_unread",
    first_seen: row.first_seen,
    next,
  };
}

/** Whether the caller may see a repository's rows: a restricted caller only those its scope's projects hold (owner/name, any case). */
function repoLens(db: Db, config: FlowrynConfig, lens: ScopeLens): (repo: string) => boolean {
  if (!lens.restricted) return () => true;
  const webUrl = githubConfig(config).web_url;
  const seen = new Set<string>();
  for (const project of listProjects(db)) {
    const ref = lens.project(project.id) ? projectRepo(project, webUrl) : null;
    if (ref) seen.add(`${ref.owner}/${ref.repo}`.toLowerCase());
  }
  return (repo) => seen.has(repo.toLowerCase());
}

function shownShip(ship: FixShip): Record<string, unknown> {
  return { project: ship.project, repo: ship.repo, major: ship.major, packages: ship.packages.map((p) => `${p.package} ${p.from.join(" ")} -> ${p.to}`) };
}

/** What the rule would do with the last read, as the caller may see it: ships, held ships, skips by reason, outside repositories and stuck ships. */
function previewOf(db: Db, config: FlowrynConfig, settings: SignalFixesConfig, rows: FixRow[], now: number, visible: (repo: string) => boolean, lens: ScopeLens): { next: Map<FixRow, string>; view: Record<string, unknown> } {
  const picked = pickShips(rows, ruleInput(db, config, settings, now));
  const next = new Map<FixRow, string>(picked.skipped.map((s) => [s.row, s.reason]));
  for (const ship of picked.ships) for (const pkg of ship.packages) for (const row of pkg.rows) next.set(row, "file");
  const skipped: Record<string, number> = {};
  for (const s of picked.skipped) if (visible(s.row.repo)) skipped[s.reason] = (skipped[s.reason] ?? 0) + 1;
  return {
    next,
    view: {
      daily_cap: settings.daily_cap,
      cap_left: picked.cap_left + picked.ships.length,
      would_file: picked.ships.filter((s) => visible(s.repo)).map(shownShip),
      over_cap: picked.held.filter((s) => visible(s.repo)).map(shownShip),
      skipped,
      outside: picked.outside.filter((o) => visible(o.repo)).map((o) => `${o.repo} (${o.reason})`),
      stuck: picked.stuck.filter((s) => lens.project(s.project)).map((s) => `${s.task} (${s.project}): ${s.packages.join(", ")}`),
    },
  };
}

/** The key's state in words a leader may see: never its letters. */
function keyState(plan: ReadPlan, now: number): string {
  if (plan.state === "unreadable") return `unreadable: ${plan.refused}; ${plan.fix}`;
  if (plan.state === "refused") return `refused by Signal: ${plan.refusal.status} on ${new Date(plan.refusal.at).toISOString()}; ${SET_FIX}`;
  return expiringWords(plan.facts, now) ?? "set";
}

function nextRead(plan: ReadPlan, now: number): string {
  if (plan.state === "unreadable") return "none until Flowryn can read the key";
  if (plan.state === "refused") return "none until the key is set again or [signal_fixes] url changes";
  return new Date(Math.max(plan.at, now)).toISOString();
}

/** `flowryn signal fixes`: the last read and the key's state. Pure reads (the key file's stat and the database). */
export function signalFixesReport(db: Db, config: FlowrynConfig, now: number, lens: ScopeLens): Record<string, unknown> {
  const settings = signalFixesConfig(config);
  if (!settings) return { state: "off: [signal_fixes] url is unset" };
  const pass = lastPass(db);
  const read = lastRead(db);
  const visible = repoLens(db, config, lens);
  const rows = read ? read.rows.filter((row) => visible(row.repo)) : [];
  const preview = read ? previewOf(db, config, settings, read.rows, now, visible, lens) : null;
  const plan = planRead(db, config.state_dir, settings.url, now);
  const notShown = read ? read.rows.length - rows.length : 0;
  return {
    state: settings.daily_cap === 0 ? "on (daily_cap 0: read and previewed, nothing is filed)" : "on",
    url: settings.url,
    key: keyState(plan, now),
    last_pass: pass ? { at: new Date(pass.at).toISOString(), outcome: pass.outcome, why: pass.why ?? "-", failures_in_row: pass.failures_in_row } : "none yet",
    next_read: nextRead(plan, now),
    last_read: read
      ? { at: new Date(read.at).toISOString(), rows: read.rows.length, shown: rows.length, bad_shape: read.bad_shape, total: read.total ?? "-", pulls_unread: pullsUnread(read.rows), pages: read.pages, truncated: read.truncated }
      : "none yet",
    next_pass: preview ? { ...preview.view, ...(notShown > 0 ? { not_shown: `${notShown} rows not shown` } : {}) } : "none yet: no good read",
    rows: rows.map((row) => shownFix(row, preview?.next.get(row) ?? "-")),
  };
}

/** `flowryn signal key show`: your terminal only. The last four letters, when it was set, days left, and whether it is refused. */
export function signalKeyReport(db: Db, config: FlowrynConfig, now: number): Record<string, unknown> {
  const key = readKey(config.state_dir);
  if ("refused" in key) return { key: key.refused, fix: key.fix };
  const url = signalFixesConfig(config)?.url;
  const refusal = keyRefusal(db);
  const refused = refusal && url && sameAccess(refusal, accessOf(key.facts, url)) ? `yes: Signal answered ${refusal.status} on ${new Date(refusal.at).toISOString()}` : "no";
  return {
    key: `sigsvc_…${key.facts.last4}`,
    set_on: new Date(key.facts.setAt).toISOString().slice(0, 10),
    days_left: keyDaysLeft(key.facts.setAt, now),
    lifetime: `${KEY_LIFETIME_DAYS} days (assumed)`,
    refused_by_signal: refused,
  };
}
