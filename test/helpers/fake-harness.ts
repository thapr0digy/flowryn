#!/usr/bin/env bun
/**
 * A fake Claude or Pi worker for tests, started by the fake Herdr's
 * agent.start. It behaves like the harness only through the flowryn CLI:
 * the same hook verbs Claude's hooks and the Pi extension call, and the same
 * worker verbs a model would run. What it does comes from `FAKE:` lines in the
 * task file (the dispatch body):
 *
 *   FAKE: sleep <ms>                 a tool call; steers may arrive beside it
 *   FAKE: deliver <file> <text...>   write $FLOWRYN_REPORT_DIR/<file>, deliver --report
 *   FAKE: deliver-raw <file> <text...>  like deliver, but literal \n tokens become real newlines
 *                                    (hand-craft a report's exact bytes, such as a malformed heading)
 *   FAKE: deliver-decisions <file> <k:q:opts:rec:reserved ; ...>  write a report with a ## Short answer and an ## Open decisions
 *                                    section (- for no recommendation or reason), then deliver --report
 *   FAKE: symlink <name> <target>    make $FLOWRYN_REPORT_DIR/<name> a symlink to <target>
 *   FAKE: tmpdir <file>              write the $TMPDIR it was started with to $FLOWRYN_REPORT_DIR/<file>, and a file in it
 *   FAKE: write <file> <text...>     write $FLOWRYN_REPORT_DIR/<file> (literal \n tokens become newlines): a review
 *                                    page, a questions file
 *   FAKE: verb <args...>             run flowryn <args> --json ($FLOWRYN_REPORT_DIR, $FLOWRYN_TASK and lavish:<file> expand, as in
 *                                    stage-done); the reply goes to $FLOWRYN_REPORT_DIR/fake-replies.jsonl
 *   FAKE: ask <a,b> <question...>    ask (blocking), then end the turn
 *   FAKE: fail <reason...>           fail
 *   FAKE: report <status> [body...]  report, with the body on stdin when given (literal \n tokens become newlines)
 *   FAKE: crash                      exit 1 at once, like a killed process
 *   FAKE: no-start                   never report worker-start (a trust wedge)
 *   FAKE: trust-race <ms>            (Claude) at boot, another session's stale write drops the project entries of
 *                                    $CLAUDE_CONFIG_DIR/.claude.json; <ms> later it reads trust once, as Claude does:
 *                                    untrusted, it holds like no-start (the trust dialog)
 *   FAKE: cwd <path>                 report this cwd at worker-start (isolation test)
 *   FAKE: ignore-steers              never acknowledge a steer
 *   FAKE: ignore-term                ignore SIGTERM, so only the exit's SIGKILL after the grace stops it
 *   FAKE: commit <file> <text...>    write <file> in the worktree and commit it
 *   FAKE: scratch <file> <text...>   write <file> in the worktree and leave it uncommitted
 *   FAKE: uncommit <file>            remove <file> from the worktree and commit that
 *   FAKE: rebase <branch>            rebase the run branch onto <branch> (a main that moved on)
 *   FAKE: push                       git push origin HEAD (the run branch)
 *   FAKE: pr <api> <owner/repo> [draft] [base:<branch>]  open a PR for the run branch on a fake GitHub (into main
 *                                    unless base: names another branch; base:@<file> reads the branch from
 *                                    $FLOWRYN_REPORT_DIR/<file>, for a base the test learns only once the run started)
 *   FAKE: deliver-pr                 deliver --pr <the PR it opened>; the reply goes to fake-replies.jsonl
 *   FAKE: deliver-local              deliver --local; the reply goes to fake-replies.jsonl
 *   FAKE: wait-file <name>           wait until $FLOWRYN_REPORT_DIR/<name> exists (the test sequences a step)
 *   FAKE: stage-done [args...]       flowryn stage done <args> ($FLOWRYN_REPORT_DIR expands, and so does lavish:<file>,
 *                                    below); the reply goes to fake-replies.jsonl; on success the turn ends and the
 *                                    steps after it run when the next steer arrives (the stage start, or the
 *                                    review's verdict)
 *
 * In stage-done and verb arguments, lavish:<file> becomes lavish-axi's review URL for $FLOWRYN_REPORT_DIR/<file>
 * (http://127.0.0.1:4387/session/<its key>, src/lavish/session-key.ts), as a worker hosting the page gets it;
 * lavish@<host:port>:<file> is the same session on another origin (a worker naming its own listener).
 * The page is written when missing (a filled design page, test/helpers/design-page.ts, which a design stage's
 * check accepts), except a QA page (qa/evidence.html), which a test writes with qa-page or leaves missing on purpose.
 *   FAKE: qa-page [verdict] [sev]    write $FLOWRYN_REPORT_DIR/qa/evidence.html: the QA template, every slot filled
 *                                    (verdict works unless named; one finding of severity sev when named), and a
 *                                    one-item qa/checklist.md, as the visual QA skill asks
 *   FAKE: plan-phase <title...>      append a "## <title>" phase (workflow fix) to $FLOWRYN_REPORT_DIR/plan.md
 *   FAKE: docker-up <name> [project] a running container labelled flowryn.run=$FLOWRYN_RUN, in the fake
 *                                    docker's list ($FLOWRYN_HOME/docker-ps.txt), in a compose project if named
 *   FAKE: docker-down <name>         that container stops
 *   FAKE: usage-limit                the turn ends in StopFailure with error rate_limit (a claude.ai usage limit)
 *   FAKE: safeguard-stop [text...]   the turn ends on a Claude safeguard stop: Stop hook with last_assistant_message
 *                                    naming it (a canonical message when none given); then waits to be stopped
 *                                    (the daemon moves or holds the run)
 *   FAKE: prompt <text...>           a permission dialog: the screen shows <text>, hook notify permission_prompt, then
 *                                    no hook until the screen is cleared (the test clears it), then one tool call
 *   FAKE: stall                      a turn that goes quiet: no hooks, no Stop, for good
 *   FAKE: no-waiter                  (Claude) never arm the wait-steer waiter, as if it expired or died with an old
 *                                    daemon: an idle wake comes only from a line the fake Herdr's pane.send_text and
 *                                    Enter typed ($FLOWRYN_REPORT_DIR/fake-typed.txt)
 *   FAKE: dialog-tool <ms> <text...> a tool call whose PreToolUse raises a permission dialog: pre-tool, the screen
 *                                    shows <text>, hook notify permission_prompt, then (once the test clears the
 *                                    screen) the tool runs <ms> and post-tool follows
 *   FAKE: bg-start <job>             (Claude) a Bash tool call run in the background: its post-tool input carries
 *                                    backgroundTaskId <job>, as Claude's does
 *   FAKE: bg-end <job>               that job ends: its <task-notification> goes into the fake transcript, as the
 *                                    prompt of a woken turn
 *   FAKE: bg-stop <job>              the worker stops that job with TaskStop: its result goes into the fake transcript
 *                                    and no notice follows, as Claude 2.1.358 does (spike c19)
 *   FAKE: in <stage> <step...>       run <step> only in a session launched at stage <stage> (its task file's stage);
 *                                    any other session skips it. Scripts a fresh stage's session (a verifier) apart
 *                                    from the builder's, which one dispatch body serves
 *   FAKE: stop-no-outcome            end the turn with no outcome. A turn-end reminder (appended to
 *                                    $FLOWRYN_REPORT_DIR/fake-reminders.txt) continues it: the steps after it run
 *                                    at once, so a report or stage-done next obeys it. With none, the turn ends and
 *                                    the steps after it run when the next steer arrives. A background hold's
 *                                    refusal (appended to $FLOWRYN_REPORT_DIR/fake-holds.txt) continues it the same way
 *
 * Any other turn end that brings a turn-end reminder or a hold ignores it: the continued turn ends again at once.
 *
 * Tool calls carry a tool_use_id. A PreToolUse that denies (an urgent steer) skips the tool and hands the
 * steer to the model. The fake Pi plays its extension's urgent steers: one that arrives while a tool runs
 * asks hook preempt once the tool has run preempt_after_ms, and on go aborts (the steer it held is dropped,
 * as Pi drops it, and comes again after the stop).
 *
 * Steps run once per session: a resumed session continues after the last step
 * it finished (state kept next to the task file). A resumed session whose task file
 * brings a stage note with steps it has not taken in (a send-back that relaunched it)
 * runs those first, as a worker rereading its task file would.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { lavishSessionKey } from "../../src/lavish/session-key.ts";
import { QA_PLACEHOLDERS, QA_TEMPLATE } from "../../src/skills/qa-template.ts";
import { filledDesignPage } from "./design-page.ts";
import { BACKGROUND_HOLD_PREFIX, TURN_END_REMINDER } from "../../src/harness/contract-text.ts";
import { HOLD_MAX_REFUSALS } from "../../src/lifecycle/background-hold.ts";

const [kind = "claude", ...args] = process.argv.slice(2);

// A pane's harness lives no longer than the fake Herdr that started it: once that test process is gone (killed
// mid-test, so no teardown ran), it ends with the hooks and tools in its process group (it leads one: detached).
const startedBy = process.ppid;
setInterval(() => {
  if (process.ppid === startedBy) return;
  try {
    process.kill(-process.pid, "SIGKILL");
  } catch {
    // not a group leader: only this process goes
  }
  process.exit(1);
}, 500).unref();

/** lavish:<file> → lavish-axi's URL for that page under the report directory; lavish@<host:port>:<file> names it on that origin (see the header). */
function lavishArg(arg: string): string {
  const named = /^lavish(?:@([^/:\s]+:\d+))?:(.+)$/.exec(arg);
  if (!named) return arg;
  const origin = named[1] ?? "127.0.0.1:4387";
  const file = named[2]!;
  const dir = process.env.FLOWRYN_REPORT_DIR ?? ".";
  const path = join(dir, file);
  if (!existsSync(path) && file !== "qa/evidence.html") {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${filledDesignPage()}\n`);
  }
  mkdirSync(dirname(path), { recursive: true });
  return `http://${origin}/session/${lavishSessionKey(join(realpathSync(dirname(path)), basename(path)))}`;
}
const env = process.env;
const BIN = env.FLOWRYN_BIN ?? "";
const harness = kind === "pi" ? "pi" : "claude";

function flag(name: string): string | null {
  const i = args.indexOf(name);
  return i >= 0 ? (args[i + 1] ?? null) : null;
}

const session = flag("--session-id") ?? flag("--resume") ?? "no-session";
const prompt = args[args.length - 1] ?? "";
const taskFile = env.FLOWRYN_TASK_FILE ?? /task is in (\S+);/.exec(prompt)?.[1] ?? "";
const taskText = taskFile && existsSync(taskFile) ? readFileSync(taskFile, "utf8") : prompt;
const fakeSteps = (text: string): string[] =>
  text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.startsWith("FAKE:"))
    .map((l) => l.slice(5).trim());
