import type { AttentionServices } from "../attention/services.ts";
import { rewakeLine } from "../attention/router.ts";
import { clockLabel } from "../attention/away.ts";
import type { FlowrynConfig } from "../config/config.ts";
import { tx, type Db } from "../db/db.ts";
import { appendEvent } from "../db/events.ts";
import { allLeases, getSession, type LeaderSessionRow } from "../lease/lease.ts";
import { settledStatus } from "../lifecycle/idle-carry.ts";
import { DIALOG_QUESTION } from "../lifecycle/prompt-wedge.ts";
import type { TerminalRuntime } from "../runtime/terminal.ts";
import { leaderPush } from "./hooks.ts";
import { syncWakeCeiling } from "./wake-ceiling.ts";
import { lastRewakeAt, rewakeState, saveRewakeState, type WakeBudget } from "./wake-state.ts";

/**
 * The leader waiter fallback, the leader's counterpart of the workers'
 * idle-carry (src/lifecycle/idle-carry.ts). An idle Claude leader is woken
 * only through its asyncRewake waiter, which lives at most 8 h, is armed only
 * at SessionStart and Stop, and exits for good on a daemon upgrade. Once it
 * is gone, nothing wakes the leader until you type to it. So the attention
 * tick checks the lease holder: no waiter for [leader] waiter_grace_ms, over
 * at least two ticks, and a wake due (leaderPush would wake it now, within
 * the runaway ceiling), then the daemon types one fixed line into the leader's
 * pane. The turn it starts gets the items in its digest, and its Stop arms a
 * new waiter.
 *
 * Keys go only where they cannot land in a dialog or your draft: the pane is
 * in Flowryn's Herdr and runs the session's own process, Herdr reads it
 * settled ("idle" or "done") before and again right before the keys, the
 * screen shows no dialog, and the composer reads empty. An earlier rewake the
 * leader never answered (no hook event since) stops any more keys. Whenever a
 * wake is due and cannot be typed, the reason is kept (wake-state.ts) for
 * `leader status`, `fleet` and the briefing, with one event per change.
 */

/** Screen lines read to find the composer. */
const SCREEN_LINES = 40;

export type RewakeRuntime = Pick<TerminalRuntime, "processes" | "agentStatus" | "readPane" | "typeLine">;

export interface RewakeDeps {
  db: Db;
  attention: AttentionServices;
  config(): FlowrynConfig;
  runtime(): RewakeRuntime | null;
  now(): number;
  log(line: string): void;
  /** When this daemon started: a waiter not seen since counts as gone from here, so a reconnecting one takes the push. */
  startedAt: number;
}

