import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseConfig } from "../../src/config/config.ts";
import { migrate, openDb, tx, type Db } from "../../src/db/db.ts";
import { appendEvent } from "../../src/db/events.ts";
import { LavishPoller } from "../../src/lavish/poller.ts";
import { processCwd } from "../../src/lease/repin.ts";
import { reapedLine, StageReaper, SWEEP_EVERY_MS, type ReapedPayload } from "../../src/lifecycle/stage-reap.ts";
import { helperRootOf, orphanRunIds, reapRun, reapUnder, type HelperRoot } from "../../src/policy/reap.ts";
import { runBrowserSession, scrubbedEnv } from "../../src/runtime/child-env.ts";
import { runBounded, TIMED_OUT, type BoundedResult } from "../../src/runtime/bounded.ts";
import { envValue, envWithheld, hasControllingTerminal, parseProcArgs2, readProcArgs, readProcCwd } from "../../src/runtime/proc-env.ts";
import { ulid } from "../../src/util/ulid.ts";
import { aliveOrUnknown, isAlive, parseLstart, pidExists, pidsTooLarge, psAnswer, psRunnerAt, PsUnavailable, readIdentities, readIdentity, readProcessTable, terminate, type PsRunner } from "../../src/runtime/proc.ts";

/**
 * ps answers liveness for every reader (the reconciler, terminate, the lease,
 * reaping, recovery). It runs bounded, and a ps that fails, hangs or prints
 * what does not parse makes the answer unknown: never "the process is gone",
 * and never a signal to a pid it could not vouch for.
 */

const dirs: string[] = [];
const dbs: Db[] = [];
const strays: number[] = [];
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
  for (const pid of strays.splice(0)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // already gone
    }
  }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "fw-ps-")));
  dirs.push(dir);
  return dir;
}

