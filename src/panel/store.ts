import { realpathSync } from "node:fs";
import { join } from "node:path";
import { FlowrynError } from "../api/errors.ts";
import { openItem, resolveItems } from "../attention/items.ts";
import type { LensDef } from "../config/workflows.ts";
import { WORKER_POOL } from "../config/workflows.ts";
import { getMeta, setMeta, type Db } from "../db/db.ts";
import { appendEvent } from "../db/events.ts";
import { grantJobLease, releaseJobLeases } from "../sched/pools.ts";
import { applyLeadGroups, mergeFindings, NOT_A_PROBLEM_CITES, type CheckedFinding, type LensFinding, type MergedFinding, type Severity } from "./merge.ts";

/**
 * The review panel's record (docs/notes/2026-11-28-phase-fan-out-p9.md): a round per entry into a
 * fan-out stage, a row per lens (one read-only call under a job lease of kind panel in the worker
 * pool), and the merged findings the builder answers. Every change appends an event in its
 * transaction; call each mutation inside one.
 */

export type RoundState = "queued" | "running" | "settled" | "cancelled";
/** `skipped`: the change touched no file its `when_changed` names, so it never ran; its reason says so. */
export type LensState = "queued" | "running" | "done" | "failed" | "cancelled" | "skipped";
export const ANSWERS = ["fixed", "not-a-problem"] as const;
export type Answer = (typeof ANSWERS)[number];

/** A lens call is tried at most this many times (a spawn failure or an unreadable reply, or a daemon stop, earns one more). */
export const MAX_LENS_ATTEMPTS = 2;

export interface RoundRow {
  id: string;
  run_id: string;
  task_id: string;
  stage: string;
  round_no: number;
  state: RoundState;
  head_sha: string | null;
  /** The merge base the panel diffed from, and the diff's stat: the daemon reads them back, so they are never in a file a worker can write. */
  base_sha: string | null;
  diff_stat: string | null;
  /** The report directory the builder reads (findings.md, merged.json, each lens's JSON); null until the round is prepared, or when it could not be used (the note says why). */
  dir: string | null;
  note: string | null;
  created_at: number;
  settled_at: number | null;
  /** A design panel's round: what it reads, as JSON (DesignRead); null for a round that reads a change. */
  design: string | null;
  /** The review gate this design round's answers opened: the round is spent, and the next `stage done` starts another. */
  gate_id: string | null;
}

/** What a design panel round reads: the daemon's copy of the design page and its spec, and their digest when sent. */
export interface DesignRead {
  /** The daemon's copy of the page (a worker cannot write it); its folder holds the spec, screenshots and mockups. */
  page: string;
  /** The copy of the build spec, when the design has one. */
  spec: string | null;
  /** sha256 of the worker's page, spec and folder assets as sent: `fixed` needs them changed since. */
  digest: string;
}

export function designOf(round: Pick<RoundRow, "design">): DesignRead | null {
  return round.design ? (JSON.parse(round.design) as DesignRead) : null;
}

/**
 * A round member's part: a reviewer reads the change or design; the lead joins findings once the reviewers end; the
 * checker tries to disprove the serious proven findings last (docs/notes/2026-12-16-review-panel-findings-sg.md).
 */
export type LensRole = "reviewer" | "lead" | "checker";

export interface LensRow {
  round_id: string;
  lens: string;
  role: LensRole;
  def: string;
  state: LensState;
  attempts: number;
  reason: string | null;
  findings: string | null;
  notes: string | null;
  cost_usd: number | null;
  started_at: number | null;
  ended_at: number | null;
}

export interface FindingRow {
  round_id: string;
  id: string;
  lenses: string;
  file: string;
  line: number | null;
  severity: Severity;
  finding: string;
  evidence: string;
  answer: Answer | null;
  why: string | null;
  answered_at: number | null;
  next_check: string | null;
}

/**
 * The daemon's own directory for a round, by its real path: the diff or the design's copy, each call's contract and
 * Claude's empty cwd, each raw reply. A worker cannot write here.
 */
export function panelDir(config: { state_dir: string }, round: Pick<RoundRow, "id">): string {
  return join(realpathSync(config.state_dir), "panels", round.id);
}