const stateFile = join(dirname(taskFile || "."), `fake-state-${session}.json`);

interface FakeState {
  done: number;
  /** The steps this session runs; absent in a state an older fake wrote (then: its task file's steps). */
  steps?: string[];
  /** The stage note's steps it has taken in, so a relaunch that brings the same note does not run them again. */
  note?: string;
}

function savedState(): FakeState | null {
  try {
    return JSON.parse(readFileSync(stateFile, "utf8")) as FakeState;
  } catch {
    return null;
  }
}

// The stage note and carried context sit before the `---` that opens the dispatch body (src/lifecycle/launcher.ts taskFileText).
const [headText = "", ...bodyParts] = taskText.split("\n---\n");
const noteSteps = bodyParts.length > 0 ? fakeSteps(headText) : [];
const saved = savedState();
const noteKey = noteSteps.length > 0 ? noteSteps.join("\n") : (saved?.note ?? "");

/**
 * A fresh session runs every step of its task file. A resumed one goes on where it stopped; when its task file
 * brings a stage note with steps it has not taken in (a send-back that relaunched its stored session), those run first.
 */
function startPlan(): { steps: string[]; done: number } {
  const all = fakeSteps(taskText);
  if (!saved) return { steps: all, done: 0 };
  const ran = saved.steps ?? all;
  if (noteSteps.length > 0 && saved.note !== noteKey) return { steps: [...noteSteps, ...ran.slice(saved.done)], done: 0 };
  return { steps: ran, done: saved.done };
}
const plan = startPlan();
const steps = plan.steps;
const transcript = join(dirname(taskFile || "."), `fake-transcript-${session}.jsonl`);
/** The stage this session was launched at, from its task file's first line ("Flowryn stage <id> (..."). */
const launchStage = /^Flowryn stage (\S+) \(/.exec(taskText)?.[1] ?? null;
const ignoreSteers = steps.includes("ignore-steers");
const noWaiter = steps.includes("no-waiter");
const cwdOverride = steps.find((s) => s.startsWith("cwd "))?.slice(4) ?? null;

function log(message: string): void {
  process.stdout.write(`${new Date().toISOString()} fake-${harness}: ${message}\n`);
}

function markDone(n: number): void {
  writeFileSync(stateFile, JSON.stringify({ done: n, steps, note: noteKey } satisfies FakeState));
}

async function flowryn(argv: string[], stdin = ""): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn([BIN, ...argv], { stdin: new Blob([stdin]), stdout: "pipe", stderr: "pipe", env });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { code, stdout, stderr };
}

