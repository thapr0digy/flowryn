import { existsSync } from "node:fs";
import { clockLabel, getAway } from "../attention/away.ts";
import { getMeta, setMeta, tx, type Db } from "../db/db.ts";
import { appendEvent } from "../db/events.ts";
import { allLeases, getSession, type LeaderSessionRow } from "../lease/lease.ts";
import { tailLines } from "../policy/grants.ts";
import { sanitizeLine } from "../util/sanitize.ts";
import { leaderPush } from "./hooks.ts";
import { paneBlocker, screenBlocker, type RewakeDeps } from "./rewake.ts";
import { settledStatus } from "../lifecycle/idle-carry.ts";

/**
 * A fresh leader conversation (task a-fresh-leader-7i). A Claude leader that
 * ran for days re-read 400-480k tokens on every response. Once its context
 * passes LEADER_CONTEXT_CEILING, or its conversation is a day old, the Stop
 * hook of a turn that has nothing else to carry asks it once to bring
 * .claude/SESSION.md up to date and run `flowryn leader fresh` (the one step
 * that needs a model: what it was doing, in words). At the next quiet moment
 * the daemon types `/clear` into its pane. That is the same process, session
 * token and lease, so nothing is claimed again: the SessionStart hooks bring
 * back the briefing (every open item) and SESSION.md, and the waiter is armed
 * again. A `/loop` the leader was running is typed back after the clear.
 *
 * Every step is plain code; the state lives in meta (`leader_fresh:<session>`)
 * and each change appends an event. Only a Claude leader in Flowryn's Herdr
 * can be cleared, so only it is asked.
 */

/** Context, in tokens, past which the leader is asked to start fresh. */
export const LEADER_CONTEXT_CEILING = 250_000;
/** A conversation older than this is refreshed whatever its size. */
export const LEADER_CONVERSATION_MAX_MS = 24 * 3_600_000;
/** An ask the leader did not act on is repeated after this. */
export const FRESH_ASK_AGAIN_MS = 3_600_000;
/** A typed `/clear` whose SessionStart never came is given up after this. */
export const FRESH_CLEAR_TIMEOUT_MS = 120_000;
/** A `/loop` not typed back within this after the clear is dropped. */
export const FRESH_LOOP_TIMEOUT_MS = 600_000;

/** Bytes read from the end of a transcript for its last usage line. */
const USAGE_TAIL_BYTES = 512 * 1024;
/** Bytes read from the end of a transcript for the running `/loop`. */
const LOOP_TAIL_BYTES = 8 * 1024 * 1024;
const LOOP_MAX_CHARS = 500;

export interface FreshState {
  session: string;
  /** When this conversation began: the session's start, or its last clear. */
  since: number;
  /** When the Stop hook last asked the leader to start fresh. */
  asked: number | null;
  /** When the leader ran `flowryn leader fresh`. */
  ready: number | null;
  /** When the daemon typed `/clear`. */
  cleared: number | null;
  /** The cleared conversation started again (its SessionStart came). */
  restarted: number | null;
  /** The `/loop` line to type back after the clear, or null. */
  loop: string | null;
}

/** The state's meta key; it dies with the session (src/lease/lease.ts closeSession). */
function freshKey(session: string): string {
  return `leader_fresh:${session}`;
}

/** The stored state; a new one, dated from the session's start, when none is stored. */
export function freshState(db: Db, s: Pick<LeaderSessionRow, "session_id" | "started_at">): FreshState {
  const raw = getMeta(db, freshKey(s.session_id));
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as FreshState;
      if (parsed.session === s.session_id && typeof parsed.since === "number") return parsed;
    } catch {
      // A malformed row reads as new: the next write replaces it.
    }
  }
  return { session: s.session_id, since: s.started_at ?? 0, asked: null, ready: null, cleared: null, restarted: null, loop: null };
}

/** Store the state with one event of `kind`. Call inside a transaction. */
function saveFresh(db: Db, state: FreshState, kind: string, payload: Record<string, unknown>, now: number): void {
  setMeta(db, freshKey(state.session), JSON.stringify(state));
  appendEvent(db, { source: "daemon", kind, payload: { session: state.session, ...payload }, ts: now });
}

/** The context a Claude transcript's last main-agent response read, in tokens, or null when none is found. */
export function contextTokens(transcript: string | null): number | null {
  if (!transcript || !existsSync(transcript)) return null;
  let lines: string[];
  try {
    lines = tailLines(transcript, USAGE_TAIL_BYTES);
  } catch {
    return null;
  }
  for (let i = lines.length - 1; i >= 0; i--) {
    const entry = parseLine(lines[i]!);
    if (entry?.type !== "assistant" || entry.isSidechain === true) continue;
    const usage = (entry.message as { usage?: Record<string, unknown> } | undefined)?.usage;
    if (!usage) continue;
    const count = (name: string) => (typeof usage[name] === "number" ? (usage[name] as number) : 0);
    return count("input_tokens") + count("cache_read_input_tokens") + count("cache_creation_input_tokens");
  }
  return null;
}

