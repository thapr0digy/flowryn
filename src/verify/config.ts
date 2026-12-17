import { isAbsolute, normalize } from "node:path";
import { FlowrynError } from "../api/errors.ts";
import { checkUsd } from "../config/ask.ts";
import { table, type FlowrynConfig } from "../config/config.ts";
import { HARNESS_IDS, type HarnessId } from "../harness/types.ts";
import { parseRelease } from "../lifecycle/release.ts";
import { compileGlob } from "./changed.ts";

/**
 * A project's verify steps, from config.toml `[projects.<id>]`: the commands
 * `flowryn verify` runs, in order, in a clean worktree at a PR head. They
 * live in your config, never in the repository, so a PR cannot change the
 * check that lets it through the merge gate. A nested list is a group whose
 * steps run at the same time (docs/notes/2026-10-22-verify-reliability-per-xe.md).
 * A `{ review = true }` entry is the review step: one capped, read-only model
 * review of the PR diff against the task's brief and approved spec
 * (src/verify/review.ts, docs/notes/2026-11-06-auto-verify-every-t8.md).
 */

/** One entry of `verify`: a step, or a group of two or more steps run in parallel. */
export type VerifyItem = string | string[];

export const LANDING_MODES = ["queue", "batch", "manual"] as const;
export type LandingMode = (typeof LANDING_MODES)[number];

/** Where a step's `rerun_failed` command takes the failing packages or test files. */
export const FAILED_PLACEHOLDER = "{failed}";

/** The review step's name in a verification's steps: no shell command is ever spelled like this. */
export const REVIEW_STEP = "flowryn:review";
/**
 * The laws step (src/verify/laws.ts, docs/notes/2026-11-27-phase-the-laws-ib.md): every project's
 * verify runs it after the steps that install and build, before a review step (initialSteps). It checks the AGENTS.md laws table.
 */
export const LAWS_STEP = "flowryn:laws";
/**
 * The fails-before step (src/verify/fails-before.ts, docs/notes/2026-12-17-a-fix-s-4h.md): a fix's changed tests
 * must fail at the merge base and pass at the head. Added after the laws step when its task's workflow or project asks.
 */
export const FAILS_BEFORE_STEP = "flowryn:fails-before";
/** The steps verify adds itself: never configured, so none takes a `when_changed` or `rerun_failed` place. */
export const BUILT_IN_STEPS: ReadonlySet<string> = new Set([LAWS_STEP, FAILS_BEFORE_STEP]);
/** The review step's spend cap and deadline when its entry sets none. */
export const DEFAULT_REVIEW_USD = 2;
export const DEFAULT_REVIEW_TIMEOUT_MIN = 10;

/** `{ review = true, max_usd?, timeout_min?, harness?, model? }`: who reviews, and its bounds. */
export interface ReviewConfig {
  max_usd: number;
  timeout_ms: number;
  harness: HarnessId;
  /** A model other than the builder's, where one is set; null: the harness's configured model. */
  model: string | null;
}

