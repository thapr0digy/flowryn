import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Reply } from "../../src/api/envelope.ts";
import { EXIT } from "../../src/api/errors.ts";
import { STYLE_BLOCK } from "../../src/harness/contract-text.ts";
import { writeLeaderFiles, type LeaderFiles } from "../../src/bridges/files.ts";
import { leaderEnv } from "../../src/cli/commands/lead.ts";
import type { BridgeDriver, BridgeEnv, LeaderHarness, PresentationView } from "../../src/contracts/bridge-suite.ts";
import { openItem } from "../../src/attention/items.ts";
import { tx, type Db } from "../../src/db/db.ts";
import { appendEvent } from "../../src/db/events.ts";
import { request } from "../../src/transport/unix.ts";
import { ulid } from "../../src/util/ulid.ts";
import { PROTO } from "../../src/version.ts";
import { FakeClaudeLeader } from "./fake-claude-leader.ts";
import { FakePiLeader } from "./fake-pi-leader.ts";
import { FakeHerdr } from "./fake-herdr.ts";
import { cliJson, makeHome, REPO_ROOT, seedRun, startDaemon, reapOwned, waitUntil, type DaemonProc, type SeededRun, type TestHome } from "./harness.ts";
import { loadConfig } from "../../src/config/config.ts";
import { leaderSubagentModel, leaderTiming } from "../../src/config/leader.ts";
import { configStaticLayers } from "../../src/policy/static.ts";

/** Leader clocks short enough for tests: an interrupt's busy lease, your inactivity, the P0 coalescing window. */
export const leaderTestConfig = (busyLeaseMs = 3000): string =>
  [
    "[leader]",
    `busy_lease_ms = ${busyLeaseMs}`,
    "inactive_ms = 400",
    // The CLI runs under bun from source here, whose start alone can take a second; the budget test sets its own.
    "digest_budget_ms = 30000",
    "[notify]",
    "macos = false",
    "p0_coalesce_s = 1",
    "min_interval_min = 1",
    "[reconcile]",
    "wait_poll_ms = 2000",
  ].join("\n");

export interface OpenedSession {
  session: string;
  token: string;
  env: Record<string, string>;
}

export interface LeaderEnv {
  h: TestHome;
  daemon: DaemonProc;
  herdr: FakeHerdr | null;
  hc: FakeHerdr | null;
  files: LeaderFiles;
  worker: SeededRun;
  call(verb: string, args: Record<string, unknown>, token: string | null): Promise<Reply>;
  /** `lead.open`; `paneSocket` is the terminal's HC_TERMINAL_SOCKET, for an `hc:` pane. */
  openSession(harness: LeaderHarness, pane?: string, paneSocket?: string): Promise<OpenedSession>;
  claude(pane?: string): Promise<FakeClaudeLeader>;
  pi(): Promise<FakePiLeader>;
  /** Hand a fake leader built outside the env to its teardown, which kills it. */
  adopt<T extends { kill(): void }>(fake: T): T;
  openP0(text: string): Promise<string>;
  openP1(text: string): Promise<string>;
  /** A P1 that is not a question (a PR ready), so only a digest or a briefing carries it. */
  openPlainP1(text: string): string;
  withDb<T>(fn: (db: Db) => T): T;
  /** Kill the daemon and start a new one on the same home: its in-memory state (transcript offsets) is gone. */
  restartDaemon(): Promise<void>;
  bridgeEnv(harness: LeaderHarness, drivers: [BridgeDriver, BridgeDriver]): BridgeEnv;
}

/** The end of every leader env built in this process and not yet torn down. */
const live = new Set<() => Promise<void>>();
/** Counts teardowns as they start: a wait or a build begun before one belongs to a test that has ended. */
let teardowns = 0;

/**
 * What an orphaned test body gets: a promise that never settles. Bun goes on to the next test when one
 * fails or times out, but its body keeps running; this stops it before it touches a torn-down env.
 */
function abandoned<T>(): Promise<T> {
  return new Promise<T>(() => {});
}

/**
 * Tear down every leader env still live, a test's own and any an orphaned body built after its test ended,
 * and stop every wait in progress. Call it in afterEach even when the test's env is unset: a test that failed
 * while building its env leaves that build to finish after it, and this teardown then ends it too.
 */
export async function endLeaderEnvs(): Promise<void> {
  teardowns++;
  await Promise.all([...live].map((end) => end()));
}

