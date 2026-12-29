import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseConfig, type FlowrynConfig } from "../../src/config/config.ts";
import { migrate, openDb, type Db } from "../../src/db/db.ts";
import { readFixes, MAX_PAGES, MAX_PAGE_BYTES, retryAfterMs } from "../../src/signal/client.ts";
import { clearKey, signalKeyPath, writeKey } from "../../src/signal/key.ts";
import { FAILURES_BEFORE_ITEM, lastRead, SignalWatch, signalFixesReport, signalKeyReport } from "../../src/signal/watch.ts";
import { SEES_ALL } from "../../src/leader/scope.ts";
import { FakeSignal, fixRow, testSignalKey } from "../helpers/fake-signal.ts";

/**
 * The daemon's read of Signal's fixable vulnerabilities (src/signal/watch.ts) against a fake Signal on
 * the loopback: every page read, a refused key stops the reads until the key file changes, failures
 * and old keys raise one item each, and the key is in no log, event, item, meta value or error.
 */

const HOUR = 3_600_000;
const KEY = testSignalKey();
const NEW_KEY = testSignalKey(5);

let dir: string;
let db: Db;
let signal: FakeSignal;
let clock: number;
let logs: string[];
let config: FlowrynConfig;
let watch: SignalWatch;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "fw-signal-watch-"));
  db = openDb(join(dir, "flowryn.db"));
  migrate(db);
  signal = FakeSignal.start();
  clock = Date.parse("2026-12-29T12:00:00Z");
  logs = [];
  config = parseConfig(`state_dir = ${JSON.stringify(dir)}\n[signal_fixes]\nurl = ${JSON.stringify(signal.url)}\n`, dir);
  watch = new SignalWatch({ db, config: () => config, now: () => clock, log: (line) => logs.push(line) });
});

