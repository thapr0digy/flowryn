import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tx, type Db } from "../../src/db/db.ts";
import { ANSWER_MARK, encodeSend } from "../../src/lavish/poll-output.ts";
import { LavishPoller } from "../../src/lavish/poller.ts";
import { parseGateQuestions } from "../../src/lavish/questions.ts";
import { WIDGET_FILE } from "../../src/lavish/widget.ts";
import { lavishAnswer } from "../../src/lifecycle/decision-verbs.ts";
import { openGateQuestions } from "../../src/lifecycle/gate-questions.ts";
import { getRun } from "../../src/lifecycle/runs.ts";
import { HUMAN_CHANNELS, PAGE_CODE_MINTS, PAGE_CODE_TRIES, PAGE_CODE_TTL_MS, PageCodeStore } from "../../src/policy/approvals.ts";
import { passFromPage } from "../../src/policy/page-pass.ts";
import { keyedUrl, mintPassKey, PASS_KEY_LENGTH, passKeyMatches } from "../../src/policy/pass-key.ts";
import { makeHome, seedRun, waitUntil, type TestHome } from "../helpers/harness.ts";

/**
 * Passing a review gate from its page with the pass code sent to your
 * notifications (docs/notes/2026-10-30-pass-a-review-c6.md): the code store,
 * the pass with every rule of a gate pass, and the poller's side (mint and
 * send on a pass without a code, pass with the right one, today's request
 * for the leader otherwise), never writing the code anywhere a worker reads.
 */

let h: TestHome;
let db: Db;
let page: string;
let runId: string;
let taskId: string;
const NOW = 1_000_000;
const HEAD = "abc123";

const QUESTIONS = {
  questions: [{ key: "store", kind: "single", question: "Where?", options: [{ label: "db", consequence: "tokens survive restarts" }, { label: "file", consequence: "no migration; two daemons race" }], recommend: "db", recommended_downside: "a migration first", blocks: "which store the cache writes to" }],
  decided: [],
};

beforeEach(() => {
  h = makeHome();
  const seeded = seedRun(h);
  runId = seeded.runId;
  taskId = seeded.taskId;
  db = h.db();
  mkdirSync(join(h.dataDir, taskId, "design"), { recursive: true });
  page = join(realpathSync(join(h.dataDir, taskId)), "design", "design.html");
  writeFileSync(page, `<html data-lavish-live-reload-root><body><section id="flowryn-questions"></section><script src="${WIDGET_FILE}"></script></body></html>`);
  db.query("UPDATE runs SET workflow = 'feature', stage = 'design', stage_state = 'review' WHERE id = ?1").run(runId);
  db.query("INSERT INTO gates (id, run_id, stage, kind, review_url, page_path, state, opened_at) VALUES ('g1', ?1, 'design', 'review', 'http://127.0.0.1:4387/session/x', ?2, 'open', ?3)").run(runId, page, NOW);
  tx(db, () => openGateQuestions(db, getRun(db, runId)!, { id: "g1", stage: "design", review_url: null }, page, parseGateQuestions(JSON.stringify(QUESTIONS)), true, NOW));
});
afterEach(() => {
  db.close();
  h.cleanup();
});

function answerAll(): void {
  tx(db, () => lavishAnswer({ db, now: () => NOW }, { gate: "g1", decision: "q1", choice: ["db"], note: null }));
}

function gateState(): string {
  return (db.query("SELECT state FROM gates WHERE id = 'g1'").get() as { state: string }).state;
}

