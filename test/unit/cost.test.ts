import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { composeBriefing, composeReturnBrief } from "../../src/attention/briefing.ts";
import { parseConfig, type FlowrynConfig } from "../../src/config/config.ts";
import { tx, type Db } from "../../src/db/db.ts";
import { appendEvent } from "../../src/db/events.ts";
import { localDate } from "../../src/lifecycle/dates.ts";
import { SEES_ALL } from "../../src/leader/scope.ts";
import { priceOf, usdByKind, sumTokens } from "../../src/cost/prices.ts";
import { buildReport, mainDriver, readSessions, sessionShares, stageAt, wakesOf, WAKE_GAP_MS, zeroDrivers } from "../../src/cost/report.ts";
import { CAP_LIFTED_KIND, capped, TASK_CAPPED_KIND } from "../../src/cost/cap.ts";
import { costSources } from "../../src/cost/sources.ts";
import { mergeResponse, parseResponseLine, TranscriptReader, waitKindOf, type ModelResponse } from "../../src/cost/transcript.ts";
import { costSourcesVerb } from "../../src/cost/verbs.ts";
import { COST_DAY_KIND, COST_WEEK_KIND, CostWatch, lastCostDay, lastCostWeek } from "../../src/cost/watch.ts";
import type { Args, HandlerCtx, ReadCtx } from "../../src/api/verbs.ts";
import { inertAttention } from "../../src/attention/services.ts";
import { claim, openSession } from "../../src/lease/lease.ts";
import { sessionStart, type LeaseCheck } from "../../src/leader/hooks.ts";
import { makeHome, type TestHome } from "../helpers/harness.ts";

/**
 * `flowryn cost` (docs/notes/2026-12-02-flowryn-cost-53.md) on fixture
 * transcripts written here: never this machine's own.
 */

const OPUS = "claude-opus-5-5";
const MIN = 60_000;
const HOUR = 60 * MIN;

/** The dollar figures in a line, in order. */
const dollars = (text: string) => [...text.matchAll(/\$(\d+\.\d\d)/g)].map((m) => Number(m[1]));

interface Line {
  id: string;
  at: number;
  model?: string;
  input?: number;
  output?: number;
  w5?: number;
  w1?: number;
  /** A cache write with no 5m/1h split recorded. */
  unsplit?: number;
  read?: number;
}

function line(l: Line): string {
  const usage: Record<string, unknown> = { input_tokens: l.input ?? 0, output_tokens: l.output ?? 0, cache_read_input_tokens: l.read ?? 0 };
  if (l.unsplit !== undefined) usage.cache_creation_input_tokens = l.unsplit;
  else {
    usage.cache_creation_input_tokens = (l.w5 ?? 0) + (l.w1 ?? 0);
    usage.cache_creation = { ephemeral_5m_input_tokens: l.w5 ?? 0, ephemeral_1h_input_tokens: l.w1 ?? 0 };
  }
  return JSON.stringify({ type: "assistant", timestamp: new Date(l.at).toISOString(), requestId: `req-${l.id}`, message: { id: l.id, model: l.model ?? OPUS, role: "assistant", content: [{ type: "text", text: "fixture" }], usage } });
}

/** A $0.10 response: 5k Opus output tokens. */
const dime = (id: string, at: number): string => line({ id, at, output: 5_000 });

const USER_LINE =JSON.stringify({ type: "user", timestamp: new Date(0).toISOString(), message: { role: "user", content: "has a \"usage\" word in it" } });

const userLine = (content: unknown) => JSON.stringify({ type: "user", timestamp: new Date(0).toISOString(), message: { role: "user", content } });
const queued = (prompt: string) => JSON.stringify({ type: "attachment", attachment: { type: "queued_command", prompt } });
/** One line per wait, in waitKindOf's order of kinds: tool call, background job, new turn, then the queued forms of the last two. */
const WAIT_LINES = [
  userLine([{ type: "tool_result", tool_use_id: "toolu_1", content: "ok" }]),
  userLine("<task-notification>\n<task-id>b1</task-id>\n<status>completed</status>\n</task-notification>"),
  userLine("Flowryn steer [m1]: rebase is refused, merge main"),
  queued("<task-notification><task-id>b2</task-id></task-notification>"),
  queued("Flowryn steer [m2]: go on"),
];
const [TOOL_RESULT, NOTIFICATION, PROMPT] = WAIT_LINES;

let h: TestHome;
let db: Db;
let config: FlowrynConfig;
let transcripts: string;

beforeEach(() => {
  h = makeHome();
  db = h.db();
  config = parseConfig("", h.home);
  transcripts = join(h.home, "claude-projects", "-tmp-wt");
  mkdirSync(transcripts, { recursive: true });
});

afterEach(() => {
  db.close();
  h.cleanup();
});

function writeSession(session: string, lines: string[], subagents: Record<string, string[]> = {}): void {
  writeFileSync(join(transcripts, `${session}.jsonl`), lines.map((l) => `${l}\n`).join(""));
  for (const [name, sub] of Object.entries(subagents)) {
    mkdirSync(join(transcripts, session, "subagents"), { recursive: true });
    writeFileSync(join(transcripts, session, "subagents", `${name}.jsonl`), sub.map((l) => `${l}\n`).join(""));
  }
}

function seedTask(task: string, project = "web"): void {
  tx(db, () => {
    db.query("INSERT OR IGNORE INTO projects (id, repo_url, path, default_branch, delivery_mode) VALUES (?1, 'u', ?2, 'main', 'local-only')").run(project, `/tmp/${project}`);
    db.query("INSERT INTO task_policy (task_id, project_id, kind, delivery_mode, yolo, workflow, created_at) VALUES (?1, ?2, 'ship', 'local-only', 0, 'fix', 1)").run(task, project);
  });
}

interface RunSeed {
  run: string;
  task: string;
  started: number;
  ended?: number | null;
  harness?: string;
  sessions?: string[];
  stages?: [string, number][];
}

