import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FlowrynError } from "../../src/api/errors.ts";
import type { Args, HandlerCtx } from "../../src/api/verbs.ts";
import { USERS_DESIGN_WHY, autonomyPass } from "../../src/attention/autonomy-pass.ts";
import { startAway } from "../../src/attention/away.ts";
import { decisionsConfig } from "../../src/attention/decisions-policy.ts";
import { evidencePass } from "../../src/attention/evidence-pass.ts";
import { settledValidators, validatorPass, type ValidatorDeps } from "../../src/attention/gate-validator.ts";
import { findOpenRunItem } from "../../src/attention/items.ts";
import { loadConfig, parseConfig, type FlowrynConfig } from "../../src/config/config.ts";
import { tx, type Db } from "../../src/db/db.ts";
import { LEADER_RUN_VERBS } from "../../src/lifecycle/leader-verbs.ts";
import { getRunWithPolicy } from "../../src/lifecycle/runs.ts";
import type { GateRow } from "../../src/lifecycle/stages.ts";
import type { Channel } from "../../src/policy/approvals.ts";
import { designGateIsUsers, recordGatePass, type GateApproval } from "../../src/policy/gates.ts";
import { DESIGN_TEMPLATE, DESIGN_PLACEHOLDERS } from "../../src/skills/design-template.ts";
import { designGateSetting, verifyConfig } from "../../src/verify/config.ts";
import { cleanGapCheck } from "../helpers/design-page.ts";
import { makeHome, seedRun, type TestHome } from "../helpers/harness.ts";

/**
 * `[projects.<id>] design_gate = "user"` (docs/notes/2026-11-23-phase-gates-pass-8f.md, "Design reviews that always wait for the user"): the
 * setting, the rule at the one place every gate pass goes through, and each daemon pass that
 * could otherwise pass a design review (unattended mode, the away validator, evidence) leaving it
 * open for the user. Plus `flowryn steer --relay`. No model and no git: both go through seams.
 */

const HEAD = "c".repeat(40);
const HOUR = 3_600_000;
const USERS = '[projects.web]\nverify = ["true"]\ndesign_gate = "user"\n';
const REVIEWS = '[projects.web]\nverify = ["true"]\ndesign_gate = "review"\n';
const PLAIN = '[projects.web]\nverify = ["true"]\n';

let h: TestHome;
let db: Db;
let runId: string;
let taskId: string;

afterEach(() => {
  db?.close();
  h?.cleanup();
});

function designPage(): string {
  let page = DESIGN_TEMPLATE.replace("{{ASK}}", "Approve, or send changes.").replace("{{GAPS}}", cleanGapCheck());
  for (const slot of DESIGN_PLACEHOLDERS) page = page.replaceAll(slot, "Filled.");
  return page;
}

/** A run of `workflow` at its open review gate of `stage`, on a home whose config carries `extra`. */
function setup(extra: string, stage = "design", openedAt = Date.now() - 4 * HOUR, workflow = "feature-ui"): void {
  h = makeHome({ extraConfig: extra });
  ({ runId, taskId } = seedRun(h));
  db = h.db();
  db.query("UPDATE runs SET workflow = ?3, stage = ?2, stage_state = 'review' WHERE id = ?1").run(runId, stage, workflow);
  db.query("UPDATE task_policy SET workflow = ?2 WHERE task_id = ?1").run(taskId, workflow);
  const dir = join(h.dataDir, taskId, stage);
  mkdirSync(dir, { recursive: true });
  const page = join(dir, `${stage}.html`);
  writeFileSync(page, designPage());
  db.query("INSERT INTO gates (id, run_id, stage, kind, review_url, page_path, state, opened_at, pass_head) VALUES ('g1', ?1, ?2, 'review', 'http://127.0.0.1:4387/session/x', ?3, 'open', ?4, ?5)").run(runId, stage, page, openedAt, HEAD);
}

const config = (): FlowrynConfig => loadConfig(h.home).config;
const gate = (): GateRow => db.query("SELECT * FROM gates WHERE id = 'g1'").get() as GateRow;
const approvals = () => (db.query("SELECT COUNT(*) AS n FROM approvals").get() as { n: number }).n;
const pass = (approval: GateApproval) => tx(db, () => recordGatePass(db, getRunWithPolicy(db, runId)!, gate(), approval, Date.now()));

function thrown(fn: () => unknown): FlowrynError {
  try {
    fn();
  } catch (error) {
    if (error instanceof FlowrynError) return error;
    throw error;
  }
  throw new Error("expected a refusal");
}

