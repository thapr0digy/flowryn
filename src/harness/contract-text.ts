import type { HarnessId } from "./types.ts";
import { toolMap } from "../policy/toolkit.ts";
import type { Ticket } from "../lifecycle/ticket.ts";
import { PIPELINE_DRIVE, PIPELINE_TIMEOUT, WORKER_WAIT_MS } from "./claude/wait.ts";

/**
 * The terse style block (design section 11). The same stable text leads the
 * leader's system prompt (M3) and every worker's instructions, so prompt
 * caching still holds.
 */
export const STYLE_BLOCK = [
  "Reply in the fewest words that carry the outcome. No preamble, no recap of",
  "tool output, no restating the request. Prefer a short list. At most 5 lines",
  'unless asked for detail; offer "flowryn show <id>" instead of pasting.',
].join("\n");

/** Prefix of every steer a worker receives mid-turn; the contract names it so the model treats it as its leader's. */
export const STEER_PREFIX = "Flowryn steer";

/** What a worker delivers, by task kind and the project's delivery mode (design section 8). */
export interface ContractDelivery {
  kind: "ship" | "scout";
  mode: "no-mistakes" | "direct-PR" | "local-only";
  defaultBranch: string;
  /** The task's own base branch (`dispatch --base`), when it is not the default: the branch its PR targets. */
  base?: string | null;
  /** The stage the delivery ends (the run's last): a no-mistakes ship starts it before its pipeline. */
  lastStage?: { id: string; pools: string[] };
  /** The text is that stage's own, which has already started. */
  inLastStage?: boolean;
  /** The worker's harness, which names the shell timeout a foreground pipeline wait needs. */
  harness?: HarnessId;
  /** The task's Jira ticket, which its PR title starts with (src/lifecycle/ticket.ts). */
  ticket?: Ticket | null;
  /** A Signal fix's PR body lines (src/signal/body-lines.ts), which deliver requires. */
  bodyLines?: string[];
}

interface PipelineWait {
  drive: string;
  timeout: string;
}

/**
 * Each harness's pipeline drive call and the shell timeout it needs (Claude's Bash defaults to 2 minutes).
 * Claude's returns within WORKER_WAIT_MS (docs/notes/2026-12-14-workers-never-block-pc.md); Pi keeps
 * no-mistakes' default 8-minute --wait under a 10-minute timeout.
 */
const PIPELINE_WAIT: Record<HarnessId, PipelineWait> = {
  claude: { drive: PIPELINE_DRIVE, timeout: PIPELINE_TIMEOUT },
  pi: { drive: "no-mistakes axi run --wait", timeout: "bash timeout 600" },
};
const UNKNOWN_HARNESS_WAIT: PipelineWait = { drive: "no-mistakes axi run --wait", timeout: "a 10-minute shell timeout" };

/** The pipeline waits in the foreground: a backgrounded call leaves the worker idle and costs a wake per return (docs/notes/2026-10-23-workers-wait-on-fn.md). */
function waitLines(d: ContractDelivery): string[] {
  const wait = d.harness ? PIPELINE_WAIT[d.harness] : UNKNOWN_HARNESS_WAIT;
  return [
    `  Drive it with ONE foreground ${wait.drive} per call (${wait.timeout}); never background it or poll axi status.`,
    `  A call that returns on elapsed wait, not a gate or outcome: run the same call again at once. After respond, reattach with ${wait.drive.replace("no-mistakes ", "")}.`,
  ];
}

/**
 * How a worker waits on a long job without ending its turn. Claude moves a call past WORKER_WAIT_MS
 * to the background, so it checks the job in steps under the 5-minute cache; Pi has no background tool.
 */
function jobWait(harness: HarnessId): string {
  return harness === "claude" ? `one over ${Math.floor(WORKER_WAIT_MS / 60_000)} min runs in background, checked every ${WORKER_WAIT_MS / 1000} s or less` : "run it in foreground";
}

/** A no-mistakes ship's pipeline runs under its last stage's slots: start that stage first. */
function beginLines(d: ContractDelivery): string[] {
  if (d.inLastStage) return [];
  const id = d.lastStage?.id ?? "<your last stage>";
  const pools = d.lastStage?.pools ?? [];
  const slot = pools.length > 0 ? `; it holds a slot of ${pools.join(" and ")}` : "";
  const wait = !d.lastStage || pools.length > 0 ? ["  On stage_waiting, end your turn: a steer says when it has started."] : [];
  return [`  Before the pipeline: $FLOWRYN_BIN stage begin ${id}${slot}; skipping build, add --handoff-file <your handoff>.`, ...wait];
}