const RULE = /^\s*[╭╰]?─{8,}[╮╯]?\s*$/;
const PROMPT = /^\s*│?\s*[>❯](?:\s(.*))?$/;
// oxlint-disable-next-line no-control-regex -- terminal escape sequences, read to be removed
const ESCAPE = /\u001b\[([0-9;?]*)([A-Za-z])|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g;

/**
 * A screen line as typed: escape codes removed, and with them any text drawn
 * dim (SGR 2). Claude draws the empty composer's placeholder ("Try ...") dim
 * and what you type plain (checked live, Claude Code 2.1.302).
 */
export function typedText(line: string): string {
  let out = "";
  let dim = false;
  let at = 0;
  for (const m of line.matchAll(ESCAPE)) {
    if (!dim) out += line.slice(at, m.index);
    at = m.index + m[0].length;
    if (m[2] !== "m") continue;
    for (const code of (m[1] || "0").split(";")) {
      if (code === "" || code === "0" || code === "22") dim = false;
      else if (code === "2") dim = true;
    }
  }
  if (!dim) out += line.slice(at);
  return out.replace(/\r$/, "");
}

/**
 * What Claude's composer holds on this screen (read with its escape codes):
 * the typed text between the prompt mark (`❯`, or `>`) under a rule and the
 * next rule, trimmed; "" when empty or showing only its dim placeholder. Null
 * when no composer can be found, so the caller refuses rather than guesses.
 */
export function composerText(screen: string): string | null {
  const lines = screen.split("\n").map(typedText);
  for (let i = lines.length - 1; i >= 1; i--) {
    if (!RULE.test(lines[i - 1]!)) continue;
    const prompt = PROMPT.exec(lines[i]!);
    if (!prompt) continue;
    const end = lines.findIndex((line, j) => j > i && RULE.test(line));
    if (end < 0) continue;
    return [prompt[1] ?? "", ...lines.slice(i + 1, end)]
      .map((line) => line.replace(/│/g, "").trim())
      .join("\n")
      .trim();
  }
  return null;
}

export interface RewakeFacts {
  session: LeaderSessionRow;
  /** A Herdr runtime is configured and reachable. */
  herdr: boolean;
  /** When the daemon last typed a rewake into this session, or null. */
  lastTyped: number | null;
  now: number;
}

/**
 * Why Flowryn can never type into this session's pane, from the database
 * alone, or null: only a Claude leader in Flowryn's Herdr, whose process is
 * known, takes keys (the rewake line, and a fresh conversation's /clear). Pure.
 */
export function paneKeysBlocker(s: Pick<LeaderSessionRow, "harness" | "pane_id" | "proc_pid">): string | null {
  if (s.harness !== "claude") return "the Pi leader's extension is not polling; type to the leader";
  if (!s.pane_id) return "the leader runs outside Herdr; type to it";
  if (s.proc_pid === null) return "the leader's process is not known; type to it";
  return null;
}

/** Why no rewake may be typed into this lease holder, read from the database alone, or null. Pure. */
export function rewakeBlocker(f: RewakeFacts): string | null {
  const s = f.session;
  const never = paneKeysBlocker(s);
  if (never) return never;
  if (!f.herdr) return "Herdr is not reachable; type to the leader";
  if (f.lastTyped !== null && f.lastTyped >= (s.last_event_at ?? 0)) return `the wake typed at ${clockLabel(f.lastTyped, f.now)} got no answer; type to the leader`;
  return null;
}

function unreadable(error: unknown): string {
  return `cannot read the leader's pane from Herdr (${(error as Error).message})`;
}

/** What typeWhenSafe did: typed the line, refused (and why), or found the caller's line no longer wanted. */
export type TypeOutcome = { typed: string } | { refused: string } | { skipped: true };

/**
 * Type one line into the leader's pane, only when every pane check passes:
 * its own process, Herdr settled, no dialog and an empty composer
 * (paneBlocker); then the caller's own re-check (`line`, null when the line is
 * no longer wanted), and Herdr's status and the screen read again right before
 * the keys, so a turn or a draft that started meanwhile always wins. The one
 * place both the rewake and a fresh conversation (src/leader/fresh.ts) type.
 */
export async function typeWhenSafe(runtime: RewakeRuntime, s: LeaderSessionRow, line: () => string | null): Promise<TypeOutcome> {
  const first = await paneBlocker(runtime, s).catch(unreadable);
  if (first) return { refused: first };
  const text = line();
  if (text === null) return { skipped: true };
  const status = await runtime.agentStatus(s.pane_id!).catch(() => null);
  if (!settledStatus(status)) return { refused: `Herdr reads the leader ${status ?? "unknown"}` };
  const late = await screenBlocker(runtime, s.pane_id!).catch(unreadable);
  if (late) return { refused: late };
  await runtime.typeLine(s.pane_id!, text);
  return { typed: text };
}

/** The sessions holding a lease, one per scope. */
export function leaseHolders(db: Db): string[] {
  return allLeases(db)
    .map((l) => l.session_id)
    .filter((id): id is string => id !== null);
}

/**
 * An attention-tick job over the lease holders (the rewake, a fresh
 * conversation): one pass at a time, each holder in turn, and a failure
 * logged under the job's name rather than thrown into the tick.
 */
export abstract class HolderTick {
  private running = false;

  constructor(
    protected readonly deps: RewakeDeps,
    private readonly name: string,
  ) {}

  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const holders = leaseHolders(this.deps.db);
      this.forget(holders);
      for (const holder of holders) await this.checkHolder(holder);
    } catch (error) {
      this.deps.log(`${this.name}: ${(error as Error).message}`);
    } finally {
      this.running = false;
    }
  }

  /** Drop what is kept for sessions that no longer hold a lease. */
  protected forget(_holders: readonly string[]): void {}

  protected abstract checkHolder(holder: string): Promise<void>;
}

/** Why the pane must not get keys now, from Herdr's reads, or null. */
export async function paneBlocker(runtime: RewakeRuntime, s: LeaderSessionRow): Promise<string | null> {
  const pane = s.pane_id!;
  const info = await runtime.processes(pane);
  if (!info) return "the leader's Herdr pane is gone; type to the leader";
  if (!info.processes.some((p) => p.pid === s.proc_pid)) return "the leader's pane does not run this leader's process; type to it";
  const status = await runtime.agentStatus(pane);
  if (!settledStatus(status)) return `Herdr reads the leader ${status ?? "unknown"}`;
  return screenBlocker(runtime, pane);
}

