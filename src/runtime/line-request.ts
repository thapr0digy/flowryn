import net from "node:net";
import type { TerminalError } from "./terminal.ts";

/**
 * The one-shot socket request the hc and Herdr clients share: connect to a
 * Unix socket, write one JSON frame and a newline, and read newline-split
 * reply lines until `accept` settles the request. The protocol (envelope, id
 * check, error shape) stays in each client's `accept`; the socket rules live
 * here once: one deadline, an 8 MiB cap, and `unreachable` before connect,
 * `protocol` after it.
 */

/** The longest reply (or stream) buffer a client holds before it gives up with `protocol`. */
export const MAX_LINE = 8 * 1024 * 1024;

/** A JSON object parsed from `line`; null for bad JSON, null, arrays and scalars. */
export function jsonObject(line: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(line);
    return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** What a reply line means: the request's result, its error, or null to read the next line. */
export type LineVerdict<E> = { result: Record<string, unknown> } | { error: E } | null;

export interface LineRequestOptions<E extends TerminalError> {
  /** The method, for messages only; the frame already carries it. */
  method: string;
  /** The peer's name in messages: "hc" or "Herdr". */
  label: string;
  timeoutMs: number;
  makeError: (code: string, message: string) => E;
  accept: (line: string) => LineVerdict<E>;
}

export function lineRequest<E extends TerminalError>(socketPath: string, frame: Record<string, unknown>, options: LineRequestOptions<E>): Promise<Record<string, unknown>> {
  const { method, label, timeoutMs, makeError, accept } = options;
  return new Promise((resolve, reject) => {
    const socket = new net.Socket();
    let buffer = "";
    let settled = false;
    let connected = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      fn();
    };
    const fail = (error: E) => finish(() => reject(error));
    const lostCode = () => (connected ? "protocol" : "unreachable");
    const timer = setTimeout(() => fail(makeError("timeout", `${label} ${method} did not answer within ${timeoutMs} ms`)), timeoutMs);
    socket.setEncoding("utf8");
    socket.on("connect", () => {
      connected = true;
      socket.write(JSON.stringify(frame) + "\n");
    });
    socket.on("data", (chunk: string) => {
      if (settled) return;
      buffer += chunk;
      if (buffer.length > MAX_LINE) return fail(makeError("protocol", `${label} ${method} reply is too large`));
      let newline: number;
      while ((newline = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        const verdict = accept(line);
        if (!verdict) continue;
        if ("error" in verdict) return fail(verdict.error);
        return finish(() => resolve(verdict.result));
      }
    });
    socket.on("error", (error: NodeJS.ErrnoException) => fail(makeError(lostCode(), `${label} socket ${socketPath}: ${error.code ?? error.message}`)));
    socket.on("close", () => fail(makeError(lostCode(), `${label} closed the connection during ${method}`)));
    try {
      socket.connect(socketPath);
    } catch (error) {
      fail(makeError("unreachable", `${label} socket ${socketPath}: ${(error as Error).message}`));
    }
  });
}
