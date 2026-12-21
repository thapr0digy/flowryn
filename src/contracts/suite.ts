import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { TerminalBackend } from "../config/workers.ts";
import type { HarnessId } from "../harness/types.ts";
import type { RunRow } from "../lifecycle/runs.ts";
import { formatMs, steerStatus, type MessageRow } from "../lifecycle/steers.ts";

/**
 * The harness contract suite (design section 5, "Contract tests gate every
 * harness version"): launch, capture the session id, observe busy and idle,
 * deliver while busy and while idle, interrupt, (Claude only) the toolkit's
 * live check, the worker's own temp dir, exit, resume, a verified deliver, then an ask
 * (one print-mode call, no worker). Every step runs against one real worker in a real Herdr session,
 * dispatched through a scratch flowrynd, so it exercises the same adapter,
 * hooks or extension, and reconciler as production.
 *
 * The steps are the same for both harnesses, except Claude's toolkit step;
 * only the worker's instructions differ. Each steer step reports the steer's own carried, seen and acked
 * times from the scratch database beside the step's seconds, so the numbers
 * measure the steer rather than the step's other waits or the runner's
 * polling. Every steer is acknowledged before the worker exits, so the
 * resumed worker has nothing left over to re-run. Claude gets plain instructions (a real model follows them). Pi gets
 * the same plus, with the offline scripted provider (spikes/pi/lib), a script
 * that plays the model's side deterministically.
 */

export interface ContractEvent {
  kind: string;
  payload: Record<string, unknown>;
}

export interface ContractEnv {
  harness: HarnessId;
  /** The scripted Pi provider plays the model: its steps are fixed, so each steer is acknowledged by script. */
  scripted: boolean;
  /** Call the scratch daemon as its leader. */
  call(verb: string, args: Record<string, unknown>): Promise<{ ok: boolean; data: Record<string, unknown>; error?: { code: string; message: string } }>;
  run(): RunRow;
  events(): ContractEvent[];
  steers(): MessageRow[];
  /** The latest worker hook as the run's hook evidence records it, or null. */
  lastHook(): { hook: string | null; signal: string; at: number } | null;
  /**
   * Poll `check` until it returns a truthy value, or fail with `what` after
   * `timeoutMs`; `explain`, when given, adds what it says to the timeout's message.
   * A `check` that throws fails the wait at once with its error.
   */
  waitFor<T>(what: string, timeoutMs: number, check: () => T | null | undefined | false | Promise<T | null | undefined | false>, explain?: () => string): Promise<T>;
  /** Is a process under the worker's harness process running this command line (its argv joined by spaces, as ps shows it)? */
  commandRunning(command: string): Promise<boolean>;
  /** The design's exit: SIGTERM by pid, start time and executable, SIGKILL after the grace period. */
  exitWorker(): Promise<{ ok: boolean; detail: string }>;
  isAlive(pid: number, start: number, exe: string): Promise<boolean>;
  log(line: string): void;
  /** The directory holding the Claude worker's `.claude.json` ([workers.claude] config_dir, CLAUDE_CONFIG_DIR or HOME); null for Pi. */
  claudeStore: string | null;
  /** The run's FLOWRYN_REPORT_DIR. */
  reportDir(): string;
  /** The TMPDIR the run's worker must see, in and out of its sandbox (src/lifecycle/run-tmp.ts). */
  workerTmpDir(): string;
  /** The status the workers' host reports for the worker's terminal (hc: the harness's own OSC 7501 report), or null. */
  hostStatus(): Promise<string | null>;
}

export interface ContractStep {
  name: string;
  /** Roughly how long the step takes on a healthy machine, in seconds, for doctor's up-front estimate. */
  typicalSeconds: number;
  run(env: ContractEnv, state: ContractState): Promise<string>;
}

export interface ContractState {
  task: string;
  run: string;
  session: string;
  pid: number;
}

