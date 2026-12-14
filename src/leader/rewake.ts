import type { AttentionServices } from "../attention/services.ts";
import { rewakeLine } from "../attention/router.ts";
import { clockLabel } from "../attention/away.ts";
import type { FlowrynConfig } from "../config/config.ts";
import { tx, type Db } from "../db/db.ts";
import { appendEvent } from "../db/events.ts";
import { allLeases, getSession, type LeaderSessionRow } from "../lease/lease.ts";
import { settledStatus } from "../lifecycle/idle-carry.ts";
import { DIALOG_QUESTION } from "../lifecycle/prompt-wedge.ts";
import { PsUnavailable, readProcessTable, type ProcRow } from "../runtime/proc.ts";
import { leaderTerminal, TerminalError, type LeaderTerminal, type PaneProcesses, type TerminalRuntime } from "../runtime/terminal.ts";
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
 * in Flowryn's Herdr, or the terminal in Flowryn's herdr-core core
 * (docs/notes/2026-12-14-leader-on-hc-sn.md), and runs the session's own
 * process, the host reads it settled ("idle" or "done") before and again
 * right before the keys, the screen shows no dialog, and the composer reads
 * empty. An earlier rewake the
 * leader never answered (no hook event since) stops any more keys. Whenever a
 * wake is due and cannot be typed, the reason is kept (wake-state.ts) for
 * `leader status`, `fleet` and the briefing, with one event per change.
 */

/** Screen lines read to find the composer. */
const SCREEN_LINES = 40;

export type RewakeRuntime = Pick<TerminalRuntime, "processes" | "agentStatus" | "readPane" | "typeLine">;

/** The process table, for a host that names only the foreground leader (runsLeader). */
export type ProcessTable = () => Promise<ProcRow[]>;

export interface RewakeDeps {
  db: Db;
  attention: AttentionServices;
  config(): FlowrynConfig;
  /** The host of this session's terminal (its pane id says which: leaderTerminal), or null while it cannot be reached. */
  runtime(session: LeaderSessionRow): RewakeRuntime | null;
  /** Default: ps through runBounded (readProcessTable). */
  processTable?: ProcessTable;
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
  /** The host of the leader's terminal is configured and reachable. */
  reachable: boolean;
  /** When the daemon last typed a rewake into this session, or null. */
  lastTyped: number | null;
  now: number;
}

/**
 * Why Flowryn can never type into this session's pane, from the database
 * alone, or null: only a Claude leader in Flowryn's Herdr or herdr-core, whose
 * process is known, takes keys (the rewake line, and a fresh conversation's
 * /clear). Pure.
 */
export function paneKeysBlocker(s: Pick<LeaderSessionRow, "harness" | "pane_id" | "proc_pid">): string | null {
  if (s.harness !== "claude") return "the Pi leader's extension is not polling; type to the leader";
  if (!s.pane_id) return "the leader runs outside Herdr and herdr-core; type to it";
  if (s.proc_pid === null) return "the leader's process is not known; type to it";
  return null;
}

/** The host's name in a reason: "Herdr" or "herdr-core". */
export function hostLabel(terminal: LeaderTerminal): string {
  return terminal.host === "hc" ? "herdr-core" : "Herdr";
}

/** Why no rewake may be typed into this lease holder, read from the database alone, or null. Pure. */
export function rewakeBlocker(f: RewakeFacts): string | null {
  const s = f.session;
  const never = paneKeysBlocker(s);
  if (never) return never;
  if (!f.reachable) return `${hostLabel(leaderTerminal(s.pane_id!))} is not reachable; type to the leader`;
  if (f.lastTyped !== null && f.lastTyped >= (s.last_event_at ?? 0)) return `the wake typed at ${clockLabel(f.lastTyped, f.now)} got no answer; type to the leader`;
  return null;
}

function unreadable(terminal: LeaderTerminal): (error: unknown) => string {
  return (error) => `cannot read the leader's pane from ${hostLabel(terminal)} (${(error as Error).message})`;
}

/** A send the host refused because the leader turned busy (or blocked) as the keys went in: a refusal, not a fault. */
function refusedSend(error: unknown, terminal: LeaderTerminal): string | null {
  if (!(error instanceof TerminalError) || (error.code !== "status_mismatch" && error.code !== "blocked")) return null;
  return `${hostLabel(terminal)} refused the keys: the leader is no longer idle (${error.code})`;
}

/** What typeWhenSafe did: typed the line, refused (and why), or found the caller's line no longer wanted. */
export type TypeOutcome = { typed: string } | { refused: string } | { skipped: true };

