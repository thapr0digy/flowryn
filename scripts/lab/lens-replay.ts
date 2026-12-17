#!/usr/bin/env bun
/**
 * Score a lens wording change on past review panels (docs/notes/2026-12-17-replay-past-review-x5.md). It samples
 * settled change-panel rounds where the lens raised findings the builder answered, runs the lens's current text
 * (control) and a candidate text on each round's stored change through the panel's own prompt, call and reply
 * reader, matches each new finding to the stored ones by file and nearby line, and prints per variant how many
 * fixed findings it raised again (hits), how many not-a-problem ones (likely false alarms), how many new ones, and
 * the cost. The plan (variants, rounds, grading rule, cap) is frozen and printed before the first call.
 *
 * Reads flowryn.db read-only and never writes it; output goes to stdout and an optional local --out file. Costs
 * real money, capped by --max-usd (required; 0 prints the plan and stops). Never part of the test suite.
 *
 *   bun scripts/lab/lens-replay.ts --lens tests --candidate tests-v2.md --max-usd 40 [--sample 10] [--seed 1]
 *     [--model claude-sonnet-5-5] [--out $TMPDIR/replay.json] [--keep]
 */
import { createHash } from "node:crypto";
import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { readOnlyCall, type ReadOnlyResult } from "../../src/ask/read-only.ts";
import { runAccount, workersFor } from "../../src/config/accounts.ts";
import { loadConfig, resolveTool, type FlowrynConfig } from "../../src/config/config.ts";
import { stateFiles } from "../../src/config/paths.ts";
import { workersConfig, type WorkersConfig } from "../../src/config/workers.ts";
import { projectReviewModel, type LensDef } from "../../src/config/workflows.ts";
import { openDb, type Db } from "../../src/db/db.ts";
import { approvedSpec } from "../../src/lifecycle/design-spec.ts";
import { dispatchedBody } from "../../src/lifecycle/launcher.ts";
import { getProject } from "../../src/lifecycle/projects.ts";
import { getRunWithPolicy } from "../../src/lifecycle/runs.ts";
import { LINE_WINDOW, parseLensReply, type LensFinding } from "../../src/panel/merge.ts";
import { lensPrompt, reviewLensContract, rulesAtBase } from "../../src/panel/runner.ts";
import { lensDefOf, panelDir, roundFindings, roundLenses, type FindingRow, type RoundRow } from "../../src/panel/store.ts";
import { gitRunner } from "../../src/policy/git.ts";
import { lensText } from "../../src/skills/lenses.ts";

export const VARIANTS = ["control", "candidate"] as const;
export type VariantName = (typeof VARIANTS)[number];

export const GRADING_RULE =
  `a new finding matches a stored finding of this lens in the same round when the file is the same and the lines are within ${LINE_WINDOW} ` +
  "(or either has no line); matching is one to one, nearest line first, then the lower stored id; wording is ignored. " +
  "A match to a fixed finding is a hit, to a not-a-problem one a false alarm, to an unanswered one unanswered; no match is new. " +
  "Only rounds where both variants replied are scored.";

const USAGE = "usage: bun scripts/lab/lens-replay.ts --lens <id> --candidate <file> --max-usd <usd> [--sample 10] [--seed 1] [--model <id>] [--out <file>] [--keep]";

export class UsageError extends Error {}

export interface ReplayArgs {
  lens: string;
  candidate: string;
  sample: number;
  seed: number;
  maxUsd: number;
  model: string | null;
  out: string | null;
  keep: boolean;
}

