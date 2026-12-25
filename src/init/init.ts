import { existsSync, lstatSync, readlinkSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { configProblems, defaultConfig, loadConfig, TOOL_NAMES, whichTool, type FlowrynConfig, type ToolName } from "../config/config.ts";
import { configPath, flowrynHome, runDir, toAbsolute } from "../config/paths.ts";
import { renderConfig } from "../config/toml.ts";
import { configSectionProblems } from "../config/effective.ts";
import { DEFAULT_POLICY_MODE, POLICY_MODE_LINES, POLICY_MODES, type PolicyMode } from "../config/policy.ts";
import { canCreateOrWrite, ensureDir, writeFileAtomic } from "../util/fsx.ts";
import { isRecord } from "../util/record.ts";
import { PINNED_TASKS_AXI } from "../version.ts";
import { commandLine, INSTALL_HINTS, INSTALLERS } from "./install.ts";

/**
 * Defaults for the sections later milestones read; written once so they are there to edit.
 * [capacity] is not written: its values are the code's defaults (DEFAULT_POOLS, DEFAULT_HOST),
 * and a copy in config.toml would pin a fresh install to today's numbers.
 */
export const LATER_SECTION_DEFAULTS: Record<string, unknown> = {
  workers: {
    claude: { model: "opus", effort: "high", permission_mode: "bypassPermissions" },
    pi: { effort: "medium" },
  },
  style: { terse: true },
  autonomy: { default: "plan" },
  notify: { macos: true, herdr: true, min_interval_min: 30, p0_coalesce_s: 60 },
};

/** The current config's sections, with every key they lack filled in from the defaults, at any depth; nothing current is replaced. */
export function withMissingDefaults(current: Record<string, unknown>, defaults: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...current };
  for (const [key, fallback] of Object.entries(defaults)) {
    const value = current[key];
    if (value === undefined) out[key] = fallback;
    else if (isRecord(value) && isRecord(fallback)) out[key] = withMissingDefaults(value, fallback);
  }
  return out;
}

function currentMacosNotifications(extra: Record<string, unknown>): boolean | null {
  const notify = extra.notify;
  return isRecord(notify) && typeof notify.macos === "boolean" ? notify.macos : null;
}

function currentPolicyMode(extra: Record<string, unknown>): PolicyMode {
  const policy = extra.policy;
  return isRecord(policy) && (POLICY_MODES as readonly unknown[]).includes(policy.mode) ? (policy.mode as PolicyMode) : DEFAULT_POLICY_MODE;
}

/** The leader policy: one line per mode, the current one as the default; null (and a refusal printed) for anything else. */
async function askPolicyMode(io: InitIo, fallback: PolicyMode): Promise<PolicyMode | null> {
  io.print("Leader policy:");
  for (const mode of POLICY_MODES) io.print(`  ${mode}: ${POLICY_MODE_LINES[mode]}`);
  const answer = (await io.ask("Policy mode (strict or relaxed)", fallback)).trim().toLowerCase() || fallback;
  if ((POLICY_MODES as readonly string[]).includes(answer)) return answer as PolicyMode;
  io.print(`refused: ${answer} is not strict or relaxed; nothing was written`);
  return null;
}

export interface InitIo {
  print(line: string): void;
  ask(question: string, fallback: string): Promise<string>;
  confirm(question: string, fallback: boolean): Promise<boolean>;
}

export interface InitDeps {
  env: NodeJS.ProcessEnv;
  io: InitIo;
  which(binary: string): string | null;
  /** `<tool> --version`, first line, or null. */
  version(path: string): Promise<string | null>;
  /** Prove tasks-axi can read a file; returns its task count or throws. */
  listTasks(tasksAxi: string, node: string | null, file: string): Promise<number>;
  installService(config: FlowrynConfig, home: string): Promise<string>;
  /** Register a project through the running daemon; returns the reply text. */
  addProject(path: string): Promise<string>;
  doctor(): Promise<string>;
  platform: NodeJS.Platform;
  /** Run one install command with your terminal attached; returns its exit code. */
  install(argv: string[]): Promise<number>;
}

const VERSION_SEGMENT = /^v?\d+(\.\d+)+/;

function versionSegments(path: string): string[] {
  return path.split(sep).filter((segment) => VERSION_SEGMENT.test(segment));
}

/** The two filesystem reads symlink resolution needs; tests pass their own. */
export interface LinkReader {
  realpath(path: string): string;
  /** A symlink's target; null for anything else. */
  readlink(path: string): string | null;
}

const DISK_LINKS: LinkReader = {
  realpath: (path) => realpathSync(path),
  readlink: (path) => (lstatSync(path).isSymbolicLink() ? readlinkSync(path) : null),
};

const MAX_LINK_HOPS = 40;

/**
 * Follow a file's symlinks, but take its name from the last link, never from
 * realpath: macOS realpath may name a hard-linked file by any of its links,
 * and Xcode's /usr/bin shims share one inode (git came back as /usr/bin/make).
 * Only the directory, which has one name, goes through realpath.
 */
