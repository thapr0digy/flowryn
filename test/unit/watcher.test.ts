import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import { findOpenItem } from "../../src/attention/items.ts";
import { hashToken } from "../../src/api/auth.ts";
import { tx } from "../../src/db/db.ts";
import { MAX_REAPPLY_DEPTH } from "../../src/journal/watcher.ts";
import { readSnapshot, writeSnapshot } from "../../src/journal/snapshot.ts";
import { countOccurrences } from "../helpers/harness.ts";
import { eventKinds, intents, makeJournalEnv, type JournalEnv } from "../helpers/journal-env.ts";

let env: JournalEnv;
afterEach(async () => {
  await env.cleanup();
});

function addTodo(id: string, title: string, body?: string) {
  return env.record({ file: "todos", verb: "add", taskId: id, positional: [id, title], flags: { kind: "todo", ...(body ? { body } : {}) } });
}

function lastEventPayload(kind: string): Record<string, unknown> {
  const row = env.db.query("SELECT payload FROM events WHERE kind = ?1 ORDER BY seq DESC LIMIT 1").get(kind) as { payload: string };
  return JSON.parse(row.payload) as Record<string, unknown>;
}

function insertLiveRun() {
  const now = env.clock.now;
  tx(env.db, () => {
    env.db.query("INSERT INTO projects (id, repo_url, path, default_branch, delivery_mode) VALUES ('web', 'u', '/w', 'main', 'no-mistakes')").run();
    env.db.query("INSERT INTO task_policy (task_id, project_id, kind, delivery_mode, yolo, workflow, created_at) VALUES ('fix-a1', 'web', 'ship', 'no-mistakes', 0, 'fix', ?1)").run(now);
    env.db
      .query(
        `INSERT INTO runs (id, task_id, harness, harness_version, state, liveness, workflow, stage, worktree_path, branch, base_sha, token_hash, started_at, updated_at)
         VALUES ('r1', 'fix-a1', 'claude', 'v', 'running', 'busy', 'fix', 'build', '/wt', 'b', 's', ?1, ?2, ?2)`,
      )
      .run(hashToken("t"), now);
  });
}

function deleteLines(...ids: string[]) {
  const kept = readFileSync(env.files.todos, "utf8")
    .split("\n")
    .filter((line) => !ids.some((id) => line.includes(id)));
  writeFileSync(env.files.todos, kept.join("\n"));
}