/** The command line, checked before anything is read. A missing or negative --max-usd refuses. */
export function parseArgs(argv: readonly string[]): ReplayArgs {
  const values = new Map<string, string>();
  let keep = false;
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]!;
    if (flag === "--keep") {
      keep = true;
      continue;
    }
    if (!["--lens", "--candidate", "--sample", "--seed", "--max-usd", "--model", "--out"].includes(flag)) throw new UsageError(`unknown argument ${flag}`);
    const value = argv[i + 1];
    if (value === undefined || value.startsWith("--")) throw new UsageError(`${flag} needs a value`);
    values.set(flag, value);
    i++;
  }
  const lens = values.get("--lens");
  if (!lens) throw new UsageError("--lens is required");
  const candidate = values.get("--candidate");
  if (!candidate) throw new UsageError("--candidate is required");
  const cap = values.get("--max-usd");
  if (cap === undefined) throw new UsageError("--max-usd is required (0 prints the frozen plan and makes no call)");
  const maxUsd = Number(cap);
  if (!Number.isFinite(maxUsd) || maxUsd < 0) throw new UsageError("--max-usd must be a number of dollars, 0 or more");
  const sample = Number(values.get("--sample") ?? "10");
  if (!Number.isInteger(sample) || sample < 1) throw new UsageError("--sample must be a whole number, 1 or more");
  const seed = Number(values.get("--seed") ?? "1");
  if (!Number.isInteger(seed)) throw new UsageError("--seed must be a whole number");
  return { lens, candidate, sample, seed, maxUsd, model: values.get("--model") ?? null, out: values.get("--out") ?? null, keep };
}

/** A round the replay can score: the lens's stored definition and the stored findings it raised. */
export interface Eligible {
  round: RoundRow;
  def: LensDef;
  /** The round's stored findings this lens raised (alone or with others). */
  stored: FindingRow[];
  fixed: number;
  notAProblem: number;
}

export const SKIP_REASONS = {
  noLens: "the lens was not on this panel",
  notReported: "the lens did not report in this round",
  unanswered: "no answered finding of the lens",
  noHead: "no head or base recorded",
  noDiff: "the stored diff is gone",
} as const;

/**
 * Settled change-panel rounds where the lens reported and raised at least one finding the builder answered, and whose
 * diff is still kept, oldest first; every other change round counted by why it was left out.
 */
export function eligibleRounds(db: Db, lens: string, hasDiff: (roundId: string) => boolean): { rounds: Eligible[]; skipped: Record<string, number> } {
  const rows = db.query("SELECT * FROM panel_rounds WHERE design IS NULL AND state = 'settled' ORDER BY CAST(substr(id, 3) AS INTEGER)").all() as RoundRow[];
  const rounds: Eligible[] = [];
  const skipped: Record<string, number> = {};
  const skip = (reason: string) => {
    skipped[reason] = (skipped[reason] ?? 0) + 1;
  };
  for (const round of rows) {
    const row = roundLenses(db, round.id).find((l) => l.lens === lens && l.role === "reviewer");
    if (!row) {
      skip(SKIP_REASONS.noLens);
      continue;
    }
    if (row.state !== "done") {
      skip(SKIP_REASONS.notReported);
      continue;
    }
    const stored = roundFindings(db, round.id).filter((f) => (JSON.parse(f.lenses) as string[]).includes(lens));
    const fixed = stored.filter((f) => f.answer === "fixed").length;
    const notAProblem = stored.filter((f) => f.answer === "not-a-problem").length;
    if (fixed + notAProblem === 0) skip(SKIP_REASONS.unanswered);
    else if (round.head_sha === null || round.base_sha === null) skip(SKIP_REASONS.noHead);
    else if (!hasDiff(round.id)) skip(SKIP_REASONS.noDiff);
    else rounds.push({ round, def: lensDefOf(row), stored, fixed, notAProblem });
  }
  return { rounds, skipped };
}

