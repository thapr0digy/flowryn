import { readFileSync, readlinkSync } from "node:fs";
import { dlopen, FFIType, ptr } from "bun:ffi";

/**
 * A process's exec path, argument list and environment, read from the kernel
 * as separate strings (docs/notes/2026-12-21-a-process-a-jk.md). `ps eww`
 * prints argv and the environment joined by spaces, so an argument that looks
 * like `NAME=value` cannot be told from an environment entry there; this
 * reader never confuses them. macOS: sysctl KERN_PROCARGS2 through bun:ffi;
 * Linux: /proc/<pid>/{exe,cmdline,environ}. A process of another user, one
 * that exited, or any platform without either is unreadable: null. macOS
 * withholds a platform binary's environment (`envWithheld`). The cwd and
 * terminal readers use proc_pidinfo (macOS) or /proc (Linux).
 * No external command runs, so the reads cannot hang.
 */
export interface ProcArgs {
  exe: string;
  argv: string[];
  env: string[];
}

const CTL_KERN = 1;
const KERN_ARGMAX = 8;
const KERN_PROCARGS2 = 49;

type Libc = {
  symbols: {
    sysctl: (name: unknown, namelen: number, oldp: unknown, oldlenp: unknown, newp: unknown, newlen: number) => number;
    proc_pidinfo: (pid: number, flavor: number, arg: bigint, buffer: unknown, size: number) => number;
  };
};
let libc: Libc | undefined;
let procArgsBuffer: Uint8Array | undefined;

