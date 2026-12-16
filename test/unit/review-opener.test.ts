import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openItem } from "../../src/attention/items.ts";
import { parseConfig } from "../../src/config/config.ts";
import { DEFAULT_REVIEW, openerMode, reviewConfig, type OpenerMode, type ReviewConfig } from "../../src/config/leader.ts";
import { migrate, openDb, tx, type Db } from "../../src/db/db.ts";
import { appendEvent } from "../../src/db/events.ts";
import { MIGRATIONS } from "../../src/db/schema.ts";
import { STAGE_SKILLS } from "../../src/skills/stages.ts";
import { REVIEW_GATE_TEXT } from "../../src/lifecycle/stages.ts";
import { lavishPresence, recordedPresence, recordOpen, ReviewOpener, type OpenResult, type PresenceResult } from "../../src/lavish/opener.ts";
import { hashPassKey } from "../../src/policy/pass-key.ts";
import { recordHostedUrl } from "../../src/lavish/snapshot.ts";
import { AUTO_AWAY_BY, startAway } from "../../src/attention/away.ts";
import { recordedMacSignals, type MacSignals } from "../../src/attention/at-mac.ts";

/**
 * Review pages open in your browser (docs/notes/2026-10-10-review-pages-open-4b.md): the
 * opener's states with an injected `open` and presence, the recorder the test homes use,
 * the [review] config, the migration, and the real presence probe against a stand-in of
 * Lavish's /events WebSocket. No test runs /usr/bin/open (the preload refuses it).
 */

const URL_A = "http://127.0.0.1:4387/session/0123456789abcdef";
const URL_B = "http://127.0.0.1:4387/session/fedcba9876543210";

let dir: string;
let db: Db;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "fl-opener-"));
  db = openDb(join(dir, "flowryn.db"));
  migrate(db);
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

function seedRun(target: Db, runId = "r1", taskId = "web-a1"): void {
  const now = Date.now();
  tx(target, () => {
    target.query("INSERT OR IGNORE INTO projects (id, repo_url, path, default_branch, delivery_mode) VALUES ('web', 'https://example.test/web.git', '/tmp/web', 'main', 'no-mistakes')").run();
    target.query("INSERT INTO task_policy (task_id, project_id, kind, delivery_mode, yolo, workflow, created_at) VALUES (?1, 'web', 'ship', 'no-mistakes', 0, 'feature', ?2)").run(taskId, now);
    target
      .query(
        `INSERT INTO runs (id, task_id, harness, harness_version, state, liveness, workflow, stage, worktree_path, branch, base_sha, token_hash, started_at, updated_at)
         VALUES (?1, ?2, 'claude', '2.1.281', 'running', 'busy', 'feature', 'design', '/tmp/wt', 'fm/x', 'abc123', 'h', ?3, ?3)`,
      )
      .run(runId, taskId, now);
  });
}

/** A review gate as stage done opens it, with its gate_ready item. */
/** A copy (source set) is hosted at `hosted` by default its own URL, as the poller records lavish-axi's; null leaves it unhosted. */
function seedGate(gateId: string, url: string, state = "pending", runId = "r1", title = "Feature", source: string | null = "/r/design/design.html", hosted: string | null = url): void {
  const now = Date.now();
  tx(db, () => {
    db.query("INSERT INTO gates (id, run_id, stage, kind, review_url, state, opened_at, open_state, source_page) VALUES (?1, ?2, 'design', 'review', ?3, 'open', ?4, ?5, ?6)").run(gateId, runId, url, now, state, source);
    const event = appendEvent(db, { source: "cli", kind: "stage.done", runId, taskId: "web-a1", payload: { gate: gateId } });
    openItem(db, { kind: "gate_ready", eventSeq: event.seq, taskId: "web-a1", runId, line: `design ready for review (${gateId}): ${title} (web) ${url}`, now });
    if (source !== null && hosted !== null) recordHostedUrl(db, gateId, hosted, now);
  });
}

function closeGate(gateId: string): void {
  tx(db, () => db.query("UPDATE gates SET state = 'changes', closed_at = ?2 WHERE id = ?1").run(gateId, Date.now()));
  tx(db, () => db.query("UPDATE items SET state = 'resolved' WHERE kind = 'gate_ready' AND line LIKE ?1").run(`%(${gateId})%`));
}

function gate(id: string): { open_state: string; open_detail: string | null; open_at: number | null } {
  return db.query("SELECT open_state, open_detail, open_at FROM gates WHERE id = ?1").get(id) as { open_state: string; open_detail: string | null; open_at: number | null };
}

function itemLine(gateId: string): string {
  const rows = db.query("SELECT line, full_line FROM items WHERE kind = 'gate_ready'").all() as { line: string; full_line: string | null }[];
  const row = rows.find((r) => (r.full_line ?? r.line).includes(`(${gateId})`))!;
  return row.full_line ?? row.line;
}

