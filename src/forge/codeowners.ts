/**
 * A repository's CODEOWNERS file, read the way GitHub reads it (docs/notes/2026-12-16-flowryn-groups-ready-54.md):
 * one rule a line, a gitignore-like pattern then its owners; the last rule that matches a path owns it, and a rule
 * with no owners leaves the path unowned. GitHub supports neither `!` negation nor `[ ]` ranges, and neither does
 * this. The file is untrusted text: only owner tokens shaped like a GitHub login or `org/team` are kept.
 */

export interface CodeownersRule {
  /** Matches a path or one of its directories, with no leading slash. */
  pattern: RegExp;
  /**
   * Which of a path's candidates the pattern is tested against: a trailing slash names directories only, a trailing
   * `/*` the path itself only (GitHub's `docs/*` owns `docs/a.md`, not `docs/sub/a.md`), anything else both.
   */
  scope: "dirs" | "path" | "both";
  /** Logins and `org/team` names, without the `@`. */
  owners: string[];
}

/** An owner as CODEOWNERS writes it: `@login` or `@org/team`. Emails cannot be tagged and are dropped. */
const OWNER = /^@([A-Za-z0-9](?:[A-Za-z0-9-]{0,38})(?:\/[A-Za-z0-9._-]{1,100})?)$/;
/** GitHub reads at most 3 MB of CODEOWNERS; a rule list this long is not a real one. */
const MAX_RULES = 5_000;

function escapeRegex(text: string): string {
  return text.replace(/[.+^${}()|[\]\\]/g, "\\$&");
}

/** A glob body as a regex source: `**` crosses directories, `*` and `?` do not. */
function globSource(glob: string): string {
  let out = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === "*" && glob[i + 1] === "*") {
      const slashAfter = glob[i + 2] === "/";
      out += slashAfter ? "(?:.*/)?" : ".*";
      i += slashAfter ? 2 : 1;
    } else if (c === "*") out += "[^/]*";
    else if (c === "?") out += "[^/]";
    else out += escapeRegex(c);
  }
  return out;
}

function ruleOf(rawPattern: string, owners: string[]): CodeownersRule | null {
  const dirOnly = rawPattern.endsWith("/");
  const trimmed = rawPattern.replace(/\/+$/, "");
  const anchored = trimmed.startsWith("/") || trimmed.slice(0, -1).includes("/");
  const body = trimmed.replace(/^\/+/, "");
  if (body.length === 0) return rawPattern.startsWith("/") ? { pattern: /^.*$/, scope: "both", owners } : null;
  const source = globSource(body);
  const scope = dirOnly ? "dirs" : /(?:^|\/)\*$/.test(body) ? "path" : "both";
  return { pattern: new RegExp(anchored ? `^${source}$` : `^(?:.*/)?${source}$`), scope, owners };
}

/** The file's rules, in file order; malformed owner tokens are skipped, never trusted. */
export function parseCodeowners(text: string): CodeownersRule[] {
  const rules: CodeownersRule[] = [];
  for (const line of text.split(/\r?\n/)) {
    const content = line.replace(/(^|\s)#.*$/, "").trim();
    if (content.length === 0) continue;
    const [pattern, ...tokens] = content.split(/\s+/);
    const owners = tokens.map((t) => OWNER.exec(t)?.[1]).filter((o): o is string => o !== undefined);
    const rule = ruleOf(pattern!.replace(/^\\#/, "#"), owners);
    if (rule) rules.push(rule);
    if (rules.length >= MAX_RULES) break;
  }
  return rules;
}

/** The path, then each directory above it, innermost first: a pattern that names a directory owns what is in it. */
function candidates(path: string): { text: string; dir: boolean }[] {
  const parts = path.replace(/^\/+/, "").split("/").filter((p) => p.length > 0);
  const out = [{ text: parts.join("/"), dir: false }];
  for (let n = parts.length - 1; n >= 1; n--) out.push({ text: parts.slice(0, n).join("/"), dir: true });
  return out;
}

/** The rule that owns a path: the last that matches, as GitHub decides. */
export function ruleFor(rules: readonly CodeownersRule[], path: string): CodeownersRule | null {
  const paths = candidates(path);
  for (let i = rules.length - 1; i >= 0; i--) {
    const rule = rules[i]!;
    if (paths.some((p) => (rule.scope === "both" || (rule.scope === "dirs") === p.dir) && rule.pattern.test(p.text))) return rule;
  }
  return null;
}

/**
 * Who owns a PR's changed files, most files first (then the order the file names them), the PR's author left out:
 * an author never reviews their own PR.
 */
export function ownersOf(rules: readonly CodeownersRule[], files: readonly string[], author: string | null): { login: string; files: number }[] {
  const counts = new Map<string, number>();
  const self = author?.toLowerCase() ?? null;
  for (const file of files) {
    for (const owner of ruleFor(rules, file)?.owners ?? []) {
      if (owner.toLowerCase() === self) continue;
      counts.set(owner, (counts.get(owner) ?? 0) + 1);
    }
  }
  return [...counts].map(([login, n]) => ({ login, files: n })).toSorted((a, b) => b.files - a.files);
}

/** GitHub looks for CODEOWNERS in these places, in this order, and uses the first it finds. */
export const CODEOWNERS_PATHS = [".github/CODEOWNERS", "CODEOWNERS", "docs/CODEOWNERS"] as const;
