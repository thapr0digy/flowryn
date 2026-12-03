/**
 * API list prices, in dollars per million tokens, for `flowryn cost`
 * (docs/notes/2026-12-02-flowryn-cost-53.md). The one table every cost figure
 * is priced from. Source: the claude-api skill's model table (cached
 * 2026-11-03), the same one the November usage analysis used. A cache write
 * costs 1.25 times input for the 5-minute TTL and 2 times for the 1-hour TTL.
 * A cache read is 0.1 times input unless the table names its own (Fable 5.2,
 * Haiku 5.5 as the analysis assumed). Fast mode and partner platforms are not
 * priced: a figure is what the standard first-party API would charge.
 */

export const TOKEN_KINDS = ["input", "output", "cache_write_5m", "cache_write_1h", "cache_read"] as const;
export type TokenKind = (typeof TOKEN_KINDS)[number];
export type Tokens = Record<TokenKind, number>;

interface ListPrice {
  input: number;
  output: number;
  cacheRead?: number;
}

const LIST: Record<string, ListPrice> = {
  "claude-fable-5-2": { input: 8, output: 40, cacheRead: 0.2 },
  "claude-fable-5-1": { input: 10, output: 50 },
  "claude-fable-5": { input: 10, output: 50 },
  "claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.2 },
  "claude-opus-5": { input: 5, output: 25 },
  "claude-opus-4-8": { input: 5, output: 25 },
  "claude-opus-4-7": { input: 5, output: 25 },
  "claude-opus-4-6": { input: 5, output: 25 },
  "claude-sonnet-5-5": { input: 2, output: 10, cacheRead: 0.1 },
  "claude-sonnet-5": { input: 2, output: 10 },
  "claude-sonnet-4-6": { input: 3, output: 15 },
  "claude-haiku-5-5": { input: 0.1, output: 0.5, cacheRead: 0.01 },
  "claude-haiku-4-5": { input: 1, output: 5 },
};

export const CACHE_WRITE_5M_FACTOR = 1.25;
export const CACHE_WRITE_1H_FACTOR = 2;
const CACHE_READ_FACTOR = 0.1;

export type PriceTable = Record<TokenKind, number>;

/** A model's $ per million tokens of each kind, or null for a model the table does not know (its responses are counted, not priced). */
export function priceOf(model: string): PriceTable | null {
  const list = LIST[model];
  if (!list) return null;
  return {
    input: list.input,
    output: list.output,
    cache_write_5m: list.input * CACHE_WRITE_5M_FACTOR,
    cache_write_1h: list.input * CACHE_WRITE_1H_FACTOR,
    cache_read: list.cacheRead ?? list.input * CACHE_READ_FACTOR,
  };
}

/** Dollars per token kind for these tokens on this price table. */
export function usdByKind(price: PriceTable, tokens: Tokens): Tokens {
  const out = {} as Tokens;
  for (const kind of TOKEN_KINDS) out[kind] = (tokens[kind] * price[kind]) / 1e6;
  return out;
}

export function sumTokens(tokens: Tokens): number {
  return TOKEN_KINDS.reduce((sum, kind) => sum + tokens[kind], 0);
}

export function zeroTokens(): Tokens {
  return { input: 0, output: 0, cache_write_5m: 0, cache_write_1h: 0, cache_read: 0 };
}
