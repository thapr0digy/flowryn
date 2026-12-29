/**
 * A shell line read just far enough for the toolkit rules (src/policy/toolkit.ts):
 * the simple commands it runs, each with its words (quotes removed), its
 * redirections and the text it reads on stdin. It is not a shell: it never
 * expands a variable or a glob, and it never throws. Command substitutions,
 * process substitutions, `bash -c` strings and `eval` are read as commands
 * of their own; wrappers (env, sudo, timeout, xargs, ...) are peeled off so
 * the command they run is what the rules see.
 *
 * Misses by design (the confused-agent threat model, docs/cutover-notes.md
 * C1): variable indirection, functions and aliases, scripts written then run,
 * subprocesses of python or node, make and npm-run targets, obfuscation.
 */

export interface Redirect {
  op: string;
  target: string;
}

/** One simple command as written: words with quotes removed. */
export interface RawCommand {
  words: string[];
  redirects: Redirect[];
  /** Heredoc and here-string text, and the words of the command piped into this one. */
  stdin: string;
  /** Piped from a command whose output the line does not show: anything but echo/printf, or a heredoc/here-string. */
  pipedOpaque: boolean;
  /** Its output is piped into the next command (`|` or `|&`). */
  pipedOut: boolean;
  /** Words and redirect targets the shell would expand as a glob: an unquoted `*`, `?`, `[` or `{a,b}`. */
  globs: string[];
  /** Words and redirect targets the shell would change by expansion: a `$` or backtick outside single quotes. */
  expanding: string[];
  /** The text inside each `$(…)`, backtick or process substitution in its own words (also read as commands of their own). */
  substitutions: string[];
}

/** A command after its assignments and wrappers are peeled off. */
export interface Command {
  argv: string[];
  /** argv[0]'s basename, lowercased: `/opt/homebrew/bin/gh` is `gh`. */
  name: string;
  /** `VAR=value` assignments before it (and from `env`). */
  assignments: Record<string, string>;
  /** Names an `env -u NAME` before it removes; `*` when `env -i` (or `env -`) clears the whole environment. */
  unsets: string[];
  redirects: Redirect[];
  stdin: string;
  pipedOpaque: boolean;
  /** Run by xargs: the line's pipe holds its arguments, not its stdin. */
  viaXargs?: boolean;
  /** This and the fields below: as in RawCommand. */
  pipedOut: boolean;
  globs: string[];
  expanding: string[];
  substitutions: string[];
}

const MAX_DEPTH = 4;
/** Words that start a command list rather than name a command. */
/** Commands whose piped output is the literal text of their arguments. */
const LITERAL_SOURCES = new Set(["echo", "printf"]);
const KEYWORDS = new Set(["{", "}", "!", "if", "then", "else", "elif", "fi", "do", "done", "while", "until", "case", "esac", "in", "for", "select", "function"]);

type Token = { kind: "word"; text: string; glob: boolean; expand: boolean; substitutions: string[] } | { kind: "op"; text: string } | { kind: "redir"; text: string } | { kind: "heredoc"; text: string; expand: boolean };

interface Scan {
  tokens: Token[];
  /** Commands found inside substitutions, read at the same depth plus one. */
  nested: string[];
  /** Every quote, backtick, `$(…)`, `<(…)` and `${…}` it opened is closed. */
  closed: boolean;
}

/** The commands of a shell line, wrappers peeled, substitutions and `-c` strings included. */
export function shellCommands(line: string): Command[] {
  return commandsAt(line, 0, []).filter((c) => c.argv.length > 0);
}

/**
 * Where a `cd` or `pushd` moves the shell, as the word it names (`~` for a bare one, which goes home),
 * or null when the command is neither. The rules that follow a line's cwd all walk it through this.
 */
export function cdDestination(c: Command): string | null {
  if (c.name !== "cd" && c.name !== "pushd") return null;
  return c.argv.slice(1).find((a) => !a.startsWith("-")) ?? "~";
}

/** The names a shell line assigns with no command after them (`NAME=x; …`), substitutions and `-c` strings included. */
export function bareAssignments(line: string): string[] {
  return commandsAt(line, 0, []).flatMap((c) => (c.argv.length === 0 ? Object.keys(c.assignments) : []));
}

function commandsAt(line: string, depth: number, unsets: string[]): Command[] {
  if (depth > MAX_DEPTH) return [];
  const { raw, nested } = rawCommands(line);
  const out: Command[] = [];
  for (const command of raw) out.push(...peelWords(command.words, {}, command, depth, unsets));
  for (const inner of nested) out.push(...commandsAt(inner, depth + 1, unsets));
  return out;
}

