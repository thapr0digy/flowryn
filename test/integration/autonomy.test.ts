import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { DOC_TEMPLATES } from "../../src/lifecycle/brief-templates.ts";
import { stampOf } from "../../src/policy/autonomy.ts";
import { filledDesignPage } from "../helpers/design-page.ts";
import type { FakeClaudeLeader } from "../helpers/fake-claude-leader.ts";
import { makeRepo } from "../helpers/fleet-env.ts";
import { REPO_ROOT, waitUntil } from "../helpers/harness.ts";
import { Pty } from "../helpers/pty.ts";
import { makeShipEnv, type ShipEnv } from "../helpers/ship-env.ts";
import { useIntegrationTimeout } from "../helpers/integration-timeout.ts";

useIntegrationTimeout();

/**
 * Unattended mode end to end (docs/notes/2026-11-05-unattended-mode-one-9e.md): a real daemon,
 * the fake GitHub over the project's bare origin, fake workers and a landing-queue project that
 * is not yolo. With the standing approval granted from your terminal, spec'd ships go from
 * dispatch through an automatic design pass, build and ship to the queue's merge with no human
 * input; a ship that asks a destructive question parks alone; `flowryn back` prints the
 * Autonomous section. And the security bar: who can and cannot grant it, and what it never covers.
 */

let env: ShipEnv | null = null;
const ptys: Pty[] = [];
const MAIN = join(REPO_ROOT, "src/main.ts");
afterEach(async () => {
  for (const pty of ptys.splice(0)) pty.kill();
  await env?.cleanup();
  env = null;
}, 30_000);

const STEPS = ["printf ' 1 pass\\n 0 fail\\n 1 expect() calls\\nRan 1 tests across 1 file. [1.00ms]\\n'"];
const CONFIG = `[projects.web]\nverify = ${JSON.stringify(STEPS)}\nlanding = "queue"\n`;
const SPEC = "# Build spec\\n\\n## Approach\\nWrite one file.\\n\\n## Files and interfaces\\nOne file.\\n\\n## Data and schema\\nOne table.\\n\\n## Error handling\\nRefuse loudly.\\n\\n## Security\\nNo token in logs.\\n\\n## Test plan\\nRead it back.\\n\\n## Rejected alternatives\\nNone: the only way.";
const HANDOFF = "## Done\\nWrote it.\\n\\n## Deviations\\nNone.\\n\\n## Risks\\nNone.";
const PAGE = filledDesignPage().replace("</details>", '<a href="spec.md">The build spec</a></details>');

/** A full ship brief (so autonomy may pass its review) whose Verification section carries the fake worker's steps. */
function brief(title: string, steps: string[]): string {
  return `${title}\n\n${DOC_TEMPLATES.ship.replace(/^<one-line title>\n/, "").replace(/\{\{[^}]*\}\}/g, "Written in full by the leader.")}\n${steps.join("\n")}\n`;
}

function designThenShip(file: string, apiUrl: string, before: string[] = []): string[] {
  return [
    ...before,
    `FAKE: write design/design.html ${PAGE}`,
    `FAKE: write design/spec.md ${SPEC}`,
    "FAKE: stage-done --review lavish:design/design.html --page $FLOWRYN_REPORT_DIR/design/design.html",
    `FAKE: commit ${file} ${file}`,
    `FAKE: write handoff.md ${HANDOFF}`,
    "FAKE: stage-done --handoff-file $FLOWRYN_REPORT_DIR/handoff.md",
    "FAKE: push",
    `FAKE: pr ${apiUrl} acme/web`,
    "FAKE: deliver-pr",
  ];
}

function rows<T>(e: ShipEnv, sql: string, ...params: string[]): T[] {
  const db = e.fleet.h.db();
  try {
    return db.query(sql).all(...params) as T[];
  } finally {
    db.close();
  }
}

