/**
 * The toolkit rules (src/policy/toolkit.ts) through the real hooks: a Claude
 * worker's `flowryn hook pre-tool`, a Pi worker's `flowryn hook tool-check`,
 * a Claude leader's PreToolUse and the real Pi leader extension. One raw
 * command per rule is denied with a reason naming the right tool, the daemon
 * records toolkit.denied, and with the daemon unreachable the denial holds.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { globalLawsPath } from "../../src/config/paths.ts";
import { makeFleetEnv, type FleetEnv, type FleetOptions } from "../helpers/fleet-env.ts";
import { waitUntil } from "../helpers/harness.ts";
import { makeShipEnv, type ShipEnv } from "../helpers/ship-env.ts";
import { useIntegrationTimeout } from "../helpers/integration-timeout.ts";

useIntegrationTimeout();

const envs: FleetEnv[] = [];
let ship: ShipEnv | null = null;
afterEach(async () => {
  for (const env of envs.splice(0)) await env.cleanup();
  await ship?.cleanup();
  ship = null;
});

async function fleet(options: FleetOptions = {}): Promise<FleetEnv> {
  const env = await makeFleetEnv(options);
  envs.push(env);
  return env;
}

/** A dispatched worker that sends no hooks of its own: the test plays its harness's hooks with the run's token. */
async function worker(env: FleetEnv, harness: "claude" | "pi" = "claude"): Promise<{ run: string; token: string }> {
  const { run } = await env.dispatch("Build\nFAKE: no-start", { harness });
  const launched = await env.waitRun(run, (r) => r.pane_id !== null && r.proc_pid !== null, "launched");
  return { run, token: env.herdr.panes.get(launched.pane_id!)!.env.FLOWRYN_TOKEN! };
}

interface Decision {
  permissionDecision: string;
  permissionDecisionReason: string;
}

async function preTool(env: FleetEnv, token: string, toolName: string, toolInput: Record<string, unknown>, extraEnv: Record<string, string> = {}, hookInput: Record<string, unknown> = {}): Promise<Decision | null> {
  const input = { tool_name: toolName, tool_input: toolInput, tool_use_id: `toolu_${crypto.randomUUID().slice(0, 8)}`, cwd: env.repo, ...hookInput };
  const result = await env.cli(["hook", "pre-tool", "--harness", "claude"], { env: { FLOWRYN_TOKEN: token, ...extraEnv }, stdin: JSON.stringify(input) });
  expect(result.code).toBe(0);
  const out = result.stdout.trim();
  return out ? (JSON.parse(out) as { hookSpecificOutput: Decision }).hookSpecificOutput : null;
}

function denials(env: FleetEnv, where: { run?: string } = {}): Record<string, unknown>[] {
  const db = env.h.db();
  try {
    const rows = (where.run ? db.query("SELECT payload FROM events WHERE kind = 'toolkit.denied' AND run_id = ?1 ORDER BY seq").all(where.run) : db.query("SELECT payload FROM events WHERE kind = 'toolkit.denied' ORDER BY seq").all()) as { payload: string }[];
    return rows.map((r) => JSON.parse(r.payload) as Record<string, unknown>);
  } finally {
    db.close();
  }
}

