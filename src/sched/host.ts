import { statfs } from "node:fs/promises";
import { availableParallelism, freemem, homedir, loadavg } from "node:os";
import type { ItemKind } from "../attention/items.ts";
import type { HostCheckConfig } from "../config/workflows.ts";
import { DOCKER_POOL } from "../reconcile/docker.ts";
import { runBounded } from "../runtime/bounded.ts";

/**
 * The host check (design section 11): before any new grant, the host must
 * have at least min_free_mem_gb available and a 1-minute load average per
 * core of at most max_load_per_core. When it fails, no new slot is granted to
 * a grant that waits on what failed (holdsFor) and running work continues
 * (section 16).
 *
 * macOS keeps most free memory as inactive (file cache it drops on demand),
 * so "available" is free + inactive + speculative pages from vm_stat, not
 * os.freemem(), which counts only the free pages and reads a few hundred MB
 * on a healthy machine.
 *
 * With `pressure` on (the default) it also holds on three readings the free
 * memory figure hides (docs/notes/2026-11-25-host-capacity-check-gs.md): macOS's system-wide
 * memory free level (`sysctl kern.memorystatus_level`, what `memory_pressure`
 * prints), the rate macOS swaps out (vm_stat's Swapouts counter between two
 * readings) and a CPU-starved Docker VM (`colima ssh -- cat
 * /proc/pressure/cpu`, "some" avg60). Swap-out holds only after two windows
 * in a row over its line. Load, swap-out and the VM's CPU hold only heavy
 * grants (verdictFor, GrantWeight).
 * Swap used (`sysctl vm.swapusage`) is
 * shown but never held on: macOS keeps swapped pages long after the pressure
 * that wrote them, so it reads high on a healthy host. Every limit is
 * fixed and releases only once the reading is back past a second level, so a reading at the
 * line keeps the last state instead of flipping. A reading that fails or is
 * absent holds nothing: it is named in the verdict's notes.
 *
 * Docker work alone (a verify, a stage that takes a docker_env slot) also
 * waits while the Docker VM's data disk has under DOCKER_DISK_HOLD_GB free
 * (`colima ssh -- df -Pk /var/lib/docker`, read with `pressure` on, like the
 * VM's CPU): that hold is the verdict's `docker_hold`, not a failed check, so
 * other work still starts (docs/notes/2026-12-02-verify-and-qa-ve.md).
 *
 * With `pressure` on, heavy grants also wait while the Mac's own disk (the
 * volumes holding $HOME and the data dir, read with statfs) has under
 * HOST_DISK_HOLD_GB free: a full disk fails every build, not only Docker's
 * (docs/notes/2026-12-06-host-check-holds-rd.md).
 */

export type HostHold = "memory" | "load" | "mem_free" | "swap_out" | "vm_cpu" | "disk" | "probe";
/** The holds `pressure` adds, in the order judgeHost checks them; fixed limits, so no config key names them. */
export const PRESSURE_HOLDS = ["mem_free", "swap_out", "vm_cpu", "disk"] as const satisfies readonly HostHold[];
/**
 * The only holds a grant that starts at most one Claude session and no build (a light or a research one) waits on:
 * memory the session needs, and a reading that failed (docs/notes/2026-12-11-research-scouts-take-we.md,
 * docs/notes/2026-12-23-finished-work-lands-8u.md).
 */
const SESSION_HOLDS: readonly HostHold[] = ["memory", "mem_free", "probe"];

/** Host swap: the swap-out rate macOS writes now (held on) and the swap in use (shown only). */
export interface SwapReading {
  /** vm_stat's Swapouts counter in bytes, the base the next rate is measured from; null when not read (a probe). */
  out_bytes: number | null;
  at: number;
  /** MB/s swapped out since the reading before; null on the first reading or when the counter was not read. */
  out_mb_s: number | null;
  /** `sysctl vm.swapusage` used, in GB; null when not read. */
  used_gb: number | null;
  /** Consecutive measured windows over SWAP_OUT_HOLD_MB_S, this one included; 0 when this one is not over or was not measured. */
  over_windows: number;
}

