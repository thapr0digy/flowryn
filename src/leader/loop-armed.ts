import type { Db } from "../db/db.ts";
import { readSessionMeta, saveSessionMeta } from "./session-meta.ts";

/**
 * Whether a Claude leader's `/loop` is armed (task a-leader-that-r5). After a
 * /clear the leader forgot to start its loop again while work was in flight.
 * The pre-tool hook records each ScheduleWakeup it allows: its due time, or
 * that the leader stopped the loop. The Stop hook of a turn that ends with
 * work in flight or ready, no wake-up armed and no stop this conversation
 * continues the turn once, naming [leader] loop_prompt.
 *
 * The state lives in meta (`leader_loop:<session>`), dies with the session
 * (src/lease/lease.ts closeSession) and starts over with each new
 * conversation (a /clear, resume or new session; not a compaction).
 */

export interface LoopState {
  session: string;
  /** When the last allowed ScheduleWakeup is due, or null. */
  due: number | null;
  /** The leader called ScheduleWakeup with stop: true in this conversation. */
  stopped: boolean;
  /** The turn the Stop hook last asked for the loop in, or null. */
  nudged: number | null;
}

export function loopKey(session: string): string {
  return `leader_loop:${session}`;
}

export function loopState(db: Db, session: string): LoopState {
  return readSessionMeta<LoopState>(db, loopKey(session), session) ?? { session, due: null, stopped: false, nudged: null };
}

function saveLoop(db: Db, state: LoopState, kind: string, payload: Record<string, unknown>, now: number): void {
  saveSessionMeta(db, loopKey(state.session), state, { source: "hook", kind, payload }, now);
}

/** The pre-tool hook allowed a ScheduleWakeup: record its due time, or the stop. Call inside the hook's transaction. */
export function noteWake(db: Db, session: string, input: { delaySeconds?: unknown; stop?: unknown } | null | undefined, now: number): void {
  const state = loopState(db, session);
  if (input?.stop === true) return saveLoop(db, { ...state, due: null, stopped: true }, "leader.loop_stopped", {}, now);
  if (typeof input?.delaySeconds !== "number") return;
  const due = now + input.delaySeconds * 1000;
  saveLoop(db, { ...state, due, stopped: false }, "leader.loop_armed", { due }, now);
}

/**
 * A new turn started: one that starts at or after the wake-up's due time is
 * the wake firing, so the wake-up is spent and the turn must re-arm. A turn
 * that started before the due time leaves it armed: the wake cannot fire
 * until that turn ends. Call inside the hook's transaction.
 */
export function noteTurnStart(db: Db, session: string, now: number): void {
  const state = loopState(db, session);
  if (state.due === null || now < state.due) return;
  saveLoop(db, { ...state, due: null }, "leader.loop_fired", { due: state.due }, now);
}

/** A new conversation began (not a compaction): no loop is armed in it yet. Call inside the hook's transaction. */
export function resetLoop(db: Db, session: string, source: string): void {
  if (source === "compact") return;
  db.query("DELETE FROM meta WHERE key = ?1").run(loopKey(session));
}

/** Armed: an allowed wake-up has not fired yet (noteTurnStart spends it). */
export function loopArmed(state: LoopState): boolean {
  return state.due !== null;
}

/** The work a leader's loop follows, as its lens sees it. */
export interface LoopWork {
  inFlight: number;
  ready: number;
}

/**
 * Why the Stop hook should ask for the loop, or null: work in flight or
 * ready, no wake-up armed, no stop this conversation, and not asked already
 * this turn. Pure.
 */
export function loopNudgeDue(state: LoopState, work: LoopWork, turn: number): boolean {
  if (state.stopped || state.nudged === turn) return false;
  if (work.inFlight === 0 && work.ready === 0) return false;
  return !loopArmed(state);
}

/** The Stop hook asked: record the turn so the next Stop of this turn passes. Call inside the hook's transaction. */
export function noteNudged(db: Db, state: LoopState, work: LoopWork, turn: number, now: number): void {
  saveLoop(db, { ...state, nudged: turn }, "leader.loop_nudged", { turn, in_flight: work.inFlight, ready: work.ready }, now);
}

/** The line the Stop hook continues the turn with. */
export function loopNudgeLine(work: LoopWork, loopPrompt: string): string {
  return `Flowryn loop: ${work.inFlight} run(s) in flight and ${work.ready} ready queued task(s), but no loop wake-up is armed in this conversation. Start the loop now with the loop skill: ${loopPrompt}. If you mean to leave it off, call ScheduleWakeup with stop: true.`;
}