describe("the page code store", () => {
  test("a code is 4 letters, used once, and checked against the HEAD it was minted for", () => {
    const codes = new PageCodeStore();
    const minted = codes.mint("g1", HEAD, NOW)!;
    expect(minted.code).toMatch(/^[A-HJ-NP-Z]{4}$/);
    expect(codes.check("g1", minted.code.toLowerCase(), HEAD, NOW + 1)).toBe("ok");
    expect(codes.check("g1", minted.code, HEAD, NOW + 2)).toBe("none");
    const again = codes.mint("g1", HEAD, NOW)!;
    expect(codes.check("g1", again.code, "def456", NOW + 1)).toBe("moved");
    expect(codes.check("g1", again.code, HEAD, NOW + 2)).toBe("none");
  });

  test("it expires after its TTL, and the third wrong try voids it", () => {
    const codes = new PageCodeStore();
    const late = codes.mint("g1", HEAD, NOW)!;
    expect(codes.check("g1", late.code, HEAD, NOW + PAGE_CODE_TTL_MS)).toBe("expired");
    const right = codes.mint("g1", HEAD, NOW)!.code;
    const wrong = right === "AAAA" ? "BBBB" : "AAAA";
    for (let i = 1; i < PAGE_CODE_TRIES; i++) expect(codes.check("g1", wrong, HEAD, NOW)).toBe("wrong");
    expect(codes.check("g1", wrong, HEAD, NOW)).toBe("voided");
    expect(codes.check("g1", right, HEAD, NOW)).toBe("none");
  });

  test("a new code never buys more guesses: the wrong tries count per gate, and a spent gate's next wrong try voids its code", () => {
    const codes = new PageCodeStore();
    const first = codes.mint("g1", HEAD, NOW)!.code;
    const wrongFor = (code: string) => (code === "AAAA" ? "BBBB" : "AAAA");
    for (let i = 1; i < PAGE_CODE_TRIES; i++) expect(codes.check("g1", wrongFor(first), HEAD, NOW)).toBe("wrong");
    const second = codes.mint("g1", HEAD, NOW)!.code;
    expect(codes.check("g1", wrongFor(second), HEAD, NOW)).toBe("voided");
    expect(codes.check("g1", second, HEAD, NOW)).toBe("none");
    const third = codes.mint("g1", HEAD, NOW)!.code;
    expect(codes.check("g1", wrongFor(third), HEAD, NOW)).toBe("voided");
    // Another gate keeps its own count.
    const other = codes.mint("g2", HEAD, NOW)!.code;
    expect(codes.check("g2", wrongFor(other), HEAD, NOW)).toBe("wrong");
  });

  test(`a gate mints at most ${PAGE_CODE_MINTS} codes; after that none, and the last one is gone`, () => {
    const codes = new PageCodeStore();
    for (let i = 0; i < PAGE_CODE_MINTS; i++) expect(codes.mint("g1", HEAD, NOW)).not.toBeNull();
    expect(codes.has("g1", NOW)).toBe(true);
    expect(codes.mint("g1", HEAD, NOW)).toBeNull();
    expect(codes.has("g1", NOW)).toBe(false);
    // Dropping a code (none reached you) does not give the mints back.
    codes.drop("g1");
    expect(codes.mint("g1", HEAD, NOW)).toBeNull();
    expect(codes.mint("g2", HEAD, NOW)).not.toBeNull();
  });

  test("page is a human channel, and the approvals table takes it", () => {
    expect(HUMAN_CHANNELS).toContain("page");
    expect(() => db.query("INSERT INTO approvals (id, task_id, pr_url, head_sha, channel, actor, action, created_at, expires_at) VALUES ('ax', 't', 'gate:g1', 'h', 'page', 'me', 'gate', 1, 2)").run()).not.toThrow();
    expect(() => db.query("INSERT INTO approvals (id, task_id, pr_url, head_sha, channel, actor, action, created_at, expires_at) VALUES ('ay', 't', 'gate:g1', 'h', 'lavish', 'me', 'gate', 1, 2)").run()).toThrow(/CHECK/);
  });
});