function events(kindPrefix: string): { kind: string; payload: Record<string, unknown> }[] {
  return (db.query("SELECT kind, payload FROM events WHERE kind LIKE ?1 ORDER BY seq").all(`${kindPrefix}%`) as { kind: string; payload: string }[]).map((e) => ({ kind: e.kind, payload: JSON.parse(e.payload) as Record<string, unknown> }));
}

interface Rig {
  opener: ReviewOpener;
  /** Each open, its URL without the tab's pass key (that is in `keys`). */
  opens: { browser: string; url: string }[];
  keys: string[];
  keyed: string[];
  probes: string[];
  logs: string[];
}

const KEYED = /\?flowryn_pass=([A-Za-z0-9_-]{43})$/;

/** You at the Mac: input a moment ago, the screen unlocked. */
const HERE: MacSignals = { idleMs: 1_000, locked: false, problem: null };

function rig(options: { review?: Partial<ReviewConfig>; mode?: OpenerMode; open?: OpenResult | ((url: string) => OpenResult); presence?: PresenceResult; signals?: () => MacSignals; recheckMs?: number } = {}): Rig {
  const opens: { browser: string; url: string }[] = [];
  const keys: string[] = [];
  const keyed: string[] = [];
  const probes: string[] = [];
  const logs: string[] = [];
  const opener = new ReviewOpener({
    db,
    review: () => ({ ...DEFAULT_REVIEW, ...options.review }),
    mode: () => options.mode ?? { kind: "open" },
    log: (m) => logs.push(m),
    now: Date.now,
    open: async (browser, url) => {
      const key = KEYED.exec(url);
      if (key) keys.push(key[1]!);
      opens.push({ browser, url: url.replace(KEYED, "") });
      return typeof options.open === "function" ? options.open(url) : (options.open ?? { ok: true });
    },
    keyed: (gateId) => keyed.push(gateId),
    presence: async (url) => {
      probes.push(url);
      return options.presence ?? { listening: true };
    },
    macSignals: async () => (options.signals ? options.signals() : HERE),
    ...(options.recheckMs === undefined ? {} : { recheckMs: options.recheckMs }),
  });
  return { opener, opens, keys, keyed, probes, logs };
}

