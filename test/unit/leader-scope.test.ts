import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveCaller } from "../../src/api/auth.ts";
import { FlowrynError } from "../../src/api/errors.ts";
import { SERVER_VERBS } from "../../src/api/registry.ts";
import type { Caller, VerbSpec } from "../../src/api/verbs.ts";
import { composeBriefing } from "../../src/attention/briefing.ts";
import { openItem } from "../../src/attention/items.ts";
import { NotifyPump, recordingNotify } from "../../src/attention/notify.ts";
import { digestCandidates, p0Candidate } from "../../src/attention/router.ts";
import { leaderEnv, leaderLaunchArgs, leaderToolkit } from "../../src/cli/commands/lead.ts";
import { accountById, accountsConfig, CLAUDE_CREDENTIAL_ENV } from "../../src/config/accounts.ts";
import { parseConfig, type FlowrynConfig } from "../../src/config/config.ts";
import { spoolDir } from "../../src/config/paths.ts";
import { workersConfig } from "../../src/config/workers.ts";
import { migrate, openDb, tx, type Db } from "../../src/db/db.ts";
import { appendEvent } from "../../src/db/events.ts";
import { applyLogin, confirmLogin, leaderAccount, loginArgs, sessionProjectsDir } from "../../src/leader/login.ts";
import { scopeDenyLists, writeScopeDenyLists } from "../../src/leader/scope-guard.ts";
import { adoptLegacyScope, enforceScope, lensFor, neutralLine, recordTaskScope, refScope, SEES_ALL, taskScope, unrestricted } from "../../src/leader/scope.ts";
import { allLeases, claim, getLease, getSession, isHolder, LEGACY_SCOPE, openSession, UNCONFIRMED_SCOPE } from "../../src/lease/lease.ts";
import type { LeaderFiles } from "../../src/bridges/files.ts";
import { folderReader, readScopeDeny, scopeDenyFile, sharedStores } from "../../src/policy/scope-paths.ts";
import { leaderStaticLayers } from "../../src/policy/static.ts";
import { toolkitVerdict, type ToolkitPaths } from "../../src/policy/toolkit.ts";

/** A leader per scope (docs/notes/2026-10-24-leader-scoping-and-vj.md). */

