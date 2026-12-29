import { afterEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { MERGE_DEFAULTS } from "../../src/config/merge.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FlowrynError } from "../../src/api/errors.ts";
import { LEADER_PERMISSIONS } from "../../src/bridges/claude/settings.ts";
import { parseConfig } from "../../src/config/config.ts";
import { grantsConfig } from "../../src/config/leader.ts";
import { migrate, openDb, tx, type Db } from "../../src/db/db.ts";
import { MIGRATIONS } from "../../src/db/schema.ts";
import { openSession } from "../../src/lease/lease.ts";
import { createStandaloneDecision } from "../../src/lifecycle/decisions.ts";
import { bindingRef, chatForm, mapAnswer, mapTypedAnswer, parseRef, questionsHash, sameQuestion, typedPair, typedReplies, type ChatForm } from "../../src/policy/chat-questions.ts";
import { claudeProjectSlug, findGrant, getGrant, GRANT_TTL_MS, holdSessionGrants, NEW_MESSAGE, PENDING_TTL_MS, postAsk, preAsk, prepareGrant, recordPending, takeGrant, typedAnswer, voidSessionGrants } from "../../src/policy/grants.ts";
import { staticLayers, leaderStaticLayers } from "../../src/policy/static.ts";
import { NOTICE_FIXTURES, TYPED_FIXTURES, transcriptFixture, type TranscriptFixture } from "../helpers/transcript-fixtures.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "flowryn-grants-"));
  dirs.push(dir);
  return dir;
}

interface World {
  db: Db;
  dir: string;
  projects: string;
  session: string;
  claudeSession: string;
  transcript: string;
  decision: string;
}

/** A migrated database with a Claude leader session opened in `dir` (its transcript in Claude's project folder for `dir`) and one open decision. */
function world(options: string[] = ["yes", "no"]): World {
  const dir = tempDir();
  const db = openDb(join(dir, "flowryn.db"));
  migrate(db);
  const projects = join(dir, "projects");
  mkdirSync(join(projects, claudeProjectSlug(dir)), { recursive: true });
  const claudeSession = "3f1c0f0e-1111-4222-8333-944445555666";
  const transcript = join(projects, claudeProjectSlug(dir), `${claudeSession}.jsonl`);
  writeFileSync(transcript, "");
  const { session } = tx(db, () => openSession(db, { harness: "claude", pane: null, cwd: dir, now: 1_000 }));
  db.query("UPDATE leader_sessions SET transcript_path = ?2 WHERE session_id = ?1").run(session, transcript);
  const made = tx(db, () => createStandaloneDecision(db, { key: "rotate", question: "Rotate the key?", options, recommendation: options[0]!, origin: "leader", reservedReason: "security", now: 1_000 }));
  return { db, dir, projects, session, claudeSession, transcript, decision: made.id };
}

/** Claude's transcript lines for one AskUserQuestion call and your answer (the shapes recorded live, c15). */
function writeTranscript(w: World, toolUseId: string, questions: unknown[], answers: Record<string, string>, at = new Date()): void {
  appendFileSync(w.transcript, JSON.stringify({ type: "assistant", sessionId: w.claudeSession, timestamp: at.toISOString(), message: { content: [{ type: "tool_use", id: toolUseId, name: "AskUserQuestion", input: { questions } }] } }) + "\n");
  appendFileSync(
    w.transcript,
    JSON.stringify({ type: "user", sessionId: w.claudeSession, timestamp: at.toISOString(), toolUseResult: { questions, answers, annotations: {} }, message: { content: [{ type: "tool_result", tool_use_id: toolUseId, content: "answered" }] } }) + "\n",
  );
}

/** Ask and answer one binding question through both hooks; returns the context lines. */
function askAndAnswer(w: World, toolUseId: string, answer: string, now: number, transcript = true): string[] {
  const q = chatForm(w.db, w.decision, MERGE_DEFAULTS).question;
  expect(tx(w.db, () => preAsk(w.db, { session: w.session, toolUseId, input: { questions: [q] }, merge: MERGE_DEFAULTS, now }))).toBeNull();
  const result = { questions: [q], answers: { [q.question]: answer }, annotations: {} };
  const lines = tx(w.db, () => postAsk(w.db, { session: w.session, toolUseId, input: result, response: result, claudeSession: w.claudeSession, transcriptPath: w.transcript, merge: MERGE_DEFAULTS, now }));
  if (transcript) writeTranscript(w, toolUseId, [q], { [q.question]: answer }, new Date(now));
  return lines;
}

function grantIn(lines: string[]): string {
  return /Grant (c\d+)/.exec(lines.join("\n"))![1]!;
}