describe("backlog watcher (fake hand edits)", () => {
  test("the first read is a baseline; an unchanged hash is a no-op", async () => {
    env = makeJournalEnv();
    expect((await env.watcher.check("todos", "test")).outcome).toBe("baseline");
    expect((await env.watcher.check("todos", "test")).outcome).toBe("unchanged");
    addTodo("a-a1", "journal write");
    await env.journal.drain();
    // The journal's own write is not an edit: it stored the new hash.
    expect((await env.watcher.check("todos", "test")).outcome).toBe("unchanged");
    expect(eventKinds(env.db)).not.toContain("backlog.edited");
  });

  test("a snapshot holding list's cut text is read again once, whole, though the file has not changed", async () => {
    env = makeJournalEnv();
    const title = `long ${"t".repeat(100)}`;
    addTodo("a-a1", title, `notes ${"n".repeat(600)}`);
    await env.journal.drain();
    // The journal's own read after the add already holds the whole text.
    expect((await env.watcher.check("todos", "test")).outcome).toBe("unchanged");
    const whole = readSnapshot(env.db, "todos")!;
    expect(whole.tasks[0]!.title).toBe(title);
    // What an earlier version stored: list's cut title, under the file's current hash.
    const cut = whole.tasks.map((t) => ({ ...t, title: `${t.title.slice(0, 80)}\n... (truncated, ${t.title.length} chars total - use show ${t.id} --full to see complete text)` }));
    tx(env.db, () => writeSnapshot(env.db, "todos", whole.contentHash, cut, env.clock.now));
    expect((await env.watcher.check("todos", "test")).outcome).toBe("restored");
    expect(readSnapshot(env.db, "todos")!.tasks[0]!.title).toBe(title);
    expect(eventKinds(env.db)).toContain("backlog.restored");
    expect(eventKinds(env.db)).not.toContain("backlog.edited");
    expect((await env.watcher.check("todos", "test")).outcome).toBe("unchanged");
  });

  test("your edit wins: title, body and done state edited by hand are recorded, not reverted", async () => {
    env = makeJournalEnv({ eraseWindowMs: 0 });
    addTodo("a-a1", "old title", "due: 2026-09-20");
    addTodo("b-b1", "stays");
    await env.journal.drain();
    const edited = readFileSync(env.files.todos, "utf8")
      .replace("old title", "new title")
      .replace("due: 2026-09-20", "due: 2026-10-05")
      .replace("## Done", "- [ ] hand-c1 - added by hand (kind: todo) (since 2026-09-23)\n## Done");
    writeFileSync(env.files.todos, edited);
    const result = await env.watcher.check("todos", "test");
    expect(result.outcome).toBe("edited");
    expect(result.diff!.added).toEqual(["hand-c1"]);
    expect(result.diff!.changed).toEqual([{ id: "a-a1", fields: ["title", "body"] }]);
    expect(result.reapplied).toEqual([]);
    const snapshot = readSnapshot(env.db, "todos")!;
    expect(snapshot.tasks.find((t) => t.id === "a-a1")).toMatchObject({ title: "new title", body: "due: 2026-10-05" });
    expect(lastEventPayload("backlog.edited")).toMatchObject({ file: "todos", added: ["hand-c1"] });
  });

  test("a stale editor buffer that erased a CLI write gets the intent applied again", async () => {
    env = makeJournalEnv();
    addTodo("a-a1", "before the editor opened");
    await env.journal.drain();
    const staleBuffer = readFileSync(env.files.todos, "utf8");
    addTodo("b-b1", "added by the CLI while the editor was open");
    env.record({ file: "todos", verb: "done", taskId: "a-a1", positional: ["a-a1"] });
    await env.journal.drain();
    // The editor saves its stale copy over both CLI writes.
    writeFileSync(env.files.todos, staleBuffer);
    const result = await env.watcher.check("todos", "test");
    expect(result.reapplied!.length).toBe(2);
    await env.journal.drain();
    const tasks = readSnapshot(env.db, "todos")!.tasks;
    expect(tasks.find((t) => t.id === "b-b1")).toBeDefined();
    expect(tasks.find((t) => t.id === "a-a1")!.state).toBe("done");
    expect(countOccurrences(readFileSync(env.files.todos, "utf8"), "b-b1")).toBe(1);
    expect(eventKinds(env.db).filter((k) => k === "intent.reapplied").length).toBe(2);
  });

  test("deleting a just-added to-do by hand is your edit: it stays deleted", async () => {
    env = makeJournalEnv();
    addTodo("a-a1", "keep me");
    await env.journal.drain();
    addTodo("renw-b1", "Renw passport");
    await env.journal.drain();
    deleteLines("renw-b1");
    const result = await env.watcher.check("todos", "test");
    expect(result.diff!.removed).toEqual(["renw-b1"]);
    expect(result.reapplied).toEqual([]);
    expect(result.undone).toEqual(["renw-b1"]);
    expect(lastEventPayload("intent.undone")).toMatchObject({ file: "todos", verb: "add" });
    await env.journal.drain();
    expect(readFileSync(env.files.todos, "utf8")).not.toContain("renw-b1");
    expect(readSnapshot(env.db, "todos")!.tasks.map((t) => t.id)).toEqual(["a-a1"]);
  });

  test("restoring a just-removed to-do by hand is your edit: it stays", async () => {
    env = makeJournalEnv();
    addTodo("a-a1", "keep");
    addTodo("b-b2", "restore me");
    await env.journal.drain();
    const before = readFileSync(env.files.todos, "utf8");
    env.record({ file: "todos", verb: "rm", taskId: "b-b2", positional: ["b-b2"] });
    await env.journal.drain();
    expect(readFileSync(env.files.todos, "utf8")).not.toContain("b-b2");
    writeFileSync(env.files.todos, before);
    const result = await env.watcher.check("todos", "test");
    expect(result.outcome).toBe("edited");
    expect(result.reapplied).toEqual([]);
    await env.journal.drain();
    expect(readSnapshot(env.db, "todos")!.tasks.map((t) => t.id).toSorted()).toEqual(["a-a1", "b-b2"]);
  });

  test("deleting a just-added to-do that was also updated keeps it deleted", async () => {
    env = makeJournalEnv();
    addTodo("a-a1", "keep me");
    await env.journal.drain();
    const preAdd = readFileSync(env.files.todos, "utf8");
    addTodo("renw-b1", "Renw passport");
    env.record({ file: "todos", verb: "update", taskId: "renw-b1", positional: ["renw-b1"], flags: { priority: "1" } });
    await env.journal.drain();
    deleteLines("renw-b1");
    expect(readFileSync(env.files.todos, "utf8")).toBe(preAdd);
    const result = await env.watcher.check("todos", "test");
    expect(result.reapplied).toEqual([]);
    expect(result.undone).toEqual(["renw-b1"]);
    expect(lastEventPayload("intent.undone")).toMatchObject({ file: "todos", verb: "add" });
    await env.journal.drain();
    expect(readSnapshot(env.db, "todos")!.tasks.map((t) => t.id)).toEqual(["a-a1"]);
  });

  test("a deletion already accepted stays deleted when a later rollback is detected", async () => {
    env = makeJournalEnv();
    addTodo("renw-b1", "Renw passport");
    addTodo("a-a1", "keep me");
    await env.journal.drain();
    deleteLines("renw-b1");
    expect((await env.watcher.check("todos", "test")).reapplied).toEqual([]);
    env.record({ file: "todos", verb: "done", taskId: "a-a1", positional: ["a-a1"] });
    await env.journal.drain();
    await env.runner.real.run(["reopen", "a-a1", "--file", env.files.todos, "--json"]);
    const result = await env.watcher.check("todos", "test");
    expect(result.reapplied!.length).toBe(1);
    await env.journal.drain();
    const tasks = readSnapshot(env.db, "todos")!.tasks;
    expect(tasks.map((t) => [t.id, t.state])).toEqual([["a-a1", "done"]]);
  });

  test("restoring the exact bytes from before three adds is a hand deletion: all three stay deleted", async () => {
    env = makeJournalEnv();
    addTodo("x-x1", "already there");
    await env.journal.drain();
    const preAdd = readFileSync(env.files.todos, "utf8");
    for (const id of ["a-a1", "b-b1", "c-c1"]) addTodo(id, `added ${id}`);
    await env.journal.drain();
    writeFileSync(env.files.todos, preAdd);
    const result = await env.watcher.check("todos", "test");
    expect(result.reapplied).toEqual([]);
    expect(result.undone!.toSorted()).toEqual(["a-a1", "b-b1", "c-c1"]);
    expect(eventKinds(env.db).filter((k) => k === "intent.undone").length).toBe(3);
    await env.journal.drain();
    expect(readSnapshot(env.db, "todos")!.tasks.map((t) => t.id)).toEqual(["x-x1"]);
  });

  test("deleting three just-added to-dos by hand to new content keeps all three deleted", async () => {
    env = makeJournalEnv();
    addTodo("x-x1", "already there");
    await env.journal.drain();
    for (const id of ["a-a1", "b-b1", "c-c1"]) addTodo(id, `added ${id}`);
    await env.journal.drain();
    deleteLines("a-a1", "b-b1", "c-c1");
    writeFileSync(env.files.todos, readFileSync(env.files.todos, "utf8").replace("already there", "already there, renamed"));
    const result = await env.watcher.check("todos", "test");
    expect(result.diff!.removed.toSorted()).toEqual(["a-a1", "b-b1", "c-c1"]);
    expect(result.reapplied).toEqual([]);
    expect(readSnapshot(env.db, "todos")!.tasks.map((t) => t.id)).toEqual(["x-x1"]);
  });

  test("a rollback to bytes from before a hand deletion re-applies the rest, not the deleted task", async () => {
    env = makeJournalEnv();
    addTodo("x-x1", "already there");
    await env.journal.drain();
    const preAdd = readFileSync(env.files.todos, "utf8");
    addTodo("renw-b1", "Renw passport");
    addTodo("a-a1", "keep me");
    env.record({ file: "todos", verb: "done", taskId: "x-x1", positional: ["x-x1"] });
    await env.journal.drain();
    deleteLines("renw-b1");
    await env.watcher.check("todos", "test");
    writeFileSync(env.files.todos, preAdd);
    const result = await env.watcher.check("todos", "test");
    expect(result.reapplied!.length).toBe(2);
    expect(result.undone).toEqual([]);
    await env.journal.drain();
    const tasks = readSnapshot(env.db, "todos")!.tasks;
    expect(tasks.map((t) => [t.id, t.state]).toSorted()).toEqual([["a-a1", "queued"], ["x-x1", "done"]]);
  });

  test("a whole-file revert to older content re-applies the journal", async () => {
    env = makeJournalEnv();
    addTodo("a-a1", "first");
    await env.journal.drain();
    const older = readFileSync(env.files.todos, "utf8");
    addTodo("b-b1", "second");
    env.record({ file: "todos", verb: "done", taskId: "a-a1", positional: ["a-a1"] });
    await env.journal.drain();
    writeFileSync(env.files.todos, older);
    const result = await env.watcher.check("todos", "test");
    expect(result.reapplied!.length).toBe(2);
    await env.journal.drain();
    const tasks = readSnapshot(env.db, "todos")!.tasks;
    expect(tasks.find((t) => t.id === "b-b1")).toBeDefined();
    expect(tasks.find((t) => t.id === "a-a1")!.state).toBe("done");
  });

  test("a rewound task gets every later intent back, in order", async () => {
    env = makeJournalEnv();
    addTodo("a-a1", "task", "notes");
    await env.journal.drain();
    const staleBuffer = readFileSync(env.files.todos, "utf8");
    env.record({ file: "todos", verb: "update", taskId: "a-a1", positional: ["a-a1"], flags: { body: "due: 2026-10-01\nnotes" } });
    env.record({ file: "todos", verb: "update", taskId: "a-a1", positional: ["a-a1"], flags: { body: "due: 2026-10-05\nnotes" } });
    await env.journal.drain();
    writeFileSync(env.files.todos, staleBuffer);
    await env.watcher.check("todos", "test");
    await env.journal.drain();
    expect(readSnapshot(env.db, "todos")!.tasks[0]!.body).toBe("due: 2026-10-05\nnotes");
  });

  test("outside the erase window the file is taken as your edit", async () => {
    env = makeJournalEnv({ eraseWindowMs: 60_000 });
    addTodo("a-a1", "task");
    await env.journal.drain();
    env.clock.now += 120_000;
    writeFileSync(env.files.todos, "# Backlog\n\n## In flight\n## Queued\n## Done\n");
    const result = await env.watcher.check("todos", "test");
    expect(result.diff!.removed).toEqual(["a-a1"]);
    expect(result.reapplied).toEqual([]);
  });

  test("an editor that keeps winning is left alone after the re-apply cap", async () => {
    env = makeJournalEnv();
    addTodo("x-x1", "already there");
    await env.journal.drain();
    env.clock.now += 2 * 60 * 60 * 1000;
    const stale = readFileSync(env.files.todos, "utf8");
    addTodo("a-a1", "task");
    env.record({ file: "todos", verb: "done", taskId: "x-x1", positional: ["x-x1"] });
    await env.journal.drain();
    let reapplies = 0;
    for (let round = 0; round < MAX_REAPPLY_DEPTH + 2; round++) {
      writeFileSync(env.files.todos, stale);
      const result = await env.watcher.check("todos", "test");
      reapplies += result.reapplied?.length ?? 0;
      await env.journal.drain();
    }
    expect(reapplies).toBe(2 * MAX_REAPPLY_DEPTH);
  });

  test("a hand edit that contradicts a live run opens one divergence and leaves the run alone", async () => {
    env = makeJournalEnv();
    insertLiveRun();
    env.record({ file: "backlog", verb: "add", taskId: "fix-a1", positional: ["fix-a1", "fix the thing"], flags: { kind: "ship", start: true } });
    await env.journal.drain();
    env.clock.now += 2 * 60 * 60 * 1000; // past the erase window: this is your edit
    // You move the in-flight task back to Queued by hand, with tasks-axi itself.
    await env.runner.real.run(["reopen", "fix-a1", "--file", env.files.backlog, "--json"]);
    const result = await env.watcher.check("backlog", "test");
    expect(result.divergences).toEqual(["d1"]);
    const divergence = env.db.query("SELECT * FROM divergences WHERE id = 'd1'").get() as Record<string, unknown>;
    expect(divergence).toMatchObject({ run_id: "r1", task_id: "fix-a1", higher: "run", lower: "backlog", resolved_at: null });
    expect(findOpenItem(env.db, "divergence", "fix-a1")!.lane).toBe("P1");
    expect((env.db.query("SELECT state FROM runs WHERE id = 'r1'").get() as { state: string }).state).toBe("running");
    // A further edit does not open a second divergence for the same run.
    await env.runner.real.run(["hold", "fix-a1", "--reason", "later", "--file", env.files.backlog, "--json"]);
    expect((await env.watcher.check("backlog", "test")).divergences).toEqual([]);
    expect(intents(env.db).length).toBe(1);
  });

  test("a live run's task is never re-applied inside the erase window; the edit is a divergence", async () => {
    env = makeJournalEnv();
    insertLiveRun();
    env.record({ file: "backlog", verb: "add", taskId: "fix-a1", positional: ["fix-a1", "fix the thing"], flags: { kind: "ship" } });
    env.record({ file: "backlog", verb: "start", taskId: "fix-a1", positional: ["fix-a1"] });
    await env.journal.drain();
    await env.runner.real.run(["reopen", "fix-a1", "--file", env.files.backlog, "--json"]);
    const result = await env.watcher.check("backlog", "test");
    expect(result.reapplied).toEqual([]);
    expect(result.divergences).toEqual(["d1"]);
    expect(intents(env.db).length).toBe(2);
  });

  // The OS delivers directory events with no deadline (FSEvents under load took over 8 s), so these
  // tests fire the directory watch's change event themselves and check what the watcher does with it.
  async function handEditUnderFakeWatch(): Promise<(filename: string) => void> {
    const listeners = new Map<string, (filename: string | null) => void>();
    env = makeJournalEnv({
      eraseWindowMs: 0,
      watchDir: (dir, onChange) => {
        listeners.set(dir, onChange);
        return { close: () => listeners.delete(dir) };
      },
    });
    await env.watcher.start();
    expect([...listeners.keys()]).toEqual([env.dir]);
    addTodo("a-a1", "task");
    await env.journal.drain();
    writeFileSync(env.files.todos, readFileSync(env.files.todos, "utf8").replace("task", "renamed"));
    return (filename) => listeners.get(env.dir)!(filename);
  }

  test("the file watch notices an edit without waiting for the periodic check", async () => {
    const fireChange = await handEditUnderFakeWatch();
    fireChange(basename(env.files.todos));
    const deadline = Date.now() + 4_000;
    while (!eventKinds(env.db).includes("backlog.edited") && Date.now() < deadline) await Bun.sleep(25);
    expect(lastEventPayload("backlog.edited")).toMatchObject({ reason: "fs-event", changed: [{ id: "a-a1", fields: ["title"] }] });
  });

  test("a change event for another file in the directory starts no check", async () => {
    const fireChange = await handEditUnderFakeWatch();
    const calls = env.runner.calls.length;
    fireChange("notes.md");
    await Bun.sleep(400); // past the 150 ms debounce: a scheduled check would have started by now
    expect(env.runner.calls.length).toBe(calls);
    expect(eventKinds(env.db)).not.toContain("backlog.edited");
  });
});

describe("hand edits the journal is about to write over", () => {
  test("are diffed first, so a divergence still opens and the edit is recorded", async () => {
    env = makeJournalEnv({ eraseWindowMs: 0 });
    addTodo("a-a1", "first");
    await env.journal.drain();
    // A hand edit lands, then a CLI write to the same file before any watch event is handled.
    writeFileSync(env.files.todos, readFileSync(env.files.todos, "utf8").replace("first", "first, edited by hand"));
    addTodo("b-b1", "second");
    await env.journal.drain();
    const edited = lastEventPayload("backlog.edited");
    expect(edited).toMatchObject({ reason: "before-write", changed: [{ id: "a-a1", fields: ["title"] }] });
    const tasks = readSnapshot(env.db, "todos")!.tasks;
    expect(tasks.map((t) => t.title)).toEqual(["first, edited by hand", "second"]);
  });
});
