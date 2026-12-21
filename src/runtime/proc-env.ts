import { readFileSync, readlinkSync } from "node:fs";
import { dlopen, FFIType, ptr } from "bun:ffi";

/**
 * A process's exec path, argument list and environment, read from the kernel
 * as separate strings (docs/notes/2026-12-21-a-process-a-jk.md). `ps eww`
 * prints argv and the environment joined by spaces, so an argument that looks
 * like `NAME=value` cannot be told from an environment entry there; this
 * reader never confuses them. macOS: sysctl KERN_PROCARGS2 through bun:ffi;
 * Linux: /proc/<pid>/{exe,cmdline,environ}. A process of another user, one
 * that exited, or any platform without either is unreadable: null.
 * No external command runs, so the read cannot hang.
 */
export interface ProcArgs {
  exe: string;
  argv: string[];
  env: string[];
}

const CTL_KERN = 1;
const KERN_ARGMAX = 8;
const KERN_PROCARGS2 = 49;

type Libc = { symbols: { sysctl: (name: unknown, namelen: number, oldp: unknown, oldlenp: unknown, newp: unknown, newlen: number) => number } };
let libc: Libc | undefined;
let argMax: number | undefined;

function loadLibc(): Libc {
  libc ??= dlopen("libc.dylib", { sysctl: { args: [FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.u64], returns: FFIType.i32 } }) as unknown as Libc;
  return libc;
}

function sysctlInto(mib: number[], buffer: Uint8Array): number | null {
  const name = new Int32Array(mib);
  const size = new BigUint64Array([BigInt(buffer.byteLength)]);
  const rc = loadLibc().symbols.sysctl(ptr(name), mib.length, ptr(buffer), ptr(size), null, 0);
  return rc === 0 ? Number(size[0]) : null;
}

function kernArgMax(): number {
  if (argMax !== undefined) return argMax;
  const out = new Uint8Array(4);
  const read = sysctlInto([CTL_KERN, KERN_ARGMAX], out);
  argMax = read === 4 ? new DataView(out.buffer).getInt32(0, true) : 1024 * 1024;
  return argMax;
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
  const buffer = new Uint8Array(kernArgMax());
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

/** The value of one environment entry, or null when the environment does not hold it. */
export function envValue(args: ProcArgs, name: string): string | null {
  const prefix = `${name}=`;
  const entry = args.env.find((e) => e.startsWith(prefix));
  return entry === undefined ? null : entry.slice(prefix.length);
}