/** mulberry32: a small seeded generator, so a seed always picks the same rounds and order. */
function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** n rounds by a seeded shuffle of the list as given (all of them when n is larger). */
export function sampleRounds<T>(rounds: readonly T[], n: number, seed: number): T[] {
  const next = seeded(seed);
  const out = [...rounds];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(next() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out.slice(0, n);
}

export type Grade = "fixed" | "not-a-problem" | "unanswered" | "new";

export interface Match {
  found: LensFinding;
  stored: FindingRow | null;
  grade: Grade;
}

const findingNo = (f: Pick<FindingRow, "id">): number => Number(f.id.slice(1));

/** How far apart two findings in one file are, or null when they are not at the same spot. A missing line is the farthest match. */
function distance(found: LensFinding, stored: FindingRow): number | null {
  if (found.file !== stored.file) return null;
  if (found.line === null || stored.line === null) return LINE_WINDOW + 1;
  const d = Math.abs(found.line - stored.line);
  return d <= LINE_WINDOW ? d : null;
}

/** Each new finding with the stored finding it raised again (one to one, nearest first), graded by the builder's answer. */
export function matchFindings(found: readonly LensFinding[], stored: readonly FindingRow[]): Match[] {
  const pairs: { i: number; j: number; d: number }[] = [];
  found.forEach((f, i) =>
    stored.forEach((s, j) => {
      const d = distance(f, s);
      if (d !== null) pairs.push({ i, j, d });
    }),
  );
  pairs.sort((a, b) => a.d - b.d || findingNo(stored[a.j]!) - findingNo(stored[b.j]!) || a.i - b.i);
  const byFound = new Map<number, FindingRow>();
  const taken = new Set<number>();
  for (const { i, j } of pairs) {
    if (byFound.has(i) || taken.has(j)) continue;
    byFound.set(i, stored[j]!);
    taken.add(j);
  }
  return found.map((f, i) => {
    const s = byFound.get(i) ?? null;
    return { found: f, stored: s, grade: s === null ? "new" : (s.answer ?? "unanswered") };
  });
}

export interface Tally {
  raised: number;
  fixed: number;
  notAProblem: number;
  unanswered: number;
  unmatched: number;
}

export function tally(matches: readonly Match[]): Tally {
  const count = (g: Grade) => matches.filter((m) => m.grade === g).length;
  return { raised: matches.length, fixed: count("fixed"), notAProblem: count("not-a-problem"), unanswered: count("unanswered"), unmatched: count("new") };
}

export interface Variant {
  name: VariantName;
  text: string;
  bytes: number;
  sha256: string;
}

export function variant(name: VariantName, text: string): Variant {
  return { name, text, bytes: Buffer.byteLength(text), sha256: createHash("sha256").update(text).digest("hex") };
}

export interface Plan {
  lens: string;
  /** The current lens proves its findings (a built-in lens); the candidate is read the same way. */
  proves: boolean;
  /** The model both variants run on; null: each round's own, as the panel resolved it. */
  model: string | null;
  seed: number;
  requested: number;
  maxUsd: number;
  variants: Variant[];
  rounds: Eligible[];
  eligible: number;
  skipped: Record<string, number>;
  grading: string;
}

const usd = (n: number) => `$${n.toFixed(2)}`;

/** The frozen plan, printed before any call. */
export function planText(plan: Plan): string {
  const skipped = Object.entries(plan.skipped).map(([why, n]) => `${n} ${why}`);
  return [
    `lens-replay plan (frozen before any call)`,
    `  lens: ${plan.lens}${plan.proves ? " (proof lens)" : ""}`,
    `  model: ${plan.model ?? "each round's own, as the panel resolved it"}`,
    ...plan.variants.map((v) => `  ${v.name}: ${v.bytes} bytes, sha256 ${v.sha256}`),
    `  seed: ${plan.seed}; rounds: ${plan.rounds.length} of ${plan.eligible} eligible (asked ${plan.requested})${skipped.length > 0 ? `; left out: ${skipped.join(", ")}` : ""}`,
    ...plan.rounds.map((e) => `    ${e.round.id} ${e.round.task_id} r${e.round.round_no}: ${e.fixed} fixed, ${e.notAProblem} not-a-problem, cap ${usd(e.def.max_usd)} a call`),
    `  cap: ${usd(plan.maxUsd)} in all; a round starts only when both its calls fit under it at their full cap`,
    `  grading: ${plan.grading}`,
  ].join("\n");
}

/** What one round's reviewer call needs: the prompt both variants read, the checkout, and the call's settings. */
export interface Prepared {
  prompt: string;
  checkout: string;
  workers: WorkersConfig;
}

export interface AskInput {
  round: Eligible;
  contract: string;
  prepared: Prepared;
  maxUsd: number;
  signal: AbortSignal;
}

export interface ReplayDeps {
  /** The round's prompt and checkout, or why it cannot be replayed (checked before any spend). */
  prepare(round: Eligible): Promise<Prepared | { skip: string }>;
  /** One read-only reviewer call (default: readOnlyCall). */
  ask(input: AskInput): Promise<ReadOnlyResult>;
  log(line: string): void;
  signal?: AbortSignal;
}

export interface VariantResult {
  tally: Tally | null;
  costUsd: number;
  failed: string | null;
  matches: { file: string; line: number | null; severity: string; finding: string; grade: Grade; stored: string | null }[];
}

export interface RoundResult {
  id: string;
  task: string;
  outcome: "scored" | "skipped" | "failed";
  reason: string | null;
  order: VariantName[];
  variants: Partial<Record<VariantName, VariantResult>>;
}

export interface Summary {
  rounds: number;
  raised: number;
  fixed: number;
  notAProblem: number;
  unanswered: number;
  unmatched: number;
  /** Stored fixed findings of the lens in the scored rounds: the most hits a variant could get. */
  storedFixed: number;
  failed: number;
  costUsd: number;
}

export interface Report {
  plan: Plan;
  rounds: RoundResult[];
  summary: Record<VariantName, Summary>;
  spentUsd: number;
  stopped: string | null;
}

function emptySummary(): Summary {
  return { rounds: 0, raised: 0, fixed: 0, notAProblem: 0, unanswered: 0, unmatched: 0, storedFixed: 0, failed: 0, costUsd: 0 };
}

/**
 * Run both variants on each planned round, in plan order, the call order inside a round drawn from the seed. The
 * same prompt goes to both and the variant's name never reaches the model. A round starts only when both calls fit
 * under the cap at their full per-call cap (a call with no reported cost counts its full cap), so a stop never leaves
 * the variants on unequal rounds. `--max-usd 0` makes no call.
 */
export async function replay(plan: Plan, deps: ReplayDeps): Promise<Report> {
  const summary = { control: emptySummary(), candidate: emptySummary() } satisfies Record<VariantName, Summary>;
  const results: RoundResult[] = [];
  let spent = 0;
  let stopped: string | null = null;
  const coin = seeded(plan.seed ^ 0x5bd1e995);
  const signal = deps.signal ?? new AbortController().signal;
  for (const e of plan.rounds) {
    const order: VariantName[] = coin() < 0.5 ? ["control", "candidate"] : ["candidate", "control"];
    if (signal.aborted) {
      stopped = "interrupted";
      break;
    }
    if (spent + 2 * e.def.max_usd > plan.maxUsd) {
      stopped = `stopped at the cap (${usd(plan.maxUsd)}) after ${results.filter((r) => r.outcome !== "skipped").length} rounds: ${e.round.id} needs ${usd(2 * e.def.max_usd)} with ${usd(plan.maxUsd - spent)} left`;
      break;
    }
    const base = { id: e.round.id, task: e.round.task_id, order };
    const prepared = await deps.prepare(e);
    if ("skip" in prepared) {
      results.push({ ...base, outcome: "skipped", reason: prepared.skip, variants: {} });
      deps.log(`${e.round.id}: skipped, ${prepared.skip}`);
      continue;
    }
    const variants: Partial<Record<VariantName, VariantResult>> = {};
    for (const name of order) {
      const v = plan.variants.find((x) => x.name === name)!;
      const result = await deps.ask({ round: e, contract: reviewLensContract(v.text, plan.proves), prepared, maxUsd: e.def.max_usd, signal });
      const cost = result.costUsd ?? e.def.max_usd;
      spent += cost;
      summary[name].costUsd += cost;
      if (!result.ok) {
        variants[name] = { tally: null, costUsd: cost, failed: result.reason, matches: [] };
        continue;
      }
      const reply = parseLensReply(plan.lens, result.text, plan.proves);
      if (!reply.ok) {
        variants[name] = { tally: null, costUsd: cost, failed: `unreadable reply: ${reply.reason}`, matches: [] };
        continue;
      }
      const matches = matchFindings(reply.findings, e.stored);
      variants[name] = {
        tally: tally(matches),
        costUsd: cost,
        failed: null,
        matches: matches.map((m) => ({ file: m.found.file, line: m.found.line, severity: m.found.severity, finding: m.found.finding, grade: m.grade, stored: m.stored?.id ?? null })),
      };
    }
    const failures = VARIANTS.filter((n) => variants[n]?.failed);
    for (const n of failures) summary[n].failed++;
    if (failures.length > 0) {
      const reason = failures.map((n) => `${n}: ${variants[n]!.failed}`).join("; ");
      results.push({ ...base, outcome: "failed", reason, variants });
      deps.log(`${e.round.id}: not scored, ${reason}`);
      continue;
    }
    for (const n of VARIANTS) {
      const t = variants[n]!.tally!;
      const s = summary[n];
      s.rounds++;
      s.raised += t.raised;
      s.fixed += t.fixed;
      s.notAProblem += t.notAProblem;
      s.unanswered += t.unanswered;
      s.unmatched += t.unmatched;
      s.storedFixed += e.fixed;
    }
    results.push({ ...base, outcome: "scored", reason: null, variants });
    deps.log(`${e.round.id}: ${VARIANTS.map((n) => `${n} ${roundLine(variants[n]!.tally!)}`).join(" | ")}`);
  }
  return { plan, rounds: results, summary, spentUsd: spent, stopped };
}

function roundLine(t: Tally): string {
  return `${t.raised} raised, ${t.fixed} hit, ${t.notAProblem} false alarm, ${t.unanswered} unanswered, ${t.unmatched} new`;
}

const share = (part: number, whole: number) => (whole === 0 ? "-" : `${Math.round((100 * part) / whole)}%`);

/** The score table, one line per variant. */
export function summaryText(report: Report): string {
  const head = ["variant", "rounds", "raised", "hits", "false alarms", "unanswered", "new", "hits of stored fixed", "hits of hits+alarms", "failed", "cost"];
  const rows = VARIANTS.map((n) => {
    const s = report.summary[n];
    return [n, s.rounds, s.raised, s.fixed, s.notAProblem, s.unanswered, s.unmatched, share(s.fixed, s.storedFixed), share(s.fixed, s.fixed + s.notAProblem), s.failed, usd(s.costUsd)].map(String);
  });
  const widths = head.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i]!.length)));
  const line = (cells: string[]) => cells.map((c, i) => c.padEnd(widths[i]!)).join("  ");
  return [line(head), ...rows.map(line), `spent ${usd(report.spentUsd)}${report.stopped ? `; ${report.stopped}` : ""}`].join("\n");
}