const root = realpathSync(mkdtempSync(join(tmpdir(), "fl-scope-unit-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const HOME = join(root, "home");
const WORK = join(root, "work");
const CODE = join(root, "code");
const CLAUDE_WORK = join(HOME, ".claude-work");
for (const dir of [join(WORK, "api"), join(CODE, "site"), CLAUDE_WORK, join(HOME, ".claude"), join(HOME, "flowryn", "data"), join(HOME, "flowryn", "state")]) mkdirSync(dir, { recursive: true });

const SCOPES = `
data_dir = ${JSON.stringify(join(HOME, "flowryn", "data"))}
state_dir = ${JSON.stringify(join(HOME, "flowryn", "state"))}

[scopes]
default = "personal"

[scopes.work]
paths = [${JSON.stringify(WORK)}]

[scopes.personal]

[accounts.claude-work]
harness = "claude"
scope = "work"
config_dir = ${JSON.stringify(CLAUDE_WORK)}

[accounts.claude-personal]
harness = "claude"
scope = "personal"

[accounts.chatgpt]
harness = "pi"
scope = "personal"
provider = "openai-codex"
model = "openai-codex/gpt-5-codex"
`;

const twoScopes = (): FlowrynConfig => parseConfig(SCOPES, HOME);
const oneScope = (): FlowrynConfig => parseConfig("", HOME);

let db: Db;
let dbDir: string;

beforeEach(() => {
  dbDir = mkdtempSync(join(root, "db-"));
  db = openDb(join(dbDir, "flowryn.db"));
  migrate(db);
});

afterEach(() => {
  db.close();
  rmSync(dbDir, { recursive: true, force: true });
});

function seedProject(id: string, path: string): void {
  db.query("INSERT INTO projects (id, repo_url, path, default_branch, delivery_mode) VALUES (?1, '', ?2, 'main', 'local-only')").run(id, path);
}

function seedTask(taskId: string, project: string, runId: string | null = null): void {
  db.query("INSERT INTO task_policy (task_id, project_id, kind, delivery_mode, yolo, workflow, created_at) VALUES (?1, ?2, 'ship', 'local-only', 0, 'fix', 1)").run(taskId, project);
  if (runId) {
    db.query(
      `INSERT INTO runs (id, task_id, harness, harness_version, state, liveness, workflow, stage, worktree_path, branch, base_sha, token_hash, started_at, updated_at)
       VALUES (?1, ?2, 'claude', '2.1.281', 'running', 'busy', 'fix', 'build', ?3, 'fm/x', 'abc', ?1, 1, 1)`,
    ).run(runId, taskId, join(HOME, "flowryn", "data", "worktrees", project, taskId));
  }
}

function item(kind: "pr_ready" | "failure_needs_you" | "forge_unavailable" | "contract_recorded", line: string, taskId: string | null): string {
  return tx(db, () => {
    const event = appendEvent(db, { source: "cli", kind: "test.item", payload: {} });
    return openItem(db, { kind, eventSeq: event.seq, line, ...(taskId ? { taskId } : {}) });
  });
}

/** Two projects in two scopes, each with a task, a run and an item. */
function seedBoth(): void {
  tx(db, () => {
    seedProject("api", join(WORK, "api"));
    seedProject("site", join(CODE, "site"));
    seedTask("api-w1", "api", "r01WORK");
    seedTask("site-p1", "site", "r01HOME");
  });
}

function caller(scope: string | undefined, role: Caller["role"] = "leader"): Caller {
  return { role, runId: null, taskId: null, session: "L1", ...(scope === undefined ? {} : { scope }) };
}

function refusal(fn: () => void): string | null {
  try {
    fn();
    return null;
  } catch (error) {
    return error instanceof FlowrynError ? error.code : String(error);
  }
}

function verb(name: string): VerbSpec {
  const spec = SERVER_VERBS.find((v) => v.name === name);
  if (!spec) throw new Error(`no verb ${name}`);
  return spec;
}

describe("every verb a leader reaches declares its scope rule", () => {
  test("a verb a leader, reader or leader hook can call without a scope rule fails here (and refuses a scoped caller)", () => {
    const missing = SERVER_VERBS.filter((v) => v.roles.some((r) => r === "leader" || r === "reader" || r === "hook") && !v.scope).map((v) => v.name);
    expect(missing).toEqual([]);
  });

  test("a verb without one refuses a scoped caller: fail closed", () => {
    const bare: VerbSpec = { name: "bare", summary: "", positionals: [], flags: {}, kind: "read", roles: ["leader"] };
    expect(refusal(() => enforceScope(bare, db, twoScopes(), caller("personal"), {}))).toBe("scope_refused");
    expect(refusal(() => enforceScope(bare, db, oneScope(), caller("default"), {}))).toBeNull();
  });
});

describe("a task's scope is its project's", () => {
  test("projects, runs, items, decisions, gates and plans resolve to their project's scope", () => {
    seedBoth();
    const config = twoScopes();
    const workItem = item("pr_ready", "PR ready: api", "api-w1");
    tx(db, () => {
      db.query("INSERT INTO decisions (id, task_id, question, options, blocking, state, created_at) VALUES ('q1', 'api-w1', 'which?', '[]', 0, 'open', 1)").run();
      db.query("INSERT INTO plans (id, project_id, title, state, source_task, filed_by, created_at) VALUES ('p1', 'site', 'plan', 'pending', 'site-p1', 'leader', 1)").run();
    });
    expect(taskScope(db, config, "api-w1")).toBe("work");
    expect(taskScope(db, config, "site-p1")).toBe("personal");
    expect(refScope(db, config, "r01WORK")).toBe("work");
    expect(refScope(db, config, workItem)).toBe("work");
    expect(refScope(db, config, "q1")).toBe("work");
    expect(refScope(db, config, "p1")).toBe("personal");
    expect(refScope(db, config, "merge:api-w1")).toBe("work");
    expect(refScope(db, config, "nothing-here")).toBeUndefined();
    // An event wait's task is its project's from the moment it is filed, before the backlog lists it.
    db.query("INSERT INTO watches (id, task_id, waiter_task, project_id, kind, target, created_at) VALUES ('w1', 'after-pr-9-a1', 'api-w2', 'api', 'pr', '9', 1)").run();
    expect(taskScope(db, config, "after-pr-9-a1")).toBe("work");
    expect(refScope(db, config, "after-pr-9-a1")).toBe("work");
    expect(refScope(db, config, "w1")).toBe("work");
    // An item about no task (a key like a contract record's) belongs to every scope.
    expect(taskScope(db, config, "harness:claude")).toBe("global");
  });

  test("a task a scoped leader creates with no project stays in its scope; yours go to the default scope", () => {
    const config = twoScopes();
    tx(db, () => recordTaskScope(db, caller("work"), "todo-w1"));
    tx(db, () => recordTaskScope(db, caller(undefined, "human"), "todo-h1"));
    expect(taskScope(db, config, "todo-w1")).toBe("work");
    expect(taskScope(db, config, "todo-h1")).toBe("personal");
  });

  test("a home with one scope is unrestricted for its leaders; an unconfirmed session never is", () => {
    expect(unrestricted(oneScope(), "default")).toBe(true);
    expect(unrestricted(twoScopes(), "work")).toBe(false);
    expect(unrestricted(twoScopes(), undefined)).toBe(true);
    expect(unrestricted(oneScope(), UNCONFIRMED_SCOPE)).toBe(false);
    expect(lensFor(db, oneScope(), "default")).toBe(SEES_ALL);
  });
});

describe("the gateway's scope check", () => {
  test("a reference outside the caller's scope refuses with scope_refused and is recorded; its own passes; your terminal passes", () => {
    seedBoth();
    const config = twoScopes();
    const recorded: string[] = [];
    const record = (r: { ref: string }) => recorded.push(r.ref);
    expect(refusal(() => enforceScope(verb("show"), db, config, caller("personal"), { target: "api-w1" }, record))).toBe("scope_refused");
    expect(refusal(() => enforceScope(verb("steer"), db, config, caller("personal"), { target: "r01WORK" }, record))).toBe("scope_refused");
    expect(refusal(() => enforceScope(verb("dispatch"), db, config, caller("personal"), { project: "api" }, record))).toBe("scope_refused");
    expect(refusal(() => enforceScope(verb("show"), db, config, caller("personal"), { target: "site-p1" }, record))).toBeNull();
    expect(refusal(() => enforceScope(verb("show"), db, config, caller(undefined, "human"), { target: "api-w1" }, record))).toBeNull();
    expect(refusal(() => enforceScope(verb("fleet"), db, config, caller("personal"), {}, record))).toBeNull();
    expect(refusal(() => enforceScope(verb("show"), db, config, caller(UNCONFIRMED_SCOPE), { target: "site-p1" }, record))).toBe("scope_refused");
    // Not found stays the verb's own answer.
    expect(refusal(() => enforceScope(verb("show"), db, config, caller("personal"), { target: "no-such-task" }, record))).toBeNull();
    expect(recorded).toEqual(["api-w1", "r01WORK", "api", "site-p1"]);
  });

  test("an autonomy or unattended item, and its grant, take its projects' scope: grant use passes for their leader only", () => {
    seedBoth();
    const config = twoScopes();
    const grant = (id: string, ref: string, action: string) =>
      db.query("INSERT INTO captain_grants (id, session_id, tool_use_id, item, action, choice, question, answer, transcript_path, created_at, expires_at) VALUES (?1, 'L1', 't', ?2, ?3, 'start', 'q', 'a', '/t.jsonl', 1, 2)").run(id, ref, action);
    grant("c1", "autonomy:site@2026-12-29T09:00", "autonomy");
    grant("c2", "autonomy:api,site@2026-12-29T09:00", "autonomy");
    grant("c3", "unattended:api", "unattended");
    grant("c4", "autonomy-renew:site@2026-12-29T09:00", "autonomy-renew");
    const use = (id: string, scope: string) => refusal(() => enforceScope(verb("grant use"), db, config, caller(scope), { grant: id }));
    expect([use("c1", "personal"), use("c1", "work")]).toEqual([null, "scope_refused"]);
    expect([use("c2", "personal"), use("c2", "work")]).toEqual(["scope_refused", "scope_refused"]);
    expect([use("c3", "work"), use("c3", "personal")]).toEqual([null, "scope_refused"]);
    expect(use("c4", "personal")).toBeNull();
    // chat-question's own scope rule checks the item the same way.
    const ask = (item: string) => refusal(() => enforceScope(verb("chat-question"), db, config, caller("personal"), { item }));
    expect([ask("autonomy:site@2026-12-29T09:00"), ask("autonomy:api,site@2026-12-29T09:00"), ask("unattended:api")]).toEqual([null, "scope_refused", "scope_refused"]);
    expect(refScope(db, config, "autonomy:nope@2026-12-29T09:00")).toBeUndefined();
    // In a home with one scope every leader uses it.
    expect(refusal(() => enforceScope(verb("grant use"), db, oneScope(), caller("default"), { grant: "c2" }))).toBeNull();
  });

  test("verify start checks its --project too", () => {
    seedBoth();
    expect(refusal(() => enforceScope(verb("verify.start"), db, twoScopes(), caller("personal"), { target: "42", project: "api" }))).toBe("scope_refused");
    expect(refusal(() => enforceScope(verb("verify.start"), db, twoScopes(), caller("personal"), { target: "42", project: "site" }))).toBeNull();
  });
});

describe("one lease per scope", () => {
  test("a work and a personal session both lead, each over its own scope; claiming one never moves the other", () => {
    const work = tx(db, () => openSession(db, { harness: "claude", pane: "w1:p1", cwd: null, now: 1, account: "claude-work", scope: "work" }));
    const home = tx(db, () => openSession(db, { harness: "claude", pane: "w1:p2", cwd: null, now: 1, account: "claude-personal", scope: "personal" }));
    const second = tx(db, () => openSession(db, { harness: "pi", pane: "w1:p3", cwd: null, now: 1, account: "chatgpt", scope: "personal" }));
    tx(db, () => claim(db, work.session, "vacant", 2));
    tx(db, () => claim(db, home.session, "vacant", 2));
    expect(allLeases(db).map((l) => [l.scope, l.session_id, l.epoch])).toEqual([
      ["personal", home.session, 1],
      ["work", work.session, 1],
    ]);
    expect(resolveCaller(db, work.token, null)).toMatchObject({ role: "leader", scope: "work" });
    expect(resolveCaller(db, home.token, null)).toMatchObject({ role: "leader", scope: "personal" });
    expect(resolveCaller(db, second.token, null)).toMatchObject({ role: "reader", scope: "personal" });
    tx(db, () => claim(db, second.session, "explicit", 3));
    expect(getLease(db, "personal")).toMatchObject({ session_id: second.session, epoch: 2 });
    expect(getLease(db, "work")).toMatchObject({ session_id: work.session, epoch: 1 });
    expect(isHolder(db, work.session)).toBe(true);
    expect(isHolder(db, home.session)).toBe(false);
  });

  test("an unconfirmed session claims nothing", () => {
    const s = tx(db, () => openSession(db, { harness: "claude", pane: null, cwd: null, now: 1, account: "claude-work", scope: UNCONFIRMED_SCOPE }));
    expect(refusal(() => tx(db, () => claim(db, s.session, "vacant", 2)))).toBe("scope_refused");
    expect(allLeases(db)).toEqual([]);
  });

  test("migration 35 keeps the lease from before scopes, in the implicit scope; the daemon moves it to [scopes] default", () => {
    const s = tx(db, () => openSession(db, { harness: "claude", pane: null, cwd: null, now: 1 }));
    tx(db, () => claim(db, s.session, "vacant", 2));
    expect(getLease(db, LEGACY_SCOPE).session_id).toBe(s.session);
    // A home with no scopes keeps it where it is.
    expect(tx(db, () => adoptLegacyScope(db, oneScope(), 3))).toBe(0);
    expect(tx(db, () => adoptLegacyScope(db, twoScopes(), 3))).toBe(2);
    expect(getLease(db, "personal").session_id).toBe(s.session);
    expect(getSession(db, s.session)!.scope).toBe("personal");
    expect(resolveCaller(db, s.token, null)).toMatchObject({ role: "leader", scope: "personal" });
  });
});

describe("what a scoped leader is handed", () => {
  test("pushes, digests and the briefing carry only the leader's scope; other scopes are a count", () => {
    seedBoth();
    const config = twoScopes();
    const workP0 = item("failure_needs_you", "WORKSECRET failed", "api-w1");
    const homeP1 = item("pr_ready", "PR ready: site", "site-p1");
    const s = tx(db, () => openSession(db, { harness: "claude", pane: null, cwd: null, now: 1, account: "claude-personal", scope: "personal" }));
    tx(db, () => claim(db, s.session, "vacant", 2));
    const lens = lensFor(db, config, "personal");
    expect(p0Candidate(db, s.session, Date.now(), 86_400_000, lens)).toBeNull();
    expect(p0Candidate(db, s.session, Date.now(), 86_400_000, lensFor(db, config, "work"))?.id).toBe(workP0);
    expect(digestCandidates(db, s.session, Date.now(), 86_400_000, lens).map((i) => i.id)).toEqual([homeP1]);
    const briefing = composeBriefing(db, { session: s.session, now: Date.now(), morningHour: 9, ageMs: 86_400_000, markMorning: false, config });
    expect(briefing.text).not.toContain("WORKSECRET");
    expect(briefing.text).toContain("Other scope work: 1 item wait for its leader (not shown here).");
    expect(briefing.listed.map((i) => i.id)).toEqual([homeP1]);
    // Your terminal's briefing lists both.
    const yours = composeBriefing(db, { session: null, now: Date.now(), morningHour: 9, ageMs: 86_400_000, markMorning: false, config });
    expect(yours.text).toContain("WORKSECRET");
  });

  test("each scope's leader gets its own Morning line once a day; your terminal keeps the home's marker", () => {
    const config = twoScopes();
    const now = new Date(2026, 8, 24, 10, 0).getTime();
    const brief = (session: string | null) =>
      tx(db, () => composeBriefing(db, { session, now, morningHour: 9, ageMs: 86_400_000, markMorning: true, config })).morning;
    const work = tx(db, () => openSession(db, { harness: "claude", pane: null, cwd: null, now: 1, account: "claude-work", scope: "work" }));
    const personal = tx(db, () => openSession(db, { harness: "claude", pane: null, cwd: null, now: 1, account: "claude-personal", scope: "personal" }));
    expect(brief(work.session)).toBe(true);
    expect(brief(work.session)).toBe(false);
    expect(brief(personal.session)).toBe(true);
    expect(brief(personal.session)).toBe(false);
    expect(brief(null)).toBe(true);
    expect(brief(null)).toBe(false);
  });

  test("assumption broken by the build: task-less items do name tasks (a GitHub outage lists the merges that wait), so a scoped leader gets a neutral line", () => {
    seedBoth();
    const config = twoScopes();
    const outage = item("forge_unavailable", "GitHub is unavailable: 1 merge(s) wait (api-w1)", null);
    const contract = item("contract_recorded", "claude 2.1.308 passed", null);
    const s = tx(db, () => openSession(db, { harness: "claude", pane: null, cwd: null, now: 1, account: "claude-personal", scope: "personal" }));
    const shown = digestCandidates(db, s.session, Date.now(), 86_400_000, lensFor(db, config, "personal"));
    expect(shown.find((i) => i.id === outage)?.line).toBe(neutralLine({ id: outage, kind: "forge_unavailable" }));
    expect(shown.find((i) => i.id === contract)?.line).toBe("claude 2.1.308 passed");
    expect(JSON.stringify(shown)).not.toContain("api-w1");
    expect(digestCandidates(db, s.session, Date.now(), 86_400_000).find((i) => i.id === outage)?.line).toContain("api-w1");
  });

  test("notifications reach you whole, each labelled with its scope", async () => {
    seedBoth();
    const config = { ...twoScopes(), extra: { ...twoScopes().extra, notify: { macos: true, herdr: false } } } as FlowrynConfig;
    item("failure_needs_you", "api failed", "api-w1");
    const sent = join(dbDir, "notified.jsonl");
    const pump = new NotifyPump({ db, config: () => config, runtime: () => null, now: Date.now, log: () => {}, macos: recordingNotify(sent) });
    await pump.tick();
    const body = (JSON.parse(readFileSync(sent, "utf8").trim().split("\n")[0]!) as { body: string }).body;
    expect(body).toBe("[work] api failed");
  });
});

describe("the login decides a leader's account", () => {
  test("flowryn lead picks the account whose login folder the terminal points at, or the one named", () => {
    const config = twoScopes();
    expect(leaderAccount(config, "claude", null, { HOME, CLAUDE_CONFIG_DIR: CLAUDE_WORK }).id).toBe("claude-work");
    expect(leaderAccount(config, "claude", null, { HOME }).id).toBe("claude-personal");
    expect(leaderAccount(config, "claude", "claude-work", { HOME }).id).toBe("claude-work");
    expect(refusal(() => leaderAccount(config, "claude", null, { HOME, CLAUDE_CONFIG_DIR: join(root, "elsewhere") }))).toBe("not_found");
    expect(refusal(() => leaderAccount(config, "claude", "chatgpt", { HOME }))).toBe("bad_args");
    // The only account of the harness that keeps your terminal's login: nothing to choose between.
    expect(leaderAccount(oneScope(), "claude", null, { HOME, CLAUDE_CONFIG_DIR: join(root, "anything") }).id).toBe("claude");
  });

  test("the launch takes the account's login: CLAUDE_CONFIG_DIR set or unset, credential variables dropped; Pi gets its provider", () => {
    const config = twoScopes();
    const work: Record<string, string> = { ANTHROPIC_API_KEY: "sk-x", CLAUDE_CONFIG_DIR: join(HOME, ".claude") };
    applyLogin(work, accountById(config, "claude-work"));
    expect(work.CLAUDE_CONFIG_DIR).toBe(CLAUDE_WORK);
    for (const key of CLAUDE_CREDENTIAL_ENV) expect(work[key]).toBeUndefined();
    const personal: Record<string, string> = { CLAUDE_CONFIG_DIR: CLAUDE_WORK };
    applyLogin(personal, accountById(config, "claude-personal"));
    expect(personal.CLAUDE_CONFIG_DIR).toBeUndefined();
    expect(loginArgs(accountById(config, "chatgpt"))).toEqual(["--provider", "openai-codex", "--model", "openai-codex/gpt-5-codex"]);
  });

  test("a Claude leader starts on its account's model and effort, and your own --model after -- still wins", () => {
    const config = parseConfig(`${SCOPES}\n[accounts.mythos]\nharness = "claude"\nscope = "personal"\nconfig_dir = ${JSON.stringify(join(HOME, ".claude-mythos"))}\nmodel = "claude-mythos-5-2"\neffort = "high"\n`, HOME);
    const mythos = accountById(config, "mythos");
    expect(loginArgs(mythos)).toEqual(["--model", "claude-mythos-5-2", "--effort", "high"]);
    expect(loginArgs(accountById(config, "claude-work"))).toEqual([]);
    // The implicit account keeps Claude's own default, even with a [workers.claude] model.
    expect(loginArgs(accountById(parseConfig(`[workers.claude]\nmodel = "sonnet"\n`, HOME), "claude"))).toEqual([]);
    const files = { claudeSettings: "/l/settings.json", claudePlugin: "/l/plugin", appendPrompt: "/l/prompt.md" } as LeaderFiles;
    const launch = leaderLaunchArgs(files, mythos, ["--model", "haiku"]);
    expect(launch.slice(launch.indexOf("/l/prompt.md") + 1)).toEqual(["--model", "claude-mythos-5-2", "--effort", "high", "--model", "haiku"]);
  });

  test("a home with no [accounts] leads as before: the implicit account keeps your terminal's login and is not checked", () => {
    // [workers.claude] config_dir is the workers' login, not the leader's.
    const config = parseConfig(`[workers.claude]\nconfig_dir = ${JSON.stringify(CLAUDE_WORK)}\n`, HOME);
    const env: Record<string, string> = { ANTHROPIC_API_KEY: "sk-x", CLAUDE_CONFIG_DIR: join(HOME, ".claude") };
    applyLogin(env, accountById(config, "claude"));
    expect(env).toEqual({ ANTHROPIC_API_KEY: "sk-x", CLAUDE_CONFIG_DIR: join(HOME, ".claude") });
    expect(confirmLogin(config, { account: "claude", harness: "claude" }, { transcriptPath: join(HOME, ".claude", "projects", "-x", "s.jsonl"), login: { config_dir: null } }, HOME)).toBeNull();
  });

  test("assumption: the leader's hooks inherit the account's login folder and scope from the launch environment", () => {
    const files = { bin: "/b/flowryn", binDir: "/b" } as LeaderFiles;
    const launched = leaderEnv({ PATH: "/usr/bin", CLAUDE_CONFIG_DIR: join(HOME, ".claude") }, { token: "fwl_x", session: "L1", files, inactiveMs: 1, account: accountById(twoScopes(), "claude-work") });
    expect(launched.CLAUDE_CONFIG_DIR).toBe(CLAUDE_WORK);
    expect(launched.FLOWRYN_LEADER_SCOPE).toBe("work");
  });

  test("a leader started from a worker's pane drops that run's marker and browser session", () => {
    const files = { bin: "/b/flowryn", binDir: "/b" } as LeaderFiles;
    const launched = leaderEnv({ PATH: "/usr/bin", FLOWRYN_RUN: "r01X", CHROME_DEVTOOLS_AXI_SESSION: "flowryn-r01X" }, { token: "fwl_x", session: "L1", files, inactiveMs: 1 });
    expect(launched.FLOWRYN_RUN).toBeUndefined();
    expect(launched.CHROME_DEVTOOLS_AXI_SESSION).toBeUndefined();
  });

  test("the first hook must confirm the login: its own folder and Claude's transcript under the account's", () => {
    const config = twoScopes();
    const session = { account: "claude-work", harness: "claude" as const };
    const transcript = join(CLAUDE_WORK, "projects", "-x", "s.jsonl");
    expect(confirmLogin(config, session, { transcriptPath: transcript, login: { config_dir: CLAUDE_WORK } }, HOME)).toBeNull();
    expect(confirmLogin(config, session, { transcriptPath: join(HOME, ".claude", "projects", "-x", "s.jsonl"), login: null }, HOME)).toContain("is not under");
    expect(confirmLogin(config, session, { transcriptPath: transcript, login: { config_dir: null } }, HOME)).toContain("the hook runs on");
    expect(confirmLogin(config, { account: "gone", harness: "claude" }, { transcriptPath: null, login: null }, HOME)).toContain("no longer in config");
    // A session from before accounts were recorded is not checked.
    expect(confirmLogin(config, { account: null, harness: "claude" }, { transcriptPath: null, login: null }, HOME)).toBeNull();
  });

  test("chat-answer grants look in the session's own login's projects folder; the implicit account keeps [grants]", () => {
    const config = twoScopes();
    expect(sessionProjectsDir(config, "claude-work", "/fallback", HOME)).toBe(join(CLAUDE_WORK, "projects"));
    expect(sessionProjectsDir(config, "claude-personal", "/fallback", HOME)).toBe(join(HOME, ".claude", "projects"));
    expect(sessionProjectsDir(oneScope(), "claude", "/fallback", HOME)).toBe("/fallback");
    expect(sessionProjectsDir(config, null, "/fallback", HOME)).toBe("/fallback");
  });
});

describe("the folder guard", () => {
  const PATHS: ToolkitPaths = {
    home: HOME,
    flowrynBacklog: join(HOME, "flowryn", "data", "backlog.md"),
    flowrynTodos: join(HOME, "flowryn", "data", "todos.md"),
    flowrynDb: join(HOME, "flowryn", "state", "flowryn.db"),
    scopeDenied: [join(WORK, "api"), join(HOME, "flowryn", "data", "backlog.md")],
  };
  const leaderCall = (toolName: string, toolInput: Record<string, unknown>, role: "leader" | "worker" = "leader") =>
    toolkitVerdict({ harness: "claude", role, toolName, toolInput, cwd: CODE }, PATHS)?.rule ?? null;

  test("a leader's read, search or shell use of another scope's folder is refused", () => {
    expect(leaderCall("Read", { file_path: join(WORK, "api", "README.md") })).toBe("scope-paths");
    expect(leaderCall("Grep", { pattern: "x", path: join(WORK, "api") })).toBe("scope-paths");
    expect(leaderCall("Bash", { command: `cat ${join(WORK, "api", "README.md")}` })).toBe("scope-paths");
    expect(leaderCall("Bash", { command: `git -C ${join(WORK, "api")} log` })).toBe("scope-paths");
    expect(leaderCall("Bash", { command: `cd ${join(WORK, "api")} && ls` })).toBe("scope-paths");
    expect(leaderCall("Bash", { command: `wc -l < ${join(HOME, "flowryn", "data", "backlog.md")}` })).toBe("scope-paths");
    expect(toolkitVerdict({ harness: "claude", role: "leader", toolName: "Bash", toolInput: { command: "tasks-axi list" }, cwd: join(HOME, "flowryn", "data") }, PATHS)?.rule).toBe("scope-paths");
  });

  test("a search with no path, a recursive search above another scope's folder, and words after a cd are refused", () => {
    const at = (cwd: string, toolName: string, toolInput: Record<string, unknown>) => toolkitVerdict({ harness: "claude", role: "leader", toolName, toolInput, cwd }, PATHS)?.rule ?? null;
    const data = join(HOME, "flowryn", "data");
    // Grep, Glob and LS with no path work on the cwd; Grep and Glob search under it.
    expect(at(WORK, "Grep", { pattern: "billing" })).toBe("scope-paths");
    expect(at(root, "Grep", { pattern: "billing" })).toBe("scope-paths");
    expect(at(root, "Glob", { pattern: "**/*.ts" })).toBe("scope-paths");
    expect(at(CODE, "Glob", { pattern: `${WORK}/**/*.ts` })).toBe("scope-paths");
    expect(at(CODE, "Glob", { path: join(CODE, "site"), pattern: `${WORK}/**/*.ts` })).toBe("scope-paths");
    expect(at(CODE, "Glob", { pattern: "../work/**" })).toBe("scope-paths");
    expect(at(CODE, "Glob", { path: join(CODE, "site"), pattern: "../../work/api/*.md" })).toBe("scope-paths");
    expect(at(CODE, "Glob", { path: join(CODE, "site"), pattern: "src/**/*.ts" })).toBeNull();
    expect(at(join(CODE, "site"), "Glob", { pattern: "{../../work,src}/**/*.ts" })).toBe("scope-paths");
    expect(at(CODE, "Glob", { path: join(CODE, "site"), pattern: `{${WORK},src}/**` })).toBe("scope-paths");
    expect(at(CODE, "Glob", { path: join(CODE, "site"), pattern: "{src,test}/**/*.ts" })).toBeNull();
    // A shell wildcard word reaches what it would expand to.
    expect(at(CODE, "Bash", { command: `cat ${root}/*/api/README.md` })).toBe("scope-paths");
    expect(at(join(CODE, "site"), "Bash", { command: "cat ../../*/api/README.md" })).toBe("scope-paths");
    expect(at(join(CODE, "site"), "Bash", { command: "cat ../../{work,code}/x" })).toBe("scope-paths");
    expect(at(root, "Bash", { command: "cat *" })).toBe("scope-paths");
    expect(at(CODE, "Bash", { command: `cd \${DIR:-$(cat ${join(HOME, "flowryn", "data", "backlog.md")})}` })).toBe("scope-paths");
    expect(at(join(CODE, "site"), "Bash", { command: "cat src/*.ts" })).toBeNull();
    // Quoted text is never expanded, so it reads nothing.
    for (const command of ['flowryn todo add "Should we ship?"', "jq '.items[]' code/x.json", "awk '{print $1}' code/f", "echo '{a,b}'", 'cat "${HOME}/notes.md"', "rg 'foo.*bar' code/", "cat \\*", "make test; echo $?", "echo $*", "echo ${arr[@]}", "echo ${x:-*}", "echo $#"]) {
      expect(at(root, "Bash", { command })).toBeNull();
    }
    expect(at(root, "Bash", { command: "cat ../../*/api/README.md" })).toBe("scope-paths");
    expect(at(root, "Bash", { command: "cat {work,code}/x" })).toBe("scope-paths");
    expect(at(root, "Bash", { command: "cat *" })).toBe("scope-paths");
    expect(at(root, "Bash", { command: "cat ${HOME}*" })).toBe("scope-paths");
    expect(at(join(WORK, "api"), "LS", {})).toBe("scope-paths");
    expect(at(root, "LS", {})).toBeNull();
    expect(at(root, "Grep", { pattern: "x", path: CODE })).toBeNull();
    expect(at(CODE, "Grep", { pattern: "billing" })).toBeNull();
    // A recursive shell search whose root holds a denied folder.
    for (const command of ["rg billing", "grep -r billing .", "grep -rn billing", "find .", "ls -R", "tree", `rg billing ${root}`, "fd x ../"]) {
      expect(at(root, "Bash", { command })).toBe("scope-paths");
    }
    expect(at(CODE, "Bash", { command: "rg billing" })).toBeNull();
    expect(at(root, "Bash", { command: "rg billing ./code" })).toBeNull();
    expect(at(root, "Bash", { command: "ls" })).toBeNull();
    expect(at(root, "Bash", { command: "grep billing notes.txt" })).toBeNull();
    // A search's pattern is not a path; its files, -f files and recursive roots still are.
    const notes = join(HOME, "notes", "proving-ground.md");
    const denied = join(WORK, "api", "README.md");
    for (const command of [
      `grep -nE '^#|task 12|^12[.)]|\\b12\\b' "${notes}"`,
      `grep -ie 'a/b' -e x "${notes}"`,
      `grep --regexp=x "${notes}"`,
      `rg -n 'foo|bar' "${notes}"`,
      `grep -- -x "${notes}"`,
      `egrep 'a|b' "${notes}"`,
      `grep --line-number --extended-regexp '^#|task 12' "${notes}"`,
      `grep --color 'a/b' "${notes}"`,
      `rg --hidden --no-heading 'a|b' "${notes}"`,
    ]) {
      expect(at(join(WORK, "api"), "Bash", { command })).toBeNull();
    }
    // A flag's value is not the pattern: the pattern after it is still skipped.
    expect(at(root, "Bash", { command: `grep -A 3 --max-count=2 work/api "${notes}"` })).toBeNull();
    for (const command of [
      `grep foo ${denied}`,
      `grep -e x -- ${denied}`,
      `grep -f ${denied} x`,
      `grep --file=${denied} x`,
      `grep -rf ${denied} x`,
      `grep --exclude-from ${denied} x ${notes}`,
      `rg --ignore-file ${denied} x`,
      `grep --color secret ${denied}`,
      `grep --colour secret ${denied}`,
      `grep --group-separator secret ${denied}`,
      `grep --context secret ${denied}`,
      `grep --include-from ${denied} x .`,
      `grep -p secret ${denied}`,
      `rg -p secret ${denied}`,
      `ag secret ${denied}`,
    ]) {
      expect(at(CODE, "Bash", { command })).toBe("scope-paths");
    }
    // A wildcard is expanded by the shell, and a recursive search with only a pattern reads its cwd.
    expect(at(join(WORK, "api"), "Bash", { command: "grep x *" })).toBe("scope-paths");
    expect(at(join(WORK, "api"), "Bash", { command: "rg 'a/b'" })).toBe("scope-paths");
    // Words after a cd are read from where it went; a bare name is a path too.
    expect(at(CODE, "Bash", { command: `cd ${data} && cat backlog.md` })).toBe("scope-paths");
    expect(at(CODE, "Bash", { command: `cd ${root} && cat work/api/README.md` })).toBe("scope-paths");
    expect(at(CODE, "Bash", { command: `cd ${root}; rg billing` })).toBe("scope-paths");
    expect(at(data, "Bash", { command: "cat backlog.md" })).toBe("scope-paths");
    expect(at(CODE, "Bash", { command: "cat backlog.md" })).toBeNull();
    expect(at(data, "Bash", { command: `cd ${CODE} && cat backlog.md` })).toBeNull();
  });

  describe("a refused search names the folders it may search instead", () => {
    // Not real-pathed: on macOS the temp folder is reached through a link (/var -> /private/var), so a
    // link's real path differs from the denied list's spelling and must still be caught.
    const base = mkdtempSync(join(tmpdir(), "fl-scope-hint-"));
    afterAll(() => rmSync(base, { recursive: true, force: true }));
    const fl = join(base, "flowryn");
    const offsec = join(fl, "data", "offsec-x");
    for (const dir of [join(fl, "leader"), offsec, join(fl, "data", "public"), join(fl, "state")]) mkdirSync(dir, { recursive: true });
    for (const file of [join(fl, "config.toml"), join(fl, ".hidden"), join(fl, "state", "flowryn.db")]) writeFileSync(file, "");
    symlinkSync(offsec, join(fl, "link"));
    symlinkSync(join(fl, "data"), join(fl, "up"));
    symlinkSync(base, join(fl, "parent"));
    const HINTED: ToolkitPaths = { ...PATHS, scopeDenied: [offsec, join(fl, "state", "flowryn.db")], folderReader };
    const reason = (toolName: string, toolInput: Record<string, unknown>, paths = HINTED, cwd = CODE) => {
      const verdict = toolkitVerdict({ harness: "claude", role: "leader", toolName, toolInput, cwd }, paths);
      expect(verdict?.rule).toBe("scope-paths");
      return verdict!.reason;
    };
    const DENIED_NAMES = ["data", "state", "link", "up", "parent", "offsec-x", "flowryn.db"];

    const listedIn = (text: string) => text.split("instead: ")[1]!.replace(/\.$/, "").split(", ");

    test("a search from a folder holding a denied path lists its other entries, hidden ones too, and never a denied one", () => {
      for (const text of [
        reason("Bash", { command: `fd -H x ${fl}` }),
        reason("Grep", { pattern: "x", path: fl }),
        reason("Glob", { pattern: "**/*.md", path: fl }),
      ]) {
        const listed = listedIn(text);
        expect(listed).toEqual([".hidden", "config.toml", "leader"].map((name) => join(fl, name)));
        for (const name of DENIED_NAMES) expect(listed).not.toContain(join(fl, name));
      }
      expect(reason("Bash", { command: `fd x ${join(fl, "data")}` })).toContain(`instead: ${join(fl, "data", "public")}.`);
    });

    test("from the searched folder itself the entries are spelled ./name, and each passes the rule as written", () => {
      for (const text of [reason("Bash", { command: "rg foo ." }, HINTED, fl), reason("Bash", { command: "cat *" }, HINTED, fl)]) {
        expect(listedIn(text)).toEqual(["./.hidden", "./config.toml", "./leader"]);
      }
      expect(reason("Bash", { command: "rg foo leader" }, HINTED, fl)).toContain("instead: ./.hidden");
      for (const entry of ["./.hidden", "./config.toml", "./leader"]) {
        expect(toolkitVerdict({ harness: "claude", role: "leader", toolName: "Bash", toolInput: { command: `rg foo ${entry}` }, cwd: fl }, HINTED)).toBeNull();
      }
      for (const entry of listedIn(reason("Bash", { command: `rg foo ${fl}` }))) {
        expect(toolkitVerdict({ harness: "claude", role: "leader", toolName: "Bash", toolInput: { command: `rg foo ${entry}` }, cwd: CODE }, HINTED)).toBeNull();
      }
    });

    test("a denied path itself, an unreadable folder or one with nothing safe keeps the plain refusal", () => {
      expect(reason("Bash", { command: `fd x ${offsec}` })).not.toContain("instead");
      expect(reason("Read", { file_path: join(fl, "state", "flowryn.db") })).not.toContain("instead");
      expect(reason("Bash", { command: `fd x ${join(fl, "state")}` })).not.toContain("instead");
      const unreadable = { ...folderReader, names: () => null };
      const throwing = { ...folderReader, names: (): string[] => { throw new Error("EACCES"); } };
      for (const reader of [unreadable, throwing, undefined]) expect(reason("Bash", { command: `fd x ${fl}` }, { ...HINTED, folderReader: reader })).not.toContain("instead");
    });

    test("more than eight safe entries: eight names, then how many more", () => {
      const many = join(base, "many");
      mkdirSync(join(many, "denied"), { recursive: true });
      for (let i = 0; i < 10; i++) writeFileSync(join(many, `f${i}`), "");
      expect(reason("Bash", { command: `rg x ${many}` }, { ...HINTED, scopeDenied: [join(many, "denied")] })).toContain(`instead: ${[0, 1, 2, 3, 4, 5, 6, 7].map((i) => join(many, `f${i}`)).join(", ")}, …and 2 more.`);
    });
  });

  test("its own folders, a worker, and a leader with no list are untouched", () => {
    expect(leaderCall("Read", { file_path: join(CODE, "site", "README.md") })).toBeNull();
    expect(leaderCall("Bash", { command: "flowryn fleet" })).toBeNull();
    expect(leaderCall("Read", { file_path: join(WORK, "api", "README.md") }, "worker")).toBeNull();
    expect(toolkitVerdict({ harness: "claude", role: "leader", toolName: "Read", toolInput: { file_path: join(WORK, "api", "x") }, cwd: CODE }, { ...PATHS, scopeDenied: [] })).toBeNull();
  });

  test("each scope's list names the other scopes' checkouts, worktrees, task folders and run state; the hook reads its own", () => {
    seedBoth();
    const config = twoScopes();
    const lists = Object.fromEntries(scopeDenyLists(db, config).map((l) => [l.scope, l.paths]));
    expect(lists.personal).toContain(join(WORK, "api"));
    expect(lists.personal).toContain(join(config.data_dir, "worktrees", "api"));
    expect(lists.personal).toContain(join(config.data_dir, "api-w1"));
    expect(lists.personal).toContain(join(config.state_dir, "runs", "r01WORK"));
    expect(lists.personal).not.toContain(join(CODE, "site"));
    expect(lists.work).toContain(join(CODE, "site"));
    expect(writeScopeDenyLists(db, config).toSorted()).toEqual([scopeDenyFile(config.state_dir, "personal"), scopeDenyFile(config.state_dir, "work")]);
    expect(writeScopeDenyLists(db, config)).toEqual([]);
    expect(readScopeDeny(config.state_dir, "personal")).toEqual({ paths: lists.personal!, readable: [] });
    // A home without `reads` writes no `readable` field: its files stay as they were.
    expect(readFileSync(scopeDenyFile(config.state_dir, "personal"), "utf8")).not.toContain("readable");
    expect(scopeDenyLists(db, oneScope())).toEqual([]);
    expect(sharedStores(config)).toContain(config.tasks.backlog);
  });

  test("a project's pool under a custom worktree root is denied to the other scopes; a cleaned-up run's worktree path no longer is", () => {
    seedBoth();
    const customRoot = join(HOME, "elsewhere-wt");
    const config = parseConfig(SCOPES.replace("[scopes]", `[workers]\nworktree_root = ${JSON.stringify(customRoot)}\n\n[scopes]`), HOME);
    // The work run's worktree is a pool slot (docs/notes/2026-11-04-use-treehouse-for-2b.md); once it is cleaned up the slot is back in the pool.
    const slot = join(customRoot, "api", ".pool", ".treehouse", "api-1", "1", "api-1");
    db.query("UPDATE runs SET worktree_path = ?2, worktree_lease = 'lease1' WHERE id = ?1").run("r01WORK", slot);
    let lists = Object.fromEntries(scopeDenyLists(db, config).map((l) => [l.scope, l.paths]));
    expect(lists.personal).toContain(join(customRoot, "api"));
    expect(lists.personal).toContain(slot);
    db.query("UPDATE runs SET cleanup = 'done', worktree_lease = NULL WHERE id = ?1").run("r01WORK");
    lists = Object.fromEntries(scopeDenyLists(db, config).map((l) => [l.scope, l.paths]));
    expect(lists.personal).not.toContain(slot);
    expect(lists.personal).toContain(join(customRoot, "api"));
    expect(lists.work).toContain(join(customRoot, "site"));
  });

  test("the leader settings deny reading Flowryn's shared stores only with more than one scope, and writing every Claude account's transcripts", () => {
    const multi = leaderToolkit(twoScopes(), { HOME });
    expect(multi.permissionsDeny).toContain(`Read(/${twoScopes().tasks.backlog})`);
    expect(multi.permissionsDeny).toContain(`Edit(/${join(CLAUDE_WORK, "projects")}/**/*.jsonl)`);
    expect(multi.permissionsDeny).toContain(`Edit(/${join(HOME, ".claude", "projects")}/**/*.jsonl)`);
    const single = leaderStaticLayers(oneScope(), "/u/.claude/projects");
    // One scope: only the daemon's secrets folder is unreadable (the signal-key rule), never the shared stores.
    expect(single.permissionsDeny.filter((rule) => rule.startsWith("Read("))).toEqual([`Read(/${join(oneScope().state_dir, "secrets")}/**)`]);
  });
});

describe("a scope that reads another's code (`[scopes.<id>] reads`)", () => {
  const READS = SCOPES.replace(`[scopes.work]\npaths = [${JSON.stringify(WORK)}]`, `[scopes.work]\npaths = [${JSON.stringify(WORK)}]\nreads = ["personal"]`);
  const readsConfig = (): FlowrynConfig => parseConfig(READS, HOME);

  test("reads parses, defaults to none, and must name another scope that exists", () => {
    expect(READS).toContain('reads = ["personal"]');
    expect(accountsConfig(readsConfig()).scopes.work!.reads).toEqual(["personal"]);
    expect(accountsConfig(twoScopes()).scopes.work!.reads).toEqual([]);
    for (const bad of ['reads = ["offsec"]', 'reads = ["work"]', "reads = [1]"]) {
      expect([bad, refusal(() => accountsConfig(parseConfig(READS.replace('reads = ["personal"]', bad), HOME)))]).toEqual([bad, "config_invalid"]);
    }
  });

  test("the reading scope's list moves the read scope's code to readable and keeps its task, run and spool folders denied", () => {
    seedBoth();
    const config = readsConfig();
    const lists = Object.fromEntries(scopeDenyLists(db, config).map((l) => [l.scope, l]));
    const code = [join(CODE, "site"), join(config.data_dir, "worktrees", "site"), join(workersConfig(config).worktree_root, "site"), join(config.data_dir, "worktrees", "site", "site-p1")];
    for (const path of code) {
      expect(lists.work!.readable).toContain(path);
      expect(lists.work!.paths).not.toContain(path);
    }
    for (const path of [join(config.data_dir, "site-p1"), join(config.state_dir, "runs", "r01HOME"), join(spoolDir(config.data_dir), "r01HOME")]) {
      expect(lists.work!.paths).toContain(path);
      expect(lists.work!.readable).not.toContain(path);
    }
    // One direction: the read scope's own list is what it was without `reads`.
    const before = Object.fromEntries(scopeDenyLists(db, twoScopes()).map((l) => [l.scope, l]));
    expect(lists.personal).toEqual(before.personal!);
    expect(lists.personal!.paths).toContain(join(WORK, "api"));
    expect(lists.personal!.readable).toEqual([]);
    writeScopeDenyLists(db, config);
    expect(readScopeDeny(config.state_dir, "work")).toEqual({ paths: lists.work!.paths, readable: lists.work!.readable });
  });

  test("a project of no known scope stays denied to every scope, the reading one too", () => {
    seedBoth();
    seedProject("stray", join(root, "stray"));
    const config = parseConfig(`${READS}\n[projects.stray]\nscope = "nowhere"\n`, HOME);
    const lists = Object.fromEntries(scopeDenyLists(db, config).map((l) => [l.scope, l]));
    expect(lists.work!.paths).toContain(join(root, "stray"));
    expect(lists.work!.readable).not.toContain(join(root, "stray"));
    expect(lists.work!.readable).toContain(join(CODE, "site"));
  });

  describe("the rule", () => {
    const shared = join(root, "shared");
    const CLOUD = join(shared, "cloud");
    const DATA = join(HOME, "flowryn", "data");
    const TASK = join(DATA, "cloud-t1");
    const OWN = join(CODE, "site");
    mkdirSync(join(CLOUD, "src"), { recursive: true });
    mkdirSync(join(TASK, "sub"), { recursive: true });
    writeFileSync(join(CLOUD, "README.md"), "code\n");
    writeFileSync(join(TASK, "report.md"), "task\n");
    writeFileSync(join(TASK, "x"), "task\n");
    symlinkSync(TASK, join(CLOUD, "notes"));
    symlinkSync(join(TASK, "sub"), join(CLOUD, "deep"));
    symlinkSync(CLOUD, join(OWN, "cloud-link"));
    const PATHS: ToolkitPaths = {
      home: HOME,
      flowrynBacklog: join(DATA, "backlog.md"),
      flowrynTodos: join(DATA, "todos.md"),
      flowrynDb: join(HOME, "flowryn", "state", "flowryn.db"),
      scopeDenied: [TASK, join(DATA, "backlog.md"), join(HOME, "flowryn", "state", "flowryn.db"), join(HOME, "flowryn", "state", "runs", "r1")],
      scopeReadOnly: [CLOUD],
      folderReader,
    };
    const verdict = (toolName: string, toolInput: Record<string, unknown>, cwd = OWN, paths = PATHS) =>
      toolkitVerdict({ harness: "claude", role: "leader", toolName, toolInput, cwd }, paths)?.rule ?? null;
    const bash = (command: string, cwd = OWN) => verdict("Bash", { command }, cwd);

    test("reads, searches, listings and git history of the readable code pass", () => {
      expect(verdict("Read", { file_path: join(CLOUD, "README.md") })).toBeNull();
      expect(verdict("Grep", { pattern: "x", path: CLOUD })).toBeNull();
      expect(verdict("Glob", { pattern: "src/**/*.ts", path: CLOUD })).toBeNull();
      expect(verdict("Glob", { pattern: `${CLOUD}/src/**/*.ts` })).toBeNull();
      // cloud/notes links to a task folder, and a `**` read as `*` matches it.
      expect(verdict("Glob", { pattern: "**/*.ts", path: CLOUD })).toBe("scope-paths");
      expect(verdict("Glob", { pattern: `${CLOUD}/**/*.ts` })).toBe("scope-paths");
      expect(verdict("LS", { path: CLOUD })).toBeNull();
      expect(verdict("Grep", { pattern: "x" }, CLOUD)).toBeNull();
      for (const command of [
        `cat ${CLOUD}/README.md`,
        `head -n 5 ${CLOUD}/README.md`,
        `tail -n 5 ${CLOUD}/README.md`,
        `wc -l ${CLOUD}/README.md`,
        `rg -n billing ${CLOUD}`,
        `rg billing ${CLOUD} | head -20`,
        `rg billing ${CLOUD} 2>/dev/null`,
        `grep -rn billing ${CLOUD}`,
        `fd -e ts handler ${CLOUD}`,
        `find ${CLOUD} -name '*.ts' -type f`,
        `ls -la ${CLOUD}`,
        `git -C ${CLOUD} log --oneline -5`,
        `git -C ${CLOUD} show HEAD`,
        `git -C ${CLOUD} diff HEAD~1`,
        `git -C ${CLOUD} status`,
        `cd ${CLOUD} && rg billing`,
        `cd ${CLOUD} && git log -3 && ls src`,
        `file ${CLOUD}/README.md`,
        `ls ${CLOUD} && file ${CLOUD}`,
        `stat ${CLOUD}`,
        `stat -f '%z %Sm' ${CLOUD}/README.md`,
      ]) {
        expect([command, bash(command)]).toEqual([command, null]);
      }
      // The offsec leader's line of 2026-12-18, from the parent folder that holds the readable code.
      expect(bash("ls -la cloud cloud/src | head -60 && file cloud", shared)).toBeNull();
    });

    test("a plain read may name the readable code's files by a glob whose expansions cannot be flags", () => {
      // The offsec leader's lines of 2026-12-18, from the parent folder that holds the readable code.
      for (const command of [
        'rg -n "unchanged since the last send" cloud/src/*.go | rg -v _test | cut -c1-200',
        "cat cloud/src/*.go",
        "head -n 20 cloud/src/a*.go cloud/src/[ab].go",
        "find cloud/src/* -name '*.go'",
        "git -C cloud log --oneline -- src/*.go",
        "sed -n 1,20p cloud/src/*.go",
        "jq . cloud/src/*.json",
      ]) {
        expect([command, bash(command, shared)]).toEqual([command, null]);
      }
      expect(bash("cat src/*.go ./src/a*", CLOUD)).toBeNull();
    });

    test("a glob that could expand into a flag, or stands anywhere but a file read, is refused on the readable code", () => {
      for (const command of [
        // Its first character is a wildcard, a brace or `-`: a file named `--pre=x` would become rg's flag.
        "rg x *",
        "rg x -*",
        "rg x ?",
        "cat [a-z]*",
        "cat {a,b}*",
        // Its extra words would shift a later word's role: a file name as sed's or jq's script, git's subcommand, uniq's output.
        "sed s* README.md",
        "sed -l 1* README.md",
        "jq .* README.md",
        "git -C s* log",
        "uniq src/a*",
        "find . -newer R*",
        "tr a* b",
        "rg -g s* x README.md",
      ]) {
        expect([command, bash(command, CLOUD)]).toEqual([command, "scope-paths"]);
      }
      // cloud/notes links to a task folder: a glob whose matches could pass that link is refused.
      for (const command of ["cat cloud/*", "cat cloud/n*", "cat cloud/*/report.md", "cat cloud/d*/x", "cat cloud/{src,notes}", "rg x cloud/{src,notes}/*.md"]) {
        expect([command, bash(command, shared)]).toEqual([command, "scope-paths"]);
      }
      // A wildcard before a `/` is walked: one that matches no link passes.
      expect(bash("cat cloud/s*/x", shared)).toBeNull();
      expect(bash("cat n*", CLOUD)).toBe("scope-paths");
      expect(bash(`cat ${OWN}/cloud-link/*/report.md`)).toBe("scope-paths");
    });

    test("a refusal names the first part of the line that is not a plain read", () => {
      const reason = (command: string) => toolkitVerdict({ harness: "claude", role: "leader", toolName: "Bash", toolInput: { command }, cwd: OWN }, PATHS)?.reason ?? "";
      expect(reason(`ls ${CLOUD} && touch ${CLOUD}/x`)).toContain(`\`touch ${CLOUD}/x\` is not a plain read.`);
      expect(reason(`file -C x ${CLOUD}`)).toContain(`\`file -C x ${CLOUD}\` is not a plain read.`);
      expect(reason(`cat ${CLOUD}/README.md > ${OWN}/out`)).toContain(`\`cat ${CLOUD}/README.md > ${OWN}/out\` is not a plain read.`);
      expect(reason(`cat ${CLOUD}/README.md &`)).toContain("the `&` operator is not a plain read.");
      expect(reason(`cat $(echo ${CLOUD}/README.md)`)).toContain(`a substitution or subshell (\`echo ${CLOUD}/README.md\`) is not a plain read.`);
      expect(reason(`ls ${CLOUD} && touch ${CLOUD}/x`)).toContain("This leader may read that scope's code");
      // The refusal opens with the offender, never the plain read that first reached the code.
      expect(reason(`ls -la ${CLOUD} && file ${CLOUD} && touch ${CLOUD}/x`)).toStartWith(`Blocked by Flowryn's toolkit rule (scope-paths): \`touch ${CLOUD}/x\` is not a plain read`);
      expect(reason(`ls -la ${CLOUD} && touch ${CLOUD}/x`)).not.toContain("is not allowed");
    });

    test("edits, writes and any line that is not only plain reads are refused on the readable code", () => {
      for (const [toolName, input] of [
        ["Edit", { file_path: join(CLOUD, "README.md"), old_string: "a", new_string: "b" }],
        ["Write", { file_path: join(CLOUD, "new.ts"), content: "x" }],
        ["MultiEdit", { file_path: join(CLOUD, "README.md"), edits: [] }],
        ["NotebookEdit", { notebook_path: join(CLOUD, "n.ipynb") }],
      ] as const) {
        expect([toolName, verdict(toolName, input)]).toEqual([toolName, "scope-paths"]);
      }
      for (const command of [
        `cat ${OWN}/a > ${CLOUD}/x`,
        `echo x >> ${CLOUD}/README.md`,
        `rg x ${CLOUD}; rm -rf ${CLOUD}`,
        `rg -l x ${CLOUD} | xargs rm`,
        `rm ${CLOUD}/README.md`,
        `touch ${CLOUD}/x`,
        `cp ${OWN}/a ${CLOUD}/`,
        `mv ${CLOUD}/README.md /tmp/x`,
        `tee ${CLOUD}/x`,
        `sed -i '' s/a/b/ ${CLOUD}/README.md`,
        `sort -T ${CLOUD} ${OWN}/a`,
        `cd ${CLOUD} && make`,
        `cd ${CLOUD} && git commit -am x`,
        `cd ${CLOUD} && bun install`,
        `git -C ${CLOUD} fetch`,
        `git -C ${CLOUD} pull --ff-only`,
        `git -C ${CLOUD} checkout -b x`,
        `find ${CLOUD} -delete`,
        `find ${CLOUD} -name x -exec rm {} +`,
        `fd x ${CLOUD} -x rm`,
        `cat $(echo ${CLOUD}/README.md)`,
        `cat ${CLOUD}/README.md &`,
        `rg -L x ${CLOUD}`,
        `rg --follow x ${CLOUD}`,
        `grep -R x ${CLOUD}`,
        `find -L ${CLOUD} -name x`,
        `fd -L x ${CLOUD}`,
        `cat ${CLOUD}/*.md > ${OWN}/out`,
        `python3 ${CLOUD}/script.py`,
        `file -C x ${CLOUD}`,
        `file -C -m ${CLOUD}/magic`,
        `file --compi -m ${CLOUD}/magic`,
        `file -m ${OWN}/magic ${CLOUD}/README.md`,
        `ls ${CLOUD} && file -f ${OWN}/list`,
        `file -p ${CLOUD}/README.md`,
        `ls ${CLOUD} && touch ${CLOUD}/x`,
      ]) {
        expect([command, bash(command)]).toEqual([command, "scope-paths"]);
      }
      expect(bash("make", CLOUD)).toBe("scope-paths");
      expect(bash("rm README.md", CLOUD)).toBe("scope-paths");
    });

    test("task folders, run state and Flowryn's stores stay refused, by `..` or through a link inside the readable code", () => {
      expect(verdict("Read", { file_path: join(TASK, "report.md") })).toBe("scope-paths");
      expect(verdict("Read", { file_path: join(CLOUD, "..", "..", "home", "flowryn", "data", "cloud-t1", "report.md") })).toBe("scope-paths");
      expect(verdict("Read", { file_path: join(CLOUD, "notes", "report.md") })).toBe("scope-paths");
      expect(verdict("Grep", { pattern: "x", path: join(CLOUD, "notes") })).toBe("scope-paths");
      expect(verdict("LS", { path: join(CLOUD, "notes") })).toBe("scope-paths");
      expect(bash(`cat ${CLOUD}/notes/report.md`)).toBe("scope-paths");
      expect(bash(`cat ${CLOUD}/deep/../x`)).toBe("scope-paths");
      expect(bash(`cd ${CLOUD}/deep && cat ../x`)).toBe("scope-paths");
      expect(bash(`cat ${DATA}/backlog.md`)).toBe("scope-paths");
      expect(bash(`ls ${HOME}/flowryn/state/runs/r1`)).toBe("scope-paths");
      expect(bash(`rg x ${DATA}`)).toBe("scope-paths");
    });

    describe("a glob in the leader's own tree is walked for a link into a denied folder", () => {
      const MINE = join(CODE, "mine");
      for (const dir of ["src/a", "src/b", "docs/x", "proj", "two/real"]) mkdirSync(join(MINE, dir), { recursive: true });
      for (const file of ["src/a/index.ts", "src/b/index.ts", "docs/x/y.md"]) writeFileSync(join(MINE, file), "x\n");
      symlinkSync(TASK, join(MINE, "proj", "x"));
      symlinkSync(TASK, join(MINE, "two", "real", "y"));
      mkdirSync(join(MINE, "proj2"), { recursive: true });
      symlinkSync(TASK, join(MINE, "proj2", "node_modules"));
      const ENDLESS = join(MINE, "endless");
      const reasonAt = (toolName: string, toolInput: Record<string, unknown>, paths = PATHS) =>
        toolkitVerdict({ harness: "claude", role: "leader", toolName, toolInput, cwd: MINE }, paths)?.reason ?? null;

      test("a glob whose match passes a link into another scope's task folder is refused, in the shell and by Glob", () => {
        for (const command of ["cat proj/*/report.md", `cat ${MINE}/proj/*/report.md`, "cat two/*/*/report.md", "cat two/r*/y/report.md", "cat two/**/y/report.md", "cat {src,two/*}/*/report.md", "ls proj/*"]) {
          expect([command, bash(command, MINE)]).toEqual([command, "scope-paths"]);
        }
        expect(verdict("Glob", { pattern: "*/report.md", path: join(MINE, "proj") }, MINE)).toBe("scope-paths");
        expect(verdict("Glob", { pattern: "two/*/*/report.md" }, MINE)).toBe("scope-paths");
        // zsh reads a `**` not followed by `/` as `*`, bash without globstar every `**`: both match proj/x.
        for (const command of ["rg x proj/**", "cat proj/**/report.md", "cat proj2/*/report.md", "cat proj2/node_*/report.md", "rg x proj2/*", "rg x proj2/**"]) {
          expect([command, bash(command, MINE)]).toEqual([command, "scope-paths"]);
        }
        expect(verdict("Glob", { pattern: "**/*.md", path: MINE }, MINE)).toBe("scope-paths");
        expect(reasonAt("Bash", { command: "cat proj/*/report.md" })).toContain("is not allowed");
      });

      test("multi-level globs with no such link pass", () => {
        for (const command of ["cat src/*/index.ts", "cat docs/*/*.md", `cat ${MINE}/src/*/index.ts`, "ls src/**/index.ts", "cat {src,docs}/*/*", "cat two/*/x/report.md"]) {
          expect([command, bash(command, MINE)]).toEqual([command, null]);
        }
        expect(verdict("Glob", { pattern: "src/*/index.ts" }, MINE)).toBeNull();
        expect(verdict("Glob", { pattern: "src/**/*.ts", path: MINE }, MINE)).toBeNull();
      });

      test("a `**` skips node_modules, so its size does not refuse a root-wide glob", () => {
        const many = Array.from({ length: 5000 }, (_, i) => `f${i}`);
        const modules = join(MINE, "src", "node_modules");
        const withModules = {
          names: (dir: string) => {
            const at = dir.replace(/\/$/, "");
            if (at === modules) return many;
            const names = folderReader.names(dir);
            return at === join(MINE, "src") && names ? [...names, "node_modules"] : names;
          },
          realPath: (path: string) => (path.startsWith(modules) ? path : folderReader.realPath(path)),
        };
        expect(verdict("Glob", { pattern: "**/*.ts", path: join(MINE, "src") }, MINE, { ...PATHS, folderReader: withModules })).toBeNull();
        expect(verdict("Glob", { pattern: "**/*.ts", path: join(MINE, "src") }, MINE, { ...PATHS, folderReader: { ...withModules, names: (dir: string) => (dir.replace(/\/$/, "") === join(MINE, "src") ? [...(folderReader.names(dir) ?? []), ...many] : withModules.names(dir)) } })).toBe("scope-paths");
      });

      test("a glob too big to walk is refused with the advice to name its folder", () => {
        const many = Array.from({ length: 5000 }, (_, i) => `f${i}`);
        const huge = { ...folderReader, names: (dir: string) => (dir.replace(/\/$/, "") === join(MINE, "src") ? many : folderReader.names(dir)) };
        const endless = {
          names: (dir: string) => (dir.startsWith(ENDLESS) ? ["d"] : folderReader.names(dir)),
          realPath: (path: string) => (path.startsWith(ENDLESS) ? path : folderReader.realPath(path)),
        };
        for (const [what, input, paths] of [
          ["too many entries", { command: "cat src/*/index.ts" }, { ...PATHS, folderReader: huge }],
          ["too many parts", { command: `cat ${"*/".repeat(17)}x` }, PATHS],
          ["too deep a **", { command: "cat endless/**/x" }, { ...PATHS, folderReader: endless }],
        ] as const) {
          expect([what, reasonAt("Bash", input, paths)]).toEqual([what, expect.stringContaining("name the folder it should search")]);
        }
        expect(reasonAt("Glob", { pattern: "src/*/index.ts" }, { ...PATHS, folderReader: huge })).toContain("name the folder it should search");
      });
    });

    test("a write through a link from the leader's own folder into the readable code is refused", () => {
      expect(verdict("Write", { file_path: join(OWN, "cloud-link", "new.ts"), content: "x" })).toBe("scope-paths");
      expect(verdict("Edit", { file_path: join(OWN, "cloud-link", "README.md"), old_string: "a", new_string: "b" })).toBe("scope-paths");
      expect(verdict("Read", { file_path: join(OWN, "cloud-link", "README.md") })).toBeNull();
      expect(verdict("Write", { file_path: join(OWN, "new.ts"), content: "x" })).toBeNull();
    });

    test("without a read-only list (the read scope's own leader) nothing changes", () => {
      const noReads = { ...PATHS, scopeReadOnly: undefined, scopeDenied: [...PATHS.scopeDenied!, CLOUD] };
      expect(verdict("Read", { file_path: join(CLOUD, "README.md") }, OWN, noReads)).toBe("scope-paths");
      expect(verdict("Bash", { command: `cat ${CLOUD}/README.md` }, OWN, noReads)).toBe("scope-paths");
      expect(verdict("Write", { file_path: join(CLOUD, "x"), content: "x" }, OWN, { ...PATHS, scopeReadOnly: [] })).toBeNull();
    });
  });
});
