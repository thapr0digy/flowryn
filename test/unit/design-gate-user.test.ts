import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FlowrynError } from "../../src/api/errors.ts";
import type { Args, HandlerCtx } from "../../src/api/verbs.ts";
import { ESCALATED_AWAY_WHY, ESCALATED_WHY, USERS_DESIGN_AWAY_WHY, USERS_DESIGN_WHY, autonomyPass } from "../../src/attention/autonomy-pass.ts";
import { endAway, SCHEDULE_AWAY_BY, startAway } from "../../src/attention/away.ts";
import { inertAttention } from "../../src/attention/services.ts";
import { ATTENTION_VERBS } from "../../src/attention/verbs.ts";
import { openSession } from "../../src/lease/lease.ts";
import { preToolUse } from "../../src/leader/hooks.ts";
import { endAutonomy } from "../../src/policy/autonomy.ts";
import { decisionsConfig } from "../../src/attention/decisions-policy.ts";
import { evidencePass } from "../../src/attention/evidence-pass.ts";
import { settledValidators, validatorPass, type ValidatorDeps } from "../../src/attention/gate-validator.ts";
import { findOpenRunItem, openItem } from "../../src/attention/items.ts";
import { appendEvent } from "../../src/db/events.ts";
import { autonomyLines } from "../../src/attention/autonomy-report.ts";
import { SEES_ALL } from "../../src/leader/scope.ts";
import { followUpBatch } from "../../src/attention/router.ts";
import { loadConfig, parseConfig, type FlowrynConfig } from "../../src/config/config.ts";
import { VERIFIER_SKILL, type StageDef, type WorkflowDef } from "../../src/config/workflows.ts";
import { tx, type Db } from "../../src/db/db.ts";
import { LEADER_RUN_VERBS } from "../../src/lifecycle/leader-verbs.ts";
import { cancelRun, getRunWithPolicy } from "../../src/lifecycle/runs.ts";
import type { GateRow } from "../../src/lifecycle/stages.ts";
import type { Channel } from "../../src/policy/approvals.ts";
import { designGateIsUsers, GATE_VERBS, leaderAwayGrant, recordGatePass, type GateApproval } from "../../src/policy/gates.ts";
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
const stageDef = (id: string, extra: Partial<StageDef> = {}): StageDef => ({ id, skill: null, gate: "none", pools: [], fresh: false, ...extra });
/** appsec-signal's signal-ui workflow on 2026-12-25 (g3593), as its run froze it: design reviewed, build, review panel, qa, verifier, ship. */
const SIGNAL_UI: WorkflowDef = {
  id: "signal-ui",
  stages: [
    stageDef("design", { skill: "flowryn-design", gate: "review" }),
    stageDef("build", { skill: "flowryn-build-test", fresh: true }),
    stageDef("review", { fresh: true, review: true }),
    stageDef("qa", { skill: "flowryn-visual-qa", pools: ["docker_env", "browser"] }),
    stageDef("verify", { skill: VERIFIER_SKILL, verifier: true, pools: ["docker_env", "browser"] }),
    stageDef("ship", { fresh: true, gate: "merge" }),
  ],
};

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