function loadLibc(): Libc {
  libc ??= dlopen("libc.dylib", {
    sysctl: { args: [FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.u64], returns: FFIType.i32 },
    proc_pidinfo: { args: [FFIType.i32, FFIType.i32, FFIType.u64, FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
  }) as unknown as Libc;
  return libc;
}

function sysctlInto(mib: number[], buffer: Uint8Array): number | null {
  const name = new Int32Array(mib);
  const size = new BigUint64Array([BigInt(buffer.byteLength)]);
  const rc = loadLibc().symbols.sysctl(ptr(name), mib.length, ptr(buffer), ptr(size), null, 0);
  return rc === 0 ? Number(size[0]) : null;
}

function sharedProcArgsBuffer(): Uint8Array {
  if (procArgsBuffer !== undefined) return procArgsBuffer;
  const out = new Uint8Array(4);
  const read = sysctlInto([CTL_KERN, KERN_ARGMAX], out);
  procArgsBuffer = new Uint8Array(read === 4 ? new DataView(out.buffer).getInt32(0, true) : 1024 * 1024);
  return procArgsBuffer;
}

/** KERN_PROCARGS2: int argc, the exec path, NUL padding, argc argument strings, then the environment strings. */
export function parseProcArgs2(buffer: Uint8Array): ProcArgs | null {
  if (buffer.byteLength < 4) return null;
  const argc = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength).getInt32(0, true);
  const decoder = new TextDecoder();
  let at = 4;
  const next = (): string | null => {
    if (at >= buffer.byteLength) return null;
    let end = buffer.indexOf(0, at);
    if (end < 0) end = buffer.byteLength;
    const text = decoder.decode(buffer.subarray(at, end));
    at = end + 1;
    return text;
  };
  const exe = next();
  if (exe === null) return null;
  while (at < buffer.byteLength && buffer[at] === 0) at++;
  const argv: string[] = [];
  for (let i = 0; i < argc; i++) {
    const arg = next();
    if (arg === null) return null;
    argv.push(arg);
  }
  const env: string[] = [];
  for (;;) {
    const entry = next();
    if (entry === null || entry === "") break;
    env.push(entry);
  }
  return { exe, argv, env };
}

function readDarwin(pid: number): ProcArgs | null {
  const buffer = sharedProcArgsBuffer();
  const read = sysctlInto([CTL_KERN, KERN_PROCARGS2, pid], buffer);
  return read === null ? null : parseProcArgs2(buffer.subarray(0, read));
}

function readLinux(pid: number): ProcArgs | null {
  try {
    const strings = (file: string) => readFileSync(`/proc/${pid}/${file}`, "utf8").split("\0").filter((s) => s !== "");
    return { exe: readlinkSync(`/proc/${pid}/exe`), argv: strings("cmdline"), env: strings("environ") };
  } catch {
    return null;
  }
}

/** Whether this platform has a kernel reader; without one every read is null. */
export const PROC_ARGS_SUPPORTED = process.platform === "darwin" || process.platform === "linux";

/** The process's exec path, arguments and environment, or null when it is unreadable or gone. */
export function readProcArgs(pid: number): ProcArgs | null {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (process.platform === "darwin") return readDarwin(pid);
  if (process.platform === "linux") return readLinux(pid);
  return null;
}

/**
 * The kernel withheld this process's environment: macOS returns the arguments
 * of an Apple platform binary (/usr/bin/yes, /bin/sleep, sh, perl) but none of
 * its environment. A process started with an empty environment reads the same,
 * and is judged by the same stricter rules (src/policy/reap.ts).
 */
export function envWithheld(args: ProcArgs): boolean {
  return args.env.length === 0;
}

// <sys/proc_info.h>: proc_pidinfo flavors and the parts of their structs read here.
const PROC_PIDTBSDINFO = 3;
const PROC_BSDINFO_SIZE = 136;
/** PROC_FLAG_CTTY (its session has a terminal) | PROC_FLAG_CONTROLT (it has a controlling terminal). */
const PROC_FLAG_TERMINAL = 0x40 | 0x80;
const PROC_PIDVNODEPATHINFO = 9;
const PROC_VNODEPATHINFO_SIZE = 2352;
/** pvi_cdir.vip_path: after one struct vnode_info (152 bytes), MAXPATHLEN long. */
const CDIR_PATH_OFFSET = 152;
const MAXPATHLEN = 1024;

function pidinfo(pid: number, flavor: number, size: number): Uint8Array | null {
  const buffer = new Uint8Array(size);
  return loadLibc().symbols.proc_pidinfo(pid, flavor, 0n, ptr(buffer), size) === size ? buffer : null;
}

/** The process's current working directory, or null when it is unreadable or gone. */
export function readProcCwd(pid: number): string | null {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (process.platform === "linux") {
    try {
      return readlinkSync(`/proc/${pid}/cwd`);
    } catch {
      return null;
    }
  }
  if (process.platform !== "darwin") return null;
  const info = pidinfo(pid, PROC_PIDVNODEPATHINFO, PROC_VNODEPATHINFO_SIZE);
  if (!info) return null;
  const path = info.subarray(CDIR_PATH_OFFSET, CDIR_PATH_OFFSET + MAXPATHLEN);
  const end = path.indexOf(0);
  const text = new TextDecoder().decode(path.subarray(0, end < 0 ? path.length : end));
  return text === "" ? null : text;
}

/** Whether the process has a controlling terminal (someone's terminal session), or null when that cannot be read. */
export function hasControllingTerminal(pid: number): boolean | null {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (process.platform === "linux") {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      return Number(fields[4]) !== 0;
    } catch {
      return null;
    }
  }
  if (process.platform !== "darwin") return null;
  const info = pidinfo(pid, PROC_PIDTBSDINFO, PROC_BSDINFO_SIZE);
  if (!info) return null;
  return (new DataView(info.buffer).getUint32(0, true) & PROC_FLAG_TERMINAL) !== 0;
}

/** The value of one environment entry, or null when the environment does not hold it. */
export function envValue(args: ProcArgs, name: string): string | null {
  const prefix = `${name}=`;
  const entry = args.env.find((e) => e.startsWith(prefix));
  return entry === undefined ? null : entry.slice(prefix.length);
}
