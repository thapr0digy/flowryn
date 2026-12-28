import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { resolveTool, whichTool, type FlowrynConfig, type ToolName } from "../config/config.ts";
import { BROWSER_SESSION_VAR, runBrowserSession } from "../runtime/child-env.ts";
import { isAtOrUnder } from "../runtime/paths.ts";
import { envValue, envWithheld, hasControllingTerminal, PROC_ARGS_SUPPORTED, readProcArgs, readProcCwd, type ProcArgs } from "../runtime/proc-env.ts";
import { pidExists, PsUnavailable, readIdentities, readProcessTable, type ProcRow, type PsRunner } from "../runtime/proc.ts";
import { runCommand } from "./command.ts";

/**
 * Reap leaked processes (design section 14, cleanup order: "reap leaked
 * processes by identity, never a reused pid"; docs/notes/2026-12-21-a-process-a-jk.md).
 * Two scans find them, and one loop stops them:
 *
 * - `reapUnder`: every process whose current working directory is inside the
 *   worktree, from one bounded system-wide `lsof -a -d cwd` scan.
 * - `reapRun`: every process the run owns, at a stage's or run's end, in the
 *   sweep for ended runs' leftovers and at cleanup, less those it must spare
 *   (`runScanner`); at cleanup the cwd scan's join it. Ownership is the
 *   `FLOWRYN_RUN=<run id>` entry in the kernel environment block (every
 *   worker's Bash call and everything it starts inherits it); where macOS
 *   withholds that block (a platform binary such as /usr/bin/yes), the
 *   nearest ancestor with a readable block decides, and an orphan with
 *   none is the run's only with its cwd in the run's worktree or temp
 *   directory and no terminal. Everything under the run's own browser
 *   bridge is the run's by descent: the bridge starts it without the marker.
 *
 * Each process is identified by its start time (a birth identity: an exec
 * keeps it), sent SIGTERM (to its whole process group when every live member
 * of the group is a target), given a grace period, and sent SIGKILL only while
 * it is still the same process. A scan that fails signals nothing; processes
 * that survive every pass are reported. Ported from the previous orchestrator's
 * reap_task_worktree_processes (bin/fm-teardown.sh, a09090d1).
 */

export interface ReapOptions {
  lsof: string | null;
  ps: PsRunner;
  graceMs: number;
  passes: number;
  kill?: (pid: number, signal: NodeJS.Signals) => void;
  log(line: string): void;
}

/** A process signalled or spared, named by its program only: never its arguments or environment, which can hold a token. */
export interface ReapedProcess {
  pid: number;
  pgid: number | null;
  command: string;
}

export interface SparedProcess {
  pid: number;
  command: string;
  why: string;
}

interface ReapRecord {
  reaped: number[];
  processes: ReapedProcess[];
  spared: SparedProcess[];
  /** The strongest signal sent: none, SIGTERM, or SIGKILL to one still there after the grace. */
  signal: "none" | "SIGTERM" | "SIGKILL";
}

export type ReapResult = (ReapRecord & { ok: true; skipped?: string }) | (ReapRecord & { ok: false; reason: "lsof_failed" | "identity_unverified" | "survivors"; detail: string; survivors?: number[] });

interface ReapTarget extends ReapedProcess {
  /** Every live member of its process group is a target, so the group may be signalled whole. */
  wholeGroup: boolean;
}

interface Scan {
  targets: ReapTarget[];
  spared: SparedProcess[];
}

/** One look at the process table; null when it cannot be trusted (lsof failed). Throws PsUnavailable when ps cannot answer. */
type Scanner = () => Promise<Scan | null>;