describe("the opener", () => {
  beforeEach(() => seedRun(db));

  test("opens a pending gate once Lavish shows it listening, and says so on the gate, its item and an event", async () => {
    seedGate("g1", URL_A);
    const r = rig();
    r.opener.offer("g1");
    r.opener.offer("g1");
    await r.opener.idle();
    r.opener.offer("g1");
    await r.opener.idle();
    expect(r.probes).toEqual([URL_A]);
    expect(r.opens).toEqual([{ browser: "Google Chrome", url: URL_A }]);
    expect(gate("g1")).toMatchObject({ open_state: "opened", open_detail: "opened in Google Chrome" });
    expect(gate("g1").open_at).toBeNumber();
    expect(itemLine("g1")).toBe(`design ready for review (g1): Feature (web) ${URL_A} · opened in Google Chrome`);
    expect(events("gate.browser").map((e) => e.kind)).toEqual(["gate.browser_opening", "gate.browser_opened"]);
    expect(events("gate.browser_opening")[0]!.payload).toMatchObject({ gate: "g1", url: URL_A, browser: "Google Chrome" });
  });

  test("a failed open shows on the gate and the item with why; it never claims it opened", async () => {
    seedGate("g1", URL_A);
    const r = rig({ review: { browser: "Missing Browser" }, open: { ok: false, why: "open exited 1: Unable to find application named 'Missing Browser'" } });
    r.opener.offer("g1");
    await r.opener.idle();
    expect(r.opens).toEqual([{ browser: "Missing Browser", url: URL_A }]);
    expect(gate("g1")).toMatchObject({ open_state: "failed", open_detail: "open exited 1: Unable to find application named 'Missing Browser'" });
    expect(itemLine("g1")).toBe(`design ready for review (g1): Feature (web) ${URL_A} · NOT opened (open exited 1: Unable to find application named 'Missing Browser'); relay the URL to open it by hand`);
    expect(itemLine("g1")).not.toContain("opened in");
    expect(events("gate.browser").map((e) => e.kind)).toEqual(["gate.browser_opening", "gate.browser_failed"]);
    // Failed is final: a later offer does not try again.
    r.opener.offer("g1");
    await r.opener.idle();
    expect(r.opens).toHaveLength(1);
  });

  test("a long title or URL gives way so the short item line still ends with the result; the full line keeps it all", async () => {
    const title = "Rework the review page flow so the leader can relay every gate's link without opening the board first";
    const longUrl = `${URL_A}?${"x".repeat(60)}`;
    seedGate("g1", longUrl, "pending", "r1", title);
    seedGate("g2", URL_B, "pending", "r1", title);
    const why = "open exited 1: Unable to find application named 'Missing Browser'";
    const failing = rig({ review: { browser: "Missing Browser" }, open: { ok: false, why } });
    failing.opener.offer("g1");
    await failing.opener.idle();
    const ok = rig();
    ok.opener.offer("g2");
    await ok.opener.idle();
    const rows = db.query("SELECT line, full_line FROM items WHERE kind = 'gate_ready' ORDER BY id").all() as { line: string; full_line: string | null }[];
    const [failed, opened] = rows as [{ line: string; full_line: string | null }, { line: string; full_line: string | null }];
    expect(failed.line.length).toBeLessThanOrEqual(200);
    expect(failed.line.startsWith("design ready for review (g1): Rework")).toBe(true);
    expect(failed.line.endsWith(`… · NOT opened (${why}); relay the URL to open it by hand`)).toBe(true);
    expect(failed.full_line).toBe(`design ready for review (g1): ${title} (web) ${longUrl} · NOT opened (${why}); relay the URL to open it by hand`);
    expect(opened.line.length).toBeLessThanOrEqual(200);
    expect(opened.line.endsWith("… · opened in Google Chrome")).toBe(true);
    expect(opened.full_line).toBe(`design ready for review (g2): ${title} (web) ${URL_B} · opened in Google Chrome`);
  });

  test("presence that never shows listening fails the gate without running open", async () => {
    seedGate("g1", URL_A);
    const r = rig({ presence: { listening: false, why: "Lavish never showed the page listened to in 60 s" } });
    r.opener.offer("g1");
    await r.opener.idle();
    expect(r.opens).toEqual([]);
    expect(gate("g1")).toMatchObject({ open_state: "failed", open_detail: "Lavish never showed the page listened to in 60 s" });
    expect(itemLine("g1")).toContain("· NOT opened (Lavish never showed the page listened to in 60 s); relay the URL to open it by hand");
    expect(events("gate.browser").map((e) => e.kind)).toEqual(["gate.browser_failed"]);
  });

  test("a file:// page opens at once: nothing listens on it", async () => {
    seedGate("g1", "file:///tmp/report/design/design.html");
    const r = rig();
    r.opener.offer("g1");
    await r.opener.idle();
    expect(r.probes).toEqual([]);
    expect(r.opens).toEqual([{ browser: "Google Chrome", url: "file:///tmp/report/design/design.html" }]);
    expect(gate("g1").open_state).toBe("opened");
  });

  test("once per page per run: the same page handed in again is skipped; another page or run opens", async () => {
    seedGate("g1", URL_A);
    const r = rig();
    r.opener.offer("g1");
    await r.opener.idle();
    closeGate("g1");
    seedGate("g2", URL_A);
    r.opener.offer("g2");
    await r.opener.idle();
    expect(gate("g2")).toMatchObject({ open_state: "skipped", open_detail: "already opened for g1" });
    expect(itemLine("g2")).not.toContain("opened in");
    seedGate("g3", URL_B);
    r.opener.offer("g3");
    seedRun(db, "r2", "web-a2");
    seedGate("g4", URL_A, "pending", "r2");
    r.opener.offer("g4");
    await r.opener.idle();
    expect(r.opens.map((o) => o.url)).toEqual([URL_A, URL_B, URL_A]);
    expect(events("gate.browser_skipped")).toHaveLength(1);
  });

  test("a page whose earlier open failed is tried again on the next gate", async () => {
    seedGate("g1", URL_A);
    const failing = rig({ open: { ok: false, why: "open exited 1" } });
    failing.opener.offer("g1");
    await failing.opener.idle();
    closeGate("g1");
    seedGate("g2", URL_A);
    const r = rig();
    r.opener.offer("g2");
    await r.opener.idle();
    expect(gate("g2").open_state).toBe("opened");
  });

  test("off by the setting or the environment: nothing is probed or opened", async () => {
    seedGate("g1", URL_A);
    seedGate("g2", URL_B);
    const bySetting = rig({ review: { open_browser: false } });
    bySetting.opener.offer("g1");
    const byEnv = rig({ mode: { kind: "off", why: "FLOWRYN_NOTIFY=off" } });
    byEnv.opener.offer("g2");
    await Promise.all([bySetting.opener.idle(), byEnv.opener.idle()]);
    expect([...bySetting.probes, ...byEnv.probes, ...bySetting.opens, ...byEnv.opens]).toEqual([]);
    expect(gate("g1")).toMatchObject({ open_state: "off", open_detail: "[review] open_browser = false" });
    expect(gate("g2")).toMatchObject({ open_state: "off", open_detail: "FLOWRYN_NOTIFY=off" });
  });

  test("at most once: a gate claimed by a daemon that died stays opening, and a closed gate is never opened", async () => {
    seedGate("g1", URL_A, "opening");
    seedGate("g2", URL_B);
    closeGate("g2");
    const r = rig();
    r.opener.offer("g1");
    r.opener.offer("g2");
    r.opener.offer("g404");
    await r.opener.idle();
    expect(r.probes).toEqual([]);
    expect(r.opens).toEqual([]);
    expect(gate("g1").open_state).toBe("opening");
    expect(gate("g2").open_state).toBe("pending");
  });

  test("a gate that closes while the opener waits for presence is not opened", async () => {
    seedGate("g1", URL_A);
    let release: (r: PresenceResult) => void = () => {};
    let markWaiting: () => void = () => {};
    const waiting = new Promise<void>((resolve) => (markWaiting = resolve));
    const opens: string[] = [];
    const opener = new ReviewOpener({
      db,
      review: () => DEFAULT_REVIEW,
      mode: () => ({ kind: "open" }),
      log: () => {},
      now: Date.now,
      open: async (_b, url) => {
        opens.push(url);
        return { ok: true };
      },
      presence: () =>
        new Promise((resolve) => {
          release = resolve;
          markWaiting();
        }),
      macSignals: async () => HERE,
    });
    opener.offer("g1");
    // The opener first asks whether you are at the Mac, then waits on presence: close the gate during that wait.
    await waiting;
    closeGate("g1");
    release({ listening: true });
    await opener.idle();
    expect(opens).toEqual([]);
    expect(gate("g1").open_state).toBe("pending");
  });

  test("a stopping daemon leaves a gate that waits for presence pending, for the next one", async () => {
    seedGate("g1", URL_A);
    const opener = new ReviewOpener({
      db,
      review: () => DEFAULT_REVIEW,
      mode: () => ({ kind: "open" }),
      log: () => {},
      now: Date.now,
      open: async () => ({ ok: true }),
      presence: (_url, _ms, signal) => new Promise((resolve) => signal.addEventListener("abort", () => resolve({ listening: false, why: "stopped" }))),
      macSignals: async () => HERE,
    });
    opener.offer("g1");
    opener.stop();
    await opener.idle();
    expect(gate("g1").open_state).toBe("pending");
  });
});

