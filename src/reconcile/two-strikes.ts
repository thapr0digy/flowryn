import { openItem } from "../attention/items.ts";
import type { Db } from "../db/db.ts";
import { appendEvent } from "../db/events.ts";
import { signatureLabel } from "../forge/failure-signature.ts";
import type { Delivered } from "../lifecycle/delivery.ts";
import { heldBy, holdRun, releaseRun } from "../lifecycle/hold.ts";
import { PREMISE_QUESTION } from "../lifecycle/premise.ts";
import { getRunWithPolicy, type RunWithPolicy } from "../lifecycle/runs.ts";
import { workerSlot } from "../sched/pools.ts";
import { redForSharedAt } from "./shared-failures.ts";

/**
 * Two strikes for a delivered PR's checks (docs/notes/2026-12-14-two-strikes-the-ez.md): when the checks of two PR
 * heads in a row fail the same way (the same red checks, each with the same failure signature,
 * src/forge/failure-signature.ts), another try would repeat it. The run is held (a daemon hold, as a shared failure's
 * is) with one failed_twice item naming both heads, instead of a checks_red item the leader would send back again.
 * The leader's `flowryn decline` lifts it with its words for a different approach; a green read lifts it with nothing
 * to redo. Plain matching over what the shared-failure reader already records; no model.
 */

/** Who a two-strikes hold is recorded by (`run.held`'s `by`), so a decline or a green read knows the hold is this rule's. */
export const TWO_STRIKES_BY = "two-strikes";
export const CHECKS_TWICE_EVENT = "pr.checks_twice";
/** The kind of the shared-failure reader's per-head record of a PR's red-check signatures (src/reconcile/shared-failures.ts). */
const FAILURES_EVENT = "pr.check_failures";
const LABEL_CHARS = 100;

interface SignedCheck {
  check: string;
  key: string;
  lines: string[];
}

/** One red head of the PR and its signed red checks, sorted by check name. */
export interface Strike {
  head: string;
  checks: SignedCheck[];
}

function linesOf(json: string): string[] {
  try {
    const parsed = JSON.parse(json) as unknown;
    return Array.isArray(parsed) ? parsed.filter((l): l is string => typeof l === "string") : [];
  } catch {
    return [];
  }
}

/** The red checks at this head with their recorded signatures, or null when any red check has none (not comparable). */
function signedAt(db: Db, prUrl: string, head: string, red: readonly string[]): Strike | null {
  if (red.length === 0) return null;
  const rows = db.query("SELECT check_name, failure_key, lines FROM check_failures WHERE source = ?1 AND head_sha = ?2").all(prUrl, head) as { check_name: string; failure_key: string; lines: string }[];
  const byCheck = new Map(rows.map((r) => [r.check_name, r]));
  const checks: SignedCheck[] = [];
  for (const name of [...new Set(red)].toSorted()) {
    const row = byCheck.get(name);
    if (!row) return null;
    checks.push({ check: name, key: row.failure_key, lines: linesOf(row.lines) });
  }
  return { head, checks };
}

/**
 * The PR's newest recorded red head before `head`, as `{check, key}` pairs, or null when its newest record is a green
 * read (no failures) or any of its red checks had no signature (not comparable, as signedAt). The record is that head's
 * last read, which may still have had checks pending: one that would have failed there is not known.
 */
function previousRed(db: Db, runId: string, prUrl: string, head: string): { head: string; keys: { check: string; key: string }[] } | null {
  const row = db
    .query(`SELECT payload FROM events WHERE run_id = ?1 AND kind = '${FAILURES_EVENT}' AND json_extract(payload, '$.pr') = ?2 AND json_extract(payload, '$.head') IS NOT ?3 ORDER BY seq DESC LIMIT 1`)
    .get(runId, prUrl, head) as { payload: string } | null;
  if (!row) return null;
  const p = JSON.parse(row.payload) as { head?: unknown; red?: unknown; failures?: unknown };
  if (typeof p.head !== "string" || !Array.isArray(p.red) || !Array.isArray(p.failures) || p.failures.length === 0) return null;
  const keys = (p.failures as { check?: unknown; key?: unknown }[]).filter((f) => typeof f.check === "string" && typeof f.key === "string") as { check: string; key: string }[];
  const signed = new Set(keys.map((k) => k.check));
  return keys.length === p.failures.length && p.red.every((name) => signed.has(name)) ? { head: p.head, keys } : null;
}