/** The job lease a lens call holds: one per lens per round. */
export function lensJob(round: Pick<RoundRow, "id" | "task_id">, lens: string): { kind: "panel"; id: string; taskId: string } {
  return { kind: "panel", id: `${round.id}/${lens}`, taskId: round.task_id };
}

function nextRoundId(db: Db): string {
  const next = Number(getMeta(db, "next_panel_round_no") ?? "1");
  setMeta(db, "next_panel_round_no", String(next + 1));
  return `pr${next}`;
}

export function getRound(db: Db, id: string): RoundRow | null {
  return db.query("SELECT * FROM panel_rounds WHERE id = ?1").get(id) as RoundRow | null;
}

/** The run's newest round for a stage, in any state. */
export function latestRound(db: Db, runId: string, stage: string): RoundRow | null {
  return db.query("SELECT * FROM panel_rounds WHERE run_id = ?1 AND stage = ?2 ORDER BY round_no DESC LIMIT 1").get(runId, stage) as RoundRow | null;
}

/**
 * A design stage's round for this finish of the design: the newest, unless a review gate already opened on its
 * answers (the user sent the design back since) or it was cancelled. Null: the next `stage done` sends the design.
 */
export function currentDesignRound(db: Db, runId: string, stage: string): RoundRow | null {
  const round = latestRound(db, runId, stage);
  return round && round.state !== "cancelled" && round.gate_id === null ? round : null;
}

/** Is the round still reading? */
export function isReading(round: Pick<RoundRow, "state">): boolean {
  return round.state === "queued" || round.state === "running";
}

/** The design round's answers opened this review gate (recorded in the gate.opened event's payload too). */
export function markGated(db: Db, round: Pick<RoundRow, "id">, gateId: string): void {
  db.query("UPDATE panel_rounds SET gate_id = ?2 WHERE id = ?1").run(round.id, gateId);
}

/** Rounds still reading, oldest first. */
export function openRounds(db: Db): RoundRow[] {
  return db.query("SELECT * FROM panel_rounds WHERE state IN ('queued','running') ORDER BY created_at, id").all() as RoundRow[];
}

/** Every round of a task, newest first (for show). */
export function roundsOfTask(db: Db, taskId: string): RoundRow[] {
  return db.query("SELECT * FROM panel_rounds WHERE task_id = ?1 ORDER BY created_at DESC, round_no DESC").all(taskId) as RoundRow[];
}

export function roundLenses(db: Db, roundId: string): LensRow[] {
  return db.query("SELECT * FROM panel_lenses WHERE round_id = ?1 ORDER BY rowid").all(roundId) as LensRow[];
}

export function roundFindings(db: Db, roundId: string): FindingRow[] {
  return db.query("SELECT * FROM panel_findings WHERE round_id = ?1 ORDER BY CAST(substr(id, 2) AS INTEGER)").all(roundId) as FindingRow[];
}

export function lensDefOf(row: LensRow): LensDef {
  return JSON.parse(row.def) as LensDef;
}

/**
 * A run entered a fan-out stage: a new round, every lens queued. The lens list is the frozen stage's,
 * so a config edit never reshapes a running run's panel. A design round's `design` is set by `setDesign` once
 * the round's id names the daemon's folder its copy goes in.
 */
export function createRound(db: Db, run: { id: string; task_id: string }, stage: { id: string; fanout: readonly LensDef[] }, now: number): RoundRow {
  const last = db.query("SELECT MAX(round_no) AS n FROM panel_rounds WHERE run_id = ?1 AND stage = ?2").get(run.id, stage.id) as { n: number | null };
  const id = nextRoundId(db);
  const roundNo = (last.n ?? 0) + 1;
  db.query("INSERT INTO panel_rounds (id, run_id, task_id, stage, round_no, state, created_at) VALUES (?1, ?2, ?3, ?4, ?5, 'queued', ?6)").run(id, run.id, run.task_id, stage.id, roundNo, now);
  const insert = db.query("INSERT INTO panel_lenses (round_id, lens, role, def, state) VALUES (?1, ?2, ?3, ?4, 'queued')");
  for (const lens of stage.fanout) insert.run(id, lens.lens, lens.lead ? "lead" : "reviewer", JSON.stringify(lens));
  appendEvent(db, { source: "daemon", kind: "panel.round_created", runId: run.id, taskId: run.task_id, payload: { round: id, stage: stage.id, round_no: roundNo, lenses: stage.fanout.map((l) => l.lens) }, ts: now });
  return getRound(db, id)!;
}