/** A run with its worker-start and stage events; its transcript folder recorded the way the worker-start hook records it. */
function seedRunRow(r: RunSeed): void {
  tx(db, () => {
    const sessions = r.sessions ?? [];
    db.query(
      `INSERT INTO runs (id, task_id, harness, harness_version, state, liveness, workflow, stage, worktree_path, branch, base_sha, token_hash, started_at, ended_at, updated_at, transcript_path, agent_session)
       VALUES (?1, ?2, ?3, '1', ?4, 'busy', 'fix', 'build', '/tmp/wt', ?1, 'abc', ?1, ?5, ?6, ?5, ?7, ?8)`,
    ).run(r.run, r.task, r.harness ?? "claude", r.ended ? "failed" : "running", r.started, r.ended ?? null, sessions[0] ? join(transcripts, `${sessions[0]}.jsonl`) : null, sessions.at(-1) ?? null);
    for (const s of sessions) appendEvent(db, { source: "hook", kind: "run.worker_started", runId: r.run, taskId: r.task, payload: { session: s, cwd: "/tmp/wt" }, ts: r.started });
    for (const [stage, at] of r.stages ?? []) appendEvent(db, { source: "daemon", kind: "stage.started", runId: r.run, taskId: r.task, payload: { stage }, ts: at });
  });
}

describe("reading a transcript line", () => {
  test("only an assistant line with usage is a response; a synthetic one and a user line are not", () => {
    expect(parseResponseLine(USER_LINE, false)).toBeNull();
    expect(parseResponseLine("not json \"usage\"", false)).toBeNull();
    expect(parseResponseLine(line({ id: "m1", at: 0, model: "<synthetic>", output: 5 }), false)).toBeNull();
    expect(parseResponseLine(line({ id: "m1", at: 1_000, output: 5 }), true)).toMatchObject({ id: "m1", ts: 1_000, model: OPUS, sub: true });
  });

  test("5m and 1h writes are kept apart; a write with no split recorded counts as 5m (Claude Code's default TTL then)", () => {
    expect(parseResponseLine(line({ id: "a", at: 0, w5: 300, w1: 700 }), false)!.tokens).toMatchObject({ cache_write_5m: 300, cache_write_1h: 700 });
    expect(parseResponseLine(line({ id: "b", at: 0, unsplit: 900 }), false)!.tokens).toMatchObject({ cache_write_5m: 900, cache_write_1h: 0 });
  });

  test("one response written on several lines is one, with the most output and the earliest time", () => {
    const byId = new Map<string, ModelResponse>();
    for (const [output, at] of [[10, 3_000], [400, 2_000], [1, 1_000]] as const) mergeResponse(byId, parseResponseLine(line({ id: "m1", at, output, read: 50 }), false)!);
    expect([...byId.values()]).toEqual([expect.objectContaining({ id: "m1", ts: 1_000, tokens: expect.objectContaining({ output: 400 }) })]);
  });

  test("the wait a line ends: its own calls' results, a background job's notification, any other prompt; nothing for a response or a subagent's line", () => {
    expect(WAIT_LINES.map(waitKindOf)).toEqual(["tool call", "background job", "new turn", "background job", "new turn"]);
    expect(waitKindOf(USER_LINE)).toBe("new turn");
    expect(waitKindOf(line({ id: "m1", at: 0 }))).toBeNull();
    expect(waitKindOf(JSON.stringify({ type: "user", isSidechain: true, message: { content: [{ type: "tool_result" }] } }))).toBeNull();
    expect(waitKindOf(JSON.stringify({ type: "attachment", attachment: { type: "hook_success", content: "<task-notification>" } }))).toBeNull();
  });

  test("the steer waiter's wake names no job, so it is a new turn (docs/notes/2026-12-31-a-worker-idle-p7.md)", () => {
    // As Claude Code 2.1.358 writes an asyncRewake Stop hook's exit 2: a notice with only a summary, the steer after it.
    const waiter = "<task-notification>\n<summary>Stop hook feedback</summary>\n</task-notification>\n<system-reminder>\nStop hook blocking error from command \"Stop\": Flowryn: steer m2652 from your leader is waiting.\n</system-reminder>";
    expect(waitKindOf(userLine(waiter))).toBe("new turn");
    expect(waitKindOf(queued(waiter))).toBe("new turn");
    // A job's notice queued beside a steer's still names the job.
    expect(waitKindOf(queued(`${waiter}\n<task-notification><task-id>b3</task-id></task-notification>`))).toBe("background job");
  });
});

describe("prices", () => {
  test("Opus 5.5 at list: $4 in, $20 out, $5 a 5m write, $8 a 1h write, $0.20 a cache read per million: the November analysis's table", () => {
    const price = priceOf(OPUS)!;
    expect(price).toEqual({ input: 4, output: 20, cache_write_5m: 5, cache_write_1h: 8, cache_read: 0.2 });
    const usd = sumTokens(usdByKind(price, { input: 1_000, output: 2_000, cache_write_5m: 10_000, cache_write_1h: 20_000, cache_read: 100_000 }));
    expect(usd).toBeCloseTo(0.004 + 0.04 + 0.05 + 0.16 + 0.02, 10);
    expect(priceOf("claude-haiku-5-5")!.cache_read).toBe(0.01);
    expect(priceOf("claude-sonnet-4-6")!.cache_read).toBeCloseTo(0.3, 10);
    expect(priceOf("gpt-unknown")).toBeNull();
  });
});

