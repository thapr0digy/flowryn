import { findOpenItem, openItem, resolveItems } from "../attention/items.ts";
import type { TerminalBackend } from "../config/workers.ts";
import type { Db } from "../db/db.ts";
import { getMeta, setMeta } from "../db/db.ts";
import { appendEvent, type EventSource } from "../db/events.ts";
import { sanitizeLine } from "../util/sanitize.ts";

/**
 * A terminal host unreachable (design section 16): detected by socket errors,
 * the event subscription failing to connect or a call refused; dispatch refuses,
 * liveness reads unknown, and launches and the subscription retry with
 * backoff. You hear one P1 per episode. An episode starts at the first failure
 * after the host answered (or at startup) and ends when it answers again. Its P1
 * opens once the episode has lasted [herdr] unreachable_alert_ms and something
 * needs the host: an open run, or a dispatch, launch or phase it held up. A P1
 * you dismiss is not reopened within the same episode. It resolves when
 * the host answers. The episode lives in meta, so a daemon restart mid-outage
 * continues it rather than starting a new one.
 *
 * Each host has its own episode (docs/notes/2026-12-14-opt-in-live-db.md): with
 * one project on herdr-core and the rest on Herdr, one host answering never
 * ends the other's outage. Herdr keeps its original meta keys and item key.
 */

function keys(host: TerminalBackend): { since: string; detail: string; alerted: string; needed: string; item: string | null } {
  const prefix = host === "herdr" ? "herdr" : "hc";
  return {
    since: `${prefix}_down_since`,
    detail: `${prefix}_down_detail`,
    /** The episode (its start) whose P1 has opened. */
    alerted: `${prefix}_alerted_episode`,
    /** When something last needed the host and was held up by it. */
    needed: `${prefix}_needed_at`,
    item: host === "herdr" ? null : `terminal:${host}`,
  };
}

export const HOST_NAMES: Record<TerminalBackend, { name: string; check: string }> = {
  herdr: { name: "Herdr", check: "herdr session list" },
  hc: { name: "herdr-core (hc)", check: "open Herdr.app (flowryn never starts a core), then flowryn doctor" },
};

export interface HerdrEpisode {
  since: number;
  detail: string;
}

export function herdrEpisode(db: Db, host: TerminalBackend): HerdrEpisode | null {
  const k = keys(host);
  const since = Number(getMeta(db, k.since) ?? "");
  if (!Number.isFinite(since) || since <= 0) return null;
  return { since, detail: getMeta(db, k.detail) ?? "" };
}

/** A socket error: the host did not answer. Starts an episode unless one is running. Call inside a transaction. */
export function noteHerdrDown(db: Db, host: TerminalBackend, detail: string, source: EventSource, now: number): void {
  if (herdrEpisode(db, host)) return;
  const k = keys(host);
  const reason = sanitizeLine(detail, 120) || "no answer";
  setMeta(db, k.since, String(now));
  setMeta(db, k.detail, reason);
  appendEvent(db, { source, kind: "herdr.unreachable", payload: { detail: reason, host }, ts: now });
}

/** Something that needs the host was held up by it (a dispatch refused, a launch deferred). Call inside a transaction. */
export function noteHerdrNeeded(db: Db, host: TerminalBackend, detail: string, source: EventSource, now: number): void {
  noteHerdrDown(db, host, detail, source, now);
  setMeta(db, keys(host).needed, String(now));
}

/**
 * The host answered at `answeredAt`: ends its episode and resolves its P1. An answer older than the
 * episode (a read that finished before the outage began, recorded later) ends nothing. Returns whether
 * an episode ended. Call inside a transaction.
 */
export function noteHerdrUp(db: Db, host: TerminalBackend, source: EventSource, answeredAt: number): boolean {
  const episode = herdrEpisode(db, host);
  if (episode && episode.since > answeredAt) return false;
  return endHerdrEpisode(db, host, { kind: "herdr.reachable", resolution: "answered again" }, source, answeredAt);
}

/** Nothing uses the host any more (its watcher stopped): ends its episode and resolves its P1, as nothing would answer it again. Call inside a transaction. */
export function noteHerdrUnused(db: Db, host: TerminalBackend, source: EventSource, now: number): boolean {
  return endHerdrEpisode(db, host, { kind: "herdr.unused", resolution: "is no longer in use" }, source, now);
}

function endHerdrEpisode(db: Db, host: TerminalBackend, end: { kind: string; resolution: string }, source: EventSource, now: number): boolean {
  const episode = herdrEpisode(db, host);
  if (!episode) return false;
  const k = keys(host);
  setMeta(db, k.since, "");
  setMeta(db, k.detail, "");
  resolveItems(db, "herdr_unreachable", k.item, `${HOST_NAMES[host].name} ${end.resolution}`, now);
  appendEvent(db, { source, kind: end.kind, payload: { down_ms: now - episode.since, host }, ts: now });
  return true;
}

/**
 * Open the episode's one P1 when it is due: the outage has lasted `alertMs`
 * and an open run or a held-up request needs the host. Call inside a
 * transaction. Returns the item it opened.
 */
export function alertHerdrIfDue(db: Db, host: TerminalBackend, alertMs: number, now: number): string | null {
  const episode = herdrEpisode(db, host);
  if (!episode || now - episode.since < alertMs) return null;
  const k = keys(host);
  if (getMeta(db, k.alerted) === String(episode.since) || findOpenItem(db, "herdr_unreachable", k.item)) return null;
  const onHost = host === "hc" ? "herdr_session LIKE 'hc:%'" : "(herdr_session IS NULL OR herdr_session NOT LIKE 'hc:%')";
  const openRuns = (db.query(`SELECT COUNT(*) AS n FROM runs WHERE state NOT IN ('cleaned','failed','cancelled') AND ${onHost}`).get() as { n: number }).n;
  const neededAt = Number(getMeta(db, k.needed) ?? "");
  const heldUp = Number.isFinite(neededAt) && neededAt >= episode.since;
  if (openRuns === 0 && !heldUp) return null;
  setMeta(db, k.alerted, String(episode.since));
  const seconds = Math.round((now - episode.since) / 1000);
  const lasted = seconds < 90 ? `${seconds}s` : `${Math.round(seconds / 60)}m`;
  const event = appendEvent(db, { source: "reconciler", kind: "herdr.unreachable_alert", payload: { since: episode.since, detail: episode.detail, open_runs: openRuns, host }, ts: now });
  const runs = openRuns > 0 ? `, ${openRuns} open run(s) read liveness unknown` : "";
  const { name, check } = HOST_NAMES[host];
  return openItem(db, {
    kind: "herdr_unreachable",
    eventSeq: event.seq,
    ...(k.item ? { taskId: k.item } : {}),
    line: `${name} is unreachable for ${lasted} (${episode.detail}): dispatch is refused${runs}; flowrynd retries with backoff. Check: ${check}`,
    now,
  });
}
