import { FlowrynError } from "../api/errors.ts";
import { parseWorkHours, type WorkHours } from "../attention/work-hours.ts";
import { homedir } from "node:os";
import { join } from "node:path";
import type { FlowrynConfig } from "./config.ts";
import { subagentModel } from "./workers.ts";

/**
 * Typed views of the config sections M3 owns: [leader] (the leader clocks) and
 * [notify] (OS and Herdr notifications, design section 15), and the later
 * [away], [grants] and [review]. Like [reconcile],
 * [leader] exists for tests and the lab; every default is the design's number.
 */

export interface LeaderTiming {
  /** Busy is a lease the hooks refresh; nothing fires after an interrupt, so it expires (design section 5). */
  busy_lease_ms: number;
  /** A holder with no heartbeat this long, whose process is gone, is stale (design section 10). */
  stale_ms: number;
  /** Pi: idle, empty composer and no terminal input this long means you are inactive (design section 5). */
  inactive_ms: number;
  /**
   * A digest the hook cannot hand over this soon after its process started is
   * not carried: the CLI gives up on a slow daemon after about 2 s, and a hook
   * that prints nothing hands nothing to the model.
   */
  digest_budget_ms: number;
  /** An actionable item open this long moves to the top of its lane (design section 9). */
  age_ms: number;
  /** Worker questions opened within this long of the first one wake an idle leader once, together. */
  question_batch_ms: number;
  /**
   * A Claude leader holding the lease with no waiter this long, while a wake
   * is due, gets the daemon's fixed rewake line typed into its pane
   * (src/leader/rewake.ts); at most once per this window.
   */
  waiter_grace_ms: number;
  /** The leader's P1 action items opened within this long of the first one wake an idle leader once, together. */
  action_batch_ms: number;
  /**
   * The runaway guard: a leader session that started this many turns from
   * pushes in the last hour (waiter wakes, Pi triggers and typed rewakes) is
   * woken no more until the hour drains, and one P0 leader_wake_runaway opens.
   * Leader wakes have no other hourly cap.
   */
  wake_ceiling_per_hour: number;
  /**
   * Seconds: the one delay a Claude leader's ScheduleWakeup may ask for; its
   * pre-tool hook denies any other (src/leader/hooks.ts wakeDeny). Within
   * WAKE_SECONDS_RANGE, the range ScheduleWakeup clamps to.
   */
  wake_seconds: number;
}

/** The delays Claude's ScheduleWakeup accepts: a wake_seconds outside them could never be met. */
export const WAKE_SECONDS_RANGE = { min: 60, max: 3600 } as const;

export const DEFAULT_LEADER_TIMING: LeaderTiming = {
  busy_lease_ms: 10 * 60_000,
  stale_ms: 10 * 60_000,
  inactive_ms: 60_000,
  digest_budget_ms: 2_000,
  age_ms: 24 * 60 * 60_000,
  question_batch_ms: 30_000,
  waiter_grace_ms: 30_000,
  action_batch_ms: 60_000,
  wake_ceiling_per_hour: 60,
  wake_seconds: 270,
};

export interface NotifyConfig {
  /** macOS notifications through osascript: on unless your config says `macos = false` (flowryn init asks). */
  macos: boolean;
  /** Herdr's notification.show, when a Herdr session is reachable. */
  herdr: boolean;
  /** At most one batched non-P0 notification this often. */
  min_interval_min: number;
  /** P0 notifications arriving within this window are coalesced into one. */
  p0_coalesce_s: number;
  /** Retired: leader wakes have no hourly cap now ([leader] wake_ceiling_per_hour is the runaway guard). Still read, so older configs load. */
  max_triggered_turns_per_hour: number;
  /** An unresolved P0 notifies again after this long. */
  p0_renotify_min: number;
  /** Retired like max_triggered_turns_per_hour: still read, limits nothing. */
  max_question_wakes_per_hour: number;
  /** A shell command run for every P0 notification and, while you are away, the batched one, with the text on stdin; empty is off. */
  command: string;
  /** The command is ended (its whole process group) after this many seconds. */
  command_timeout_s: number;
}

export const DEFAULT_NOTIFY: NotifyConfig = {
  macos: true,
  herdr: true,
  min_interval_min: 30,
  p0_coalesce_s: 60,
  max_triggered_turns_per_hour: 3,
  p0_renotify_min: 240,
  max_question_wakes_per_hour: 6,
  command: "",
  command_timeout_s: 10,
};

function table(value: unknown, where: string): Record<string, unknown> {
  if (value === undefined) return {};
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new FlowrynError("config_invalid", `${where} must be a table`);
  return value as Record<string, unknown>;
}