describe("TranscriptReader", () => {
  test("a subagent's responses count to the session that started it, deduplicated with the main thread's", async () => {
    writeSession("s1", [line({ id: "m1", at: 1, output: 10 }), USER_LINE, line({ id: "m1", at: 2, output: 30 })], { "agent-a": [line({ id: "sub1", at: 3, output: 7 })] });
    const responses = (await new TranscriptReader().session(transcripts, "s1"))!;
    expect(responses.map((r) => [r.id, r.tokens.output, r.sub]).toSorted()).toEqual([["m1", 30, false], ["sub1", 7, true]]);
    expect(await new TranscriptReader().session(transcripts, "absent")).toBeNull();
  });

  test("a later read parses only what was appended; a half-written line waits; a file that shrank is read again", async () => {
    const reader = new TranscriptReader();
    const path = join(transcripts, "s1.jsonl");
    writeSession("s1", [line({ id: "m1", at: 1, output: 1 })]);
    expect((await reader.session(transcripts, "s1"))!.map((r) => r.id)).toEqual(["m1"]);
    const second = line({ id: "m2", at: 2, output: 2 });
    appendFileSync(path, second.slice(0, 40));
    expect((await reader.session(transcripts, "s1"))!.map((r) => r.id)).toEqual(["m1"]);
    appendFileSync(path, `${second.slice(40)}\n`);
    expect((await reader.session(transcripts, "s1"))!.map((r) => r.id).toSorted()).toEqual(["m1", "m2"]);
    writeSession("s1", [line({ id: "m9", at: 9, output: 9 })]);
    expect((await reader.session(transcripts, "s1"))!.map((r) => r.id)).toEqual(["m9"]);
  });

  test("retainSessions forgets every file but the named sessions' and their subagents'", async () => {
    const reader = new TranscriptReader();
    writeSession("keep", [line({ id: "k", at: 1 })], { "agent-a": [line({ id: "ks", at: 1 })] });
    writeSession("drop", [line({ id: "d", at: 1 })]);
    await reader.session(transcripts, "keep");
    await reader.session(transcripts, "drop");
    reader.retainSessions([{ dir: transcripts, session: "keep" }]);
    expect(reader.remembered().toSorted()).toEqual([join(transcripts, "keep", "subagents", "agent-a.jsonl"), join(transcripts, "keep.jsonl")].toSorted());
  });

  test("a response records what it waited on, kept across reads; its own tool results win over a prompt in the same wait", async () => {
    const reader = new TranscriptReader();
    const path = join(transcripts, "s1.jsonl");
    writeSession("s1", [line({ id: "m1", at: 1, output: 1 }), PROMPT!, TOOL_RESULT!]);
    await reader.session(transcripts, "s1");
    appendFileSync(path, `${line({ id: "m2", at: 2, output: 2 })}\n${NOTIFICATION}\n${line({ id: "m3", at: 3, output: 3 })}\n${line({ id: "m3", at: 4, output: 4 })}\n`);
    const after = Object.fromEntries((await reader.session(transcripts, "s1"))!.map((r) => [r.id, r.after]));
    expect(after).toEqual({ m1: undefined, m2: "tool call", m3: "background job" });
  });
});

describe("report rules", () => {
  test("a response counts to the last stage started at or before it, else the first", () => {
    const stages = [{ stage: "build", at: 100 }, { stage: "review", at: 200 }];
    expect([stageAt(stages, 50), stageAt(stages, 100), stageAt(stages, 199), stageAt(stages, 500), stageAt([], 1)]).toEqual(["build", "build", "build", "review", "-"]);
  });

  test("a leader wake ends at a gap over 4 minutes", () => {
    const at = (ts: number) => ({ id: String(ts), ts, model: OPUS, sub: false, tokens: { input: 0, output: 0, cache_write_5m: 0, cache_write_1h: 0, cache_read: 0 } });
    const wakes = wakesOf([at(WAKE_GAP_MS + 1), at(0), at(WAKE_GAP_MS), at(3 * WAKE_GAP_MS)]);
    expect(wakes.map((w) => w.map((r) => r.ts))).toEqual([[0, WAKE_GAP_MS, WAKE_GAP_MS + 1], [3 * WAKE_GAP_MS]]);
  });

  test("the main driver is the largest share; none at all is '-'", () => {
    expect(mainDriver({ ...zeroDrivers(), "long context": 1, "idle cache miss": 3, "fan-out": 2 })).toEqual({ driver: "idle cache miss", usd: 3 });
    // A tie keeps the name listed first.
    expect(mainDriver({ ...zeroDrivers(), "carried context": 2, "relaunch cache miss": 2 })).toEqual({ driver: "carried context", usd: 2 });
    expect(mainDriver(zeroDrivers())).toEqual({ driver: "-", usd: 0 });
  });
});

const resp = (id: string, ts: number, t: { w5?: number; w1?: number; read?: number; sub?: boolean } = {}): ModelResponse => ({
  id,
  ts,
  model: OPUS,
  sub: t.sub ?? false,
  tokens: { input: 0, output: 100, cache_write_5m: t.w5 ?? 0, cache_write_1h: t.w1 ?? 0, cache_read: t.read ?? 0 },
});
const misses = (shares: Map<string, { miss?: string }>) => [...shares].flatMap(([id, s]) => (s.miss ? [[id, s.miss]] : []));

describe("cache misses and carried context (sessionShares)", () => {
  const T0 = Date.UTC(2026, 11, 1, 10);
  const STAGE = [{ at: T0 }];

  test("a session's first big write is not a miss; one after a gap over 5 min is an idle cache miss, and a 1h write needs over an hour", () => {
    const shares = sessionShares(
      [resp("first", T0, { w5: 60_000 }), resp("soon", T0 + 4 * MIN, { w5: 60_000, read: 10_000 }), resp("idle", T0 + 10 * MIN, { w5: 60_000, read: 10_000 }), resp("1h-short", T0 + 40 * MIN, { w1: 60_000, read: 10_000 }), resp("1h-idle", T0 + 2 * HOUR, { w1: 60_000, read: 10_000 })],
      [],
      STAGE,
    );
    expect(misses(shares)).toEqual([["soon", "other"], ["idle", "idle"], ["1h-short", "other"], ["1h-idle", "idle"]]);
  });

  test("the first response after a resume start is a relaunch cache miss, and after a compact start a compaction one; relaunch wins a tie", () => {
    const responses = [resp("a", T0, { w5: 60_000 }), resp("relaunched", T0 + 2 * MIN, { w5: 60_000 }), resp("compacted", T0 + 3 * MIN, { w5: 60_000 }), resp("both", T0 + 4 * MIN, { w5: 60_000 })];
    const restarts = [
      { at: T0 + MIN, why: "relaunch" as const },
      { at: T0 + 3 * MIN, why: "compaction" as const },
      { at: T0 + 3 * MIN + 1, why: "compaction" as const },
      { at: T0 + 3 * MIN + 2, why: "relaunch" as const },
    ];
    expect(misses(sessionShares(responses, restarts, STAGE))).toEqual([["relaunched", "relaunch"], ["compacted", "compaction"], ["both", "relaunch"]]);
  });

  test("a big write that reads over half its context is growth, not a miss; a small write is never one; subagents are left out", () => {
    const shares = sessionShares([resp("a", T0, { w5: 60_000 }), resp("growth", T0 + 10 * MIN, { w5: 60_000, read: 70_000 }), resp("small", T0 + 20 * MIN, { w5: 50_000 }), resp("sub", T0 + 30 * MIN, { w5: 90_000, sub: true })], [], STAGE);
    expect(misses(shares)).toEqual([]);
  });

  test("a stage that starts holding over 100k carries it to each of its responses; a fresh stage at 50k does not", () => {
    const stages = [{ at: T0 }, { at: T0 + HOUR }];
    const shares = sessionShares([resp("fresh", T0 + MIN, { w5: 50_000 }), resp("fresh2", T0 + 2 * MIN, { read: 120_000 }), resp("carried", T0 + HOUR + MIN, { read: 150_000 }), resp("later", T0 + HOUR + 2 * MIN, { read: 160_000 })], [], stages);
    expect([...shares].map(([id, s]) => [id, s.carried])).toEqual([["carried", 150_000], ["later", 150_000]]);
    expect(sessionShares([resp("x", T0, { read: 200_000 })], [], []).size).toBe(0);
  });
});

