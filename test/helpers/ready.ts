import { readFileSync, rmSync, statSync } from "node:fs";
import { gateDeadlines } from "../../src/runtime/bounded.ts";

/**
 * Deadlines that count from a tool being up, not from its spawn
 * (docs/notes/2026-10-22-fix-the-flaky-ai.md): under load, or on a freshly
 * written script's first exec on macOS, a spawn-based deadline can cut a tool
 * off before it started what the test checks.
 */

/** How long a tool gets to write its pid before the deadline starts anyway (and the case fails on it). */
const READY_CAP_MS = 20_000;

/** Has the tool written a whole pid line to `path`? */
function pidWritten(path: string): boolean {
  try {
    return /^\d+\n$/.test(readFileSync(path, "utf8"));
  } catch {
    return false;
  }
}

export interface ReadyOptions {
  /** How long each call waits for the pid before its deadline starts anyway. */
  capMs?: number;
  /**
   * Remove `pidFile` once a call has seen it, so a later call in `work` (the
   * next of several commands) gets no deadline before its own exit or the cap,
   * rather than one from its spawn because the first tool's pid is still there.
   */
  consume?: boolean;
}

/**
 * Run `work` with each call's deadline started once the tool has written
 * `pidFile` (gateDeadlines), and time it from that write. Throws when the
 * tool never got that far, so a case never passes without the process it
 * checks. The gate is cleared afterwards.
 */
export async function fromReady<T>(pidFile: string, work: () => Promise<T>, { capMs = READY_CAP_MS, consume = false }: ReadyOptions = {}): Promise<{ value: T; ms: number }> {
  let consumedAt: number | null = null;
  gateDeadlines(async ({ exited }) => {
    const leader = { exited: false };
    void exited.then(() => (leader.exited = true));
    const cap = Date.now() + capMs;
    while (!leader.exited && !pidWritten(pidFile) && Date.now() < cap) await Bun.sleep(5);
    if (consume && pidWritten(pidFile)) {
      consumedAt ??= statSync(pidFile).mtimeMs;
      rmSync(pidFile, { force: true });
    }
  });
  try {
    const value = await work();
    const readyAt = consumedAt ?? (pidWritten(pidFile) ? statSync(pidFile).mtimeMs : null);
    if (readyAt === null) throw new Error(`the tool never wrote ${pidFile} before its call ended`);
    return { value, ms: Date.now() - readyAt };
  } finally {
    gateDeadlines(null);
  }
}