describe("passing from the page", () => {
  test("the right code passes the gate with channel page, bound to the HEAD, the approval used once", () => {
    answerAll();
    const codes = new PageCodeStore();
    const { code } = codes.mint("g1", HEAD, NOW)!;
    const result = tx(db, () => passFromPage(db, codes, "g1", { code: code }, HEAD, NOW + 5));
    expect(result.outcome).toBe("passed");
    expect(gateState()).toBe("passed");
    expect(db.query("SELECT channel, head_sha, pr_url, action, consumed_at IS NOT NULL AS used FROM approvals").all()).toEqual([{ channel: "page", head_sha: HEAD, pr_url: "gate:g1", action: "gate", used: 1 }]);
    expect(db.query("SELECT stage FROM runs WHERE id = ?1").get(runId)).toEqual({ stage: "build" });
    // Single use: the same code again finds the gate closed.
    expect(tx(db, () => passFromPage(db, codes, "g1", { code: code }, HEAD, NOW + 6)).outcome).toBe("late");
  });

  test("an open question refuses, and drops the code that came with it", () => {
    const codes = new PageCodeStore();
    const { code } = codes.mint("g1", HEAD, NOW)!;
    expect(tx(db, () => passFromPage(db, codes, "g1", { code: code }, HEAD, NOW))).toEqual({ outcome: "questions_open", open: ["q1"] });
    expect(codes.has("g1", NOW)).toBe(false);
    expect(gateState()).toBe("open");
  });

  test("a draft page that no longer shows its draft refuses, and drops the code that came with it", () => {
    answerAll();
    db.query("UPDATE gates SET draft_page = ?2 WHERE id = ?1").run("g1", "0".repeat(64));
    const codes = new PageCodeStore();
    const { code } = codes.mint("g1", HEAD, NOW)!;
    expect(tx(db, () => passFromPage(db, codes, "g1", { code: code }, HEAD, NOW))).toEqual({ outcome: "draft_changed", task: taskId });
    expect(codes.has("g1", NOW)).toBe(false);
    expect(gateState()).toBe("open");
  });

  test("a guessed, moved, expired or missing code never passes, and the event names the outcome, never the code", () => {
    answerAll();
    const codes = new PageCodeStore();
    const { code } = codes.mint("g1", HEAD, NOW)!;
    const guess = code === "ZZZZ" ? "YYYY" : "ZZZZ";
    expect(tx(db, () => passFromPage(db, codes, "g1", { code: guess }, HEAD, NOW)).outcome).toBe("wrong");
    expect(tx(db, () => passFromPage(db, codes, "g1", { code: code }, "def456", NOW)).outcome).toBe("moved");
    expect(tx(db, () => passFromPage(db, codes, "g1", { code: code }, HEAD, NOW)).outcome).toBe("none");
    const late = codes.mint("g1", HEAD, NOW)!.code;
    expect(tx(db, () => passFromPage(db, codes, "g1", { code: late }, HEAD, NOW + PAGE_CODE_TTL_MS)).outcome).toBe("expired");
    expect(gateState()).toBe("open");
    expect(db.query("SELECT COUNT(*) AS n FROM approvals").get()).toEqual({ n: 0 });
    const payloads = (db.query("SELECT payload FROM events WHERE kind = 'gate.page_pass_refused' ORDER BY seq").all() as { payload: string }[]).map((e) => JSON.parse(e.payload).why);
    expect(payloads).toEqual(["wrong", "moved", "none", "expired"]);
    const all = JSON.stringify(db.query("SELECT payload FROM events").all());
    expect(all).not.toContain(code);
    expect(all).not.toContain(late);
  });

  test("changes void it: the gate closes, and a code for it never passes another", () => {
    answerAll();
    const codes = new PageCodeStore();
    const { code } = codes.mint("g1", HEAD, NOW)!;
    db.query("UPDATE gates SET state = 'changes' WHERE id = 'g1'").run();
    expect(tx(db, () => passFromPage(db, codes, "g1", { code: code }, HEAD, NOW)).outcome).toBe("late");
    db.query("INSERT INTO gates (id, run_id, stage, kind, state, opened_at) VALUES ('g2', ?1, 'design', 'review', 'open', ?2)").run(runId, NOW + 1);
    expect(tx(db, () => passFromPage(db, codes, "g2", { code: code }, HEAD, NOW)).outcome).toBe("none");
  });
});