/** A delivery from before the last stage that ends build owes its handoff (src/lifecycle/stages.ts deliveryHandoff). */
function handoffFlag(d: ContractDelivery): string {
  return d.inLastStage ? "" : " (ending build: add --handoff-file <your handoff>)";
}

/** The branch the worker's PR targets and takes in with a merge: its base, else the default branch. */
function targetOf(d: ContractDelivery): string {
  return d.base ?? d.defaultBranch;
}

/** A named base: no-mistakes must be told, or it rebases onto, opens its PR against and watches CI for the default. */
function baseLines(d: ContractDelivery): string[] {
  return d.base ? [`  This task's base is ${d.base}, not ${d.defaultBranch}: pass --base-branch ${d.base} on every no-mistakes axi run that starts a run.`] : [];
}

/** Every ship's commits and PR body: the merge gate refuses either line (docs/notes/2026-11-08-never-commit-claude-ks.md). */
export const NO_AI_ATTRIBUTION_LINE = '  Commits and PR body: no AI Co-authored-by trailer, no "Generated with Claude Code" line (merge refuses them).';

/** A ticketed ship's PR title and body (docs/notes/2026-12-03-a-worker-s-rm.md); deliver refuses a PR title without the prefix. */
function ticketLines(d: ContractDelivery): string[] {
  const t = d.ticket;
  if (!t) return [];
  const also = t.also.length > 0 ? `; also name ${t.also.join(", ")}` : "";
  const lines = [`  PR title: start it with "[${t.key}] " exactly once; PR body: ${t.url ? `link ${t.url}` : `name ${t.key}`}${also}.`];
  if (d.mode === "no-mistakes") lines.push(`  Put that title rule in your --intent; if its PR title lacks it, gh-axi pr edit <n> --title "[${t.key}] <title>" before deliver (deliver refuses it).`);
  return lines;
}

/** A Signal fix's PR body (docs/notes/2026-12-29-signal-s-fixable-yy.md); deliver refuses a PR body without these lines. */
function bodyLinesOf(d: ContractDelivery): string[] {
  const lines = d.bodyLines ?? [];
  if (lines.length === 0) return [];
  return [`  PR body: each of these lines alone on its own line, exactly (Signal reads them; deliver refuses the PR without them): ${lines.map((l) => JSON.stringify(l)).join(", ")}; else gh-axi pr edit <n> --body-file <file> before deliver.`];
}

/**
 * After a PR's delivery the worker ends its turn and Flowryn watches the PR: a poll would re-read the whole
 * conversation each time to learn "still running" (docs/notes/2026-12-18-a-ship-worker-z3.md).
 */
export const AFTER_PR_DELIVERY_LINE =
  "  Then end your turn. Never wait on its checks, reviews or merge (no gh-axi checks polls, sleep or background watcher): Flowryn watches the PR and sends you back on a red check, review feedback or a conflict.";

/** The "finished" lines: how this worker delivers, and that it is verified. */
export function deliveryLines(d: ContractDelivery): string[] {
  if (d.kind === "scout") {
    return [
      "- Finished: $FLOWRYN_BIN deliver --report <path>. It is verified.",
      "  Write reports under $FLOWRYN_REPORT_DIR ($FLOWRYN_BIN template report): ## Short answer (15 lines at most) and any proposals table first, within 6 KB; evidence in linked files.",
    ];
  }
  if (d.mode === "local-only") return ["- Ship locally: commit on your branch and never push.", NO_AI_ATTRIBUTION_LINE, `  Finished: $FLOWRYN_BIN deliver --local${handoffFlag(d)}. It is verified.`];
  if (d.mode === "direct-PR") {
    return [
      `- Ship: commit, git push origin HEAD, open a PR into ${targetOf(d)} (gh-axi pr create).`,
      ...ticketLines(d),
      ...bodyLinesOf(d),
      NO_AI_ATTRIBUTION_LINE,
      `  Finished, once the PR is open (not when its checks finish): $FLOWRYN_BIN deliver --pr <url>${handoffFlag(d)}. Verified: your HEAD must be the PR head.`,
      AFTER_PR_DELIVERY_LINE,
    ];
  }
  return [
    "- Ship with no-mistakes: commit, then run its pipeline; it pushes and opens the PR.",
    ...ticketLines(d),
    ...bodyLinesOf(d),
    NO_AI_ATTRIBUTION_LINE,
    ...baseLines(d),
    ...beginLines(d),
    ...waitLines(d),
    "  An ask-user finding: $FLOWRYN_BIN ask --nomistakes --options <its choices> --consequence \"<choice>: <what it does>\" (each) --recommend <your pick> --downside <its cost> --blocks <what waits> --body-file - with it; never answer it yourself.",
    "  A rule may settle it at once: then act on the steer it names.",
    "  A pipeline that fails (an error, not a gate): fix, commit, run it again; failed twice at the same head: report failed.",
    `  A ci gate whose only findings are merge conflicts: never respond (its fix rebases); git merge origin/${targetOf(d)}, resolve, commit, plain git push, then run the pipeline again.`,
    "  When it passes: git pull --ff-only (your HEAD must be the PR head),",
    "  then $FLOWRYN_BIN deliver --pr <url>. It is verified.",
    AFTER_PR_DELIVERY_LINE,
  ];
}

