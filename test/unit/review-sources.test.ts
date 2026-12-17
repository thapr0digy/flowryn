import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrate, openDb } from "../../src/db/db.ts";
import { ownersOf, parseCodeowners, ruleFor } from "../../src/forge/codeowners.ts";
import { moduleRepo, pinnedShas } from "../../src/forge/gomod.ts";
import { jiraAxiPriorities, parsePriorities, PRIORITY_FRESH_MS, PRIORITY_RETRY_MS, refreshPriorities, type PriorityAnswer } from "../../src/watch/ticket-priority.ts";

/** What review posts read: CODEOWNERS and go.mod from a repository, priorities from Jira (docs/notes/2026-12-16-flowryn-groups-ready-54.md). */

const owners = (text: string, path: string) => ruleFor(parseCodeowners(text), path)?.owners ?? null;

describe("CODEOWNERS", () => {
  const FILE = [
    "# default",
    "*            @acme/core",
    "*.go         @gopher   # Go files",
    "/build/      @builder",
    "docs/        @writer",
    "apps/web/**  @web",
    "/src/**/z.ts @zed",
    "config/*.yml @ops",
    "vendor/",
    "\\#odd       @hash",
  ].join("\n");

  test("the last matching rule wins, as GitHub decides", () => {
    expect(owners(FILE, "README.md")).toEqual(["acme/core"]);
    expect(owners(FILE, "cmd/main.go")).toEqual(["gopher"]);
    expect(owners(FILE, "apps/web/x/main.go")).toEqual(["web"]);
  });

  test("anchoring: a leading or middle slash anchors; a bare directory matches anywhere", () => {
    expect(owners(FILE, "build/out.txt")).toEqual(["builder"]);
    expect(owners(FILE, "sub/build/out.txt")).toEqual(["acme/core"]);
    expect(owners(FILE, "docs/a.md")).toEqual(["writer"]);
    expect(owners(FILE, "pkg/docs/a.md")).toEqual(["writer"]);
    expect(owners(FILE, "config/a.yml")).toEqual(["ops"]);
    expect(owners(FILE, "config/sub/a.yml")).toEqual(["acme/core"]);
    expect(owners(FILE, "x/config/a.yml")).toEqual(["acme/core"]);
  });

  test("** crosses directories; * does not", () => {
    expect(owners(FILE, "src/z.ts")).toEqual(["zed"]);
    expect(owners(FILE, "src/a/b/z.ts")).toEqual(["zed"]);
  });

  test("a rule with no owners leaves its paths unowned; an escaped # is a pattern", () => {
    expect(owners(FILE, "vendor/lib/a.go")).toEqual([]);
    expect(owners(FILE, "#odd")).toEqual(["hash"]);
  });

  test("a trailing /* owns the directory's own files, not its subdirectories (GitHub's docs/* example)", () => {
    const text = "* @acme/core\ndocs/* @writers";
    expect(owners(text, "docs/getting-started.md")).toEqual(["writers"]);
    expect(owners(text, "docs/build-app/troubleshooting.md")).toEqual(["acme/core"]);
  });

  test("a directory-only pattern does not match a file of that name", () => {
    expect(owners("docs/ @writer", "docs")).toBeNull();
  });

  test("only login and org/team tokens are kept: emails and markup are dropped", () => {
    expect(owners("* @good me@example.com @bad<script> @-dash @acme/team.x <!here>", "a")).toEqual(["good", "acme/team.x"]);
  });

  test("ownersOf ranks by files owned and leaves the author out", () => {
    const rules = parseCodeowners("* @alice\n*.go @bob\n*.md @carol @alice");
    expect(ownersOf(rules, ["a.go", "b.go", "c.md", "d.txt"], "Carol")).toEqual([
      { login: "bob", files: 2 },
      { login: "alice", files: 2 },
    ]);
  });
});

describe("go.mod pins", () => {
  const GOMOD = [
    "module github.com/acme/gateway",
    "",
    "go 1.23",
    "",
    "require github.com/acme/common v0.0.0-20261215103000-abcdef123456",
    "require (",
    "\tgithub.com/acme/box v1.4.1-0.20261214090000-0123456789ab // indirect",
    "\tgithub.com/acme/tagged v1.2.3",
    "\tgithub.com/acme/pre v2.0.0-rc.1.0.20261213080000-fedcba987654+incompatible",
    ")",
    "replace github.com/acme/old => github.com/acme/fork v0.0.0-20261212070000-aaaaaaaaaaaa",
    "replace (",
    "\tgithub.com/acme/x v1.0.0 => ../x",
    ")",
    "// require github.com/acme/commented v0.0.0-20261211060000-bbbbbbbbbbbb",
  ].join("\n");

  test("pseudo-versions in require and replace, lines and blocks; tags, local paths and comments are not pins", () => {
    expect(pinnedShas(GOMOD)).toEqual([
      { module: "github.com/acme/common", sha: "abcdef123456" },
      { module: "github.com/acme/box", sha: "0123456789ab" },
      { module: "github.com/acme/pre", sha: "fedcba987654" },
      { module: "github.com/acme/fork", sha: "aaaaaaaaaaaa" },
    ]);
  });

  test("a module names a repository only on the forge's own host", () => {
    expect(moduleRepo("github.com/acme/common/v2", "https://github.com")).toEqual({ owner: "acme", repo: "common" });
    expect(moduleRepo("gitlab.com/acme/common", "https://github.com")).toBeNull();
    expect(moduleRepo("github.com/acme", "https://github.com")).toBeNull();
    expect(moduleRepo("ghe.acme.io/team/svc", "https://ghe.acme.io")).toEqual({ owner: "team", repo: "svc" });
  });
});

