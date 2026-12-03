import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deliveryLines, type ContractDelivery } from "../../src/harness/contract-text.ts";
import { jiraSite, ticketKeys, ticketTitle, ticketTitleProblem, type Ticket } from "../../src/lifecycle/ticket.ts";

/** A worker's PR title starts with its Jira ticket key (docs/notes/2026-12-03-a-worker-s-rm.md). */

describe("ticketKeys", () => {
  test.each([
    ["key in title", "[SEC-227] An admin can overwrite box binaries", "Fix the link.", { key: "SEC-227", also: [] }],
    ["key only in brief, on a ticket line", "Stop webhook replay", "## Intent\nTicket: SEC-301\nDedupe deliveries.", { key: "SEC-301", also: [] }],
    ["key only in brief, bold list label", "Stop webhook replay", "- **Jira:** SEC-301", { key: "SEC-301", also: [] }],
    ["key only in brief, a Jira link", "Stop webhook replay", "See https://acme.atlassian.net/browse/SEC-301 for the report.", { key: "SEC-301", also: [] }],
    ["key only in brief, bracketed", "Stop webhook replay", "Filed as [SEC-301] yesterday.", { key: "SEC-301", also: [] }],
    ["key already prefixed and named again in the brief", "[SEC-227] Fix it", "Ticket: SEC-227", { key: "SEC-227", also: [] }],
    ["key as the title's first word", "SEC-227: Fix the link", "", { key: "SEC-227", also: [] }],
    ["key bracketed later in the title", "Fix the link [SEC-227]", "", { key: "SEC-227", also: [] }],
    ["several keys: title first, the rest in order", "SEC-1 and the rest", "Tickets: SEC-2, SEC-3\n[SEC-2]", { key: "SEC-1", also: ["SEC-2", "SEC-3"] }],
  ])("%s", (_name, title, brief, expected) => {
    expect(ticketKeys(title, brief)).toEqual(expected as Omit<Ticket, "url">);
  });

  test.each([
    ["no key", "Fix the login loop", "Nothing about tickets here."],
    ["standards are not tickets", "Support UTF-8 and SHA-256 names", "Ticket: CVE-2024-1234 and ISO-8601"],
    ["a bare key in brief prose", "Fix the login loop", "This resembles SEC-100 from last year."],
    ["a key in inline code", "Fix `SEC-9` quoting", "Ticket: `SEC-9`"],
    ["a key in a fenced block", "Fix the login loop", "```\nTicket: SEC-9\n[SEC-9]\n```"],
    ["this task's own brief (it quotes its example in code)", "A worker's PR title starts with its Jira ticket key", "Jira links a PR whose title holds the issue key (e.g. `[SEC-227] ...`).\npattern like `[A-Z][A-Z0-9]+-\\d+`"],
    ["a longer word is not a key", "Fix XSEC-1x and SEC-1-2", ""],
    ["a key-shaped word mid-title", "Add X86-64 release builds", ""],
    ["a bare key mid-title", "Fix SEC-9 later", ""],
    ["a key after inline code at the title's start", "`x` SEC-9 fix", ""],
  ])("%s: none", (_name, title, brief) => {
    expect(ticketKeys(title, brief)).toBeNull();
  });
});

describe("ticketTitleProblem", () => {
  test.each([
    ["[SEC-227] Fix the link", null],
    ["Fix SEC-227", 'does not start with "[SEC-227] "'],
    ["[SEC-227] [SEC-227] Fix", "names SEC-227 more than once"],
    ["[SEC-227] Fix SEC-227 again", "names SEC-227 more than once"],
    ["[SEC-2270] Fix", 'does not start with "[SEC-227] "'],
    ["[SEC-227]Fix", 'does not start with "[SEC-227] "'],
  ])("%s", (title, expected) => {
    expect(ticketTitleProblem(title, "SEC-227")).toBe(expected);
  });

  test.each([
    ["Fix the link", "[SEC-227] Fix the link"],
    ["SEC-227: Fix the link", "[SEC-227] Fix the link"],
    ["Fix SEC-227 link", "[SEC-227] Fix link"],
    ["[SEC-227] [SEC-227] Fix", "[SEC-227] Fix"],
  ])("ticketTitle %s", (title, expected) => {
    expect(ticketTitle(title, "SEC-227")).toBe(expected);
    expect(ticketTitleProblem(ticketTitle(title, "SEC-227"), "SEC-227")).toBeNull();
  });
});