function positiveInts<T extends object>(raw: Record<string, unknown>, defaults: T, where: string, keys: readonly (keyof T)[]): T {
  const out = { ...defaults };
  for (const key of keys) {
    const value = raw[key as string];
    if (value === undefined) continue;
    if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) throw new FlowrynError("config_invalid", `${where} ${String(key)} must be a positive integer`);
    (out as Record<string, unknown>)[key as string] = value;
  }
  return out;
}

/** The manifest name of Flowryn's own leader plugin (src/bridges/files.ts), loaded with --plugin-dir as `flowryn-leader@inline`. */
export const LEADER_PLUGIN_NAME = "flowryn-leader";

const LEADER_OTHER_KEYS = new Set(["disable_plugins", "loop_prompt", "subagent_model"]);

function leaderTable(config: FlowrynConfig): Record<string, unknown> {
  const raw = table(config.extra.leader, "[leader]");
  for (const key of Object.keys(raw)) {
    if (!(key in DEFAULT_LEADER_TIMING) && !LEADER_OTHER_KEYS.has(key)) throw new FlowrynError("config_invalid", `[leader] ${key} is not a known setting`);
  }
  return raw;
}

export const DEFAULT_LOOP_PROMPT = "/loop follow ~/.flowryn/leader/loop.md";

/**
 * [leader] loop_prompt: the line a leader with work in flight and no loop
 * armed is told to start (src/leader/loop-armed.ts). It must be a self-paced
 * `/loop` command: a leading interval (`/loop 5m ...`) runs on a schedule and
 * never calls ScheduleWakeup, so it would never count as armed.
 */
export function leaderLoopPrompt(config: FlowrynConfig): string {
  const value = leaderTable(config).loop_prompt;
  if (value === undefined) return DEFAULT_LOOP_PROMPT;
  if (typeof value !== "string" || !/^\/loop(\s|$)/.test(value.trim()) || /^\/loop\s+\d+[smhd]\b/i.test(value.trim()) || value.includes("\n")) {
    throw new FlowrynError("config_invalid", `[leader] loop_prompt must be one self-paced /loop line (no interval), like "${DEFAULT_LOOP_PROMPT}"`);
  }
  return value.trim();
}

export function leaderTiming(config: FlowrynConfig): LeaderTiming {
  const timing = positiveInts(leaderTable(config), DEFAULT_LEADER_TIMING, "[leader]", Object.keys(DEFAULT_LEADER_TIMING) as (keyof LeaderTiming)[]);
  const { min, max } = WAKE_SECONDS_RANGE;
  if (timing.wake_seconds < min || timing.wake_seconds > max) throw new FlowrynError("config_invalid", `[leader] wake_seconds must be between ${min} and ${max}, the delays ScheduleWakeup accepts`);
  return timing;
}

/**
 * [leader] disable_plugins: Claude plugin ids the leader session starts without
 * (docs/notes/2026-11-30-turn-off-chosen-r3.md). Flowryn's own leader plugin
 * carries the leader's skills, so naming it is refused.
 */
export function leaderDisabledPlugins(config: FlowrynConfig): string[] {
  const value = leaderTable(config).disable_plugins;
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((id) => typeof id !== "string" || id.trim().length === 0)) {
    throw new FlowrynError("config_invalid", `[leader] disable_plugins must be a list of plugin ids, like ["superpowers@anthropic-plugin-directory"]`);
  }
  const ids = (value as string[]).map((id) => id.trim());
  if (ids.some((id) => id.split("@")[0] === LEADER_PLUGIN_NAME)) {
    throw new FlowrynError("config_invalid", `[leader] disable_plugins cannot name ${LEADER_PLUGIN_NAME}: it carries the leader's own skills`);
  }
  return [...new Set(ids)];
}

/**
 * [leader] subagent_model (docs/notes/2026-12-02-cheaper-models-where-5y.md): the model a
 * Claude leader's subagents run on when the Agent call and the agent's definition name none.
 * Default `sonnet`, like [workers.claude] subagent_model; `inherit` keeps the leader's own.
 */
export function leaderSubagentModel(config: FlowrynConfig): string {
  return subagentModel(leaderTable(config).subagent_model, "[leader] subagent_model");
}