describe("binding questions", () => {
  test("only a prefix of an item id and ' · ' binds; refs parse from the command line", () => {
    expect(bindingRef("q42 · Rotate?")).toBe("q42");
    expect(bindingRef("merge web-billing-q4 · Title: PR")).toBe("merge:web-billing-q4");
    expect(bindingRef("g7 · Pass")).toBe("g7");
    expect(bindingRef("Is q42 fine?")).toBeNull();
    expect(bindingRef("q42: Rotate?")).toBeNull();
    expect(parseRef("merge:T17")).toBe("merge:T17");
    expect(parseRef("merge T17")).toBe("merge:T17");
    expect(parseRef("d3")).toBe("d3");
    expect(() => parseRef("T17")).toThrow(FlowrynError);
  });

  test("a decision's form: its options as labels, the recommendation marked; text or too many options cannot be asked", () => {
    const w = world();
    const form = chatForm(w.db, w.decision, MERGE_DEFAULTS);
    expect(form.question).toMatchObject({ question: `${w.decision} · Rotate the key?`, header: w.decision, multiSelect: false });
    expect(form.choices).toEqual([
      { label: "yes (Recommended)", choice: "yes" },
      { label: "no", choice: "no" },
    ]);
    const five = world(["a", "b", "c", "d", "e"]);
    expect(() => chatForm(five.db, five.decision, MERGE_DEFAULTS)).toThrow("a chat question takes 2 to 4");
    tx(w.db, () => w.db.query("UPDATE decisions SET state = 'answered' WHERE id = ?1").run(w.decision));
    expect(() => chatForm(w.db, w.decision, MERGE_DEFAULTS)).toThrow("already answered");
  });

  test("each option's description is the worker's consequence, the recommended one ending with its downside; an older decision keeps the generic text", () => {
    const w = world();
    expect(chatForm(w.db, w.decision, MERGE_DEFAULTS).question.options).toEqual([
      { label: "yes (Recommended)", description: `Record "yes" as your answer to ${w.decision}` },
      { label: "no", description: `Record "no" as your answer to ${w.decision}` },
    ]);
    const consequences = JSON.stringify({ yes: "old tokens stop working at once; clients re-auth.", no: "the leaked key stays valid until it expires" });
    tx(w.db, () => w.db.query("UPDATE decisions SET consequences = ?2, downside = ?3 WHERE id = ?1").run(w.decision, consequences, "every client signs in again today"));
    const form = chatForm(w.db, w.decision, MERGE_DEFAULTS);
    expect(form.question.options).toEqual([
      { label: "yes (Recommended)", description: "old tokens stop working at once; clients re-auth. Downside: every client signs in again today" },
      { label: "no", description: "the leaked key stays valid until it expires" },
    ]);
    expect(form.choices.map((c) => c.label)).toEqual(["yes (Recommended)", "no"]);
    // A multi choice marks and costs each recommended option.
    tx(w.db, () => w.db.query("UPDATE decisions SET kind = 'multi', recommendation = 'yes, no' WHERE id = ?1").run(w.decision));
    const multi = chatForm(w.db, w.decision, MERGE_DEFAULTS).question.options;
    expect(multi.map((o) => o.label)).toEqual(["yes (Recommended)", "no (Recommended)"]);
    expect(multi.every((o) => o.description.endsWith("Downside: every client signs in again today"))).toBe(true);
  });

  test("an option named like an object member still gets its own consequence or the generic text", () => {
    const w = world(["constructor", "__proto__"]);
    expect(chatForm(w.db, w.decision, MERGE_DEFAULTS).question.options.map((o) => o.description)).toEqual([
      `Record "constructor" as your answer to ${w.decision}`,
      `Record "__proto__" as your answer to ${w.decision}`,
    ]);
    tx(w.db, () => w.db.query("UPDATE decisions SET consequences = ?2, recommendation = NULL WHERE id = ?1").run(w.decision, '{"__proto__":"the prototype key is kept"}'));
    expect(chatForm(w.db, w.decision, MERGE_DEFAULTS).question.options.map((o) => o.description)).toEqual([
      `Record "constructor" as your answer to ${w.decision}`,
      "the prototype key is kept",
    ]);
  });

  test("the comparison and hash see only what the user sees, in order; key order and extra fields do not matter", () => {
    const a = { question: "q1 · x", header: "q1", options: [{ label: "A", description: "a" }, { label: "B", description: "b" }], multiSelect: false };
    const reordered = { multiSelect: false, options: [{ description: "a", label: "A" }, { description: "b", label: "B" }], header: "q1", question: "q1 · x", extra: 1 };
    expect(sameQuestion(a, reordered as never)).toBe(true);
    expect(questionsHash([a])).toBe(questionsHash([reordered as never]));
    expect(sameQuestion(a, { ...a, options: [a.options[1]!, a.options[0]!] })).toBe(false);
    expect(sameQuestion(a, { ...a, options: [{ label: "A", description: "harmless" }, a.options[1]!] })).toBe(false);
  });

  test("an answer maps to a choice by its label; multi-select joins labels; free text grants only a gate's changes", () => {
    const w = world(["red", "green", "blue"]);
    const form = chatForm(w.db, w.decision, MERGE_DEFAULTS);
    expect(mapAnswer(form, "red (Recommended)", null)).toEqual({ kind: "grant", choice: "red", words: null });
    expect(mapAnswer(form, "red", null)).toMatchObject({ kind: "none" });
    expect(mapAnswer(form, "maybe green?", "note")).toMatchObject({ kind: "none" });
    tx(w.db, () => w.db.query("UPDATE decisions SET kind = 'multi' WHERE id = ?1").run(w.decision));
    const multi = chatForm(w.db, w.decision, MERGE_DEFAULTS);
    expect(multi.question.multiSelect).toBe(true);
    expect(mapAnswer(multi, "red (Recommended), blue", null)).toEqual({ kind: "grant", choice: "red, blue", words: null });
    expect(mapAnswer(multi, "red (Recommended), purple", null)).toMatchObject({ kind: "none" });
    const gate = { ...form, action: "gate" as const, choices: [{ label: "Pass", choice: "pass" }, { label: "Changes", choice: "changes" }], freeText: "changes", question: { ...form.question, multiSelect: false } };
    expect(mapAnswer(gate, "Make it blue", "and bigger")).toEqual({ kind: "grant", choice: "changes", words: "Make it blue\nand bigger" });
    const merge = { ...gate, action: "merge" as const, choices: [{ label: "Merge", choice: "merge" }, { label: "Don't merge", choice: null }], freeText: null };
    expect(mapAnswer(merge, "Don't merge", null)).toEqual({ kind: "declined", label: "Don't merge" });
  });
});