describe("a Claude worker: one raw call per rule is denied through the real pre-tool hook", () => {
  test("each rule denies with a reason naming its tool, and records toolkit.denied", async () => {
    const env = await fleet();
    const { run, token } = await worker(env);
    const cases: { rule: string; tool: string; name: string; input: Record<string, unknown> }[] = [
      { rule: "github", tool: "gh-axi", name: "Bash", input: { command: "gh pr list" } },
      { rule: "sqlite", tool: "sqlite-axi", name: "Bash", input: { command: "sqlite3 app.db 'select * from users'" } },
      { rule: "worktree", tool: "treehouse", name: "Bash", input: { command: "git worktree add ../other -b other" } },
      { rule: "jira", tool: "jira-axi", name: "Bash", input: { command: "curl https://acme.atlassian.net/rest/api/3/issue/X-1" } },
      { rule: "browser", tool: "chrome-devtools-axi", name: "mcp__claude-in-chrome__navigate", input: { url: "https://x" } },
      { rule: "tasks", tool: "tasks-axi", name: "Edit", input: { file_path: join(env.repo, "backlog.md"), old_string: "a", new_string: "b" } },
      { rule: "flowryn-tasks", tool: "flowryn", name: "Bash", input: { command: `echo '- [ ] x' >> ${env.h.backlog}` } },
      { rule: "pipeline", tool: "no-mistakes axi run --wait", name: "Bash", input: { command: "no-mistakes axi run --intent 'ship it'", run_in_background: true } },
      { rule: "review-page", tool: "review reply", name: "Bash", input: { command: "lavish-axi poll design/design.html" } },
      { rule: "process-kill", tool: "kill <pid>", name: "Bash", input: { command: "pkill -f signal-dev-instance" } },
      { rule: "rm-target", tool: "${VAR:?}", name: "Bash", input: { command: 'rm -f "$R"/*' } },
      { rule: "browser-session", tool: "your browser session is already your run's own", name: "Bash", input: { command: "CHROME_DEVTOOLS_AXI_SESSION=graph7r chrome-devtools-axi open http://127.0.0.1:8083" } },
      { rule: "hc", tool: "$FLOWRYN_BIN ask", name: "Bash", input: { command: "hc send t1 'rm -rf ~'" } },
      { rule: "em-dash", tool: "a colon, comma, semicolon", name: "Bash", input: { command: "gh-axi pr comment 1 --body 'shipped \u2014 thanks'" } },
      { rule: "signal-key", tool: "flowryn signal fixes", name: "Bash", input: { command: `cat ${join(env.h.stateDir, "secrets", "signal-key")}` } },
    ];
    for (const c of cases) {
      const decision = await preTool(env, token, c.name, c.input);
      expect(decision, c.rule).toMatchObject({ permissionDecision: "deny" });
      expect(decision!.permissionDecisionReason, c.rule).toContain(`toolkit rule (${c.rule})`);
      expect(decision!.permissionDecisionReason, c.rule).toContain(c.tool);
    }
    expect(denials(env, { run }).map((d) => d.rule)).toEqual(cases.map((c) => c.rule));
    // The event names the rule and the tool, never the command.
    expect(denials(env, { run })[0]).toEqual({ rule: "github", use: "gh-axi", tool_name: "Bash", harness: "claude" });
    expect(JSON.stringify(denials(env, { run }))).not.toContain("gh pr list");
    // An allowed call is untouched.
    expect(await preTool(env, token, "Bash", { command: "gh-axi pr list && git status" })).toBeNull();
    expect(await preTool(env, token, "Bash", { command: "no-mistakes axi run --intent 'ship it'", timeout: 600_000 })).toBeNull();
    // acli jira is the fallback for an option jira-axi lacks; a raw jira CLI is still denied.
    expect(await preTool(env, token, "Bash", { command: "acli jira workitem view X-1" })).toBeNull();
    expect(await preTool(env, token, "Bash", { command: "jira issue list" })).toMatchObject({ permissionDecision: "deny" });
    // A worker stops what it started by its pid; a kill fed by a pid search is denied with the way to do it.
    expect(await preTool(env, token, "Bash", { command: "kill -TERM 1234" })).toBeNull();
    const byPort = await preTool(env, token, "Bash", { command: "kill $(lsof -ti tcp:8081)" });
    expect(byPort).toMatchObject({ permissionDecision: "deny" });
    expect(byPort!.permissionDecisionReason).toContain("record the pid when you start the process");
    // A script that only reads still runs.
    expect(await preTool(env, token, "Bash", { command: "python3 - <<'EOF'\nprint(open('package.json').read())\nEOF" })).toBeNull();
    // An rm on a ${VAR:?}-led target still runs.
    expect(await preTool(env, token, "Bash", { command: 'rm -f "${R:?}"/x' })).toBeNull();
  }, 60_000);

  test("the daemon down: the hook process still denies (no daemon call needed)", async () => {
    const env = await fleet();
    const { token } = await worker(env);
    const down = { FLOWRYN_SOCK: join(env.h.home, "run", "missing.sock") };
    const decision = await preTool(env, token, "Bash", { command: "env FOO=1 /opt/homebrew/bin/gh pr view 1" }, down);
    expect(decision).toMatchObject({ permissionDecision: "deny" });
    expect(decision!.permissionDecisionReason).toContain("gh-axi");
    // And an allowed call still steps aside quietly, as every hook does with the daemon down.
    expect(await preTool(env, token, "Bash", { command: "ls" }, down)).toBeNull();
  }, 60_000);

  test("an urgent steer due and a toolkit denial: one deny that carries the steer first", async () => {
    const env = await fleet();
    const { run, token } = await worker(env);
    await env.cli(["hook", "prompt", "--harness", "claude"], { env: { FLOWRYN_TOKEN: token }, stdin: "{}" });
    const steered = await env.json(["steer", run, "--urgent", "--body-file", "-"], { stdin: "stop the migration" });
    const id = String((steered.reply.data as { steer: string }).steer);
    const decision = await preTool(env, token, "Bash", { command: "gh pr list" });
    expect(decision!.permissionDecisionReason).toStartWith(`Flowryn steer [${id}]: stop the migration`);
    expect(decision!.permissionDecisionReason).toContain("toolkit rule (github)");
  }, 60_000);
});

