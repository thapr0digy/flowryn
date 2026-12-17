import { describe, expect, test } from "bun:test";
import { leaderRules } from "../../src/bridges/files.ts";
import { DEFAULT_LEADER_TIMING } from "../../src/config/leader.ts";
import { SKILL_BODY, SKILL_DESCRIPTION } from "../../src/bridges/skill.ts";
import { DEFAULT_WORKFLOWS } from "../../src/config/workflows.ts";
import { VERIFY_CLI_VERBS } from "../../src/cli/commands/verify.ts";
import { deliveryLines, REVIEW_TURN_END_REMINDER, steerPointer, STYLE_BLOCK, TURN_END_REMINDER, urgentBlockLine, urgentCutLine, workerContract, type ContractDelivery } from "../../src/harness/contract-text.ts";
import { LEARNING_VERBS } from "../../src/leader/learning-verbs.ts";
import type { VerbSpec } from "../../src/api/verbs.ts";
import { stageInstructions } from "../../src/lifecycle/stages.ts";
import { WORKER_VERBS } from "../../src/lifecycle/worker.ts";

/**
 * The design's budgets for what a model reads on every turn (design section
 * 12; docs/notes/2026-10-30-trim-the-leader-8n.md), at about 4 characters a
 * token, and the new home of every rule the trim moved out of the leader skill
 * and the worker contract: a moved rule that vanishes from its home fails here.
 */

const LEADER_RULES = leaderRules(DEFAULT_LEADER_TIMING.wake_seconds);

const nm: ContractDelivery = { kind: "ship", mode: "no-mistakes", defaultBranch: "main", lastStage: { id: "ship", pools: ["validation"] }, harness: "claude" };
const feature = DEFAULT_WORKFLOWS.feature!;
const designText = stageInstructions({ def: feature, index: 0, stage: feature.stages[0]!, last: false }, { stateDir: "/none", delivery: nm });
const buildText = stageInstructions({ def: feature, index: 1, stage: feature.stages[1]!, last: false }, { stateDir: "/none", delivery: nm });
const shipText = stageInstructions({ def: feature, index: 2, stage: feature.stages[2]!, last: true }, { stateDir: "/none", delivery: nm });
const help = (verbs: readonly VerbSpec[], name: string) => {
  const verb = verbs.find((v) => v.name === name)!;
  return [verb.summary, ...(verb.positionals ?? []).map((p) => p.help ?? "")].join(" ");
};

describe("instruction budgets", () => {
  test("assumption: the leader skill body stays within 1.5k tokens and its description within 60", () => {
    expect(SKILL_BODY.length).toBeLessThanOrEqual(6_000);
    expect(SKILL_DESCRIPTION.length).toBeLessThanOrEqual(240);
  });

  test("assumption: the shipped leader rules in system-prompt.md stay within 500 tokens", () => {
    expect(LEADER_RULES.length).toBeLessThanOrEqual(2_000);
    // The widest cadence the config allows (3600) still fits.
    expect(leaderRules(3600).length).toBeLessThanOrEqual(2_000);
  });

  // 425 -> 435 tokens (docs/notes/2026-11-15-worker-questions-carry-gn.md): the ask line names each option's consequence.
  // 435 -> 445 tokens (docs/notes/2026-12-14-workers-never-block-pc.md): Claude's job-wait clause names the 270 s step.
  test("assumption: the worker contract stays under 445 tokens whole (its own lines: test/unit/harness.test.ts)", () => {
    const text = workerContract("claude", STYLE_BLOCK, { base: "release/2", defaultBranch: "main" });
    expect(text.length).toBeLessThanOrEqual(1_780);
  });
});

describe("every rule the worker contract no longer carries has a home", () => {
  const homes: [string, string, string][] = [
    ["stage done, then end the turn", designText, "$FLOWRYN_BIN stage done --review <lavish url>"],
    ["a review's page messages are answered with review reply", designText, "answer with $FLOWRYN_BIN review reply --body-file - (never lavish-axi poll or reply yourself)"],
    ["review reply, at the turn-end guard", REVIEW_TURN_END_REMINDER, "$FLOWRYN_BIN review reply --body-file -"],
    ["a turn with no outcome brings one reminder", TURN_END_REMINDER, "You ended your turn without an outcome"],
    ["the pipeline waits for its stage", buildText, "Do not run the no-mistakes pipeline yet"],
    ["delivery steps are the last stage's", shipText, "Drive it with ONE foreground no-mistakes axi run --wait"],
    ["a conflict-only ci gate: merge, never respond", shipText, "never respond (its fix rebases)"],
    ["an ask-user finding goes to the leader", shipText, "$FLOWRYN_BIN ask --nomistakes"],
    ["stage begin before the pipeline", deliveryLines(nm).join("\n"), "Before the pipeline: $FLOWRYN_BIN stage begin ship"],
    ["a waiting steer: inbox, act, ack", steerPointer("m1", false), "Run $FLOWRYN_BIN inbox, act on it, then $FLOWRYN_BIN ack m1."],
    ["a blocked call is redone after an urgent steer", urgentBlockLine("m1", "x"), "redo it if it still applies"],
    ["a call cut short for a Pi urgent steer is redone", urgentCutLine("m1", "x"), "A tool call cut short for this: redo it if it still applies."],
    ["review pages while away are private claude.ai artifacts (moved from the leader skill)", LEADER_RULES, "private claude.ai artifacts while away"],
    ["rule 11 states the one loop wake-up delay the hook allows", LEADER_RULES, "schedule every wake-up at exactly 270 s"],
    ["report progress is only recorded", help(WORKER_VERBS, "report"), "progress is only recorded"],
    ["a finding that needs a decision is a question", help(WORKER_VERBS, "report"), "A finding that needs a decision is a question: ask it instead"],
    ["ask returns at once; the answer is a steer", help(WORKER_VERBS, "ask"), "returns at once, the answer arrives as a steer"],
  ];
  for (const [rule, home, phrase] of homes) test(rule, () => expect(home).toContain(phrase));
});

describe("every rule the leader skill no longer carries has a home", () => {
  // The item lines and refusal hints that took the rest are asserted where each is built: review-opener, review-chat,
  // gate-questions, leader-repin, auto-contract, contract-record, pr-feedback, upkeep (integration), policy-follow,
  // upkeep-sync, upkeep-build, verify, verify (integration), restart; the stage skills' plain-page rule in workflows.
  const homes: [string, string, string][] = [
    ["verify takes minutes", help(VERIFY_CLI_VERBS, "verify"), "give the shell call a long timeout, or --detach"],
    ["learnings: confirm, correct, drop, cap", help(LEARNING_VERBS, "learn"), "past the cap the least recently confirmed is set aside"],
  ];
  for (const [rule, home, phrase] of homes) test(rule, () => expect(home).toContain(phrase));

  test("the skill keeps the rules that are the leader's own", () => {
    for (const phrase of [
      "never name a shared notes file",
      "run `flowryn grant use c7` in the same turn",
      "Reserved ones go to the user",
      "only on the user's word, naming the check",
      "doctor --contracts --verify-only",
      "never in a loop",
      "Never: pass a gate, answer a reserved decision or waive a check the user has not",
      "ask the user for a review page's pass code",
    ]) expect(SKILL_BODY).toContain(phrase);
  });
});