export function notifyConfig(config: FlowrynConfig): NotifyConfig {
  const raw = table(config.extra.notify, "[notify]");
  for (const key of Object.keys(raw)) {
    if (!(key in DEFAULT_NOTIFY)) throw new FlowrynError("config_invalid", `[notify] ${key} is not a known setting`);
  }
  const ints = ["min_interval_min", "p0_coalesce_s", "max_triggered_turns_per_hour", "p0_renotify_min", "max_question_wakes_per_hour", "command_timeout_s"] as const;
  const out = positiveInts(raw, DEFAULT_NOTIFY, "[notify]", ints);
  for (const key of ["macos", "herdr"] as const) {
    const value = raw[key];
    if (value === undefined) continue;
    if (typeof value !== "boolean") throw new FlowrynError("config_invalid", `[notify] ${key} must be true or false`);
    out[key] = value;
  }
  if (raw.command !== undefined) {
    if (typeof raw.command !== "string") throw new FlowrynError("config_invalid", "[notify] command must be a string (a shell command; empty turns it off)");
    out.command = raw.command.trim();
  }
  return out;
}

/** [away]: away mode (`flowryn away`), which changes how items reach you, never who may act. */
export interface AwayConfig {
  /** Retired like [notify] max_triggered_turns_per_hour: still read, limits nothing. */
  max_wakes_per_hour: number;
  /** How long away lasts when `flowryn away` names no --until; with work hours set it stops at the next work start (defaultAwayEnd). */
  default_hours: number;
  /** Inactive this long, with an item that would have woken the leader, before your next message suggests `flowryn away` (only while auto_after_min is 0). */
  suggest_after_min: number;
  /** No input from you this long and away starts by itself; your next message ends it. 0 turns it off. */
  auto_after_min: number;
  /** `work_hours` and `work_days`: away outside them, back at their start (scheduleAway); null with neither set. */
  work_hours: WorkHours | null;
}

export const DEFAULT_AWAY: AwayConfig = {
  max_wakes_per_hour: 6,
  default_hours: 12,
  suggest_after_min: 60,
  auto_after_min: 120,
  work_hours: null,
};

/** `work_days` is read with `work_hours` into one schedule. */
const AWAY_KEYS = new Set([...Object.keys(DEFAULT_AWAY), "work_days"]);

export function awayConfig(config: FlowrynConfig): AwayConfig {
  const raw = table(config.extra.away, "[away]");
  for (const key of Object.keys(raw)) {
    if (!AWAY_KEYS.has(key)) throw new FlowrynError("config_invalid", `[away] ${key} is not a known setting`);
  }
  const out = positiveInts(raw, DEFAULT_AWAY, "[away]", ["max_wakes_per_hour", "default_hours", "suggest_after_min"]);
  const auto = raw.auto_after_min;
  if (auto !== undefined) {
    if (typeof auto !== "number" || !Number.isInteger(auto) || auto < 0) throw new FlowrynError("config_invalid", "[away] auto_after_min must be a whole number of minutes (0 turns it off)");
    out.auto_after_min = auto;
  }
  out.work_hours = parseWorkHours(raw.work_hours, raw.work_days);
  return out;
}

/** [learnings]: the leader's lessons (`flowryn learn`, docs/notes/2026-10-29-leader-learnings-file-j6.md). */
export interface LearningsConfig {
  /** Active lessons kept per scope; past it the least recently confirmed one is set aside. */
  max: number;
}

export const DEFAULT_LEARNINGS: LearningsConfig = { max: 25 };
export const MAX_LEARNINGS_CAP = 200;

export function learningsConfig(config: FlowrynConfig): LearningsConfig {
  const raw = table(config.extra.learnings, "[learnings]");
  for (const key of Object.keys(raw)) {
    if (!(key in DEFAULT_LEARNINGS)) throw new FlowrynError("config_invalid", `[learnings] ${key} is not a known setting`);
  }
  const out = positiveInts(raw, DEFAULT_LEARNINGS, "[learnings]", ["max"]);
  if (out.max > MAX_LEARNINGS_CAP) throw new FlowrynError("config_invalid", `[learnings] max must be at most ${MAX_LEARNINGS_CAP}`);
  return out;
}

/** [grants]: chat-answer grants (docs/notes/2026-10-10-chat-answers-authorise-5g.md). */
export interface GrantsConfig {
  /** Claude's projects directory, where a leader's transcript must live for its chat answers to count. */
  claude_projects_dir: string;
}

/** Claude keeps transcripts in $CLAUDE_CONFIG_DIR/projects, by default ~/.claude/projects. */
export function defaultClaudeProjectsDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.CLAUDE_CONFIG_DIR && env.CLAUDE_CONFIG_DIR.length > 0 ? env.CLAUDE_CONFIG_DIR : join(env.HOME ?? homedir(), ".claude"), "projects");
}

