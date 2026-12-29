import { isRecord } from "../util/record.ts";

/**
 * The read of Signal's fixable vulnerabilities, `GET /api/v1/decide/fixes`
 * (docs/notes/2026-12-29-signal-s-fixable-yy.md). Bounded every way: 15 s and
 * 2 MiB a page, 10 pages of 200 rows, and no redirect followed, so the key is
 * only ever sent to the configured host. The answer is the rows as Signal sent
 * them (the rule checks each, src/leader/signal-fixes.ts), or why there are none.
 * No `why` ever holds the key: it is only in the Authorization header.
 */

export const FIXES_PATH = "/api/v1/decide/fixes";
export const PAGE_TIMEOUT_MS = 15_000;
export const MAX_PAGE_BYTES = 2 * 1024 * 1024;
export const MAX_PAGES = 10;
export const PAGE_LIMIT = 200;
/** An opaque cursor as Signal's web.EncodeCursor makes it: base64url after a version prefix, at most 1,024 bytes. */
const CURSOR = /^[A-Za-z0-9._-]{1,1024}$/;

export type FixesRead =
  | {
      rows: unknown[];
      /** Signal's own count of rows; null when it sent none. */
      total: number | null;
      /** False when Signal's last pull-request listing was partial: "no fix PR" cannot be read from it. */
      pullsComplete: boolean;
      pages: number;
      /** More pages followed past MAX_PAGES; the rows read are kept. */
      truncated: boolean;
    }
  | { refused: 401 | 403 }
  | { limited: number | null }
  | { failed: string };

export type FetchFn = (url: string, init: RequestInit) => Promise<Response>;

/** Milliseconds from a Retry-After header (seconds or an HTTP date), or null when absent or unreadable. */
export function retryAfterMs(header: string | null, now: number): number | null {
  if (header === null || header.trim() === "") return null;
  const value = header.trim();
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  const at = Date.parse(value);
  return Number.isFinite(at) ? Math.max(0, at - now) : null;
}

/** The body as text, cut off past `max` bytes (null then). */
async function boundedText(response: Response, max: number): Promise<string | null> {
  const declared = Number(response.headers.get("content-length") ?? "NaN");
  if (Number.isFinite(declared) && declared > max) {
    await response.body?.cancel();
    return null;
  }
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

type Page = { items: unknown[]; next: string | null; total: number | null; pullsComplete: boolean };

function parsePage(text: string): Page | string {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return "Signal's answer is not JSON";
  }
  if (!isRecord(body) || !Array.isArray(body.items)) return "Signal's answer has no items list";
  const next = body.next_cursor ?? null;
  if (next !== null && next !== "" && !(typeof next === "string" && CURSOR.test(next))) return "Signal's next_cursor is not a cursor";
  if (typeof body.pulls_complete !== "boolean") return "Signal's answer has no pulls_complete";
  const total = typeof body.total === "number" && Number.isInteger(body.total) && body.total >= 0 ? body.total : null;
  return { items: body.items, next: next === "" ? null : (next as string | null), total, pullsComplete: body.pulls_complete };
}

function pageUrl(base: string, cursor: string | null): string {
  const url = new URL(`${base}${FIXES_PATH}`);
  url.searchParams.set("limit", String(PAGE_LIMIT));
  if (cursor !== null) url.searchParams.set("cursor", cursor);
  return url.toString();
}

/** A network failure in words that name no header: the error's own name or code, never its message's request details. */
function networkWhy(error: unknown): string {
  const e = error as { name?: string; code?: string };
  if (e?.name === "TimeoutError") return `no answer within ${PAGE_TIMEOUT_MS / 1000} s`;
  if (e?.name === "AbortError") return "stopped";
  return `cannot reach Signal (${e?.code ?? e?.name ?? "network error"})`;
}

/**
 * Read every page (at most MAX_PAGES). `stop` ends it early (the daemon stopping).
 * `pullsComplete` is false when any page said so: "cannot tell" is never "no fix PR".
 */
export async function readFixes(base: string, key: string, stop?: AbortSignal, fetchFn: FetchFn = fetch, now: () => number = Date.now): Promise<FixesRead> {
  const rows: unknown[] = [];
  let cursor: string | null = null;
  let total: number | null = null;
  let pullsComplete = true;
  for (let page = 1; page <= MAX_PAGES; page++) {
    const timeout = AbortSignal.timeout(PAGE_TIMEOUT_MS);
    let response: Response;
    let text: string | null;
    try {
      response = await fetchFn(pageUrl(base, cursor), {
        method: "GET",
        redirect: "manual",
        headers: { Authorization: `Bearer ${key}`, Accept: "application/json", "User-Agent": "flowryn" },
        signal: stop ? AbortSignal.any([timeout, stop]) : timeout,
      });
      if (response.status === 401 || response.status === 403) {
        await response.body?.cancel();
        return { refused: response.status };
      }
      if (response.status === 429) {
        await response.body?.cancel();
        return { limited: retryAfterMs(response.headers.get("retry-after"), now()) };
      }
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel();
        return { failed: `Signal answered with a redirect (${response.status}); Flowryn never follows one with the key` };
      }
      if (response.type === "opaqueredirect") return { failed: "Signal answered with a redirect; Flowryn never follows one with the key" };
      if (response.status !== 200) {
        await response.body?.cancel();
        return { failed: `Signal answered ${response.status}` };
      }
      text = await boundedText(response, MAX_PAGE_BYTES);
    } catch (error) {
      return { failed: networkWhy(error) };
    }
    if (text === null) return { failed: `a page of Signal's answer is over ${MAX_PAGE_BYTES / (1024 * 1024)} MiB` };
    const parsed = parsePage(text);
    if (typeof parsed === "string") return { failed: parsed };
    rows.push(...parsed.items);
    total = parsed.total ?? total;
    pullsComplete &&= parsed.pullsComplete;
    if (parsed.next === null) return { rows, total, pullsComplete, pages: page, truncated: false };
    cursor = parsed.next;
  }
  return { rows, total, pullsComplete, pages: MAX_PAGES, truncated: true };
}
