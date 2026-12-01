import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeFleetEnv, signInClaude, type FleetEnv } from "../helpers/fleet-env.ts";
import { waitUntil } from "../helpers/harness.ts";
import { useIntegrationTimeout } from "../helpers/integration-timeout.ts";

useIntegrationTimeout();

/**
 * A worker stopped by Claude's safeguards (docs/notes/2026-12-01-a-security-project-pm.md), through the
 * real daemon, scheduler and launcher with the fake harness: in a project with a safeguard_account it is
 * replaced by a new session on that account, which gets the handoff; on that account a second stop is held
 * for the user; a project without the setting keeps the dialog the user's.
 */

const logins = realpathSync(mkdtempSync(join(tmpdir(), "fl-safeguard-")));
const STD = join(logins, "claude-std");
const DEFENSE = join(logins, "claude-defense");
for (const dir of [STD, DEFENSE]) mkdirSync(dir, { recursive: true });
afterAll(() => rmSync(logins, { recursive: true, force: true }));

const ACCOUNTS = `
[accounts.claude-std]
harness = "claude"
config_dir = ${JSON.stringify(STD)}
[accounts.claude-defense]
harness = "claude"
config_dir = ${JSON.stringify(DEFENSE)}
`;

/** Claude Code 2.1.334's dialog, as one screen line (the fixture in test/fixtures/safeguard-dialog.txt is the real pane). */
const DIALOG =
  "Model switch │ Opus 5.5's safeguards flagged this session. You may be seeing this for the first time. Switch to Opus 4.8 and keep going whenever │ this happens? You can change this later in /config. 1. Switch automatically 2. Stay on Opus 5.5";

const envs: FleetEnv[] = [];
afterEach(async () => {
  for (const env of envs.splice(0)) await env.cleanup();
});

async function fleet(project: string): Promise<FleetEnv> {
  const env = await makeFleetEnv({ extraConfig: `${ACCOUNTS}\n[sched]\npass_ms = 250\n[projects.web]\naccount = "claude-std"\n${project}`, timing: { prompt_suspect_ms: 60_000 } });
  envs.push(env);
  signInClaude(env.h, [STD, DEFENSE]);
  return env;
}

function rows<T>(env: FleetEnv, sql: string, ...params: string[]): T[] {
  const db = env.h.db();
  try {
    return db.query(sql).all(...params) as T[];
  } finally {
    db.close();
  }
}

const items = (env: FleetEnv, run: string) => rows<{ kind: string; state: string; line: string }>(env, "SELECT kind, state, line FROM items WHERE run_id = ?1 ORDER BY opened_at", run);
const events = (env: FleetEnv, run: string, kind: string) => rows<{ payload: string }>(env, "SELECT payload FROM events WHERE run_id = ?1 AND kind = ?2 ORDER BY seq", run, kind);

