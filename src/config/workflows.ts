import { readFileSync } from "node:fs";
import { FlowrynError } from "../api/errors.ts";
import { STYLE_BLOCK } from "../harness/contract-text.ts";
import { HARNESS_IDS, type HarnessId } from "../harness/types.ts";
import { table, type FlowrynConfig } from "./config.ts";
import { checkEffort, checkModelName, NO_PINS, overPins, STAGE_EFFORT_LEVELS, type ModelPins } from "./model-choice.ts";
import { toAbsolute } from "./paths.ts";
import { GlobListError, readGlobList } from "../verify/changed.ts";
import { RISKY_PATHS } from "../verify/risk.ts";

/**
 * Typed views of the config sections M5 owns (design section 11): the
 * workflows ([workflows.<id>], data, not code), the capacity pools and the
 * host check ([capacity], [capacity.host]), the default autonomy
 * ([autonomy]), the terse style block ([style]) and the scheduler's clocks
 * ([sched], like [reconcile], for tests and the lab).
 */

export const GATES = ["none", "review", "merge"] as const;
export type GateKind = (typeof GATES)[number];

export interface StageDef {
  id: string;
  /** The skill that holds this stage's know-how, if any. */
  skill: string | null;
  gate: GateKind;
  /** Capacity pools the stage holds while it runs; every run also holds a worker slot ("worker" or "research"). */
  pools: string[];
  /** Start this stage with a new worker session in the same worktree. */
  fresh: boolean;
  /**
   * The stage's own effort (docs/notes/2026-11-06-effort-and-model-gn.md): over the workflow's, the
   * account's and the harness's, under the task's own. Absent in a workflow frozen before it existed.
   */
  effort?: string | null;
  /**
   * The stage's own Claude model (docs/notes/2026-11-06-effort-and-model-gn.md): over the workflow's, the
   * account's and the harness's, under the task's own and a review stage's `review_model`. Pi ignores it.
   */
  model?: string | null;
  /** A review stage: its worker runs on the project's `review_model` (Claude only), when one is set. */
  review?: boolean;
  /** The project's `review_model`, frozen onto a review stage when the run is dispatched (never a config key). */
  review_model?: string | null;
  /**
   * A fan-out stage's lenses (docs/notes/2026-11-28-phase-fan-out-p9.md): read-only reviewers the
   * scheduler starts in parallel before the stage begins; absent on an ordinary stage.
   */
  fanout?: LensDef[];
  /**
   * A fan-out stage whose panel routes the run itself (docs/notes/2026-12-01-the-fix-workflow-ty.md): a blocker or
   * major finding sends it back to build, else it goes on with the minor findings for the PR body; a small change
   * skips the panel. Absent on an ordinary stage, whose builder answers every finding.
   */
  send_back?: boolean;
  /**
   * A verifier stage (docs/notes/2026-11-28-phase-adversarial-verifi-7e.md): a fresh session that has not seen
   * the builder's reasoning tries to disprove the brief's acceptance claims in the running app; plain code routes
   * its verdict (all hold: on; one failed: back to build). Implies fresh; absent on an ordinary stage.
   */
  verifier?: boolean;
  /** `verifier = "risky"`: the verifier runs only when the change touches one of `risky_paths` (never a config key). */
  risky?: true;
  /** The globs a risky verifier matches, the built-in list and the project's, frozen when the run is dispatched (never a config key). */
  risky_paths?: string[];
  /**
   * A built-in ship stage's (never a config key, so a [workflows] table's own pools always hold): its pools are
   * for the no-mistakes pipeline, which validates, so a direct-PR or local-only run holds none
   * (docs/notes/2026-12-02-ship-stages-take-rg.md). Resolved per run by forDelivery.
   */
  no_mistakes_pools?: boolean;
}

/** One reviewer of a fan-out stage: a read-only print-mode call with its own skill text, model, cap and deadline. */
export interface LensDef {
  lens: string;
  /** The skill whose SKILL.md is the lens's instructions; null: the built-in `lens-<lens>`. */
  skill: string | null;
  /** Its own Claude model; null: the project's review_model, else the run's model. */
  model: string | null;
  /** The lead runs after the others and may only join findings that are the same problem. */
  lead: boolean;
  max_usd: number;
  timeout_ms: number;
  /**
   * A review lens runs only when a file the change touched matches one of these globs, else the round records it
   * skipped with why (docs/notes/2026-12-23-review-panels-run-hs.md). Absent: it always runs.
   */
  when_changed?: string[];
}

/** The lens defaults: the verify review step's cap and deadline. */
export const LENS_MAX_USD = 2;
export const LENS_TIMEOUT_MIN = 10;
const LENS_MAX_USD_LIMIT = 20;
const LENS_TIMEOUT_MIN_LIMIT = 60;
const MAX_LENSES = 8;

/** A verifier stage's skill when it names none. */
export const VERIFIER_SKILL = "flowryn-verify-claims";

/** The preset `fanout = "review-panel"`: narrow reviewers, each with its built-in text (src/skills/lenses.ts). */
export const REVIEW_PANEL_PRESET = "review-panel";
export const REVIEW_PANEL_LENSES = ["security", "design-rules", "tests", "maintainability", "blast-radius"] as const;

/**
 * The preset `fanout = "design-panel"` (docs/notes/2026-11-29-phase-a-design-9b.md): on a gated design stage, four
 * read-only lenses try to break the design before a person reviews it. Their built-in texts are the design ones
 * (src/skills/lenses.ts), not the review panel's.
 */
export const DESIGN_PANEL_PRESET = "design-panel";
export const DESIGN_PANEL_LENSES = ["design-rules", "nothing-hidden", "code-truth", "claims"] as const;

/** The design stage's skill: its stage writes the design page and build spec a review gate approves. */
export const DESIGN_SKILL = "flowryn-design";