/** The Docker VM's CPU pressure ("some" avg60, percent), when it was read and, with no value, why. */
export interface VmCpuReading {
  some_avg60: number | null;
  at: number;
  note: string | null;
}

/** The Docker VM's data disk: GB free, when it was read and, with no value, why. */
export interface VmDiskReading {
  free_gb: number | null;
  at: number;
  note: string | null;
}

/** The Mac's own disk: GB free on the tightest of the volumes read, which path that was and, with no value, why. */
export interface DiskReading {
  free_gb: number | null;
  /** The path whose volume had the least free; null from a probe or when nothing was read. */
  path: string | null;
  note: string | null;
}

export interface HostSample {
  free_mem_gb: number;
  load_per_core: number;
  source: "probe" | "vm_stat" | "freemem";
  /** macOS's system-wide memory free percentage; null when not read (pressure off, a probe without it, not macOS) or the read failed. */
  mem_free_pct: number | null;
  /** Null when not read (pressure off, not macOS, a probe without it). */
  swap: SwapReading | null;
  /** Null when not read (pressure off, a probe without it). */
  vm_cpu: VmCpuReading | null;
  /** Null when not read (pressure off, a probe without it). */
  vm_disk: VmDiskReading | null;
  /** Null when not read (pressure off, a probe without it). */
  disk: DiskReading | null;
  /** Readings that failed, and why: each holds nothing. */
  notes: string[];
}

/** A sample and when the scheduler took it. */
export interface HostReadingAt {
  at: number;
  sample: HostSample;
}

export interface HostVerdict {
  ok: boolean;
  sample: HostSample | null;
  /** Why no grant is possible, or "ok". */
  reason: string;
  /** What holds new starts; the next check reads it for the release levels. */
  holds: HostHold[];
  /** Each hold's own problem, the parts of `reason` (judgeHost's); absent on a verdict not judged from a sample (a failed probe, a stand-in). */
  problems?: Partial<Record<HostHold, string>>;
  /** Why Docker work (a verify, a docker_env grant) waits while other work may start; null or absent when it may start. */
  docker_hold?: string | null;
}

/** Whether a verdict admits Docker work: the host check passes and the Docker VM disk holds nothing. */
export function admitsDocker(verdict: HostVerdict): boolean {
  return verdict.ok && !verdict.docker_hold;
}

/** Why Docker work (a verify) waits on a host verdict or recorded host state, in plain words, or null when it may start. */
export function dockerWorkWait(host: Pick<HostVerdict, "ok" | "reason" | "docker_hold"> | null): string | null {
  if (host && !host.ok) return `the host check fails (${host.reason})`;
  return host?.docker_hold ? `Docker work waits: ${host.docker_hold}` : null;
}

/** Why a grant of `needs` waits on the Docker VM's disk, or null: only a grant that takes a docker_env slot does. */
export function dockerHoldFor(host: Pick<HostVerdict, "docker_hold"> | null, needs: readonly string[]): string | null {
  return host?.docker_hold && needs.includes(DOCKER_POOL) ? host.docker_hold : null;
}

/** What a grant waits on: a verdict, or the host state the scheduler recorded from one. */
export type Held = Pick<HostVerdict, "reason" | "problems"> & { holds?: readonly HostHold[] };