describe("only while you are at the Mac (docs/notes/2026-11-30-open-review-pages-q5.md)", () => {
  beforeEach(() => seedRun(db));

  const IDLE_42M: MacSignals = { idleMs: 42 * 60_000 + 5_000, locked: false, problem: null };
  const LOCKED: MacSignals = { idleMs: 0, locked: true, problem: null };

  function away(by = "human"): void {
    const now = Date.now();
    tx(db, () => startAway(db, { until: now + 3_600_000, words: "at lunch", by, now }));
  }

  function passKeyHash(id: string): string | null {
    return (db.query("SELECT pass_key_hash FROM gates WHERE id = ?1").get(id) as { pass_key_hash: string | null }).pass_key_hash;
  }

  for (const [name, setup, signals, why] of [
    ["flowryn away is on, even with fresh input", () => away(), HERE, "away: flowryn away is on"],
    ["ten minutes and more idle", () => {}, IDLE_42M, "away: idle 42m"],
    ["the screen is locked", () => {}, LOCKED, "screen locked"],
  ] as const) {
    test(`${name}: the gate is deferred with why, on the gate, its item and an event; nothing is probed, opened or keyed`, async () => {
      seedGate("g1", URL_A);
      setup();
      const r = rig({ signals: () => signals });
      r.opener.offer("g1");
      await r.opener.idle();
      r.opener.stop();
      expect(r.probes).toEqual([]);
      expect(r.opens).toEqual([]);
      expect(r.keyed).toEqual([]);
      expect(passKeyHash("g1")).toBeNull();
      expect(gate("g1")).toMatchObject({ open_state: "deferred", open_detail: why });
      expect(itemLine("g1")).toBe(`design ready for review (g1): Feature (web) ${URL_A} · deferred: you are away (${why}); show the page another way (a private claude.ai artifact); it opens here when you are back`);
      expect(events("gate.browser_")).toEqual([{ kind: "gate.browser_deferred", payload: { gate: "g1", url: URL_A, detail: why } }]);
    });
  }

  test("automatic away alone does not defer: it only says you have not typed to the leader", async () => {
    seedGate("g1", URL_A);
    away(AUTO_AWAY_BY);
    const r = rig();
    r.opener.offer("g1");
    await r.opener.idle();
    expect(gate("g1").open_state).toBe("opened");
  });

  test("deferred → opened once you are back: the recheck opens it once, keys it then, and the item says opened", async () => {
    seedGate("g1", URL_A);
    let signals = IDLE_42M;
    const r = rig({ signals: () => signals, recheckMs: 5 });
    r.opener.offer("g1");
    await r.opener.idle();
    // Still away: rechecks write nothing new.
    await Bun.sleep(30);
    await r.opener.idle();
    expect(gate("g1").open_state).toBe("deferred");
    expect(events("gate.browser_").map((e) => e.kind)).toEqual(["gate.browser_deferred"]);
    signals = HERE;
    const deadline = Date.now() + 2_000;
    while (gate("g1").open_state !== "opened" && Date.now() < deadline) await Bun.sleep(5);
    r.opener.offer("g1");
    await Bun.sleep(30);
    await r.opener.idle();
    r.opener.stop();
    expect(r.opens).toEqual([{ browser: "Google Chrome", url: URL_A }]);
    expect(r.keys).toHaveLength(1);
    expect(passKeyHash("g1")).toBe(hashPassKey(r.keys[0]!));
    expect(gate("g1")).toMatchObject({ open_state: "opened", open_detail: "opened in Google Chrome" });
    expect(itemLine("g1")).toBe(`design ready for review (g1): Feature (web) ${URL_A} · opened in Google Chrome`);
    expect(events("gate.browser_").map((e) => e.kind)).toEqual(["gate.browser_deferred", "gate.browser_opening", "gate.browser_opened"]);
  });

  test("a daemon start's offer of a deferred gate goes through the same claim: a second offer never opens it twice", async () => {
    seedGate("g1", URL_A, "deferred");
    const r = rig();
    r.opener.offer("g1");
    r.opener.offer("g1");
    await r.opener.idle();
    r.opener.offer("g1");
    await r.opener.idle();
    expect(r.opens).toHaveLength(1);
    expect(gate("g1").open_state).toBe("opened");
  });

  test("a deferred gate that closes is never opened; one whose setting turns off settles off and its item drops the deferral", async () => {
    seedGate("g1", URL_A);
    seedGate("g2", URL_B);
    let signals = LOCKED;
    let openBrowser = true;
    const opens: string[] = [];
    const opener = new ReviewOpener({
      db,
      review: () => ({ ...DEFAULT_REVIEW, open_browser: openBrowser }),
      mode: () => ({ kind: "open" }),
      log: () => {},
      now: Date.now,
      open: async (_b, url) => {
        opens.push(url);
        return { ok: true };
      },
      presence: async () => ({ listening: true }),
      macSignals: async () => signals,
    });
    opener.offer("g1");
    opener.offer("g2");
    await opener.idle();
    closeGate("g1");
    signals = HERE;
    openBrowser = false;
    opener.recheckDeferred();
    await opener.idle();
    opener.stop();
    expect(opens).toEqual([]);
    expect(gate("g1").open_state).toBe("deferred");
    expect(gate("g2")).toMatchObject({ open_state: "off", open_detail: "[review] open_browser = false" });
    expect(itemLine("g2")).toBe(`design ready for review (g2): Feature (web) ${URL_B}`);
  });

  test("a deferred gate whose page Lavish never shows listening fails, and the item's deferral gives way to the failure", async () => {
    seedGate("g1", URL_A);
    let signals = IDLE_42M;
    const r = rig({ signals: () => signals, presence: { listening: false, why: "Lavish never showed the page listened to in 60 s" } });
    r.opener.offer("g1");
    await r.opener.idle();
    signals = HERE;
    r.opener.recheckDeferred();
    await r.opener.idle();
    r.opener.stop();
    expect(gate("g1").open_state).toBe("failed");
    expect(itemLine("g1")).toBe(`design ready for review (g1): Feature (web) ${URL_A} · NOT opened (Lavish never showed the page listened to in 60 s); relay the URL to open it by hand`);
  });

  test("signals that cannot be read are not evidence of absence: the page opens and the log says why", async () => {
    seedGate("g1", URL_A);
    const r = rig({ signals: () => ({ idleMs: null, locked: null, problem: "idle time unreadable (ioreg exited 127)" }) });
    r.opener.offer("g1");
    await r.opener.idle();
    expect(gate("g1").open_state).toBe("opened");
    expect(r.logs.join("\n")).toContain("cannot tell whether you are at the Mac (idle time unreadable (ioreg exited 127))");
  });

  test("the recorder reads the Mac from <path>.at-mac: absent here, `idle <min>`, `locked`", async () => {
    const path = join(dir, "browser-opens.log");
    expect(recordedMacSignals(path)).toEqual({ idleMs: 0, locked: false, problem: null });
    writeFileSync(`${path}.at-mac`, "idle 42\n");
    expect(recordedMacSignals(path)).toEqual({ idleMs: 42 * 60_000, locked: false, problem: null });
    writeFileSync(`${path}.at-mac`, "locked\n");
    expect(recordedMacSignals(path)).toEqual({ idleMs: 0, locked: true, problem: null });
  });
});

