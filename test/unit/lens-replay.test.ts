import { beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ReadOnlyResult } from "../../src/ask/read-only.ts";
import type { WorkersConfig } from "../../src/config/workers.ts";
import { migrate, openDb, type Db } from "../../src/db/db.ts";
import type { LensFinding } from "../../src/panel/merge.ts";
import type { FindingRow } from "../../src/panel/store.ts";
import {
  eligibleRounds,
  GRADING_RULE,
  matchFindings,
  outPath,
  parseArgs,
  planText,
  replay,
  sampleRounds,
  SKIP_REASONS,
  tally,
  UsageError,
  variant,
  type AskInput,
  type Eligible,
  type Plan,
  type ReplayDeps,
} from "../../scripts/lab/lens-replay.ts";

const BASE_ARGS = ["--lens", "tests", "--candidate", "c.md"];

describe("parseArgs", () => {
  test("refuses to start without --max-usd", () => {
    expect(() => parseArgs(BASE_ARGS)).toThrow(new UsageError("--max-usd is required (0 prints the frozen plan and makes no call)"));
  });

  test("rejects a negative or non-number cap, a zero sample and an unknown flag", () => {
    expect(() => parseArgs([...BASE_ARGS, "--max-usd", "-1"])).toThrow("--max-usd must be a number");
    expect(() => parseArgs([...BASE_ARGS, "--max-usd", "ten"])).toThrow("--max-usd must be a number");
    expect(() => parseArgs([...BASE_ARGS, "--max-usd", "5", "--sample", "0"])).toThrow("--sample must be");
    expect(() => parseArgs([...BASE_ARGS, "--max-usd", "5", "--fast"])).toThrow("unknown argument --fast");
    expect(() => parseArgs(["--lens", "tests", "--max-usd", "5"])).toThrow("--candidate is required");
  });

  test("a zero cap is a dry run; defaults are a sample of 10 and seed 1", () => {
    expect(parseArgs([...BASE_ARGS, "--max-usd", "0", "--keep"])).toEqual({ lens: "tests", candidate: "c.md", sample: 10, seed: 1, maxUsd: 0, model: null, out: null, keep: true });
  });
});

