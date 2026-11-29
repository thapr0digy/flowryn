import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cliJson, makeHome, realTasksAxi, seedLeader, seedRun, startDaemon, type DaemonProc, type TestHome } from "../helpers/harness.ts";
import { useIntegrationTimeout } from "../helpers/integration-timeout.ts";
import { LATEST_SCHEMA_VERSION } from "../../src/db/db.ts";

useIntegrationTimeout();

/** `flowryn export` / `flowryn import` through the real CLI (docs/notes/2026-11-28-flowryn-export-import-by.md). */

const homes: TestHome[] = [];
const daemons: DaemonProc[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const d of daemons.splice(0)) await d.kill9().catch(() => {});
  for (const h of homes.splice(0)) h.cleanup();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "fl-bundle-"));
  dirs.push(dir);
  return dir;
}

/** The fleet's runs, and the backlog as tasks-axi reads it. */
async function fleetOf(h: TestHome, token: string): Promise<{ running: string[]; backlog: string }> {
  const { code, reply } = await cliJson(h, ["fleet"], { env: { FLOWRYN_TOKEN: token } });
  expect(code).toBe(0);
  const listed = Bun.spawnSync([realTasksAxi(), "list", "--file", h.backlog], { stdin: "ignore" });
  return { running: (reply.data as { fleet: { id: string; state: string }[] }).fleet.map((r) => `${r.id}:${r.state}`), backlog: listed.stdout.toString() };
}

function seedQueued(h: TestHome, taskId: string): void {
  const added = Bun.spawnSync([realTasksAxi(), "add", taskId, taskId, "--kind", "ship", "--repo", "web", "--file", h.backlog, "--json"], { stdin: "ignore" });
  if (added.exitCode !== 0) throw new Error(`tasks-axi add ${taskId} failed: ${added.stdout.toString()}`);
}

describe("flowryn export and import", () => {
  test("a home exported and imported on a fresh install at the same path shows the same fleet, preferences and laws", async () => {
    const a = makeHome();
    homes.push(a);
    seedRun(a);
    seedQueued(a, "web-next-b2");
    const token = seedLeader(a);
    mkdirSync(join(a.home, "leader"), { recursive: true });
    writeFileSync(join(a.home, "leader", "preferences.md"), "- never merge on Fridays\n");
    writeFileSync(join(a.home, "laws.md"), "| Rule | Enforced by | Proven on |\n");
    const before = await fleetOf(a, token);
    expect(before.running).toEqual(["web-fix-a1:running"]);
    expect(before.backlog).toContain("web-next-b2");

    const bundle = join(scratch(), "home.tar");
    const exported = await cliJson(a, ["export", bundle]);
    expect(exported.code).toBe(0);
    const data = exported.reply.data as { files: string; privacy: string; data_dir: string };
    expect(data.files).toBe("config.toml, preferences.md, laws.md, flowryn.db, backlog.md");
    expect(data.privacy).toContain("nothing was uploaded");
    expect(data.data_dir).toContain("not included");
    expect(statSync(bundle).mode & 0o777).toBe(0o600);
    expect((await cliJson(a, ["export", bundle])).reply.error).toMatchObject({ code: "already_exists" });

    // The old machine is gone; a fresh install at the same path has only its own config.toml.
    const path = a.home;
    homes.splice(homes.indexOf(a), 1);
    a.cleanup();
    const b = makeHome({ home: path });
    homes.push(b);
    expect(existsSync(join(b.stateDir, "flowryn.db"))).toBe(false);

    const imported = await cliJson(b, ["import", bundle]);
    expect(imported.code).toBe(0);
    const result = imported.reply.data as { imported: string[]; replaced?: string[]; missing_paths?: string[] };
    expect(result.imported).toContain(join(b.stateDir, "flowryn.db"));
    expect(result.replaced?.some((p) => p.startsWith(join(b.home, "config.toml.replaced-")))).toBe(true);
    // The old install's private /tmp run root went with it: reported, not silently kept.
    expect(result.missing_paths?.some((p) => p.startsWith("workers.tmp_root: "))).toBe(true);
    expect(statSync(join(b.stateDir, "flowryn.db")).mode & 0o777).toBe(0o600);
    expect(readFileSync(join(b.home, "leader", "preferences.md"), "utf8")).toBe("- never merge on Fridays\n");
    expect(readFileSync(join(b.home, "laws.md"), "utf8")).toContain("Enforced by");
    expect(await fleetOf(b, token)).toEqual(before);

    const again = await cliJson(b, ["import", bundle]);
    expect(again.code).toBe(2);
    expect(again.reply.error).toMatchObject({ code: "import_refused" });
    const forced = await cliJson(b, ["import", bundle, "--force"]);
    expect(forced.code).toBe(0);
    expect((forced.reply.data as { replaced: string[] }).replaced.some((p) => p.startsWith(join(b.stateDir, "flowryn.db.replaced-")))).toBe(true);
    expect(await fleetOf(b, token)).toEqual(before);
  });

  test("--with-data carries data_dir; export works while the daemon runs; import refuses then and in an agent pane", async () => {
    const a = makeHome();
    homes.push(a);
    seedRun(a);
    writeFileSync(join(a.dataDir, "report.md"), "a report\n");
    const bundle = join(scratch(), "home.tar");
    expect((await cliJson(a, ["export", bundle, "--with-data"])).code).toBe(0);

    const live = makeHome();
    homes.push(live);
    daemons.push(await startDaemon(live));
    const running = await cliJson(live, ["import", bundle]);
    expect(running.code).toBe(2);
    expect(running.reply.error).toMatchObject({ code: "import_refused" });
    const liveExport = await cliJson(live, ["export", join(scratch(), "live.tar")]);
    expect(liveExport.code).toBe(0);
    expect((liveExport.reply.data as { migration: number }).migration).toBe(LATEST_SCHEMA_VERSION);

    const agent = await cliJson(live, ["import", bundle], { env: { FLOWRYN_RUN: "r01X" } });
    expect(agent.reply.error).toMatchObject({ code: "human_only" });

    // a's own home, emptied of state and data, takes the bundle back whole.
    rmSync(a.stateDir, { recursive: true, force: true });
    rmSync(a.dataDir, { recursive: true, force: true });
    const imported = await cliJson(a, ["import", bundle]);
    expect(imported.code).toBe(0);
    const replaced = (imported.reply.data as { replaced?: string[] }).replaced ?? [];
    expect(replaced.filter((p) => p.startsWith(a.dataDir))).toEqual([]);
    expect(readdirSync(a.dataDir).filter((name) => name.includes(".replaced-"))).toEqual([]);
    expect(readFileSync(join(a.dataDir, "report.md"), "utf8")).toBe("a report\n");
    expect(existsSync(join(a.stateDir, "flowryn.db"))).toBe(true);
  });
});
