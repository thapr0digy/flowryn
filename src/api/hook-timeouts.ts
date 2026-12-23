import type { RequestTimeouts } from "../transport/unix.ts";

/**
 * How long a busy-signal hook process waits for the daemon before it steps
 * aside (exit 0, no output: src/cli/commands/hook.ts). Shared with the daemon,
 * which must not answer a hook with something that continues the turn once
 * the hook has already given up on the reply.
 */
export const HOOK_TIMEOUTS: RequestTimeouts = { connectMs: 300, replyMs: 2_000 };

/**
 * When a hook process that started at `startedAt` stops waiting for its reply,
 * at the latest: its own wait starts after the process has started, so this
 * errs early. Null when the start is unknown (an older CLI).
 */
export function hookReplyDeadline(startedAt: number | undefined): number | null {
  return startedAt === undefined ? null : startedAt + HOOK_TIMEOUTS.replyMs;
}
