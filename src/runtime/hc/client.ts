import net from "node:net";
import { TerminalError, type Subscription } from "../terminal.ts";

/**
 * A client for herdr-core's socket API (hc 0.1.23, protocol generation 1):
 * newline-delimited JSON-RPC 2.0 on the core's Unix socket, one connection
 * per request (docs/notes/2026-12-14-hc-backend-s5.md).
 *
 * The core is the user's own, shared with their terminals, so the client is
 * narrow on purpose. Only the methods in ALLOWED_METHODS can be sent: nothing
 * in server.*, machine.*, file.*, doc.* or templates.*, so Flowryn can never
 * stop, restart or reconfigure the core. A method that names a terminal must
 * name one of Flowryn's (FLOWRYN_TERMINAL), and a list or subscription must
 * filter on Flowryn's worker label. The one exception is the terminal of an
 * open leader session in this core (LEADER_METHODS: status, screen, a pasted
 * line), so the leader can be woken there. Every refusal happens before a byte is
 * sent. The client never runs the `hc` CLI: any CLI call starts a stopped
 * core from the caller's environment (spike finding 2); a socket that does
 * not answer is `unreachable`, nothing more.
 */

/** The protocol generation this client speaks; `hello` pins it. */
export const HC_GENERATION = 1;

export const ALLOWED_METHODS = new Set([
  "hello",
  "terminal.run",
  "terminal.list",
  "terminal.get",
  "terminal.label",
  "terminal.read",
  "terminal.send",
  "terminal.interrupt",
  "terminal.kill",
  "terminal.rm",
  "events.subscribe",
]);

/** The names Flowryn gives its terminals (HcRuntime.openWorkspace; hc caps names at 32); a terminal named otherwise is never Flowryn's to touch. */
export const FLOWRYN_TERMINAL = /^flowryn-[a-z0-9-]{1,24}$/;

/** The label every Flowryn worker terminal carries; lists and subscriptions filter on it. */
export const WORKER_LABEL = { flowryn: "worker" } as const;

/** herdr-core's failures: the core's own `error.data.kind`, `rpc_<code>` without one, or `unreachable`, `timeout`, `protocol`, `closed`, `missed`, `method_refused`, `unsupported_generation`. */
export class HcError extends TerminalError {
  constructor(code: string, message: string) {
    super(code, message);
    this.name = "HcError";
  }
}

export interface HcEvent {
  type: string;
  /** The terminal's address (`t7`), not its name. */
  terminal: string | null;
  seq: number;
  data: Record<string, unknown>;
}

export interface HcSnapshot {
  seq: number;
  terminals: Record<string, unknown>[];
}

export interface HcTransport {
  readonly socketPath: string;
  call(method: string, params: Record<string, unknown>, timeoutMs?: number): Promise<Record<string, unknown>>;
  /**
   * `hello` then `events.subscribe` on one connection. `onSnapshot` runs once,
   * before any event; the promise resolves after it.
   */
  subscribe(
    labels: Record<string, string>,
    onSnapshot: (snapshot: HcSnapshot) => void,
    onEvent: (event: HcEvent) => void,
    onClose: (error: HcError | null) => void,
  ): Promise<Subscription>;
}

const DEFAULT_TIMEOUT_MS = 15_000;
/** The core sends a heartbeat every 15 s; three missed is a dead stream, not a quiet one. */
export const DEFAULT_SILENCE_MS = 45_000;
const MAX_LINE = 8 * 1024 * 1024;
let nextId = 0;

/**
 * What Flowryn may do in a leader's terminal, which is the user's own, not Flowryn's
 * (docs/notes/2026-12-14-leader-on-hc-sn.md): read its status and screen, and paste a
 * line. Never start, label, interrupt, kill or remove it.
 */
export const LEADER_METHODS = new Set(["terminal.get", "terminal.read", "terminal.send"]);

const NO_LEADERS: ReadonlySet<string> = new Set();

/**
 * Why `method` with `params` may not be sent; null when it may. `leaders` are the
 * addresses of open leader sessions in this core, reachable only for LEADER_METHODS.
 */
export function refusal(method: string, params: Record<string, unknown>, leaders: ReadonlySet<string> = NO_LEADERS): HcError | null {
  if (!ALLOWED_METHODS.has(method)) return new HcError("method_refused", `flowryn never calls hc ${method}`);
  const named = method === "terminal.run" ? params.name : params.terminal;
  if ((method.startsWith("terminal.") && method !== "terminal.list") || named !== undefined) {
    const own = typeof named === "string" && FLOWRYN_TERMINAL.test(named);
    const leader = typeof named === "string" && LEADER_METHODS.has(method) && leaders.has(named);
    if (!own && !leader) return new HcError("method_refused", `flowryn calls hc ${method} only on its own terminals, not ${JSON.stringify(named ?? null)}`);
  }
  if (method === "terminal.list" || method === "events.subscribe") {
    const labels = params.labels as Record<string, unknown> | undefined;
    if (labels?.flowryn !== WORKER_LABEL.flowryn) return new HcError("method_refused", `flowryn calls hc ${method} only filtered to its worker label`);
  }
  return null;
}