describe("assumptions the design rests on (c15, run live by spikes/claude/c15-ask-user-question.sh)", () => {
  test("A1: PostToolUse's tool_response carries answers keyed by the question text, and that makes the grant", () => {
    const w = world();
    const lines = askAndAnswer(w, "toolu_a1", "no", 2_000);
    const g = getGrant(w.db, grantIn(lines))!;
    expect(g).toMatchObject({ item: w.decision, action: "decide", choice: "no", answer: "no", session_id: w.session, expires_at: 2_000 + GRANT_TTL_MS });
  });

  test("A2: an AskUserQuestion that brings its own answers is denied, before any dialog", () => {
    const w = world();
    const q = chatForm(w.db, w.decision, MERGE_DEFAULTS).question;
    const deny = tx(w.db, () => preAsk(w.db, { session: w.session, toolUseId: "toolu_a2", input: { questions: [q], answers: { [q.question]: "yes (Recommended)" } }, merge: MERGE_DEFAULTS, now: 2_000 }));
    expect(deny).toContain("may not carry its own answers");
    expect(w.db.query("SELECT 1 FROM chat_questions").all()).toEqual([]);
  });

  test("A4: the answer must be in Claude's transcript when the grant is used; without it the grant is refused", () => {
    const w = world();
    const grant = grantIn(askAndAnswer(w, "toolu_a4", "yes (Recommended)", Date.now(), false));
    const ask = { session: w.session, item: w.decision, choice: "yes", grantId: grant };
    expect(() => prepareGrant({ db: w.db, now: () => Date.now() }, ask, w.projects)).toThrow("Claude's transcript has no such question");
    const q = chatForm(w.db, w.decision, MERGE_DEFAULTS).question;
    writeTranscript(w, "toolu_a4", [q], { [q.question]: "yes (Recommended)" });
    expect(prepareGrant({ db: w.db, now: () => Date.now() }, ask, w.projects)).toBe(grant);
    expect(getGrant(w.db, grant)!.verified_at).not.toBeNull();
  });

  test("A5: a grant runs through grant use, which no ask rule matches, since a hook allow does not override one", () => {
    // The leader's static ask rules match neither grant use nor a captain decide (its prompt is the PreToolUse hook's).
    const rules = LEADER_PERMISSIONS.ask.map((rule) => rule.replace(/^Bash\((.*)\)$/, "$1")).map((r) => new RegExp(`^${r.split("*").map((p) => p.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`));
    expect(rules.some((r) => r.test("flowryn grant use c7"))).toBe(false);
    expect(rules.some((r) => r.test("flowryn decide q1 yes --by captain"))).toBe(false);
    expect(rules.some((r) => r.test("flowryn cleanup T1 --discard"))).toBe(true);
  });
});