/** System-wide memory free under this percentage holds new starts (a healthy fleet reads 40-45%)... */
export const MEM_FREE_HOLD_PCT = 20;
/** ...until it is back over this one. */
export const MEM_FREE_RELEASE_PCT = 25;
/** The Docker VM's CPU pressure ("some" avg60, percent) over this holds heavy starts (one DB-heavy step alone read 25-28% on 8 vCPUs)... */
export const VM_CPU_HOLD_PCT = 30;
/** ...until it is back under this one. */
export const VM_CPU_RELEASE_PCT = 20;
/** The Docker VM's data disk with under this many GB free holds Docker work (a full disk failed verifies with "No space left on device")... */
export const DOCKER_DISK_HOLD_GB = 5;
/** ...until it is back over this many. */
export const DOCKER_DISK_RELEASE_GB = 6;
/** What frees the Docker VM's disk, named in the wait: the build cache and the volumes QA runs left behind. */
const DOCKER_DISK_FREE_HINT = "run `docker builder prune` and remove leftover flowryn-* volumes";
/** The Mac's own disk with under this many GB free holds heavy starts (a 582 GB Go build cache filled it and builds failed with "no space left on device")... */
export const HOST_DISK_HOLD_GB = 15;
/** ...until it is back over this many. */
export const HOST_DISK_RELEASE_GB = 20;
/** What usually fills the Mac's disk, named in the wait and the leader's item; the Go build cache is trimmed by itself (src/sched/go-cache.ts). */
const HOST_DISK_FREE_HINT = "usually the Go build cache (auto-trimmed) or the Docker VM image (~/.colima)";
/** The item kind that tells the leader the Mac's disk is low: one per hold, closed when the hold ends; a Go build cache trim adds what it freed. */
export const HOST_DISK_ITEM: ItemKind = "host_disk_low";
/** avg60 and the disk move slowly: one VM read serves the checks for this long. */
export const VM_READ_MS = 30_000;
/** Swapping out faster than this (MB/s) holds new starts (a busy healthy fleet reads 0 with 9 GB of swap in use)... */
export const SWAP_OUT_HOLD_MB_S = 5;
/** ...until it is back under this one. */
export const SWAP_OUT_RELEASE_MB_S = 1;
/** The swap-out rate is measured over at least this long, so a burst of a few seconds does not hold. */
export const SWAP_WINDOW_MS = 30_000;
/** Swap-out starts to hold only once this many consecutive windows read over SWAP_OUT_HOLD_MB_S: one window over is a burst. */
export const SWAP_HOLD_WINDOWS = 2;

/**
 * What a grant weighs on the host. A light one starts at most one Claude session that loads nothing (the last ship
 * stage of a direct-PR or local-only run: it pushes, opens or updates a PR and hands it on); a heavy one does (a
 * verify, a build or QA stage, a ship sent back to fix its delivery, a no-mistakes pipeline). A research one starts
 * a scout's or a design's worker on a research slot: one Claude session with no builds, tests or Docker. Light and
 * research grants wait only on memory and a failed reading (SESSION_HOLDS), not on load, swap-out, the Docker VM's
 * CPU or a low Mac disk.
 */
export type GrantWeight = "light" | "heavy" | "research";

const READ_TIMEOUT_MS = 5_000;
const GB = 1024 ** 3;
const MB = 1024 ** 2;

/** Available memory from vm_stat's page counts (free + inactive + speculative), in GB. */
export function parseVmStat(text: string): number | null {
  const pageSize = Number(/page size of (\d+) bytes/.exec(text)?.[1] ?? NaN);
  if (!Number.isFinite(pageSize) || pageSize <= 0) return null;
  const pages = (label: string): number => Number(new RegExp(`^Pages ${label}:\\s+(\\d+)\\.`, "m").exec(text)?.[1] ?? 0);
  const available = pages("free") + pages("inactive") + pages("speculative");
  return available > 0 ? (available * pageSize) / GB : null;
}

/** vm_stat's Swapouts counter (pages since boot), in bytes. */
export function parseSwapouts(text: string): number | null {
  const pageSize = Number(/page size of (\d+) bytes/.exec(text)?.[1] ?? NaN);
  const pages = /^Swapouts:\s+(\d+)\./m.exec(text)?.[1];
  if (!Number.isFinite(pageSize) || pageSize <= 0 || pages === undefined) return null;
  return Number(pages) * pageSize;
}

