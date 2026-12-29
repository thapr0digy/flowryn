import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { appendEvent } from "../../src/db/events.ts";
import { correctionsPass, CORRECTIONS_PASS_KIND, CORRECTIONS_SHIPS_KIND } from "../../src/leader/corrections.ts";
import { maintainabilityPass, MAINTAINABILITY_FIXES_KIND } from "../../src/leader/maintainability.ts";
import { listProjects } from "../../src/lifecycle/projects.ts";
import { makeFleetEnv, type FleetEnv } from "../helpers/fleet-env.ts";
import { useIntegrationTimeout } from "../helpers/integration-timeout.ts";

/**
 * Corrections become checks (docs/notes/2026-11-22-phase-corrections-become-7t.md) through a real
 * daemon and the fake harness: the weekly pass's scout starts as a scout of the corrections workflow,
 * its stage names the correct skill, and the checks in its report become ships of the project.
 * test/unit/corrections.test.ts covers the list, the pass and the filing rules.
 */

useIntegrationTimeout();

const envs: FleetEnv[] = [];
afterEach(async () => {
  for (const env of envs.splice(0)) await env.cleanup();
});

describe("the weekly corrections scout", () => {
  test("starts as a scout with the correct skill; the checks its report cites twice become ships; the rest are refused", async () => {
    const env = await makeFleetEnv();
    envs.push(env);
    // Manual autonomy: the phases wait, so the test starts the scout itself and the filed ships stay queued.
    expect((await env.json(["project", "set", "web", "--autonomy", "manual"])).code).toBe(0);
    // A UI default (design review first): a filed check is a test, lint or doc rule, so it still starts in `auto`.
    expect((await env.json(["project", "set", "web", "--workflow", "feature-ui"])).code).toBe(0);
    for (const lesson of ["User: labels are single words.", "User: no section titles splitting one table."]) {
      expect((await env.json(["learn", "--project", "web", "--correction", lesson])).code).toBe(0);
    }
    const report = [
      "# Corrections in web",
      "## Short answer",
      "One class: clutter.",
      "## Checks to ship",
      "### Labels are single words",
      "Evidence: l1, l2",
      "Enforcer: test",
      "Law: | Labels are single words | test/ui/labels.test.ts | fails at 1a2b3c4 |",
      "A test over every label.",
      "### A one-off",
      "Evidence: l1",
      "Words.",
      "## Classes not filed",
      "None.",
    ].join("\\n");
    const db = env.h.db();
    const pass = correctionsPass(db, listProjects(db), Date.now())!;
    expect(pass.filed.map((f) => [f.project, f.corrections])).toEqual([["web", 2]]);
    const scout = pass.filed[0]!.task;
    db.query("UPDATE plan_phases SET body = body || ?2 WHERE task_id = ?1").run(scout, `\nFAKE: deliver-raw report.md ${report}\nFAKE: sleep 30000`);
    db.close();

    const started = await env.json(["dispatch", "web", "--task", scout, "--harness", "claude"]);
    expect(started.code).toBe(0);
    const run = (started.reply.data as { run: string }).run;
    expect((started.reply.data as { workflow: string }).workflow).toBe("corrections");
    await env.waitRun(run, (r) => r.state === "landed" || r.state === "cleaned", "the scout's report landed");
    expect(readFileSync(join(env.h.stateDir, "runs", run, "task.md"), "utf8")).toContain(join(env.h.stateDir, "skills", "correct", "SKILL.md"));

    const check = env.h.db();
    expect(check.query("SELECT kind, workflow FROM task_policy WHERE task_id = ?1").get(scout)).toEqual({ kind: "scout", workflow: "corrections" });
    const event = check.query("SELECT payload FROM events WHERE kind = ?1 AND run_id = ?2").get(CORRECTIONS_SHIPS_KIND, run) as { payload: string };
    const filed = JSON.parse(event.payload) as { plan: string; ships: string[]; refused: { title: string; why: string }[] };
    expect(filed.ships).toHaveLength(1);
    expect(filed.refused).toEqual([{ title: "A one-off", why: "cites 1 correction; a class needs 2" }]);
    expect(check.query("SELECT title, workflow FROM plan_phases WHERE task_id = ?1").get(filed.ships[0]!)).toEqual({ title: "Labels are single words", workflow: "auto" });
    const item = check.query("SELECT line FROM items WHERE run_id = ?1 AND kind = 'report_ready'").get(run) as { line: string };
    check.close();
    expect(item.line).toContain(`; 1 check filed as ships (${filed.plan}), 1 refused`);

    const shipped = await env.json(["dispatch", "web", "--task", filed.ships[0]!, "--harness", "claude"]);
    expect(shipped.code).toBe(0);
    expect((shipped.reply.data as { workflow: string }).workflow).toBe("auto");
  });
});

