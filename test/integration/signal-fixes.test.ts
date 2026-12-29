import { afterEach, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { signalKeyPath, writeKey } from "../../src/signal/key.ts";
import { cli, cliJson, daemonCall, makeHome, REPO_ROOT, seedLeader, startDaemon, waitUntil, type DaemonProc, type TestHome } from "../helpers/harness.ts";
import { FakeSignal, fixRow, testSignalKey } from "../helpers/fake-signal.ts";
import { useIntegrationTimeout } from "../helpers/integration-timeout.ts";
import { Pty } from "../helpers/pty.ts";

useIntegrationTimeout();

/**
 * Phase 2 of signal-s-fixable-yy through the real daemon: the upkeep loop reads Signal's fixable
 * vulnerabilities from a fake Signal, page by page; `flowryn signal fixes` shows the rows; a 401 opens
 * one item and stops the reads until the key file changes; the key is in no log, event, item or error.
 */

const MAIN = join(REPO_ROOT, "src/main.ts");

let h: TestHome | null = null;
let daemon: DaemonProc | null = null;
let signal: FakeSignal | null = null;
const ptys: Pty[] = [];

afterEach(async () => {
  for (const pty of ptys.splice(0)) pty.kill();
  await daemon?.stop();
  daemon = null;
  signal?.stop();
  signal = null;
  h?.cleanup();
  h = null;
});

function openSignalItems(home: TestHome): string[] {
  const db = home.db();
  try {
    return (db.query("SELECT line FROM items WHERE kind = 'signal_key' AND state IN ('open','presented')").all() as { line: string }[]).map((r) => r.line);
  } finally {
    db.close();
  }
}

/** Every file under a folder, as text, skipping the key file itself. */
function everyFile(dir: string, skip: string): string {
  let text = "";
  for (const name of readdirSync(dir, { recursive: true }) as string[]) {
    const path = join(dir, name);
    if (path === skip || !statSync(path).isFile()) continue;
    text += readFileSync(path).toString("latin1");
  }
  return text;
}

test(
  "a pass reads every page and signal fixes shows the rows; a 401 opens one item and sends nothing more; a new key resumes; the key is nowhere",
  async () => {
    signal = FakeSignal.start();
    const fake = signal;
    fake.pageSize = 2;
    fake.rows = [fixRow(1), fixRow(2), fixRow(3, { package: "bad`name" }), fixRow(4), fixRow(5)];
    const home = (h = makeHome({ extraConfig: `[signal_fixes]\nurl = ${JSON.stringify(fake.url)}\n[upkeep]\ninterval_ms = 150\nsync_primary = false\nbuild_after_merge = false\n` }));
    const keys = [testSignalKey(0), testSignalKey(3), testSignalKey(9)];
    writeKey(home.stateDir, keys[0]!);
    daemon = await startDaemon(home);
    const leader = seedLeader(home);

    await waitUntil(() => fake.reads.length >= 3, 15_000, "the first read's three pages");
    expect(fake.reads.map((r) => r.cursor)).toEqual([null, "1.2", "1.4"]);
    let shown: Record<string, unknown> = {};
    await waitUntil(
      async () => {
        const result = await cliJson(home, ["signal", "fixes"], { env: { FLOWRYN_TOKEN: leader } });
        shown = (result.reply as { data?: Record<string, unknown> }).data ?? {};
        return (shown.rows as unknown[] | undefined)?.length === 4;
      },
      15_000,
      "signal fixes to show the read",
    );
    expect((shown.rows as { package: string }[]).map((r) => r.package)).toEqual(["pkg-1", "pkg-2", "pkg-4", "pkg-5"]);
    expect(shown.last_read).toMatchObject({ rows: 4, bad_shape: { package: 1 }, total: 5, pages: 3, pulls_unread: 0 });
    expect(shown.key).toBe("set");

    // Signal refuses the next key: one item, then no request while the key file stays the same.
    fake.answer = { status: 401 };
    writeKey(home.stateDir, keys[1]!);
    await waitUntil(() => openSignalItems(home).length === 1, 15_000, "the signal_key item");
    const afterRefusal = fake.requests.length;
    await Bun.sleep(1_000);
    expect(fake.requests.length).toBe(afterRefusal);
    expect(openSignalItems(home)).toHaveLength(1);
    expect(openSignalItems(home)[0]).toStartWith("Signal refused the key (401)");
    const keyShow = await daemonCall(home.home, "signal key show", {});
    expect(keyShow.ok && keyShow.data).toMatchObject({ key: `sigsvc_…${keys[1]!.slice(-4)}`, refused_by_signal: expect.stringContaining("yes") });

    // A replaced key resumes the reads and closes the item.
    fake.answer = null;
    fake.rows = [fixRow(7)];
    writeKey(home.stateDir, keys[2]!);
    await waitUntil(() => openSignalItems(home).length === 0, 15_000, "the item to close");
    expect(fake.reads.at(-1)!.authorization).toBe(`Bearer ${keys[2]}`);

    // The key is in no log, event, item, meta value or reply.
    const replies = JSON.stringify([shown, keyShow, (await cliJson(home, ["signal", "fixes"], { env: { FLOWRYN_TOKEN: leader } })).reply]);
    await daemon.stop();
    const stderr = await daemon.output();
    daemon = null;
    const files = everyFile(home.home, signalKeyPath(home.stateDir));
    expect(stderr).toContain("signal: read 4 rows in 3 pages");
    for (const key of keys) {
      for (const secret of [key, key.slice(7)]) {
        expect(stderr).not.toContain(secret);
        expect(files).not.toContain(secret);
        expect(replies).not.toContain(secret);
      }
    }
  },
  { timeout: 60_000 },
);

test(
  "a read files one approved plan per eligible repository; the next read files nothing",
  async () => {
    signal = FakeSignal.start();
    const fake = signal;
    fake.rows = [
      fixRow(1, { package: "vite", versions: ["8.3.4"], min_safe: "8.3.7", severity: "critical" }),
      fixRow(2, { package: "react", distance: "minor", min_safe: "19.1.0", versions: ["19.0.0"] }),
      fixRow(3, { repo: "acme/api", ecosystem: "Go", package: "golang.org/x/net", versions: ["v0.30.0"], min_safe: "v0.33.0" }),
      fixRow(4, { repo: "acme/nowhere" }),
    ];
    const home = (h = makeHome({ extraConfig: `[signal_fixes]\nurl = ${JSON.stringify(fake.url)}\n[upkeep]\ninterval_ms = 150\nsync_primary = false\nbuild_after_merge = false\n` }));
    daemon = await startDaemon(home);
    const db = home.db();
    try {
      db.query("INSERT INTO projects (id, repo_url, path, default_branch, delivery_mode) VALUES ('web', 'https://github.com/acme/web.git', '/tmp/web', 'main', 'direct-PR'), ('api', 'git@github.com:acme/api.git', '/tmp/api', 'main', 'no-mistakes')").run();
    } finally {
      db.close();
    }
    // No key until the projects exist: the key file's arrival starts the first read at once.
    writeKey(home.stateDir, testSignalKey(2));
    const filed = () => {
      const read = home.db();
      try {
        return read.query("SELECT p.project_id, ph.title, ph.task_id FROM plans p JOIN plan_phases ph ON ph.plan_id = p.id WHERE p.filed_by = 'daemon (signal fixes)' AND p.state = 'approved' ORDER BY p.id").all() as { project_id: string; title: string; task_id: string }[];
      } finally {
        read.close();
      }
    };
    await waitUntil(() => filed().length === 2, 15_000, "two filed plans");
    expect(filed().map((p) => [p.project_id, p.title])).toEqual([
      ["web", "Upgrade 2 vulnerable packages in acme/web"],
      ["api", "Upgrade golang.org/x/net to v0.33.0 in acme/api"],
    ]);

    // The same key saved again reads at once: nothing new is filed.
    const reads = fake.reads.length;
    writeKey(home.stateDir, testSignalKey(2));
    const later = (Date.now() + 5_000) / 1000;
    utimesSync(signalKeyPath(home.stateDir), later, later);
    await waitUntil(() => fake.reads.length > reads, 15_000, "the second read");
    const leader = seedLeader(home);
    let shown: Record<string, unknown> = {};
    await waitUntil(
      async () => {
        shown = ((await cliJson(home, ["signal", "fixes"], { env: { FLOWRYN_TOKEN: leader } })).reply as { data?: Record<string, unknown> }).data ?? {};
        return (shown.last_read as { at?: string } | undefined)?.at !== undefined && (shown.next_pass as { skipped?: Record<string, number> }).skipped?.filed === 3;
      },
      15_000,
      "signal fixes to show the filed rows",
    );
    expect(filed()).toHaveLength(2);
    expect(shown.next_pass).toMatchObject({ would_file: [], skipped: { filed: 3, no_project: 1 }, outside: ["acme/nowhere (no_project)"] });
  },
  { timeout: 60_000 },
);

test(
  "a redirect is never followed, so a second host never sees the key",
  async () => {
    signal = FakeSignal.start();
    const elsewhere = FakeSignal.start();
    try {
      signal.answer = { status: 307, headers: { Location: `${elsewhere.url}/api/v1/decide/fixes` } };
      const home = (h = makeHome({ extraConfig: `[signal_fixes]\nurl = ${JSON.stringify(signal.url)}\n[upkeep]\ninterval_ms = 150\nsync_primary = false\nbuild_after_merge = false\n` }));
      writeKey(home.stateDir, testSignalKey(1));
      daemon = await startDaemon(home);
      const fake = signal;
      await waitUntil(() => fake.reads.length >= 1, 15_000, "the read");
      await Bun.sleep(500);
      expect(elsewhere.requests).toHaveLength(0);
      const shown = await cliJson(home, ["signal", "fixes"], { env: { FLOWRYN_TOKEN: seedLeader(home) } });
      expect((shown.reply as { data: { last_pass: { why: string } } }).data.last_pass.why).toContain("never follows one with the key");
    } finally {
      elsewhere.stop();
    }
  },
  { timeout: 60_000 },
);

test(
  "signal key set reads the key with echo off in your own terminal and writes it 0600; piped input is refused",
  async () => {
    const home = (h = makeHome());
    const piped = await cliJson(home, ["signal", "key", "set"], { stdin: `${testSignalKey()}\n` });
    expect(piped.reply.error).toMatchObject({ code: "human_only" });

    const wrong = Pty.spawn(["bun", MAIN, "signal", "key", "set"], home.env, REPO_ROOT);
    ptys.push(wrong);
    await wrong.waitFor(/it is not shown, then press Enter/);
    await wrong.type("sigsvc_TOO_SHORT\r");
    expect(await wrong.exited).not.toBe(0);
    expect(wrong.text()).toContain("that is not a Signal service-account key");
    expect(wrong.text()).not.toContain("TOO_SHORT");
    expect(existsSync(signalKeyPath(home.stateDir))).toBe(false);

    const key = testSignalKey(4);
    const pty = Pty.spawn(["bun", MAIN, "signal", "key", "set"], home.env, REPO_ROOT);
    ptys.push(pty);
    await pty.waitFor(/it is not shown, then press Enter/);
    await pty.type(`${key}\r`);
    expect(await pty.exited).toBe(0);
    expect(pty.text()).not.toContain(key.slice(7, 30));
    expect(pty.text()).toContain(`sigsvc_…${key.slice(-4)}`);
    expect(readFileSync(signalKeyPath(home.stateDir), "utf8")).toBe(`${key}\n`);
    expect(statSync(signalKeyPath(home.stateDir)).mode & 0o777).toBe(0o600);
  },
  { timeout: 60_000 },
);

test(
  "a key given on the command line is refused, not saved, and never printed back",
  async () => {
    const home = (h = makeHome());
    const key = testSignalKey(6);
    const secret = key.slice("sigsvc_".length);
    const mistakes: [args: string[], code: string][] = [
      [["signal", "key", "set", key], "bad_args"],
      [["signal", "key", "clear", key], "bad_args"],
      [["signal", "key", "set", secret], "bad_args"],
      [["signal", "key", "set", `--${key}`], "bad_args"],
      [["signal", "key", key], "unknown_verb"],
    ];
    for (const [args, code] of mistakes) {
      const text = await cli(home, args);
      expect(text.code).not.toBe(0);
      expect(text.stdout).toContain(`code: ${code}`);
      expect(text.stdout + text.stderr).not.toContain(secret);
      const json = await cliJson(home, args);
      expect(json.reply.error).toMatchObject({ code });
      expect(JSON.stringify(json.reply) + json.stderr).not.toContain(secret);
    }
    expect(existsSync(signalKeyPath(home.stateDir))).toBe(false);
  },
  { timeout: 60_000 },
);