function lensDef(lens: string, extra: Partial<LensDef> = {}): LensDef {
  return { lens, skill: null, model: null, lead: false, max_usd: LENS_MAX_USD, timeout_ms: LENS_TIMEOUT_MIN * 60_000, ...extra };
}

export function reviewPanel(): LensDef[] {
  return REVIEW_PANEL_LENSES.map((lens) => lensDef(lens));
}

export function designPanel(): LensDef[] {
  return DESIGN_PANEL_LENSES.map((lens) => lensDef(lens));
}

/** The review panel's checker (docs/notes/2026-12-16-review-panel-findings-sg.md): its row's name, reserved in config. */
export const CHECKER_LENS = "checker";

/** The checker's def: built in, the project's review model, a lens's cap and deadline. */
export function checkerDef(): LensDef {
  return lensDef(CHECKER_LENS);
}

/**
 * A design panel stage: a gated design stage with a fan-out. Its lenses read the finished design page, spec and
 * screenshots when the worker runs `stage done`, before the review gate opens, instead of reading earlier stages'
 * change before the stage starts.
 */
export function readsDesign(def: Pick<StageDef, "skill" | "gate" | "fanout">): boolean {
  return def.skill === DESIGN_SKILL && def.gate === "review" && (def.fanout?.length ?? 0) > 0;
}

export interface WorkflowDef {
  id: string;
  stages: StageDef[];
  /** `[workflows.<id>.<harness>] model/effort`: the defaults a run of this workflow starts with (src/config/model-choice.ts). */
  models?: Partial<Record<HarnessId, ModelPins>>;
  /**
   * `[workflows.<id>] fails_before`: a task's verify runs the fails-before step (its changed tests must fail at the
   * merge base; docs/notes/2026-12-17-a-fix-s-4h.md) unless its project's `fails_before` says otherwise. On for `fix`.
   */
  fails_before?: boolean;
  /**
   * Frozen by migration 5 for a run already open before M5: its worker has
   * M4's contract (pipeline, then deliver), so its ship slot is granted at
   * delivery time, never required before the pipeline.
   */
  legacy_m4?: boolean;
}

function stage(id: string, extra: Partial<StageDef> = {}): StageDef {
  return { id, skill: null, gate: "none", pools: [], fresh: false, ...extra };
}

/** The built-in ship stage: a validation slot for a no-mistakes pipeline only (forDelivery). */
function shipStage(): StageDef {
  return stage("ship", { pools: ["validation"], gate: "merge", no_mistakes_pools: true });
}

/**
 * The workflow as a run delivering by `mode` holds it: a built-in ship stage's pools only when no-mistakes
 * validates in it. A direct-PR ship needs its slot for under a minute yet waited 25-61 minutes for one while
 * holding a worker slot (docs/notes/2026-12-02-ship-stages-take-rg.md). An unknown mode (null) keeps them.
 */
export function forDelivery(wf: WorkflowDef, mode: string | null): WorkflowDef {
  if (mode === null || mode === "no-mistakes" || !wf.stages.some((s) => s.no_mistakes_pools === true)) return wf;
  return { ...wf, stages: wf.stages.map((s) => (s.no_mistakes_pools === true ? { ...s, pools: [] } : s)) };
}

/**
 * The built-in workflows; a [workflows.<id>] table replaces one of them or
 * adds another. Visual QA reviews only work with screens to look at:
 * `feature-ui` carries it, `feature` goes from build straight to ship
 * (no-mistakes already covers tests, lint and review there). `feature-ui`
 * also has a fresh review stage after build: a new session (on the project's
 * review_model) reads the builder's work before QA, and its design stage
 * has the design panel: read-only lenses try to break the design before the
 * person's review opens (docs/notes/2026-11-29-phase-a-design-9b.md; a
 * [workflows.feature-ui] table without the fanout turns it off). `auto` is an autonomous
 * project's: the design is written but not gated. `draft` is a notes
 * project's: the draft file reviewed, then landed as approved
 * (docs/notes/2026-11-28-phase-built-in-vt.md). `fix` has a one-lens
 * maintainability review between build and ship that routes the run itself
 * (docs/notes/2026-12-01-the-fix-workflow-ty.md).
 */
export const DEFAULT_WORKFLOWS: Record<string, WorkflowDef> = {
  feature: {
    id: "feature",
    stages: [
      stage("design", { skill: "flowryn-design", gate: "review" }),
      stage("build", { skill: "flowryn-build-test" }),
      shipStage(),
    ],
  },
  "feature-ui": {
    id: "feature-ui",
    stages: [
      stage("design", { skill: "flowryn-design", gate: "review", fanout: designPanel() }),
      stage("build", { skill: "flowryn-build-test" }),
      stage("review", { fresh: true, review: true }),
      stage("qa", { skill: "flowryn-visual-qa", pools: ["docker_env", "browser"], gate: "review" }),
      shipStage(),
    ],
  },
  auto: {
    id: "auto",
    stages: [
      stage("design", { skill: "flowryn-design" }),
      stage("build", { skill: "flowryn-build-test" }),
      shipStage(),
    ],
  },
  fix: {
    id: "fix",
    stages: [
      // Reproduce first (docs/notes/2026-12-28-reproduce-first-fix.md): its handoff shows the bug before and after.
      stage("build", { skill: "flowryn-bug-fix" }),
      // One lens keeps it cheap (docs/notes/2026-12-01-the-fix-workflow-ty.md).
      stage("review", { fanout: [lensDef("maintainability")], send_back: true }),
      shipStage(),
    ],
    fails_before: true,
  },
  // Scouts by workflow (docs/notes/2026-12-02-cheaper-models-where-5y.md): `scout` (visual reviews, gap scouts,
  // area reviewers) defaults to Sonnet; `deep-scout` (threat models, security reviews, hunts) stays on Opus.
  scout: { id: "scout", stages: [stage("investigate")], models: { claude: { model: "sonnet", effort: null } } },
  "deep-scout": { id: "deep-scout", stages: [stage("investigate")], models: { claude: { model: "opus", effort: null } } },
  // The weekly corrections scout (docs/notes/2026-11-22-phase-corrections-become-7t.md): a scout whose stage carries the correct skill.
  corrections: { id: "corrections", stages: [stage("investigate", { skill: "correct" })] },
  // A notes project's ships (docs/notes/2026-10-30-notes-projects-non-8d.md): one file, shown as the review
  // page, then committed and delivered locally; no validation slot, since there is nothing to test.
  draft: {
    id: "draft",
    stages: [stage("draft", { skill: "flowryn-draft", gate: "review" }), stage("final", { gate: "merge" })],
  },
};