function deps(over: Partial<ValidatorDeps> = {}): ValidatorDeps {
  const cfg = config();
  return {
    db,
    config: () => cfg,
    decisions: () => decisionsConfig(cfg),
    git: async () => ({ code: 0, stdout: `${HEAD}\n`, stderr: "" }),
    now: () => Date.now(),
    log: () => {},
    changed: () => {},
    ...over,
  };
}

const PASS = { verdict: "pass", findings: [], questions: [] };
const claude = (obj: unknown) => async () => ({ code: 0, stdout: JSON.stringify({ type: "result", subtype: "success", is_error: false, result: JSON.stringify(obj), total_cost_usd: 0.04 }), stderr: "", timedOut: false, aborted: false, spawnError: null, truncated: false }) as never;

describe('[projects.<id>] design_gate = "user"', () => {
  test('"user" and "review" are its values; unset reads null (the workflow decides); anything else is refused', () => {
    expect(designGateSetting(parseConfig(USERS, "/tmp/h"), "web")).toBe("user");
    expect(designGateSetting(parseConfig(REVIEWS, "/tmp/h"), "web")).toBe("review");
    expect(designGateSetting(parseConfig('[projects.web]\nverify = ["true"]\n', "/tmp/h"), "web")).toBeNull();
    expect(designGateSetting(parseConfig(USERS, "/tmp/h"), "api")).toBeNull();
    expect(() => verifyConfig(parseConfig('[projects.web]\nverify = ["true"]\ndesign_gate = "leader"\n', "/tmp/h"), "web")).toThrow(/design_gate must be "user" or "review"/);
  });

  test("assumption: a mistake elsewhere in the project's table never turns the rule off (it fails closed)", () => {
    const broken = parseConfig('[projects.web]\nverify = ["true"]\ndesign_gate = "user"\nnot_a_setting = 1\n', "/tmp/h");
    expect(() => verifyConfig(broken, "web")).toThrow(/not a known setting/);
    expect(designGateSetting(broken, "web")).toBe("user");
  });
});

describe("the default (docs/notes/2026-11-28-phase-tuned-defaults-5w.md)", () => {
  const isUsers = () => designGateIsUsers(db, config(), getRunWithPolicy(db, runId)!, gate());

  test("unset, a workflow with a visual QA stage keeps its design review for the user", () => {
    setup(PLAIN);
    expect(isUsers()).toBe(true);
    const error = thrown(() => pass({ channel: "autonomous", actor: "daemon", head: HEAD, config: config() }));
    expect(error.code).toBe("approval_required");
    expect(error.message).toContain('its workflow has a visual QA stage; [projects.web] design_gate = "review" opts out');
  });

  test("unset, a workflow without a visual QA stage passes its design review as other review gates", () => {
    setup(PLAIN, "design", Date.now() - 4 * HOUR, "feature");
    expect(isUsers()).toBe(false);
  });

  test('an explicit value overrides the workflow: "review" opts a visual workflow out, "user" opts any in', () => {
    setup(REVIEWS);
    expect(isUsers()).toBe(false);
    db.close();
    h.cleanup();
    setup(USERS, "design", Date.now() - 4 * HOUR, "feature");
    expect(isUsers()).toBe(true);
  });

  test("assumption: an unreadable value falls back to the default, so a visual workflow stays the user's", () => {
    setup('[projects.web]\nverify = ["true"]\ndesign_gate = "leader"\n');
    expect(isUsers()).toBe(true);
  });
});

describe("the gate pass itself", () => {
  test("a design review of a user-kept project refuses every channel without the user's word, before it records an approval", () => {
    setup(USERS);
    for (const channel of ["autonomous", "validator", "away-validator", "evidence", "yolo"] as const) {
      const error = thrown(() => pass({ channel, actor: "daemon", head: HEAD, config: config() }));
      expect(error.code).toBe("approval_required");
      expect(error.message).toContain('design_gate = "user"');
    }
    expect(approvals()).toBe(0);
    expect(gate().state).toBe("open");
  });

  test("assumption: a pass without the user's word that brings no config is refused, not let through", () => {
    setup(USERS);
    const loose = { channel: "autonomous" as Channel, actor: "daemon", head: HEAD } as unknown as GateApproval;
    expect(thrown(() => pass(loose)).code).toBe("approval_required");
    expect(approvals()).toBe(0);
  });

  test("the user's own word passes it: the review page, your terminal, a confirmed Claude prompt", () => {
    for (const channel of ["page", "cli-tty", "claude-ask"] as const) {
      setup(USERS);
      expect(pass({ channel, actor: "you", head: HEAD }).channel).toBe(channel);
      expect(gate().state).toBe("passed");
      db.close();
      h.cleanup();
    }
  });

  test('only design reviews: a QA review, or a design review of a design_gate = "review" project, is not this rule\'s', () => {
    setup(USERS, "qa");
    expect(designGateIsUsers(db, config(), getRunWithPolicy(db, runId)!, gate())).toBe(false);
    db.close();
    h.cleanup();
    setup(REVIEWS);
    expect(designGateIsUsers(db, config(), getRunWithPolicy(db, runId)!, gate())).toBe(false);
    expect(pass({ channel: "autonomous", actor: "daemon", head: HEAD, config: config() }).channel).toBe("autonomous");
  });
});