describe("migration 78", () => {
  test("open_state takes deferred, keeps every earlier state, and still refuses others", () => {
    const old = openDb(join(dir, "old.db"));
    try {
      migrate(old, MIGRATIONS.filter((m) => m.version < 78));
      seedRun(old);
      const now = Date.now();
      tx(old, () => {
        old.query("INSERT INTO gates (id, run_id, stage, kind, review_url, state, opened_at, open_state, open_detail) VALUES ('g1', 'r1', 'design', 'review', ?1, 'open', ?2, 'opened', 'opened in Safari')").run(URL_A, now);
        old.query("INSERT INTO gates (id, run_id, stage, kind, state, opened_at) VALUES ('g2', 'r1', 'ship', 'merge', 'open', ?1)").run(now);
      });
      expect(() => old.query("UPDATE gates SET open_state = 'deferred' WHERE id = 'g1'").run()).toThrow();
      expect(migrate(old, MIGRATIONS.filter((m) => m.version <= 78))).toEqual([78]);
      expect(old.query("SELECT id, open_state, open_detail FROM gates ORDER BY id").all()).toEqual([
        { id: "g1", open_state: "opened", open_detail: "opened in Safari" },
        { id: "g2", open_state: null, open_detail: null },
      ]);
      old.query("UPDATE gates SET open_state = 'deferred' WHERE id = 'g1'").run();
      expect(() => old.query("UPDATE gates SET open_state = 'bogus' WHERE id = 'g1'").run()).toThrow();
      expect(old.query("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      old.close();
    }
  });
});

describe("the recorder (FLOWRYN_OPENER=record:<path>)", () => {
  test("records each open instead of spawning, fails while <path>.fail exists, and reads presence from <path>.presence", () => {
    const path = join(dir, "browser-opens.log");
    expect(recordOpen(path, "Google Chrome", URL_A)).toEqual({ ok: true });
    writeFileSync(`${path}.fail`, "open exited 1: Unable to find application named 'Google Chrome'\n");
    expect(recordOpen(path, "Google Chrome", URL_B)).toEqual({ ok: false, why: "open exited 1: Unable to find application named 'Google Chrome'" });
    expect(readFileSync(path, "utf8")).toBe(`Google Chrome\t${URL_A}\nGoogle Chrome\t${URL_B}\n`);
    expect(recordedPresence(path)).toEqual({ listening: true });
    writeFileSync(`${path}.presence`, "waiting\n");
    expect(recordedPresence(path)).toEqual({ listening: false, why: "Lavish never showed the page listened to (waiting)" });
  });

  test("the mode: record, else off under FLOWRYN_NOTIFY=off, else open", () => {
    expect(openerMode({ FLOWRYN_OPENER: "record:/tmp/o.log", FLOWRYN_NOTIFY: "off" })).toEqual({ kind: "record", path: "/tmp/o.log" });
    expect(openerMode({ FLOWRYN_NOTIFY: "off" })).toEqual({ kind: "off", why: "FLOWRYN_NOTIFY=off" });
    expect(openerMode({ FLOWRYN_NOTIFIER: "null" })).toEqual({ kind: "off", why: "FLOWRYN_NOTIFY=off" });
    expect(openerMode({ FLOWRYN_OPENER: "record:" })).toEqual({ kind: "open" });
    expect(openerMode({})).toEqual({ kind: "open" });
    // This process never opens anything.
    expect(openerMode(process.env).kind).not.toBe("open");
  });
});

test("the design and QA skills host pages with --no-open and never trust lavish-axi's opened", () => {
  for (const id of ["flowryn-design", "flowryn-visual-qa"]) {
    const body = STAGE_SKILLS.find((s) => s.name === id)!.body;
    expect(body).toContain("lavish-axi --no-open $FLOWRYN_REPORT_DIR/");
    expect(body).not.toMatch(/`lavish-axi \$FLOWRYN_REPORT_DIR/);
  }
  // Opening the page, and never trusting lavish-axi's opened, is the review gate's own rule, said once in the stage header.
  expect(REVIEW_GATE_TEXT).toContain("Flowryn listens on the page itself and opens it in the user's browser");
  expect(REVIEW_GATE_TEXT).toContain("status: opened is its session, not a browser tab");
});

describe("[review] config", () => {
  function config(toml: string) {
    return parseConfig(toml, "/tmp/fl-home");
  }

  test("slack_names maps a login or org/team to a Slack name; a name that could carry markup is refused (docs/notes/2026-12-16-flowryn-groups-ready-54.md)", () => {
    expect(reviewConfig(config('[review]\nslack_names = { alice = "alice.w", "acme/devops" = "devops-oncall" }\n')).slack_names).toEqual({ alice: "alice.w", "acme/devops": "devops-oncall" });
    expect(() => reviewConfig(config('[review]\nslack_names = { alice = "<!here>" }\n'))).toThrow(/slack_names\.alice must be a Slack name/);
    expect(() => reviewConfig(config('[review]\nslack_names = { "bad login!" = "x" }\n'))).toThrow(/is not a GitHub login/);
    expect(() => reviewConfig(config('[review]\nslack_names = "alice"\n'))).toThrow(/must be a table/);
  });

  test("defaults: open in Google Chrome; a review page's channel alerts after two minutes", () => {
    expect(reviewConfig(config(""))).toEqual({ open_browser: true, browser: "Google Chrome", channel_alert_ms: 120_000, slack_names: {} });
    expect(reviewConfig(config('[review]\nopen_browser = false\nbrowser = "Safari"\nchannel_alert_ms = 0\n'))).toEqual({ open_browser: false, browser: "Safari", channel_alert_ms: 0, slack_names: {} });
  });

  test("channel_alert_ms is a whole number of milliseconds, 0 or more", () => {
    for (const bad of ["-1", "1.5", '"2m"', "true"]) {
      expect(() => reviewConfig(config(`[review]\nchannel_alert_ms = ${bad}\n`))).toThrow(/channel_alert_ms must be a whole number/);
    }
  });

  test("refuses an unknown key, a non-boolean switch and a browser name that is not one", () => {
    for (const bad of ["[review]\nopen = true\n", '[review]\nopen_browser = "yes"\n', '[review]\nbrowser = ""\n', '[review]\nbrowser = "-n"\n', '[review]\nbrowser = "Chrome\\nEvil"\n', `[review]\nbrowser = "${"x".repeat(101)}"\n`, "[review]\nbrowser = 3\n"]) {
      expect(() => reviewConfig(config(bad))).toThrow(/\[review\]/);
    }
  });
});

describe("migration 18", () => {
  test("a review gate open at upgrade is skipped; closed and merge gates have no browser state", () => {
    const old = openDb(join(dir, "old.db"));
    try {
      migrate(old, MIGRATIONS.filter((m) => m.version < 18));
      seedRun(old);
      const now = Date.now();
      tx(old, () => {
        old.query("INSERT INTO gates (id, run_id, stage, kind, review_url, state, opened_at) VALUES ('g1', 'r1', 'design', 'review', ?1, 'open', ?2)").run(URL_A, now);
        old.query("INSERT INTO gates (id, run_id, stage, kind, review_url, state, opened_at, closed_at) VALUES ('g2', 'r1', 'design', 'review', ?1, 'changes', ?2, ?2)").run(URL_A, now);
        old.query("INSERT INTO gates (id, run_id, stage, kind, state, opened_at) VALUES ('g3', 'r1', 'ship', 'merge', 'open', ?1)").run(now);
      });
      expect(migrate(old, MIGRATIONS.filter((m) => m.version <= 18))).toEqual([18]);
      const states = old.query("SELECT id, open_state, open_detail FROM gates ORDER BY id").all();
      expect(states).toEqual([
        { id: "g1", open_state: "skipped", open_detail: "open before Flowryn opened review pages" },
        { id: "g2", open_state: null, open_detail: null },
        { id: "g3", open_state: null, open_detail: null },
      ]);
      expect(() => old.query("UPDATE gates SET open_state = 'bogus' WHERE id = 'g1'").run()).toThrow();
    } finally {
      old.close();
    }
  });
});

describe("Lavish presence over its /events WebSocket", () => {
  /** A stand-in for lavish-axi 0.1.65's event socket: same-origin Origin required, chat-sync then presence. */
  function fakeLavish(presence: string[], gapMs = 20) {
    const origins: (string | null)[] = [];
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req, srv) {
        const origin = req.headers.get("origin");
        origins.push(origin);
        const url = new URL(req.url);
        if (!/^\/events\/[0-9a-f]{16}$/.test(url.pathname)) return new Response("Not Found", { status: 404 });
        if (origin !== `http://127.0.0.1:${srv.port}`) return new Response("Forbidden", { status: 403 });
        return srv.upgrade(req) ? undefined : new Response("upgrade failed", { status: 400 });
      },
      websocket: {
        open(ws) {
          ws.send(JSON.stringify({ type: "chat-sync", data: { chat: [] } }));
          presence.forEach((state, i) => setTimeout(() => ws.send(JSON.stringify({ type: "agent-presence", data: { state } })), i * gapMs));
        },
        message() {},
      },
    });
    return { server, origins, url: `http://127.0.0.1:${server.port}/session/0123456789abcdef` };
  }

  test("waits through waiting until listening, sending the page's own origin", async () => {
    const lavish = fakeLavish(["waiting", "listening"]);
    try {
      const seen = await lavishPresence(lavish.url, 5_000, new AbortController().signal);
      expect(seen).toEqual({ listening: true });
      expect(lavish.origins[0]).toBe(new URL(lavish.url).origin);
    } finally {
      lavish.server.stop(true);
    }
  });

  test("a page Lavish never shows listening fails after the wait, saying so", async () => {
    const lavish = fakeLavish(["waiting"]);
    try {
      const started = Date.now();
      const seen = await lavishPresence(lavish.url, 300, new AbortController().signal);
      expect(seen).toEqual({ listening: false, why: "Lavish never showed the page listened to in 0 s" });
      expect(Date.now() - started).toBeLessThan(3_000);
    } finally {
      lavish.server.stop(true);
    }
  });

  test("no Lavish at the URL: cannot read presence, never opened early", async () => {
    const lavish = fakeLavish([]);
    const url = lavish.url;
    lavish.server.stop(true);
    const seen = await lavishPresence(url, 300, new AbortController().signal);
    expect(seen.listening).toBe(false);
    expect((seen as { why: string }).why).toStartWith("cannot read Lavish presence (");
  });

  test("not a Lavish URL, or a stop: no listening", async () => {
    expect(await lavishPresence("http://127.0.0.1:1/other", 300, new AbortController().signal)).toEqual({ listening: false, why: "cannot read Lavish presence (not a Lavish review URL)" });
    const lavish = fakeLavish(["waiting"]);
    try {
      const abort = new AbortController();
      setTimeout(() => abort.abort(), 50);
      const started = Date.now();
      expect((await lavishPresence(lavish.url, 10_000, abort.signal)).listening).toBe(false);
      expect(Date.now() - started).toBeLessThan(2_000);
    } finally {
      lavish.server.stop(true);
    }
  });
});

