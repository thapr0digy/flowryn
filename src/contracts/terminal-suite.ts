import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { HcClient, HcError } from "../runtime/hc/client.ts";
import { HcRuntime } from "../runtime/hc/runtime.ts";
import { runBounded } from "../runtime/bounded.ts";
import type { Subscription, TerminalError } from "../runtime/terminal.ts";
import type { StepResult } from "./runner.ts";

/**
 * The terminal contract suite (docs/notes/2026-12-14-hc-backend-s5.md): the herdr-core proofs of
 * the go/no-go spike (docs/notes/2026-12-14-herdr-core-go-j2.md) that are about the core, not a
 * harness, redone through Flowryn's own hc runtime: 6 generation, 4 env and cwd, 3 exit events,
 * 5c holder gone, 5a core restart. Proofs 1, 2 and Pi's status reports are about the harness: the
 * harness suites prove them on hc (`host status`, src/contracts/suite.ts).
 *
 * It runs only in a scratch core from spikes/lib/hc-lab.sh, never the user's: the socket must sit
 * under a `/tmp/flhc.*` root in a `fl-lab-hc-*` session, since the last two steps kill the core's
 * holder and restart the core through the `hc` CLI (the API cannot, by design: HcClient refuses
 * server.*). Those CLI calls run with the lab's own XDG folders and session, through runBounded.
 */

export const TERMINAL_STEPS = ["generation", "env and cwd", "exit events", "holder gone", "core restart"] as const;

export interface TerminalSuiteOptions {
  /** The lab core's socket: `<root>/run/herdr-core/<session>.sock`. */
  socket: string;
  /** The `hc` binary, for the lab-only holder kill and core restart. */
  hc: string;
  log(line: string): void;
  /** Each wait's cap (tests shorten it). */
  waitMs?: number;
}

export interface LabCore {
  root: string;
  session: string;
  /** The environment a lab `hc` CLI call runs with: this core's folders and session, nothing of the caller's hc scope. */
  env: Record<string, string>;
}

const LAB_ROOT = /^(\/private)?\/tmp\/flhc\.[A-Za-z0-9]+$/;
const LAB_SESSION = /^fl-lab-hc-[a-z0-9-]+$/;

/** The lab core a socket belongs to, or why it is not one (the user's own core never is). */
export function labCore(socket: string, base: Record<string, string | undefined> = process.env): LabCore | string {
  if (!existsSync(socket)) return `no socket at ${socket}`;
  let real: string;
  try {
    // The folder, not the socket itself: realpath of a Unix socket fails under Bun.
    real = join(realpathSync(dirname(socket)), basename(socket));
  } catch {
    return `no socket at ${socket}`;
  }
  const session = basename(real).replace(/\.sock$/, "");
  // hc-lab.sh names its folders under /tmp, which macOS resolves to /private/tmp: keep the lab's own spelling.
  const root = dirname(dirname(dirname(real))).replace(/^\/private(?=\/tmp\/)/, "");
  if (!LAB_ROOT.test(root) || basename(dirname(real)) !== "herdr-core" || basename(dirname(dirname(real))) !== "run") return `${socket} is not a lab core's socket (spikes/lib/hc-lab.sh: /tmp/flhc.*/run/herdr-core/<session>.sock)`;
  if (!LAB_SESSION.test(session)) return `${socket} is not a fl-lab-hc-* session`;
  const env: Record<string, string> = {};
  for (const key of ["PATH", "HOME", "USER", "LANG"]) if (base[key]) env[key] = base[key]!;
  Object.assign(env, { HC_SESSION: session, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state"), XDG_RUNTIME_DIR: join(root, "run") });
  return { root, session, env };
}

async function waitFor<T>(what: string, limitMs: number, check: () => Promise<T | null | undefined | false> | T | null | undefined | false): Promise<T> {
  const until = Date.now() + limitMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > until) throw new Error(`timed out after ${Math.round(limitMs / 1000)}s waiting for ${what}`);
    await Bun.sleep(100);
  }
}