/** A design round's copy of the design it reads, recorded before its first lens. */
export function setDesign(db: Db, round: Pick<RoundRow, "id" | "run_id" | "task_id">, design: DesignRead, now: number): void {
  db.query("UPDATE panel_rounds SET design = ?2 WHERE id = ?1 AND state = 'queued'").run(round.id, JSON.stringify(design));
  appendEvent(db, { source: "cli", kind: "panel.design_sent", runId: round.run_id, taskId: round.task_id, payload: { round: round.id, digest: design.digest }, ts: now });
}

/** A lens the change gave nothing to read (its `when_changed` matched no changed file), with why. */
export interface SkippedLens {
  lens: string;
  reason: string;
}

export interface PreparedRound {
  head: string;
  base: string;
  stat: string;
  dir: string | null;
  note: string | null;
  /** Lenses that will not run, each with why; its reason is also its note, so the findings file lists it. */
  skipped?: readonly SkippedLens[];
  /** Why the changed files could not be read, so every conditioned lens runs; null or absent when they were read or not needed. */
  changedError?: string | null;
}

/**
 * The round's head, base and diff stat, its report directory (or the note on why it has none), and the lenses it skips,
 * recorded once before its first lens starts.
 */
export function prepareRound(db: Db, round: RoundRow, prepared: PreparedRound, now: number): void {
  db.query("UPDATE panel_rounds SET head_sha = ?2, base_sha = ?3, diff_stat = ?4, dir = ?5, note = ?6 WHERE id = ?1 AND state = 'queued'").run(round.id, prepared.head, prepared.base, prepared.stat, prepared.dir, prepared.note);
  const skip = db.query("UPDATE panel_lenses SET state = 'skipped', reason = ?3, notes = ?4, ended_at = ?5 WHERE round_id = ?1 AND lens = ?2 AND state = 'queued'");
  const skipped = prepared.skipped ?? [];
  for (const s of skipped) skip.run(round.id, s.lens, s.reason, JSON.stringify([s.reason]), now);
  const payload = { round: round.id, head: prepared.head, ...(skipped.length > 0 ? { skipped: skipped.map((s) => s.lens) } : {}), ...(prepared.changedError ? { changed_files_unknown: prepared.changedError } : {}) };
  appendEvent(db, { source: "daemon", kind: "panel.round_prepared", runId: round.run_id, taskId: round.task_id, payload, ts: now });
}

/** The round's skipped lenses, with why, in the stage's order. */
export function skippedLenses(db: Db, roundId: string): SkippedLens[] {
  return roundLenses(db, roundId)
    .filter((l) => l.state === "skipped")
    .map((l) => ({ lens: l.role === "lead" ? `${l.lens} (lead)` : l.lens, reason: l.reason ?? "skipped" }));
}

/** Take a worker slot for the lens and mark it running. Throws OverCapacity (taking nothing) when the pool is full, unless `overCap` (grantJobLease). */
export function startLens(db: Db, round: RoundRow, lens: string, caps: Record<string, number>, now: number, overCap = false): boolean {
  const row = db.query("SELECT state FROM panel_lenses WHERE round_id = ?1 AND lens = ?2").get(round.id, lens) as { state: LensState } | null;
  const current = getRound(db, round.id);
  if (!row || row.state !== "queued" || !current || (current.state !== "queued" && current.state !== "running")) return false;
  grantJobLease(db, lensJob(round, lens), WORKER_POOL, caps, now, overCap);
  db.query("UPDATE panel_lenses SET state = 'running', attempts = attempts + 1, started_at = ?3, reason = NULL WHERE round_id = ?1 AND lens = ?2").run(round.id, lens, now);
  db.query("UPDATE panel_rounds SET state = 'running' WHERE id = ?1 AND state = 'queued'").run(round.id);
  appendEvent(db, { source: "daemon", kind: "panel.lens_started", runId: round.run_id, taskId: round.task_id, payload: { round: round.id, lens }, ts: now });
  return true;
}