/** Is `path` inside `dir` (both resolved)? */
function inside(path: string, dir: string): boolean {
  const root = existsSync(dir) ? realpathSync(dir) : resolve(dir);
  return path === root || path.startsWith(`${root}/`);
}

/** The --out file's resolved path; refused inside the Flowryn checkout or a project's repo, where it could be committed, and refused before any call when its folder cannot be written. */
export function outPath(out: string, repos: readonly string[]): string {
  const dir = resolve(dirname(out));
  const real = join(existsSync(dir) ? realpathSync(dir) : dir, basename(out));
  const repo = repos.find((r) => inside(real, r));
  if (repo) throw new UsageError(`--out ${out} is inside ${repo}; write it under $TMPDIR so stored code never lands in a repo`);
  try {
    accessSync(dirname(real), constants.W_OK);
  } catch (error) {
    throw new UsageError(`--out ${out}: its folder cannot be written (${(error as NodeJS.ErrnoException).code ?? (error as Error).message})`);
  }
  return real;
}

/** The live wiring: a git-archive checkout of the round's head, its rules at base, and the panel's own prompt. */
function liveDeps(db: Db, config: FlowrynConfig, scratch: string, model: string | null, binary: string, signal: AbortSignal): ReplayDeps {
  const git = gitRunner(resolveTool(config, "git") ?? "git");
  return {
    log: (line) => console.log(line),
    signal,
    async prepare(e) {
      const run = getRunWithPolicy(db, e.round.run_id);
      if (!run) return { skip: "its run is gone" };
      if (run.harness !== "claude") return { skip: `a ${run.harness} run (the replay runs Claude only)` };
      const project = getProject(db, run.project_id);
      if (!project || !existsSync(project.path)) return { skip: `its project ${run.project_id} is gone` };
      let workers: WorkersConfig;
      try {
        const account = runAccount(config, project, run.account, "claude");
        const chosen = model ?? e.def.model ?? projectReviewModel(config, project.id) ?? run.model ?? account.model;
        workers = workersFor(workersConfig(config), account, { model: chosen, effort: account.effort });
      } catch (error) {
        return { skip: `its account cannot run: ${(error as Error).message}` };
      }
      const checkout = join(scratch, e.round.id, "checkout");
      mkdirSync(checkout, { recursive: true, mode: 0o700 });
      const tar = join(scratch, e.round.id, "head.tar");
      const archived = await git(["archive", "--format=tar", "-o", tar, e.round.head_sha!], project.path);
      if (archived.code !== 0) return { skip: `its head ${e.round.head_sha!.slice(0, 7)} cannot be read (${archived.stderr.trim() || `exit ${archived.code}`})` };
      const untar = Bun.spawnSync(["tar", "-xf", tar, "-C", checkout], { stdout: "ignore", stderr: "pipe" });
      if (untar.exitCode !== 0) return { skip: `its head could not be unpacked: ${untar.stderr.toString().trim()}` };
      rmSync(tar, { force: true });
      let diff: string;
      try {
        diff = readFileSync(join(panelDir(config, e.round), "diff.patch"), "utf8");
      } catch (error) {
        return { skip: `its stored diff cannot be read (${(error as NodeJS.ErrnoException).code ?? (error as Error).message})` };
      }
      const rules = await rulesAtBase(git, project.path, e.round.base_sha!);
      const prompt = lensPrompt({ lens: e.def.lens, brief: dispatchedBody(db, run.id), spec: approvedSpec(db, e.round.task_id)?.text ?? null, rules, diff, base: e.round.base_sha!, stat: e.round.diff_stat ?? "", checkout });
      return { prompt, checkout, workers };
    },
    ask: ({ round, contract, prepared, maxUsd, signal: stop }) => {
      const call = join(scratch, round.round.id, `call-${createHash("sha256").update(contract).digest("hex").slice(0, 12)}`);
      return readOnlyCall({ label: `lens-replay ${round.round.id} ${round.def.lens}`, harness: "claude", binary, workers: prepared.workers, contract, dir: call, worktree: prepared.checkout, prompt: prepared.prompt, maxUsd, timeoutMs: round.def.timeout_ms, signal: stop });
    },
  };
}