export interface VerifyConfig {
  /** In order; the review step appears as REVIEW_STEP. */
  steps: VerifyItem[];
  /** The review step's settings when `verify` has one. */
  review: ReviewConfig | null;
  /**
   * Each step's `when_changed` globs, by its place in the flattened list (groups in order),
   * or null: it always runs. Absent or empty: no step has any (docs/notes/2026-11-06-fast-tests-parallel-36.md).
   */
  when_changed?: (readonly string[] | null)[];
  /**
   * Each step's `rerun_failed` command, by its place in the flattened list, or null: a landing batch
   * whose step fails reruns only that step's failing tests with it (src/verify/flake.ts). Absent: no
   * step has one. Not part of the verify policy: it never changes what a pass of the step proves.
   */
  rerun_failed?: (string | null)[];
  /**
   * Whether the laws step (LAWS_STEP) ends this verify: true for every project's verify and its light
   * check. Not part of the verify policy: the step is the same built-in on every project.
   */
  laws?: boolean;
  /**
   * `[projects.<id>] fails_before` on the full verify: true or false sets whether the fails-before step
   * (FAILS_BEFORE_STEP) runs; null: as the task's workflow says. Absent on a light or merge check: never.
   * Not part of the verify policy, like the laws step.
   */
  fails_before?: boolean | null;
  /** A file the steps build, relative to the worktree, copied out before the worktree goes. */
  binary: string | null;
  /** The whole run, every step together. */
  timeout_ms: number;
  /** Every step's own deadline, from verify_step_timeout_min; null: each step's deadline comes from its history. */
  step_timeout_ms: number | null;
  /**
   * The project's light check (`light_verify`): the short steps a ship's head passes before `deliver`
   * records it (docs/notes/2026-12-02-fewer-send-backs-uv.md) and, on a batch project, before it may
   * join a batch (docs/notes/2026-11-21-landing-batches-one-27.md); null when unset.
   * Not part of the verify policy: the light check has its own (lightVerifyConfig).
   */
  light?: { steps: VerifyItem[]; when_changed?: (readonly string[] | null)[] } | null;
  /**
   * The project's merge check (`merge_verify`, docs/notes/2026-12-09-a-pr-merges-as.md): the short steps a direct PR's
   * merge with today's main passes before it merges, when main moved since the PR's last green run; null when unset.
   * Not part of the verify policy: the merge check has its own (mergeVerifyConfig).
   */
  merge?: { steps: VerifyItem[]; when_changed?: (readonly string[] | null)[] } | null;
  /** Set only on the merge check's own config: its policy id then differs from a light check or verify with the same steps. */
  kind?: "merge_result";
}

export const DEFAULT_VERIFY_TIMEOUT_MIN = 30;

// scope and account are read by src/config/accounts.ts, max_workers and review_model by src/config/workflows.ts, release by src/lifecycle/release.ts, terminal by src/config/workers.ts.
const KNOWN = new Set(["verify", "verify_binary", "verify_timeout_min", "verify_step_timeout_min", "auto_merge", "auto_verify", "landing", "landing_train_depth", "light_verify", "merge_verify", "batch_max", "push_after_landing", "fails_before", "gate_pass", "design_gate", "scope", "account", "safeguard_account", "max_workers", "review_model", "release", "terminal"]);

/** `gate_pass`'s one value: the daemon passes a design or QA review gate on objective evidence. */
export const GATE_PASS_EVIDENCE = "evidence";

/** `design_gate = "user"`: every design review gate waits for the user, even under unattended mode. */
export const DESIGN_GATE_USER = "user";
/** `design_gate = "review"`: design review gates pass as other review gates do, even in a workflow with a visual QA stage. */
export const DESIGN_GATE_REVIEW = "review";
export type DesignGate = typeof DESIGN_GATE_USER | typeof DESIGN_GATE_REVIEW;

function projectTable(config: FlowrynConfig, projectId: string): Record<string, unknown> {
  const projects = table(config.extra.projects, "[projects]");
  return table(projects[projectId], `[projects.${projectId}]`);
}

const isStep = (s: unknown): s is string => typeof s === "string" && s.trim().length > 0 && s.trim() !== REVIEW_STEP && !BUILT_IN_STEPS.has(s.trim());
const isTable = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const REVIEW_KEYS = new Set(["review", "max_usd", "timeout_min", "harness", "model"]);

/** A `{ review = true, ... }` entry, checked; throws config_invalid on anything else in it. */
function readReview(raw: Record<string, unknown>, where: string): ReviewConfig {
  for (const key of Object.keys(raw)) if (!REVIEW_KEYS.has(key)) throw new FlowrynError("config_invalid", `${where} the review step's ${key} is not a known setting (${[...REVIEW_KEYS].join(", ")})`);
  if (raw.review !== true) throw new FlowrynError("config_invalid", `${where} a table in verify must be { review = true }`);
  if (raw.harness !== undefined && !HARNESS_IDS.includes(raw.harness as HarnessId)) throw new FlowrynError("config_invalid", `${where} the review step's harness must be one of ${HARNESS_IDS.join(", ")}`);
  if (raw.model !== undefined && (typeof raw.model !== "string" || raw.model.trim() === "")) throw new FlowrynError("config_invalid", `${where} the review step's model must be a model name`);
  return {
    max_usd: raw.max_usd === undefined ? DEFAULT_REVIEW_USD : checkUsd(raw.max_usd, `${where} the review step's max_usd`),
    timeout_ms: positiveMinutes(raw.timeout_min ?? DEFAULT_REVIEW_TIMEOUT_MIN, where, "the review step's timeout_min"),
    harness: (raw.harness as HarnessId | undefined) ?? "claude",
    model: typeof raw.model === "string" ? raw.model.trim() : null,
  };
}