export type LensEnd =
  /** `stored`, kept in place of findings: the lead's reply as it came, or the checker's tried findings (both applied when the round settles). */
  | { state: "done"; findings: LensFinding[]; notes: string[]; costUsd: number | null; stored?: string | CheckedFinding[] }
  | { state: "failed"; reason: string; costUsd: number | null }
  /** Try once more (a spawn failure, a daemon stop) while attempts remain; else failed. An unreadable reply is retried inside the call (runner.ts). */
  | { state: "retry"; reason: string; costUsd: number | null };

/** A lens call ended: its slot released, its outcome recorded. Whether the row was still running. */
export function endLens(db: Db, round: RoundRow, lens: string, end: LensEnd, now: number): boolean {
  const row = db.query("SELECT * FROM panel_lenses WHERE round_id = ?1 AND lens = ?2").get(round.id, lens) as LensRow | null;
  if (!row || row.state !== "running") return false;
  releaseJobLeases(db, lensJob(round, lens), end.state === "done" ? "lens done" : "lens ended", now);
  const cost = (row.cost_usd ?? 0) + (end.costUsd ?? 0);
  const costOrNull = row.cost_usd === null && end.costUsd === null ? null : cost;
  let state: LensState;
  if (end.state === "done") {
    state = "done";
    db.query("UPDATE panel_lenses SET state = 'done', findings = ?3, notes = ?4, cost_usd = ?5, ended_at = ?6, reason = NULL WHERE round_id = ?1 AND lens = ?2").run(round.id, lens, JSON.stringify(end.stored ?? end.findings), JSON.stringify(end.notes), costOrNull, now);
  } else {
    state = end.state === "retry" && row.attempts < MAX_LENS_ATTEMPTS ? "queued" : "failed";
    db.query("UPDATE panel_lenses SET state = ?3, reason = ?4, cost_usd = ?5, ended_at = CASE WHEN ?3 = 'failed' THEN ?6 ELSE NULL END, started_at = CASE WHEN ?3 = 'queued' THEN NULL ELSE started_at END WHERE round_id = ?1 AND lens = ?2").run(round.id, lens, state, end.reason, costOrNull, now);
  }
  appendEvent(db, {
    source: "daemon",
    kind: "panel.lens_ended",
    runId: round.run_id,
    taskId: round.task_id,
    payload: { round: round.id, lens, state, ...(end.state === "done" ? { found: end.findings.length } : { reason: end.reason }), cost_usd: end.costUsd },
    ts: now,
  });
  return true;
}

/** The rows that read the change or design: neither the lead nor the checker. */
export function reviewers<T extends Pick<LensRow, "role">>(lenses: readonly T[]): T[] {
  return lenses.filter((l) => l.role === "reviewer");
}

export const ended = (l: Pick<LensRow, "state">): boolean => l.state === "done" || l.state === "failed" || l.state === "cancelled" || l.state === "skipped";

/**
 * The reviewers have ended and their serious proven findings wait to be tried: the round's one checker, queued. It starts
 * through the same grant as a lens (a worker lease, the usage and harness gates). Call once per round.
 */
export function addChecker(db: Db, round: Pick<RoundRow, "id" | "run_id" | "task_id">, def: LensDef, checking: number, now: number): void {
  db.query("INSERT INTO panel_lenses (round_id, lens, role, def, state) VALUES (?1, ?2, 'checker', ?3, 'queued')").run(round.id, def.lens, JSON.stringify(def));
  appendEvent(db, { source: "daemon", kind: "panel.checker_queued", runId: round.run_id, taskId: round.task_id, payload: { round: round.id, checking }, ts: now });
}

/** The round's checker row and the findings it tried with their verdicts (empty until it is done); null when it has none. */
export function checkerOf(db: Db, roundId: string): { row: LensRow; checked: CheckedFinding[] } | null {
  const row = roundLenses(db, roundId).find((l) => l.role === "checker");
  if (!row) return null;
  return { row, checked: row.state === "done" && row.findings ? (JSON.parse(row.findings) as CheckedFinding[]) : [] };
}

