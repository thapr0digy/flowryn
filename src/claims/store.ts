import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { isUnder } from "../runtime/paths.ts";
import { FlowrynError } from "../api/errors.ts";
import { getMeta, setMeta, type Db } from "../db/db.ts";
import { appendEvent } from "../db/events.ts";
import { isRecord } from "../util/record.ts";
import { sanitizeLine } from "../util/sanitize.ts";
import type { CarriedClaim, CarriedSource } from "./carried.ts";
import { extractClaims, MAX_CLAIM_CHARS, type ClaimSource } from "./extract.ts";
import type { ReviewClaims } from "./review-findings.ts";

/**
 * A verifier stage's record (docs/notes/2026-11-28-phase-adversarial-verifi-7e.md): a round per entry into the
 * stage, its claims frozen from the brief when it is created, then judged by the verifier's claims file. Plain
 * code checks the file and decides the outcome. Every change appends an event in its transaction; call each
 * mutation inside one.
 */

export type ClaimRoundState = "open" | "passed" | "failed" | "untested" | "cancelled";
export const VERDICTS = ["pass", "fail", "untestable"] as const;
export type Verdict = (typeof VERDICTS)[number];

export interface Evidence {
  path: string;
  bytes: number;
  sha256: string;
}

export interface Claim {
  id: string;
  source: ClaimSource | CarriedSource | "review-panel" | "derived";
  text: string;
  /** A review finding's place and whole trigger, which its text cuts short. */
  file?: string;
  line?: number | null;
  trigger?: string;
  verdict?: Verdict;
  how?: string;
  why?: string;
  evidence?: Evidence[];
}

export interface ClaimRoundRow {
  id: string;
  run_id: string;
  task_id: string;
  stage: string;
  round_no: number;
  state: ClaimRoundState;
  head_sha: string | null;
  /** SHA-256 of the tracked changes (`git diff HEAD`) already in the worktree when the verifier started. */
  tree_sha: string | null;
  /** JSON Claim[]: frozen at creation, judged at settle. */
  claims: string;
  note: string | null;
  created_at: number;
  settled_at: number | null;
}

/** A round with no claims from the brief takes 1 to this many of the verifier's own. */
export const MAX_DERIVED = 5;
/** The failed rounds in a row after which the stage waits for a person instead of sending the run back again. */
export const FAILED_ROUNDS_LIMIT = 3;
export const CLAIMS_FILE_MAX_BYTES = 256 * 1024;
export const EVIDENCE_MAX_BYTES = 10 * 1024 * 1024;
const MAX_EVIDENCE_FILES = 10;
const MAX_TEXT = 500;
/** Filesystem timestamps can trail the daemon's clock by this much; a file older than its round less this was planted. */
const MTIME_SLACK_MS = 2_000;

/** The claims file's shape, as the stage text and the refusals show it. */
export const CLAIMS_SHAPE =
  '{"claims": [{"id": "c1", "verdict": "pass|fail|untestable", "how": "what you did to try to break it", "why": "why it failed, or why nothing running can show it", "evidence": ["c1-home.png"]}], "derived": []}';

function nextRoundId(db: Db): string {
  const next = Number(getMeta(db, "next_claim_round_no") ?? "1");
  setMeta(db, "next_claim_round_no", String(next + 1));
  return `cr${next}`;
}

export function claimsOf(round: Pick<ClaimRoundRow, "claims">): Claim[] {
  return JSON.parse(round.claims) as Claim[];
}

/** The run's newest round for a stage, in any state. */
export function latestClaimRound(db: Db, runId: string, stage: string): ClaimRoundRow | null {
  return db.query("SELECT * FROM claim_rounds WHERE run_id = ?1 AND stage = ?2 ORDER BY round_no DESC LIMIT 1").get(runId, stage) as ClaimRoundRow | null;
}

/** The run's round still waiting for its verdict at this stage, if any. */
export function openClaimRound(db: Db, runId: string, stage: string): ClaimRoundRow | null {
  const round = latestClaimRound(db, runId, stage);
  return round?.state === "open" ? round : null;
}

/** The newest settled round before `round` at the same stage (the failures the next verifier re-checks first). */
export function previousClaimRound(db: Db, round: Pick<ClaimRoundRow, "run_id" | "stage" | "round_no">): ClaimRoundRow | null {
  return db
    .query("SELECT * FROM claim_rounds WHERE run_id = ?1 AND stage = ?2 AND round_no < ?3 AND state != 'cancelled' ORDER BY round_no DESC LIMIT 1")
    .get(round.run_id, round.stage, round.round_no) as ClaimRoundRow | null;
}

