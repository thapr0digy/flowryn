import { describe, expect, test } from "bun:test";
import { DEFAULT_SIGNAL_FIXES } from "../../src/config/signal-fixes.ts";
import { compareFixVersions, fixKey, pickShips, requiredBodyLines, STUCK_AFTER_MS, validRow, type FixProject, type FixRow, type LedgerEntry, type RuleInput } from "../../src/leader/signal-fixes.ts";
import { fixRow } from "../helpers/fake-signal.ts";

/**
 * The rule that turns Signal's rows into ships (docs/notes/2026-12-28-signal-s-fixable-yy.md, Approach 3):
 * each skip reason alone, the batch of patch and minor upgrades, a major alone, one open ship per
 * project, the rolling daily cap in Signal's order, `pulls_read`, and the stuck ship after a merge.
 */

const NOW = Date.parse("2026-12-29T12:00:00Z");
const HOUR = 3_600_000;

function row(n: number, over: Record<string, unknown> = {}): FixRow {
  const checked = validRow(fixRow(n, over));
  if (!("row" in checked)) throw new Error(`fixture row ${n} is bad: ${checked.bad}`);
  return checked.row;
}

const WEB: FixProject = { id: "web", repo: "acme/web", mode: "direct-PR" };
const API: FixProject = { id: "api", repo: "acme/api", mode: "no-mistakes" };

function input(over: Partial<RuleInput> = {}): RuleInput {
  return { projects: [WEB, API], ledger: [], openProjects: new Set(), now: NOW, settings: { ...DEFAULT_SIGNAL_FIXES }, ...over };
}

function reasons(rows: FixRow[], over: Partial<RuleInput> = {}): string[] {
  return pickShips(rows, input(over)).skipped.map((s) => `${s.row.package}:${s.reason}`);
}

describe("each skip reason alone", () => {
  test("an eligible row files one ship in its project", () => {
    const picked = pickShips([row(1)], input());
    expect(picked.ships).toHaveLength(1);
    expect(picked.ships[0]).toMatchObject({ project: "web", repo: "acme/web", major: false });
    expect(picked.ships[0]!.packages.map((p) => [p.package, p.to])).toEqual([["pkg-1", "1.2.4"]]);
    expect(picked.skipped).toEqual([]);
    expect(picked.outside).toEqual([]);
  });

  test("below the severity floor (default high): medium is skipped, critical files", () => {
    expect(reasons([row(1, { severity: "medium" }), row(2, { severity: "critical" })])).toEqual(["pkg-1:below_severity"]);
    expect(reasons([row(1, { severity: "medium" })], { settings: { ...DEFAULT_SIGNAL_FIXES, min_severity: "medium" } })).toEqual([]);
  });

  test("an open fix PR (Dependabot's or anyone's) skips the row", () => {
    expect(reasons([row(1, { fix_pr: { number: 12, opened: "2026-12-10T00:00:00Z" } })])).toEqual(["pkg-1:fix_pr"]);
  });

  test("first seen under 24 hours ago is too new; at 24 hours it files", () => {
    expect(reasons([row(1, { first_seen: new Date(NOW - 23 * HOUR).toISOString() })])).toEqual(["pkg-1:too_new"]);
    expect(reasons([row(1, { first_seen: new Date(NOW - 24 * HOUR).toISOString() })])).toEqual([]);
  });

  test("a repository with no project, a local-only one and a skipped one are outside, each with its reason", () => {
    const projects: FixProject[] = [WEB, { id: "notes", repo: "acme/notes", mode: "local-only" }, { id: "legacy", repo: "acme/legacy", mode: "direct-PR" }];
    const settings = { ...DEFAULT_SIGNAL_FIXES, skip_projects: ["legacy"] };
    const picked = pickShips([row(1, { repo: "acme/other" }), row(2, { repo: "acme/notes" }), row(3, { repo: "acme/legacy" }), row(4, { repo: "acme/other" })], input({ projects, settings }));
    expect(picked.ships).toEqual([]);
    expect(picked.skipped.map((s) => s.reason)).toEqual(["no_project", "local_only", "skipped", "no_project"]);
    expect(picked.outside).toEqual([
      { repo: "acme/legacy", reason: "skipped" },
      { repo: "acme/notes", reason: "local_only" },
      { repo: "acme/other", reason: "no_project" },
    ]);
  });

  test("a project matches its repository in any case (the URL forms are parsed before the rule)", () => {
    expect(pickShips([row(1, { repo: "Acme/Web" })], input()).ships).toHaveLength(1);
  });

  test("pulls_read false is outside as pulls_unread, while another repository in the same answer files", () => {
    const picked = pickShips([row(1, { pulls_read: false }), row(2, { repo: "acme/api" })], input());
    expect(picked.ships.map((s) => s.project)).toEqual(["api"]);
    expect(picked.outside).toEqual([{ repo: "acme/web", reason: "pulls_unread" }]);
  });

  test("a ledger row for the same package and target version is filed; a raised target files again", () => {
    const ledger: LedgerEntry[] = [{ project_id: "web", fix_key: fixKey(row(1)), to_version: "1.2.4", task_id: "t1", filed_at: NOW - 72 * HOUR, landed_at: null }];
    expect(reasons([row(1)], { ledger })).toEqual(["pkg-1:filed"]);
    const raised = pickShips([row(1, { min_safe: "1.2.9" })], input({ ledger }));
    expect(raised.ships[0]!.packages[0]!.to).toBe("1.2.9");
  });

  test("one open Signal-fix task per project: its new rows wait", () => {
    expect(reasons([row(1), row(2, { repo: "acme/api" })], { openProjects: new Set(["web"]) })).toEqual(["pkg-1:open_ship"]);
  });
});