/**
 * The round's findings before the checker: the reviewers' deterministic merge with the lead's groups applied, and the
 * lead's note. The checker's prompt and the settle both read it, so the ids the checker saw are the ones settled.
 */
export function roundFindingsSoFar(db: Db, roundId: string): { findings: MergedFinding[]; leadNote: string | null } {
  const merged = mergedSoFar(db, roundId);
  const lead = roundLenses(db, roundId).find((l) => l.role === "lead" && l.state === "done" && l.findings !== null);
  if (!lead) return { findings: merged, leadNote: null };
  const applied = applyLeadGroups(merged, JSON.parse(lead.findings!) as string);
  return { findings: applied.findings, leadNote: applied.note ?? `lead: joined ${applied.applied} group${applied.applied === 1 ? "" : "s"} of findings` };
}

/** Every reviewer has ended (the lead aside). */
export function reviewersEnded(db: Db, roundId: string): boolean {
  return reviewers(roundLenses(db, roundId)).every(ended);
}

/** The deterministic merge of the reviewers that reported, in the stage's lens order. */
export function mergedSoFar(db: Db, roundId: string): MergedFinding[] {
  const lenses = reviewers(roundLenses(db, roundId));
  const all = lenses.filter((l) => l.state === "done" && l.findings).flatMap((l) => JSON.parse(l.findings!) as LensFinding[]);
  return mergeFindings(all, lenses.map((l) => l.lens));
}

/** The lenses that did not report, with why: for the steer, the findings file and show, so "not read" never reads as "nothing found". */
export function notReported(db: Db, roundId: string): { lens: string; reason: string }[] {
  return roundLenses(db, roundId)
    .filter((l) => l.state === "failed" || l.state === "cancelled")
    .map((l) => ({ lens: l.role === "lead" ? `${l.lens} (lead)` : l.lens, reason: l.reason ?? l.state }));
}

/** Whether any reviewer read the round's change or design to the end; when none did, no message may say the panel found nothing. */
export function wasRead(db: Db, roundId: string): boolean {
  return reviewers(roundLenses(db, roundId)).some((l) => l.state === "done");
}

/** Every lens's notes (malformed findings dropped, a cut list). */
export function lensNotes(db: Db, roundId: string): string[] {
  return roundLenses(db, roundId).flatMap((l) => (l.notes ? (JSON.parse(l.notes) as string[]).map((n) => `${l.lens}: ${n}`) : []));
}

/**
 * The round is over: its findings stored, the round settled, the scheduler may start the stage. `warn`: the
 * findings are partial (lenses that did not report, a change that could not be read), so one panel_failed
 * item says so.
 */
export function settleRound(db: Db, round: RoundRow, findings: readonly MergedFinding[], note: string | null, now: number, warn: boolean): void {
  const current = getRound(db, round.id);
  if (!current || (current.state !== "queued" && current.state !== "running")) return;
  const insert = db.query("INSERT INTO panel_findings (round_id, id, lenses, file, line, severity, finding, evidence, next_check) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)");
  for (const f of findings) insert.run(round.id, f.id, JSON.stringify(f.lenses), f.file, f.line, f.severity, f.finding, f.evidence, f.check ?? null);
  db.query("UPDATE panel_rounds SET state = 'settled', settled_at = ?2, note = ?3 WHERE id = ?1").run(round.id, now, note);
  const missing = notReported(db, round.id);
  const lenses = roundLenses(db, round.id);
  const cost = lenses.reduce((sum, l) => sum + (l.cost_usd ?? 0), 0);
  const checker = checkerOf(db, round.id);
  const tried = checker ? { checked: checker.checked.length, disproved: checker.checked.filter((c) => c.verdict === "disproved").length } : {};
  const event = appendEvent(db, {
    source: "daemon",
    kind: "panel.settled",
    runId: round.run_id,
    taskId: round.task_id,
    payload: { round: round.id, stage: round.stage, findings: findings.length, by_lens: Object.fromEntries(reviewers(lenses).map((l) => [l.lens, l.state === "done" && l.findings ? (JSON.parse(l.findings) as unknown[]).length : null])), not_reported: missing.map((m) => m.lens), skipped: skippedLenses(db, round.id).map((s) => s.lens), cost_usd: cost, ...tried, ...(note ? { note } : {}) },
    ts: now,
  });
  if (warn) {
    const all = missing.length > 0 && missing.length === lenses.filter((l) => l.state !== "skipped").length;
    const what = note ?? (all ? `the panel did not report (every lens failed: ${missing.map((m) => `${m.lens}, ${m.reason}`).join("; ")})` : `lenses that did not report: ${missing.map((m) => `${m.lens} (${m.reason})`).join("; ")}`);
    const after = current.design !== null ? "the design's review page names what was not read" : "the stage went on";
    openItem(db, { kind: "panel_failed", eventSeq: event.seq, taskId: round.task_id, runId: round.run_id, line: `${current.design !== null ? "Design" : "Review"} panel for ${round.task_id} (stage ${round.stage}) is partial: ${what}; ${after}. flowryn show ${round.task_id}`, now });
  }
}