function parseLine(line: string): Record<string, unknown> | null {
  if (!line.startsWith("{")) return null;
  try {
    return JSON.parse(line) as Record<string, unknown>;
  } catch {
    return null;
  }
}

const LOOP_COMMAND = /<command-name>\/loop<\/command-name>\s*(?:<command-args>([\s\S]*?)<\/command-args>)?/;

function userText(entry: Record<string, unknown>): string {
  const content = (entry.message as { content?: unknown } | undefined)?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part) => (typeof part?.text === "string" ? part.text : "")).join("\n");
}

/**
 * The `/loop` the leader is running, as a line to type back, or null. The
 * loop is running when the last `/loop` command in the transcript (your own,
 * or one of its wake-ups, which Claude records the same way) was followed by
 * a ScheduleWakeup that did not stop it. A loop paced by CronCreate is not
 * typed back (docs/notes/2026-12-02-a-fresh-leader-7i.md).
 */
export function runningLoop(transcript: string | null): string | null {
  if (!transcript || !existsSync(transcript)) return null;
  let lines: string[];
  try {
    lines = tailLines(transcript, LOOP_TAIL_BYTES);
  } catch {
    return null;
  }
  let scheduled = false;
  for (let i = lines.length - 1; i >= 0; i--) {
    const entry = parseLine(lines[i]!);
    if (!entry || entry.isSidechain === true) continue;
    if (entry.type === "assistant" && !scheduled) {
      const content = (entry.message as { content?: unknown } | undefined)?.content;
      if (Array.isArray(content)) {
        for (const part of content) {
          if (part?.type !== "tool_use" || part.name !== "ScheduleWakeup") continue;
          if ((part.input as { stop?: unknown } | undefined)?.stop === true) return null;
          scheduled = true;
        }
      }
      continue;
    }
    if (entry.type !== "user") continue;
    const command = LOOP_COMMAND.exec(userText(entry));
    if (!command) continue;
    if (!scheduled) return null;
    const args = sanitizeLine(command[1] ?? "", LOOP_MAX_CHARS - "/loop ".length);
    return args ? `/loop ${args}` : "/loop";
  }
  return null;
}

/** Why this leader should start a fresh conversation now, or null. Pure. */
export function freshDue(s: Pick<LeaderSessionRow, "harness" | "pane_id">, state: FreshState, tokens: number | null, now: number): string | null {
  if (s.harness !== "claude" || !s.pane_id) return null;
  if (state.ready !== null || state.cleared !== null || state.restarted !== null) return null;
  if (state.asked !== null && now - state.asked < FRESH_ASK_AGAIN_MS) return null;
  if (tokens !== null && tokens >= LEADER_CONTEXT_CEILING) return `this conversation reads ${Math.round(tokens / 1000)}k tokens of context, past the ${LEADER_CONTEXT_CEILING / 1000}k ceiling`;
  if (state.since > 0 && now - state.since >= LEADER_CONVERSATION_MAX_MS) return `this conversation is ${Math.floor((now - state.since) / 3_600_000)}h old`;
  return null;
}

/** The line the Stop hook continues the turn with. */
export function freshAskLine(reason: string): string {
  return `Flowryn fresh session: ${reason}. Bring .claude/SESSION.md up to date (in progress, next steps, decisions), then run \`flowryn leader fresh\` and end your turn. At the next quiet moment Flowryn clears this conversation in place: the lease stays, the SessionStart hooks bring back the briefing and SESSION.md, and a running /loop is typed back.`;
}

/** The Stop hook asked: record it. Call inside the hook's transaction. */
export function noteAsked(db: Db, state: FreshState, reason: string, now: number): void {
  saveFresh(db, { ...state, asked: now }, "leader.fresh_asked", { reason }, now);
}

/** `flowryn leader fresh`: the leader brought SESSION.md up to date. Call inside the verb's transaction. */
export function noteReady(db: Db, state: FreshState, now: number): FreshState {
  const next = { ...state, ready: now };
  saveFresh(db, next, "leader.fresh_ready", {}, now);
  return next;
}

/**
 * A leader session started, resumed or cleared (not compacted): a new
 * conversation begins now. One that follows the daemon's `/clear` is the
 * restart, and keeps the `/loop` to type back. Call inside the hook's transaction.
 */
export function noteConversationStart(db: Db, s: Pick<LeaderSessionRow, "session_id" | "started_at">, source: string, now: number): void {
  if (source === "compact") return;
  const state = freshState(db, s);
  const restart = source === "clear" && state.cleared !== null;
  const next: FreshState = {
    session: s.session_id,
    since: source === "resume" && state.since > 0 && !restart ? state.since : now,
    asked: null,
    ready: null,
    cleared: null,
    restarted: restart && state.loop ? now : null,
    loop: restart ? state.loop : null,
  };
  if (restart) saveFresh(db, next, "leader.fresh_restarted", { loop: state.loop !== null }, now);
  else setMeta(db, freshKey(s.session_id), JSON.stringify(next));
}

