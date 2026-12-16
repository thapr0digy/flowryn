import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../../config/config.ts";
import { configPath, flowrynHome } from "../../config/paths.ts";
import { errorReply, okReply, type Reply } from "../../api/envelope.ts";
import { toErrorBody } from "../../api/errors.ts";
import { boolArg, stringArg, type CliIo, type VerbSpec } from "../../api/verbs.ts";
import { serverVerb } from "../../api/registry.ts";
import { doctorExitCode, restoreBackup, runChecks } from "../../doctor/doctor.ts";
import { runInit } from "../../init/init.ts";
import { listTasks, processRunner } from "../../journal/tasks-axi.ts";
import { installService, plistPath, plistSpecFor } from "../../service/launchd.ts";
import { PROTO, VERSION } from "../../version.ts";
import { BUILD_STAMP } from "../../build-stamp.ts";
import { LATEST_SCHEMA_VERSION } from "../../db/schema.ts";
import { callServerVerb, runServerVerb } from "../client.ts";
import { agentIdentity, notHumanReason } from "../human.ts";
import { LineReader } from "../line-reader.ts";
import { exitCodeOf, renderReply } from "../render.ts";
import { ping } from "./daemon.ts";
import { checkSection, configReport, type DaemonState, type FileState } from "../config-view.ts";
import { CONFIG_VERB } from "../../daemon/system-verbs.ts";
import { runContract } from "../../contracts/runner.ts";
import { runTerminalSuite, TERMINAL_STEPS } from "../../contracts/terminal-suite.ts";
import { MANIFEST_ENV, type CleanupOutcome } from "../../contracts/owned.ts";
import { HARNESS_IDS, type HarnessId } from "../../harness/types.ts";
import { resolveTool } from "../../config/config.ts";
import { resolveHerdrSocket } from "../../runtime/herdr/socket.ts";
import { resolveHcSocket } from "../../runtime/hc/socket.ts";
import { workersConfig } from "../../config/workers.ts";
import { evidencePathFor } from "../../contracts/evidence.ts";
import { dataDirReport } from "../../contracts/report.ts";
import { contractEstimateSeconds, contractSteps } from "../../contracts/suite.ts";
import { isScriptedModel, piAgentSource } from "../../contracts/pi-profile.ts";
import type { Check } from "../../doctor/doctor.ts";
import type { FlowrynConfig } from "../../config/config.ts";
import type { ReportStamp } from "../../contracts/grant.ts";
import { buildIdOf } from "../../daemon/restart.ts";
import { selfCommand } from "../../service/launchd.ts";

function minutes(seconds: number): string {
  return `${Math.max(1, Math.round(seconds / 60))} min`;
}

/** The up-front line: what will run, how many steps, and roughly how long it takes. */
export function contractPlan(harnesses: readonly HarnessId[]): string {
  if (harnesses.length === 0) return "contracts: no harness installed to test";
  const steps = harnesses.reduce((total, h) => total + contractSteps(h).length, 0);
  const seconds = harnesses.reduce((total, h) => total + contractEstimateSeconds(h), 0);
  return `contracts: ${harnesses.join(", ")}; ${steps} steps, about ${minutes(seconds)} (each step's own timeout is the real bound)`;
}

/** Who is running doctor, by its environment: a run is a worker, any other token the leader. */
function contractCaller(env: NodeJS.ProcessEnv): ReportStamp["by"] {
  if ((env.FLOWRYN_RUN ?? "").length > 0) return "worker";
  return (env.FLOWRYN_TOKEN ?? "").length > 0 ? "leader" : "human";
}

/**
 * Whether this run may record, asked before the suite starts. Your own
 * terminal records as it always has. A worker never records. A token asks
 * the daemon (contracts.may_record), which answers by role, [policy] mode and
 * build id; `contracts.record` checks again once the suite passes.
 */
