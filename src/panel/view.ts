import type { Db } from "../db/db.ts";
import { durationLabel as span } from "../util/age.ts";
import { escapeHtml, sanitizeLine } from "../util/sanitize.ts";
import type { CheckedFinding } from "./merge.ts";
import { checkerOf, ended, notReported, reviewers, roundFindings, roundLenses, roundsOfTask, wasRead, type FindingRow, type LensRow, type RoundRow } from "./store.ts";

/**
 * How review panels show (docs/notes/2026-11-28-phase-fan-out-p9.md): one fleet line per round that is still
 * reading or whose findings wait for the builder's answers, a task's rounds in `show`, and their spend in
 * the brief.
 */

/**
 * How far a round's lenses are: "2 of 4 lenses ended; running security 60s; waiting tests; skipped design-rules". A
 * skipped lens counts apart from the ones that read. With `now` each running lens shows how long it has run (fleet);
 * without it the text stays the same while lenses run (the stage's wait reason).
 */
export function lensSummary(lenses: readonly Pick<LensRow, "lens" | "state" | "started_at">[], now?: number): string {
  const skipped = lenses.filter((l) => l.state === "skipped").map((l) => l.lens);
  const reading = lenses.filter((l) => l.state !== "skipped");
  const done = reading.filter(ended).length;
  const running = reading.filter((l) => l.state === "running").map((l) => `${l.lens} ${now !== undefined && l.started_at !== null ? span(now - l.started_at) : ""}`.trim());
  const queued = reading.filter((l) => l.state === "queued").map((l) => l.lens);
  return [
    `${done} of ${reading.length} lenses ended`,
    ...(running.length > 0 ? [`running ${running.join(", ")}`] : []),
    ...(queued.length > 0 ? [`waiting ${queued.join(", ")}`] : []),
    ...(skipped.length > 0 ? [`skipped ${skipped.join(", ")}`] : []),
  ].join("; ");
}

/** Rounds reading now, and settled rounds of live runs still at that stage with unanswered findings. */
export function panelLines(db: Db, now: number, visible: (taskId: string) => boolean): string[] {
  const rows = db
    .query(
      `SELECT pr.* FROM panel_rounds pr JOIN runs r ON r.id = pr.run_id
       WHERE r.state NOT IN ('cleaned','failed','cancelled') AND (pr.state IN ('queued','running')
         OR (pr.state = 'settled' AND r.stage = pr.stage AND EXISTS (SELECT 1 FROM panel_findings f WHERE f.round_id = pr.id AND f.answer IS NULL)))
       ORDER BY pr.created_at, pr.id`,
    )
    .all() as RoundRow[];
  return rows
    .filter((r) => visible(r.task_id))
    .map((r) => {
      const design = r.design !== null;
      const where = `${r.task_id} ${design ? "design" : "review"} panel (${r.stage} r${r.round_no})`;
      if (r.state !== "settled") return `${where}: ${lensSummary(roundLenses(db, r.id), now)}`;
      const open = roundFindings(db, r.id).filter((f) => f.answer === null).length;
      return `${where}: ${open} finding${open === 1 ? "" : "s"} waiting for the ${design ? "designer" : "builder"}'s answers`;
    });
}

/** One finding as `show` and the worker's `stage show` list it: id, severity, file:line, lenses, text and its answer. */
export function findingLine(f: FindingRow, line: (text: string, max: number) => string, withAnswer = true): string {
  const answer = !withAnswer ? "" : f.answer ? ` → ${f.answer}: ${line(f.why ?? "", 100)}` : " → unanswered";
  const check = f.next_check ? ` (check: ${line(f.next_check, 200)})` : "";
  return `${f.id} ${f.severity} ${f.file}${f.line !== null ? `:${f.line}` : ""} [${(JSON.parse(f.lenses) as string[]).join(", ")}] ${line(f.finding, 500)}${check}${answer}`;
}

/**
 * One round member's `show` line: its state, then what it found (a reviewer: found, and disproved by the checker; the
 * checker: how many it tried and disproved), its spend, and why it did not finish.
 */