describe("a worker stopped by Claude's safeguards", () => {
  test("in a project with safeguard_account: a new session on that account takes over with the handoff; stopped there too, it is held for the user", async () => {
    const env = await fleet('safeguard_account = "claude-defense"');
    const { run } = await env.dispatch(`Hunt\nFAKE: sleep 300\nFAKE: prompt ${DIALOG}\nFAKE: sleep 60000`, { kind: "ship" });
    const first = await env.waitRun(run, (r) => r.liveness === "busy" && r.account === "claude-std", "busy on claude-std");
    // Read now: the move closes the old workspace.
    expect(env.herdr.panes.get(first.pane_id!)!.env.CLAUDE_CONFIG_DIR).toBe(STD);
    // The dialog: Flowryn answers nothing; the scheduler stops the old worker and starts a session on claude-defense.
    const moved = await env.waitRun(run, (r) => r.account === "claude-defense" && r.proc_pid !== null && r.proc_pid !== first.proc_pid && r.agent_session !== first.agent_session, "the new session on claude-defense", 30_000);
    expect(moved.state).toBe("running");
    expect(moved.stage).toBe(first.stage);
    expect(env.herdr.panes.get(moved.pane_id!)!.env.CLAUDE_CONFIG_DIR).toBe(DEFENSE);
    expect(JSON.parse(events(env, run, "run.safeguard_moved")[0]!.payload)).toMatchObject({ from: "claude-std", to: "claude-defense", via: "dialog" });
    expect(items(env, run).find((i) => i.kind === "safeguard_moved")!.line).toBe("moved Hunt to claude-defense after a safeguard stop (it was on claude-std)");
    // The new session's task file carries the handoff and the brief.
    const taskFile = readFileSync(join(env.h.stateDir, "runs", run, "task.md"), "utf8");
    expect(taskFile).toContain("Flowryn moved this task to account claude-defense");
    expect(taskFile).toContain("Continue from here");
    expect(taskFile).toContain("FAKE: prompt");
    // The new session hits the same dialog: no second move, a P1 for the user instead, and the dialog stays up.
    await waitUntil(() => items(env, run).some((i) => i.kind === "safeguard_held"), 20_000, "the held P1");
    expect(items(env, run).find((i) => i.kind === "safeguard_held")!.line).toContain("it is on claude-defense, the project's safeguard_account, already");
    expect(events(env, run, "run.safeguard_moved")).toHaveLength(1);
    expect(env.run(run).account).toBe("claude-defense");
  }, 60_000);

  test("a turn ending on a safeguard stop (no dialog) also moves to the safeguard_account, then is held when stopped there too", async () => {
    const env = await fleet('safeguard_account = "claude-defense"');
    const { run } = await env.dispatch(`Hunt\nFAKE: sleep 300\nFAKE: safeguard-stop\nFAKE: sleep 60000`, { kind: "ship" });
    const first = await env.waitRun(run, (r) => r.liveness === "busy" && r.account === "claude-std", "busy on claude-std");
    // The turn ends on a safeguard stop; Flowryn moves the run to claude-defense in a fresh session.
    const moved = await env.waitRun(run, (r) => r.account === "claude-defense" && r.proc_pid !== null && r.proc_pid !== first.proc_pid && r.agent_session !== first.agent_session, "the new session on claude-defense", 30_000);
    expect(moved.state).toBe("running");
    expect(moved.stage).toBe(first.stage);
    expect(env.herdr.panes.get(moved.pane_id!)!.env.CLAUDE_CONFIG_DIR).toBe(DEFENSE);
    expect(JSON.parse(events(env, run, "run.safeguard_moved")[0]!.payload)).toMatchObject({ from: "claude-std", to: "claude-defense", via: "turn_end" });
    const taskFile = readFileSync(join(env.h.stateDir, "runs", run, "task.md"), "utf8");
    expect(taskFile).toContain("Flowryn moved this task to account claude-defense");
    expect(taskFile).toContain("Continue from here");
    // The fresh session on claude-defense ends on the same safeguard stop: no second move, held for the user instead.
    await waitUntil(() => items(env, run).some((i) => i.kind === "safeguard_held"), 20_000, "the held P1");
    expect(items(env, run).find((i) => i.kind === "safeguard_held")!.line).toContain("it is on claude-defense, the project's safeguard_account, already");
    expect(events(env, run, "run.safeguard_moved")).toHaveLength(1);
    expect(env.run(run).account).toBe("claude-defense");
  }, 60_000);

  test("a safeguard_account the project's scope cannot take: no move, held with a P1 explaining why", async () => {
    const env = await fleet('safeguard_account = "claude-work"\n[accounts.claude-work]\nharness = "claude"\nscope = "work"\n[scopes.work]\npaths = ["/nowhere/"]');
    const { run } = await env.dispatch(`Hunt\nFAKE: sleep 300\nFAKE: prompt ${DIALOG}\nFAKE: sleep 60000`, { kind: "ship" });
    await env.waitRun(run, (r) => r.liveness === "busy" && r.account === "claude-std", "busy on claude-std");
    // The dialog comes up; the target account is out of the project's scope, so Flowryn holds instead of moving.
    await waitUntil(() => items(env, run).some((i) => i.kind === "safeguard_held"), 20_000, "the held P1");
    expect(items(env, run).find((i) => i.kind === "safeguard_held")!.line).toContain("claude-work cannot take it");
    expect(events(env, run, "run.safeguard_moved")).toHaveLength(0);
    expect(env.run(run).account).toBe("claude-std");
  }, 30_000);

  test("in a project without it: nothing moves, the dialog stays the user's", async () => {
    const env = await fleet("");
    const { run } = await env.dispatch(`Hunt\nFAKE: sleep 300\nFAKE: prompt ${DIALOG}\nFAKE: sleep 60000`, { kind: "ship" });
    await env.waitRun(run, (r) => r.pane_id !== null, "paned");
    env.herdr.setStatus(env.run(run).pane_id!, "blocked");
    await env.waitRun(run, (r) => r.liveness === "blocked_dialog", "blocked_dialog");
    await Bun.sleep(1_000);
    expect(items(env, run).filter((i) => i.state !== "resolved").map((i) => i.kind)).toEqual(["blocked_prompt"]);
    expect(env.run(run).account).toBe("claude-std");
    expect(events(env, run, "run.safeguard_moved")).toHaveLength(0);
    expect(events(env, run, "run.safeguard_held")).toHaveLength(0);
  }, 30_000);
});