async function hook(name: string, input: Record<string, unknown> = {}, extra: string[] = []) {
  return flowryn(["hook", name, "--harness", harness, ...extra], JSON.stringify(input));
}

const acked = new Set<string>();

/** The additionalContext a Claude hook printed, if any. */
function contextOf(stdout: string): string | null {
  try {
    const value = JSON.parse(stdout.trim()) as { hookSpecificOutput?: { additionalContext?: string } };
    return value.hookSpecificOutput?.additionalContext ?? null;
  } catch {
    return null;
  }
}

/** Act on steer text (hook context, a pointer, or a Pi message): ack every id it names, unless told to ignore. */
async function onSteer(text: string): Promise<void> {
  if (ignoreSteers) return;
  const ids = new Set<string>();
  for (const match of text.matchAll(/\bm\d+\b/g)) ids.add(match[0]);
  if (/inbox/.test(text) && !/Flowryn steer \[/.test(text)) {
    const inbox = await flowryn(["inbox", "--json"]);
    for (const match of inbox.stdout.matchAll(/"id":"(m\d+)"/g)) ids.add(match[1]!);
  }
  for (const id of ids) {
    if (acked.has(id)) continue;
    const result = await flowryn(["ack", id]);
    log(`ack ${id} -> ${result.code}`);
    if (result.code === 0) acked.add(id);
  }
  if (awaitingStage && ids.size > 0) {
    woken = true;
    wake?.();
  }
}

let interrupted = false;
/** The step to continue from once a steer wakes the worker after a stage done; null when not waiting. */
let resumeAt: number | null = null;
/** A stage done succeeded: the next steer (even one beside its own tool result) starts the next stage. */
let awaitingStage = false;
let wake: (() => void) | null = null;
let woken = false;
let abortSleep: (() => void) | null = null;

process.on("SIGINT", () => {
  // The interrupt key: the running tool dies and the transcript records it; no hook fires (M0 c04).
  interrupted = true;
  appendFileSync(transcript, JSON.stringify({ type: "user", message: "[Request interrupted by user for tool use]" }) + "\n");
  abortSleep?.();
});
process.on("SIGTERM", () => {
  if (!steps.includes("ignore-term")) process.exit(0);
});

/** A tool call's wait; an interrupt that landed before it started still ends it, as Pi's abort ends the whole run. */
function sleep(ms: number): Promise<void> {
  if (interrupted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    abortSleep = () => {
      clearTimeout(timer);
      resolve();
    };
  });
}