/** A stand-in ps: a shell script with this body. */
function fakePs(body: string): string {
  const path = join(tempDir(), "ps");
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

const unavailable = (): PsRunner => async () => {
  throw new PsUnavailable("/bin/ps exited 124: ps did not finish within 5000 ms");
};

const RECORDED = { pid: 4242, start: parseLstart("Wed Sep 23 22:48:39 2026")!, exe: "/bin/claude" };
const RECORDED_ROW = "  4242 Wed Sep 23 22:48:39 2026     /bin/claude\n";

function result(code: number, stdout = "", stderr = ""): BoundedResult {
  return { code, stdout, stderr, timedOut: code === TIMED_OUT, aborted: false, incomplete: null, lingering: false, spawnError: null, leftover: false };
}

async function finishedPid(): Promise<number> {
  const proc = Bun.spawn(["/usr/bin/true"]);
  await proc.exited;
  return proc.pid;
}

describe("what a ps exit means", () => {
  test("exit 1 having printed nothing is 'none of these pids' (macOS and procps)", () => {
    expect(psAnswer("/bin/ps", result(1))).toBe("");
    expect(psAnswer("/bin/ps", result(0, RECORDED_ROW))).toBe(RECORDED_ROW);
  });

  test.each([
    ["an error on stderr", result(1, "", "ps: Invalid process id: abc")],
    ["a timeout", result(TIMED_OUT, "", "ps did not finish within 5000 ms")],
    ["a spawn failure", result(127, "", "ENOENT")],
    ["a signal", result(137)],
  ])("%s is unavailable, not gone", (_what, read) => {
    expect(() => psAnswer("/bin/ps", read)).toThrow(PsUnavailable);
  });

  test("the real ps reads a finished pid as gone and this process as alive", async () => {
    expect(await readIdentity(await finishedPid())).toBeNull();
    const me = await readIdentity(process.pid);
    expect(me?.pid).toBe(process.pid);
  });
});

describe("a pid above the system's limit is gone, not unknown", () => {
  const TOO_LARGE = 99_999_998;

  test("only ps's exact 'process id too large' lines name refused pids", () => {
    expect(pidsTooLarge(result(1, "", `ps: process id too large: ${TOO_LARGE}\n`))).toEqual([TOO_LARGE]);
    expect(pidsTooLarge(result(1, "", `/bin/ps: process id too large: ${TOO_LARGE}`))).toEqual([TOO_LARGE]);
    expect(pidsTooLarge(result(1, "", `ps: process id too large: ${TOO_LARGE}\nps: process id too large: ${TOO_LARGE - 1}\n`))).toEqual([TOO_LARGE, TOO_LARGE - 1]);
    expect(pidsTooLarge(result(1, "", ""))).toBeNull();
    expect(pidsTooLarge(result(1, "", "ps: sysctl failed"))).toBeNull();
    expect(pidsTooLarge(result(1, "", `ps: process id too large: ${TOO_LARGE}\nps: sysctl failed`))).toBeNull();
    expect(pidsTooLarge(result(TIMED_OUT, "", `ps: process id too large: ${TOO_LARGE}`))).toBeNull();
    expect(pidsTooLarge(result(1, RECORDED_ROW, `ps: process id too large: ${TOO_LARGE}`))).toBeNull();
  });

  test("the real ps reads a too-large pid as gone on this platform", async () => {
    expect(await readIdentity(TOO_LARGE)).toBeNull();
    expect(await aliveOrUnknown({ ...RECORDED, pid: TOO_LARGE })).toBe(false);
  });

  test("a too-large pid among others is dropped and the rest are still read", async () => {
    // Mimics macOS: one too-large pid aborts the whole read.
    const ps = psRunnerAt(fakePs(`case "$4" in *${TOO_LARGE}*) echo "ps: process id too large: ${TOO_LARGE}" >&2; exit 1;; esac; printf '%s' '${RECORDED_ROW}'`));
    const found = await readIdentities([TOO_LARGE, RECORDED.pid], ps);
    expect([...found.keys()]).toEqual([RECORDED.pid]);
  });

  test("a refusal naming a pid not asked about is unavailable", async () => {
    const ps = psRunnerAt(fakePs("echo 'ps: process id too large: 123' >&2; exit 1"));
    await expect(readIdentity(RECORDED.pid, ps)).rejects.toBeInstanceOf(PsUnavailable);
  });

  // The fix assumes macOS ps refuses the whole read when one pid is above kern.pid_max.
  test.skipIf(process.platform !== "darwin")("macOS ps refuses every pid when one is too large", async () => {
    const read = await runBounded(["/bin/ps", "-o", "pid=", "-p", `${TOO_LARGE},${process.pid}`], { label: "ps", timeoutMs: 5_000 });
    expect(pidsTooLarge(read)).toEqual([TOO_LARGE]);
  });

  test("several too-large pids are all dropped and the rest are still read", async () => {
    const found = await readIdentities([TOO_LARGE, TOO_LARGE - 1, process.pid]);
    expect([...found.keys()]).toEqual([process.pid]);
  });
});

describe("a ps that cannot answer is unknown, never gone", () => {
  test("a ps that exits with an error throws PsUnavailable; aliveOrUnknown reads it as null", async () => {
    const ps = psRunnerAt(fakePs("echo 'ps: sysctl failed' >&2; exit 1"));
    await expect(readIdentity(process.pid, ps)).rejects.toBeInstanceOf(PsUnavailable);
    await expect(isAlive(RECORDED, ps)).rejects.toBeInstanceOf(PsUnavailable);
    expect(await aliveOrUnknown(RECORDED, ps)).toBeNull();
  });

  test("a hung ps is cut off at its deadline and reads as unknown", async () => {
    const started = Date.now();
    const ps = psRunnerAt(fakePs("exec sleep 30"), 300);
    await expect(readIdentity(process.pid, ps)).rejects.toThrow(/exited 124/);
    expect(Date.now() - started).toBeLessThan(4_000);
  }, 10_000);

  test("a row that does not parse is unknown for every pid asked about", async () => {
    await expect(readIdentity(4242, async () => "  4242 garbled\n")).rejects.toBeInstanceOf(PsUnavailable);
  });

  test("a ps that cannot read the whole table throws PsUnavailable", async () => {
    await expect(readProcessTable(fakePs("echo boom >&2; exit 1"))).rejects.toBeInstanceOf(PsUnavailable);
    await expect(readProcessTable(fakePs("exec sleep 30"), 300)).rejects.toThrow(/exited 124/);
  }, 10_000);
});

describe("terminate signals only what ps vouches for", () => {
  test("ps failing before any signal: unknown, nothing sent", async () => {
    const sent: string[] = [];
    const ended = await terminate(RECORDED, { ps: unavailable(), kill: (pid, s) => sent.push(`${pid}:${s}`), graceMs: 10, pollMs: 2 });
    expect(ended).toEqual({ ok: false, evidence: "unknown", signal: "none" });
    expect(sent).toEqual([]);
  });

  test("ps failing after SIGTERM: no SIGKILL to a pid it cannot vouch for", async () => {
    const sent: string[] = [];
    let calls = 0;
    const ps: PsRunner = async () => {
      if (calls++ === 0) return RECORDED_ROW;
      throw new PsUnavailable("/bin/ps exited 124");
    };
    const ended = await terminate(RECORDED, { ps, kill: (pid, s) => sent.push(`${pid}:${s}`), graceMs: 20, pollMs: 2 });
    expect(ended).toEqual({ ok: false, evidence: "unknown", signal: "SIGTERM" });
    expect(sent).toEqual(["4242:SIGTERM"]);
  });

  test("ps failing after SIGKILL: unknown, not 'still alive'", async () => {
    const sent: string[] = [];
    const ps: PsRunner = async () => {
      if (sent.includes("4242:SIGKILL")) throw new PsUnavailable("/bin/ps exited 124");
      return RECORDED_ROW;
    };
    const ended = await terminate(RECORDED, { ps, kill: (pid, s) => sent.push(`${pid}:${s}`), graceMs: 10, pollMs: 1 });
    expect(ended).toEqual({ ok: false, evidence: "unknown", signal: "SIGKILL" });
  });

  test("a read that fails while waiting is waited through: gone afterwards is verified gone", async () => {
    const sent: string[] = [];
    let calls = 0;
    const ps: PsRunner = async () => {
      calls++;
      if (calls === 1) return RECORDED_ROW;
      if (calls === 2) throw new PsUnavailable("/bin/ps exited 124");
      return "";
    };
    const ended = await terminate(RECORDED, { ps, kill: (pid, s) => sent.push(`${pid}:${s}`), graceMs: 1_000, pollMs: 2 });
    expect(ended).toEqual({ ok: true, evidence: "process", signal: "SIGTERM" });
    expect(sent).toEqual(["4242:SIGTERM"]);
  });
});

describe("liveness readers built on ps", () => {
  test("reaping: ps failing leaves the leaked process unverified and unsignalled", async () => {
    const root = tempDir();
    const lsof = fakePs(`printf 'p4242\\nfcwd\\nn${root}/sub\\n'`);
    const sent: string[] = [];
    const reaped = await reapUnder([root], { lsof, ps: unavailable(), graceMs: 10, passes: 2, kill: (pid, s) => sent.push(`${pid}:${s}`), log: () => {} });
    expect(reaped).toMatchObject({ ok: false, reason: "identity_unverified" });
    expect(sent).toEqual([]);
  });

  test("the leader's cwd: ps failing reads as cannot be read (null)", async () => {
    expect(await processCwd(RECORDED, null, unavailable())).toBeNull();
  });

  test("the Lavish sweep: a leftover poll ps cannot check is not killed, and its record is kept beside the gate's for the next start", async () => {
    const dir = tempDir();
    const db = openDb(join(dir, "flowryn.db"));
    dbs.push(db);
    migrate(db);
    const pidDir = join(dir, "lavish-polls");
    mkdirSync(pidDir);
    const page = join(dir, "design.html");
    const orphan = Bun.spawn(["/bin/sh", "-c", "sleep 30; exit 0", "lavish-axi", "poll", page], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    strays.push(orphan.pid);
    writeFileSync(join(pidDir, "g1.json"), JSON.stringify({ pid: orphan.pid, page }));
    const logs: string[] = [];
    const poller = new LavishPoller({ db, lavish: () => null, log: (m) => logs.push(m), now: Date.now, pidDir, ps: fakePs("echo 'ps: sysctl failed' >&2; exit 1") });
    poller.pass();
    await poller.swept();
    poller.stop();
    expect(orphan.exitCode).toBeNull();
    expect(existsSync(join(pidDir, "g1.json"))).toBe(false);
    const kept = readdirSync(pidDir);
    expect(kept).toHaveLength(1);
    expect(kept[0]).toMatch(/^g1\.\d+\.unchecked\.json$/);
    expect(logs.some((l) => l.includes("kept for the next start"))).toBe(true);
  }, 10_000);

  test("the Lavish sweep: the next start checks a kept record and removes it once its poll is gone", async () => {
    const dir = tempDir();
    const db = openDb(join(dir, "flowryn.db"));
    dbs.push(db);
    migrate(db);
    const pidDir = join(dir, "lavish-polls");
    mkdirSync(pidDir);
    writeFileSync(join(pidDir, "g1.123.unchecked.json"), JSON.stringify({ pid: await finishedPid(), page: join(dir, "design.html") }));
    const poller = new LavishPoller({ db, lavish: () => null, log: () => {}, now: Date.now, pidDir });
    poller.pass();
    await poller.swept();
    poller.stop();
    expect(readdirSync(pidDir)).toEqual([]);
  }, 10_000);
});

/**
 * A run's leftover processes (docs/notes/2026-12-21-a-process-a-jk.md): proof
 * of ownership is the exact `FLOWRYN_RUN=<run id>` entry in a process's kernel
 * environment block; everything else is spared.
 */
describe("a run's leftover processes", () => {
  const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const pad = (n: number) => String(n).padStart(2, "0");
  /** ps lstart in the C locale for a Unix ms time (local time), 24 characters wide. */
  const lstart = (ms: number) => {
    const d = new Date(ms);
    return `Mon ${MONTH_NAMES[d.getMonth()]} ${String(d.getDate()).padStart(2, " ")} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())} ${d.getFullYear()}`;
  };
  const T0 = new Date(2026, 11, 21, 7, 28, 0).getTime();
  const RUN = "r01TESTREAPRUN";
  const MARK = `FLOWRYN_RUN=${RUN}`;

  interface FakeProc {
    pid: number;
    ppid: number;
    pgid: number;
    exe: string;
    argv?: string[];
    /** null: unreadable (another user's); []: withheld by the kernel (a platform binary). */
    env?: string[] | null;
    start?: number;
    cwd?: string;
    terminal?: boolean;
  }
  const HOME_ENV = ["HOME=/h"];

  /** A stand-in process table: kills remove what they reach, so a reap ends with the processes gone. */
  function world(procs: FakeProc[]) {
    const alive = new Map(procs.map((p) => [p.pid, p]));
    const sent: string[] = [];
    return {
      sent,
      alive,
      scope: {
        self: 999_999,
        table: async () => [...alive.values()].map((p) => ({ pid: p.pid, ppid: p.ppid, pgid: p.pgid, command: [p.exe, ...(p.argv ?? [])].join(" ") })),
        procArgs: (pid: number) => {
          const p = alive.get(pid);
          return p && p.env !== null ? { exe: p.exe, argv: [p.exe, ...(p.argv ?? [])], env: p.env ?? [] } : null;
        },
        cwd: (pid: number) => alive.get(pid)?.cwd ?? null,
        terminal: (pid: number) => alive.get(pid)?.terminal ?? false,
      },
      opts: {
        lsof: null,
        ps: (async (pids: number[]) =>
          pids
            .filter((pid) => alive.has(pid))
            .map((pid) => `${pid} ${lstart(alive.get(pid)!.start ?? T0)} ${alive.get(pid)!.exe}`)
            .join("\n")) as PsRunner,
        graceMs: 1,
        passes: 2,
        kill: (pid: number, signal: NodeJS.Signals) => {
          sent.push(`${pid}:${signal}`);
          for (const p of alive.values()) if (pid < 0 ? p.pgid === -pid : p.pid === pid) alive.delete(p.pid);
        },
        log: () => {},
      },
    };
  }

  const stageEnd = (harnessPid: number | null) => ({ harnessPid, endedAt: T0 + 60_000 });

  /** A database with one running run (fresh id, so no real process can carry its marker) in `worktree`. */
  function reapDb(dir: string, worktree: string): { db: Db; runId: string } {
    const db = openDb(join(dir, "flowryn.db"));
    dbs.push(db);
    migrate(db);
    const runId = `r${ulid()}`;
    db.query("INSERT INTO projects (id, repo_url, path, default_branch, delivery_mode) VALUES ('web', 'u', '/w', 'main', 'no-mistakes')").run();
    db.query("INSERT INTO task_policy (task_id, project_id, kind, delivery_mode, yolo, workflow, created_at) VALUES ('web-reap-a1', 'web', 'ship', 'no-mistakes', 0, 'fix', 1)").run();
    db.query(
      `INSERT INTO runs (id, task_id, harness, harness_version, state, liveness, workflow, stage, worktree_path, branch, base_sha, token_hash, started_at, updated_at)
       VALUES (?1, 'web-reap-a1', 'claude', '1', 'running', 'busy', 'fix', 'build', ?2, 'b', 'abc', 'h', 1, 1)`,
    ).run(runId, worktree);
    return { db, runId };
  }

  test("a stage end whose harness ps cannot verify signals nothing and records why", async () => {
    const dir = tempDir();
    const { db, runId } = reapDb(dir, dir);
    db.query("UPDATE runs SET proc_pid = 4242, proc_start = ?2, proc_exe = 'claude' WHERE id = ?1").run(runId, T0);
    const w = world([{ pid: 11, ppid: 1, pgid: 11, exe: "/opt/bin/node", env: [`FLOWRYN_RUN=${runId}`] }]);
    const config = parseConfig("", dir);
    const reaper = new StageReaper({ db, config: () => config, lsof: () => null, ps: unavailable(), kill: w.opts.kill, now: Date.now, log: () => {}, scope: { ...w.scope, helpers: [] } });
    tx(db, () => appendEvent(db, { source: "cli", kind: "stage.done", runId, taskId: "web-reap-a1", payload: { stage: "build" } }));
    reaper.kick();
    await reaper.settled();
    expect(w.sent).toEqual([]);
    const failed = db.query("SELECT payload FROM events WHERE run_id = ?1 AND kind = 'run.reap_failed'").get(runId) as { payload: string };
    expect(JSON.parse(failed.payload)).toMatchObject({ at: "stage_end", stage: "build", reason: "ps_unavailable" });
    expect(db.query("SELECT 1 FROM events WHERE kind = 'run.reaped'").get()).toBeNull();
  });

  test.each(["run.cancelled", "run.failed"])("a run's end (%s) reaps what the run left, recorded as the end of the run", async (kind) => {
    const dir = tempDir();
    const { db, runId } = reapDb(dir, dir);
    const w = world([
      { pid: 11, ppid: 1, pgid: 11, exe: "/opt/bin/node", env: [`FLOWRYN_RUN=${runId}`] },
      { pid: 12, ppid: 1, pgid: 12, exe: "/opt/bin/node", env: HOME_ENV },
    ]);
    const config = parseConfig("", dir);
    const reaper = new StageReaper({ db, config: () => config, lsof: () => null, ps: w.opts.ps, kill: w.opts.kill, now: Date.now, log: () => {}, scope: { ...w.scope, helpers: [] } });
    tx(db, () => appendEvent(db, { source: "cli", kind, runId, taskId: "web-reap-a1", payload: { reason: "test", from: "running" }, ts: T0 + 60_000 }));
    reaper.kick();
    await reaper.settled();
    expect([...w.alive.keys()]).toEqual([12]);
    const event = db.query("SELECT payload FROM events WHERE run_id = ?1 AND kind = 'run.reaped'").get(runId) as { payload: string };
    const payload = JSON.parse(event.payload) as ReapedPayload;
    expect(payload).toMatchObject({ at: "run_end", stage: "build", survivors: [] });
    expect(payload.processes.map((p) => p.pid)).toEqual([11]);
    expect(reapedLine(payload)).toStartWith("end of run: stopped 1 (node)");
  });

  describe("the sweep for ended runs' leftovers (a-run-s-sx)", () => {
    const BRIDGE_ROOT = "/fake/node_modules/chrome-devtools-axi";
    const bridgeHelpers: HelperRoot[] = [{ name: "chrome_devtools_axi", root: BRIDGE_ROOT, exact: false }];
    const bridgeArgv = [`${BRIDGE_ROOT}/dist/bin/chrome-devtools-axi-bridge.js`];
    const session = (id: string) => `CHROME_DEVTOOLS_AXI_SESSION=flowryn-${id}`;

    /** reapDb's run, ended, plus a second, live run on its own task. */
    function sweepDb(dir: string): { db: Db; ended: string; live: string } {
      const { db, runId: ended } = reapDb(dir, dir);
      db.query("UPDATE runs SET state = 'cancelled' WHERE id = ?1").run(ended);
      const live = `r${ulid()}`;
      db.query("INSERT INTO task_policy (task_id, project_id, kind, delivery_mode, yolo, workflow, created_at) VALUES ('web-reap-b2', 'web', 'ship', 'no-mistakes', 0, 'fix', 1)").run();
      db.query(
        `INSERT INTO runs (id, task_id, harness, harness_version, state, liveness, workflow, stage, worktree_path, branch, base_sha, token_hash, started_at, updated_at)
         VALUES (?1, 'web-reap-b2', 'claude', '1', 'running', 'busy', 'fix', 'qa', ?2, 'b2', 'abc', 'h', 1, 1)`,
      ).run(live, dir);
      return { db, ended, live };
    }

    test("an orphaned bridge chain of an ended run is reaped and recorded; a live run's, the leader's, an unproven one and a shared one are spared", async () => {
      const dir = tempDir();
      const { db, ended, live } = sweepDb(dir);
      const endedMark = `FLOWRYN_RUN=${ended}`;
      const liveMark = `FLOWRYN_RUN=${live}`;
      const w = world([
        // The ended run's chain: bridge (ppid 1), npm exec, chrome-devtools-mcp, headless Chrome and the MCP's helper.
        // The bridge passes on neither the marker nor the session: its children's environments are withheld or unmarked.
        { pid: 80, ppid: 1, pgid: 80, exe: "/usr/bin/node", argv: bridgeArgv, env: [endedMark, session(ended)] },
        { pid: 81, ppid: 80, pgid: 80, exe: "/usr/bin/npm", argv: ["exec", "chrome-devtools-mcp@latest"], env: [] },
        { pid: 82, ppid: 81, pgid: 80, exe: "/usr/bin/node", argv: ["/x/chrome-devtools-mcp"], env: [] },
        { pid: 83, ppid: 82, pgid: 80, exe: "/Apps/Chrome.app/Contents/MacOS/Chrome", argv: ["--headless"], env: [] },
        { pid: 84, ppid: 82, pgid: 80, exe: "/usr/bin/node", argv: ["/x/chrome-devtools-mcp/watchdog"], env: HOME_ENV },
        // A live run's chain.
        { pid: 90, ppid: 1, pgid: 90, exe: "/usr/bin/node", argv: bridgeArgv, env: [liveMark, session(live)] },
        { pid: 91, ppid: 90, pgid: 90, exe: "/usr/bin/npm", env: HOME_ENV },
        // The leader's bridge: no run's marker.
        { pid: 95, ppid: 1, pgid: 95, exe: "/usr/bin/node", argv: bridgeArgv, env: ["CHROME_DEVTOOLS_AXI_SESSION=default"] },
        // No proof: a platform binary whose environment the kernel withholds.
        { pid: 96, ppid: 1, pgid: 96, exe: "/usr/bin/yes", env: [], cwd: dir },
        // Started by the ended run under a shared session: another session may be attached.
        { pid: 97, ppid: 1, pgid: 97, exe: "/usr/bin/node", argv: bridgeArgv, env: [endedMark, "CHROME_DEVTOOLS_AXI_SESSION=default"] },
        // The ended run's marker under a process not the run's (a harness still under Herdr): not detached.
        { pid: 100, ppid: 1, pgid: 100, exe: "/opt/bin/herdr", env: HOME_ENV },
        { pid: 101, ppid: 100, pgid: 101, exe: "/opt/bin/claude", env: [endedMark] },
      ]);
      const config = parseConfig("", dir);
      const reaper = new StageReaper({ db, config: () => config, lsof: () => null, ps: w.opts.ps, kill: w.opts.kill, now: Date.now, log: () => {}, scope: { ...w.scope, helpers: bridgeHelpers } });
      reaper.kick();
      await reaper.settled();
      expect([...w.alive.keys()].toSorted((a, b) => a - b)).toEqual([90, 91, 95, 96, 97, 100, 101]);
      expect(w.sent).toEqual(["-80:SIGTERM"]);
      const event = db.query("SELECT payload FROM events WHERE run_id = ?1 AND kind = 'run.reaped'").get(ended) as { payload: string };
      const payload = JSON.parse(event.payload) as ReapedPayload;
      expect(payload).toMatchObject({ at: "run_end", stage: "build", survivors: [] });
      expect(payload.processes.map((p) => [p.pid, p.command])).toEqual([
        [80, "node"],
        [81, "npm"],
        [82, "node"],
        [83, "Chrome"],
        [84, "node"],
      ]);
      expect(payload.spared).toEqual([{ pid: 97, command: "node", why: "shared helper (chrome_devtools_axi)" }]);
      expect(db.query("SELECT 1 FROM events WHERE run_id = ?1 AND kind LIKE 'run.reap%'").get(live)).toBeNull();
    });

    test.each([
      { name: "is force-killed", reused: false, signals: ["-80:SIGTERM", "-83:SIGTERM", "-83:SIGKILL"], left: [87] },
      { name: "is left alone once its pid is another process's", reused: true, signals: ["-80:SIGTERM", "-83:SIGTERM"], left: [83, 87] },
    ])("a browser that outlives its bridge $name", async ({ reused, signals, left }) => {
      const chrome = { pid: 83, ppid: 80, pgid: 83, exe: "/Apps/Chrome.app/Contents/MacOS/Chrome", env: HOME_ENV };
      const w = world([
        { pid: 80, ppid: 1, pgid: 80, exe: "/usr/bin/node", argv: bridgeArgv, env: [MARK, session(RUN)] },
        chrome,
        { pid: 87, ppid: 1, pgid: 87, exe: "/Apps/Chrome.app/Contents/MacOS/Chrome", env: HOME_ENV },
      ]);
      const kill = (pid: number, signal: NodeJS.Signals) => {
        w.opts.kill(pid, signal);
        if (pid === -83 && signal === "SIGTERM") w.alive.set(83, { ...chrome, ppid: 1, start: reused ? T0 + 5_000 : T0 });
      };
      const reap = await reapRun({ runId: RUN, helpers: bridgeHelpers, detachedOnly: true, ...w.scope }, { ...w.opts, kill });
      expect(reap).toMatchObject({ ok: true, reaped: [80, 83] });
      expect(w.sent).toEqual([...signals]);
      expect([...w.alive.keys()].toSorted((a, b) => a - b)).toEqual([...left]);
    });

    test("it runs at most once per SWEEP_EVERY_MS", async () => {
      const dir = tempDir();
      const { db } = sweepDb(dir);
      let reads = 0;
      let clock = T0;
      const w = world([]);
      const table = async () => {
        reads++;
        return w.scope.table();
      };
      const reaper = new StageReaper({ db, config: () => parseConfig("", dir), lsof: () => null, ps: w.opts.ps, kill: w.opts.kill, now: () => clock, log: () => {}, scope: { ...w.scope, table, helpers: [] } });
      reaper.kick();
      await reaper.settled();
      clock += SWEEP_EVERY_MS - 1;
      reaper.kick();
      await reaper.settled();
      expect(reads).toBe(1);
      clock += 1;
      reaper.kick();
      await reaper.settled();
      expect(reads).toBe(2);
    });

    test("a process table it cannot read signals nothing and says why", async () => {
      const dir = tempDir();
      const { db } = sweepDb(dir);
      const lines: string[] = [];
      const w = world([]);
      const table = async (): Promise<never> => {
        throw new PsUnavailable("ps timed out");
      };
      const reaper = new StageReaper({ db, config: () => parseConfig("", dir), lsof: () => null, ps: w.opts.ps, kill: w.opts.kill, now: Date.now, log: (line) => lines.push(line), scope: { ...w.scope, table, helpers: [] } });
      reaper.kick();
      await reaper.settled();
      expect(w.sent).toEqual([]);
      expect(lines.some((line) => line.startsWith("reap sweep: cannot read the process table"))).toBe(true);
    });

    test("only a detached process's run-id-shaped marker names a run to look up", () => {
      const rows = [
        { pid: 1, ppid: 0, pgid: 1, command: "launchd" },
        { pid: 10, ppid: 1, pgid: 10, command: "node" },
        { pid: 11, ppid: 10, pgid: 10, command: "node" },
        { pid: 12, ppid: 1, pgid: 12, command: "node" },
        { pid: 13, ppid: 1, pgid: 13, command: "node" },
      ];
      const env: Record<number, string[]> = { 10: ["FLOWRYN_RUN=r01AAA"], 11: ["FLOWRYN_RUN=r01BBB"], 12: ["FLOWRYN_RUN=x'; DROP TABLE runs"], 13: ["FLOWRYN_RUN=r01AAA"] };
      expect(orphanRunIds(rows, (pid) => (env[pid] ? { exe: "/usr/bin/node", argv: ["/usr/bin/node"], env: env[pid] } : null))).toEqual(["r01AAA"]);
    });
  });

  test("the launcher's browser session is a name chrome-devtools-axi accepts (1 to 64 of [A-Za-z0-9._-])", () => {
    expect(runBrowserSession(`r${ulid()}`)).toMatch(/^[A-Za-z0-9._-]{1,64}$/);
  });

  test("a command the daemon runs never carries a run's browser session", () => {
    expect(scrubbedEnv({ PATH: "/usr/bin", CHROME_DEVTOOLS_AXI_SESSION: "flowryn-r01X", FLOWRYN_RUN: "r01X" })).toEqual({ PATH: "/usr/bin" });
  });

  // The kernel readers this proves are macOS's (KERN_PROCARGS2 withholding a platform binary's environment).
  test.skipIf(process.platform !== "darwin")("the brief: at a stage's end the run's detached orphans are stopped and recorded; unrelated ones are untouched", async () => {
    const dir = tempDir();
    const worktree = join(dir, "wt");
    const elsewhere = join(dir, "elsewhere");
    mkdirSync(worktree);
    mkdirSync(elsewhere);
    const { db, runId } = reapDb(dir, worktree);
    // The incident's shape: the shell that started it exits, so the sleeper is orphaned in a group whose leader is gone.
    const orphan = async (sleeper: string, marker: string | null, cwd: string) => {
      const env: Record<string, string | undefined> = { ...process.env };
      delete env.FLOWRYN_RUN;
      if (marker) env.FLOWRYN_RUN = marker;
      const sh = Bun.spawn(["/bin/sh", "-c", `${sleeper} >/dev/null 2>&1 & echo $!`], { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "ignore", detached: true });
      const pid = Number((await new Response(sh.stdout).text()).trim());
      await sh.exited;
      strays.push(pid);
      return pid;
    };
    const bunSleeper = `'${process.execPath}' -e 'await Bun.sleep(600000)'`;
    // Its environment is readable and holds the marker: stopped wherever it runs.
    const marked = await orphan(bunSleeper, runId, elsewhere);
    // /bin/sleep's environment is withheld: an orphan with no terminal in the run's worktree is the run's.
    const platform = await orphan("sleep 600", runId, worktree);
    // A readable environment without the marker decides, even in the worktree; a withheld one elsewhere is not the run's.
    const unmarked = await orphan(bunSleeper, null, worktree);
    const outside = await orphan("sleep 600", runId, elsewhere);
    const config = parseConfig("[cleanup]\nreap_grace_ms = 200\n", dir);
    const reaper = new StageReaper({ db, config: () => config, lsof: () => null, now: Date.now, log: () => {}, scope: { helpers: [] } });
    // A stage end a moment after they started (ps start times are whole seconds).
    tx(db, () => appendEvent(db, { source: "cli", kind: "stage.done", runId, taskId: "web-reap-a1", payload: { stage: "build" }, ts: Date.now() + 2_000 }));
    reaper.kick();
    await reaper.settled();
    expect(pidExists(marked)).toBe(false);
    expect(pidExists(platform)).toBe(false);
    expect(pidExists(unmarked)).toBe(true);
    expect(pidExists(outside)).toBe(true);
    const event = db.query("SELECT payload FROM events WHERE run_id = ?1 AND kind = 'run.reaped'").get(runId) as { payload: string };
    const payload = JSON.parse(event.payload) as ReapedPayload;
    expect(payload).toMatchObject({ at: "stage_end", stage: "build", survivors: [] });
    expect(payload.processes.map((p) => [p.pid, p.command]).toSorted()).toEqual(
      [
        [marked, "bun"],
        [platform, "sleep"],
      ].toSorted(),
    );
    expect(reapedLine(payload)).toContain("end of stage build: stopped 2 (");
  }, 20_000);

  test("proof is the environment block: the marker in a process's arguments alone is not ownership", async () => {
    const w = world([
      { pid: 10, ppid: 1, pgid: 10, exe: "/opt/bin/rg", argv: [MARK], env: HOME_ENV, cwd: "/wt" },
      { pid: 11, ppid: 1, pgid: 11, exe: "/opt/bin/node", env: [MARK] },
      { pid: 12, ppid: 1, pgid: 12, exe: "/opt/bin/node", env: [`FLOWRYN_RUN=${RUN}X`] },
      { pid: 13, ppid: 1, pgid: 13, exe: "/opt/bin/node", env: null, cwd: "/wt" },
    ]);
    const reap = await reapRun({ runId: RUN, helpers: [], homes: ["/wt"], stageEnd: stageEnd(null), ...w.scope }, w.opts);
    expect(reap).toMatchObject({ ok: true, reaped: [11] });
    expect([...w.alive.keys()]).toEqual([10, 12, 13]);
  });

  test("a withheld environment: the nearest readable ancestor decides; an orphan needs the run's folder and no terminal", async () => {
    const w = world([
      // Orphans of a platform binary (the incident's /usr/bin/yes).
      { pid: 14, ppid: 1, pgid: 14, exe: "/usr/bin/yes", env: [], cwd: "/wt/sub" },
      { pid: 15, ppid: 1, pgid: 15, exe: "/usr/bin/yes", env: [], cwd: "/tmp/run" },
      { pid: 16, ppid: 1, pgid: 16, exe: "/bin/zsh", env: [], cwd: "/wt", terminal: true },
      { pid: 17, ppid: 1, pgid: 17, exe: "/usr/bin/yes", env: [], cwd: "/elsewhere" },
      // Under someone else's process (a leader's Claude) in the worktree, and under the run's own.
      { pid: 80, ppid: 1, pgid: 80, exe: "/opt/bin/claude", env: HOME_ENV },
      { pid: 81, ppid: 80, pgid: 81, exe: "/bin/zsh", env: [], cwd: "/wt" },
      { pid: 90, ppid: 1, pgid: 90, exe: "/opt/bin/node", env: [MARK], cwd: "/elsewhere" },
      { pid: 91, ppid: 90, pgid: 90, exe: "/bin/sleep", env: [], cwd: "/elsewhere" },
    ]);
    const reap = await reapRun({ runId: RUN, helpers: [], homes: ["/wt", "/tmp/run"], stageEnd: stageEnd(null), ...w.scope }, w.opts);
    expect(reap).toMatchObject({ ok: true, reaped: [14, 15, 90, 91] });
    expect([...w.alive.keys()]).toEqual([16, 17, 80, 81]);
    expect(w.sent).toEqual(["-14:SIGTERM", "-15:SIGTERM", "-90:SIGTERM"]);
  });

  // Resolving a cwd opens it. For a macOS app container (~/Library/Containers/*/Data) that open blocks in the
  // kernel and freezes the daemon, so a stranger's cwd is never opened. A link shows whether it was followed.
  test("an orphan's cwd is compared as the kernel gives it, never resolved on disk", async () => {
    const dir = tempDir();
    const worktree = join(dir, "wt");
    mkdirSync(worktree);
    const link = join(dir, "link");
    symlinkSync(worktree, link);
    const w = world([
      { pid: 14, ppid: 1, pgid: 14, exe: "/usr/bin/yes", env: [], cwd: worktree },
      { pid: 18, ppid: 1, pgid: 18, exe: "/usr/bin/yes", env: [], cwd: link },
    ]);
    const reap = await reapRun({ runId: RUN, helpers: [], homes: [worktree], stageEnd: stageEnd(null), ...w.scope }, w.opts);
    expect(reap).toMatchObject({ ok: true, reaped: [14] });
    expect([...w.alive.keys()]).toEqual([18]);
  });

  test("at a stage's end the live harness, its descendants and ancestors are spared; at cleanup they are not", async () => {
    const procs: FakeProc[] = [
      { pid: 20, ppid: 1, pgid: 20, exe: "/usr/bin/zsh", env: [MARK] },
      { pid: 21, ppid: 20, pgid: 21, exe: "/bin/claude", env: [MARK] },
      { pid: 22, ppid: 21, pgid: 22, exe: "/bin/bash", env: [MARK] },
      { pid: 23, ppid: 1, pgid: 23, exe: "/usr/bin/yes", env: [MARK] },
    ];
    const w = world(procs);
    const atStageEnd = await reapRun({ runId: RUN, helpers: [], stageEnd: stageEnd(21), ...w.scope }, w.opts);
    expect(atStageEnd).toMatchObject({ ok: true, reaped: [23] });
    expect(atStageEnd.spared).toEqual([]);
    const cleanup = world(procs.slice(0, 3));
    expect(await reapRun({ runId: RUN, helpers: [], ...cleanup.scope }, cleanup.opts)).toMatchObject({ ok: true, reaped: [20, 21, 22] });
  });

  test("at a stage's end a process started in or after the stage end's second is spared", async () => {
    const w = world([
      { pid: 30, ppid: 1, pgid: 30, exe: "/usr/bin/yes", env: [MARK], start: T0 + 59_000 },
      { pid: 31, ppid: 1, pgid: 31, exe: "/usr/bin/node", env: [MARK], start: T0 + 60_000 },
      { pid: 32, ppid: 1, pgid: 32, exe: "/usr/bin/node", env: [MARK], start: T0 + 61_000 },
    ]);
    const reap = await reapRun({ runId: RUN, helpers: [], stageEnd: stageEnd(null), ...w.scope }, w.opts);
    expect(reap).toMatchObject({ ok: true, reaped: [30] });
    expect(reap.spared.map((s) => [s.pid, s.why])).toEqual([
      [31, "started after the stage ended"],
      [32, "started after the stage ended"],
    ]);
  });

  test("a whole marked group is signalled at once; a group with an unmarked member only pid by pid", async () => {
    const w = world([
      { pid: 41, ppid: 1, pgid: 40, exe: "/usr/bin/yes", env: [MARK] },
      { pid: 42, ppid: 1, pgid: 40, exe: "/usr/bin/yes", env: [MARK] },
      { pid: 51, ppid: 1, pgid: 50, exe: "/usr/bin/yes", env: [MARK] },
      { pid: 52, ppid: 1, pgid: 50, exe: "/opt/bin/vim", env: HOME_ENV },
    ]);
    const reap = await reapRun({ runId: RUN, helpers: [], stageEnd: stageEnd(null), ...w.scope }, w.opts);
    expect(reap).toMatchObject({ ok: true, reaped: [41, 42, 51], signal: "SIGTERM" });
    expect(w.sent).toEqual(["-40:SIGTERM", "51:SIGTERM"]);
    expect(w.alive.has(52)).toBe(true);
  });

  test("shared helpers and what they start are spared; the run's own browser session is not; nor is a process serving someone else", async () => {
    const helpers: HelperRoot[] = [
      { name: "lavish_axi", root: "/fake/node_modules/lavish-axi", exact: false },
      { name: "chrome_devtools_axi", root: "/fake/node_modules/chrome-devtools-axi", exact: false },
      { name: "limactl", root: "/fake/bin/limactl", exact: true },
    ];
    const bridge = ["/fake/node_modules/chrome-devtools-axi/dist/bin/bridge.js"];
    const w = world([
      { pid: 60, ppid: 1, pgid: 60, exe: "/usr/bin/node", argv: ["/fake/node_modules/lavish-axi/dist/server.mjs", "server"], env: [MARK] },
      { pid: 61, ppid: 1, pgid: 61, exe: "/usr/bin/node", argv: bridge, env: [MARK, "CHROME_DEVTOOLS_AXI_SESSION=default"] },
      { pid: 62, ppid: 61, pgid: 61, exe: "/usr/bin/npm", env: [MARK] },
      // The shared browser, and its crash handler that double-forked away from it; the run's own browser runs the same app.
      { pid: 65, ppid: 62, pgid: 65, exe: "/Apps/Chrome.app/Contents/MacOS/Chrome", env: [MARK] },
      { pid: 66, ppid: 1, pgid: 66, exe: "/Apps/Chrome.app/Contents/Frameworks/crashpad_handler", env: [MARK] },
      { pid: 67, ppid: 63, pgid: 67, exe: "/Apps/Chrome.app/Contents/MacOS/Chrome", env: [MARK] },
      { pid: 63, ppid: 1, pgid: 63, exe: "/usr/bin/node", argv: bridge, env: [MARK, `CHROME_DEVTOOLS_AXI_SESSION=flowryn-${RUN}`] },
      { pid: 64, ppid: 1, pgid: 64, exe: "/fake/bin/limactl", argv: ["hostagent"], env: [MARK] },
      { pid: 70, ppid: 1, pgid: 70, exe: "/bin/sh", env: [MARK] },
      { pid: 71, ppid: 70, pgid: 70, exe: "/opt/bin/vim", env: HOME_ENV },
    ]);
    const reap = await reapRun({ runId: RUN, helpers, stageEnd: stageEnd(null), ...w.scope }, w.opts);
    expect(reap).toMatchObject({ ok: true, reaped: [63, 67] });
    expect(Object.fromEntries(reap.spared.map((s) => [s.pid, s.why]))).toEqual({
      60: "shared helper (lavish_axi)",
      61: "shared helper (chrome_devtools_axi)",
      62: "shared helper (chrome_devtools_axi)",
      65: "shared helper (chrome_devtools_axi)",
      66: "shared helper (chrome_devtools_axi)",
      64: "shared helper (limactl)",
      70: "serves a process that is not the run's",
    });
  });

  test("a process table ps cannot read signals nothing", async () => {
    const w = world([{ pid: 11, ppid: 1, pgid: 11, exe: "/usr/bin/yes", env: [MARK] }]);
    const unverified = await reapRun({ runId: RUN, helpers: [], stageEnd: stageEnd(null), ...w.scope }, { ...w.opts, ps: unavailable() });
    expect(unverified).toMatchObject({ ok: false, reason: "identity_unverified" });
    expect(w.sent).toEqual([]);
  });

  test("a helper's root: an installed node package, an app bundle, or the exact executable", () => {
    const dir = tempDir();
    const pkg = join(dir, "lib", "node_modules", "lavish-axi");
    mkdirSync(join(pkg, "dist"), { recursive: true });
    writeFileSync(join(pkg, "package.json"), "{}");
    writeFileSync(join(pkg, "dist", "cli.mjs"), "");
    expect(helperRootOf("lavish_axi", join(pkg, "dist", "cli.mjs"))).toEqual({ name: "lavish_axi", root: pkg, exact: false });
    expect(helperRootOf("herdr_app", "/Applications/Herdr.app/Contents/MacOS/Herdr")).toEqual({ name: "herdr_app", root: "/Applications/Herdr.app", exact: false });
    writeFileSync(join(dir, "treehouse"), "");
    expect(helperRootOf("treehouse", join(dir, "treehouse"))).toEqual({ name: "treehouse", root: join(dir, "treehouse"), exact: true });
  });

  test("KERN_PROCARGS2 holds argc, the exec path, padding, the arguments, then the environment", () => {
    const strings = ["/bin/sleep", "", "", "sleep", "600", "FLOWRYN_RUN=r1", "HOME=/h", ""];
    const body = new TextEncoder().encode(strings.join("\0"));
    const buffer = new Uint8Array(4 + body.length);
    new DataView(buffer.buffer).setInt32(0, 2, true);
    buffer.set(body, 4);
    expect(parseProcArgs2(buffer)).toEqual({ exe: "/bin/sleep", argv: ["sleep", "600"], env: ["FLOWRYN_RUN=r1", "HOME=/h"] });
  });

  // The kernel reader's assumption, on the platform Flowryn runs on: sysctl KERN_PROCARGS2 (macOS only).
  test.skipIf(process.platform !== "darwin")("the kernel readers: a child's environment apart from its arguments, a platform binary's withheld, its cwd, no terminal, and nothing of another user's process", async () => {
    const dir = tempDir();
    const spawn = (cmd: string[]) => {
      const child = Bun.spawn(cmd, { cwd: dir, env: { FLOWRYN_RUN: RUN, PATH: "/usr/bin:/bin" }, detached: true, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
      strays.push(child.pid);
      return child.pid;
    };
    const readable = spawn([process.execPath, "-e", "await Bun.sleep(30000)", MARK.toLowerCase()]);
    const platform = spawn(["/bin/sleep", "30"]);
    await Bun.sleep(150);
    const read = readProcArgs(readable)!;
    expect(read.argv.slice(1)).toEqual(["-e", "await Bun.sleep(30000)", MARK.toLowerCase()]);
    expect(envValue(read, "FLOWRYN_RUN")).toBe(RUN);
    expect(envWithheld(read)).toBe(false);
    const withheld = readProcArgs(platform)!;
    expect(withheld.argv).toEqual(["/bin/sleep", "30"]);
    expect(envWithheld(withheld)).toBe(true);
    expect(readProcCwd(platform)).toBe(dir);
    expect(hasControllingTerminal(platform)).toBe(false);
    expect(readProcArgs(1)).toBeNull();
    expect(readProcCwd(1)).toBeNull();
  });
});