/** `sysctl -n vm.swapusage` ("total = 10240.00M  used = 9449.19M  free = 790.81M  (encrypted)"): the used figure, in GB. */
export function parseSwapUsed(text: string): number | null {
  const match = /\bused = ([\d.]+)([KMG])/.exec(text);
  if (!match) return null;
  const scale = { K: 1024, M: MB, G: GB }[match[2] as "K" | "M" | "G"];
  return (Number(match[1]) * scale) / GB;
}

/**
 * The swap reading at `now`: `previous` while it is younger than SWAP_WINDOW_MS, else the
 * rate since it. A counter that went backwards (a reboot) or a base older than four windows
 * (an idle gap, whose average would hide current swapping) restarts the base with no rate.
 */
export function swapReading(outBytes: number | null, usedGb: number | null, previous: SwapReading | null, now: number): SwapReading {
  if (previous && now - previous.at < SWAP_WINDOW_MS) return previous;
  const base = previous && now - previous.at <= 4 * SWAP_WINDOW_MS ? previous.out_bytes : null;
  const out_mb_s = outBytes !== null && base !== null && outBytes >= base ? (outBytes - base) / MB / ((now - previous!.at) / 1000) : null;
  return { out_bytes: outBytes, at: now, out_mb_s, used_gb: usedGb, over_windows: windowsOver(out_mb_s, previous) };
}

/** The run of windows over SWAP_OUT_HOLD_MB_S that a window reading `outMbS` after `previous` makes. */
function windowsOver(outMbS: number | null, previous: SwapReading | null): number {
  return outMbS !== null && outMbS > SWAP_OUT_HOLD_MB_S ? (previous?.over_windows ?? 0) + 1 : 0;
}

/** `sysctl -n kern.memorystatus_level`: the system-wide memory free percentage, 0 to 100. */
export function parseMemFreeLevel(text: string): number | null {
  const level = /^\s*(\d+)\s*$/.exec(text)?.[1];
  if (level === undefined) return null;
  const pct = Number(level);
  return pct <= 100 ? pct : null;
}

/** The "some" avg60 of a Linux PSI file (/proc/pressure/cpu), in percent. */
export function parsePressureSome(text: string): number | null {
  const match = /^some\b.*\bavg60=([\d.]+)/m.exec(text);
  return match ? Number(match[1]) : null;
}

/** `df -Pk <path>`: the Available column of its one filesystem line, in GB. */
export function parseDfAvailable(text: string): number | null {
  const cols = text.trim().split("\n")[1]?.trim().split(/\s+/);
  const kb = cols?.length && cols.length >= 6 ? Number(cols[3]) : NaN;
  return Number.isFinite(kb) && kb >= 0 ? (kb * 1024) / GB : null;
}

interface Read {
  out: string | null;
  failure: string | null;
}

async function read(argv: string[], label: string): Promise<Read> {
  const result = await runBounded(argv, { label, timeoutMs: READ_TIMEOUT_MS });
  if (result.code === 0) return { out: result.stdout, failure: null };
  const detail = result.spawnError ?? (result.timedOut ? `no answer in ${READ_TIMEOUT_MS / 1000} s` : (result.stderr.trim().split("\n").at(-1) ?? "").slice(0, 200));
  return { out: null, failure: `${label} exited ${result.code}${detail ? `: ${detail}` : ""}` };
}

async function readMemFree(): Promise<{ mem_free_pct: number | null; note: string | null }> {
  if (process.platform !== "darwin") return { mem_free_pct: null, note: null };
  const { out, failure } = await read(["/usr/sbin/sysctl", "-n", "kern.memorystatus_level"], "sysctl kern.memorystatus_level");
  if (out === null) return { mem_free_pct: null, note: `memory free level not read (${failure})` };
  const mem_free_pct = parseMemFreeLevel(out);
  return { mem_free_pct, note: mem_free_pct === null ? "memory free level not read (sysctl kern.memorystatus_level printed no percentage)" : null };
}

