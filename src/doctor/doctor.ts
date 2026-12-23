import { accessSync, constants, copyFileSync, existsSync, renameSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { configProblems, loadConfig, resolveTool, TOOL_NAMES, whichTool, type FlowrynConfig, type ToolName } from "../config/config.ts";
import { configuredTerminals, workersConfig, type WorkersConfig } from "../config/workers.ts";
import { treehouseVersion } from "../runtime/treehouse.ts";
import { flowrynHome, runDir, socketPath, stateFiles } from "../config/paths.ts";
import { divergedMigrations, integrityProblems, LATEST_SCHEMA_VERSION, openDb, schemaVersion, type Db } from "../db/db.ts";
import { listBackups } from "../db/backup.ts";
import { listTasks, processRunner, tasksAxiVersion } from "../journal/tasks-axi.ts";
import { isLoaded, plistPath, PROCESS_TYPE, readInstalledPlist, selfCommand, serviceLabel } from "../service/launchd.ts";
import { isLockHeld, tryExclusiveLock } from "../util/flock.ts";
import { canCreateOrWrite } from "../util/fsx.ts";
import { PINNED_TASKS_AXI, PROTO, VERIFIED_LAVISH_AXI, VERSION } from "../version.ts";
import type { Reply } from "../api/envelope.ts";
import { configSectionProblems } from "../config/effective.ts";
import { notifyConfig } from "../config/leader.ts";
import { POLICY_MODE_LINES, policyMode } from "../config/policy.ts";
import { HARNESS_IDS, type HarnessId } from "../harness/types.ts";
import { harnessVersion } from "../lifecycle/fleet-services.ts";
import { contractsCommand, unverifiedReason } from "../lifecycle/harness-gate.ts";
import { BASELINE_REVISION, contractRevision } from "../contracts/revision.ts";
import { HerdrClient } from "../runtime/herdr/client.ts";
import { resolveHerdrSocket } from "../runtime/herdr/socket.ts";
import { HcClient } from "../runtime/hc/client.ts";
import { HcRuntime } from "../runtime/hc/runtime.ts";
import { resolveHcSocket } from "../runtime/hc/socket.ts";
import { loadExtensionSource } from "../harness/pi/adapter.ts";
import { capacityConfig, workflowsConfig } from "../config/workflows.ts";
import { INSTALL_HINTS } from "../init/install.ts";
import { checkHost, hostNeeds, hostReadings } from "../sched/host.ts";
import { judgeQuota, probeQuota, quotaTarget, type QuotaReading } from "../sched/quota.ts";
import { resumeCommand } from "../sched/usage.ts";
import { githubConfig } from "../config/delivery.ts";
import { ghAuthToken, sendsToken, type GhToken } from "../forge/github.ts";
import { accountsConfig, type Account } from "../config/accounts.ts";
import { nmChecks } from "./nomistakes.ts";
import { brokenGitLink, projectWorktrees, relinkHint } from "../lifecycle/relink.ts";
import { isRecord } from "../util/record.ts";

export type CheckStatus = "ok" | "warn" | "fail" | "info";

export interface Check {
  check: string;
  status: CheckStatus;
  detail: string;
}

export interface DoctorEnv {
  env: NodeJS.ProcessEnv;
  ping: () => Promise<Reply | null>;
}

/** Tools M1 cannot work without; the rest are needed from M2 on, and these only for what uses them. */
const REQUIRED_TOOLS: readonly ToolName[] = ["tasks_axi", "git", "node"];
const OPTIONAL_TOOLS: Partial<Record<ToolName, string>> = {
  no_mistakes: "not found (optional: the no-mistakes delivery mode needs it)",
  docker: "not found (optional: visual QA runs Docker environments, and the capacity check counts them)",
  lavish_axi: "not found (optional: a review's questions are then answered only through the leader)",
  herdr_app: "not found (optional: workers' tabs in Herdr.app then keep the app's own names)",
  gh_axi: "not found (every GitHub job uses it; the github rule names it)",
  chrome_devtools_axi: "not found (the browser for visual QA; the browser rule names it)",
  acli: "not found (jira-axi runs it for every call)",
  jira_axi: "not found (optional: Jira; the jira rule names it)",
  sqlite_axi: "not found (optional: SQLite reads; the sqlite rule names it)",
  treehouse: "not found (optional: run worktrees then come from git, not a reusable pool; the worktree rule names it)",
  quota_axi: "not found (the quota floor reads it before a new Claude run; without it nothing waits on the quota)",
  bun: "not found (optional: without it the daemon does not build Flowryn after a Flowryn merge)",
};

/** Some workflow holds the browser pool in a stage (visual QA; the default feature-ui does). */
function usesBrowser(config: FlowrynConfig): boolean {
  try {
    return Object.values(workflowsConfig(config)).some((wf) => wf.stages.some((stage) => stage.pools.includes("browser")));
  } catch {
    return false;
  }
}

/** The quota floor is on: the scheduler reads quota-axi before a new Claude run. */
function quotaFloorOn(config: FlowrynConfig): boolean {
  try {
    return capacityConfig(config).quota.floor > 0;
  } catch {
    return false;
  }
}

/**
 * A missing optional tool is info, except the toolkit's while something
 * depends on it (Q6): gh-axi always (every GitHub job), chrome-devtools-axi
 * while a workflow runs a browser stage, acli while jira-axi is installed,
 * and quota-axi while the quota floor is on.
 */
function missingStatus(config: FlowrynConfig, name: ToolName, which: Which): CheckStatus {
  if (REQUIRED_TOOLS.includes(name)) return "fail";
  if (name === "gh_axi") return "warn";
  if (name === "chrome_devtools_axi") return usesBrowser(config) ? "warn" : "info";
  if (name === "acli") return locate(config, "jira_axi", which) ? "warn" : "info";
  if (name === "quota_axi") return quotaFloorOn(config) ? "warn" : "info";
  return "info";
}

type Which = (binary: string) => string | null;

/** resolveTool, with the PATH lookup passed in (tests). */
function locate(config: FlowrynConfig, name: ToolName, which: Which): string | null {
  return config.tools[name] ?? whichTool(name, which);
}

/**
 * chrome-devtools-axi starts chrome-devtools-mcp from a global install, or else
 * fetches `npx -y chrome-devtools-mcp@latest` on every start (unpinned, and off
 * the registry for a sandboxed run): suggest the global install.
 */
export function chromeMcpCheck(config: FlowrynConfig, env: NodeJS.ProcessEnv, which: Which = Bun.which): Check | null {
  if (!locate(config, "chrome_devtools_axi", which)) return null;
  if (env.CHROME_DEVTOOLS_AXI_MCP_PATH || which("chrome-devtools-mcp")) return null;
  return {
    check: "chrome-devtools-mcp",
    status: "info",
    detail: "not installed globally: chrome-devtools-axi fetches chrome-devtools-mcp@latest with npx on each start. Install: npm install -g chrome-devtools-mcp",
  };
}

const STALE_LOCK_MS = 30_000;

function executable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function toolChecks(config: FlowrynConfig, which: Which = Bun.which): Check[] {
  const checks: Check[] = [];
  for (const name of TOOL_NAMES) {
    const required = REQUIRED_TOOLS.includes(name);
    const configured = config.tools[name];
    const found = locate(config, name, which);
    if (configured && !existsSync(configured)) {
      checks.push({ check: `tool ${name}`, status: required ? "fail" : "warn", detail: `configured path is missing: ${configured}` });
    } else if (found && !executable(found)) {
      checks.push({ check: `tool ${name}`, status: required ? "fail" : "warn", detail: `not executable: ${found}` });
    } else if (configured) {
      checks.push({ check: `tool ${name}`, status: "ok", detail: configured });
    } else if (found) {
      checks.push({ check: `tool ${name}`, status: required ? "warn" : "info", detail: `found on PATH, not recorded in config: ${found} (flowryn init records it)` });
    } else {
      const detail = required ? "not found" : (OPTIONAL_TOOLS[name] ?? "not found (needed from M2)");
      checks.push({ check: `tool ${name}`, status: missingStatus(config, name, which), detail: `${detail}. Install: ${INSTALL_HINTS[name]}` });
    }
  }
  return checks;
}

/** lavish-axi's version against the one the review questions' poll was verified on; nothing when it is not installed. */
async function lavishCheck(config: FlowrynConfig): Promise<Check[]> {
  const lavish = resolveTool(config, "lavish_axi");
  if (!lavish || !existsSync(lavish)) return [];
  const node = resolveTool(config, "node");
  const path = [node ? dirname(node) : null, dirname(lavish), process.env.PATH ?? "/usr/bin:/bin"].filter(Boolean).join(":");
  let version = "";
  try {
    const proc = Bun.spawn([lavish, "--version"], { stdin: "ignore", stdout: "pipe", stderr: "ignore", env: { ...process.env, PATH: path } });
    const timer = setTimeout(() => proc.kill("SIGKILL"), 10_000);
    version = (await new Response(proc.stdout).text()).trim();
    clearTimeout(timer);
  } catch {
    version = "";
  }
  if (!/^\d+\.\d+\.\d+/.test(version)) return [{ check: "lavish-axi version", status: "warn", detail: `cannot read the version from ${lavish} --version` }];
  if (version !== VERIFIED_LAVISH_AXI) return [{ check: "lavish-axi version", status: "warn", detail: `${version}; review questions were verified against ${VERIFIED_LAVISH_AXI} (its poll output and prompt fields)` }];
  return [{ check: "lavish-axi version", status: "ok", detail: version }];
}

async function tasksChecks(config: FlowrynConfig): Promise<Check[]> {
  const tasksAxi = resolveTool(config, "tasks_axi");
  if (!tasksAxi || !existsSync(tasksAxi)) return [{ check: "tasks-axi", status: "fail", detail: "tasks-axi not found; the journal cannot apply intents" }];
  const runner = processRunner(tasksAxi, resolveTool(config, "node"));
  const checks: Check[] = [];
  const version = await tasksAxiVersion(runner);
  if (!version) checks.push({ check: "tasks-axi version", status: "fail", detail: `${tasksAxi} --version failed` });
  else if (version !== PINNED_TASKS_AXI) {
    checks.push({ check: "tasks-axi version", status: "warn", detail: `${version}; the journal was verified against ${PINNED_TASKS_AXI}` });
  } else checks.push({ check: "tasks-axi version", status: "ok", detail: version });
  for (const [label, file] of [["backlog", config.tasks.backlog], ["todos", config.tasks.todos]] as const) {
    try {
      const tasks = await listTasks(runner, file);
      if (!canCreateOrWrite(file)) throw new Error("not writable");
      const note = existsSync(file) ? `${tasks.length} tasks, writable` : "created on first write";
      checks.push({ check: `${label} file`, status: "ok", detail: `${file} (${note})` });
    } catch (error) {
      checks.push({ check: `${label} file`, status: "fail", detail: `${file}: ${(error as Error).message}` });
    }
    const lock = `${file}.lock`;
    if (existsSync(lock) && Date.now() - statSync(lock).mtimeMs > STALE_LOCK_MS) {
      checks.push({ check: `${label} lock`, status: "warn", detail: `${lock} is over 30 s old; tasks-axi never breaks it. Remove it if no tasks-axi is running.` });
    }
  }
  return checks;
}

export function databaseChecks(config: FlowrynConfig): Check[] {
  const { db: dbPath } = stateFiles(config.state_dir);
  if (!existsSync(dbPath)) return [{ check: "database", status: "info", detail: `${dbPath} does not exist yet; the daemon creates it` }];
  const checks: Check[] = [];
  const db = openDb(dbPath, { readonly: true });
  try {
    const problems = integrityProblems(db);
    checks.push(problems.length === 0 ? { check: "database", status: "ok", detail: `${dbPath} passes quick_check` } : { check: "database", status: "fail", detail: `quick_check: ${problems.slice(0, 3).join("; ")} (flowryn doctor --restore)` });
    const version = schemaVersion(db);
    const diverged = divergedMigrations(db);
    if (version > LATEST_SCHEMA_VERSION) checks.push({ check: "schema", status: "fail", detail: `schema ${version} is newer than this binary (${LATEST_SCHEMA_VERSION})` });
    else if (diverged.length > 0) {
      const list = diverged.map((m) => `${m.version} ran as "${m.recorded}", this binary's is "${m.expected}"`).join("; ");
      checks.push({ check: "schema", status: "fail", detail: `migrations from another branch: ${list}; the daemon refuses to start (flowryn doctor --restore)` });
    } else if (version < LATEST_SCHEMA_VERSION) checks.push({ check: "schema", status: "warn", detail: `schema ${version}; the daemon migrates to ${LATEST_SCHEMA_VERSION} on start` });
    else checks.push({ check: "schema", status: "ok", detail: `version ${version}` });
    if (version >= 1) {
      const pending = db.query("SELECT COUNT(*) AS n, MIN(created_at) AS oldest FROM intents WHERE state = 'pending'").get() as { n: number; oldest: number | null };
      const failed = (db.query("SELECT COUNT(*) AS n FROM intents WHERE state = 'failed'").get() as { n: number }).n;
      if (pending.n > 0 && pending.oldest !== null && Date.now() - pending.oldest > 60_000) {
        checks.push({ check: "journal", status: "warn", detail: `${pending.n} intent(s) pending, oldest ${Math.round((Date.now() - pending.oldest) / 1000)} s` });
      } else if (failed > 0) {
        checks.push({ check: "journal", status: "warn", detail: `${failed} intent(s) failed; see the backlog out of sync items` });
      } else checks.push({ check: "journal", status: "ok", detail: `${pending.n} pending, ${failed} failed` });
    }
  } finally {
    db.close();
  }
  const backups = listBackups(stateFiles(config.state_dir).backups);
  checks.push({ check: "backups", status: backups.length > 0 ? "ok" : "info", detail: backups.length > 0 ? `${backups.length} kept, newest ${basename(backups[backups.length - 1]!)}` : "none yet (nightly VACUUM INTO)" });
  return checks;
}

async function daemonChecks(home: string, config: FlowrynConfig, env: DoctorEnv): Promise<Check[]> {
  const checks: Check[] = [];
  const run = runDir(home);
  if (existsSync(run)) {
    const mode = statSync(run).mode & 0o777;
    checks.push(mode === 0o700 ? { check: "run dir", status: "ok", detail: `${run} (0700)` } : { check: "run dir", status: "fail", detail: `${run} is ${mode.toString(8)}; must be 0700` });
  }
  const reply = await env.ping();
  if (!reply) {
    const lock = stateFiles(config.state_dir).lock;
    const held = existsSync(lock) && isLockHeld(lock);
    checks.push({ check: "daemon", status: "warn", detail: `not answering on ${socketPath(home, env.env)}${held ? "; its state lock is held" : ""} (flowryn daemon start)` });
  } else if (!reply.ok && reply.error?.code === "protocol_mismatch") {
    checks.push({ check: "daemon", status: "fail", detail: `protocol mismatch: this CLI speaks ${PROTO}, the daemon ${String(reply.proto)}` });
  } else if (reply.ok) {
    const data = reply.data as { pid?: number; version?: string };
    const same = data.version === VERSION;
    checks.push({ check: "daemon", status: same ? "ok" : "warn", detail: `pid ${data.pid}, version ${data.version}${same ? "" : ` (this CLI is ${VERSION})`}` });
  }
  const label = serviceLabel(home);
  const plist = plistPath(label);
  if (process.platform === "darwin") {
    if (!existsSync(plist)) checks.push({ check: "launchd", status: "warn", detail: "agent not installed (flowryn daemon install)" });
    else {
      const loaded = await isLoaded(label);
      checks.push({ check: "launchd", status: loaded ? "ok" : "warn", detail: `${plist}${loaded ? " loaded" : " installed but not loaded"}` });
      checks.push(await processTypeCheck(plist));
    }
  }
  return checks;
}

/**
 * Whether the installed plist runs the daemon unthrottled. A plist written
 * before ProcessType Interactive leaves launchd's light resource limits on the
 * daemon and every verify child it runs, so timing checks fail regardless of
 * the change. `daemon restart` re-bootstraps the same plist, so only a
 * reinstall applies it.
 */
export async function processTypeCheck(plist: string, read: (path: string) => Promise<{ processType: string | null }> = readInstalledPlist): Promise<Check> {
  let processType: string | null;
  try {
    processType = (await read(plist)).processType;
  } catch (error) {
    return { check: "launchd throttle", status: "warn", detail: (error as Error).message };
  }
  if (processType === PROCESS_TYPE) return { check: "launchd throttle", status: "ok", detail: `ProcessType ${PROCESS_TYPE}` };
  const found = processType === null ? "no ProcessType" : `ProcessType ${processType}`;
  return {
    check: "launchd throttle",
    status: "warn",
    detail: `${plist} has ${found}, so launchd throttles the daemon and its verify children (timing checks fail); reinstall to apply: flowryn daemon install`,
  };
}

function binaryCheck(): Check | null {
  const command = selfCommand();
  if (command.length > 1) return { check: "binary", status: "info", detail: `development entry point (${command.join(" ")}); build with bun run build` };
  if (process.platform !== "darwin") return null;
  const verify = Bun.spawnSync(["/usr/bin/codesign", "--verify", "--strict", process.execPath]);
  return verify.exitCode === 0
    ? { check: "binary", status: "ok", detail: `${process.execPath} signature valid` }
    : { check: "binary", status: "fail", detail: `${process.execPath} signature invalid; rebuild (the build re-signs with codesign --force --sign -)` };
}

/** The Pi worker extension ships inside the binary; a build that lost it could not start a Pi worker. */
async function piExtensionCheck(): Promise<Check> {
  try {
    const source = await loadExtensionSource();
    return source.includes("project_trust")
      ? { check: "pi extension", status: "ok", detail: `embedded worker extension, ${source.length} bytes` }
      : { check: "pi extension", status: "fail", detail: "the embedded worker extension is not the Flowryn one" };
  } catch (error) {
    return { check: "pi extension", status: "fail", detail: `cannot read the embedded worker extension: ${(error as Error).message}` };
  }
}

/** Who goes without Herdr when it does not answer: workers, unless every project runs on herdr-core. */
export function herdrNeededBy(config: FlowrynConfig): string {
  try {
    if (!configuredTerminals(workersConfig(config)).has("herdr")) return "only a leader in a Herdr pane needs it";
  } catch {
    // An unreadable [workers] table is reported by its own check; say the worst here.
  }
  return "workers cannot start";
}

/** Is the Herdr session flowrynd drives reachable? Read-only: a ping on its socket. */
async function herdrCheck(config: FlowrynConfig): Promise<Check> {
  let resolution;
  try {
    resolution = await resolveHerdrSocket(config);
  } catch (error) {
    return { check: "herdr", status: "fail", detail: (error as Error).message };
  }
  if (!resolution.socket) return { check: "herdr", status: "warn", detail: `${resolution.reason}; ${herdrNeededBy(config)}` };
  try {
    await new HerdrClient(resolution.socket).call("ping", {}, 3_000);
    return { check: "herdr", status: "ok", detail: resolution.socket };
  } catch (error) {
    return { check: "herdr", status: "warn", detail: `${resolution.socket} does not answer (${(error as Error).message}); ${herdrNeededBy(config)}` };
  }
}

/**
 * With `[workers] terminal = "hc"`, or any `[projects.<id>] terminal = "hc"`: does the herdr-core socket answer
 * `hello` in generation 1? A socket connect only, never the hc CLI, which would start a stopped core (spike finding 2).
 */
export async function hcCheck(config: FlowrynConfig): Promise<Check | null> {
  let workers;
  try {
    workers = workersConfig(config);
  } catch {
    return null;
  }
  if (!configuredTerminals(workers).has("hc")) return null;
  const who = workers.terminal === "hc" ? "workers" : `workers of ${Object.keys(workers.project_terminals).filter((id) => workers.project_terminals[id] === "hc").join(", ")}`;
  const resolution = resolveHcSocket(config);
  if (!resolution.socket) return { check: "hc", status: "warn", detail: `${resolution.reason}; ${who} cannot start` };
  try {
    const hello = await new HcRuntime(new HcClient(resolution.socket)).hello();
    return { check: "hc", status: "ok", detail: `${resolution.socket}: hc ${hello.version ?? "?"}, generation ${String(hello.generation)}` };
  } catch (error) {
    return { check: "hc", status: "warn", detail: `${resolution.socket} does not answer hello in generation 1 (${(error as Error).message}); ${who} cannot start` };
  }
}

/**
 * Design section 5: dispatch refuses a harness version with no passing
 * contract run. Report each installed harness against the recorded passes.
 */
async function contractChecks(config: FlowrynConfig): Promise<Check[]> {
  const db = existsSync(stateFiles(config.state_dir).db) ? openDb(stateFiles(config.state_dir).db, { readonly: true }) : null;
  const checks: Check[] = [];
  try {
    for (const harness of HARNESS_IDS) {
      const binary = resolveTool(config, harness);
      if (!binary) continue;
      const version = await harnessVersion(harness as HarnessId, binary);
      if (!version) {
        checks.push({ check: `contract ${harness}`, status: "warn", detail: `cannot read the version from ${binary} --version` });
        continue;
      }
      checks.push(contractCheck(harness as HarnessId, version, db ? recordedPasses(db, harness, version) : []));
    }
  } finally {
    db?.close();
  }
  return checks;
}

/** The passes recorded for this harness version, any revision; one from before migration 23 is at the baseline revision. */
function recordedPasses(db: Db, harness: string, version: string): { revision: number; passed_at: number }[] {
  const schema = schemaVersion(db);
  if (schema < 2) return [];
  const sql =
    schema >= 23
      ? "SELECT revision, passed_at FROM harness_contracts WHERE harness = ?1 AND version = ?2 ORDER BY revision"
      : `SELECT ${BASELINE_REVISION} AS revision, passed_at FROM harness_contracts WHERE harness = ?1 AND version = ?2`;
  return db.query(sql).all(harness, version) as { revision: number; passed_at: number }[];
}

/** The contract check of an installed harness version: a pass at this build's contract revision, or why there is none. */
export function contractCheck(harness: HarnessId, version: string, passes: { revision: number; passed_at: number }[]): Check {
  const revision = contractRevision(harness);
  const current = passes.find((p) => p.revision === revision);
  if (current) return { check: `contract ${harness}`, status: "ok", detail: `${version} passed ${new Date(current.passed_at).toISOString().slice(0, 10)} at contract revision ${revision}` };
  const why = unverifiedReason(harness, version, revision, passes.map((p) => p.revision));
  return { check: `contract ${harness}`, status: "warn", detail: `${why}, so dispatch refuses it: ${contractsCommand(harness)}` };
}

/** A config that does not say whether macOS notifications are on gets them by default: say so, so it is a choice. */
export function notifyMacosCheck(config: FlowrynConfig): Check | null {
  const notify = config.extra.notify;
  const table = isRecord(notify) ? notify : {};
  if ("macos" in table) return null;
  return { check: "notify", status: "warn", detail: "[notify] has no macos key, so macOS notifications are on by default; set macos = true or false (flowryn init asks)" };
}

/**
 * `[notify] command`'s last run, from its `notification.command` events: a
 * failure warns, so a broken script is found before the night it is needed.
 * Nothing when no command is set (or [notify] is invalid: its config check says so).
 */
export function notifyCommandCheck(config: FlowrynConfig, db: Db | null): Check | null {
  let command: string;
  try {
    command = notifyConfig(config).command;
  } catch {
    return null;
  }
  if (command === "") return null;
  const last = db ? (db.query("SELECT ts, payload FROM events WHERE kind = 'notification.command' ORDER BY seq DESC LIMIT 1").get() as { ts: number; payload: string } | null) : null;
  if (!last) return { check: "notify command", status: "info", detail: "set, not run yet: flowryn notify test sends a sample through it" };
  const run = JSON.parse(last.payload) as { kind: string; ok: boolean; code: number; timed_out: boolean; stderr: string };
  const at = new Date(last.ts).toISOString().slice(0, 16).replace("T", " ");
  if (run.ok) return { check: "notify command", status: "ok", detail: `last ran ${at} (${run.kind})` };
  const why = run.timed_out ? "timed out" : `exit ${run.code}`;
  return { check: "notify command", status: "warn", detail: `last run ${at} (${run.kind}) failed: ${why}${run.stderr ? `: ${run.stderr}` : ""}; fix it, then flowryn notify test` };
}

function notifyCommandChecks(config: FlowrynConfig): Check[] {
  const { db: dbPath } = stateFiles(config.state_dir);
  const db = existsSync(dbPath) ? openDb(dbPath, { readonly: true }) : null;
  try {
    const check = notifyCommandCheck(config, db);
    return check ? [check] : [];
  } finally {
    db?.close();
  }
}

/**
 * Each project's checkout, and each open run's worktree link
 * (docs/notes/2026-11-01-flowryn-survive-a-xa.md): a moved checkout fails
 * with the command that gives the project its new path, a worktree whose
 * `.git` names a missing dir with the command that relinks it. Files only.
 */
export function checkoutChecks(db: Db): Check[] {
  const checks: Check[] = [];
  const projects = db.query("SELECT id, path FROM projects WHERE removed_at IS NULL ORDER BY id").all() as { id: string; path: string }[];
  const missing = new Set<string>();
  for (const p of projects) {
    if (existsSync(join(p.path, ".git"))) continue;
    missing.add(p.id);
    checks.push({ check: `project ${p.id}`, status: "fail", detail: `${p.path} has no git checkout; if it moved: flowryn project set ${p.id} --path <its new path>` });
  }
  for (const p of projects) {
    if (missing.has(p.id)) continue;
    for (const w of projectWorktrees(db, p.id)) {
      const broken = brokenGitLink(w.path);
      if (broken) checks.push({ check: `worktree ${w.task}`, status: "fail", detail: `${w.path}'s .git names ${broken}, which is gone; ${relinkHint(p, w.path)}` });
    }
  }
  if (checks.length === 0 && projects.length > 0) checks.push({ check: "checkouts", status: "ok", detail: `${projects.length} project(s), their worktrees linked` });
  return checks;
}

function checkoutCheckRun(config: FlowrynConfig): Check[] {
  const { db: dbPath } = stateFiles(config.state_dir);
  if (!existsSync(dbPath)) return [];
  let db: Db | null = null;
  try {
    db = openDb(dbPath, { readonly: true });
    return checkoutChecks(db);
  } catch (error) {
    return [{ check: "checkouts", status: "warn", detail: `cannot read projects: ${(error as Error).message}` }];
  } finally {
    db?.close();
  }
}

/** The treehouse version Flowryn's pool calls were read from and tried against (src/runtime/treehouse.ts). */
export const VERIFIED_TREEHOUSE = "3.1.8";
const FALLBACK_WINDOW_MS = 24 * 3_600_000;

/**
 * Where run worktrees come from (docs/notes/2026-11-04-use-treehouse-for-2b.md): the provider, treehouse's
 * version, and the launches of the last day that fell back to git, with the last reason. Reads only.
 */
export async function worktreeChecks(config: FlowrynConfig, version: (bin: string) => Promise<string | null> = treehouseVersion): Promise<Check[]> {
  let workers: WorkersConfig;
  try {
    workers = workersConfig(config);
  } catch {
    return [];
  }
  const root = workers.worktree_root;
  if (workers.worktree_provider === "git") return [{ check: "worktrees", status: "ok", detail: `git: a fresh git worktree per run under ${root} ([workers] worktree_provider = "git")` }];
  const bin = resolveTool(config, "treehouse");
  if (!bin || !existsSync(bin)) return [{ check: "worktrees", status: "warn", detail: `treehouse is not installed, so each run gets a fresh git worktree under ${root} instead of a pool one. Install: ${INSTALL_HINTS.treehouse}` }];
  const checks: Check[] = [];
  const v = await version(bin);
  if (!v) checks.push({ check: "worktrees", status: "warn", detail: `cannot read the version from ${bin} --version; a launch whose treehouse call fails uses a git worktree` });
  else checks.push({ check: "worktrees", status: v === VERIFIED_TREEHOUSE ? "ok" : "info", detail: `treehouse ${v}: run worktrees come from a pool under ${join(root, "<project>", ".pool")}${v === VERIFIED_TREEHOUSE ? "" : ` (verified against ${VERIFIED_TREEHOUSE})`}` });
  const { db: dbPath } = stateFiles(config.state_dir);
  if (!existsSync(dbPath)) return checks;
  let db: Db | null = null;
  try {
    db = openDb(dbPath, { readonly: true });
    const rows = db.query("SELECT payload FROM events WHERE kind = 'run.worktree_fallback' AND ts >= ?1 ORDER BY seq").all(Date.now() - FALLBACK_WINDOW_MS) as { payload: string }[];
    if (rows.length > 0) {
      let reason = "";
      try {
        reason = String((JSON.parse(rows[rows.length - 1]!.payload) as { reason?: unknown }).reason ?? "");
      } catch {
        reason = "";
      }
      checks.push({ check: "worktree fallbacks", status: "warn", detail: `${rows.length} launch(es) in the last day used a git worktree instead of the pool; the last: ${reason || "no reason recorded"}` });
    }
  } catch (error) {
    checks.push({ check: "worktree fallbacks", status: "warn", detail: `cannot read events: ${(error as Error).message}` });
  } finally {
    db?.close();
  }
  return checks;
}

/** Every doctor check, in reading order. Never mutates anything. */
export async function runChecks(env: DoctorEnv): Promise<Check[]> {
  const home = flowrynHome(env.env);
  const checks: Check[] = [];
  let config: FlowrynConfig;
  try {
    const loaded = loadConfig(home);
    config = loaded.config;
    checks.push(loaded.exists ? { check: "config", status: "ok", detail: loaded.path } : { check: "config", status: "warn", detail: `${loaded.path} missing; using defaults (flowryn init)` });
    for (const problem of configProblems(config)) checks.push({ check: "config", status: problem.level === "error" ? "fail" : "warn", detail: problem.message });
    if (loaded.exists) {
      const notify = notifyMacosCheck(config);
      if (notify) checks.push(notify);
    }
  } catch (error) {
    return [{ check: "config", status: "fail", detail: (error as Error).message }];
  }
  const binary = binaryCheck();
  if (binary) checks.push(binary);
  checks.push(...toolChecks(config));
  const token = await githubTokenCheck(config, env.env);
  if (token) checks.push(token);
  const chromeMcp = chromeMcpCheck(config, env.env);
  if (chromeMcp) checks.push(chromeMcp);
  checks.push(...(await tasksChecks(config)));
  checks.push(...(await lavishCheck(config)));
  checks.push(...databaseChecks(config));
  checks.push(...notifyCommandChecks(config));
  checks.push(...checkoutCheckRun(config));
  checks.push(...(await worktreeChecks(config)));
  checks.push(...(await daemonChecks(home, config, env)));
  checks.push(...configSectionProblems(config, env.env).map((problem): Check => ({ check: "config", status: "fail", detail: problem })));
  checks.push(await herdrCheck(config));
  const hc = await hcCheck(config);
  if (hc) checks.push(hc);
  checks.push(await piExtensionCheck());
  checks.push(...(await contractChecks(config)));
  checks.push(...(await nmChecks(config, env.env)));
  const policy = policyCheck(config);
  if (policy) checks.push(policy);
  checks.push(await hostCheckNow(config));
  checks.push(...(await quotaChecks(config)));
  return checks;
}

/**
 * Where the daemon's GitHub token comes from, looked up as the daemon looks
 * it up (src/forge/github.ts tokenSource) from this shell: a [github]
 * token_env variable, else `gh auth token`. None is a warning: requests then
 * go unauthenticated, at 60 an hour. Never prints the token. Null when the
 * [github] config is invalid (its config line says so).
 */
export async function githubTokenCheck(config: FlowrynConfig, env: NodeJS.ProcessEnv, lookup: (gh: string, webUrl: string) => Promise<GhToken> = ghAuthToken): Promise<Check | null> {
  let github;
  try {
    github = githubConfig(config);
  } catch {
    return null;
  }
  const check = "github token";
  if (!sendsToken(github.api_url, github.web_url)) return { check, status: "info", detail: `none sent: [github] api_url ${github.api_url} is not GitHub's API` };
  const named = github.token_env.find((name) => (env[name] ?? "").length > 0);
  if (named) return { check, status: "ok", detail: `from $${named}` };
  const unauthenticated = "GitHub requests go unauthenticated, at 60 an hour (gh auth login, or set one of [github] token_env)";
  const gh = resolveTool(config, "gh");
  if (!gh) return { check, status: "warn", detail: `none: gh is not found and no [github] token_env variable is set; ${unauthenticated}` };
  const answer = await lookup(gh, github.web_url);
  return answer.token ? { check, status: "ok", detail: "from gh auth token" } : { check, status: "warn", detail: `none: ${answer.why}; ${unauthenticated}` };
}

/** The [policy] mode in force, in one line; a bad value is already a config failure above. */
export function policyCheck(config: FlowrynConfig): Check | null {
  try {
    const mode = policyMode(config);
    return { check: "policy", status: "ok", detail: `${mode}: ${POLICY_MODE_LINES[mode]}` };
  } catch {
    return null;
  }
}

/** The capacity host check against this machine now (design section 11): a host that fails it holds heavy starts, and every start on memory or a failed reading. */
async function hostCheckNow(config: FlowrynConfig): Promise<Check> {
  let host;
  try {
    host = capacityConfig(config).host;
  } catch {
    return { check: "host check", status: "info", detail: "not checked: the [capacity] config is invalid" };
  }
  const verdict = await checkHost(host, null, { dataDir: config.data_dir });
  const pools = Object.entries(capacityConfig(config).pools).map(([pool, cap]) => `${pool} ${cap}`).join(", ");
  const now = verdict.sample ? hostReadings(verdict.sample) : verdict.reason;
  const unknown = verdict.sample?.notes.length ? `; not holding on: ${verdict.sample.notes.join("; ")}` : "";
  if (verdict.ok) return { check: "host check", status: "ok", detail: `${now}; needs ${hostNeeds(host)}${unknown}; pools: ${pools}` };
  return { check: "host check", status: "warn", detail: `fails now (${verdict.reason}): heavy starts wait while it fails (a ship's last stage and a research stage wait only on memory or a failed reading); lower [capacity.host] min_free_mem_gb or max_load_per_core, or set pressure = false, if this machine never has that room${unknown}` };
}

/**
 * The quota floor's probe, run now for each account as the scheduler runs it:
 * the reading against the floor, one row per account quota-axi can read.
 * Nothing when the floor is off or quota-axi is missing (its tool line says
 * so).
 */
export async function quotaChecks(config: FlowrynConfig, probe: (tool: string, node: string | null, account: Account) => Promise<QuotaReading> = probeQuota): Promise<Check[]> {
  let floor: number;
  let accounts: Account[];
  try {
    floor = capacityConfig(config).quota.floor;
    accounts = Object.values(accountsConfig(config).accounts).filter((a) => !("none" in quotaTarget(a)));
  } catch {
    return [];
  }
  if (floor <= 0) return [];
  const tool = resolveTool(config, "quota_axi");
  if (!tool || !existsSync(tool)) return [];
  const node = resolveTool(config, "node");
  return Promise.all(
    accounts.map(async (account): Promise<Check> => {
      const check = `quota probe ${account.id}`;
      const reading = await probe(tool, node, account);
      if (reading.state === "unknown") return { check, status: "warn", detail: `${reading.detail}; new runs on ${account.id} never wait on the quota while it fails` };
      const window = reading.window ? ` (${reading.window})` : "";
      if (judgeQuota(reading, floor) === "low") return { check, status: "warn", detail: `${reading.percent}%${window}, under the ${floor}% floor: new runs on ${account.id} wait (${resumeCommand(account.id)} starts them anyway)` };
      return { check, status: "ok", detail: `${reading.percent}%${window} effective, floor ${floor}%` };
    }),
  );
}

export interface RestoreResult {
  restored: string;
  from: string;
  previous: string | null;
}

/**
 * Replace flowryn.db with a nightly backup. Holds the daemon's state lock for
 * the whole swap, so a daemon launchd restarts meanwhile refuses at the flock
 * instead of opening a half-swapped database. The current database (and its
 * WAL files) is kept aside, never deleted.
 */
export function restoreBackup(config: FlowrynConfig, which: string | undefined, copy: (from: string, to: string) => void = copyFileSync): RestoreResult {
  const files = stateFiles(config.state_dir);
  const backups = listBackups(files.backups);
  if (backups.length === 0) throw new Error(`no backups in ${files.backups}`);
  const lock = tryExclusiveLock(files.lock);
  if (!lock) throw new Error("the daemon is running; stop it first (flowryn daemon stop)");
  try {
    const source = which ? backups.find((b) => basename(b).includes(which) || b === which) : backups[backups.length - 1];
    if (!source) throw new Error(`no backup matches ${which}; have: ${backups.map((b) => basename(b)).join(", ")}`);
    const probe = openDb(source, { readonly: true });
    const problems = integrityProblems(probe);
    probe.close();
    if (problems.length > 0) throw new Error(`${basename(source)} fails its own integrity check: ${problems[0]}`);
    let previous: string | null = null;
    if (existsSync(files.db)) {
      previous = `${files.db}.replaced-${Date.now()}`;
      renameSync(files.db, previous);
      for (const suffix of ["-wal", "-shm"]) if (existsSync(files.db + suffix)) renameSync(files.db + suffix, previous + suffix);
    }
    copy(source, files.db);
    return { restored: files.db, from: source, previous };
  } finally {
    lock.release();
  }
}

export function doctorExitCode(checks: Check[]): number {
  return checks.some((c) => c.status === "fail") ? 1 : 0;
}

