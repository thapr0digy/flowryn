import type { Reply } from "../../api/envelope.ts";
import { CONFIRM_TOOL_TIMEOUTS, WORKER_TIMEOUTS } from "../../api/worker-timeouts.ts";
import { stringArg, type CliIo, type VerbSpec } from "../../api/verbs.ts";
import { homedir } from "node:os";
import { defaultConfig, loadConfig, type FlowrynConfig } from "../../config/config.ts";
import { configPath, flowrynHome, globalLawsPath, socketPath, stateFiles } from "../../config/paths.ts";
import { pushedPathsArgv, pushSources, type PushFacts } from "../../policy/global-laws.ts";
import { hashToken } from "../../api/auth.ts";
import { typedAnswerPending } from "../../policy/grants.ts";
import { shellCommands } from "../../policy/shell.ts";
import { runBounded } from "../../runtime/bounded.ts";
import { pidExists } from "../../runtime/proc.ts";
import { leaderAllow, opensLavishPageIn, postedFiles, toolkitVerdict, writesConfig, type LeaderAllowance, type LeaderFacts, type ToolCall, type ToolkitPaths, type ToolkitVerdict, type UserAllows } from "../../policy/toolkit.ts";
import { closeSync, constants as fsConstants, existsSync, fstatSync, openSync, readFileSync, readSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { openDb, type Db } from "../../db/db.ts";
import { listProjects } from "../../lifecycle/projects.ts";
import { leaderDir } from "../../bridges/files.ts";
import { readAwayFlag } from "../../attention/at-mac.ts";
import { CONFIG_VERB, PING_VERB } from "../../daemon/system-verbs.ts";
import { accountsConfig } from "../../config/accounts.ts";
import { folderReader, readScopeDeny, sharedStores } from "../../policy/scope-paths.ts";
import { request, TransportError } from "../../transport/unix.ts";
import { ulid } from "../../util/ulid.ts";
import { isRecord } from "../../util/record.ts";
import { PROTO } from "../../version.ts";
import { HARNESS_IDS } from "../../harness/types.ts";

/**
 * `flowryn hook <name>`: the Claude hooks and Pi extensions of workers and
 * leaders call these (design section 12, role "hook"). They read the hook's
 * JSON input on stdin, call the daemon with the pane's run token or the leader
 * session's token, and print what the harness expects. With the daemon down
 * or slow they step aside: exit 0, no output (design section 12), so a hook
 * never stalls a worker or your prompt. Two exceptions: the hooks whose answer
 * you are waiting on give a slow daemon longer (`hookTimeouts`), and the waiters
 * keep reconnecting, because a waiter that gave up could not wake an idle
 * session until its next turn ends.
 */

/** The daemon answers a waiter within its wait_poll_ms; this only bounds a hung connection. */
const WAITER_TIMEOUTS = { connectMs: 300, replyMs: 120_000 };
const WAITER_RETRY_MS = 2_000;
const WAITER_MAX_MS = 8 * 60 * 60 * 1000;

type Harness = "claude" | "pi";

/** Claude hook events whose additionalContext reaches the model (M0 c02, c06, c07; SessionStart for the briefing). */
const HOOK_EVENT: Record<string, string> = { "session-start": "SessionStart", prompt: "UserPromptSubmit", "post-tool": "PostToolUse", stop: "Stop" };

/** When this process started (ms): a digest the hook cannot hand over in time must not count as carried. */
function processStart(): number {
  return Math.round(performance.timeOrigin);
}

async function call(io: CliIo, verb: string, args: Record<string, unknown>, timeouts: { connectMs: number; replyMs: number }): Promise<Reply | null> {
  const token = io.env.FLOWRYN_TOKEN;
  if (!token) return null;
  try {
    return (await request(socketPath(flowrynHome(io.env), io.env), { proto: PROTO, ulid: ulid(), verb, token, args }, timeouts)) as Reply;
  } catch (error) {
    if (error instanceof TransportError) return null;
    throw error;
  }
}

async function readInput(io: CliIo): Promise<string> {
  if (io.stdinIsTty || !io.stdin) return "";
  try {
    return await io.stdin();
  } catch {
    return "";
  }
}

/**
 * A waiter whose harness is gone has nobody to wake, so it stops instead of
 * retrying for 8 h. Bun reads process.ppid once at startup and never sees the
 * re-parenting, so the check asks whether the original parent still exists.
 */
function orphanCheck(): () => boolean {
  const parent = process.ppid;
  return () => parent <= 1 || !pidExists(parent);
}

function harnessOf(value: string | undefined): Harness {
  return value === "pi" ? "pi" : "claude";
}

/** Flowryn's own files for the toolkit rules; the defaults when the config cannot be read (the rules still hold). */
function toolkitPaths(io: CliIo): ToolkitPaths {
  const home = flowrynHome(io.env);
  let config: FlowrynConfig;
  try {
    config = loadConfig(home).config;
  } catch {
    config = defaultConfig(home);
  }
  return {
    home: io.env.HOME ?? homedir(),
    flowrynBacklog: config.tasks.backlog,
    flowrynTodos: config.tasks.todos,
    flowrynDb: stateFiles(config.state_dir).db,
    secrets: stateFiles(config.state_dir).secrets,
    globalLaws: globalLawsPath(home),
    tasksAxiFile: io.env.TASKS_AXI_FILE ?? null,
    ...leaderScopeLists(io, config),
    folderReader,
  };
}

/**
 * A leader of a home with more than one scope: Flowryn's shared task stores and its scope's list
 * of other scopes' folders are denied, and the other scopes' code its `reads` names is read-only
 * (src/leader/scope-guard.ts). `flowryn lead` puts the scope in the leader's environment; a leader
 * with none (an unconfirmed launch) is denied every list's folders, read-only ones included.
 */
function leaderScopeLists(io: CliIo, config: FlowrynConfig): { scopeDenied: string[]; scopeReadOnly: string[] } {
  const none = { scopeDenied: [], scopeReadOnly: [] };
  if (!io.env.FLOWRYN_TOKEN?.startsWith("fwl_")) return none;
  let scopes: string[];
  try {
    scopes = Object.keys(accountsConfig(config).scopes);
  } catch {
    return none;
  }
  if (scopes.length < 2) return none;
  const scope = io.env.FLOWRYN_LEADER_SCOPE ?? "";
  if (scopes.includes(scope)) {
    const own = readScopeDeny(config.state_dir, scope);
    return { scopeDenied: [...sharedStores(config), ...own.paths], scopeReadOnly: own.readable };
  }
  const every = scopes.map((s) => readScopeDeny(config.state_dir, s));
  return { scopeDenied: [...sharedStores(config), ...every.flatMap((l) => [...l.paths, ...l.readable])], scopeReadOnly: [] };
}

/**
 * A hook's tool call from its JSON input, or null when it names none. The role
 * comes from the token's readable prefix: a leader session's token is `fwl_`.
 */
function hookToolCall(io: CliIo, harness: Harness, raw: string): ToolCall | null {
  const input = parseRecord(raw);
  if (!input || typeof input.tool_name !== "string" || input.tool_name.length === 0) return null;
  const toolInput = isRecord(input.tool_input) ? input.tool_input : {};
  const cwd = typeof input.cwd === "string" && input.cwd.length > 0 ? input.cwd : process.cwd();
  return { harness, role: io.env.FLOWRYN_TOKEN?.startsWith("fwl_") ? "leader" : "worker", toolName: input.tool_name, toolInput, cwd };
}

/**
 * The toolkit verdict for a hook's tool call, made here in the hook process so it holds with the daemon
 * down or slow (src/policy/toolkit.ts), and, for a Claude leader's Bash call that no rule denies, the
 * leader-prompt rule's allowance (null: leave it to Claude).
 */
async function localVerdict(io: CliIo, harness: Harness, raw: string): Promise<{ verdict: ToolkitVerdict | null; allow: LeaderAllowance | null }> {
  const toolCall = hookToolCall(io, harness, raw);
  if (!toolCall) return { verdict: null, allow: null };
  const paths = toolkitPaths(io);
  const command = toolCall.toolName.toLowerCase() === "bash" && typeof toolCall.toolInput.command === "string" ? toolCall.toolInput.command : null;
  if (command === null) return { verdict: toolkitVerdict(toolCall, paths), allow: null };
  const pushed = await pushFacts(command, toolCall.cwd!, paths.home);
  const leader = toolCall.role === "leader" && harness === "claude" ? leaderFacts(io, paths, toolCall.cwd) : undefined;
  const postedText = readPostedFiles(postedFiles(shellCommands(command), toolCall.cwd, paths.home));
  const responseElapsedMs = toolCall.role === "worker" && harness === "claude" ? replyElapsedMs(parseRecord(raw) ?? {}, Date.now()) : undefined;
  const verdict = toolkitVerdict(toolCall, paths, { ...pushed, postedText, userAway: opensLavishPageIn(command) && userAway(paths.flowrynDb), leader, responseElapsedMs });
  return { verdict, allow: verdict === null && leader ? leaderAllow(toolCall, paths, leader) : null };
}

/** The largest body file the em-dash rule reads; a bigger one goes unchecked. */
const POSTED_FILE_MAX_BYTES = 1024 * 1024;

/**
 * The texts of the body files a post names, for the em-dash rule (src/policy/toolkit.ts postedFiles), by path.
 * Only a regular file (a link's target included) of at most POSTED_FILE_MAX_BYTES is read: a pipe or device
 * is opened without blocking and never read, so the hook cannot hang. Any other file, or one
 * that fails to read, is left out and goes unchecked, as before the rule.
 */
export function readPostedFiles(files: readonly string[]): Map<string, string> {
  const texts = new Map<string, string>();
  for (const file of files) {
    const text = readPostedFile(file);
    if (text !== null) texts.set(file, text);
  }
  return texts;
}

function readPostedFile(file: string): string | null {
  let fd: number | null = null;
  try {
    fd = openSync(file, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK);
    const stat = fstatSync(fd);
    return stat.isFile() && stat.size <= POSTED_FILE_MAX_BYTES ? readFileSync(fd, "utf8") : null;
  } catch {
    return null;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

/** The most of a transcript's end the cache-wait fact reads: far more than one reply's lines and tool results. */
export const REPLY_SCAN_BYTES = 2 * 1024 * 1024;

/**
 * For the cache-wait rule (src/policy/toolkit.ts): how long the reply that made this Bash call has run, from its
 * request's start, read from the session transcript Claude passes the hook (docs/notes/2026-12-31-a-worker-s-b7.md).
 * The start is the main-thread `api-request` line before the call's assistant line, else that assistant message's
 * earliest line. Claude writes the transcript lazily: a reply's first call is usually not on disk yet, but its request
 * line is (spike c18), so a call not found is timed from that (openRequestStart).
 * Undefined when the hook cannot tell: no transcript or id, a subagent's call (it is in its own file), no line of the
 * reply in the last REPLY_SCAN_BYTES. Read like readPostedFile: a regular file only, opened without blocking.
 */
export function replyElapsedMs(hookInput: Record<string, unknown>, now: number): number | undefined {
  const { transcript_path: transcript, tool_use_id: id } = hookInput;
  if (typeof transcript !== "string" || typeof id !== "string" || id.length === 0 || hookInput.agent_id) return undefined;
  const lines = readTailLines(transcript, REPLY_SCAN_BYTES);
  if (!lines) return undefined;
  const at = lines.findLastIndex((line) => line.includes(`"id":"${id}"`) && line.includes('"type":"assistant"'));
  const start = at === -1 ? openRequestStart(lines) : replyStart(lines, at);
  return start === null || start > now ? undefined : now - start;
}

/**
 * Walk back from the call's assistant line to its reply's request line. The results of the reply's earlier calls lie
 * between its assistant lines and are passed over; a prompt or another reply's assistant line ends the walk.
 */
function replyStart(lines: readonly string[], at: number): number | null {
  const message = parseRecord(lines[at]!)?.message;
  const messageId = isRecord(message) ? message.id : undefined;
  let earliest: number | null = null;
  for (let i = at; i >= 0; i--) {
    const entry = parseRecord(lines[i]!);
    if (!entry) continue;
    const ts = typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : Number.NaN;
    if (isMainRequest(entry)) return Number.isFinite(ts) ? ts : earliest;
    if (entry.type === "user" && !hasBlock(entry, "tool_result")) break;
    if (entry.type !== "assistant") continue;
    if (!isRecord(entry.message) || entry.message.id !== messageId) break;
    if (Number.isFinite(ts)) earliest = earliest === null ? ts : Math.min(earliest, ts);
  }
  return earliest;
}

/**
 * The newest main-thread request's start, for a call not written yet; null when a prompt, a tool result or a tool call
 * follows it, because it may then be an earlier reply's and the call's own request not on disk either.
 */
function openRequestStart(lines: readonly string[]): number | null {
  for (const line of lines.toReversed()) {
    const entry = parseRecord(line);
    if (!entry) continue;
    if (isMainRequest(entry)) {
      const ts = typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : Number.NaN;
      return Number.isFinite(ts) ? ts : null;
    }
    if (entry.type === "user" || hasBlock(entry, "tool_use")) return null;
  }
  return null;
}

function isMainRequest(entry: Record<string, unknown>): boolean {
  return entry.type === "api-request" && entry.querySource === "repl_main_thread";
}

/** Whether a user or assistant line holds a content block of this type. */
function hasBlock(entry: Record<string, unknown>, type: "tool_use" | "tool_result"): boolean {
  if (entry.type !== "user" && entry.type !== "assistant") return false;
  const content = isRecord(entry.message) ? entry.message.content : undefined;
  return Array.isArray(content) && content.some((block) => isRecord(block) && block.type === type);
}

/** A JSON object, or null for anything else. */
function parseRecord(text: string): Record<string, unknown> | null {
  try {
    const value = JSON.parse(text) as unknown;
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

/** A regular file's last `maxBytes`, as whole lines (a cut first line is dropped); null when it cannot be read. */
function readTailLines(file: string, maxBytes: number): string[] | null {
  let fd: number | null = null;
  try {
    fd = openSync(file, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile()) return null;
    const length = Math.min(stat.size, maxBytes);
    const buffer = Buffer.alloc(length);
    const read = readSync(fd, buffer, 0, length, stat.size - length);
    const lines = buffer.subarray(0, read).toString("utf8").split("\n");
    return length < stat.size ? lines.slice(1) : lines;
  } catch {
    return null;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

function realpathOrNull(path: string): string | null {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

/** What the leader-prompt rule reads: the known folders (registered checkouts and Flowryn's home), the user's own Claude allows, and, for the away gate pass only, the away flag. */
function leaderFacts(io: CliIo, paths: ToolkitPaths, cwd: string | null): LeaderFacts {
  const home = flowrynHome(io.env);
  const roots = [home, ...registeredCheckouts(paths.flowrynDb)].map(realpathOrNull).filter((p): p is string => p !== null);
  const claudeDir = io.env.CLAUDE_CONFIG_DIR ?? join(paths.home, ".claude");
  const settings = [join(claudeDir, "settings.json"), join(leaderDir(home), "claude-settings.json"), ...(cwd ? [join(cwd, ".claude", "settings.json"), join(cwd, ".claude", "settings.local.json")] : [])];
  return { roots, realpath: realpathOrNull, userAllows: readUserAllows(settings, paths.home), userAway: () => userAway(paths.flowrynDb) };
}

/** The registered projects' checkouts, read-only from flowryn.db; none when it cannot be read (Flowryn's home stays known). */
function registeredCheckouts(dbPath: string): string[] {
  let db: Db | null = null;
  try {
    db = openDb(dbPath, { readonly: true });
    return listProjects(db).map((p) => p.path);
  } catch {
    return [];
  } finally {
    db?.close();
  }
}

/**
 * The user's Claude allows from these settings files: `Bash(...)` allow rules and additional
 * directories. A missing file adds nothing; one that exists but cannot be read or parsed makes the
 * whole answer null, since the rule then cannot tell what the user allows.
 */
export function readUserAllows(files: readonly string[], home: string): UserAllows | null {
  const bashRules: string[] = [];
  const directories: string[] = [];
  for (const file of files) {
    if (!existsSync(file)) continue;
    let permissions: { allow?: unknown; additionalDirectories?: unknown };
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as { permissions?: unknown };
      permissions = parsed.permissions && typeof parsed.permissions === "object" ? (parsed.permissions as typeof permissions) : {};
    } catch {
      return null;
    }
    for (const rule of Array.isArray(permissions.allow) ? permissions.allow : []) {
      if (rule === "Bash") bashRules.push("*");
      const inner = typeof rule === "string" ? /^Bash\(([\s\S]*)\)$/.exec(rule) : null;
      if (inner) bashRules.push(inner[1]!);
    }
    for (const dir of Array.isArray(permissions.additionalDirectories) ? permissions.additionalDirectories : []) {
      if (typeof dir !== "string") continue;
      const real = realpathOrNull(dir === "~" || dir.startsWith("~/") ? home + dir.slice(1) : dir);
      if (real) directories.push(real);
    }
  }
  return { bashRules, directories };
}

/**
 * The review-page-away rule's fact, and the away gate pass's: `flowryn away` is on, read from flowryn.db
 * (one meta row, no ioreg probe in a hook). Unreadable counts as here: the page rule fails open, and
 * the gate pass is not allowed, so it prompts as before.
 */
function userAway(dbPath: string): boolean {
  return readAwayFlag(dbPath, Date.now()) === true;
}

/** How long the config-reload rule waits for the daemon to record the SIGHUP it sent. */
const RELOAD_WAIT_MS = 3_000;
const RELOAD_POLL_MS = 50;
const RELOAD_PREFIX = "Flowryn (config-reload): config.toml changed;";

type ReloadStatus = { at: string; outcome: "accepted" | "rejected"; error: string | null };

/** The daemon's last reload (null: none since it started), or undefined when it does not answer. */
async function lastReload(io: CliIo): Promise<ReloadStatus | null | undefined> {
  const reply = await call(io, CONFIG_VERB, {}, WORKER_TIMEOUTS).catch(() => null);
  if (!reply?.ok) return undefined;
  return ((reply.data ?? {}) as { reload?: ReloadStatus | null }).reload ?? null;
}

/**
 * The config-reload rule (src/policy/toolkit.ts writesConfig, lesson l91): a call that wrote the
 * daemon's config.toml SIGHUPs the daemon and waits for the reload it records (daemon.config), so
 * the agent's next step sees the edit in force, or the reason it was refused. Null for any other call.
 */
async function reloadAfterConfigWrite(io: CliIo, harness: Harness, raw: string): Promise<string | null> {
  const toolCall = hookToolCall(io, harness, raw);
  // Only the home and the config's path: every post-tool runs this, so it does not parse config.toml.
  if (!toolCall || !writesConfig(toolCall, { home: io.env.HOME ?? homedir(), config: configPath(flowrynHome(io.env)) })) return null;
  const before = await lastReload(io);
  const pinged = before === undefined ? null : await call(io, PING_VERB, {}, WORKER_TIMEOUTS).catch(() => null);
  const pid = pinged?.ok ? (pinged.data as { pid?: unknown } | undefined)?.pid : null;
  if (typeof pid !== "number") return `${RELOAD_PREFIX} the daemon is not answering, so it reads the file when it next starts (flowryn daemon status)`;
  try {
    process.kill(pid, "SIGHUP");
  } catch (error) {
    return `${RELOAD_PREFIX} SIGHUP to the daemon (pid ${pid}) failed: ${(error as Error).message}; reload it with flowryn daemon restart`;
  }
  const deadline = Date.now() + RELOAD_WAIT_MS;
  while (Date.now() < deadline) {
    await Bun.sleep(RELOAD_POLL_MS);
    const after = await lastReload(io);
    if (!after || after.at === before?.at) continue;
    return after.outcome === "accepted" ? `${RELOAD_PREFIX} config reloaded` : `${RELOAD_PREFIX} rejected: ${after.error ?? "no reason recorded"}; the daemon keeps its last valid config`;
  }
  return `${RELOAD_PREFIX} SIGHUP sent, but the daemon has not recorded the reload yet; check flowryn config`;
}

/** How long the hook reads one push's commits before it lets the push go unchecked. */
const PUSH_READ_MS = 3_000;

/**
 * The paths a line's pushes would carry (the remember-push law, src/policy/global-laws.ts):
 * each push's commits that no remote-tracking branch holds yet, read with git. A read that
 * fails leaves that push unchecked, as a hook steps aside; null when the line pushes nothing.
 */
async function pushFacts(command: string, cwd: string, home: string): Promise<PushFacts | null> {
  const pushes = pushSources(shellCommands(command), cwd, home);
  if (pushes.length === 0) return null;
  const paths: string[] = [];
  for (const push of pushes) {
    const out = await runBounded(pushedPathsArgv(push), { label: "git log (push check)", timeoutMs: PUSH_READ_MS, stderr: "ignore" });
    if (out.code === 0) paths.push(...out.stdout.split("\n").filter((p) => p.length > 0));
  }
  return { pushedPaths: paths };
}

const SLOW_HOOKS: Record<string, { connectMs: number; replyMs: number }> = { "merge-summary": CONFIRM_TOOL_TIMEOUTS, "gate-summary": CONFIRM_TOOL_TIMEOUTS, "approval-key": CONFIRM_TOOL_TIMEOUTS };

/**
 * How long a hook waits for the daemon. A Claude leader's AskUserQuestion PostToolUse waits like a confirm tool: you have just
 * answered, and the daemon records your chat-answer grant whether or not the hook is still there to hand its line to
 * the leader. A hook that stepped aside after 2 s would leave a live grant the leader never hears of, and you asked again.
 * Its prompt hook waits the same way while `chat-question` has left an item you may answer by typing.
 */
function hookTimeouts(io: CliIo, name: string, harness: Harness, input: string): { connectMs: number; replyMs: number } {
  const slow = SLOW_HOOKS[name];
  if (slow) return slow;
  if (name === "prompt" && harness === "claude") return typedAnswerMayFollow(io) ? CONFIRM_TOOL_TIMEOUTS : WORKER_TIMEOUTS;
  if (name !== "post-tool" || harness !== "claude") return WORKER_TIMEOUTS;
  const toolCall = hookToolCall(io, harness, input);
  return toolCall?.role === "leader" && toolCall.toolName === "AskUserQuestion" ? CONFIRM_TOOL_TIMEOUTS : WORKER_TIMEOUTS;
}

/** A leader token's session has a live typed-answer item, read from flowryn.db; unreadable counts as none. */
function typedAnswerMayFollow(io: CliIo): boolean {
  const token = io.env.FLOWRYN_TOKEN;
  if (!token?.startsWith("fwl_")) return false;
  let db: Db | null = null;
  try {
    db = openDb(toolkitPaths(io).flowrynDb, { readonly: true });
    return typedAnswerPending(db, hashToken(token), Date.now());
  } catch {
    return false;
  } finally {
    db?.close();
  }
}

function signalHook(name: string, summary: string): VerbSpec {
  return {
    name: `hook ${name}`,
    summary,
    positionals: [],
    flags: { harness: { type: "string", help: "claude (default) or pi", placeholder: "harness", values: HARNESS_IDS } },
    kind: "local",
    roles: ["worker", "hook"],
    async local(args, io) {
      const harness = harnessOf(stringArg(args, "harness"));
      const input = await readInput(io);
      const local = name === "pre-tool" ? await localVerdict(io, harness, input) : null;
      const verdict = local?.verdict ?? null;
      const toolkit = verdict ? { toolkit: JSON.stringify({ rule: verdict.rule, tool: verdict.tool }) } : {};
      // A leader's session start reports the login folder this process runs on, for the daemon's check (src/leader/login.ts).
      const login = name === "session-start" ? { login: JSON.stringify({ config_dir: io.env.CLAUDE_CONFIG_DIR ?? null, agent_dir: io.env.PI_CODING_AGENT_DIR ?? null }) } : {};
      const reloaded = name === "post-tool" && harness === "claude" && !io.json ? await reloadAfterConfigWrite(io, harness, input) : null;
      const reply = await call(io, `hook.${name}`, { harness, input, "started-at": processStart(), ...toolkit, ...login }, hookTimeouts(io, name, harness, input)).catch(() => null);
      if (reloaded !== null) {
        const steer = reply?.ok && typeof (reply.data as Record<string, unknown> | undefined)?.context === "string" ? `\n\n${(reply.data as { context: string }).context}` : "";
        io.stdout(JSON.stringify({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: reloaded + steer } }) + "\n");
        return 0;
      }
      // A toolkit denial never waits on the daemon: down, slow or refusing, the call is still denied.
      if (verdict && harness === "claude" && !io.json) {
        const data = reply?.ok ? ((reply.data ?? {}) as Record<string, unknown>) : {};
        const steer = data.permission === "deny" && typeof data.reason === "string" ? `${data.reason} ` : "";
        io.stdout(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: steer + verdict.reason } }) + "\n");
        return 0;
      }
      // leader-prompt: a known-safe leader call runs without a prompt, unless the daemon has its own answer (an ask, a deny).
      const allow = (reason: string) => io.stdout(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", permissionDecisionReason: reason } }) + "\n");
      const allowance = local?.allow && !io.json ? local.allow : null;
      if (!reply || !reply.ok) {
        // An allow that stands on the daemon's answer (the away gate pass) has none: Claude decides, as before.
        if (allowance && !allowance.needsDaemon) allow(allowance.reason);
        return 0;
      }
      const data = (reply.data ?? {}) as Record<string, unknown>;
      if (io.json) {
        io.stdout(JSON.stringify(data) + "\n");
        return 0;
      }
      // A leader's merge or discard: Claude asks you before it runs (design section 7, M0 c08).
      if (harness === "claude" && name === "pre-tool" && typeof data.permission === "string") {
        io.stdout(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: data.permission, permissionDecisionReason: String(data.reason ?? "") } }) + "\n");
        return 0;
      }
      if (allowance) {
        allow(allowance.reason);
        return 0;
      }
      const event = HOOK_EVENT[name];
      if (harness === "claude" && event && typeof data.context === "string") {
        io.stdout(JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: data.context } }) + "\n");
      }
      return 0;
    },
  };
}