/** A run's worker slot for a stage that builds or tests: every stage but a research one (slotPool, src/lifecycle/stages.ts). */
export const WORKER_POOL = "worker";
/** A run's worker slot for a research stage, a scout's or a design's (docs/notes/2026-12-11-research-scouts-take-we.md). */
export const RESEARCH_POOL = "research";
/** The pools a live worker's one slot comes from: a run holds at most one lease of them. */
export const WORKER_SLOT_POOLS: readonly string[] = [WORKER_POOL, RESEARCH_POOL];

/**
 * What a real fleet settled on (docs/notes/2026-11-28-phase-tuned-defaults-5w.md): 8 workers and
 * 2 validation slots on one machine, so verifies are not starved by builders or by each other.
 * Research sessions are one Claude process each, with no builds, tests or Docker: 4 at once.
 */
export const DEFAULT_POOLS: Record<string, number> = { worker: 8, validation: 2, docker_env: 5, browser: 5, research: 4 };

export interface HostCheckConfig {
  /** No new grant while the host has less memory available than this (GB). */
  min_free_mem_gb: number;
  /** No new heavy grant (GrantWeight, src/sched/host.ts) while the 1-minute load average per core is above this. */
  max_load_per_core: number;
  /**
   * A command that prints {"free_mem_gb": n, "load_per_core": n} (and, optionally,
   * "mem_free_pct", "swap_out_mb_s", "swap_used_gb", "vm_cpu_some_avg60") instead of reading vm_stat, the load
   * average, the memory free level, swap and the Docker VM (tests and the lab point it at a file).
   */
  probe: string | null;
  /** Also hold on macOS's memory free level, its swap-out rate and the Docker VM's CPU pressure, and Docker work on the VM's free disk, at fixed limits (src/sched/host.ts); false turns all four off. */
  pressure: boolean;
  /** On a low Mac disk hold (needs pressure), delete Go build cache files unused for a day, at most hourly (src/sched/go-cache.ts); false turns it off. */
  trim_go_cache: boolean;
}

export interface QuotaConfig {
  /** No new Claude run starts while quota-axi reads Claude's effectivePercentRemaining under this; 0 turns it off. */
  floor: number;
}

export interface CapacityConfig {
  pools: Record<string, number>;
  host: HostCheckConfig;
  quota: QuotaConfig;
}

/**
 * 2 GB, not more: macOS keeps most memory as cache, and a 4 GB floor sat at exactly 4.0 GB and held
 * verifies for about 7 hours; the memory free level and Docker VM pressure catch real shortage.
 * 1.25 load per core (down from 1.5): a loaded host stops granting a little sooner.
 */
export const DEFAULT_HOST: HostCheckConfig = { min_free_mem_gb: 2, max_load_per_core: 1.25, probe: null, pressure: true, trim_go_cache: true };
export const DEFAULT_QUOTA: QuotaConfig = { floor: 5 };

export const AUTONOMY_MODES = ["plan", "manual"] as const;
export type AutonomyMode = (typeof AUTONOMY_MODES)[number];

/** The scheduler's clocks; every default is the design's number. */
export interface SchedTiming {
  /** A steady pass, so a host that recovers is noticed without an event. */
  pass_ms: number;
  /** Work waiting this long for a grant opens one P1 (design section 16: over 30 min). */
  wait_alert_ms: number;
  /** A host check result is reused this long. */
  host_cache_ms: number;
  /** A validation slot held this long with no progress (a quiet no-mistakes step, or no run going) opens one P1. */
  validation_stuck_ms: number;
  /** The Claude usage-limit pause expires after this, then one run probes it. */
  usage_backoff_ms: number;
  /** Each re-arm doubles the backoff, up to this. */
  usage_backoff_max_ms: number;
  /** A quota-axi reading is reused this long. */
  quota_cache_ms: number;
  /** An idle worker waiting this long for its grant on no slot is exited and its terminal closed; the grant resumes its session. */
  park_after_ms: number;
}

export const DEFAULT_SCHED: SchedTiming = {
  pass_ms: 30_000,
  wait_alert_ms: 30 * 60_000,
  validation_stuck_ms: 30 * 60_000,
  host_cache_ms: 5_000,
  usage_backoff_ms: 15 * 60_000,
  usage_backoff_max_ms: 2 * 60 * 60_000,
  quota_cache_ms: 120_000,
  park_after_ms: 60_000,
};

const STAGE_ID = /^[a-z][a-z0-9-]{0,23}$/;
const WORKFLOW_ID = /^[a-z][a-z0-9-]{0,31}$/;
const SKILL_NAME = /^[a-z][a-z0-9-]{0,39}$/;
const POOL_NAME = /^[a-z][a-z0-9_]{0,31}$/;
const LENS_NAME = /^[a-z][a-z0-9-]{0,23}$/;

function unknownKeys(raw: Record<string, unknown>, known: readonly string[], where: string): void {
  for (const key of Object.keys(raw)) if (!known.includes(key)) throw new FlowrynError("config_invalid", `${where} ${key} is not a known setting`);
}