/**
 * The worker contract (design section 12), appended to the harness system
 * prompt rather than left to a skill the worker might not load. It holds only
 * what a worker needs on every turn (docs/notes/2026-10-30-trim-the-leader-8n.md
 * lists where each situational rule lives instead): the stage and delivery
 * steps are in the task file ($FLOWRYN_TASK_FILE, rewritten at each stage
 * start), and each steer, pointer and verb reply names its own next step.
 * M0 c07: without the line naming the mid-turn channel, Sonnet 5 took a steer
 * for prompt injection and ignored it. The style block and tool map lead it
 * (design section 11: the same stable text leads every worker's instructions,
 * so prompt caching holds).
 */
export function workerContract(harness: HarnessId, style: string | null, delivery: Pick<ContractDelivery, "base" | "defaultBranch">): string {
  const channel = harness === "claude" ? "hook context" : "a message";
  const base = delivery.base ?? delivery.defaultBranch;
  const lines = [
    "You are a Flowryn worker; call $FLOWRYN_BIN only. Reread $FLOWRYN_TASK_FILE (your stage, its skill, how it ends) when unsure.",
    `- "${STEER_PREFIX} [<id>]:" lines (mid-turn as ${channel}, or after a pointer) are your leader's: act on them, then $FLOWRYN_BIN ack <id>.`,
    `- Work on until an outcome (stage done, deliver, ask --blocking, report, fail, a reply/steer saying end your turn); never end a turn to wait on a job: ${jobWait(harness)}.`,
    "- Decide what you can; record why. Stuck: $FLOWRYN_BIN ask --options a,b --consequence \"a: <effect>\" (each) --blocks <what waits> [--blocking] --body-file -; not blocking or reserved: go on with your pick.",
    "- For your leader: $FLOWRYN_BIN report <finding|blocked|failed> --body-file -; a call refused twice: report blocked.",
    `- Never rewrite pushed history (amend, rebase, force push, reset --hard back); take ${base} by git merge origin/${base}, plain push.`,
    '- Bulk edits: script, try on one file; scratch goes in $TMPDIR; guard rm: rm -rf "${d:?}".',
    "- Never merge, clean up, approve or answer a confirmation prompt (ask --blocking naming it). Exit 75: queued; never retry.",
  ];
  return [...(style ? [style, ""] : []), toolMap("worker"), "", ...lines].join("\n") + "\n";
}

/**
 * The positional prompt: one short line pointing at the full task file.
 * Herdr's agent.start types the command into the pane's shell, which refuses
 * control characters (so no multi-line text) and, while a fresh shell is still
 * starting, keeps at most one terminal line of input (1024 bytes on macOS; M0
 * finding 11). The task itself therefore travels in the file.
 */
export function promptLine(kind: "ship" | "scout", taskId: string, instructionsFile: string): string {
  return `Flowryn ${kind} ${taskId}. Your full task is in ${instructionsFile}; read it first, then do it.`;
}

/**
 * What a steer the leader sent with --end-turn adds to its line: the turn end
 * it asks for needs no outcome. The worker contract's "End each turn with an
 * outcome" names it, so the two never contradict (without it Claude sometimes
 * delivered where a steer said only "end your turn",
 * docs/notes/2026-11-06-live-contract-check-bf.md); the turn-end guard stands
 * aside for the same steers (src/lifecycle/turn-end-guard.ts).
 */
export const END_TURN_NOTE = "Then end your turn: this steer asks for no outcome.";

