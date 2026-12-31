import { cancelClaimRound, claimCounts, claimsOf, openClaimRound, previousClaimRound, type ClaimRoundRow } from "../claims/store.ts";
import type { StageDef } from "../config/workflows.ts";
import { tx, type Db } from "../db/db.ts";
import { appendEvent } from "../db/events.ts";
import { sanitizeLine } from "../util/sanitize.ts";
import type { ChangedFiles } from "../verify/changed.ts";
import { RISKY_PATHS, riskyFiles } from "../verify/risk.ts";
import { isHeld } from "./hold.ts";
import { openOperation } from "./operations.ts";
import { getRunWithPolicy, isTerminal, type RunWithPolicy } from "./runs.ts";
import { resumableSession } from "./send-back.ts";
import { positionOf, requestStage, type StagePos } from "./stages.ts";

/**
 * Whether a `verifier = "risky"` stage runs its verifier. The scheduler asks once per claim round, in the grant that
 * would start it and before any slot is taken. The verifier runs when the round carries claims only it checks, the last
 * round failed, a risky file changed, or the changed files are unknown or none; else it is skipped and the next stage requested.
 */

export interface RiskyVerifierDeps {
  db: Db;
  now(): number;
  /** The files the run's worktree changed since it left its base; absent, they are unknown. */
  changedFiles?(run: RunWithPolicy): Promise<ChangedFiles>;
}

const REQUIRED_EVENT = "verifier.required";
const SKIPPED_EVENT = "verifier.skipped";
const SHOWN_FILES = 3;

interface Assessment {
  runs: boolean;
  reason: string;
  /** How many files changed; null when git was not read, or could not be. */
  files: number | null;
}

/** The round to decide, or null when there is nothing to decide. */
export function undecidedRound(db: Db, run: RunWithPolicy, stage: StageDef): ClaimRoundRow | null {
  if (!stage.risky || run.stage_state !== "waiting" || isTerminal(run.state) || isHeld(run) || run.parked_session !== null) return null;
  if (openOperation(db, run.id) !== null) return null;
  const round = openClaimRound(db, run.id, stage.id);
  return round === null || round.head_sha !== null || isRequired(db, round) ? null : round;
}

function isRequired(db: Db, round: ClaimRoundRow): boolean {
  return db.query("SELECT 1 FROM events WHERE run_id = ?1 AND kind = ?2 AND json_extract(payload, '$.round') = ?3 LIMIT 1").get(round.run_id, REQUIRED_EVENT, round.id) !== null;
}

/** "run": grant as usual. "skipped": the next stage is requested. "moved": the run changed meanwhile. */
export async function decideRiskyVerifier(deps: RiskyVerifierDeps, run: RunWithPolicy, pos: StagePos): Promise<"run" | "skipped" | "moved"> {
  const { db, now } = deps;
  const round = undecidedRound(db, run, pos.stage);
  if (round === null) return "moved";
  const recorded = recordedReason(db, round);
  const { runs, reason, files } = recorded === null ? await assessFiles(deps, run, pos.stage) : { runs: true, reason: recorded, files: null };
  return tx(db, () => {
    const current = getRunWithPolicy(db, run.id);
    if (current === null || undecidedRound(db, current, positionOf(db, current, current.kind).stage)?.id !== round.id) return "moved";
    const decided = (kind: string) => appendEvent(db, { source: "daemon", kind, runId: run.id, taskId: run.task_id, payload: { round: round.id, stage: pos.stage.id, reason, files }, ts: now() });
    if (runs) {
      decided(REQUIRED_EVENT);
      return "run";
    }
    cancelClaimRound(db, run.id, pos.stage.id, `skipped: ${reason}`, now());
    decided(SKIPPED_EVENT);
    // Entering the verifier asked for a new session; without it the builder's own carries on where it can.
    current.pending_launch = resumableSession(current, pos.def.stages[pos.index + 1]!) ? "relaunch" : "stage";
    requestStage(db, current, pos.def, pos.index + 1, `The verifier did not run: ${reason}. No fresh session tried this change in the running app.`, now());
    return "skipped";
  });
}

/** Why the round must run whatever files changed, from Flowryn's own records; null when they do not say so. */
function recordedReason(db: Db, round: ClaimRoundRow): string | null {
  const { design, review } = claimCounts(claimsOf(round));
  if (design + review > 0) return `its claims include ${design} from the design and ${review} from the review panel`;
  const previous = previousClaimRound(db, round);
  return previous?.state === "failed" ? `the last verifier round (${previous.id}) failed` : null;
}

/** Files that cannot be read, or matched, count as risky. */
function unknownFiles(why: string): Assessment {
  return { runs: true, reason: `the changed files could not be read (${sanitizeLine(why)})`, files: null };
}

async function assessFiles(deps: RiskyVerifierDeps, run: RunWithPolicy, stage: StageDef): Promise<Assessment> {
  try {
    if (!deps.changedFiles) return unknownFiles("nothing reads them here");
    const changed = await deps.changedFiles(run);
    if ("error" in changed) return unknownFiles(changed.error);
    const files = changed.files.length;
    // A builder can empty the list by moving the local base branch or detaching the worktree at it.
    if (files === 0) return { runs: true, reason: "no changed files were found", files };
    const risky = riskyFiles(stage.risky_paths ?? RISKY_PATHS, changed.files);
    if (risky.length === 0) return { runs: false, reason: `none of the ${files} file${files === 1 ? "" : "s"} changed is a risky path`, files };
    const more = risky.length - SHOWN_FILES;
    const shown = risky.slice(0, SHOWN_FILES).map((file) => sanitizeLine(file)).join(", ");
    return { runs: true, reason: `risky files changed: ${shown}${more > 0 ? ` (+${more} more)` : ""}`, files };
  } catch (error) {
    return unknownFiles(error instanceof Error ? error.message : String(error));
  }
}