/** One step: its command, its when_changed globs or null, and its rerun_failed command or null. */
interface ReadStep {
  run: string;
  when: string[] | null;
  rerun: string | null;
}

const STEP_KEYS = new Set(["run", "when_changed", "rerun_failed"]);

/** `rerun_failed`: a command that names `{failed}`, where the failing packages or test files go. */
function readRerun(raw: unknown, run: string, where: string): string | null {
  if (raw === undefined) return null;
  if (typeof raw !== "string" || !raw.includes(FAILED_PLACEHOLDER)) throw new FlowrynError("config_invalid", `${where} verify: rerun_failed of "${run}" must be a command that names ${FAILED_PLACEHOLDER}, where the failing packages or test files go`);
  return raw.trim();
}

/**
 * A step as written: a command, or a table `{ run = "...", when_changed = ["src/x/**"], rerun_failed = "go test {failed}" }`.
 * Null when it is neither; throws config_invalid on a table whose globs or rerun command are malformed.
 */
function readStep(raw: unknown, where: string): ReadStep | null {
  if (isStep(raw)) return { run: raw, when: null, rerun: null };
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const entry = raw as Record<string, unknown>;
  for (const key of Object.keys(entry)) if (!STEP_KEYS.has(key)) throw new FlowrynError("config_invalid", `${where} verify: a step table takes ${[...STEP_KEYS].join(", ")}, not ${key}`);
  if (!isStep(entry.run)) throw new FlowrynError("config_invalid", `${where} verify: a step table needs run, the command`);
  const rerun = readRerun(entry.rerun_failed, entry.run, where);
  const globs = entry.when_changed;
  if (globs === undefined) return { run: entry.run, when: null, rerun };
  if (!Array.isArray(globs) || globs.length === 0 || !globs.every((g) => typeof g === "string")) {
    throw new FlowrynError("config_invalid", `${where} verify: when_changed of "${entry.run}" must be a non-empty list of globs`);
  }
  for (const glob of globs as string[]) {
    try {
      compileGlob(glob);
    } catch (error) {
      throw new FlowrynError("config_invalid", `${where} verify: when_changed glob "${glob}" of "${entry.run}" ${(error as Error).message}`);
    }
  }
  return { run: entry.run, when: [...(globs as string[])], rerun };
}

/**
 * The `verify` list, each group of one read as a plain step, with each step's globs and rerun command in flattened order; null when malformed.
 * A `{ review = true }` entry is REVIEW_STEP, at most once, never in a group, and has no globs.
 */
function readItems(raw: unknown, where: string): { items: VerifyItem[]; when: (string[] | null)[]; rerun: (string | null)[]; review: ReviewConfig | null } | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const items: VerifyItem[] = [];
  const when: (string[] | null)[] = [];
  const rerun: (string | null)[] = [];
  let review: ReviewConfig | null = null;
  for (const item of raw) {
    if (isTable(item) && "review" in item) {
      if (review) throw new FlowrynError("config_invalid", `${where} verify has more than one review step`);
      review = readReview(item, where);
      items.push(REVIEW_STEP);
      when.push(null);
      rerun.push(null);
      continue;
    }
    const single = readStep(item, where);
    if (single) {
      items.push(single.run);
      when.push(single.when);
      rerun.push(single.rerun);
      continue;
    }
    if (!Array.isArray(item) || item.length === 0) return null;
    if (item.some((step) => isTable(step) && "review" in step)) throw new FlowrynError("config_invalid", `${where} the review step cannot run in a parallel group`);
    const group = item.map((step) => readStep(step, where));
    if (group.some((step) => step === null)) return null;
    const steps = group as ReadStep[];
    items.push(steps.length === 1 ? steps[0]!.run : steps.map((step) => step.run));
    when.push(...steps.map((step) => step.when));
    rerun.push(...steps.map((step) => step.rerun));
  }
  return { items, when, rerun, review };
}

function positiveMinutes(value: unknown, where: string, key: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) throw new FlowrynError("config_invalid", `${where} ${key} must be a positive integer`);
  return value * 60_000;
}