/** One figure read inside the Docker VM with `colima ssh -- <command>`; with no value, a note naming `what` and why. */
async function readVm(colima: string | null, command: string[], what: string, parse: (out: string) => number | null, unparsed: string): Promise<{ value: number | null; note: string | null }> {
  if (!colima) return { value: null, note: `${what} not read (no colima on PATH)` };
  const { out, failure } = await read([colima, "ssh", "--", ...command], "colima ssh");
  if (out === null) return { value: null, note: `${what} not read (${failure})` };
  const value = parse(out);
  return { value, note: value === null ? `${what} not read (${unparsed})` : null };
}

/** The Docker VM's CPU pressure: `previous` while it is younger than VM_READ_MS, else one `colima ssh` read (none without colima). */
export async function vmCpuReading(colima: string | null, previous: VmCpuReading | null, now: number): Promise<VmCpuReading> {
  if (previous && now - previous.at < VM_READ_MS) return previous;
  const { value, note } = await readVm(colima, ["cat", "/proc/pressure/cpu"], "Docker VM CPU pressure", parsePressureSome, 'no "some" line in /proc/pressure/cpu');
  return { some_avg60: value, at: now, note };
}

/** The Docker VM's free data disk: `previous` while it is younger than VM_READ_MS, else one `colima ssh` read (none without colima). */
export async function vmDiskReading(colima: string | null, previous: VmDiskReading | null, now: number): Promise<VmDiskReading> {
  if (previous && now - previous.at < VM_READ_MS) return previous;
  const { value, note } = await readVm(colima, ["df", "-Pk", "/var/lib/docker"], "Docker VM disk", parseDfAvailable, "df printed no Available figure for /var/lib/docker");
  return { free_gb: value, at: now, note };
}

/**
 * The Mac's own free disk: one statfs per path (in-process, no command), the tightest volume
 * winning. A path that cannot be read is a note and holds nothing; the others still count.
 */
export async function diskReading(paths: readonly string[]): Promise<DiskReading> {
  let tightest: { free_gb: number; path: string } | null = null;
  const failures: string[] = [];
  for (const path of new Set(paths)) {
    try {
      const fs = await statfs(path);
      const free_gb = (fs.bavail * fs.bsize) / GB;
      if (!tightest || free_gb < tightest.free_gb) tightest = { free_gb, path };
    } catch (error) {
      failures.push(`${path}: ${(error as Error).message}`.slice(0, 200));
    }
  }
  const note = failures.length > 0 ? `Mac disk not read (${failures.join("; ")})` : tightest ? null : "Mac disk not read (no path to read)";
  return { free_gb: tightest?.free_gb ?? null, path: tightest?.path ?? null, note };
}

export interface SampleOptions {
  /** The colima binary; defaults to the one on PATH. */
  colima?: string | null;
  /** The configured data dir: the Mac disk reading covers its volume beside the home dir's. */
  dataDir?: string;
  /** The last sample, whose VM reading is reused while it is younger than VM_READ_MS. */
  previous?: HostSample | null;
  now?: number;
}

function optionalNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** A probe's sample; each probe read is one swap window, counted on from `previousSwap`. */
async function sampleProbe(probe: string, pressure: boolean, now: number, previousSwap: SwapReading | null): Promise<HostSample> {
  const { out } = await read([probe], "host probe");
  if (out === null) throw new Error(`the host probe ${probe} failed`);
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(out) as Record<string, unknown>;
  } catch {
    throw new Error(`the host probe ${probe} did not print JSON`);
  }
  if (typeof parsed.free_mem_gb !== "number" || typeof parsed.load_per_core !== "number") throw new Error(`the host probe ${probe} must print {"free_mem_gb": n, "load_per_core": n}`);
  const memFree = optionalNumber(parsed.mem_free_pct);
  const some = optionalNumber(parsed.vm_cpu_some_avg60);
  const swapOut = optionalNumber(parsed.swap_out_mb_s);
  const swapUsed = optionalNumber(parsed.swap_used_gb);
  const diskFree = optionalNumber(parsed.vm_disk_free_gb);
  const hostDiskFree = optionalNumber(parsed.disk_free_gb);
  return {
    free_mem_gb: parsed.free_mem_gb,
    load_per_core: parsed.load_per_core,
    source: "probe",
    mem_free_pct: pressure ? memFree : null,
    swap: pressure && (swapOut !== null || swapUsed !== null) ? { out_bytes: null, at: now, out_mb_s: swapOut, used_gb: swapUsed, over_windows: windowsOver(swapOut, previousSwap) } : null,
    vm_cpu: pressure && some !== null ? { some_avg60: some, at: now, note: null } : null,
    vm_disk: pressure && diskFree !== null ? { free_gb: diskFree, at: now, note: null } : null,
    disk: pressure && hostDiskFree !== null ? { free_gb: hostDiskFree, path: null, note: null } : null,
    notes: [],
  };
}