describe("Jira priorities", () => {
  const SEARCH = ["count: 3", "workitems[3]{key,priority}:", "  SEC-343,Medium", "  SEC-224,Highest", '  SEC-9,"Low, eventually"', "help[1]:", "  Run `jira-axi workitem view <KEY>`"].join("\n");

  test("jira-axi's search table: one priority a key; nothing outside the table", () => {
    expect(parsePriorities(SEARCH)).toEqual(
      new Map([
        ["SEC-343", "Medium"],
        ["SEC-224", "Highest"],
        ["SEC-9", "Low, eventually"],
      ]),
    );
    expect(parsePriorities("count: 0\nworkitems[0]{key,priority}:\n")).toEqual(new Map());
  });

  test("reads only what is due; a failure keeps the priority read before and is tried again after ten minutes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fw-priorities-"));
    const db = openDb(join(dir, "flowryn.db"));
    migrate(db);
    try {
      let now = 1_000_000;
      const asked: string[][] = [];
      let answer: PriorityAnswer = { ok: true, priorities: new Map([["SEC-1", "High"]]) };
      const refresh = (keys: string[]) =>
        refreshPriorities({ db, keys, read: async (k) => (asked.push([...k]), answer), now: () => now, log: () => undefined });
      const row = (key: string) => db.query("SELECT priority, error FROM ticket_priority WHERE key = ?1").get(key);

      await refresh(["SEC-1", "SEC-2", "not-a-key"]);
      expect(asked).toEqual([["SEC-1", "SEC-2"]]);
      expect(row("SEC-1")).toEqual({ priority: "High", error: null });
      expect(row("SEC-2")).toEqual({ priority: null, error: "not found in Jira" });

      now += PRIORITY_RETRY_MS;
      await refresh(["SEC-1"]);
      expect(asked.length).toBe(1);

      now += PRIORITY_FRESH_MS;
      answer = { ok: false, error: "acli: not logged in" };
      await refresh(["SEC-1"]);
      expect(row("SEC-1")).toEqual({ priority: "High", error: "Jira not read: acli: not logged in" });
      expect(asked.length).toBe(2);
      now += PRIORITY_RETRY_MS - 1;
      await refresh(["SEC-1"]);
      expect(asked.length).toBe(2);
      now += 1;
      await refresh(["SEC-1"]);
      expect(asked.length).toBe(3);
      expect((db.query("SELECT COUNT(*) AS n FROM events WHERE kind = 'review.priorities_read'").get() as { n: number }).n).toBe(3);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a key Jira rejects fails only itself: the search is read again without it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fw-priorities-"));
    const db = openDb(join(dir, "flowryn.db"));
    migrate(db);
    try {
      const asked: string[][] = [];
      const known = new Map([["SEC-1", "Blocker"], ["SEC-2", "Medium"]]);
      const read = async (keys: readonly string[]): Promise<PriorityAnswer> => {
        asked.push([...keys]);
        const missing = keys.find((k) => !known.has(k));
        if (missing) return { ok: false, error: `An issue with key '${missing}' does not exist for field 'key'.` };
        return { ok: true, priorities: new Map(keys.map((k) => [k, known.get(k)!])) };
      };
      await refreshPriorities({ db, keys: ["SEC-1", "SHA-256", "SEC-2"], read, now: () => 1_000_000, log: () => undefined });
      expect(asked).toEqual([["SEC-1", "SEC-2", "SHA-256"], ["SEC-1", "SEC-2"]]);
      const row = (key: string) => db.query("SELECT priority, error FROM ticket_priority WHERE key = ?1").get(key);
      expect(row("SEC-1")).toEqual({ priority: "Blocker", error: null });
      expect(row("SEC-2")).toEqual({ priority: "Medium", error: null });
      expect(row("SHA-256")).toEqual({ priority: null, error: "Jira not read: An issue with key 'SHA-256' does not exist for field 'key'." });
      expect((db.query("SELECT COUNT(*) AS n FROM events WHERE kind = 'review.priorities_read'").get() as { n: number }).n).toBe(1);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Jira down costs one read, its error on every key", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fw-priorities-"));
    const db = openDb(join(dir, "flowryn.db"));
    migrate(db);
    try {
      const asked: string[][] = [];
      const read = async (keys: readonly string[]): Promise<PriorityAnswer> => (asked.push([...keys]), { ok: false, error: "command timed out after 30000 ms" });
      await refreshPriorities({ db, keys: ["SEC-1", "SEC-2", "SEC-3"], read, now: () => 1_000_000, log: () => undefined });
      expect(asked).toEqual([["SEC-1", "SEC-2", "SEC-3"]]);
      expect(db.query("SELECT key, error FROM ticket_priority ORDER BY key").all()).toEqual(
        ["SEC-1", "SEC-2", "SEC-3"].map((key) => ({ key, error: "Jira not read: command timed out after 30000 ms" })),
      );
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("with no jira-axi the read fails with why, and runs nothing", async () => {
    expect(await jiraAxiPriorities(null)(["SEC-1"])).toEqual({ ok: false, error: "jira-axi is not installed" });
  });
});
