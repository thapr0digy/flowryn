/**
 * A fake Signal for tests: `GET /api/v1/decide/fixes` (docs/notes/2026-12-29-signal-s-fixable-yy.md)
 * answered from memory on 127.0.0.1, in Signal's keyset page shape (`items`, `next_cursor`, `total`,
 * `pulls_complete`). It counts every request and keeps each one's Authorization header, so a test
 * can say a pass sent nothing, or that a redirect's target never saw the key. Knobs answer a status
 * (401, 403, 429 with Retry-After, 500), a redirect, or a body over Flowryn's page bound. Nothing
 * here reaches the network.
 */

export const FIXES_ROUTE = "/api/v1/decide/fixes";

const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";

/** A Signal service-account key in its real shape; another `seed` is another key (a replaced one). */
export function testSignalKey(seed = 0): string {
  const letters = BASE32.repeat(3).slice(seed % 32);
  return `sigsvc_${letters.slice(0, 52)}`;
}

export interface SignalRequest {
  path: string;
  limit: string | null;
  cursor: string | null;
  authorization: string | null;
}

/** A row in Signal's shape, every field valid; `over` replaces fields (a bad one tests the shape check). */
export function fixRow(n: number, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    finding: `finding:${1000 + n}`,
    group: (0xabc0000000000000n + BigInt(n)).toString(16),
    repo: "acme/web",
    ecosystem: "npm",
    package: `pkg-${n}`,
    versions: ["1.2.3"],
    min_safe: "1.2.4",
    distance: "patch",
    manifest_paths: ["package-lock.json"],
    advisories: ["GHSA-2345-6789-cfgh"],
    severity: "high",
    due: null,
    first_seen: "2026-12-01T10:00:00Z",
    fix_pr: null,
    security_updates: "off",
    ...over,
  };
}

export type SignalAnswer = { status: number; headers?: Record<string, string>; body?: string } | null;

export class FakeSignal {
  rows: Record<string, unknown>[] = [];
  pageSize = 200;
  pullsComplete = true;
  /** Answer every request this way instead (null: the rows). */
  answer: SignalAnswer = null;
  readonly requests: SignalRequest[] = [];
  private server: ReturnType<typeof Bun.serve> | null = null;

  static start(): FakeSignal {
    const fake = new FakeSignal();
    fake.server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (req) => fake.handle(req) });
    return fake;
  }

  get url(): string {
    return `http://127.0.0.1:${this.server!.port}`;
  }

  /** Requests that reached the fixes route. */
  get reads(): SignalRequest[] {
    return this.requests.filter((r) => r.path === FIXES_ROUTE);
  }

  stop(): void {
    this.server?.stop(true);
    this.server = null;
  }

  private handle(req: Request): Response {
    const url = new URL(req.url);
    this.requests.push({ path: url.pathname, limit: url.searchParams.get("limit"), cursor: url.searchParams.get("cursor"), authorization: req.headers.get("authorization") });
    if (this.answer) return new Response(this.answer.body ?? "", { status: this.answer.status, headers: this.answer.headers });
    if (url.pathname !== FIXES_ROUTE) return new Response("not found", { status: 404 });
    const start = Number(url.searchParams.get("cursor")?.slice(2) ?? "0");
    const items = this.rows.slice(start, start + this.pageSize);
    const next = start + this.pageSize < this.rows.length ? `1.${start + this.pageSize}` : undefined;
    return Response.json({ items, ...(next ? { next_cursor: next } : {}), total: this.rows.length, pulls_complete: this.pullsComplete });
  }
}