describe("one click: the tab's pass key (docs/notes/2026-11-05-one-click-approve-3y.md)", () => {
  beforeEach(() => seedRun(db));

  function hashOf(gateId: string): string | null {
    return (db.query("SELECT pass_key_hash FROM gates WHERE id = ?1").get(gateId) as { pass_key_hash: string | null }).pass_key_hash;
  }

  test("the claim mints a key: only the address handed to open carries it, the gate keeps its hash, events and items never the key", async () => {
    seedGate("g1", URL_A);
    const r = rig();
    r.opener.offer("g1");
    await r.opener.idle();
    expect(r.keys).toHaveLength(1);
    const key = r.keys[0]!;
    expect(hashPassKey(key)).toBe(hashOf("g1")!);
    expect(r.keyed).toEqual(["g1"]);
    expect(events("gate.browser_opening")[0]!.payload).toMatchObject({ url: URL_A, one_click: true });
    const everything = [JSON.stringify(db.query("SELECT * FROM events").all()), JSON.stringify(db.query("SELECT * FROM items").all()), JSON.stringify(db.query("SELECT * FROM gates").all()), ...r.logs].join("\n");
    expect(everything).not.toContain(key);
  });

  test("a resubmitted page reuses the tab: its gate is skipped and takes the tab's hash", async () => {
    seedGate("g1", URL_A);
    const r = rig();
    r.opener.offer("g1");
    await r.opener.idle();
    closeGate("g1");
    seedGate("g2", URL_A);
    r.opener.offer("g2");
    await r.opener.idle();
    expect(gate("g2").open_state).toBe("skipped");
    expect(hashOf("g2")).toBe(hashOf("g1"));
    expect(r.keyed).toEqual(["g1", "g2"]);
    expect(events("gate.browser_skipped")[0]!.payload).toMatchObject({ one_click: true });
    // A spent key is not taken again.
    db.query("UPDATE gates SET pass_key_hash = NULL").run();
    closeGate("g2");
    seedGate("g3", URL_A);
    r.opener.offer("g3");
    await r.opener.idle();
    expect(hashOf("g3")).toBeNull();
    expect(events("gate.browser_skipped")[1]!.payload).toMatchObject({ one_click: false });
  });

  test("a page that is not the daemon's checked copy (a gate from before the copy) gets no key: a script on it could read one", async () => {
    seedGate("g1", URL_A, "pending", "r1", "Feature", null);
    const r = rig();
    r.opener.offer("g1");
    await r.opener.idle();
    expect(gate("g1").open_state).toBe("opened");
    expect(r.keys).toEqual([]);
    expect(hashOf("g1")).toBeNull();
    expect(events("gate.browser_opening")[0]!.payload).toMatchObject({ one_click: false });
  });

  test("the copy's tab is probed, opened and keyed only at the URL lavish-axi printed, never the host and port the worker named", async () => {
    const workerUrl = "http://127.0.0.1:9999/session/0123456789abcdef";
    seedGate("g1", workerUrl, "pending", "r1", "Feature", "/r/design/design.html", URL_A);
    const r = rig();
    r.opener.offer("g1");
    await r.opener.idle();
    expect(gate("g1").open_state).toBe("opened");
    expect(r.probes).toEqual([URL_A]);
    expect(r.opens.map((o) => o.url)).toEqual([URL_A]);
    expect(r.keys).toHaveLength(1);
    expect(events("gate.page_hosted")[0]!.payload).toMatchObject({ gate: "g1", url: URL_A, was: workerUrl });
    expect(events("gate.browser_opening")[0]!.payload).toMatchObject({ url: URL_A, one_click: true });
    expect(itemLine("g1")).toBe(`design ready for review (g1): Feature (web) ${URL_A} · opened in Google Chrome`);
    expect(itemLine("g1")).not.toContain(":9999");
  });

  test("a copy the daemon never hosted opens nothing and gets no key", async () => {
    seedGate("g1", URL_A, "pending", "r1", "Feature", "/r/design/design.html", null);
    const r = rig();
    r.opener.offer("g1");
    await r.opener.idle();
    expect(gate("g1").open_state).toBe("failed");
    expect(r.probes).toEqual([]);
    expect(r.opens).toEqual([]);
    expect(hashOf("g1")).toBeNull();
  });

  test("a file:// page gets no key, and a failed open never shows the key in why", async () => {
    seedGate("g1", "file:///tmp/page.html");
    const r = rig();
    r.opener.offer("g1");
    await r.opener.idle();
    expect(r.keys).toEqual([]);
    expect(hashOf("g1")).toBeNull();
    seedGate("g2", URL_B);
    const failing = rig({ open: (url) => ({ ok: false, why: `cannot open ${url}` }) });
    failing.opener.offer("g2");
    await failing.opener.idle();
    const key = failing.keys[0]!;
    expect(gate("g2").open_detail).toContain("****");
    expect(JSON.stringify(db.query("SELECT * FROM events").all()) + JSON.stringify(db.query("SELECT * FROM items").all()) + failing.logs.join("\n")).not.toContain(key);
  });
});
