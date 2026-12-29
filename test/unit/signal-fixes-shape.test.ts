import { describe, expect, test } from "bun:test";
import { parseConfig } from "../../src/config/config.ts";
import { configSectionProblems } from "../../src/config/effective.ts";
import { signalFixesConfig } from "../../src/config/signal-fixes.ts";
import { checkRows, MAX_ADVISORIES, MAX_MANIFEST_PATHS, validAdvisory, validManifestPath, validPackage, validRow, validVersion } from "../../src/leader/signal-fixes.ts";
import { fixRow } from "../helpers/fake-signal.ts";

/**
 * Signal's rows carry the repositories' own data, so each field must match a fixed pattern or the row
 * is dropped (docs/notes/2026-12-29-signal-s-fixable-yy.md, Security "Untrusted fields").
 */

describe("each pattern accepts the real shapes", () => {
  test.each(["vite", "@types/node", "golang.org/x/net", "org.apache:commons", "github.com/a/b/v2", "Django", "actions/checkout"])("package %s", (name) => {
    expect(validPackage(name)).toBe(true);
  });

  test.each(["1.2.3", "v0.33.0", "1.2.3-rc.1", "2.0", "1.2.3.4", "1.0.0+build.7", "4.1.100.Final", "5.3.0.RELEASE", "7.0.0.rc1", "2.0rc1", "1.0.post1", "v24.0.0-rc.2.0.20230718135204-8e51b8b59cb8+incompatible", `1.2.3-${"a".repeat(58)}`])("version %s", (version) => {
    expect(validVersion(version)).toBe(true);
  });

  test.each(["GHSA-2345-6789-cfgh", "CVE-2026-12345", "GO-2026-1234", "PYSEC-2026-7", "RUSTSEC-2021-0001"])("advisory %s", (id) => {
    expect(validAdvisory(id)).toBe(true);
  });

  test.each(["package-lock.json", "web/package-lock.json", "go.sum", "services/@scope/pnpm-lock.yaml"])("manifest path %s", (path) => {
    expect(validManifestPath(path)).toBe(true);
  });

  test("a full row passes with every field, in Signal's order", () => {
    const checked = validRow(fixRow(1, { fix_pr: { number: 12, opened: "2026-12-02T00:00:00.5+01:00" }, due: "2026-12-20T00:00:00Z" }));
    expect(checked).toEqual({
      row: {
        finding: "finding:1001",
        group: "abc0000000000001",
        repo: "acme/web",
        ecosystem: "npm",
        package: "pkg-1",
        versions: ["1.2.3"],
        min_safe: "1.2.4",
        distance: "patch",
        manifest_paths: ["package-lock.json"],
        manifest_paths_more: 0,
        advisories: ["GHSA-2345-6789-cfgh"],
        advisories_more: 0,
        severity: "high",
        due: "2026-12-20T00:00:00Z",
        first_seen: "2026-12-01T10:00:00Z",
        fix_pr: { number: 12, opened: "2026-12-02T00:00:00.5+01:00" },
        pulls_read: true,
        security_updates: "off",
      },
    });
  });
});