/** The project's verify config, or null when it has no `verify` steps. Throws config_invalid on a malformed table. */
export function verifyConfig(config: FlowrynConfig, projectId: string): VerifyConfig | null {
  const where = `[projects.${projectId}]`;
  const raw = projectTable(config, projectId);
  for (const key of Object.keys(raw)) if (!KNOWN.has(key)) throw new FlowrynError("config_invalid", `${where} ${key} is not a known setting (${[...KNOWN].join(", ")})`);
  if (raw.auto_merge !== undefined && typeof raw.auto_merge !== "boolean") throw new FlowrynError("config_invalid", `${where} auto_merge must be true or false`);
  if (raw.auto_verify !== undefined && typeof raw.auto_verify !== "boolean") throw new FlowrynError("config_invalid", `${where} auto_verify must be true or false`);
  if (raw.fails_before !== undefined && typeof raw.fails_before !== "boolean") throw new FlowrynError("config_invalid", `${where} fails_before must be true or false (or unset: as the task's workflow says)`);
  if (raw.gate_pass !== undefined && raw.gate_pass !== GATE_PASS_EVIDENCE) throw new FlowrynError("config_invalid", `${where} gate_pass must be "${GATE_PASS_EVIDENCE}" (or unset: every review gate waits for you)`);
  if (raw.design_gate !== undefined && raw.design_gate !== DESIGN_GATE_USER && raw.design_gate !== DESIGN_GATE_REVIEW) {
    throw new FlowrynError("config_invalid", `${where} design_gate must be "${DESIGN_GATE_USER}" or "${DESIGN_GATE_REVIEW}" (or unset: "${DESIGN_GATE_USER}" in a workflow with a visual QA stage, else "${DESIGN_GATE_REVIEW}")`);
  }
  if (raw.landing !== undefined && !LANDING_MODES.includes(raw.landing as LandingMode)) throw new FlowrynError("config_invalid", `${where} landing must be "queue", "batch" or "manual"`);
  if (raw.landing_train_depth !== undefined) checkTrainDepth(raw.landing_train_depth, where);
  if (raw.batch_max !== undefined) {
    if (raw.landing !== "batch") throw new FlowrynError("config_invalid", `${where} batch_max is the batch size of landing = "batch"; set landing = "batch" or remove it`);
    checkBatchMax(raw.batch_max, where);
  }
  if (raw.push_after_landing !== undefined) checkPushRemote(raw.push_after_landing, where);
  parseRelease(raw.release, where);
  if (raw.verify === undefined) {
    // Without verify steps the merge gate passes a PR that has no checks: auto-merge would land anything.
    if (raw.auto_merge === true) throw new FlowrynError("config_invalid", `${where} auto_merge needs verify steps: without them the merge gate passes a PR that has no checks`);
    // The queue re-verifies each PR at main's tip before it merges: with no steps there is nothing to re-verify.
    if (raw.landing === "queue") throw new FlowrynError("config_invalid", `${where} landing = "queue" needs verify steps: the queue verifies each PR again after merging main into it`);
    if (raw.landing === "batch") throw new FlowrynError("config_invalid", `${where} landing = "batch" needs verify steps: each batch is verified with them once before it lands`);
    if (raw.merge_verify !== undefined) throw new FlowrynError("config_invalid", `${where} merge_verify needs verify steps: the merge check runs beside the project's verify`);
    return null;
  }
  const read = readItems(raw.verify, where);
  if (!read) throw new FlowrynError("config_invalid", `${where} verify must be a non-empty list of commands (or { run, when_changed } tables, or one { review = true }), or of lists of commands run in parallel`);
  let binary: string | null = null;
  if (raw.verify_binary !== undefined) {
    const value = raw.verify_binary;
    if (typeof value !== "string" || value.length === 0 || isAbsolute(value) || normalize(value).split("/").includes("..")) {
      throw new FlowrynError("config_invalid", `${where} verify_binary must be a path inside the worktree, such as dist/flowryn`);
    }
    binary = normalize(value);
  }
  const timeout_ms = positiveMinutes(raw.verify_timeout_min ?? DEFAULT_VERIFY_TIMEOUT_MIN, where, "verify_timeout_min");
  const step_timeout_ms = raw.verify_step_timeout_min === undefined ? null : positiveMinutes(raw.verify_step_timeout_min, where, "verify_step_timeout_min");
  const when_changed = read.when.some((w) => w !== null) ? read.when : undefined;
  const rerun_failed = read.rerun.some((r) => r !== null) ? read.rerun : undefined;
  const light = readShortSteps(raw.light_verify, where, "light_verify");
  const merge = readShortSteps(raw.merge_verify, where, "merge_verify");
  return {
    laws: true,
    fails_before: typeof raw.fails_before === "boolean" ? raw.fails_before : null,
    steps: read.items,
    ...(when_changed ? { when_changed } : {}),
    ...(rerun_failed ? { rerun_failed } : {}),
    review: read.review,
    binary,
    timeout_ms,
    step_timeout_ms,
    ...(light ? { light } : {}),
    ...(merge ? { merge } : {}),
  };
}

