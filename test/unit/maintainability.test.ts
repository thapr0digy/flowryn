import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FlowrynError } from "../../src/api/errors.ts";
import { tx, type Db } from "../../src/db/db.ts";
import { appendEvent } from "../../src/db/events.ts";
import { CORRECTIONS_PASS_KIND, filedNote } from "../../src/leader/corrections.ts";
import {
  FIXES_HEADING,
  fileFixes,
  isMaintainabilityScout,
  MAINTAINABILITY_FILER,
  MAINTAINABILITY_FIXES_KIND,
  MAINTAINABILITY_MAX_SHIPS,
  MAINTAINABILITY_PASS_KIND,
  maintainabilityPass,
  parseFixes,
  toolRuns,
  type MaintainabilityPass,
} from "../../src/leader/maintainability.ts";
import {
  closeNoSurfaceWrite,
  NO_SURFACE_MARKER,
  requireVerifySkillOnly,
  VERIFY_SKILL_FILER,
  VERIFY_SKILL_NO_SURFACE_KIND,
  VERIFY_SKILL_PASS_KIND,
  VERIFY_SKILL_WRITER,
  verifySkillPass,
  verifySkillTaskKind,
  type VerifySkillPass,
} from "../../src/leader/verify-skill.ts";
import { recordPlan } from "../../src/lifecycle/plans.ts";
import { getProject, listProjects, type ProjectRow } from "../../src/lifecycle/projects.ts";
import { getRun, type RunRow, type RunWithPolicy } from "../../src/lifecycle/runs.ts";
import { gitRunner } from "../../src/policy/git.ts";
import { makeHome, type TestHome } from "../helpers/harness.ts";
import { GIT_ENV, projectAt, sh } from "../helpers/scratch-git.ts";

/**
 * The weekly maintainability scout (docs/notes/2026-12-01-a-weekly-maintainability-45.md): which
 * projects the weekly pass files a scout for, and how the scout's `## Fixes to ship` become ships.
 * test/unit/upkeep.test.ts proves it runs on the corrections pass's weekly timer.
 */

const DAY = 86_400_000;
const WEEK = 7 * DAY;
const NOW = Date.UTC(2026, 11, 1, 12);

let h: TestHome;
let db: Db;

beforeEach(() => {
  h = makeHome();
  db = h.db();
  const goRepo = join(h.home, "api");
  mkdirSync(goRepo, { recursive: true });
  writeFileSync(join(goRepo, "go.mod"), "module api\n");
  tx(db, () => {
    for (const [id, path, kind] of [["web", join(h.home, "web"), "code"], ["api", goRepo, "code"], ["notes", join(h.home, "notes"), "notes"], ["quiet", join(h.home, "quiet"), "code"]] as const) {
      db.query("INSERT INTO projects (id, repo_url, path, default_branch, delivery_mode, workflow, kind, maintainability_scout) VALUES (?1, ?2, ?3, 'main', 'local-only', 'fix', ?4, 1)").run(id, `https://example.test/${id}.git`, path, kind);
    }
    // Not opted in: the default for every project.
    db.query("INSERT INTO projects (id, repo_url, path, default_branch, delivery_mode, workflow) VALUES ('ops', 'https://example.test/ops.git', ?1, 'main', 'local-only', 'fix')").run(join(h.home, "ops"));
    // Last week's weekly pass: this week's starts there.
    appendEvent(db, { source: "daemon", kind: CORRECTIONS_PASS_KIND, payload: {}, ts: NOW - WEEK });
  });
});

afterEach(() => {
  db.close();
  h.cleanup();
});

function seedTask(task: string, project: string, state: string | null, title: string | null = null): void {
  tx(db, () => {
    db.query("INSERT INTO task_policy (task_id, project_id, kind, delivery_mode, yolo, workflow, created_at) VALUES (?1, ?2, 'ship', 'local-only', 0, 'fix', ?3)").run(task, project, NOW - 3 * DAY);
    if (state) {
      db.query(
        `INSERT INTO runs (id, task_id, harness, harness_version, state, liveness, workflow, stage, worktree_path, branch, base_sha, token_hash, started_at, updated_at)
         VALUES (?1, ?2, 'claude', '2.1.281', ?3, 'gone', 'fix', 'build', '/tmp/wt', 'fm/x', 'abc123', 'h', ?4, ?4)`,
      ).run(`r-${task}`, task, state, NOW - 3 * DAY);
    }
    if (title) {
      db.query("INSERT INTO plans (id, project_id, title, state, filed_by, created_at) VALUES (?1, ?2, ?3, 'approved', 'leader', ?4)").run(`p-${task}`, project, title, NOW - 3 * DAY);
      db.query("INSERT INTO plan_phases (plan_id, phase_no, task_id, title, body, workflow, blocked_by) VALUES (?1, 1, ?2, ?3, ?3, 'fix', '[]')").run(`p-${task}`, task, title);
    }
  });
}

function landShip(task: string, project: string, at: number): void {
  seedTask(task, project, "cleaned");
  tx(db, () => appendEvent(db, { source: "daemon", kind: "run.landed", runId: `r-${task}`, taskId: task, payload: { how: "merge" }, ts: at }));
}

/** The weekly corrections pass at `at`, and the maintainability pass upkeep runs after it. */
function weekly(at: number, projects: ProjectRow[] = listProjects(db)): MaintainabilityPass {
  tx(db, () => appendEvent(db, { source: "daemon", kind: CORRECTIONS_PASS_KIND, payload: {}, ts: at }));
  return maintainabilityPass(db, projects, at);
}

