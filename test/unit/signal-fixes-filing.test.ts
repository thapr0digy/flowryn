import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseConfig, type FlowrynConfig } from "../../src/config/config.ts";
import { migrate, openDb, type Db } from "../../src/db/db.ts";
import { appendEvent } from "../../src/db/events.ts";
import { SEES_ALL } from "../../src/leader/scope.ts";
import { signalFixBodyLines } from "../../src/signal/body-lines.ts";
import { writeKey } from "../../src/signal/key.ts";
import { SignalWatch, signalFixesReport } from "../../src/signal/watch.ts";
import { FakeSignal, fixRow, testSignalKey } from "../helpers/fake-signal.ts";

/**
 * Filing Signal's fixable vulnerabilities (src/signal/fixes.ts) through the watch's pass against a fake
 * Signal: one approved plan per eligible repository with its ledger rows and event, nothing filed twice,
 * the preview at a cap of 0, and the outside and stuck items opening once per fact.
 */

const HOUR = 3_600_000;

let dir: string;
let db: Db;
let signal: FakeSignal;
let clock: number;
let logs: string[];
let config: FlowrynConfig;
let watch: SignalWatch;

function configure(extra = ""): void {
  config = parseConfig(`state_dir = ${JSON.stringify(dir)}\n[signal_fixes]\nurl = ${JSON.stringify(signal.url)}\n${extra}`, dir);
}

function addProject(id: string, repoUrl: string, mode = "direct-PR"): void {
  db.query("INSERT INTO projects (id, repo_url, path, default_branch, delivery_mode) VALUES (?1, ?2, ?3, 'main', ?4)").run(id, repoUrl, `/tmp/${id}`, mode);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "fw-signal-filing-"));
  db = openDb(join(dir, "flowryn.db"));
  migrate(db);
  signal = FakeSignal.start();
  clock = Date.parse("2026-12-29T12:00:00Z");
  logs = [];
  configure();
  watch = new SignalWatch({ db, config: () => config, now: () => clock, log: (line) => logs.push(line) });
  writeKey(dir, testSignalKey());
  addProject("web", "https://github.com/acme/web.git");
  addProject("api", "git@github.com:Acme/API.git", "no-mistakes");
  addProject("notes", "https://github.com/acme/notes", "local-only");
});