/** A run at the review gate its verifier stage escalated (openVerifierGate): no page, no design stage, no design_gate. */
function setupVerify(): void {
  h = makeHome({ extraConfig: PLAIN });
  ({ runId, taskId } = seedRun(h));
  db = h.db();
  const wf: WorkflowDef = { id: "v", stages: [stageDef("build", { skill: "flowryn-build-test" }), stageDef("verify", { skill: VERIFIER_SKILL, fresh: true, verifier: true }), stageDef("ship", { pools: ["validation"], gate: "merge" })] };
  db.query("UPDATE runs SET workflow = 'v', workflow_def = ?2, stage = 'verify', stage_state = 'review' WHERE id = ?1").run(runId, JSON.stringify(wf));
  db.query("INSERT INTO gates (id, run_id, stage, kind, review_url, state, opened_at, open_state, open_detail) VALUES ('g1', ?1, 'verify', 'review', NULL, 'open', ?2, 'off', 'the verifier failed 3 rounds in a row')").run(runId, Date.now() - 4 * HOUR);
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

describe("while the user is away, a user-kept design review is the leader's to decide (docs/notes/2026-11-23-phase-gates-pass-8f.md)", () => {
  const verb = GATE_VERBS.find((v) => v.name === "gate pass")!;
  /**
   * A live grant on web (the run started after the autonomy migration), and, unless `away` is false, an away the user started.
   * `verify`: the gate is a verifier's escalation, not a design review. `consent`: the grant is the one the standing consent started.
   * `extra`: the home's config for a design review (default USERS). `frozen`: the workflow its run froze at dispatch (default feature-ui).
   */
  function covered(opts: { away?: boolean; awayBy?: string; expiresIn?: number; verify?: boolean; consent?: boolean; extra?: string; frozen?: WorkflowDef } = {}): void {
    if (opts.verify) setupVerify();
    else setup(opts.extra ?? USERS, "design", undefined, opts.frozen?.id);
    if (opts.frozen) db.query("UPDATE runs SET workflow_def = ?2 WHERE id = ?1").run(runId, JSON.stringify(opts.frozen));
    tx(db, () => {
      db.query("UPDATE schema_migrations SET applied_at = 0 WHERE name = 'autonomy'").run();
      db.query("INSERT INTO autonomy_grants (id, channel, actor, projects, terms_hash, started_at, expires_at, from_consent) VALUES ('u1', 'cli-tty', 'you', '[\"web\"]', 'h', 0, ?1, ?2)").run(Date.now() + (opts.expiresIn ?? 8 * HOUR), opts.consent ? 1 : 0);
      if (opts.away !== false) startAway(db, { until: Date.now() + 8 * HOUR, words: null, by: opts.awayBy ?? "human", now: Date.now() - HOUR });
    });
  }
  const leader = () => tx(db, () => openSession(db, { harness: "claude", pane: "w1:p1", cwd: null, now: Date.now() })).session;
  const ctxAs = (caller: Record<string, unknown>) => ({ db, now: () => Date.now(), config, caller: { runId: null, taskId: null, ...caller }, attention: inertAttention() }) as unknown as HandlerCtx;
  const WHY = "second pass: the page and spec match the brief";
  /** `rationale: null` sends none. */
  const passAs = (caller: Record<string, unknown>, rationale: string | null = WHY) =>
    tx(db, () => verb.apply!(ctxAs(caller), { task: taskId, "gate-id": "g1", ...(rationale === null ? {} : { rationale }) }, { runId, gateId: "g1", head: HEAD, grant: null }));
  const daemonPass = () => autonomyPass({ db, config, decisions: () => decisionsConfig(config()), git: async () => ({ code: 0, stdout: `${HEAD}\n`, stderr: "" }), now: () => Date.now(), log: () => {} });

  test("unattended mode still parks it, but its item tells the leader to judge it and pass it with gate pass, never that only the user can", async () => {
    covered();
    expect(await daemonPass()).toMatchObject({ passed: [], parked: ["g1"] });
    expect(gate().state).toBe("open");
    const parked = db.query("SELECT payload FROM events WHERE kind = 'autonomy.parked'").get() as { payload: string };
    expect(JSON.parse(parked.payload)).toMatchObject({ gate: "g1", why: USERS_DESIGN_AWAY_WHY });
    const item = findOpenRunItem(db, "autonomy_parked", runId)!;
    // The short line keeps the leader's command whole; the full line adds why.
    expect(item.line).toContain(`flowryn gate pass ${taskId} --gate-id g1`);
    expect(item.full_line ?? item.line).toContain(USERS_DESIGN_AWAY_WHY);
    for (const text of [item.line, item.full_line ?? ""]) {
      expect(text).not.toContain("only they pass it");
      expect(text).not.toContain("flowryn approve");
    }
  });

  test("the leader's park wakes the leader as an action item; the user's park never does", async () => {
    covered({ away: false });
    const session = leader();
    await daemonPass();
    expect(followUpBatch(db, session, 0)).toBeNull();
    tx(db, () => startAway(db, { until: Date.now() + 8 * HOUR, words: null, by: "human", now: Date.now() }));
    await daemonPass();
    const woken = followUpBatch(db, session, 0)!.items;
    expect(woken).toHaveLength(1);
    expect(woken[0]).toMatchObject({ kind: "autonomy_parked", run_id: runId });
    expect(woken[0]!.line).toContain(`flowryn gate pass ${taskId} --gate-id g1`);
  });

  test("parked for the user before they went away, its item is rewritten for the leader when they leave, and back for the user once `flowryn back` ends the away and the grant", async () => {
    covered({ away: false });
    expect(await daemonPass()).toMatchObject({ parked: ["g1"] });
    expect(findOpenRunItem(db, "autonomy_parked", runId)!.line).toContain(USERS_DESIGN_WHY);
    tx(db, () => startAway(db, { until: Date.now() + 8 * HOUR, words: null, by: "human", now: Date.now() }));
    expect(await daemonPass()).toMatchObject({ parked: ["g1"] });
    const open = () => db.query("SELECT line, full_line FROM items WHERE kind = 'autonomy_parked' AND state IN ('open','presented')").all() as { line: string; full_line: string | null }[];
    expect(open()).toHaveLength(1);
    expect(open()[0]!.line).toContain(`flowryn gate pass ${taskId} --gate-id g1`);
    expect(open()[0]!.full_line ?? open()[0]!.line).not.toContain("only they pass it");
    expect(await daemonPass()).toMatchObject({ parked: [] });
    const back = ATTENTION_VERBS.find((v) => v.name === "back")!;
    tx(db, () => back.apply!(ctxAs({ role: "human" }), {}, undefined));
    expect(await daemonPass()).toMatchObject({ parked: ["g1"] });
    expect(open()).toHaveLength(1);
    expect(open()[0]!.line).toContain(USERS_DESIGN_WHY);
    expect(open()[0]!.line).not.toContain("gate pass");
    expect(await daemonPass()).toMatchObject({ parked: [] });
    expect(gate().state).toBe("open");
  });

  test("after back, a gate parked beside a parked question gets the user's own item, and a cancelled run's gate gets none", async () => {
    const back = () => tx(db, () => ATTENTION_VERBS.find((v) => v.name === "back")!.apply!(ctxAs({ role: "human" }), {}, undefined));
    const open = () => (db.query("SELECT line FROM items WHERE kind = 'autonomy_parked' AND state IN ('open','presented') ORDER BY opened_at, id").all() as { line: string }[]).map((i) => i.line);
    covered();
    tx(db, () => {
      db.query("INSERT INTO decisions (id, task_id, run_id, question, options, blocking, state, autonomy_state, autonomy_id) VALUES ('q1', ?1, ?2, 'Drop the table?', '[]', 1, 'open', 'parked', 'u1')").run(taskId, runId);
      const event = appendEvent(db, { source: "daemon", kind: "autonomy.parked", runId, taskId, payload: { autonomy: "u1", decision: "q1" }, ts: Date.now() });
      openItem(db, { kind: "autonomy_parked", eventSeq: event.seq, taskId, runId, line: "Parked under unattended mode on q1", now: Date.now() });
    });
    await daemonPass();
    back();
    expect(await daemonPass()).toMatchObject({ parked: ["g1"] });
    expect(open()).toHaveLength(2);
    expect(open()[0]).toBe("Parked under unattended mode on q1");
    expect(open()[1]).toContain(USERS_DESIGN_WHY);
    db.close();
    h.cleanup();

    covered();
    await daemonPass();
    tx(db, () => cancelRun(db, getRunWithPolicy(db, runId)!, "dropped", "cli", Date.now()));
    back();
    expect(await daemonPass()).toMatchObject({ parked: [] });
    expect(open()).toEqual([]);
  });

  test("the return brief lists a gate parked twice and then passed by the leader once under Parked, as passed, never with the user's approve", async () => {
    const since = Date.now() - 1;
    covered({ away: false });
    await daemonPass();
    tx(db, () => startAway(db, { until: Date.now() + 8 * HOUR, words: null, by: "human", now: Date.now() }));
    await daemonPass();
    passAs({ role: "leader", session: leader() });
    const lines = autonomyLines(db, { since, until: Date.now() + 1, now: Date.now() + 1, lens: SEES_ALL });
    const parkedOnG1 = lines.filter((l) => l.includes(" on g1: "));
    expect(parkedOnG1).toHaveLength(1);
    expect(parkedOnG1[0]).toContain("the leader passed it while you were away");
    expect(lines.find((l) => l.includes("review g1 passed by the leader"))).toContain(`why: ${WHY}`);
    expect(lines.join("\n")).not.toContain("flowryn approve");
  });

  test("beside a parked question's item, the gate's own item closes when the leader passes the gate, and the question's stays", async () => {
    covered();
    tx(db, () => {
      db.query("INSERT INTO decisions (id, task_id, run_id, question, options, blocking, state, autonomy_state, autonomy_id) VALUES ('q1', ?1, ?2, 'Drop the table?', '[]', 1, 'open', 'parked', 'u1')").run(taskId, runId);
      const event = appendEvent(db, { source: "daemon", kind: "autonomy.parked", runId, taskId, payload: { autonomy: "u1", decision: "q1" }, ts: Date.now() });
      openItem(db, { kind: "autonomy_parked", eventSeq: event.seq, taskId, runId, line: "Parked under unattended mode on q1", now: Date.now() });
    });
    await daemonPass();
    const open = () => (db.query("SELECT line FROM items WHERE kind = 'autonomy_parked' AND state IN ('open','presented') ORDER BY opened_at, id").all() as { line: string }[]).map((i) => i.line);
    expect(open()).toHaveLength(2);
    passAs({ role: "leader", session: leader() });
    expect(open()).toEqual(["Parked under unattended mode on q1"]);
  });

  test("the leader's gate pass passes it under the grant, recorded as the grant's and the leader's, never the user's", () => {
    covered();
    const session = leader();
    const out = passAs({ role: "leader", session });
    expect(out.data).toMatchObject({ gate: "g1", channel: "autonomous" });
    expect(gate().state).toBe("passed");
    const approval = db.query("SELECT channel, actor FROM approvals").get() as { channel: string; actor: string };
    expect(approval.channel).toBe("autonomous");
    expect(approval.actor).toContain("standing approval u1 (");
    expect(approval.actor).toContain(`judged by leader ${session}`);
    expect(db.query("SELECT COUNT(*) AS n FROM decisions WHERE answered_by = 'captain'").get()).toEqual({ n: 0 });
    const event = db.query("SELECT payload FROM events WHERE kind = 'autonomy.gate_passed'").get() as { payload: string };
    expect(JSON.parse(event.payload)).toMatchObject({ autonomy: "u1", by: "leader", gate: "g1", rationale: WHY });
  });

  test("the Claude leader's hook does not ask the user for that pass, and still asks once away is off", () => {
    covered();
    const session = leader();
    const input = { tool_name: "Bash", tool_use_id: "t1", tool_input: { command: `flowryn gate pass ${taskId} --gate-id g1` } };
    expect(preToolUse(ctxAs({ role: "leader", session }), input).data).not.toHaveProperty("permission");
    tx(db, () => endAway(db, "back", Date.now()));
    expect(preToolUse(ctxAs({ role: "leader", session }), { ...input, tool_use_id: "t2" }).data).toMatchObject({ permission: "ask" });
  });

  test("a work-hours away beside any grant the user made (their standing consent's, or one they started in chat) is the user's word too: parked for the leader, not prompted, passed on autonomous as the leader's", async () => {
    // Direct: g2342 on 2026-12-12, a schedule away beside the user's own chat grant (from_consent 0), was refused before this.
    for (const consent of [true, false]) {
      covered({ awayBy: SCHEDULE_AWAY_BY, consent });
      if (!consent) db.query("UPDATE autonomy_grants SET channel = 'claude-chat' WHERE id = 'u1'").run();
      await daemonPass();
      expect(findOpenRunItem(db, "autonomy_parked", runId)!.line).toContain(`flowryn gate pass ${taskId} --gate-id g1 --rationale -`);
      const session = leader();
      const input = { tool_name: "Bash", tool_use_id: "t1", tool_input: { command: `flowryn gate pass ${taskId} --gate-id g1 --rationale -` } };
      expect(preToolUse(ctxAs({ role: "leader", session }), input).data).not.toHaveProperty("permission");
      expect(passAs({ role: "leader", session }).data).toMatchObject({ gate: "g1", channel: "autonomous" });
      expect((db.query("SELECT actor FROM approvals").get() as { actor: string }).actor).toContain(`judged by leader ${session}`);
      expect(db.query("SELECT COUNT(*) AS n FROM decisions WHERE answered_by = 'captain'").get()).toEqual({ n: 0 });
      db.close();
      h.cleanup();
    }
  }, 30_000);

  test("g3593: the leader's own away beside a grant the user made (their standing consent's, or one they started in chat) lets it judge a signal-ui design review: parked for the leader, not prompted, passed on autonomous with its reason", async () => {
    // Direct: 2026-12-25 the leader switched away on itself (by: leader) on the user's chat words; the consent's grant u46 covered
    // appsec-signal, yet g3593 parked as "only they pass it" and the leader's reasoned pass was refused approval_required.
    for (const consent of [true, false]) {
      covered({ awayBy: "leader", consent, frozen: SIGNAL_UI });
      if (!consent) db.query("UPDATE autonomy_grants SET channel = 'claude-chat' WHERE id = 'u1'").run();
      expect(await daemonPass()).toMatchObject({ passed: [], parked: ["g1"] });
      const parked = db.query("SELECT payload FROM events WHERE kind = 'autonomy.parked'").get() as { payload: string };
      expect(JSON.parse(parked.payload)).toMatchObject({ gate: "g1", why: USERS_DESIGN_AWAY_WHY, leader: true });
      expect(findOpenRunItem(db, "autonomy_parked", runId)!.line).toContain(`flowryn gate pass ${taskId} --gate-id g1 --rationale -`);
      const session = leader();
      const input = { tool_name: "Bash", tool_use_id: "t1", tool_input: { command: `flowryn gate pass ${taskId} --gate-id g1 --rationale -` } };
      expect(preToolUse(ctxAs({ role: "leader", session }), input).data).not.toHaveProperty("permission");
      expect(passAs({ role: "leader", session }).data).toMatchObject({ gate: "g1", stage: "design", channel: "autonomous", next: "build" });
      expect((db.query("SELECT channel, actor FROM approvals").get() as { channel: string; actor: string })).toMatchObject({ channel: "autonomous", actor: expect.stringContaining(`judged by leader ${session}`) });
      expect(JSON.parse((db.query("SELECT payload FROM events WHERE kind = 'autonomy.gate_passed'").get() as { payload: string }).payload)).toMatchObject({ autonomy: "u1", by: "leader", gate: "g1", rationale: WHY });
      expect(db.query("SELECT COUNT(*) AS n FROM decisions WHERE answered_by = 'captain'").get()).toEqual({ n: 0 });
      db.close();
      h.cleanup();
    }
  }, 30_000);

  test("a reviewer-kept design review the daemon cannot pass is the leader's while the user is away, never more than a user-kept one; back, or the grant's end alone, hands it to the user with the check that failed", async () => {
    const ends = [(d: Db, now: number) => endAway(d, "back", now), (d: Db, now: number) => endAutonomy(d, now)];
    for (const end of ends) {
      covered({ awayBy: "leader", extra: REVIEWS });
      // The seeded task carries no dispatch brief, so its evidence cannot pass it.
      expect(await daemonPass()).toMatchObject({ passed: [], parked: ["g1"] });
      const parked = db.query("SELECT payload FROM events WHERE kind = 'autonomy.parked'").get() as { payload: string };
      expect(JSON.parse(parked.payload)).toMatchObject({ gate: "g1", why: "its task was dispatched without a full brief", leader: true });
      expect(findOpenRunItem(db, "autonomy_parked", runId)!.line).toContain(`flowryn gate pass ${taskId} --gate-id g1 --rationale -`);
      tx(db, () => void end(db, Date.now()));
      expect(await daemonPass()).toMatchObject({ parked: ["g1"] });
      const item = findOpenRunItem(db, "autonomy_parked", runId)!;
      expect(item.full_line ?? item.line).toContain("its task was dispatched without a full brief");
      expect(item.full_line ?? item.line).not.toContain("the user is back");
      expect(item.line).toContain("flowryn approve");
      db.close();
      h.cleanup();
    }
    covered({ awayBy: "leader", extra: REVIEWS });
    const session = leader();
    const input = { tool_name: "Bash", tool_use_id: "t1", tool_input: { command: `flowryn gate pass ${taskId} --gate-id g1 --rationale -` } };
    expect(preToolUse(ctxAs({ role: "leader", session }), input).data).not.toHaveProperty("permission");
    expect(passAs({ role: "leader", session }).data).toMatchObject({ gate: "g1", channel: "autonomous" });
  });

  test("the leader's own pass needs its reason: none, or blank, is refused with nothing recorded", () => {
    for (const rationale of [null, "  \n "]) {
      covered();
      const error = thrown(() => passAs({ role: "leader", session: leader() }, rationale));
      expect(error.code).toBe("bad_args");
      expect(error.help).toContain(`flowryn gate pass ${taskId} --gate-id g1 --rationale -`);
      expect(approvals()).toBe(0);
      expect(gate().state).toBe("open");
      expect(db.query("SELECT COUNT(*) AS n FROM events WHERE kind = 'autonomy.gate_passed'").get()).toEqual({ n: 0 });
      db.close();
      h.cleanup();
    }
  });

  test("a merge gate, or a review gate that is not the user's design review or a verifier's escalation, is never the leader's, away and grant or not", () => {
    covered({ awayBy: SCHEDULE_AWAY_BY });
    const run = getRunWithPolicy(db, runId)!;
    const judges = (g: Pick<GateRow, "kind" | "stage">) => leaderAwayGrant(db, run, g, Date.now());
    expect(judges({ kind: "review", stage: "design" })?.id).toBe("u1");
    expect(judges({ kind: "merge", stage: "design" })).toBeNull();
    expect(judges({ kind: "merge", stage: "ship" })).toBeNull();
    // A QA review gate: the leader's pass still needs the user's word.
    db.query("UPDATE gates SET stage = 'qa' WHERE id = 'g1'").run();
    db.query("UPDATE runs SET stage = 'qa' WHERE id = ?1").run(runId);
    expect(judges(gate())).toBeNull();
    const error = thrown(() => passAs({ role: "leader", session: leader() }));
    expect(error.code).toBe("approval_required");
    expect(error.message).toContain("not the leader's to judge: the qa review is not a design review or a verifier's escalation");
    expect(approvals()).toBe(0);
  });

  test("refused, with nothing recorded and its failed check named, without the away, under an automatic away (consent or not), with no grant in force (none, past its end, ended), or for a worker or reader", () => {
    /** `why`: the check a leader's refusal names; a worker's or reader's has none to name. */
    const refusedFor = (caller: () => Record<string, unknown>, why?: string) => {
      const error = thrown(() => passAs(caller()));
      expect(error.code).toBe("approval_required");
      if (why) expect(error.message).toContain(`not the leader's to judge: ${why}`);
      expect(error.message).not.toContain("bypassPermissions");
      expect(approvals()).toBe(0);
      expect(gate().state).toBe("open");
      db.close();
      h.cleanup();
    };
    const NOT_AWAY = "the user is not away";
    const AUTO = "the away is the automatic one";
    const NO_GRANT = "no unattended-mode grant covers web";
    covered({ away: false });
    refusedFor(() => ({ role: "leader", session: leader() }), NOT_AWAY);
    covered({ awayBy: "auto" });
    refusedFor(() => ({ role: "leader", session: leader() }), AUTO);
    covered({ awayBy: "auto", consent: true });
    refusedFor(() => ({ role: "leader", session: leader() }), AUTO);
    covered({ expiresIn: -HOUR });
    refusedFor(() => ({ role: "leader", session: leader() }), NO_GRANT);
    covered();
    tx(db, () => endAutonomy(db, Date.now()));
    refusedFor(() => ({ role: "leader", session: leader() }), NO_GRANT);
    covered();
    refusedFor(() => ({ role: "worker", runId, taskId }));
    covered();
    refusedFor(() => ({ role: "reader", session: leader() }));
    // The grant is the user's word: no away of any kind stands in for it.
    covered({ awayBy: SCHEDULE_AWAY_BY, expiresIn: -HOUR });
    refusedFor(() => ({ role: "leader", session: leader() }), NO_GRANT);
    covered({ awayBy: "leader", expiresIn: -HOUR });
    refusedFor(() => ({ role: "leader", session: leader() }), NO_GRANT);
    covered({ awayBy: "leader" });
    db.query("UPDATE autonomy_grants SET projects = '[\"api\"]'").run();
    refusedFor(() => ({ role: "leader", session: leader() }), NO_GRANT);
    covered({ awayBy: "leader", consent: true });
    refusedFor(() => ({ role: "worker", runId, taskId }));
    covered({ awayBy: SCHEDULE_AWAY_BY, consent: true });
    refusedFor(() => ({ role: "reader", session: leader() }));
    // Twelve fresh homes in one test: past bun's 5 s default on a loaded host (verify v3349).
  }, 30_000);

  test("assumption: a pass naming a grant that is not the one in force is refused at the gate itself", () => {
    covered({ away: false });
    expect(thrown(() => pass({ channel: "autonomous", actor: "daemon", head: HEAD, config: config(), leaderAway: "u1" })).code).toBe("approval_required");
    tx(db, () => startAway(db, { until: Date.now() + 8 * HOUR, words: null, by: "human", now: Date.now() }));
    expect(thrown(() => pass({ channel: "autonomous", actor: "daemon", head: HEAD, config: config(), leaderAway: "u9" })).code).toBe("approval_required");
    expect(approvals()).toBe(0);
  });

  test("a verifier's escalated gate is the leader's too: parked with the leader's step, not prompted, passed under the grant as the leader's", async () => {
    covered({ verify: true });
    expect(await daemonPass()).toMatchObject({ passed: [], parked: ["g1"] });
    const parked = db.query("SELECT payload FROM events WHERE kind = 'autonomy.parked'").get() as { payload: string };
    expect(JSON.parse(parked.payload)).toMatchObject({ gate: "g1", why: ESCALATED_AWAY_WHY, leader: true });
    const item = findOpenRunItem(db, "autonomy_parked", runId)!;
    expect(item.line).toContain(`flowryn gate pass ${taskId} --gate-id g1`);
    expect(`${item.line}\n${item.full_line ?? ""}`).not.toContain("flowryn approve");
    const session = leader();
    const input = { tool_name: "Bash", tool_use_id: "t1", tool_input: { command: `flowryn gate pass ${taskId} --gate-id g1` } };
    expect(preToolUse(ctxAs({ role: "leader", session }), input).data).not.toHaveProperty("permission");
    expect(passAs({ role: "leader", session }).data).toMatchObject({ gate: "g1", stage: "verify", channel: "autonomous", next: "ship" });
    expect(gate().state).toBe("passed");
    const approval = db.query("SELECT channel, actor FROM approvals").get() as { channel: string; actor: string };
    expect(approval.channel).toBe("autonomous");
    expect(approval.actor).toContain(`judged by leader ${session}`);
    expect(JSON.parse((db.query("SELECT payload FROM events WHERE kind = 'autonomy.gate_passed'").get() as { payload: string }).payload)).toMatchObject({ autonomy: "u1", by: "leader", gate: "g1", stage: "verify" });
  });

  test("a verifier's escalated gate is refused, with nothing recorded, under the automatic away, without one, or once the user is back; back hands its park to the user", async () => {
    const refusedFor = () => {
      expect(thrown(() => passAs({ role: "leader", session: leader() })).code).toBe("approval_required");
      expect(approvals()).toBe(0);
      expect(gate().state).toBe("open");
    };
    const done = () => {
      db.close();
      h.cleanup();
    };
    covered({ verify: true, awayBy: "auto" });
    refusedFor();
    done();
    covered({ verify: true, away: false });
    refusedFor();
    done();
    covered({ verify: true });
    await daemonPass();
    tx(db, () => endAway(db, "back", Date.now()));
    refusedFor();
    expect(await daemonPass()).toMatchObject({ parked: ["g1"] });
    const open = db.query("SELECT line FROM items WHERE kind = 'autonomy_parked' AND state IN ('open','presented')").all() as { line: string }[];
    expect(open).toHaveLength(1);
    expect(open[0]!.line).toContain(ESCALATED_WHY);
    expect(open[0]!.line).not.toContain("gate pass");
    expect(thrown(() => pass({ channel: "autonomous", actor: "daemon", head: HEAD, config: config(), leaderAway: "u1" })).code).toBe("approval_required");
    expect(approvals()).toBe(0);
  });

  test("the leader sends a verifier's escalated gate back to build with gate changes", () => {
    covered({ verify: true });
    const changes = GATE_VERBS.find((v) => v.name === "gate changes")!;
    const out = tx(db, () => changes.apply!(ctxAs({ role: "leader", session: leader() }), { task: taskId, body: "Claim c1 still fails: fix the empty-name check." }, { grant: null, revival: null }));
    expect(out.data).toMatchObject({ gate: "g1", state: "changes", to: "build" });
    expect(approvals()).toBe(0);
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