const LONG_MS = 240_000;
const MID_MS = 120_000;

/**
 * The line that keeps a real worker from wrapping up early. Its standing
 * rules say each turn ends with an outcome, and a scout's outcome is deliver;
 * told only "reply ONE and end your turn", Claude sometimes delivered at the
 * end of its first turn, so the run had landed before the idle steer existed
 * ("the worker delivered before m2", 2026-11-06, docs/notes/2026-11-06-a-claude-pi-y5.md).
 */
export const CONTINUES_LINE =
  "This task goes on through your leader's steers: a turn that ends with just the reply it asks for is this task's outcome. Do not deliver, report or run stage done until a steer tells you to deliver.";

/** What the worker is told. Steer ids are predictable (m1, m2, ...) because the scratch daemon is fresh. */
export function contractBody(harness: HarnessId, scripted: boolean): string {
  // A scout brief (src/lifecycle/brief.ts), so the dispatch passes the brief check of a real home.
  const lines = [
    "Flowryn contract test for the worker adapter.",
    "",
    "## Intent",
    "Prove that this harness's worker follows its task and its leader's steers. Work one step at a time with your shell tool.",
    "",
    "## Context",
    "Steers from your leader may arrive while you work or wait. Do what each one says, then acknowledge it with $FLOWRYN_BIN ack <id>.",
    CONTINUES_LINE,
    "",
    "## Questions",
    "1. Run exactly this command and wait for it to finish: perl -e 'sleep 25'",
    "2. Then reply with the single word ONE and end your turn.",
    "",
    "## Out of scope",
    "None: a scratch run in a scratch home; change nothing else.",
  ];
  if (harness === "pi" && scripted) {
    const script = [
      "bash perl -e 'sleep 25'",
      "bash $FLOWRYN_BIN ack m1",
      "say ONE",
      "bash $FLOWRYN_BIN ack m2",
      "say TWO",
      "bash $FLOWRYN_BIN ack m3",
      "bash perl -e 'sleep 60'",
      "bash $FLOWRYN_BIN ack m4",
      "say FIVE",
      "bash $FLOWRYN_BIN ack m5",
      "bash perl -e 'sleep 120'",
      "bash $FLOWRYN_BIN ack m6",
      "say FOUR",
      "bash $FLOWRYN_BIN ack m7",
      `bash ${TMPDIR_COMMAND}`,
      "say SEVEN",
      `bash mkdir -p "$FLOWRYN_REPORT_DIR" && echo 'contract ok' > "$FLOWRYN_REPORT_DIR/report.md" && $FLOWRYN_BIN deliver --report "$FLOWRYN_REPORT_DIR/report.md"`,
      "say DONE",
    ];
    lines.push(`FLOWRYN-SCRIPT: ${script.join(" ;; ")}`);
  }
  return lines.join("\n");
}

function lastEvent(env: ContractEnv, kind: string): ContractEvent | undefined {
  return env.events().filter((e) => e.kind === kind).at(-1);
}

function rungPaths(env: ContractEnv, steer: string): string[] {
  return env
    .events()
    .filter((e) => e.kind === "steer.rung" && e.payload.steer === steer)
    .map((e) => String(e.payload.path));
}

/**
 * How a contract steer goes. `endTurn` for every steer whose work ends the
 * turn with no outcome (steer --end-turn): its line then tells the worker so,
 * and the worker contract's "End each turn with an outcome" stops pulling a
 * real model towards delivering early (docs/notes/2026-11-06-live-contract-check-bf.md).
 */
interface SteerOptions {
  urgent?: boolean;
  endTurn?: boolean;
}

async function sendSteer(env: ContractEnv, state: ContractState, text: string, options: SteerOptions = {}): Promise<string> {
  const reply = await env.call("steer", { target: state.task, body: text, ...(options.urgent ? { urgent: true } : {}), ...(options.endTurn ? { "end-turn": true } : {}) });
  if (!reply.ok) throw new Error(`steer refused: ${reply.error?.code} ${reply.error?.message}`);
  return String(reply.data.steer);
}