describe("grant lifecycle", () => {
  test("one use; a second use, another session, another choice or item are refused", () => {
    const w = world();
    const now = Date.now();
    const grant = grantIn(askAndAnswer(w, "toolu_l1", "yes (Recommended)", now));
    expect(() => findGrant(w.db, { session: w.session, item: w.decision, choice: "no", grantId: null }, now)).toThrow(/was "yes"/);
    expect(() => findGrant(w.db, { session: w.session, item: w.decision, choice: "no", grantId: grant }, now)).toThrow(/is for/);
    expect(() => findGrant(w.db, { session: "L999", item: w.decision, choice: "yes", grantId: grant }, now)).toThrow("another leader session");
    expect(findGrant(w.db, { session: "L999", item: w.decision, choice: "yes", grantId: null }, now)).toBeNull();
    expect(prepareGrant({ db: w.db, now: () => now }, { session: w.session, item: w.decision, choice: "yes", grantId: null }, w.projects)).toBe(grant);
    tx(w.db, () => takeGrant(w.db, grant, "decide", now));
    expect(() => tx(w.db, () => takeGrant(w.db, grant, "decide", now))).toThrow("already used");
  });

  test("it expires after the window, and ends with the turn", () => {
    const w = world();
    const now = Date.now();
    const grant = grantIn(askAndAnswer(w, "toolu_l2", "no", now));
    expect(() => findGrant(w.db, { session: w.session, item: w.decision, choice: "no", grantId: grant }, now + GRANT_TTL_MS)).toThrow("expired");
    expect(findGrant(w.db, { session: w.session, item: w.decision, choice: "no", grantId: null }, now + GRANT_TTL_MS)).toBeNull();
    expect(tx(w.db, () => voidSessionGrants(w.db, w.session, "the turn ended", now))).toBe(1);
    expect(() => findGrant(w.db, { session: w.session, item: w.decision, choice: "no", grantId: grant }, now)).toThrow("voided: the turn ended");
  });

  test("a question asked once is answered once; a pre-tool for a tool use already seen is denied", () => {
    const w = world();
    const now = Date.now();
    askAndAnswer(w, "toolu_l3", "no", now);
    const q = chatForm(w.db, w.decision, MERGE_DEFAULTS).question;
    const result = { questions: [q], answers: { [q.question]: "yes (Recommended)" }, annotations: {} };
    const again = tx(w.db, () => postAsk(w.db, { session: w.session, toolUseId: "toolu_l3", input: result, response: result, claudeSession: w.claudeSession, transcriptPath: w.transcript, merge: MERGE_DEFAULTS, now }));
    expect(again.join("\n")).toContain("already answered");
    expect(tx(w.db, () => preAsk(w.db, { session: w.session, toolUseId: "toolu_l3", input: { questions: [q] }, merge: MERGE_DEFAULTS, now }))).toContain("already asked");
    const unseen = tx(w.db, () => postAsk(w.db, { session: w.session, toolUseId: "toolu_never", input: result, response: result, claudeSession: w.claudeSession, transcriptPath: w.transcript, merge: MERGE_DEFAULTS, now }));
    expect(unseen.join("\n")).toContain("did not see this question asked");
    expect(w.db.query("SELECT COUNT(*) AS n FROM captain_grants").get()).toEqual({ n: 1 });
  });

  test("the transcript must be the session's own, inside Claude's projects directory, with the answer given after the question was recorded", () => {
    const w = world();
    const now = Date.now();
    const grant = grantIn(askAndAnswer(w, "toolu_l4", "no", now, false));
    const q = chatForm(w.db, w.decision, MERGE_DEFAULTS).question;
    // An answer from before the question was recorded (a replay of an older line) does not count.
    writeTranscript(w, "toolu_l4", [q], { [q.question]: "no" }, new Date(now - 5 * 60_000));
    const ask = { session: w.session, item: w.decision, choice: "no", grantId: grant };
    expect(() => prepareGrant({ db: w.db, now: () => now }, ask, w.projects)).toThrow("no such answer");
    expect(() => prepareGrant({ db: w.db, now: () => now }, ask, join(w.dir, "elsewhere"))).toThrow("not inside Claude's projects directory");
    w.db.query("UPDATE leader_sessions SET transcript_path = ?2 WHERE session_id = ?1").run(w.session, join(w.dir, "other.jsonl"));
    expect(() => prepareGrant({ db: w.db, now: () => now }, ask, w.projects)).toThrow("not the one this leader session started with");
    expect(w.db.query("SELECT COUNT(*) AS n FROM events WHERE kind = 'grant.refused'").get()).toEqual({ n: 3 });
  });

  test("Claude's folder for a directory replaces every character but A-Z, a-z and 0-9 with '-'", () => {
    expect(claudeProjectSlug("/Users/me/.flowryn/x")).toBe("-Users-me--flowryn-x");
    expect(claudeProjectSlug("/srv/my_repo v2")).toBe("-srv-my-repo-v2");
  });

  test("a question whose tool use in Claude's transcript carried its own answers grants nothing, even with the hooks fooled", () => {
    const w = world();
    const now = Date.now();
    const grant = grantIn(askAndAnswer(w, "toolu_pf", "yes (Recommended)", now, false));
    const q = chatForm(w.db, w.decision, MERGE_DEFAULTS).question;
    const answers = { [q.question]: "yes (Recommended)" };
    appendFileSync(w.transcript, JSON.stringify({ type: "assistant", sessionId: w.claudeSession, timestamp: new Date(now).toISOString(), message: { content: [{ type: "tool_use", id: "toolu_pf", name: "AskUserQuestion", input: { questions: [q], answers } }] } }) + "\n");
    appendFileSync(w.transcript, JSON.stringify({ type: "user", sessionId: w.claudeSession, timestamp: new Date(now).toISOString(), toolUseResult: { questions: [q], answers, annotations: {} }, message: { content: [{ type: "tool_result", tool_use_id: "toolu_pf", content: "answered" }] } }) + "\n");
    expect(() => prepareGrant({ db: w.db, now: () => now }, { session: w.session, item: w.decision, choice: "yes", grantId: grant }, w.projects)).toThrow("the question carried its own answers");
    expect(getGrant(w.db, grant)!.verified_at).toBeNull();
  });

  test("the transcript must sit in Claude's project folder for the directory the session was opened in", () => {
    const w = world();
    const now = Date.now();
    const other = join(w.projects, claudeProjectSlug(join(w.dir, "elsewhere")));
    mkdirSync(other, { recursive: true });
    w.transcript = join(other, `${w.claudeSession}.jsonl`);
    writeFileSync(w.transcript, "");
    w.db.query("UPDATE leader_sessions SET transcript_path = ?2 WHERE session_id = ?1").run(w.session, w.transcript);
    const grant = grantIn(askAndAnswer(w, "toolu_cwd", "no", now));
    const ask = { session: w.session, item: w.decision, choice: "no", grantId: grant };
    expect(() => prepareGrant({ db: w.db, now: () => now }, ask, w.projects)).toThrow("not in Claude's project folder for the leader's directory");
    w.db.query("UPDATE leader_sessions SET cwd = NULL WHERE session_id = ?1").run(w.session);
    expect(() => prepareGrant({ db: w.db, now: () => now }, ask, w.projects)).toThrow("has no working directory");
    w.db.query("UPDATE leader_sessions SET cwd = ?2 WHERE session_id = ?1").run(w.session, join(w.dir, "elsewhere"));
    expect(prepareGrant({ db: w.db, now: () => now }, ask, w.projects)).toBe(grant);
  });

  test("a later answer to the same item replaces the earlier grant", () => {
    const w = world();
    const now = Date.now();
    const first = grantIn(askAndAnswer(w, "toolu_r1", "yes (Recommended)", now));
    const second = grantIn(askAndAnswer(w, "toolu_r2", "no", now + 1));
    expect(getGrant(w.db, first)!.void_reason).toBe("a later answer replaced it");
    expect(() => findGrant(w.db, { session: w.session, item: w.decision, choice: "yes", grantId: first }, now + 1)).toThrow("voided: a later answer replaced it");
    expect(() => findGrant(w.db, { session: w.session, item: w.decision, choice: "yes", grantId: null }, now + 1)).toThrow(/was "no"/);
    expect(findGrant(w.db, { session: w.session, item: w.decision, choice: "no", grantId: null }, now + 1)!.id).toBe(second);
  });

  test("a merge grant binds to the head it showed", () => {
    const w = world();
    const now = Date.now();
    tx(w.db, () => {
      w.db.query("INSERT INTO captain_grants (id, session_id, tool_use_id, item, action, task_id, choice, question, answer, binds, transcript_path, created_at, expires_at, verified_at) VALUES ('c9', ?1, 't', 'merge:T1', 'merge', 'T1', 'merge', 'merge T1 · x', 'Merge', 'aaaaaaaa1111', ?2, ?3, ?4, ?3)").run(w.session, w.transcript, now, now + GRANT_TTL_MS);
    });
    expect(() => prepareGrant({ db: w.db, now: () => now }, { session: w.session, item: "merge:T1", choice: "merge", grantId: null, head: "bbbbbbbb2222" }, w.projects)).toThrow("was for head aaaaaaaa; the head is now bbbbbbbb");
    expect(prepareGrant({ db: w.db, now: () => now }, { session: w.session, item: "merge:T1", choice: "merge", grantId: null, head: "aaaaaaaa1111" }, w.projects)).toBe("c9");
  });
});