function resolveLinks(path: string, links: LinkReader): string {
  let current = path;
  for (let hops = 0; hops <= MAX_LINK_HOPS; hops++) {
    const target = links.readlink(current);
    if (target === null) return join(links.realpath(dirname(current)), basename(current));
    current = resolve(dirname(current), target);
  }
  throw new Error(`${path}: more than ${MAX_LINK_HOPS} symlinks`);
}

/**
 * Resolve a tool's symlinks, as section 15 asks, unless resolving adds a
 * version-numbered directory (a Homebrew Cellar, Claude Code's versions/):
 * that path breaks on the tool's next update, so the stable link is kept.
 * A path that is versioned either way (nvm) is resolved and flagged elsewhere.
 */
export function recordedToolPath(found: string, links: LinkReader = DISK_LINKS): string {
  try {
    const real = resolveLinks(found, links);
    const before = new Set(versionSegments(found));
    return versionSegments(real).some((segment) => !before.has(segment)) ? found : real;
  } catch {
    return found;
  }
}

/**
 * Q5: one y/N, default No, for every missing tool that has an installer (init
 * runs only in a terminal, so there is always someone to answer). Each command
 * runs in turn, a failure is reported and the rest carry on. Returns the tools
 * whose every step succeeded.
 */
async function offerInstall(deps: InitDeps, missing: ToolName[]): Promise<ToolName[]> {
  const { io } = deps;
  const ready: ToolName[] = [];
  for (const name of missing) {
    const installer = INSTALLERS[name];
    if (!installer) continue;
    if (installer.needs !== "sh" && !deps.which(installer.needs)) {
      io.print(`  ${name}: ${installer.needs} is not on PATH, so it cannot be installed from here: ${INSTALL_HINTS[name]}`);
      continue;
    }
    ready.push(name);
  }
  if (ready.length === 0) return [];
  const commands = ready.flatMap((name) => INSTALLERS[name]!.steps.map(commandLine));
  io.print(`These commands install the ${ready.length} missing tool${ready.length === 1 ? "" : "s"}:`);
  for (const command of commands) io.print(`  ${command}`);
  if (!(await io.confirm("Run these install commands now?", false))) return [];
  const installed: ToolName[] = [];
  for (const name of ready) {
    const installer = INSTALLERS[name]!;
    let failed: string | null = null;
    for (const step of installer.steps) {
      const code = await deps.install(step).catch(() => -1);
      if (code !== 0) {
        failed = `${commandLine(step)} exited ${code}`;
        break;
      }
    }
    if (failed) {
      io.print(`  ${name}: install failed (${failed}); install it yourself, then re-run flowryn init`);
      continue;
    }
    installed.push(name);
    if (installer.next) io.print(`  ${name}: next, ${installer.next}`);
  }
  return installed;
}

async function askPath(io: InitIo, question: string, fallback: string, home: string): Promise<string> {
  return toAbsolute((await io.ask(question, fallback)).trim() || fallback, home);
}

/**
 * `flowryn init` (design section 15): detect first, ask, and write nothing
 * until you confirm. Re-running it starts from the current answers.
 */