let toolNo = 0;
/** bg-start's jobs: job id to the tool use id that started it. */
const backgroundJobs = new Map<string, string>();
/** When the running tool started, or null (the fake Pi extension times urgent steers from it). */
let toolStartedAt: number | null = null;

/** A PreToolUse deny's reason, if the hook printed one: an urgent steer blocking the call. */
function denyOf(stdout: string): string | null {
  try {
    const value = JSON.parse(stdout.trim()) as { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } };
    return value.hookSpecificOutput?.permissionDecision === "deny" ? (value.hookSpecificOutput.permissionDecisionReason ?? "") : null;
  } catch {
    return null;
  }
}

/** One tool call, with the busy lease refreshed and a steer possibly riding back on PostToolUse (or blocking it at PreToolUse). */
async function tool(run: () => Promise<void>, beforeRun?: () => Promise<void>, post: Record<string, unknown> = {}): Promise<void> {
  const id = `toolu_fake_${++toolNo}`;
  const pre = await hook("pre-tool", { tool_name: "Bash", tool_use_id: id });
  const denied = denyOf(pre.stdout);
  if (denied !== null) {
    log(`tool ${id} denied: ${denied}`);
    await onSteer(denied);
    return;
  }
  if (beforeRun) await beforeRun();
  toolStartedAt = Date.now();
  await run();
  toolStartedAt = null;
  if (interrupted) return;
  const posted = await hook("post-tool", { tool_name: "Bash", tool_use_id: id, transcript_path: transcript, ...post });
  const context = contextOf(posted.stdout);
  if (context) await onSteer(context);
}

const WORKTREE = env.FLOWRYN_WORKTREE ?? process.cwd();
const GIT_ENV = { ...env, GIT_AUTHOR_NAME: "fake worker", GIT_AUTHOR_EMAIL: "fake@worker.invalid", GIT_COMMITTER_NAME: "fake worker", GIT_COMMITTER_EMAIL: "fake@worker.invalid", GIT_CONFIG_GLOBAL: "/dev/null" };

async function git(gitArgs: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(["git", ...gitArgs], { cwd: WORKTREE, stdin: "ignore", stdout: "pipe", stderr: "pipe", env: GIT_ENV });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  if (code !== 0) log(`git ${gitArgs.join(" ")} -> ${code}: ${stderr.trim()}`);
  return { code, stdout: stdout.trim(), stderr };
}

function recordReply(called: string[], result: { code: number; stdout: string }): void {
  const dir = env.FLOWRYN_REPORT_DIR ?? ".";
  mkdirSync(dir, { recursive: true });
  appendFileSync(join(dir, "fake-replies.jsonl"), JSON.stringify({ args: called, code: result.code, reply: result.stdout.trim() }) + "\n");
}

function slug(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "phase";
}

/** The fake docker's container list: one line per running container, id, name, run and compose project. */
function dockerFile(): string {
  return join(env.FLOWRYN_HOME ?? ".", "docker-ps.txt");
}

/** A stop-no-outcome step already ended the turn: the pause after it must not end it again. */
let turnEnded = false;

