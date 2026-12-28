import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LEADER_PERMISSIONS } from "../../src/bridges/claude/settings.ts";
import { leaderRules, writeLeaderFiles } from "../../src/bridges/files.ts";
import { DEFAULT_LEADER_TIMING } from "../../src/config/leader.ts";
import { SKILL_DESCRIPTION } from "../../src/bridges/skill.ts";
import { claudeLeaderArgs, leaderEnv, piLeaderArgs } from "../../src/cli/commands/lead.ts";
import { STYLE_BLOCK } from "../../src/harness/contract-text.ts";
import { toolMap } from "../../src/policy/toolkit.ts";
import { localDate } from "../../src/lifecycle/dates.ts";
import { cli, cliJson, readText, REPO_ROOT } from "../helpers/harness.ts";
import { endLeaderEnvs, makeLeaderEnv, waitFor, type LeaderEnv } from "../helpers/leader-env.ts";
import { defaultConfig, loadConfig } from "../../src/config/config.ts";
import { configStaticLayers } from "../../src/policy/static.ts";
import { useIntegrationTimeout } from "../helpers/integration-timeout.ts";

useIntegrationTimeout();

const TOOL_MAP = toolMap("leader");

const WAKE = DEFAULT_LEADER_TIMING.wake_seconds;
const RULES = leaderRules(WAKE);

let env: LeaderEnv | null = null;

afterEach(async () => {
  await endLeaderEnvs();
  env = null;
});