describe("ships", () => {
  test("patch and minor upgrades batch up to 5; the rest and the major wait behind the ship", () => {
    const rows = [row(1, { distance: "major", min_safe: "2.0.0" }), ...[2, 3, 4, 5, 6, 7].map((n) => row(n, { distance: n % 2 ? "minor" : "patch" }))];
    const picked = pickShips(rows, input());
    expect(picked.ships).toHaveLength(1);
    expect(picked.ships[0]!.major).toBe(false);
    expect(picked.ships[0]!.packages.map((p) => p.package)).toEqual(["pkg-2", "pkg-3", "pkg-4", "pkg-5", "pkg-6"]);
    expect(picked.skipped.map((s) => `${s.row.package}:${s.reason}`)).toEqual(["pkg-1:behind_ship", "pkg-7:behind_ship"]);
  });

  test("a major (or unknown distance) goes alone, never batched", () => {
    const picked = pickShips([row(1, { distance: "major", min_safe: "2.0.0" }), row(2, { distance: "unknown", min_safe: "3.0.0" })], input());
    expect(picked.ships).toHaveLength(1);
    expect(picked.ships[0]!.major).toBe(true);
    expect(picked.ships[0]!.packages.map((p) => p.package)).toEqual(["pkg-1"]);
    expect(picked.skipped.map((s) => s.reason)).toEqual(["behind_ship"]);
  });

  test("rows of one package merge into one upgrade to the highest target, with every advisory", () => {
    const picked = pickShips([row(1, { package: "vite", min_safe: "8.3.5", advisories: ["CVE-2026-1111"] }), row(2, { package: "vite", min_safe: "8.3.7", versions: ["8.3.4", "8.2.0"], advisories: ["CVE-2026-2222"] })], input());
    const pkg = picked.ships[0]!.packages;
    expect(pkg).toHaveLength(1);
    expect(pkg[0]).toMatchObject({ package: "vite", to: "8.3.7", from: ["1.2.3", "8.2.0", "8.3.4"], advisories: ["CVE-2026-1111", "CVE-2026-2222"] });
  });

  test.each([
    ["a row that is major to a lower target", { versions: ["8.3.4"], min_safe: "8.3.7" }, { versions: ["7.0.0"], min_safe: "8.3.5", distance: "major" }, "Major upgrade: vite 7.0.0 to 8.3.7"],
    ["a row of unknown distance to a lower target", { versions: ["8.3.4"], min_safe: "8.3.7" }, { versions: ["8.1.0"], min_safe: "8.3.5", distance: "unknown" }, "Major upgrade: vite 8.1.0 to 8.3.7"],
    ["two release lines, each a patch on its own", { versions: ["3.1.0"], min_safe: "3.1.2" }, { versions: ["1.2.3"], min_safe: "1.2.5" }, "Major upgrade: vite 1.2.3 to 3.1.2"],
  ])("a merge is major, alone and named from its lowest version: %s", (_name, top, lower, line) => {
    const merged = [row(1, { package: "vite", ...top }), row(2, { package: "vite", ...lower })];
    for (const rows of [merged, merged.toReversed()]) {
      const alone = pickShips(rows, input()).ships[0]!;
      expect(alone.major).toBe(true);
      expect(requiredBodyLines(alone)[0]).toBe(line);
      const beside = pickShips([...rows, row(3)], input());
      expect(beside.ships[0]!.packages.map((p) => p.package)).toEqual(["pkg-3"]);
      expect(beside.skipped.map((s) => `${s.row.package}:${s.reason}`)).toEqual(["vite:behind_ship", "vite:behind_ship"]);
    }
  });

  test("rows of one release line merge into a minor upgrade that still batches", () => {
    const picked = pickShips([row(1, { package: "vite", versions: ["8.3.4"], min_safe: "8.3.7" }), row(2, { package: "vite", versions: ["8.1.0"], min_safe: "8.3.5", distance: "minor" }), row(3)], input());
    expect(picked.ships[0]).toMatchObject({ major: false, packages: [{ package: "vite", to: "8.3.7" }, { package: "pkg-3" }] });
  });

  test("the rolling daily cap takes ships in Signal's order and holds back the rest as over_cap", () => {
    const projects: FixProject[] = ["a", "b", "c", "d"].map((id) => ({ id, repo: `acme/${id}`, mode: "direct-PR" }));
    const rows = ["d", "b", "a", "c"].map((id, i) => row(i, { repo: `acme/${id}` }));
    const ledger: LedgerEntry[] = [
      { project_id: "x", fix_key: "acme/x|npm|old", to_version: "1.0.0", task_id: "today", filed_at: NOW - 23 * HOUR, landed_at: null },
      { project_id: "x", fix_key: "acme/x|npm|older", to_version: "1.0.0", task_id: "yesterday", filed_at: NOW - 25 * HOUR, landed_at: null },
    ];
    const picked = pickShips(rows, input({ projects, ledger }));
    expect(picked.ships.map((s) => s.project)).toEqual(["d", "b"]);
    expect(picked.held.map((s) => s.project)).toEqual(["a", "c"]);
    expect(picked.skipped.map((s) => `${s.row.repo}:${s.reason}`)).toEqual(["acme/a:over_cap", "acme/c:over_cap"]);
    expect(picked.cap_left).toBe(2);
  });

  test("a cap of 0 files nothing and returns every ship as over_cap", () => {
    const picked = pickShips([row(1), row(2, { repo: "acme/api" })], input({ settings: { ...DEFAULT_SIGNAL_FIXES, daily_cap: 0 } }));
    expect(picked.ships).toEqual([]);
    expect(picked.held.map((s) => s.project)).toEqual(["web", "api"]);
  });
});