async function runStep(step: string): Promise<"continue" | "end-turn" | "await-steer"> {
  const [verb = "", ...rest] = step.split(/\s+/);
  switch (verb) {
    case "in": {
      const [stage = "", ...inner] = rest;
      return stage === launchStage ? runStep(inner.join(" ")) : "continue";
    }
    case "sleep":
      await tool(() => sleep(Number(rest[0] ?? 1000)));
      return interrupted ? "end-turn" : "continue";
    case "deliver": {
      const [file = "report.md", ...words] = rest;
      const path = join(env.FLOWRYN_REPORT_DIR ?? ".", file);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, `${words.join(" ") || "fake report"}\n`);
      await tool(async () => {
        const result = await flowryn(["deliver", "--report", path]);
        log(`deliver -> ${result.code} ${result.stdout.trim()}`);
      });
      return "continue";
    }
    case "deliver-raw": {
      // Like deliver, but the body is taken verbatim (literal `\n` tokens become real newlines), so
      // a test can hand-craft report content a scout would never produce, such as a malformed
      // "### " heading with no key or question.
      const [file = "report.md", ...words] = rest;
      const path = join(env.FLOWRYN_REPORT_DIR ?? ".", file);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, `${words.join(" ").replaceAll("\\n", "\n")}\n`);
      await tool(async () => {
        const result = await flowryn(["deliver", "--report", path]);
        log(`deliver -> ${result.code} ${result.stdout.trim()}`);
      });
      return "continue";
    }
    case "deliver-decisions": {
      const [file = "report.md", ...spec] = rest;
      const entries = spec.join(" ").split(";").map((s) => s.trim()).filter(Boolean).map((s) => {
        const [key = "k", question = "?", opts = "", rec = "-", reserved = "-"] = s.split(":");
        return [`### ${key}: ${question}`, `Options: ${opts.split(",").join(", ")}`, ...(rec !== "-" ? [`Recommendation: ${rec}`] : []), "Why it matters: fake", ...(reserved !== "-" ? [`Reserved: ${reserved}`] : []), ""].join("\n");
      });
      const path = join(env.FLOWRYN_REPORT_DIR ?? ".", file);
      mkdirSync(dirname(path), { recursive: true });
      // A short answer first, as deliver --report requires of a report over 15 lines.
      writeFileSync(path, `# Fake report\n\n## Short answer\n\nDecisions below.\n\n## Open decisions\n\n${entries.join("\n")}`);
      await tool(async () => {
        const result = await flowryn(["deliver", "--report", path]);
        log(`deliver -> ${result.code} ${result.stdout.trim()}`);
      });
      return "continue";
    }
    case "write": {
      const [file = "note.txt", ...words] = rest;
      const path = join(env.FLOWRYN_REPORT_DIR ?? ".", file);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, `${words.join(" ").replaceAll("\\n", "\n")}\n`);
      return "continue";
    }
    case "tmpdir": {
      const [file = "tmpdir.txt"] = rest;
      const dir = env.FLOWRYN_REPORT_DIR ?? ".";
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, file), `${env.TMPDIR ?? ""}\n`);
      writeFileSync(join(env.TMPDIR ?? "/nonexistent", "intent.txt"), `${env.FLOWRYN_RUN ?? ""}\n`);
      return "continue";
    }
    case "symlink": {
      const [name = "report.md", target = "/dev/null"] = rest;
      const dir = env.FLOWRYN_REPORT_DIR ?? ".";
      mkdirSync(dir, { recursive: true });
      symlinkSync(target, join(dir, name));
      return "continue";
    }
    case "verb": {
      const dir = env.FLOWRYN_REPORT_DIR ?? ".";
      await tool(async () => {
        const result = await flowryn([...rest.map((a) => lavishArg(a.replaceAll("$FLOWRYN_REPORT_DIR", env.FLOWRYN_REPORT_DIR ?? ".").replaceAll("$FLOWRYN_TASK", env.FLOWRYN_TASK ?? ""))), "--json"]);
        mkdirSync(dir, { recursive: true });
        appendFileSync(join(dir, "fake-replies.jsonl"), JSON.stringify({ args: rest, code: result.code, reply: result.stdout.trim() }) + "\n");
      });
      return "continue";
    }
    case "ask": {
      const [options = "yes,no", ...words] = rest;
      await tool(async () => {
        const costs = options.split(",").flatMap((o) => ["--consequence", `${o.trim()}: the fake task goes on as ${o.trim()}`]);
        const result = await flowryn(["ask", "--options", options, ...costs, "--blocking", "--blocks", "the rest of this fake task", "--body-file", "-"], words.join(" ") || "which one?");
        log(`ask -> ${result.code} ${result.stdout.trim()}`);
      });
      return "end-turn";
    }
    case "fail":
      await tool(async () => {
        await flowryn(["fail", "--body-file", "-"], rest.join(" ") || "cannot");
      });
      return "end-turn";
    case "report":
      await tool(async () => {
        const [status = "progress", ...body] = rest;
        await flowryn(body.length > 0 ? ["report", status, "--body-file", "-"] : ["report", status], body.join(" ").replaceAll("\\n", "\n") || undefined);
      });
      return "continue";
    case "commit": {
      const [file = "change.txt", ...words] = rest;
      await tool(async () => {
        writeFileSync(join(WORKTREE, file), `${words.join(" ") || "a change"}\n`);
        await git(["add", "--", file]);
        await git(["commit", "-q", "-m", `fake: ${file}`]);
      });
      return "continue";
    }
    case "uncommit": {
      const [file = "change.txt"] = rest;
      await tool(async () => {
        await git(["rm", "-q", "--", file]);
        await git(["commit", "-q", "-m", `fake: remove ${file}`]);
      });
      return "continue";
    }
    case "rebase": {
      const [onto = "main"] = rest;
      await tool(async () => {
        await git(["rebase", "-q", onto]);
      });
      return "continue";
    }
    case "scratch": {
      const [file = "scratch.txt", ...words] = rest;
      await tool(async () => {
        writeFileSync(join(WORKTREE, file), `${words.join(" ") || "scratch work"}\n`);
      });
      return "continue";
    }
    case "push":
      await tool(async () => {
        await git(["push", "-q", "origin", "HEAD"]);
      });
      return "continue";
    case "pr": {
      const [api = "", repo = "", ...options] = rest;
      const named = options.find((o) => o.startsWith("base:"))?.slice("base:".length) ?? "main";
      const base = named.startsWith("@") ? readFileSync(join(env.FLOWRYN_REPORT_DIR ?? ".", named.slice(1)), "utf8").trim() : named;
      await tool(async () => {
        const branch = (await git(["rev-parse", "--abbrev-ref", "HEAD"])).stdout;
        const response = await fetch(`${api}/repos/${repo}/pulls`, { method: "POST", body: JSON.stringify({ title: `fake PR for ${branch}`, head: branch, base, draft: options.includes("draft") }) });
        const body = (await response.json()) as { html_url?: string };
        log(`pr -> ${response.status} ${body.html_url ?? ""}`);
        const dir = env.FLOWRYN_REPORT_DIR ?? ".";
        mkdirSync(dir, { recursive: true });
        if (body.html_url) writeFileSync(join(dir, "pr-url"), body.html_url);
      });
      return "continue";
    }
    case "deliver-pr":
      await tool(async () => {
        const url = readFileSync(join(env.FLOWRYN_REPORT_DIR ?? ".", "pr-url"), "utf8").trim();
        const called = ["deliver", "--pr", url];
        recordReply(called, await flowryn([...called, "--json"]));
      });
      return "continue";
    case "wait-file": {
      const path = join(env.FLOWRYN_REPORT_DIR ?? ".", rest[0] ?? "go");
      await tool(async () => {
        while (!existsSync(path)) await Bun.sleep(50);
      });
      return "continue";
    }
    case "deliver-local":
      await tool(async () => {
        const called = ["deliver", "--local"];
        recordReply(called, await flowryn([...called, "--json"]));
      });
      return "continue";
    case "stage-done": {
      const expanded = rest.map((a) => lavishArg(a.replaceAll("$FLOWRYN_REPORT_DIR", env.FLOWRYN_REPORT_DIR ?? ".")));
      let ok = false;
      woken = false;
      await tool(async () => {
        const called = ["stage", "done", ...expanded];
        const result = await flowryn([...called, "--json"]);
        recordReply(called, result);
        log(`stage done -> ${result.code} ${result.stdout.trim()}`);
        // Exit 75 is spooled: the contract says end the turn and wait all the same; the steer comes once it is ingested.
        ok = result.code === 0 || result.code === 75;
        awaitingStage = ok;
      });
      return ok ? "await-steer" : "continue";
    }
    case "qa-page": {
      const dir = join(env.FLOWRYN_REPORT_DIR ?? ".", "qa");
      mkdirSync(dir, { recursive: true });
      let page = QA_TEMPLATE.replace("{{VERDICT}}", rest[0] ?? "works");
      if (rest[1]) page = page.replace("{{FINDINGS}}", `<ul><li data-severity="${rest[1]}" id="F1">A ${rest[1]} finding from the fake worker.</li></ul>`);
      for (const slot of QA_PLACEHOLDERS) page = page.replaceAll(slot, "Filled by the fake worker.");
      writeFileSync(join(dir, "evidence.html"), page);
      writeFileSync(join(dir, "checklist.md"), "1. The changed screen renders without errors (source: design page, How it works)\n");
      return "continue";
    }
    case "plan-phase": {
      const dir = env.FLOWRYN_REPORT_DIR ?? ".";
      mkdirSync(dir, { recursive: true });
      appendFileSync(join(dir, "plan.md"), `## ${rest.join(" ") || "next phase"}\nworkflow: fix\nFAKE: commit ${slug(rest.join(" "))}.txt ${rest.join(" ")}\nFAKE: deliver-local\nFAKE: sleep 120000\n\n`);
      return "continue";
    }
    case "docker-up": {
      const [name = "app", project = ""] = rest;
      appendFileSync(dockerFile(), `c${Math.random().toString(16).slice(2, 10)}\t${name}\t${env.FLOWRYN_RUN ?? ""}\t${project}\n`);
      return "continue";
    }
    case "docker-down": {
      const name = rest[0] ?? "app";
      const lines = existsSync(dockerFile()) ? readFileSync(dockerFile(), "utf8").split("\n").filter((l) => l && l.split("\t")[1] !== name) : [];
      writeFileSync(dockerFile(), lines.map((l) => `${l}\n`).join(""));
      return "continue";
    }
    case "usage-limit":
      await hook("stop-failure", { error: "rate_limit", error_details: "429 Too Many Requests" });
      return "continue";
    case "safeguard-stop": {
      // A turn that ended on a Claude safeguard stop: the last assistant message names it (SAFEGUARD_TEXT.stopped).
      const message = rest.length > 0 ? rest.join(" ") : "Opus 5.5's safeguards flagged this message (https://www.anthropic.com/legal/aup). This sometimes happens with safe, normal conversations.";
      await hook("stop", { last_assistant_message: message });
      // The daemon moves the run (or holds it) and stops this worker by its identity; wait for that.
      for (;;) await Bun.sleep(60_000);
    }
    case "prompt": {
      const text = rest.join(" ");
      const dir = env.FLOWRYN_REPORT_DIR ?? ".";
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "fake-screen.txt"), text);
      await hook("notify", { notification_type: "permission_prompt", message: "Claude needs your permission" });
      // Wait until the test clears the screen (the user answered), then carry on.
      while (existsSync(join(dir, "fake-screen.txt"))) await Bun.sleep(200);
      return "continue";
    }
    case "stall":
      for (;;) await Bun.sleep(60_000);
    case "dialog-tool": {
      const [ms = "1000", ...words] = rest;
      const dir = env.FLOWRYN_REPORT_DIR ?? ".";
      await tool(
        () => sleep(Number(ms)),
        async () => {
          mkdirSync(dir, { recursive: true });
          writeFileSync(join(dir, "fake-screen.txt"), words.join(" ") || "Do you want to proceed?");
          await hook("notify", { notification_type: "permission_prompt", message: "Claude needs your permission" });
          while (existsSync(join(dir, "fake-screen.txt"))) await Bun.sleep(100);
        },
      );
      return interrupted ? "end-turn" : "continue";
    }
    case "bg-start": {
      const job = rest[0] ?? "bfake";
      backgroundJobs.set(job, `toolu_fake_${toolNo + 1}`);
      await tool(async () => {}, undefined, {
        tool_input: { command: "bun test", run_in_background: true },
        tool_response: { stdout: "", stderr: "", interrupted: false, backgroundTaskId: job },
      });
      return "continue";
    }
    case "bg-end": {
      const job = rest[0] ?? "bfake";
      const notice = `<task-notification>\n<task-id>${job}</task-id>\n<tool-use-id>${backgroundJobs.get(job) ?? "none"}</tool-use-id>\n<status>completed</status>\n</task-notification>`;
      appendFileSync(transcript, JSON.stringify({ type: "user", message: { role: "user", content: notice } }) + "\n");
      return "continue";
    }
    case "bg-stop": {
      const job = rest[0] ?? "bfake";
      const result = { message: `Successfully stopped task: ${job} (bun test)`, task_id: job, task_type: "local_bash", command: "bun test" };
      await tool(async () => {
        appendFileSync(
          transcript,
          JSON.stringify({ type: "user", message: { role: "user", content: [{ tool_use_id: `toolu_fake_stop_${job}`, type: "tool_result", content: JSON.stringify(result) }] }, toolUseResult: result }) + "\n",
        );
      });
      return "continue";
    }
    case "stop-no-outcome": {
      if ((await stopOnce()) === "reminded") return "continue";
      awaitingStage = true;
      woken = false;
      turnEnded = true;
      return "await-steer";
    }
    case "crash":
      log("crash");
      process.exit(1);
    default:
      return "continue";
  }
}