/** Every round of a task, newest first (for show). */
export function claimRoundsOfTask(db: Db, taskId: string): ClaimRoundRow[] {
  return db.query("SELECT * FROM claim_rounds WHERE task_id = ?1 ORDER BY created_at DESC, round_no DESC").all(taskId) as ClaimRoundRow[];
}

/** The round's evidence directory under the task's report directory. */
export function roundDir(reportDir: string, round: Pick<ClaimRoundRow, "round_no">): string {
  return join(reportDir, "verify", `r${round.round_no}`);
}

/** The same directory as the worker's own environment names it. */
export function roundDirForWorker(round: Pick<ClaimRoundRow, "round_no">): string {
  return `$FLOWRYN_REPORT_DIR/verify/r${round.round_no}`;
}

/**
 * A run entered a verifier stage: a new round, its claims frozen now (c1..cN): the brief's, then the ones the task
 * carries from its design (src/claims/carried.ts), then the review panel's serious findings
 * (src/claims/review-findings.ts), so a later edit or the builder's account never reshapes what is judged. A brief
 * with no claims of its own makes the verifier write 1 to MAX_DERIVED from its intent (`derived`), beside any others.
 */
export function createClaimRound(db: Db, run: { id: string; task_id: string }, stage: string, brief: string, carried: { claims: readonly CarriedClaim[]; cut: number }, review: ReviewClaims, now: number): ClaimRoundRow {
  const last = db.query("SELECT MAX(round_no) AS n FROM claim_rounds WHERE run_id = ?1 AND stage = ?2").get(run.id, stage) as { n: number | null };
  const id = nextRoundId(db);
  const roundNo = (last.n ?? 0) + 1;
  const { claims: extracted, cut } = extractClaims(brief);
  const taken: Omit<Claim, "id">[] = [...extracted, ...carried.claims.map(({ source, text }) => ({ source, text })), ...review.claims];
  const claims: Claim[] = taken.map((c, i) => ({ id: `c${i + 1}`, ...c }));
  const notes = [
    cut > 0 ? `the brief has ${cut} more claim${cut === 1 ? "" : "s"} past the first ${extracted.length}; only these are judged` : null,
    carried.cut > 0 ? `the design produced ${carried.cut} more claim${carried.cut === 1 ? "" : "s"} past the ${carried.claims.length} carried` : null,
    review.cut > 0 ? `the review panel raised ${review.cut} more serious finding${review.cut === 1 ? "" : "s"} past the ${review.claims.length} carried` : null,
    extracted.length === 0 ? "the brief has no numbered requirements or Acceptance line: the verifier states its own claims" : null,
  ].filter((n): n is string => n !== null);
  const note = notes.length > 0 ? notes.join("; ") : null;
  db.query("INSERT INTO claim_rounds (id, run_id, task_id, stage, round_no, state, claims, note, created_at) VALUES (?1, ?2, ?3, ?4, ?5, 'open', ?6, ?7, ?8)").run(
    id,
    run.id,
    run.task_id,
    stage,
    roundNo,
    JSON.stringify(claims),
    note,
    now,
  );
  appendEvent(db, { source: "daemon", kind: "claims.round_created", runId: run.id, taskId: run.task_id, payload: { round: id, stage, round_no: roundNo, claims: claims.length, carried: carried.claims.length, review: review.claims.length, ...(note ? { note } : {}) }, ts: now });
  return getClaimRound(db, id)!;
}

/** How many of the round's claims came from each source, the verifier's own left out. */
export function claimCounts(claims: readonly Claim[]): { brief: number; design: number; review: number } {
  const from = (...sources: Claim["source"][]): number => claims.filter((c) => sources.includes(c.source)).length;
  return { brief: from("requirements", "acceptance"), design: from("design-panel", "design-review"), review: from("review-panel") };
}

export function getClaimRound(db: Db, id: string): ClaimRoundRow | null {
  return db.query("SELECT * FROM claim_rounds WHERE id = ?1").get(id) as ClaimRoundRow | null;
}

/** The git arguments whose output is a worktree's tracked changes, hashed at a verifier's start and finish. */
export const TRACKED_DIFF_ARGS = ["diff", "--no-color", "--no-ext-diff", "HEAD"];