export function grantsConfig(config: FlowrynConfig, env: NodeJS.ProcessEnv = process.env): GrantsConfig {
  const raw = table(config.extra.grants, "[grants]");
  for (const key of Object.keys(raw)) {
    if (key !== "claude_projects_dir") throw new FlowrynError("config_invalid", `[grants] ${key} is not a known setting`);
  }
  const dir = raw.claude_projects_dir;
  if (dir !== undefined && (typeof dir !== "string" || dir.length === 0)) throw new FlowrynError("config_invalid", "[grants] claude_projects_dir must be a path");
  return { claude_projects_dir: typeof dir === "string" ? dir : defaultClaudeProjectsDir(env) };
}

/** [review]: review pages opened in your browser when a gate opens (docs/notes/2026-10-10-review-pages-open-4b.md). */
export interface ReviewConfig {
  /** Open each review gate's page in your browser once Flowryn's Lavish poll listens on it. */
  open_browser: boolean;
  /** The macOS application `open -a` hands the page to. */
  browser: string;
  /** How long a review page's Lavish poll fails before a review_channel item opens (src/lavish/channel.ts). */
  channel_alert_ms: number;
}

/** The default `[review] channel_alert_ms`: two minutes of failed polls. */
export const DEFAULT_CHANNEL_ALERT_MS = 120_000;

export const DEFAULT_REVIEW: ReviewConfig = { open_browser: true, browser: "Google Chrome", channel_alert_ms: DEFAULT_CHANNEL_ALERT_MS };

const MAX_BROWSER_NAME = 100;

/** [reviews]: who a pasted review post tags (docs/notes/2026-12-16-flowryn-groups-ready-54.md). */
export interface ReviewsConfig {
  /** A GitHub login to the Slack member ID the post tags; a login without one is never tagged. */
  slack_ids: Record<string, string>;
  /** The repositories (by name) whose PRs tag their one suggested reviewer; elsewhere a post tags nobody. */
  tag_repos: string[];
  /** Checks that stay red until a pinned PR merges: a PR red only on these is ready while that PR is in its post. */
  pin_checks: string[];
  /** The GitHub orgs searched for the user's open PRs; empty: the owners of the projects' GitHub repositories. */
  orgs: string[];
}

export const DEFAULT_REVIEWS: ReviewsConfig = { slack_ids: {}, tag_repos: ["signal", "devops"], pin_checks: ["check-common-pin"], orgs: [] };

const CHECK_NAME = /^[A-Za-z0-9][A-Za-z0-9 ._:/()-]{0,99}$/;

const GITHUB_LOGIN = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;
const GITHUB_REPO_NAME = /^[A-Za-z0-9._-]{1,100}$/;
/** A Slack member ID: it becomes `<@ID>` in the post, so nothing else may pass. */
const SLACK_MEMBER_ID = /^[UW][A-Z0-9]{2,20}$/;

export function reviewsConfig(config: FlowrynConfig): ReviewsConfig {
  const raw = table(config.extra.reviews, "[reviews]");
  for (const key of Object.keys(raw)) {
    if (!(key in DEFAULT_REVIEWS)) throw new FlowrynError("config_invalid", `[reviews] ${key} is not a known setting`);
  }
  const out: ReviewsConfig = { slack_ids: {}, tag_repos: [...DEFAULT_REVIEWS.tag_repos], pin_checks: [...DEFAULT_REVIEWS.pin_checks], orgs: [] };
  for (const [login, id] of Object.entries(table(raw.slack_ids, "[reviews] slack_ids"))) {
    if (!GITHUB_LOGIN.test(login)) throw new FlowrynError("config_invalid", `[reviews] slack_ids: "${login.slice(0, 80)}" is not a GitHub login (teams are never tagged)`);
    if (typeof id !== "string" || !SLACK_MEMBER_ID.test(id)) throw new FlowrynError("config_invalid", `[reviews] slack_ids.${login} must be a Slack member ID, like "U012AB3CD"`);
    out.slack_ids[login] = id;
  }
  if (raw.tag_repos !== undefined) {
    const repos = raw.tag_repos;
    if (!Array.isArray(repos) || !repos.every((r) => typeof r === "string" && GITHUB_REPO_NAME.test(r))) {
      throw new FlowrynError("config_invalid", `[reviews] tag_repos must be a list of repository names, like ["signal", "devops"]`);
    }
    out.tag_repos = repos as string[];
  }
  if (raw.pin_checks !== undefined) {
    const checks = raw.pin_checks;
    if (!Array.isArray(checks) || !checks.every((c) => typeof c === "string" && CHECK_NAME.test(c))) {
      throw new FlowrynError("config_invalid", `[reviews] pin_checks must be a list of check names, like ["check-common-pin"]`);
    }
    out.pin_checks = checks as string[];
  }
  if (raw.orgs !== undefined) {
    const orgs = raw.orgs;
    if (!Array.isArray(orgs) || !orgs.every((o) => typeof o === "string" && GITHUB_LOGIN.test(o))) {
      throw new FlowrynError("config_invalid", `[reviews] orgs must be a list of GitHub org names, like ["acme"]`);
    }
    out.orgs = orgs as string[];
  }
  return out;
}