async function dispatch(e: ShipEnv, title: string, steps: string[], extra: string[] = []): Promise<{ task: string; run: string }> {
  const reply = await e.fleet.json(["dispatch", "web", "--kind", "ship", "--harness", "claude", ...extra, "--body-file", "-"], { env: { FLOWRYN_TOKEN: e.leaderToken() }, stdin: brief(title, steps) });
  if (reply.code !== 0) throw new Error(`dispatch: ${JSON.stringify(reply.reply)}`);
  return reply.reply.data as { task: string; run: string };
}

/** Grant from your terminal: begin, then confirm with the code it showed (the /dev/tty read is the CLI's, tested through a pty below). */
async function grantFromTerminal(e: ShipEnv, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const begun = await e.call("autonomy.begin", args);
  if (!begun.ok) throw new Error(`autonomy.begin: ${JSON.stringify(begun.error)}`);
  const data = begun.data as { challenge: string; code: string };
  const confirmed = await e.call("autonomy.confirm", { challenge: data.challenge, code: data.code, actor: "tester" });
  if (!confirmed.ok) throw new Error(`autonomy.confirm: ${JSON.stringify(confirmed.error)}`);
  return confirmed.data as Record<string, unknown>;
}

/** You, in your own terminal: `flowryn away --autonomous` in a real pty, typing back what `answer` makes of the code it shows. */
async function awayInShell(e: ShipEnv, answer: (code: string) => string): Promise<{ code: number; text: string }> {
  const pty = Pty.spawn(["bun", MAIN, "away", "--autonomous", "--projects", "web", "--until", "+2h"], e.fleet.h.env, REPO_ROOT);
  ptys.push(pty);
  const [, code] = await pty.waitFor(/Type (\S+) to grant it/);
  await pty.type(`${answer(code!)}\n`);
  return { code: await pty.exited, text: pty.text() };
}