async function readSwapUsed(): Promise<number | null> {
  const { out } = await read(["/usr/sbin/sysctl", "-n", "vm.swapusage"], "sysctl vm.swapusage");
  return out === null ? null : parseSwapUsed(out);
}

/** One sample of the host: the configured probe command, else vm_stat, the load average and (with pressure on) the memory free level, swap, the Docker VM's CPU and disk, and the Mac's own disk. */
export async function sampleHost(cfg: Pick<HostCheckConfig, "probe" | "pressure">, options: SampleOptions = {}): Promise<HostSample> {
  const now = options.now ?? Date.now();
  if (cfg.probe) return sampleProbe(cfg.probe, cfg.pressure, now, options.previous?.swap ?? null);
  const cores = Math.max(1, availableParallelism());
  const load = loadavg()[0]! / cores;
  const colima = cfg.pressure && options.colima === undefined ? Bun.which("colima") : (options.colima ?? null);
  const darwin = process.platform === "darwin";
  const previousSwap = options.previous?.swap ?? null;
  const swapFresh = previousSwap !== null && now - previousSwap.at < SWAP_WINDOW_MS;
  const [vmStat, memFree, vm_cpu, vm_disk, swapUsed, disk] = await Promise.all([
    darwin ? read(["/usr/bin/vm_stat"], "vm_stat") : Promise.resolve({ out: null, failure: null }),
    cfg.pressure ? readMemFree() : Promise.resolve({ mem_free_pct: null, note: null }),
    cfg.pressure ? vmCpuReading(colima, options.previous?.vm_cpu ?? null, now) : Promise.resolve(null),
    cfg.pressure ? vmDiskReading(colima, options.previous?.vm_disk ?? null, now) : Promise.resolve(null),
    cfg.pressure && darwin && !swapFresh ? readSwapUsed() : Promise.resolve(null),
    cfg.pressure ? diskReading(options.dataDir ? [homedir(), options.dataDir] : [homedir()]) : Promise.resolve(null),
  ]);
  const fromVm = vmStat.out ? parseVmStat(vmStat.out) : null;
  const swapOut = vmStat.out ? parseSwapouts(vmStat.out) : null;
  const swap = cfg.pressure && darwin ? swapReading(swapOut, swapUsed, previousSwap, now) : null;
  const swapNote = swap && swap.out_bytes === null ? `swap-out rate not read (${vmStat.failure ?? "vm_stat printed no Swapouts line"})` : null;
  const notes = [memFree.note, swapNote, vm_cpu?.note ?? null, vm_disk?.note ?? null, disk?.note ?? null].filter((note): note is string => note !== null);
  const pressure = { mem_free_pct: memFree.mem_free_pct, swap, vm_cpu, vm_disk, disk, notes };
  if (fromVm !== null) return { free_mem_gb: fromVm, load_per_core: load, source: "vm_stat", ...pressure };
  return { free_mem_gb: freemem() / GB, load_per_core: load, source: "freemem", ...pressure };
}

/** Whether `value` holds: past the hold level on the bad `side`, or not yet back past the release level while it already held. */
function pastLimit(value: number, held: boolean, side: "over" | "under", hold: number, release: number, unit = "%"): { holds: boolean; tail: string } {
  const sign = side === "over" ? 1 : -1;
  if (sign * value > sign * hold) return { holds: true, tail: `${side} ${hold}${unit}` };
  if (held && sign * value >= sign * release) return { holds: true, tail: `not yet ${side === "over" ? "under" : "over"} ${release}${unit}` };
  return { holds: false, tail: "" };
}

