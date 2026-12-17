import { readdirSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { FlowrynConfig } from "../config/config.ts";
import { stateFiles } from "../config/paths.ts";

/**
 * The files a leader's hook reads for the scope-paths rule (src/policy/toolkit.ts;
 * docs/notes/2026-10-24-leader-scoping-and-vj.md). Kept apart from the daemon's
 * side (src/leader/scope-guard.ts) so a hook process loads nothing more.
 */

export function scopeDenyFile(stateDir: string, scope: string): string {
  return join(stateDir, "leader", "scope-deny", `${scope}.json`);
}

/** Flowryn's stores that hold every scope's tasks: a leader of a multi-scope home reads them only through the verbs. */
export function sharedStores(config: Pick<FlowrynConfig, "tasks" | "state_dir">): string[] {
  const db = stateFiles(config.state_dir).db;
  return [config.tasks.backlog, config.tasks.todos, db, `${db}-wal`, `${db}-shm`, join(config.state_dir, "backups")];
}

/**
 * The disk reads behind the scope-paths rule's real-path check (toolkit.ts reaches) and a refusal's
 * hint (scopeSearchHint), handed to the otherwise pure rule by the hook: a folder's entry names, and a
 * path with its links followed.
 * Each returns null when it cannot read.
 */
export interface FolderReader {
  names(dir: string): string[] | null;
  realPath(path: string): string | null;
}

export const folderReader: FolderReader = {
  names(dir) {
    try {
      return readdirSync(dir);
    } catch {
      return null;
    }
  },
  realPath(path) {
    try {
      // The native call resolves a `..` after a link from the link's target, as the kernel does; the JS one resolves it by name first.
      return realpathSync.native(path);
    } catch {
      return null;
    }
  },
};

/** A scope's lists as its leader's hook reads them: folders denied, and other scopes' code it may only read. */
export interface ScopeLists {
  paths: string[];
  readable: string[];
}

function absolutePaths(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((p): p is string => typeof p === "string" && p.startsWith("/")) : [];
}

/** A leader hook's read of its scope's lists; both empty when there is none or it cannot be read (no `readable`: none). */
export function readScopeDeny(stateDir: string, scope: string): ScopeLists {
  try {
    const parsed = JSON.parse(readFileSync(scopeDenyFile(stateDir, scope), "utf8")) as { paths?: unknown; readable?: unknown };
    return { paths: absolutePaths(parsed.paths), readable: absolutePaths(parsed.readable) };
  } catch {
    return { paths: [], readable: [] };
  }
}