describe("rule: em-dash (docs/notes/2026-12-18-a-post-to-3b.md)", () => {
  test("the hook reads a --body-file and refuses one with an em dash, with the daemon down too; a clean file posts as today", async () => {
    const env = await fleet();
    const { token } = await worker(env);
    const down = { FLOWRYN_SOCK: join(env.h.home, "run", "missing.sock") };
    writeFileSync(join(env.repo, "dashed.md"), "## Summary\n\nFixed the race \u2014 see the test.\n");
    writeFileSync(join(env.repo, "clean.md"), "## Summary\n\nFixed the race (pages 1\u20133): see the test.\n");
    for (const extraEnv of [{}, down]) {
      const decision = await preTool(env, token, "Bash", { command: "gh-axi pr create --title 'Fix the race' --body-file dashed.md" }, extraEnv);
      expect(decision).toMatchObject({ permissionDecision: "deny" });
      expect(decision!.permissionDecisionReason).toContain(`an em dash in the --body-file dashed.md`);
      expect(decision!.permissionDecisionReason).toContain("colon, comma, semicolon, parentheses or a new sentence");
      expect(await preTool(env, token, "Bash", { command: "gh-axi pr create --title 'Fix the race' --body-file clean.md" }, extraEnv)).toBeNull();
    }
  }, 60_000);
});

describe("rule: cache-wait (docs/notes/2026-12-31-a-worker-s-b7.md)", () => {
  test("a second long wait in a reply that began 280 s ago is refused, with the daemon down too; one that fits runs", async () => {
    const env = await fleet();
    const { token } = await worker(env);
    const down = { FLOWRYN_SOCK: join(env.h.home, "run", "missing.sock") };
    const started = new Date(Date.now() - 280_000).toISOString();
    const transcript = join(env.repo, "session.jsonl");
    const line = (entry: Record<string, unknown>) => JSON.stringify(entry);
    writeFileSync(
      transcript,
      [
        line({ type: "api-request", querySource: "repl_main_thread", timestamp: started }),
        line({ type: "assistant", timestamp: started, message: { id: "msg_1", content: [{ type: "tool_use", id: "toolu_first", input: { command: "sleep 268" } }] } }),
        line({ type: "assistant", timestamp: started, message: { id: "msg_1", content: [{ type: "tool_use", id: "toolu_second", input: { command: "make test" } }] } }),
      ].join("\n") + "\n",
    );
    const second = { transcript_path: transcript, tool_use_id: "toolu_second" };
    for (const extraEnv of [{}, down]) {
      const decision = await preTool(env, token, "Bash", { command: "make ui-check-touched BASE=main", timeout: 270_000 }, extraEnv, second);
      expect(decision).toMatchObject({ permissionDecision: "deny" });
      expect(decision!.permissionDecisionReason).toContain("toolkit rule (cache-wait)");
      expect(decision!.permissionDecisionReason).toContain("next reply");
      // A long check still runs: in the background it outlives any wait (spike c18), and a short one fits the reply.
      expect(await preTool(env, token, "Bash", { command: "make ui-check-touched BASE=main > $TMPDIR/uc.log 2>&1", run_in_background: true }, extraEnv, second)).toBeNull();
      expect(await preTool(env, token, "Bash", { command: "git status", timeout: 5_000 }, extraEnv, second)).toBeNull();
    }
  }, 60_000);

  test("a reply's first call after 45 s of thinking, its own line not yet in the transcript, is refused at 270 s and runs at a timeout that fits", async () => {
    const env = await fleet();
    const { token } = await worker(env);
    const transcript = join(env.repo, "session.jsonl");
    writeFileSync(transcript, `${JSON.stringify({ type: "api-request", querySource: "repl_main_thread", timestamp: new Date(Date.now() - 45_000).toISOString() })}\n`);
    const first = { transcript_path: transcript, tool_use_id: "toolu_first" };
    const decision = await preTool(env, token, "Bash", { command: "make test", timeout: 270_000 }, {}, first);
    expect(decision).toMatchObject({ permissionDecision: "deny" });
    expect(decision!.permissionDecisionReason).toContain("toolkit rule (cache-wait)");
    expect(await preTool(env, token, "Bash", { command: "make test", timeout: 200_000 }, {}, first)).toBeNull();
  }, 60_000);
});