/**
 * Both Pi extensions' tool_call check: the toolkit verdict for one call
 * ({tool_name, tool_input, cwd} on stdin), made here without the daemon. It
 * prints {"block": true, "reason": ...} or {}, and tells the daemon of a
 * denial best effort (hook.tool-denied, the toolkit.denied event).
 */
const toolCheck: VerbSpec = {
  name: "hook tool-check",
  summary: "Hook (Pi): may this tool call run under the toolkit rules; prints {block, reason} or {}",
  positionals: [],
  flags: { harness: { type: "string", help: "pi (default here) or claude", placeholder: "harness", values: HARNESS_IDS } },
  kind: "local",
  roles: ["worker", "hook"],
  async local(args, io) {
    const harness = stringArg(args, "harness") === "claude" ? "claude" : "pi";
    const input = await readInput(io);
    const { verdict } = await localVerdict(io, harness, input);
    if (!verdict) {
      io.stdout("{}\n");
      return 0;
    }
    // Only the tool's name goes to the daemon: the event never holds the command.
    const named = JSON.stringify({ tool_name: (JSON.parse(input) as { tool_name?: unknown }).tool_name });
    await call(io, "hook.tool-denied", { harness, input: named, toolkit: JSON.stringify({ rule: verdict.rule, tool: verdict.tool }) }, WORKER_TIMEOUTS).catch(() => null);
    io.stdout(JSON.stringify({ block: true, reason: verdict.reason, rule: verdict.rule }) + "\n");
    return 0;
  },
};