describe("the weekly pass files a maintainability scout per code project", () => {
  test("one approved scout per code project that landed a ship this week; its brief names the ships and the tool runs for its languages; one event", () => {
    landShip("web-a-a1", "web", NOW - DAY);
    landShip("web-b-b2", "web", NOW - 2 * DAY);
    landShip("api-c-c3", "api", NOW - DAY);
    landShip("notes-d-d4", "notes", NOW - DAY); // a notes project: prose, no code to scout
    landShip("quiet-e-e5", "quiet", NOW - 9 * DAY); // last week: nothing drifted this week
    const pass = weekly(NOW);
    expect(pass.filed.map((f) => [f.project, f.landed])).toEqual([
      ["api", 1],
      ["web", 2],
    ]);
    expect(pass.skipped).toEqual([]);
    const web = pass.filed.find((f) => f.project === "web")!;
    expect(db.query("SELECT state, filed_by FROM plans WHERE id = ?1").get(web.plan)).toEqual({ state: "approved", filed_by: MAINTAINABILITY_FILER });
    expect(db.query("SELECT kind, workflow FROM task_policy WHERE task_id = ?1").get(web.task)).toEqual({ kind: "scout", workflow: "scout" });
    const brief = (db.query("SELECT body FROM plan_phases WHERE task_id = ?1").get(web.task) as { body: string }).body;
    expect(brief).toContain("2 ships landed this week: web-b-b2, web-a-a1");
    expect(brief).toContain("git diff --numstat $BASE HEAD");
    expect(brief).toContain(`\`$FLOWRYN_BIN cost --project web --since ${new Date(NOW - 7 * DAY).toISOString().slice(0, 10)} --top 10\`: the 10 costliest tasks this week`);
    expect(brief).toContain("the 10 costliest tasks with each one's cost and main driver");
    expect(brief).toContain(`## ${FIXES_HEADING}`);
    expect(brief).not.toContain("golangci-lint");
    const api = pass.filed.find((f) => f.project === "api")!;
    const goBrief = (db.query("SELECT body FROM plan_phases WHERE task_id = ?1").get(api.task) as { body: string }).body;
    const goLint = goBrief.split("\n").find((line) => line.includes("golangci-lint run"))!;
    // Bounded so a week's scouts cannot swap the Mac: a heap cap, one machine-wide lock, only the changed packages, once.
    expect(goLint).toContain("GOMEMLIMIT=2560MiB /usr/bin/lockf -k \"$FLOWRYN_LOCK_DIR/golangci-lint.lock\" golangci-lint run --new-from-rev=$BASE --enable dupl,gocognit,unused ${GO_PKGS:?no changed Go packages}`");
    expect(goLint).toContain("waiting for the lock is not a time failure");
    expect(goLint).toContain("Run it once: a memory or time failure is a line in the report, never a retry.");
    expect(goBrief).toContain("When it is empty, skip the Go lint.");
    expect(goBrief).not.toContain("./...");
    expect(isMaintainabilityScout(db, web.task)).toBe(true);
    expect(isMaintainabilityScout(db, "web-a-a1")).toBe(false);
    const events = db.query("SELECT payload FROM events WHERE kind = ?1").all(MAINTAINABILITY_PASS_KIND) as { payload: string }[];
    expect(events).toHaveLength(1);
    expect(JSON.parse(events[0]!.payload)).toMatchObject({ since: NOW - WEEK, until: NOW, filed: pass.filed });
  });

  // The oracle is Go's own package patterns: `./...` from the root lints neither testdata nor a nested
  // module, and a deleted package leaves nothing to lint, so the week below touched exactly `.` and pkg/a.
  // The strict grep stands in for a Claude worker's ugrep, which refuses an empty `()` group.
  test("the brief's GO_PKGS names the changed packages of the main module, under a grep that refuses empty groups", () => {
    const dir = mkdtempSync(join(tmpdir(), "go-pkgs-"));
    try {
      const strictBin = join(dir, "bin");
      mkdirSync(strictBin);
      writeFileSync(join(strictBin, "grep"), '#!/bin/sh\nfor a in "$@"; do case "$a" in *"()"*) echo "grep: empty (sub)expression" >&2; exit 2;; esac; done\nexec /usr/bin/grep "$@"\n', { mode: 0o755 });
      const goPkgs = (nested: boolean): string => {
        const repo = join(dir, nested ? "nested" : "flat");
        const write = (file: string, text: string) => {
          mkdirSync(join(repo, file, ".."), { recursive: true });
          writeFileSync(join(repo, file), text);
        };
        mkdirSync(repo);
        sh(repo, ["init", "-q", "-b", "main"]);
        for (const file of ["go.mod", "main.go", "pkg/a/a.go", "pkg/a/testdata/x.go", "tools/gen/g.go", "old/o.go"]) write(file, "one\n");
        if (nested) write("tools/go.mod", "module tools\n");
        sh(repo, ["add", "."]);
        sh(repo, ["commit", "-q", "-m", "base"]);
        const base = sh(repo, ["rev-parse", "HEAD"]);
        for (const file of ["main.go", "pkg/a/a.go", "pkg/a/testdata/x.go", "tools/gen/g.go"]) write(file, "two\n");
        rmSync(join(repo, "old"), { recursive: true });
        sh(repo, ["add", "-A"]);
        sh(repo, ["commit", "-q", "-m", "week"]);
        const run = toolRuns(projectAt(repo, "api"), NOW).find((r) => r.startsWith("`GO_PKGS="))!;
        const command = run.slice(1, run.indexOf("`", 1));
        const result = Bun.spawnSync(["bash", "-c", `${command}; printf %s "$GO_PKGS"`], {
          cwd: repo,
          env: { ...process.env, ...GIT_ENV, BASE: base, PATH: `${strictBin}:${process.env.PATH}` },
        });
        expect(result.stderr.toString()).toBe("");
        return result.stdout.toString().split("\n").join(" ");
      };
      expect(goPkgs(true)).toBe("./. ./pkg/a");
      expect(goPkgs(false)).toBe("./. ./pkg/a ./tools/gen");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("never two open at once: a week later a project whose scout has not reported is skipped with the reason; once it reports, the next is filed; removed projects are passed over", () => {
    landShip("web-a-a1", "web", NOW - DAY);
    const first = weekly(NOW).filed[0]!;
    const later = NOW + WEEK;
    landShip("web-b-b2", "web", later - DAY);
    landShip("api-c-c3", "api", later - DAY);
    tx(db, () => db.query("UPDATE projects SET removed_at = ?1 WHERE id = 'api'").run(later - DAY));
    const second = weekly(later, listProjects(db, { removed: true }));
    expect(second.since).toBe(NOW);
    expect(second.filed).toEqual([]);
    expect(second.skipped).toEqual([{ project: "web", why: `${first.task}, the last maintainability scout, has not reported` }]);
    tx(db, () => {
      db.query(
        `INSERT INTO runs (id, task_id, harness, harness_version, state, liveness, workflow, stage, worktree_path, branch, base_sha, token_hash, started_at, updated_at)
         VALUES ('r-scout', ?1, 'claude', '2.1.281', 'landed', 'gone', 'scout', 'investigate', '/tmp/s', 'fm/s', 'abc', 'h', ?2, ?2)`,
      ).run(first.task, later);
    });
    landShip("web-f-f6", "web", later + DAY);
    const third = weekly(later + WEEK);
    expect(third.filed.map((f) => f.project)).toEqual(["web"]);
  });

  test("only opted-in projects get a scout: one not opted in that landed a ship files nothing and is skipped with the reason and the command; a quiet one is not listed; opting in files the next week", () => {
    landShip("ops-a-a1", "ops", NOW - DAY);
    landShip("web-b-b2", "web", NOW - DAY);
    const pass = weekly(NOW);
    expect(pass.filed.map((f) => f.project)).toEqual(["web"]);
    expect(pass.skipped).toEqual([{ project: "ops", why: "not opted in (flowryn project set ops --maintainability-scout on)" }]);
    expect(db.query("SELECT COUNT(*) AS n FROM plans WHERE project_id = 'ops'").get()).toEqual({ n: 0 });
    const event = db.query("SELECT payload FROM events WHERE kind = ?1").get(MAINTAINABILITY_PASS_KIND) as { payload: string };
    expect(JSON.parse(event.payload).skipped).toEqual(pass.skipped);
    const later = NOW + WEEK;
    expect(weekly(later).skipped).toEqual([]); // ops landed nothing this week: not listed
    tx(db, () => db.query("UPDATE projects SET maintainability_scout = 1 WHERE id = 'ops'").run());
    landShip("ops-c-c3", "ops", later + DAY);
    expect(weekly(later + WEEK).filed.map((f) => f.project)).toEqual(["ops"]);
  });

  test("the first weekly pass ever files nothing: it has no week behind it; it records the clock's start", () => {
    // Before the seeded pass of NOW - WEEK, no weekly pass ran.
    const first = NOW - 2 * WEEK;
    landShip("web-a-a1", "web", first - DAY);
    expect(weekly(first)).toEqual({ since: null, until: first, filed: [], skipped: [] });
    expect(db.query("SELECT COUNT(*) AS n FROM events WHERE kind = ?1").get(MAINTAINABILITY_PASS_KIND)).toEqual({ n: 1 });
    landShip("web-b-b2", "web", first + DAY);
    expect(maintainabilityPass(db, listProjects(db), NOW - WEEK).filed.map((f) => [f.project, f.landed])).toEqual([["web", 1]]);
  });
});

/** A maintainability scout of web, as the weekly pass files it. */
function scout(): { project: ProjectRow; task: string } {
  landShip("web-a-a1", "web", NOW - DAY);
  return { project: getProject(db, "web")!, task: weekly(NOW).filed[0]!.task };
}

function entry(title: string, kind: string, where: string, words = "Fold it into the existing helper."): string {
  return [`### ${title}`, `Kind: ${kind}`, `Where: ${where}`, words].join("\n");
}

const REPORT = (fixes: string) => `# Report\n\n## Short answer\nTwo handlers repeat one bug.\n\n## Measures\nweb/server.ts 1200 lines (+300)\n\n## ${FIXES_HEADING}\n${fixes}\n\n## Not filed\nNothing.\n`;

describe("the scout's fixes become ships", () => {
  test(`ranked by kind, then the report's order; at most ${MAINTAINABILITY_MAX_SHIPS} filed as independent approved fix ships; the rest kept in the report with the reason`, () => {
    const { project, task } = scout();
    const report = REPORT(
      [
        entry("Split the giant server module", "complexity", "src/server.ts:10"),
        entry("Fold parseRow into parseRecord", "duplication", "src/rows.ts:40, src/records.ts:12"),
        entry("The retry option nobody sets", "option", "src/config.ts:88"),
        entry("Every handler forgets the tenant check", "pattern", "src/handlers/a.ts:20, src/handlers/b.ts:31"),
        entry("A bad kind", "style", "src/a.ts:1"),
        entry("No place", "dead code", "somewhere in src"),
        "### No words\nKind: dead code\nWhere: src/old.ts:5",
      ].join("\n\n"),
    );
    const filed = tx(db, () => fileFixes(db, { project, scoutTask: task, runId: "r-scout", report, now: NOW + DAY }))!;
    const phases = db.query("SELECT title, workflow, blocked_by, body FROM plan_phases WHERE plan_id = ?1 ORDER BY phase_no").all(filed.plan!) as { title: string; workflow: string; blocked_by: string; body: string }[];
    expect(phases.map((p) => [p.title, p.workflow, p.blocked_by])).toEqual([
      ["Every handler forgets the tenant check", "fix", "[]"],
      ["Fold parseRow into parseRecord", "fix", "[]"],
      ["Split the giant server module", "fix", "[]"],
    ]);
    expect(phases[0]!.body).toContain(`Filed by the weekly maintainability scout ${task}`);
    expect(phases[0]!.body).toContain("Maintainability fix: pattern in src/handlers/a.ts");
    expect(filed.refused).toEqual([
      { title: "A bad kind", why: "Kind: must be one of pattern, duplication, dead code, complexity, option" },
      { title: "No place", why: "no Where: line with a file:line" },
      { title: "No words", why: "no words under the title" },
      { title: "The retry option nobody sets", why: `over ${MAINTAINABILITY_MAX_SHIPS} fixes from one report; kept in the report` },
    ]);
    expect(db.query("SELECT state, filed_by FROM plans WHERE id = ?1").get(filed.plan)).toEqual({ state: "approved", filed_by: `maintainability scout (${task})` });
    for (const ship of filed.ships) expect(db.query("SELECT kind, workflow, auto FROM task_policy WHERE task_id = ?1").get(ship)).toEqual({ kind: "ship", workflow: "fix", auto: 1 });
    const event = db.query("SELECT task_id, payload FROM events WHERE kind = ?1").get(MAINTAINABILITY_FIXES_KIND) as { task_id: string; payload: string };
    expect(event.task_id).toBe(task);
    expect(JSON.parse(event.payload)).toMatchObject({ project: "web", plan: filed.plan, ships: filed.ships });
    expect(filedNote(filed, "fix")).toStartWith(`; 3 fixes filed as ships (${filed.plan}), 4 refused: A bad kind: Kind: must be one of`);
  });

  test("it doesn't double-file: a fix an open task covers (same kind and file, or the same words) is skipped, so is a repeat in one report; an ended task covers nothing", () => {
    const { project, task } = scout();
    seedTask("web-tenant-f6", "web", "running", "Add the tenant check to every handler");
    seedTask("web-old-g7", "web", "landed", "Fold parseRow into parseRecord");
    seedTask("web-dropped-h8", "web", null, "Delete the unused export helpers");
    tx(db, () => db.query("INSERT INTO drops (task_id, title, reason, dropped_by, dropped_at) VALUES ('web-dropped-h8', 'Delete the unused export helpers', 'stale', 'leader', ?1)").run(NOW));
    const first = tx(db, () =>
      fileFixes(db, {
        project,
        scoutTask: task,
        runId: "r-scout",
        report: REPORT([entry("Handlers forget the tenant check", "pattern", "src/handlers/c.ts:9"), entry("Fold parseRow into parseRecord", "duplication", "src/rows.ts:40"), entry("Delete the unused export helpers", "dead code", "src/util.ts:3")].join("\n\n")),
        now: NOW + DAY,
      }),
    )!;
    expect(first.ships).toHaveLength(2);
    expect(first.refused).toEqual([{ title: "Handlers forget the tenant check", why: "open task web-tenant-f6 covers it" }]);
    // Next week's scout reports the same duplication in other words: the filed ship is still open.
    const next = tx(db, () =>
      fileFixes(db, {
        project,
        scoutTask: task,
        runId: "r-scout-2",
        report: REPORT([entry("Merge the two row parsers", "duplication", "src/rows.ts:52"), entry("Inline the size option", "option", "src/size.ts:4"), entry("Drop the size setting", "option", "src/size.ts:9")].join("\n\n")),
        now: NOW + WEEK,
      }),
    )!;
    expect(next.ships).toHaveLength(1);
    expect(next.refused).toEqual([
      { title: "Merge the two row parsers", why: `open task ${first.ships[0]} covers it` },
      { title: "Drop the size setting", why: 'its entry "Inline the size option" covers it' },
    ]);
  });

  test("a project opted out while its scout was open gets no fix ships: every entry stays in the report with the reason", () => {
    const { task } = scout();
    tx(db, () => db.query("UPDATE projects SET maintainability_scout = 0 WHERE id = 'web'").run());
    const plans = db.query("SELECT COUNT(*) AS n FROM plans").get();
    const report = REPORT([entry("Fold parseRow into parseRecord", "duplication", "src/rows.ts:40"), entry("A bad kind", "style", "src/a.ts:1")].join("\n\n"));
    const filed = tx(db, () => fileFixes(db, { project: getProject(db, "web")!, scoutTask: task, runId: "r-scout", report, now: NOW + DAY }))!;
    expect(filed).toEqual({
      plan: null,
      ships: [],
      refused: [
        { title: "Fold parseRow into parseRecord", why: "not opted in (flowryn project set web --maintainability-scout on)" },
        { title: "A bad kind", why: "Kind: must be one of pattern, duplication, dead code, complexity, option" },
      ],
    });
    expect(db.query("SELECT COUNT(*) AS n FROM plans").get()).toEqual(plans);
  });

  test("no fixes section files nothing and records nothing; Where: keeps each file:line once", () => {
    const { project, task } = scout();
    expect(tx(db, () => fileFixes(db, { project, scoutTask: task, runId: "r-scout", report: "# Report\n\n## Short answer\nClean week.\n", now: NOW + DAY }))).toBeNull();
    expect(db.query("SELECT COUNT(*) AS n FROM events WHERE kind = ?1").get(MAINTAINABILITY_FIXES_KIND)).toEqual({ n: 0 });
    expect(parseFixes(REPORT(entry("A", "Duplication", "`src/a.ts:1`, src/a.ts:1 and src/b_c.go:22")))).toEqual([{ title: "A", kind: "duplication", where: ["src/a.ts:1", "src/b_c.go:22"], body: "Kind: Duplication\nWhere: `src/a.ts:1`, src/a.ts:1 and src/b_c.go:22\nFold it into the existing helper." }]);
  });
});

// --- the weekly verify-skill refresh (src/leader/verify-skill.ts), on the same weekly pass ---------------------

function giveVerifySkill(project: string): void {
  const skill = join(h.home, project, ".claude", "skills", `verify-${project}`);
  mkdirSync(join(skill, "features"), { recursive: true });
  writeFileSync(join(skill, "SKILL.md"), `# Verify ${project}\n`);
}

/** The weekly corrections pass at `at`, and the verify-skill pass upkeep runs after it; `checkout` is the running Flowryn's own. */
function refreshWeek(at: number, checkout?: string | null, projects: ProjectRow[] = listProjects(db)): VerifySkillPass {
  tx(db, () => appendEvent(db, { source: "daemon", kind: CORRECTIONS_PASS_KIND, payload: {}, ts: at }));
  return verifySkillPass(db, projects, at, checkout);
}

describe("the weekly pass files a verify-skill refresh per project with a verify skill", () => {
  test("one approved fix ship for a code project with a skill that landed a ship; none without a skill, none for a quiet or notes project; one event", () => {
    giveVerifySkill("web");
    giveVerifySkill("quiet");
    giveVerifySkill("notes");
    landShip("web-a-a1", "web", NOW - DAY);
    landShip("api-c-c3", "api", NOW - DAY); // no verify skill
    landShip("notes-d-d4", "notes", NOW - DAY);
    landShip("quiet-e-e5", "quiet", NOW - 9 * DAY);
    const pass = refreshWeek(NOW);
    expect(pass.filed.map((f) => [f.project, f.skills])).toEqual([["web", [".claude/skills/verify-web/SKILL.md"]]]);
    expect(pass.skipped).toEqual([]);
    const task = pass.filed[0]!.task;
    expect(db.query("SELECT kind, workflow FROM task_policy WHERE task_id = ?1").get(task)).toEqual({ kind: "ship", workflow: "fix" });
    expect(db.query("SELECT state, filed_by FROM plans WHERE id = ?1").get(pass.filed[0]!.plan)).toEqual({ state: "approved", filed_by: VERIFY_SKILL_FILER });
    const brief = (db.query("SELECT body FROM plan_phases WHERE task_id = ?1").get(task) as { body: string }).body;
    expect(brief).toContain("(.claude/skills/verify-web/)");
    expect(brief).toContain("Change only files under .claude/skills/verify-*/");
    expect(brief).toContain("clean");
    expect(brief).toContain("blocked");
    expect(verifySkillTaskKind(db, task)).toBe("refresh");
    expect(verifySkillTaskKind(db, "web-a-a1")).toBeNull();
    expect(db.query("SELECT COUNT(*) AS n FROM events WHERE kind = ?1").get(VERIFY_SKILL_PASS_KIND)).toEqual({ n: 1 });
  });

  test("a week whose only landed ship is the last refresh files nothing: a refresh's own commit is not landed work", () => {
    giveVerifySkill("web");
    landShip("web-a-a1", "web", NOW - DAY);
    const first = refreshWeek(NOW).filed[0]!.task;
    tx(db, () => {
      db.query(
        `INSERT INTO runs (id, task_id, harness, harness_version, state, liveness, workflow, stage, worktree_path, branch, base_sha, token_hash, started_at, updated_at)
         VALUES (?1, ?2, 'claude', '2.1.281', 'cleaned', 'gone', 'fix', 'build', '/tmp/wt', 'fm/x', 'abc123', 'h', ?3, ?3)`,
      ).run(`r-${first}`, first, NOW + DAY);
      appendEvent(db, { source: "daemon", kind: "run.landed", runId: `r-${first}`, taskId: first, payload: { how: "merge" }, ts: NOW + 2 * DAY });
    });
    expect(refreshWeek(NOW + WEEK)).toMatchObject({ filed: [], skipped: [] });
    landShip("web-b-b2", "web", NOW + WEEK + DAY);
    expect(refreshWeek(NOW + 2 * WEEK).filed.map((f) => f.project)).toEqual(["web"]);
  });

  test("never two open at once; the first weekly pass ever files nothing", () => {
    giveVerifySkill("web");
    landShip("web-a-a1", "web", NOW - 2 * WEEK - DAY);
    expect(refreshWeek(NOW - 2 * WEEK).filed).toEqual([]);
    landShip("web-b-b2", "web", NOW - DAY);
    const first = refreshWeek(NOW).filed[0]!;
    landShip("web-c-c3", "web", NOW + WEEK - DAY);
    const second = refreshWeek(NOW + WEEK);
    expect(second.filed).toEqual([]);
    expect(second.skipped).toEqual([{ project: "web", why: `${first.task}, the last verify-skill refresh, is still open` }]);
  });
});

// --- the weekly verify-skill write (src/leader/verify-skill.ts), on the same weekly pass ------------------------

function addProject(id: string, kind: "code" | "notes" = "code"): string {
  const path = join(h.home, id);
  mkdirSync(path, { recursive: true });
  tx(db, () => db.query("INSERT INTO projects (id, repo_url, path, default_branch, delivery_mode, workflow, kind) VALUES (?1, ?2, ?3, 'main', 'local-only', 'fix', ?4)").run(id, `https://example.test/${id}.git`, path, kind));
  return path;
}

/** `count` ships of `project` landed in the week before `until`. */
function landShips(project: string, count: number, until: number = NOW): void {
  const week = (until - NOW) / WEEK;
  for (let i = 1; i <= count; i++) landShip(`${project}-${week}w${i}-x${i}`, project, until - i * 3_600_000);
}

function landTask(task: string, at: number): void {
  tx(db, () => {
    db.query(
      `INSERT INTO runs (id, task_id, harness, harness_version, state, liveness, workflow, stage, worktree_path, branch, base_sha, token_hash, started_at, updated_at)
       VALUES (?1, ?2, 'claude', '2.1.281', 'cleaned', 'gone', 'fix', 'build', '/tmp/wt', 'fm/x', 'abc123', 'h', ?3, ?3)`,
    ).run(`r-${task}`, task, at);
    appendEvent(db, { source: "daemon", kind: "run.landed", runId: `r-${task}`, taskId: task, payload: { how: "merge" }, ts: at });
  });
}

/** An earlier approved verify-skill plan for `project` by `filedBy`, with its one task. */
function earlierPlan(project: string, filedBy: string, at: number): { plan: string; task: string } {
  const row = getProject(db, project)!;
  const title = `Verify skill (${project}, earlier)`;
  const plan = tx(db, () => recordPlan(db, { project: row, title, phases: [{ title, body: "earlier", workflow: "fix", harness: null, after: null }], sourceTask: null, gateId: null, workflow: "fix", filedBy, state: "approved", now: at }));
  return { plan: plan.id, task: plan.phases[0]!.task_id };
}

const writes = (pass: VerifySkillPass): string[] => pass.filed.filter((f) => f.kind === "write").map((f) => f.project);

describe("the weekly pass files one verify-skill write for the busiest project without a skill", () => {
  test("a busy project without a skill gets one approved fix write beside the refreshes, in the one event", () => {
    giveVerifySkill("web");
    landShips("api", 3);
    landShip("web-a-a1", "web", NOW - DAY);
    const pass = refreshWeek(NOW);
    expect(pass.filed.map((f) => [f.project, f.kind])).toEqual([["web", "refresh"], ["api", "write"]]);
    const write = pass.filed[1]!;
    expect(write).toMatchObject({ project: "api", kind: "write", skills: [] });
    expect(db.query("SELECT title, state, filed_by FROM plans WHERE id = ?1").get(write.plan)).toEqual({ title: "Write a verify skill (api, week to 2026-12-01)", state: "approved", filed_by: VERIFY_SKILL_WRITER });
    expect(db.query("SELECT kind, workflow FROM task_policy WHERE task_id = ?1").get(write.task)).toEqual({ kind: "ship", workflow: "fix" });
    expect(db.query("SELECT COUNT(*) AS n FROM plan_phases WHERE plan_id = ?1").get(write.plan)).toEqual({ n: 1 });
    const events = db.query("SELECT payload FROM events WHERE kind = ?1").all(VERIFY_SKILL_PASS_KIND) as { payload: string }[];
    expect(events).toHaveLength(1);
    expect((JSON.parse(events[0]!.payload) as VerifySkillPass).filed.map((f) => f.kind)).toEqual(["refresh", "write"]);
  });

  test("only the busiest candidate is filed, ties by id; one landed ship is not enough", () => {
    addProject("box");
    addProject("cli");
    landShips("box", 3);
    landShips("api", 3);
    landShips("cli", 2);
    expect(writes(refreshWeek(NOW))).toEqual(["api"]);
  });

  test("a project with a single landed ship gets no write", () => {
    addProject("solo");
    landShips("solo", 1);
    expect(refreshWeek(NOW).filed).toEqual([]);
  });

  test("a notes project, a removed project and a project with a skill get no write", () => {
    addProject("gone");
    giveVerifySkill("web");
    landShips("notes", 3);
    landShips("gone", 3);
    landShips("web", 3);
    tx(db, () => db.query("UPDATE projects SET removed_at = ?1 WHERE id = 'gone'").run(NOW - DAY));
    const pass = refreshWeek(NOW, undefined, listProjects(db, { removed: true }));
    expect(pass.filed.map((f) => [f.project, f.kind])).toEqual([["web", "refresh"]]);
  });

  test("any earlier write for a project excludes it for good, open, landed or dropped; the next candidate is filed", () => {
    addProject("box");
    landShips("api", 3);
    landShips("box", 2);
    const open = earlierPlan("api", VERIFY_SKILL_WRITER, NOW - 3 * WEEK);
    expect(writes(refreshWeek(NOW))).toEqual(["box"]);

    landTask(open.task, NOW + DAY);
    landShips("api", 3, NOW + WEEK);
    expect(writes(refreshWeek(NOW + WEEK))).toEqual([]);

    tx(db, () => db.query("UPDATE plans SET state = 'dropped' WHERE id = ?1").run(open.plan));
    landShips("api", 3, NOW + 2 * WEEK);
    expect(writes(refreshWeek(NOW + 2 * WEEK))).toEqual([]);
  });

  test("a landed refresh or write is not landed work: one ship and a refresh file no write, a landed write files no refresh", () => {
    landShip("api-a-a1", "api", NOW - DAY);
    const refresh = earlierPlan("api", VERIFY_SKILL_FILER, NOW - 3 * WEEK);
    landTask(refresh.task, NOW - 2 * DAY);
    expect(refreshWeek(NOW).filed).toEqual([]);
    const write = earlierPlan("web", VERIFY_SKILL_WRITER, NOW - 3 * WEEK);
    giveVerifySkill("web");
    landTask(write.task, NOW + DAY);
    expect(refreshWeek(NOW + WEEK).filed).toEqual([]);
    expect([verifySkillTaskKind(db, refresh.task), verifySkillTaskKind(db, write.task), verifySkillTaskKind(db, "api-a-a1")]).toEqual(["refresh", "write", null]);
  });

  test("Flowryn's own checkout is never a candidate, however busy; the next candidate is filed", () => {
    const fl = addProject("fl");
    addProject("box");
    landShips("fl", 4);
    landShips("box", 2);
    expect(writes(refreshWeek(NOW, fl))).toEqual(["box"]);
  });

  test("with no checkout known, the busiest project is filed even if it is Flowryn", () => {
    addProject("fl");
    landShips("fl", 4);
    expect(writes(refreshWeek(NOW, null))).toEqual(["fl"]);
  });

  test("the first weekly pass ever files nothing", () => {
    landShips("api", 3, NOW - WEEK);
    expect(refreshWeek(NOW - WEEK).filed).toEqual([]);
  });

  test("the write brief carries the skill's shape, Flowryn's worker rules, the live proof and the no-surface ending", () => {
    landShips("api", 2);
    const task = refreshWeek(NOW).filed[0]!.task;
    const brief = (db.query("SELECT body FROM plan_phases WHERE task_id = ?1").get(task) as { body: string }).body;
    for (const words of ["No surface:", "127.0.0.1", "8082", "8081", "flowryn.run=$FLOWRYN_RUN", "$TMPDIR", "Launch", "Doctor", "Drive", "Evidence", "Cleanup", "features/README.md", "CLAUDE.md", "2 ships landed since 2026-11-24 with no skill to check them: api-0w2-x2, api-0w1-x1."]) {
      expect(brief).toContain(words);
    }
    expect(brief.split("\n").some((line) => line.includes("&&") && line.includes("eval") && line.includes("export"))).toBe(true);
    expect(brief).not.toContain("\u2014");
    expect(verifySkillTaskKind(db, task)).toBe("write");
  });
});

/** A run whose branch, off a main holding `baseFiles` (a.txt among them), commits `files` (path to content). */
function branchRun(task: string, files: Record<string, string>, baseFiles: Record<string, string> = {}): RunWithPolicy {
  const repo = join(h.home, "repo");
  mkdirSync(repo, { recursive: true });
  sh(repo, ["init", "-q", "-b", "main"]);
  for (const [path, content] of Object.entries({ "a.txt": "one\n", ...baseFiles })) writeFileSync(join(repo, path), content);
  sh(repo, ["add", "."]);
  sh(repo, ["commit", "-q", "-m", "one"]);
  sh(repo, ["checkout", "-q", "-b", "refresh"]);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(repo, path, ".."), { recursive: true });
    writeFileSync(join(repo, path), content);
  }
  sh(repo, ["add", "."]);
  sh(repo, ["commit", "-q", "-m", "refresh"]);
  return { task_id: task, worktree_path: repo } as RunWithPolicy;
}

/** A refresh run whose branch, off a one-commit main, changes `paths`. */
function refreshRun(paths: string[], task: string): RunWithPolicy {
  return branchRun(task, Object.fromEntries(paths.map((path) => [path, "changed\n"])));
}

describe("a refresh's delivery changes only its skill", () => {
  const git = gitRunner("git", 10_000, GIT_ENV);

  test("a branch that merged origin's main past a stale local main still passes: main's own work is not the branch's", async () => {
    giveVerifySkill("web");
    landShip("web-a-a1", "web", NOW - DAY);
    const task = refreshWeek(NOW).filed[0]!.task;
    const run = refreshRun([".claude/skills/verify-web/features/inventory.md"], task);
    const repo = run.worktree_path;
    sh(repo, ["checkout", "-q", "-b", "upstream", "main"]);
    writeFileSync(join(repo, "product.ts"), "landed on origin\n");
    sh(repo, ["add", "."]);
    sh(repo, ["commit", "-q", "-m", "product"]);
    sh(repo, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
    sh(repo, ["checkout", "-q", "refresh"]);
    sh(repo, ["merge", "-q", "--no-edit", "origin/main"]);
    await expect(requireVerifySkillOnly(db, git, run, "main")).resolves.toBeUndefined();
    sh(repo, ["update-ref", "refs/heads/main", "refs/remotes/origin/main"]);
    sh(repo, ["update-ref", "-d", "refs/remotes/origin/main"]);
    await expect(requireVerifySkillOnly(db, git, run, "main")).resolves.toBeUndefined();
  });

  test("a branch changing only .claude/skills/verify-<name>/ passes; one also changing product code is refused, naming it; any other task is never checked", async () => {
    giveVerifySkill("web");
    landShip("web-a-a1", "web", NOW - DAY);
    const task = refreshWeek(NOW).filed[0]!.task;
    await expect(requireVerifySkillOnly(db, git, refreshRun([".claude/skills/verify-web/features/inventory.md"], task), "main")).resolves.toBeUndefined();
    rmSync(join(h.home, "repo"), { recursive: true, force: true });
    const wide = refreshRun([".claude/skills/verify-web/SKILL.md", "src/app.ts", ".claude/skills/other/SKILL.md"], task);
    const refused = await requireVerifySkillOnly(db, git, wide, "main").catch((e: unknown) => e as FlowrynError);
    expect(refused).toBeInstanceOf(FlowrynError);
    expect((refused as FlowrynError).code).toBe("verify_skill_scope");
    expect((refused as FlowrynError).message).toContain(".claude/skills/other/SKILL.md, src/app.ts");
    await expect(requireVerifySkillOnly(db, git, { ...wide, task_id: "web-a-a1" }, "main")).resolves.toBeUndefined();
  });
});

/** `n` distinct added lines. */
const lines = (n: number): string => Array.from({ length: n }, (_, i) => `pointer ${i}\n`).join("");

/** Files a write task for api, the busiest project without a skill, and returns its task id. */
function writeTask(): string {
  landShips("api", 2);
  return refreshWeek(NOW).filed[0]!.task;
}

describe("a write's delivery may add its pointer line", () => {
  const git = gitRunner("git", 10_000, GIT_ENV);
  const SKILL = ".claude/skills/verify-api/SKILL.md";

  async function deliver(run: RunWithPolicy): Promise<FlowrynError | undefined> {
    return requireVerifySkillOnly(db, git, run, "main").then(
      () => undefined,
      (e: unknown) => e as FlowrynError,
    );
  }

  test("the skill plus up to 3 added lines across the root CLAUDE.md and AGENTS.md passes, a new CLAUDE.md included", async () => {
    const task = writeTask();
    expect(await deliver(branchRun(task, { [SKILL]: "x\n", "CLAUDE.md": `kept\n${lines(1)}` }, { "CLAUDE.md": "kept\n" }))).toBeUndefined();
    rmSync(join(h.home, "repo"), { recursive: true, force: true });
    expect(await deliver(branchRun(task, { [SKILL]: "x\n", "CLAUDE.md": `kept\n${lines(2)}`, "AGENTS.md": `kept\n${lines(1)}` }, { "CLAUDE.md": "kept\n", "AGENTS.md": "kept\n" }))).toBeUndefined();
    rmSync(join(h.home, "repo"), { recursive: true, force: true });
    expect(await deliver(branchRun(task, { [SKILL]: "x\n", "CLAUDE.md": lines(1) }))).toBeUndefined();
  });

  test("a pointer line appended to a CLAUDE.md with no final newline passes, a changed line in it is refused", async () => {
    const task = writeTask();
    expect(await deliver(branchRun(task, { [SKILL]: "x\n", "CLAUDE.md": "kept\npointer\n" }, { "CLAUDE.md": "kept" }))).toBeUndefined();
    rmSync(join(h.home, "repo"), { recursive: true, force: true });
    const refused = await deliver(branchRun(task, { [SKILL]: "x\n", "CLAUDE.md": "changed\n" }, { "CLAUDE.md": "kept" }));
    expect(refused!.code).toBe("verify_skill_scope");
    expect(refused!.message).toContain("CLAUDE.md");
  });

  test("4 added lines in total, a changed line, an emptied pointer file or a nested CLAUDE.md is refused, naming the pointer file", async () => {
    const task = writeTask();
    const base = { "CLAUDE.md": "kept\n", "AGENTS.md": "kept\n" };
    const cases: [Record<string, string>, string][] = [
      [{ "CLAUDE.md": `kept\n${lines(3)}`, "AGENTS.md": `kept\n${lines(1)}` }, "CLAUDE.md"],
      [{ "CLAUDE.md": "changed\n" }, "CLAUDE.md"],
      [{ "AGENTS.md": "" }, "AGENTS.md"],
      [{ "docs/CLAUDE.md": lines(1) }, "docs/CLAUDE.md"],
    ];
    for (const [files, named] of cases) {
      rmSync(join(h.home, "repo"), { recursive: true, force: true });
      const refused = await deliver(branchRun(task, { [SKILL]: "x\n", ...files }, { ...base }));
      expect(refused).toBeInstanceOf(FlowrynError);
      expect(refused!.code).toBe("verify_skill_scope");
      expect(refused!.message).toContain(named);
    }
  });

  test("product code is refused for a write as for a refresh, and a refresh may not add a line to CLAUDE.md", async () => {
    const write = writeTask();
    const wide = await deliver(branchRun(write, { [SKILL]: "x\n", "CLAUDE.md": lines(1), "src/app.ts": "x\n" }));
    expect(wide!.code).toBe("verify_skill_scope");
    expect(wide!.message).toContain("src/app.ts");
    expect(wide!.help).toContain("at most 3 added lines in the root CLAUDE.md or AGENTS.md");
    rmSync(join(h.home, "repo"), { recursive: true, force: true });
    giveVerifySkill("web");
    landShip("web-a-a1", "web", NOW + WEEK - DAY);
    const refresh = refreshWeek(NOW + WEEK).filed.find((f) => f.kind === "refresh")!.task;
    const refused = await deliver(branchRun(refresh, { ".claude/skills/verify-web/SKILL.md": "x\n", "CLAUDE.md": lines(1) }));
    expect(refused!.code).toBe("verify_skill_scope");
    expect(refused!.message).toContain("CLAUDE.md");
  });
});

/** A running run of `task` (a task_policy row first), as the worker's report finds it. */
function liveRunOf(task: string): RunRow {
  tx(db, () => {
    db.query("INSERT OR IGNORE INTO task_policy (task_id, project_id, kind, delivery_mode, yolo, workflow, created_at) VALUES (?1, 'api', 'ship', 'local-only', 0, 'fix', ?2)").run(task, NOW);
    db.query(
      `INSERT INTO runs (id, task_id, harness, harness_version, state, liveness, workflow, stage, worktree_path, branch, base_sha, token_hash, started_at, updated_at)
       VALUES (?1, ?2, 'claude', '2.1.281', 'running', 'busy', 'fix', 'build', '/tmp/wt', 'fm/x', 'abc123', 'h', ?3, ?3)`,
    ).run(`live-${task}`, task, NOW);
  });
  return getRun(db, `live-${task}`)!;
}

const cancelsOf = (run: RunRow): { reason: string; requested_by: string }[] => db.query("SELECT reason, requested_by FROM operations WHERE run_id = ?1 AND kind = 'cancel'").all(run.id) as { reason: string; requested_by: string }[];
const noSurfaceEvents = (run: RunRow): number => (db.query("SELECT COUNT(*) AS n FROM events WHERE kind = ?1 AND run_id = ?2").get(VERIFY_SKILL_NO_SURFACE_KIND, run.id) as { n: number }).n;

const close = (run: RunRow, status: string, body: string): boolean => tx(db, () => closeNoSurfaceWrite(db, run, status, body, NOW));

describe("a write that finds nothing to drive closes itself", () => {
  test("a blank first line then the marker counts: one stop-cancel with the marker line as its reason, one event; a second report adds neither", () => {
    const run = liveRunOf(earlierPlan("api", VERIFY_SKILL_WRITER, NOW).task);
    expect(close(run, "blocked", "\nNo surface: Ansible roles only\nmake lint")).toBe(true);
    expect(cancelsOf(run)).toEqual([{ reason: "No surface: Ansible roles only", requested_by: "daemon" }]);
    expect(noSurfaceEvents(run)).toBe(1);
    const event = db.query("SELECT payload FROM events WHERE kind = ?1").get(VERIFY_SKILL_NO_SURFACE_KIND) as { payload: string };
    expect(JSON.parse(event.payload)).toEqual({ task: run.task_id, run: run.id, reason: "No surface: Ansible roles only" });
    expect(close(run, "blocked", "No surface: Ansible roles only again")).toBe(true);
    expect(cancelsOf(run)).toHaveLength(1);
    expect(noSurfaceEvents(run)).toBe(1);
  });

  test("near-misses change nothing: lower case, the marker on line 2, status failed, a refresh, an ordinary task", () => {
    const write = liveRunOf(earlierPlan("api", VERIFY_SKILL_WRITER, NOW).task);
    expect(close(write, "blocked", "no surface: x")).toBe(false);
    expect(close(write, "blocked", "Checked.\nNo surface: x")).toBe(false);
    expect(close(write, "failed", "No surface: x")).toBe(false);
    expect(close(write, "blocked", "")).toBe(false);
    const refresh = liveRunOf(earlierPlan("api", VERIFY_SKILL_FILER, NOW).task);
    expect(close(refresh, "blocked", "No surface: x")).toBe(false);
    const ordinary = liveRunOf("api-ordinary-t1");
    expect(close(ordinary, "blocked", `${NO_SURFACE_MARKER} x`)).toBe(false);
    for (const run of [write, refresh, ordinary]) {
      expect(cancelsOf(run)).toEqual([]);
      expect(noSurfaceEvents(run)).toBe(0);
    }
  });
});