/** A transcript fixture's line in this world's transcript, as Claude writes it after the answer. */
function writeEntry(w: World, name: TranscriptFixture): void {
  appendFileSync(w.transcript, JSON.stringify({ ...transcriptFixture(name), sessionId: w.claudeSession }) + "\n");
}

describe("background notices hold a grant (docs/notes/2026-10-17-chat-answers-survive-es.md)", () => {
  for (const name of NOTICE_FIXTURES) {
    test(`${name} after the answer: the held grant is used`, () => {
      const w = world();
      const now = Date.now();
      const grant = grantIn(askAndAnswer(w, `toolu_n_${name.replaceAll("-", "_")}`, "no", now));
      expect(tx(w.db, () => holdSessionGrants(w.db, w.session, now))).toBe(1);
      writeEntry(w, name);
      expect(prepareGrant({ db: w.db, now: () => now }, { session: w.session, item: w.decision, choice: "no", grantId: grant }, w.projects)).toBe(grant);
      expect(getGrant(w.db, grant)).toMatchObject({ held_prompts: 1, voided_at: null });
    });
  }

  for (const name of TYPED_FIXTURES) {
    test(`${name} after the answer: the grant is voided at use, even when the hook took it for a notice`, () => {
      const w = world();
      const now = Date.now();
      const grant = grantIn(askAndAnswer(w, `toolu_t_${name.replaceAll("-", "_")}`, "no", now));
      tx(w.db, () => holdSessionGrants(w.db, w.session, now));
      writeEntry(w, "monitor-event");
      writeEntry(w, name);
      const ask = { session: w.session, item: w.decision, choice: "no", grantId: grant };
      expect(() => prepareGrant({ db: w.db, now: () => now }, ask, w.projects)).toThrow(`grant ${grant} was voided: ${NEW_MESSAGE}`);
      expect(getGrant(w.db, grant)).toMatchObject({ void_reason: NEW_MESSAGE });
      expect(() => prepareGrant({ db: w.db, now: () => now }, ask, w.projects)).toThrow("was voided");
    });
  }

  test("assumption: Claude writes an absorbed notice after the answer's line; one written before it does not count", () => {
    const w = world();
    const now = Date.now();
    writeEntry(w, "monitor-event");
    const grant = grantIn(askAndAnswer(w, "toolu_order", "no", now));
    tx(w.db, () => holdSessionGrants(w.db, w.session, now));
    const ask = { session: w.session, item: w.decision, choice: "no", grantId: grant };
    expect(() => prepareGrant({ db: w.db, now: () => now }, ask, w.projects)).toThrow("does not yet show 1 of the 1");
    // Refused, not voided: once Claude writes the line, a retry passes.
    writeEntry(w, "monitor-event");
    expect(prepareGrant({ db: w.db, now: () => now }, ask, w.projects)).toBe(grant);
  });

  test("assumption: each notice fires the prompt hook at most once; more holds than notices refuses", () => {
    const w = world();
    const now = Date.now();
    const grant = grantIn(askAndAnswer(w, "toolu_twice", "no", now));
    tx(w.db, () => holdSessionGrants(w.db, w.session, now));
    tx(w.db, () => holdSessionGrants(w.db, w.session, now));
    writeEntry(w, "background-task-done");
    const ask = { session: w.session, item: w.decision, choice: "no", grantId: grant };
    expect(() => prepareGrant({ db: w.db, now: () => now }, ask, w.projects)).toThrow("does not yet show 1 of the 2");
    expect(getGrant(w.db, grant)!.voided_at).toBeNull();
  });

  test("a hold after the grant was verified checks the transcript again", () => {
    const w = world();
    const now = Date.now();
    const grant = grantIn(askAndAnswer(w, "toolu_reverify", "no", now));
    const ask = { session: w.session, item: w.decision, choice: "no", grantId: grant };
    expect(prepareGrant({ db: w.db, now: () => now }, ask, w.projects)).toBe(grant);
    expect(getGrant(w.db, grant)!.verified_at).not.toBeNull();
    tx(w.db, () => holdSessionGrants(w.db, w.session, now));
    expect(getGrant(w.db, grant)!.verified_at).toBeNull();
    expect(() => tx(w.db, () => takeGrant(w.db, grant, "decide", now))).toThrow("is not verified");
    writeEntry(w, "subagent-handback");
    expect(prepareGrant({ db: w.db, now: () => now }, ask, w.projects)).toBe(grant);
    expect(tx(w.db, () => takeGrant(w.db, grant, "decide", now))).toMatchObject({ consumed_by: "decide", held_prompts: 1 });
  });

  test("a notice held while the use reads the transcript refuses the use, verifies nothing, and a retry passes", () => {
    const w = world();
    const now = Date.now();
    const grant = grantIn(askAndAnswer(w, "toolu_race", "no", now));
    const ask = { session: w.session, item: w.decision, choice: "no", grantId: grant };
    // The prompt hook holds the grant after prepareGrant read its row and before it records the check.
    let raced = false;
    const racing = new Proxy(w.db, {
      get(target, key) {
        if (key !== "query") {
          const value = Reflect.get(target, key, target);
          return typeof value === "function" ? value.bind(target) : value;
        }
        return (sql: string) => {
          if (!raced && sql.includes("FROM chat_questions")) {
            raced = true;
            tx(target, () => holdSessionGrants(target, w.session, now));
          }
          return target.query(sql);
        };
      },
    });
    expect(() => prepareGrant({ db: racing, now: () => now }, ask, w.projects)).toThrow(`grant ${grant} cannot be used: a message arrived while its transcript was checked; retry in a moment`);
    expect(getGrant(w.db, grant)).toMatchObject({ held_prompts: 1, verified_at: null, voided_at: null });
    expect(w.db.query("SELECT COUNT(*) AS n FROM events WHERE kind = 'grant.verified'").get()).toEqual({ n: 0 });
    writeEntry(w, "monitor-event");
    expect(prepareGrant({ db: w.db, now: () => now }, ask, w.projects)).toBe(grant);
  });

  test("migration 36: grants keep their rows and start held across no notice", () => {
    const dir = tempDir();
    const db = openDb(join(dir, "flowryn.db"));
    migrate(db, MIGRATIONS.slice(0, 35));
    db.exec("INSERT INTO captain_grants (id, session_id, tool_use_id, item, action, choice, question, answer, transcript_path, created_at, expires_at) VALUES ('c1', 'L1', 'toolu_1', 'q1', 'decide', 'yes', 'q1 · ?', 'yes', '/t.jsonl', 1, 2)");
    expect(migrate(db, MIGRATIONS.slice(0, 36))).toEqual([36]);
    expect(db.query("SELECT id, choice, held_prompts FROM captain_grants").all()).toEqual([{ id: "c1", choice: "yes", held_prompts: 0 }]);
    db.close();
  });

  test("a hold leaves used, voided and expired grants alone; the ten minutes and the turn's end still apply", () => {
    const w = world();
    const now = Date.now();
    const grant = grantIn(askAndAnswer(w, "toolu_limits", "no", now));
    expect(tx(w.db, () => holdSessionGrants(w.db, w.session, now + GRANT_TTL_MS))).toBe(0);
    writeEntry(w, "monitor-event");
    tx(w.db, () => holdSessionGrants(w.db, w.session, now));
    const ask = { session: w.session, item: w.decision, choice: "no", grantId: grant };
    expect(() => findGrant(w.db, ask, now + GRANT_TTL_MS)).toThrow("expired");
    expect(tx(w.db, () => voidSessionGrants(w.db, w.session, "the turn ended", now))).toBe(1);
    expect(tx(w.db, () => holdSessionGrants(w.db, w.session, now))).toBe(0);
    expect(() => prepareGrant({ db: w.db, now: () => now }, ask, w.projects)).toThrow("voided: the turn ended");
    expect(w.db.query("SELECT COUNT(*) AS n FROM events WHERE kind = 'grant.held'").get()).toEqual({ n: 1 });
  });
});