function memberLine(l: LensRow, disproved: readonly CheckedFinding[], line: (text: string, max: number) => string): string {
  const name = `${l.lens}${l.role === "lead" ? " (lead)" : ""}`;
  // Its reason reads "skipped: none of the 4 files changed against main matches its when_changed (ui/**)".
  if (l.state === "skipped") return `${name}: ${line(l.reason ?? "skipped", 200)}`;
  let counts = "";
  if (l.state === "done" && l.findings && l.role === "reviewer") {
    const mine = disproved.filter((d) => d.lenses.includes(l.lens)).length;
    counts = `, ${(JSON.parse(l.findings) as unknown[]).length} found${mine > 0 ? `, ${mine} disproved` : ""}`;
  } else if (l.state === "done" && l.role === "checker") {
    counts = `, ${(JSON.parse(l.findings ?? "[]") as unknown[]).length} checked, ${disproved.length} disproved`;
  }
  const cost = l.cost_usd !== null ? `, $${l.cost_usd.toFixed(2)}` : "";
  const why = l.reason && l.state !== "done" ? ` (${line(l.reason, 80)})` : "";
  const dropsNothing = l.role === "checker" && (l.state === "failed" || l.state === "cancelled") ? ", nothing dropped" : "";
  return `${name}: ${l.state}${counts}${cost}${why}${dropsNothing}`;
}

/** A task's rounds for `show`, newest first: each lens's state, count and spend; each finding with its answer; what the checker dropped. */
export function panelView(db: Db, taskId: string, line: (text: string, max: number) => string): Record<string, unknown>[] {
  return roundsOfTask(db, taskId).map((r) => {
    const disproved = (checkerOf(db, r.id)?.checked ?? []).filter((c) => c.verdict === "disproved");
    const lenses = roundLenses(db, r.id).map((l) => memberLine(l, disproved, line));
    const findings = roundFindings(db, r.id).map((f) => findingLine(f, line));
    const dropped = disproved.map((d) => `${d.severity} ${d.file}${d.line !== null ? `:${d.line}` : ""} [${d.lenses.join(", ")}] ${line(d.finding, 300)} → blocked at ${d.cite ?? "-"}: ${line(d.why, 200)}`);
    return {
      round: `${r.id} · stage ${r.stage} r${r.round_no} · ${r.state}${r.head_sha ? ` at ${r.head_sha.slice(0, 7)}` : ""}${r.note ? ` · ${line(r.note, 100)}` : ""}`,
      lenses,
      findings,
      ...(dropped.length > 0 ? { dropped_by_checker: dropped } : {}),
      ...(r.dir ? { dir: r.dir } : {}),
    };
  });
}

/** The design round whose answers opened this review gate, if any. */
export function roundOfGate(db: Db, gateId: string): RoundRow | null {
  return db.query("SELECT * FROM panel_rounds WHERE gate_id = ?1 ORDER BY round_no DESC LIMIT 1").get(gateId) as RoundRow | null;
}

type Missing = { lens: string; reason: string }[];

/** `wasRead` is the one rule for read; `designUnread` is why, when no lens read the design. */
function designTally(db: Db, round: Pick<RoundRow, "id">): { findings: FindingRow[]; missing: Missing; fixed: number; read: boolean } {
  const findings = roundFindings(db, round.id);
  return { findings, missing: notReported(db, round.id), fixed: findings.filter((f) => f.answer === "fixed").length, read: wasRead(db, round.id) };
}

/**
 * Why no lens read the design, for the steer, the gate_ready line and the page: the failed lenses grouped by reason, so
 * a reason every lens shares is said once. The round's note is the reason only when no lens failed (the design's copy
 * gone before any ran); beside failed lenses it is about the findings file, not about why nothing was read.
 */
export function designUnread(missing: Missing, note: string | null): string {
  if (missing.length === 0) return note ?? "no lens reported";
  const byReason = new Map<string, string[]>();
  for (const m of missing) byReason.set(m.reason, [...(byReason.get(m.reason) ?? []), m.lens]);
  return [...byReason].map(([reason, lenses]) => `${lenses.join(", ")}: ${reason}`).join("; ");
}

/** The gate_ready line's cut of why the panel read nothing. */
const MAX_UNREAD_CHARS = 160;

/**
 * The design review's gate_ready clause: what its panel round found and how it was answered, pointing at `flowryn show`,
 * so a review whose page has no daemon copy (file://, without the findings section) still leads the reviewer to them.
 * A round no lens read says so and why, never "found nothing".
 */
export function designPanelLine(db: Db, round: Pick<RoundRow, "id" | "task_id" | "note">): string {
  const { findings, missing, fixed, read } = designTally(db, round);
  if (!read) return `design panel did not read the design (${sanitizeLine(designUnread(missing, round.note), MAX_UNREAD_CHARS)}): flowryn show ${round.task_id}`;
  const found = findings.length === 0 ? "design panel found nothing" : `${findings.length} design panel finding${findings.length === 1 ? "" : "s"} answered (${fixed} fixed)`;
  const unread = missing.length > 0 ? `, ${missing.map((m) => m.lens).join(", ")} did not report` : "";
  return `${found}${unread}: flowryn show ${round.task_id}`;
}