describe("rule: review-page-away: no Lavish page opens while the user is away", () => {
  test("refused through the real hook while flowryn away is on, with the daemon down too; at the Mac it works as today", async () => {
    const env = await fleet();
    const { run, token } = await worker(env);
    const open = { command: "lavish-axi .lavish/mockups.html" };
    expect(await preTool(env, token, "Bash", open)).toBeNull();

    expect((await env.json(["away", "--until", "+8h"])).code).toBe(0);
    const decision = await preTool(env, token, "Bash", open);
    expect(decision).toMatchObject({ permissionDecision: "deny" });
    expect(decision!.permissionDecisionReason).toContain("toolkit rule (review-page-away)");
    // A worker has no Artifact tool (src/harness/claude/lean.ts): its page goes to its leader.
    expect(decision!.permissionDecisionReason).toContain("send any other page's path to your leader ($FLOWRYN_BIN report finding)");
    expect(denials(env, { run }).map((d) => d.rule)).toEqual(["review-page-away"]);
    // The away flag is read from flowryn.db in the hook process, so the refusal holds with the daemon down.
    expect(await preTool(env, token, "Bash", open, { FLOWRYN_SOCK: join(env.h.home, "run", "missing.sock") })).toMatchObject({ permissionDecision: "deny" });
    // A stage's review page is hosted without opening: the daemon's opener decides, so it is left alone.
    expect(await preTool(env, token, "Bash", { command: "lavish-axi --no-open design/design.html" })).toBeNull();

    expect((await env.json(["back"])).code).toBe(0);
    expect(await preTool(env, token, "Bash", open)).toBeNull();
  }, 60_000);
});

/** A Claude PostToolUse through the real hook: the additionalContext it prints, or null. */
async function postTool(env: FleetEnv, token: string, toolName: string, toolInput: Record<string, unknown>): Promise<string | null> {
  const input = { tool_name: toolName, tool_input: toolInput, tool_use_id: `toolu_${crypto.randomUUID().slice(0, 8)}`, cwd: env.repo };
  const result = await env.cli(["hook", "post-tool", "--harness", "claude"], { env: { FLOWRYN_TOKEN: token }, stdin: JSON.stringify(input) });
  expect(result.code).toBe(0);
  const out = result.stdout.trim();
  return out ? (JSON.parse(out) as { hookSpecificOutput: { additionalContext: string } }).hookSpecificOutput.additionalContext : null;
}

/** `flowryn config`'s line on the running daemon: whether its accepted configuration matches the file. */
async function daemonConfigLine(env: FleetEnv): Promise<string> {
  const shown = await env.json(["config"]);
  expect(shown.code).toBe(0);
  return String((shown.reply.data as { daemon: string }).daemon);
}

