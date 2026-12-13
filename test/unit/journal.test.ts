import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { findOpenItem, openItems } from "../../src/attention/items.ts";
import { tx } from "../../src/db/db.ts";
import { BACKOFF_MS, FAILURES_BEFORE_ITEM, getIntent, recordIntent } from "../../src/journal/journal.ts";
import { hashFile, readSnapshot } from "../../src/journal/snapshot.ts";
import { countOccurrences } from "../helpers/harness.ts";
import { eventKinds, intents, LOCKED, makeJournalEnv, type JournalEnv } from "../helpers/journal-env.ts";

let env: JournalEnv;
afterEach(async () => {
  await env.cleanup();
});

function addTodo(id: string, title: string, body?: string) {
  return env.record({ file: "todos", verb: "add", taskId: id, positional: [id, title], flags: { kind: "todo", ...(body ? { body } : {}) } });
}

describe("intent journal", () => {
  test("records an intent with its event, then applies it and stores the file hash and parsed snapshot", async () => {
    env = makeJournalEnv();
    const intent = addTodo("milk-a1", "buy milk");
    expect(intent.state).toBe("pending");
    expect(eventKinds(env.db)).toEqual(["intent.recorded"]);
    await env.journal.drain();
    const row = getIntent(env.db, intent.id)!;
    expect(row.state).toBe("applied");
    expect(row.attempts).toBe(1);
    const snapshot = readSnapshot(env.db, "todos")!;
    expect(snapshot.contentHash).toBe(hashFile(env.files.todos));
    expect(snapshot.tasks.map((t) => t.id)).toEqual(["milk-a1"]);
    expect(eventKinds(env.db)).toEqual(["intent.recorded", "intent.applied"]);
    expect(env.runner.mutations()[0]).toEqual(["add", "milk-a1", "buy milk", "--kind", "todo", "--file", env.files.todos, "--json"]);
  });

  test("never issues mv, which is not replay-safe (M0 spike t01)", () => {
    env = makeJournalEnv();
    expect(() => tx(env.db, () => recordIntent(env.db, { file: "todos", verb: "mv" as never, taskId: "x" }))).toThrow("never issues");
  });

  test("applies intents in order per file", async () => {
    env = makeJournalEnv();
    addTodo("a-a1", "first");
    env.record({ file: "todos", verb: "done", taskId: "a-a1", positional: ["a-a1"] });
    env.record({ file: "backlog", verb: "add", taskId: "b-b1", positional: ["b-b1", "task"], flags: { start: true } });
    await env.journal.drain();
    expect(intents(env.db).map((i) => i.state)).toEqual(["applied", "applied", "applied"]);
    expect(readSnapshot(env.db, "todos")!.tasks[0]!.state).toBe("done");
    expect(readSnapshot(env.db, "backlog")!.tasks[0]!.state).toBe("in_flight");
  });

  test("a locked file blocks later intents for that file only, with the backoff schedule", async () => {
    env = makeJournalEnv();
    env.runner.intercept = (args) => (args.includes(env.files.todos) && args[0] !== "list" ? LOCKED : null);
    addTodo("a-a1", "first");
    addTodo("b-b1", "second");
    env.record({ file: "backlog", verb: "add", taskId: "c-c1", positional: ["c-c1", "other file"] });
    await env.journal.drain();
    expect(intents(env.db).map((i) => [i.task_id, i.state, i.attempts])).toEqual([
      ["a-a1", "pending", 1],
      ["b-b1", "pending", 0],
      ["c-c1", "applied", 1],
    ]);
    // Not due yet: nothing runs.
    env.clock.now += BACKOFF_MS[0] - 1;
    await env.journal.drain();
    expect(getIntent(env.db, intents(env.db)[0]!.id)!.attempts).toBe(1);
    env.clock.now += 1;
    await env.journal.drain();
    expect(getIntent(env.db, intents(env.db)[0]!.id)!.attempts).toBe(2);
    expect(eventKinds(env.db).filter((k) => k === "intent.retry").length).toBe(2);
  });

  test("opens one P1 'backlog out of sync' item after five failures and resolves it on success", async () => {
    env = makeJournalEnv();
    env.runner.intercept = (args) => (args[0] === "add" ? LOCKED : null);
    const intent = addTodo("a-a1", "first");
    for (let attempt = 1; attempt <= FAILURES_BEFORE_ITEM + 1; attempt++) {
      await env.journal.drain();
      env.clock.now += 11 * 60_000;
    }
    const item = findOpenItem(env.db, "backlog_out_of_sync", "a-a1")!;
    expect(item).toMatchObject({ lane: "P1", class: "actionable" });
    expect(item.line).toContain(`${env.files.todos}.lock`);
    expect(openItems(env.db).length).toBe(1);
    env.runner.intercept = null;
    await env.journal.drain();
    expect(getIntent(env.db, intent.id)!.state).toBe("applied");
    expect(findOpenItem(env.db, "backlog_out_of_sync", "a-a1")).toBeNull();
  });

  test("a lock left by a tasks-axi that is gone (ended mid-write by a restart's recovery) is removed and the intent applies", async () => {
    env = makeJournalEnv();
    const ended = Bun.spawnSync(["true"]);
    writeFileSync(`${env.files.todos}.lock`, `${ended.pid}:nonce:${Date.now()}:1\n`);
    const intent = addTodo("a-a1", "first");
    await env.journal.drain();
    expect(getIntent(env.db, intent.id)!.state).toBe("applied");
    expect(existsSync(`${env.files.todos}.lock`)).toBe(false);
    expect(env.logs.some((l) => l.includes(`left by tasks-axi pid ${ended.pid}, which is gone`))).toBe(true);
  });

  test("a lock whose holder still exists is kept, and the intent waits on it", async () => {
    env = makeJournalEnv();
    const token = `${process.pid}:nonce:${Date.now()}:1\n`;
    writeFileSync(`${env.files.todos}.lock`, token);
    env.runner.intercept = (args) => (args[0] === "add" ? LOCKED : null);
    const intent = addTodo("a-a1", "first");
    await env.journal.drain();
    expect(getIntent(env.db, intent.id)!).toMatchObject({ state: "pending", attempts: 1 });
    expect(readFileSync(`${env.files.todos}.lock`, "utf8")).toBe(token);
  });

  test("a permanent failure marks the intent failed, opens an item and lets the next intent run", async () => {
    env = makeJournalEnv();
    const bad = addTodo("bad-a1", "since (since 2026-01-01)");
    const good = addTodo("good-b1", "fine title");
    await env.journal.drain();
    expect(getIntent(env.db, bad.id)).toMatchObject({ state: "failed" });
    expect(getIntent(env.db, bad.id)!.last_error).toContain("VALIDATION_ERROR");
    expect(getIntent(env.db, good.id)!.state).toBe("applied");
    expect(findOpenItem(env.db, "backlog_out_of_sync", "bad-a1")).not.toBeNull();
  });

  test("a replayed add whose first run already landed is applied, not duplicated", async () => {
    env = makeJournalEnv();
    const intent = addTodo("milk-a1", "buy milk");
    // The crash case: tasks-axi ran, the daemon died before marking the intent applied.
    await env.runner.real.run(["add", "milk-a1", "buy milk", "--kind", "todo", "--file", env.files.todos, "--json"]);
    await env.journal.drain();
    expect(getIntent(env.db, intent.id)!.state).toBe("applied");
    expect(countOccurrences(readFileSync(env.files.todos, "utf8"), "milk-a1")).toBe(1);
    const applied = env.db.query("SELECT payload FROM events WHERE kind = 'intent.applied'").get() as { payload: string };
    expect(JSON.parse(applied.payload).already).toBe(true);
  });

  test("an add that fails permanently but whose task exists counts as applied", async () => {
    env = makeJournalEnv();
    await env.runner.real.run(["add", "x-a1", "exists", "--file", env.files.todos, "--json"]);
    env.runner.intercept = (args) => (args[0] === "add" ? { exitCode: 1, stdout: 'error: "duplicate id"\ncode: NOT_FOUND\n', stderr: "", timedOut: false } : null);
    const intent = addTodo("x-a1", "exists");
    await env.journal.drain();
    expect(getIntent(env.db, intent.id)!.state).toBe("applied");
  });

  test("a write it cannot read back keeps the old hash, so the watcher re-reads the file", async () => {
    env = makeJournalEnv();
    expect((await env.watcher.check("todos", "test")).outcome).toBe("baseline");
    await env.runner.real.run(["add", "x-a1", "exists", "--file", env.files.todos, "--json"]);
    env.runner.intercept = (args) => {
      if (args[0] === "list") return { exitCode: 1, stdout: "", stderr: "timed out", timedOut: true };
      if (args[0] === "add") return { exitCode: 1, stdout: 'error: "duplicate id"\ncode: NOT_FOUND\n', stderr: "", timedOut: false };
      return null;
    };
    const intent = addTodo("x-a1", "exists");
    await env.journal.drain();
    expect(getIntent(env.db, intent.id)!.state).toBe("applied");
    expect(readSnapshot(env.db, "todos")!.contentHash).not.toBe(hashFile(env.files.todos));
    env.runner.intercept = null;
    expect((await env.watcher.check("todos", "test")).outcome).toBe("edited");
    expect(readSnapshot(env.db, "todos")!.tasks.map((t) => t.id)).toEqual(["x-a1"]);
  });

  test("a replayed rm whose first run already removed the task is applied, not failed", async () => {
    env = makeJournalEnv();
    addTodo("milk-a1", "buy milk");
    const first = env.record({ file: "todos", verb: "rm", taskId: "milk-a1", positional: ["milk-a1"] });
    const replay = env.record({ file: "todos", verb: "rm", taskId: "milk-a1", positional: ["milk-a1"] });
    await env.journal.drain();
    expect(getIntent(env.db, first.id)!.state).toBe("applied");
    expect(getIntent(env.db, replay.id)!.state).toBe("applied");
    expect(readSnapshot(env.db, "todos")!.tasks).toEqual([]);
    expect(findOpenItem(env.db, "backlog_out_of_sync", "milk-a1")).toBeNull();
    const payload = JSON.parse((env.db.query("SELECT payload FROM events WHERE kind = 'intent.applied' ORDER BY seq DESC LIMIT 1").get() as { payload: string }).payload);
    expect(payload).toMatchObject({ verb: "rm", already: true });
  });

  test("keeps intents pending while tasks-axi is missing", async () => {
    env = makeJournalEnv({ runnerMissing: true });
    const intent = addTodo("a-a1", "first");
    await env.journal.drain();
    expect(getIntent(env.db, intent.id)).toMatchObject({ state: "pending", attempts: 1 });
    expect(getIntent(env.db, intent.id)!.last_error).toContain("TOOL_MISSING");
  });

  test("awaitSettled resolves on application, or returns the pending row at the timeout", async () => {
    env = makeJournalEnv();
    const intent = addTodo("a-a1", "first");
    const waiting = env.journal.awaitSettled(intent.id, 5_000);
    env.journal.kick();
    expect((await waiting)!.state).toBe("applied");
    env.runner.intercept = () => LOCKED;
    const stuck = addTodo("b-b1", "second");
    env.journal.kick();
    const row = await env.journal.awaitSettled(stuck.id, 200);
    expect(row!.state).toBe("pending");
  });

  test("block records a blocked-by edge, and repeats harmlessly", async () => {
    env = makeJournalEnv();
    env.record({ file: "backlog", verb: "add", taskId: "a-1", positional: ["a-1", "A"], flags: { kind: "ship" } });
    env.record({ file: "backlog", verb: "add", taskId: "b-1", positional: ["b-1", "B"], flags: { kind: "decision" } });
    env.record({ file: "backlog", verb: "block", taskId: "a-1", positional: ["a-1"], flags: { by: "b-1" } });
    env.record({ file: "backlog", verb: "block", taskId: "a-1", positional: ["a-1"], flags: { by: "b-1" } });
    await env.journal.drain();
    expect(readSnapshot(env.db, "backlog")!.tasks.find((t) => t.id === "a-1")!.deps).toEqual(["blocked-by:b-1"]);
    expect(env.runner.mutations().filter((m) => m[0] === "block")[0]).toEqual(["block", "a-1", "--by", "b-1", "--file", env.files.backlog, "--json"]);
  });
});
