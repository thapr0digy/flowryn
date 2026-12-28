import type { RequestTimeouts } from "../transport/unix.ts";

/**
 * Worker verbs and hooks: 300 ms connect, 2 s reply, then spool or step aside
 * (design section 12; a hook steps aside with exit 0 and no output). A few
 * hooks wait longer (`hookTimeouts`, src/cli/commands/hook.ts). Shared
 * with the daemon, which must not answer a hook with something that continues
 * the turn once the hook has already given up on the reply.
 */
export const WORKER_TIMEOUTS: RequestTimeouts = { connectMs: 300, replyMs: 2_000 };

/**
 * The Pi leader's confirm tools (flowryn_merge, flowryn_gate_pass, flowryn_decide) wait for the daemon's answer like a
 * CLI verb, not a busy-signal hook: you asked for the call and wait on it, so a daemon slowed by a loaded host must not
 * read as unreachable. The merge summary also reads GitHub before it answers.
 */
export const CONFIRM_TOOL_TIMEOUTS: RequestTimeouts = { connectMs: 300, replyMs: 60_000 };

/**
 * When a hook process that started at `startedAt` can no longer use a reply:
 * `budgetMs` after its start (by default the hook's own reply wait; its wait
 * starts after the process has started, so this errs early). Null when the
 * start is unknown (an older CLI).
 */
export function hookReplyDeadline(startedAt: number | undefined, budgetMs: number = WORKER_TIMEOUTS.replyMs): number | null {
  return startedAt === undefined ? null : startedAt + budgetMs;
}