afterEach(() => {
  signal.stop();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

function openItems(): { id: string; line: string }[] {
  return db.query("SELECT id, line FROM items WHERE kind = 'signal_key' AND state IN ('open','presented') ORDER BY opened_at").all() as { id: string; line: string }[];
}

/** What each closed signal_key item was closed by, in the order they opened. */
function resolutions(): string[] {
  return (db.query("SELECT resolved_by FROM items WHERE kind = 'signal_key' AND state = 'resolved' ORDER BY rowid").all() as { resolved_by: string }[]).map((r) => r.resolved_by);
}

function events(kind: string): Record<string, unknown>[] {
  return (db.query("SELECT payload FROM events WHERE kind = ?1 ORDER BY seq").all(kind) as { payload: string }[]).map((r) => JSON.parse(r.payload) as Record<string, unknown>);
}

/** The key file as if written `ms` after now, so the change does not depend on the test's speed. */
function saveKeyAfter(key: string, ms: number): void {
  writeKey(dir, key);
  const at = (Date.now() + ms) / 1000;
  utimesSync(signalKeyPath(dir), at, at);
}

/** Every text cell of every table, for the key search. */
function wholeDatabase(): string {
  const tables = (db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((t) => t.name);
  return tables.map((t) => JSON.stringify(db.query(`SELECT * FROM "${t}"`).all())).join("\n");
}

describe("a pass reads every page", () => {
  test("450 rows in 3 pages of 200, each request with the key as a bearer token; the next pass inside the hour sends nothing", async () => {
    writeKey(dir, KEY);
    signal.rows = Array.from({ length: 450 }, (_v, i) => fixRow(i));
    const report = await watch.pass();
    expect(report).toEqual({ outcome: "read", requested: true, item: null });
    expect(signal.reads.map((r) => [r.limit, r.cursor])).toEqual([["200", null], ["200", "1.200"], ["200", "1.400"]]);
    expect(signal.reads.every((r) => r.authorization === `Bearer ${KEY}`)).toBe(true);
    expect(lastRead(db)!.rows).toHaveLength(450);
    expect(events("signal_fix.pass")).toEqual([{ outcome: "read", rows: 450, bad_shape: 0, total: 450, pages: 3, pulls_unread: 0, truncated: false }]);

    clock += HOUR - 1;
    expect(await watch.pass()).toMatchObject({ outcome: "not_due", requested: false });
    expect(signal.reads).toHaveLength(3);
    clock += 1;
    expect(await watch.pass()).toMatchObject({ outcome: "read", requested: true });
    expect(signal.reads).toHaveLength(6);
  });

  test("rows of the wrong shape are dropped and counted; the report shows the good rows, the refusals and the repositories whose pulls were not read", async () => {
    writeKey(dir, KEY);
    signal.rows = [fixRow(1), fixRow(2, { package: "a`b" }), fixRow(3, { fix_pr: { number: 7, opened: "2026-12-02T00:00:00Z" } }), fixRow(4, { repo: "acme/api", pulls_read: false }), fixRow(5, { repo: "Acme/API", pulls_read: false, advisories: ["odd"] })];
    await watch.pass();
    const report = signalFixesReport(db, config, clock, SEES_ALL);
    expect(report).toMatchObject({ state: "on", key: "set", last_pass: { outcome: "read", failures_in_row: 0 } });
    expect(report.last_read).toMatchObject({ rows: 4, shown: 4, bad_shape: { package: 1 }, total: 5, pulls_unread: 1, pages: 1 });
    expect(report.rows).toEqual([
      { repo: "acme/web", package: "pkg-1", ecosystem: "npm", from: "1.2.3", to: "1.2.4", distance: "patch", severity: "high", advisories: "GHSA-2345-6789-cfgh", fix_pr: "-", first_seen: "2026-12-01T10:00:00Z", next: "no_project" },
      { repo: "acme/web", package: "pkg-3", ecosystem: "npm", from: "1.2.3", to: "1.2.4", distance: "patch", severity: "high", advisories: "GHSA-2345-6789-cfgh", fix_pr: "#7", first_seen: "2026-12-01T10:00:00Z", next: "fix_pr" },
      { repo: "acme/api", package: "pkg-4", ecosystem: "npm", from: "1.2.3", to: "1.2.4", distance: "patch", severity: "high", advisories: "GHSA-2345-6789-cfgh", fix_pr: "pulls_unread", first_seen: "2026-12-01T10:00:00Z", next: "no_project" },
      { repo: "Acme/API", package: "pkg-5", ecosystem: "npm", from: "1.2.3", to: "1.2.4", distance: "patch", severity: "high", advisories: "+1", fix_pr: "pulls_unread", first_seen: "2026-12-01T10:00:00Z", next: "no_project" },
    ]);
    expect(logs.join("\n")).toContain("1 refused by shape (package); Signal did not read every open pull request of 1 repository");
  });

  test("a scoped leader sees only the rows of its projects' repositories, matched in any case", async () => {
    writeKey(dir, KEY);
    db.query("INSERT INTO projects (id, repo_url, path, default_branch, delivery_mode) VALUES ('web', 'https://github.com/Acme/Web.git', '/p/web', 'main', 'direct-PR'), ('api', 'git@github.com:acme/api.git', '/p/api', 'main', 'direct-PR')").run();
    signal.rows = [fixRow(1), fixRow(2, { repo: "acme/api" }), fixRow(3, { repo: "other/web" })];
    await watch.pass();
    const scoped = { ...SEES_ALL, restricted: true, scope: "front", project: (id: string) => id === "web" };
    const mine = signalFixesReport(db, config, clock, scoped);
    expect((mine.rows as { package: string }[]).map((r) => r.package)).toEqual(["pkg-1"]);
    // Its preview names only its own repository; the rest is one count with no name or reason.
    expect(mine.next_pass).toMatchObject({ skipped: { filed: 1 }, outside: [], not_shown: "2 rows not shown" });
    expect(JSON.stringify(mine)).not.toContain("other/web");
    expect(JSON.stringify(mine)).not.toContain("acme/api");
    const all = signalFixesReport(db, config, clock, SEES_ALL);
    expect((all.rows as unknown[]).length).toBe(3);
    expect(all.next_pass).toMatchObject({ outside: ["other/web (no_project)"] });
  });

  test("past 10 pages the read stops, keeping what it read", async () => {
    writeKey(dir, KEY);
    signal.pageSize = 2;
    signal.rows = Array.from({ length: 25 }, (_v, i) => fixRow(i));
    await watch.pass();
    expect(signal.reads).toHaveLength(MAX_PAGES);
    expect(lastRead(db)).toMatchObject({ pages: 10, truncated: true });
    expect(lastRead(db)!.rows).toHaveLength(20);
  });
});

describe("the key", () => {
  test("no key, or a key file of the wrong mode: no request, one item naming the fix", async () => {
    expect(await watch.pass()).toMatchObject({ outcome: "no_key", requested: false });
    expect(openItems().map((i) => i.line)).toEqual(["Signal fixes cannot read Signal: no key is set; flowryn signal key set (in your own terminal)"]);
    await watch.pass();
    expect(openItems()).toHaveLength(1);
    writeKey(dir, KEY);
    chmodSync(signalKeyPath(dir), 0o640);
    await watch.pass();
    expect(openItems().map((i) => i.line)).toEqual([`Signal fixes cannot read Signal: the key file's mode is 0640, not 0600; chmod 600 ${signalKeyPath(dir)}`]);
    expect(signal.reads).toHaveLength(0);
    chmodSync(signalKeyPath(dir), 0o600);
    await watch.pass();
    expect(signal.reads).toHaveLength(1);
    expect(openItems()).toHaveLength(0);
  });

  test("a 401 opens exactly one item and stops the reads; replacing the key resumes at once and closes it", async () => {
    writeKey(dir, KEY);
    signal.answer = { status: 401, body: '{"code":"unauthorized"}' };
    expect(await watch.pass()).toMatchObject({ outcome: "refused", requested: true });
    expect(openItems()).toHaveLength(1);
    expect(openItems()[0]!.line).toStartWith("Signal refused the key (401): expired, revoked, outside its address list or missing items:read.");
    expect(signalKeyReport(db, config, clock)).toMatchObject({ key: `sigsvc_…${KEY.slice(-4)}`, refused_by_signal: expect.stringContaining("yes: Signal answered 401") });

    // Hours later, still the same key: no request, still one item.
    for (let i = 0; i < 3; i++) {
      clock += 2 * HOUR;
      expect(await watch.pass()).toMatchObject({ outcome: "waiting_for_new_key", requested: false });
    }
    expect(signal.reads).toHaveLength(1);
    expect(openItems()).toHaveLength(1);
    expect(events("signal_fix.key").filter((e) => e.state === "refused")).toHaveLength(1);

    signal.answer = null;
    signal.rows = [fixRow(1)];
    writeKey(dir, NEW_KEY);
    clock += 60_000;
    expect(await watch.pass()).toMatchObject({ outcome: "read", requested: true, item: null });
    expect(signal.reads.at(-1)!.authorization).toBe(`Bearer ${NEW_KEY}`);
    expect(openItems()).toHaveLength(0);
    // The key's states, and the item's: one problem opened, then cleared.
    expect(events("signal_fix.key")).toEqual([{ state: "refused", status: 401 }, { problem: "refused" }, { state: "replaced" }, { problem: null, was: "refused" }]);
  });

  test("after a refusal the same key saved again, or cleared and set, resumes; refused again it opens a new item", async () => {
    writeKey(dir, KEY);
    signal.answer = { status: 403 };
    await watch.pass();
    const [first] = openItems();
    db.query("UPDATE items SET state = 'dismissed' WHERE id = ?1").run(first!.id);
    clock += 60_000;
    saveKeyAfter(KEY, 5_000);
    expect(signalKeyReport(db, config, clock).refused_by_signal).toBe("no");
    expect(await watch.pass()).toMatchObject({ outcome: "refused", requested: true });
    expect(openItems()).toHaveLength(1);
    expect(await watch.pass()).toMatchObject({ outcome: "waiting_for_new_key", requested: false });
    expect(signal.reads).toHaveLength(2);

    signal.answer = null;
    clearKey(dir);
    expect(await watch.pass()).toMatchObject({ outcome: "no_key", requested: false });
    saveKeyAfter(KEY, 10_000);
    expect(await watch.pass()).toMatchObject({ outcome: "read", requested: true, item: null });
    expect(signal.reads).toHaveLength(3);
  });

  test("after a refusal, or inside the hour, a changed url is read at once", async () => {
    const other = FakeSignal.start();
    try {
      writeKey(dir, KEY);
      signal.answer = { status: 401 };
      await watch.pass();
      const first = config;
      config = parseConfig(`state_dir = ${JSON.stringify(dir)}\n[signal_fixes]\nurl = ${JSON.stringify(other.url)}\n`, dir);
      expect(await watch.pass()).toMatchObject({ outcome: "read", requested: true, item: null });
      expect(other.reads).toHaveLength(1);
      expect(await watch.pass()).toMatchObject({ outcome: "not_due", requested: false });
      signal.answer = null;
      config = first;
      expect(await watch.pass()).toMatchObject({ outcome: "read", requested: true });
      expect(signal.reads).toHaveLength(2);
    } finally {
      other.stop();
    }
  });

  test("next_read is what the next pass does: none while the key is unreadable or refused, now for a changed key, else the hour", async () => {
    const next = () => signalFixesReport(db, config, clock, SEES_ALL).next_read;
    expect(next()).toBe("none until Flowryn can read the key");
    expect(signalFixesReport(db, config, clock, SEES_ALL).key).toBe("unreadable: no key is set; flowryn signal key set (in your own terminal)");
    writeKey(dir, KEY);
    expect(next()).toBe(new Date(clock).toISOString());
    await watch.pass();
    const hourLater = new Date(clock + HOUR).toISOString();
    clock += 60_000;
    expect(next()).toBe(hourLater);
    writeKey(dir, NEW_KEY);
    expect(next()).toBe(new Date(clock).toISOString());
    signal.answer = { status: 401 };
    await watch.pass();
    clock += 2 * HOUR;
    expect(next()).toBe("none until the key is set again or [signal_fixes] url changes");
    expect(signalFixesReport(db, config, clock, SEES_ALL).key).toStartWith("refused by Signal: 401 on ");
  });

  test("a 403 is a refusal too", async () => {
    writeKey(dir, KEY);
    signal.answer = { status: 403 };
    expect(await watch.pass()).toMatchObject({ outcome: "refused" });
    expect(openItems()[0]!.line).toStartWith("Signal refused the key (403)");
  });

  test("a key set 80 days ago opens one item to issue the next; a new key closes it", async () => {
    writeKey(dir, KEY);
    const setAt = (clock - 80 * 86_400_000) / 1000;
    utimesSync(signalKeyPath(dir), setAt, setAt);
    signal.rows = [fixRow(1)];
    await watch.pass();
    expect(openItems().map((i) => i.line)).toEqual(["The Signal key was set 80 days ago (Signal keys last 90): issue the next key in Signal, then flowryn signal key set (in your own terminal)"]);
    expect(signalFixesReport(db, config, clock, SEES_ALL).key).toBe("set 80 days ago (Signal keys last 90): issue the next key in Signal, then flowryn signal key set (in your own terminal)");
    clock += 2 * HOUR;
    await watch.pass();
    expect(openItems()).toHaveLength(1);
    writeKey(dir, NEW_KEY);
    await watch.pass();
    expect(openItems()).toHaveLength(0);
    expect(signalFixesReport(db, config, clock, SEES_ALL).key).toBe("set");
  });

  describe("an item after another problem came and went", () => {
    const dismiss = () => db.query("UPDATE items SET state = 'dismissed' WHERE id = ?1").run(openItems()[0]!.id);
    const itemCount = () => (db.query("SELECT COUNT(*) AS n FROM items WHERE kind = 'signal_key'").get() as { n: number }).n;
    const ageKey = () => {
      const setAt = (clock - 80 * 86_400_000) / 1000;
      utimesSync(signalKeyPath(dir), setAt, setAt);
    };
    const failSixTimes = async () => {
      signal.answer = { status: 500 };
      for (let i = 0; i < FAILURES_BEFORE_ITEM; i++) {
        clock += HOUR;
        await watch.pass();
      }
      signal.answer = null;
      clock += HOUR;
    };

    test("a dismissed old-key item stays closed after an outage; the next key's own opens", async () => {
      writeKey(dir, KEY);
      ageKey();
      await watch.pass();
      dismiss();
      await failSixTimes();
      expect(openItems()[0]!.line).toStartWith("Signal fixes: 6 reads");
      expect(await watch.pass()).toMatchObject({ outcome: "read", item: null });
      expect(itemCount()).toBe(2);
      expect(resolutions()).toEqual(["Signal read again"]);
      clock += HOUR;
      expect(await watch.pass()).toMatchObject({ outcome: "read", item: null });

      writeKey(dir, NEW_KEY);
      ageKey();
      await watch.pass();
      expect(openItems().map((i) => i.line)).toEqual([expect.stringContaining("The Signal key was set 80 days ago")]);
      expect(itemCount()).toBe(3);
    });

    test("an old-key item you did not dismiss opens again after an outage", async () => {
      writeKey(dir, KEY);
      ageKey();
      await watch.pass();
      await failSixTimes();
      await watch.pass();
      expect(openItems().map((i) => i.line)).toEqual([expect.stringContaining("The Signal key was set 80 days ago")]);
    });

    test("a dismissed refusal stays closed after the key file was unreadable for a while", async () => {
      writeKey(dir, KEY);
      signal.answer = { status: 401 };
      await watch.pass();
      dismiss();
      chmodSync(signalKeyPath(dir), 0o644);
      await watch.pass();
      expect(openItems()).toHaveLength(1);
      chmodSync(signalKeyPath(dir), 0o600);
      expect(await watch.pass()).toEqual({ outcome: "waiting_for_new_key", requested: false, item: null });
      expect(itemCount()).toBe(2);
      expect(resolutions()).toEqual(["the key file is readable again"]);
      expect(signal.reads).toHaveLength(1);
    });
  });

  test("an item closes with what ended it, not with a read that did not happen", async () => {
    writeKey(dir, KEY);
    await watch.pass();
    chmodSync(signalKeyPath(dir), 0o644);
    await watch.pass();
    chmodSync(signalKeyPath(dir), 0o600);
    expect(await watch.pass()).toMatchObject({ outcome: "not_due", requested: false, item: null });
    expect(resolutions()).toEqual(["the key file is readable again"]);

    signal.answer = { status: 401 };
    clock += HOUR;
    await watch.pass();
    signal.answer = { status: 500 };
    writeKey(dir, NEW_KEY);
    expect(await watch.pass()).toMatchObject({ outcome: "failed", item: null });
    expect(resolutions()).toEqual(["the key file is readable again", "the key file or [signal_fixes] url changed"]);
  });

  test("an item you dismissed stays dismissed while the state is the same", async () => {
    await watch.pass();
    const [item] = openItems();
    db.query("UPDATE items SET state = 'dismissed' WHERE id = ?1").run(item!.id);
    clock += 2 * HOUR;
    expect(await watch.pass()).toMatchObject({ outcome: "no_key", item: null });
    expect(openItems()).toHaveLength(0);
  });
});

describe("failures", () => {
  test("6 failed reads in a row open one item; a good read closes it", async () => {
    writeKey(dir, KEY);
    signal.answer = { status: 500, body: "boom" };
    for (let i = 1; i <= FAILURES_BEFORE_ITEM; i++) {
      expect(openItems()).toHaveLength(0);
      await watch.pass();
      clock += HOUR;
    }
    expect(openItems().map((i) => i.line)).toEqual(["Signal fixes: 6 reads of Signal failed in a row (last: Signal answered 500); flowryn signal fixes shows the last read"]);
    await watch.pass();
    expect(openItems()).toHaveLength(1);
    signal.answer = null;
    clock += HOUR;
    await watch.pass();
    expect(openItems()).toHaveLength(0);
  });

  test("a 429 waits for Retry-After as well as the hour, with no item", async () => {
    writeKey(dir, KEY);
    signal.answer = { status: 429, headers: { "Retry-After": String(3 * 3600) } };
    expect(await watch.pass()).toMatchObject({ outcome: "limited" });
    signal.answer = null;
    clock += 2 * HOUR;
    expect(await watch.pass()).toMatchObject({ outcome: "not_due" });
    clock += HOUR;
    expect(await watch.pass()).toMatchObject({ outcome: "read" });
    expect(openItems()).toHaveLength(0);
    expect(retryAfterMs("Wed, 30 Dec 2026 12:00:00 GMT", Date.parse("2026-12-30T11:00:00Z"))).toBe(HOUR);
    expect(retryAfterMs("soon", 0)).toBeNull();
  });

  test.each<[string, NonNullable<FakeSignal["answer"]>, string]>([
    ["a redirect", { status: 302, headers: { Location: "https://elsewhere.example/steal" } }, "Signal answered with a redirect (302); Flowryn never follows one with the key"],
    ["bad JSON", { status: 200, body: "<html>" }, "Signal's answer is not JSON"],
    ["no items", { status: 200, body: "{}" }, "Signal's answer has no items list"],
    ["over 2 MiB", { status: 200, body: `{"items":[],"pad":"${"x".repeat(MAX_PAGE_BYTES)}"}` }, "a page of Signal's answer is over 2 MiB"],
  ])("%s is a failed read", async (_name, answer, why) => {
    writeKey(dir, KEY);
    signal.answer = answer;
    expect(await watch.pass()).toMatchObject({ outcome: "failed" });
    expect(events("signal_fix.pass").at(-1)).toMatchObject({ outcome: "failed", why });
  });

  test("an unreachable Signal is a failed read that names no request detail", async () => {
    const read = await readFixes("http://127.0.0.1:9", KEY);
    expect(read).toMatchObject({ failed: expect.stringMatching(/^cannot reach Signal \(/) });
    expect(JSON.stringify(read)).not.toContain(KEY);
  });

  test("turned off, the open item closes and nothing is read", async () => {
    await watch.pass();
    expect(openItems()).toHaveLength(1);
    config = parseConfig(`state_dir = ${JSON.stringify(dir)}\n`, dir);
    expect(await watch.pass()).toEqual({ outcome: "off", requested: false, item: null });
    expect(openItems()).toHaveLength(0);
    expect(signalFixesReport(db, config, clock, SEES_ALL)).toEqual({ state: "off: [signal_fixes] url is unset" });
  });
});

test("the key is in no log line, event, item, meta value or error, through every outcome", async () => {
  await watch.pass();
  writeKey(dir, KEY);
  for (const answer of [{ status: 500 }, { status: 429 }, { status: 302, headers: { Location: "/x" } }, null, { status: 401 }]) {
    signal.answer = answer;
    signal.rows = [fixRow(1)];
    clock += 2 * HOUR;
    await watch.pass();
  }
  writeKey(dir, NEW_KEY);
  signal.answer = null;
  await watch.pass();
  const reports = JSON.stringify([signalFixesReport(db, config, clock, SEES_ALL), signalKeyReport(db, config, clock)]);
  for (const secret of [KEY, NEW_KEY, KEY.slice(7), NEW_KEY.slice(7)]) {
    expect(wholeDatabase()).not.toContain(secret);
    expect(logs.join("\n")).not.toContain(secret);
    expect(reports).not.toContain(secret);
  }
  expect(events("signal_fix.pass").map((e) => e.outcome)).toEqual(["failed", "limited", "failed", "read", "refused", "read"]);
});