/**
 * Does the line scan closed: every quote, backtick, `$(…)`, `<(…)`, `${…}` and subshell `(` it opens
 * is closed? A line that does not is one bash would refuse or wait on, so a rule may skip it.
 */
export function lineCloses(line: string): boolean {
  return rawCommands(line).closed;
}

/**
 * Split a line into raw commands; text inside substitutions is returned to read separately, and
 * `operators` lists every control operator the line holds (`&&`, `|`, `;`, `&`, `(`, a newline, ...).
 * `closed`: as lineCloses.
 */
export function rawCommands(line: string): { raw: RawCommand[]; nested: string[]; operators: string[]; closed: boolean } {
  const { tokens, nested, closed } = scan(line.replace(/\\\r?\n/g, ""));
  const raw: RawCommand[] = [];
  const operators: string[] = [];
  let current: RawCommand = { words: [], redirects: [], stdin: "", pipedOpaque: false, pipedOut: false, globs: [], expanding: [], substitutions: [] };
  let hereText = false;
  let pipedText = "";
  let pipedOpaque = false;
  const finish = (op: string | null) => {
    const piped = op === "|" || op === "|&";
    if (current.words.length > 0 || current.redirects.length > 0) {
      current.pipedOut = piped;
      raw.push(current);
      pipedText = piped ? current.words.join(" ") + (current.stdin ? `\n${current.stdin}` : "") : "";
      pipedOpaque = piped && !hereText && !LITERAL_SOURCES.has(peelWords(current.words, {}, current, MAX_DEPTH, [])[0]?.name ?? "");
    } else if (!piped) {
      pipedText = "";
      pipedOpaque = false;
    }
    current = { words: [], redirects: [], stdin: pipedText, pipedOpaque, pipedOut: false, globs: [], expanding: [], substitutions: [] };
    hereText = false;
  };
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token.kind === "op") {
      operators.push(token.text);
      finish(token.text);
      continue;
    }
    if (token.kind === "heredoc") {
      current.stdin += (current.stdin ? "\n" : "") + token.text;
      if (token.expand) current.expanding.push(token.text);
      continue;
    }
    if (token.kind === "redir") {
      if (token.text === "dup") continue;
      const next = tokens[i + 1];
      const target = next && next.kind === "word" ? next.text : "";
      if (next && next.kind === "word") {
        if (next.glob) current.globs.push(next.text);
        // Here-string text is stdin: its expansion cannot change the command.
        if (next.expand && !token.text.startsWith("<<")) current.expanding.push(next.text);
        i++;
      }
      if (token.text.startsWith("<<")) hereText = true;
      if (token.text === "<<<") current.stdin += (current.stdin ? "\n" : "") + target;
      else if (!token.text.startsWith("<<")) current.redirects.push({ op: token.text, target });
      continue;
    }
    if (current.words.length === 0 && KEYWORDS.has(token.text)) continue;
    current.words.push(token.text);
    if (token.glob) current.globs.push(token.text);
    if (token.expand) current.expanding.push(token.text);
    current.substitutions.push(...token.substitutions);
  }
  finish(null);
  // A case pattern's `)` has no `(`, so only an unmatched `(` counts.
  const subshellsClose = operators.filter((op) => op === "(").length <= operators.filter((op) => op === ")").length;
  return { raw, nested, operators, closed: closed && subshellsClose };
}