/**
 * The waiter. Claude: an asyncRewake Stop hook; exit 2 with one line on stderr
 * wakes the idle session (M0 c01). Pi: the extension's long poll; one JSON
 * line on stdout with the steer or a control command.
 */
const waitSteer: VerbSpec = {
  name: "hook wait-steer",
  summary: "Wait for a steer and wake the worker (Claude asyncRewake waiter, Pi long poll)",
  positionals: [],
  flags: { harness: { type: "string", help: "claude (default) or pi", placeholder: "harness", values: HARNESS_IDS } },
  kind: "local",
  roles: ["worker"],
  async local(args, io) {
    const harness = harnessOf(stringArg(args, "harness"));
    await readInput(io);
    if (!io.env.FLOWRYN_TOKEN) return 0;
    const waiter = ulid();
    const deadline = Date.now() + WAITER_MAX_MS;
    const orphaned = orphanCheck();
    while (Date.now() < deadline) {
      if (orphaned()) return 0;
      const reply = await call(io, "hook.wait-steer", { harness, waiter }, WAITER_TIMEOUTS).catch(() => null);
      if (!reply) {
        await Bun.sleep(WAITER_RETRY_MS);
        continue;
      }
      if (!reply.ok) {
        const code = reply.error?.code;
        // The run ended or its token changed: nothing left to wait for.
        if (code === "bad_token" || code === "not_found" || code === "protocol_mismatch") return 0;
        await Bun.sleep(WAITER_RETRY_MS);
        continue;
      }
      const data = (reply.data ?? {}) as { exit?: boolean; wait?: boolean; command?: string; fire?: { id: string; line: string } };
      if (data.exit) {
        if (harness === "pi") io.stdout(JSON.stringify({ exit: true }) + "\n");
        return 0;
      }
      if (data.command) {
        io.stdout(JSON.stringify({ command: data.command }) + "\n");
        return 0;
      }
      if (data.fire) {
        if (harness === "pi") {
          io.stdout(JSON.stringify({ steer: data.fire }) + "\n");
          return 0;
        }
        io.stderr(`${data.fire.line}\n`);
        return 2;
      }
    }
    return 0;
  },
};