/** Poll `check` until it yields a value. A teardown that starts meanwhile ends the wait: it never calls `check` again and never settles. */
async function waitFor<T>(what: string, timeoutMs: number, check: () => T | null | undefined | false | Promise<T | null | undefined | false>): Promise<T> {
  const begun = teardowns;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (teardowns !== begun) return abandoned();
    const value = await check();
    if (value !== null && value !== undefined && value !== false) return value as T;
    if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}`);
    await Bun.sleep(40);
  }
}

export interface LeaderEnvOptions {
  extraConfig?: string;
  /** Run a fake Herdr on the home's socket (notifications and agent status go there). */
  herdr?: boolean;
  /** Run a fake herdr-core on `[hc] socket` (`env.hc`), for a leader in an hc terminal. */
  hc?: boolean;
  /** The leader's busy lease. A test whose busy state must end only by a hook, never by expiry, sets it long. */
  busyLeaseMs?: number;
}

/** A daemon, the leader files `flowryn lead` writes, and a worker run to raise items with. */
export async function makeLeaderEnv(options: LeaderEnvOptions = {}): Promise<LeaderEnv> {
  const begun = teardowns;
  const extra = options.extraConfig ?? "";
  const h = makeHome({
    extraConfig: (home) =>
      `${leaderTestConfig(options.busyLeaseMs)}\n${extra}${options.herdr ? `\n[herdr]\nsocket = ${JSON.stringify(join(home, "herdr.sock"))}` : ""}${options.hc ? `\n[hc]\nsocket = ${JSON.stringify(join(home, "hc.sock"))}` : ""}`,
  });
  const herdr = options.herdr ? await FakeHerdr.start(join(h.home, "herdr.sock"), { env: h.env, logDir: h.home }) : null;
  const hc = options.hc ? await FakeHerdr.start(join(h.home, "hc.sock"), { env: h.env, logDir: h.home, dialect: "hc" }) : null;
  // A worker run that has delivered: the reconciler leaves it alone, and it can still fail or ask.
  const worker = seedRun(h, "web-billing-q4", "r01LEADER");
  {
    const db = h.db();
    db.query("UPDATE runs SET state = 'ready', liveness = 'idle' WHERE id = ?1").run(worker.runId);
    db.close();
  }
  const daemon = await startDaemon(h);
  const config = loadConfig(h.home).config;
  const files = await writeLeaderFiles({ home: h.home, socket: join(h.home, "run", "flowrynd.sock"), command: ["bun", join(REPO_ROOT, "src/main.ts")], style: STYLE_BLOCK, toolkit: configStaticLayers(config), subagentModel: leaderSubagentModel(config), wakeSeconds: leaderTiming(config).wake_seconds });
  const fakes: { kill(): void }[] = [];
  const cwd = join(h.home, "leader-cwd");
  mkdirSync(cwd, { recursive: true });

  const call = async (verb: string, args: Record<string, unknown>, token: string | null): Promise<Reply> =>
    (await request(join(h.home, "run", "flowrynd.sock"), { proto: PROTO, ulid: ulid(), verb, token, channel: token ? null : "tty", args }, { connectMs: 1_000, replyMs: 30_000 })) as Reply;

  const withDb = <T>(fn: (db: Db) => T): T => {
    const db = h.db();
    try {
      return fn(db);
    } finally {
      db.close();
    }
  };

  const openSession = async (harness: LeaderHarness, pane?: string, paneSocket?: string): Promise<OpenedSession> => {
    const reply = await call("lead.open", { harness, pane: pane ?? `w9:p${Math.floor(Math.random() * 90) + 10}`, ...(paneSocket ? { "pane-socket": paneSocket } : {}), cwd }, null);
    if (!reply.ok) throw new Error(`lead.open: ${JSON.stringify(reply.error)}`);
    const { session, token } = reply.data as { session: string; token: string };
    return { session, token, env: leaderEnv({ ...h.env }, { token, session, files, inactiveMs: 400 }) };
  };

  const closeWith = (token: string) => async () => {
    await call("lead.close", { reason: "test quit" }, token);
  };

  const workerCall = async (args: string[], body: string): Promise<Record<string, unknown>> => {
    const result = await cliJson(h, args, { env: { FLOWRYN_TOKEN: worker.token, FLOWRYN_RUN: worker.runId }, stdin: body });
    // A daemon too slow to answer within a worker call's 2 s (a loaded machine, src/api/worker-timeouts.ts WORKER_TIMEOUTS) makes
    // the CLI spool the call. The request it sent still applies once the daemon reads it, and stores its reply.
    if (result.code === EXIT.spooled) return lateReply(args, String(result.reply.spooled));
    if (result.code !== 0) throw new Error(`${args.join(" ")} failed: ${JSON.stringify(result.reply)}`);
    return (result.reply.data ?? {}) as Record<string, unknown>;
  };

  const lateReply = async (args: string[], spooled: string): Promise<Record<string, unknown>> => {
    // Only an applied call stores a reply (src/api/gateway.ts): a refused one times out here.
    const stored = await waitFor(`the late ${args[0]} applied`, 15_000, () => withDb((db) => db.query("SELECT reply FROM idempotency WHERE ulid = ?1").get(spooled) as { reply: string } | null));
    return ((JSON.parse(stored.reply) as Reply).data ?? {}) as Record<string, unknown>;
  };

  const env: LeaderEnv = {
    h,
    daemon,
    herdr,
    hc,
    files,
    worker,
    call,
    openSession,
    withDb,
    async restartDaemon() {
      await env.daemon.kill9();
      env.daemon = await startDaemon(h);
    },
    adopt(fake) {
      fakes.push(fake);
      return fake;
    },
    async claude(pane) {
      const opened = await openSession("claude", pane);
      return env.adopt(new FakeClaudeLeader({ settingsPath: files.claudeSettings, env: opened.env, dir: h.home, cwd, onQuit: closeWith(opened.token) }));
    },
    async pi() {
      const opened = await openSession("pi");
      return env.adopt(
        new FakePiLeader({
          extensionPath: files.piExtension,
          env: opened.env,
          cwd,
          inactive: () => withDb((db) => (db.query("SELECT user_inactive_since FROM leader_sessions WHERE session_id = ?1").get(opened.session) as { user_inactive_since: number | null }).user_inactive_since !== null),
          onQuit: closeWith(opened.token),
        }),
      );
    },
    async openP0(text) {
      const data = await workerCall(["fail", "--body-file", "-"], text);
      return String(data.item);
    },
    async openP1(text) {
      await workerCall(["ask", "--options", "yes,no", "--consequence", "yes: the task goes on", "--consequence", "no: the task stops", "--blocks", "the next step of the task", "--body-file", "-"], text);
      return withDb((db) => (db.query("SELECT id FROM items WHERE kind = 'worker_question' ORDER BY rowid DESC LIMIT 1").get() as { id: string }).id);
    },
    openPlainP1(text) {
      return withDb((db) =>
        tx(db, () => {
          const event = appendEvent(db, { source: "cli", kind: "test.item", payload: {} });
          return openItem(db, { kind: "pr_ready", eventSeq: event.seq, line: `PR ready: ${text}`, taskId: worker.taskId, runId: worker.runId });
        }),
      );
    },
    bridgeEnv(harness, drivers) {
      return {
        harness,
        driver: (i) => drivers[i],
        openP0: env.openP0,
        openP1: env.openP1,
        lease: () => withDb((db) => (db.query("SELECT session_id AS session, epoch FROM leader_lease WHERE scope = 'default'").get() as { session: string | null; epoch: number } | null) ?? { session: null, epoch: 0 }),
        presentations: (item) =>
          withDb((db) => db.query("SELECT session_id, turn_no, path, state FROM presentations WHERE item_id = ?1 ORDER BY carried_at").all(item) as PresentationView[]),
        leaderSession: (session) =>
          withDb((db) => {
            const row = db.query("SELECT busy, busy_until, user_inactive_since, ended_at FROM leader_sessions WHERE session_id = ?1").get(session) as {
              busy: number;
              busy_until: number | null;
              user_inactive_since: number | null;
              ended_at: number | null;
            } | null;
            if (!row) return { busy: false, inactive: false, ended: true };
            return { busy: row.busy === 1 && row.busy_until !== null && row.busy_until > Date.now(), inactive: row.user_inactive_since !== null, ended: row.ended_at !== null };
          }),
        notifiedItems: () => withDb((db) => (db.query("SELECT item_ids FROM notifications").all() as { item_ids: string }[]).flatMap((r) => JSON.parse(r.item_ids) as string[])),
        deliveredVia: (item) =>
          withDb((db) => {
            const rows = db.query("SELECT payload FROM events WHERE kind = 'leader.p0_delivered' ORDER BY seq DESC").all() as { payload: string }[];
            const hit = rows.map((r) => JSON.parse(r.payload) as { item: string; path: string }).find((p) => p.item === item);
            return hit?.path ?? null;
          }),
        async claimFor(session) {
          const reply = await call("leader claim", { session }, null);
          if (!reply.ok) throw new Error(`leader claim: ${JSON.stringify(reply.error)}`);
        },
        waitFor,
        sleep: (ms) => Bun.sleep(ms),
        timeouts: { turn: 15_000, inactive: 10_000, busyExpiry: 10_000, quiet: 1_500 },
        log: () => {},
      };
    },
  };
  let ending: Promise<void> | null = null;
  const end = (): Promise<void> =>
    (ending ??= (async () => {
      live.delete(end);
      for (const fake of fakes) fake.kill();
      await env.daemon.kill9().catch(() => {});
      try {
        await reapOwned(h);
      } finally {
        await herdr?.stop().catch(() => {});
        await hc?.stop().catch(() => {});
        if (process.env.FLOWRYN_TEST_KEEP === "1") process.stderr.write(`kept test home: ${h.home}\n`);
        else h.cleanup();
      }
    })());
  live.add(end);
  if (teardowns !== begun) {
    await end();
    return abandoned();
  }
  return env;
}

export { waitFor, waitUntil };