async function recordRefusal(by: ReportStamp["by"], build: string | null, io: CliIo): Promise<Reply | null> {
  if (by === "human") return null;
  if (by === "worker") {
    return errorReply({ code: "worker_token", message: "a worker never records a contract pass", help: "flowryn doctor --contracts --verify-only runs the suite without recording" });
  }
  const answer = await callServerVerb(serverVerb("contracts.may_record")!, build ? { build } : {}, io);
  return answer.ok ? null : errorReply(answer.error ?? { code: "internal", message: "the daemon did not say whether this run may record" });
}

/** How a contract run ends: recorded through the daemon, verify-only, or for the daemon's automatic check to record. */
type ContractMode = "record" | "verify-only" | "for-daemon";

interface ContractRun {
  checks: Check[];
  /** The last harness's report and version: what a --for-daemon run hands the daemon. */
  report: string | null;
  version: string | null;
}

/**
 * `flowryn doctor --contracts`: run each harness's contract suite in a
 * scratch home against a real Herdr session and harness (design section 5),
 * then record every passing version with the daemon, which is the only writer
 * of flowryn.db. `--verify-only` records nothing and is open to any caller;
 * recording is your own terminal's, or the leader's under recordGrant
 * (src/contracts/grant.ts). `--for-daemon` is the daemon's automatic check
 * (src/contracts/auto.ts): the daemon starts it from its own pinned build,
 * and it writes a recording report and prints its path, recording nothing
 * itself; the daemon checks that report and records it.
 */