describe("flowryn lead", () => {
  test("writes the leader files: settings with the leader hooks and permissions, the skill, the extension, the style block", async () => {
    env = await makeLeaderEnv();
    const { files } = env;
    const settings = JSON.parse(readFileSync(files.claudeSettings, "utf8"));
    const toolkit = configStaticLayers(loadConfig(env.h.home).config);
    expect(settings.permissions).toEqual({ allow: [...LEADER_PERMISSIONS.allow], ask: [...LEADER_PERMISSIONS.ask], deny: [...LEADER_PERMISSIONS.deny, ...toolkit.permissionsDeny] });
    expect(settings.permissions.deny.slice(0, 3)).toEqual(["Bash(flowryn approve*)", "Bash(flowryn hook *)", "Bash(flowryn leader repin*)"]);
    // The toolkit's static layer: claude-in-chrome hidden, Flowryn's own task files never edited or written.
    expect(settings.permissions.deny).toContain("mcp__claude-in-chrome");
    expect(settings.permissions.deny).toContain(`Edit(/${loadConfig(env.h.home).config.tasks.backlog})`);
    expect(settings.sandbox.filesystem.denyWrite).toEqual(toolkit.denyWrite);
    // docs/notes/2026-12-02-the-right-cache-wy.md: the leader keeps the 1-hour cache; its subagents take 5 minutes.
    expect(settings).toMatchObject({ promptCacheTtl: "1h", subagentPromptCacheTtl: "5m" });
    expect(Object.keys(settings.hooks).toSorted()).toEqual(["Notification", "PostToolUse", "PreToolUse", "SessionEnd", "SessionStart", "Stop", "StopFailure", "UserPromptSubmit"]);
    for (const event of ["SessionStart", "Stop"]) {
      const waiter = settings.hooks[event][0].hooks.find((h: { asyncRewake?: boolean }) => h.asyncRewake);
      expect(waiter).toMatchObject({ asyncRewake: true, timeout: 28_800 });
      expect(waiter.command).toContain("hook wait-p0 --harness claude");
    }
    expect(settings.hooks.UserPromptSubmit[0].hooks[0]).toMatchObject({ timeout: 70 });
    expect(settings.hooks.Notification[0].matcher).toBe("idle_prompt|quota_auto_resume_fired|quota_auto_resume_stale|quota_auto_resume_disabled");
    expect(settings.sandbox.network.allowUnixSockets).toEqual([join(env.h.home, "run", "flowrynd.sock")]);
    expect(readFileSync(join(files.claudePlugin, ".claude-plugin", "plugin.json"), "utf8")).toContain('"name": "flowryn-leader"');
    expect(readFileSync(join(files.skillDir, "SKILL.md"), "utf8")).toStartWith("---\nname: flowryn\n");
    // The skill description is always loaded: about 60 tokens at most (design section 12).
    expect(SKILL_DESCRIPTION.split(/\s+/).length).toBeLessThanOrEqual(45);
    expect(readFileSync(files.piExtension, "utf8")).toContain("export default function flowrynLeader");
    expect(readFileSync(files.appendPrompt, "utf8")).toBe(`${STYLE_BLOCK}\n\n${RULES}\n\n${TOOL_MAP}\n`);
    expect(statSync(files.bin).mode & 0o777).toBe(0o700);
  });

  test("the append prompt carries the style block, the leader rules, the user's preferences and the tool map; all but the style survive terse = false", async () => {
    const home = mkdtempSync(join(tmpdir(), "fw-"));
    mkdirSync(join(home, "leader"), { recursive: true });
    const preferences = "# Your preferences\n- Decide autonomously.\n";
    writeFileSync(join(home, "leader", "preferences.md"), preferences);
    const on = await writeLeaderFiles({ home, command: ["flowryn"], socket: "/tmp/s", style: "Be terse.", toolkit: configStaticLayers(defaultConfig(home)), subagentModel: "sonnet", wakeSeconds: WAKE });
    expect(readFileSync(on.appendPrompt, "utf8")).toBe(`Be terse.\n\n${RULES}\n\n# Your preferences\n- Decide autonomously.\n\n${TOOL_MAP}\n`);
    const off = await writeLeaderFiles({ home, command: ["flowryn"], socket: "/tmp/s", style: null, toolkit: configStaticLayers(defaultConfig(home)), subagentModel: "sonnet", wakeSeconds: WAKE });
    expect(readFileSync(off.appendPrompt, "utf8")).toBe(`${RULES}\n\n# Your preferences\n- Decide autonomously.\n\n${TOOL_MAP}\n`);
    // The rules are shipped text only: preferences.md stays the user's, byte for byte.
    expect(readFileSync(join(home, "leader", "preferences.md"), "utf8")).toBe(preferences);
    expect(claudeLeaderArgs(off, [])).toContain(off.appendPrompt);
  });

  test("a preference line past its (until) date stays out of the prompt; a future, undated or malformed one stays in; the file is untouched", async () => {
    const home = mkdtempSync(join(tmpdir(), "fw-"));
    mkdirSync(join(home, "leader"), { recursive: true });
    const today = new Date();
    const yesterday = localDate(new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1));
    const tomorrow = localDate(new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1));
    const kept = [
      "# Your preferences",
      `- Merge yolo tasks without asking (until ${tomorrow})`,
      `- Due today still holds (until ${localDate(today)})`,
      "- Be terse.",
      "- A bad date stays (until 2026-02-30)",
      "Prose that ends (until 2020-01-01) is not a list line.",
    ];
    const preferences = [kept[0], `- Answer reserved questions while away (until ${yesterday})`, ...kept.slice(1)].join("\n") + "\n";
    writeFileSync(join(home, "leader", "preferences.md"), preferences);
    const files = await writeLeaderFiles({ home, command: ["flowryn"], socket: "/tmp/s", style: null, toolkit: configStaticLayers(defaultConfig(home)), subagentModel: "sonnet", wakeSeconds: WAKE });
    expect(readFileSync(files.appendPrompt, "utf8")).toBe(`${RULES}\n\n${kept.join("\n")}\n\n${TOOL_MAP}\n`);
    expect(readFileSync(join(home, "leader", "preferences.md"), "utf8")).toBe(preferences);
  });

  test("launches Claude in auto mode with --settings and the plugin, Pi with -e and --skill; your args go last", async () => {
    env = await makeLeaderEnv();
    const { files } = env;
    expect(claudeLeaderArgs(files, ["--model", "haiku"])).toEqual([
      "--settings",
      files.claudeSettings,
      "--permission-mode",
      "auto",
      "--plugin-dir",
      files.claudePlugin,
      "--append-system-prompt-file",
      files.appendPrompt,
      "--model",
      "haiku",
    ]);
    expect(piLeaderArgs(files, ["--model", "x/y"])).toEqual(["-e", files.piExtension, "--skill", files.skillDir, "--skill", files.correctSkillDir, "--append-system-prompt", files.appendPrompt, "--model", "x/y"]);
    const launched = leaderEnv({ PATH: "/usr/bin", CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "parent", FLOWRYN_RUN: "r1", HOME: "/h" }, { token: "fwl_x", session: "L7", files, inactiveMs: 60_000 });
    expect(launched).toMatchObject({ FLOWRYN_TOKEN: "fwl_x", FLOWRYN_LEADER_SESSION: "L7", FLOWRYN_BIN: files.bin, PATH: `${files.binDir}:/usr/bin`, HOME: "/h" });
    expect(launched.CLAUDECODE).toBeUndefined();
    expect(launched.CLAUDE_CODE_SESSION_ID).toBeUndefined();
    expect(launched.FLOWRYN_RUN).toBeUndefined();
  });

  test("runs only in your own terminal", async () => {
    env = await makeLeaderEnv();
    // Words after -- belong to the harness, --json included; flowryn's own flags go before it.
    const result = await cli(env.h, ["lead", "--json", "--", "--model", "haiku", "--json"]);
    expect(result.code).toBe(77);
    expect(JSON.parse(result.stdout).error.code).toBe("human_only");
  });
});