/** A lavish-axi stand-in whose first poll prints `output`, and each later one waits. */
function scriptedLavish(output: string): string {
  const out = join(h.home, "poll.out");
  writeFileSync(out, output);
  const bin = join(h.home, "scripted-lavish");
  writeFileSync(bin, `#!/bin/sh\nif [ "$1" = poll ] && [ -f ${JSON.stringify(out)} ]; then cat ${JSON.stringify(out)}; rm -f ${JSON.stringify(out)}; exit 0; fi\necho "$@" >> ${JSON.stringify(join(h.home, "calls.log"))}\nsleep 30\n`);
  chmodSync(bin, 0o755);
  return bin;
}

/** One poll's output: a pass Send per code (null: none typed), the first carrying the answer. */
function sendOutput(...codes: (string | null)[]): string {
  const sends = (codes.length > 0 ? codes : [null]).map((code, i) => encodeSend({ gate: "g1", comment: null, pass: true, code }, i === 0 ? [{ decision: "q1", choice: ["db"], note: null }] : []));
  const prompts = sends.map((token, i) => `  - prompt: "Answers ${i}\\n${ANSWER_MARK} ${token}"\n`).join("");
  return `session:\n  status: feedback\nprompts[${sends.length}]:\n${prompts}`;
}

interface Sent {
  gate: string;
  title: string;
  text: string;
}

function pollerWith(output: string, codes: PageCodeStore, opts: { reach?: string[]; held?: Promise<void> } = {}) {
  const logs: string[] = [];
  const sent: Sent[] = [];
  const passed: string[] = [];
  const bin = scriptedLavish(output);
  const poller = new LavishPoller({
    db,
    lavish: () => bin,
    log: (m) => logs.push(m),
    now: () => NOW,
    pagePass: {
      codes,
      head: async () => HEAD,
      sendCode: async (gate, title, text) => {
        sent.push({ gate, title, text });
        await opts.held;
        return opts.reach ?? ["macos"];
      },
      passed: (run) => passed.push(run),
    },
  });
  return { poller, logs, sent, passed };
}

/** Everything a worker could read after the poll: the database, the notes and the widget beside the page, the log. */
function readable(logs: string[]): string {
  const dir = join(page, "..");
  const files = readdirSync(dir).map((f) => readFileSync(join(dir, f), "utf8"));
  const rows = ["events", "items", "approvals", "notifications", "gates"].map((t) => JSON.stringify(db.query(`SELECT * FROM ${t}`).all()));
  return [...files, ...rows, ...logs].join("\n");
}