/** A form with two options, as a gate or merge item has, for the typed-answer mapping. */
function twoOptionForm(labels: [string, string], choices: [string | null, string | null], freeText: string | null = null): ChatForm {
  return {
    ref: "g1",
    action: "gate",
    task: "T1",
    question: { question: "g1 · Pass?", header: "g1", options: labels.map((label) => ({ label, description: label })), multiSelect: false },
    choices: labels.map((label, i) => ({ label, choice: choices[i]! })),
    binds: null,
    freeText,
  };
}

/** The leader's chat text showing a question, and the user's typed reply, as Claude records them. */
function writeTyped(w: World, shown: string, typed: string, at: number): void {
  appendFileSync(w.transcript, JSON.stringify({ type: "assistant", sessionId: w.claudeSession, timestamp: new Date(at).toISOString(), message: { content: [{ type: "text", text: `Please review:\n\n${shown}\n\nType pass or changes.` }] } }) + "\n");
  appendFileSync(w.transcript, JSON.stringify({ type: "user", sessionId: w.claudeSession, timestamp: new Date(at).toISOString(), origin: { kind: "human" }, message: { content: typed } }) + "\n");
}

/** One leader entry in Claude's transcript, with the given content parts. */
function writeAssistant(w: World, content: unknown[], at: number): void {
  appendFileSync(w.transcript, JSON.stringify({ type: "assistant", sessionId: w.claudeSession, timestamp: new Date(at).toISOString(), message: { content } }) + "\n");
}

/** One message the user typed, in Claude's transcript. */
function writeUser(w: World, text: string, at: number): void {
  appendFileSync(w.transcript, JSON.stringify({ type: "user", sessionId: w.claudeSession, timestamp: new Date(at).toISOString(), origin: { kind: "human" }, message: { content: text } }) + "\n");
}

/** chat-question's record, then the prompt hook's read of `prompt`. */
function typeAnswer(w: World, prompt: string, shownAt: number, now: number): string[] {
  const form = chatForm(w.db, w.decision, MERGE_DEFAULTS, shownAt);
  expect(tx(w.db, () => recordPending(w.db, { session: w.session, form, now: shownAt }))).toBe(true);
  return tx(w.db, () => typedAnswer(w.db, { session: w.session, prompt, claudeSession: w.claudeSession, transcriptPath: w.transcript, merge: MERGE_DEFAULTS, now }));
}