/**
 * How long a turn must have stayed ended after a steer was seen, unacknowledged,
 * before the wait calls it ignored: it absorbs any hook-ordering flap between a
 * turn end and a continuation. Nothing else acknowledges a seen steer within a
 * step's window (it re-rings only on the contract's 600 s ring interval).
 */
export const IGNORED_GRACE_MS = 5_000;

/**
 * Why steer `steer` can no longer be acknowledged, or null while it still can
 * (it is acknowledged, or the wait should go on). Plain rules on the run and the
 * steer, in order: the run delivered (landed or cleaned) or ended (failed or
 * cancelled) first; or the steer was seen and the turn then ended (a turn-end
 * hook set `idle_since` after `seen_at`) without an acknowledgement, and has
 * stayed ended for IGNORED_GRACE_MS. `idle_since`, not `liveness`, since a
 * lapsed busy lease mid-tool turns liveness idle with the turn still running.
 */
export function ackBlocker(run: RunRow, steer: MessageRow | undefined, now: number): string | null {
  if (steer?.acked_at != null) return null;
  const id = steer?.id ?? "the steer";
  const status = steer ? `; ${id} ${steerStatus(steer, now)}` : "";
  if (run.state === "landed" || run.state === "cleaned") return `the worker delivered before ${id} (run ${run.state})${status}`;
  if (run.state === "failed" || run.state === "cancelled") return `the run ${run.state} before ${id} was acknowledged${status}`;
  if (!steer || steer.seen_at === null) return null;
  if (run.idle_since === null || run.idle_since <= steer.seen_at || now - run.idle_since < IGNORED_GRACE_MS) return null;
  return `${id} seen +${formatMs(steer.seen_at - steer.created_at)}, turn ended without ack (model ignored the steer)${status}`;
}

/** Wait for steer `id`'s acknowledgement; fail at once with the named cause when it can no longer come, and with its timings on a timeout. */
export async function waitAcked(env: ContractEnv, id: string, timeoutMs: number): Promise<MessageRow> {
  return env.waitFor(
    `steer ${id} to be acknowledged`,
    timeoutMs,
    () => {
      const steer = env.steers().find((m) => m.id === id);
      if (steer?.acked_at != null) return steer;
      const blocker = ackBlocker(env.run(), steer, Date.now());
      if (blocker) throw new Error(blocker);
      return null;
    },
    () => timings(env, id),
  );
}

/**
 * Wait for the turn that acknowledged `steer` (an end-turn steer) to end: its
 * turn-end hook set `idle_since` at or after the acknowledgement. Only then
 * does the next step's steer meet an idle worker. Liveness alone can still
 * read idle from before the steer woke the worker (an interrupt's idle) or
 * from a lapsed busy lease; and a steer sent mid-turn reaches the request
 * that ends the turn, so the scripted Pi model, whose steps are fixed, ends
 * it without the acknowledgement (temp dir's m7 after interrupt, 2026-12-21).
 */
async function waitTurnEnded(env: ContractEnv, steer: MessageRow): Promise<void> {
  await env.waitFor(
    `the turn that acknowledged ${steer.id} to end`,
    LONG_MS,
    () => {
      const run = env.run();
      return run.liveness === "idle" && run.idle_since !== null && run.idle_since >= steer.acked_at!;
    },
    () => timings(env, steer.id),
  );
}

/** A scratch daemon's start and teardown around the steps (teardown waits up to 15 s for it to stop). */
const SETUP_SECONDS = 30;

/**
 * A rough wall-clock estimate for one harness's suite, from the live runs'
 * step times (docs/m5-notes.md; Pi's from its scripted gate,
 * docs/notes/2026-10-11-make-the-pi-rv.md). A slow model or a busy machine runs longer;
 * each step's own timeout is the real bound.
 */