function hasControlChars(text: string): boolean {
  return [...text].some((c) => c.charCodeAt(0) < 0x20 || c.charCodeAt(0) === 0x7f);
}

export function reviewConfig(config: FlowrynConfig): ReviewConfig {
  const raw = table(config.extra.review, "[review]");
  for (const key of Object.keys(raw)) {
    if (!(key in DEFAULT_REVIEW)) throw new FlowrynError("config_invalid", `[review] ${key} is not a known setting`);
  }
  const out = { ...DEFAULT_REVIEW };
  if (raw.open_browser !== undefined) {
    if (typeof raw.open_browser !== "boolean") throw new FlowrynError("config_invalid", "[review] open_browser must be true or false");
    out.open_browser = raw.open_browser;
  }
  if (raw.browser !== undefined) {
    const name = raw.browser;
    // An application name goes to `open -a` as one argument; no control characters, no leading dash.
    if (typeof name !== "string" || name.trim().length === 0 || name.length > MAX_BROWSER_NAME || hasControlChars(name) || name.startsWith("-")) {
      throw new FlowrynError("config_invalid", `[review] browser must be an application name (at most ${MAX_BROWSER_NAME} characters), like "Google Chrome"`);
    }
    out.browser = name;
  }
  if (raw.channel_alert_ms !== undefined) {
    const ms = raw.channel_alert_ms;
    if (typeof ms !== "number" || !Number.isInteger(ms) || ms < 0) throw new FlowrynError("config_invalid", "[review] channel_alert_ms must be a whole number of milliseconds, 0 or more");
    out.channel_alert_ms = ms;
  }
  return out;
}

/**
 * The notification override for everything that is not your own setup: tests,
 * the fixtures, the spikes, the contract suites and the live runs set
 * FLOWRYN_NOTIFY=off (or FLOWRYN_NOTIFIER=null). The daemon still decides
 * and records each notification (the rows and events stay the same), but
 * delivers nothing on any channel, whatever config.toml says.
 */
export function notificationsOff(env: NodeJS.ProcessEnv): boolean {
  return env.FLOWRYN_NOTIFY === "off" || env.FLOWRYN_NOTIFIER === "null";
}

/**
 * Every launcher of a daemon for testing (the test harness, the live-exit
 * scripts, the contract runner) calls this first: without FLOWRYN_NOTIFY=off
 * the daemon would post real notifications, so it refuses to start one.
 */
export function requireNotificationsOff(env: NodeJS.ProcessEnv | Record<string, string>, launcher: string): void {
  if (env.FLOWRYN_NOTIFY !== "off") {
    throw new Error(`${launcher} starts no daemon without FLOWRYN_NOTIFY=off: it would post real notifications to your Mac`);
  }
}

/**
 * How the daemon opens review pages: `record` appends each open to a file instead of running
 * `open` (FLOWRYN_OPENER=record:<path>, which the test harness sets); `off` when notifications are
 * off with no recorder (the lab, the contract homes, the spikes), so nothing outside your own setup
 * ever opens a tab on your Mac; otherwise `open`.
 */
export type OpenerMode = { kind: "open" } | { kind: "record"; path: string } | { kind: "off"; why: string };

export function openerMode(env: NodeJS.ProcessEnv): OpenerMode {
  const value = env.FLOWRYN_OPENER;
  if (value?.startsWith("record:") && value.length > "record:".length) return { kind: "record", path: value.slice("record:".length) };
  if (notificationsOff(env)) return { kind: "off", why: "FLOWRYN_NOTIFY=off" };
  return { kind: "open" };
}

/**
 * FLOWRYN_NOTIFIER=record:<path>: the macOS channel appends each notification
 * to that file instead of running osascript. The test harness sets it beside
 * FLOWRYN_NOTIFY=off, a second guard between a test daemon and osascript.
 */
export function recordingNotifierPath(env: NodeJS.ProcessEnv): string | null {
  const value = env.FLOWRYN_NOTIFIER;
  return value?.startsWith("record:") && value.length > "record:".length ? value.slice("record:".length) : null;
}
