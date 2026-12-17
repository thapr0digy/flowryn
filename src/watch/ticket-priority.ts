import { tx, type Db } from "../db/db.ts";
import { appendEvent } from "../db/events.ts";
import { runCommand } from "../policy/command.ts";
import { sanitizeLine } from "../util/sanitize.ts";

/**
 * The Jira priority of each waiting review post's tickets (docs/notes/2026-12-16-flowryn-groups-ready-54.md), so
 * `flowryn reviews` can put the most critical post first. Read through jira-axi, the toolkit's own Jira path (acli's
 * login; no new credential), one search for every key that is due (again without the keys Jira rejects by name), at most once an hour a key.
 */

/** A priority is read again after this long. */
export const PRIORITY_FRESH_MS = 60 * 60_000;
/** A failed read is tried again after this long, not every pass. */
export const PRIORITY_RETRY_MS = 10 * 60_000;
/** The most keys one search names. */
const MAX_KEYS_PER_READ = 50;
const READ_TIMEOUT_MS = 30_000;
const JIRA_KEY = /^[A-Z][A-Z0-9]+-\d+$/;

export type PriorityAnswer = { ok: true; priorities: Map<string, string> } | { ok: false; error: string };
export type ReadPriorities = (keys: readonly string[]) => Promise<PriorityAnswer>;

/** jira-axi's answer to `workitem search ... --fields priority`: a `workitems[N]{key,priority}:` table, one row a ticket. */
export function parsePriorities(toon: string): Map<string, string> {
  const out = new Map<string, string>();
  let inTable = false;
  for (const line of toon.split("\n")) {
    if (/^workitems\[\d+\]\{key,priority\}:/.test(line)) {
      inTable = true;
      continue;
    }
    if (!inTable) continue;
    const row = /^\s+([A-Z][A-Z0-9]+-\d+),(.*)$/.exec(line);
    if (!row) {
      inTable = /^\s/.test(line);
      continue;
    }
    const priority = sanitizeLine(row[2]!.trim().replace(/^"(.*)"$/, "$1"), 40);
    if (priority && priority !== "null") out.set(row[1]!, priority);
  }
  return out;
}

/** The reader the daemon uses: jira-axi at `bin` (`[tools] jira_axi`, else PATH). */
export function jiraAxiPriorities(bin: string | null): ReadPriorities {
  return async (keys) => {
    if (!bin) return { ok: false, error: "jira-axi is not installed" };
    const jql = `key in (${keys.join(",")})`;
    const result = await runCommand([bin, "workitem", "search", jql, "--fields", "priority", "--limit", String(keys.length)], { timeoutMs: READ_TIMEOUT_MS });
    if (result.code !== 0) {
      const why = (result.stderr || result.stdout).split("\n").find((l) => l.trim().length > 0) ?? `exit ${result.code}`;
      return { ok: false, error: sanitizeLine(why, 120) };
    }
    return { ok: true, priorities: parsePriorities(result.stdout) };
  };
}

interface PriorityRow {
  key: string;
  priority: string | null;
  error: string | null;
  read_at: number;
}

/** Read the priorities that are due for `keys`: missing, older than an hour, or a failure older than ten minutes. */
export async function refreshPriorities(deps: { db: Db; keys: readonly string[]; read: ReadPriorities; now: () => number; log: (line: string) => void }): Promise<void> {
  const { db } = deps;
  const now = deps.now();
  const rows = new Map((db.query("SELECT key, priority, error, read_at FROM ticket_priority").all() as PriorityRow[]).map((r) => [r.key, r]));
  const due = [...new Set(deps.keys)]
    .filter((key) => JIRA_KEY.test(key))
    .filter((key) => {
      const row = rows.get(key);
      if (!row) return true;
      return now - row.read_at >= (row.error ? PRIORITY_RETRY_MS : PRIORITY_FRESH_MS);
    })
    .toSorted()
    .slice(0, MAX_KEYS_PER_READ);
  if (due.length === 0) return;
  const answers = await readDue(deps.read, due);
  const failed = new Map<string, string>();
  for (const [keys, answer] of answers) if (!answer.ok) for (const key of keys) failed.set(key, answer.error);
  for (const error of new Set(failed.values())) deps.log(`delivery watcher: Jira priorities: ${error}`);
  tx(db, () => {
    const upsert = db.query(
      `INSERT INTO ticket_priority (key, priority, error, read_at) VALUES (?1, ?2, ?3, ?4)
       ON CONFLICT(key) DO UPDATE SET priority = excluded.priority, error = excluded.error, read_at = excluded.read_at`,
    );
    for (const [keys, answer] of answers) {
      for (const key of keys) {
        // A failed read keeps the priority read before: an hour-old priority still ranks better than none.
        if (answer.ok) upsert.run(key, answer.priorities.get(key) ?? null, answer.priorities.has(key) ? null : "not found in Jira", deps.now());
        else upsert.run(key, rows.get(key)?.priority ?? null, `Jira not read: ${answer.error}`, deps.now());
      }
    }
    const errors = Object.fromEntries(failed);
    appendEvent(db, { source: "daemon", kind: "review.priorities_read", payload: { keys: due, ok: failed.size === 0, ...(failed.size > 0 ? { errors } : {}) }, ts: deps.now() });
  });
}

/**
 * One search for every due key. When Jira rejects keys by name (a typo, `[SHA-256]`, another site's key), those keys
 * take the error and the rest are searched again; any other failure (Jira down, acli logged out) is one read's error for all.
 */
async function readDue(read: ReadPriorities, keys: readonly string[]): Promise<[readonly string[], PriorityAnswer][]> {
  const answers: [readonly string[], PriorityAnswer][] = [];
  let rest = keys;
  while (rest.length > 0) {
    const answer = await read(rest);
    const rejected = answer.ok ? [] : rest.filter((key) => namesKey(answer.error, key));
    if (rejected.length === 0 || rejected.length === rest.length) {
      answers.push([rest, answer]);
      break;
    }
    answers.push([rejected, answer]);
    rest = rest.filter((key) => !rejected.includes(key));
  }
  return answers;
}

function namesKey(error: string, key: string): boolean {
  return new RegExp(`(^|[^A-Za-z0-9-])${key}(?![0-9])`).test(error);
}