describe("outPath", () => {
  test("refuses a file inside a repo the stored code came from, allows one elsewhere", () => {
    expect(() => outPath("/tmp/lens-replay-test-repo/out.json", ["/tmp/lens-replay-test-repo"])).toThrow("is inside /tmp/lens-replay-test-repo");
    const elsewhere = mkdtempSync(join(tmpdir(), "lens-replay-elsewhere-"));
    try {
      expect(outPath(join(elsewhere, "out.json"), ["/tmp/lens-replay-test-repo"])).toEndWith(`/${elsewhere.split("/").at(-1)}/out.json`);
    } finally {
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  test("refuses, before any call, a file whose folder does not exist", () => {
    const parent = mkdtempSync(join(tmpdir(), "lens-replay-out-"));
    try {
      expect(() => outPath(join(parent, "missing-dir", "replay.json"), [])).toThrow(new UsageError(`--out ${join(parent, "missing-dir", "replay.json")}: its folder cannot be written (ENOENT)`));
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });
});

let db: Db;

function seedRound(id: string, opts: { design?: boolean; state?: string; lensState?: string; lens?: string; head?: string | null; findings?: { lenses: string[]; file: string; line: number | null; answer: string | null }[] } = {}): void {
  const n = Number(id.slice(2));
  db.query("INSERT INTO panel_rounds (id, run_id, task_id, stage, round_no, state, head_sha, base_sha, created_at, design) VALUES (?1, ?2, ?3, 'review', 1, ?4, ?5, 'base1', ?6, ?7)").run(
    id,
    `run${n}`,
    `task-${n}`,
    opts.state ?? "settled",
    opts.head === undefined ? "head1" : opts.head,
    n,
    opts.design ? '{"page":"p","spec":null,"digest":"d"}' : null,
  );
  const def = { lens: opts.lens ?? "tests", skill: null, model: null, lead: false, max_usd: 2, timeout_ms: 600_000 };
  db.query("INSERT INTO panel_lenses (round_id, lens, role, def, state) VALUES (?1, ?2, 'reviewer', ?3, ?4)").run(id, def.lens, JSON.stringify(def), opts.lensState ?? "done");
  (opts.findings ?? [{ lenses: ["tests"], file: "a.ts", line: 10, answer: "fixed" }]).forEach((f, i) =>
    db.query("INSERT INTO panel_findings (round_id, id, lenses, file, line, severity, finding, evidence, answer) VALUES (?1, ?2, ?3, ?4, ?5, 'major', 'x', '', ?6)").run(id, `f${i + 1}`, JSON.stringify(f.lenses), f.file, f.line, f.answer),
  );
}

describe("eligibleRounds", () => {
  beforeEach(() => {
    db = openDb(":memory:");
    migrate(db);
    db.exec("PRAGMA foreign_keys = OFF");
  });

  test("keeps settled change rounds with an answered finding for the lens and a diff, counting the rest by reason", () => {
    seedRound("pr1");
    seedRound("pr2", { design: true });
    seedRound("pr3", { state: "running" });
    seedRound("pr4", { lensState: "failed" });
    seedRound("pr5", { findings: [{ lenses: ["tests"], file: "a.ts", line: 1, answer: null }, { lenses: ["security"], file: "b.ts", line: 1, answer: "fixed" }] });
    seedRound("pr6", { lens: "security" });
    seedRound("pr7", { head: null });
    seedRound("pr8");
    seedRound("pr10", { findings: [{ lenses: ["security", "tests"], file: "a.ts", line: 3, answer: "not-a-problem" }, { lenses: ["security"], file: "b.ts", line: 1, answer: "fixed" }] });
    const { rounds, skipped } = eligibleRounds(db, "tests", (id) => id !== "pr8");
    expect(rounds.map((e) => e.round.id)).toEqual(["pr1", "pr10"]);
    expect(rounds[1]!.stored.map((f) => f.id)).toEqual(["f1"]);
    expect(rounds[1]).toMatchObject({ fixed: 0, notAProblem: 1, def: { lens: "tests", max_usd: 2 } });
    expect(skipped).toEqual({ [SKIP_REASONS.notReported]: 1, [SKIP_REASONS.unanswered]: 1, [SKIP_REASONS.noLens]: 1, [SKIP_REASONS.noHead]: 1, [SKIP_REASONS.noDiff]: 1 });
  });
});

describe("sampleRounds", () => {
  const pool = Array.from({ length: 30 }, (_, i) => i);

  test("is stable for a seed and differs across seeds", () => {
    expect(sampleRounds(pool, 5, 7)).toEqual(sampleRounds(pool, 5, 7));
    expect(sampleRounds(pool, 5, 7)).not.toEqual(sampleRounds(pool, 5, 8));
    expect(new Set(sampleRounds(pool, 5, 7)).size).toBe(5);
  });

  test("returns every round when asked for more than there are", () => {
    expect(sampleRounds(pool, 99, 1).toSorted((a, b) => a - b)).toEqual(pool);
  });
});

const found = (file: string, line: number | null, finding = "f"): LensFinding => ({ lens: "tests", file, line, severity: "major", finding, evidence: "" });
const stored = (id: string, file: string, line: number | null, answer: FindingRow["answer"]): FindingRow => ({ round_id: "pr1", id, lenses: '["tests"]', file, line, severity: "major", finding: "old words", evidence: "", answer, why: null, answered_at: null, next_check: null });

describe("matchFindings", () => {
  test("matches the same file within the line window, ignoring wording", () => {
    const m = matchFindings([found("a.ts", 13, "totally different words")], [stored("f1", "a.ts", 10, "fixed")]);
    expect(m.map((x) => [x.grade, x.stored?.id])).toEqual([["fixed", "f1"]]);
  });

  test("does not match across files or one line past the window", () => {
    const m = matchFindings([found("b.ts", 10), found("a.ts", 14)], [stored("f1", "a.ts", 10, "fixed")]);
    expect(m.map((x) => x.grade)).toEqual(["new", "new"]);
  });

  test("a missing line matches any line in the file, after nearer matches", () => {
    const m = matchFindings([found("a.ts", null), found("a.ts", 50)], [stored("f1", "a.ts", 50, "fixed"), stored("f2", "a.ts", 1, "not-a-problem")]);
    expect(m.map((x) => [x.grade, x.stored?.id])).toEqual([
      ["not-a-problem", "f2"],
      ["fixed", "f1"],
    ]);
  });

  test("is one to one, the nearest line first", () => {
    const m = matchFindings([found("a.ts", 12), found("a.ts", 10)], [stored("f1", "a.ts", 10, "fixed")]);
    expect(m.map((x) => [x.grade, x.stored?.id ?? null])).toEqual([
      ["new", null],
      ["fixed", "f1"],
    ]);
  });

  test("tally counts hits, false alarms, unanswered and new", () => {
    const m = matchFindings([found("a.ts", 1), found("b.ts", 1), found("c.ts", 1), found("d.ts", 1)], [stored("f1", "a.ts", 1, "fixed"), stored("f2", "b.ts", 1, "not-a-problem"), stored("f3", "c.ts", 1, null)]);
    expect(tally(m)).toEqual({ raised: 4, fixed: 1, notAProblem: 1, unanswered: 1, unmatched: 1 });
  });
});

function eligible(id: string, storedRows: FindingRow[], maxUsd = 2): Eligible {
  return {
    round: { id, run_id: "run1", task_id: `task-${id}`, stage: "review", round_no: 1, state: "settled", head_sha: "h", base_sha: "b", diff_stat: null, dir: null, note: null, created_at: 0, settled_at: 0, design: null, gate_id: null },
    def: { lens: "tests", skill: null, model: null, lead: false, max_usd: maxUsd, timeout_ms: 1000 },
    stored: storedRows,
    fixed: storedRows.filter((f) => f.answer === "fixed").length,
    notAProblem: storedRows.filter((f) => f.answer === "not-a-problem").length,
  };
}

const CONTROL_TEXT = "Look for untested branches.";
const CANDIDATE_TEXT = "Name the missing test for each changed function.";

function plan(rounds: Eligible[], maxUsd: number): Plan {
  return { lens: "tests", proves: false, model: null, seed: 3, requested: rounds.length, maxUsd, variants: [variant("control", CONTROL_TEXT), variant("candidate", CANDIDATE_TEXT)], rounds, eligible: rounds.length, skipped: {}, grading: GRADING_RULE };
}

const reply = (findings: { file: string; line: number }[]) => JSON.stringify({ findings: findings.map((f) => ({ ...f, severity: "minor", finding: "a gap", evidence: "seen" })) });

function deps(answer: (input: AskInput) => ReadOnlyResult, calls: AskInput[] = []): ReplayDeps {
  return {
    prepare: async (e) => ({ prompt: `prompt for ${e.round.id}`, checkout: "/nowhere", workers: {} as WorkersConfig }),
    ask: async (input) => {
      calls.push(input);
      return answer(input);
    },
    log: () => {},
  };
}

describe("replay", () => {
  const rows = [stored("f1", "a.ts", 10, "fixed"), stored("f2", "b.ts", 5, "not-a-problem")];

  test("runs both variants on the same rounds and prompt, blind, and scores each", async () => {
    const calls: AskInput[] = [];
    const report = await replay(
      plan([eligible("pr1", rows), eligible("pr2", rows)], 100),
      deps((input) => ({ ok: true, costUsd: 0.5, text: input.contract.includes(CANDIDATE_TEXT) ? reply([{ file: "a.ts", line: 11 }]) : reply([{ file: "a.ts", line: 10 }, { file: "b.ts", line: 5 }, { file: "c.ts", line: 1 }]) }), calls),
    );
    expect(calls).toHaveLength(4);
    for (const id of ["pr1", "pr2"]) expect(new Set(calls.filter((c) => c.round.round.id === id).map((c) => c.prepared.prompt))).toEqual(new Set([`prompt for ${id}`]));
    for (const c of calls) expect(`${c.contract}\n${c.prepared.prompt}`.toLowerCase()).not.toMatch(/control|candidate|variant/);
    expect(report.summary.control).toMatchObject({ rounds: 2, raised: 6, fixed: 2, notAProblem: 2, unmatched: 2, storedFixed: 2, costUsd: 1 });
    expect(report.summary.candidate).toMatchObject({ rounds: 2, raised: 2, fixed: 2, notAProblem: 0, unmatched: 0, storedFixed: 2, costUsd: 1 });
    expect(report.spentUsd).toBe(2);
    expect(report.stopped).toBeNull();
  });

  test("stops before a round whose two calls would pass the cap; an unknown cost counts the full call cap", async () => {
    const calls: AskInput[] = [];
    const report = await replay(plan([eligible("pr1", rows), eligible("pr2", rows)], 5), deps(() => ({ ok: true, costUsd: null, text: reply([]) }), calls));
    expect(calls).toHaveLength(2);
    expect(report.spentUsd).toBe(4);
    expect(report.summary.control.rounds).toBe(1);
    expect(report.stopped).toContain("stopped at the cap ($5.00) after 1 rounds: pr2 needs $4.00 with $1.00 left");
  });

  test("a cap of zero makes no call and stops at once", async () => {
    const report = await replay(plan([eligible("pr1", rows)], 0), deps(() => {
      throw new Error("no call expected");
    }));
    expect(report.rounds).toEqual([]);
    expect(report.stopped).toContain("after 0 rounds");
  });

  test("a round where one variant fails or replies unreadably is scored for neither", async () => {
    const report = await replay(
      plan([eligible("pr1", rows)], 100),
      deps((input) => (input.contract.includes(CANDIDATE_TEXT) ? { ok: true, costUsd: 0.2, text: "not json" } : { ok: true, costUsd: 0.3, text: reply([{ file: "a.ts", line: 10 }]) })),
    );
    expect(report.rounds[0]).toMatchObject({ outcome: "failed" });
    expect(report.rounds[0]!.reason).toContain("candidate: unreadable reply");
    expect(report.summary.control.rounds).toBe(0);
    expect(report.summary.candidate).toMatchObject({ rounds: 0, failed: 1 });
    expect(report.spentUsd).toBeCloseTo(0.5);
  });

  test("a round that cannot be prepared is skipped before any spend", async () => {
    const calls: AskInput[] = [];
    const report = await replay(plan([eligible("pr1", rows)], 100), { ...deps(() => ({ ok: true, costUsd: 1, text: reply([]) }), calls), prepare: async () => ({ skip: "its head abc1234 cannot be read" }) });
    expect(calls).toHaveLength(0);
    expect(report.rounds[0]).toMatchObject({ outcome: "skipped", reason: "its head abc1234 cannot be read" });
  });
});

describe("planText", () => {
  test("freezes both variants' fingerprints, the rounds, the cap and the grading rule", () => {
    const text = planText(plan([eligible("pr1", [stored("f1", "a.ts", 10, "fixed")])], 10));
    expect(text).toContain(`control: ${CONTROL_TEXT.length} bytes, sha256 ${variant("control", CONTROL_TEXT).sha256}`);
    expect(text).toContain("pr1 task-pr1 r1: 1 fixed, 0 not-a-problem, cap $2.00 a call");
    expect(text).toContain("cap: $10.00 in all");
    expect(text).toContain(`grading: ${GRADING_RULE}`);
  });
});