function positiveNumber(value: unknown, where: string, fallback: number, allowZero = false): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || (!allowZero && value === 0)) {
    throw new FlowrynError("config_invalid", `${where} must be a ${allowZero ? "non-negative" : "positive"} number`);
  }
  return value;
}

export function capacityConfig(config: FlowrynConfig): CapacityConfig {
  const raw = table(config.extra.capacity, "[capacity]");
  const pools: Record<string, number> = { ...DEFAULT_POOLS };
  for (const [name, value] of Object.entries(raw)) {
    if (name === "host" || name === "quota") continue;
    if (!POOL_NAME.test(name)) throw new FlowrynError("config_invalid", `[capacity] ${name} is not a pool name (lowercase letters, digits, _)`);
    if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) throw new FlowrynError("config_invalid", `[capacity] ${name} must be a positive integer`);
    pools[name] = value;
  }
  const host = table(raw.host, "[capacity.host]");
  unknownKeys(host, ["min_free_mem_gb", "max_load_per_core", "probe", "pressure", "trim_go_cache"], "[capacity.host]");
  for (const key of ["pressure", "trim_go_cache"] as const) {
    if (host[key] !== undefined && typeof host[key] !== "boolean") throw new FlowrynError("config_invalid", `[capacity.host] ${key} must be true or false`);
  }
  let probe: string | null = null;
  if (host.probe !== undefined) {
    if (typeof host.probe !== "string" || host.probe.length === 0) throw new FlowrynError("config_invalid", "[capacity.host] probe must be the path of a command");
    probe = toAbsolute(host.probe, config.home);
  }
  const quota = table(raw.quota, "[capacity.quota]");
  unknownKeys(quota, ["floor"], "[capacity.quota]");
  const floor = positiveNumber(quota.floor, "[capacity.quota] floor", DEFAULT_QUOTA.floor, true);
  if (floor > 100) throw new FlowrynError("config_invalid", "[capacity.quota] floor is a percentage, at most 100");
  return {
    pools,
    quota: { floor },
    host: {
      min_free_mem_gb: positiveNumber(host.min_free_mem_gb, "[capacity.host] min_free_mem_gb", DEFAULT_HOST.min_free_mem_gb, true),
      max_load_per_core: positiveNumber(host.max_load_per_core, "[capacity.host] max_load_per_core", DEFAULT_HOST.max_load_per_core),
      probe,
      pressure: host.pressure !== false,
      trim_go_cache: host.trim_go_cache !== false,
    },
  };
}

/**
 * `[projects.<id>] max_workers` (docs/notes/2026-10-26-a-cap-on-dt.md): at most
 * this many of the project's runs hold a worker slot at once; null without the
 * key, so only `[capacity] worker` binds. A positive integer, else config_invalid.
 */
export function projectMaxWorkers(config: FlowrynConfig, projectId: string): number | null {
  const projects = table(config.extra.projects, "[projects]");
  const value = table(projects[projectId], `[projects.${projectId}]`).max_workers;
  if (value === undefined) return null;
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) throw new FlowrynError("config_invalid", `[projects.${projectId}] max_workers must be a positive integer`);
  return value;
}

/**
 * `[projects.<id>] review_model` (docs/notes/2026-11-06-effort-and-model-gn.md): the Claude model a review
 * stage (`review = true`) of the project's runs uses; null without the key, so a review runs on the
 * builder's model. A model name, else config_invalid.
 */
export function projectReviewModel(config: FlowrynConfig, projectId: string): string | null {
  const projects = table(config.extra.projects, "[projects]");
  const value = table(projects[projectId], `[projects.${projectId}]`).review_model;
  if (value === undefined) return null;
  if (typeof value !== "string" || value.length === 0) throw new FlowrynError("config_invalid", `[projects.${projectId}] review_model must be a model name such as sonnet`);
  return checkModelName(value, `[projects.${projectId}] review_model`, "config_invalid");
}

/** `[projects.<id>] risky_paths`: the project's own globs for `verifier = "risky"`, added to the built-in list; [] without the key. */
export function projectRiskyPaths(config: FlowrynConfig, projectId: string): string[] {
  const projects = table(config.extra.projects, "[projects]");
  const value = table(projects[projectId], `[projects.${projectId}]`).risky_paths;
  return value === undefined ? [] : globList(value, `[projects.${projectId}] risky_paths`);
}

/**
 * The workflow as a run freezes it: each review stage carries the project's review model (none: the builder's),
 * and each risky verifier the paths it runs for.
 */
export function freezeWorkflow(wf: WorkflowDef, reviewModel: string | null, riskyPaths: readonly string[]): WorkflowDef {
  const takesModel = (s: StageDef) => reviewModel !== null && s.review === true;
  if (!wf.stages.some((s) => takesModel(s) || s.risky)) return wf;
  return {
    ...wf,
    stages: wf.stages.map((s) => ({
      ...s,
      ...(takesModel(s) ? { review_model: reviewModel } : {}),
      ...(s.risky ? { risky_paths: [...RISKY_PATHS, ...riskyPaths] } : {}),
    })),
  };
}

/** Every project's worker limit that is set, in config order. */
export function projectWorkerLimits(config: FlowrynConfig): { project: string; max: number }[] {
  const out: { project: string; max: number }[] = [];
  for (const project of Object.keys(table(config.extra.projects, "[projects]"))) {
    const max = projectMaxWorkers(config, project);
    if (max !== null) out.push({ project, max });
  }
  return out;
}