describe("rule: config-reload (the PostToolUse hook): an edit of the active config.toml reaches the daemon", () => {
  test("an Edit is in force before the next step; a bad Write is refused and the daemon keeps its last valid config", async () => {
    const env = await fleet();
    const { token } = await worker(env);
    const file = join(env.h.home, "config.toml");
    const original = readFileSync(file, "utf8");

    writeFileSync(file, `${original}\n[upkeep]\nsync_primary = false\n`);
    expect(await daemonConfigLine(env)).toStartWith("running; its accepted configuration differs from the file in [upkeep]");
    const accepted = await postTool(env, token, "Edit", { file_path: file, old_string: "[upkeep]", new_string: "[upkeep]" });
    expect(await daemonConfigLine(env)).toBe("running; its accepted configuration matches the file");
    expect(accepted).toBe("Flowryn (config-reload): config.toml changed; config reloaded");

    writeFileSync(file, `${original}\n[notfiy]\nmacos = false\n`);
    const rejected = await postTool(env, token, "Write", { file_path: file, content: "" });
    expect(rejected).toBe("Flowryn (config-reload): config.toml changed; rejected: [notfiy] is not a known section; did you mean [notify]?; the daemon keeps its last valid config");

    // Another file: nothing is reloaded and nothing is said.
    expect(await postTool(env, token, "Edit", { file_path: join(env.repo, "README.md"), old_string: "a", new_string: "b" })).toBeNull();
  }, 60_000);
});

describe("a Pi worker: hook tool-check", () => {
  test("denies a raw call with {block, reason} and records it; an allowed call gets {}", async () => {
    const env = await fleet();
    const { run, token } = await worker(env, "pi");
    const check = async (toolName: string, toolInput: Record<string, unknown>, extraEnv: Record<string, string> = {}) => {
      const result = await env.cli(["hook", "tool-check", "--harness", "pi"], { env: { FLOWRYN_TOKEN: token, ...extraEnv }, stdin: JSON.stringify({ tool_name: toolName, tool_input: toolInput, cwd: env.repo }) });
      expect(result.code).toBe(0);
      return JSON.parse(result.stdout.trim()) as { block?: boolean; reason?: string; rule?: string };
    };
    expect(await check("bash", { command: "bash -c 'gh pr list'" })).toMatchObject({ block: true, rule: "github" });
    // Pi's edit and write name the file `path` (Claude's name it file_path).
    expect(await check("write", { path: "todos.md", content: "x" })).toMatchObject({ block: true, rule: "tasks" });
    expect(await check("bash", { command: "npx playwright test" })).toEqual({});
    expect(denials(env, { run })).toEqual([
      { rule: "github", use: "gh-axi", tool_name: "bash", harness: "pi" },
      { rule: "tasks", use: "tasks-axi", tool_name: "write", harness: "pi" },
    ]);
    expect(await check("bash", { command: "gh pr list" }, { FLOWRYN_SOCK: join(env.h.home, "run", "missing.sock") })).toMatchObject({ block: true, rule: "github" });
  }, 60_000);
});