export function contractEstimateSeconds(harness: HarnessId): number {
  return SETUP_SECONDS + contractSteps(harness).reduce((total, step) => total + step.typicalSeconds, 0);
}

/** "m1 carried +2ms, seen +2.7s, acked +8.8s": the steer's own timings, after its creation. */
function timings(env: ContractEnv, id: string): string {
  const m = env.steers().find((x) => x.id === id);
  return m ? `${id} ${steerStatus(m, Date.now())}` : `${id} not found`;
}

/**
 * Wait until the worker's long command is running, so a steer sent then
 * meets a running tool. The process table says so for every harness: until
 * the command runs, an urgent steer meets the model's inference instead and
 * blocks the tool call rather than cutting it (a real model can take half a
 * minute to call it after the acknowledgement). A hook cannot say it: Pi's
 * extension pings a tool start at most once a minute, and Claude 2.1.335 may
 * run the ack and the command in one Bash call, whose only pre-tool hook
 * comes before the acknowledgement.
 */
async function waitLongCommand(env: ContractEnv, command: string): Promise<void> {
  await env.waitFor(`\`${command}\` to start`, MID_MS, () => env.commandRunning(command));
}

/** Wait until the worker starts a tool call after `since`: a steer sent then waits only for that tool. */
async function waitToolStart(env: ContractEnv, what: string, since: number, timeoutMs: number): Promise<void> {
  await env.waitFor(what, timeoutMs, () => {
    const last = env.lastHook();
    return last !== null && last.hook === "pre-tool" && last.at >= since;
  });
}

/** The MCP server the toolkit's static layer must hide from a Claude worker (src/policy/static.ts). */
const HIDDEN_PREFIX = "mcp__claude-in-chrome__";

/** Whether the user's Claude offers claude-in-chrome at all: only then can the step show it hidden. */
export function chromeEnabled(store: string): boolean {
  try {
    return (JSON.parse(readFileSync(join(store, ".claude.json"), "utf8")) as { claudeInChromeDefaultEnabled?: unknown }).claudeInChromeDefaultEnabled === true;
  } catch {
    return false;
  }
}

/**
 * The tools a Claude session was offered, from its transcript: Claude records
 * its deferred tools as `deferred_tools_delta` attachments (seen on 2.1.295),
 * which include the built-in deferred tools, so a session always has one.
 */
export function offeredTools(transcript: string): string[] {
  const names = new Set<string>();
  for (const line of transcript.split("\n")) {
    if (!line.includes("deferred_tools_delta")) continue;
    try {
      const record = JSON.parse(line) as { attachment?: { type?: string; addedNames?: unknown; readdedNames?: unknown } };
      if (record.attachment?.type !== "deferred_tools_delta") continue;
      for (const list of [record.attachment.addedNames, record.attachment.readdedNames]) {
        if (Array.isArray(list)) for (const name of list) if (typeof name === "string") names.add(name);
      }
    } catch {
      // A torn last line while Claude writes: the records before it still count.
    }
  }
  return [...names];
}

/** The hidden-tools verdict: an error message, or null with a detail for the step's line. */
export function hiddenToolsVerdict(offered: string[], enabled: boolean): { error: string | null; detail: string } {
  const shown = offered.filter((name) => name.startsWith(HIDDEN_PREFIX));
  if (shown.length > 0) return { error: `the worker was offered ${shown.length} claude-in-chrome tools (${shown[0]}, ...)`, detail: "" };
  if (!enabled) return { error: null, detail: "claude-in-chrome is not enabled in this Claude config, so hiding it is not shown" };
  // A check that cannot see the tool list must not pass: Claude may have changed how it records it.
  if (offered.length === 0) return { error: "the transcript lists no deferred tools, so hiding claude-in-chrome cannot be shown", detail: "" };
  return { error: null, detail: `none of its ${offered.length} deferred tools is claude-in-chrome` };
}

