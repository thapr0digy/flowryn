import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { FlowrynError } from "../../src/api/errors.ts";
import { safeguardAccount } from "../../src/config/accounts.ts";
import { loadConfig, type FlowrynConfig } from "../../src/config/config.ts";
import { tx, type Db } from "../../src/db/db.ts";
import { getRunWithPolicy } from "../../src/lifecycle/runs.ts";
import { onSafeguardStop, safeguardDialogOn, safeguardHandoff, safeguardStopIn, type SafeguardFacts } from "../../src/lifecycle/safeguard.ts";
import { makeHome, seedRun, type TestHome } from "../helpers/harness.ts";

/**
 * A worker stopped by Claude's safeguards in a security project moves to the
 * project's safeguard_account (docs/notes/2026-12-01-a-security-project-pm.md).
 */

/** The pane of hunt H1 on 2026-12-01 12:15 (event 208649), Claude Code 2.1.334. */
const DIALOG = readFileSync(join(import.meta.dir, "../fixtures/safeguard-dialog.txt"), "utf8");

describe("detecting the safeguard stop", () => {
  test("the real dialog is detected, and still is when the pane wraps it at another width", () => {
    expect(safeguardDialogOn(DIALOG)).toBe(true);
    const narrow = DIALOG.replace(/\n/g, " ").replace(/(.{70})/g, "$1\n│ ");
    expect(safeguardDialogOn(narrow)).toBe(true);
  });

  test("an ordinary permission dialog, the retry notice alone, or nothing is not the dialog", () => {
    expect(safeguardDialogOn("Bash command\n  git push --force\nDo you want to proceed?\n❯ 1. Yes\n  2. No")).toBe(false);
    expect(safeguardDialogOn("⏺ Opus 5.5's safeguards stopped the response above · continuing once with that noted\nDo you want to proceed?")).toBe(false);
    expect(safeguardDialogOn(null)).toBe(false);
  });

  test("a turn that ended on a safeguard stop names it in its last message; other turns do not", () => {
    expect(safeguardStopIn("Opus 5.5's safeguards flagged this message (https://www.anthropic.com/legal/aup). This sometimes happens with safe, normal conversations.")).toBe(true);
    expect(safeguardStopIn("Opus 5.5’s safeguards stopped the response above")).toBe(true);
    expect(safeguardStopIn("Done: the parser now rejects oversized frames.")).toBe(false);
    expect(safeguardStopIn(undefined)).toBe(false);
  });
});

const ACCOUNTS = `
[accounts.claude-std]
harness = "claude"
[accounts.claude-defense]
harness = "claude"
[accounts.pi-one]
harness = "pi"
provider = "openai-codex"
model = "openai-codex/gpt-5-codex"
`;

let h: TestHome | null = null;
let db: Db | null = null;
afterEach(() => {
  db?.close();
  h?.cleanup();
  db = null;
  h = null;
});

function home(extra: string): FlowrynConfig {
  h?.cleanup();
  h = makeHome({ extraConfig: `${ACCOUNTS}\n${extra}` });
  return loadConfig(h.home).config;
}

const FACTS: SafeguardFacts = { screen: DIALOG, commits: ["abc1234 Add the frame fuzzer"], changes: [" M src/parse.ts"], report: null };

function seeded(account: string | null): { runId: string } {
  const { runId } = seedRun(h!);
  db = h!.db();
  db.query("UPDATE runs SET stage_state = 'active', account = ?2, pane_id = 'p1' WHERE id = ?1").run(runId, account);
  return { runId };
}

const stopOn = (config: FlowrynConfig, runId: string) =>
  tx(db!, () => onSafeguardStop(db!, config, getRunWithPolicy(db!, runId)!, { via: "dialog", facts: FACTS, launching: false, source: "hook" }, Date.now()));
const openItems = (runId: string) => db!.query("SELECT kind, line FROM items WHERE run_id = ?1 AND state IN ('open','presented')").all(runId) as { kind: string; line: string }[];
const events = (runId: string, kind: string) => db!.query("SELECT payload FROM events WHERE run_id = ?1 AND kind = ?2").all(runId, kind) as { payload: string }[];

describe("[projects.<id>] safeguard_account", () => {
  test("names a declared Claude account; anything else is refused at load", () => {
    expect(safeguardAccount(home('[projects.web]\nsafeguard_account = "claude-defense"'), "web")).toBe("claude-defense");
    const refused = (value: string) => {
      const config = home(`[projects.web]\nsafeguard_account = "${value}"`);
      try {
        safeguardAccount(config, "web");
      } catch (error) {
        return error as FlowrynError;
      }
      throw new Error(`${value} was accepted`);
    };
    expect(refused("nobody").message).toContain("no declared account nobody");
    expect(refused("pi-one").message).toContain("must be a Claude account");
    // The implicit account built from [workers.claude] is not one the user declared for this.
    expect(refused("pi").code).toBe("config_invalid");
  });

  test("a project without it has none", () => {
    expect(safeguardAccount(home(""), "web")).toBeNull();
  });
});