function parseStage(raw: unknown, where: string, pools: Record<string, number>): StageDef {
  const t = table(raw, where);
  unknownKeys(t, ["id", "skill", "gate", "pools", "fresh", "effort", "model", "review", "fanout", "verifier", "send_back"], where);
  if (typeof t.id !== "string" || !STAGE_ID.test(t.id)) throw new FlowrynError("config_invalid", `${where} id must be a stage id such as build`);
  const skill = t.skill === undefined ? null : t.skill;
  if (skill !== null && (typeof skill !== "string" || !SKILL_NAME.test(skill))) throw new FlowrynError("config_invalid", `${where} skill must be a skill name such as flowryn-design`);
  const gate = t.gate ?? "none";
  if (typeof gate !== "string" || !(GATES as readonly string[]).includes(gate)) throw new FlowrynError("config_invalid", `${where} gate must be one of ${GATES.join(", ")}`);
  const stagePools = t.pools ?? [];
  if (!Array.isArray(stagePools) || !stagePools.every((p) => typeof p === "string")) throw new FlowrynError("config_invalid", `${where} pools must be a list of pool names`);
  for (const pool of stagePools as string[]) {
    if (WORKER_SLOT_POOLS.includes(pool)) throw new FlowrynError("config_invalid", `${where}: every run holds a worker slot (${pool}) already; do not list it`);
    if (!(pool in pools)) throw new FlowrynError("config_invalid", `${where}: pool ${pool} is not in [capacity]`);
  }
  if (t.fresh !== undefined && typeof t.fresh !== "boolean") throw new FlowrynError("config_invalid", `${where} fresh must be true or false`);
  if (t.review !== undefined && typeof t.review !== "boolean") throw new FlowrynError("config_invalid", `${where} review must be true or false`);
  const risky = t.verifier === "risky";
  if (t.verifier !== undefined && typeof t.verifier !== "boolean" && !risky) throw new FlowrynError("config_invalid", `${where} verifier must be true or false, or "risky"`);
  if (t.send_back !== undefined && typeof t.send_back !== "boolean") throw new FlowrynError("config_invalid", `${where} send_back must be true or false`);
  const verifier = t.verifier === true || risky;
  if (verifier && t.fresh === false) throw new FlowrynError("config_invalid", `${where}: a verifier is always a fresh session; drop fresh = false`);
  if (t.fanout !== undefined) checkPanelKind(t.fanout, skill === DESIGN_SKILL, gate, where);
  return {
    id: t.id,
    skill: (skill as string | null) ?? (verifier ? VERIFIER_SKILL : null),
    gate: gate as GateKind,
    pools: [...new Set(stagePools as string[])],
    fresh: t.fresh === true || verifier,
    ...optionalStageKeys(t, where),
    ...(verifier ? { verifier: true } : {}),
    ...(risky ? { risky: true } : {}),
    ...(t.send_back === true ? { send_back: true } : {}),
  };
}

/** A fan-out stage whose panel routes the run: back to build on a major finding, else on (src/panel/route.ts). */
export function sendsBack(def: Pick<StageDef, "send_back" | "fanout">): boolean {
  return def.send_back === true && (def.fanout?.length ?? 0) > 0;
}

/** A verifier stage: its verdict, not the worker, decides where the run goes next, so no path skips it. */
export function isVerifier(def: Pick<StageDef, "verifier">): boolean {
  return def.verifier === true;
}

/**
 * Where a verifier stage sends a failed claim (and its gate's changes): the nearest earlier stage that builds,
 * one that is not a fan-out, a verifier or a review stage (they read the work), holds no pools and has no review
 * gate (signal-ui: build, not qa). Null when there is none; checkWorkflow refuses such a workflow.
 */
export function buildStageBefore(def: Pick<WorkflowDef, "stages">, index: number): number | null {
  for (let i = index - 1; i >= 0; i--) {
    const s = def.stages[i]!;
    if (!s.fanout?.length && !isVerifier(s) && s.review !== true && s.pools.length === 0 && s.gate === "none") return i;
  }
  return null;
}

/** `effort`, `model`, `review` and `fanout`, present only when set, so a stage without them reads as it always did. */
function optionalStageKeys(t: Record<string, unknown>, where: string): Pick<StageDef, "effort" | "model" | "review" | "fanout"> {
  const effort = stageEffortOf(t.effort, where);
  const model = stageModelOf(t.model, where);
  const fanout = t.fanout === undefined ? null : parseFanout(t.fanout, where);
  return { ...(effort !== null ? { effort } : {}), ...(model !== null ? { model } : {}), ...(t.review === true ? { review: true } : {}), ...(fanout !== null ? { fanout } : {}) };
}

/**
 * Which panel a stage's fan-out is: on a design stage, a design panel, which needs the review gate it reads for
 * (an ungated design has nobody to read it for) and design lenses; elsewhere, a review panel of the change.
 */
function checkPanelKind(value: unknown, designStage: boolean, gate: unknown, where: string): void {
  if (designStage && gate !== "review") throw new FlowrynError("config_invalid", `${where}: a design panel reads a design before its review, so its stage needs gate = "review"`);
  if (designStage && value === REVIEW_PANEL_PRESET) throw new FlowrynError("config_invalid", `${where}: a design stage's panel reads the design, not a change; use fanout = "${DESIGN_PANEL_PRESET}"`);
  if (!designStage && value === DESIGN_PANEL_PRESET) throw new FlowrynError("config_invalid", `${where}: fanout = "${DESIGN_PANEL_PRESET}" reads a design page, so it goes on a stage with skill = "${DESIGN_SKILL}"`);
}