export function trackedDiffSha(diff: string): string {
  return createHash("sha256").update(diff).digest("hex");
}

/**
 * The HEAD and tracked changes (null: unread) the verifier starts at, stamped once by the launcher;
 * a dead verifier's restart keeps the first.
 */
export function stampClaimHead(db: Db, runId: string, stage: string, head: string, treeSha: string | null, now: number): void {
  const round = openClaimRound(db, runId, stage);
  if (!round || round.head_sha !== null) return;
  db.query("UPDATE claim_rounds SET head_sha = ?2, tree_sha = ?3 WHERE id = ?1").run(round.id, head, treeSha);
  appendEvent(db, { source: "daemon", kind: "claims.head", runId, taskId: round.task_id, payload: { round: round.id, head, tree: treeSha }, ts: now });
}

/** The run left the stage some other way (a gate reopened to an earlier stage, a send-back, a cancel): its open round ends unjudged. */
export function cancelClaimRound(db: Db, runId: string, stage: string, why: string, now: number): void {
  const round = openClaimRound(db, runId, stage);
  if (!round) return;
  db.query("UPDATE claim_rounds SET state = 'cancelled', note = ?2, settled_at = ?3 WHERE id = ?1").run(round.id, sanitizeLine(why, 200), now);
  appendEvent(db, { source: "daemon", kind: "claims.cancelled", runId, taskId: round.task_id, payload: { round: round.id, why: sanitizeLine(why, 200) }, ts: now });
}

/**
 * The run's latest rounds at this stage that failed in a row, newest first (cancelled ones skipped). A person's
 * decision at the stage's review gate (passed or changes) starts a new streak.
 */
export function failedStreak(db: Db, runId: string, stage: string): ClaimRoundRow[] {
  const rounds = db
    .query(
      `SELECT * FROM claim_rounds WHERE run_id = ?1 AND stage = ?2 AND state != 'cancelled'
         AND created_at > COALESCE((SELECT MAX(closed_at) FROM gates WHERE run_id = ?1 AND stage = ?2 AND kind = 'review' AND state IN ('passed','changes')), -1)
       ORDER BY round_no DESC`,
    )
    .all(runId, stage) as ClaimRoundRow[];
  const end = rounds.findIndex((r) => r.state !== "failed");
  return end < 0 ? rounds : rounds.slice(0, end);
}

/** The ids of a round's claims judged `fail`, sorted. */
export function failedClaimIds(round: Pick<ClaimRoundRow, "claims">): string[] {
  return claimsOf(round)
    .filter((c) => c.verdict === "fail")
    .map((c) => c.id)
    .toSorted();
}

/**
 * Two strikes (docs/notes/2026-12-14-two-strikes-the-ez.md): the claims that failed in both of the streak's two newest
 * rounds when those rounds failed exactly the same claims, else null. A different second failure is not a repeat.
 */
export function repeatedFailedClaims(streak: readonly ClaimRoundRow[]): string[] | null {
  if (streak.length < 2) return null;
  const [last, before] = [failedClaimIds(streak[0]!), failedClaimIds(streak[1]!)];
  return last.length > 0 && last.join("\n") === before.join("\n") ? last : null;
}

// --- the claims file ---------------------------------------------------------------------------------

interface RawJudged {
  id?: unknown;
  claim?: unknown;
  verdict?: unknown;
  how?: unknown;
  why?: unknown;
  evidence?: unknown;
}

/**
 * The verifier's claims file, checked whole: one verdict for every frozen claim (or 1 to MAX_DERIVED of its own
 * when the round has none), a reason where one is owed, and evidence files made during this round inside its
 * directory. Returns the judged claims; throws claims_invalid naming every problem, recording nothing.
 */