async function contractRun(args: Parameters<NonNullable<VerbSpec["local"]>>[0], io: CliIo, mode: ContractMode): Promise<ContractRun> {
  const run: ContractRun = { checks: [], report: null, version: null };
  const fail = (detail: string): ContractRun => ({ ...run, checks: [{ check: "contracts", status: "fail", detail }] });
  const verifyOnly = mode === "verify-only";
  const { config } = loadConfig(flowrynHome(io.env));
  const wanted = stringArg(args, "harness");
  if (wanted && !(HARNESS_IDS as readonly string[]).includes(wanted)) return fail("--harness must be claude or pi");
  if (mode === "for-daemon" && !wanted) return fail("--for-daemon runs one harness: pass --harness");
  const hcSocket = stringArg(args, "hc-socket") ?? null;
  // On a lab core a harness suite runs only when named: --hc-socket alone is the terminal suite.
  if (hcSocket && !wanted) {
    await terminalContract(hcSocket, io, run.checks);
    return run;
  }
  const harnesses = (wanted ? [wanted] : HARNESS_IDS.filter((h) => resolveTool(config, h))) as HarnessId[];
  const workersCore = await workersHcCore(config, args);
  if (workersCore.problem) return fail(workersCore.problem);
  // Named by neither flag, the harness suite runs where workers run: their herdr-core when [workers] terminal = "hc".
  const suiteHc = hcSocket ?? workersCore.socket;
  // Workers on hc need no Herdr session; the scratch config still names one if there is one.
  const socket = stringArg(args, "herdr-socket") ?? (await resolveHerdrSocket(config)).socket ?? (suiteHc ? "" : null);
  if (socket === null) return fail("no Herdr session to run in; pass --herdr-socket or set [herdr]");
  const by = mode === "for-daemon" ? "daemon" : contractCaller(io.env);
  const build = buildIdOf(selfCommand());
  const stamp: ReportStamp = { mode: verifyOnly ? "verify-only" : "record", build, by };
  io.stderr(`${contractPlan(harnesses)}${verifyOnly ? "; verify-only: nothing is recorded" : mode === "for-daemon" ? "; for the daemon to record" : ""}\n`);
  const checks = run.checks;
  const model = stringArg(args, "model") ?? null;
  // The terminal suite restarts its core: a lab core named by --hc-socket only, never the workers' own core.
  if (hcSocket && mode !== "for-daemon" && !(await terminalContract(hcSocket, io, checks))) return run;
  for (const [index, harness] of harnesses.entries()) {
    const scriptedNote = harness === "pi" ? ", offline scripted model" : "";
    io.stderr(`contract ${harness} (${index + 1}/${harnesses.length}): ${contractSteps(harness, suiteHc ? "hc" : "herdr").length} steps, about ${minutes(contractEstimateSeconds(harness))}${scriptedNote}\n`);
    let gatePassed = false;
    try {
      const result = await runContract({
        harness,
        config,
        herdrSocket: socket,
        hcSocket: suiteHc,
        project: stringArg(args, "project") ?? null,
        // The Pi gate always plays the scripted model; a real Pi model is the informational pass below.
        model: harness === "pi" ? null : model,
        piProfile: "scripted",
        keep: boolArg(args, "keep"),
        // The daemon's automatic check names where the run keeps what it owns, so it can release what a killed run left.
        manifest: mode === "for-daemon" ? (io.env[MANIFEST_ENV] ?? null) : null,
        log: (line) => io.stderr(`contract ${harness}: ${line}\n`),
      });
      const report = dataDirReport(config, result, stamp);
      run.report = report;
      run.version = result.version;
      gatePassed = result.passed;
      for (const step of result.steps) checks.push({ check: `contract ${harness} ${step.step}`, status: step.ok ? "ok" : "fail", detail: `${step.detail} (${step.seconds}s)` });
      checks.push(cleanupCheck(`contract ${harness} cleanup`, result.cleanup));
      if (!result.passed) {
        checks.push({ check: `contract ${harness}`, status: "fail", detail: `${result.version} did not pass; report ${report}${result.evidence ? `; evidence ${evidencePathFor(report)}` : ""}${boolArg(args, "keep") ? `; scratch ${result.scratch}` : ""}` });
        continue;
      }
      if (verifyOnly) {
        checks.push({ check: `contract ${harness}`, status: "ok", detail: `${result.version} passed (verify-only, not recorded); report ${report}` });
        continue;
      }
      if (mode === "for-daemon") {
        checks.push({ check: `contract ${harness}`, status: "ok", detail: `${result.version} passed; the daemon records it; report ${report}` });
        continue;
      }
      const recorded = await callServerVerb(serverVerb("contracts.record")!, { harness, version: result.version, report, ...(build ? { build } : {}) }, io);
      checks.push(
        recorded.ok
          ? recordedCheck(harness, result.version, report, recorded.data)
          : { check: `contract ${harness}`, status: "fail", detail: `${result.version} passed but was not recorded (${recorded.error?.code ?? `exit ${recorded.exitCode}`}: ${recorded.error?.message ?? "is the daemon up?"}); report ${report}` },
      );
    } catch (error) {
      checks.push({ check: `contract ${harness}`, status: "fail", detail: (error as Error).message });
    }
    const real = realPiModel(harness, model, wanted === "pi");
    if (real) checks.push(...(await realModelPass({ args, io, config, socket, hcSocket: suiteHc, model: real, gatePassed, stamp })));
  }
  return run;
}

/**
 * The workers' own herdr-core, for a run that names neither `--herdr-socket` nor `--hc-socket` while
 * `[workers] terminal = "hc"`: the harness suite then proves the terminal workers use (as the daemon's
 * automatic check does), and the lab-only terminal suite does not run. A core that is not running is a
 * problem, never a start (Flowryn never starts a core). Otherwise no socket.
 */
async function workersHcCore(config: FlowrynConfig, args: Parameters<NonNullable<VerbSpec["local"]>>[0]): Promise<{ socket: string | null; problem: string | null }> {
  if (stringArg(args, "herdr-socket") || stringArg(args, "hc-socket") || workersConfig(config).terminal !== "hc") return { socket: null, problem: null };
  const found = resolveHcSocket(config);
  return found.socket ? { socket: found.socket, problem: null } : { socket: null, problem: `workers run on herdr-core, and ${found.reason}` };
}