/** A stage's `fanout`: a preset's name, or a list of lens tables. */
export function parseFanout(value: unknown, where: string): LensDef[] {
  if (value === REVIEW_PANEL_PRESET) return reviewPanel();
  if (value === DESIGN_PANEL_PRESET) return designPanel();
  if (!Array.isArray(value)) throw new FlowrynError("config_invalid", `${where} fanout must be "${REVIEW_PANEL_PRESET}", "${DESIGN_PANEL_PRESET}" or a list of lens tables`);
  if (value.length === 0 || value.length > MAX_LENSES) throw new FlowrynError("config_invalid", `${where} fanout takes 1 to ${MAX_LENSES} lenses`);
  const lenses = value.map((raw, i) => parseLens(raw, `${where} lens ${i + 1}`));
  const names = new Set<string>();
  for (const l of lenses) {
    if (names.has(l.lens)) throw new FlowrynError("config_invalid", `${where} fanout has two lenses named ${l.lens}`);
    names.add(l.lens);
  }
  const leads = lenses.filter((l) => l.lead).length;
  if (leads > 1) throw new FlowrynError("config_invalid", `${where} fanout takes at most one lead`);
  if (leads === 1 && lenses.length === 1) throw new FlowrynError("config_invalid", `${where} fanout: a lead joins other lenses' findings, so it needs at least one other lens`);
  return lenses;
}

function parseLens(raw: unknown, where: string): LensDef {
  const t = table(raw, where);
  unknownKeys(t, ["lens", "skill", "model", "lead", "max_usd", "timeout_min", "when_changed"], where);
  if (typeof t.lens !== "string" || !LENS_NAME.test(t.lens)) throw new FlowrynError("config_invalid", `${where} lens must be a name such as security (lowercase letters, digits, dashes)`);
  if (t.lens === CHECKER_LENS) throw new FlowrynError("config_invalid", `${where} lens ${CHECKER_LENS} is the name of the panel's own checker; pick another`);
  const skill = t.skill ?? null;
  if (skill !== null && (typeof skill !== "string" || !SKILL_NAME.test(skill))) throw new FlowrynError("config_invalid", `${where} skill must be a skill name such as lens-security`);
  if (t.lead !== undefined && typeof t.lead !== "boolean") throw new FlowrynError("config_invalid", `${where} lead must be true or false`);
  const maxUsd = positiveNumber(t.max_usd, `${where} max_usd`, LENS_MAX_USD);
  if (maxUsd > LENS_MAX_USD_LIMIT) throw new FlowrynError("config_invalid", `${where} max_usd is at most ${LENS_MAX_USD_LIMIT}`);
  const minutes = t.timeout_min ?? LENS_TIMEOUT_MIN;
  if (typeof minutes !== "number" || !Number.isInteger(minutes) || minutes < 1 || minutes > LENS_TIMEOUT_MIN_LIMIT) throw new FlowrynError("config_invalid", `${where} timeout_min must be a whole number from 1 to ${LENS_TIMEOUT_MIN_LIMIT}`);
  const whenChanged = lensWhenChanged(t, t.lens, skill as string | null, where);
  return lensDef(t.lens, { skill: skill as string | null, model: stageModelOf(t.model, where), lead: t.lead === true, max_usd: maxUsd, timeout_ms: minutes * 60_000, ...(whenChanged ? { when_changed: whenChanged } : {}) });
}

/** The security lens's built-in name and skill: it never takes `when_changed`, since it reads every change. */
const SECURITY_LENS = "security";

/**
 * A lens's `when_changed` globs, or null when it has none. Refused on the security lens (it reads every change) and
 * on a lead (it joins other lenses' findings, not files).
 */
function lensWhenChanged(t: Record<string, unknown>, lens: string, skill: string | null, where: string): string[] | null {
  if (t.when_changed === undefined) return null;
  if (lens === SECURITY_LENS || skill === `lens-${SECURITY_LENS}`) throw new FlowrynError("config_invalid", `${where} when_changed: the security lens reads every change, so it is never skipped`);
  if (t.lead === true) throw new FlowrynError("config_invalid", `${where} when_changed: a lead joins the other lenses' findings, not files, so it is never skipped on its own`);
  return globList(t.when_changed, `${where} when_changed`);
}

/** A list of globs in config, refused as config_invalid with the setting and the bad glob named. */
function globList(value: unknown, setting: string): string[] {
  try {
    return readGlobList(value);
  } catch (error) {
    if (!(error instanceof GlobListError)) throw error;
    throw new FlowrynError("config_invalid", `${setting} ${error.glob === null ? "" : `glob "${error.glob}" `}${error.message}`);
  }
}

/** A stage's `model`: a Claude model name, checked as `review_model` is. */
function stageModelOf(value: unknown, where: string): string | null {
  if (value === undefined) return null;
  if (typeof value !== "string" || value.length === 0) throw new FlowrynError("config_invalid", `${where} model must be a model name such as claude-sonnet-5-5`);
  return checkModelName(value, `${where} model`, "config_invalid");
}

/** A stage's `effort`: one both harnesses take, and never max. */
function stageEffortOf(value: unknown, where: string): string | null {
  if (value === undefined) return null;
  if (value === "max") throw new FlowrynError("config_invalid", `${where} effort: a stage never runs at max; use xhigh, or dispatch --effort max for the one task that needs it`);
  if (typeof value !== "string" || !STAGE_EFFORT_LEVELS.includes(value)) throw new FlowrynError("config_invalid", `${where} effort must be one of ${STAGE_EFFORT_LEVELS.join(", ")}`);
  return value;
}