/** How many planned rounds' heads their project's repo still holds (a dry run shows what a real run would skip). */
async function headsReadable(db: Db, config: FlowrynConfig, rounds: readonly Eligible[]): Promise<string> {
  const git = gitRunner(resolveTool(config, "git") ?? "git");
  const missing: string[] = [];
  for (const e of rounds) {
    const run = getRunWithPolicy(db, e.round.run_id);
    const project = run ? getProject(db, run.project_id) : null;
    const found = project ? await git(["cat-file", "-e", `${e.round.head_sha}^{commit}`], project.path) : null;
    if (found?.code !== 0) missing.push(e.round.id);
  }
  return `  heads readable: ${rounds.length - missing.length} of ${rounds.length}${missing.length > 0 ? ` (gone, so skipped: ${missing.join(", ")})` : ""}`;
}

async function main(argv: readonly string[]): Promise<number> {
  let args: ReplayArgs;
  try {
    args = parseArgs(argv);
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    console.error(`lens-replay: ${error.message}\n${USAGE}`);
    return 2;
  }
  const candidate = existsSync(args.candidate) ? readFileSync(args.candidate, "utf8") : null;
  if (candidate === null || candidate.trim() === "") {
    console.error(`lens-replay: the candidate file ${args.candidate} ${candidate === null ? "does not exist" : "is empty"}\n${USAGE}`);
    return 2;
  }
  const { config } = loadConfig();
  const dbFile = stateFiles(config.state_dir).db;
  if (!existsSync(dbFile)) {
    console.error(`lens-replay: no database at ${dbFile}`);
    return 1;
  }
  const db = openDb(dbFile, { readonly: true });
  try {
    const projects = (db.query("SELECT path FROM projects").all() as { path: string }[]).map((p) => p.path);
    let out: string | null = null;
    try {
      out = args.out === null ? null : outPath(args.out, [resolve(import.meta.dir, "../.."), ...projects]);
    } catch (error) {
      if (!(error instanceof UsageError)) throw error;
      console.error(`lens-replay: ${error.message}`);
      return 2;
    }
    const { rounds, skipped } = eligibleRounds(db, args.lens, (id) => existsSync(join(panelDir(config, { id }), "diff.patch")));
    if (rounds.length === 0) {
      console.error(`lens-replay: no round can be replayed for lens ${args.lens}${Object.keys(skipped).length > 0 ? ` (${Object.entries(skipped).map(([why, n]) => `${n} ${why}`).join(", ")})` : ""}`);
      return 1;
    }
    const newest = rounds.at(-1)!.def;
    const current = lensText(config.state_dir, args.lens, newest.skill);
    if (!current.ok) {
      console.error(`lens-replay: ${current.reason}`);
      return 1;
    }
    const plan: Plan = {
      lens: args.lens,
      proves: current.proves,
      model: args.model,
      seed: args.seed,
      requested: args.sample,
      maxUsd: args.maxUsd,
      variants: [variant("control", current.text), variant("candidate", candidate)],
      rounds: sampleRounds(rounds, args.sample, args.seed),
      eligible: rounds.length,
      skipped,
      grading: GRADING_RULE,
    };
    console.log(planText(plan));
    console.log(await headsReadable(db, config, plan.rounds));
    if (args.maxUsd === 0) {
      console.log("dry run (--max-usd 0): no call made");
      return 0;
    }
    const binary = resolveTool(config, "claude");
    if (!binary) {
      console.error("lens-replay: claude is not installed or not in [tools]");
      return 1;
    }
    const scratch = mkdtempSync(join(tmpdir(), "lens-replay-"));
    const controller = new AbortController();
    const interrupt = () => controller.abort();
    process.on("SIGINT", interrupt);
    try {
      const report = await replay(plan, liveDeps(db, config, scratch, args.model, binary, controller.signal));
      console.log(`\n${summaryText(report)}`);
      if (out !== null) {
        const { variants, rounds: planned, ...rest } = report.plan;
        const frozen = { ...rest, variants: variants.map(({ text: _text, ...v }) => v), rounds: planned.map((e) => ({ id: e.round.id, task: e.round.task_id, fixed: e.fixed, not_a_problem: e.notAProblem })) };
        writeFileSync(out, `${JSON.stringify({ plan: frozen, rounds: report.rounds, summary: report.summary, spent_usd: report.spentUsd, stopped: report.stopped }, null, 2)}\n`, { mode: 0o600 });
        console.log(`wrote ${out}`);
      }
      if (args.keep) console.log(`kept ${scratch}`);
    } finally {
      process.off("SIGINT", interrupt);
      if (!args.keep) rmSync(scratch, { recursive: true, force: true });
    }
    return 0;
  } finally {
    db.close();
  }
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