/** The terminal suite on a lab hc core (src/contracts/terminal-suite.ts), as `contract terminal <step>` checks; true when every step passed. */
async function terminalContract(socket: string, io: CliIo, checks: Check[]): Promise<boolean> {
  // Lab only (the holder kill and core restart): no [tools] key, since Flowryn itself never runs the hc CLI.
  const hc = Bun.which("hc");
  if (!hc) {
    checks.push({ check: "contract terminal", status: "fail", detail: "hc is not on PATH" });
    return false;
  }
  io.stderr(`contract terminal: ${TERMINAL_STEPS.length} steps on the lab core at ${socket}\n`);
  try {
    const steps = await runTerminalSuite({ socket, hc, log: (line) => io.stderr(`contract terminal: ${line}\n`) });
    for (const step of steps) checks.push({ check: `contract terminal ${step.step}`, status: step.ok ? "ok" : "fail", detail: `${step.detail} (${step.seconds}s)` });
    return steps.length === TERMINAL_STEPS.length && steps.every((s) => s.ok);
  } catch (error) {
    checks.push({ check: "contract terminal", status: "fail", detail: (error as Error).message });
    return false;
  }
}

/**
 * A recorded pass: ok when it is at the daemon's contract revision; a warning
 * when this binary proves another one (an older or newer flowryn than the
 * daemon's), since the record is kept but dispatch still refuses the version.
 */
export function recordedCheck(harness: HarnessId, version: string, report: string, data: unknown): Check {
  const reply = (data ?? {}) as { current?: unknown; revision?: unknown; required_revision?: unknown };
  if (reply.current !== false) return { check: `contract ${harness}`, status: "ok", detail: `${version} passed and was recorded; report ${report}` };
  return {
    check: `contract ${harness}`,
    status: "warn",
    detail: `${version} passed and was recorded at contract revision ${String(reply.revision)}, but the daemon checks revision ${String(reply.required_revision)}, so dispatch still refuses it: run the installed flowryn's doctor --contracts; report ${report}`,
  };
}

/**
 * Whether a contract run released what it created, as its own check: a
 * warning when it did not, so it never changes whether the suite passed
 * (docs/notes/2026-10-12-next-steps-md-e7.md).
 */
export function cleanupCheck(name: string, cleanup: CleanupOutcome): Check {
  return cleanup.ok ? { check: name, status: "ok", detail: "everything the run created is gone" } : { check: name, status: "warn", detail: `left behind: ${cleanup.problems.join("; ")}` };
}

/**
 * The model of the opt-in real-model Pi pass: `--model` with an explicit
 * `--harness pi`, unless it names the scripted model the gate already ran.
 * Without `--harness pi`, `--model` is Claude's worker model only.
 */
export function realPiModel(harness: HarnessId, model: string | null, piChosen: boolean): string | null {
  return harness === "pi" && piChosen && model !== null && !isScriptedModel(model) ? model : null;
}

/**
 * The opt-in real-model Pi pass, after the gate: informational, never gating.
 * Its steps are `info` when they pass and `warn` when they fail (only `fail`
 * sets doctor's exit code), its report is a verify-only one whatever the mode
 * (so nothing can record it), and the gate's report stays the run's report.
 */