/** Why the screen forbids keys: no screen, a dialog question, no composer, or a draft in it; else null. */
export async function screenBlocker(runtime: RewakeRuntime, pane: string): Promise<string | null> {
  const screen = await runtime.readPane(pane, SCREEN_LINES, { ansi: true });
  if (screen === null) return "the leader's Herdr pane is gone; type to the leader";
  if (DIALOG_QUESTION.test(screen.replace(ESCAPE, ""))) return "a dialog is open in the leader's pane; answer it";
  const draft = composerText(screen);
  if (draft === null) return "cannot read the leader's composer; type to the leader";
  if (draft !== "") return "a draft is in the leader's composer; send or clear it";
  return null;
}

/** One attention tick: type the rewake line when every check passes, else keep why not. */
export class LeaderRewake extends HolderTick {
  /** Per lease holder (one per scope): how many ticks in a row a wake was due. */
  private readonly dueTicks = new Map<string, number>();

  constructor(deps: RewakeDeps) {
    super(deps, "rewake");
  }

  /** The holder's session and the wake due for it now, or null when it has a waiter or none is due. */
  private due(holder: string): { s: LeaderSessionRow; ids: string[]; budget: WakeBudget } | null {
    const { db, attention, now } = this.deps;
    const t = now();
    if (!leaseHolders(db).includes(holder)) return null;
    const s = getSession(db, holder);
    if (!s || s.ended_at !== null) return null;
    if (attention.bus.hasWaiter(s.session_id)) return null;
    const seen = Math.max(attention.bus.lastSeen(s.session_id) ?? 0, this.deps.startedAt);
    if (t - seen < attention.timing().waiter_grace_ms) return null;
    const { push, ceiling } = leaderPush({ db, attention, config: this.deps.config }, s, t);
    if (ceiling) tx(db, () => syncWakeCeiling(db, s.session_id, ceiling, "daemon", t));
    if (!push || (push.mode !== "waiter" && push.mode !== "trigger")) return null;
    return { s, ids: push.items.map((i) => i.id), budget: push.kind === "questions" ? "questions" : "p0" };
  }

  protected override forget(holders: readonly string[]): void {
    for (const gone of this.dueTicks.keys()) if (!holders.includes(gone)) this.dueTicks.delete(gone);
  }

  protected async checkHolder(holder: string): Promise<void> {
    const { db, now } = this.deps;
    const due = this.due(holder);
    if (!due) {
      this.dueTicks.set(holder, 0);
      this.settle(holder, null);
      return;
    }
    const { s } = due;
    const state = rewakeState(db, s.session_id);
    const lastTyped = lastRewakeAt(state);
    const runtime = this.deps.runtime();
    const blocked = rewakeBlocker({ session: s, herdr: runtime !== null, lastTyped, now: now() });
    if (blocked) {
      this.dueTicks.set(holder, 0);
      this.settle(s.session_id, blocked);
      return;
    }
    // At most one rewake per grace window, and only once the wake held over two ticks.
    if (lastTyped !== null && now() - lastTyped < this.deps.attention.timing().waiter_grace_ms) return;
    const ticks = (this.dueTicks.get(holder) ?? 0) + 1;
    this.dueTicks.set(holder, ticks);
    if (ticks < 2) return;
    // Re-checked right before the keys: a waiter may have come back, or the wake been taken.
    const picked: { still: ReturnType<LeaderRewake["due"]> } = { still: null };
    const outcome = await typeWhenSafe(runtime!, s, () => {
      const again = this.due(holder);
      picked.still = again && again.s.session_id === s.session_id ? again : null;
      return picked.still ? rewakeLine(picked.still.ids) : null;
    });
    if ("refused" in outcome) {
      this.settle(s.session_id, outcome.refused);
      return;
    }
    if (!("typed" in outcome) || !picked.still) return;
    const { ids, budget } = picked.still;
    this.dueTicks.set(holder, 0);
    const t = now();
    tx(db, () => {
      const current = rewakeState(db, s.session_id);
      saveRewakeState(db, { ...current, typed: [...current.typed, { at: t, budget }], reason: null, since: null }, t);
      appendEvent(db, { source: "daemon", kind: "leader.rewake_typed", payload: { session: s.session_id, pane: s.pane_id, items: ids, budget }, ts: t });
    });
    this.deps.log(`rewake: no waiter for leader ${s.session_id}; typed the wake line for ${ids.join(",")} into pane ${s.pane_id}`);
  }

  /** Keep why no wake can reach the holder (null: nothing stops one), with an event only when it changes. */
  private settle(holder: string, reason: string | null): void {
    const { db, now } = this.deps;
    const state = rewakeState(db, holder);
    if (state.reason === reason) return;
    const t = now();
    tx(db, () => {
      saveRewakeState(db, { ...state, reason, since: reason ? t : null }, t);
      appendEvent(db, { source: "daemon", kind: reason ? "leader.rewake_blocked" : "leader.rewake_clear", payload: { session: holder, reason }, ts: t });
    });
  }
}
