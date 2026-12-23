import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  admitsDocker,
  checkHost,
  diskReading,
  dockerHoldFor,
  hostNeeds,
  hostReadings,
  judgeHost,
  parseDfAvailable,
  parseMemFreeLevel,
  parsePressureSome,
  parseSwapouts,
  parseSwapUsed,
  reasonFor,
  sampleHost,
  SWAP_HOLD_WINDOWS,
  SWAP_OUT_HOLD_MB_S,
  SWAP_WINDOW_MS,
  swapReading,
  verdictFor,
  VM_READ_MS,
  vmCpuReading,
  vmDiskReading,
  type HostSample,
  type HostVerdict,
} from "../../src/sched/host.ts";
import type { StageDef } from "../../src/config/workflows.ts";
import { migrate, openDb } from "../../src/db/db.ts";
import { grantWeight, type StagePos } from "../../src/lifecycle/stages.ts";

// The memory free level, the swap-out rate and Docker VM CPU pressure in the host check
// (docs/notes/2026-11-25-host-capacity-check-gs.md), the Docker VM disk hold (docs/notes/2026-12-02-verify-and-qa-ve.md) and the
// Mac disk hold (docs/notes/2026-12-06-host-check-holds-rd.md). Nothing here reads this machine's memory or a real Colima: samples are
// built by hand, and colima and the probe are stand-in scripts. diskReading statfs-es only this file's temp dir.