describe("the poller's side", () => {
  test("a pass without a code opens the leader's request and sends a fresh code, which is written nowhere a worker reads", async () => {
    const codes = new PageCodeStore();
    const p = pollerWith(sendOutput(null), codes);
    try {
      p.poller.pass();
      await waitUntil(() => p.logs.some((l) => l.includes("pass code sent")), 5_000, "the code sent");
    } finally {
      p.poller.stop();
    }
    expect(p.sent).toHaveLength(1);
    expect(p.sent[0]!.title).toBe("Flowryn pass code");
    const code = /^Type ([A-Z]{4}) on the review page/.exec(p.sent[0]!.text)![1]!;
    expect(p.sent[0]!.text).toContain(`Type ${code} on the review page to pass the design review of ${taskId}`);
    expect(codes.has("g1", NOW)).toBe(true);
    expect(db.query("SELECT COUNT(*) AS n FROM items WHERE kind = 'pass_requested' AND state = 'open'").get()).toEqual({ n: 1 });
    expect(JSON.parse((db.query("SELECT payload FROM events WHERE kind = 'gate.pass_code_sent'").get() as { payload: string }).payload)).toEqual({ gate: "g1", channels: ["macos"] });
    expect(readable(p.logs)).not.toContain(code);
    expect(gateState()).toBe("open");
  });

  test("one batch mints one code: a worker cannot queue fresh codes between guesses, and the guesses never pass", async () => {
    const codes = new PageCodeStore();
    const p = pollerWith(sendOutput(null, "AAAA", "BBBB", "CCCC", null, "DDDD", "EEEE", null, "FFFF"), codes);
    try {
      p.poller.pass();
      await waitUntil(() => p.logs.some((l) => l.includes("pass code sent")), 5_000, "the code sent");
    } finally {
      p.poller.stop();
    }
    expect(gateState()).toBe("open");
    expect(p.sent).toHaveLength(1);
    expect(db.query("SELECT COUNT(*) AS n FROM approvals").get()).toEqual({ n: 0 });
    const refused = (db.query("SELECT payload FROM events WHERE kind = 'gate.page_pass_refused' ORDER BY seq").all() as { payload: string }[]).map((e) => JSON.parse(e.payload).why);
    expect(refused).toEqual(["wrong", "wrong", "voided", "none", "none", "none"]);
  });

  test("the page's reply waits for the code send: no poll starts for the gate until it is queued, then the next poll carries it", async () => {
    const codes = new PageCodeStore();
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const p = pollerWith(sendOutput(null), codes, { held });
    const calls = join(h.home, "calls.log");
    try {
      p.poller.pass();
      await waitUntil(() => p.sent.length === 1, 5_000, "the send started");
      p.poller.pass();
      await Bun.sleep(200);
      expect(existsSync(calls)).toBe(false);
      release();
      await waitUntil(() => existsSync(calls) && readFileSync(calls, "utf8").includes("A pass code went to your notifications"), 5_000, "the reply on the next poll");
    } finally {
      release();
      p.poller.stop();
    }
    expect(readFileSync(calls, "utf8").trim().split("\n")).toHaveLength(1);
  });

  test("a code no channel reached is dropped, and the page hears the leader confirms instead", async () => {
    const codes = new PageCodeStore();
    const p = pollerWith(sendOutput(null), codes, { reach: [] });
    try {
      p.poller.pass();
      await waitUntil(() => p.logs.some((l) => l.includes("pass code not sent")), 5_000, "the send tried");
      await waitUntil(() => existsSync(join(h.home, "calls.log")) && readFileSync(join(h.home, "calls.log"), "utf8").includes("no pass code could be sent"), 5_000, "the reply");
    } finally {
      p.poller.stop();
    }
    expect(codes.has("g1", NOW)).toBe(false);
  });

  test("the right code passes the gate (channel page) and tells the daemon; the page hears the next stage started", async () => {
    const codes = new PageCodeStore();
    const { code } = codes.mint("g1", HEAD, NOW)!;
    const p = pollerWith(sendOutput(code.toLowerCase()), codes);
    try {
      p.poller.pass();
      await waitUntil(() => gateState() === "passed", 5_000, "the gate passed");
    } finally {
      p.poller.stop();
    }
    expect(db.query("SELECT channel FROM approvals").all()).toEqual([{ channel: "page" }]);
    expect(p.passed).toEqual([runId]);
    expect(p.sent).toEqual([]);
    expect(db.query("SELECT COUNT(*) AS n FROM items WHERE kind = 'pass_requested'").get()).toEqual({ n: 0 });
    expect(p.logs.some((l) => l.includes("pass page passed"))).toBe(true);
  });

  test("a draft page changed under its review refuses the pass, keeps the Send's answers and tells the page why", async () => {
    db.query("UPDATE gates SET draft_page = ?2 WHERE id = ?1").run("g1", "0".repeat(64));
    const codes = new PageCodeStore();
    const { code } = codes.mint("g1", HEAD, NOW)!;
    const p = pollerWith(sendOutput(code), codes);
    const calls = join(h.home, "calls.log");
    try {
      p.poller.pass();
      await waitUntil(() => existsSync(calls) && readFileSync(calls, "utf8").includes("no longer shows the draft"), 5_000, "the reply on the next poll");
    } finally {
      p.poller.stop();
    }
    expect(gateState()).toBe("open");
    expect(db.query("SELECT state FROM decisions WHERE id = 'q1'").get()).toEqual({ state: "answered" });
    expect(readFileSync(calls, "utf8")).toContain(`flowryn gate changes ${taskId}`);
    expect(db.query("SELECT COUNT(*) AS n FROM approvals").get()).toEqual({ n: 0 });
    expect(db.query("SELECT COUNT(*) AS n FROM items WHERE kind = 'pass_requested'").get()).toEqual({ n: 0 });
    expect(codes.has("g1", NOW)).toBe(false);
  });

  test("a wrong code falls back to today's request for the leader; the gate stays open", async () => {
    const codes = new PageCodeStore();
    const { code } = codes.mint("g1", HEAD, NOW)!;
    const p = pollerWith(sendOutput(code === "QQQQ" ? "RRRR" : "QQQQ"), codes);
    try {
      p.poller.pass();
      await waitUntil(() => p.logs.some((l) => l.includes("pass page wrong")), 5_000, "the poll recorded");
    } finally {
      p.poller.stop();
    }
    expect(gateState()).toBe("open");
    expect(db.query("SELECT COUNT(*) AS n FROM items WHERE kind = 'pass_requested' AND state = 'open'").get()).toEqual({ n: 1 });
    expect(codes.has("g1", NOW)).toBe(true);
    expect(p.sent).toEqual([]);
  });

  test("without the page pass wired in, a pass is only the request, as before", async () => {
    const logs: string[] = [];
    const bin = scriptedLavish(sendOutput("ABCD"));
    const poller = new LavishPoller({ db, lavish: () => bin, log: (m) => logs.push(m), now: () => NOW });
    try {
      poller.pass();
      await waitUntil(() => logs.some((l) => l.startsWith("lavish: gate g1:")), 5_000, "the poll recorded");
    } finally {
      poller.stop();
    }
    expect(gateState()).toBe("open");
    expect(logs.some((l) => l.includes("pass requested"))).toBe(true);
  });
});

