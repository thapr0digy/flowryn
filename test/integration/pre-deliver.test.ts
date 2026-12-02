import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { waitUntil } from "../helpers/harness.ts";
import { useIntegrationTimeout } from "../helpers/integration-timeout.ts";
import { makeShipEnv, type ShipEnv } from "../helpers/ship-env.ts";

useIntegrationTimeout();

/**
 * The light check before `deliver` (docs/notes/2026-12-02-fewer-send-backs-uv.md), end to end: a real
 * daemon and verify runner, a fake worker that delivers --local, and a local-only project with
 * `light_verify`. A head whose light check fails is refused with its failing step's last lines, so the
 * worker fixes it in its own session; nothing is delivered or sent back until the check passes.
 */

let env: ShipEnv | null = null;
const dirs: string[] = [];

afterEach(async () => {
  await env?.cleanup();
  env = null;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
}, 30_000);

const PASS = "printf ' 1 pass\\n 0 fail\\n 1 expect() calls\\nRan 1 tests across 1 file. [1.00ms]\\n'";
const LIGHT = `if [ -f fixed.txt ]; then ${PASS}; else echo 'lint: missing fixed.txt'; exit 1; fi`;

function query<T>(e: ShipEnv, sql: string, ...params: string[]): T[] {
  const db = e.fleet.h.db();
  try {
    return db.query(sql).all(...params) as T[];
  } finally {
    db.close();
  }
}

describe("the light check before deliver", () => {
  test("a failing head is refused with the step's last lines; the fixed head is delivered once, with no send-back", async () => {
    env = await makeShipEnv({ mode: "local-only", yolo: true, extraConfig: `[projects.web]\nverify = ${JSON.stringify([PASS])}\nlight_verify = ${JSON.stringify([LIGHT])}\n` });
    const e = env;
    const body = "Pre-deliver\nFAKE: commit one.txt one\nFAKE: deliver-local\nFAKE: commit fixed.txt fixed\nFAKE: deliver-local\nFAKE: sleep 120000";
    const { task, run } = await e.fleet.dispatch(body, { kind: "ship" });
    const [refused, delivered] = await e.replies(task, 2);
    expect(refused!.code).not.toBe(0);
    const error = refused!.reply.error as { code: string; message: string; help?: string };
    expect(error.code).toBe("verify_failed");
    expect(error.message).toContain("the light check");
    expect(error.message).toContain(LIGHT);
    expect(error.message).toContain("lint: missing fixed.txt");
    expect(delivered!.code).toBe(0);
    await e.fleet.waitRun(run, (r) => r.state === "ready", "the fixed head delivered");

    const kinds = e.fleet.events(run);
    expect(kinds.filter((k) => k === "deliver.light_queued")).toHaveLength(2);
    expect(kinds.filter((k) => k === "run.delivered")).toHaveLength(1);
    expect(kinds).not.toContain("run.sent_back");
    expect(kinds).not.toContain("verify.sent_back");
    // Each head got its own light check, with the laws step after its steps; the delivered one passed.
    const checks = query<{ head_sha: string; state: string; steps: string }>(e, "SELECT head_sha, state, steps FROM verifications WHERE pr_url LIKE 'local:%' ORDER BY started_at");
    expect(checks.map((c) => c.state)).toEqual(["failed", "passed"]);
    expect(JSON.parse(checks[1]!.steps).map((s: { name: string }) => s.name)).toEqual([LIGHT, "flowryn:laws"]);
    const [head] = query<{ head: string }>(e, "SELECT json_extract(payload, '$.head') AS head FROM events WHERE run_id = ?1 AND kind = 'run.delivered'", run);
    expect(head!.head).toBe(checks[1]!.head_sha);
  });

  test("a delivery that waits longer than one call is refused as pending, and the next call takes the passed check", async () => {
    // The check waits on a gate file past one call's PRE_DELIVER_WAIT_MS.
    const dir = mkdtempSync(join(tmpdir(), "fw-pre-deliver-"));
    dirs.push(dir);
    const gate = join(dir, "go");
    env = await makeShipEnv({ mode: "local-only", yolo: true, extraConfig: `[projects.web]\nverify = ${JSON.stringify([PASS])}\nlight_verify = ${JSON.stringify([`while [ ! -f ${gate} ]; do sleep 0.1; done; ${PASS}`])}\n` });
    const e = env;
    const body = `Pending\nFAKE: commit one.txt one\nFAKE: deliver-local\nFAKE: deliver-local\nFAKE: sleep 120000`;
    const { task, run } = await e.fleet.dispatch(body, { kind: "ship" });
    const replies = join(e.fleet.h.dataDir, task, "fake-replies.jsonl");
    await waitUntil(() => existsSync(replies) && readFileSync(replies, "utf8").trim().length > 0, 90_000, "the first deliver's reply, after its wait");
    const [pending] = await e.replies(task, 1);
    const error = pending!.reply.error as { code: string; message: string };
    expect(error.code).toBe("checks_pending");
    expect(error.message).toMatch(/must pass its light check before it is delivered; it is (running|queued)/);
    writeFileSync(gate, "");
    const [, delivered] = await e.replies(task, 2);
    expect(delivered!.code).toBe(0);
    await e.fleet.waitRun(run, (r) => r.state === "ready", "delivered");
    // One check for the one head: the second call waited on the first call's, it queued no other.
    expect(e.fleet.events(run).filter((k) => k === "deliver.light_queued")).toHaveLength(1);
  }, 180_000);
});