const dir = mkdtempSync(join(tmpdir(), "fw-host-check-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function script(name: string, body: string): string {
  const path = join(dir, name);
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

const HOST = { min_free_mem_gb: 8, max_load_per_core: 1.5, probe: null, pressure: true, trim_go_cache: true };

function sample(over: Partial<HostSample> = {}): HostSample {
  return { free_mem_gb: 20, load_per_core: 0.3, source: "probe", mem_free_pct: null, swap: null, vm_cpu: null, vm_disk: null, disk: null, notes: [], ...over };
}

const memFree = (mem_free_pct: number) => sample({ mem_free_pct });
/** A swap reading; one over the hold line has been over for SWAP_HOLD_WINDOWS windows unless `over_windows` says otherwise. */
const swapOut = (out_mb_s: number | null, used_gb: number | null = 15, over_windows = out_mb_s !== null && out_mb_s > SWAP_OUT_HOLD_MB_S ? SWAP_HOLD_WINDOWS : 0) =>
  sample({ swap: { out_bytes: null, at: 0, out_mb_s, used_gb, over_windows } });
const vm = (some_avg60: number | null, note: string | null = null) => sample({ vm_cpu: { some_avg60, at: 0, note } });
const disk = (free_gb: number | null, note: string | null = null) => sample({ vm_disk: { free_gb, at: 0, note } });
const macDisk = (free_gb: number | null, note: string | null = null) => sample({ disk: { free_gb, path: free_gb === null ? null : "/Users/me", note } });

describe("readings", () => {
  test("sysctl kern.memorystatus_level is a percentage", () => {
    expect(parseMemFreeLevel("42\n")).toBe(42);
    expect(parseMemFreeLevel("kern.memorystatus_level: unknown")).toBeNull();
    expect(parseMemFreeLevel("142")).toBeNull();
  });

  test("the \"some\" avg60 of /proc/pressure/cpu, not avg10 or the \"full\" line", () => {
    expect(parsePressureSome("some avg10=7.18 avg60=21.50 avg300=16.18 total=653944570\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n")).toBe(21.5);
    expect(parsePressureSome("full avg10=0.00 avg60=40.00 avg300=0.00 total=0\n")).toBeNull();
  });
});

describe("memory free level", () => {
  test("under 20% free holds, and says so", () => {
    const verdict = judgeHost(memFree(15), HOST);
    expect(verdict).toMatchObject({ ok: false, holds: ["mem_free"], reason: "system-wide memory free 15%, under 20%" });
  });

  test("between 20% and 25% it keeps its last state", () => {
    const held = judgeHost(memFree(15), HOST);
    const inBand = memFree(22);
    expect(judgeHost(inBand, HOST, held)).toMatchObject({ ok: false, holds: ["mem_free"], reason: "system-wide memory free 22%, not yet over 25%" });
    expect(judgeHost(inBand, HOST, judgeHost(memFree(45), HOST))).toMatchObject({ ok: true, holds: [] });
    expect(judgeHost(inBand, HOST, null)).toMatchObject({ ok: true });
    expect(judgeHost(memFree(26), HOST, held)).toMatchObject({ ok: true, reason: "ok" });
  });

  test("45% free holds nothing, however full macOS's on-demand swap reads", () => {
    expect(judgeHost(memFree(45), HOST).ok).toBe(true);
  });

  test("pressure = false holds on neither the memory free level nor the VM", () => {
    const off = { ...HOST, pressure: false };
    expect(judgeHost(sample({ mem_free_pct: 5, vm_cpu: { some_avg60: 90, at: 0, note: null } }), off)).toMatchObject({ ok: true, holds: [] });
  });
});

describe("swap", () => {
  const VM_STAT = "Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free:      8900.\nSwapins:     20883466.\nSwapouts:    22934759.\n";

  test("vm_stat's Swapouts counter in bytes, and vm.swapusage's used figure in GB", () => {
    expect(parseSwapouts(VM_STAT)).toBe(22934759 * 16384);
    expect(parseSwapouts("Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free: 1.\n")).toBeNull();
    expect(parseSwapUsed("total = 10240.00M  used = 9449.19M  free = 790.81M  (encrypted)\n")).toBeCloseTo(9.228, 3);
    expect(parseSwapUsed("total = 16.00G  used = 15.00G  free = 1.00G")).toBe(15);
    expect(parseSwapUsed("garbled")).toBeNull();
  });

  test("the rate is measured between readings at least SWAP_WINDOW_MS apart; the first has none, and a counter reset or an idle gap restarts it", () => {
    const first = swapReading(1_000 * 1024 ** 2, 9, null, 0);
    expect(first).toEqual({ out_bytes: 1_000 * 1024 ** 2, at: 0, out_mb_s: null, used_gb: 9, over_windows: 0 });
    expect(swapReading(2_000 * 1024 ** 2, 10, first, SWAP_WINDOW_MS - 1)).toBe(first);
    const second = swapReading(1_300 * 1024 ** 2, 10, first, 60_000);
    expect(second).toEqual({ out_bytes: 1_300 * 1024 ** 2, at: 60_000, out_mb_s: 5, used_gb: 10, over_windows: 0 });
    expect(swapReading(10, 10, second, 120_000).out_mb_s).toBeNull();
    expect(swapReading(1_900 * 1024 ** 2, 10, second, 60_000 + 60_300).out_mb_s).toBeCloseTo(600 / 60.3, 6);
    const afterGap = swapReading(4_000 * 1024 ** 2, 10, second, 60_000 + 4 * SWAP_WINDOW_MS + 1);
    expect(afterGap).toMatchObject({ out_bytes: 4_000 * 1024 ** 2, out_mb_s: null });
    expect(swapReading(4_600 * 1024 ** 2, 10, afterGap, afterGap.at + SWAP_WINDOW_MS).out_mb_s).toBe(20);
    expect(swapReading(null, 10, second, 120_000)).toMatchObject({ out_bytes: null, out_mb_s: null });
  });

  test("swapping out over 5 MB/s for two windows holds, and says so", () => {
    expect(judgeHost(swapOut(12.34), HOST)).toMatchObject({ ok: false, holds: ["swap_out"], reason: "swapping out 12.3 MB/s, over 5 MB/s" });
  });

  test("one window over 5 MB/s is a burst: it holds nothing until the next window is over too", () => {
    expect(judgeHost(swapOut(153.6, 15, 1), HOST)).toMatchObject({ ok: true, holds: [] });
    expect(judgeHost(swapOut(153.6, 15, 2), HOST, judgeHost(swapOut(153.6, 15, 1), HOST)).holds).toEqual(["swap_out"]);
  });

  test("swapReading counts the windows in a row over 5 MB/s; one under it, or a window with no rate, starts the count again", () => {
    const MB = 1024 ** 2;
    let reading = swapReading(0, 10, null, 0);
    const counts: number[] = [];
    // MB pushed out in each 30 s window: 6 MB/s, 6 MB/s, 3 MB/s, 6 MB/s.
    for (const mb of [180, 180, 90, 180]) {
      reading = swapReading(reading.out_bytes! + mb * MB, 10, reading, reading.at + SWAP_WINDOW_MS);
      counts.push(reading.over_windows);
    }
    expect(counts).toEqual([1, 2, 0, 1]);
    const afterGap = swapReading(reading.out_bytes! + 900 * MB, 10, reading, reading.at + 4 * SWAP_WINDOW_MS + 1);
    expect(afterGap).toMatchObject({ out_mb_s: null, over_windows: 0 });
    expect(swapReading(reading.out_bytes! + 900 * MB, 10, reading, reading.at + SWAP_WINDOW_MS - 1)).toBe(reading);
  });

  test("between 1 and 5 MB/s it keeps its last state", () => {
    const held = judgeHost(swapOut(12), HOST);
    expect(judgeHost(swapOut(3), HOST, held)).toMatchObject({ ok: false, holds: ["swap_out"], reason: "swapping out 3.0 MB/s, not yet under 1 MB/s" });
    expect(judgeHost(swapOut(3), HOST, judgeHost(swapOut(0), HOST)).ok).toBe(true);
    expect(judgeHost(swapOut(0.5), HOST, held)).toMatchObject({ ok: true, reason: "ok" });
  });

  test("15 GB of swap in use with nothing swapping out now holds nothing; neither does an unmeasured rate or pressure = false", () => {
    expect(judgeHost(swapOut(0, 15), HOST).ok).toBe(true);
    expect(judgeHost(swapOut(null, 15), HOST).ok).toBe(true);
    expect(judgeHost(swapOut(50), { ...HOST, pressure: false })).toMatchObject({ ok: true, holds: [] });
  });

  test("a probe may report the swap-out rate and swap used; each probe read is a window, and checkHost carries the swap hold into its release level", async () => {
    const thrashing = script("probe-swap", `echo '{"free_mem_gb": 20, "load_per_core": 0.2, "swap_out_mb_s": 40, "swap_used_gb": 15}'`);
    const burst = await checkHost({ ...HOST, probe: thrashing });
    expect(burst).toMatchObject({ ok: true, holds: [] });
    expect(burst.sample?.swap).toMatchObject({ out_mb_s: 40, used_gb: 15, over_windows: 1 });
    const verdict = await checkHost({ ...HOST, probe: thrashing }, burst);
    expect(verdict).toMatchObject({ ok: false, holds: ["swap_out"], reason: "swapping out 40.0 MB/s, over 5 MB/s" });
    expect(verdict.sample?.swap).toMatchObject({ over_windows: 2 });
    const easing = script("probe-swap-band", `echo '{"free_mem_gb": 20, "load_per_core": 0.2, "swap_out_mb_s": 2}'`);
    expect((await checkHost({ ...HOST, probe: easing }, verdict)).holds).toEqual(["swap_out"]);
    const calm = script("probe-swap-calm", `echo '{"free_mem_gb": 20, "load_per_core": 0.2, "swap_out_mb_s": 0.2, "swap_used_gb": 15}'`);
    expect((await checkHost({ ...HOST, probe: calm }, verdict)).ok).toBe(true);
  });
});

describe("Docker VM CPU pressure", () => {
  test("some avg60 over 30% holds, and says so; one DB-heavy step's 28% does not", () => {
    expect(judgeHost(vm(31.25), HOST)).toMatchObject({ ok: false, holds: ["vm_cpu"], reason: "Docker VM CPU pressure 31.3% (some avg60), over 30%" });
    expect(judgeHost(vm(28), HOST).ok).toBe(true);
  });

  test("between 20% and 30% it keeps its last state", () => {
    const held = judgeHost(vm(35), HOST);
    expect(judgeHost(vm(25), HOST, held)).toMatchObject({ ok: false, reason: "Docker VM CPU pressure 25.0% (some avg60), not yet under 20%" });
    expect(judgeHost(vm(25), HOST, judgeHost(vm(5), HOST)).ok).toBe(true);
    expect(judgeHost(vm(19.9), HOST, held).ok).toBe(true);
  });

  test("a failed read passes, with the failure in the notes", async () => {
    const failing = script("colima-down", 'echo \'level=fatal msg="colima not running"\' >&2\nexit 1');
    const reading = await vmCpuReading(failing, null, 1_000);
    expect(reading.some_avg60).toBeNull();
    expect(reading.note).toContain("colima ssh exited 1");
    expect(reading.note).toContain("colima not running");
    expect(judgeHost(vm(null, reading.note), HOST).ok).toBe(true);
    expect((await vmCpuReading(null, null, 1_000)).note).toBe("Docker VM CPU pressure not read (no colima on PATH)");
    const garbled = await vmCpuReading(script("colima-garbled", "echo nothing"), null, 1_000);
    expect(garbled).toMatchObject({ some_avg60: null, note: 'Docker VM CPU pressure not read (no "some" line in /proc/pressure/cpu)' });
  });

  test("one read serves the checks for VM_READ_MS; the stand-in sees the argv a real colima would", async () => {
    const calls = join(dir, "calls");
    writeFileSync(calls, "");
    const colima = script("colima", `echo "$@" >> ${JSON.stringify(calls)}\necho 'some avg10=40.00 avg60=30.00 avg300=20.00 total=1'`);
    const first = await vmCpuReading(colima, null, 1_000);
    expect(first).toEqual({ some_avg60: 30, at: 1_000, note: null });
    expect(await vmCpuReading(colima, first, 1_000 + VM_READ_MS - 1)).toBe(first);
    expect((await vmCpuReading(colima, first, 1_000 + VM_READ_MS)).at).toBe(1_000 + VM_READ_MS);
    expect(readFileSync(calls, "utf8")).toBe("ssh -- cat /proc/pressure/cpu\n".repeat(2));
  });
});

describe("Docker VM disk", () => {
  const HINT = "run `docker builder prune` and remove leftover flowryn-* volumes";

  test("df -Pk's Available column, in GB", () => {
    const df = "Filesystem     1024-blocks     Used Available Capacity Mounted on\n/dev/vdb1         82045336 74598424   3355736      96% /var/lib/docker\n";
    expect(parseDfAvailable(df)).toBeCloseTo(3.2, 1);
    expect(parseDfAvailable("Filesystem 1024-blocks Used Available Capacity Mounted on\n")).toBeNull();
    expect(parseDfAvailable("df: /var/lib/docker: No such file or directory")).toBeNull();
  });

  test("under 5 GB free holds Docker work only, says what frees it, and the host check still passes", () => {
    const verdict = judgeHost(disk(3.24), HOST);
    expect(verdict).toMatchObject({ ok: true, reason: "ok", holds: [], docker_hold: `Docker VM disk 3.2 GB free, under 5 GB; ${HINT}` });
    expect(admitsDocker(verdict)).toBe(false);
    expect(dockerHoldFor(verdict, ["docker_env", "browser"])).toBe(verdict.docker_hold!);
    expect(dockerHoldFor(verdict, ["worker"])).toBeNull();
    expect(judgeHost(disk(40), HOST)).toMatchObject({ ok: true, docker_hold: null });
  });

  test("pressure = false reads and holds nothing on the disk, so a test home never reaches a real Colima", async () => {
    expect(judgeHost(disk(3), { ...HOST, pressure: false }).docker_hold).toBeNull();
    expect((await sampleHost({ probe: null, pressure: false }, { colima: script("colima-unreached", "exit 1") })).vm_disk).toBeNull();
  });

  test("between 5 and 6 GB it keeps its last state", () => {
    const held = judgeHost(disk(2), HOST);
    expect(judgeHost(disk(5.5), HOST, held).docker_hold).toBe(`Docker VM disk 5.5 GB free, not yet over 6 GB; ${HINT}`);
    expect(judgeHost(disk(5.5), HOST, null).docker_hold).toBeNull();
    expect(judgeHost(disk(6.5), HOST, held).docker_hold).toBeNull();
  });

  test("an unreadable figure holds nothing, with why in the notes", async () => {
    const verdict = judgeHost(disk(null, "Docker VM disk not read (colima ssh exited 1)"), HOST);
    expect(verdict).toMatchObject({ ok: true, docker_hold: null });
    expect(admitsDocker(verdict)).toBe(true);
    const failing = await vmDiskReading(script("colima-disk-down", 'echo "colima not running" >&2\nexit 1'), null, 1_000);
    expect(failing).toMatchObject({ free_gb: null, note: "Docker VM disk not read (colima ssh exited 1: colima not running)" });
    expect((await vmDiskReading(null, null, 1_000)).note).toBe("Docker VM disk not read (no colima on PATH)");
    expect((await vmDiskReading(script("colima-disk-garbled", "echo nothing"), null, 1_000)).note).toBe("Docker VM disk not read (df printed no Available figure for /var/lib/docker)");
  });

  test("one read serves the checks for VM_READ_MS; the stand-in sees the argv a real colima would", async () => {
    const calls = join(dir, "disk-calls");
    writeFileSync(calls, "");
    const colima = script("colima-disk", `echo "$@" >> ${JSON.stringify(calls)}\nprintf 'Filesystem 1024-blocks Used Available Capacity Mounted on\\n/dev/vdb1 82045336 70000000 10485760 87%% /var/lib/docker\\n'`);
    const first = await vmDiskReading(colima, null, 1_000);
    expect(first).toEqual({ free_gb: 10, at: 1_000, note: null });
    expect(await vmDiskReading(colima, first, 1_000 + VM_READ_MS - 1)).toBe(first);
    expect(readFileSync(calls, "utf8")).toBe("ssh -- df -Pk /var/lib/docker\n");
  });

  test("a probe may report it; the readings name it", async () => {
    const low = script("probe-disk", `echo '{"free_mem_gb": 20, "load_per_core": 0.2, "vm_disk_free_gb": 1.5}'`);
    const verdict = await checkHost({ ...HOST, probe: low });
    expect(verdict).toMatchObject({ ok: true, docker_hold: `Docker VM disk 1.5 GB free, under 5 GB; ${HINT}` });
    expect((await checkHost({ ...HOST, probe: low, pressure: false })).docker_hold).toBeNull();
    expect(hostReadings(disk(12.34))).toBe("20.0 GB available, load 0.30 per core, Docker VM disk 12.3 GB free");
  });
});

describe("Mac disk", () => {
  const CULPRITS = "usually the Go build cache (auto-trimmed) or the Docker VM image (~/.colima)";

  test("under 15 GB free holds heavy starts, naming the free GB and the usual culprits; a light grant still starts", () => {
    const verdict = judgeHost(macDisk(12.04), HOST);
    expect(verdict).toMatchObject({ ok: false, holds: ["disk"], reason: `Mac disk 12.0 GB free (/Users/me), under 15 GB; ${CULPRITS}` });
    expect(verdictFor(verdict, "heavy").ok).toBe(false);
    expect(verdictFor(verdict, "light")).toMatchObject({ ok: true, reason: "ok", holds: [] });
    expect(judgeHost(macDisk(400), HOST)).toMatchObject({ ok: true, holds: [] });
  });

  test("between 15 and 20 GB it keeps its last state; over 20 GB releases", () => {
    const held = judgeHost(macDisk(10), HOST);
    expect(judgeHost(macDisk(17.5), HOST, held)).toMatchObject({ ok: false, reason: `Mac disk 17.5 GB free (/Users/me), not yet over 20 GB; ${CULPRITS}` });
    expect(judgeHost(macDisk(17.5), HOST, null).ok).toBe(true);
    expect(judgeHost(macDisk(20.5), HOST, held)).toMatchObject({ ok: true, holds: [] });
  });

  test("pressure = false reads and holds nothing on the Mac disk", async () => {
    expect(judgeHost(macDisk(1), { ...HOST, pressure: false }).ok).toBe(true);
    expect((await sampleHost({ probe: null, pressure: false }, { colima: null })).disk).toBeNull();
  });

  test("the tightest readable volume is the reading; a path that cannot be read is a note and holds nothing", async () => {
    const reading = await diskReading([dir, join(dir, "missing")]);
    expect(reading.path).toBe(dir);
    expect(reading.free_gb).toBeGreaterThan(0);
    expect(reading.note).toStartWith(`Mac disk not read (${join(dir, "missing")}: `);
    expect(await diskReading([join(dir, "missing")])).toMatchObject({ free_gb: null, path: null });
    expect(judgeHost(macDisk(null, "Mac disk not read (x)"), HOST)).toMatchObject({ ok: true, holds: [] });
  });

  test("a probe may report it; the readings name it", async () => {
    const low = script("probe-mac-disk", `echo '{"free_mem_gb": 20, "load_per_core": 0.2, "disk_free_gb": 8}'`);
    expect(await checkHost({ ...HOST, probe: low })).toMatchObject({ ok: false, holds: ["disk"], reason: `Mac disk 8.0 GB free, under 15 GB; ${CULPRITS}` });
    expect((await checkHost({ ...HOST, probe: low, pressure: false })).ok).toBe(true);
    expect(hostReadings(macDisk(37.54))).toBe("20.0 GB available, load 0.30 per core, Mac disk 37.5 GB free");
  });
});

describe("the probe and the stated needs", () => {
  test("a probe may report the memory free level and VM pressure; without them they hold nothing", async () => {
    const full = script("probe-full", `echo '{"free_mem_gb": 20, "load_per_core": 0.2, "mem_free_pct": 12, "vm_cpu_some_avg60": 40}'`);
    const verdict = await checkHost({ ...HOST, probe: full });
    expect(verdict.holds).toEqual(["mem_free", "vm_cpu"]);
    expect(verdict.reason).toBe("system-wide memory free 12%, under 20%; Docker VM CPU pressure 40.0% (some avg60), over 30%");
    const plain = script("probe-plain", `echo '{"free_mem_gb": 20, "load_per_core": 0.2}'`);
    expect(await sampleHost({ probe: plain, pressure: true })).toMatchObject({ mem_free_pct: null, swap: null, vm_cpu: null, notes: [] });
    expect((await checkHost({ ...HOST, probe: full, pressure: false })).ok).toBe(true);
  });

  test("checkHost carries the last verdict's holds into the release levels", async () => {
    const band = script("probe-band", `echo '{"free_mem_gb": 20, "load_per_core": 0.2, "mem_free_pct": 22}'`);
    const held: HostVerdict = { ok: false, sample: null, reason: "mem_free", holds: ["mem_free"] };
    expect((await checkHost({ ...HOST, probe: band }, held)).holds).toEqual(["mem_free"]);
    expect((await checkHost({ ...HOST, probe: band }, null)).ok).toBe(true);
  });

  test("the needs name the memory free level, swap-out, VM pressure and the Mac disk only while pressure is on", () => {
    expect(hostNeeds(HOST)).toBe("8 GB free, system-wide memory free over 20%; heavy starts: load per core under 1.5, Docker VM CPU under 30%, swap-out under 5 MB/s, Mac disk over 15 GB free");
    expect(hostNeeds({ ...HOST, pressure: false })).toBe("8 GB free; heavy starts: load per core under 1.5");
  });

  test("the readings name every value the sample has", () => {
    const full = sample({ mem_free_pct: 43, swap: { out_bytes: 1, at: 0, out_mb_s: 0.04, used_gb: 9.23, over_windows: 0 }, vm_cpu: { some_avg60: 12.34, at: 0, note: null } });
    expect(hostReadings(full)).toBe("20.0 GB available, load 0.30 per core, memory free 43%, swap-out 0.0 MB/s (9.2 GB swap used), Docker VM CPU pressure 12.3%");
    expect(hostReadings(swapOut(null, 15))).toBe("20.0 GB available, load 0.30 per core, swap-out not measured yet (15.0 GB swap used)");
    expect(hostReadings(sample())).toBe("20.0 GB available, load 0.30 per core");
  });
});

describe("light grants", () => {
  test("a light grant does not wait on swap-out; a heavy one does", () => {
    const swapOnly = judgeHost(swapOut(153.6), HOST);
    expect(verdictFor(swapOnly, "light")).toMatchObject({ ok: true, reason: "ok", holds: [] });
    expect(verdictFor(swapOnly, "heavy")).toBe(swapOnly);
  });

  test("a light grant does not wait on load, swap-out or the Docker VM's CPU; a heavy one does", () => {
    const swapAndLoad = judgeHost({ ...swapOut(153.6), load_per_core: 2.57, vm_cpu: { some_avg60: 40.8, at: 0, note: null } }, HOST);
    expect(swapAndLoad).toMatchObject({ holds: ["load", "swap_out", "vm_cpu"], reason: "load 2.57 per core, over 1.5; swapping out 153.6 MB/s, over 5 MB/s; Docker VM CPU pressure 40.8% (some avg60), over 30%" });
    expect(verdictFor(swapAndLoad, "light")).toMatchObject({ ok: true, holds: [], reason: "ok" });
    expect(reasonFor(swapAndLoad, "heavy")).toBe(swapAndLoad.reason);
  });

  test("memory, the memory free level and a failed reading still hold a light grant, named by each hold's own problem", () => {
    const probeFailed: HostVerdict = { ok: false, sample: null, reason: "the host probe /x failed", holds: ["probe"] };
    expect(verdictFor(probeFailed, "light")).toBe(probeFailed);
    const lowAndLoaded = judgeHost({ ...memFree(15), load_per_core: 2.57 }, HOST);
    expect(verdictFor(lowAndLoaded, "light")).toMatchObject({ ok: false, holds: ["mem_free"], reason: "system-wide memory free 15%, under 20%" });
    expect(verdictFor(judgeHost(sample({ free_mem_gb: 2 }), HOST), "light")).toMatchObject({ ok: false, holds: ["memory"] });
  });

  test("the reason for a light grant comes from the problems, not from the reason's wording", () => {
    const recorded = { reason: "anything; at all", holds: ["swap_out", "mem_free"] as const, problems: { swap_out: "s; with a separator", mem_free: "m; also one" } };
    expect(reasonFor(recorded, "light")).toBe("m; also one");
    expect(reasonFor(recorded, "heavy")).toBe("anything; at all");
    expect(reasonFor({ reason: "older state", holds: ["swap_out", "memory"] }, "light")).toBe("memory");
  });

  test("only a ship's last stage after stages before it, on a direct-PR or local-only run, is light, whatever launch it waits for", () => {
    const stage = { id: "ship", skill: null, gate: "merge", pools: [], fresh: false } as StageDef;
    const last = { last: true, index: 2, stage } as StagePos;
    const ship = { id: "r1", kind: "ship" as const, delivery_mode: "direct-PR" };
    const db = openDb(":memory:");
    migrate(db);
    expect(grantWeight(db, ship, last)).toBe("light");
    expect(grantWeight(db, { ...ship, delivery_mode: "local-only" }, last)).toBe("light");
    expect(grantWeight(db, { ...ship, delivery_mode: "no-mistakes" }, last)).toBe("heavy");
    // A one-stage ship workflow's only stage is the whole task, build and tests included.
    expect(grantWeight(db, ship, { last: true, index: 0, stage } as StagePos)).toBe("heavy");
    expect(grantWeight(db, ship, { last: false, index: 1, stage } as StagePos)).toBe("heavy");
    // A scout's stage, or a design stage, is research (slotPool): see test/unit/research-pool.test.ts.
    expect(grantWeight(db, { ...ship, kind: "scout" }, last)).toBe("research");
  });
});