function real(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/** Pids whose cwd is inside one of the roots; null when the scan cannot be trusted. */
export async function pidsUnder(lsof: string, roots: string[]): Promise<number[] | null> {
  const dirs = roots.map(real);
  const result = await runCommand([lsof, "-a", "-d", "cwd", "-Fpn"], { timeoutMs: 30_000 });
  if (result.code !== 0) return null;
  const found = new Set<number>();
  let pid: number | null = null;
  for (const line of result.stdout.split("\n")) {
    if (line === "") continue;
    const tag = line[0];
    const value = line.slice(1);
    if (tag === "p") {
      if (!/^\d+$/.test(value)) return null;
      pid = Number(value);
    } else if (tag === "f") {
      if (pid === null) return null;
    } else if (tag === "n") {
      if (pid === null) return null;
      if (pid !== process.pid && dirs.some((d) => isAtOrUnder(value, d))) found.add(pid);
    } else return null;
  }
  return [...found].toSorted((a, b) => a - b);
}

function send(kill: ReapOptions["kill"], pid: number, signal: NodeJS.Signals): void {
  try {
    (kill ?? ((p, s) => process.kill(p, s)))(pid, signal);
  } catch {
    // raced with its exit
  }
}

function emptyRecord(): ReapRecord {
  return { reaped: [], processes: [], spared: [], signal: "none" };
}

/** Reap leaked processes under the roots (their cwd). A ps that cannot answer leaves their identity unverified: nothing more is signalled. */
export async function reapUnder(roots: string[], opts: ReapOptions): Promise<ReapResult> {
  if (!opts.lsof) {
    opts.log("lsof is missing: cannot look for leaked processes; the worker's own process group was already stopped");
    return { ok: true, ...emptyRecord(), skipped: "lsof missing" };
  }
  const lsof = opts.lsof;
  const scan: Scanner = async () => {
    const pids = await pidsUnder(lsof, roots);
    return pids === null ? null : { targets: pids.map((pid) => ({ pid, pgid: null, command: "", wholeGroup: false })), spared: [] };
  };
  return reapScanned(scan, `under ${roots.join(", ")}`, "lsof failed", opts);
}

/**
 * A program the toolkit starts on first use that every session then shares (a
 * Lavish server, a chrome-devtools-axi bridge, the no-mistakes daemon, Herdr,
 * treehouse, Docker's Lima VM): it carries the marker of whichever worker
 * started it, yet serves every session. `root` is an installed node package's
 * directory (its script argument lies under it), a macOS app bundle, or one
 * exact executable.
 */
export interface HelperRoot {
  name: string;
  root: string;
  exact: boolean;
}

/** Shared helpers that are Flowryn tools ([tools] or PATH), by tool key. */
export const HELPER_TOOLS = ["lavish_axi", "chrome_devtools_axi", "no_mistakes", "herdr", "herdr_app", "treehouse", "docker"] as const;
/** Shared helpers that are not Flowryn tools, found on PATH: Docker's VM (Lima, colima) and Herdr's core. */
export const HELPER_BINARIES = ["limactl", "colima", "herdr-core"] as const;

/** The outermost macOS app bundle a program lies in (`/Applications/Google Chrome.app`), or null. */
function appBundleOf(path: string | undefined): string | null {
  const at = path?.indexOf(".app/") ?? -1;
  return at >= 0 ? path!.slice(0, at + ".app".length) : null;
}

/** Where a helper's processes run from, given the path its command resolves to. */
export function helperRootOf(name: string, path: string): HelperRoot {
  const resolved = real(path);
  for (let dir = dirname(resolved); dir !== dirname(dir); dir = dirname(dir)) {
    if (basename(dirname(dir)) === "node_modules" && existsSync(join(dir, "package.json"))) return { name, root: dir, exact: false };
  }
  const bundle = resolved.includes(".app/Contents/MacOS/") ? appBundleOf(resolved) : null;
  if (bundle) return { name, root: bundle, exact: false };
  return { name, root: resolved, exact: true };
}

/** The helper roots on this machine: `resolve` maps a tool key or binary name to its path, or null. */
export function helperRoots(resolve: (name: string) => string | null): HelperRoot[] {
  const roots: HelperRoot[] = [];
  for (const name of [...HELPER_TOOLS, ...HELPER_BINARIES]) {
    const path = resolve(name);
    if (path) roots.push(helperRootOf(name, path));
  }
  return roots;
}

/** This machine's helper roots: tools as configured ([tools]) or on PATH, the other binaries on PATH. */
export function machineHelpers(config: FlowrynConfig | null): HelperRoot[] {
  const tools: readonly string[] = HELPER_TOOLS;
  return helperRoots((name) => {
    if (!tools.includes(name)) return Bun.which(name);
    return config ? resolveTool(config, name as ToolName) : whichTool(name as ToolName);
  });
}

function underRoot(path: string | undefined, helper: HelperRoot): boolean {
  if (!path || !path.startsWith("/")) return false;
  const resolved = real(path);
  return helper.exact ? resolved === helper.root : isAtOrUnder(resolved, helper.root);
}

function helperOf(args: ProcArgs, helpers: HelperRoot[]): HelperRoot | null {
  return helpers.find((helper) => underRoot(args.exe, helper) || underRoot(args.argv[1], helper)) ?? null;
}

/** A chrome-devtools-axi process in the run's own session (`runBrowserSession`, set in every worker's environment at launch): the run's, not shared. */
function isRunBridge(args: ProcArgs, helpers: HelperRoot[], runId: string): boolean {
  return envValue(args, BROWSER_SESSION_VAR) === runBrowserSession(runId) && helperOf(args, helpers)?.name === "chrome_devtools_axi";
}

/** A run id as a marker may name it (`r` and its ULID); anything else in a process's environment is not looked up. */
const MARKED_RUN = /^r[0-9A-Za-z]{1,40}$/;

/**
 * The runs whose marker (`FLOWRYN_RUN=<run id>`) a detached process carries: one whose parent is launchd
 * (pid 1). The reaper's sweep looks these up and reaps those of runs that have ended.
 */
export function orphanRunIds(rows: ProcRow[], procArgs: (pid: number) => ProcArgs | null): string[] {
  const ids = new Set<string>();
  for (const row of rows) {
    if (row.ppid !== 1) continue;
    const read = procArgs(row.pid);
    const id = read && !envWithheld(read) ? envValue(read, "FLOWRYN_RUN") : null;
    if (id && MARKED_RUN.test(id)) ids.add(id);
  }
  return [...ids].toSorted();
}

/** What one run's reap looks for. */
export interface RunReapScope {
  runId: string;
  helpers: HelperRoot[];
  /**
   * At a stage's end the worker lives on: its live harness (`harnessPid`, its
   * identity already checked), the harness's descendants and ancestors are
   * spared, and so is anything started at or after `endedAt` (Unix ms; ps
   * start times are whole seconds, so the whole second counts).
   */
  stageEnd?: { harnessPid: number | null; endedAt: number };
  /** At cleanup: processes whose cwd is under these roots join the marked ones. */
  cwdRoots?: string[];
  /**
   * The run's own folders (its worktree and temp directory): an orphan whose environment the kernel
   * withholds is the run's when its cwd is in one of them and it has no terminal.
   */
  homes?: string[];
  /**
   * For an ended run's sweep: only detached processes, those whose whole parent chain up to launchd is the
   * run's. A live harness under Herdr's server, or anything under a process not the run's, is never a target.
   */
  detachedOnly?: boolean;
  /** Stand-ins for tests; the real process table and kernel readers by default. */
  table?: () => Promise<ProcRow[]>;
  procArgs?: (pid: number) => ProcArgs | null;
  cwd?: (pid: number) => string | null;
  terminal?: (pid: number) => boolean | null;
  /** The reaping process (the daemon); it, its ancestors and its descendants are spared. */
  self?: number;
}

/** The program a process runs, for the record: its first word's base name, never its arguments. */
function programOf(row: ProcRow, args: ProcArgs | null): string {
  const first = args?.exe || row.command.split(/\s+/)[0] || "";
  return basename(first).slice(0, 80) || "?";
}

class Tree {
  private readonly children = new Map<number, number[]>();
  readonly rows = new Map<number, ProcRow>();
  constructor(rows: ProcRow[]) {
    for (const row of rows) {
      this.rows.set(row.pid, row);
      this.children.set(row.ppid, [...(this.children.get(row.ppid) ?? []), row.pid]);
    }
  }
  descendants(root: number): number[] {
    const out: number[] = [];
    const seen = new Set<number>([root]);
    const queue = [root];
    while (queue.length > 0) {
      for (const child of this.children.get(queue.shift()!) ?? []) {
        if (seen.has(child)) continue;
        seen.add(child);
        out.push(child);
        queue.push(child);
      }
    }
    return out;
  }
  ancestors(pid: number): number[] {
    const out: number[] = [];
    const seen = new Set<number>([pid]);
    for (let at = this.rows.get(pid)?.ppid; at !== undefined && at > 1 && !seen.has(at); at = this.rows.get(at)?.ppid) {
      seen.add(at);
      out.push(at);
    }
    return out;
  }
}

/**
 * One scan for a run: the candidates are the processes the run owns (see the
 * top of this file; plus, at cleanup, those whose cwd is under the worktree),
 * with everything under its own browser bridge, which starts its children
 * without the marker. Those stay the run's in later scans, by pid and start
 * time, once the bridge has died and left them to launchd;
 * spared, in order: the reaper's own tree and
 * ancestors; at a stage's end the live harness's tree and ancestors; shared
 * helpers and their descendants; a process with a live descendant that is not
 * a candidate (it serves someone else); at a stage's end anything started at
 * or after its end, or whose start ps cannot read.
 */
function runScanner(scope: RunReapScope, opts: ReapOptions): Scanner {
  const table = scope.table ?? (() => readProcessTable());
  const procArgs = scope.procArgs ?? readProcArgs;
  const cwdOf = scope.cwd ?? readProcCwd;
  const terminalOf = scope.terminal ?? hasControllingTerminal;
  const self = scope.self ?? process.pid;
  const marker = `FLOWRYN_RUN=${scope.runId}`;
  const bridgeStarts = new Map<number, number>();
  return async () => {
    const rows = await table();
    let cwdPids = new Set<number>();
    if (scope.cwdRoots && opts.lsof) {
      const pids = await pidsUnder(opts.lsof, scope.cwdRoots);
      if (pids === null) return null;
      cwdPids = new Set(pids);
    }
    const tree = new Tree(rows);
    const args = new Map<number, ProcArgs>();
    for (const row of rows) {
      const read = procArgs(row.pid);
      if (read) args.set(row.pid, read);
    }
    const homes = (scope.homes ?? []).map(real);
    // A readable environment decides by itself. One the kernel withholds (a platform binary) is decided by its
    // nearest ancestor with a readable one; with none left (an orphan), by its cwd in the run's own folders,
    // never a terminal's process (a person's session).
    const owned = (pid: number): boolean => {
      const read = args.get(pid);
      if (!read) return false;
      if (!envWithheld(read)) return read.env.includes(marker);
      for (const up of tree.ancestors(pid)) {
        const above = args.get(up);
        if (above && !envWithheld(above)) return above.env.includes(marker);
      }
      // The kernel's path is already resolved. Never real-path it: that opens a stranger's folder, and opening a
      // macOS app container blocks in the kernel and freezes the daemon.
      const at = cwdOf(pid);
      return at !== null && homes.some((home) => isAtOrUnder(at, home)) && terminalOf(pid) === false;
    };
    const bridged = new Set<number>();
    for (const [pid, read] of args) {
      if (!read.env.includes(marker) || !isRunBridge(read, scope.helpers, scope.runId)) continue;
      for (const p of [pid, ...tree.descendants(pid)]) bridged.add(p);
    }
    const bridgeIdentities = await readIdentities([...new Set([...bridged, ...bridgeStarts.keys()])], opts.ps);
    for (const [pid, { start }] of bridgeIdentities) {
      if (bridged.has(pid)) bridgeStarts.set(pid, start);
      else if (tree.rows.has(pid) && bridgeStarts.get(pid) === start) bridged.add(pid);
    }
    const isRuns = (pid: number): boolean => bridged.has(pid) || owned(pid);
    // Detached: the topmost ancestor below launchd (the process itself when its parent is launchd) is the run's.
    const detached = (pid: number): boolean => isRuns([pid, ...tree.ancestors(pid)].at(-1)!);
    const candidates = new Set<number>();
    for (const row of rows) {
      if (row.pid === self || !(cwdPids.has(row.pid) || isRuns(row.pid))) continue;
      if (scope.detachedOnly && !detached(row.pid)) continue;
      candidates.add(row.pid);
    }
    const quiet = new Set<number>([self, ...tree.ancestors(self), ...tree.descendants(self)]);
    const harness = scope.stageEnd?.harnessPid ?? null;
    if (harness !== null) for (const pid of [harness, ...tree.ancestors(harness), ...tree.descendants(harness)]) quiet.add(pid);
    const spared = new Map<number, string>();
    for (const pid of candidates) {
      const read = args.get(pid);
      if (!read || bridged.has(pid) || isRunBridge(read, scope.helpers, scope.runId)) continue;
      const helper = helperOf(read, scope.helpers);
      if (!helper) continue;
      for (const p of [pid, ...tree.descendants(pid)]) if (!spared.has(p)) spared.set(p, `shared helper (${helper.name})`);
    }
    // A helper's app can start a process that leaves its tree (Chrome's crash handler double-forks to launchd): an
    // orphan from the same app bundle is the helper's too. Only an orphan: the run's own browser, still under its
    // own session's bridge, may run the same app.
    const helperApps = new Map<string, string>();
    for (const [pid, why] of spared) {
      const bundle = appBundleOf(args.get(pid)?.exe);
      if (bundle) helperApps.set(bundle, why);
    }
    for (const pid of candidates) {
      const bundle = spared.has(pid) || bridged.has(pid) || tree.rows.get(pid)?.ppid !== 1 ? null : appBundleOf(args.get(pid)?.exe);
      if (bundle && helperApps.has(bundle)) spared.set(pid, helperApps.get(bundle)!);
    }
    for (const pid of candidates) {
      if (quiet.has(pid) || spared.has(pid)) continue;
      if (tree.descendants(pid).some((d) => !candidates.has(d))) spared.set(pid, "serves a process that is not the run's");
    }
    let left = [...candidates].filter((pid) => !quiet.has(pid) && !spared.has(pid));
    if (scope.stageEnd && left.length > 0) {
      const endSecond = Math.floor(scope.stageEnd.endedAt / 1000) * 1000;
      const identities = await readIdentities(left, opts.ps);
      for (const pid of left) {
        const start = identities.get(pid)?.start;
        if (start === undefined) {
          if (pidExists(pid)) spared.set(pid, "identity_unverified");
        } else if (start >= endSecond) spared.set(pid, "started after the stage ended");
      }
      left = left.filter((pid) => !spared.has(pid) && identities.has(pid));
    }
    const targetSet = new Set(left);
    const members = new Map<number, number[]>();
    for (const row of rows) members.set(row.pgid, [...(members.get(row.pgid) ?? []), row.pid]);
    const named = (pid: number) => programOf(tree.rows.get(pid)!, args.get(pid) ?? null);
    return {
      targets: left.toSorted((a, b) => a - b).map((pid) => {
        const pgid = tree.rows.get(pid)!.pgid;
        return { pid, pgid, command: named(pid), wholeGroup: pgid > 1 && members.get(pgid)!.every((m) => targetSet.has(m)) };
      }),
      spared: [...spared].filter(([pid]) => candidates.has(pid)).map(([pid, why]) => ({ pid, command: named(pid), why })),
    };
  };
}

/** Reap the processes a run left behind (RunReapScope). Without a kernel reader on this platform only the cwd scan runs. */
export async function reapRun(scope: RunReapScope, opts: ReapOptions): Promise<ReapResult> {
  if (!PROC_ARGS_SUPPORTED && !scope.procArgs) {
    if (scope.cwdRoots) return reapUnder(scope.cwdRoots, opts);
    return { ok: true, ...emptyRecord(), skipped: "unsupported" };
  }
  if (scope.cwdRoots && !opts.lsof) opts.log("lsof is missing: only the run's marked processes are looked for");
  return reapScanned(runScanner(scope, opts), `of run ${scope.runId}`, "lsof failed", opts);
}

async function reapScanned(scan: Scanner, where: string, scanFailure: string, opts: ReapOptions): Promise<ReapResult> {
  const record = emptyRecord();
  try {
    return await reapPasses(scan, where, scanFailure, opts, record);
  } catch (error) {
    if (!(error instanceof PsUnavailable)) throw error;
    return { ok: false, ...record, reason: "identity_unverified", detail: `cannot verify leaked processes' identity ${where} (${error.message})` };
  }
}

async function reapPasses(scan: Scanner, where: string, scanFailure: string, opts: ReapOptions, record: ReapRecord): Promise<ReapResult> {
  const scanFailed = (): ReapResult => ({ ok: false, ...record, reason: "lsof_failed", detail: `cannot determine leaked processes ${where} (${scanFailure})` });
  const remember = (spared: SparedProcess[]) => {
    for (const s of spared) if (!record.spared.some((r) => r.pid === s.pid)) record.spared.push(s);
  };
  for (let pass = 1; pass <= opts.passes; pass++) {
    const found = await scan();
    if (found === null) return scanFailed();
    remember(found.spared);
    if (found.targets.length === 0) return { ok: true, ...record };
    const starts = await readIdentities(
      found.targets.map((t) => t.pid),
      opts.ps,
    );
    const tracked: (ReapTarget & { start: number })[] = [];
    for (const target of found.targets) {
      const start = starts.get(target.pid)?.start;
      if (start !== undefined) {
        tracked.push({ ...target, start });
        continue;
      }
      // Gone between the scan and the lookup, or unreadable: only a pid still listed is a problem.
      const again = await scan();
      if (again === null) return scanFailed();
      if (again.targets.some((t) => t.pid === target.pid)) return { ok: false, ...record, reason: "identity_unverified", detail: `cannot verify leaked process ${target.pid}'s identity` };
    }
    if (tracked.length === 0) continue;
    const stillSame = async (listed: Scan): Promise<(ReapTarget & { start: number })[]> => {
      const now = await readIdentities(
        tracked.map((t) => t.pid),
        opts.ps,
      );
      const verified = tracked.filter((t) => listed.targets.some((l) => l.pid === t.pid) && now.get(t.pid)?.start === t.start);
      const ids = new Set(verified.map((t) => t.pid));
      // A group goes whole only while every target the scan lists in it is verified too.
      const groupVerified = (pgid: number | null) => listed.targets.every((l) => l.pgid !== pgid || ids.has(l.pid));
      return verified.map((t) => ({ ...t, wholeGroup: listed.targets.find((l) => l.pid === t.pid)!.wholeGroup && groupVerified(t.pgid) }));
    };
    let current = await scan();
    if (current === null) return scanFailed();
    const first = await stillSame(current);
    opts.log(`reaping leaked process(es) ${where}: ${first.map((t) => `${t.pid} (${t.command || "?"})`).join(" ")}`);
    signalTargets(first, "SIGTERM", opts);
    for (const t of first) {
      if (record.reaped.includes(t.pid)) continue;
      record.reaped.push(t.pid);
      record.processes.push({ pid: t.pid, pgid: t.pgid, command: t.command });
    }
    if (first.length > 0 && record.signal === "none") record.signal = "SIGTERM";
    await Bun.sleep(opts.graceMs);
    current = await scan();
    if (current === null) return scanFailed();
    const remaining = await stillSame(current);
    if (remaining.length > 0) {
      current = await scan();
      if (current === null) return scanFailed();
      const last = await stillSame(current);
      opts.log(`force-killing leaked process(es): ${last.map((t) => t.pid).join(" ")}`);
      signalTargets(last, "SIGKILL", opts);
      if (last.length > 0) record.signal = "SIGKILL";
    }
  }
  const left = await scan();
  if (left === null) return scanFailed();
  remember(left.spared);
  if (left.targets.length === 0) return { ok: true, ...record };
  const survivors = left.targets.map((t) => t.pid);
  return { ok: false, ...record, reason: "survivors", detail: `leaked processes ${survivors.join(" ")} remain after ${opts.passes} reap attempts`, survivors };
}

/** Signal each whole group once (every live member is a target and verified), every other target by its pid. */
function signalTargets(targets: (ReapTarget & { start: number })[], signal: NodeJS.Signals, opts: ReapOptions): void {
  const byGroup = new Map<number, ReapTarget[]>();
  for (const t of targets) if (t.wholeGroup && t.pgid !== null) byGroup.set(t.pgid, [...(byGroup.get(t.pgid) ?? []), t]);
  const done = new Set<number>();
  for (const [pgid, group] of byGroup) {
    send(opts.kill, -pgid, signal);
    for (const t of group) done.add(t.pid);
  }
  for (const t of targets) if (!done.has(t.pid)) send(opts.kill, t.pid, signal);
}
