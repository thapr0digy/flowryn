import { afterEach, describe, expect, test } from "bun:test";
import { accountById } from "../../src/config/accounts.ts";
import { defaultConfig } from "../../src/config/config.ts";
import { workflowFor } from "../../src/config/workflows.ts";
import { tx } from "../../src/db/db.ts";
import { createRun } from "../../src/lifecycle/dispatch.ts";
import { deliveryModeNow, followProjectMode, getProject, staleTaskModes } from "../../src/lifecycle/projects.ts";
import { queueTask } from "../../src/lifecycle/queued.ts";
import { makeJournalEnv, type JournalEnv } from "../helpers/journal-env.ts";

/**
 * A task with no override delivers by its project's mode as it is now, not as it was when the task
 * was filed (docs/notes/2026-12-09-a-task-s-55.md).
 */

let env: JournalEnv;
afterEach(async () => {
  await env.cleanup();
});

/** A local-only project with tasks filed now; the test then moves the project to direct-PR. */
async function setup(tasks: { id: string; kind?: "ship" | "scout" }[]): Promise<void> {
  env = makeJournalEnv();
  env.db.query("INSERT INTO projects (id, repo_url, path, default_branch, delivery_mode) VALUES ('web', 'u', '/w', 'main', 'local-only')").run();
  for (const t of tasks) {
    tx(env.db, () => queueTask(env.db, { taskId: t.id, title: t.id, body: "x", kind: t.kind ?? "ship", project: getProject(env.db, "web")!, priority: null, blockedBy: [], now: env.clock.now }));
  }
  await env.journal.drain();
}

function moveProject(to: string): void {
  env.db.query("UPDATE projects SET delivery_mode = ?1 WHERE id = 'web'").run(to);
}

function run(taskId: string, state: string): void {
  env.db
    .query(
      `INSERT INTO runs (id, task_id, harness, harness_version, state, liveness, workflow, stage, worktree_path, branch, base_sha, token_hash, started_at, updated_at)
       VALUES (?1, ?2, 'claude', '1', ?3, 'dead', 'fix', 'build', '/tmp/wt', 'b', 'abc', ?1, 1, 1)`,
    )
    .run(`r-${taskId}`, taskId, state);
}

function mode(taskId: string): string {
  return (env.db.query("SELECT delivery_mode FROM task_policy WHERE task_id = ?1").get(taskId) as { delivery_mode: string }).delivery_mode;
}

function followed(): { task_id: string; payload: Record<string, unknown> }[] {
  return (env.db.query("SELECT task_id, payload FROM events WHERE kind = 'task.mode_followed' ORDER BY seq").all() as { task_id: string; payload: string }[]).map((e) => ({ task_id: e.task_id, payload: JSON.parse(e.payload) as Record<string, unknown> }));
}

describe("a task follows its project's delivery mode", () => {
  test("a task filed local-only takes the project's direct-PR, with one event; an override, a scout and a delivered run keep theirs", async () => {
    await setup([{ id: "plain" }, { id: "pinned" }, { id: "delivered" }, { id: "failed" }, { id: "report", kind: "scout" }]);
    env.db.query("UPDATE task_policy SET mode_reason = 'fixture repo' WHERE task_id = 'pinned'").run();
    run("delivered", "ready");
    run("failed", "failed");
    moveProject("direct-PR");

    expect(staleTaskModes(env.db, { projectId: "web" }).map((s) => s.task_id)).toEqual(["failed", "plain"]);
    const changed = tx(env.db, () => followProjectMode(env.db, { projectId: "web" }, "project set", env.clock.now, "cli"));
    expect(changed).toEqual(["failed", "plain"]);
    expect([mode("plain"), mode("failed"), mode("pinned"), mode("delivered"), mode("report")]).toEqual(["direct-PR", "direct-PR", "local-only", "local-only", "local-only"]);
    expect(followed()).toEqual([
      { task_id: "failed", payload: { project: "web", from: "local-only", to: "direct-PR", by: "project set" } },
      { task_id: "plain", payload: { project: "web", from: "local-only", to: "direct-PR", by: "project set" } },
    ]);
    // A second follow finds nothing left to change.
    expect(tx(env.db, () => followProjectMode(env.db, { projectId: "web" }, "project set", env.clock.now, "cli"))).toEqual([]);
  });

  test("deliveryModeNow reads the project's mode for a stale task without changing it, and the task's own with an override", async () => {
    await setup([{ id: "plain" }, { id: "pinned" }]);
    env.db.query("UPDATE task_policy SET mode_reason = 'fixture repo' WHERE task_id = 'pinned'").run();
    moveProject("direct-PR");
    expect(deliveryModeNow(env.db, { task_id: "plain", delivery_mode: "local-only" })).toBe("direct-PR");
    expect(deliveryModeNow(env.db, { task_id: "pinned", delivery_mode: "local-only" })).toBe("local-only");
    expect(mode("plain")).toBe("local-only");
    expect(followed()).toEqual([]);
  });

  test("a queued task filed local-only starts under the project's mode as it is now", async () => {
    await setup([{ id: "queued" }]);
    moveProject("direct-PR");
    const config = defaultConfig(env.dir);
    tx(env.db, () =>
      createRun(env.db, config, { taskId: "queued", title: "t", body: "b", project: getProject(env.db, "web")!, kind: "ship", account: accountById(config, "claude"), version: "1", base: "abc", workflow: workflowFor(config, "fix", "ship"), sensitive: false, existing: true, by: "scheduler", override: null, now: env.clock.now }),
    );
    expect(mode("queued")).toBe("direct-PR");
    expect(followed()).toEqual([{ task_id: "queued", payload: { project: "web", from: "local-only", to: "direct-PR", by: "start" } }]);
  });
});