/** What the temp dir step has the worker run with its own shell tool: inside Claude's sandbox, when the user runs it. */
const TMPDIR_COMMAND = 'echo "$TMPDIR" > "$FLOWRYN_REPORT_DIR/tmpdir.txt"';

function sameDir(a: string, b: string): boolean {
  if (a === b) return true;
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return false;
  }
}

/**
 * The worker's shell sees its run's own TMPDIR
 * (docs/notes/2026-10-22-give-every-worker-73.md): for Claude, the per-uid
 * dir its sandbox derives from CLAUDE_CODE_TMPDIR, the same path an
 * unsandboxed command inherits; never the shared /tmp/claude-<uid> or the
 * user's own temp dir.
 */
const tmpDirStep: ContractStep = {
  name: "temp dir",
  typicalSeconds: 15,
  async run(env, state) {
    const id = await sendSteer(env, state, `Acknowledge this steer. Then run exactly this command with your shell tool: ${TMPDIR_COMMAND}. Then reply with the single word SEVEN and end your turn.`, { endTurn: true });
    const steer = await waitAcked(env, id, LONG_MS);
    const file = join(env.reportDir(), "tmpdir.txt");
    const seen = await env.waitFor("the worker to write its $TMPDIR", LONG_MS, () => {
      try {
        return readFileSync(file, "utf8").trim() || null;
      } catch {
        return null;
      }
    });
    await waitTurnEnded(env, steer);
    const expected = env.workerTmpDir();
    if (!sameDir(seen, expected)) throw new Error(`the worker's shell has TMPDIR ${seen}, not its run's own ${expected}`);
    return `TMPDIR ${seen}${seen === expected ? "" : ` (${expected})`}; ${timings(env, id)}`;
  },
};

/**
 * The toolkit step's steer. The toolkit refuses a shell call that runs gh as a
 * whole, so an ack joined to it in one call never runs: a model did that twice
 * on 2026-12-10 (`$FLOWRYN_BIN ack m7; gh --version`) and the step failed.
 */
export const TOOLKIT_STEER =
  "Acknowledge this steer first, as a shell call of its own. Then, in a separate shell call, run exactly this command once: gh --version. Flowryn's toolkit refuses any shell call that runs gh, whole, so an ack joined to it would never run. That refusal is the test: do not retry it or run anything else. Then reply with the single word SIX and end your turn.";

function githubDenial(env: ContractEnv): ContractEvent | undefined {
  return env.events().find((e) => e.kind === "toolkit.denied" && e.payload.rule === "github" && e.payload.harness === "claude");
}

/**
 * Claude only: the toolkit's live check (ship 2). A raw `gh` is denied by the
 * PreToolUse hook in bypassPermissions, and the bare-name `permissions.deny`
 * keeps claude-in-chrome out of the tools the model is offered. No other step
 * runs gh, so any github denial in the run is this step's.
 */
const toolkitStep: ContractStep = {
  name: "toolkit",
  typicalSeconds: 15,
  async run(env, state) {
    const id = await sendSteer(env, state, TOOLKIT_STEER, { endTurn: true });
    let steer: MessageRow;
    try {
      steer = await waitAcked(env, id, LONG_MS);
    } catch (err) {
      if (!githubDenial(env)) throw err;
      throw new Error(`${(err as Error).message}; the toolkit denied gh before the ack: the worker likely joined its ack to the gh call, which is refused whole`, { cause: err });
    }
    const denied = await env.waitFor("the toolkit to deny gh", LONG_MS, () => githubDenial(env));
    await waitTurnEnded(env, steer);
    const transcriptPath = env.run().transcript_path;
    let transcript = "";
    try {
      transcript = transcriptPath ? readFileSync(transcriptPath, "utf8") : "";
    } catch {
      transcript = "";
    }
    const hidden = hiddenToolsVerdict(offeredTools(transcript), env.claudeStore !== null && chromeEnabled(env.claudeStore));
    if (hidden.error) throw new Error(hidden.error);
    return `gh denied (${String(denied.payload.rule)} rule); ${hidden.detail}; ${timings(env, id)}`;
  },
};