/** Every value hc must carry byte for byte (spike proof 4): spaces, `=`, both quotes, a `$` and backticks. */
const ODD_VALUE = `a b=c "d" 'e' $HOME \`f\``;

export async function runTerminalSuite(options: TerminalSuiteOptions): Promise<StepResult[]> {
  const lab = labCore(options.socket);
  if (typeof lab === "string") throw new Error(`refusing the terminal suite: ${lab}`);
  const limit = options.waitMs ?? 30_000;
  const client = new HcClient(options.socket, { log: options.log });
  const runtime = new HcRuntime(client);
  const opened: string[] = [];
  const scratch = mkdtempSync(join(tmpdir(), "flhc cwd "));
  const open = async (label: string, env: Record<string, string> = {}, cwd = scratch) => {
    const { rootPaneId } = await runtime.openWorkspace(cwd, label, env);
    opened.push(rootPaneId);
    return rootPaneId;
  };
  const get = (name: string) => client.call("terminal.get", { terminal: name });
  const labHc = (args: string[], label: string) => runBounded([options.hc, ...args], { label, timeoutMs: 30_000, env: lab.env });

  const steps: { name: (typeof TERMINAL_STEPS)[number]; run(): Promise<string> }[] = [
    {
      name: "generation",
      async run() {
        const hello = await runtime.hello();
        const refused = await client.call("hello", { generation: 2 }).then(
          () => null,
          (error: unknown) => (error instanceof HcError ? error.code : String(error)),
        );
        if (refused !== "unsupported_generation") throw new Error(`hello with generation 2 was ${refused === null ? "accepted" : `refused as ${refused}`}, not unsupported_generation`);
        return `hc ${hello.version ?? "?"} speaks generation ${String(hello.generation)}; generation 2 refused`;
      },
    },
    {
      name: "env and cwd",
      async run() {
        const name = await open("contract-env", { FLOWRYN_PROBE: ODD_VALUE });
        await runtime.tagPane(name, "contract-run", "");
        await runtime.run(name, ["/bin/sh", "-c", 'printf "probe<%s|%s>\\n" "$(pwd -P)" "$FLOWRYN_PROBE"; exec sleep 600']);
        const expected = `probe<${realpathSync(scratch)}|${ODD_VALUE}>`;
        await waitFor("the probe line on the terminal's screen", limit, async () => (await runtime.readPane(name, 20))?.includes(expected));
        const listed = (await runtime.snapshotPanes()).find((p) => p.paneId === name);
        if (listed?.tokens.flowryn_run !== "contract-run") throw new Error(`the run label did not round-trip: ${JSON.stringify(listed?.tokens ?? null)}`);
        await runtime.closeWorkspace(name);
        return "cwd with a space and an odd env value arrived exact; labels round-trip";
      },
    },
    {
      name: "exit events",
      async run() {
        const seen: string[] = [];
        const sub = await runtime.subscribe((pane) => seen.push(pane), () => {});
        try {
          const name = await open("contract-exit");
          await runtime.run(name, ["/bin/sh", "-c", "exit 7"]);
          const finished = await waitFor("the exit's finished event", limit, async () => (seen.includes(name) ? await get(name).then((t) => (t.state === "finished" ? t : null)) : null));
          if (finished.reason !== "exited" || finished.exit_code !== 7) throw new Error(`finished ${JSON.stringify({ reason: finished.reason, exit_code: finished.exit_code })}, expected exited 7`);
          if ((await runtime.processes(name)) !== null) throw new Error("a finished terminal still reads a harness");
          const before = seen.length;
          await runtime.closeWorkspace(name);
          await waitFor("the removed event", limit, () => seen.length > before);
          return "exit 7 read finished {exited, 7}, then removed; the harness reads gone";
        } finally {
          sub.close();
        }
      },
    },
    {
      name: "holder gone",
      async run() {
        const name = await open("contract-holder");
        await runtime.run(name, ["/bin/sh", "-c", "exec sleep 600"]);
        await waitFor("the program running", limit, async () => (await runtime.processes(name))?.foregroundGroup);
        const status = await labHc(["server", "status", "--json"], "hc server status (lab)");
        const holders = ((JSON.parse(status.stdout || "{}") as { holders?: { pid?: unknown }[] }).holders ?? []).map((h) => h.pid).filter((p): p is number => typeof p === "number");
        if (holders.length === 0) throw new Error(`the lab core named no holder (exit ${status.code})`);
        for (const pid of holders) {
          if (!(await holdsLab(pid, lab.root))) throw new Error(`refusing to signal holder pid ${pid}: it is not this lab core's`);
          process.kill(pid, "SIGKILL");
        }
        const finished = await waitFor("the terminal to finish holder_lost", limit, async () => {
          const t = await get(name);
          return t.state === "finished" ? t : null;
        });
        if (finished.reason !== "holder_lost") throw new Error(`finished ${String(finished.reason)}, expected holder_lost (launched without keep)`);
        if ((await runtime.processes(name)) !== null) throw new Error("a holder_lost terminal still reads a harness");
        await runtime.closeWorkspace(name);
        return "without keep, a lost holder finishes the terminal holder_lost: the harness reads gone";
      },
    },
    {
      name: "core restart",
      async run() {
        const name = await open("contract-restart");
        await runtime.run(name, ["/bin/sh", "-c", "exec sleep 600"]);
        const pid = await waitFor("the program running", limit, async () => (await runtime.processes(name))?.foregroundGroup);
        let ended: TerminalError | null | undefined;
        const first: Subscription = await runtime.subscribe(() => {}, (error) => (ended = error));
        try {
          const restart = await labHc(["server", "restart", "--json"], "hc server restart (lab)");
          if (restart.code !== 0) throw new Error(`hc server restart exited ${restart.code}: ${restart.stderr.slice(0, 200)}`);
          await waitFor("the event stream to end", limit, () => ended !== undefined);
        } finally {
          first.close();
        }
        const again = await runtime.subscribe(() => {}, () => {});
        again.close();
        const after = await runtime.processes(name);
        if (after?.foregroundGroup !== pid) throw new Error(`after the restart the terminal reads ${JSON.stringify(after)}, expected pid ${pid} still live`);
        await runtime.closeWorkspace(name);
        return `the stream ended (${ended?.code ?? "closed"}); a new subscription started from the new core's snapshot; pid ${pid} lived on`;
      },
    },
  ];

  const results: StepResult[] = [];
  try {
    for (const [index, step] of steps.entries()) {
      const position = `step ${index + 1}/${steps.length}`;
      options.log(`${position} ${step.name}`);
      const started = Date.now();
      try {
        const detail = await step.run();
        results.push({ step: step.name, ok: true, detail, seconds: Math.round((Date.now() - started) / 100) / 10 });
        options.log(`${position} ok ${step.name}: ${detail}`);
      } catch (error) {
        results.push({ step: step.name, ok: false, detail: (error as Error).message, seconds: Math.round((Date.now() - started) / 100) / 10 });
        options.log(`${position} FAILED ${step.name}: ${(error as Error).message}`);
        break;
      }
    }
  } finally {
    for (const name of opened) await runtime.closeWorkspace(name).catch((error: unknown) => options.log(`cleanup: ${name}: ${(error as Error).message}`));
    rmSync(scratch, { recursive: true, force: true });
  }
  return results;
}

/** Whether `pid` is this lab core's process: its command line or open files name the lab root (spikes/hc/x05's `ours`). */
async function holdsLab(pid: number, root: string): Promise<boolean> {
  const command = await runBounded(["ps", "-o", "command=", "-p", String(pid)], { label: "ps (lab holder)", timeoutMs: 5_000 });
  if (command.code === 0 && command.stdout.includes(root)) return true;
  const files = await runBounded(["lsof", "-p", String(pid)], { label: "lsof (lab holder)", timeoutMs: 10_000, maxOutputBytes: 4 * 1024 * 1024 });
  return files.stdout.includes(root);
}