export async function runInit(deps: InitDeps): Promise<number> {
  const { io } = deps;
  const home = flowrynHome(deps.env);
  const loaded = (() => {
    try {
      return loadConfig(home);
    } catch (error) {
      io.print(`existing config ignored: ${(error as Error).message}`);
      return { config: defaultConfig(home), path: configPath(home), exists: false };
    }
  })();
  const current = loaded.config;
  io.print(loaded.exists ? `Updating ${loaded.path}. Enter keeps the current answer.` : `Setting up Flowryn in ${home}. Nothing is written until you confirm.`);

  // 1. Preflight
  if (deps.platform !== "darwin") io.print(`warning: macOS is the v1 platform; this is ${deps.platform}`);
  const tools: Partial<Record<ToolName, string>> = {};
  const record = async (name: ToolName, found: string) => {
    const recorded = recordedToolPath(found);
    tools[name] = recorded;
    const version = await deps.version(recorded);
    io.print(`  ${name}: ${recorded}${version ? ` (${version})` : ""}`);
  };
  const missing: ToolName[] = [];
  io.print("Tools:");
  for (const name of TOOL_NAMES) {
    const found = current.tools[name] && existsSync(current.tools[name]!) ? current.tools[name]! : whichTool(name, deps.which);
    if (!found) {
      io.print(`  ${name}: missing. Install: ${INSTALL_HINTS[name]}`);
      missing.push(name);
      continue;
    }
    await record(name, found);
  }
  for (const name of await offerInstall(deps, missing)) {
    const found = whichTool(name, deps.which);
    if (found) await record(name, found);
    else io.print(`  ${name}: installed, but not found on PATH; add its directory to PATH and re-run flowryn init`);
  }
  if (!tools.tasks_axi) {
    io.print(`tasks-axi is required. Install it (${INSTALL_HINTS.tasks_axi}) and re-run flowryn init.`);
    return 1;
  }
  const tasksAxiVersion = await deps.version(tools.tasks_axi);
  if (tasksAxiVersion && !tasksAxiVersion.includes(PINNED_TASKS_AXI)) {
    io.print(`warning: tasks-axi ${tasksAxiVersion}; Flowryn's journal was verified against ${PINNED_TASKS_AXI}`);
  }

  // 2-3. Directories
  const dataDir = await askPath(io, "Data directory (reports, spool, artifacts)", current.data_dir, home);
  let stateDir = "";
  for (let attempt = 0; attempt < 3 && !stateDir; attempt++) {
    const candidate = await askPath(io, "State directory (flowryn.db, lock, logs; not a synced folder)", current.state_dir, home);
    const problem = configProblems({ ...current, state_dir: candidate, data_dir: dataDir }).find((p) => p.level === "error" && p.message.startsWith("state_dir"));
    if (problem) io.print(`refused: ${problem.message}`);
    else stateDir = candidate;
  }
  if (!stateDir) {
    io.print("no usable state directory; nothing was written");
    return 1;
  }

  // 4. tasks-axi files
  const sameDataDir = dataDir === current.data_dir;
  const backlog = await askPath(io, "Backlog file (tasks)", sameDataDir ? current.tasks.backlog : join(dataDir, "backlog.md"), home);
  const todos = await askPath(io, "To-do file (personal to-dos)", sameDataDir ? current.tasks.todos : join(dataDir, "todos.md"), home);
  for (const [label, file] of [["backlog", backlog], ["todos", todos]] as const) {
    if (!canCreateOrWrite(file)) {
      io.print(`refused: ${label} file ${file} is not writable; nothing was written`);
      return 1;
    }
    if (existsSync(file)) {
      try {
        const count = await deps.listTasks(tools.tasks_axi, tools.node ?? null, file);
        io.print(`  ${label}: adopting ${file} (${count} tasks)`);
      } catch (error) {
        io.print(`refused: tasks-axi cannot read ${file}: ${(error as Error).message}`);
        return 1;
      }
    } else io.print(`  ${label}: ${file} (created on first write)`);
  }

  // 6. Morning briefing hour (the briefing itself arrives in M3)
  const hourText = await io.ask("Morning briefing hour (0-23)", String(current.morning_hour));
  const morningHour = Number(hourText);
  if (!Number.isInteger(morningHour) || morningHour < 0 || morningHour > 23) {
    io.print(`refused: ${hourText} is not an hour from 0 to 23; nothing was written`);
    return 1;
  }

  // macOS notifications, written explicitly either way
  const macos = await io.confirm("Post macOS notifications when something needs you?", currentMacosNotifications(current.extra) ?? true);
  const extra = withMissingDefaults(current.extra, LATER_SECTION_DEFAULTS);
  extra.notify = { ...(isRecord(extra.notify) ? extra.notify : (LATER_SECTION_DEFAULTS.notify as Record<string, unknown>)), macos };

  // [policy] mode, asked once and written explicitly
  const mode = await askPolicyMode(io, currentPolicyMode(current.extra));
  if (!mode) return 1;
  extra.policy = { ...(isRecord(extra.policy) ? extra.policy : {}), mode };

  const config: FlowrynConfig = {
    home,
    data_dir: dataDir,
    state_dir: stateDir,
    morning_hour: morningHour,
    tasks: { backlog, todos },
    tools,
    extra,
  };
  for (const problem of configProblems(config)) io.print(`${problem.level}: ${problem.message}`);
  const sectionProblems = configSectionProblems(config, deps.env);
  for (const problem of sectionProblems) io.print(`error: ${problem}`);
  if (configProblems(config).some((p) => p.level === "error") || sectionProblems.length > 0) {
    io.print("nothing was written");
    return 1;
  }

  const text = renderConfig(config);
  io.print(`\n${loaded.path}:\n${text}`);
  if (!(await io.confirm(`Write ${loaded.path} and create the directories?`, true))) {
    io.print("nothing was written");
    return 1;
  }
  ensureDir(home, 0o700);
  ensureDir(runDir(home), 0o700);
  ensureDir(dataDir, 0o700);
  ensureDir(stateDir, 0o700);
  writeFileAtomic(loaded.path, text, 0o600);
  io.print(`wrote ${loaded.path}`);

  // 8. Service, then projects, then doctor
  let daemonUp = false;
  if (deps.platform === "darwin" && (await io.confirm("Install the launchd agent and start the daemon?", true))) {
    try {
      io.print(await deps.installService(config, home));
      daemonUp = true;
    } catch (error) {
      io.print(`service install failed: ${(error as Error).message}`);
    }
  } else io.print("Start the daemon later with: flowryn daemon start (or flowryn daemon install)");

  if (daemonUp) {
    for (;;) {
      const path = (await io.ask("Add a project: path of its primary checkout (blank to finish)", "")).trim();
      if (!path) break;
      io.print(await deps.addProject(toAbsolute(path, process.cwd())));
    }
  }
  io.print(await deps.doctor());
  return 0;
}