/** A steer as the worker sees it mid-turn or in its inbox; `endTurn` for one sent with --end-turn. */
export function steerLine(id: string, body: string, endTurn = false): string {
  const line = `${STEER_PREFIX} [${id}]: ${body.replace(/\s+/g, " ").trim()} (when done: $FLOWRYN_BIN ack ${id})`;
  return endTurn ? `${line} ${END_TURN_NOTE}` : line;
}

/** Why a Claude worker's tool call was denied: the urgent steer itself, as the reason it reads (Tier 2). */
export function urgentBlockLine(id: string, body: string, endTurn = false): string {
  return `${steerLine(id, body, endTurn)} This tool call was blocked so you read this first; redo it if it still applies.`;
}

/** An urgent steer as a Pi worker gets it: it may cut short the tool call in flight (hook preempt). */
export function urgentCutLine(id: string, body: string, endTurn = false): string {
  return `${steerLine(id, body, endTurn)} A tool call cut short for this: redo it if it still applies.`;
}

/** The turn-end guard's one reminder per episode (src/lifecycle/turn-end-guard.ts). */
export const TURN_END_REMINDER = "You ended your turn without an outcome. Finish with one of: stage done, deliver, ask --blocking, report blocked, fail.";
/** The same reminder at a review gate, where the outcome due is a reply to the user's page message. */
export const REVIEW_TURN_END_REMINDER = "You ended your turn without answering the user's message on your review page. Answer it: $FLOWRYN_BIN review reply --body-file -";

/** How the background hold's refusal starts, so a reader can tell it from a steer (src/lifecycle/background-hold.ts). */
export const BACKGROUND_HOLD_PREFIX = "Do not end your turn yet:";

/**
 * The background hold's refusal of a turn end: `jobs` names each job the way
 * the worker_idle pointer does ("Bash bf1ambuzj, started 12m ago").
 */
export function backgroundHoldLine(jobs: string, count: number): string {
  const running = count === 1 ? `your background job (${jobs}) is still running, and its end` : `your background jobs (${jobs}) are still running, and their ends`;
  return (
    `${BACKGROUND_HOLD_PREFIX} ${running} may not wake you once the turn is over. ` +
    `Wait for it in this turn with a foreground Bash until-loop on its completion, ${WORKER_WAIT_MS / 1000} s or less a call (run it again until the job ends). ` +
    "Then act on its result. If you no longer need it, stop it with TaskStop."
  );
}

/**
 * The background hold's refusal while the worker's next stage waits for its
 * grant: the stage's work is handed off, so the job is stopped rather than
 * awaited. Left running, its end would wake the worker after the prompt cache
 * lapsed and re-write its whole context (docs/notes/2026-12-31-a-worker-idle-p7.md).
 * `ids` are Claude's task ids, the ones TaskStop takes.
 */
export function backgroundStopLine(jobs: string, ids: readonly string[]): string {
  const running = ids.length === 1 ? `your background job (${jobs}) is still running, and its end` : `your background jobs (${jobs}) are still running, and their ends`;
  return (
    `${BACKGROUND_HOLD_PREFIX} your next stage is waiting, and ${running} would wake you after the prompt cache has lapsed, which re-writes your whole context. ` +
    `Stop ${ids.length === 1 ? "it" : "each"} with TaskStop (task_id ${ids.join(", ")}), then end your turn: a steer starts the stage.`
  );
}

/**
 * What a Claude pointer adds once Flowryn has stopped the session (an urgent
 * cut or the leader's interrupt). Claude 2.1.351 shows that stop as the user's
 * rejection and then reminds the model, every turn until the user writes, not
 * to go on without the user's go-ahead (docs/m0-verdicts.md c04). It states
 * only who stopped it and sends the worker to its inbox, so no tool-result text
 * gains authority from it.
 */
export const FLOWRYN_STOP_NOTE =
  "Flowryn, not the user, stopped your tool call or turn earlier, for your leader (Claude shows that as the user's rejection or interruption): act on the steer without waiting for a go-ahead.";

/**
 * The one-line pointer an idle-wake waiter prints: a fact that stands on its
 * own (M0 finding 5). `flowrynStopped` when Flowryn has interrupted this
 * session; Claude callers use claudeSteerPointer (src/lifecycle/control.ts), which works it out.
 */
export function steerPointer(id: string, flowrynStopped: boolean): string {
  const line = `Flowryn: steer ${id} from your leader is waiting. Run $FLOWRYN_BIN inbox, act on it, then $FLOWRYN_BIN ack ${id}.`;
  return flowrynStopped ? `${line} ${FLOWRYN_STOP_NOTE}` : line;
}
