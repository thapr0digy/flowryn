import { FlowrynError } from "../api/errors.ts";
import { PROJECT_ID } from "../lifecycle/projects.ts";
import { table, type FlowrynConfig } from "./config.ts";

/**
 * [signal_fixes]: Signal's fixable vulnerabilities, read by the daemon
 * (docs/notes/2026-12-29-signal-s-fixable-yy.md). Its `url` turns it on.
 *
 * - `url`: Signal's base address, https (or http to this Mac's loopback, for
 *   tests); no credentials, query or fragment. The key is never here: it
 *   lives in `<state_dir>/secrets/signal-key` (`flowryn signal key set`).
 * - `daily_cap`: ships filed in any 24 hours, 0 to 20 (default 3); 0 keeps
 *   reading for the preview and files nothing.
 * - `min_severity`: the lowest severity filed (critical, high, medium, low;
 *   default high).
 * - `skip_projects`: project ids never given an automatic fix.
 * - `interval_ms`: the read's period (default an hour, Signal's dependency
 *   round); it exists so tests can shrink it.
 */

export const SEVERITIES = ["critical", "high", "medium", "low"] as const;
export type Severity = (typeof SEVERITIES)[number];

export interface SignalFixesConfig {
  url: string;
  daily_cap: number;
  min_severity: Severity;
  skip_projects: string[];
  interval_ms: number;
}

export const DEFAULT_SIGNAL_FIXES: Omit<SignalFixesConfig, "url"> = {
  daily_cap: 3,
  min_severity: "high",
  skip_projects: [],
  interval_ms: 3_600_000,
};

const KNOWN_KEYS = new Set(["url", ...Object.keys(DEFAULT_SIGNAL_FIXES)]);
const MAX_DAILY_CAP = 20;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "[::1]", "localhost"]);

function invalid(message: string): FlowrynError {
  return new FlowrynError("config_invalid", `[signal_fixes] ${message}`);
}

/** Signal's base address, without a trailing slash: https anywhere, http only to the loopback. */
function baseUrl(value: unknown): string {
  if (typeof value !== "string") throw invalid("url must be Signal's address, such as https://signal.example.com");
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw invalid("url must be Signal's address, such as https://signal.example.com");
  }
  const loopbackHttp = url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname);
  if (url.protocol !== "https:" && !loopbackHttp) throw invalid("url must be https (http only to 127.0.0.1, [::1] or localhost)");
  if (url.username || url.password) throw invalid("url must not carry credentials; the key goes in flowryn signal key set");
  if (url.search || url.hash) throw invalid("url must have no query or fragment");
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

function wholeNumber(value: unknown, key: string, min: number, max: number, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) throw invalid(`${key} must be a whole number from ${min} to ${max}`);
  return value;
}

/** The section resolved, or null when it has no url (the feature is off). Throws config_invalid on any bad value. */
export function signalFixesConfig(config: FlowrynConfig): SignalFixesConfig | null {
  const raw = table(config.extra.signal_fixes, "[signal_fixes]");
  for (const key of Object.keys(raw)) {
    if (!KNOWN_KEYS.has(key)) throw invalid(`${key} is not a known setting`);
  }
  const severity = raw.min_severity ?? DEFAULT_SIGNAL_FIXES.min_severity;
  if (!(SEVERITIES as readonly unknown[]).includes(severity)) throw invalid(`min_severity must be one of ${SEVERITIES.join(", ")}`);
  const skip = raw.skip_projects ?? DEFAULT_SIGNAL_FIXES.skip_projects;
  if (!Array.isArray(skip) || !skip.every((id) => typeof id === "string" && PROJECT_ID.test(id))) throw invalid("skip_projects must be a list of project ids");
  const resolved = {
    daily_cap: wholeNumber(raw.daily_cap, "daily_cap", 0, MAX_DAILY_CAP, DEFAULT_SIGNAL_FIXES.daily_cap),
    min_severity: severity as Severity,
    skip_projects: [...(skip as string[])],
    interval_ms: wholeNumber(raw.interval_ms, "interval_ms", 1, Number.MAX_SAFE_INTEGER, DEFAULT_SIGNAL_FIXES.interval_ms),
  };
  if (raw.url === undefined) return null;
  return { url: baseUrl(raw.url), ...resolved };
}

/** What `flowryn config` shows: the resolved section, or that it is off. */
export function signalFixesView(config: FlowrynConfig): Record<string, unknown> {
  const resolved = signalFixesConfig(config);
  return resolved ? { ...resolved } : { enabled: false };
}