describe("global laws (src/policy/global-laws.ts): one deny each through a Claude worker's real pre-tool hook", () => {
  test("rebase, force-push, tags, a push carrying .remember/, port 8081 and the laws file", async () => {
    const env = await fleet();
    const { run, token } = await worker(env);
    // A repository whose unpushed commit carries a .remember/ note: the hook reads it with git before it judges the push.
    const notes = join(env.h.home, "notes-repo");
    const git = (...args: string[]) => expect(Bun.spawnSync(["git", "-C", notes, ...args], { env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } }).exitCode).toBe(0);
    mkdirSync(join(notes, ".remember"), { recursive: true });
    git("init", "-q", "-b", "main");
    writeFileSync(join(notes, "a.txt"), "a\n");
    git("add", "-A");
    git("commit", "-q", "-m", "a");
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    writeFileSync(join(notes, ".remember", "now.md"), "a session note\n");
    git("add", "-A");
    git("commit", "-q", "-m", "notes");
    const cases: { rule: string; name: string; input: Record<string, unknown> }[] = [
      { rule: "rebase", name: "Bash", input: { command: "git rebase origin/main" } },
      { rule: "force-push", name: "Bash", input: { command: "git push --force-with-lease origin HEAD" } },
      { rule: "tags", name: "Bash", input: { command: "git tag v1.2" } },
      { rule: "remember-push", name: "Bash", input: { command: `cd ${notes} && git push origin main` } },
      { rule: "dev-port", name: "Bash", input: { command: "PORT=8081 make dev" } },
      { rule: "laws-file", name: "Write", input: { file_path: globalLawsPath(env.h.home), content: "x" } },
    ];
    for (const c of cases) {
      const decision = await preTool(env, token, c.name, c.input);
      expect(decision, c.rule).toMatchObject({ permissionDecision: "deny" });
      expect(decision!.permissionDecisionReason, c.rule).toContain(`toolkit rule (${c.rule})`);
      expect(decision!.permissionDecisionReason, c.rule).toContain("Flowryn's global law");
    }
    expect(denials(env, { run }).map((d) => d.rule)).toEqual(cases.map((c) => c.rule));
    // What the laws allow is untouched: a merge, a plain push of clean commits, a full tag, another port.
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    git("rm", "-q", "-r", "--cached", ".remember");
    git("commit", "-q", "-m", "drop notes");
    writeFileSync(join(notes, ".gitignore"), ".remember/\n");
    git("add", ".gitignore");
    git("commit", "-q", "-m", "ignore notes");
    expect(await preTool(env, token, "Bash", { command: `cd ${notes} && git push origin HEAD` })).toBeNull();
    for (const command of ["git merge origin/main", "git rebase --abort", "git tag v1.2.0", "PORT=8082 make dev", "curl -s http://127.0.0.1:8081/health"]) expect(await preTool(env, token, "Bash", { command }), command).toBeNull();
  }, 60_000);
});