afterEach(() => {
  signal.stop();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

/** The next pass, an hour on, so the watch reads again. */
async function nextRead(): Promise<string[]> {
  clock += HOUR;
  const report = await watch.pass();
  expect(report.outcome).toBe("read");
  return report.filed ?? [];
}

function ledger(): { task_id: string; package: string; to_version: string; project_id: string }[] {
  return db.query("SELECT task_id, package, to_version, project_id FROM signal_fixes ORDER BY id").all() as { task_id: string; package: string; to_version: string; project_id: string }[];
}

function items(kind: string): { id: string; state: string; line: string; task_id: string | null }[] {
  return db.query("SELECT id, state, line, task_id FROM items WHERE kind = ?1 ORDER BY rowid").all(kind) as { id: string; state: string; line: string; task_id: string | null }[];
}

function dismiss(id: string): void {
  db.query("UPDATE items SET state = 'dismissed' WHERE id = ?1").run(id);
}

describe("a pass files one approved plan per eligible repository", () => {
  test("its plan, ledger rows and event; the next read files nothing while the ship is open", async () => {
    signal.rows = [fixRow(1, { package: "vite", versions: ["8.3.4"], min_safe: "8.3.7" }), fixRow(2, { repo: "acme/api", ecosystem: "Go", package: "golang.org/x/net", versions: ["v0.30.0"], min_safe: "v0.33.0" }), fixRow(3, { repo: "acme/notes" })];
    const filed = await nextRead();
    expect(filed).toHaveLength(2);
    const plans = db.query("SELECT p.state, p.filed_by, p.project_id, ph.task_id, ph.title, ph.workflow, ph.body FROM plans p JOIN plan_phases ph ON ph.plan_id = p.id ORDER BY p.id").all() as Record<string, string>[];
    expect(plans.map((p) => [p.state, p.filed_by, p.project_id, p.title])).toEqual([
      ["approved", "daemon (signal fixes)", "web", "Upgrade vite to 8.3.7 in acme/web"],
      ["approved", "daemon (signal fixes)", "api", "Upgrade golang.org/x/net to v0.33.0 in acme/api"],
    ]);
    expect(plans.map((p) => p.task_id)).toEqual(filed);
    expect(plans[0]!.body).toContain("Updates `vite` from 8.3.4 to 8.3.7");
    expect(ledger()).toEqual([
      { task_id: filed[0]!, package: "vite", to_version: "8.3.7", project_id: "web" },
      { task_id: filed[1]!, package: "golang.org/x/net", to_version: "v0.33.0", project_id: "api" },
    ]);
    const events = db.query("SELECT task_id, payload FROM events WHERE kind = 'signal_fix.filed' ORDER BY seq").all() as { task_id: string; payload: string }[];
    expect(events.map((e) => e.task_id)).toEqual(filed);
    expect(JSON.parse(events[0]!.payload)).toMatchObject({ project: "web", repo: "acme/web", packages: [{ package: "vite", from: "8.3.4", to: "8.3.7" }] });
    expect(signalFixBodyLines(db, filed[0]!)).toEqual(["Updates `vite` from 8.3.4 to 8.3.7"]);
    expect(signalFixBodyLines(db, "some-other-task")).toEqual([]);
    expect(items("signal_outside").map((i) => i.line)).toEqual([expect.stringContaining("1 repository has fixable vulnerabilities Flowryn does not file: acme/notes (local-only)")]);

    signal.rows.push(fixRow(4, { package: "react" }));
    expect(await nextRead()).toEqual([]);
    expect(ledger()).toHaveLength(2);
    const preview = signalFixesReport(db, config, clock, SEES_ALL);
    expect((preview.next_pass as { skipped: Record<string, number> }).skipped).toEqual({ filed: 2, open_ship: 1, local_only: 1 });
  });

  test("at a cap of 0 nothing is filed and the preview lists the held ship and each row's next step", async () => {
    configure("daily_cap = 0\n");
    signal.rows = [fixRow(1), fixRow(2, { severity: "low" })];
    expect(await nextRead()).toEqual([]);
    expect(ledger()).toEqual([]);
    const preview = signalFixesReport(db, config, clock, SEES_ALL);
    expect(preview.state).toBe("on (daily_cap 0: read and previewed, nothing is filed)");
    expect(preview.next_pass).toMatchObject({ daily_cap: 0, cap_left: 0, would_file: [], over_cap: [{ project: "web", repo: "acme/web", major: false, packages: ["pkg-1 1.2.3 -> 1.2.4"] }], skipped: { over_cap: 1, below_severity: 1 } });
    expect((preview.rows as { package: string; next: string }[]).map((r) => [r.package, r.next])).toEqual([
      ["pkg-1", "over_cap"],
      ["pkg-2", "below_severity"],
    ]);
  });
});

describe("the outside item opens once per list", () => {
  test("the same list opens nothing, dismissed or not; a changed list replaces it; an empty one clears it; the same list back opens one", async () => {
    signal.rows = [fixRow(1, { repo: "acme/notes" })];
    await nextRead();
    const [first] = items("signal_outside");
    expect(first!.state).toBe("open");
    await nextRead();
    expect(items("signal_outside")).toHaveLength(1);
    dismiss(first!.id);
    await nextRead();
    expect(items("signal_outside")).toHaveLength(1);

    signal.rows.push(fixRow(2, { repo: "acme/elsewhere" }));
    await nextRead();
    const changed = items("signal_outside");
    expect(changed).toHaveLength(2);
    expect(changed[1]!.line).toContain("acme/elsewhere (no project), acme/notes (local-only)");
    expect(changed[0]!.state).toBe("dismissed");

    signal.rows = [];
    await nextRead();
    expect(items("signal_outside").map((i) => i.state)).toEqual(["dismissed", "resolved"]);
    await nextRead();
    expect(db.query("SELECT COUNT(*) AS n FROM events WHERE kind = 'signal_fix.cleared'").get()).toEqual({ n: 1 });

    signal.rows = [fixRow(2, { repo: "acme/elsewhere" }), fixRow(1, { repo: "acme/notes" })];
    await nextRead();
    expect(items("signal_outside").map((i) => i.state)).toEqual(["dismissed", "resolved", "open"]);
  });
});

describe("a merged ship Signal still lists is stuck", () => {
  test("one item per ship carrying its task; dismissed it stays closed; it clears when Signal stops listing it and opens again if it returns", async () => {
    signal.rows = [fixRow(1, { package: "vite", min_safe: "8.3.7" })];
    const [task] = await nextRead();
    appendEvent(db, { source: "daemon", kind: "run.landed", taskId: task!, payload: {}, ts: clock });
    // Ended, so the project has no open Signal fix (taskOpen); no run is needed for that.
    db.query("INSERT INTO drops (task_id, title, reason, dropped_by, dropped_at) VALUES (?1, 'vite', 'ended in this test', 'test', ?2)").run(task!, clock);

    await nextRead();
    expect(items("signal_fix_stuck")).toEqual([]);
    clock += 47 * HOUR;
    await nextRead();
    const [stuck] = items("signal_fix_stuck");
    expect(stuck).toMatchObject({ state: "open", task_id: task });
    expect(stuck!.line).toContain(`Signal fix ${task} (web) merged over 48 h ago, but Signal still lists its upgrade unfixed: vite 8.3.7`);
    expect(ledger()).toHaveLength(1);

    dismiss(stuck!.id);
    await nextRead();
    expect(items("signal_fix_stuck")).toHaveLength(1);

    signal.rows = [];
    await nextRead();
    expect(db.query("SELECT COUNT(*) AS n FROM events WHERE kind = 'signal_fix.cleared' AND task_id = ?1").get(task!)).toEqual({ n: 1 });
    signal.rows = [fixRow(1, { package: "vite", min_safe: "8.3.7" })];
    await nextRead();
    expect(items("signal_fix_stuck").map((i) => i.state)).toEqual(["dismissed", "open"]);
  });
});
