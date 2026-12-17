import type { RepoRef } from "./types.ts";

/**
 * A go.mod's pins to unreleased commits. `go get module@branch` records a pseudo-version
 * (`v0.0.0-20261215103000-abcdef123456`, or `vX.Y.Z-pre.0.<time>-<sha>`), never the branch name,
 * so a PR that builds on another open PR's branch is found by the commit its pin names
 * (docs/notes/2026-12-16-flowryn-groups-ready-54.md). The file is untrusted: only well-formed
 * module and version tokens are read.
 */

export interface GoPin {
  module: string;
  /** The 12-character commit prefix the pseudo-version names. */
  sha: string;
}

const PSEUDO = /(?:^v\d+\.\d+\.\d+-|[.-])(?:0\.)?\d{14}-([0-9a-f]{12})(?:\+incompatible)?$/;
const MODULE = /^[A-Za-z0-9.~_/-]{1,300}$/;

function pinOf(module: string | undefined, version: string | undefined): GoPin | null {
  if (!module || !version || !MODULE.test(module)) return null;
  const sha = PSEUDO.exec(version)?.[1];
  return sha ? { module, sha } : null;
}

/** One `require` or `replace` entry, without its keyword: `mod ver`, or `old [ver] => new ver`. */
function entryPin(entry: string, kind: "require" | "replace"): GoPin | null {
  const tokens = entry.split(/\s+/).filter((t) => t.length > 0);
  if (kind === "require") return pinOf(tokens[0], tokens[1]);
  const arrow = tokens.indexOf("=>");
  return arrow < 0 ? null : pinOf(tokens[arrow + 1], tokens[arrow + 2]);
}

/** Every pinned commit in a go.mod's require and replace lines and blocks. */
export function pinnedShas(text: string): GoPin[] {
  const pins: GoPin[] = [];
  let block: "require" | "replace" | null = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/\/\/.*$/, "").trim();
    if (line.length === 0) continue;
    if (block) {
      if (line === ")") block = null;
      else {
        const pin = entryPin(line, block);
        if (pin) pins.push(pin);
      }
      continue;
    }
    const opening = /^(require|replace)\s*\($/.exec(line);
    if (opening) {
      block = opening[1] as "require" | "replace";
      continue;
    }
    const single = /^(require|replace)\s+(.+)$/.exec(line);
    if (single) {
      const pin = entryPin(single[2]!, single[1] as "require" | "replace");
      if (pin) pins.push(pin);
    }
  }
  return pins;
}

/** The repository a module path lives in, on this forge's web host: `<host>/<owner>/<repo>[/sub]`; null for any other. */
export function moduleRepo(module: string, webUrl: string): RepoRef | null {
  const host = webUrl.replace(/^https?:\/\//, "").replace(/\/.*$/, "").toLowerCase();
  const [first, owner, repo] = module.split("/");
  if (!first || first.toLowerCase() !== host || !owner || !repo) return null;
  return { owner, repo: repo.replace(/\.git$/, "") };
}