describe("the drivers in a report", () => {
  test("each new driver is a task's main driver on its own transcript; a miss counts its cache-write dollars, carried context the carried prefix's reads", async () => {
    const t0 = Date.UTC(2026, 11, 1, 10);
    // Each task's second response is its driver; the first opens its session at 20k (5m writes of 20k: $0.10).
    const rows: [task: string, restart: "resume" | "compact" | null, second: Line, stage2: boolean, driver: string, usd: number][] = [
      // 100k 5m writes at $5/M: $0.50.
      ["web-idle", null, { id: "", at: t0 + 30 * MIN, w5: 100_000 }, false, "idle cache miss", 0.5],
      ["web-relaunch", "resume", { id: "", at: t0 + 2 * MIN, w5: 100_000 }, false, "relaunch cache miss", 0.5],
      ["web-compact", "compact", { id: "", at: t0 + 2 * MIN, w5: 100_000 }, false, "compaction cache miss", 0.5],
      ["web-other", null, { id: "", at: t0 + 2 * MIN, w5: 100_000 }, false, "other cache miss", 0.5],
      // A stage started at t0+1min whose first response reads 120k (under long context's 125k): 120k at $0.20/M, $0.024.
      ["web-carried", null, { id: "", at: t0 + 2 * MIN, read: 120_000 }, true, "carried context", 0.02],
      // 200k read in one stage: long context, $0.04; the stage started fresh, so nothing carried.
      ["web-long", null, { id: "", at: t0 + 2 * MIN, read: 200_000, w5: 1_000 }, false, "long context", 0.04],
    ];
    for (const [task, restart, second, stage2] of rows) {
      seedTask(task);
      seedRunRow({ run: `r-${task}`, task, started: t0, sessions: [`s-${task}`], stages: stage2 ? [["build", t0], ["ship", t0 + MIN]] : [["build", t0]] });
      if (restart) tx(db, () => appendEvent(db, { source: "hook", kind: "run.worker_started", runId: `r-${task}`, taskId: task, payload: { session: `s-${task}`, cwd: "/tmp/wt", source: restart }, ts: t0 + MIN }));
      writeSession(`s-${task}`, [line({ id: `${task}-1`, at: t0, w5: 20_000 }), line({ ...second, id: `${task}-2` })]);
    }
    const sources = costSources(db, config, { since: t0 - HOUR, until: t0 + 2 * HOUR, lens: SEES_ALL });
    expect(sources.runs.find((r) => r.task === "web-relaunch")!.restarts).toEqual([{ session: "s-web-relaunch", at: t0 + MIN, why: "relaunch" }]);
    const report = buildReport(sources, await readSessions(sources, new TranscriptReader()), 10);
    const byTask: Record<string, [string, number]> = Object.fromEntries(report.tasks.map((t) => [t.task, [t.driver, t.driver_usd]]));
    expect(byTask).toEqual(Object.fromEntries(rows.map(([task, , , , driver, usd]) => [task, [driver, usd]])));
    // The session's first write is no miss: an older daemon's sources (no restarts) still price, as other.
    const old = { ...sources, runs: sources.runs.map(({ restarts: _r, ...run }) => run) } as unknown as typeof sources;
    expect(buildReport(old, await readSessions(old, new TranscriptReader()), 10).tasks.find((t) => t.task === "web-relaunch")!.driver).toBe("other cache miss");
  });

  test("idle misses are split by what the worker waited on, per kind and per task; a relaunch miss is not one", async () => {
    const t0 = Date.UTC(2026, 11, 1, 10);
    seedTask("web-wait");
    seedRunRow({ run: "r-wait", task: "web-wait", started: t0, sessions: ["s-wait"], stages: [["build", t0]] });
    tx(db, () => appendEvent(db, { source: "hook", kind: "run.worker_started", runId: "r-wait", taskId: "web-wait", payload: { session: "s-wait", cwd: "/tmp/wt", source: "resume" }, ts: t0 + 4 * HOUR - MIN }));
    // Each re-write is 100k 5m tokens at $5/M: $0.50; the first response opens the session.
    const miss = (id: string, at: number) => line({ id, at, w5: 100_000 });
    writeSession("s-wait", [
      line({ id: "w0", at: t0, w5: 20_000 }),
      TOOL_RESULT!,
      miss("w1", t0 + 10 * MIN),
      NOTIFICATION!,
      miss("w2", t0 + HOUR),
      TOOL_RESULT!,
      miss("w3", t0 + 2 * HOUR),
      PROMPT!,
      miss("w4", t0 + 3 * HOUR),
      PROMPT!,
      miss("w5", t0 + 4 * HOUR),
    ]);
    const sources = costSources(db, config, { since: t0 - HOUR, until: t0 + 5 * HOUR, lens: SEES_ALL });
    const report = buildReport(sources, await readSessions(sources, new TranscriptReader()), 10);
    expect(report.idle_misses).toEqual([
      { wait: "tool call", usd: 1, misses: 2 },
      { wait: "background job", usd: 0.5, misses: 1 },
      { wait: "new turn", usd: 0.5, misses: 1 },
    ]);
    expect(report.tasks.find((t) => t.task === "web-wait")!.idle_usd).toBe(2);
  });
});

