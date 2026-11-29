import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { WorkersConfig } from "../config/workers.ts";
import type { HarnessId } from "../harness/types.ts";
import { runBounded, type BoundedOptions, type BoundedResult } from "../runtime/bounded.ts";
import { scrubbedEnv } from "../runtime/child-env.ts";
import { askArgs, askEnv, PiMeter, readClaudeResult, type AskOutcome } from "./harness.ts";
import { usd } from "./view.ts";

/**
 * One read-only print-mode call over a worker's checkout, shared by the verify review step
 * (src/verify/review.ts) and the review panel's lenses (src/panel/runner.ts). The checkout's own
 * context files are the worker's, so Claude runs in an empty directory beside it and reads it through
 * --add-dir with Read, Grep and Glob only (no web: nothing in the repo leaves through a fetch), and Pi
 * runs in it with --no-context-files and --no-approve. Capped by `maxUsd` (Claude's own cap; Pi's meter)
 * and a deadline. Never throws.
 */

/** Claude's tools for a read-only review: reading the checkout only, no web. */
export const CLAUDE_REVIEW_TOOLS = ["Read", "Grep", "Glob"] as const;
const KEPT_BYTES = 4 * 1024 * 1024;

export interface ReadOnlyCall {
  label: string;
  harness: HarnessId;
  binary: string;
  workers: WorkersConfig;
  /** The contract text, appended to the harness's system prompt. */
  contract: string;
  /** A private directory for the contract file and Claude's empty cwd. */
  dir: string;
  /** Prefixes the contract file's and the empty cwd's names in `dir` (the verify review's are review-contract.md and review-cwd). */
  prefix?: string;
  /** What the timeout reason says was awaited: "no <awaiting> within N s" (default: reply). */
  awaiting?: string;
  /** The checkout the call reads. */
  worktree: string;
  /** More folders the call reads beside the checkout (a design panel's copy of the design). */
  alsoReads?: readonly string[];
  /** The prompt, on stdin. */
  prompt: string;
  maxUsd: number;
  timeoutMs: number;
  signal?: AbortSignal;
  env?: Record<string, string>;
  /** Tests: the call itself (default: runBounded). */
  call?(argv: string[], opts: BoundedOptions): Promise<BoundedResult>;
}

export type ReadOnlyResult = { ok: true; text: string; costUsd: number | null } | { ok: false; reason: string; timedOut: boolean; aborted: boolean; spawnFailed: boolean; costUsd: number | null };

function none(reason: string, costUsd: number | null, more: Partial<{ timedOut: boolean; aborted: boolean; spawnFailed: boolean }> = {}): ReadOnlyResult {
  return { ok: false, reason, costUsd, timedOut: more.timedOut ?? false, aborted: more.aborted ?? false, spawnFailed: more.spawnFailed ?? false };
}

export async function readOnlyCall(input: ReadOnlyCall): Promise<ReadOnlyResult> {
  try {
    mkdirSync(input.dir, { recursive: true, mode: 0o700 });
    const prefix = input.prefix ?? "";
    const contractFile = join(input.dir, `${prefix}contract.md`);
    writeFileSync(contractFile, `${input.contract}\n`, { mode: 0o600 });
    const claude = input.harness === "claude";
    const cwd = claude ? join(input.dir, `${prefix}cwd`) : input.worktree;
    if (claude) mkdirSync(cwd, { recursive: true, mode: 0o700 });
    const argv = askArgs({ harness: input.harness, binary: input.binary, workers: input.workers, contractFile, maxUsd: input.maxUsd, ...(claude ? { tools: CLAUDE_REVIEW_TOOLS, addDirs: [input.worktree, ...(input.alsoReads ?? [])] } : { untrustedCwd: true }) });
    const controller = new AbortController();
    input.signal?.addEventListener("abort", () => controller.abort(), { once: true });
    if (input.signal?.aborted) controller.abort();
    const meter = input.harness === "pi" ? new PiMeter() : null;
    let overCap = false;
    const result = await (input.call ?? runBounded)(argv, {
      label: input.label,
      timeoutMs: input.timeoutMs,
      cwd,
      env: askEnv(input.harness, input.workers, input.env ?? scrubbedEnv(process.env)),
      stdin: input.prompt,
      signal: controller.signal,
      maxOutputBytes: KEPT_BYTES,
      ...(meter
        ? {
            onStdout: (chunk: Uint8Array) => {
              if (meter.feed(chunk) > input.maxUsd && !overCap) {
                overCap = true;
                controller.abort();
              }
            },
          }
        : {}),
    });
    const outcome: AskOutcome = meter ? meter.outcome() : readClaudeResult(result.stdout);
    if (overCap) return none(`it spent ${usd(meter!.costUsd)}, over its ${usd(input.maxUsd)} cap`, meter!.costUsd);
    if (result.timedOut) return none(`no ${input.awaiting ?? "reply"} within ${Math.round(input.timeoutMs / 1000)} s`, outcome.costUsd, { timedOut: true });
    if (result.aborted) return none("stopped", outcome.costUsd, { aborted: true });
    if (result.spawnError !== null) return none(`${input.harness} did not start: ${result.spawnError}`, null, { spawnFailed: true });
    if (outcome.kind === "over_cap") return none(`it reached its ${usd(input.maxUsd)} cap (${outcome.detail})`, outcome.costUsd);
    if (outcome.kind === "error") return none(`${outcome.detail}${result.code !== 0 ? ` (exit ${result.code})` : ""}`, outcome.costUsd);
    return { ok: true, text: outcome.text, costUsd: outcome.costUsd };
  } catch (error) {
    return none((error as Error).message, null);
  }
}