/**
 * The leader's P0 waiter. Claude: an asyncRewake hook at SessionStart and
 * every Stop; exit 2 with the one P0 line on stderr wakes an idle session
 * (M0 c01). Pi: the leader extension's long poll; one JSON line on stdout.
 * Exits 0 silently when superseded, when the session ends or another session holds the lease.
 */
const waitP0: VerbSpec = {
  name: "hook wait-p0",
  summary: "Leader: wait for a P0 to push (Claude asyncRewake waiter, Pi long poll)",
  positionals: [],
  flags: { harness: { type: "string", help: "claude (default) or pi", placeholder: "harness", values: HARNESS_IDS } },
  kind: "local",
  roles: ["hook"],
  async local(args, io) {
    const harness = harnessOf(stringArg(args, "harness"));
    await readInput(io);
    if (!io.env.FLOWRYN_TOKEN) return 0;
    const waiter = ulid();
    const deadline = Date.now() + WAITER_MAX_MS;
    const exit = () => {
      if (harness === "pi") io.stdout(JSON.stringify({ exit: true }) + "\n");
      return 0;
    };
    const orphaned = orphanCheck();
    while (Date.now() < deadline) {
      if (orphaned()) return 0;
      const reply = await call(io, "hook.wait-p0", { harness, waiter }, WAITER_TIMEOUTS).catch(() => null);
      if (!reply) {
        await Bun.sleep(WAITER_RETRY_MS);
        continue;
      }
      if (!reply.ok) {
        const code = reply.error?.code;
        if (code === "bad_token" || code === "not_found" || code === "protocol_mismatch" || code === "role_refused") return exit();
        await Bun.sleep(WAITER_RETRY_MS);
        continue;
      }
      const data = (reply.data ?? {}) as { exit?: boolean; wait?: boolean; fire?: { id: string; line: string; mode: string } };
      if (data.exit) return exit();
      if (data.fire) {
        if (harness === "pi") {
          io.stdout(JSON.stringify({ deliver: data.fire }) + "\n");
          return 0;
        }
        io.stderr(`${data.fire.line}\n`);
        return 2;
      }
    }
    return exit();
  },
};