describe("cost per task, stage, model and leader wake", () => {
  test("a retried task's second run is its retries; subagents its fan-out; a Pi run and a missing transcript are gaps", async () => {
    const t0 = Date.UTC(2026, 11, 1, 10);
    seedTask("web-a");
    seedTask("web-b");
    seedRunRow({ run: "r1", task: "web-a", started: t0, ended: t0 + HOUR, sessions: ["s1"], stages: [["build", t0], ["review", t0 + 30 * MIN]] });
    seedRunRow({ run: "r2", task: "web-a", started: t0 + 2 * HOUR, sessions: ["s2"], stages: [["build", t0 + 2 * HOUR]] });
    seedRunRow({ run: "r3", task: "web-b", started: t0, sessions: ["gone"] });
    seedRunRow({ run: "r4", task: "web-b", started: t0, ended: t0 + MIN, harness: "pi" });
    // s1: build $1 output (50k), review $2 output (100k) with a subagent $0.40 (20k).
    writeSession("s1", [line({ id: "a", at: t0 + MIN, output: 50_000 }), line({ id: "a", at: t0 + MIN, output: 10 }), line({ id: "b", at: t0 + 40 * MIN, output: 100_000 })], { "agent-x": [line({ id: "c", at: t0 + 41 * MIN, output: 20_000 })] });
    // s2: the retry, $0.20 output (10k) and $0.50 of 1h writes (62.5k).
    writeSession("s2", [line({ id: "d", at: t0 + 2 * HOUR + MIN, output: 10_000, w1: 62_500 })]);
    const sources = costSources(db, config, { since: t0 - HOUR, until: t0 + 5 * HOUR, lens: SEES_ALL });
    expect(sources.runs.map((r) => [r.run, r.first])).toEqual([["r1", true], ["r3", true], ["r2", false]]);
    const report = buildReport(sources, await readSessions(sources, new TranscriptReader()), 10);
    // Drivers: retries $0.70 > fan-out $0.40; s2's 1h write is its session's first, so no cache miss.
    expect(report.tasks).toEqual([expect.objectContaining({ task: "web-a", project: "web", usd: 4.1, stage: "review", driver: "retries", driver_usd: 0.7, sessions: 2, responses: 4 })]);
    expect(report.stages).toEqual([
      { stage: "review", usd: 2.4, pct: 58.5 },
      { stage: "build", usd: 1.7, pct: 41.5 },
    ]);
    expect(report.models).toEqual([{ model: OPUS, usd: 4.1, pct: 100, responses: 4 }]);
    expect(report.by_kind).toMatchObject({ output: 3.6, cache_write_1h: 0.5 });
    expect(report.gaps).toEqual(["1 run on a harness other than Claude not counted (no Claude transcript)", "1 session transcript not found (removed, or on another account's login)"]);
  });

  test("long context: the cache reads of a response that read over 125k; panel and validator dollars add to their task", async () => {
    const t0 = Date.UTC(2026, 11, 1, 10);
    seedTask("web-a");
    seedRunRow({ run: "r1", task: "web-a", started: t0, sessions: ["s1"], stages: [["build", t0]] });
    // 140k read at $0.20/M is $0.028 and 240k $0.048: $0.08, all long context; the stage's first response read 100k, so neither its read nor any carried.
    writeSession("s1", [line({ id: "b", at: t0 + MIN, read: 100_000 }), line({ id: "a", at: t0 + 2 * MIN, read: 140_000 }), line({ id: "c", at: t0 + 3 * MIN, read: 240_000 })]);
    tx(db, () => {
      db.query("INSERT INTO panel_rounds (id, run_id, task_id, stage, round_no, state, created_at) VALUES ('p1', 'r1', 'web-a', 'review', 1, 'settled', ?1)").run(t0);
      db.query("INSERT INTO panel_lenses (round_id, lens, role, def, state, cost_usd, ended_at) VALUES ('p1', 'maint', 'lead', '{}', 'done', 0.25, ?1)").run(t0 + MIN);
    });
    const sources = costSources(db, config, { since: t0 - HOUR, until: t0 + HOUR, lens: SEES_ALL });
    const report = buildReport(sources, await readSessions(sources, new TranscriptReader()), 10);
    expect(report.tasks[0]).toMatchObject({ task: "web-a", usd: 0.35, driver: "long context", driver_usd: 0.08 });
    expect(report.reported_usd).toEqual({ panel: 0.25, validator: 0, ask: 0 });
    // Asks count to the totals only, a cancelled one not at all: the briefing's spend line reads the same (askCosts).
    tx(db, () => {
      for (const [id, state, usd] of [["a1", "answered", 0.5], ["a2", "cancelled", 9]] as const) {
        db.query("INSERT INTO asks (id, project_id, title, question, harness, account, max_usd, state, created_by, created_at, ended_at, cost_usd) VALUES (?1, 'web', 't', 'q', 'claude', 'me', 1, ?2, 'leader', ?3, ?3, ?4)").run(id, state, t0, usd);
      }
    });
    const withAsks = costSources(db, config, { since: t0 - HOUR, until: t0 + HOUR, lens: SEES_ALL });
    const asked = buildReport(withAsks, await readSessions(withAsks, new TranscriptReader()), 10);
    expect([asked.reported_usd.ask, asked.usd, asked.tasks.map((t) => t.task)]).toEqual([0.5, 0.85, ["web-a"]]);
    expect(report.stages.map((s) => s.stage)).toEqual(["panel", "build"]);
  });

  test("the leader's wakes: split at 4-minute gaps on its main thread; quiet ones have 3 responses or fewer", async () => {
    const t0 = Date.UTC(2026, 11, 1, 10);
    tx(db, () => {
      db.query("INSERT INTO leader_sessions (session_id, harness, harness_session, transcript_path, started_at) VALUES ('L1', 'claude', 'lead', ?1, ?2)").run(join(transcripts, "lead.jsonl"), t0);
    });
    const r = dime;
    writeSession("lead", [r("a", t0), r("b", t0 + MIN), r("c", t0 + 10 * MIN), r("d", t0 + 11 * MIN), r("e", t0 + 12 * MIN), r("f", t0 + 13 * MIN)], { "agent-l": [r("g", t0 + 30 * MIN)] });
    const sources = costSources(db, config, { since: t0 - HOUR, until: t0 + HOUR, lens: SEES_ALL });
    const report = buildReport(sources, await readSessions(sources, new TranscriptReader()), 10);
    expect(report.leader).toEqual({ sessions: 1, wakes: 2, usd: 0.7, per_wake_median: 0.2, per_wake_p90: 0.4, quiet_wakes: 1, quiet_usd: 0.2, cache_write_usd: 0 });
    expect(report.leader_usd).toBe(0.7);
    // A project's report leaves the leader out: it is no project's.
    expect(costSources(db, config, { since: t0 - HOUR, until: t0 + HOUR, project: "web", lens: SEES_ALL }).leaders).toEqual([]);
  });

  test("a /clear's new conversation under the same lease is counted with the one before it", async () => {
    const t0 = Date.UTC(2026, 11, 1, 10);
    const session = tx(db, () => {
      const opened = openSession(db, { harness: "claude", pane: "w1:p1", cwd: null, now: t0 }).session;
      claim(db, opened, "vacant", t0);
      return opened;
    });
    let now = t0;
    const ctx = { db, now: () => now, config: () => config, caller: { runId: null, taskId: null, role: "leader", session }, attention: inertAttention() } as unknown as HandlerCtx;
    const held: LeaseCheck = { state: "held", epoch: 1, dead: [] };
    const start = (source: string, conversation: string) => tx(db, () => sessionStart(ctx, { source, session_id: conversation, transcript_path: join(transcripts, `${conversation}.jsonl`) }, held));
    const r = dime;
    start("startup", "before");
    writeSession("before", [r("a", t0 + MIN), r("b", t0 + 10 * MIN)]);
    now = t0 + 20 * MIN;
    start("clear", "after");
    start("compact", "after");
    writeSession("after", [r("c", t0 + 21 * MIN), r("d", t0 + 30 * MIN), r("e", t0 + 31 * MIN)]);
    const sources = costSources(db, config, { since: t0 - HOUR, until: t0 + HOUR, lens: SEES_ALL });
    expect(sources.leaders.map((l) => [l.session, l.ref.session])).toEqual([
      [session, "before"],
      [session, "after"],
    ]);
    const report = buildReport(sources, await readSessions(sources, new TranscriptReader()), 10);
    expect(report.leader).toMatchObject({ sessions: 2, wakes: 4, usd: 0.5, quiet_wakes: 4 });
    // A conversation the next one replaced before the window began has no response in it, so its transcript is not looked for.
    const later = costSources(db, config, { since: t0 + 25 * MIN, until: t0 + HOUR, lens: SEES_ALL });
    expect(later.leaders.map((l) => l.ref.session)).toEqual(["after"]);
  });
});