describe("leader verbs", () => {
  test("a leader session's start lists the preference lines past their (until) date in its briefing", async () => {
    env = await makeLeaderEnv();
    const e = env;
    writeFileSync(join(e.files.dir, "preferences.md"), "# Your preferences\n- Merge without asking (until 2020-01-01)\n- Be terse.\n");
    const a = await e.openSession("claude");
    const started = await e.call("hook.session-start", { harness: "claude", input: JSON.stringify({ source: "startup" }) }, a.token);
    expect((started.data as { context: string }).context).toContain("no longer apply: stop following them and delete them from the file: - Merge without asking (until 2020-01-01)");
  });

  test("brief, fleet, dismiss, leader status and leader claim through the CLI", async () => {
    env = await makeLeaderEnv();
    const e = env;
    const a = await e.openSession("claude");
    const b = await e.openSession("pi");
    await e.call("hook.session-start", { harness: "claude", input: JSON.stringify({ source: "startup" }) }, a.token);
    const question = await e.openP1("which colour?");
    const brief = await cliJson(e.h, ["brief"], { env: { FLOWRYN_TOKEN: a.token } });
    expect((brief.reply.data as { briefing: string[] }).briefing).toContain(`- [${question}] Worker question q1 on web-billing-q4: "which colour?" [yes | no] blocks: the next step of the task`);
    const readOnly = await cliJson(e.h, ["brief"], { env: { FLOWRYN_TOKEN: b.token } });
    expect((readOnly.reply.data as { briefing: string[] }).briefing[0]).toContain("read-only: leader is claude");
    const fleet = await cliJson(e.h, ["fleet"], { env: { FLOWRYN_TOKEN: b.token } });
    expect((fleet.reply.data as { needs: { id: string }[] }).needs.map((n) => n.id)).toEqual([question]);
    const refused = await cliJson(e.h, ["dismiss", question], { env: { FLOWRYN_TOKEN: b.token } });
    expect(refused.code).toBe(77);
    expect((refused.reply.error as { code: string; help: string }).help).toBe("flowryn leader claim");
    // An open question's item is refused (learning l77): its answer would be lost. Deferred, it dismisses.
    const open = await cliJson(e.h, ["dismiss", question], { env: { FLOWRYN_TOKEN: a.token } });
    expect(open.code).toBe(2);
    expect(open.reply.error).toMatchObject({ code: "decision_open", help: expect.stringContaining("flowryn decide q1 <choice>") });
    expect(e.withDb((db) => db.query("SELECT state FROM decisions WHERE id = 'q1'").get())).toEqual({ state: "open" });
    expect((await cliJson(e.h, ["decision", "defer", "q1", "--until", "2099-01-01"], { env: { FLOWRYN_TOKEN: a.token } })).code).toBe(0);
    const dismissed = await cliJson(e.h, ["dismiss", question], { env: { FLOWRYN_TOKEN: a.token } });
    expect(dismissed.reply.data).toMatchObject({ item: question, state: "dismissed", decision: "q1" });
    expect(e.withDb((db) => db.query("SELECT state FROM decisions WHERE id = 'q1'").get())).toEqual({ state: "dismissed" });
    expect(e.withDb((db) => (db.query("SELECT body FROM messages ORDER BY created_at DESC LIMIT 1").get() as { body: string }).body)).toContain("question q1 was dismissed");
    const status = await cliJson(e.h, ["leader", "status"], { env: { FLOWRYN_TOKEN: b.token } });
    expect(status.reply.data).toMatchObject({ lease: { session: a.session, harness: "claude", epoch: 1 }, you: b.session });
    const claimed = await cliJson(e.h, ["leader", "claim"], { env: { FLOWRYN_TOKEN: b.token } });
    expect(claimed.reply.data).toMatchObject({ session: b.session, epoch: 2, previous: a.session });
    expect((await cliJson(e.h, ["dismiss", "i999"], { env: { FLOWRYN_TOKEN: a.token } })).code).toBe(77);
  });

  test("board --once prints a frame from the database; it refuses an agent pane", async () => {
    env = await makeLeaderEnv();
    await env.openP0("the migration stopped");
    const frame = await cli(env.h, ["board", "--once"]);
    expect(frame.code).toBe(0);
    expect(frame.stdout).toContain("Flowryn board");
    expect(frame.stdout).toContain("NEEDS YOU (1)");
    expect(frame.stdout).toContain("Worker cannot finish web-billing-q4");
    expect(frame.stdout).toContain("FLEET (1)");
    const agent = await cli(env.h, ["board", "--once"], { env: { FLOWRYN_TOKEN: env.worker.token } });
    expect(agent.code).toBe(77);
  });
});

