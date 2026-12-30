import { basename as pathBase, dirname, isAbsolute, join, resolve } from "node:path";
import { BROWSER_SESSION_VAR, runBrowserSession } from "../runtime/child-env.ts";
import { isAtOrUnder, isUnder } from "../runtime/paths.ts";
import type { FolderReader } from "./scope-paths.ts";
import { compileGlob } from "../verify/changed.ts";
import { PIPELINE_DRIVE, PIPELINE_TIMEOUT } from "../harness/claude/wait.ts";
import { GUIDANCE, LAW_RULES, gitCall, globalLawHit, type LawRule, type PushFacts } from "./global-laws.ts";
import { bareAssignments, basename, cdDestination, lineCloses, rawCommands, shellCommands, type Command, type RawCommand } from "./shell.ts";

/**
 * The toolkit rules (toolkit-enforcement scout, section 3): Flowryn's agents
 * do each of these jobs with one fixed tool, and a tool call that does the job
 * another way is denied with a reason naming the right tool. Pure: no I/O of its
 * own (a scope-paths hint reads through the hook's `folderReader`), no clock, never throws. `flowryn hook pre-tool` (Claude) and `flowryn hook
 * tool-check` (both Pi extensions) evaluate it in the hook process itself,
 * before any daemon call, so a denial holds with the daemon down.
 *
 * Every decision is a lookup on a tool name, a normalized argv0 (src/policy/shell.ts),
 * a URL host or a file path; no model is involved. The global laws (src/policy/global-laws.ts)
 * are rules here too: their denials hold the same way.
 */

export const TOOLKIT_RULES = ["github", "sqlite", "worktree", "jira", "browser", "tasks", "flowryn-tasks", "leader-shell", "pipeline", "scope-paths", "review-page", "review-page-away", "process-kill", "script-edit", "rm-target", "browser-session", "leader-prompt", "hc", "em-dash", "signal-key", ...LAW_RULES] as const;
export type ToolkitRule = (typeof TOOLKIT_RULES)[number];
/** Rules the PostToolUse hook acts on once a call has run; they deny nothing (config-reload: writesConfig). */
export const POST_TOOL_RULES = ["config-reload"] as const;
/** Every rule of the tool-call hook: the denials and the PostToolUse actions. */
export const HOOK_RULES: readonly string[] = [...TOOLKIT_RULES, ...POST_TOOL_RULES];

export interface ToolkitVerdict {
  rule: ToolkitRule;
  /** The tool the agent should use instead. */
  tool: string;
  reason: string;
}

export interface ToolCall {
  harness: "claude" | "pi";
  role: "worker" | "leader";
  /** Claude's tool_name (Bash, Edit, mcp__x__y, Skill) or Pi's toolName (bash, edit, write). */
  toolName: string;
  toolInput: Record<string, unknown>;
  /** The session's working directory, for relative paths. */
  cwd: string | null;
}

/** Flowryn's own files: its backlog and to-dos (`[tasks]`) and its database. */
export interface ToolkitPaths {
  home: string;
  flowrynBacklog: string;
  flowrynTodos: string;
  flowrynDb: string;
  /** The global laws file (`<home>/laws.md`), the user's alone to write. */
  globalLaws?: string;
  /** The config.toml the daemon runs on, for the config-reload rule (writesConfig). */
  config?: string;
  /** `<state_dir>/secrets`, the daemon's credentials (the Signal key): no agent names it (the signal-key rule). */
  secrets?: string;
  /** TASKS_AXI_FILE in the hook's environment, if set. */
  tasksAxiFile?: string | null;
  /**
   * A leader of a home with more than one scope: the files and folders it may not touch, other
   * scopes' work and the stores that hold every scope's tasks (src/leader/scope-guard.ts). Absolute.
   */
  scopeDenied?: readonly string[];
  /** The same leader's read-only folders: code of the scopes its `[scopes.<id>] reads` names. Read, never written. Absolute. */
  scopeReadOnly?: readonly string[];
  /** The hook's disk reads for a refused search's hint (scopeSearchHint); without it, no hint. */
  folderReader?: FolderReader;
}

/** Where a page goes while the user is away: a leader publishes an artifact; a worker has no Artifact tool (src/harness/claude/lean.ts). */
const AWAY_PAGE = {
  leader: "a private claude.ai artifact",
  worker: "report finding: the page's path",
} as const;

const WORKER_PAGE_AWAY =
  "the user is away: a stage page still goes through stage done with lavish-axi --no-open; send any other page's path to your leader ($FLOWRYN_BIN report finding). Lavish opens only when they're back.";

/** The fixed instruction block for workers or leaders, after [style] (scout section 2, L1). Fixed text per role, so the prompt cache holds. */
export function toolMap(role: "worker" | "leader"): string {
  return [
    "Tools (Flowryn blocks the other ways):",
    "- GitHub: gh-axi (not gh or curl api.github.com).",
    "- Jira: jira-axi (acli jira for what it lacks). Browser: chrome-devtools-axi (a project's playwright test is fine).",
    "- SQLite reads: sqlite-axi. Git worktrees: treehouse.",
    "- backlog.md and todos.md: tasks-axi (Flowryn's own: flowryn verbs).",
    `- Visuals: lavish-axi; user away: ${AWAY_PAGE[role]}.`,
  ].join("\n");
}

/** What the hook read beyond the call itself: the paths a line's pushes carry, and whether `flowryn away` is on. */
export interface HookFacts {
  pushedPaths?: readonly string[];
  /** `flowryn away` is on, set by the user or on their words (awayFlagOn, src/attention/at-mac.ts). */
  userAway?: boolean;
  /** A Claude leader's Bash call: what the leader-prompt rule reads (leaderAllow). */
  leader?: LeaderFacts;
  /** The texts of the body files a gh-axi or jira-axi post names (postedFiles), by absolute path; a file absent here is not checked. */
  postedText?: ReadonlyMap<string, string>;
}

/** Pi leader only: shell calls that need the user or belong to the harness (moved here from the Pi leader bridge). */
// Over-matches by design (the controller's ruling): a precise `decide ... --by captain` anchor
// misses `--by=captain`, quoted `captain`, reordered flags and a backslash-newline continuation.
const LEADER_SHELL_GATE = /\bflowryn\s+(merge|approve|hook|gate\s+pass|leader\s+repin)\b|flowryn\b[\s\S]*\bdecide\b[\s\S]*captain/;
/** Shown to a Pi leader only (its tools); a Claude leader runs these verbs in its shell, where the daemon asks the user or, while away, leaderAllow passes its gate pass. */
const LEADER_SHELL_REASON =
  "flowryn: merge, gate pass, approve and a captain decision need the user (use the flowryn_merge, flowryn_gate_pass and flowryn_decide tools), leader repin is the user's own terminal, and hook verbs belong to the harness; this session cannot run them from the shell";

const SHELL_TOOLS = new Set(["bash"]);
const FILE_TOOLS = new Set(["edit", "write", "multiedit", "notebookedit"]);
/** Tools that read a path (Claude's and Pi's): only the scope-paths rule looks at them. */
const READ_TOOLS = new Set(["read", "grep", "glob", "ls", "find", "notebookread"]);
/** Read tools that work on the session's cwd when given no path. */
const CWD_TOOLS = new Set(["grep", "glob", "ls", "find"]);
/** Read tools that search everything under their path. */
const RECURSIVE_TOOLS = new Set(["grep", "glob", "find"]);

const MCP_RULES: { pattern: RegExp; rule: Exclude<ToolkitRule, "leader-shell"> }[] = [
  { pattern: /^mcp__.*github/i, rule: "github" },
  { pattern: /^mcp__.*sqlite/i, rule: "sqlite" },
  { pattern: /^mcp__.*atlassian/i, rule: "jira" },
  { pattern: /^mcp__.*(claude[-_]in[-_]chrome|playwright|puppeteer|chrome[-_]devtools)/i, rule: "browser" },
];

const TOOL_FOR: Record<Exclude<ToolkitRule, "leader-shell">, string> = {
  github: "gh-axi",
  sqlite: "sqlite-axi",
  worktree: "treehouse",
  jira: "jira-axi",
  browser: "chrome-devtools-axi",
  tasks: "tasks-axi",
  "flowryn-tasks": "flowryn",
  pipeline: "no-mistakes axi run --wait",
  "scope-paths": "flowryn",
  "review-page": "$FLOWRYN_BIN review reply",
  "review-page-away": "a private claude.ai artifact or your leader",
  "process-kill": "kill <pid>",
  "script-edit": "the Edit or Write tool",
  "rm-target": 'rm "${VAR:?}"/...',
  "browser-session": "chrome-devtools-axi in your run's own session",
  "leader-prompt": "git -C <dir>, an absolute path or the Read tool",
  hc: "$FLOWRYN_BIN ask",
  "em-dash": "a colon, comma, semicolon, parentheses or a new sentence",
  "signal-key": "flowryn signal fixes",
  rebase: "git merge origin/<base>",
  "force-push": "a plain git push",
  tags: "a new vMAJOR.MINOR.PATCH tag",
  "remember-push": "git rm -r --cached .remember",
  "dev-port": "another port",
  "laws-file": "a row proposed to the user",
};

/** The verdict for one tool call: the first rule it breaks, or null. `facts`: what the hook read about it. Never throws. */
export function toolkitVerdict(call: ToolCall, paths: ToolkitPaths, facts: HookFacts | null = null): ToolkitVerdict | null {
  try {
    return evaluate(call, paths, facts ?? {});
  } catch {
    return null;
  }
}

function evaluate(call: ToolCall, paths: ToolkitPaths, facts: HookFacts): ToolkitVerdict | null {
  const tool = call.toolName.toLowerCase();
  if (SHELL_TOOLS.has(tool)) {
    const command = typeof call.toolInput.command === "string" ? call.toolInput.command : "";
    if (call.role === "leader" && call.harness === "pi" && LEADER_SHELL_GATE.test(command)) {
      return { rule: "leader-shell", tool: "flowryn_merge, flowryn_gate_pass or flowryn_decide", reason: LEADER_SHELL_REASON };
    }
    const commands = shellCommands(command);
    if (call.toolInput.run_in_background === true) {
      const pipeline = commands.find(isPipelineDrive);
      if (pipeline) return deny("pipeline", call, `a backgrounded \`${pipeline.argv.slice(0, 3).join(" ")}\``);
    }
    for (const c of commands) {
      const hit = commandVerdict(c, call, paths, facts);
      if (hit) return hit;
    }
    const pushFacts: PushFacts | null = facts.pushedPaths ? { pushedPaths: facts.pushedPaths } : null;
    const law = globalLawHit(commands, call.role, pushFacts);
    if (law) return deny(law.rule, call, law.what);
    return (
      processKillVerdict(commands, call) ??
      scriptEditVerdict(commands, call) ??
      rmTargetVerdict(command, commands, call) ??
      browserSessionVerdict(command, commands, call) ??
      scopeShellVerdict(command, commands, call, paths) ??
      signalKeyShellVerdict(command, commands, call, paths) ??
      leaderCdVerdict(command, call, paths, facts.leader)
    );
  }
  if (FILE_TOOLS.has(tool) || READ_TOOLS.has(tool)) {
    const named = [call.toolInput.file_path, call.toolInput.path, call.toolInput.notebook_path].find((p): p is string => typeof p === "string" && p.length > 0);
    const target = named ?? (CWD_TOOLS.has(tool) ? call.cwd : null);
    if (!target) return null;
    const what = `${call.toolName} on ${target}`;
    return (
      (FILE_TOOLS.has(tool) && named ? fileVerdict(named, call, paths, what) : null) ??
      scopeVerdict(target, call, paths, what, RECURSIVE_TOOLS.has(tool), FILE_TOOLS.has(tool)) ??
      (tool === "glob" ? globVerdict(target, call, paths) : null) ??
      signalKeyFileVerdict(target, call, paths, what)
    );
  }
  if (tool === "skill") {
    const skill = String(call.toolInput.skill ?? "");
    if (/^atlassian:/i.test(skill)) return deny("jira", call, `the ${skill} skill`);
    return null;
  }
  for (const { pattern, rule } of MCP_RULES) {
    if (pattern.test(call.toolName)) return deny(rule, call, `the MCP tool ${call.toolName}`);
  }
  return null;
}

/**
 * The config-reload rule (docs/notes/2026-11-30-editing-the-daemon-e7.md): did this call, which
 * has run, write the config.toml the daemon runs on? An Edit or Write of it, or a shell line that
 * writes it (a redirection, tee, cp, mv, sed -i). The PostToolUse hook then reloads the daemon.
 * Pure, never throws.
 */
export function writesConfig(call: ToolCall, paths: Pick<ToolkitPaths, "home" | "config">): boolean {
  const config = paths.config;
  if (!config) return false;
  try {
    const tool = call.toolName.toLowerCase();
    const isConfig = (path: string) => samePath(resolvePath(path, call.cwd, paths.home), config);
    if (FILE_TOOLS.has(tool)) {
      const named = [call.toolInput.file_path, call.toolInput.path].find((p): p is string => typeof p === "string" && p.length > 0);
      return named !== undefined && isConfig(named);
    }
    if (SHELL_TOOLS.has(tool) && typeof call.toolInput.command === "string") return shellCommands(call.toolInput.command).some((c) => writtenFiles(c).some(isConfig));
    return false;
  } catch {
    return false;
  }
}

function deny(rule: Exclude<ToolkitRule, "leader-shell">, call: ToolCall, what: string, extra?: string): ToolkitVerdict {
  const tool = TOOL_FOR[rule];
  return { rule, tool, reason: blocked(rule, `${what} is not allowed; ${guidance(rule, call)}${extra ? ` ${extra}` : ""}`) };
}

function blocked(rule: ToolkitRule, text: string): string {
  return `Blocked by Flowryn's toolkit rule (${rule}): ${text}`;
}

function guidance(rule: Exclude<ToolkitRule, "leader-shell">, call: ToolCall): string {
  switch (rule) {
    case "github":
      return "use gh-axi (for example gh-axi pr view 42).";
    case "sqlite":
      return "read with sqlite-axi (tables, schema, sample, query).";
    case "worktree":
      return "use treehouse get --lease --json and treehouse return <path>. A Flowryn worker already has its worktree; for another, ask your leader.";
    case "jira":
      return "use jira-axi; for an option jira-axi lacks, acli jira.";
    case "browser":
      return "use chrome-devtools-axi (a project's own playwright test is fine).";
    case "tasks":
      return "change a backlog.md or todos.md with tasks-axi.";
    case "pipeline":
      return `run it in the foreground: one ${PIPELINE_DRIVE} per call, with ${PIPELINE_TIMEOUT}. A call that returns on elapsed wait: run it again.`;
    case "flowryn-tasks":
      return call.role === "worker"
        ? "Flowryn owns this backlog; ask your leader ($FLOWRYN_BIN ask) for the change."
        : "Flowryn owns this backlog; use the flowryn verbs (dispatch, plan, todo add, decision add, ...).";
    case "scope-paths":
      return "it holds another scope's work, or every scope's tasks; this leader sees its own scope through the flowryn verbs (fleet, show, brief).";
    case "review-page":
      return "Flowryn listens on your review page and hands you the user's words as a steer; answer them with $FLOWRYN_BIN review reply --body-file -.";
    case "review-page-away":
      if (call.role === "worker") return WORKER_PAGE_AWAY;
      return call.harness === "claude"
        ? "the user is away: publish the page as a private claude.ai artifact (Artifact tool) and send the link; Lavish opens only when they're back."
        : "the user is away: send what the page says in chat instead; Lavish opens only when they're back.";
    case "process-kill":
      return PROCESS_KILL_GUIDANCE;
    case "script-edit":
      return SCRIPT_EDIT_GUIDANCE;
    case "rm-target":
      return RM_TARGET_GUIDANCE;
    case "browser-session":
      return BROWSER_SESSION_GUIDANCE;
    case "leader-prompt":
      return LEADER_PROMPT_GUIDANCE;
    case "hc":
      return HC_GUIDANCE;
    case "em-dash":
      return EM_DASH_GUIDANCE;
    case "signal-key":
      return SIGNAL_KEY_GUIDANCE;
    default:
      return GUIDANCE[rule satisfies LawRule];
  }
}