/**
 * The round no longer belongs to its run (the run ended, left the stage, or a newer round replaced it): queued and
 * running lenses cancelled, their slots released, a running lens's end recorded, the round cancelled. Returns the lens jobs to abort.
 */
export function cancelRound(db: Db, round: RoundRow, reason: string, now: number): string[] {
  const current = getRound(db, round.id);
  if (!current || (current.state !== "queued" && current.state !== "running")) return [];
  const aborted: string[] = [];
  for (const lens of roundLenses(db, round.id)) {
    if (lens.state !== "queued" && lens.state !== "running") continue;
    releaseJobLeases(db, lensJob(round, lens.lens), reason, now);
    db.query("UPDATE panel_lenses SET state = 'cancelled', reason = ?3, ended_at = ?4 WHERE round_id = ?1 AND lens = ?2").run(round.id, lens.lens, reason, now);
    if (lens.state !== "running") continue;
    aborted.push(lensJob(round, lens.lens).id);
    appendEvent(db, { source: "daemon", kind: "panel.lens_ended", runId: round.run_id, taskId: round.task_id, payload: { round: round.id, lens: lens.lens, state: "cancelled", reason, cost_usd: null }, ts: now });
  }
  db.query("UPDATE panel_rounds SET state = 'cancelled', settled_at = ?2, note = ?3 WHERE id = ?1").run(round.id, now, reason);
  appendEvent(db, { source: "daemon", kind: "panel.cancelled", runId: round.run_id, taskId: round.task_id, payload: { round: round.id, reason }, ts: now });
  return aborted;
}

export interface AnswerInput {
  id: string;
  answer: Answer;
  why: string;
}

const MAX_WHY_CHARS = 500;

/** Read `--answers-file`: a JSON list of {id, answer, why}. Throws bad_args naming the first problem. */
export function parseAnswers(text: string): AnswerInput[] {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new FlowrynError("bad_args", "the answers file is not JSON", 'write [{"id": "f1", "answer": "fixed", "why": "..."}, ...]');
  }
  if (!Array.isArray(raw)) throw new FlowrynError("bad_args", "the answers file must be a JSON list", 'write [{"id": "f1", "answer": "fixed", "why": "..."}, ...]');
  const seen = new Set<string>();
  return raw.map((item, i) => {
    const a = (typeof item === "object" && item !== null ? item : {}) as Record<string, unknown>;
    const where = `answer ${i + 1}`;
    if (typeof a.id !== "string" || !/^f[1-9][0-9]*$/.test(a.id)) throw new FlowrynError("bad_args", `${where}: id must be a finding id such as f1`);
    if (seen.has(a.id)) throw new FlowrynError("bad_args", `${where}: ${a.id} is answered twice`);
    seen.add(a.id);
    if (typeof a.answer !== "string" || !(ANSWERS as readonly string[]).includes(a.answer)) throw new FlowrynError("bad_args", `${where}: answer must be ${ANSWERS.join(" or ")}`);
    const why = typeof a.why === "string" ? a.why.trim() : "";
    if (why.length === 0) throw new FlowrynError("bad_args", `${where}: why is required (what you changed, or why it is not a problem, citing the file:line that shows it)`);
    if ([...why].length > MAX_WHY_CHARS) throw new FlowrynError("bad_args", `${where}: why is over ${MAX_WHY_CHARS} characters`);
    return { id: a.id, answer: a.answer as Answer, why };
  });
}