/** `light_verify` or `merge_verify`: the verify grammar without a review step; null when unset. */
function readShortSteps(raw: unknown, where: string, key: "light_verify" | "merge_verify"): VerifyConfig["light"] {
  if (raw === undefined) return null;
  const read = readItems(raw, `${where} ${key}:`);
  if (!read) throw new FlowrynError("config_invalid", `${where} ${key} must be a non-empty list of commands (or { run, when_changed } tables), or of lists of commands run in parallel`);
  if (read.review) throw new FlowrynError("config_invalid", `${where} ${key} cannot hold the review step: it belongs in verify`);
  // A failing short check goes back to its worker; only a batch's full verify reruns failing tests.
  if (read.rerun.some((r) => r !== null)) throw new FlowrynError("config_invalid", `${where} ${key} cannot take rerun_failed: only the full verify of a landing batch reruns failing tests`);
  const when_changed = read.when.some((w) => w !== null) ? read.when : undefined;
  return { steps: read.items, ...(when_changed ? { when_changed } : {}) };
}

/**
 * The light check as a verify config of its own: its steps then the laws step, the full verify's
 * deadlines, no review and no kept binary. Its policy id (verifyPolicyId) is what tells a light
 * request from a full one in the verify queue. Null when the project has no light check.
 */
export function lightVerifyConfig(config: VerifyConfig): VerifyConfig | null {
  if (!config.light) return null;
  return { laws: true, steps: config.light.steps, ...(config.light.when_changed ? { when_changed: config.light.when_changed } : {}), review: null, binary: null, timeout_ms: config.timeout_ms, step_timeout_ms: config.step_timeout_ms };
}

/**
 * The merge check as a verify config of its own: exactly its steps (no laws step: the head's verify ran it), the
 * full verify's deadlines, no review and no kept binary. Its policy id carries its kind, so it never matches a light
 * check or verify with the same steps. Null when the project has no merge check.
 */
export function mergeVerifyConfig(config: VerifyConfig): VerifyConfig | null {
  if (!config.merge) return null;
  return {
    kind: "merge_result",
    laws: false,
    steps: config.merge.steps,
    ...(config.merge.when_changed ? { when_changed: config.merge.when_changed } : {}),
    review: null,
    binary: null,
    timeout_ms: config.timeout_ms,
    step_timeout_ms: config.step_timeout_ms,
  };
}

/**
 * `[projects.<id>] auto_verify` (docs/notes/2026-11-06-auto-verify-every-t8.md): a delivery that
 * does not auto-merge still has its verify queued by the daemon. True unless set false; false
 * leaves those verifies to `flowryn verify` (an auto-merge and the landing queue still verify).
 */
export function autoVerifyEnabled(config: FlowrynConfig, projectId: string): boolean {
  if (!verifyConfig(config, projectId)) return false;
  return projectTable(config, projectId).auto_verify !== false;
}

/**
 * `[projects.<id>] gate_pass = "evidence"` (docs/notes/2026-11-23-phase-gates-pass-8f.md): the
 * daemon passes the project's design and QA review gates on objective evidence
 * (src/attention/evidence-gate.ts); unset, every review gate waits for a human channel. Never
 * throws: a malformed project table counts as unset, as verifyConfig refuses it where config is checked.
 */
export function gatePassOnEvidence(config: FlowrynConfig, projectId: string): boolean {
  try {
    verifyConfig(config, projectId);
    return projectTable(config, projectId).gate_pass === GATE_PASS_EVIDENCE;
  } catch {
    return false;
  }
}