function jsonObject(line: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(line);
    return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** The core's `{error}` as an HcError, with `data.kind` as its code; null when the message carries none. */
export function rpcError(message: Record<string, unknown>): HcError | null {
  const error = message.error as { code?: unknown; message?: unknown; data?: { kind?: unknown } } | undefined;
  if (!error || typeof error !== "object") return null;
  const kind = typeof error.data?.kind === "string" ? error.data.kind : `rpc_${typeof error.code === "number" ? error.code : "error"}`;
  return new HcError(kind, typeof error.message === "string" ? error.message : "hc reported an error");
}

/** Why a `hello` reply does not pin generation 1; null when it does. */
export function generationProblem(result: Record<string, unknown>): HcError | null {
  return result.generation === HC_GENERATION ? null : new HcError("unsupported_generation", `hc speaks protocol generation ${JSON.stringify(result.generation ?? null)}; flowryn speaks ${HC_GENERATION}`);
}

export class HcClient implements HcTransport {
  readonly socketPath: string;
  private readonly silenceMs: number;
  private readonly log: (line: string) => void;
  private readonly leaders: () => ReadonlySet<string>;

  /** `leaders`: the addresses of open leader sessions in this core, read on every call (refusal). */
  constructor(socketPath: string, options: { silenceMs?: number; log?: (line: string) => void; leaders?: () => ReadonlySet<string> } = {}) {
    this.socketPath = socketPath;
    this.silenceMs = options.silenceMs ?? DEFAULT_SILENCE_MS;
    this.log = options.log ?? (() => {});
    this.leaders = options.leaders ?? (() => NO_LEADERS);
  }

  call(method: string, params: Record<string, unknown>, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<Record<string, unknown>> {
    const refused = refusal(method, params, LEADER_METHODS.has(method) ? this.leaders() : NO_LEADERS);
    if (refused) return Promise.reject(refused);
    const id = ++nextId;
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
      const timer = setTimeout(() => finish(() => reject(new HcError("timeout", `hc ${method} did not answer within ${timeoutMs} ms`))), timeoutMs);
      socket.setEncoding("utf8");
      socket.on("connect", () => {
        connected = true;
        socket.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });
      socket.on("data", (chunk: string) => {
        buffer += chunk;
        if (buffer.length > MAX_LINE) return finish(() => reject(new HcError("protocol", `hc ${method} reply is too large`)));
        let newline: number;
        while ((newline = buffer.indexOf("\n")) !== -1) {
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          const message = jsonObject(line);
          if (!message) return finish(() => reject(new HcError("protocol", `hc ${method} reply is not a JSON object`)));
          // A notification on a request connection is not this request's answer.
          if (message.id === undefined) continue;
          if (message.id !== id) return finish(() => reject(new HcError("protocol", `hc ${method} reply answers ${JSON.stringify(message.id)}, not ${id}`)));
          const error = rpcError(message);
          if (error) return finish(() => reject(error));
          const result = message.result;
          return finish(() => resolve(result !== null && typeof result === "object" && !Array.isArray(result) ? (result as Record<string, unknown>) : {}));
        }
      });
      socket.on("error", (error: NodeJS.ErrnoException) => {
        finish(() => reject(new HcError(connected ? "protocol" : "unreachable", `hc socket ${this.socketPath}: ${error.code ?? error.message}`)));
      });
      socket.on("close", () => finish(() => reject(new HcError(connected ? "protocol" : "unreachable", `hc closed the connection during ${method}`))));
      try {
        socket.connect(this.socketPath);
      } catch (error) {
        finish(() => reject(new HcError("unreachable", `hc socket ${this.socketPath}: ${(error as Error).message}`)));
      }
    });
  }

  /**
   * Open the event stream (spike finding 4). `hello` pins the generation on
   * this connection; the subscription's snapshot is the truth at its start,
   * and `seq` only orders events within this one subscription: a value that
   * does not rise ends the stream with `protocol`, and seq is never compared
   * across subscriptions (it restarts from 0 when the core restarts). The
   * stream also ends on `missed` (the subscriber fell behind), on silence past
   * `silenceMs` (no heartbeat), on an `{error}` line and on close; every end
   * reaches `onClose`, so the watcher resubscribes and re-reads every run.
   */
  subscribe(
    labels: Record<string, string>,
    onSnapshot: (snapshot: HcSnapshot) => void,
    onEvent: (event: HcEvent) => void,
    onClose: (error: HcError | null) => void,
  ): Promise<Subscription> {
    const params = { labels };
    const refused = refusal("events.subscribe", params);
    if (refused) return Promise.reject(refused);
    const helloId = ++nextId;
    const subscribeId = ++nextId;
    return new Promise((resolve, reject) => {
      const socket = new net.Socket();
      let buffer = "";
      let connected = false;
      let greeted = false;
      let started = false;
      let closed = false;
      let lastSeq = -1;
      let ignored = 0;
      let silence: ReturnType<typeof setTimeout> | null = null;
      const close = (error: HcError | null) => {
        if (closed) return;
        closed = true;
        clearTimeout(handshake);
        if (silence) clearTimeout(silence);
        socket.destroy();
        if (started) onClose(error);
        else reject(error ?? new HcError("protocol", "hc closed the subscription before it started"));
      };
      const heard = () => {
        if (silence) clearTimeout(silence);
        silence = setTimeout(() => close(new HcError("timeout", `hc sent nothing for ${this.silenceMs} ms (no heartbeat)`)), this.silenceMs);
      };
      const handshake = setTimeout(() => close(new HcError("timeout", `hc did not start the subscription within ${DEFAULT_TIMEOUT_MS} ms`)), DEFAULT_TIMEOUT_MS);
      const handle = (message: Record<string, unknown>): void => {
        if (!started) {
          const error = rpcError(message);
          if (error) return close(error);
          const result = (message.result ?? {}) as Record<string, unknown>;
          if (message.id === helloId) {
            const problem = generationProblem(result);
            if (problem) return close(problem);
            greeted = true;
            return;
          }
          if (message.id !== subscribeId || !greeted) return close(new HcError("protocol", `hc answered ${JSON.stringify(message.id ?? null)} before the subscription started`));
          if (typeof result.seq !== "number" || !Array.isArray(result.terminals)) return close(new HcError("protocol", "hc's events.subscribe result has no seq or terminals"));
          started = true;
          clearTimeout(handshake);
          lastSeq = result.seq;
          onSnapshot({ seq: result.seq, terminals: result.terminals as Record<string, unknown>[] });
          heard();
          resolve({ close: () => close(null), ignored: () => ignored });
          return;
        }
        heard();
        const error = rpcError(message);
        if (error) return close(error);
        const event = (message.params ?? {}) as Record<string, unknown>;
        if (message.method === "heartbeat") return;
        if (message.method === "missed") return close(new HcError("missed", "hc says this subscriber fell behind; resubscribing for a fresh snapshot"));
        if (message.method !== "event" || typeof event.seq !== "number" || typeof event.type !== "string") {
          if (ignored++ === 0) this.log(`hc: dropped a subscription line that is not an event (more are counted, not logged): ${JSON.stringify(message).slice(0, 120)}`);
          return;
        }
        if (event.seq <= lastSeq) return close(new HcError("protocol", `hc event seq ${event.seq} does not follow ${lastSeq}`));
        lastSeq = event.seq;
        const data = event.data;
        onEvent({
          type: event.type,
          terminal: typeof event.terminal === "string" ? event.terminal : null,
          seq: event.seq,
          data: data !== null && typeof data === "object" && !Array.isArray(data) ? (data as Record<string, unknown>) : {},
        });
      };
      socket.setEncoding("utf8");
      socket.on("connect", () => {
        connected = true;
        socket.write(JSON.stringify({ jsonrpc: "2.0", id: helloId, method: "hello", params: { generation: HC_GENERATION } }) + "\n");
        socket.write(JSON.stringify({ jsonrpc: "2.0", id: subscribeId, method: "events.subscribe", params }) + "\n");
      });
      socket.on("data", (chunk: string) => {
        buffer += chunk;
        let newline: number;
        while ((newline = buffer.indexOf("\n")) !== -1) {
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          if (line.trim() === "") continue;
          const message = jsonObject(line);
          if (!message) return close(new HcError("protocol", `hc sent a line that is not a JSON object: ${line.slice(0, 120)}`));
          handle(message);
          // A handler may have closed the stream.
          if (closed) return;
        }
        if (buffer.length > MAX_LINE) close(new HcError("protocol", "hc sent a line that is too large"));
      });
      socket.on("error", (error: NodeJS.ErrnoException) => close(new HcError(connected ? "protocol" : "unreachable", `hc socket ${this.socketPath}: ${error.code ?? error.message}`)));
      socket.on("close", () => close(started ? new HcError("closed", "hc closed the event subscription") : new HcError(connected ? "protocol" : "unreachable", "hc closed the subscription before it started")));
      try {
        socket.connect(this.socketPath);
      } catch (error) {
        close(new HcError("unreachable", `hc socket ${this.socketPath}: ${(error as Error).message}`));
      }
    });
  }
}