describe("jiraSite", () => {
  let home: string | null = null;
  afterEach(() => {
    if (home) rmSync(home, { recursive: true, force: true });
    home = null;
  });
  function acli(text: string): string {
    home = mkdtempSync(join(tmpdir(), "ticket-"));
    mkdirSync(join(home, ".config", "acli"), { recursive: true });
    writeFileSync(join(home, ".config", "acli", "jira_config.yaml"), text);
    return home;
  }

  test("the current profile's site, among several", () => {
    const text = "version: 1\ncurrent_profile: c2:a2\nprofiles:\n  - site: one.atlassian.net\n    cloud_id: c1\n    account_id: a1\n  - site: two.atlassian.net\n    cloud_id: c2\n    account_id: a2\n";
    expect(jiraSite(acli(text))).toBe("two.atlassian.net");
  });
  test("the only profile when none is current", () => {
    expect(jiraSite(acli("profiles:\n  - site: acme.atlassian.net\n"))).toBe("acme.atlassian.net");
  });
  test.each([
    ["missing file", null],
    ["not YAML", "profiles: [\n"],
    ["two profiles, none current", "profiles:\n  - site: a.atlassian.net\n  - site: b.atlassian.net\n"],
    ["a site that is not a bare hostname", 'profiles:\n  - site: "evil.com/x y"\n'],
    ["a site with a scheme", "profiles:\n  - site: https://acme.atlassian.net\n"],
  ])("%s: none", (_name, text) => {
    const dir = text === null ? (home = mkdtempSync(join(tmpdir(), "ticket-"))) : acli(text);
    expect(jiraSite(dir)).toBeNull();
  });
});

describe("the delivery lines name the PR title", () => {
  const ticket: Ticket = { key: "SEC-227", also: [], url: "https://acme.atlassian.net/browse/SEC-227" };
  const base: ContractDelivery = { kind: "ship", mode: "direct-PR", defaultBranch: "main", harness: "claude" };

  test("direct-PR: the title prefix and the ticket link", () => {
    const text = deliveryLines({ ...base, ticket }).join("\n");
    expect(text).toContain('PR title: start it with "[SEC-227] " exactly once; PR body: link https://acme.atlassian.net/browse/SEC-227.');
    expect(text).not.toContain("--intent");
  });
  test("no-mistakes: carried in the intent, fixed by hand before deliver; no site names the key; other keys listed", () => {
    const text = deliveryLines({ ...base, mode: "no-mistakes", ticket: { ...ticket, url: null, also: ["SEC-228", "SEC-229"] } }).join("\n");
    expect(text).toContain('PR title: start it with "[SEC-227] " exactly once; PR body: name SEC-227; also name SEC-228, SEC-229.');
    expect(text).toContain('Put that title rule in your --intent; if its PR title lacks it, gh-axi pr edit <n> --title "[SEC-227] <title>" before deliver');
  });
  test.each(["direct-PR", "no-mistakes", "local-only"] as const)("%s without a ticket: the text is as before", (mode) => {
    expect(deliveryLines({ ...base, mode, ticket: null })).toEqual(deliveryLines({ ...base, mode }));
    expect(deliveryLines({ ...base, mode }).join("\n")).not.toContain("PR title");
  });
  test("local-only and scout never name a title", () => {
    expect(deliveryLines({ ...base, mode: "local-only", ticket }).join("\n")).not.toContain("PR title");
    expect(deliveryLines({ ...base, kind: "scout", ticket }).join("\n")).not.toContain("PR title");
  });
});
