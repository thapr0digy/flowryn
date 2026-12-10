import { FlowrynError } from "../api/errors.ts";
import type { FlowrynConfig } from "../config/config.ts";
import type { Db } from "../db/db.ts";
import type { Forge, PrRef, RunBase } from "../forge/types.ts";
import { landingQueued, mergeVerifyConfig, verifyConfig, type VerifyConfig } from "../verify/config.ts";
import { verifyPolicyId } from "../verify/policy.ts";
import { finishedUnder, type Verification } from "../verify/store.ts";
import type { GitRunner } from "./landed.ts";

/**
 * The merge check (docs/notes/2026-12-09-a-pr-merges-as.md): a direct PR whose
 * last green run tested it merged with an older main merges only once the
 * project's `merge_verify` steps passed on its merge with main as it is now.
 * Plain code: GitHub's run records say which main each run tested, git says
 * which main is now, and the verify queue runs the steps on a merge built in
 * the object store (src/verify/auto-merge.ts). Unset: nothing here runs.
 *
 * "Moved" is decided strictly: the newest pull_request run of each workflow at
 * the head must name today's main as its base. No run, or a run GitHub names
 * no base for, cannot prove it, so the merge is re-tested; never a pass by
 * absence.
 */

/** A merge check's verifications and requests are of `merge:<PR URL>`, never the PR's own ref, so no head verify ever counts one. */
export const MERGE_REF_PREFIX = "merge:";

export function mergeCheckRef(prUrl: string): string {
  return `${MERGE_REF_PREFIX}${prUrl}`;
}

/** Finished merge checks of one PR the gate reads looking for this exact merge: older ones are of mains long gone. */
const CHECKS_READ = 5;

/**
 * The project's merge-check config under today's config, or null when it has none (or its config is invalid: the daemon
 * refused it). A landing-queue or batch project has none: the queue tests each merge with main itself.
 */
export function mergeCheckConfig(config: FlowrynConfig, projectId: string): VerifyConfig | null {
  if (landingQueued(config, projectId, null)) return null;
  let verify: VerifyConfig | null;
  try {
    verify = verifyConfig(config, projectId);
  } catch {
    return null;
  }
  return verify ? mergeVerifyConfig(verify) : null;
}

export function mergeCheckPolicy(config: FlowrynConfig, projectId: string): string | null {
  const merge = mergeCheckConfig(config, projectId);
  return merge ? verifyPolicyId(merge) : null;
}

export interface MergeCheckFacts {
  policy: string;
  /** origin/<base> now, after a fetch. */
  main: string;
  /** The newest pull_request run of each workflow at the head, and the base it tested. */
  bases: RunBase[];
  /** Whether any run tested another main, or none can say. */
  moved: boolean;
  /** The newest finished merge check of exactly this merge (main, head), when main moved. */
  atMerge: Verification | null;
  /** Whether the task has a live auto-merge, which starts the merge check on a merge_check_required. */
  autoMerge: boolean;
}

export interface MergeCheckIo {
  db: Db;
  forge: Forge;
  git: GitRunner;
  /** The bounded network runner for the fetch of main. */
  fetchGit: GitRunner;
}

export interface MergeCheckAsk {
  policy: string;
  /** The project checkout: the fetch, and the object store the merge is built in. */
  cwd: string;
  /** The project's default branch, read as origin/<base>. */
  base: string;
  pr: PrRef;
  prUrl: string;
  head: string;
}

function short(sha: string): string {
  return sha.slice(0, 8);
}

function gitLine(r: { code: number; stderr: string }): string {
  const last = r.stderr.trim().split("\n").at(-1);
  return `exited ${r.code}${last ? `: ${last}` : ""}`;
}

/** origin/<base> after a fetch; a refusal that retries (forge_unavailable) when git cannot say. */
export async function fetchMain(io: Pick<MergeCheckIo, "git" | "fetchGit">, cwd: string, base: string): Promise<string> {
  const fetched = await io.fetchGit(["fetch", "--quiet", "--no-tags", "origin", base], cwd);
  if (fetched.code !== 0) throw new FlowrynError("forge_unavailable", `cannot fetch origin ${base} to compare with the PR's last green run (git ${gitLine(fetched)})`, "try again later");
  const read = await io.git(["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${base}^{commit}`], cwd);
  const main = read.stdout.trim();
  if (read.code !== 0 || main === "") throw new FlowrynError("forge_unavailable", `cannot read origin/${base} after its fetch (git ${gitLine(read)})`, "try again later");
  return main;
}

/** The newest finished merge check whose commit merges exactly `head` into `main` (main first parent, as GitHub's merge commit). */
async function checkOfMerge(io: Pick<MergeCheckIo, "db" | "git">, ask: MergeCheckAsk, main: string): Promise<Verification | null> {
  for (const v of finishedUnder(io.db, mergeCheckRef(ask.prUrl), ask.policy, CHECKS_READ)) {
    const parents = await io.git(["rev-parse", `${v.head_sha}^1`, `${v.head_sha}^2`], ask.cwd);
    if (parents.code !== 0) continue;
    const [first, second] = parents.stdout.trim().split("\n");
    if (first === main && second === ask.head) return v;
  }
  return null;
}

/** What the gate reads for the merge check: main now, the bases the PR's runs tested, and any check of this merge. Forge errors propagate. */
export async function readMergeCheck(io: MergeCheckIo, ask: MergeCheckAsk): Promise<Omit<MergeCheckFacts, "autoMerge">> {
  const bases = await io.forge.runBases(ask.pr, ask.head);
  const main = await fetchMain(io, ask.cwd, ask.base);
  const moved = bases.length === 0 || bases.some((b) => b.baseSha !== main);
  return { policy: ask.policy, main, bases, moved, atMerge: moved ? await checkOfMerge(io, ask, main) : null };
}

/** "ci tested 27885ad0", or why none can be said. */
function testedLine(bases: readonly RunBase[]): string {
  if (bases.length === 0) return "GitHub lists no pull_request run at this head, so which main it was tested on cannot be told";
  return bases.map((b) => `${b.workflow} tested ${b.baseSha ? short(b.baseSha) : "a base GitHub does not name"}`).join(", ");
}

/**
 * The gate's merge-check rule: when main moved since the PR's last green run, a passed merge check of its merge with
 * today's main, else a refusal: merge_check_failed for a failed check of exactly this merge, merge_check_required
 * otherwise (a live auto-merge then starts one).
 */
export function checkMergeResult(facts: MergeCheckFacts | undefined, task: string, base: string): void {
  if (!facts || !facts.moved) return;
  const at = facts.atMerge;
  if (at?.state === "passed") return;
  const why = `main moved to ${short(facts.main)} since the PR's last green run (${testedLine(facts.bases)})`;
  const byHand = `merge origin/${base} into the branch and deliver again (its CI then runs on today's main)`;
  if (at?.state === "failed") {
    throw new FlowrynError("merge_check_failed", `merge refused: ${why}, and merge check ${at.id} of its merge with today's main failed: ${at.detail ?? "no detail"}`, `flowryn verify show ${at.id}; ${byHand}`);
  }
  const help = facts.autoMerge ? `the auto-merge re-tests it (flowryn show ${task}); by hand: ${byHand}` : byHand;
  throw new FlowrynError("merge_check_required", `merge refused: ${why}; its merge with today's main is not re-tested`, help);
}

/** What the merge request records of the check: "unmoved", the passed check's id, or null when the project has none. */
export function mergeCheckNote(facts: MergeCheckFacts | undefined): string | null {
  if (!facts) return null;
  return facts.moved ? (facts.atMerge?.id ?? null) : "unmoved";
}