/** A workflow's shape: at least one stage, unique ids, a merge gate only on the last stage. */
export function checkWorkflow(wf: WorkflowDef): void {
  if (wf.stages.length === 0) throw new FlowrynError("config_invalid", `[workflows.${wf.id}] needs at least one stage`);
  const seen = new Set<string>();
  wf.stages.forEach((s, i) => {
    if (seen.has(s.id)) throw new FlowrynError("config_invalid", `[workflows.${wf.id}] has two stages named ${s.id}`);
    seen.add(s.id);
    if (s.gate === "merge" && i !== wf.stages.length - 1) throw new FlowrynError("config_invalid", `[workflows.${wf.id}] ${s.id}: only the last stage may have the merge gate`);
    if (s.gate === "review" && i === wf.stages.length - 1) throw new FlowrynError("config_invalid", `[workflows.${wf.id}] ${s.id}: the last stage ends in a delivery, not a review gate`);
    if (s.fanout && i === wf.stages.length - 1) throw new FlowrynError("config_invalid", `[workflows.${wf.id}] ${s.id}: the last stage ends in a delivery; put the fan-out on a stage before it`);
    // A design panel reads its own stage's design page, so only it may be first.
    if (s.fanout && i === 0 && !readsDesign(s)) throw new FlowrynError("config_invalid", `[workflows.${wf.id}] ${s.id}: a review panel reads earlier stages' work, so it cannot be the first stage`);
    const conditioned = readsDesign(s) ? s.fanout!.find((l) => l.when_changed) : undefined;
    if (conditioned) throw new FlowrynError("config_invalid", `[workflows.${wf.id}] ${s.id}: lens ${conditioned.lens} has when_changed, but a design panel reads a design, not a change`);
    if (isVerifier(s)) checkVerifier(wf, s, i);
    if (s.send_back) checkSendBack(wf, s, i);
  });
}

function checkSendBack(wf: WorkflowDef, s: StageDef, i: number): void {
  const where = `[workflows.${wf.id}] ${s.id}`;
  if (!s.fanout?.length || readsDesign(s)) throw new FlowrynError("config_invalid", `${where}: send_back routes a review panel's findings, so it needs a fanout that reads the change`);
  if (s.gate !== "none") throw new FlowrynError("config_invalid", `${where}: a send_back panel routes the run itself; drop its gate`);
  if (buildStageBefore(wf, i) === null) throw new FlowrynError("config_invalid", `${where}: send_back sends a major finding back to a build stage before it (no pools, gate, fan-out, review or verifier), and there is none`);
}

function checkVerifier(wf: WorkflowDef, s: StageDef, i: number): void {
  const where = `[workflows.${wf.id}] ${s.id}`;
  if (i === wf.stages.length - 1) throw new FlowrynError("config_invalid", `${where}: the last stage ends in a delivery; put the verifier on a stage before it`);
  if (s.gate !== "none") throw new FlowrynError("config_invalid", `${where}: a verifier's verdict routes the run itself; drop its gate`);
  if (s.fanout) throw new FlowrynError("config_invalid", `${where}: a stage is a verifier or a fan-out, not both`);
  if (buildStageBefore(wf, i) === null) throw new FlowrynError("config_invalid", `${where}: a verifier sends a failed claim back to a build stage before it (no pools, gate, fan-out, review or verifier), and there is none`);
}

