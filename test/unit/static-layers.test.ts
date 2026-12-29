import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FlowrynError } from "../../src/api/errors.ts";
import { DEFAULT_LEADER_TIMING, leaderDisabledPlugins, leaderTiming } from "../../src/config/leader.ts";
import { defaultConfig, parseConfig, TOOL_BINARIES, TOOL_NAMES, type FlowrynConfig, type ToolName } from "../../src/config/config.ts";
import { leaderSettings, LEADER_PERMISSIONS } from "../../src/bridges/claude/settings.ts";
import { workerSettings } from "../../src/harness/claude/adapter.ts";
import { configStaticLayers, DENIED_MCP_SERVERS, staticLayers, workerBashDenies } from "../../src/policy/static.ts";
import { chromeEnabled, contractSteps, hiddenToolsVerdict, offeredTools } from "../../src/contracts/suite.ts";
import { chromeMcpCheck, toolChecks } from "../../src/doctor/doctor.ts";
import { INSTALL_HINTS, INSTALLERS } from "../../src/init/install.ts";

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "fw-static-"));
  dirs.push(dir);
  return dir;
}
/** The error code `[leader] disable_plugins = <value>` is refused with, or undefined when it loads. */
function refusal(value: string): string | undefined {
  try {
    leaderDisabledPlugins(parseConfig(`[leader]\ndisable_plugins = ${value}\n`, tempDir()));
  } catch (error) {
    return (error as FlowrynError).code;
  }
  return undefined;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const PATHS = { backlog: "/h/data/backlog.md", todos: "/h/data/todos.md", db: "/h/state/flowryn.db", laws: "/h/laws.md", secrets: "/h/state/secrets" };

/** Claude's prefix match for a `Bash(<prefix> *)` rule, as verified live: the bare command or the command and a space. */
/** Claude's prefix rules: `Bash(x *)` matches `x` and `x …`; `Bash(x*)` matches anything starting with `x`. */
function bashRuleMatches(rule: string, command: string): boolean {
  const prefix = /^Bash\((.*) \*\)$/.exec(rule)?.[1];
  if (prefix !== undefined) return command === prefix || command.startsWith(`${prefix} `);
  const bare = /^Bash\(([^*]*)\*\)$/.exec(rule)?.[1];
  return bare !== undefined && command.startsWith(bare);
}

describe("the toolkit's static layers", () => {
  const layers = staticLayers(PATHS);

  test("hide the denied MCP servers by bare name", () => {
    for (const server of ["mcp__claude-in-chrome", "mcp__claude_ai_Atlassian_MCP", "mcp__plugin_atlassian_atlassian", "mcp__atlassian"]) {
      expect(layers.permissionsDeny).toContain(server);
    }
    // A bare name, never a scoped `mcp__srv__tool`: only a bare name hides the tools.
    for (const server of DENIED_MCP_SERVERS) expect(server.slice(5)).not.toContain("__");
  });

  test("back the hook up for raw gh, worktree changes and jira, and never catch the axi tools or acli jira", () => {
    const bash = layers.permissionsDeny.filter((rule) => rule.startsWith("Bash("));
    const denied = (command: string) => bash.some((rule) => bashRuleMatches(rule, command));
    for (const command of ["gh", "gh pr list", "hub pr", "git worktree add ../x", "git worktree prune", "jira issue list", "jira-cli issue list"]) expect(denied(command)).toBe(true);
    for (const command of ["gh-axi pr list", "git worktree list", "treehouse get --lease --json", "jira-axi issue view X-1", "acli --help", "acli jira workitem view X-1"]) expect(denied(command)).toBe(false);
  });

  test("a worker's settings alone back up the process-kill rule for kills by name; the shared layers never do", () => {
    const rules = workerBashDenies();
    for (const command of ["pkill -f signal-dev-instance", "pkill", "killall -9 node", "killall5 -15", "skill bun"]) expect(rules.some((rule) => bashRuleMatches(rule, command))).toBe(true);
    for (const command of ["kill 1234", "kill -TERM 1234", "pgrep -f x", "pkillx", "killallx"]) expect(rules.some((rule) => bashRuleMatches(rule, command))).toBe(false);
    expect(layers.permissionsDeny.some((rule) => /^Bash\((pkill|killall)/.test(rule))).toBe(false);
  });

  test("a worker's settings alone back up the script-edit rule for plain in-place edits; the shared layers never do", () => {
    const rules = workerBashDenies();
    for (const command of ["sed -i '' s/a/b/ f.ts", "sed -i -e s/a/b/ f.ts", "gsed -i s/a/b/ f.ts", "perl -i -pe s/a/b/ f.ts", "perl -pi -e s/a/b/ f.ts", "ruby -i -pe 'x' f"]) {
      expect(rules.some((rule) => bashRuleMatches(rule, command))).toBe(true);
    }
    for (const command of ["sed -n 1,20p f.ts", "sed s/a/b/ f.ts", "perl -ne 'print' f", "python3 -c 'print(1)'"]) expect(rules.some((rule) => bashRuleMatches(rule, command))).toBe(false);
    expect(layers.permissionsDeny.some((rule) => /^Bash\((sed|perl|ruby)/.test(rule))).toBe(false);
  });

  test("a worker's settings alone back up the hc rule; the shared layers never do", () => {
    const rules = workerBashDenies();
    for (const command of ["hc", "hc ls", "hc connect", "hc send t1 x"]) expect(rules.some((rule) => bashRuleMatches(rule, command))).toBe(true);
    for (const command of ["hcl ls", "echo hc"]) expect(rules.some((rule) => bashRuleMatches(rule, command))).toBe(false);
    expect(layers.permissionsDeny.some((rule) => rule.startsWith("Bash(hc"))).toBe(false);
  });

  test("a worker's settings alone back up the browser-session rule's plain forms; the shared layers never do", () => {
    const rules = workerBashDenies();
    for (const command of ["CHROME_DEVTOOLS_AXI_SESSION=x chrome-devtools-axi open y", "export CHROME_DEVTOOLS_AXI_SESSION=x", "unset CHROME_DEVTOOLS_AXI_SESSION"]) {
      expect(rules.some((rule) => bashRuleMatches(rule, command)), command).toBe(true);
    }
    for (const command of ["chrome-devtools-axi open y", 'echo "$CHROME_DEVTOOLS_AXI_SESSION"', "export PATH=/usr/bin"]) expect(rules.some((rule) => bashRuleMatches(rule, command)), command).toBe(false);
    expect(layers.permissionsDeny.some((rule) => rule.includes("CHROME_DEVTOOLS_AXI_SESSION"))).toBe(false);
  });

  test("signal-key: every agent's settings deny reading the daemon's secrets folder (file tools and the Bash sandbox)", () => {
    expect(layers.permissionsDeny).toContain("Read(//h/state/secrets/**)");
    const config = { tasks: { backlog: PATHS.backlog, todos: PATHS.todos }, state_dir: "/h/state", home: "/h" } as never;
    expect(configStaticLayers(config).permissionsDeny).toContain("Read(//h/state/secrets/**)");
  });

  test("q31: no blanket sqlite3 deny, only Flowryn's own database", () => {
    expect(layers.permissionsDeny.filter((rule) => rule.startsWith("Bash(sqlite3"))).toEqual(["Bash(sqlite3 *flowryn.db*)"]);
  });

  test("deny editing Flowryn's backlog, to-dos and global laws file by absolute path, and writing them and their locks in the sandbox", () => {
    expect(layers.permissionsDeny).toContain("Edit(//h/data/backlog.md)");
    expect(layers.permissionsDeny).toContain("Edit(//h/data/todos.md)");
    expect(layers.permissionsDeny).toContain("Edit(//h/laws.md)");
    expect(layers.denyWrite).toEqual(["/h/data/backlog.md", "/h/data/todos.md", "/h/data/backlog.md.lock", "/h/data/todos.md.lock", "/h/laws.md"]);
  });

  test("back the hook's global laws up for force-pushes and tag moves, never for leaving a rebase", () => {
    const bash = layers.permissionsDeny.filter((rule) => rule.startsWith("Bash("));
    const denied = (command: string) => bash.some((rule) => bashRuleMatches(rule, command));
    for (const command of ["git push --force origin x", "git push -f", "git push --force-with-lease", "git tag -f v1.0.0", "git tag -d v1.0.0", "git tag --delete v1.0.0"]) expect(denied(command)).toBe(true);
    for (const command of ["git push", "git push origin x", "git rebase --abort", "git tag v1.0.0", "git tag -l"]) expect(denied(command)).toBe(false);
  });

  test("come from the config's own [tasks] and state_dir", () => {
    const config = { ...defaultConfig("/h"), tasks: { backlog: "/elsewhere/b.md", todos: "/elsewhere/t.md" } };
    const built = configStaticLayers(config);
    expect(built.permissionsDeny).toContain("Edit(//elsewhere/b.md)");
    expect(built.denyWrite[0]).toBe("/elsewhere/b.md");
  });

  test("the worker settings carry them: permissions.deny, and denyWrite beside the git paths", () => {
    const settings = workerSettings("/bin/flowryn", { socket: "/h/run/s.sock", writable: ["/h/spool"], readOnly: ["/repo/.git/hooks", ...layers.denyWrite], deny: layers.permissionsDeny }) as {
      permissions: { deny: string[] };
      sandbox: { filesystem: { denyWrite: string[] } };
    };
    expect(settings.permissions.deny).toEqual(layers.permissionsDeny);
    expect(settings.sandbox.filesystem.denyWrite).toEqual(["/repo/.git/hooks", ...layers.denyWrite]);
  });

  test("the leader settings append them to the leader's own denies and add the sandbox denyWrite", () => {
    const settings = leaderSettings({ bin: "/bin/flowryn", socket: "/h/run/s.sock", toolkit: layers, subagentModel: "sonnet" }) as {
      permissions: { ask: string[]; deny: string[] };
      sandbox: { network: { allowUnixSockets: string[] }; filesystem: { denyWrite: string[] } };
    };
    expect(settings.permissions.deny).toEqual([...LEADER_PERMISSIONS.deny, ...layers.permissionsDeny]);
    // Only discards and red-check waivers ask statically; merges, gate passes and captain answers are the hook's to ask.
    expect(settings.permissions.ask).toEqual(["Bash(flowryn cleanup * --discard*)", "Bash(flowryn merge *allow-red*)"]);
    expect(settings.sandbox.filesystem.denyWrite).toEqual(layers.denyWrite);
    expect(settings.sandbox.network.allowUnixSockets).toEqual(["/h/run/s.sock"]);
  });

  test("[leader] disable_plugins turns those plugins off in the leader settings only; an empty list adds no enabledPlugins", () => {
    const config = parseConfig(`[leader]\ndisable_plugins = ["superpowers@anthropic-plugin-directory", "hookify@anthropic-plugin-directory"]\n`, tempDir());
    const disabledPlugins = leaderDisabledPlugins(config);
    const settings = leaderSettings({ bin: "/bin/flowryn", socket: "/s", toolkit: layers, subagentModel: "sonnet", disabledPlugins });
    expect(settings.enabledPlugins).toEqual({ "superpowers@anthropic-plugin-directory": false, "hookify@anthropic-plugin-directory": false });
    expect(leaderTiming(config)).toEqual(DEFAULT_LEADER_TIMING);
    expect(workerSettings("/bin/flowryn", { socket: "/s", writable: [], readOnly: [], deny: [] })).not.toHaveProperty("enabledPlugins");

    const none = leaderSettings({ bin: "/bin/flowryn", socket: "/s", toolkit: layers, subagentModel: "sonnet", disabledPlugins: leaderDisabledPlugins(parseConfig("[leader]\n", tempDir())) });
    expect(none).not.toHaveProperty("enabledPlugins");
    expect(none).toEqual(leaderSettings({ bin: "/bin/flowryn", socket: "/s", toolkit: layers, subagentModel: "sonnet" }));
  });

  test("[leader] disable_plugins refuses Flowryn's own leader plugin and anything but a list of ids, with config_invalid", () => {
    for (const value of [`["flowryn-leader@inline"]`, `["flowryn-leader"]`, `"superpowers@anthropic-plugin-directory"`, `[1]`, `[""]`]) expect(refusal(value)).toBe("config_invalid");
    expect(refusal(`["remember@anthropic-plugin-directory"]`)).toBeUndefined();
  });
});

describe("the toolkit contract step", () => {
  test("runs for Claude only, after the interrupt and before the temp dir check and the exit", () => {
    const claude = contractSteps("claude").map((s) => s.name);
    expect(claude.slice(claude.indexOf("interrupt"), claude.indexOf("exit") + 1)).toEqual(["interrupt", "toolkit", "temp dir", "exit"]);
    expect(contractSteps("pi").map((s) => s.name)).not.toContain("toolkit");
  });

  const transcript = [
    JSON.stringify({ type: "user", message: "hi" }),
    JSON.stringify({ type: "attachment", attachment: { type: "deferred_tools_delta", addedNames: ["WebFetch", "mcp__x__y"], readdedNames: ["Monitor"] } }),
    JSON.stringify({ type: "attachment", attachment: { type: "deferred_tools_record", entries: [] } }),
    '{"type":"attachment","attachment":{"type":"deferred_tools_delta","addedNames":["torn',
  ].join("\n");

  test("reads the offered tools from the transcript's deferred_tools_delta records, past a torn line", () => {
    expect(offeredTools(transcript).toSorted()).toEqual(["Monitor", "WebFetch", "mcp__x__y"]);
    expect(offeredTools("")).toEqual([]);
  });

  test("fails when claude-in-chrome was offered, whatever the config says", () => {
    for (const enabled of [true, false]) expect(hiddenToolsVerdict(["WebFetch", "mcp__claude-in-chrome__navigate"], enabled).error).toContain("claude-in-chrome");
  });

  test("A6: fails when claude-in-chrome is enabled and the transcript lists no tools, so a changed record cannot pass silently", () => {
    expect(hiddenToolsVerdict([], true).error).toContain("no deferred tools");
  });

  test("passes, saying so, when claude-in-chrome is not enabled; passes when it is enabled and hidden", () => {
    expect(hiddenToolsVerdict([], false)).toEqual({ error: null, detail: expect.stringContaining("not enabled") });
    expect(hiddenToolsVerdict(["WebFetch", "Monitor"], true)).toEqual({ error: null, detail: "none of its 2 deferred tools is claude-in-chrome" });
  });

  test("reads claudeInChromeDefaultEnabled from the worker's .claude.json", () => {
    const store = tempDir();
    expect(chromeEnabled(store)).toBe(false);
    writeFileSync(join(store, ".claude.json"), JSON.stringify({ claudeInChromeDefaultEnabled: true }));
    expect(chromeEnabled(store)).toBe(true);
    writeFileSync(join(store, ".claude.json"), "{not json");
    expect(chromeEnabled(store)).toBe(false);
  });
});

describe("the toolkit's tools", () => {
  test("each has a binary, an install hint, and the offer covers the axi tools, acli and treehouse only", () => {
    for (const name of ["gh_axi", "jira_axi", "acli", "chrome_devtools_axi", "sqlite_axi", "quota_axi", "treehouse"] as ToolName[]) {
      expect(TOOL_NAMES).toContain(name);
      expect(TOOL_BINARIES[name].length).toBeGreaterThan(0);
      expect(INSTALLERS[name]).toBeDefined();
    }
    for (const name of TOOL_NAMES) expect(INSTALL_HINTS[name].length).toBeGreaterThan(0);
    for (const name of ["node", "git", "gh", "herdr", "claude", "pi", "no_mistakes", "docker"] as ToolName[]) expect(INSTALLERS[name]).toBeUndefined();
    expect(INSTALLERS.chrome_devtools_axi!.steps[0]).toContain("chrome-devtools-mcp");
  });

  /** A config whose recorded tools are real executables in a temp dir (doctor checks they exist). */
  function configWith(names: ToolName[], extra: Record<string, unknown> = {}): FlowrynConfig {
    const bin = tempDir();
    const tools: Partial<Record<ToolName, string>> = {};
    for (const name of names) {
      const path = join(bin, name);
      writeFileSync(path, "#!/bin/sh\n");
      chmodSync(path, 0o755);
      tools[name] = path;
    }
    return { ...defaultConfig(tempDir()), tools, extra };
  }

  function lineFor(config: FlowrynConfig, name: ToolName) {
    return toolChecks(config, () => null).find((c) => c.check === `tool ${name}`)!;
  }

  test("doctor (Q6): a missing gh-axi warns, with the install command", () => {
    expect(lineFor(configWith([]), "gh_axi")).toEqual({ check: "tool gh_axi", status: "warn", detail: expect.stringContaining("Install: npm install -g gh-axi") });
  });

  test("doctor (Q6): chrome-devtools-axi warns while a workflow runs a browser stage (feature-ui by default)", () => {
    expect(lineFor(configWith([]), "chrome_devtools_axi").status).toBe("warn");
  });

  test("doctor (Q6): acli warns only once jira-axi is installed", () => {
    expect(lineFor(configWith([]), "acli").status).toBe("info");
    expect(lineFor(configWith(["jira_axi"]), "acli")).toMatchObject({ status: "warn", detail: expect.stringContaining("jira-axi runs it") });
  });

  test("doctor (Q6): the rest are info, with the same hint as init", () => {
    for (const name of ["jira_axi", "sqlite_axi", "treehouse"] as ToolName[]) {
      expect(lineFor(configWith([]), name)).toEqual({ check: `tool ${name}`, status: "info", detail: expect.stringContaining(`Install: ${INSTALL_HINTS[name]}`) });
    }
  });

  test("doctor: a missing quota-axi warns while the quota floor is on (the default), and is info with floor = 0", () => {
    expect(lineFor(configWith([]), "quota_axi")).toEqual({ check: "tool quota_axi", status: "warn", detail: expect.stringContaining(`Install: ${INSTALL_HINTS.quota_axi}`) });
    expect(lineFor(configWith([], { capacity: { quota: { floor: 0 } } }), "quota_axi").status).toBe("info");
  });

  test("doctor suggests a global chrome-devtools-mcp only when chrome-devtools-axi is there without one", () => {
    const none = () => null;
    expect(chromeMcpCheck(configWith([]), {}, none)).toBeNull();
    const installed = configWith(["chrome_devtools_axi"]);
    expect(chromeMcpCheck(installed, {}, none)).toMatchObject({ status: "info", detail: expect.stringContaining("npm install -g chrome-devtools-mcp") });
    expect(chromeMcpCheck(installed, { CHROME_DEVTOOLS_AXI_MCP_PATH: "/x/mcp.js" }, none)).toBeNull();
    expect(chromeMcpCheck(installed, {}, (b) => (b === "chrome-devtools-mcp" ? "/opt/bin/chrome-devtools-mcp" : null))).toBeNull();
  });
});