export const HOOK_CLI_VERBS: VerbSpec[] = [
  signalHook("worker-start", "Worker hook: session start; reports the session id and cwd for the isolation check"),
  signalHook("prompt", "Hook: a turn started; a leader gets its P1 digest"),
  signalHook("pre-tool", "Hook: a tool is about to run; the toolkit rules or an urgent steer may block it"),
  toolCheck,
  signalHook("post-tool", "Hook: a tool finished; may print a pending steer as context"),
  signalHook("tool-failed", "Hook: a tool failed; its urgent-steer clock stops"),
  signalHook("permission-denied", "Hook: Claude denied a tool call; a blocked prompt gets its follow-up steer"),
  signalHook("stop", "Hook: a turn ended; may continue it with a steer (worker) or a P0 (leader)"),
  signalHook("stop-failure", "Hook: a turn ended in an API error"),
  signalHook("session-end", "Hook: the harness session ended"),
  waitSteer,
  signalHook("steer-carried", "Worker hook (Pi): how the extension delivered a steer"),
  signalHook("steer-seen", "Worker hook (Pi): steers that reached a model request"),
  signalHook("preempt", "Worker hook (Pi): may the extension cut its running tool for an urgent steer"),
  signalHook("session-start", "Leader hook: session start or compaction; prints the briefing"),
  signalHook("notify", "Hook: you went inactive or came back (leader); Claude's usage-limit notifications"),
  signalHook("delivered", "Leader hook (Pi): a pushed P0 was delivered or declined"),
  signalHook("merge-summary", "Leader hook (Pi): what a merge would land, for the flowryn_merge confirm"),
  signalHook("gate-summary", "Leader hook (Pi): a task's open review gate, for the flowryn_gate_pass confirm"),
  signalHook("approval-key", "Leader hook (Pi): a fresh approval key for the lease holder's extension"),
  waitP0,
];