/** The one line `leader status` shows while a fresh conversation is under way, else null. */
export function freshLine(db: Db, s: LeaderSessionRow, now: number): string | null {
  const state = freshState(db, s);
  if (state.restarted !== null) return `cleared; typing back ${state.loop ?? "the loop"}`;
  if (state.cleared !== null) return `/clear typed at ${clockLabel(state.cleared, now)}; waiting for the new conversation`;
  if (state.ready !== null) return `ready since ${clockLabel(state.ready, now)}; clears at the next quiet moment`;
  if (state.asked !== null) return `asked at ${clockLabel(state.asked, now)}`;
  return null;
}

function busy(s: LeaderSessionRow, now: number): boolean {
  return s.busy === 1 && s.busy_until !== null && s.busy_until > now;
}

/**
 * The daemon's half, on the attention tick: types `/clear` into a ready
 * leader's pane at a quiet moment (idle, you inactive or away, no push due,
 * and the same pane checks as the rewake: its own process, settled, no dialog,
 * an empty composer, read again right before the keys), then the `/loop` once
 * the new conversation has started.
 */
export class LeaderFresh {
  private running = false;

  constructor(private readonly deps: RewakeDeps) {}

  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      for (const lease of allLeases(this.deps.db)) if (lease.session_id) await this.checkHolder(lease.session_id);
    } catch (error) {
      this.deps.log(`fresh: ${(error as Error).message}`);
    } finally {
      this.running = false;
    }
  }

  private async checkHolder(holder: string): Promise<void> {
    const { db, now } = this.deps;
    const s = getSession(db, holder);
    if (!s || s.ended_at !== null || s.harness !== "claude" || !s.pane_id || s.proc_pid === null) return;
    const state = freshState(db, s);
    if (state.restarted !== null) return this.typeLoop(s, state);
    if (state.cleared !== null) {
      if (now() - state.cleared < FRESH_CLEAR_TIMEOUT_MS) return;
      tx(db, () => saveFresh(db, { ...state, ready: null, cleared: null, asked: now() }, "leader.fresh_failed", { reason: "no new conversation started after /clear" }, now()));
      this.deps.log(`fresh: leader ${s.session_id} started no new conversation within ${FRESH_CLEAR_TIMEOUT_MS / 1000}s of /clear; asking again later`);
      return;
    }
    if (state.ready === null || !this.quiet(s)) return;
    const runtime = this.deps.runtime();
    if (!runtime || (await this.paneRefuses(s))) return;
    // Read again right before the keys: a turn, a push or a draft since wins.
    const late = getSession(db, holder);
    if (!late || !this.quiet(late) || !settledStatus(await runtime.agentStatus(s.pane_id).catch(() => null))) return;
    if (await screenBlocker(runtime, s.pane_id).catch(() => "unreadable")) return;
    const loop = runningLoop(s.transcript_path);
    await runtime.typeLine(s.pane_id, "/clear");
    const t = now();
    tx(db, () => saveFresh(db, { ...freshState(db, s), cleared: t, loop }, "leader.fresh_cleared", { pane: s.pane_id, loop: loop !== null }, t));
    this.deps.log(`fresh: typed /clear into leader ${s.session_id}'s pane ${s.pane_id}${loop ? `; ${loop} follows` : ""}`);
  }

  private async typeLoop(s: LeaderSessionRow, state: FreshState): Promise<void> {
    const { db, now } = this.deps;
    const drop = (reason: string) => tx(db, () => saveFresh(db, { ...state, restarted: null, loop: null }, "leader.fresh_loop_dropped", { reason }, now()));
    if (!state.loop) return drop("no loop");
    if (now() - state.restarted! >= FRESH_LOOP_TIMEOUT_MS) return drop("the pane was not quiet in time");
    // Busy (a push woke it, or you typed) means the conversation goes on without it until it settles.
    if (busy(s, now())) return;
    const runtime = this.deps.runtime();
    if (!runtime || (await this.paneRefuses(s))) return;
    await runtime.typeLine(s.pane_id!, state.loop);
    tx(db, () => saveFresh(db, { ...state, restarted: null, loop: null }, "leader.fresh_looped", { loop: state.loop }, now()));
    this.deps.log(`fresh: typed ${state.loop} into leader ${s.session_id}'s pane ${s.pane_id}`);
  }

  /** Idle, you inactive (or away), and nothing to push: a clear now interrupts nobody. */
  private quiet(s: LeaderSessionRow): boolean {
    const { db, attention, config, now } = this.deps;
    const t = now();
    if (busy(s, t)) return false;
    if (s.user_inactive_since === null && getAway(db, t) === null) return false;
    return leaderPush({ db, attention, config }, s, t).push === null;
  }

  private async paneRefuses(s: LeaderSessionRow): Promise<boolean> {
    try {
      return (await paneBlocker(this.deps.runtime()!, s)) !== null;
    } catch {
      return true;
    }
  }
}