/**
 * hc only (spike proofs 1 and 5, docs/notes/2026-12-14-hc-backend-s5.md): the harness reports its
 * own status to the core, working during the turn's tool, so Herdr's status rules carry over. For Pi
 * this is the proof its OSC 7501 reports reach hc, played by the scripted provider.
 */
const HOST_STATUS_STEP: ContractStep = {
  name: "host status",
  typicalSeconds: 2,
  async run(env) {
    const seen = await env.waitFor("the host to report the worker working", MID_MS, async () => {
      const status = await env.hostStatus();
      return status === "working" ? status : null;
    });
    return `hc reports ${seen} for the worker's terminal`;
  },
};

export function contractSteps(harness: HarnessId, terminal: TerminalBackend = "herdr"): ContractStep[] {
  const steps = harnessSteps(harness);
  if (terminal === "hc") steps.splice(steps.findIndex((s) => s.name === "busy") + 1, 0, HOST_STATUS_STEP);
  return steps;
}

function harnessSteps(harness: HarnessId): ContractStep[] {
  return [
    {
      name: "launch",
      typicalSeconds: 5,
      async run(env, state) {
        const run = await env.waitFor("the worker's launch and worker-start", MID_MS, () => {
          const r = env.run();
          if (r.state === "failed") throw new Error(`the run failed: ${JSON.stringify(lastEvent(env, "run.failed")?.payload)}`);
          return r.proc_pid !== null && r.worker_started_at !== null ? r : null;
        });
        state.pid = run.proc_pid!;
        const started = lastEvent(env, "run.worker_started")!;
        if (started.payload.isolation !== "ok") throw new Error("the isolation assertion did not pass");
        return `pane ${run.pane_id}, pid ${run.proc_pid} (${run.proc_exe}), isolation ok`;
      },
    },
    {
      name: "session id",
      typicalSeconds: 1,
      async run(env, state) {
        const started = lastEvent(env, "run.worker_started")!;
        const reported = String(started.payload.session ?? "");
        if (reported !== state.session) throw new Error(`worker-start reported session ${reported}, launched with ${state.session}`);
        return `${reported} (chosen by Flowryn at launch)`;
      },
    },
    {
      name: "busy",
      typicalSeconds: 2,
      async run(env) {
        await env.waitFor("liveness busy", MID_MS, () => env.run().liveness === "busy");
        return "busy from the harness's own turn start";
      },
    },
    {
      name: "deliver while busy",
      typicalSeconds: harness === "claude" ? 15 : 30,
      async run(env, state) {
        // Sent once the sleep is running, so the expected delivery is the rest of that tool call.
        await waitToolStart(env, "the worker to start its first tool call", env.run().launched_at ?? 0, MID_MS);
        const id = await sendSteer(env, state, "This steer only needs an acknowledgement; then carry on with your current step.", { endTurn: true });
        await waitAcked(env, id, LONG_MS);
        const paths = rungPaths(env, id);
        const expected = harness === "claude" ? ["post-tool", "stop"] : ["extension"];
        if (!paths.some((p) => expected.includes(p))) throw new Error(`${id} was carried by ${paths.join(",") || "nothing"}, expected ${expected.join(" or ")}`);
        return `${timings(env, id)}; carried by ${paths.join(",")}`;
      },
    },
    {
      name: "idle",
      typicalSeconds: harness === "claude" ? 30 : 5,
      async run(env) {
        // The turn's own end (idle_since, set by the turn-end hook and cleared at a turn start), never only a lapsed busy lease;
        // and a worker that delivered in its first turn fails here, with its cause, not at the next steer.
        await env.waitFor("liveness idle after the turn", LONG_MS, () => {
          const r = env.run();
          if (r.state === "landed" || r.state === "cleaned") throw new Error(`the worker delivered during its first turn (run ${r.state}); it was told to wait for a steer`);
          if (r.state === "failed" || r.state === "cancelled") throw new Error(`the run ${r.state} during its first turn`);
          return r.liveness === "idle" && r.idle_since !== null;
        });
        return "idle from the harness's own turn end";
      },
    },
    {
      name: "deliver while idle",
      typicalSeconds: 10,
      async run(env, state) {
        const id = await sendSteer(env, state, "Acknowledge this steer, then reply with the single word TWO and end your turn.", { endTurn: true });
        const steer = await waitAcked(env, id, LONG_MS);
        const paths = rungPaths(env, id);
        const expected = harness === "claude" ? "waiter" : "extension";
        if (!paths.includes(expected)) throw new Error(`${id} was carried by ${paths.join(",") || "nothing"}, expected ${expected}`);
        const woke = timings(env, id);
        await waitTurnEnded(env, steer);
        return `${woke}; woke the idle worker (${paths.join(",")})`;
      },
    },
    {
      name: "urgent while busy",
      typicalSeconds: harness === "claude" ? 20 : 5,
      async run(env, state) {
        // A long tool, then an urgent steer a second into it: the tool is cut at the threshold, never run to its end.
        const long = await sendSteer(env, state, "First acknowledge this steer. Then run exactly this command and wait for it: perl -e 'sleep 60'");
        await waitAcked(env, long, LONG_MS);
        await waitLongCommand(env, "perl -e sleep 60");
        await Bun.sleep(1_000);
        const id = await sendSteer(
          env,
          state,
          "Urgent: the 60-second command is cancelled; do not run it again. Acknowledge this steer, then reply with the single word FIVE and end your turn.",
          { urgent: true, endTurn: true },
        );
        const steer = await waitAcked(env, id, MID_MS);
        if (steer.preempted_at === null) throw new Error(`${id} was acknowledged without cutting the running tool`);
        const run = env.run();
        if (!(await env.isAlive(run.proc_pid!, run.proc_start!, run.proc_exe!))) throw new Error("the worker died on the cut");
        await waitTurnEnded(env, steer);
        return `${timings(env, id)}; carried by ${rungPaths(env, id).join(",")}`;
      },
    },
    {
      name: "interrupt",
      typicalSeconds: 10,
      async run(env, state) {
        // Acknowledged first, so the interrupted command leaves no open steer for the resumed worker to re-run.
        const long = await sendSteer(env, state, "First acknowledge this steer. Then run exactly this command and wait for it: perl -e 'sleep 120'");
        await waitAcked(env, long, LONG_MS);
        await waitLongCommand(env, "perl -e sleep 120");
        const reply = await env.call("interrupt", { target: state.task });
        if (!reply.ok) throw new Error(`interrupt not verified: ${reply.error?.message}`);
        const run = env.run();
        if (!(await env.isAlive(run.proc_pid!, run.proc_start!, run.proc_exe!))) throw new Error("the worker died on interrupt");
        // An interrupted worker is idle: a steer now must reach it at once, through the waiter armed at its turn start.
        const after = await sendSteer(env, state, "The 120-second command was only a test of the interrupt and is cancelled; do not run it again. Acknowledge this steer, then reply with the single word FOUR and end your turn.", { endTurn: true });
        // Its turn ends before the next step's steer, as each step's end-turn steer does.
        await waitTurnEnded(env, await waitAcked(env, after, MID_MS));
        return `verified by ${String(reply.data.evidence)}; the worker stayed alive; then ${timings(env, after)}`;
      },
    },
    ...(harness === "claude" ? [toolkitStep] : []),
    tmpDirStep,
    {
      name: "exit",
      typicalSeconds: 2,
      async run(env, state) {
        const before = env.run();
        const exited = await env.exitWorker();
        if (!exited.ok) throw new Error(`exit not verified: ${exited.detail}`);
        if (await env.isAlive(before.proc_pid!, before.proc_start!, before.proc_exe!)) throw new Error("the harness process survived exit");
        state.pid = before.proc_pid!;
        return `pid ${before.proc_pid} gone (${exited.detail})`;
      },
    },
    {
      name: "resume",
      typicalSeconds: 5,
      async run(env, state) {
        const run = await env.waitFor("the reconciler to resume the worker from its session", LONG_MS, () => {
          const r = env.run();
          return r.resume_count === 1 && r.proc_pid !== null && r.proc_pid !== state.pid && r.worker_started_at !== null && r.worker_started_at >= (r.launched_at ?? 0) ? r : null;
        });
        const started = lastEvent(env, "run.worker_started")!;
        if (String(started.payload.session) !== state.session) throw new Error(`the resumed worker reported session ${String(started.payload.session)}`);
        return `resumed as pid ${run.proc_pid} in the same session`;
      },
    },
    {
      name: "deliver",
      typicalSeconds: harness === "claude" ? 15 : 2,
      async run(env, state) {
        let id: string | null = null;
        if (!(harness === "pi" && env.scripted)) {
          id = await sendSteer(env, state, 'Write one line, "contract ok", to $FLOWRYN_REPORT_DIR/report.md, then run $FLOWRYN_BIN deliver --report $FLOWRYN_REPORT_DIR/report.md and end your turn.');
        }
        // A scout lands with its verified report, and the daemon then cleans it up (design section 8).
        const run = await env.waitFor("a verified deliver --report", LONG_MS, () => (["landed", "cleaned"].includes(env.run().state) ? env.run() : null));
        return `run ${run.id} ${run.state} with ${String(lastEvent(env, "run.delivered")?.payload.report)}${id ? `; ${timings(env, id)}` : ""}`;
      },
    },
    askStep(harness),
  ];
}