export function parseClaimsFile(text: string, round: ClaimRoundRow, reportDir: string): Claim[] {
  const help = `fix it and run $FLOWRYN_BIN stage done --claims-file <file> again; the shape: ${CLAIMS_SHAPE}`;
  if (Buffer.byteLength(text, "utf8") > CLAIMS_FILE_MAX_BYTES) throw new FlowrynError("claims_invalid", `the claims file is over ${CLAIMS_FILE_MAX_BYTES / 1024} KB`, help);
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new FlowrynError("claims_invalid", `the claims file is not JSON: ${sanitizeLine((error as Error).message, 120)}`, help);
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new FlowrynError("claims_invalid", 'the claims file must be an object with "claims" (and "derived")', help);
  const body = raw as { claims?: unknown; derived?: unknown };
  const problems: string[] = [];
  const frozen = claimsOf(round);
  const given = listOf(body.claims, "claims", problems);
  const derived = listOf(body.derived, "derived", problems);
  const dir = evidenceRoot(reportDir, round, problems);
  const judged: Claim[] = [];
  const fromBrief = claimCounts(frozen).brief;
  if (frozen.length > 0) {
    const byId = new Map<string, RawJudged>();
    for (const entry of given) {
      const id = typeof entry.id === "string" ? entry.id : null;
      if (id === null) problems.push("a claim has no id");
      else if (!frozen.some((c) => c.id === id)) problems.push(`${sanitizeLine(id, 20)} is not one of this round's claims (${frozen.map((c) => c.id).join(", ")})`);
      else if (byId.has(id)) problems.push(`${id} is judged twice`);
      else byId.set(id, entry);
    }
    for (const claim of frozen) {
      const entry = byId.get(claim.id);
      if (!entry) problems.push(`${claim.id} has no verdict`);
      else judged.push(judge(claim, entry, dir, round, problems));
    }
  } else if (given.length > 0) problems.push('the brief gave no claims: state your own under "derived", each with a "claim"');
  if (fromBrief > 0) {
    if (derived.length > 0) problems.push(`the brief gave ${fromBrief} claim${fromBrief === 1 ? "" : "s"}, so "derived" must be empty`);
  } else {
    if (derived.length === 0 || derived.length > MAX_DERIVED) problems.push(`the brief gave no claims: "derived" needs 1 to ${MAX_DERIVED} of your own, from its intent`);
    derived.slice(0, MAX_DERIVED).forEach((entry, i) => {
      const id = `d${i + 1}`;
      const claimText = textOf(entry.claim, MAX_CLAIM_CHARS);
      if (claimText === null) problems.push(`derived ${i + 1} needs "claim": the claim itself (1 to ${MAX_CLAIM_CHARS} characters)`);
      judged.push(judge({ id, source: "derived", text: claimText ?? "" }, entry, dir, round, problems));
    });
  }
  if (problems.length > 0) throw new FlowrynError("claims_invalid", problems.join("; "), help);
  return judged;
}

function listOf(value: unknown, key: string, problems: string[]): RawJudged[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every(isRecord)) {
    problems.push(`"${key}" must be a list of objects`);
    return [];
  }
  return value as RawJudged[];
}

function blank(value: unknown): boolean {
  return value === undefined || value === null || (typeof value === "string" && value.trim() === "");
}

function textOf(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const text = sanitizeLine(value, max + 1);
  return text.length > 0 && text.length <= max ? text : null;
}

function judge(claim: Claim, entry: RawJudged, dir: string | null, round: ClaimRoundRow, problems: string[]): Claim {
  const verdict = entry.verdict;
  if (typeof verdict !== "string" || !(VERDICTS as readonly string[]).includes(verdict)) {
    problems.push(`${claim.id}: verdict must be one of ${VERDICTS.join(", ")}`);
    return claim;
  }
  const v = verdict as Verdict;
  // A blank optional text is no text: models fill every key of the shape they were shown (seen live).
  const howRaw = blank(entry.how) ? undefined : entry.how;
  const whyRaw = blank(entry.why) ? undefined : entry.why;
  const how = howRaw === undefined ? null : textOf(howRaw, MAX_TEXT);
  const why = whyRaw === undefined ? null : textOf(whyRaw, MAX_TEXT);
  if (howRaw !== undefined && how === null) problems.push(`${claim.id}: "how" must be 1 to ${MAX_TEXT} characters`);
  if (whyRaw !== undefined && why === null) problems.push(`${claim.id}: "why" must be 1 to ${MAX_TEXT} characters`);
  if (v !== "untestable" && howRaw === undefined) problems.push(`${claim.id}: a ${v} says "how": what you did to try to break it`);
  if (v !== "pass" && whyRaw === undefined) problems.push(`${claim.id}: a ${v} says "why"`);
  const paths = entry.evidence === undefined ? [] : entry.evidence;
  if (!Array.isArray(paths) || !paths.every((p) => typeof p === "string")) {
    problems.push(`${claim.id}: "evidence" must be a list of file names`);
    return claim;
  }
  if (v !== "untestable" && paths.length === 0) problems.push(`${claim.id}: a ${v} needs evidence: a screenshot or a saved response in ${roundDirForWorker(round)}/`);
  if (paths.length > MAX_EVIDENCE_FILES) problems.push(`${claim.id}: at most ${MAX_EVIDENCE_FILES} evidence files`);
  const evidence = dir === null ? [] : paths.slice(0, MAX_EVIDENCE_FILES).flatMap((p) => evidenceFile(claim.id, p as string, dir, round, problems));
  return { ...claim, verdict: v, ...(how ? { how } : {}), ...(why ? { why } : {}), ...(evidence.length > 0 ? { evidence } : {}) };
}

