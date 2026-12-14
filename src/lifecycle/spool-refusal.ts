import { openItem } from "../attention/items.ts";
import type { Db } from "../db/db.ts";
import { sanitizeLine } from "../util/sanitize.ts";
import { getRun, isTerminal, taskTitle } from "./runs.ts";
import { createSteer } from "./steers.ts";

export interface SpoolRefusal {
  ulid: string;
  runId: string | null;
  /** The spooled call's verb, when its file could be read. */
  verb: string | null;
  /** The daemon's error body, or a plain reason. */
  reason: unknown;
  /** The spool.rejected event that records it. */
  eventSeq: number;
  now: number;
}

/** A refusal as one line: `code: message (help)`. */
export function spoolReasonLine(reason: unknown): string {
  if (typeof reason === "string") return reason;
  if (reason && typeof reason === "object") {
    const { code, message, help } = reason as { code?: unknown; message?: unknown; help?: unknown };
    const head = [code, message].filter((part) => typeof part === "string" && part.length > 0).join(": ");
    if (head.length > 0) return typeof help === "string" && help.length > 0 ? `${head} (${help})` : head;
  }
  return "refused";
}

/**
 * A spooled call the daemon refused never applied, while its worker was told
 * "queued, never retry it". So the worker hears why in a steer, and the leader
 * gets a spool_refused item. Call inside the spool.rejected event's
 * transaction. Returns the steered run (notify its bus after commit), or null
 * when no open run holds the call.
 */
export function tellSpoolRefusal(db: Db, refusal: SpoolRefusal): string | null {
  const run = refusal.runId ? getRun(db, refusal.runId) : null;
  if (!run || isTerminal(run.state)) return null;
  const call = refusal.verb ? `\`${refusal.verb}\`` : "call";
  const why = spoolReasonLine(refusal.reason);
  createSteer(db, run, `Your spooled ${call} (${refusal.ulid}) did not apply: the daemon refused it: ${why}. Fix what it names, then run it again.`, refusal.now);
  openItem(db, {
    kind: "spool_refused",
    eventSeq: refusal.eventSeq,
    taskId: run.task_id,
    runId: run.id,
    line: sanitizeLine(`${taskTitle(db, run.task_id)}: its spooled ${call} was refused (${why}); the worker was told to fix it and run it again`),
    now: refusal.now,
  });
  return run.id;
}