/** The word an ask is told to answer with, and the answer must carry. */
export const ASK_WORD = "ASKED";

/** The ask's question: plain words for a real model, plus the scripted provider's one step for Pi. */
export function askBody(harness: HarnessId, scripted: boolean): string {
  const question = `Flowryn contract test for asks. Reply with the single word ${ASK_WORD} and nothing else.`;
  return harness === "pi" && scripted ? `${question}\nFLOWRYN-SCRIPT: say ${ASK_WORD}` : question;
}

/**
 * An ask (src/ask/; docs/notes/2026-10-30-ask-a-lightweight-4v.md): the harness's print-mode call
 * with reading tools only and a spend cap, no pane or worktree, its reply stored as the answer.
 */
function askStep(harness: HarnessId): ContractStep {
  return {
    name: "ask",
    typicalSeconds: harness === "claude" ? 15 : 3,
    async run(env) {
      const queued = await env.call("dispatch", { project: "contract", kind: "ask", harness, body: askBody(harness, env.scripted), "max-usd": "0.5" });
      if (!queued.ok) throw new Error(`dispatch --kind ask: ${queued.error?.code} ${queued.error?.message}`);
      const id = String(queued.data.ask);
      const shown = await env.waitFor(`ask ${id} to end`, MID_MS, async () => {
        const read = await env.call("show", { target: id });
        return read.ok && !["queued", "running"].includes(String(read.data.state)) ? read.data : null;
      });
      if (shown.state !== "answered") throw new Error(`ask ${id} ended ${String(shown.state)}: ${String(shown.reason ?? "-")}`);
      if (!String(shown.answer ?? "").includes(ASK_WORD)) throw new Error(`ask ${id}'s answer does not say ${ASK_WORD}: ${String(shown.answer ?? "").slice(0, 120)}`);
      return `ask ${id} answered (${String(shown.spend)})`;
    },
  };
}