async function realModelPass(input: {
  args: Parameters<NonNullable<VerbSpec["local"]>>[0];
  io: CliIo;
  config: FlowrynConfig;
  socket: string;
  hcSocket: string | null;
  model: string;
  gatePassed: boolean;
  stamp: ReportStamp;
}): Promise<Check[]> {
  const { args, io, config, socket, hcSocket, model } = input;
  const name = `contract pi model ${model}`;
  const informational = "informational, not gating";
  if (!input.gatePassed) return [{ check: name, status: "info", detail: `${informational}: skipped, the gate failed` }];
  const source = piAgentSource(config, io.env);
  if (!existsSync(join(source, "auth.json"))) return [{ check: name, status: "info", detail: `${informational}: skipped, no auth.json in ${source}` }];
  const terminal = hcSocket ? "hc" : "herdr";
  io.stderr(`contract pi on ${model} (${informational}): ${contractSteps("pi", terminal).length} steps\n`);
  try {
    const result = await runContract({
      harness: "pi",
      config,
      herdrSocket: socket,
      hcSocket,
      project: stringArg(args, "project") ?? null,
      model,
      piProfile: "real",
      keep: boolArg(args, "keep"),
      log: (line) => io.stderr(`contract pi model ${model}: ${line}\n`),
    });
    const report = dataDirReport(config, result, { ...input.stamp, mode: "verify-only" }, { model });
    const checks: Check[] = result.steps.map((step) => ({ check: `${name} ${step.step}`, status: step.ok ? "info" : "warn", detail: `${step.detail} (${step.seconds}s)` }));
    checks.push(cleanupCheck(`${name} cleanup`, result.cleanup));
    const stopped = result.steps.find((step) => !step.ok);
    const outcome = result.passed ? `passed ${result.steps.length}/${contractSteps("pi", terminal).length}` : `stopped at ${stopped?.step ?? "setup"}: ${stopped?.detail ?? "no step ran"}`;
    checks.push({ check: name, status: "info", detail: `${informational}: ${outcome}; report ${report}` });
    return checks;
  } catch (error) {
    return [{ check: name, status: "warn", detail: `${informational}: ${(error as Error).message}` }];
  }
}

function print(io: CliIo, reply: Reply): number {
  io.stdout(renderReply(reply, { json: io.json }));
  return exitCodeOf(reply);
}