const keyOf = (c: { check: string; key: string }): string => `${c.check}\n${c.key}`;

/**
 * The two strikes when this red read at `head` repeats the PR's previous red head exactly: no check here is still
 * pending (an early red read may not be the head's whole failure), every red check here is signed, the previous record is red (no green read between) and not main's shared failure, the two `{check, key}` sets
 * are equal, and this head is not the daemon's own carry of that head (a clean merge of main is not a second try).
 * Null otherwise: the red is handled as before. Reads only.
 */
export function sameRedTwice(db: Db, run: Pick<RunWithPolicy, "id">, prUrl: string, head: string, red: readonly string[], pending: readonly string[], delivered: Pick<Delivered, "head" | "carriedFrom">): { previous: string; current: Strike } | null {
  if (pending.length > 0) return null;
  const current = signedAt(db, prUrl, head, red);
  if (!current) return null;
  const previous = previousRed(db, run.id, prUrl, head);
  // A head red on main's shared failure was not the worker's strike (src/reconcile/shared-failures.ts handles those).
  if (!previous || redForSharedAt(db, run.id, previous.head)) return null;
  if (delivered.head === head && delivered.carriedFrom === previous.head) return null;
  const before = new Set(previous.keys.map(keyOf));
  if (before.size !== current.checks.length || !current.checks.every((c) => before.has(keyOf(c)))) return null;
  return { previous: previous.head, current };
}

/**
 * Hold the run on its second identical red: the pr.checks_twice event, a daemon hold (a worker still in its slot is
 * steered to stop; a retired one gets nothing), and one failed_twice item with both heads and the failing lines. The
 * hold settles any open checks_red. Call inside a transaction, on a run that is not held.
 */
export function holdTwice(db: Db, run: RunWithPolicy, prUrl: string, strikes: { previous: string; current: Strike }, title: string, now: number): void {
  const { previous, current } = strikes;
  const [first, second] = [previous.slice(0, 8), current.head.slice(0, 8)];
  const names = current.checks.map((c) => c.check);
  const event = appendEvent(db, {
    source: "github",
    kind: CHECKS_TWICE_EVENT,
    runId: run.id,
    taskId: run.task_id,
    payload: { pr: prUrl, heads: [previous, current.head], failures: current.checks.map((c) => ({ check: c.check, key: c.key })) },
    ts: now,
  });
  const live = run.liveness !== "dead" && workerSlot(db, run.id) !== null;
  holdRun(db, run, `its PR checks failed the same way at ${first} and ${second} (${names.join(", ")}): another try would repeat it`, TWO_STRIKES_BY, now, { steer: live });
  const labels = current.checks.map((c) => signatureLabel(c, LABEL_CHARS)).join("; ");
  openItem(db, {
    kind: "failed_twice",
    eventSeq: event.seq,
    taskId: run.task_id,
    runId: run.id,
    line: `PR checks failed the same way twice (at ${first}, then ${second}; ${PREMISE_QUESTION}): ${title} (${run.project_id}): ${labels}; held: flowryn decline ${run.task_id} --body-file - with a different approach (lifts the hold), or flowryn cancel ${run.task_id}`,
    now,
  });
}

/** Whether the run is held now by the two-strikes rule. */
export function heldTwice(db: Db, run: { id: string; held_at: number | null }): boolean {
  return run.held_at !== null && heldBy(db, run.id) === TWO_STRIKES_BY;
}

/**
 * Lift a two-strikes hold, for a green read (a re-run passed: nothing to redo) or the leader's decline (its words go to
 * the worker through the send-back). Does nothing for a run not held by the rule. Call inside a transaction.
 */
export function liftTwice(db: Db, runId: string, why: string, by: string, now: number): void {
  const run = getRunWithPolicy(db, runId);
  if (!run || !heldTwice(db, run)) return;
  releaseRun(db, run, why, by, now, { steer: false });
}
