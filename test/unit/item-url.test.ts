import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isWebUrl, itemUrl } from "../../src/attention/briefing.ts";
import { migrate, openDb, tx, type Db } from "../../src/db/db.ts";
import { appendEvent } from "../../src/db/events.ts";

// The link the Herdr panel opens for a brief row (docs/notes/2026-12-14-herdr-desktop-panel.md).

const PR = "https://github.com/acme/web/pull/42";
const REVIEW = "http://127.0.0.1:4387/session/abc";
const SITE = "acme.atlassian.net";

let dir: string;
let db: Db;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "item-url-"));
  db = openDb(join(dir, "flowryn.db"));
  migrate(db);
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

function seedRun(taskId: string, runId: string, title = taskId): void {
  tx(db, () => {
    db.query("INSERT OR IGNORE INTO projects (id, repo_url, path, default_branch, delivery_mode) VALUES ('web', '', '/web', 'main', 'no-mistakes')").run();
    db.query("INSERT INTO task_policy (task_id, project_id, kind, delivery_mode, yolo, workflow, created_at) VALUES (?1, 'web', 'ship', 'no-mistakes', 0, 'feature', 0)").run(taskId);
    db.query(
      `INSERT INTO runs (id, task_id, harness, harness_version, state, liveness, workflow, stage, worktree_path, branch, base_sha, token_hash, started_at, updated_at)
       VALUES (?1, ?2, 'claude', 'v', 'running', 'idle', 'feature', 'design', '/w', 'b', 's', 'h', 0, 0)`,
    ).run(runId, taskId);
    appendEvent(db, { source: "cli", kind: "run.dispatched", runId, taskId, payload: { title, body: "The brief." }, ts: 0 });
  });
}

function deliver(taskId: string, kind: "pr" | "local", ref: string): void {
  db.query("INSERT INTO artifacts (id, task_id, kind, ref, head_sha, created_at) VALUES (?1, ?2, ?3, ?4, 'abc123', 1)").run(`a-${taskId}`, taskId, kind, ref);
}

function openReview(runId: string, url: string | null, state = "open"): void {
  db.query("INSERT INTO gates (id, run_id, stage, kind, review_url, state, opened_at) VALUES (?1, ?2, 'design', 'review', ?3, ?4, 1)").run(`g-${runId}-${state}`, runId, url, state);
}

describe("itemUrl", () => {
  test("a review item opens its run's open review page before the PR", () => {
    seedRun("t1", "r1");
    deliver("t1", "pr", PR);
    openReview("r1", REVIEW);
    expect(itemUrl(db, { kind: "gate_ready", task_id: "t1", run_id: "r1" }, null)).toBe(REVIEW);
  });

  test("a decision opens its run's open review page", () => {
    seedRun("t1", "r1");
    openReview("r1", REVIEW);
    expect(itemUrl(db, { kind: null, task_id: "t1", run_id: "r1" }, null)).toBe(REVIEW);
  });

  test("a PR-ready item opens the delivered PR even while a review gate is open", () => {
    seedRun("t1", "r1");
    deliver("t1", "pr", PR);
    openReview("r1", REVIEW);
    expect(itemUrl(db, { kind: "pr_ready", task_id: "t1", run_id: "r1" }, null)).toBe(PR);
  });

  test("a passed review gate is not a link: the PR is", () => {
    seedRun("t1", "r1");
    deliver("t1", "pr", PR);
    openReview("r1", REVIEW, "passed");
    expect(itemUrl(db, { kind: "gate_ready", task_id: "t1", run_id: "r1" }, null)).toBe(PR);
  });

  test("a ticketed local-only delivery opens its Jira page when the site is known", () => {
    seedRun("t1", "r1", "[SEC-174] Log query parameters through the redactor");
    deliver("t1", "local", "flowryn/sec-174");
    expect(itemUrl(db, { kind: "pr_ready", task_id: "t1", run_id: "r1" }, SITE)).toBe(`https://${SITE}/browse/SEC-174`);
  });

  test("with no Jira site, a ticketed local-only delivery has no link", () => {
    seedRun("t1", "r1", "[SEC-174] Log query parameters through the redactor");
    deliver("t1", "local", "flowryn/sec-174");
    expect(itemUrl(db, { kind: "pr_ready", task_id: "t1", run_id: "r1" }, null)).toBeNull();
  });

  test("a task-less item and a decision with no run have no link", () => {
    expect(itemUrl(db, { kind: "host_disk_low", task_id: null, run_id: null }, SITE)).toBeNull();
    expect(itemUrl(db, { kind: null, task_id: "decision-creds", run_id: null }, SITE)).toBeNull();
  });

  test("a stored ref that is not a web URL is skipped for the next candidate", () => {
    seedRun("t1", "r1", "[SEC-9] Fix");
    deliver("t1", "pr", "javascript:alert(1)");
    openReview("r1", "file:///etc/passwd");
    expect(itemUrl(db, { kind: "gate_ready", task_id: "t1", run_id: "r1" }, SITE)).toBe(`https://${SITE}/browse/SEC-9`);
    expect(itemUrl(db, { kind: "gate_ready", task_id: "t1", run_id: "r1" }, null)).toBeNull();
  });
});

describe("isWebUrl", () => {
  test("only absolute http(s) URLs with a host pass", () => {
    expect(isWebUrl(PR)).toBe(true);
    expect(isWebUrl(REVIEW)).toBe(true);
    for (const bad of ["javascript:alert(1)", "file:///etc/passwd", "flowryn/sec-174", "", "https://", "x-apple.systempreferences:"]) expect(isWebUrl(bad)).toBe(false);
  });
});