async function firstLine(path: string): Promise<string | null> {
  try {
    const proc = Bun.spawn([path, "--version"], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const timer = setTimeout(() => proc.kill("SIGKILL"), 5_000);
    const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    clearTimeout(timer);
    return code === 0 ? (out.trim().split("\n")[0] ?? null) : null;
  } catch {
    return null;
  }
}

function captureIo(io: CliIo): { io: CliIo; text: () => string } {
  let buffer = "";
  return {
    io: { ...io, json: false, stdout: (t) => (buffer += t), stderr: (t) => (buffer += t) },
    text: () => buffer.trimEnd(),
  };
}

const init: VerbSpec = {
  name: "init",
  summary: "Set up Flowryn interactively: tools, directories, tasks-axi files, service",
  positionals: [],
  flags: {},
  kind: "local",
  roles: ["human"],
  async local(_args, io) {
    const reason = notHumanReason({ env: io.env, stdinIsTty: io.stdinIsTty, stdoutIsTty: io.stdoutIsTty });
    if (reason || !io.stdinIsTty) {
      return print(io, errorReply({ code: "human_only", message: `init is interactive and runs only in your own terminal: ${reason ?? "stdin is not a terminal"}` }));
    }
    const input = new LineReader(process.stdin);
    const answer = async (prompt: string): Promise<string> => {
      io.stdout(prompt);
      const line = await input.next();
      if (line === null) throw new Error("input ended before init finished; nothing more was written");
      return line.trim();
    };
    try {
      return await runInit({
        env: io.env,
        platform: process.platform,
        io: {
          print: (line) => io.stdout(line + "\n"),
          ask: async (question, fallback) => (await answer(`${question} [${fallback}]: `)) || fallback,
          confirm: async (question, fallback) => {
            const reply = (await answer(`${question} [${fallback ? "Y/n" : "y/N"}]: `)).toLowerCase();
            return reply === "" ? fallback : reply.startsWith("y");
          },
        },
        which: (binary) => Bun.which(binary),
        install: async (argv) => await Bun.spawn(argv, { stdio: ["inherit", "inherit", "inherit"] }).exited,
        version: firstLine,
        listTasks: async (tasksAxi, node, file) => (await listTasks(processRunner(tasksAxi, node), file)).length,
        installService: async (config, home) => {
          const spec = plistSpecFor(config, home, io.env);
          await installService(spec, plistPath(spec.label));
          return `installed ${plistPath(spec.label)}`;
        },
        addProject: async (path) => {
          const captured = captureIo(io);
          await runServerVerb(serverVerb("project add")!, { path }, captured.io);
          return captured.text();
        },
        doctor: async () => {
          const checks = await runChecks({ env: io.env, ping: () => ping(io.env) });
          return renderReply(okReply({ checks }), { json: false }).trimEnd();
        },
      });
    } catch (error) {
      return print(io, errorReply({ code: "bad_args", message: (error as Error).message }));
    } finally {
      input.close();
    }
  },
};

const doctor: VerbSpec = {
  name: "doctor",
  summary: "Check config, tools, tasks-axi files, database, daemon and service",
  positionals: [],
  flags: {
    contracts: { type: "boolean", help: "run the harness contract suites and record each passing version" },
    "verify-only": { type: "boolean", help: "with --contracts: run the suites and report, record nothing (any caller, the leader included)" },
    harness: { type: "string", help: "with --contracts: claude or pi (default: every installed harness)", placeholder: "harness", values: HARNESS_IDS },
    project: { type: "string", help: "with --contracts: a checkout to base the test worktree on (default: a scratch repo)", placeholder: "path" },
    "herdr-socket": { type: "string", help: "with --contracts: the Herdr session socket to run in (default: [herdr])", placeholder: "path" },
    "hc-socket": {
      type: "string",
      help: "with --contracts --verify-only: a lab herdr-core socket (spikes/hc/contracts.sh); runs the terminal suite, then with --harness that harness's suite with workers on hc (the daemon's --for-daemon check passes its workers' core)",
      placeholder: "path",
    },
    model: {
      type: "string",
      help: "with --contracts: Claude's worker model; with --harness pi, also run an informational, non-gating Pi pass on this model after the scripted gate",
      placeholder: "model",
    },
    keep: { type: "boolean", help: "with --contracts: keep the scratch home for inspection" },
    "for-daemon": { type: "boolean", help: "with --contracts: the daemon's automatic check (it starts this itself); writes the report, records nothing" },
    restore: { type: "boolean", help: "replace flowryn.db with a nightly backup (daemon stopped)" },
    backup: { type: "string", help: "which backup to restore: a date or file name (default: newest)", placeholder: "date" },
  },
  kind: "local",
  roles: ["human"],
  async local(args, io) {
    const contracts = boolArg(args, "contracts");
    const verifyOnly = boolArg(args, "verify-only");
    const forDaemon = boolArg(args, "for-daemon");
    if (verifyOnly && !contracts) return print(io, errorReply({ code: "bad_args", message: "--verify-only goes with --contracts" }));
    if (forDaemon && !contracts) return print(io, errorReply({ code: "bad_args", message: "--for-daemon goes with --contracts" }));
    if (forDaemon && verifyOnly) return print(io, errorReply({ code: "bad_args", message: "--for-daemon does not go with --verify-only" }));
    // A pass on a lab core proves that core, not the workers' terminal: never recorded. The daemon's own check passes
    // --hc-socket only for the herdr-core its workers run on ([workers] terminal = "hc"), so that pass is the gate's.
    if (stringArg(args, "hc-socket") && !(contracts && (verifyOnly || forDaemon)))
      return print(io, errorReply({ code: "bad_args", message: "--hc-socket goes with --contracts --verify-only (or the daemon's --for-daemon)" }));
    if (forDaemon && stringArg(args, "model")) return print(io, errorReply({ code: "bad_args", message: "--for-daemon does not go with --model: the daemon's check runs the gate only" }));
    const restore = boolArg(args, "restore");
    const identity = agentIdentity(io.env);
    if (identity && restore) return print(io, errorReply({ code: "human_only", message: `doctor --restore runs only in your own terminal: ${identity} is set` }));
    if (restore && contracts) return print(io, errorReply({ code: "bad_args", message: "--restore does not go with --contracts" }));
    if (identity && !contracts) return print(io, errorReply({ code: "human_only", message: `doctor runs only in your own terminal: ${identity} is set`, help: "an agent may run flowryn doctor --contracts --verify-only" }));
    if (forDaemon && identity) return print(io, errorReply({ code: "human_only", message: `--for-daemon is the daemon's own check: ${identity} is set`, help: "an agent may run flowryn doctor --contracts --verify-only" }));
    if (contracts && !verifyOnly && !forDaemon) {
      const refusal = await recordRefusal(contractCaller(io.env), buildIdOf(selfCommand()), io);
      if (refusal) return print(io, refusal);
    }
    if (restore) {
      try {
        const { config } = loadConfig(flowrynHome(io.env));
        const result = restoreBackup(config, stringArg(args, "backup"));
        return print(io, okReply({ ...result, previous: result.previous ?? "-" }, ["flowryn daemon start", "flowryn doctor"]));
      } catch (error) {
        return print(io, errorReply({ ...toErrorBody(error), code: "internal" }));
      }
    }
    const run = contracts ? await contractRun(args, io, forDaemon ? "for-daemon" : verifyOnly ? "verify-only" : "record") : null;
    const checks = run ? run.checks : await runChecks({ env: io.env, ping: () => ping(io.env) });
    const failed = checks.filter((c) => c.status === "fail").length;
    const warned = checks.filter((c) => c.status === "warn").length;
    const handed = forDaemon && run ? { report: run.report ?? "-", version: run.version ?? "-" } : {};
    io.stdout(renderReply(okReply({ checks, summary: `${failed} failed · ${warned} warnings`, ...handed }), { json: io.json }));
    return doctorExitCode(checks);
  },
};

/** The running daemon's accepted configuration, or why there is none to show. */
async function daemonState(io: CliIo): Promise<DaemonState> {
  if (!(await ping(io.env))) return { state: "not_running" };
  const answer = await callServerVerb(serverVerb(CONFIG_VERB)!, {}, io);
  if (answer.error?.code === "unknown_verb") return { state: "error", message: `it runs an older build without ${CONFIG_VERB} (flowryn daemon restart)` };
  if (!answer.ok) return { state: "error", message: answer.error?.message ?? "no reply" };
  return { state: "answered", ...(answer.data as Omit<Extract<DaemonState, { state: "answered" }>, "state">) };
}

function fileState(home: string): FileState {
  const path = configPath(home);
  const exists = existsSync(path);
  let text: string | null = null;
  try {
    if (exists) text = readFileSync(path, "utf8");
    return { path, exists, text, config: loadConfig(home).config, error: null };
  } catch (error) {
    return { path, exists, text, config: null, error: (error as Error).message };
  }
}

const config: VerbSpec = {
  name: "config",
  summary: "Show the effective configuration: the file's, the running daemon's, and which values the file sets",
  positionals: [],
  flags: {
    section: { type: "string", help: "show one section only: core (the top-level settings) or a section name such as notify, capacity or workflows", placeholder: "name" },
  },
  kind: "local",
  roles: ["leader", "reader", "worker", "human", "anonymous"],
  async local(args, io) {
    try {
      const requested = stringArg(args, "section");
      const section = requested === undefined ? null : checkSection(requested);
      const file = fileState(flowrynHome(io.env));
      const data = configReport(file, await daemonState(io), io.env, section);
      const hints = file.error ? ["fix config.toml", "flowryn doctor"] : [];
      return print(io, okReply(data, hints));
    } catch (error) {
      return print(io, errorReply(toErrorBody(error)));
    }
  },
};

const version: VerbSpec = {
  name: "version",
  summary: "Print the Flowryn version and protocol",
  positionals: [],
  flags: {},
  kind: "local",
  roles: ["leader", "reader", "worker", "human", "anonymous"],
  async local(_args, io) {
    return print(io, okReply({ flowryn: VERSION, proto: PROTO, schema: LATEST_SCHEMA_VERSION, commit: BUILD_STAMP?.commit ?? null, dirty: BUILD_STAMP?.dirty ?? null, source: BUILD_STAMP?.source ?? null, bun: Bun.version, exec: process.execPath }));
  },
};

export const SETUP_VERBS: VerbSpec[] = [init, doctor, config, version];