/**
 * Type one line into the leader's pane, only when every pane check passes:
 * its own process, the host reads it settled, no dialog and an empty composer
 * (paneBlocker); then the caller's own re-check (`line`, null when the line is
 * no longer wanted), and the host's status and the screen read again right
 * before the keys, so a turn or a draft that started meanwhile always wins.
 * On herdr-core an idle leader is typed into with the core's own status guard
 * (`ifIdle`), so a turn that starts in that last instant wins too. The one
 * place both the rewake and a fresh conversation (src/leader/fresh.ts) type.
 */
export async function typeWhenSafe(runtime: RewakeRuntime, s: LeaderSessionRow, line: () => string | null, processTable: ProcessTable = readProcessTable): Promise<TypeOutcome> {
  const terminal = leaderTerminal(s.pane_id!);
  const first = await paneBlocker(runtime, s, processTable).catch(unreadable(terminal));
  if (first) return { refused: first };
  const text = line();
  if (text === null) return { skipped: true };
  const status = await runtime.agentStatus(terminal.address).catch(() => null);
  if (!settledStatus(status)) return { refused: `${hostLabel(terminal)} reads the leader ${status ?? "unknown"}` };
  const late = await screenBlocker(runtime, terminal).catch(unreadable(terminal));
  if (late) return { refused: late };
  try {
    await runtime.typeLine(terminal.address, text, { ifIdle: status === "idle" });
  } catch (error) {
    const refused = refusedSend(error, terminal);
    if (refused) return { refused };
    throw error;
  }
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

/**
 * Does the pane run the leader's process `pid`? Herdr lists the foreground
 * processes, so it is one of them. herdr-core names only the foreground
 * group's leader and runs no shell in front (shellPid null): the leader's
 * harness is that process or one under it (under `flowryn lead` it is that
 * process's child). A ps that cannot answer is thrown, so the caller refuses.
 */
export async function runsLeader(info: PaneProcesses, pid: number, processTable: ProcessTable): Promise<boolean> {
  if (info.processes.some((p) => p.pid === pid)) return true;
  if (info.shellPid !== null || info.foregroundGroup === null) return false;
  const parents = new Map((await processTable()).map((row) => [row.pid, row.ppid]));
  const seen = new Set<number>();
  for (let at: number | undefined = pid; at !== undefined && at > 1 && !seen.has(at); at = parents.get(at)) {
    if (at === info.foregroundGroup) return true;
    seen.add(at);
  }
  return false;
}

/** Why the pane must not get keys now, from the host's reads, or null. */
export async function paneBlocker(runtime: RewakeRuntime, s: LeaderSessionRow, processTable: ProcessTable = readProcessTable): Promise<string | null> {
  const terminal = leaderTerminal(s.pane_id!);
  const info = await runtime.processes(terminal.address);
  if (!info) return `the leader's ${hostLabel(terminal)} pane is gone; type to the leader`;
  let runs: boolean;
  try {
    runs = await runsLeader(info, s.proc_pid!, processTable);
  } catch (error) {
    if (error instanceof PsUnavailable) return `cannot read the process table (${error.message}); type to the leader`;
    throw error;
  }
  if (!runs) return "the leader's pane does not run this leader's process; type to it";
  const status = await runtime.agentStatus(terminal.address);
  if (!settledStatus(status)) return `${hostLabel(terminal)} reads the leader ${status ?? "unknown"}`;
  return screenBlocker(runtime, terminal);
}

/**
 * Why the screen forbids keys: no screen, a dialog question, no composer, or a
 * draft in it; else null. herdr-core reads no escape codes, so Claude's dim
 * placeholder cannot be told from typed text there: any text in the composer
 * refuses, and never lands keys in a draft.
 */
export async function screenBlocker(runtime: RewakeRuntime, terminal: LeaderTerminal): Promise<string | null> {
  const screen = await runtime.readPane(terminal.address, SCREEN_LINES, { ansi: true });
  if (screen === null) return `the leader's ${hostLabel(terminal)} pane is gone; type to the leader`;
  if (DIALOG_QUESTION.test(screen.replace(ESCAPE, ""))) return "a dialog is open in the leader's pane; answer it";
  const draft = composerText(screen);
  if (draft === null) return "cannot read the leader's composer; type to the leader";
  if (draft === "") return null;
  return terminal.host === "hc"
    ? "the leader's composer is not empty (herdr-core cannot tell a placeholder from a draft); type to the leader"
    : "a draft is in the leader's composer; send or clear it";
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
    const runtime = this.deps.runtime(s);
    const blocked = rewakeBlocker({ session: s, reachable: runtime !== null, lastTyped, now: now() });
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
    }, this.deps.processTable);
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
