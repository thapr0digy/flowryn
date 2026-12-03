import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Tokens } from "./prices.ts";

/**
 * Model responses read from Claude Code session transcripts, for `flowryn cost`
 * (docs/notes/2026-12-02-flowryn-cost-53.md). Only each assistant line's id,
 * time, model and token usage are kept; no text leaves this file. A session is
 * its `<session>.jsonl` and its subagents' `<session>/subagents/*.jsonl`: a
 * subagent's responses count to the session that started it. Claude Code writes
 * one response on several lines (one per content block), so responses are
 * deduplicated by message id, keeping the line with the most output tokens and
 * the earliest time, the November analysis's rule.
 */

export interface ModelResponse {
  id: string;
  ts: number;
  model: string;
  tokens: Tokens;
  /** A subagent's response, counted to its parent session. */
  sub: boolean;
}

/** The tokens a response read as context: uncached input, cache writes and cache reads. */
export function contextOf(r: ModelResponse): number {
  return r.tokens.input + r.tokens.cache_write_5m + r.tokens.cache_write_1h + r.tokens.cache_read;
}

interface Usage {
  input_tokens?: number;
  output_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation?: { ephemeral_5m_input_tokens?: number; ephemeral_1h_input_tokens?: number };
}

const count = (n: unknown): number => (typeof n === "number" && Number.isFinite(n) && n > 0 ? n : 0);

/** One transcript line as a response, or null for any other line (a user turn, a synthetic message, one without usage). */
export function parseResponseLine(line: string, sub: boolean): ModelResponse | null {
  // Cheap filter first: most lines are tool results and user turns.
  if (!line.includes('"usage"')) return null;
  let d: { type?: unknown; timestamp?: unknown; requestId?: unknown; message?: { id?: unknown; model?: unknown; usage?: Usage } };
  try {
    d = JSON.parse(line);
  } catch {
    return null;
  }
  if (d.type !== "assistant" || !d.message) return null;
  const { usage, model } = d.message;
  if (!usage || typeof model !== "string" || model === "<synthetic>") return null;
  const id = typeof d.message.id === "string" ? d.message.id : typeof d.requestId === "string" ? d.requestId : null;
  const ts = typeof d.timestamp === "string" ? Date.parse(d.timestamp) : Number.NaN;
  if (!id || !Number.isFinite(ts)) return null;
  const split = usage.cache_creation;
  const written = count(usage.cache_creation_input_tokens);
  // No 5m/1h split recorded: Claude Code's default TTL then was 5 minutes.
  const w1h = split ? count(split.ephemeral_1h_input_tokens) : 0;
  const w5m = split ? count(split.ephemeral_5m_input_tokens) : written;
  return {
    id,
    ts,
    model,
    sub,
    tokens: { input: count(usage.input_tokens), output: count(usage.output_tokens), cache_write_5m: w5m, cache_write_1h: w1h, cache_read: count(usage.cache_read_input_tokens) },
  };
}

/** Keep one line per message id: the most output, the earliest time. */
export function mergeResponse(into: Map<string, ModelResponse>, r: ModelResponse): void {
  const prev = into.get(r.id);
  if (!prev) into.set(r.id, r);
  else if (r.tokens.output > prev.tokens.output) into.set(r.id, { ...r, ts: Math.min(prev.ts, r.ts) });
  else if (r.ts < prev.ts) into.set(r.id, { ...prev, ts: r.ts });
}

interface FileState {
  /** Bytes read so far: always just past a newline, so a line being written is read whole next time. */
  offset: number;
  mtimeMs: number;
  byId: Map<string, ModelResponse>;
}

/**
 * Reads transcripts and remembers how far it got in each file, so a later read
 * of the same session parses only what was appended (transcripts are
 * append-only; a file that shrank is read again from the start). The daemon
 * keeps one for its hourly pass; the CLI uses a fresh one per call.
 */
export class TranscriptReader {
  private readonly files = new Map<string, FileState>();

  /** A session's responses, its subagents' included; null when its transcript is not there. */
  async session(dir: string, sessionId: string): Promise<ModelResponse[] | null> {
    const main = join(dir, `${sessionId}.jsonl`);
    if (!existsSync(main)) return null;
    const merged = new Map<string, ModelResponse>();
    const parts = [{ path: main, sub: false }, ...subagentFiles(join(dir, sessionId, "subagents")).map((path) => ({ path, sub: true }))];
    for (const part of parts) {
      const state = await this.read(part.path, part.sub);
      for (const r of state.byId.values()) mergeResponse(merged, r);
    }
    return [...merged.values()];
  }

  /** Forget every file but these sessions' (their subagents' included), so a long-lived reader stays small. */
  retainSessions(refs: readonly { dir: string; session: string }[]): void {
    const keep = refs.map((r) => join(r.dir, r.session));
    for (const path of this.files.keys()) {
      if (!keep.some((base) => path === `${base}.jsonl` || path.startsWith(`${base}/`))) this.files.delete(path);
    }
  }

  /** The files it remembers, for tests. */
  remembered(): string[] {
    return [...this.files.keys()];
  }

  private async read(path: string, sub: boolean): Promise<FileState> {
    let stat: { size: number; mtimeMs: number };
    try {
      stat = statSync(path);
    } catch {
      return this.files.get(path) ?? { offset: 0, mtimeMs: 0, byId: new Map() };
    }
    const known = this.files.get(path);
    const state: FileState = known && stat.size >= known.offset ? known : { offset: 0, mtimeMs: 0, byId: new Map() };
    if (stat.size > state.offset) {
      state.offset += await readLines(path, state.offset, (line) => {
        const r = parseResponseLine(line, sub);
        if (r) mergeResponse(state.byId, r);
      });
    }
    state.mtimeMs = stat.mtimeMs;
    this.files.set(path, state);
    return state;
  }
}

function subagentFiles(dir: string): string[] {
  try {
    return readdirSync(dir)
      .filter((f) => f.endsWith(".jsonl"))
      .toSorted()
      .map((f) => join(dir, f));
  } catch {
    return [];
  }
}

/**
 * Stream a file's complete lines from `offset`, one call each; returns the bytes
 * consumed (up to and including the last newline). Streaming keeps memory flat
 * for transcripts of hundreds of megabytes and yields between chunks.
 */
export async function readLines(path: string, offset: number, onLine: (line: string) => void): Promise<number> {
  const decoder = new TextDecoder();
  let pending = new Uint8Array(0);
  let consumed = 0;
  for await (const chunk of Bun.file(path).slice(offset).stream()) {
    const buf = pending.length > 0 ? concat(pending, chunk) : chunk;
    let start = 0;
    for (let i = buf.indexOf(10); i !== -1; i = buf.indexOf(10, start)) {
      onLine(decoder.decode(buf.subarray(start, i)));
      consumed += i + 1 - start;
      start = i + 1;
    }
    pending = buf.slice(start);
  }
  return consumed;
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a);
  out.set(b, a.length);
  return out;
}

/** A path's modification time in ms, or null when it is not there. */
export function mtimeOf(path: string): number | null {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return null;
  }
}