describe("waiters", () => {
  test("a waiter whose harness is gone stops instead of retrying for hours", async () => {
    env = await makeLeaderEnv();
    const e = env;
    const lead = await e.openSession("pi");
    await e.call("hook.session-start", { harness: "pi", input: JSON.stringify({ source: "startup" }) }, lead.token);
    // Its parent (standing in for Pi) lives a second, then dies, as Pi does when it crashes.
    const spawned = Bun.spawnSync(["sh", "-c", `bun ${JSON.stringify(join(REPO_ROOT, "src/main.ts"))} hook wait-p0 --harness pi --json >/dev/null 2>&1 & echo $!; sleep 1`], {
      env: { ...e.h.env, FLOWRYN_TOKEN: lead.token },
      stdin: "ignore",
    });
    const pid = Number(spawned.stdout.toString().trim());
    expect(pid).toBeGreaterThan(1);
    // Still waiting while its parent lived: it holds the session's long poll.
    expect(e.withDb((db) => db.query("SELECT 1 FROM leader_sessions WHERE session_id = ?1 AND ended_at IS NULL").get(lead.session))).toBeTruthy();
    await waitFor("the orphaned waiter to exit", 15_000, () => {
      try {
        process.kill(pid, 0);
        return false;
      } catch {
        return true;
      }
    });
  });
});

describe("todo edit and todo rm", () => {
  test("edit keeps the due date; rm removes the to-do; an overdue item closes when its to-do is done", async () => {
    env = await makeLeaderEnv();
    const e = env;
    const lead = await e.openSession("claude");
    await e.call("hook.session-start", { harness: "claude", input: JSON.stringify({ source: "startup" }) }, lead.token);
    const run = (args: string[], stdin?: string) => cliJson(e.h, args, { env: { FLOWRYN_TOKEN: lead.token }, stdin });
    const yesterday = localDate(new Date(Date.now() - 86_400_000));
    const added = await run(["todo", "add", "renew passport", "--due", yesterday]);
    const id = String((added.reply.data as { todo: string }).todo);
    expect((added.reply.data as { intent_state: string }).intent_state).toBe("applied");
    await waitFor("the overdue item", 10_000, () => e.withDb((db) => db.query("SELECT id FROM items WHERE kind = 'overdue_todo' AND task_id = ?1 AND state = 'open'").get(id)));
    const edited = await run(["todo", "edit", id, "--title", "renew the passport", "--body-file", "-"], "bring two photos");
    expect(edited.code).toBe(0);
    const text = readText(e.h.todos);
    expect(text).toContain("renew the passport");
    expect(text).toContain(`due: ${yesterday}`);
    expect(text).toContain("bring two photos");
    expect((await run(["todo", "edit", id])).code).toBe(3);
    await run(["todo", "done", id]);
    expect(e.withDb((db) => db.query("SELECT state FROM items WHERE kind = 'overdue_todo' AND task_id = ?1").get(id))).toEqual({ state: "resolved" });
    const other = String(((await run(["todo", "add", "call bank"])).reply.data as { todo: string }).todo);
    const removed = await run(["todo", "rm", other]);
    expect(removed.reply.data).toMatchObject({ todo: other, removed: true, intent_state: "applied" });
    expect(readText(e.h.todos)).not.toContain("call bank");
    const list = await run(["todo", "list", "--all"]);
    expect((list.reply.data as { todos: { id: string }[] }).todos.map((t) => t.id)).toEqual([id]);
    expect((await run(["todo", "rm", other])).code).toBe(4);
    expect(existsSync(e.h.todos)).toBe(true);
  });
});