// --- the daemon's secrets (docs/notes/2026-12-29-signal-s-fixable-yy.md) ---------------------------

/**
 * signal-key, leaders and workers: `<state_dir>/secrets` holds the Signal service-account key, read by
 * the daemon alone. Refused with the scope-paths rule's own checks (reaches, globLinkRoot): a file tool or
 * a shell word on a path in it, by name or through a link; a recursive search from a folder above it; a
 * glob that matches it; and a line that spells the folder anywhere. After scope-paths, whose refusal of a wider search names
 * what a scoped leader may search instead. Claude's per-run sandbox denies the read as well
 * (src/policy/static.ts), for what the shell spells some other way.
 */
const SIGNAL_KEY_GUIDANCE =
  "the daemon's secrets folder holds the Signal key, which only flowrynd reads. `flowryn signal fixes` shows what Signal answered and the key's state; only the user sets or shows the key, in their own terminal.";

/** Says what carried a search or a glob into the folder, when the call does not name it. */
function secretsHint(through: string): string {
  return `It reaches that folder through ${through}: name a folder or file that does not hold it.`;
}

/** The secrets folder as spelled and by its real path (a state_dir behind a link); empty when the caller names none. */
function secretsFolders(paths: ToolkitPaths): string[] {
  if (!paths.secrets) return [];
  const spelled = resolve(paths.secrets);
  const real = paths.folderReader ? realPathOf(spelled, paths.folderReader) : null;
  return real === null || real === spelled ? [spelled] : [spelled, real];
}

/**
 * The path through which a glob reaches the secrets folder, or null: one it matches in the folder, or, for
 * a `recursive` command, one that holds it. The folder the glob starts in decides instead (wildcardRoot) for
 * a `**`, without a reader, and for a glob too big to walk, which is not refused for its size: the rule
 * holds for every worker, whose globs over a large repository are ordinary.
 */
function globIntoSecrets(pattern: string, base: string, secrets: readonly string[], recursive: boolean, paths: ToolkitPaths): string | null {
  const reader = paths.folderReader;
  const start = () => wildcardRoot(pattern, base, secrets, paths);
  if (!reader) return start();
  const above = pattern.includes("**") ? start() : null;
  if (above !== null) return above;
  try {
    return globLinkRoot(pattern, base, (match, last) => reaches(match, secrets, last && recursive, reader), paths)?.match ?? null;
  } catch (error) {
    if (error instanceof GlobTooBig) return start();
    throw error;
  }
}

function signalKeyFileVerdict(target: string, call: ToolCall, paths: ToolkitPaths, what: string): ToolkitVerdict | null {
  const secrets = secretsFolders(paths);
  const tool = call.toolName.toLowerCase();
  const spelled = spellPath(target, call.cwd, paths.home);
  if (reaches(spelled, secrets, false, paths.folderReader)) return deny("signal-key", call, what);
  if (RECURSIVE_TOOLS.has(tool) && reaches(spelled, secrets, true, paths.folderReader)) return deny("signal-key", call, what, secretsHint(resolvePath(target, call.cwd, paths.home)));
  const pattern = call.toolInput.pattern;
  if (tool !== "glob" || typeof pattern !== "string") return null;
  const through = globIntoSecrets(pattern, spelled, secrets, false, paths);
  return through === null ? null : deny("signal-key", call, `${call.toolName} on ${pattern}`, secretsHint(through));
}

function signalKeyShellVerdict(line: string, commands: Command[], call: ToolCall, paths: ToolkitPaths): ToolkitVerdict | null {
  const secrets = secretsFolders(paths);
  if (secrets.some((folder) => line.includes(folder))) return deny("signal-key", call, "a command naming the daemon's secrets folder");
  let cwd = call.cwd;
  for (const c of commands) {
    const patterns = searchPatterns(c);
    for (const word of commandWords(c, patterns)) {
      const path = pathWord(word);
      if (!path) continue;
      const what = `\`${c.argv[0]}\` on ${path}`;
      if (reaches(spellPath(path, cwd, paths.home), secrets, false, paths.folderReader)) return deny("signal-key", call, what);
      const through = c.globs.includes(word) ? globIntoSecrets(path, cwd ?? ".", secrets, recursiveCommand(c), paths) : null;
      if (through !== null) return deny("signal-key", call, what, secretsHint(through));
    }
    const root = recursiveRoots(c, patterns, searchesCwd).find((r) => reaches(spellPath(r, cwd, paths.home), secrets, true, paths.folderReader));
    if (root !== undefined) {
      const folder = resolvePath(root, cwd, paths.home);
      return deny("signal-key", call, `\`${c.argv[0]}\` under ${folder}`, secretsHint(folder));
    }
    const dest = cdDestination(c);
    if (dest !== null) cwd = spellPath(dest, cwd, paths.home);
  }
  return null;
}

// --- a worker's hc (docs/notes/2026-12-14-hc-backend-s5.md) ---------------------------------------

/**
 * hc, workers only (spike finding 3): every terminal in a herdr-core core gets the core's socket in
 * HC_TERMINAL_SOCKET, and it cannot be blanked, so a worker's `hc` (connect included) could read,
 * type into or kill any terminal in the user's core: theirs, the leader's, other workers'.
 */
const HC_GUIDANCE = "a worker never drives terminals in the user's herdr-core; the daemon runs your terminal. For anything there, ask your leader ($FLOWRYN_BIN ask).";

// --- a worker's kills (docs/notes/2026-11-13-workers-must-not-um.md) ------------------------------

const PROCESS_KILL_GUIDANCE =
  "a kill by name, pattern, port or process group also hits other workers' processes and the user's own apps. Stop only what you started, by its pid: use the project's own stop command if it has one; otherwise record the pid when you start the process (`cmd & echo $! > \"$TMPDIR/<name>.pid\"`) and run `kill <pid>` or `kill -TERM $(cat \"$TMPDIR/<name>.pid\")`.";

/** Commands that kill by name or pattern (also the static layer's worker backstop, src/policy/static.ts). */
export const KILL_BY_NAME: ReadonlySet<string> = new Set(["pkill", "killall", "killall5", "skill"]);
/** Commands whose only output is the pids matching a name, pattern or port. */
const PID_SEARCHES = new Set(["pgrep", "pidof", "fuser"]);
/** Commands that list processes or open files: a pid search when their output is piped on, or (lsof) with -t. */
const PROCESS_LISTERS = new Set(["ps", "lsof"]);

/**
 * process-kill, workers only: pkill/killall and their kin; `fuser -k`; a `kill` of a negative pid,
 * pid 0 or `-1` (a process group or every process); and a `kill` on a line that also searches for
 * pids (pgrep, pidof, fuser, `lsof -t`, or ps/lsof piped on), so `kill $(pgrep -f x)`,
 * `lsof -ti :8081 | xargs kill` and `ps aux | grep x | awk … | xargs kill`. A kill of literal pids,
 * job specs or a variable or substitution that searches nothing (`kill $(cat x.pid)`) passes.
 */
function processKillVerdict(commands: Command[], call: ToolCall): ToolkitVerdict | null {
  if (call.role !== "worker") return null;
  const search = commands.find(isPidSearch);
  for (const c of commands) {
    const shown = `\`${c.argv.slice(0, 3).join(" ")}\``;
    if (KILL_BY_NAME.has(c.name)) return deny("process-kill", call, shown);
    if (c.name === "fuser" && c.argv.slice(1).some((a) => /^-[a-zA-Z]*k/.test(a))) return deny("process-kill", call, shown);
    if (c.name !== "kill") continue;
    if (killsGroup(c.argv.slice(1))) return deny("process-kill", call, shown);
    if (search) return deny("process-kill", call, `${shown} fed by \`${search.argv.slice(0, 3).join(" ")}\``);
  }
  return null;
}

/** A pid search: pgrep and kin, `lsof -t`, or a ps or lsof whose output the line pipes on. */
function isPidSearch(c: Command, _i: number, commands: Command[]): boolean {
  if (PID_SEARCHES.has(c.name)) return true;
  if (!PROCESS_LISTERS.has(c.name)) return false;
  if (c.name === "lsof" && c.argv.slice(1).some((a) => /^-[a-zA-Z]*t/.test(a))) return true;
  return commands.some((o) => o.pipedOpaque && o.stdin.split("\n").some((line) => shellCommands(line)[0]?.name === c.name));
}

/**
 * `kill`'s operands after its one signal option (`-9`, `-TERM`, `-s TERM`, `-n 9`) and `--`: any that
 * is negative or 0 names a process group, `-1` every process. A `-1` anywhere counts, since it reads
 * both as SIGHUP and as every process; `kill -HUP <pid>` says the first plainly.
 */
function killsGroup(args: string[]): boolean {
  if (args.includes("-1")) return true;
  let i = 0;
  if (args[0] === "-s" || args[0] === "-n") i = 2;
  else if (args[0] !== undefined && args[0] !== "--" && args[0].startsWith("-")) i = 1;
  if (args[i] === "--") i++;
  return args.slice(i).some((a) => a.startsWith("-") || /^0+$/.test(a));
}

// --- a worker's file edits from the shell (docs/notes/2026-11-28-workers-heredoc-file-md.md) --------

const SCRIPT_EDIT_GUIDANCE =
  "edit files with the Edit or Write tool: a file write inside a shell script can raise a confirmation dialog nobody answers, which blocks the run. A script that only reads, or writes only literal paths under /tmp or $TMPDIR, still runs.";

/** Interpreters whose inline script (`-c`/`-e`, or a heredoc on stdin) the rule reads. */
const SCRIPT_INTERPRETER = /^(?:python[\d.]*|node|nodejs|ruby|perl|bun|deno)$/;
/** The flag whose next word is the script: python -c, node/bun -e/-p, ruby -e, perl -e/-E, in a cluster too (`perl -lne`). */
const INLINE_SCRIPT_FLAG = /^(?:--eval|--print|-p|-[a-zA-Z0-9]*[ceE])$/;
/** Commands with an in-place edit flag (editsInPlace). */
const IN_PLACE_EDITORS = new Set(["sed", "gsed", "perl", "ruby"]);