describe("unattended mode", () => {
  test(
    "from your terminal: piped input is refused, a wrong code grants nothing, the code read from /dev/tty grants it on cli-tty",
    async () => {
      env = await makeShipEnv({ mode: "direct-PR", yolo: false, extraConfig: CONFIG });
      const e = env;
      const piped = await e.fleet.json(["away", "--autonomous", "--projects", "web", "--until", "+2h"], { env: { FLOWRYN_TOKEN: "" } });
      expect(piped.reply.error).toMatchObject({ code: "human_only" });
      const wrong = await awayInShell(e, (code) => (code === "ZZZZ" ? "YYYY" : "ZZZZ"));
      expect(wrong.code).not.toBe(0);
      expect(wrong.text).toContain("the code does not match; nothing was granted");
      expect(rows(e, "SELECT 1 FROM autonomy_grants")).toHaveLength(0);
      const right = await awayInShell(e, (code) => code);
      expect(right.code).toBe(0);
      expect(rows(e, "SELECT id, channel FROM autonomy_grants")).toEqual([{ id: "u1", channel: "cli-tty" }]);
    },
    { timeout: 60_000 },
  );

  test(
    "two spec'd ships run dispatch → design auto-pass → build → ship → queue merge with no input; a destructive question parks its ship alone; back prints all three",
    async () => {
      env = await makeShipEnv({ mode: "direct-PR", yolo: false, extraConfig: CONFIG });
      const e = env;
      e.github.repo("acme/web").defaultChecks = [];
      expect((await e.fleet.json(["project", "set", "web", "--workflow", "feature"])).code).toBe(0);
      const started = await grantFromTerminal(e, { projects: "web", until: "+8h", body: "Ship the queue overnight" });
      expect(started).toMatchObject({ autonomy: "u1", projects: "web", channel: "cli-tty" });
      expect((await e.call("show", { target: "autonomy" })).data).toMatchObject({ autonomy: "u1", state: "live" });

      const one = await dispatch(e, "First file", designThenShip("one.txt", e.github.apiUrl));
      // Sensitive work merges on the standing approval too.
      const two = await dispatch(e, "Second file", designThenShip("two.txt", e.github.apiUrl), ["--sensitive"]);
      const three = await dispatch(e, "Third file", designThenShip("three.txt", e.github.apiUrl, ["FAKE: ask keep,drop Should I drop the legacy users table before the migration?"]));

      await waitUntil(() => rows(e, "SELECT 1 FROM runs WHERE task_id IN (?1, ?2) AND state IN ('landed','cleaned')", one.task, two.task).length === 2, 120_000, "both spec'd ships landed");
      const passes = rows<{ task_id: string; channel: string }>(e, "SELECT r.task_id, a.channel FROM gates g JOIN runs r ON r.id = g.run_id JOIN approvals a ON a.id = g.approval_id WHERE g.kind = 'review' AND g.state = 'passed' ORDER BY r.task_id");
      expect(passes.filter((p) => p.task_id === one.task || p.task_id === two.task).map((p) => p.channel)).toEqual(["autonomous", "autonomous"]);
      const merges = rows<{ task_id: string; channel: string; actor: string }>(e, "SELECT m.task_id, a.channel, a.actor FROM merges m JOIN approvals a ON a.id = m.approval_id ORDER BY m.requested_at");
      expect(merges.map((m) => m.channel)).toEqual(["autonomous", "autonomous"]);
      expect(merges.every((m) => m.actor.includes("standing approval u1"))).toBe(true);

      // The third waits alone: its question open for you, its task held, a morning item; its gate never opened.
      const parked = rows<{ id: string; state: string; autonomy_state: string }>(e, "SELECT id, state, autonomy_state FROM decisions WHERE task_id = ?1", three.task);
      expect(parked).toEqual([expect.objectContaining({ state: "open", autonomy_state: "parked" })]);
      expect(rows(e, "SELECT 1 FROM items WHERE kind = 'autonomy_parked' AND task_id = ?1 AND state IN ('open','presented')", three.task)).toHaveLength(1);
      expect(rows(e, "SELECT 1 FROM gates WHERE run_id = ?1", three.run)).toHaveLength(0);
      // Every autonomous action is an event naming the grant.
      const kinds = rows<{ kind: string; payload: string }>(e, "SELECT kind, payload FROM events WHERE kind LIKE 'autonomy.%' ORDER BY seq");
      for (const k of kinds) expect(JSON.parse(k.payload).autonomy).toBe("u1");
      expect(kinds.filter((k) => k.kind === "autonomy.gate_passed")).toHaveLength(2);

      const back = await e.call("back", {});
      expect(back.ok).toBe(true);
      const text = ((back.data as { brief: string[] }).brief ?? []).join("\n");
      expect(back.data).toMatchObject({ autonomy: "u1 ended (back)" });
      expect(text).toContain("Autonomous (u1: ended (back), projects web");
      expect(text).toContain("Gates passed (2):");
      expect(text).toContain("Merged (2):");
      expect(text).toContain(`${three.task}) on ${parked[0]!.id}: a destructive question`);
      expect(text).toContain("spec ");
      expect(text).toContain("https://");
      // Ended: nothing more is granted.
      expect(rows(e, "SELECT 1 FROM autonomy_grants WHERE ended_at IS NULL")).toHaveLength(0);
    },
    { timeout: 240_000 },
  );

  test(
    "a task the leader holds (flowryn hold) keeps its design review open under the grant while another passes; fleet shows the hold; release lets it pass",
    async () => {
      env = await makeShipEnv({ mode: "direct-PR", yolo: false, extraConfig: CONFIG });
      const e = env;
      expect((await e.fleet.json(["project", "set", "web", "--workflow", "feature"])).code).toBe(0);
      const design = (file: string) => designThenShip(file, e.github.apiUrl).slice(0, 3).concat("FAKE: sleep 60000");
      const held = await dispatch(e, "Held file", design("held.txt"));
      const free = await dispatch(e, "Free file", design("free.txt"));
      for (const r of [held, free]) await e.fleet.waitRun(r.run, (row) => row.stage_state === "review", "its design review");

      const leader = { env: { FLOWRYN_TOKEN: e.leaderToken() } };
      const hold = await e.fleet.json(["hold", held.task, "--body-file", "-"], { ...leader, stdin: "the user wants to see the mockups first" });
      expect(hold.code).toBe(0);
      const fleet = (await e.fleet.json(["fleet"], leader)).reply.data as { fleet: { id: string; needs: string }[] };
      expect(fleet.fleet.find((r) => r.id === held.task)?.needs).toBe("held: the user wants to see the mockups first");

      await grantFromTerminal(e, { projects: "web", until: "+2h" });
      const passedBy = (run: string) => rows<{ channel: string }>(e, "SELECT a.channel FROM gates g JOIN approvals a ON a.id = g.approval_id WHERE g.run_id = ?1 AND g.kind = 'review' AND g.state = 'passed'", run);
      // The pass that passed the free task's review saw the held one too, and left it open and unparked.
      await waitUntil(() => passedBy(free.run).length === 1, 30_000, "the free task's design review passed");
      expect(rows(e, "SELECT state FROM gates WHERE run_id = ?1 AND kind = 'review'", held.run)).toEqual([{ state: "open" }]);
      expect(rows(e, "SELECT 1 FROM items WHERE kind = 'autonomy_parked' AND task_id = ?1", held.task)).toHaveLength(0);

      const release = await e.fleet.json(["release", held.task, "--body-file", "-"], { ...leader, stdin: "Continue: the user approved the mockups." });
      expect(release.code).toBe(0);
      await waitUntil(() => passedBy(held.run).length === 1, 30_000, "the held task's design review passed after the release");
      expect(passedBy(held.run)).toEqual([{ channel: "autonomous" }]);
      const kinds = rows<{ kind: string }>(e, "SELECT kind FROM events WHERE task_id = ?1 AND kind IN ('run.held', 'run.released') ORDER BY seq", held.task).map((r) => r.kind);
      expect(kinds).toEqual(["run.held", "run.released"]);
    },
    { timeout: 120_000 },
  );

  test(
    "on a project that merges by hand (no landing queue, auto_merge off) a delivered, not-yolo PR is verified and merged under the grant, and only while it lasts",
    async () => {
      env = await makeShipEnv({ mode: "direct-PR", yolo: false, extraConfig: `[projects.web]\nverify = ${JSON.stringify(STEPS)}\n` });
      const e = env;
      e.github.repo("acme/web").defaultChecks = [];
      const steps = ["FAKE: commit manual.txt manual", "FAKE: push", `FAKE: pr ${e.github.apiUrl} acme/web`, "FAKE: deliver-pr"];
      // Delivered before the grant: nothing merges by itself.
      const before = await dispatch(e, "Manual merge", steps);
      await e.fleet.waitRun(before.run, (r) => r.state === "ready", "the delivery");
      expect(rows(e, "SELECT 1 FROM auto_merges WHERE run_id = ?1 AND merge = 1", before.run)).toHaveLength(0);
      await grantFromTerminal(e, { projects: "web", until: "+2h" });
      await waitUntil(() => rows(e, "SELECT 1 FROM runs WHERE id = ?1 AND state IN ('landed','cleaned')", before.run).length === 1, 90_000, "the merge under the grant");
      const merge = rows<{ channel: string; actor: string }>(e, "SELECT a.channel, a.actor FROM merges m JOIN approvals a ON a.id = m.approval_id WHERE m.task_id = ?1", before.task);
      expect(merge).toEqual([expect.objectContaining({ channel: "autonomous" })]);
      expect(merge[0]!.actor).toContain("standing approval u1");
    },
    { timeout: 150_000 },
  );

  test(
    "a worker can neither start autonomy nor reach its terminal verbs; a leader cannot without the user's chat answer; your socket call without the /dev/tty code grants nothing",
    async () => {
      env = await makeShipEnv({ mode: "direct-PR", yolo: false, extraConfig: CONFIG });
      const e = env;
      const worker = await dispatch(e, "Worker tries", [
        "FAKE: verb away --autonomous --projects web --until +2h",
        "FAKE: verb back",
        "FAKE: sleep 120000",
      ]);
      const replies = await e.replies(worker.task, 2);
      expect(replies[0]!.code).toBe(77);
      expect(replies[1]!.code).toBe(77);

      const leader = await e.fleet.json(["away", "--autonomous", "--projects", "web", "--until", "+2h"], { env: { FLOWRYN_TOKEN: e.leaderToken() } });
      expect(leader.code).toBe(2);
      expect(leader.reply.error).toMatchObject({ code: "approval_required" });
      const human = await e.call("away", { autonomous: true, projects: "web", until: "+2h" });
      expect(human.error).toMatchObject({ code: "approval_required" });
      const leaderBegin = await e.call("autonomy.begin", { projects: "web", until: "+2h" }, e.leaderToken());
      expect(leaderBegin.ok).toBe(false);
      const wrongCode = await e.call("autonomy.begin", { projects: "web", until: "+2h" });
      const challenge = (wrongCode.data as { challenge: string }).challenge;
      expect((await e.call("autonomy.confirm", { challenge, code: "ZZZZ", actor: "x" })).error).toMatchObject({ code: "challenge_failed" });
      expect((await e.call("autonomy.begin", { projects: "web", until: "+7d1m" })).error).toMatchObject({ code: "bad_args" });
      expect(rows(e, "SELECT 1 FROM autonomy_grants")).toHaveLength(0);
    },
    { timeout: 60_000 },
  );

  test(
    "the Claude leader starts it only with your answer to the binding question for exactly those terms",
    async () => {
      env = await makeShipEnv({ mode: "direct-PR", yolo: false, extraConfig: CONFIG });
      const e = env;
      const leader: FakeClaudeLeader = await e.claude();
      await leader.start();
      const refused = await e.fleet.json(["away", "--autonomous", "--projects", "web", "--until", "+2h"], { env: { FLOWRYN_TOKEN: e.leaderToken() } });
      expect(refused.code).toBe(2);
      const help = String((refused.reply.error as { help: string }).help);
      const ref = /flowryn chat-question (autonomy:\S+)/.exec(help)?.[1];
      expect(ref).toBeDefined();
      const asked = await e.fleet.json(["chat-question", ref!], { env: { FLOWRYN_TOKEN: e.leaderToken() } });
      const q = JSON.parse((asked.reply.data as { question: string }).question);
      const answered = await leader.ask([q], { answers: { [q.question]: "Start autonomy" }, notes: { [q.question]: "back at 8" } });
      expect(answered.denied).toBe(false);
      const grant = /Grant (c\d+)/.exec(answered.contexts.join("\n"))?.[1];
      expect(grant).toBeDefined();
      const used = await leader.runBash(`flowryn grant use ${grant} --json`, { approve: false });
      expect(used.code).toBe(0);
      expect(JSON.parse(used.stdout).data).toMatchObject({ autonomy: "u1", channel: "claude-chat", ran: "away" });
      const row = rows<{ channel: string; grant_id: string; words: string }>(e, "SELECT channel, grant_id, words FROM autonomy_grants WHERE id = 'u1'")[0]!;
      expect(row).toMatchObject({ channel: "claude-chat", grant_id: grant, words: "back at 8" });
      // The grant is used once; a second use, or the same command again, starts nothing.
      expect((await leader.runBash(`flowryn grant use ${grant} --json`, { approve: false })).code).toBe(2);
    },
    { timeout: 60_000 },
  );

  test(
    "a leader's plain away prints the autonomy question to ask now, leaving out a project the grant would refuse; the user's answer starts exactly that; a live grant asks nothing",
    async () => {
      env = await makeShipEnv({ mode: "direct-PR", yolo: false, extraConfig: CONFIG });
      const e = env;
      const other = makeRepo(join(e.fleet.h.home, "other-repo"));
      expect((await e.fleet.json(["project", "add", other, "--id", "other", "--mode", "local-only"], { env: { FLOWRYN_TOKEN: e.leaderToken() } })).code).toBe(0);
      const leader: FakeClaudeLeader = await e.claude();
      await leader.start();
      const seed = e.fleet.h.db();
      try {
        seed.query("INSERT INTO chat_pending (session_id, item, question_hash, created_at) SELECT session_id, 'merge:t1', 'h', ?1 FROM leader_lease").run(Date.now());
      } finally {
        seed.close();
      }
      expect(rows(e, "SELECT item FROM chat_pending")).toEqual([{ item: "merge:t1" }]);
      const away = await e.fleet.json(["away", "--until", "+2h"], { env: { FLOWRYN_TOKEN: e.leaderToken() } });
      expect(away.code).toBe(0);
      // A newer question supersedes the pending one: a typed "pass" no longer answers merge:t1.
      expect(rows(e, "SELECT item FROM chat_pending")).toEqual([]);
      const data = away.reply.data as { away: string; autonomy: string; ask: string; question: string; left_out: string };
      expect(data).toMatchObject({ away: "started", autonomy: "ask", left_out: "other (no verify steps)" });
      expect(data.ask).toMatch(/^autonomy:web@\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);
      expect(JSON.stringify(away.reply.hints)).toContain("AskUserQuestion");
      // assumption: the printed question is the one chat-question prints for that item, so the hooks bind the answer to it.
      const asked = await e.fleet.json(["chat-question", data.ask], { env: { FLOWRYN_TOKEN: e.leaderToken() } });
      expect((asked.reply.data as { question: string }).question).toBe(data.question);
      expect(rows(e, "SELECT 1 FROM autonomy_grants")).toHaveLength(0);
      const q = JSON.parse(data.question);
      const answered = await leader.ask([q], { answers: { [q.question]: "Start autonomy" } });
      const grant = /Grant (c\d+)/.exec(answered.contexts.join("\n"))?.[1];
      expect(grant).toBeDefined();
      const used = await leader.runBash(`flowryn grant use ${grant} --json`, { approve: false });
      expect(used.code).toBe(0);
      expect(JSON.parse(used.stdout).data).toMatchObject({ autonomy: "u1", projects: "web", ran: "away" });
      const again = await e.fleet.json(["away", "--until", "+3h"], { env: { FLOWRYN_TOKEN: e.leaderToken() } });
      expect(again.reply.data).toMatchObject({ away: "extended", autonomy: expect.stringMatching(/^live u1 until /) });
      expect(again.reply.data).not.toHaveProperty("question");
    },
    { timeout: 60_000 },
  );

  test(
    "a leader's away with no project a grant would take still starts, names each project left out, and keeps the away question; your terminal's away prints no autonomy fields",
    async () => {
      env = await makeShipEnv({ mode: "direct-PR", yolo: false });
      const e = env;
      const leader: FakeClaudeLeader = await e.claude();
      await leader.start();
      const away = await e.fleet.json(["away", "--until", "+2h"], { env: { FLOWRYN_TOKEN: e.leaderToken() } });
      expect(away.code).toBe(0);
      expect(away.reply.data).toMatchObject({ away: "started", autonomy: "none", left_out: "web (no verify steps)" });
      expect(JSON.stringify(away.reply.hints)).toContain("flowryn chat-question away:");
      const named = await e.fleet.json(["away", "--until", "+2h", "--projects", "web"], { env: { FLOWRYN_TOKEN: e.leaderToken() } });
      expect(named.code).not.toBe(0);
      expect(JSON.stringify(named.reply)).toContain("--projects belongs to --autonomous");
      const mine = await e.call("away", { until: "+3h" }, null);
      expect(mine.ok).toBe(true);
      expect(mine.data).not.toHaveProperty("autonomy");
    },
    { timeout: 60_000 },
  );

  test(
    "a 7-day grant is asked as one; renew re-grants the same projects for the same span only on the user's Renew, never on the leader's own call or a No",
    async () => {
      env = await makeShipEnv({ mode: "direct-PR", yolo: false, extraConfig: CONFIG });
      const e = env;
      const leader: FakeClaudeLeader = await e.claude();
      await leader.start();
      const week = await e.fleet.json(["away", "--autonomous", "--projects", "web", "--until", "+7d"], { env: { FLOWRYN_TOKEN: e.leaderToken() } });
      const weekRef = /flowryn chat-question (autonomy:\S+)/.exec(String((week.reply.error as { help: string }).help))?.[1];
      const weekQ = JSON.parse(((await e.fleet.json(["chat-question", weekRef!], { env: { FLOWRYN_TOKEN: e.leaderToken() } })).reply.data as { question: string }).question);
      expect(weekQ.question).toContain("(at most 7 days) for project web?");

      await grantFromTerminal(e, { projects: "web", until: "+2h" });
      const ref = `autonomy-renew:web@${stampOf(rows<{ expires_at: number }>(e, "SELECT expires_at FROM autonomy_grants WHERE id = 'u1'")[0]!.expires_at)}`;
      // The leader's own call renews nothing: it needs the user's answer.
      const self = await e.fleet.json(["away", "--autonomous", "--renew", ref], { env: { FLOWRYN_TOKEN: e.leaderToken() } });
      expect(self.code).toBe(2);
      expect(self.reply.error).toMatchObject({ code: "approval_required" });
      expect(String((self.reply.error as { help: string }).help)).toContain(`flowryn chat-question ${ref}`);
      // Nor does the user's own socket call without the chat answer.
      expect((await e.call("away", { autonomous: true, renew: ref })).error).toMatchObject({ code: "approval_required" });

      const asked = await e.fleet.json(["chat-question", ref], { env: { FLOWRYN_TOKEN: e.leaderToken() } });
      const q = JSON.parse((asked.reply.data as { question: string }).question);
      expect(q.question).toContain("Renew unattended mode for project web for 2 hours from your answer, on the terms of u1");
      const declined = await leader.ask([q], { answers: { [q.question]: "No" } });
      expect(declined.contexts.join("\n")).toContain("nothing is granted");
      expect(rows(e, "SELECT 1 FROM autonomy_grants")).toHaveLength(1);

      const answered = await leader.ask([q], { answers: { [q.question]: "Renew" } });
      const grant = /Grant (c\d+)/.exec(answered.contexts.join("\n"))?.[1];
      expect(grant).toBeDefined();
      const used = await leader.runBash(`flowryn grant use ${grant} --json`, { approve: false });
      expect(used.code).toBe(0);
      expect(JSON.parse(used.stdout).data).toMatchObject({ autonomy: "u2", projects: "web", channel: "claude-chat", ran: "away" });
      const [u1, u2] = rows<{ id: string; started_at: number; expires_at: number; end_reason: string | null; grant_id: string | null }>(e, "SELECT id, started_at, expires_at, end_reason, grant_id FROM autonomy_grants ORDER BY id");
      expect(u1).toMatchObject({ id: "u1", end_reason: "superseded" });
      expect(u2).toMatchObject({ id: "u2", end_reason: null, grant_id: grant });
      expect(Math.abs(u2!.expires_at - u2!.started_at - 2 * 3_600_000)).toBeLessThan(60_000);
      const started = rows<{ payload: string }>(e, "SELECT payload FROM events WHERE kind = 'autonomy.started' ORDER BY seq").map((r) => JSON.parse(r.payload));
      expect(started.at(-1)).toMatchObject({ autonomy: "u2", renews: "u1", superseded: "u1" });
      // u1 is no longer the latest grant: its renew item names u2 now if u2 ends in the same minute, else nothing.
      const again = await e.fleet.json(["chat-question", ref], { env: { FLOWRYN_TOKEN: e.leaderToken() } });
      if (again.reply.error) expect(again.reply.error).toMatchObject({ code: "not_found" });
      else expect((again.reply.data as { question: string }).question).toContain("on the terms of u2 ");
      expect(JSON.stringify(again.reply)).not.toContain("terms of u1");
    },
    { timeout: 60_000 },
  );

  test(
    "the standing consent (away brings unattended mode): only the user's chat answer records it, a leader cannot record or widen it, and then any away brings unattended mode until off",
    async () => {
      env = await makeShipEnv({ mode: "direct-PR", yolo: false, extraConfig: CONFIG });
      const e = env;
      const leader: FakeClaudeLeader = await e.claude();
      await leader.start();
      const asLeader = { env: { FLOWRYN_TOKEN: e.leaderToken() } };
      const refused = await e.fleet.json(["unattended", "on", "--projects", "web"], asLeader);
      expect(refused.code).toBe(2);
      expect(refused.reply.error).toMatchObject({ code: "approval_required", help: expect.stringContaining("flowryn chat-question unattended:web") });
      // A direct daemon call from your side records nothing either: the terminal's /dev/tty code does.
      expect((await e.call("unattended on", { projects: "web" })).error).toMatchObject({ code: "approval_required" });

      const asked = await e.fleet.json(["chat-question", "unattended:web"], asLeader);
      const q = JSON.parse((asked.reply.data as { question: string }).question);
      expect(q.question).toStartWith("unattended web · From now on, should every away");
      const answered = await leader.ask([q], { answers: { [q.question]: "Every away" } });
      const grant = /Grant (c\d+)/.exec(answered.contexts.join("\n"))?.[1];
      expect(grant).toBeDefined();
      // The grant names web alone: the leader cannot spend it on more projects.
      const otherRepo = makeRepo(join(e.fleet.h.home, "other-repo"));
      expect((await e.fleet.json(["project", "add", otherRepo, "--id", "other", "--mode", "local-only"], asLeader)).code).toBe(0);
      const used = await leader.runBash(`flowryn grant use ${grant} --json`, { approve: false });
      expect(used.code).toBe(0);
      expect(JSON.parse(used.stdout).data).toMatchObject({ projects: "web", ran: "unattended on", now: "starts with your next away" });
      expect(rows(e, "SELECT 1 FROM autonomy_grants")).toHaveLength(0);
      const widen = await e.fleet.json(["unattended", "on", "--projects", "web,other"], asLeader);
      expect(widen.code).not.toBe(0);
      expect((await e.fleet.json(["fleet"], asLeader)).reply.data).toMatchObject({ unattended: expect.stringContaining("every away also starts unattended mode for web") });

      // Any away now brings it, a leader's own included, until that away ends.
      const away = await e.fleet.json(["away", "--until", "+2h"], asLeader);
      expect(away.reply.data).toMatchObject({ away: "started", autonomy: expect.stringMatching(/^live u1 until /) });
      expect(rows<{ from_consent: number; projects: string; channel: string; grant_id: string }>(e, "SELECT from_consent, projects, channel, grant_id FROM autonomy_grants")).toEqual([{ from_consent: 1, projects: '["web"]', channel: "claude-chat", grant_id: grant! }]);
      const off = await e.fleet.json(["unattended", "off"], asLeader);
      expect(off.reply.data).toMatchObject({ unattended: "off", revoked: "web", ended: "u1 (revoked)" });
      expect(rows(e, "SELECT 1 FROM autonomy_grants WHERE ended_at IS NULL")).toHaveLength(0);
    },
    { timeout: 60_000 },
  );

  test(
    "from your terminal: unattended on shows the consent and records it on the code you type back",
    async () => {
      env = await makeShipEnv({ mode: "direct-PR", yolo: false, extraConfig: CONFIG });
      const e = env;
      const pty = Pty.spawn(["bun", MAIN, "unattended", "on", "--projects", "web"], e.fleet.h.env, REPO_ROOT);
      ptys.push(pty);
      const [, code] = await pty.waitFor(/Type (\S+) to grant it/);
      expect(pty.text()).toContain("every away (yours, after your inactivity, outside work hours, or one the leader starts) also starts unattended mode for: web");
      await pty.type(`${code}\n`);
      expect(await pty.exited).toBe(0);
      const consent = rows<{ value: string }>(e, "SELECT value FROM meta WHERE key = 'unattended_consent'")[0]!;
      expect(JSON.parse(consent.value)).toMatchObject({ projects: ["web"], channel: "cli-tty", grant: null });
    },
    { timeout: 60_000 },
  );
});