describe("cost.sources", () => {
  const read = (caller: ReadCtx["caller"], args: Args) => costSourcesVerb.read!({ db, config, now: Date.now(), caller }, args);

  test("a worker reads only its own run's project", () => {
    seedTask("web-a");
    seedTask("api-a", "api");
    seedRunRow({ run: "r1", task: "web-a", started: Date.now() });
    const worker = { role: "worker" as const, runId: "r1", taskId: "web-a" };
    expect(() => read(worker, { project: "api" })).toThrow("a worker reads cost only for its own project");
    expect(() => read(worker, {})).toThrow("a worker reads cost only for its own project");
    expect((read(worker, { project: "web" }).data as { sources: { project: string } }).sources.project).toBe("web");
  });

  test("an unknown project and a bad window are refused", () => {
    const human = { role: "human" as const, runId: null, taskId: null };
    expect(() => read(human, { project: "nope" })).toThrow("no project nope");
    expect(() => read(human, { since: "soon" })).toThrow("--since soon is not a window");
  });
});

describe("the daemon's cost pass", () => {
  /** Noon local, so yesterday is a whole local day behind. */
  const NOW = new Date(2026, 11, 2, 12).getTime();
  const YESTERDAY = new Date(2026, 11, 1, 12).getTime();

  function watch(extra = ""): CostWatch {
    const cfg = parseConfig(extra, h.home);
    return new CostWatch({ db, config: () => cfg, now: () => NOW, log: () => {} });
  }

  test("yesterday's cost is recorded once, as one cost.day event", async () => {
    seedTask("web-a");
    seedRunRow({ run: "r1", task: "web-a", started: YESTERDAY - HOUR, sessions: ["s1"] });
    writeSession("s1", [line({ id: "a", at: YESTERDAY, output: 50_000 }), line({ id: "b", at: NOW - MIN, output: 50_000 })]);
    const w = watch("[upkeep]\ntask_cost_alert_usd = 0\n");
    const first = await w.pass();
    expect(first.day).toEqual({ date: localDate(new Date(YESTERDAY)), usd: 1, workers_usd: 1, leader_usd: 0, top: [{ task: "web-a", title: "web-a", usd: 1 }] });
    expect((await w.pass()).day).toBeNull();
    expect(db.query("SELECT COUNT(*) AS n FROM events WHERE kind = ?1").get(COST_DAY_KIND)).toEqual({ n: 1 });
    expect(lastCostDay(db)?.usd).toBe(1);
  });

  test("a task over [upkeep] task_cost_alert_usd raises one task_cost_high item, once", async () => {
    seedTask("web-a");
    seedTask("web-b");
    seedRunRow({ run: "r1", task: "web-a", started: NOW - 2 * HOUR, sessions: ["s1"] });
    seedRunRow({ run: "r2", task: "web-b", started: NOW - 2 * HOUR, sessions: ["s2"] });
    writeSession("s1", [line({ id: "a", at: NOW - HOUR, output: 100_000 })]); // $2
    writeSession("s2", [line({ id: "b", at: NOW - HOUR, output: 10_000 })]); // $0.20
    const w = watch("[upkeep]\ntask_cost_alert_usd = 1.5\n");
    const first = await w.pass();
    expect(first.alerted.map((a) => [a.task, a.usd])).toEqual([["web-a", 2]]);
    const item = db.query("SELECT kind, task_id, lane, line FROM items WHERE kind = 'task_cost_high'").get() as { kind: string; task_id: string; lane: string; line: string };
    expect(item).toMatchObject({ task_id: "web-a", lane: "P1" });
    expect(item.line).toBe("web-a has cost $2.00 at API list prices, over [upkeep] task_cost_alert_usd $1.5. flowryn cost --project web");
    appendFileSync(join(transcripts, "s1.jsonl"), `${line({ id: "c", at: NOW - MIN, output: 100_000 })}\n`);
    expect((await w.pass()).alerted).toEqual([]);
    expect(db.query("SELECT COUNT(*) AS n FROM items WHERE kind = 'task_cost_high'").get()).toEqual({ n: 1 });
  });

  test("a task reaching [upkeep] task_cost_cap_usd is marked capped once, beside the alert; a raised cap or 0 uncaps it, a lift keeps it unmarked", async () => {
    seedTask("web-a");
    seedTask("web-b");
    seedRunRow({ run: "r1", task: "web-a", started: NOW - 2 * HOUR, sessions: ["s1"] });
    seedRunRow({ run: "r2", task: "web-b", started: NOW - 2 * HOUR, sessions: ["s2"] });
    writeSession("s1", [line({ id: "a", at: NOW - HOUR, output: 100_000 })]); // $2
    writeSession("s2", [line({ id: "b", at: NOW - HOUR, output: 10_000 })]); // $0.20
    const capAt = (cap: number) => watch(`[upkeep]\ntask_cost_alert_usd = 1.5\ntask_cost_cap_usd = ${cap}\n`);
    const first = await capAt(1.5).pass();
    expect(first.capped).toEqual([{ task: "web-a", usd: 2 }]);
    expect(first.alerted.map((a) => a.task)).toEqual(["web-a"]);
    expect(capped(db, "web-a")).toEqual({ usd: 2, cap: 1.5 });
    expect(capped(db, "web-b")).toBeNull();
    expect((await capAt(1.5).pass()).capped).toEqual([]);
    expect(db.query("SELECT COUNT(*) AS n FROM events WHERE kind = ?1").get(TASK_CAPPED_KIND)).toEqual({ n: 1 });
    // A raised cap the task is under lets it go until it crosses again.
    expect((await capAt(5).pass()).uncapped).toEqual(["web-a"]);
    expect(capped(db, "web-a")).toBeNull();
    expect((await capAt(5).pass()).uncapped).toEqual([]);
    expect((await capAt(1).pass()).capped).toEqual([{ task: "web-a", usd: 2 }]);
    // Cap off: every capped task is let go.
    expect((await capAt(0).pass()).uncapped).toEqual(["web-a"]);
    expect(capped(db, "web-a")).toBeNull();
    // A lifted task is never marked again.
    tx(db, () => appendEvent(db, { source: "cli", kind: CAP_LIFTED_KIND, taskId: "web-a", payload: { by: "leader", reason: "worth it" }, ts: NOW }));
    expect((await capAt(1).pass()).capped).toEqual([]);
    expect(capped(db, "web-a")).toBeNull();
  });

  test("a capped task that keeps spending is marked again at its new total; a lower reading keeps the mark", async () => {
    seedTask("web-a");
    seedRunRow({ run: "r1", task: "web-a", started: NOW - 2 * HOUR, sessions: ["s1"] });
    writeSession("s1", [line({ id: "a", at: NOW - HOUR, output: 100_000 })]); // $2
    const w = watch("[upkeep]\ntask_cost_alert_usd = 0\ntask_cost_cap_usd = 1.5\n");
    await w.pass();
    appendFileSync(join(transcripts, "s1.jsonl"), `${line({ id: "b", at: NOW - MIN, output: 100_000 })}\n`);
    expect((await w.pass()).capped).toEqual([{ task: "web-a", usd: 4 }]);
    expect(capped(db, "web-a")).toEqual({ usd: 4, cap: 1.5 });
    expect((await w.pass()).capped).toEqual([]);
    writeSession("s1", [line({ id: "a", at: NOW - HOUR, output: 10_000 })]);
    const lower = await watch("[upkeep]\ntask_cost_alert_usd = 0\ntask_cost_cap_usd = 1.5\n").pass();
    expect([lower.capped, lower.uncapped]).toEqual([[], []]);
    expect(capped(db, "web-a")).toEqual({ usd: 4, cap: 1.5 });
  });

  test("0 turns the alert off", async () => {
    seedTask("web-a");
    seedRunRow({ run: "r1", task: "web-a", started: NOW - 2 * HOUR, sessions: ["s1"] });
    writeSession("s1", [line({ id: "a", at: NOW - HOUR, output: 1_000_000 })]);
    expect((await watch("[upkeep]\ntask_cost_alert_usd = 0\n").pass()).alerted).toEqual([]);
  });
});

