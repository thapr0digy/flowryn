import type { Db } from "../db/db.ts";
import { isSerious, MAX_PROOF_CHARS, sameSpot, type LensFinding, type Proof } from "../panel/merge.ts";
import { checkerOf, reviewers, roundLenses, type RoundRow } from "../panel/store.ts";
import { sanitizeLine } from "../util/sanitize.ts";
import { MAX_CLAIM_CHARS } from "./extract.ts";

/**
 * The review panel's serious findings as claims for a verifier's round: each says the build does not have the problem,
 * whatever the builder answered, so the verifier tests what the reviewers raised. Read from the lenses' own rows,
 * because the merged list loses the trigger of a finding joined with one that has none.
 */

export const MAX_REVIEW_CLAIMS = 20;
const FINDING_CHARS = 120;
const TRIGGER_CHARS = 80;
/** The lenses whose trigger shows a problem in the running app; a `tests` trigger only names a path no test covers. */
const CARRIED_LENSES: readonly string[] = ["security", "blast-radius"];

export interface ReviewClaim {
  source: "review-panel";
  /** "Review finding N (where it came from): the build does not have this problem", one line of at most MAX_CLAIM_CHARS. */
  text: string;
  file: string;
  line: number | null;
  /** The whole trigger, which `text` cuts short. */
  trigger: string;
}

/** `cut`: how many more serious findings there were past the ones carried. */
export interface ReviewClaims {
  claims: ReviewClaim[];
  cut: number;
}

type ProvenFinding = LensFinding & { proof: Proof };

function isCarried(f: LensFinding): f is ProvenFinding {
  return CARRIED_LENSES.includes(f.lens) && isSerious(f.severity) && f.proof !== undefined;
}

/** A round's carried findings in lens order, then as reported, without those its checker disproved. */
function standingFindings(db: Db, roundId: string): ProvenFinding[] {
  const disproved = (checkerOf(db, roundId)?.checked ?? []).filter((c) => c.verdict === "disproved");
  return reviewers(roundLenses(db, roundId))
    .filter((l) => l.state === "done" && l.findings !== null)
    .flatMap((l) => JSON.parse(l.findings!) as LensFinding[])
    .filter(isCarried)
    .filter((f) => !disproved.some((d) => sameSpot(d, f)));
}

function claimOf(f: ProvenFinding, roundId: string, n: number): ReviewClaim {
  const text = `Review finding ${n} (panel round ${roundId}, ${f.lens}): the build does not have this problem: ${sanitizeLine(f.finding, FINDING_CHARS)}. To trigger it: ${sanitizeLine(f.proof.trigger, TRIGGER_CHARS)}`;
  return { source: "review-panel", text: sanitizeLine(text, MAX_CLAIM_CHARS), file: f.file, line: f.line, trigger: sanitizeLine(f.proof.trigger, MAX_PROOF_CHARS) };
}

/**
 * The run's claims from its settled review panel rounds, oldest round first, so a later round only adds at the end and
 * claim ids stay the same between verifier rounds. One raised again is carried once, as first worded.
 */
export function reviewClaims(db: Db, runId: string): ReviewClaims {
  const rounds = db.query("SELECT id FROM panel_rounds WHERE run_id = ?1 AND state = 'settled' AND design IS NULL ORDER BY created_at, round_no").all(runId) as Pick<RoundRow, "id">[];
  const kept: { finding: ProvenFinding; roundId: string }[] = [];
  for (const { id } of rounds) {
    for (const finding of standingFindings(db, id)) if (!kept.some((k) => sameSpot(k.finding, finding))) kept.push({ finding, roundId: id });
  }
  const claims = kept.slice(0, MAX_REVIEW_CLAIMS).map((k, i) => claimOf(k.finding, k.roundId, i + 1));
  return { claims, cut: kept.length - claims.length };
}