function parseModels(t: Record<string, unknown>, id: string): Partial<Record<HarnessId, ModelPins>> | undefined {
  const out: Partial<Record<HarnessId, ModelPins>> = {};
  for (const harness of HARNESS_IDS) {
    if (t[harness] === undefined) continue;
    const where = `[workflows.${id}.${harness}]`;
    const raw = table(t[harness], where);
    unknownKeys(raw, ["model", "effort"], where);
    const text = (value: unknown, key: string): string | null => {
      if (value === undefined) return null;
      if (typeof value !== "string" || value.length === 0) throw new FlowrynError("config_invalid", `${where} ${key} must be a non-empty string`);
      return value;
    };
    const model = text(raw.model, "model");
    const effort = text(raw.effort, "effort");
    out[harness] = {
      model: model === null ? null : checkModelName(model, `${where} model`, "config_invalid"),
      effort: effort === null ? null : checkEffort(effort, harness, `${where} effort`, "config_invalid"),
    };
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** A [workflows.<id>.<harness>] table's keys over a built-in workflow's defaults, key by key: `effort` alone keeps the built-in's model. */
function overModels(own: Partial<Record<HarnessId, ModelPins>> | undefined, builtIn: Partial<Record<HarnessId, ModelPins>> | undefined): Partial<Record<HarnessId, ModelPins>> | undefined {
  if (!own || !builtIn) return own ?? builtIn;
  const out: Partial<Record<HarnessId, ModelPins>> = { ...builtIn };
  for (const harness of HARNESS_IDS) if (own[harness]) out[harness] = overPins(own[harness], builtIn[harness] ?? NO_PINS);
  return out;
}

/**
 * Every workflow: the built-in ones, replaced or extended by [workflows.<id>]
 * tables. A table without stages on a built-in id keeps its stages and only
 * sets the model and effort defaults; with or without stages, the built-in's
 * own defaults (the scouts' models) stand where the table sets nothing.
 */
export function workflowsConfig(config: FlowrynConfig): Record<string, WorkflowDef> {
  const pools = capacityConfig(config).pools;
  const raw = table(config.extra.workflows, "[workflows]");
  const out: Record<string, WorkflowDef> = { ...DEFAULT_WORKFLOWS };
  for (const [id, value] of Object.entries(raw)) {
    if (!WORKFLOW_ID.test(id)) throw new FlowrynError("config_invalid", `[workflows.${id}]: a workflow id is lowercase letters, digits and dashes`);
    const t = table(value, `[workflows.${id}]`);
    unknownKeys(t, ["stages", "fails_before", ...HARNESS_IDS], `[workflows.${id}]`);
    if (t.fails_before !== undefined && typeof t.fails_before !== "boolean") throw new FlowrynError("config_invalid", `[workflows.${id}] fails_before must be true or false`);
    const builtIn = DEFAULT_WORKFLOWS[id];
    const models = overModels(parseModels(t, id), builtIn?.models);
    // The table's own value, else the built-in's: a [workflows.fix] with its own stages keeps the check.
    const failsBefore = (t.fails_before as boolean | undefined) ?? builtIn?.fails_before;
    const extras = { ...(models ? { models } : {}), ...(failsBefore !== undefined ? { fails_before: failsBefore } : {}) };
    if (t.stages === undefined && builtIn) {
      out[id] = { ...builtIn, ...extras };
      continue;
    }
    if (!Array.isArray(t.stages)) throw new FlowrynError("config_invalid", `[workflows.${id}] stages must be a list of stage tables`);
    const wf: WorkflowDef = { id, stages: t.stages.map((s, i) => parseStage(s, `[workflows.${id}] stage ${i + 1}`, pools)), ...extras };
    checkWorkflow(wf);
    out[id] = wf;
  }
  return out;
}

/** A workflow as config has it now, for its model and effort defaults; null when config no longer has it. */
export function currentWorkflow(config: FlowrynConfig, id: string): WorkflowDef | null {
  return workflowsConfig(config)[id] ?? null;
}

/** The workflow a task of this kind may run: a ship's ends in the merge gate, a scout's does not. */
export function workflowFor(config: FlowrynConfig, id: string, kind: "ship" | "scout"): WorkflowDef {
  const wf = workflowsConfig(config)[id];
  if (!wf) throw new FlowrynError("bad_args", `no workflow ${id}`, `workflows: ${Object.keys(workflowsConfig(config)).join(", ")}`);
  const last = wf.stages[wf.stages.length - 1]!;
  if (kind === "ship" && last.gate !== "merge") throw new FlowrynError("bad_args", `workflow ${id} does not end in the merge gate, so it cannot ship`);
  if (kind === "scout" && last.gate === "merge") throw new FlowrynError("bad_args", `workflow ${id} ends in a merge; a scout delivers a report`);
  return wf;
}

/**
 * What a plan phase of this workflow is: a scout when a built-in workflow ends in no merge gate
 * (workflowFor's rule), else a ship. Plans are filed without the config, so a [workflows] table's
 * own scout workflow is filed as a ship, and its phase is refused when it starts, as before.
 */
export function phaseKind(workflowId: string | null): "ship" | "scout" {
  const builtIn = workflowId === null ? undefined : DEFAULT_WORKFLOWS[workflowId];
  return builtIn && builtIn.stages[builtIn.stages.length - 1]!.gate !== "merge" ? "scout" : "ship";
}

export function defaultAutonomy(config: FlowrynConfig): AutonomyMode {
  const raw = table(config.extra.autonomy, "[autonomy]");
  unknownKeys(raw, ["default"], "[autonomy]");
  const value = raw.default ?? "plan";
  if (typeof value !== "string" || !(AUTONOMY_MODES as readonly string[]).includes(value)) throw new FlowrynError("config_invalid", `[autonomy] default must be one of ${AUTONOMY_MODES.join(", ")}`);
  return value as AutonomyMode;
}

export function schedTiming(config: FlowrynConfig): SchedTiming {
  const raw = table(config.extra.sched, "[sched]");
  unknownKeys(raw, Object.keys(DEFAULT_SCHED), "[sched]");
  const out = { ...DEFAULT_SCHED };
  for (const key of Object.keys(DEFAULT_SCHED) as (keyof SchedTiming)[]) {
    const value = raw[key];
    if (value === undefined) continue;
    if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) throw new FlowrynError("config_invalid", `[sched] ${key} must be a positive integer`);
    out[key] = value;
  }
  return out;
}

/** The style block has to stay small: it leads every worker's instructions and the leader's system prompt. */
const MAX_STYLE_CHARS = 2_000;

/**
 * The terse style block (design section 11): the design's text by default,
 * your own with `[style] text` or `[style] file`, or none with `terse = false`.
 */
export function styleBlock(config: FlowrynConfig): string | null {
  const raw = table(config.extra.style, "[style]");
  unknownKeys(raw, ["terse", "text", "file"], "[style]");
  if (raw.terse !== undefined && typeof raw.terse !== "boolean") throw new FlowrynError("config_invalid", "[style] terse must be true or false");
  if (raw.text !== undefined && raw.file !== undefined) throw new FlowrynError("config_invalid", "[style] takes text or file, not both");
  if (raw.terse === false) return null;
  let text = STYLE_BLOCK;
  if (raw.text !== undefined) {
    if (typeof raw.text !== "string" || raw.text.trim().length === 0) throw new FlowrynError("config_invalid", "[style] text must be non-empty text");
    text = raw.text.trim();
  } else if (raw.file !== undefined) {
    if (typeof raw.file !== "string" || raw.file.length === 0) throw new FlowrynError("config_invalid", "[style] file must be a path");
    const path = toAbsolute(raw.file, config.home);
    try {
      text = readFileSync(path, "utf8").trim();
    } catch (error) {
      throw new FlowrynError("config_invalid", `[style] file ${path} cannot be read: ${(error as NodeJS.ErrnoException).code ?? (error as Error).message}`);
    }
    if (text.length === 0) throw new FlowrynError("config_invalid", `[style] file ${path} is empty`);
  }
  if (text.length > MAX_STYLE_CHARS) throw new FlowrynError("config_invalid", `the [style] block is over ${MAX_STYLE_CHARS} characters; it leads every prompt, so keep it short`);
  return text;
}

/** Validate every section M5 owns; returns the problems (empty when sound). */
export function workflowConfigProblems(config: FlowrynConfig): string[] {
  const problems: string[] = [];
  const eachProject = (read: (config: FlowrynConfig, id: string) => unknown) => () => Object.keys(table(config.extra.projects, "[projects]")).forEach((id) => read(config, id));
  for (const check of [() => capacityConfig(config), () => workflowsConfig(config), eachProject(projectReviewModel), eachProject(projectRiskyPaths), () => defaultAutonomy(config), () => schedTiming(config), () => styleBlock(config)]) {
    try {
      check();
    } catch (error) {
      problems.push((error as Error).message);
    }
  }
  return problems;
}