/**
 * The folded "Panel findings" part the daemon adds to its copy of a design review page (src/lavish/snapshot.ts):
 * who read the design, what did not report and why, and each finding with the designer's answer. Every word from a
 * lens or the worker is escaped. Empty without a round (a gate no design panel round opened).
 */
export function designPanelSection(db: Db, round: Pick<RoundRow, "id" | "note"> | null): string {
  if (!round) return "";
  const lenses = reviewers(roundLenses(db, round.id)).map((l) => l.lens);
  const { findings, missing, fixed, read } = designTally(db, round);
  if (!read) {
    return [
      `<details data-section="panel-findings"><summary>Panel findings (not reviewed: no lens read the design)</summary>`,
      `<p>Before this review, read-only lenses (${escapeHtml(lenses.join(", "))}) were to try to break the design.</p>`,
      `<p><strong>Not reviewed:</strong> no lens read this design (${escapeHtml(designUnread(missing, round.note))}). Nothing in it was checked by the panel.</p>`,
      "</details>",
    ].join("\n");
  }
  const counts = findings.length === 0 ? "none found" : `${findings.length}: ${fixed} fixed, ${findings.length - fixed} not a problem`;
  const unread = missing.length > 0 ? `; ${missing.length} lens${missing.length === 1 ? "" : "es"} did not report` : "";
  const items = findings.map((f) => {
    const where = `${f.file}${f.line !== null ? `:${f.line}` : ""}`;
    return [
      `<li><p><strong>${escapeHtml(`${f.id} · ${f.severity} · ${where}`)}</strong> (${escapeHtml((JSON.parse(f.lenses) as string[]).join(", "))})</p>`,
      `<p>${escapeHtml(f.finding)}</p>`,
      ...(f.evidence.length > 0 ? [`<p>Evidence: ${escapeHtml(f.evidence)}</p>`] : []),
      `<p>Check that would catch it: ${escapeHtml(f.next_check ?? "the lens named none")}</p>`,
      `<p>Answer: <strong>${escapeHtml(f.answer ?? "unanswered")}</strong>${f.why ? `: ${escapeHtml(f.why)}` : ""}</p></li>`,
    ].join("");
  });
  return [
    `<details data-section="panel-findings"><summary>Panel findings (${counts}${unread})</summary>`,
    `<p>Before this review, read-only lenses (${escapeHtml(lenses.join(", "))}) tried to break the design. Their findings are reviewers' output; each answer is the designer's, and a fixed answer says what changed.</p>`,
    ...(missing.length > 0 ? [`<p><strong>Did not report:</strong> ${escapeHtml(missing.map((m) => `${m.lens} (${m.reason})`).join("; "))}. Nothing from ${missing.length === 1 ? "it" : "them"} was read.</p>`] : []),
    findings.length > 0 ? `<ol>${items.join("")}</ol>` : "<p>The lenses that reported found nothing.</p>",
    "</details>",
  ].join("\n");
}

/** `show`'s panels field: present only when the task had a round. */
export function panelsField(db: Db, taskId: string, line: (text: string, max: number) => string): { panels?: Record<string, unknown>[] } {
  const rounds = panelView(db, taskId, line);
  return rounds.length > 0 ? { panels: rounds } : {};
}

/** Each lens call that ended in [since, until), with its task and spend: the one read of panel spend (the brief's line, `flowryn cost`). */
export function panelLensCosts(db: Db, since: number, until: number): { task_id: string; cost_usd: number | null; ended_at: number }[] {
  return db
    .query("SELECT r.task_id, l.cost_usd, l.ended_at FROM panel_lenses l JOIN panel_rounds r ON r.id = l.round_id WHERE l.ended_at >= ?1 AND l.ended_at < ?2 AND l.state IN ('done','failed')")
    .all(since, until) as { task_id: string; cost_usd: number | null; ended_at: number }[];
}

/** Lens calls that ended in the window, and their spend (the brief's spend line). */
export function panelSpend(db: Db, since: number, until: number, visible: (taskId: string) => boolean): { calls: number; usd: number } {
  const shown = panelLensCosts(db, since, until).filter((r) => visible(r.task_id));
  return { calls: shown.length, usd: shown.reduce((sum, r) => sum + (r.cost_usd ?? 0), 0) };
}