function scan(src: string): Scan {
  const tokens: Token[] = [];
  const nested: string[] = [];
  const pendingHeredocs: Heredoc[] = [];
  let i = 0;
  let word: string | null = null;
  let glob = false;
  let expand = false;
  /** Inside a `${…}` parameter: its text is never a glob, but its substitutions are still read. */
  let paramDepth = 0;
  let wordNested = 0;
  let closed = true;
  const pushWord = () => {
    if (word !== null) tokens.push({ kind: "word", text: word, glob, expand, substitutions: nested.slice(wordNested) });
    wordNested = nested.length;
    word = null;
    glob = false;
    expand = false;
    paramDepth = 0;
  };
  const append = (text: string) => {
    word = (word ?? "") + text;
  };
  while (i < src.length) {
    const c = src[i]!;
    if (c === "\n") {
      pushWord();
      i++;
      // Heredoc bodies belong to the command before the newline.
      if (pendingHeredocs.length > 0) i = readHeredocs(src, i, pendingHeredocs.splice(0), tokens, nested);
      wordNested = nested.length;
      tokens.push({ kind: "op", text: "\n" });
      continue;
    }
    if (c === " " || c === "\t" || c === "\r") {
      pushWord();
      i++;
      continue;
    }
    if (c === "#" && word === null) {
      while (i < src.length && src[i] !== "\n") i++;
      continue;
    }
    if (c === "\\") {
      append(src[i + 1] ?? "");
      i += 2;
      continue;
    }
    if (c === "'") {
      const end = src.indexOf("'", i + 1);
      if (end === -1) closed = false;
      const stop = end === -1 ? src.length : end;
      append(src.slice(i + 1, stop));
      i = stop + 1;
      continue;
    }
    if (c === "$" && src[i + 1] === "'") {
      const { text, end } = readAnsiC(src, i + 2);
      if (end > src.length) closed = false;
      append(text);
      i = end;
      continue;
    }
    if (c === '"') {
      const read = readDouble(src, i + 1, nested);
      if (read.end > src.length) closed = false;
      append(read.text);
      if (read.expand) expand = true;
      i = read.end;
      continue;
    }
    if (c === "`") {
      const end = closingBacktick(src, i + 1);
      if (end >= src.length) closed = false;
      nested.push(src.slice(i + 1, end));
      append("`…`");
      expand = true;
      i = end + 1;
      continue;
    }
    if (c === "$" && src[i + 1] === "(") {
      expand = true;
      const arithmetic = src[i + 2] === "(";
      const end = closingParen(src, i + 2);
      if (end >= src.length) closed = false;
      if (!arithmetic) nested.push(src.slice(i + 2, end));
      append("$(…)");
      i = end + 1;
      continue;
    }
    if ((c === "<" || c === ">") && src[i + 1] === "(" && word === null) {
      const end = closingParen(src, i + 2);
      if (end >= src.length) closed = false;
      nested.push(src.slice(i + 2, end));
      append(`${c}(…)`);
      i = end + 1;
      continue;
    }
    const redirect = readRedirect(src, i, word);
    if (redirect) {
      if (redirect.fd) word = null;
      pushWord();
      tokens.push({ kind: "redir", text: redirect.op });
      i = redirect.end;
      if (redirect.op === "<<" || redirect.op === "<<-") {
        while (src[i] === " " || src[i] === "\t") i++;
        const { text, quoted, end } = readDelimiter(src, i);
        pendingHeredocs.push({ delimiter: text, strip: redirect.op === "<<-", literal: quoted });
        i = end;
      }
      continue;
    }
    const op = readOperator(src, i);
    if (op) {
      pushWord();
      tokens.push({ kind: "op", text: op });
      i += op.length;
      continue;
    }
    if (c === "$" && src[i + 1] !== undefined && "?*@#!$-0123456789".includes(src[i + 1]!)) {
      append(src.slice(i, i + 2));
      expand = true;
      i += 2;
      continue;
    }
    if (c === "$" && src[i + 1] === "{") {
      append("${");
      expand = true;
      paramDepth++;
      i += 2;
      continue;
    }
    if (c === "$" && PARAMETER_START.test(src[i + 1] ?? "")) expand = true;
    if (paramDepth > 0 && (c === "{" || c === "}")) paramDepth += c === "{" ? 1 : -1;
    else if (paramDepth === 0 && (c === "*" || c === "?" || c === "[" || (c === "{" && BRACE_EXPANSION.test(src.slice(i))))) glob = true;
    append(c);
    i++;
  }
  if (paramDepth > 0) closed = false;
  pushWord();
  return { tokens, nested, closed };
}

