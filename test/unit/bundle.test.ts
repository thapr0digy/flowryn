import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FlowrynError } from "../../src/api/errors.ts";
import { checkEntries, importHome, missingPaths, secretKeys } from "../../src/bundle/bundle.ts";
import { LATEST_SCHEMA_VERSION, migrate, openDb } from "../../src/db/db.ts";

/** The bundle's checks (docs/notes/2026-11-28-flowryn-export-import-by.md). */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "fl-bundle-unit-"));
  dirs.push(dir);
  return dir;
}

function codeOf(fn: () => unknown): string | null {
  try {
    fn();
    return null;
  } catch (error) {
    return error instanceof FlowrynError ? error.code : `not a FlowrynError: ${(error as Error).message}`;
  }
}

async function asyncCodeOf(fn: () => Promise<unknown>): Promise<string | null> {
  try {
    await fn();
    return null;
  } catch (error) {
    return error instanceof FlowrynError ? `${error.code}: ${error.message}` : `not a FlowrynError: ${(error as Error).message}`;
  }
}

/** A tar of `files` (name to text, or a symlink target with `->`), as an attacker or an old build could write. */
function tarOf(files: Record<string, string>, db?: { schema: number }): string {
  const dir = scratch();
  const src = join(dir, "src");
  mkdirSync(src);
  for (const [name, text] of Object.entries(files)) {
    if (text.startsWith("->")) symlinkSync(text.slice(2), join(src, name));
    else writeFileSync(join(src, name), text);
  }
  if (db) {
    const handle = openDb(join(src, "flowryn.db"));
    migrate(handle);
    handle.query("UPDATE meta SET value = ?1 WHERE key = 'schema_version'").run(String(db.schema));
    handle.exec("PRAGMA journal_mode = DELETE");
    handle.close();
  }
  const out = join(dir, "bundle.tar");
  const names = [...Object.keys(files), ...(db ? ["flowryn.db"] : [])];
  const made = Bun.spawnSync(["tar", "-cf", out, "-C", src, ...names], { env: { ...process.env, COPYFILE_DISABLE: "1" } });
  if (made.exitCode !== 0) throw new Error(made.stderr.toString());
  return out;
}

const manifest = (migration: number, files: string[]) => JSON.stringify({ format: 1, flowryn: "0.0.0", proto: 1, migration, created_at: "2026-11-28T00:00:00Z", files, data: null });

describe("checkEntries", () => {
  test("takes the known files and one data directory", () => {
    expect(checkEntries(["manifest.json", "config.toml", "flowryn.db", "data/", "data/a/b.md", ""])).toEqual({ files: ["manifest.json", "config.toml", "flowryn.db"], dataRoot: "data" });
    expect(checkEntries(["manifest.json", "flowryn.db"])).toEqual({ files: ["manifest.json", "flowryn.db"], dataRoot: null });
  });

  test("refuses traversal, absolute names, unknown members, a second root, duplicates and a missing database", () => {
    for (const names of [
      ["manifest.json", "flowryn.db", "../etc/passwd"],
      ["manifest.json", "flowryn.db", "/etc/passwd"],
      ["manifest.json", "flowryn.db", "data/../../x"],
      ["manifest.json", "flowryn.db", "./data/x"],
      ["manifest.json", "flowryn.db", "data//x"],
      ["manifest.json", "flowryn.db", "data/x", "other/y"],
      ["manifest.json", "flowryn.db", "flowryn.db"],
      ["manifest.json", "flowryn.db", "config.toml/"],
      ["manifest.json", "config.toml"],
    ]) {
      expect([names, codeOf(() => checkEntries(names))]).toEqual([names, "bundle_invalid"]);
    }
  });
});

describe("config checks", () => {
  test("secretKeys names the keys the config redaction hides, never their values", () => {
    const text = `[github]\napi_url = "https://api.github.com"\ntoken = "ghp_abcdefghijklmnop"\ntoken_env = "GH_TOKEN"\n[workers.pi.env]\nOPENAI_API_KEY = "sk-live"\n`;
    const keys = secretKeys(text);
    expect(keys).toEqual(["github.token", "workers.pi.env.OPENAI_API_KEY"]);
    expect(keys.join(" ")).not.toContain("ghp_");
  });

  test("missingPaths reports absolute paths that do not exist here", () => {
    const dir = scratch();
    const text = `data_dir = ${JSON.stringify(dir)}\n[projects.web]\npath = ${JSON.stringify(join(dir, "gone"))}\nrepo = "https://example.test/web.git"\nextra = ["/no/such/thing", "relative/x"]\n`;
    expect(missingPaths(text)).toEqual([`projects.web.path: ${join(dir, "gone")}`, "projects.web.extra[0]: /no/such/thing"]);
  });
});

describe("importHome refuses", () => {
  test("a database from a newer migration than this build, writing nothing", async () => {
    const home = join(scratch(), "home");
    const newer = LATEST_SCHEMA_VERSION + 1;
    const fromManifest = tarOf({ "manifest.json": manifest(newer, ["flowryn.db"]) }, { schema: LATEST_SCHEMA_VERSION });
    expect(await asyncCodeOf(() => importHome(home, fromManifest, { force: false }))).toStartWith("import_refused: the bundle's database is at migration");
    const fromDb = tarOf({ "manifest.json": manifest(LATEST_SCHEMA_VERSION, ["flowryn.db"]) }, { schema: newer });
    expect(await asyncCodeOf(() => importHome(home, fromDb, { force: false }))).toStartWith("import_refused: the bundle's database is at migration");
    expect(existsSync(join(home, "state", "flowryn.db"))).toBe(false);
    expect(existsSync(join(home, "config.toml"))).toBe(false);
  });

  test("a known name that is a symlink, and a manifest that does not match the members", async () => {
    const home = join(scratch(), "home");
    const linked = tarOf({ "manifest.json": manifest(1, ["flowryn.db", "config.toml"]), "config.toml": "->/etc/hosts" }, { schema: 1 });
    expect(await asyncCodeOf(() => importHome(home, linked, { force: false }))).toStartWith("bundle_invalid: the bundle's config.toml is not a plain file");
    const mismatch = tarOf({ "manifest.json": manifest(1, ["flowryn.db", "laws.md"]) }, { schema: 1 });
    expect(await asyncCodeOf(() => importHome(home, mismatch, { force: false }))).toStartWith("bundle_invalid: the bundle holds flowryn.db but its manifest names");
  });
});