/** The verdict on `sample`; `previous` (the last verdict) sets the release levels for the memory free level, the swap-out rate and VM CPU pressure. */
export function judgeHost(sample: HostSample, cfg: HostCheckConfig, previous: HostVerdict | null = null): HostVerdict {
  const held = new Set(previous?.holds ?? []);
  const holds: HostHold[] = [];
  const problems: Partial<Record<HostHold, string>> = {};
  const hold = (what: HostHold, problem: string) => {
    holds.push(what);
    problems[what] = problem;
  };
  if (sample.free_mem_gb < cfg.min_free_mem_gb) hold("memory", `${sample.free_mem_gb.toFixed(1)} GB available, under ${cfg.min_free_mem_gb} GB`);
  if (sample.load_per_core > cfg.max_load_per_core) hold("load", `load ${sample.load_per_core.toFixed(2)} per core, over ${cfg.max_load_per_core}`);
  if (cfg.pressure && sample.mem_free_pct !== null) {
    const limit = pastLimit(sample.mem_free_pct, held.has("mem_free"), "under", MEM_FREE_HOLD_PCT, MEM_FREE_RELEASE_PCT);
    if (limit.holds) hold("mem_free", `system-wide memory free ${sample.mem_free_pct}%, ${limit.tail}`);
  }
  const swap = sample.swap;
  if (cfg.pressure && swap?.out_mb_s != null) {
    const wasHeld = held.has("swap_out");
    const limit = pastLimit(swap.out_mb_s, wasHeld, "over", SWAP_OUT_HOLD_MB_S, SWAP_OUT_RELEASE_MB_S, " MB/s");
    if (limit.holds && (wasHeld || swap.over_windows >= SWAP_HOLD_WINDOWS)) hold("swap_out", `swapping out ${swap.out_mb_s.toFixed(1)} MB/s, ${limit.tail}`);
  }
  const some = sample.vm_cpu?.some_avg60;
  if (cfg.pressure && some != null) {
    const limit = pastLimit(some, held.has("vm_cpu"), "over", VM_CPU_HOLD_PCT, VM_CPU_RELEASE_PCT);
    if (limit.holds) hold("vm_cpu", `Docker VM CPU pressure ${some.toFixed(1)}% (some avg60), ${limit.tail}`);
  }
  const diskFree = sample.disk?.free_gb;
  if (cfg.pressure && diskFree != null) {
    const limit = pastLimit(diskFree, held.has("disk"), "under", HOST_DISK_HOLD_GB, HOST_DISK_RELEASE_GB, " GB");
    const where = sample.disk?.path ? ` (${sample.disk.path})` : "";
    if (limit.holds) hold("disk", `Mac disk ${diskFree.toFixed(1)} GB free${where}, ${limit.tail}; ${HOST_DISK_FREE_HINT}`);
  }
  const docker_hold = cfg.pressure ? dockerDiskHold(sample, !!previous?.docker_hold) : null;
  return { ok: holds.length === 0, sample, reason: holds.length === 0 ? "ok" : holds.map((what) => problems[what]).join("; "), holds, problems, docker_hold };
}

/** Why Docker work waits on the VM's disk, or null: under DOCKER_DISK_HOLD_GB free, and while `held`, not yet over DOCKER_DISK_RELEASE_GB. */
function dockerDiskHold(sample: HostSample, held: boolean): string | null {
  const free = sample.vm_disk?.free_gb;
  if (free == null) return null;
  const limit = pastLimit(free, held, "under", DOCKER_DISK_HOLD_GB, DOCKER_DISK_RELEASE_GB, " GB");
  return limit.holds ? `Docker VM disk ${free.toFixed(1)} GB free, ${limit.tail}; ${DOCKER_DISK_FREE_HINT}` : null;
}