/** The round's evidence directory, resolved: it must sit inside the report directory (the worker can plant a symlink there). */
function evidenceRoot(reportDir: string, round: ClaimRoundRow, problems: string[]): string | null {
  const dir = roundDir(reportDir, round);
  try {
    const real = realpathSync(dir);
    if (!isUnder(real, realpathSync(reportDir))) {
      problems.push(`${roundDirForWorker(round)} resolves outside $FLOWRYN_REPORT_DIR`);
      return null;
    }
    return real;
  } catch {
    return null;
  }
}

// oxlint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;

/** One evidence file: relative, inside the round's directory once resolved, a regular non-empty file at most 10 MB, written during this round. */
function evidenceFile(id: string, path: string, dir: string | null, round: ClaimRoundRow, problems: string[]): Evidence[] {
  const shown = sanitizeLine(path, 80);
  if (path.length === 0 || isAbsolute(path) || CONTROL.test(path) || path.split(/[\\/]/).includes("..")) {
    problems.push(`${id}: evidence ${shown} must be a file name relative to ${roundDirForWorker(round)}/`);
    return [];
  }
  if (dir === null) {
    problems.push(`${id}: evidence ${shown}: ${roundDirForWorker(round)}/ does not exist`);
    return [];
  }
  const full = join(dir, path);
  try {
    const st = lstatSync(full);
    if (!st.isFile()) throw new Error("not a regular file");
    const real = realpathSync(full);
    if (!isUnder(real, dir)) throw new Error(`resolves outside ${roundDirForWorker(round)}/`);
    if (st.size === 0) throw new Error("empty");
    if (st.size > EVIDENCE_MAX_BYTES) throw new Error(`over ${EVIDENCE_MAX_BYTES / 1024 / 1024} MB`);
    if (st.mtimeMs + MTIME_SLACK_MS < round.created_at) throw new Error("written before this round began");
    return [{ path, bytes: st.size, sha256: createHash("sha256").update(readFileSync(full)).digest("hex") }];
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    problems.push(`${id}: evidence ${shown}: ${code === "ENOENT" ? "no such file" : sanitizeLine((error as Error).message, 80)}`);
    return [];
  }
}

// --- the verdict -------------------------------------------------------------------------------------

export type ClaimOutcome = "passed" | "failed" | "untested";

/** Any claim failed: failed; none could be shown running (every verdict untestable): untested; else passed. */
export function outcomeOf(claims: readonly Claim[]): ClaimOutcome {
  if (claims.some((c) => c.verdict === "fail")) return "failed";
  if (claims.length > 0 && claims.every((c) => c.verdict === "untestable")) return "untested";
  return "passed";
}

/** Record the judged claims on the round and settle it. Call inside the transaction that routes the run. */
export function settleClaimRound(db: Db, round: ClaimRoundRow, judged: readonly Claim[], head: string | null, now: number): ClaimOutcome {
  const outcome = outcomeOf(judged);
  db.query("UPDATE claim_rounds SET state = ?2, claims = ?3, head_sha = COALESCE(head_sha, ?4), settled_at = ?5 WHERE id = ?1").run(round.id, outcome, JSON.stringify(judged), head, now);
  const count = (v: Verdict): number => judged.filter((c) => c.verdict === v).length;
  appendEvent(db, {
    source: "cli",
    kind: "claims.settled",
    runId: round.run_id,
    taskId: round.task_id,
    payload: { round: round.id, stage: round.stage, outcome, passed: count("pass"), failed: count("fail"), untestable: count("untestable"), head: round.head_sha ?? head },
    ts: now,
  });
  return outcome;
}