/** pkg-1's ship to 1.2.4, merged `landedAgo` before now. */
function merged(landedAgo: number): LedgerEntry[] {
  return [{ project_id: "web", fix_key: fixKey(row(1)), to_version: "1.2.4", task_id: "t1", filed_at: NOW - 100 * HOUR, landed_at: NOW - landedAgo }];
}

describe("a merged ship Signal still lists", () => {
  test("48 hours after the merge, the same target version is stuck and files nothing", () => {
    const picked = pickShips([row(1)], input({ ledger: merged(STUCK_AFTER_MS) }));
    expect(picked.ships).toEqual([]);
    expect(picked.stuck).toEqual([{ task: "t1", project: "web", packages: ["pkg-1 1.2.4"] }]);
  });

  test("before 48 hours it is not stuck yet", () => {
    expect(pickShips([row(1)], input({ ledger: merged(STUCK_AFTER_MS - HOUR) })).stuck).toEqual([]);
  });

  test("a raised target files a new ship and is not stuck", () => {
    const picked = pickShips([row(1, { min_safe: "1.2.5" })], input({ ledger: merged(STUCK_AFTER_MS) }));
    expect(picked.stuck).toEqual([]);
    expect(picked.ships[0]!.packages[0]!.to).toBe("1.2.5");
  });

  test("a fix PR or unread pull requests are not stuck; unread ones leave the item as it is", () => {
    expect(pickShips([row(1, { fix_pr: { number: 3, opened: "2026-12-28T00:00:00Z" } })], input({ ledger: merged(STUCK_AFTER_MS) })).stuck).toEqual([]);
    const unread = pickShips([row(1, { pulls_read: false })], input({ ledger: merged(STUCK_AFTER_MS) }));
    expect(unread.stuck).toEqual([]);
    expect(unread.stuck_unknown).toEqual(["t1"]);
  });
});

describe("compareFixVersions", () => {
  test("numbers first, a pre-release below its release", () => {
    expect(compareFixVersions("1.10.0", "1.9.9")).toBeGreaterThan(0);
    expect(compareFixVersions("v0.33.0", "0.33.0")).toBe(0);
    expect(compareFixVersions("1.2.3-rc.1", "1.2.3")).toBeLessThan(0);
    expect(compareFixVersions("4.1.100.Final", "4.1.99.Final")).toBeGreaterThan(0);
    expect(compareFixVersions("2.0rc1", "2.0")).toBeLessThan(0);
  });
});