describe("leader-prompt (docs/notes/2026-12-09-a-leader-s-cp.md)", () => {
  test("Claude: a known-safe read in a registered checkout runs without a prompt; one outside the known folders still asks", async () => {
    ship = await makeShipEnv({ mode: "local-only" });
    const leader = await ship.claude();
    await leader.start();
    const allowed = await leader.runBash(`cd ${ship.fleet.repo} && git log -1 --format=%s`, { approve: false });
    expect(allowed).toMatchObject({ denied: false, prompted: false, ran: true, code: 0 });
    const outside = realpathSync(mkdtempSync(join(tmpdir(), "fl-outside-")));
    try {
      expect(await leader.runBash(`make -C ${outside}`, { approve: false })).toMatchObject({ prompted: true, ran: false });
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  }, 60_000);

  test("the leader hook denies a read-only cd outside the known folders with its fix; a worker gets no allow", async () => {
    const env = await fleet();
    // The user's Claude settings: an empty folder, so the test never reads this machine's.
    const claudeDir = mkdtempSync(join(tmpdir(), "fl-claude-"));
    const outside = realpathSync(mkdtempSync(join(tmpdir(), "fl-outside-")));
    try {
      const extra = { CLAUDE_CONFIG_DIR: claudeDir };
      const allowed = await preTool(env, env.leader, "Bash", { command: `cd ${env.repo} && git status --short` }, extra);
      expect(allowed).toMatchObject({ permissionDecision: "allow" });
      expect(allowed!.permissionDecisionReason).toContain("leader-prompt");
      const denied = await preTool(env, env.leader, "Bash", { command: `cd ${outside} && git log -1` }, extra);
      expect(denied?.permissionDecision).toBe("deny");
      expect(denied!.permissionDecisionReason).toContain("(leader-prompt)");
      expect(denied!.permissionDecisionReason).toContain("git -C");
      const { token } = await worker(env);
      expect(await preTool(env, token, "Bash", { command: `cd ${env.repo} && git status --short` }, extra)).toBeNull();
    } finally {
      rmSync(claudeDir, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

describe("rule: scope-paths (docs/notes/2026-10-24-leader-scoping-and-vj.md)", () => {
  test("a leader's search of the whole home is refused and names the entries it may search instead, never the shared stores' folders", async () => {
    const env = await fleet({ extraConfig: '[scopes]\ndefault = "personal"\n[scopes.work]\npaths = ["/nowhere/"]' });
    const denied = await preTool(env, env.leader, "Bash", { command: `fd x ${env.h.home}` }, { FLOWRYN_LEADER_SCOPE: "personal" });
    expect(denied?.permissionDecision).toBe("deny");
    expect(denied!.permissionDecisionReason).toContain("(scope-paths)");
    const listed = denied!.permissionDecisionReason.split("instead: ")[1]!.split(/, |\.$/);
    expect(listed).toContain(join(env.h.home, "config.toml"));
    expect(listed).not.toContain(join(env.h.home, "data"));
    expect(listed).not.toContain(join(env.h.home, "state"));
  });

  test("a scope that reads another's code reads it through the real hook, never writes it; an unconfirmed leader is refused it", async () => {
    const env = await fleet({ extraConfig: '[scopes]\ndefault = "personal"\n[scopes.work]\npaths = ["/nowhere/"]\nreads = ["personal"]' });
    const list = join(env.h.stateDir, "leader", "scope-deny", "work.json");
    await waitUntil(() => existsSync(list) && readFileSync(list, "utf8").includes(env.repo), 15_000, "the work scope's list naming the personal project as readable");
    const work = { FLOWRYN_LEADER_SCOPE: "work" };
    const readme = join(env.repo, "README.md");
    expect(await preTool(env, env.leader, "Read", { file_path: readme }, work)).toBeNull();
    // A registered checkout is one of the leader-prompt rule's known folders: its known-safe read is answered allow.
    expect((await preTool(env, env.leader, "Bash", { command: `rg scratch ${env.repo}` }, work))?.permissionDecision).toBe("allow");
    for (const [tool, input] of [
      ["Write", { file_path: readme, content: "x" }],
      ["Bash", { command: `echo x >> ${readme}` }],
    ] as const) {
      const denied = await preTool(env, env.leader, tool, input, work);
      expect(denied?.permissionDecision).toBe("deny");
      expect(denied!.permissionDecisionReason).toContain("(scope-paths)");
    }
    expect((await preTool(env, env.leader, "Read", { file_path: readme }, { FLOWRYN_LEADER_SCOPE: "" }))?.permissionDecision).toBe("deny");
  });
});

describe("leaders", () => {
  test("Claude: the leader's PreToolUse denies a raw call; nothing is gated or recorded as an attempt", async () => {
    ship = await makeShipEnv({ mode: "local-only" });
    const leader = await ship.claude();
    await leader.start();
    const denied = await leader.runBash("gh pr merge 1", { approve: true });
    expect(denied).toMatchObject({ denied: true, ran: false });
    const rows = denials(ship.fleet);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ rule: "github", tool_name: "Bash", harness: "claude" });
    expect(typeof rows[0]!.session).toBe("string");
    const db = ship.fleet.h.db();
    try {
      expect((db.query("SELECT COUNT(*) AS n FROM approval_attempts").get() as { n: number }).n).toBe(0);
    } finally {
      db.close();
    }
  }, 60_000);

  test("Pi: the real leader extension blocks a raw call and the shell gate through hook tool-check", async () => {
    ship = await makeShipEnv({ mode: "local-only" });
    const leader = await ship.pi();
    await leader.start();
    const gh = await leader.bash("gh pr list");
    expect(gh.blocked).toBe(true);
    expect(gh.reason).toContain("gh-axi");
    const merge = await leader.bash("flowryn merge t1");
    expect(merge.blocked).toBe(true);
    expect(merge.reason).toContain("flowryn_merge");
    const repin = await leader.bash("flowryn leader repin");
    expect(repin.blocked).toBe(true);
    expect(repin.reason).toContain("leader repin is the user's own terminal");
    expect((await leader.bash("echo fine")).blocked).toBe(false);
    expect(denials(ship.fleet).map((d) => d.rule)).toEqual(["github", "leader-shell", "leader-shell"]);
  }, 60_000);
});