/**
 * One turn end. Stop may continue the turn with a steer, at most twice in a
 * row (design section 5), or answer it with the turn-end reminder: a Claude
 * continuation, a Pi follow-up (its stop hook prints JSON).
 */
async function stopOnce(): Promise<"reminded" | "ended"> {
  for (;;) {
    const stop = harness === "pi" ? await hook("stop", {}, ["--json"]) : await hook("stop");
    const context = harness === "pi" ? piContextOf(stop.stdout) : contextOf(stop.stdout);
    if (!context) return "ended";
    const held = context.startsWith(BACKGROUND_HOLD_PREFIX);
    if (context === TURN_END_REMINDER || held) {
      log(`${held ? "held" : "reminded"}: ${context}`);
      const dir = env.FLOWRYN_REPORT_DIR ?? ".";
      mkdirSync(dir, { recursive: true });
      appendFileSync(join(dir, held ? "fake-holds.txt" : "fake-reminders.txt"), `${context}\n`);
      return "reminded";
    }
    await onSteer(context);
  }
}

/** The data.context a Pi stop hook printed with --json, if any. */
function piContextOf(stdout: string): string | null {
  try {
    const value = JSON.parse(stdout.trim().split("\n").pop() ?? "") as { context?: unknown };
    return typeof value.context === "string" ? value.context : null;
  } catch {
    return null;
  }
}

