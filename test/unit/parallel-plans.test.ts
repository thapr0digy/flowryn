import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrate, openDb, tx, type Db } from "../../src/db/db.ts";
import { writeSnapshot } from "../../src/journal/snapshot.ts";
import { planView } from "../../src/lifecycle/dispatch.ts";
import { parsePlan, pendingPlanLine, recordPlan, unguardedHint } from "../../src/lifecycle/plans.ts";
import type { ProjectRow } from "../../src/lifecycle/projects.ts";
import { queuedTask } from "../../src/lifecycle/queue-view.ts";
import { phaseReadiness, touchConflict } from "../../src/lifecycle/stacks.ts";
import { checkGlob, globsOverlap, parseTouches, touchesOverlap } from "../../src/lifecycle/touches.ts";

/**
 * Parallel plan phases (docs/notes/2026-11-29-phase-parallel-plan-8v.md):
 * after: none, the design plan's numbering, touches: globs and their overlap,
 * the overlap wait in phaseReadiness, the graph in show and the filing hint.
 * The flow through a daemon is test/integration/after.test.ts.
 */

describe("touches globs", () => {
  test("assumption: glob overlap is exact for *, ? and **, and a plain path covers its subtree", () => {
    const cases: [string, string, boolean][] = [
      ["src/a/**", "src/a/b.ts", true],
      ["src/a/**", "src/b/**", false],
      ["src/*.ts", "src/x.ts", true],
      ["src/*.ts", "src/x/y.ts", false],
      ["src/*.ts", "src/x.ts/y.ts", true], // a glob covers what is under what it names
      ["src/*.ts", "src/x.md", false],
      ["src/db", "src/db/schema.ts", true],
      ["src/db", "src/dbx/a.ts", false],
      ["**/*.md", "docs/a.md", true],
      ["**/*.md", "docs/a.ts", true], // docs/a.ts could be a directory holding x.md
      ["a/*/c", "a/b/*", true],
      ["*.ts", "*.md", false],
      ["src/a?.ts", "src/ab.ts", true],
      ["src/a?.ts", "src/abc.ts", false],
      ["src/**/test/*.ts", "src/lib/x/test/y.ts", true],
      ["src/**/test/*.ts", "docs/test/y.ts", false],
      ["src/lifecycle/plans.ts", "src/lifecycle/stacks.ts", false],
    ];
    for (const [a, b, want] of cases) {
      expect(`${a} ~ ${b}: ${globsOverlap(a, b)}`).toBe(`${a} ~ ${b}: ${want}`);
      expect(`${b} ~ ${a}: ${globsOverlap(b, a)}`).toBe(`${b} ~ ${a}: ${want}`);
    }
    expect(touchesOverlap(["docs/**", "src/api/**"], ["src/ui/**", "src/api/cart.ts"])).toEqual(["src/api/**", "src/api/cart.ts"]);
    expect(touchesOverlap(["docs/**"], ["src/**"])).toBeNull();
  });

  test("a glob is normalised, and an empty, absolute, escaping or unsupported one is refused, naming the phase", () => {
    expect(checkGlob("./src//db/", "plan phase \"A\"")).toBe("src/db");
    for (const [glob, why] of [
      ["/etc/passwd", "absolute"],
      ["src/../x", "names . or .."],
      ["src/{a,b}", "does not support"],
      ["src/[ab].ts", "does not support"],
      ["src\\a", "does not support"],
      ["src/a**", "inside a segment"],
      ["x".repeat(201), "over 200"],
    ] as const) {
      expect(() => checkGlob(glob, 'plan phase "A"')).toThrow(why);
      expect(() => checkGlob(glob, 'plan phase "A"')).toThrow('plan phase "A"');
    }
    expect(parseTouches("src/a, src/b src/a", "w")).toEqual(["src/a", "src/b"]);
    expect(() => parseTouches(Array.from({ length: 21 }, (_, i) => `d${i}`).join(","), "w")).toThrow("at most 20");
  });
});