/** A script's file writes, in python, node, bun, deno, ruby and perl. Reads (open(p), readFileSync, File.read) match none. */
const SCRIPT_WRITES: readonly RegExp[] = [
  // open(p, 'w') / File.open(p, "a"): the second argument, after a path with one level of nested parens.
  /\bopen\s*\((?:[^(),]|\([^()]*\))*,\s*['"][rbtU]*[wax+][rbtU+]*['"]/,
  // open(p, encoding="utf-8", mode="r+")
  /\bopen\s*\((?:[^()]|\([^()]*\))*?\bmode\s*=\s*['"][rbtU]*[wax+][rbtU+]*['"]/,
  // perl open($fh, '>', $p) / open(FH, ">$p")
  /\bopen\s*\(?\s*(?:my\s+)?[$\w]+\s*,\s*['"]\s*\+?>/,
  /\.write_(?:text|bytes)\s*\(/,
  /\binplace\s*=\s*True\b/,
  /\b(?:writeFileSync|writeFile|appendFileSync|appendFile|createWriteStream)\s*\(/,
  /\bBun\.write\s*\(/,
  /\bDeno\.write(?:Text)?File(?:Sync)?\s*\(/,
  /\b(?:File|IO)\.(?:write|binwrite)[\s(]/,
];

/** A path spelled out under a temp folder, with nothing in it that could lead elsewhere. */
const TEMP_PATH = String.raw`(?:(?:/private)?/tmp|\$TMPDIR|\$\{TMPDIR(?::\?)?\})/(?!\.\.(?:/|$))(?:(?!/\.\.(?:/|$))[^'"\x60$\s])+`;
const TEMP_TARGET = new RegExp(`^${TEMP_PATH}$`);
const TEMP_LITERAL = String.raw`['"]${TEMP_PATH}['"]`;
/** A script's writes whose target is a quoted temp path, up to where SCRIPT_WRITES would know them. */
const TEMP_WRITES = new RegExp(
  [
    String.raw`\bopen\s*\(\s*${TEMP_LITERAL}\s*,`,
    String.raw`\bPath\s*\(\s*${TEMP_LITERAL}\s*\)\s*\.write_(?:text|bytes)\s*\(`,
    String.raw`\b(?:writeFileSync|writeFile|appendFileSync|appendFile|createWriteStream|Bun\.write|Deno\.write(?:Text)?File(?:Sync)?|(?:File|IO)\.(?:write|binwrite))\s*\(\s*${TEMP_LITERAL}`,
  ].join("|"),
  "g",
);

/** Whether a script writes a file other than a temp one it names. */
function writesFiles(script: string): boolean {
  const rest = script.replace(TEMP_WRITES, "");
  return SCRIPT_WRITES.some((write) => write.test(rest));
}

/** Whether every file an in-place editor names is a temp one: its words after the script, which is the first when no -e or -f gives it. */
function editsOnlyTemp(args: readonly string[]): boolean {
  const files: string[] = [];
  let scripted = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (/^-[a-zA-Z]*[ef]$/.test(a)) {
      scripted = true;
      i++;
    } else if (a !== "" && !a.startsWith("-")) files.push(a);
  }
  const targets = scripted ? files : files.slice(1);
  return targets.length > 0 && targets.every((t) => TEMP_TARGET.test(t));
}

/**
 * script-edit, Claude workers only (learning l90): `sed -i`, `perl -i`, `ruby -i`, and a python, node,
 * bun, deno, ruby or perl script, inline (`-c`/`-e`) or a heredoc on stdin, whose text writes a file.
 * Writes to literal temp paths pass: scratch is no edit to review. A script read from a file on disk, a heredoc fed to one, and a `>` inside the script are not seen.
 */
function scriptEditVerdict(commands: Command[], call: ToolCall): ToolkitVerdict | null {
  if (call.role !== "worker" || call.harness !== "claude") return null;
  for (const c of commands) {
    const args = c.argv.slice(1);
    if (IN_PLACE_EDITORS.has(c.name) && args.some((a) => editsInPlace(c.name, a)) && !editsOnlyTemp(args)) return deny("script-edit", call, `\`${c.argv.slice(0, 3).filter(Boolean).join(" ")}\``);
    if (!SCRIPT_INTERPRETER.test(c.name)) continue;
    if (inlineScripts(c.name, args, c.stdin).some(writesFiles)) {
      return deny("script-edit", call, `a ${c.name} script that writes files`);
    }
  }
  return null;
}

/**
 * The script texts an interpreter runs from its words: each inline-flag value, `deno eval`'s script, or
 * stdin when it names no script file. bun and deno take a `run` subcommand before the script (`deno run -`).
 */
function inlineScripts(name: string, words: string[], stdin: string): string[] {
  const args = (name === "bun" || name === "deno") && words[0] === "run" ? words.slice(1) : words;
  if (name === "deno" && args[0] === "eval") {
    const script = args.slice(1).find((a) => !a.startsWith("-"));
    return script === undefined ? [] : [script];
  }
  const inline = args.flatMap((a, i) => (INLINE_SCRIPT_FLAG.test(a) && args[i + 1] !== undefined ? [args[i + 1]!] : []));
  if (inline.length > 0) return inline;
  const operands = args.filter((a) => !a.startsWith("-"));
  return operands.length === 0 || operands[0] === "-" ? [stdin] : [];
}

// --- a worker's rm on an unresolvable target (docs/notes/2026-12-21-a-worker-s-mv.md) -------------

const RM_TARGET_GUIDANCE =
  'guard the variable: rm -f "${VAR:?}"/... (for a $(…) target, set VAR=$(…) first). Claude\'s removal check asks on an unresolvable target and nobody can answer it.';

/** A target led by `${NAME:?`: the shell stops before rm runs when NAME is unset or empty. */
const GUARDED_TARGET = /^\$\{[A-Za-z_][A-Za-z0-9_]*:\?/;

/**
 * rm-target, Claude workers only: an `rm` whose target holds a parameter expansion, a command
 * substitution or a glob over one, not led by `${NAME:?}` (`rm -f "$R"/*`, `rm -rf "$(cat f)"`).
 * Claude Code's built-in removal check raises a dialog on such a target even under
 * bypassPermissions, and nobody answers a worker's dialog. A line that does not scan closed is
 * left alone (today's behaviour): bash would refuse it anyway.
 */
function rmTargetVerdict(command: string, commands: Command[], call: ToolCall): ToolkitVerdict | null {
  if (call.role !== "worker" || call.harness !== "claude") return null;
  const target = commands
    .filter((c) => c.name === "rm")
    .flatMap((c) => rmOperands(c.argv).filter((word) => c.expanding.includes(word) && !GUARDED_TARGET.test(word)))[0];
  if (target === undefined || !lineCloses(command)) return null;
  return deny("rm-target", call, `\`rm ${target}\``);
}

// --- a worker's browser session (docs/notes/2026-12-21-a-process-a-jk.md) --------------------------

const BROWSER_SESSION_GUIDANCE = `your browser session is already your run's own (${BROWSER_SESSION_VAR}=${runBrowserSession("$FLOWRYN_RUN")}, set at launch), so Flowryn stops its browser with the run; drop the assignment and run chrome-devtools-axi as it is.`;
/** Shell builtins that set or export a variable from a `NAME=value` operand. */
const VARIABLE_SETTERS = new Set(["export", "declare", "typeset", "readonly", "local"]);
/** Their flags that stop exporting the variables named: `export -n`, `declare +x`. */
const UNEXPORT_FLAG = /^(?:-[a-zA-Z]*n|\+[a-zA-Z]*x)[a-zA-Z]*$/;

/**
 * browser-session, workers only (both harnesses): a command that sets, unsets or clears the
 * chrome-devtools-axi session the launcher put in the worker's environment. A browser under any other
 * session reads as a shared helper and outlives the run (67 leaked bridge chains on 2026-12-28). Any
 * value is refused, the run's own included: there is nothing to set. Reading the variable passes.
 */
function browserSessionVerdict(line: string, commands: Command[], call: ToolCall): ToolkitVerdict | null {
  if (call.role !== "worker") return null;
  if (bareAssignments(line).includes(BROWSER_SESSION_VAR)) return deny("browser-session", call, `setting ${BROWSER_SESSION_VAR}`);
  for (const c of commands) {
    if (BROWSER_SESSION_VAR in c.assignments) return deny("browser-session", call, `setting ${BROWSER_SESSION_VAR}`);
    if (c.unsets.includes(BROWSER_SESSION_VAR)) return deny("browser-session", call, `\`env -u ${BROWSER_SESSION_VAR}\``);
    if (c.unsets.includes("*") && c.name === "chrome-devtools-axi") return deny("browser-session", call, "chrome-devtools-axi under `env -i`");
    if (VARIABLE_SETTERS.has(c.name) && c.argv.slice(1).some((w) => w.startsWith(`${BROWSER_SESSION_VAR}=`))) return deny("browser-session", call, `\`${c.name} ${BROWSER_SESSION_VAR}=…\``);
    if (VARIABLE_SETTERS.has(c.name) && c.argv.includes(BROWSER_SESSION_VAR) && c.argv.some((w) => UNEXPORT_FLAG.test(w))) return deny("browser-session", call, `un-exporting ${BROWSER_SESSION_VAR}`);
    if (c.name === "unset" && c.argv.slice(1).includes(BROWSER_SESSION_VAR)) return deny("browser-session", call, `\`unset ${BROWSER_SESSION_VAR}\``);
  }
  return null;
}

/** rm's operands: its words after the options (a `-` word before `--`; `--` ends them). */
function rmOperands(argv: string[]): string[] {
  const words = argv.slice(1);
  const end = words.indexOf("--");
  const before = end === -1 ? words : words.slice(0, end);
  const after = end === -1 ? [] : words.slice(end + 1);
  return [...before.filter((w) => !w.startsWith("-") || w === "-"), ...after];
}

// --- a leader's scope (docs/notes/2026-10-24-leader-scoping-and-vj.md) ----------------------------

/** Is `path` one of the denied paths, or inside one? With `recursive`, also: does it hold one? */
function touchesDenied(path: string, denied: readonly string[], recursive: boolean): boolean {
  const p = resolve(path);
  return denied.some((d) => isAtOrUnder(p, d) || (recursive && isUnder(d, p)));
}

/**
 * touchesDenied by a path's spelling (`..` resolved by name) or by its real path (links and `..` as the
 * file system resolves them), so a link cannot carry a call into a listed folder. Without a reader, or
 * when not even the root resolves, the spelling alone decides.
 */
function reaches(spelled: string, listed: readonly string[], recursive: boolean, reader: FolderReader | undefined): boolean {
  if (listed.length === 0) return false;
  if (touchesDenied(spelled, listed, recursive)) return true;
  const real = reader && isAbsolute(spelled) ? realPathOf(spelled, reader) : null;
  return real !== null && touchesDenied(real, listed, recursive);
}

/** The real path of `path`, or, for a path not there yet, its nearest existing parent's real path and the rest. */
function realPathOf(path: string, reader: FolderReader): string | null {
  const rest: string[] = [];
  for (let at = path; ; at = dirname(at)) {
    const real = reader.realPath(at);
    if (real !== null) return join(real, ...rest);
    if (dirname(at) === at) return null;
    rest.unshift(pathBase(at));
  }
}

function scopeActive(call: ToolCall, paths: ToolkitPaths): paths is ScopedPaths {
  return call.role === "leader" && !!paths.scopeDenied && paths.scopeDenied.length > 0;
}

type ScopedPaths = ToolkitPaths & { scopeDenied: readonly string[] };

/** Another scope's code this leader may only read (`[scopes.<id>] reads`, src/leader/scope-guard.ts). */
function readOnlyOf(paths: ScopedPaths): readonly string[] {
  return paths.scopeReadOnly ?? [];
}

/**
 * A leader's tool call on a path of another scope, or on a store of every scope's tasks; a recursive one also
 * above them. A `write` (an edit tool) is also refused on another scope's read-only code.
 */
function scopeVerdict(target: string, call: ToolCall, paths: ToolkitPaths, what: string, recursive: boolean, write: boolean): ToolkitVerdict | null {
  if (!scopeActive(call, paths)) return null;
  const path = resolvePath(target, call.cwd, paths.home);
  const spelled = spellPath(target, call.cwd, paths.home);
  if (reaches(spelled, paths.scopeDenied, recursive, paths.folderReader)) return searchDeny(call, what, recursive ? path : null, paths);
  return write && reaches(spelled, readOnlyOf(paths), recursive, paths.folderReader) ? readOnlyDeny(call, what) : null;
}

/** A Glob's pattern: an absolute, `../` or brace pattern searches outside its path. */
function globVerdict(base: string, call: ToolCall, paths: ToolkitPaths): ToolkitVerdict | null {
  if (!scopeActive(call, paths)) return null;
  const pattern = typeof call.toolInput.pattern === "string" ? call.toolInput.pattern : "";
  return globDenyVerdict(pattern, resolvePath(base, call.cwd, paths.home), call, paths, `${call.toolName} on ${pattern}`);
}

const READ_ONLY_HINT =
  "This leader may read that scope's code, never change it: use Read, Grep or Glob, or a line made only of plain reads (cat, head, tail, rg, grep, find, fd, ls, file, stat, git -C <dir> log/show/diff/status) with no redirect into a file, no $(...) and no link-following search.";

/** A write refused on another scope's read-only code. */
function readOnlyDeny(call: ToolCall, what: string): ToolkitVerdict {
  return deny("scope-paths", call, what, READ_ONLY_HINT);
}

/** A shell line refused on another scope's read-only code (at `path`): it opens with the `offender`, the part that is not a plain read. */
function notPlainReadDeny(path: string, offender: string): ToolkitVerdict {
  const rule = "scope-paths";
  return { rule, tool: TOOL_FOR[rule], reason: blocked(rule, `${offender} is not a plain read. The line reaches another scope's read-only code at ${path}. ${READ_ONLY_HINT}`) };
}

/** A scope-paths refusal; for a search from `root` (null: not a search), with the paths it may search instead. */
function searchDeny(call: ToolCall, what: string, root: string | null, paths: ScopedPaths): ToolkitVerdict {
  return deny("scope-paths", call, what, root === null ? undefined : scopeSearchHint(root, call.cwd, paths));
}

const HINT_NAMES = 8;

/**
 * For a search refused because `root` holds a denied path: `root`'s entries that neither are, sit
 * under nor hold one, by their spelled and their real path (a link into or above a denied folder is
 * left out), sorted, at most HINT_NAMES, each as a path the rule accepts as written: `./name` when
 * `root` is the call's cwd, else absolute. Nothing when `root` is itself denied (no name inside a denied
 * folder is ever read), none is left, or a read fails: the refusal then keeps its plain sentence.
 */
function scopeSearchHint(root: string, cwd: string | null, paths: ScopedPaths): string | undefined {
  const reader = paths.folderReader;
  if (!reader) return undefined;
  try {
    const denied = [...paths.scopeDenied, ...paths.scopeDenied.flatMap((d) => reader.realPath(d) ?? [])];
    const realRoot = reader.realPath(root);
    if (realRoot === null || [root, realRoot].some((p) => touchesDenied(p, denied, false))) return undefined;
    const safe = (reader.names(root) ?? [])
      .filter((name) => {
        const path = join(root, name);
        const real = reader.realPath(path);
        return real !== null && !touchesDenied(path, denied, true) && !touchesDenied(real, denied, true);
      })
      .toSorted();
    if (safe.length === 0) return undefined;
    const spell = cwd !== null && samePath(root, cwd) ? (name: string) => `./${name}` : (name: string) => join(root, name);
    const more = safe.length > HINT_NAMES ? `, …and ${safe.length - HINT_NAMES} more` : "";
    return `Search an entry that holds none of it instead: ${safe.slice(0, HINT_NAMES).map(spell).join(", ")}${more}.`;
  } catch {
    return undefined;
  }
}

const WILDCARD = /[*?[{]/;
const MAX_BRACE_ALTERNATIVES = 64;

/** A pattern with its `{a,b}` alternatives expanded, as the shell and Glob do. */
function expandBraces(pattern: string): string[] {
  const open = pattern.indexOf("{");
  if (open < 0) return [pattern];
  let depth = 0;
  const commas: number[] = [];
  for (let i = open; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "{") depth++;
    else if (ch === "}" && --depth === 0) {
      if (commas.length === 0) return [pattern];
      const prefix = pattern.slice(0, open);
      const suffix = pattern.slice(i + 1);
      const bounds = [open, ...commas, i];
      const out: string[] = [];
      for (let k = 0; k + 1 < bounds.length && out.length < MAX_BRACE_ALTERNATIVES; k++) {
        out.push(...expandBraces(prefix + pattern.slice(bounds[k]! + 1, bounds[k + 1]) + suffix));
      }
      return out.slice(0, MAX_BRACE_ALTERNATIVES);
    } else if (ch === "," && depth === 1) commas.push(i);
  }
  return [pattern];
}

/**
 * The folder through which a wildcard pattern reaches a listed path, or null: each alternative's folder
 * before its first wildcard, resolved against `base` (the base itself when the pattern names none),
 * checked as a recursive root.
 */
function wildcardRoot(pattern: string, base: string, listed: readonly string[], paths: ToolkitPaths): string | null {
  for (const { spelled, folder } of wildcardFolders(pattern, base, paths)) {
    if (reaches(spelled, listed, true, paths.folderReader)) return folder;
  }
  return null;
}

/**
 * Each `{a,b}` alternative of a wildcard pattern split at its folder before the first wildcard (the base
 * itself when it names none): that folder spelled and resolved against `base`, and the rest after it.
 */
function wildcardFolders(pattern: string, base: string, paths: ToolkitPaths): { spelled: string; folder: string; rest: string }[] {
  return expandBraces(pattern).map((alternative) => {
    const literal = alternative.split(WILDCARD)[0]!;
    const cut = literal.lastIndexOf("/") + 1;
    const prefix = literal.slice(0, cut);
    return {
      spelled: prefix ? spellPath(prefix, base, paths.home) : base,
      folder: prefix ? resolvePath(prefix, base, paths.home) : base,
      rest: alternative.slice(cut),
    };
  });
}

/** How far globLinkRoot walks a glob's folders: names read, and levels below the folder before its first wildcard. */
const GLOB_WALK_ENTRIES = 4096;
const GLOB_WALK_LEVELS = 16;

class GlobTooBig extends Error {}

/**
 * The first match of a glob, whole or part way, that `hits` (told whether the glob ends there), with the
 * folder it was matched in; null when none does. The scope-paths rule asks it for matches that could pass a
 * link into a denied path. Throws GlobTooBig past the walk's bound (scope-paths then fails closed). Each alternative's parts after its folder
 * before the first wildcard (wildcardFolders) are expanded through the folder reader one level at a time:
 * a literal part names its path, a wildcard part the entries it matches, and `**` the folder and every
 * entry below it (a `**` the shell reads as `*` matches links too), descending into folders that are neither
 * links, dot folders, `node_modules` nor `.git` (GLOB_WALK_SKIPPED), and continuing later parts in neither of
 * the last two: `own/*` + `/notes/report.md` with `own/x` linking to a task folder hits at `own/x`.
 * Without a reader, null: the spelling alone was checked (wildcardRoot).
 */
function globLinkRoot(pattern: string, base: string, hits: (match: string, last: boolean) => boolean, paths: ToolkitPaths): { folder: string; match: string } | null {
  const reader = paths.folderReader;
  if (!reader) return null;
  const walk = { reader, entries: 0 };
  for (const { spelled, rest } of wildcardFolders(pattern, base, paths)) {
    const parts = rest.split("/").filter((part) => part !== "");
    if (parts.length > GLOB_WALK_LEVELS) throw new GlobTooBig();
    let folders = [spelled];
    for (const [i, part] of parts.entries()) {
      const next: string[] = [];
      for (const folder of folders) {
        for (const match of globPartMatches(folder, part, walk)) {
          if (hits(match, i === parts.length - 1)) return { folder, match };
          if (part !== "**" || match === folder || !GLOB_WALK_SKIPPED.has(pathBase(match))) next.push(match);
        }
      }
      folders = next;
    }
  }
  return null;
}

/** The paths one glob part matches in `folder`, as globLinkRoot walks them; throws GlobTooBig past the bound. */
function globPartMatches(folder: string, part: string, walk: GlobWalk): string[] {
  if (!WILDCARD.test(part)) {
    const path = entryPath(folder, part);
    return walk.reader.realPath(path) === null ? [] : [path];
  }
  if (part === "**") return foldersBelow(folder, walk, 0);
  const matcher = partMatcher(part);
  return listGlobFolder(folder, walk)
    .filter((name) => matcher(name))
    .map((name) => entryPath(folder, name));
}

type GlobWalk = { reader: FolderReader; entries: number };

/** An entry of a folder as spelled: no `..` resolved by name (a `..` after a link leaves the link's target). */
function entryPath(folder: string, name: string): string {
  return folder.endsWith("/") ? `${folder}${name}` : `${folder}/${name}`;
}

/**
 * `folder` and every entry below it, links, dot entries and skipped ones included, as `**` matches them; it
 * descends only into folders that are neither a link, named with a leading dot nor skipped.
 */
function foldersBelow(folder: string, walk: GlobWalk, level: number): string[] {
  if (level > GLOB_WALK_LEVELS) throw new GlobTooBig();
  const real = walk.reader.realPath(folder);
  if (real === null) return [];
  const entries = listGlobFolder(folder, walk).map((name) => ({ name, path: entryPath(folder, name) }));
  const descended = entries.filter(
    ({ name, path }) => !name.startsWith(".") && !GLOB_WALK_SKIPPED.has(name) && walk.reader.realPath(path) === join(real, name),
  );
  return [folder, ...entries.map(({ path }) => path), ...descended.flatMap(({ path }) => foldersBelow(path, walk, level + 1).slice(1))];
}

/** Folders `**` neither descends into nor continues a glob's later parts in; the entry itself is still checked. */
const GLOB_WALK_SKIPPED = new Set(["node_modules", ".git"]);

/** A folder's entry names, counted against the walk's bound; none when it is not a folder or cannot be read. */
function listGlobFolder(folder: string, walk: GlobWalk): string[] {
  const names = walk.reader.names(folder) ?? [];
  walk.entries += names.length;
  if (walk.entries > GLOB_WALK_ENTRIES) throw new GlobTooBig();
  return names;
}

/** Whether a name matches one glob part; a part the glob compiler refuses matches every name, so its matches are all checked. */
function partMatcher(part: string): (name: string) => boolean {
  try {
    const re = compileGlob(part);
    return (name) => re.test(name);
  } catch {
    return () => true;
  }
}

/** A glob refused because its walk passed the bound: it is not checked, so it is not run. */
function globTooBigDeny(call: ToolCall, what: string): ToolkitVerdict {
  return deny(
    "scope-paths",
    call,
    what,
    `The glob matches more than ${GLOB_WALK_ENTRIES} entries or ${GLOB_WALK_LEVELS} folder levels, too many to check for a link into another scope's folder: name the folder it should search.`,
  );
}

/**
 * A wildcard pattern refused for a denied path, or null: when the folder before an alternative's first
 * wildcard reaches one (wildcardRoot), or when its matches could pass a link into one (globLinkRoot).
 */
function globDenyVerdict(pattern: string, base: string, call: ToolCall, paths: ScopedPaths, what: string): ToolkitVerdict | null {
  const denied = paths.scopeDenied;
  const root = wildcardRoot(pattern, base, denied, paths);
  if (root !== null) return searchDeny(call, what, root, paths);
  try {
    const link = globLinkRoot(pattern, base, (match) => reaches(match, denied, true, paths.folderReader), paths);
    return link === null ? null : searchDeny(call, what, link.folder, paths);
  } catch (error) {
    if (error instanceof GlobTooBig) return globTooBigDeny(call, what);
    throw error;
  }
}

/** A shell word as a path: anything but a flag, with a `--flag=` or `VAR=` prefix dropped. */
function pathWord(word: string): string | null {
  const value = word.includes("=") && !word.startsWith("/") ? word.slice(word.indexOf("=") + 1) : word;
  return value.length === 0 || value.startsWith("-") ? null : value;
}

const ALWAYS_RECURSIVE = new Set(["rg", "find", "fd", "tree", "ag", "ack"]);
const GREPS = new Set(["grep", "egrep", "fgrep"]);

/** Does this command read everything under its folders (with none named, under the cwd)? */
function recursiveCommand(c: Command): boolean {
  const flags = c.argv.slice(1).filter((a) => a.startsWith("-"));
  if (ALWAYS_RECURSIVE.has(c.name)) return true;
  if (GREPS.has(c.name)) return flags.some((f) => f === "--recursive" || f === "--dereference-recursive" || (/^-[^-]/.test(f) && /[rR]/.test(f)));
  if (c.name === "ls") return flags.some((f) => f === "--recursive" || (/^-[^-]/.test(f) && f.includes("R")));
  return false;
}

/** A grep or rg command's arguments split by its spec, or null for another command or arguments the spec cannot read for sure. */
function searchArgs(c: Command): FilterArgs | null {
  const spec = SEARCH_FILTERS[c.name];
  const parsed = spec ? parseFilterArgs(spec, c.argv.slice(1)) : null;
  return parsed?.unsure ? null : parsed;
}

/**
 * The argv indexes of a grep or rg pattern, read by the same parser as its known-safe check
 * (SEARCH_FILTERS): each `-e`/`--regexp` value, or else the first operand. With a flag that reads
 * a file or runs a program (`-f`, `--ignore-file`, `--pre`), or a long flag it does not know that may
 * take the next word (`--include-from`), none is skipped, so every word is checked.
 * A shell wildcard word is never a pattern: the shell expands it into names first.
 */
function searchPatterns(c: Command): Set<number> {
  const parsed = searchArgs(c);
  if (!parsed) return new Set();
  const at = [...parsed.patternValueAt, ...parsed.operandAt.slice(0, parsed.patternCount)].map((i) => i + 1);
  return new Set(at.filter((i) => !c.globs.includes(c.argv[i]!)));
}

/** A word that plainly names a folder rather than a pattern. */
function looksLikePath(word: string): boolean {
  return word === "." || word === ".." || word.includes("/") || word.startsWith("~");
}

/** The words of a command that may name a path: a spelled-out program, its arguments but the search `patterns`, redirect targets and assigned values. */
function commandWords(c: Command, patterns: ReadonlySet<number>): string[] {
  return [...c.argv.filter((w, i) => (i > 0 || w.includes("/")) && !patterns.has(i)), ...c.redirects.map((r) => r.target), ...Object.values(c.assignments)];
}

/** Searches that read a pipe instead of the cwd when they name no path (GNU and BSD `grep -r` read the cwd all the same). */
const PIPE_SEARCHES = new Set(["rg", "ag", "ack"]);

type ReadsCwd = (c: Command, operands: readonly string[]) => boolean;

/** The scope-paths rule's reading: a recursive command may read the cwd unless an operand plainly names a path. */
const mayReadCwd: ReadsCwd = (_c, operands) => !operands.some(looksLikePath);

/**
 * The signal-key rule's closer reading, since it holds for every agent in any folder: a grep or rg reads
 * the cwd when no operand follows its pattern; any other command, or one whose arguments are not read for
 * sure, when no operand plainly names a path. Never one that reads its pipe; ag and ack count as reading it
 * only without flags, since some of theirs take a list of files from it.
 */
const searchesCwd: ReadsCwd = (c, operands) => {
  const parsed = searchArgs(c);
  const namesPath = parsed ? parsed.operandAt.length > parsed.patternCount : !mayReadCwd(c, operands);
  if (namesPath) return false;
  const piped = (c.pipedOpaque || c.stdin !== "") && !c.viaXargs;
  return !(piped && PIPE_SEARCHES.has(c.name) && (parsed !== null || operands.length === c.argv.length - 1));
};

/** The folders a recursive command reads everything under: its operands, and the cwd when `readsCwd` says so; none for any other command. */
function recursiveRoots(c: Command, patterns: ReadonlySet<number>, readsCwd: ReadsCwd): string[] {
  if (!recursiveCommand(c)) return [];
  const operands = c.argv.filter((a, i) => i > 0 && !a.startsWith("-") && !patterns.has(i));
  return readsCwd(c, operands) ? [...operands, "."] : operands;
}

/**
 * The scope-paths rule for a shell line: any argument, redirect or tasks-axi file a command names,
 * each resolved against the folder the line's `cd`s have reached, and a recursive command's roots.
 * A line that reaches another scope's read-only code (by those, or by running in it) passes only when
 * it is made of plain reads (notPlainRead).
 */
function scopeShellVerdict(line: string, commands: Command[], call: ToolCall, paths: ToolkitPaths): ToolkitVerdict | null {
  if (!scopeActive(call, paths)) return null;
  const { folderReader: reader, scopeDenied: denied } = paths;
  const readOnly = readOnlyOf(paths);
  // Spelled, not resolved: a `..` after a `cd` through a link leaves the link's target, as the shell's own reads do.
  let cwd = call.cwd;
  const at = (path: string) => resolvePath(path, cwd, paths.home);
  const spell = (path: string) => spellPath(path, cwd, paths.home);
  let readOnlyHit: string | null = null;
  for (const c of commands) {
    if (cwd !== null && reaches(cwd, readOnly, false, reader)) readOnlyHit ??= at(".");
    const patterns = searchPatterns(c);
    for (const word of commandWords(c, patterns)) {
      const path = pathWord(word);
      if (!path) continue;
      const what = `\`${c.argv[0]}\` on ${path}`;
      if (reaches(spell(path), denied, false, reader)) return searchDeny(call, what, null, paths);
      const glob = c.globs.includes(word);
      const globDeny = glob ? globDenyVerdict(path, cwd ?? ".", call, paths, what) : null;
      if (globDeny !== null) return globDeny;
      const onReadOnly = reaches(spell(path), readOnly, false, reader) || (glob && wildcardRoot(path, cwd ?? ".", readOnly, paths) !== null);
      if (!onReadOnly) continue;
      readOnlyHit ??= at(path);
    }
    const roots = recursiveRoots(c, patterns, mayReadCwd);
    const root = roots.find((r) => reaches(spell(r), denied, true, reader));
    if (root !== undefined) return searchDeny(call, `\`${c.argv[0]}\` under ${at(root)}`, at(root), paths);
    const readable = roots.find((r) => reaches(spell(r), readOnly, true, reader));
    if (readable !== undefined) readOnlyHit ??= at(readable);
    // tasks-axi reads backlog.md in its cwd (or TASKS_AXI_FILE) without naming it.
    if (c.name === "tasks-axi") {
      const file = c.assignments.TASKS_AXI_FILE ?? paths.tasksAxiFile ?? "backlog.md";
      if (!c.argv.includes("--file") && !c.argv.some((a) => a.startsWith("--file=")) && reaches(spell(file), denied, false, reader)) {
        return deny("scope-paths", call, "`tasks-axi` on Flowryn's backlog");
      }
    }
    const dest = cdDestination(c);
    if (dest !== null) cwd = spell(dest);
  }
  if (readOnlyHit === null) return null;
  const offender = notPlainRead(line, paths);
  return offender === null ? null : notPlainReadDeny(readOnlyHit, offender);
}

type SafeCommandName = keyof typeof SAFE_COMMANDS;

/**
 * The known-safe commands that only read files: the commands a line on read-only code may run (the type
 * keeps each in SAFE_COMMANDS). A glob stands only where its check names a file (withFiles).
 */
const READ_ONLY_COMMANDS: ReadonlySet<string> = new Set<SafeCommandName>(["cat", "head", "tail", "wc", "cut", "sort", "uniq", "tr", "sed", "jq", "rg", "grep", "ls", "find", "fd", "file", "stat", "git"]);

/** Enough for a command with two absolute paths; a heredoc or a long script is cut. */
const OFFENDER_CHARS = 200;

/**
 * The first part of a line that is not a plain read, named for the refusal; null when the line is made
 * only of plain reads: `cd`s, and READ_ONLY_COMMANDS in the shapes the leader-prompt rule's own check
 * (safeCommand) accepts, with any folder allowed (where a path lies is the scope check's job), git only
 * for its reads, and no search that follows links; joined by `&&`, `||`, `;`, `|` or a newline, with no
 * substitution, background job or subshell. Anything else (a write redirect, xargs, a build, an unknown
 * flag) refuses the whole line, so a read cannot feed a write.
 */
function notPlainRead(line: string, paths: ToolkitPaths): string | null {
  const { raw, nested, operators } = rawCommands(line);
  if (nested.length > 0) return `a substitution or subshell (${quoteOffender(nested[0]!)})`;
  const operator = operators.find((op) => !SAFE_OPERATORS.has(op));
  if (operator !== undefined) return `the ${quoteOffender(operator)} operator`;
  const command = raw.find((c) => !plainCd(c) && !plainRead(c, paths));
  return command === undefined ? null : quoteOffender([...command.words, ...command.redirects.map((r) => `${r.op} ${r.target}`)].join(" "));
}

function quoteOffender(text: string): string {
  const short = text.length > OFFENDER_CHARS ? `${text.slice(0, OFFENDER_CHARS)}…` : text;
  return `\`${short.trim()}\``;
}

function plainRead(c: RawCommand, paths: ToolkitPaths): boolean {
  const [name, ...args] = c.words;
  if (name === undefined || !READ_ONLY_COMMANDS.has(name) || followsLinks(name, args)) return false;
  if (name === "git" && !GIT_READS.has(gitSubcommand(args)?.sub ?? "")) return false;
  return safeCommand(c, { inRoot: () => true, piped: c.pipedOpaque || c.stdin !== "", fileGlobs: new Set(c.globs.filter(flagFreeGlob)) }, paths);
}

/** `cd <dir>` or `pushd <dir>` with one literal operand and no redirect: it reads and writes nothing. */
function plainCd(c: RawCommand): boolean {
  return (c.words[0] === "cd" || c.words[0] === "pushd") && c.words.length === 2 && !c.words[1]!.startsWith("-") && c.redirects.length === 0 && literalWords(c);
}

/** A search that follows links into the folders below it: rg or fd -L, grep -R/-S/-O (GNU and BSD), find -L/-H/-follow, ls -L. */
function followsLinks(name: string, args: readonly string[]): boolean {
  const flags = args.filter((a) => a.startsWith("-"));
  const short = (letters: string) => flags.some((f) => /^-[^-]/.test(f) && [...letters].some((l) => f.includes(l)));
  switch (name) {
    case "rg":
    case "fd":
      return short("L") || flags.includes("--follow");
    case "grep":
      return short("RSO") || flags.includes("--dereference-recursive");
    case "ls":
      return short("L") || flags.includes("--dereference");
    case "find":
      return flags.some((f) => f === "-L" || f === "-H" || f === "-follow");
    default:
      return false;
  }
}

// --- a leader's known-safe shell calls (docs/notes/2026-12-09-a-leader-s-cp.md) -------------------

/** The user's own Claude permissions, read by the hook, so a leader-prompt denial never overrides what they allow. */
export interface UserAllows {
  /** The insides of their `Bash(...)` allow rules (`git log:*`); `*` for a bare `Bash`. */
  bashRules: readonly string[];
  /** Their `permissions.additionalDirectories`, as real paths. */
  directories: readonly string[];
}

/** What the leader-prompt rule reads beyond the call itself, gathered by the hook process. */
export interface LeaderFacts {
  /** Real paths of the known folders: every registered project's checkout and Flowryn's home. */
  roots: readonly string[];
  /** A path's real path (symlinks and `..` resolved), or null when it does not resolve. */
  realpath(path: string): string | null;
  /** Null when a settings file could not be read: the rule cannot tell what the user allows, so it denies nothing. */
  userAllows: UserAllows | null;
  /** `flowryn away` is on (awayFlagOn), read only for a line shaped as the away gate pass. Absent: not away. */
  userAway?: () => boolean;
}

/** leaderAllow's answer: its reason, and whether it holds only once the daemon answered the call without a permission of its own. */
export interface LeaderAllowance {
  reason: string;
  /**
   * The away gate pass: the daemon's PreToolUse asks unless the gate is the leader's to judge
   * (leaderAwayGate, src/leader/hooks.ts), so the allow stands only on its answer. Down or slow, no allow.
   */
  needsDaemon: boolean;
}

const LEADER_PROMPT_GUIDANCE =
  "a cd outside Flowryn's known folders (the registered projects and Flowryn's home) stops on a permission prompt nobody answers while the user is away. Run it without the cd: git -C <dir> ... for git, the absolute path for a read, tasks-axi --file <dir>/backlog.md for a backlog. A folder you read often can be registered as a project (flowryn project add).";

/** The list operators a known-safe line may hold: no `&`, `|&` or subshell. */
const SAFE_OPERATORS = new Set(["&&", "||", ";", "|", "\n"]);
const ASSIGNMENT_WORD = /^[A-Za-z_][A-Za-z0-9_]*=/;

/** A path at or inside one of the roots (both real paths). */
function within(path: string, roots: readonly string[]): boolean {
  return roots.some((root) => isAtOrUnder(path, root));
}

/** The only expansion a known-safe word may hold: a leading `$HOME/`, which resolvePath reads. */
function homePathWord(word: string): boolean {
  return (word.startsWith("$HOME/") || word.startsWith("${HOME}/")) && !word.slice(1).includes("$");
}

const NO_GLOBS: ReadonlySet<string> = new Set();

/**
 * No expansion but `$HOME/`, and no glob but those in fileGlobs: the words the shell runs are the words
 * checked, or (for a glob) words of the same role whose first character is the glob's own.
 */
function literalWords(c: RawCommand, fileGlobs = NO_GLOBS): boolean {
  return c.globs.every((g) => fileGlobs.has(g)) && c.expanding.every(homePathWord);
}

/**
 * A glob none of whose expansions can be a flag: its first character is literal and no `-` (`box/*.go`, `a*`).
 * One opening with a wildcard or brace (`*`, `-*`, `{a,b}`) may expand to a file named `--pre=x`.
 */
function flagFreeGlob(word: string): boolean {
  return !/^[-*?[{]/.test(word);
}

interface SafeContext {
  /** Is this path, resolved against the effective cwd and real-pathed, inside a known folder? */
  inRoot(path: string): boolean;
  /** Does this command read stdin from the line (a pipe, a heredoc)? */
  piped: boolean;
  /**
   * The command's flag-free globs, allowed only where it reads files (the plain-read path); empty for a
   * leader's known-safe line, whose words must all be literal. safeCommand refuses one anywhere else.
   */
  fileGlobs: ReadonlySet<string>;
}

/**
 * Every glob in args stands at one of the `files` indices. Its expansion's extra words then land where
 * more files are read; anywhere else they could shift a later word's role (`sed -l 1* …` makes a file
 * name the script, `git -C a* log` the subcommand).
 */
function globsOnlyAsFiles(args: readonly string[], fileGlobs: ReadonlySet<string>, files: ReadonlySet<number>): boolean {
  return args.every((a, i) => !fileGlobs.has(a) || files.has(i));
}

function claudeLeaderBash(call: ToolCall): boolean {
  return call.role === "leader" && call.harness === "claude" && SHELL_TOOLS.has(call.toolName.toLowerCase());
}

/** A leader line's commands, with its leading `cd <dir>` taken off; null when the line cannot be known-safe. */
function leaderLine(command: string, call: ToolCall): { cdWord: string | null; commands: RawCommand[] } | null {
  if (!claudeLeaderBash(call)) return null;
  // Merges, approvals, gate passes, captain answers and hook verbs keep their own path (the daemon's ask, static asks); awayGatePass is the one exception.
  if (LEADER_SHELL_GATE.test(command)) return null;
  const { raw, nested, operators } = rawCommands(command);
  if (raw.length === 0 || nested.length > 0 || operators.some((op) => !SAFE_OPERATORS.has(op))) return null;
  const first = raw[0]!;
  if (first.words[0] !== "cd") return { cdWord: null, commands: raw };
  if (!plainCd(first)) return null;
  return { cdWord: first.words[1]!, commands: raw.slice(1) };
}

function contextFor(cwd: string | null, roots: readonly string[], facts: LeaderFacts, paths: ToolkitPaths) {
  return (c: RawCommand): SafeContext => ({
    inRoot(path: string): boolean {
      const resolved = resolvePath(path, cwd, paths.home);
      if (!isAbsolute(resolved)) return false;
      const real = facts.realpath(resolved);
      return real !== null && within(real, roots);
    },
    piped: c.pipedOpaque || c.stdin !== "",
    fileGlobs: NO_GLOBS,
  });
}

/** Is this one command a known-safe shape (the table in docs/notes/2026-12-09-a-leader-s-cp.md)? */
function safeCommand(c: RawCommand, ctx: SafeContext, paths: ToolkitPaths): boolean {
  const argv0 = c.words[0];
  if (argv0 === undefined || ASSIGNMENT_WORD.test(argv0) || argv0.includes("/") || !literalWords(c, ctx.fileGlobs)) return false;
  for (const r of c.redirects) {
    if (r.op === "<") {
      if (!ctx.inRoot(r.target)) return false;
    } else if (!(WRITE_REDIRECTS.has(r.op) && r.target === "/dev/null")) return false;
  }
  // Own keys only: `toString` or `constructor` is no command of the table.
  const check: SafeCheck | undefined = Object.hasOwn(SAFE_COMMANDS, argv0) ? SAFE_COMMANDS[argv0 as SafeCommandName] : undefined;
  if (check === undefined) return false;
  const args = c.words.slice(1);
  // A check that names no file positions takes no glob.
  return globsOnlyAsFiles(args, ctx.fileGlobs, check.files?.(args) ?? NO_FILES) && check(args, ctx, paths);
}

const NO_FILES: ReadonlySet<number> = new Set();

/** A check that also names the indices of the arguments it reads as files: the only places safeCommand lets a glob stand. */
function withFiles(check: SafeCheck, files: (args: readonly string[]) => ReadonlySet<number>): SafeCheck {
  return Object.assign(check, { files });
}

const WRITE_REDIRECTS = new Set([">", ">>", ">|", "&>", "&>>"]);
const HELP_WORDS = new Set(["--help", "-h", "help"]);
const GH_AXI_READS = new Set(["view", "list", "status", "checks", "diff"]);
const JIRA_AXI_READS = new Set(["view", "list", "search", "get"]);
const SQLITE_AXI_READS = new Set(["tables", "schema", "sample", "query"]);

/** `<tool> <group> <read verb> ...`, the tool bare, or its help. */
function axiRead(reads: ReadonlySet<string>) {
  return (args: string[]): boolean => args.length === 0 || HELP_WORDS.has(args[0]!) || (!args[0]!.startsWith("-") && reads.has(args[1] ?? ""));
}

type SafeCheck = ((args: string[], ctx: SafeContext, paths: ToolkitPaths) => boolean) & {
  /** The indices of the arguments read as files (withFiles); absent, the command takes no glob. */
  files?: (args: readonly string[]) => ReadonlySet<number>;
};

/** The flags parseArgv (src/cli/argv.ts) accepts anywhere, before or between the verb words. */
const FLOWRYN_GLOBAL_FLAGS = new Set(["--json", "--help", "-h"]);
/** Verbs that need the user or belong to the harness (as LEADER_SHELL_GATE), and cleanup, which may discard work. */
const FLOWRYN_UNSAFE_VERBS = new Set(["merge", "approve", "hook", "cleanup", "gate pass", "leader repin"]);

/** Any flowryn verb but the unsafe ones, read from the verb words parseArgv would match. */
function flowrynSafe(args: string[]): boolean {
  const verbWords: string[] = [];
  for (const a of args) {
    if (FLOWRYN_GLOBAL_FLAGS.has(a)) continue;
    if (a.startsWith("-")) break;
    verbWords.push(a);
  }
  if (verbWords[0] === "decide" && args.some((a) => a.includes("captain"))) return false;
  return !FLOWRYN_UNSAFE_VERBS.has(verbWords[0] ?? "") && !FLOWRYN_UNSAFE_VERBS.has(verbWords.slice(0, 2).join(" "));
}

const RG_FILTER: FilterSpec = {
  valued: ["-e", "--regexp", "-g", "--glob", "--iglob", "-t", "--type", "-T", "--type-not", "-m", "--max-count", "-A", "-B", "-C", "--after-context", "--before-context", "--context", "-M", "--max-columns", "-j", "--threads", "--sort", "--sortr", "--color", "--colors", "-E", "--encoding", "-d", "--max-depth", "--max-filesize", "-r", "--replace", "--type-add", "--path-separator"],
  // --pre, --hostname-bin and -z run other programs; -f and --ignore-file read a file of patterns.
  never: ["--pre", "--pre-glob", "--hostname-bin", "-f", "--file", "--ignore-file", "-z", "--search-zip"],
  bare: ["--hidden", "--heading", "--no-heading", "--no-ignore", "--no-ignore-vcs", "--no-ignore-parent", "--no-ignore-dot", "--no-ignore-global", "--no-ignore-exclude", "--no-ignore-files", "--no-require-git", "--ignore-case", "--case-sensitive", "--smart-case", "--fixed-strings", "--word-regexp", "--line-regexp", "--invert-match", "--count", "--count-matches", "--files-with-matches", "--files-without-match", "--files", "--type-list", "--line-number", "--no-line-number", "--column", "--no-column", "--with-filename", "--no-filename", "--only-matching", "--quiet", "--follow", "--multiline", "--multiline-dotall", "--pcre2", "--json", "--vimgrep", "--null", "--null-data", "--text", "--binary", "--trim", "--unrestricted", "--stats", "--sort-files", "--no-messages", "--passthru", "--byte-offset", "--crlf", "--one-file-system", "--pretty", "--no-config", "--glob-case-insensitive", "--version", "--help"],
  patternFlags: ["-e", "--regexp"],
  patterns: (flags) => (flags.includes("--files") || flags.includes("--type-list") ? 0 : 1),
  cwdDefault: () => true,
};

const GREP_FILTER: FilterSpec = {
  valued: ["-e", "--regexp", "-m", "--max-count", "-A", "-B", "-C", "--after-context", "--before-context", "--include", "--exclude", "--exclude-dir", "-d", "--directories", "-D", "--devices", "--label", "--binary-files"],
  // -f and --exclude-from read a file of patterns. --color, --colour, ugrep's --group-separator and BSD's --context take a value only after `=`.
  never: ["-f", "--file", "--exclude-from"],
  bare: ["--extended-regexp", "--fixed-strings", "--basic-regexp", "--perl-regexp", "--ignore-case", "--no-ignore-case", "--invert-match", "--word-regexp", "--line-regexp", "--count", "--files-with-matches", "--files-without-match", "--only-matching", "--quiet", "--silent", "--no-messages", "--byte-offset", "--with-filename", "--no-filename", "--line-number", "--null", "--null-data", "--text", "--recursive", "--dereference-recursive", "--initial-tab", "--line-buffered", "--group-separator", "--color", "--colour", "--version", "--help"],
  abbreviates: true,
  patternFlags: ["-e", "--regexp"],
  patterns: () => 1,
  cwdDefault: (flags) => flags.some((f) => f === "--recursive" || f === "--dereference-recursive" || /^-[^-]*[rR]/.test(f)),
};

/** The searches whose pattern the scope-paths rule skips (searchPatterns). */
const SEARCH_FILTERS: Record<string, FilterSpec> = { rg: RG_FILTER, grep: GREP_FILTER, egrep: GREP_FILTER, fgrep: GREP_FILTER };

const SAFE_COMMANDS = {
  flowryn: flowrynSafe,
  git: withFiles(gitSafe, gitRestAt),
  "tasks-axi": tasksAxiSafe,
  "gh-axi": axiRead(GH_AXI_READS),
  "jira-axi": axiRead(JIRA_AXI_READS),
  "sqlite-axi": sqliteAxiSafe,
  docker: (args) => args[0] === "stats" || args[0] === "ps",
  sysctl: (args) => !args.some((a) => a.includes("=") || /^-[a-zA-Z]*w/.test(a)),
  ps: () => true,
  df: () => true,
  // Its other flags allocate memory or wait.
  memory_pressure: (args) => args.length === 0 || (args.length === 1 && args[0] === "-Q"),
  echo: () => true,
  pwd: () => true,
  rg: filterSafe(RG_FILTER),
  grep: filterSafe(GREP_FILTER),
  sed: filterSafe({
    valued: ["-e", "--expression", "-l", "--line-length"],
    never: ["-f", "--file"],
    abbreviates: true,
    patternFlags: ["-e", "--expression"],
    patterns: () => 1,
    flagsSafe: (flags) => !flags.some((f) => editsInPlace("sed", f)),
    scriptsSafe: (scripts) => scripts.every(sedScriptReadOnly),
  }),
  jq: filterSafe({
    valued: ["--indent"],
    pairs: ["--arg", "--argjson"],
    // -f, --rawfile and --slurpfile read other files; -L loads modules; --args takes the rest as strings.
    never: ["-f", "--from-file", "--rawfile", "--slurpfile", "-L", "--library-path", "--args", "--jsonargs"],
    patterns: () => 1,
  }),
  head: filterSafe({ valued: ["-n", "-c", "--lines", "--bytes"] }),
  tail: filterSafe({ valued: ["-n", "-c", "-b", "--lines", "--bytes", "-s", "--sleep-interval", "--pid"] }),
  wc: filterSafe({}),
  cat: filterSafe({}),
  cut: filterSafe({ valued: ["-d", "-f", "-c", "-b", "--delimiter", "--fields", "--characters", "--bytes", "--output-delimiter"] }),
  // -o writes its output to a file; --compress-program runs one.
  // -T writes its temporary files into the folder it names.
  sort: filterSafe({ valued: ["-t", "-k", "-S", "--field-separator", "--key", "--buffer-size", "--parallel"], never: ["-o", "--output", "--files0-from", "--compress-program", "-T", "--temporary-directory"], abbreviates: true }),
  // A second operand is uniq's output file.
  uniq: filterSafe({ valued: ["-f", "-s", "-w", "--skip-fields", "--skip-chars", "--check-chars"], maxFiles: 1 }),
  // tr's operands are character sets; it reads stdin only.
  tr: () => true,
  ls: filterSafe({ cwdDefault: () => true }),
  // -C/--compile writes a magic file; -m/-M/--magic-file and -f/--files-from read files that are no operand;
  // -p/--preserve-date sets file times; -z/-Z/--uncompress may run a decompressor.
  file: filterSafe({
    valued: ["-e", "-F", "-P", "--exclude", "--exclude-quiet", "--separator", "--parameter"],
    never: ["-C", "--compile", "-m", "-M", "--magic-file", "-f", "--files-from", "-p", "--preserve-date", "-z", "-Z", "--uncompress", "--uncompress-noreport"],
    bare: ["--brief", "--checking-printout", "--debug", "--extension", "--mime", "--mime-type", "--mime-encoding", "--keep-going", "--list", "--dereference", "--no-dereference", "--no-buffer", "--no-pad", "--print0", "--raw", "--special-files", "--apple", "--help", "--version"],
    abbreviates: true,
  }),
  // BSD stat's -f and -t take a format; GNU's -c, --format and --printf do.
  stat: filterSafe({
    valued: ["-f", "-t", "-c", "--format", "--printf"],
    bare: ["--dereference", "--file-system", "--terse", "--help", "--version"],
  }),
  find: withFiles(findSafe, (args) => new Set(findParts(args).startAt)),
  fd: filterSafe({
    valued: ["--and", "-d", "--max-depth", "--min-depth", "--exact-depth", "-E", "--exclude", "-t", "--type", "-e", "--extension", "-S", "--size", "--changed-within", "--change-newer-than", "--newer", "--changed-after", "--changed-before", "--change-older-than", "--older", "-o", "--owner", "--format", "--batch-size", "-c", "--color", "--ignore-contain", "-j", "--threads", "--max-results", "--path-separator"],
    // -x/-X run a program per match; --ignore-file reads one; -C, --base-directory and --search-path name folders the operands do not.
    never: ["-x", "--exec", "-X", "--exec-batch", "--ignore-file", "-C", "--base-directory", "--search-path"],
    bare: ["--hidden", "--no-ignore", "--no-ignore-vcs", "--no-require-git", "--no-ignore-parent", "--unrestricted", "--case-sensitive", "--ignore-case", "--glob", "--regex", "--fixed-strings", "--exact", "--absolute-path", "--list-details", "--follow", "--full-path", "--print0", "--prune", "--quiet", "--show-errors", "--one-file-system", "--strip-cwd-prefix", "--hyperlink", "--help", "--version"],
    patterns: () => 1,
    cwdDefault: () => true,
  }),
} satisfies Record<string, SafeCheck>;

/** find's primaries that only test or print, and how many words each takes; anything else (-exec, -delete, -fprint, -ok, ...) is refused. */
const FIND_PRIMARIES: Record<string, number> = {
  ...Object.fromEntries(["-name", "-iname", "-path", "-ipath", "-wholename", "-iwholename", "-regex", "-iregex", "-lname", "-ilname", "-type", "-xtype", "-maxdepth", "-mindepth", "-size", "-mtime", "-mmin", "-atime", "-amin", "-ctime", "-cmin", "-perm", "-user", "-group", "-uid", "-gid", "-links", "-inum"].map((p) => [p, 1])),
  ...Object.fromEntries(["-empty", "-print", "-print0", "-ls", "-prune", "-depth", "-d", "-not", "-a", "-and", "-o", "-or", "!", "(", ")", "-true", "-false", "-xdev", "-mount", "-nouser", "-nogroup", "-readable", "-writable", "-executable"].map((p) => [p, 0])),
  // A file whose time is compared: read, so it must be in a known folder too.
  "-newer": 1,
};

/** `find [-H|-L|-P|-E|-X|-s|-x] [path...] [listed primaries]`: start paths and a -newer file in known folders. */
function findSafe(args: string[], ctx: SafeContext): boolean {
  const { startAt, primariesAt } = findParts(args);
  const starts = startAt.map((k) => args[k]!);
  for (let i = primariesAt; i < args.length; i++) {
    const takes = FIND_PRIMARIES[args[i]!];
    if (takes === undefined || args[i + takes] === undefined) return false;
    if (args[i] === "-newer" && !ctx.inRoot(args[i + 1]!)) return false;
    i += takes;
  }
  return starts.length === 0 ? ctx.inRoot(".") : starts.every((s) => ctx.inRoot(s));
}

/** find's start paths (their indices) and where its primaries begin, past its leading options. */
function findParts(args: readonly string[]): { startAt: number[]; primariesAt: number } {
  let i = 0;
  while (i < args.length && /^-[HLPEXsx]$/.test(args[i]!)) i++;
  const startAt: number[] = [];
  for (; i < args.length && !args[i]!.startsWith("-") && args[i] !== "!" && args[i] !== "("; i++) startAt.push(i);
  return { startAt, primariesAt: i };
}

interface FilterSpec {
  /** Flags whose value is the next word. */
  valued?: readonly string[];
  /** Flags whose value is the next two words (jq's --arg name value). */
  pairs?: readonly string[];
  /** Long flags that take no value; with this list, a long flag in none of them and without `=` makes the parse unsure. */
  bare?: readonly string[];
  /** Flags that write or run a program; a short one is refused anywhere in a cluster before a valued letter (`sort -uo out`). */
  never?: readonly string[];
  /** Flags whose value is the pattern or script; when one is given, no operand is. */
  patternFlags?: readonly string[];
  /** How many leading operands are the pattern, filter or script, not files. */
  patterns?: (flags: readonly string[]) => number;
  /** Does the command read the cwd when it names no file and reads no pipe? */
  cwdDefault?: (flags: readonly string[]) => boolean;
  maxFiles?: number;
  /** Its parser (getopt_long) takes a unique prefix of a long flag (`sort --outp=x`); jq and rg match exactly. */
  abbreviates?: boolean;
  flagsSafe?: (flags: readonly string[]) => boolean;
  /** Checks the scripts: the pattern flags' values and the pattern operands. */
  scriptsSafe?: (scripts: readonly string[]) => boolean;
}

/** A filter's arguments as its spec reads them. */
interface FilterArgs {
  flags: string[];
  patternValues: string[];
  /** The index in args of the word holding each pattern value (`-e x`'s `x`, or `--regexp=x` itself). */
  patternValueAt: number[];
  /** The index in args of each operand. */
  operandAt: number[];
  /** Values of `--flag=value` flags the spec does not know: read as files. */
  flagFiles: string[];
  /** A long flag the spec does not know came without `=`, so whether it took the next word is unknown. */
  unsure: boolean;
  /** How many leading operands are the pattern, filter or script. */
  patternCount: number;
}

/** The name of a `--flag=value` word, without its value. */
function flagName(word: string): string {
  return word.includes("=") ? word.slice(0, word.indexOf("=")) : word;
}

/** A filter's arguments split by its spec; null when one is a `never` flag. */
function parseFilterArgs(spec: FilterSpec, args: readonly string[]): FilterArgs | null {
  const valued = new Set(spec.valued ?? []);
  const pairs = new Set(spec.pairs ?? []);
  const never = new Set(spec.never ?? []);
  const patternFlags = new Set(spec.patternFlags ?? []);
  const bare = spec.bare ? new Set(spec.bare) : null;
  const parsed: FilterArgs = { flags: [], patternValues: [], patternValueAt: [], operandAt: [], flagFiles: [], unsure: false, patternCount: 0 };
  const patternValue = (value: string | undefined, at: number) => {
    if (value === undefined) return;
    parsed.patternValues.push(value);
    parsed.patternValueAt.push(at);
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--") {
      for (let k = i + 1; k < args.length; k++) parsed.operandAt.push(k);
      break;
    }
    if (!a.startsWith("-") || a === "-") {
      parsed.operandAt.push(i);
      continue;
    }
    if (a.startsWith("--")) {
      const name = flagName(a);
      const attached = name !== a;
      const known = valued.has(name) || pairs.has(name) || never.has(name) || !!bare?.has(name);
      if (never.has(name) || (spec.abbreviates && !known && [...never].some((n) => n.startsWith(name)))) return null;
      parsed.flags.push(name);
      const value = attached ? a.slice(name.length + 1) : valued.has(name) ? args[++i] : undefined;
      if (pairs.has(name)) i += 2;
      if (patternFlags.has(name)) patternValue(value, i);
      else if (attached && !known) parsed.flagFiles.push(a.slice(name.length + 1));
      else if (!known && bare) parsed.unsure = true;
      continue;
    }
    // A short cluster: letters until one that takes a value, which takes the rest or the next word.
    parsed.flags.push(a);
    for (let j = 1; j < a.length; j++) {
      const letter = `-${a[j]}`;
      if (never.has(letter)) return null;
      if (!valued.has(letter)) continue;
      const value = j + 1 < a.length ? a.slice(j + 1) : args[++i];
      if (patternFlags.has(letter)) patternValue(value, i);
      break;
    }
  }
  parsed.patternCount = parsed.patternValues.length > 0 ? 0 : (spec.patterns?.(parsed.flags) ?? 0);
  return parsed;
}

/**
 * A read-only filter: no flag that writes or runs a program, and every file it reads inside a known
 * folder. A value of a flag the spec does not know counts as a file, so an unknown shape is never allowed.
 */
function filterSafe(spec: FilterSpec): SafeCheck {
  return withFiles((args, ctx) => {
    const parsed = parseFilterArgs(spec, args);
    if (!parsed || parsed.unsure) return false;
    const { flags, patternValues, flagFiles, patternCount } = parsed;
    const operands = parsed.operandAt.map((i) => args[i]!);
    if (spec.flagsSafe && !spec.flagsSafe(flags)) return false;
    if (operands.length < patternCount) return false;
    const scripts = [...patternValues, ...operands.slice(0, patternCount)];
    if (spec.scriptsSafe && !spec.scriptsSafe(scripts)) return false;
    const files = operands.slice(patternCount).filter((f) => f !== "-");
    if (spec.maxFiles !== undefined && files.length > spec.maxFiles) return false;
    if (!flagFiles.every((f) => ctx.inRoot(f))) return false;
    if (files.length === 0 && !ctx.piped && spec.cwdDefault?.(flags)) return ctx.inRoot(".");
    return files.every((f) => ctx.inRoot(f));
  }, (args) => filterFileAt(spec, args));
}

/** The indices of a filter's file operands; none with a file limit, which a glob's extra words would pass (uniq's second operand is its output). */
function filterFileAt(spec: FilterSpec, args: readonly string[]): ReadonlySet<number> {
  const parsed = spec.maxFiles === undefined ? parseFilterArgs(spec, args) : null;
  return parsed ? new Set(parsed.operandAt.slice(parsed.patternCount)) : NO_FILES;
}

/** sed commands that only read and print; `w`, `W`, `e`, `r`, `R`, labels, branches and anything unknown are refused. */
const SED_READ_COMMANDS = new Set("pPdDnNgGhHxlz=qQF");

/** The end of the `[...]` bracket expression opening at `i`, as BSD sed's compile_ccl reads it (`[]x]`, `[[:alpha:]]`). */
function bracketEnd(script: string, i: number): number {
  let j = i + 1;
  if (script[j] === "^") j++;
  if (script[j] === "]") j++;
  while (j < script.length && script[j] !== "]") {
    const kind = script[j + 1];
    if (script[j] === "[" && (kind === "." || kind === ":" || kind === "=")) {
      const close = script.indexOf(`${kind}]`, j + 2);
      j = close === -1 ? script.length : close + 2;
    } else j++;
  }
  return Math.min(j + 1, script.length);
}

/**
 * Skip a delimited part (a regex or replacement) from `i`, past its closing `delimiter`; -1 when unclosed,
 * or when a bracket expression holds the delimiter: BSD sed reads `[/]` whole, GNU sed ends the part at its `/`.
 */
function skipDelimited(script: string, i: number, delimiter: string): number {
  while (i < script.length) {
    if (script[i] === "\\") i += 2;
    else if (script[i] === delimiter) return i + 1;
    else if (script[i] === "[" && script.slice(i, bracketEnd(script, i)).includes(delimiter)) return -1;
    else i++;
  }
  return -1;
}

/**
 * A sed script that cannot write a file or run a command: its `s` and `y` bodies and `/re/`
 * addresses skipped, every command left is one of SED_READ_COMMANDS, and no `s` has a `w` or `e` flag.
 */
export function sedScriptReadOnly(script: string): boolean {
  let i = 0;
  while (i < script.length) {
    const c = script[i]!;
    if (/[\s;{}!,$~+0-9]/.test(c)) {
      i++;
    } else if (c === "/" || c === "\\") {
      const delimiter = c === "/" ? "/" : script[i + 1];
      if (delimiter === undefined) return false;
      i = skipDelimited(script, i + (c === "/" ? 1 : 2), delimiter);
      if (i === -1) return false;
      while (script[i] === "I" || script[i] === "M") i++;
    } else if (c === "s" || c === "y") {
      const delimiter = script[i + 1];
      if (delimiter === undefined || /[\s\\\n]/.test(delimiter)) return false;
      i = skipDelimited(script, i + 2, delimiter);
      if (i !== -1) i = skipDelimited(script, i, delimiter);
      if (i === -1) return false;
      if (c === "s") {
        while (i < script.length && /[gpiImM0-9]/.test(script[i]!)) i++;
        if (script[i] === "w" || script[i] === "W" || script[i] === "e") return false;
      }
    } else if (c === "#") {
      while (i < script.length && script[i] !== "\n") i++;
    } else if (c === "a" || c === "i" || c === "c") {
      // Text to print runs to the end of its line.
      while (i < script.length && script[i] !== "\n") i++;
    } else if (SED_READ_COMMANDS.has(c)) {
      i++;
    } else return false;
  }
  return true;
}

const GIT_READS = new Set(["status", "log", "show", "diff", "rev-parse", "rev-list", "describe", "ls-files", "ls-tree", "ls-remote", "merge-base", "cat-file", "blame", "shortlog"]);
/** Flags that point git elsewhere, write a file or run a program: never in a known-safe git call. */
const GIT_NEVER = ["--output", "--no-index", "--upload-pack", "--receive-pack", "--exec", "--ext-diff", "--open-files-in-pager", "--git-dir", "--work-tree", "--exec-path"];

/** A GIT_NEVER flag, by its name or a longer one (`--output-directory`), or by a prefix git's parse_options takes for it (`ls-remote --uploa=x`). */
function gitNeverFlag(arg: string): boolean {
  if (!arg.startsWith("--") || arg === "--") return false;
  const name = flagName(arg);
  return GIT_NEVER.some((never) => name.startsWith(never) || never.startsWith(name));
}
const BRANCH_FLAGS = new Set(["-a", "--all", "-r", "--remotes", "-v", "-vv", "--verbose", "--show-current", "--no-color", "--color", "--column", "--no-column", "--list", "-l"]);
const TAG_FLAGS = new Set(["-l", "--list", "-n", "--column", "--no-column", "--color"]);
/** Listing flags of git branch and tag that take a value (a commit, a key, a format). */
const LIST_VALUED = new Set(["--contains", "--no-contains", "--merged", "--no-merged", "--points-at", "--sort", "--format"]);
const FETCH_FLAGS = new Set(["-p", "--prune", "--all", "--tags", "--no-tags", "-q", "--quiet", "-v", "--verbose", "--dry-run"]);
const FAST_FORWARD_FLAGS = new Set(["--ff-only", "-q", "--quiet"]);

/** `git branch` or `git tag` that only lists: known flags, and operands only as a `--list` pattern. */
function listsOnly(rest: string[], flags: ReadonlySet<string>): boolean {
  const listing = rest.includes("-l") || rest.includes("--list");
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    const name = flagName(a);
    if (LIST_VALUED.has(name)) {
      if (name === a) i++;
    } else if (a.startsWith("-") ? !flags.has(a) : !listing) return false;
  }
  return true;
}

/** A refspec that cannot force or rename a local branch: no `+`, no `:`. */
function plainRefspec(word: string): boolean {
  return !word.startsWith("+") && !word.includes(":");
}

const GIT_SAFE_SUBS: Record<string, (rest: string[]) => boolean> = {
  branch: (rest) => listsOnly(rest, BRANCH_FLAGS),
  tag: (rest) => listsOnly(rest, TAG_FLAGS),
  remote: (rest) => rest.length === 0 || (rest.length === 1 && (rest[0] === "-v" || rest[0] === "--verbose")) || rest[0] === "get-url" || rest[0] === "show",
  fetch: (rest) => rest.every((a) => (a.startsWith("-") ? FETCH_FLAGS.has(a) : plainRefspec(a))),
  merge: (rest) => rest.includes("--ff-only") && rest.filter((a) => !a.startsWith("-")).length === 1 && rest.every((a) => !a.startsWith("-") || FAST_FORWARD_FLAGS.has(a)),
  pull: (rest) => rest.includes("--ff-only") && rest.filter((a) => !a.startsWith("-")).length <= 2 && rest.every((a) => (a.startsWith("-") ? FAST_FORWARD_FLAGS.has(a) : plainRefspec(a))),
};

/** Read-only or fast-forward-only git, with `--no-pager` and one `-C <dir>` as its only globals, in a known folder's repository. */
function gitSafe(args: string[], ctx: SafeContext): boolean {
  const git = gitSubcommand(args);
  if (git?.sub === undefined || !ctx.inRoot(git.dir ?? ".") || git.rest.some(gitNeverFlag)) return false;
  return GIT_READS.has(git.sub) || (GIT_SAFE_SUBS[git.sub]?.(git.rest) ?? false);
}

/** The indices of git's words after its subcommand (revisions and paths): in `-C`'s value a glob's extra words would become the subcommand. */
function gitRestAt(args: readonly string[]): ReadonlySet<number> {
  const git = gitSubcommand(args);
  return git ? new Set(git.rest.map((_, k) => args.length - git.rest.length + k)) : NO_FILES;
}

/** git's subcommand, its arguments and its `-C` folder, past `--no-pager` and one `-C <dir>`; null for any other global flag. */
function gitSubcommand(args: readonly string[]): { dir: string | null; sub: string | undefined; rest: string[] } | null {
  let dir: string | null = null;
  let i = 0;
  for (; i < args.length && args[i]!.startsWith("-"); i++) {
    if (args[i] === "--no-pager") continue;
    if (args[i] !== "-C" || dir !== null || args[i + 1] === undefined) return null;
    dir = args[++i]!;
  }
  return { dir, sub: args[i], rest: args.slice(i + 1) };
}

/** A tasks-axi read whose backlog (its --file, TASKS_AXI_FILE, or backlog.md in the cwd) is in a known folder. */
function tasksAxiSafe(args: string[], ctx: SafeContext, paths: ToolkitPaths): boolean {
  let sub: string | null = null;
  let file: string | null = null;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--file") file = args[++i] ?? "";
    else if (a.startsWith("--file=")) file = a.slice("--file=".length);
    else if (a === "--backend") return false;
    else if (HELP_WORDS.has(a)) sub ??= "--help";
    else if (!a.startsWith("-")) sub ??= a;
  }
  return TASKS_AXI_READS.has(sub ?? "") && ctx.inRoot(file ?? paths.tasksAxiFile ?? "backlog.md");
}

/** sqlite-axi's reads (it opens databases read-only) on a database in a known folder: --db, a file-like operand, or the cwd's. */
function sqliteAxiSafe(args: string[], ctx: SafeContext): boolean {
  const sub = args[0];
  if (sub !== undefined && !SQLITE_AXI_READS.has(sub) && !HELP_WORDS.has(sub) && !sub.startsWith("-")) return false;
  const dbs: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--db") dbs.push(args[++i] ?? "");
    else if (a.startsWith("--db=")) dbs.push(a.slice("--db=".length));
    else if (!a.startsWith("-") && !a.includes(" ") && (a.includes("/") || /\.(?:db|sqlite3?)$/i.test(a))) dbs.push(a);
  }
  return dbs.length === 0 ? ctx.inRoot(".") : dbs.every((db) => ctx.inRoot(db));
}

/** Does every simple command of the line match one of the user's own `Bash(...)` allow rules? */
function userAllowsLine(commands: readonly RawCommand[], allows: UserAllows): boolean {
  return commands.every((c) => allows.bashRules.some((rule) => bashRuleMatches(rule, c.words.join(" "))));
}

/**
 * One of the user's `Bash(<rule>)` allow rules against a command's text, the way Claude reads it:
 * `x:*` and `x *` match x and x followed by more words, another `*` matches anything, and plain text matches itself.
 */
export function bashRuleMatches(rule: string, text: string): boolean {
  const body = rule.trim();
  if (body === "" || body === "*") return true;
  for (const suffix of [":*", " *"]) {
    const prefix = body.slice(0, -suffix.length);
    if (body.endsWith(suffix) && !prefix.includes("*")) return text === prefix || text.startsWith(`${prefix} `);
  }
  if (!body.includes("*")) return text === body;
  const pattern = body
    .split("*")
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  return new RegExp(`^${pattern}$`, "s").test(text);
}

/**
 * leader-prompt, allow side, Claude leaders only: the reason to answer this Bash call "allow", or null
 * to leave it to Claude. Every command of the line must be a known-safe shape (reads, or fast-forward
 * git, in a known folder), joined only by `&&`, `||`, `;`, `|`; only a leading `cd` into a known
 * folder; no substitution, expansion (but `$HOME/`), glob, or redirection but to /dev/null. Run it
 * after the deny rules. Also the leader's away gate pass (awayGatePass), which holds only on the
 * daemon's answer. Never throws.
 */
export function leaderAllow(call: ToolCall, paths: ToolkitPaths, facts: LeaderFacts): LeaderAllowance | null {
  try {
    const command = typeof call.toolInput.command === "string" ? call.toolInput.command : "";
    if (claudeLeaderBash(call) && awayGatePass(command, facts)) {
      return { reason: "Flowryn (leader-prompt): the leader's reasoned pass of a review it judges while the user is away under unattended mode; allowed without a prompt.", needsDaemon: true };
    }
    const line = leaderLine(command, call);
    if (!line || line.commands.length === 0) return null;
    let cwd = call.cwd;
    if (line.cdWord !== null) {
      cwd = resolvePath(line.cdWord, cwd, paths.home);
      const real = isAbsolute(cwd) ? facts.realpath(cwd) : null;
      if (real === null || !within(real, facts.roots)) return null;
    }
    const contextOf = contextFor(cwd, facts.roots, facts, paths);
    if (!line.commands.every((c) => safeCommand(c, contextOf(c), paths))) return null;
    const names = [...new Set(line.commands.map((c) => c.words[0]!))].join(", ");
    return { reason: `Flowryn (leader-prompt): a known-safe call (${names}) in Flowryn's known folders; allowed without a prompt.`, needsDaemon: false };
  } catch {
    return null;
  }
}

const GATE_PASS_TASK = /^[A-Za-z0-9][\w.-]*$/;
const GATE_ID = /^g\d+$/;
/** The only flags the allowed line carries, each as `--flag value`; `--key-file` (Pi's) never. */
const GATE_PASS_VALUED = new Set(["gate-id", "rationale"]);

/**
 * The away gate pass (docs/notes/2026-11-23-phase-gates-pass-8f.md, task a-leader-s-qi): exactly
 * `flowryn gate pass <task> --gate-id g<N> --rationale <text|->`, alone on its line with every word
 * literal, a `-` reason read from a heredoc or here-string, while `flowryn away` is on. Whether the gate is the leader's to judge is the daemon's rule (leaderAwayGrant),
 * and the verb checks it again before recording anything.
 */
function awayGatePass(command: string, facts: LeaderFacts): boolean {
  const { raw, nested, operators } = rawCommands(command);
  if (raw.length !== 1 || nested.length > 0 || operators.some((op) => op !== "\n")) return false;
  const c = raw[0]!;
  if (c.redirects.length > 0 || c.pipedOpaque || !literalWords(c)) return false;
  const [argv0, verb, sub, task, ...flags] = c.words;
  if (argv0 !== "flowryn" || verb !== "gate" || sub !== "pass" || task === undefined || !GATE_PASS_TASK.test(task)) return false;
  const values = gatePassFlags(flags);
  if (!values || !GATE_ID.test(values.get("gate-id") ?? "")) return false;
  const rationale = values.get("rationale") === "-" ? c.stdin : (values.get("rationale") ?? "");
  return rationale.trim() !== "" && facts.userAway?.() === true;
}

/** The allowed flags' values, each given once as `--flag value`; null for any other word. */
function gatePassFlags(words: readonly string[]): Map<string, string> | null {
  const values = new Map<string, string>();
  for (let i = 0; i < words.length; i += 2) {
    const name = words[i]!.startsWith("--") ? words[i]!.slice(2) : "";
    const value = words[i + 1];
    if (!GATE_PASS_VALUED.has(name) || values.has(name) || value === undefined) return null;
    values.set(name, value);
  }
  return values;
}

/**
 * leader-prompt, deny side: a line that starts by cd-ing outside the known folders and the session's
 * cwd, whose rest would be allowed in that folder, prompts in Claude; refuse it with the form that
 * needs no cd. Never when the user's own settings allow it, or cannot be read.
 */
function leaderCdVerdict(command: string, call: ToolCall, paths: ToolkitPaths, facts: LeaderFacts | undefined): ToolkitVerdict | null {
  if (!facts?.userAllows) return null;
  const line = leaderLine(command, call);
  if (!line || line.cdWord === null || line.commands.length === 0) return null;
  const resolved = resolvePath(line.cdWord, call.cwd, paths.home);
  const target = isAbsolute(resolved) ? facts.realpath(resolved) : null;
  if (target === null || within(target, facts.roots) || within(target, facts.userAllows.directories)) return null;
  const here = call.cwd ? facts.realpath(call.cwd) : null;
  if (here !== null && within(target, [here])) return null;
  const contextOf = contextFor(resolved, [...facts.roots, target], facts, paths);
  if (!line.commands.every((c) => safeCommand(c, contextOf(c), paths))) return null;
  const cd: RawCommand = { words: ["cd", line.cdWord], redirects: [], stdin: "", pipedOpaque: false, pipedOut: false, globs: [], expanding: [], substitutions: [] };
  if (userAllowsLine([cd, ...line.commands], facts.userAllows)) return null;
  return deny("leader-prompt", call, `\`cd ${line.cdWord}\` (${target}, outside Flowryn's known folders)`);
}

// --- text posted to GitHub or Jira (docs/notes/2026-12-18-a-post-to-3b.md) -------------------------

const EM_DASH_GUIDANCE =
  "text posted to GitHub or Jira in the user's name must not hold an em dash or a spaced en dash (it reads as machine-written). Use a colon, comma, semicolon, parentheses or a new sentence instead, then post again.";

/** An em dash anywhere, or an en dash with whitespace on both sides; a range such as 1-3 with an en dash passes. */
const DASH = /\u2014|\s\u2013\s/;
/** The posting tools, and the verbs of each that only read (axiRead): a read is never checked. */
const POSTING_TOOLS: Record<string, ReadonlySet<string>> = { "gh-axi": GH_AXI_READS, "jira-axi": JIRA_AXI_READS };
/** Flags whose value names a file of text to post, or `-` for stdin (gh-axi's release takes -F and --notes-file). */
const BODY_FILE_FLAGS = new Set(["--body-file", "--notes-file", "-F"]);

/** One piece of a post: a word of its command line, or a file the hook reads (postedFiles) before the verdict. */
type PostedPart = { where: string; text: string } | { where: string; file: string };

/**
 * The em-dash rule's view of a gh-axi or jira-axi call that is not a read: every word of it, each named by
 * the flag it belongs to, and each body file. Every word, not a list of text flags, so a new text flag
 * cannot slip through. A body-file value `-` is stdin: the line's own heredoc, here-string or echo when it
 * shows one, else a file redirected in with `<`, else (piped from another program) nothing to check.
 * A `$(…)` or backtick in its words is checked by what it shows (substitutionParts).
 */
function postedParts(c: Command, cwd: string | null, home: string): PostedPart[] {
  const reads = Object.hasOwn(POSTING_TOOLS, c.name) ? POSTING_TOOLS[c.name] : undefined;
  const args = c.argv.slice(1);
  if (reads === undefined || axiRead(reads)(args)) return [];
  const shown = `\`${c.argv.slice(0, 3).join(" ")}\``;
  const parts: PostedPart[] = [];
  for (let i = 0; i < args.length; i++) {
    const word = args[i]!;
    const eq = word.startsWith("--") ? word.indexOf("=") : -1;
    const flag = eq > 0 ? word.slice(0, eq) : word;
    if (BODY_FILE_FLAGS.has(flag)) {
      const value = eq > 0 ? word.slice(eq + 1) : args[++i];
      if (value !== undefined) parts.push(...bodyFileParts(c, flag, value, cwd, home));
      continue;
    }
    const before = args[i - 1];
    const owner = eq > 0 ? flag : before?.startsWith("-") ? before : null;
    parts.push({ where: owner ? `${shown}'s ${owner}` : `an argument of ${shown}`, text: eq > 0 ? word.slice(eq + 1) : word });
  }
  return [...parts, ...substitutionParts(c, shown, cwd, home)];
}

/**
 * The text a posting call's own substitutions show on the line, from each command whose output is not piped on:
 * echo/printf words, and the stdin (heredoc, here-string or echo piped in) or files `cat` passes through.
 * Output of any other program, or text piped through one, is not checked (as piped stdin).
 */
function substitutionParts(c: Command, shown: string, cwd: string | null, home: string): PostedPart[] {
  const where = `a substitution in ${shown}`;
  return c.substitutions.flatMap((text) => shellCommands(text)).flatMap((inner): PostedPart[] => {
    if (inner.pipedOut) return [];
    if (inner.name === "echo" || inner.name === "printf") return [{ where, text: inner.argv.slice(1).join(" ") }];
    if (inner.name !== "cat") return [];
    const parts: PostedPart[] = inner.pipedOpaque || inner.stdin.length === 0 ? [] : [{ where, text: inner.stdin }];
    const read = inner.argv.slice(1).filter((w) => !w.startsWith("-"));
    for (const file of [...read, ...inner.redirects.filter((r) => r.op === "<").map((r) => r.target)]) {
      parts.push({ where: `the file ${file} read by a substitution in ${shown}`, file: resolvePath(file, cwd, home) });
    }
    return parts;
  });
}

function bodyFileParts(c: Command, flag: string, value: string, cwd: string | null, home: string): PostedPart[] {
  if (value !== "-") return [{ where: `the ${flag} ${value}`, file: resolvePath(value, cwd, home) }];
  if (!c.pipedOpaque && c.stdin.length > 0) return [{ where: `the text ${flag} - reads on stdin`, text: c.stdin }];
  const from = c.redirects.filter((r) => r.op === "<").at(-1);
  return from ? [{ where: `the ${flag} - file ${from.target}`, file: resolvePath(from.target, cwd, home) }] : [];
}

/**
 * The absolute paths of the body files a line's gh-axi and jira-axi posts name: the hook reads them
 * (src/cli/commands/hook.ts) and passes their texts as `HookFacts.postedText`, so this module stays pure.
 */
export function postedFiles(commands: Command[], cwd: string | null, home: string): string[] {
  return commands.flatMap((c) => postedParts(c, cwd, home).flatMap((part) => ("file" in part ? [part.file] : [])));
}

// --- shell commands ----------------------------------------------------------------------------

const HTTP_CLIENTS = new Set(["curl", "wget", "http", "https", "httpie", "xh", "xhs", "curlie"]);
const SQLITE_CLIS = new Set(["sqlite3", "sqlite", "litecli"]);
const CHROMES = new Set(["chromium", "chromium-browser", "google-chrome", "google-chrome-stable", "google chrome", "google chrome canary", "chrome", "chrome-headless-shell"]);
const PLAYWRIGHT_ALLOWED = new Set(["", "test", "show-report", "install", "install-deps", "merge-reports", "--version", "-V", "--help", "-h"]);
const SCRIPT_RUNNERS = new Set(["node", "bun", "deno", "python", "python3"]);
const TASKS_AXI_READS = new Set(["", "list", "show", "ready", "--help", "-h", "help", "-v", "-V", "--version"]);

/** A call that drives a no-mistakes run and blocks on it: `axi run` (start or reattach) or `axi respond`. */
function isPipelineDrive(c: Command): boolean {
  return c.name === "no-mistakes" && c.argv[1] === "axi" && (c.argv[2] === "run" || c.argv[2] === "respond");
}

/** lavish-axi's subcommands; any other first operand is a page, which `lavish-axi <page>` opens or resumes. */
const LAVISH_SUBCOMMANDS = new Set(["poll", "reply", "end", "export", "share", "stop", "playbook", "design", "list", "status", "help"]);

/**
 * `lavish-axi <page>` (with `--reopen` too) opens the page in the browser. `--no-open` or
 * LAVISH_AXI_NO_OPEN=1 only hosts it: a stage's review page is hosted that way, and the daemon's
 * opener decides whether it opens (deferred while you are away, src/lavish/opener.ts).
 */
export function opensLavishPage(c: Command): boolean {
  if (c.name !== "lavish-axi") return false;
  const args = c.argv.slice(1);
  if (args.includes("--no-open") || c.assignments.LAVISH_AXI_NO_OPEN === "1") return false;
  const first = args.find((a) => !a.startsWith("-"));
  return first !== undefined && !LAVISH_SUBCOMMANDS.has(first);
}

/** Does this shell line open a Lavish page in the browser? The hook reads the away flag only then. */
export function opensLavishPageIn(command: string): boolean {
  return shellCommands(command).some(opensLavishPage);
}

function commandVerdict(c: Command, call: ToolCall, paths: ToolkitPaths, facts: HookFacts): ToolkitVerdict | null {
  const shown = c.argv.slice(0, 3).join(" ");
  const args = c.argv.slice(1);

  if (c.name === "gh" || c.name === "hub") return deny("github", call, `\`${shown}\``);
  if (c.name === "hc" && call.role === "worker") return deny("hc", call, `\`${shown}\``);
  if (HTTP_CLIENTS.has(c.name)) {
    const rule = httpRule(args);
    if (rule) return deny(rule, call, `\`${c.name}\` to ${rule === "github" ? "the GitHub API" : "Jira"}`);
  }
  if (SQLITE_CLIS.has(c.name)) {
    const hit = sqliteVerdict(c, call, paths);
    if (hit) return hit;
  }
  const git = gitCall(c);
  if (git?.sub === "worktree" && ["add", "remove", "prune", "move"].includes(git.rest[0] ?? "")) return deny("worktree", call, `\`git worktree ${git.rest[0]}\``);
  if (c.name === "jira" || c.name === "jira-cli") return deny("jira", call, `\`${shown}\``);
  const browser = browserHit(c, args);
  if (browser) return deny("browser", call, browser);
  const dash = postedParts(c, call.cwd, paths.home).find((part) => DASH.test("text" in part ? part.text : (facts.postedText?.get(part.file) ?? "")));
  if (dash) return deny("em-dash", call, `an em dash in ${dash.where}`);
  if (c.name === "tasks-axi") {
    const hit = tasksAxiVerdict(c, call, paths);
    if (hit) return hit;
  }
  // A worker's own poll would take the user's words from the daemon, the review page's one listener (hosting a page is fine).
  if (c.name === "lavish-axi" && call.role === "worker" && (args[0] === "poll" || args[0] === "reply")) return deny("review-page", call, `\`lavish-axi ${args[0]}\``);
  // A tab opened on an empty desk is never seen (docs/notes/2026-11-30-open-review-pages-q5.md); leader, its subagents and workers alike.
  if (facts.userAway === true && opensLavishPage(c)) return deny("review-page-away", call, "opening a Lavish page");
  for (const target of writtenFiles(c)) {
    const hit = fileVerdict(target, call, paths, `writing ${target} from the shell`);
    if (hit) return hit;
  }
  return null;
}

/** The GitHub API, or Jira (an atlassian.net host, or a jira host's /rest/api or /rest/agile), named by any argument. */
function httpRule(args: string[]): "github" | "jira" | null {
  for (const arg of args) {
    for (const candidate of [arg, arg.slice(arg.indexOf("=") + 1)]) {
      const m = /^(?:[a-z][a-z0-9+.-]*:\/\/)?(?:[^@/\s]*@)?([A-Za-z0-9.-]+)(?::\d+)?(\/[^?#\s]*)?/i.exec(candidate);
      if (!m) continue;
      const host = m[1]!.toLowerCase();
      const path = m[2] ?? "";
      if (host === "api.github.com" || host === "uploads.github.com") return "github";
      if (host === "atlassian.net" || host.endsWith(".atlassian.net")) return "jira";
      if (host.includes("jira") && host.includes(".") && /\/rest\/(api|agile)\//.test(path)) return "jira";
    }
  }
  return null;
}

const SQLITE_VALUED = new Set(["-cmd", "-separator", "-newline", "-nullvalue", "-init", "-vfs", "-lookaside", "-maxsize", "-mmap", "-pagecache", "-heap", "-A", "--cmd"]);
const SQL_WRITE = /\b(insert|update|delete|replace|upsert|create|drop|alter|vacuum|attach|detach|reindex|analyze)\b|^\s*\.(import|restore|read|load|clone|recover)\b/im;

/**
 * sqlite: a raw sqlite3 that only reads is denied (sqlite-axi reads); one that
 * writes is allowed (the user's answer to the design's q31), except on
 * Flowryn's own flowryn.db, which no agent touches. SQL it cannot see (a
 * redirected file, or the output of a command other than echo/printf piped in,
 * when the command itself carries no SQL) counts as a write.
 */
function sqliteVerdict(c: Command, call: ToolCall, paths: ToolkitPaths): ToolkitVerdict | null {
  const words = c.argv.slice(1);
  let db: string | null = null;
  const sql: string[] = [];
  let readonly = false;
  for (let i = 0; i < words.length; i++) {
    const w = words[i]!;
    if (w === "-readonly" || w === "--readonly") readonly = true;
    if (SQLITE_VALUED.has(w)) {
      if (w === "-cmd" || w === "--cmd") sql.push(words[i + 1] ?? "");
      i++;
      continue;
    }
    if (w.startsWith("-")) continue;
    if (db === null) db = w;
    else sql.push(w);
  }
  if (db !== null && samePath(resolvePath(db, call.cwd, paths.home), paths.flowrynDb)) {
    return deny("sqlite", call, "a raw sqlite3 on Flowryn's flowryn.db", "Flowryn's database belongs to flowrynd; use the flowryn verbs.");
  }
  if (!readonly && sql.length === 0 && (c.redirects.some((r) => r.op === "<") || c.pipedOpaque)) return null;
  const text = [...sql, c.stdin].join("\n");
  if (!readonly && SQL_WRITE.test(text)) return null;
  if (!readonly && text.trim() === "" && db === null) return null;
  return deny("sqlite", call, `\`${c.argv[0]}\` to read`, "Raw sqlite3 stays allowed for writes: put the SQL in the command, or pass a file with < file.sql (or pipe it in from cat).");
}

/** Ad-hoc browsing: browser MCP servers run directly, playwright other than a project's tests, puppeteer scripts, a headless Chrome. */
function browserHit(c: Command, args: string[]): string | null {
  const name = c.name;
  if (name === "chrome-devtools-mcp" || name === "@playwright/mcp" || /(playwright|puppeteer|chrome-devtools).*mcp|mcp.*(playwright|puppeteer)/.test(name)) return `\`${name}\``;
  if (name === "playwright" || name === "@playwright/test" || name === "playwright-core") {
    const sub = args.find((a) => !a.startsWith("-") || PLAYWRIGHT_ALLOWED.has(a)) ?? "";
    if (!PLAYWRIGHT_ALLOWED.has(sub)) return `\`playwright ${sub}\``;
  }
  if (name === "puppeteer" && args[0] !== "browsers") return "`puppeteer`";
  if (SCRIPT_RUNNERS.has(name)) {
    const moduleIndex = args.indexOf("-m");
    if (moduleIndex !== -1 && /^(playwright|puppeteer)$/.test(args[moduleIndex + 1] ?? "")) {
      const sub = args[moduleIndex + 2] ?? "";
      if (!PLAYWRIGHT_ALLOWED.has(sub)) return `\`${name} -m ${args[moduleIndex + 1]} ${sub}\``;
    }
    const flag = args.findIndex((a) => a === "-e" || a === "--eval" || a === "-p" || a === "--print" || a === "-c" || a === "eval");
    if (flag !== -1 && /\b(puppeteer|playwright)\b/.test(args[flag + 1] ?? "")) return `a ${name} script driving a browser`;
  }
  if (CHROMES.has(name) && args.some((a) => a.startsWith("--headless") || a.startsWith("--remote-debugging-port"))) return "a headless Chrome";
  return null;
}

/** A tasks-axi mutation on Flowryn's own backlog or to-dos (its --file, TASKS_AXI_FILE, or backlog.md in the cwd). */
function tasksAxiVerdict(c: Command, call: ToolCall, paths: ToolkitPaths): ToolkitVerdict | null {
  const args = c.argv.slice(1);
  let sub: string | null = null;
  let file: string | null = null;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--file" || a === "--backend") {
      if (a === "--file") file = args[i + 1] ?? null;
      i++;
    } else if (a.startsWith("--file=")) file = a.slice("--file=".length);
    else if (a === "--help" || a === "-h") sub ??= "--help";
    else if (!a.startsWith("-")) sub ??= a;
  }
  if (TASKS_AXI_READS.has(sub ?? "")) return null;
  file ??= c.assignments.TASKS_AXI_FILE ?? paths.tasksAxiFile ?? "backlog.md";
  const resolved = resolvePath(file, call.cwd, paths.home);
  if (samePath(resolved, paths.flowrynBacklog) || samePath(resolved, paths.flowrynTodos)) {
    return deny("flowryn-tasks", call, `\`tasks-axi ${sub ?? ""}\` on Flowryn's own backlog`);
  }
  return null;
}

/** Files a command writes: redirections, tee, sed/perl -i, mv/cp/install/ln targets, rm, truncate, dd of=. */
function writtenFiles(c: Command): string[] {
  const files = c.redirects.filter((r) => r.op !== "<" && r.op !== "dup" && r.target !== "").map((r) => r.target);
  const args = c.argv.slice(1);
  const operands = args.filter((a) => !a.startsWith("-"));
  switch (c.name) {
    case "tee":
    case "rm":
    case "truncate":
    case "mv":
      files.push(...operands);
      break;
    case "cp":
    case "install":
    case "ln":
      if (operands.length > 0) files.push(operands[operands.length - 1]!);
      break;
    case "sed":
    case "gsed":
    case "perl":
      if (args.some((a) => editsInPlace(c.name, a))) files.push(...operands);
      break;
    case "dd":
      for (const a of args) if (a.startsWith("of=")) files.push(a.slice(3));
      break;
  }
  return files;
}

/** Short-flag letters after which the rest of a sed/perl/ruby cluster is the flag's value, not more flags. */
const VALUED_SHORT_FLAGS: Record<string, string> = { sed: "efl", gsed: "efl", perl: "eEIMmdDx", ruby: "eIrCEFKx" };
/** perl flags that take only an optional run of digits (-0 also a hex `xHH`, -C a letter list), after which the cluster goes on. */
const DIGIT_SHORT_FLAGS: Record<string, RegExp> = { perl: /^(?:0(?:x[0-9a-fA-F]*|\d*)|l\d*|C(?:\d+|[IOESioDALa]*))/ };

/** sed and gsed: BSD sed edits in place with -I too, and getopt_long takes `--in` for --in-place. */
const SED_EDITORS = new Set(["sed", "gsed"]);

/** A sed/perl/ruby flag that edits in place: --in-place, or -i (sed's -I) in a short-flag cluster before any value-taking letter. */
function editsInPlace(command: string, arg: string): boolean {
  const sed = SED_EDITORS.has(command);
  if (arg.startsWith("--in-place") || (sed && arg.startsWith("--i"))) return true;
  if (!/^-[^-]/.test(arg)) return false;
  const valued = VALUED_SHORT_FLAGS[command] ?? "";
  const digitFlag = DIGIT_SHORT_FLAGS[command];
  let i = 1;
  while (i < arg.length) {
    const letter = arg[i]!;
    if (letter === "i" || (sed && letter === "I")) return true;
    const digits = digitFlag?.exec(arg.slice(i));
    if (digits) {
      i += digits[0].length;
      continue;
    }
    if (valued.includes(letter)) return false;
    i++;
  }
  return false;
}

function fileVerdict(target: string, call: ToolCall, paths: ToolkitPaths, what: string): ToolkitVerdict | null {
  const resolved = resolvePath(target, call.cwd, paths.home);
  if (samePath(resolved, paths.flowrynBacklog) || samePath(resolved, paths.flowrynTodos)) return deny("flowryn-tasks", call, what);
  if (paths.globalLaws && samePath(resolved, paths.globalLaws)) return deny("laws-file", call, what);
  const name = basename(target);
  if (name === "backlog.md" || name === "todos.md") return deny("tasks", call, what);
  return null;
}

function resolvePath(path: string, cwd: string | null, home: string): string {
  const p = expandHome(path, home);
  if (isAbsolute(p)) return resolve(p);
  return cwd ? resolve(cwd, p) : p;
}

/** A path as resolvePath makes it absolute, but with its `..` left as written, for the real-path check (a `..` after a link leaves the link's target). */
function spellPath(path: string, cwd: string | null, home: string): string {
  const p = expandHome(path, home);
  if (isAbsolute(p) || !cwd) return p;
  return `${cwd}/${p}`;
}

function expandHome(path: string, home: string): string {
  if (path === "~" || path.startsWith("~/")) return home + path.slice(1);
  if (path.startsWith("$HOME/") || path.startsWith("${HOME}/")) return home + path.slice(path.indexOf("/"));
  return path;
}

function samePath(a: string, b: string): boolean {
  return a.length > 0 && b.length > 0 && resolve(a) === resolve(b);
}