/**
 * `[projects.<id>] design_gate` (docs/notes/2026-11-23-phase-gates-pass-8f.md): "user" has the
 * project's design review gates pass only on a human channel, even under unattended mode, the
 * away validator or `gate_pass = "evidence"` (src/policy/gates.ts); "review" passes them as other
 * review gates; null when unset or unreadable, and the run's workflow decides (designGateIsUsers,
 * docs/notes/2026-11-28-phase-tuned-defaults-5w.md). Read on its own, so a mistake elsewhere in
 * the table never turns it off: the rule fails closed. Never throws.
 */
export function designGateSetting(config: FlowrynConfig, projectId: string): DesignGate | null {
  try {
    const raw = projectTable(config, projectId).design_gate;
    return raw === DESIGN_GATE_USER || raw === DESIGN_GATE_REVIEW ? raw : null;
  } catch {
    return null;
  }
}

/** `[projects.<id>] auto_merge` as written: true, false, or null when unset. Throws config_invalid like verifyConfig. */
export function autoMergeSetting(config: FlowrynConfig, projectId: string): boolean | null {
  verifyConfig(config, projectId);
  const value = projectTable(config, projectId).auto_merge;
  return typeof value === "boolean" ? value : null;
}

/**
 * `[projects.<id>] auto_merge` (docs/notes/2026-10-22-daemon-run-verify-y3.md, phase 2):
 * the daemon verifies and merges the project's yolo deliveries itself. Unset,
 * it follows the project's yolo posture (docs/notes/2026-11-06-auto-verify-every-t8.md):
 * a yolo project auto-merges, and `auto_merge = false` opts out. Without verify
 * steps only a direct-PR delivery does, on GitHub's checks alone
 * (docs/notes/2026-12-02-a-yolo-pr-kc.md): `deliveryMode` is the run's. Throws
 * config_invalid like verifyConfig.
 */
export function autoMergeEnabled(config: FlowrynConfig, projectId: string, projectYolo: boolean, deliveryMode: string | null): boolean {
  if (!verifyConfig(config, projectId) && deliveryMode !== "direct-PR") return false;
  return autoMergeSetting(config, projectId) ?? projectYolo;
}

/**
 * `[projects.<id>] landing` (docs/notes/2026-10-30-landing-queue-the-65.md):
 * "queue" has the daemon land the project's approved and routine work one at a
 * time, merging its base into each first (src/verify/landing-queue.ts);
 * "manual" leaves landing to the merge verb. "batch" (docs/notes/2026-11-21-landing-batches-one-27.md)
 * lands a local-only project's ready branches together, one verify per batch
 * (src/verify/landing-batch.ts); it is a queue too, so every "does this project
 * queue" check holds for it. Unset, a local-only project with verify steps
 * batches (docs/notes/2026-11-28-phase-tuned-defaults-5w.md: one verify for
 * several ready branches), or queues when it writes `landing_train_depth` (the
 * train it names applies as before), and any other project is manual: batches are
 * local-only, and with no steps there is nothing to verify a batch or a queue
 * entry with. `deliveryMode` is the project's (or the run's)
 * delivery mode; null reads the config alone. Throws config_invalid like
 * verifyConfig (a queue is refused without verify steps), and for "batch" on a
 * project known not to be local-only.
 */
export function landingMode(config: FlowrynConfig, projectId: string, deliveryMode: string | null): LandingMode {
  if (!verifyConfig(config, projectId)) return "manual";
  const project = projectTable(config, projectId);
  const written = project.landing;
  if (written === undefined) {
    if (deliveryMode !== "local-only") return "manual";
    return project.landing_train_depth === undefined ? "batch" : "queue";
  }
  if (written === "batch") {
    if (deliveryMode !== null && deliveryMode !== "local-only") throw new FlowrynError("config_invalid", `[projects.${projectId}] landing = "batch" is for local-only projects; this one delivers ${deliveryMode}`);
    return "batch";
  }
  return written === "queue" ? "queue" : "manual";
}

/** The deepest landing train a project may set: each car beyond the first holds a validation slot. */
export const MAX_TRAIN_DEPTH = 5;
/** How many entries of a line verify at once when unset: the head of line and one speculative car. */
export const DEFAULT_TRAIN_DEPTH = 2;
/**
 * How long a local-only line waits on the entry whose turn it is while its worker is busy or its
 * checkout has uncommitted changes, before the entries behind it go ahead (it keeps its place).
 */
