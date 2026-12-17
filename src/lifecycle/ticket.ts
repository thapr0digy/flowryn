import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Db } from "../db/db.ts";
import { dispatchedTask } from "./launcher.ts";

/**
 * A task's Jira ticket (docs/notes/2026-12-03-a-worker-s-rm.md): Jira's GitHub
 * integration links a pull request whose title holds the issue key, so a
 * ticketed task's PR title starts with `[KEY] `. Plain code finds the key; the
 * worker is told the exact title (src/harness/contract-text.ts) and delivery
 * refuses a PR without it (src/lifecycle/delivery.ts).
 */
export interface Ticket {
  /** The ticket the PR title starts with: the first key found. */
  key: string;
  /** The other keys the task names, for the PR body. */
  also: string[];
  /** The ticket's Jira page, when the Jira site is known; else null (name the key only). */
  url: string | null;
}

/** Key-shaped project prefixes that are standards or versions, never Jira tickets ("UTF-8", "SHA-256", "CVE-2024-1"). */
export const NOT_TICKETS: readonly string[] = ["AES", "COVID", "CVE", "CWE", "ECMA", "GHSA", "GPT", "HTTP", "IPV", "ISO", "MD", "PEP", "PR", "RFC", "RSA", "SHA", "SSL", "TLS", "UTF", "WCAG"];

/** A Jira key, standing alone: no letter, digit, underscore or hyphen either side. */
const KEY = /(?<![A-Za-z0-9_-])([A-Z][A-Z0-9]+)-(\d+)(?![A-Za-z0-9_-])/g;
/** A brief line labelled as the task's ticket ("Ticket: SEC-1", "- **Jira:** SEC-1"): every key on it counts. */
const TICKET_LINE = /^\s*(?:[-*+]|\d+[.)])?\s*(?:\*\*|__)?(?:tickets?|jira)\s*(?:\*\*|__)?\s*:/i;
const FENCE = /^\s*(```|~~~)/;
const INLINE_CODE = /`[^`\n]*`/g;
/** The acli file is a few hundred bytes; anything far larger is not it. */
const MAX_ACLI_CONFIG_BYTES = 64 * 1024;
const HOSTNAME = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/;

/** The text with code (fenced blocks and inline spans) blanked: a key quoted as code is an example, not a reference. */
function proseLines(text: string): string[] {
  let fenced = false;
  return text.split("\n").map((line) => {
    if (FENCE.test(line)) {
      fenced = !fenced;
      return "";
    }
    return fenced ? "" : line.replace(INLINE_CODE, " ");
  });
}

/** The keys in a line, in order, with where each starts; known non-ticket prefixes dropped. */
function keysIn(line: string): { key: string; at: number }[] {
  return [...line.matchAll(KEY)].filter((m) => !NOT_TICKETS.includes(m[1]!)).map((m) => ({ key: m[0], at: m.index }));
}

function bracketed(line: string, key: string, at: number): boolean {
  return line[at - 1] === "[" && line[at + key.length] === "]";
}

/** A title key counts written bracketed or as the title's first word ("SEC-227: Fix"); a bare key later in the title does not ("Add X86-64 builds"). */
export function titleKeys(title: string): string[] {
  return proseLines(title).flatMap((line, i) =>
    keysIn(line)
      .filter(({ key, at }) => bracketed(line, key, at) || (i === 0 && line.slice(0, at).trim() === "" && title.trimStart().startsWith(key)))
      .map(({ key }) => key),
  );
}

/** A brief key counts on a ticket line, written bracketed, or in a Jira browse link; a bare key in prose does not. */
function briefKeys(brief: string): string[] {
  return proseLines(brief).flatMap((line) => {
    const labelled = TICKET_LINE.test(line);
    return keysIn(line)
      .filter(({ key, at }) => labelled || bracketed(line, key, at) || line.slice(0, at).endsWith("/browse/"))
      .map(({ key }) => key);
  });
}

/** The ticket keys a task names: its title's ticket references, then the brief's; the first is the ticket. */
export function ticketKeys(title: string, brief: string): Omit<Ticket, "url"> | null {
  const keys = [...new Set([...titleKeys(title), ...briefKeys(brief)])];
  if (keys.length === 0) return null;
  return { key: keys[0]!, also: keys.slice(1) };
}

/**
 * The Jira site from acli's own login (jira-axi's dependency): the current
 * profile's site, else the only profile's. Null when the file is missing,
 * unreadable, not YAML, names no such profile, or its site is not a bare
 * lowercase hostname (it enters a worker's prompt). Never throws: a bad file
 * leaves the worker naming the key alone.
 */
export function jiraSite(home: string): string | null {
  const file = join(home, ".config", "acli", "jira_config.yaml");
  let doc: unknown;
  try {
    if (statSync(file).size > MAX_ACLI_CONFIG_BYTES) return null;
    doc = Bun.YAML.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
  if (typeof doc !== "object" || doc === null) return null;
  const { current_profile: current, profiles } = doc as { current_profile?: unknown; profiles?: unknown };
  if (!Array.isArray(profiles)) return null;
  const listed = profiles.filter((p): p is Record<string, unknown> => typeof p === "object" && p !== null);
  const profile = listed.find((p) => typeof current === "string" && current === `${String(p.cloud_id)}:${String(p.account_id)}`) ?? (listed.length === 1 ? listed[0] : undefined);
  const site = profile?.site;
  return typeof site === "string" && site.length <= 253 && HOSTNAME.test(site) ? site : null;
}

/** The run's ticket keys, from the task as dispatched; null for a task that names none. */
export function runTicketKeys(db: Db, runId: string): Omit<Ticket, "url"> | null {
  const task = dispatchedTask(db, runId);
  return task ? ticketKeys(task.title, task.body) : null;
}

/** The run's ticket with its Jira page when the site is known; null for a task that names none. */
export function runTicket(db: Db, runId: string, home: string = homedir()): Ticket | null {
  const keys = runTicketKeys(db, runId);
  if (!keys) return null;
  const site = jiraSite(home);
  return { ...keys, url: site ? ticketUrl(site, keys.key) : null };
}

/** A ticket's Jira page on a site `jiraSite` returned. */
export function ticketUrl(site: string, key: string): string {
  return `https://${site}/browse/${key}`;
}

/** The key standing alone in a title (keys are letters, digits and one hyphen: no regex escaping needed). */
function keyPattern(key: string): RegExp {
  return new RegExp(`(?<![A-Za-z0-9_-])${key}(?![A-Za-z0-9_-])`, "g");
}

/** What is wrong with a PR title for this ticket: it must start with `[KEY] ` and name the key once. Null when right. */
export function ticketTitleProblem(prTitle: string, key: string): string | null {
  if (!prTitle.startsWith(`[${key}] `)) return `does not start with "[${key}] "`;
  if ((prTitle.match(keyPattern(key)) ?? []).length > 1) return `names ${key} more than once`;
  return null;
}

/** The title with the key put right: every mention of it dropped, then `[KEY] ` in front. */
export function ticketTitle(prTitle: string, key: string): string {
  const rest = prTitle
    .replace(new RegExp(`\\[${key}\\]|${keyPattern(key).source}`, "g"), "")
    .replace(/^[\s:–—-]+/, "")
    .replace(/\s{2,}/g, " ")
    .trim();
  return `[${key}] ${rest}`;
}