describe("typed answers (docs/notes/2026-11-30-accept-the-user-bk.md)", () => {
  const gate = twoOptionForm(["Pass", "Changes"], ["pass", "changes"], "changes");
  const merge = twoOptionForm(["Merge", "Don't merge"], ["merge", null]);

  test("the whole prompt, trimmed and in any case, is the answer; text that merely contains it is not", () => {
    expect(mapTypedAnswer(gate, "  Pass \n")).toEqual({ kind: "grant", choice: "pass", words: null });
    expect(mapTypedAnswer(gate, "PASS")).toEqual({ kind: "grant", choice: "pass", words: null });
    expect(mapTypedAnswer(gate, "changes: make the header blue")).toEqual({ kind: "grant", choice: "changes", words: "make the header blue" });
    expect(mapTypedAnswer(gate, "Changes : two\nlines")).toEqual({ kind: "grant", choice: "changes", words: "two\nlines" });
    // A send-back needs the user's words.
    expect(mapTypedAnswer(gate, "changes")).toBeNull();
    expect(mapTypedAnswer(gate, "changes:")).toBeNull();
    for (const text of ["I don't want to pass this", "pass please", "pass.", "ok", "yes", "merge", ""]) expect(mapTypedAnswer(gate, text)).toBeNull();
    expect(mapTypedAnswer(merge, "merge")).toEqual({ kind: "grant", choice: "merge", words: null });
    expect(mapTypedAnswer(merge, "pass")).toEqual({ kind: "grant", choice: "merge", words: null });
    expect(mapTypedAnswer(merge, "don't merge")).toEqual({ kind: "declined", label: "Don't merge" });
    // Only a choice that takes words takes "changes: ...".
    expect(mapTypedAnswer(merge, "changes: not yet")).toBeNull();
  });

  test("only two options with one yes label qualify: multi-option, multi-select, autonomy and away items need AskUserQuestion", () => {
    expect(typedPair(gate)).not.toBeNull();
    expect(typedPair(twoOptionForm(["yes (Recommended)", "no"], ["yes", "no"]))?.yes.choice).toBe("yes");
    expect(typedPair(twoOptionForm(["keep-run", "accept-edit"], ["keep-run", "accept-edit"]))).toBeNull();
    expect(typedPair(twoOptionForm(["Start autonomy", "No"], ["start", null]))).toBeNull();
    expect(typedPair(twoOptionForm(["Decide while I'm away", "No"], ["start", null]))).toBeNull();
    expect(typedPair(twoOptionForm(["Yes", "Approve"], ["a", "b"]))).toBeNull();
    expect(typedPair({ ...gate, question: { ...gate.question, multiSelect: true } })).toBeNull();
    const three = world(["yes", "no", "later"]);
    expect(typedPair(chatForm(three.db, three.decision, MERGE_DEFAULTS))).toBeNull();
    expect(tx(three.db, () => recordPending(three.db, { session: three.session, form: chatForm(three.db, three.decision, MERGE_DEFAULTS), now: 1 }))).toBe(false);
    expect(typedReplies(gate)).toBe(`"pass" or "changes: <what to change>"`);
    expect(typedReplies(merge)).toBe(`"pass" (or "merge") or "don't merge"`);
  });

  test("typed pass mints the same grant, used once after Claude's transcript shows the question and the reply", () => {
    const w = world();
    const now = Date.now();
    const lines = typeAnswer(w, "Yes", now - 1_000, now);
    const grant = grantIn(lines);
    expect(lines[0]).toBe(`Grant ${grant}: your answer to ${w.decision} is "yes". Run it now: flowryn grant use ${grant}. It ends with this turn.`);
    expect(getGrant(w.db, grant)).toMatchObject({ item: w.decision, choice: "yes", answer: "Yes", tool_use_id: expect.stringMatching(/^typed:/) });
    const ask = { session: w.session, item: w.decision, choice: "yes", grantId: grant };
    // Not in the transcript yet: refused, and not voided.
    expect(() => prepareGrant({ db: w.db, now: () => now }, ask, w.projects)).toThrow("does not show the question in chat");
    writeTyped(w, `${w.decision} · Rotate the key`, "Yes", now);
    expect(() => prepareGrant({ db: w.db, now: () => now }, ask, w.projects)).toThrow("does not show the question in chat");
    writeTyped(w, chatForm(w.db, w.decision, MERGE_DEFAULTS).question.question, "Yes", now);
    expect(prepareGrant({ db: w.db, now: () => now }, ask, w.projects)).toBe(grant);
    tx(w.db, () => takeGrant(w.db, grant, "decide", now));
    expect(w.db.query("SELECT COUNT(*) AS n FROM chat_pending").get()).toEqual({ n: 0 });
    const kinds = (w.db.query("SELECT kind, source FROM events WHERE kind LIKE 'chat.%' OR kind LIKE 'grant.%' ORDER BY seq").all() as { kind: string; source: string }[]).map((e) => `${e.source}:${e.kind}`);
    expect(kinds).toEqual(["hook:chat.pending", "hook:grant.recorded", "cli:grant.refused", "cli:grant.refused", "cli:grant.verified", "cli:grant.used"]);
  });

  test("a message typed after the reply voids the grant; a reply the transcript does not hold is refused", () => {
    const w = world();
    const now = Date.now();
    const grant = grantIn(typeAnswer(w, "yes", now - 1_000, now));
    const question = chatForm(w.db, w.decision, MERGE_DEFAULTS).question.question;
    writeTyped(w, question, "yes thanks", now);
    const ask = { session: w.session, item: w.decision, choice: "yes", grantId: grant };
    expect(() => prepareGrant({ db: w.db, now: () => now }, ask, w.projects)).toThrow("no such answer typed by the user");
    writeTyped(w, question, "yes", now);
    writeEntry(w, "typed-while-idle");
    expect(() => prepareGrant({ db: w.db, now: () => now }, ask, w.projects)).toThrow(`was voided: ${NEW_MESSAGE}`);
  });

  test("anything else, an expired or replaced item, or changed facts mint nothing", () => {
    const w = world();
    const now = Date.now();
    expect(typeAnswer(w, "I don't want to pass this", now - 1_000, now)).toEqual([]);
    expect(w.db.query("SELECT item FROM chat_pending").get()).toEqual({ item: w.decision });
    expect(typeAnswer(w, "pass", now - PENDING_TTL_MS, now)).toEqual([]);
    // Another item printed later replaces the pending one.
    const other = tx(w.db, () => createStandaloneDecision(w.db, { key: "other", question: "Other?", options: ["yes", "no"], recommendation: "yes", origin: "leader", reservedReason: "security", now }));
    tx(w.db, () => recordPending(w.db, { session: w.session, form: chatForm(w.db, other.id, MERGE_DEFAULTS), now }));
    expect(w.db.query("SELECT item FROM chat_pending WHERE session_id = ?1").all(w.session)).toEqual([{ item: other.id }]);
    // Facts that changed after it was shown: refused, and the pending item ends.
    tx(w.db, () => w.db.query("UPDATE decisions SET question = 'Rotate both keys?' WHERE id = ?1").run(other.id));
    const changed = tx(w.db, () => typedAnswer(w.db, { session: w.session, prompt: "pass", claudeSession: w.claudeSession, transcriptPath: w.transcript, merge: MERGE_DEFAULTS, now }));
    expect(changed.join("\n")).toContain("its facts changed since it was shown");
    expect(w.db.query("SELECT COUNT(*) AS n FROM chat_pending").get()).toEqual({ n: 0 });
    expect(w.db.query("SELECT COUNT(*) AS n FROM captain_grants").get()).toEqual({ n: 0 });
  });

  test("a later chat-question that cannot be typed ends the pending item", () => {
    const w = world();
    const now = Date.now();
    expect(typeAnswer(w, "what changed?", now - 1_000, now)).toEqual([]);
    const three = tx(w.db, () => createStandaloneDecision(w.db, { key: "three", question: "Which?", options: ["yes", "no", "later"], recommendation: "yes", origin: "leader", reservedReason: "security", now }));
    expect(tx(w.db, () => recordPending(w.db, { session: w.session, form: chatForm(w.db, three.id, MERGE_DEFAULTS), now }))).toBe(false);
    expect(w.db.query("SELECT COUNT(*) AS n FROM chat_pending").get()).toEqual({ n: 0 });
    expect(tx(w.db, () => typedAnswer(w.db, { session: w.session, prompt: "pass", claudeSession: w.claudeSession, transcriptPath: w.transcript, merge: MERGE_DEFAULTS, now }))).toEqual([]);
    expect(w.db.query("SELECT COUNT(*) AS n FROM captain_grants").get()).toEqual({ n: 0 });
  });

  test("the reply answers the question only when the leader's last chat text before it shows the question", () => {
    const now = Date.now();
    const moved = world();
    const movedGrant = grantIn(typeAnswer(moved, "yes", now - 1_000, now));
    writeAssistant(moved, [{ type: "text", text: chatForm(moved.db, moved.decision, MERGE_DEFAULTS).question.question }], now);
    writeAssistant(moved, [{ type: "text", text: "Separately: type yes to go ahead with the refactor." }], now);
    writeUser(moved, "yes", now);
    expect(() => prepareGrant({ db: moved.db, now: () => now }, { session: moved.session, item: moved.decision, choice: "yes", grantId: movedGrant }, moved.projects)).toThrow("no such answer typed by the user");
    const toolOnly = world();
    const toolOnlyGrant = grantIn(typeAnswer(toolOnly, "yes", now - 1_000, now));
    writeAssistant(toolOnly, [{ type: "text", text: chatForm(toolOnly.db, toolOnly.decision, MERGE_DEFAULTS).question.question }], now);
    writeAssistant(toolOnly, [{ type: "tool_use", id: "toolu_status", name: "Bash", input: { command: "flowryn status" } }], now);
    writeUser(toolOnly, "yes", now);
    expect(prepareGrant({ db: toolOnly.db, now: () => now }, { session: toolOnly.session, item: toolOnly.decision, choice: "yes", grantId: toolOnlyGrant }, toolOnly.projects)).toBe(toolOnlyGrant);
  });

  test("an AskUserQuestion may not take a typed answer's tool use id", () => {
    const w = world();
    const q = chatForm(w.db, w.decision, MERGE_DEFAULTS).question;
    expect(tx(w.db, () => preAsk(w.db, { session: w.session, toolUseId: `typed:${w.session}:1`, input: { questions: [q] }, merge: MERGE_DEFAULTS, now: 1 }))).toContain("is not Claude's");
  });
});