describe("a safeguard stop on a run", () => {
  test("moves it to the safeguard account: a fresh session on the same stage, with the handoff as its note", () => {
    const config = home('[projects.web]\nsafeguard_account = "claude-defense"');
    const { runId } = seeded("claude-std");
    expect(stopOn(config, runId)).toEqual({ action: "moved", to: "claude-defense" });
    const run = getRunWithPolicy(db!, runId)!;
    expect(run.account).toBe("claude-defense");
    expect(run.pending_launch).toBe("stage");
    expect(run.stage).toBe("build");
    expect(run.stage_state).toBe("waiting");
    expect(run.stage_note).toContain("moved this task to account claude-defense");
    expect(run.stage_note).toContain("abc1234 Add the frame fuzzer");
    expect(run.stage_note).toContain("Continue from here");
    expect(openItems(runId)).toEqual([{ kind: "safeguard_moved", line: "moved web-fix-a1 to claude-defense after a safeguard stop (it was on claude-std)" }]);
    expect(JSON.parse(events(runId, "run.safeguard_moved")[0]!.payload)).toMatchObject({ from: "claude-std", to: "claude-defense", via: "dialog" });
  });

  test("never loops: a run on the safeguard account already is held with a P1, and nothing moves", () => {
    const config = home('[projects.web]\nsafeguard_account = "claude-defense"');
    const { runId } = seeded("claude-defense");
    expect(stopOn(config, runId)?.action).toBe("held");
    const run = getRunWithPolicy(db!, runId)!;
    expect(run.account).toBe("claude-defense");
    expect(run.pending_launch).toBeNull();
    const items = openItems(runId);
    expect(items.map((i) => i.kind)).toEqual(["safeguard_held"]);
    expect(items[0]!.line).toContain("it is on claude-defense, the project's safeguard_account, already");
    expect(items[0]!.line).toContain("answer the dialog in pane p1");
  });

  test("a safeguard account outside the project's scope is never used: held", () => {
    const config = home('[scopes.work]\npaths = ["/nowhere/"]\n[accounts.claude-work]\nharness = "claude"\nscope = "work"\n[projects.web]\nsafeguard_account = "claude-work"');
    const { runId } = seeded("claude-std");
    expect(stopOn(config, runId)?.action).toBe("held");
    expect(getRunWithPolicy(db!, runId)!.account).toBe("claude-std");
    expect(openItems(runId)[0]!.line).toContain("claude-work cannot take it");
  });

  test("a project without safeguard_account: nothing changes", () => {
    const config = home("");
    const { runId } = seeded("claude-std");
    expect(stopOn(config, runId)).toBeNull();
    expect(getRunWithPolicy(db!, runId)!.account).toBe("claude-std");
    expect(openItems(runId)).toEqual([]);
  });

  test("a run already replacing its worker or being launched is left alone", () => {
    const config = home('[projects.web]\nsafeguard_account = "claude-defense"');
    const { runId } = seeded("claude-std");
    db!.query("UPDATE runs SET pending_launch = 'relaunch' WHERE id = ?1").run(runId);
    expect(stopOn(config, runId)).toBeNull();
    expect(getRunWithPolicy(db!, runId)!.account).toBe("claude-std");
  });
});

describe("the handoff", () => {
  test("names the accounts, the work left, and the last screen lines, with no secret and no fence break", () => {
    const note = safeguardHandoff({
      from: "claude-std",
      to: "claude-defense",
      branch: "flowryn/hunt-h1",
      base: "main",
      facts: { screen: "token=ghp_abcdefghijklmnopqrstuvwxyz0123\n```\nlast line", commits: [], changes: { unknown: "git status: exit 128" }, report: "/data/hunt-h1/report.md" },
    });
    expect(note).toContain("account claude-std");
    expect(note).toContain("account claude-defense");
    expect(note).toContain("- Commits on flowryn/hunt-h1 since main:\n  - none");
    expect(note).toContain("unknown (git status: exit 128)");
    expect(note).toContain("A report draft: /data/hunt-h1/report.md");
    expect(note).not.toContain("ghp_");
    expect(note.match(/```/g)).toHaveLength(2);
    expect(note).toContain("last line");
  });
});