/** End the turn; a reminder or hold is ignored: the continued (or followed-up) turn ends again at once, until one lets it end. */
async function endTurn(): Promise<void> {
  for (let i = 0; i < HOLD_MAX_REFUSALS + 3 && (await stopOnce()) === "reminded"; i++);
}

let typedSeen = 0;

/** What wakes an idle Claude session: the asyncRewake waiter's line (exit 2), or with no-waiter a typed prompt; null for neither yet. */
async function idleWake(): Promise<string | null> {
  if (noWaiter) {
    const file = join(env.FLOWRYN_REPORT_DIR ?? ".", "fake-typed.txt");
    const lines = existsSync(file) ? readFileSync(file, "utf8").split("\n").filter((l) => l.length > 0) : [];
    if (lines.length > typedSeen) {
      typedSeen = lines.length;
      log(`typed: ${lines[lines.length - 1]}`);
      return lines[lines.length - 1]!;
    }
    await Bun.sleep(200);
    return null;
  }
  const waiter = await hook("wait-steer");
  if (waiter.code === 2) return waiter.stderr;
  await Bun.sleep(200);
  return null;
}

async function claudeIdle(): Promise<never> {
  for (;;) {
    const line = await idleWake();
    if (line === null) continue;
    await hook("prompt");
    await onSteer(line);
    await endTurn();
  }
}

async function piLoop(): Promise<void> {
  // The extension's long poll runs all the time, busy or idle.
  for (;;) {
    const reply = await hook("wait-steer", {}, ["--json"]);
    const message = (() => {
      try {
        return JSON.parse(reply.stdout.trim().split("\n").pop() ?? "{}") as { exit?: boolean; command?: string; steer?: { id: string; line: string; urgent?: boolean; preempt_after_ms?: number } };
      } catch {
        return {};
      }
    })();
    if (message.exit) return;
    if (message.command === "interrupt") {
      interrupted = true;
      abortSleep?.();
      continue;
    }
    if (message.steer?.urgent && toolStartedAt !== null) void urgentWhileBusy(message.steer);
    else if (message.steer) await onSteer(message.steer.line);
    else await Bun.sleep(200);
  }
}