describe("one click: the tab's pass key (docs/notes/2026-11-05-one-click-approve-3y.md)", () => {
  let key: string;
  beforeEach(() => {
    const minted = mintPassKey();
    key = minted.key;
    db.query("UPDATE gates SET pass_key_hash = ?2, pass_head = ?3 WHERE id = ?1").run("g1", minted.hash, HEAD);
  });

  function hash(): string | null {
    return (db.query("SELECT pass_key_hash FROM gates WHERE id = 'g1'").get() as { pass_key_hash: string | null }).pass_key_hash;
  }
  const otherKey = () => mintPassKey().key;

  test("the tab's key passes the gate with channel page, bound to the HEAD, the approval used once, and the key spent", () => {
    answerAll();
    const codes = new PageCodeStore();
    const result = tx(db, () => passFromPage(db, codes, "g1", { key }, HEAD, NOW + 5));
    expect(result.outcome).toBe("passed");
    expect(gateState()).toBe("passed");
    expect(db.query("SELECT channel, head_sha, pr_url, action, consumed_at IS NOT NULL AS used FROM approvals").all()).toEqual([{ channel: "page", head_sha: HEAD, pr_url: "gate:g1", action: "gate", used: 1 }]);
    expect(db.query("SELECT stage FROM runs WHERE id = ?1").get(runId)).toEqual({ stage: "build" });
    expect(hash()).toBeNull();
    expect(db.query("SELECT payload FROM events WHERE kind = 'gate.pass_key_spent'").all()).toEqual([{ payload: JSON.stringify({ gate: "g1", why: "passed" }) }]);
  });

  test("a replayed click finds the gate closed and passes nothing", () => {
    answerAll();
    const codes = new PageCodeStore();
    expect(tx(db, () => passFromPage(db, codes, "g1", { key }, HEAD, NOW)).outcome).toBe("passed");
    expect(tx(db, () => passFromPage(db, codes, "g1", { key }, HEAD, NOW + 1)).outcome).toBe("late");
    expect(db.query("SELECT COUNT(*) AS n FROM approvals").get()).toEqual({ n: 1 });
  });

  test("a worker's key (any other) is refused, spends nothing, and no record names it", () => {
    answerAll();
    const codes = new PageCodeStore();
    const guess = otherKey();
    for (const tried of [guess, "", "x".repeat(43), key.slice(0, 42)]) expect(tx(db, () => passFromPage(db, codes, "g1", { key: tried }, HEAD, NOW)).outcome).toBe("wrong_key");
    expect(gateState()).toBe("open");
    expect(hash()).not.toBeNull();
    expect(db.query("SELECT COUNT(*) AS n FROM approvals").get()).toEqual({ n: 0 });
    const all = JSON.stringify(db.query("SELECT kind, payload FROM events").all());
    expect(all).not.toContain(guess);
    expect(all).not.toContain(key);
    // The right key still passes afterwards: a worker cannot spoil your button.
    expect(tx(db, () => passFromPage(db, codes, "g1", { key }, HEAD, NOW)).outcome).toBe("passed");
  });

  test("a stale HEAD (the work moved since the review opened) refuses and spends the key; the next click has none", () => {
    answerAll();
    const codes = new PageCodeStore();
    expect(tx(db, () => passFromPage(db, codes, "g1", { key }, "def456", NOW)).outcome).toBe("key_moved");
    expect(gateState()).toBe("open");
    expect(hash()).toBeNull();
    expect(tx(db, () => passFromPage(db, codes, "g1", { key }, HEAD, NOW)).outcome).toBe("no_key");
    expect(db.query("SELECT COUNT(*) AS n FROM approvals").get()).toEqual({ n: 0 });
    const refused = (db.query("SELECT payload FROM events WHERE kind = 'gate.page_pass_refused' ORDER BY seq").all() as { payload: string }[]).map((e) => JSON.parse(e.payload).why);
    expect(refused).toEqual(["key_moved", "no_key"]);
  });

  test("a closed gate refuses and spends the key on every gate of the tab", () => {
    answerAll();
    db.query("INSERT INTO gates (id, run_id, stage, kind, review_url, state, opened_at, pass_key_hash) VALUES ('g0', ?1, 'design', 'review', 'http://127.0.0.1:4387/session/x', 'changes', ?2, ?3)").run(runId, NOW - 1, hash());
    db.query("UPDATE gates SET state = 'changes' WHERE id = 'g1'").run();
    expect(tx(db, () => passFromPage(db, new PageCodeStore(), "g1", { key }, HEAD, NOW)).outcome).toBe("late");
    expect(db.query("SELECT COUNT(*) AS n FROM gates WHERE pass_key_hash IS NOT NULL").get()).toEqual({ n: 0 });
  });

  test("an open question refuses, and the key that came with it is spent", () => {
    const codes = new PageCodeStore();
    expect(tx(db, () => passFromPage(db, codes, "g1", { key }, HEAD, NOW))).toEqual({ outcome: "questions_open", open: ["q1"] });
    expect(hash()).toBeNull();
    expect(gateState()).toBe("open");
  });

  test("the key helpers: a 43-character key, its SHA-256 kept, matched in constant time, appended as the query", () => {
    const minted = mintPassKey();
    expect(minted.key).toHaveLength(PASS_KEY_LENGTH);
    expect(passKeyMatches(minted.hash, minted.key)).toBe(true);
    expect(passKeyMatches(minted.hash, otherKey())).toBe(false);
    expect(passKeyMatches(null, minted.key)).toBe(false);
    expect(keyedUrl("http://127.0.0.1:4387/session/0123456789abcdef", minted.key)).toBe(`http://127.0.0.1:4387/session/0123456789abcdef?flowryn_pass=${minted.key}`);
  });

  /** One poll's output: a pass Send carrying `sendKey` (with the answer), and an annotation, so the raw output lands in the notes. */
  function keyedOutput(sendKey: string | null): string {
    const token = encodeSend({ gate: "g1", comment: null, pass: true, key: sendKey }, [{ decision: "q1", choice: ["db"], note: null }]);
    return `session:\n  status: feedback\nprompts[2]:\n  - prompt: "Approve\\n${ANSWER_MARK} ${token}"\n  - prompt: Nice diagram\n`;
  }

  test("the poller: one click passes, tells the daemon, and the key is nowhere a worker reads", async () => {
    const codes = new PageCodeStore();
    const p = pollerWith(keyedOutput(key), codes);
    const calls = join(h.home, "calls.log");
    try {
      p.poller.pass();
      await waitUntil(() => gateState() === "passed", 5_000, "the gate passed");
    } finally {
      p.poller.stop();
    }
    expect(db.query("SELECT channel FROM approvals").all()).toEqual([{ channel: "page" }]);
    expect(p.passed).toEqual([runId]);
    expect(p.sent).toEqual([]);
    expect(db.query("SELECT COUNT(*) AS n FROM items WHERE kind = 'pass_requested'").get()).toEqual({ n: 0 });
    expect(readable(p.logs)).not.toContain(key);
    expect(readable(p.logs)).not.toContain(encodeSend({ gate: "g1", comment: null, pass: true, key }, [{ decision: "q1", choice: ["db"], note: null }]));
    if (existsSync(calls)) expect(readFileSync(calls, "utf8")).not.toContain(key);
  });

  test("the poller: a worker's Send without the key is never a pass; it asks the leader and a code goes to you", async () => {
    const codes = new PageCodeStore();
    const p = pollerWith(keyedOutput(null), codes);
    try {
      p.poller.pass();
      await waitUntil(() => p.logs.some((l) => l.includes("pass code sent")), 5_000, "the code sent");
    } finally {
      p.poller.stop();
    }
    expect(gateState()).toBe("open");
    expect(db.query("SELECT COUNT(*) AS n FROM approvals").get()).toEqual({ n: 0 });
    expect(db.query("SELECT COUNT(*) AS n FROM items WHERE kind = 'pass_requested' AND state = 'open'").get()).toEqual({ n: 1 });
  });

  test("the poller: a worker's guessed key is refused, asks the leader, and sends you no code", async () => {
    const codes = new PageCodeStore();
    const p = pollerWith(keyedOutput(otherKey()), codes);
    try {
      p.poller.pass();
      await waitUntil(() => p.logs.some((l) => l.includes("pass page wrong_key")), 5_000, "the poll recorded");
    } finally {
      p.poller.stop();
    }
    expect(gateState()).toBe("open");
    expect(hash()).not.toBeNull();
    expect(p.sent).toEqual([]);
    expect(db.query("SELECT COUNT(*) AS n FROM items WHERE kind = 'pass_requested' AND state = 'open'").get()).toEqual({ n: 1 });
  });

  test("the poller: moved work spends the key and falls back to a code sent to you", async () => {
    db.query("UPDATE gates SET pass_head = 'old999' WHERE id = 'g1'").run();
    const codes = new PageCodeStore();
    const p = pollerWith(keyedOutput(key), codes);
    const calls = join(h.home, "calls.log");
    try {
      p.poller.pass();
      await waitUntil(() => existsSync(calls) && readFileSync(calls, "utf8").includes("one click no longer covers it"), 5_000, "the reply");
    } finally {
      p.poller.stop();
    }
    expect(gateState()).toBe("open");
    expect(hash()).toBeNull();
    expect(p.sent).toHaveLength(1);
    expect(readFileSync(calls, "utf8")).toContain("A pass code went to your notifications");
  });

  test("the poller: a design page changed under its review refuses the click with no leader request and no code, as a typed code is", async () => {
    db.query("UPDATE gates SET spec_path = ?2, spec_digest = ?3, page_digest = ?3 WHERE id = ?1").run("g1", join(h.home, "no-spec.md"), "0".repeat(64));
    const codes = new PageCodeStore();
    const p = pollerWith(keyedOutput(key), codes);
    const calls = join(h.home, "calls.log");
    try {
      p.poller.pass();
      await waitUntil(() => existsSync(calls) && readFileSync(calls, "utf8").includes("the design page or its build spec changed"), 5_000, "the reply");
    } finally {
      p.poller.stop();
    }
    expect(gateState()).toBe("open");
    expect(p.sent).toEqual([]);
    expect(codes.has("g1", NOW)).toBe(false);
    expect(db.query("SELECT COUNT(*) AS n FROM items WHERE kind = 'pass_requested'").get()).toEqual({ n: 0 });
    expect(db.query("SELECT COUNT(*) AS n FROM approvals").get()).toEqual({ n: 0 });
  });
});