describe("plan text", () => {
  test("after: none waits for no phase; touches: lines parse; a touches: line before the first ## is the design task's", () => {
    const plan = parsePlan("touches: src/design/**\n## Phase 2: API\nafter: none\ntouches: src/api/**, src/db/schema.ts\nBuild it.\n## Phase 3: Page\nAFTER: None\nThe page.");
    expect(plan.sourceTouches).toEqual(["src/design/**"]);
    expect(plan.phases.map((p) => [p.after, p.touches, p.body])).toEqual([
      [[], ["src/api/**", "src/db/schema.ts"], "Build it."],
      [[], null, "The page."],
    ]);
  });

  test("after: none mixed with numbers, or a bad glob, is refused", () => {
    expect(() => parsePlan("## A\nafter: none, 1\nx")).toThrow("phase numbers");
    expect(() => parsePlan("## A\ntouches: /abs\nx")).toThrow('plan phase "A": touches');
  });
});

describe("parallel phases in the database", () => {
  let dir: string;
  let db: Db;
  const now = 9_000_000;
  const project: ProjectRow = { id: "p", repo_url: "https://github.com/acme/web", path: "/p", default_branch: "main", delivery_mode: "direct-PR", yolo: 0, priority: 2, harness: "claude", workflow: "fix", autonomy: "plan", kind: "code", maintainability_scout: 0 };

  function file(text: string, opts: { source?: string; blockedBy?: string[]; state?: "pending" | "approved"; gate?: string } = {}) {
    const parsed = parsePlan(text);
    return tx(db, () =>
      recordPlan(db, { project, title: "t", phases: parsed.phases, sourceTask: opts.source ?? null, sourceTouches: parsed.sourceTouches, blockedBy: opts.blockedBy, gateId: opts.gate ?? null, workflow: "fix", filedBy: "test", state: opts.state ?? "approved", now }),
    );
  }

  function deps(filed: ReturnType<typeof file>): string[][] {
    return filed.phases.map((p) => JSON.parse(p.blocked_by) as string[]);
  }

  function addRun(task: string, state: string): void {
    db.query("INSERT OR IGNORE INTO task_policy (task_id, project_id, kind, delivery_mode, yolo, workflow, created_at) VALUES (?1, 'p', 'ship', 'direct-PR', 0, 'fix', ?2)").run(task, now);
    db.query(
      `INSERT INTO runs (id, task_id, harness, harness_version, state, liveness, workflow, stage, worktree_path, branch, base_sha, token_hash, started_at, updated_at)
       VALUES (?1, ?2, 'claude', 'v', ?3, 'idle', 'fix', 'build', '/w', ?4, 's', ?1, ?5, ?5)`,
    ).run(`r-${task}`, task, state, `flowryn/${task}`, now);
  }

  function ready(task: string, planDeps: string[] = []) {
    return phaseReadiness(db, task, null, planDeps);
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "fw-parallel-"));
    db = openDb(join(dir, "flowryn.db"));
    migrate(db);
    db.query("INSERT INTO projects (id, repo_url, path, default_branch, delivery_mode) VALUES ('p', 'https://github.com/acme/web', '/p', 'main', 'direct-PR')").run();
  });

  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test("assumption: plan text with no new lines records exactly the blockers it did before", () => {
    const leader = file("## A\nx\n## B\ny\n## C\nafter: 1\nz", { blockedBy: ["ext-1"] });
    const [a, b] = leader.phases.map((p) => p.task_id);
    expect(deps(leader)).toEqual([["ext-1"], [a!], [a!]]);
    expect(leader.phases.map((p) => p.touches)).toEqual([null, null, null]);
    const design = file("## Phase 2: A\nx\n## Phase 3: B\ny", { source: "design-x1" });
    expect(deps(design)).toEqual([["design-x1"], [design.phases[0]!.task_id]]);
    expect(b).toBeDefined();
  });

  test("in a design's plan phase 1 is the design task and its first section phase 2; in a leader's plan phase 1 is the first section", () => {
    const design = file("## Phase 2: A\nx\n## Phase 3: B\nafter: 1\ny\n## Phase 4: C\nafter: 2, 3\nz", { source: "design-x1" });
    const [a, b] = design.phases.map((p) => p.task_id);
    expect(deps(design)).toEqual([["design-x1"], ["design-x1"], [a!, b!]]);
    expect(() => file("## Phase 2: A\nafter: 2\nx", { source: "design-x2" })).toThrow("phase 1 is the design task");
    const leader = file("## A\nx\n## B\nafter: 1\ny");
    expect(deps(leader)).toEqual([[], [leader.phases[0]!.task_id]]);
    expect(() => file("## A\nx\n## B\nafter: 2\ny")).toThrow("not an earlier phase");
    const refusal = (() => {
      try {
        file("## A\nx\n## B\nafter: 5\ny");
      } catch (error) {
        return (error as Error).message;
      }
      return null;
    })();
    expect(refusal).toBe('plan phase "B": after names phase 5, which is not an earlier phase');
  });

  test("after: none waits for no phase of the plan, but keeps the blockers the plan was filed behind", () => {
    expect(deps(file("## Phase 2: A\nafter: none\nx", { source: "design-x1" }))).toEqual([[]]);
    expect(deps(file("## A\nx\n## B\nafter: none\ny", { blockedBy: ["ext-1"] }))).toEqual([["ext-1"], ["ext-1"]]);
  });

  test("a touches: line before the first ## needs a design task", () => {
    expect(() => file("touches: src/**\n## A\nx")).toThrow("has no design task");
    file("touches: src/**\n## A\nx", { source: "design-x1" });
    expect(db.query("SELECT source_touches FROM plans WHERE source_task = 'design-x1'").get()).toEqual({ source_touches: '["src/**"]' });
  });

  test("a phase waits while a live phase of its plan touches overlapping files, and starts once that one lands or ends", () => {
    const plan = file("## API\nafter: none\ntouches: src/api/**\nx\n## API docs\nafter: none\ntouches: src/api/README.md\ny\n## Page\nafter: none\ntouches: src/ui/**\nz\n## Loose\nafter: none\nw");
    const [api, docs, page, loose] = plan.phases.map((p) => p.task_id);
    for (const t of [api!, docs!, page!, loose!]) expect(ready(t)).toEqual({ ready: true, stack: null });
    tx(db, () => addRun(api!, "running"));
    expect(ready(docs!)).toEqual({ ready: false, waiting: [api!], why: `touches src/api/README.md, which overlaps src/api/** of ${api}`, overlap: ["src/api/README.md", "src/api/**"] });
    expect(ready(page!)).toEqual({ ready: true, stack: null });
    // A side that declares nothing is never checked.
    expect(ready(loose!)).toEqual({ ready: true, stack: null });
    for (const state of ["ready", "validating", "launching"]) {
      db.query("UPDATE runs SET state = ?2 WHERE task_id = ?1").run(api!, state);
      expect(ready(docs!).ready).toBe(false);
    }
    for (const state of ["landed", "cleaned", "failed", "cancelled"]) {
      db.query("UPDATE runs SET state = ?2 WHERE task_id = ?1").run(api!, state);
      expect(ready(docs!)).toEqual({ ready: true, stack: null });
    }
  });

  test("a phase waits on the design task's own touches while the design's run is live", () => {
    const plan = file("touches: src/core/**\n## Phase 2: Side\nafter: none\ntouches: src/core/x.ts\nx\n## Phase 3: Apart\nafter: none\ntouches: docs/**\ny", { source: "design-x1" });
    tx(db, () => addRun("design-x1", "running"));
    expect(ready(plan.phases[0]!.task_id)).toMatchObject({ ready: false, waiting: ["design-x1"], overlap: ["src/core/x.ts", "src/core/**"] });
    expect(ready(plan.phases[1]!.task_id)).toEqual({ ready: true, stack: null });
  });

  test("the queue lists a phase held by overlap as waiting on that phase, numbered as the design's plan numbers it", () => {
    const plan = file("## Phase 2: API\nafter: none\ntouches: src/api/**\nx\n## Phase 3: Docs\nafter: none\ntouches: src/api/README.md\ny", { source: "design-x1" });
    const [api, docs] = plan.phases.map((p) => p.task_id);
    tx(db, () => addRun(api!, "running"));
    writeSnapshot(db, "backlog", "h", [{ id: docs!, title: "Docs", state: "queued", kind: null, repo: null, priority: null, body: "y", created: null, closed: null, deps: [], hold: null, links: [] }], 1);
    expect(queuedTask(db, docs!)).toMatchObject({ status: "waiting", waits: [api!], plan: { id: plan.id, phase: 3, of: 3 } });
  });

  test("a phase's indirect blockers are not counted as overlap either: a stacked branch already holds their work", () => {
    const plan = file("## Phase 2: A\ntouches: src/**\nx\n## Phase 3: B\ntouches: src/**\ny\n## Phase 4: C\ntouches: src/**\nz\n## Phase 5: D\nafter: none\ntouches: src/d.ts\nw", { source: "design-x1" });
    const [a, b, c, d] = plan.phases.map((p) => p.task_id);
    tx(db, () => {
      addRun("design-x1", "ready");
      addRun(a!, "ready");
      addRun(b!, "ready");
    });
    expect(touchConflict(db, c!, new Set([b!]))).toBeNull();
    expect(touchConflict(db, d!, new Set(["design-x1"]))).toEqual({ task: a!, overlap: ["src/d.ts", "src/**"] });
  });

  test("a phase's own blockers are not counted as overlap: it waits for them to land anyway", () => {
    const plan = file("## A\ntouches: src/**\nx\n## B\ntouches: src/a.ts\ny");
    const [a, b] = plan.phases.map((p) => p.task_id);
    tx(db, () => addRun(a!, "running"));
    expect(ready(b!, [a!])).toEqual({ ready: false, waiting: [a!], why: null });
  });

  test("show draws the plan's waves with what each phase waits for and touches; numbers count the design as phase 1", () => {
    const plan = file("## Phase 2: API\ntouches: src/api/**\nx\n## Phase 3: Page\nafter: 1\ntouches: src/ui/**\ny\n## Phase 4: Wire-up\nafter: 2, 3\nz", { source: "design-x1" });
    const view = planView(db, plan.id, now)!;
    expect((view.phases as { phase: number; after: string; touches?: string }[]).map((p) => [p.phase, p.after, p.touches ?? null])).toEqual([
      [2, "1", "src/api/**"],
      [3, "1", "src/ui/**"],
      [4, "2, 3", null],
    ]);
    const graph = view.graph as string[];
    expect(graph).toHaveLength(4);
    expect(graph[0]).toStartWith("wave 1 1 design-x1 (design) · not started");
    expect(graph[1]).toStartWith("wave 2 2 API · after 1 · touches src/api/** · queued");
    expect(graph[2]).toStartWith("       3 Page · after 1 · touches src/ui/** · queued");
    expect(graph[3]).toStartWith("wave 3 4 Wire-up · after 2, 3 · queued, waits for");
  });

  test("graph wave labels stay apart from node numbers from wave 10 on", () => {
    const chain = file(Array.from({ length: 11 }, (_, i) => `## P${i + 1}\nx`).join("\n"));
    const graph = planView(db, chain.id, now)!.graph as string[];
    expect(graph[0]).toStartWith("wave 1  1 P1 · queued");
    expect(graph[9]).toStartWith("wave 10 10 P10 · after 9 · queued");
    expect(graph[10]).toStartWith("wave 11 11 P11 · after 10 · queued");
  });

  test("the approve line counts the phases that start on approval", () => {
    file("## Phase 2: A\nafter: none\nx\n## Phase 3: B\ny", { source: "design-x1", state: "pending", gate: "g1" });
    expect(pendingPlanLine(db, "g1")).toContain("2 phases that start by themselves: 1 on approval, the rest once their blockers land");
    file("## Phase 2: A\nafter: none\nx", { source: "design-x2", state: "pending", gate: "g2" });
    expect(pendingPlanLine(db, "g2")).toContain("1 phase that start by themselves: all on approval");
    file("## Phase 2: A\nx", { source: "design-x3", state: "pending", gate: "g3" });
    expect(pendingPlanLine(db, "g3")).toContain("start by themselves once this task lands");
  });

  test("filing warns about pairs that can run at once without both declaring touches", () => {
    const loose = file("## A\nafter: none\ntouches: src/a/**\nx\n## B\nafter: none\ny");
    expect(unguardedHint(db, loose.id)).toBe("phases 1 and 2 can run at once but do not both declare touches:, so nothing checks them for overlapping files");
    expect(unguardedHint(db, file("## A\ntouches: src/a/**\nx\n## B\nafter: none\ntouches: src/b/**\ny").id)).toBeNull();
    expect(unguardedHint(db, file("## A\nx\n## B\ny\n## C\nafter: 2\nz").id)).toBeNull();
    // In a design's plan an after: none phase runs beside the design task, which declared nothing.
    expect(unguardedHint(db, file("## Phase 2: A\nafter: none\ntouches: src/a/**\nx", { source: "design-x1" }).id)).toBe(
      "phases 1 and 2 can run at once but do not both declare touches:, so nothing checks them for overlapping files",
    );
  });
});