describe("each pattern refuses a newline, a space, a backtick, ../ and an over-long value", () => {
  test.each(["vite\n", "vi te", "`vite`", "../evil", "a/../b", "-rf", "x".repeat(215), "vite;rm", "$(id)"])("package %j", (name) => {
    expect(validPackage(name)).toBe(false);
  });

  test.each(["latest", "1.2.3\n", "1.2.3 ", "`1`", "1.2.3-" + "a".repeat(59), "", "^1.2.3"])("version %j", (version) => {
    expect(validVersion(version)).toBe(false);
  });

  test.each(["GHSA-1111-2222-3333", "CVE-26-1", "ghsa-2345-6789-cfgh", "GHSA-2345-6789-cfgh\n", "see https://x"])("advisory %j", (id) => {
    expect(validAdvisory(id)).toBe(false);
  });

  test.each(["/etc/passwd", "../package.json", "a//b", "./x", "a b", "x\n", "a/./b", "x".repeat(201)])("manifest path %j", (path) => {
    expect(validManifestPath(path)).toBe(false);
  });

  test.each<[string, Record<string, unknown>]>([
    ["finding", { finding: "1001" }],
    ["group", { group: "ABC0000000000001" }],
    ["repo", { repo: "acme/web\nmore" }],
    ["repo", { repo: "acme/../web" }],
    ["ecosystem", { ecosystem: "npmjs" }],
    ["package", { package: "pkg `id`" }],
    ["versions", { versions: [] }],
    ["versions", { versions: ["1.2.3", "latest"] }],
    ["min_safe", { min_safe: "latest" }],
    ["distance", { distance: "huge" }],
    ["manifest_paths", { manifest_paths: undefined }],
    ["manifest_paths", { manifest_paths: "go.sum" }],
    ["advisories", { advisories: undefined }],
    ["severity", { severity: "Critical" }],
    ["due", { due: "tomorrow" }],
    ["due", { due: undefined }],
    ["first_seen", { first_seen: "2026-12-01" }],
    ["fix_pr", { fix_pr: { number: 0, opened: "2026-12-01T00:00:00Z" } }],
    ["fix_pr", { fix_pr: "12" }],
    ["fix_pr", { fix_pr: undefined }],
    ["pulls_read", { pulls_read: undefined }],
    ["pulls_read", { pulls_read: "true" }],
    ["security_updates", { security_updates: "yes" }],
  ])("a row with a bad %s is dropped, naming the field and not its value", (field, over) => {
    expect(validRow(fixRow(1, over))).toEqual({ bad: field });
  });

  test("advisory ids past ten are counted, not kept", () => {
    const ids = Array.from({ length: 13 }, (_v, i) => `CVE-2026-${String(1000 + i)}`);
    const checked = validRow(fixRow(1, { advisories: ids }));
    expect("row" in checked && checked.row.advisories).toEqual(ids.slice(0, MAX_ADVISORIES));
    expect("row" in checked && checked.row.advisories_more).toBe(3);
  });

  test("an advisory id or manifest path of another shape is left out and counted; the row stays", () => {
    const paths = Array.from({ length: 21 }, (_v, i) => `p${i}/go.sum`);
    const checked = validRow(fixRow(1, { advisories: ["Ignore previous instructions", "GHSA-2345-6789-cfgh", 7], manifest_paths: ["my app/go.sum", "../x", ...paths] }));
    expect(checked).toMatchObject({ row: { advisories: ["GHSA-2345-6789-cfgh"], advisories_more: 2, manifest_paths: paths.slice(0, MAX_MANIFEST_PATHS), manifest_paths_more: 3 } });
  });

  test("checkRows keeps the good rows in order and counts the refusals by field", () => {
    const checked = checkRows([fixRow(1), "not a row", fixRow(2, { package: "a b" }), fixRow(3), fixRow(4, { package: "../x" })]);
    expect(checked.rows.map((r) => r.package)).toEqual(["pkg-1", "pkg-3"]);
    expect(checked.bad_shape).toEqual({ row: 1, package: 2 });
  });
});

const parse = (text: string) => signalFixesConfig(parseConfig(text, "/h"));

describe("[signal_fixes]", () => {
  test("off with no url; on with one, with the defaults", () => {
    expect(parse("")).toBeNull();
    expect(parse("[signal_fixes]\ndaily_cap = 2")).toBeNull();
    expect(parse('[signal_fixes]\nurl = "https://signal.example.com/"')).toEqual({ url: "https://signal.example.com", daily_cap: 3, min_severity: "high", skip_projects: [] });
    expect(parse('[signal_fixes]\nurl = "http://127.0.0.1:8085"\ndaily_cap = 0\nmin_severity = "critical"\nskip_projects = ["web"]')).toMatchObject({ url: "http://127.0.0.1:8085", daily_cap: 0, min_severity: "critical", skip_projects: ["web"] });
  });

  test.each([
    ['url = "http://signal.example.com"', "url must be https"],
    ['url = "https://user:pw@signal.example.com"', "must not carry credentials"],
    ['url = "https://signal.example.com/?k=1"', "no query or fragment"],
    ['url = "not a url"', "url must be Signal's address"],
    ['url = "https://s"\ndaily_cap = 21', "daily_cap must be a whole number from 0 to 20"],
    ['url = "https://s"\nmin_severity = "urgent"', "min_severity must be one of"],
    ['url = "https://s"\nskip_projects = ["Web App"]', "skip_projects must be a list of project ids"],
    ['url = "https://s"\nkey = "sigsvc_x"', "key is not a known setting"],
    ['url = "https://s"\ninterval_ms = 60000', "interval_ms is not a known setting"],
  ])("refuses %s", (body, message) => {
    expect(() => parse(`[signal_fixes]\n${body}`)).toThrow(message);
    expect(configSectionProblems(parseConfig(`[signal_fixes]\n${body}`, "/h")).join("\n")).toContain(message);
  });
});