/** A character after `$` that makes it a parameter expansion (`$HOME`, `$1`, `${x}`, `$?`), not a literal dollar. */
const PARAMETER_START = /^[A-Za-z_0-9{?*@#!$-]$/;

/** `{a,b}` at the start of the text: a brace expansion, unlike `{x}` or `${x}`. */
const BRACE_EXPANSION = /^\{[^\s{}]*,[^\s{}]*\}/;

function readOperator(src: string, i: number): string | null {
  for (const op of ["&&", "||", "|&", ";;", ";", "|", "&", "(", ")"]) {
    if (src.startsWith(op, i)) return op === ";;" ? ";" : op;
  }
  return null;
}

/** `>`, `>>`, `>|`, `&>`, `&>>`, `<`, `<<`, `<<-`, `<<<`, `<>`, `>&`, with an optional fd before (`2>`). */
function readRedirect(src: string, i: number, word: string | null): { op: string; end: number; fd: boolean } | null {
  // `2>` names an fd; `x>file` ends the word x before the redirection.
  const fd = word !== null && /^\d+$/.test(word);
  const rest = src.slice(i, i + 3);
  for (const op of ["&>>", "<<<", "<<-", "&>", ">>", ">|", ">&", "<<", "<>", ">", "<"]) {
    if (rest.startsWith(op)) {
      if (op === ">&" || (op === "<" && src[i + 1] === "&")) {
        // fd duplication (2>&1, >&-): no file is written. `>&file` writes stdout and stderr to the file, as `&>` does.
        const dup = /^[ \t]*(?:\d+-?|-)(?=$|[\s;&|<>()])/.exec(src.slice(i + 2));
        if (dup) return { op: "dup", end: i + 2 + dup[0].length, fd };
        if (op === ">&") return { op: "&>", end: i + 2, fd };
        return { op: "dup", end: i + 2, fd };
      }
      return { op, end: i + op.length, fd };
    }
  }
  return null;
}

/** A heredoc's delimiter; `literal` when any of it is quoted, so the body is not expanded. */
interface Heredoc {
  delimiter: string;
  strip: boolean;
  literal: boolean;
}

function readDelimiter(src: string, i: number): { text: string; quoted: boolean; end: number } {
  let text = "";
  let quoted = false;
  while (i < src.length && !/[\s;&|<>()]/.test(src[i]!)) {
    const c = src[i]!;
    if (c === "'" || c === '"' || c === "\\") quoted = true;
    else text += c;
    i++;
  }
  return { text, quoted, end: i };
}

/** Heredoc bodies; an unexpanded-delimiter body's substitutions go to `nested`, as bash runs them. */
function readHeredocs(src: string, i: number, docs: Heredoc[], tokens: Token[], nested: string[]): number {
  for (const doc of docs) {
    const lines: string[] = [];
    while (i < src.length) {
      const nl = src.indexOf("\n", i);
      const lineEnd = nl === -1 ? src.length : nl;
      const line = src.slice(i, lineEnd);
      i = nl === -1 ? src.length : nl + 1;
      if ((doc.strip ? line.replace(/^\t+/, "") : line) === doc.delimiter) break;
      lines.push(line);
    }
    const text = lines.join("\n");
    const expand = !doc.literal && /[$`]/.test(text);
    if (expand) nested.push(...bodySubstitutions(text));
    tokens.push({ kind: "heredoc", text, expand });
  }
  return i;
}

/** The commands inside `$(…)` and backticks in an expanded heredoc body. */
function bodySubstitutions(body: string): string[] {
  const found: string[] = [];
  let i = 0;
  while (i < body.length) {
    if (body[i] === "\\") {
      i += 2;
    } else if (body[i] === "`") {
      const end = closingBacktick(body, i + 1);
      found.push(body.slice(i + 1, end));
      i = end + 1;
    } else if (body.startsWith("$(", i) && body[i + 2] !== "(") {
      const end = closingParen(body, i + 2);
      found.push(body.slice(i + 2, end));
      i = end + 1;
    } else {
      i++;
    }
  }
  return found;
}

function readAnsiC(src: string, i: number): { text: string; end: number } {
  let text = "";
  while (i < src.length && src[i] !== "'") {
    if (src[i] === "\\" && i + 1 < src.length) {
      const n = src[i + 1]!;
      text += n === "n" ? "\n" : n === "t" ? "\t" : n;
      i += 2;
      continue;
    }
    text += src[i];
    i++;
  }
  return { text, end: i + 1 };
}

/** A double-quoted string's text; `expand` when the shell would expand something in it (`$x`, `$(…)`, a backtick). */
function readDouble(src: string, i: number, nested: string[]): { text: string; end: number; expand: boolean } {
  let text = "";
  let expand = false;
  while (i < src.length && src[i] !== '"') {
    const c = src[i]!;
    if (c === "\\" && i + 1 < src.length) {
      const n = src[i + 1]!;
      text += '"\\$`\n'.includes(n) ? (n === "\n" ? "" : n) : c + n;
      i += 2;
      continue;
    }
    if (c === "$" && src[i + 1] === "(") {
      const end = closingParen(src, i + 2);
      if (src[i + 2] !== "(") nested.push(src.slice(i + 2, end));
      text += "$(…)";
      expand = true;
      i = end + 1;
      continue;
    }
    if (c === "`") {
      const end = closingBacktick(src, i + 1);
      nested.push(src.slice(i + 1, end));
      text += "`…`";
      expand = true;
      i = end + 1;
      continue;
    }
    if (c === "$" && PARAMETER_START.test(src[i + 1] ?? "")) expand = true;
    text += c;
    i++;
  }
  return { text, end: i + 1, expand };
}

/** The index of the `)` closing a paren opened just before `i`, skipping quotes and nested parens; the end of src when unbalanced. */
function closingParen(src: string, i: number): number {
  let depth = 1;
  while (i < src.length) {
    const c = src[i]!;
    if (c === "\\") {
      i += 2;
      continue;
    }
    if (c === "'") {
      const end = src.indexOf("'", i + 1);
      i = end === -1 ? src.length : end + 1;
      continue;
    }
    if (c === '"') {
      i = readDouble(src, i + 1, []).end;
      continue;
    }
    if (c === "(") depth++;
    if (c === ")" && --depth === 0) return i;
    i++;
  }
  return src.length;
}

function closingBacktick(src: string, i: number): number {
  while (i < src.length && src[i] !== "`") i += src[i] === "\\" ? 2 : 1;
  return Math.min(i, src.length);
}

// --- peeling wrappers ------------------------------------------------------------------------

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh", "fish"]);
/** Wrappers that run the rest of their arguments, with the flags of each that take a value. */
const WRAPPERS: Record<string, { valued: Set<string>; positional?: number }> = {
  command: { valued: new Set() },
  builtin: { valued: new Set() },
  exec: { valued: new Set(["-a"]) },
  nohup: { valued: new Set() },
  time: { valued: new Set(["-f", "-o"]) },
  nice: { valued: new Set(["-n"]) },
  timeout: { valued: new Set(["-s", "-k", "--signal", "--kill-after"]), positional: 1 },
  sudo: { valued: new Set(["-u", "-g", "-C", "-D", "-h", "-p", "-r", "-t", "-U", "--user", "--group"]) },
  doas: { valued: new Set(["-u", "-C"]) },
  stdbuf: { valued: new Set(["-i", "-o", "-e"]) },
  xargs: { valued: new Set(["-I", "-n", "-P", "-L", "-d", "-s", "-E", "-a", "-J", "-R", "-S"]) },
};
const PACKAGE_RUNNERS = new Set(["npx", "bunx", "pnpx"]);

export function basename(word: string): string {
  const parts = word.split("/");
  return (parts[parts.length - 1] ?? word).toLowerCase();
}

function peelWords(words: string[], assignments: Record<string, string>, raw: RawCommand, depth: number, unsets: string[]): Command[] {
  let i = 0;
  const env = { ...assignments };
  while (i < words.length && ASSIGNMENT.test(words[i]!)) {
    const [key, ...value] = words[i]!.split("=");
    env[key!] = value.join("=");
    i++;
  }
  const rest = words.slice(i);
  // A scoped package run by npx keeps its scope: `@playwright/mcp`, not `mcp`.
  const first = rest[0] ?? "";
  const name = first.startsWith("@") ? first.toLowerCase() : basename(first);
  const command: Command = { argv: rest, name, assignments: env, unsets, redirects: raw.redirects, stdin: raw.stdin, pipedOpaque: raw.pipedOpaque, pipedOut: raw.pipedOut, globs: raw.globs, expanding: raw.expanding, substitutions: raw.substitutions };
  if (rest.length === 0) return [command];

  if (name === "command" && rest.slice(1).some((w) => w === "-v" || w === "-V")) return [command];
  if (name === "env") return peelEnv(rest, env, raw, depth, unsets);
  const wrapper = WRAPPERS[name];
  if (wrapper) {
    const inner = skipFlags(rest, 1, wrapper.valued);
    const start = inner + (wrapper.positional ?? 0);
    if (start >= rest.length) return [command];
    const inside = peelWords(rest.slice(start), env, raw, depth, unsets);
    return name === "xargs" ? inside.map((c) => ({ ...c, viaXargs: true })) : inside;
  }
  if (SHELLS.has(name)) {
    const script = shellScript(rest);
    if (script === null) return [command];
    return [command, ...commandsAt(script, depth + 1, unsets)];
  }
  if (name === "eval") return [command, ...commandsAt(rest.slice(1).join(" "), depth + 1, unsets)];
  const runner = packageRun(rest);
  if (runner) return peelWords(runner, env, raw, depth, unsets);
  return [command];
}

/** `env [-i] [-u NAME] [-S 'string'] [VAR=value]... command`. */
function peelEnv(words: string[], assignments: Record<string, string>, raw: RawCommand, depth: number, unsetBefore: string[]): Command[] {
  const env = { ...assignments };
  const unsets = [...unsetBefore];
  let i = 1;
  while (i < words.length) {
    const w = words[i]!;
    if (w === "-u" || w === "--unset") {
      unsets.push(words[i + 1] ?? "");
      i += 2;
      continue;
    }
    if (w.startsWith("--unset=") || (w.startsWith("-u") && !w.startsWith("--"))) {
      unsets.push(w.startsWith("--") ? w.slice("--unset=".length) : w.slice(2));
      i++;
      continue;
    }
    if (w === "-C" || w === "--chdir") {
      i += 2;
      continue;
    }
    if (w === "-S" || w === "--split-string") {
      return peelWords([...splitWords(words[i + 1] ?? ""), ...words.slice(i + 2)], env, raw, depth, unsets);
    }
    if (w === "-" || w === "-i" || w === "--ignore-environment") {
      unsets.push("*");
      i++;
      continue;
    }
    if (w.startsWith("-")) {
      i++;
      continue;
    }
    if (ASSIGNMENT.test(w)) {
      const [key, ...value] = w.split("=");
      env[key!] = value.join("=");
      i++;
      continue;
    }
    break;
  }
  if (i >= words.length) return [{ argv: words, name: "env", assignments: env, unsets, redirects: raw.redirects, stdin: raw.stdin, pipedOpaque: raw.pipedOpaque, pipedOut: raw.pipedOut, globs: raw.globs, expanding: raw.expanding, substitutions: raw.substitutions }];
  return peelWords(words.slice(i), env, raw, depth, unsets);
}

function splitWords(text: string): string[] {
  return rawCommands(text).raw[0]?.words ?? [];
}

/** The index of the first word after the flags (`--` ends them); flags in `valued` take the next word. */
function skipFlags(words: string[], from: number, valued: Set<string>): number {
  let i = from;
  while (i < words.length) {
    const w = words[i]!;
    if (w === "--") return i + 1;
    if (!w.startsWith("-") || w === "-") return i;
    if (valued.has(w)) i += 2;
    else i++;
  }
  return i;
}

/** `bash -c 'script'`, `sh -ec 'script'`, `zsh -lc 'script'`: the script, or null. */
function shellScript(words: string[]): string | null {
  for (let i = 1; i < words.length; i++) {
    const w = words[i]!;
    if (!w.startsWith("-") || w === "--") return null;
    if (/^-[a-zA-Z]*c[a-zA-Z]*$/.test(w)) return words[i + 1] ?? null;
    if (w === "-o" || w === "+o") i++;
  }
  return null;
}

/**
 * `npx [-y] [-p pkg] <pkg> args`, `bunx`, `pnpx`, `pnpm dlx|exec`, `yarn dlx|exec`,
 * `npm exec [--] <pkg>`: the words with the package (version dropped) as argv0.
 */
function packageRun(words: string[]): string[] | null {
  const name = basename(words[0]!);
  let from: number;
  if (PACKAGE_RUNNERS.has(name)) from = 1;
  else if ((name === "pnpm" || name === "yarn") && (words[1] === "dlx" || words[1] === "exec")) from = 2;
  else if (name === "npm" && (words[1] === "exec" || words[1] === "x")) from = 2;
  else return null;
  let i = from;
  let pkg: string | null = null;
  while (i < words.length) {
    const w = words[i]!;
    if (w === "--") {
      i++;
      break;
    }
    if (w === "-p" || w === "--package") {
      pkg = words[i + 1] ?? null;
      i += 2;
      continue;
    }
    if (w.startsWith("--package=")) {
      pkg = w.slice("--package=".length);
      i++;
      continue;
    }
    if (w.startsWith("-")) {
      i++;
      continue;
    }
    break;
  }
  if (i >= words.length) return pkg ? [packageName(pkg)] : null;
  return [packageName(words[i]!), ...words.slice(i + 1)];
}

/** `chrome-devtools-mcp@latest` is `chrome-devtools-mcp`; `@playwright/mcp@1.2` is `@playwright/mcp`. */
export function packageName(spec: string): string {
  const at = spec.indexOf("@", spec.startsWith("@") ? 1 : 0);
  return (at > 0 ? spec.slice(0, at) : spec).toLowerCase();
}
