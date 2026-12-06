import { getMeta, setMeta, type Db } from "../db/db.ts";
import { appendEvent, type NewEvent } from "../db/events.ts";

/**
 * Per-leader-session state kept as JSON in meta (the rewake, fresh-conversation
 * and loop states): one key per session, read back only when it names that
 * session. closeSession (src/lease/lease.ts) deletes the keys with the session.
 */

/** The stored state, or null when none is stored, the row is malformed or it names another session. */
export function readSessionMeta<T extends { session: string }>(db: Db, key: string, session: string): T | null {
  const raw = getMeta(db, key);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as T;
    return parsed?.session === session ? parsed : null;
  } catch {
    // A malformed row reads as none: the next write replaces it.
    return null;
  }
}

/** Store the state with one event of `kind` naming its session. Call inside a transaction. */
export function saveSessionMeta(db: Db, key: string, state: { session: string }, event: { source: NewEvent["source"]; kind: string; payload?: Record<string, unknown> }, now: number): void {
  setMeta(db, key, JSON.stringify(state));
  appendEvent(db, { source: event.source, kind: event.kind, payload: { session: state.session, ...event.payload }, ts: now });
}