export const LOCAL_TURN_WAIT_MS = 5 * 60_000;
/** Turns a local-only entry may be passed over that way; at the last it is held for the leader. */
export const MAX_SKIPPED_TURNS = 3;

function checkTrainDepth(value: unknown, where: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > MAX_TRAIN_DEPTH) {
    throw new FlowrynError("config_invalid", `${where} landing_train_depth must be an integer from 1 (no train) to ${MAX_TRAIN_DEPTH}`);
  }
  return value;
}

/**
 * `[projects.<id>] landing_train_depth` (docs/notes/2026-11-07-faster-landing-test-q7.md): how
 * many entries of a queue project's line verify at once, the head of line included; 1 turns the
 * train off. Never throws: an invalid table was refused by the daemon, and no train runs on it.
 */
export function landingTrainDepth(config: FlowrynConfig, projectId: string, deliveryMode: string | null): number {
  try {
    if (landingMode(config, projectId, deliveryMode) !== "queue") return 1;
    const raw = projectTable(config, projectId).landing_train_depth;
    return raw === undefined ? DEFAULT_TRAIN_DEPTH : checkTrainDepth(raw, `[projects.${projectId}]`);
  } catch {
    return 1;
  }
}

/** landingMode for a pass that must not throw: an invalid table was refused by the daemon, and nothing queues on it. A batch project queues too. */
export function landingQueued(config: FlowrynConfig, projectId: string, deliveryMode: string | null): boolean {
  try {
    return landingMode(config, projectId, deliveryMode) !== "manual";
  } catch {
    return false;
  }
}

/** Whether the project lands in batches; never throws, as landingQueued. */
export function landingBatched(config: FlowrynConfig, projectId: string, deliveryMode: string | null): boolean {
  try {
    return landingMode(config, projectId, deliveryMode) === "batch";
  } catch {
    return false;
  }
}

/** Times one landing entry (or batch) is rebuilt on a base that moved under it before it is held. */
export const MAX_INTEGRATIONS = 3;

/** The most branches one landing batch takes: `batch_max`'s upper bound. */
export const MAX_BATCH = 8;
/** `batch_max` when unset: a failing batch of 4 bisects in two rounds, and one bad branch holds back at most 3 others. */
export const DEFAULT_BATCH_MAX = 4;

function checkBatchMax(value: unknown, where: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > MAX_BATCH) {
    throw new FlowrynError("config_invalid", `${where} batch_max must be an integer from 1 (one branch per verify) to ${MAX_BATCH}`);
  }
  return value;
}

/** A git remote's name: no leading dash (never read as a flag), no URL, no refspec. */
const REMOTE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

function checkPushRemote(value: unknown, where: string): string {
  if (typeof value !== "string" || !REMOTE_NAME.test(value)) {
    throw new FlowrynError("config_invalid", `${where} push_after_landing must name one of the project's git remotes, such as "origin"`);
  }
  return value;
}

/**
 * `[projects.<id>] push_after_landing` (docs/notes/2026-11-28-push-main-to-5z.md): the remote the
 * daemon pushes the project's default branch to, fast-forward only, after each landing
 * (src/verify/landing-push.ts); null when unset. Never throws: an invalid table was refused by the
 * daemon, and nothing is pushed on it.
 */
export function pushAfterLanding(config: FlowrynConfig, projectId: string): string | null {
  try {
    const raw = projectTable(config, projectId).push_after_landing;
    return raw === undefined ? null : checkPushRemote(raw, `[projects.${projectId}]`);
  } catch {
    return null;
  }
}

/**
 * `[projects.<id>] batch_max` (docs/notes/2026-11-21-landing-batches-one-27.md): the most branches
 * one landing batch of the project takes, DEFAULT_BATCH_MAX when unset. Never throws: an invalid table was
 * refused by the daemon, and no batch forms on it.
 */
export function batchMax(config: FlowrynConfig, projectId: string): number {
  try {
    const raw = projectTable(config, projectId).batch_max;
    return raw === undefined ? DEFAULT_BATCH_MAX : checkBatchMax(raw, `[projects.${projectId}]`);
  } catch {
    return DEFAULT_BATCH_MAX;
  }
}