describe("the weekly maintainability scout (docs/notes/2026-12-01-a-weekly-maintainability-45.md)", () => {
  test("starts as a scout; the fixes its report ranks first become fix ships; a bad entry is refused", async () => {
    const env = await makeFleetEnv();
    envs.push(env);
    const listed = async () => ((await env.json(["project", "list"])).reply.data as { projects: { id: string; maintainability_scout: string }[] }).projects.find((p) => p.id === "web")!.maintainability_scout;
    expect(await listed()).toBe("off");
    const set = await env.json(["project", "set", "web", "--autonomy", "manual", "--maintainability-scout", "on"]);
    expect(set.code).toBe(0);
    expect((set.reply.data as { project: { maintainability_scout: string } }).project.maintainability_scout).toBe("on");
    expect(await listed()).toBe("on");
    const report = [
      "# Maintainability in web",
      "## Short answer",
      "One repeated bug.",
      "## Fixes to ship",
      "### Every handler forgets the tenant check",
      "Kind: pattern",
      "Where: src/handlers/a.ts:20, src/handlers/b.ts:31",
      "Check the tenant in the shared middleware once.",
      "### A style nit",
      "Kind: style",
      "Where: src/a.ts:1",
      "Words.",
      "## Not filed",
      "None.",
    ].join("\\n");
    const db = env.h.db();
    const now = Date.now();
    db.query("INSERT INTO task_policy (task_id, project_id, kind, delivery_mode, yolo, workflow, created_at) VALUES ('web-landed-a1', 'web', 'ship', 'local-only', 0, 'fix', ?1)").run(now - 60_000);
    appendEvent(db, { source: "daemon", kind: "run.landed", taskId: "web-landed-a1", payload: {}, ts: now - 60_000 });
    // Last week's weekly pass: the first pass ever files nothing.
    appendEvent(db, { source: "daemon", kind: CORRECTIONS_PASS_KIND, payload: {}, ts: now - 7 * 86_400_000 });
    const pass = maintainabilityPass(db, listProjects(db), now);
    expect(pass.filed.map((f) => f.project)).toEqual(["web"]);
    const scout = pass.filed[0]!.task;
    db.query("UPDATE plan_phases SET body = body || ?2 WHERE task_id = ?1").run(scout, `\nFAKE: deliver-raw report.md ${report}\nFAKE: sleep 30000`);
    db.close();

    const started = await env.json(["dispatch", "web", "--task", scout, "--harness", "claude"]);
    expect(started.code).toBe(0);
    const run = (started.reply.data as { run: string }).run;
    expect((started.reply.data as { workflow: string }).workflow).toBe("scout");
    await env.waitRun(run, (r) => r.state === "landed" || r.state === "cleaned", "the scout's report landed");

    const check = env.h.db();
    const event = check.query("SELECT payload FROM events WHERE kind = ?1 AND run_id = ?2").get(MAINTAINABILITY_FIXES_KIND, run) as { payload: string };
    const filed = JSON.parse(event.payload) as { plan: string; ships: string[]; refused: { title: string; why: string }[] };
    expect(filed.ships).toHaveLength(1);
    expect(filed.refused).toEqual([{ title: "A style nit", why: "Kind: must be one of pattern, duplication, dead code, complexity, option" }]);
    expect(check.query("SELECT title, workflow FROM plan_phases WHERE task_id = ?1").get(filed.ships[0]!)).toEqual({ title: "Every handler forgets the tenant check", workflow: "fix" });
    const item = check.query("SELECT line FROM items WHERE run_id = ?1 AND kind = 'report_ready'").get(run) as { line: string };
    check.close();
    expect(item.line).toContain(`; 1 fix filed as ships (${filed.plan}), 1 refused`);
  });
});