/** The extension's urgent steer in a busy turn: held (queued) until the tool ends, or cut once it has run long enough. */
async function urgentWhileBusy(steer: { id: string; line: string; preempt_after_ms?: number }): Promise<void> {
  const after = steer.preempt_after_ms ?? 3_000;
  while (toolStartedAt !== null) {
    const ran = Date.now() - toolStartedAt;
    if (ran < after) {
      await Bun.sleep(Math.min(100, after - ran));
      continue;
    }
    const reply = await hook("preempt", { steer: steer.id, tool_ms: ran }, ["--json"]);
    const answer = (() => {
      try {
        return JSON.parse(reply.stdout.trim().split("\n").pop() ?? "{}") as { go?: boolean; defer?: string };
      } catch {
        return {};
      }
    })();
    log(`preempt ${steer.id} -> ${reply.stdout.trim()}`);
    if (answer.go === true) {
      // Pi's abort drops the queued steer (M0 p14); the stop that follows makes the daemon ring it again.
      interrupted = true;
      abortSleep?.();
      return;
    }
    if (answer.go === false) break;
    await Bun.sleep(1_000);
  }
  await onSteer(steer.line);
}

/** Run the steps from `from`; returns where a stage done paused them, or null when they ended (or a turn ended for good). */
async function runSteps(from: number): Promise<number | null> {
  for (let i = from; i < steps.length; i++) {
    log(`step ${i + 1}/${steps.length}: ${steps[i]}`);
    if (steps[i] === "crash") markDone(i + 1);
    const outcome = await runStep(steps[i]!);
    markDone(i + 1);
    if (outcome === "await-steer") return i + 1;
    if (outcome === "end-turn") return null;
  }
  return null;
}

/** Idle after a stage done until a steer wakes the worker: Claude's asyncRewake waiter, or Pi's long poll. */
async function awaitWake(): Promise<void> {
  log(`waiting for a steer to continue at step ${(resumeAt ?? 0) + 1}`);
  if (woken) return;
  if (harness === "pi") {
    await new Promise<void>((resolve) => {
      wake = resolve;
    });
    wake = null;
    return;
  }
  while (!woken) {
    const line = await idleWake();
    if (line === null) continue;
    await hook("prompt");
    await onSteer(line);
    if (!woken) await endTurn();
  }
}

/**
 * trust-race: another session's stale write drops every project entry from $CLAUDE_CONFIG_DIR/.claude.json as
 * this worker boots; after <ms> it reads trust once, as Claude does, and an untrusted cwd holds at the dialog.
 */
async function trustRace(ms: number): Promise<boolean> {
  const store = join(env.CLAUDE_CONFIG_DIR ?? env.HOME ?? "", ".claude.json");
  const { projects: _dropped, ...rest } = JSON.parse(readFileSync(store, "utf8")) as Record<string, unknown>;
  writeFileSync(store, JSON.stringify(rest, null, 2));
  log(`trust-race: dropped the project entries of ${store}`);
  await Bun.sleep(ms);
  const projects = (JSON.parse(readFileSync(store, "utf8")) as { projects?: Record<string, { hasTrustDialogAccepted?: boolean }> }).projects ?? {};
  return projects[realpathSync(process.cwd())]?.hasTrustDialogAccepted === true;
}

async function main(): Promise<void> {
  const race = steps.find((s) => s.startsWith("trust-race "));
  if (race && !(await trustRace(Number(race.split(/\s+/)[1])))) {
    log("trust-race: untrusted at boot: the trust dialog holds, forever");
    for (;;) await Bun.sleep(60_000);
  }
  if (steps.includes("no-start")) {
    log("no-start: waiting forever");
    for (;;) await Bun.sleep(60_000);
  }
  // The session's transcript exists from its start, as Claude's does: a send-back resumes only a session whose transcript is there.
  appendFileSync(transcript, "");
  await hook("worker-start", { session_id: session, cwd: cwdOverride ?? process.cwd(), transcript_path: transcript, source: flag("--resume") ? "resume" : "startup" });
  if (harness === "pi") void piLoop();
  await hook("prompt");
  let from: number | null = plan.done;
  while (from !== null) {
    const paused = await runSteps(from);
    if (paused === null) break;
    // A stage done: end the turn; a steer (often the Stop continuation itself) starts the next stage.
    resumeAt = paused;
    if (!turnEnded) await endTurn();
    turnEnded = false;
    await awaitWake();
    from = resumeAt;
    resumeAt = null;
    awaitingStage = false;
    woken = false;
    if (harness === "claude") await hook("prompt");
  }
  // Pi's abort still ends in agent_settled (M0 p14); Claude's interrupt fires no hook at all (M0 c04).
  if (!interrupted || harness === "pi") await endTurn();
  if (harness === "claude") await claudeIdle();
  for (;;) await Bun.sleep(60_000);
}

void main();