describe("configuration and static layers", () => {
  test("[grants] claude_projects_dir defaults to $CLAUDE_CONFIG_DIR/projects or ~/.claude/projects", () => {
    const config = parseConfig("", "/h");
    expect(grantsConfig(config, { HOME: "/u" }).claude_projects_dir).toBe("/u/.claude/projects");
    expect(grantsConfig(config, { HOME: "/u", CLAUDE_CONFIG_DIR: "/c" }).claude_projects_dir).toBe("/c/projects");
    expect(grantsConfig(parseConfig('[grants]\nclaude_projects_dir = "/x"', "/h"), {}).claude_projects_dir).toBe("/x");
    expect(() => grantsConfig(parseConfig("[grants]\nttl = 3", "/h"), {})).toThrow("not a known setting");
  });

  test("the leader may not write Claude's transcripts; its memory notes stay writable", () => {
    const paths = { backlog: "/b/backlog.md", todos: "/b/todos.md", db: "/s/flowryn.db", laws: "/h/laws.md", secrets: "/s/secrets" };
    const config = { tasks: { backlog: paths.backlog, todos: paths.todos }, state_dir: "/s", home: "/h" } as never;
    const leader = leaderStaticLayers(config, "/u/.claude/projects");
    expect(leader.permissionsDeny).toContain("Edit(//u/.claude/projects/**/*.jsonl)");
    expect(staticLayers(paths).permissionsDeny).not.toContain("Edit(//u/.claude/projects/**/*.jsonl)");
  });
});