describe("the daemon's passes leave a user-kept design review open", () => {
  test("unattended mode parks it for the user with why and a morning item; it stays open", async () => {
    setup(USERS);
    tx(db, () => {
      db.query("UPDATE schema_migrations SET applied_at = 0 WHERE name = 'autonomy'").run();
      db.query("INSERT INTO autonomy_grants (id, channel, actor, projects, terms_hash, started_at, expires_at) VALUES ('u1', 'cli-tty', 'you', '[\"web\"]', 'h', 0, ?1)").run(Date.now() + 8 * HOUR);
    });
    const out = await autonomyPass({ db, config, decisions: () => decisionsConfig(config()), git: async () => ({ code: 0, stdout: `${HEAD}\n`, stderr: "" }), now: () => Date.now(), log: () => {} });
    expect(out).toMatchObject({ passed: [], parked: ["g1"] });
    expect(gate().state).toBe("open");
    expect(approvals()).toBe(0);
    const parked = db.query("SELECT payload FROM events WHERE kind = 'autonomy.parked'").get() as { payload: string };
    expect(JSON.parse(parked.payload)).toMatchObject({ gate: "g1", why: USERS_DESIGN_WHY });
    expect(findOpenRunItem(db, "autonomy_parked", runId)?.line).toContain(USERS_DESIGN_WHY);
  });

  test('gate_pass = "evidence" starts no round on it (a QA review still gets its rule)', async () => {
    setup(`${USERS}gate_pass = "evidence"\n`);
    const out = await evidencePass(deps({ call: claude(PASS) }));
    expect(out).toEqual({ passed: [], rounds: [], verifies: [], held: [] });
    expect(db.query("SELECT COUNT(*) AS n FROM gate_validations").get()).toEqual({ n: 0 });
    expect(gate().state).toBe("open");
  });

  test("the away validator starts no round on it", async () => {
    setup(`${USERS}\n[decisions]\ndefault_gates = ["design"]\ndefault_after_h = 1\n`);
    tx(db, () => startAway(db, { until: Date.now() + 8 * HOUR, words: null, by: "human", now: Date.now() - HOUR }));
    expect(await validatorPass(deps({ call: claude(PASS) }))).toEqual([]);
    await settledValidators();
    expect(gate().state).toBe("open");
  });

  test('assumption: with design_gate = "review" the same validator does start a round (the test above is not vacuous)', async () => {
    setup(`${REVIEWS}\n[decisions]\ndefault_gates = ["design"]\ndefault_after_h = 1\n`);
    tx(db, () => startAway(db, { until: Date.now() + 8 * HOUR, words: null, by: "human", now: Date.now() - HOUR }));
    expect(await validatorPass(deps({ call: claude(PASS) }))).toEqual(["j1"]);
    await settledValidators();
  });
});

describe("flowryn steer --relay", () => {
  const steer = LEADER_RUN_VERBS.find((v) => v.name === "steer")!;
  const send = (args: Args) => tx(db, () => steer.apply!({ db, now: () => Date.now(), caller: { role: "leader" } } as unknown as HandlerCtx, args, undefined));

  test("marks the steer as a relay of the user's decision; a plain steer carries no mark", () => {
    setup(USERS);
    expect(send({ target: taskId, body: "The user picked option b.", relay: true }).data).toMatchObject({ relay: true });
    send({ target: taskId, body: "Labels are one word." });
    const payloads = (db.query("SELECT payload FROM events WHERE kind = 'steer.created' ORDER BY seq").all() as { payload: string }[]).map((e) => JSON.parse(e.payload));
    expect(payloads.map((p) => p.relay ?? null)).toEqual(["user", null]);
  });
});