/** One hold's own problem: judgeHost's wording, or its id in a state recorded before problems were kept. */
export function problemOf(held: Held, what: HostHold): string {
  return held.problems?.[what] ?? what;
}

/** The holds a grant of `weight` waits on: a heavy grant every one, a light or research one only memory and a failed reading (SESSION_HOLDS). */
export function holdsFor(held: Held, weight: GrantWeight): HostHold[] {
  const all = held.holds ?? [];
  return weight === "heavy" ? [...all] : all.filter((what) => SESSION_HOLDS.includes(what));
}

/** Why a grant of `weight` waits on `held`: its whole reason, or for a light or research grant the problems of the holds it waits on. */
export function reasonFor(held: Held, weight: GrantWeight): string {
  const holds = holdsFor(held, weight);
  if (holds.length === (held.holds ?? []).length) return held.reason;
  return holds.length === 0 ? "ok" : holds.map((what) => problemOf(held, what)).join("; ");
}

/** The verdict as a grant of `weight` sees it (holdsFor). */
export function verdictFor(verdict: HostVerdict, weight: GrantWeight): HostVerdict {
  const holds = holdsFor(verdict, weight);
  if (holds.length === (verdict.holds ?? []).length) return verdict;
  return { ...verdict, ok: holds.length === 0, reason: reasonFor(verdict, weight), holds };
}

/** What the host check needs, for `flowryn capacity`, doctor and the wait reasons. */
export function hostNeeds(cfg: HostCheckConfig): string {
  const memory = `${cfg.min_free_mem_gb} GB free`;
  const load = `load per core under ${cfg.max_load_per_core}`;
  if (!cfg.pressure) return `${memory}; heavy starts: ${load}`;
  // Kept under the 200 characters a wait's unblock action shows (src/attention/explanations.ts).
  return `${memory}, system-wide memory free over ${MEM_FREE_HOLD_PCT}%; heavy starts: ${load}, Docker VM CPU under ${VM_CPU_HOLD_PCT}%, swap-out under ${SWAP_OUT_HOLD_MB_S} MB/s, Mac disk over ${HOST_DISK_HOLD_GB} GB free`;
}

/** What `sample` read, for `flowryn capacity` and doctor: every reading it has, in the order the check judges them. */
export function hostReadings(sample: HostSample): string {
  const parts = [`${sample.free_mem_gb.toFixed(1)} GB available`, `load ${sample.load_per_core.toFixed(2)} per core`];
  if (sample.mem_free_pct !== null) parts.push(`memory free ${sample.mem_free_pct}%`);
  const swap = sample.swap;
  if (swap) {
    const used = swap.used_gb !== null ? ` (${swap.used_gb.toFixed(1)} GB swap used)` : "";
    parts.push(swap.out_mb_s !== null ? `swap-out ${swap.out_mb_s.toFixed(1)} MB/s${used}` : `swap-out not measured yet${used}`);
  }
  if (sample.vm_cpu?.some_avg60 != null) parts.push(`Docker VM CPU pressure ${sample.vm_cpu.some_avg60.toFixed(1)}%`);
  if (sample.vm_disk?.free_gb != null) parts.push(`Docker VM disk ${sample.vm_disk.free_gb.toFixed(1)} GB free`);
  if (sample.disk?.free_gb != null) parts.push(`Mac disk ${sample.disk.free_gb.toFixed(1)} GB free`);
  return parts.join(", ");
}

/** Sample and judge; a probe that fails refuses grants, since the host cannot be shown to have room. */
export async function checkHost(cfg: HostCheckConfig, previous: HostVerdict | null = null, options: Omit<SampleOptions, "previous"> = {}): Promise<HostVerdict> {
  try {
    return judgeHost(await sampleHost(cfg, { ...options, previous: previous?.sample ?? null }), cfg, previous);
  } catch (error) {
    return { ok: false, sample: null, reason: (error as Error).message, holds: ["probe"], docker_hold: null };
  }
}