describe("the weekly cost receipt (docs/notes/2026-12-14-weekly-cost-receipt-mb.md)", () => {
  /** Monday Dec 14 2026, noon local: the first work day of mon-fri, and of a week with no schedule. */
  const MONDAY = new Date(2026, 11, 14, 12).getTime();
  const LAST_WEEK = new Date(2026, 11, 9, 10).getTime();
  const NO_ALERTS = "[upkeep]\ntask_cost_alert_usd = 0\n";

  const watchAt = (now: number, extra = NO_ALERTS) => {
    const cfg = parseConfig(extra, h.home);
    return new CostWatch({ db, config: () => cfg, now: () => now, log: () => {} });
  };

  function seedWeek(): void {
    seedTask("web-a");
    seedTask("web-b");
    seedRunRow({ run: "r1", task: "web-a", started: LAST_WEEK - HOUR, sessions: ["s1"], stages: [["build", LAST_WEEK - HOUR]] });
    seedRunRow({ run: "r2", task: "web-b", started: LAST_WEEK - HOUR, sessions: ["s2"] });
    writeSession("s1", [line({ id: "a", at: LAST_WEEK, output: 50_000, read: 400_000, w5: 100_000 }), line({ id: "b", at: MONDAY - HOUR, output: 50_000 })]);
    writeSession("s2", [line({ id: "c", at: LAST_WEEK, output: 10_000, w1: 50_000 })]);
    tx(db, () => {
      db.query("INSERT INTO leader_sessions (session_id, harness, harness_session, transcript_path, started_at) VALUES ('L1', 'claude', 'lead', ?1, ?2)").run(join(transcripts, "lead.jsonl"), LAST_WEEK);
    });
    writeSession("lead", [line({ id: "l1", at: LAST_WEEK, output: 5_000 }), line({ id: "l2", at: LAST_WEEK + 10 * MIN, output: 5_000, read: 100_000 })]);
  }

  test("recorded once on the first work day, with the cost report's numbers for the 7 days before it", async () => {
    seedWeek();
    const week = (await watchAt(MONDAY).pass()).week!;
    const since = new Date(2026, 11, 7).getTime();
    const until = new Date(2026, 11, 14).getTime();
    const sources = costSources(db, parseConfig(NO_ALERTS, h.home), { since, until, lens: SEES_ALL });
    const report = buildReport(sources, await readSessions(sources, new TranscriptReader()), 10);
    // Opus 5.5 list prices ($/M): output 20, cache read 0.2, 5m write 5, 1h write 8. In the window:
    // output 70k = $1.40; reads 500k = $0.10; 5m writes 100k = $0.50; 1h writes 50k = $0.40.
    // Total $2.40, of which cache $1.00: 42%.
    expect(report.usd).toBeCloseTo(2.4, 6);
    expect(week).toEqual({
      date: "2026-12-14",
      since,
      until,
      runs: 2,
      usd: report.usd,
      workers_usd: report.workers_usd,
      leader_usd: report.leader_usd,
      cache_pct: 42,
      gaps: 0,
      top: report.tasks.map((t) => ({ task: t.task, usd: t.usd, driver: t.driver })),
      leader: { wakes: report.leader!.wakes, quiet_wakes: report.leader!.quiet_wakes, quiet_usd: report.leader!.quiet_usd },
    });
    expect(week.top.map((t) => t.task)).toEqual(["web-a", "web-b"]);
    // Today's response (b) is outside the window.
    expect(lastCostWeek(db)?.usd).toBe(report.usd);
    expect((await watchAt(MONDAY + HOUR).pass()).week).toBeNull();
    expect((await watchAt(MONDAY + 24 * HOUR).pass()).week).toBeNull();
    expect(db.query("SELECT COUNT(*) AS n FROM events WHERE kind = ?1").get(COST_WEEK_KIND)).toEqual({ n: 1 });
  });

  test("the first work day follows [away] work_days: a tue-sat schedule records on Tuesday, not Monday", async () => {
    const schedule = `${NO_ALERTS}[away]\nwork_hours = "09:00-17:00"\nwork_days = "tue-sat"\n`;
    expect((await watchAt(MONDAY, schedule).pass()).week).toBeNull();
    expect((await watchAt(MONDAY + 24 * HOUR, schedule).pass()).week?.date).toBe("2026-12-15");
  });

  test("a week with no runs records runs 0, so the pass does not price it again", async () => {
    const w = watchAt(MONDAY);
    expect((await w.pass()).week).toMatchObject({ runs: 0, usd: 0, top: [] });
    expect((await w.pass()).week).toBeNull();
  });

  test("a week whose only runs were on Pi still counts them, so its leader's spend reaches the brief", async () => {
    seedTask("web-p");
    seedRunRow({ run: "p1", task: "web-p", started: LAST_WEEK - HOUR, ended: LAST_WEEK, harness: "pi" });
    expect((await watchAt(MONDAY).pass()).week).toMatchObject({ runs: 1, gaps: 1, top: [] });
  });

  test("the first return brief of that week carries the receipt's numbers", async () => {
    seedWeek();
    const week = (await watchAt(MONDAY).pass()).week!;
    const brief = composeReturnBrief(db, { since: MONDAY - 12 * HOUR, until: MONDAY + HOUR, now: MONDAY + HOUR, ageMs: HOUR, reason: "schedule" });
    const receipt = brief.split("\n").filter((l) => l.startsWith("Cost last week") || l.startsWith("Top tasks") || l.startsWith("Leader:"));
    expect(receipt).toHaveLength(3);
    expect(dollars(receipt[0]!)).toEqual([week.usd, week.workers_usd, week.leader_usd]);
    expect(receipt[0]).toContain(`${week.cache_pct}%`);
    expect(dollars(receipt[1]!)).toEqual(week.top.map((t) => t.usd));
    expect(receipt[2]).toContain(`${week.leader!.wakes} wake`);
    expect(dollars(receipt[2]!)).toEqual([week.leader!.quiet_usd]);
  });
});

describe("the morning briefing", () => {
  test("shows yesterday's recorded cost and its top 3 tasks; nothing when yesterday is not recorded", () => {
    const now = Date.now();
    const yesterday = new Date(now);
    yesterday.setDate(yesterday.getDate() - 1);
    const brief = () => composeBriefing(db, { session: null, now, morningHour: 0, ageMs: HOUR, markMorning: false }).text;
    expect(brief()).not.toContain("Cost yesterday");
    const top = [1, 2, 3, 4].map((n) => ({ task: `web-${n}`, title: n === 1 ? "Faster builds" : `web-${n}`, usd: 10 - n }));
    tx(db, () => appendEvent(db, { source: "daemon", kind: COST_DAY_KIND, payload: { date: localDate(yesterday), usd: 42.5, workers_usd: 30, leader_usd: 12.5, top }, ts: now }));
    expect(brief()).toContain("Cost yesterday: $42.50 at API list prices (workers $30.00, leader $12.50); top: Faster builds (web-1) $9.00 · web-2 $8.00 · web-3 $7.00. flowryn cost");
  });
});