/**
 * Record answers for the round and check every finding has one. All or nothing: a refusal records nothing
 * (the caller's transaction rolls back). `seenNow` is what the worker would have changed: the worktree's HEAD
 * (`fixed` needs a commit since the panel read the change), or for a design round the digest of the page and
 * spec now (`fixed` needs them revised since the panel read them). Throws bad_args or panel_unanswered.
 */
export function recordAnswers(db: Db, round: RoundRow, answers: readonly AnswerInput[], seenNow: string | null, now: number): void {
  const findings = roundFindings(db, round.id);
  const known = new Set(findings.map((f) => f.id));
  for (const a of answers) if (!known.has(a.id)) throw new FlowrynError("bad_args", `${a.id} is not a finding of this panel round (${findings.length > 0 ? `f1 to f${findings.length}` : "it has none"})`);
  const fixed = answers.some((a) => a.answer === "fixed");
  const design = designOf(round);
  if (fixed && design !== null && seenNow === design.digest) {
    throw new FlowrynError("bad_args", "you answered fixed, but the design page and its spec are unchanged since the panel read them", "revise the page, spec or a mockup first, or answer not-a-problem with why");
  }
  if (fixed && design === null && round.head_sha !== null && seenNow === round.head_sha) {
    throw new FlowrynError("bad_args", `you answered fixed, but nothing is committed since the panel read ${round.head_sha.slice(0, 7)}`, `commit your fixes first, or answer not-a-problem with why (${NOT_A_PROBLEM_CITES})`);
  }
  const update = db.query("UPDATE panel_findings SET answer = ?3, why = ?4, answered_at = ?5 WHERE round_id = ?1 AND id = ?2");
  for (const a of answers) update.run(round.id, a.id, a.answer, a.why, now);
  requireAnswered(db, round, `answer each in a JSON file [{"id": "f1", "answer": "fixed|not-a-problem", "why": "..."}] and pass it with --answers-file`);
  if (answers.length > 0) {
    appendEvent(db, { source: "daemon", kind: "panel.answered", runId: round.run_id, taskId: round.task_id, payload: { round: round.id, fixed: answers.filter((a) => a.answer === "fixed").map((a) => a.id), not_a_problem: answers.filter((a) => a.answer === "not-a-problem").map((a) => a.id) }, ts: now });
  }
  resolveItems(db, "panel_failed", round.task_id, "answered", now);
}

/** Every finding of the round has an answer. Throws panel_unanswered, with `help`, naming those that do not. */
export function requireAnswered(db: Db, round: Pick<RoundRow, "id">, help: string): void {
  const open = roundFindings(db, round.id).filter((f) => f.answer === null);
  if (open.length > 0) throw new FlowrynError("panel_unanswered", `the review panel's findings ${open.map((f) => f.id).join(", ")} have no answer`, help);
}

/** Startup: a lens left running by a daemon that is gone is queued again once, else failed; its slot is released either way. */
export function recoverLenses(db: Db, active: ReadonlySet<string>, now: number): { requeued: string[]; failed: string[] } {
  const out = { requeued: [] as string[], failed: [] as string[] };
  const rows = db.query("SELECT l.*, r.task_id FROM panel_lenses l JOIN panel_rounds r ON r.id = l.round_id WHERE l.state = 'running' AND r.state IN ('queued','running')").all() as (LensRow & { task_id: string })[];
  for (const row of rows) {
    const round = getRound(db, row.round_id)!;
    const job = lensJob(round, row.lens).id;
    if (active.has(job)) continue;
    endLens(db, round, row.lens, { state: "retry", reason: "the daemon stopped during this lens", costUsd: null }, now);
    const after = db.query("SELECT state FROM panel_lenses WHERE round_id = ?1 AND lens = ?2").get(row.round_id, row.lens) as { state: LensState };
    (after.state === "queued" ? out.requeued : out.failed).push(job);
  }
  return out;
}
