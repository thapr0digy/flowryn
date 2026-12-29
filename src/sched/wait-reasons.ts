import type { Fact, Unblock } from "../attention/explanations.ts";
import type { HostCheckConfig } from "../config/workflows.ts";
import { DOCKER_DISK_RELEASE_GB, hostNeeds, reasonFor, type GrantWeight, type HostVerdict } from "./host.ts";
import type { Db } from "../db/db.ts";
import { harnessFacts, harnessUnblock, harnessWaitReason, type AutoAttempt, type HarnessCheck } from "../lifecycle/harness-gate.ts";
import { GIT_DEADLINE_RETRIES, type GitDeferrals } from "../lifecycle/launch-retry.ts";
import type { OperationRow } from "../lifecycle/operations.ts";
import { lensSummary } from "../panel/view.ts";
import type { LensRow } from "../panel/store.ts";
import { liveCounts, projectWorkerHolders, type ProjectLimit } from "./pools.ts";
import { quotaState } from "./quota.ts";
import type { HostState } from "./scheduler.ts";
import { resumeCommand, usagePause } from "./usage.ts";

/**
 * Why the scheduler refused a grant, as the rule saw it (docs/notes/2026-10-12-next-steps-md-wz.md):
 * one builder per check in tryGrant, each from the state the check read. Facts hold the times
 * things started, never a duration, so a wait that has not changed explains the same way.
 */
export interface Refusal {
  rule: string;
  reason: string;
  facts: Fact[];
  unblock: Unblock[];
}

const iso = (t: number) => new Date(t).toISOString();
const clock = (t: number) => new Date(t).toTimeString().slice(0, 5);

export function usageRefusal(db: Db, account: string, now: number, overflow: string | null = null): Refusal {
  const pause = usagePause(db, account);
  const tail = overflow ? `; ${overflow}` : "";
  if (!pause) return { rule: "capacity.usage_limit", reason: `the usage limit on account ${account} pauses its starts${tail}`, facts: [], unblock: [{ by: "captain", action: resumeCommand(account) }] };
  const probing = now >= pause.until && pause.probe !== null;
  return {
    rule: "capacity.usage_limit",
    reason: (probing ? `the usage limit on account ${account}: run ${pause.probe!.run} probes it first` : `the usage limit on account ${account} pauses its starts until ${clock(pause.until)}`) + tail,
    facts: [
      { name: "account", value: account, at: pause.since },
      { name: "usage limit hit", value: pause.who, at: pause.since },
      { name: "pause until", value: iso(pause.until), at: pause.since },
      ...(pause.probe ? [{ name: "probe", value: pause.probe.run, at: pause.probe.at }] : []),
    ],
    unblock: [
      { by: "flowryn", action: probing ? "lifts the pause when the probe makes a tool call or its turn ends normally" : `lets one run on ${account} probe it after ${clock(pause.until)}` },
      { by: "captain", action: resumeCommand(account) },
    ],
  };
}

export function quotaRefusal(db: Db, account: string, overflow: string | null = null): Refusal {
  const quota = quotaState(db, account);
  const tail = overflow ? `; ${overflow}` : "";
  return {
    rule: "capacity.quota_floor",
    reason: (quota ? `the quota of account ${account} is ${quota.percent}%, under the ${quota.floor}% floor` : `the quota of account ${account} is under its floor`) + tail,
    facts: quota
      ? [
          { name: "account", value: account, at: quota.since },
          { name: "quota remaining", value: `${quota.percent}%${quota.window ? ` (${quota.window})` : ""}`, at: quota.since },
          { name: "floor", value: `${quota.floor}%`, at: quota.since },
          ...(quota.resets_at ? [{ name: "window resets", value: quota.resets_at, at: quota.since }] : []),
        ]
      : [],
    unblock: [
      { by: "flowryn", action: "starts it once a quota reading is at or over the floor" },
      { by: "captain", action: resumeCommand(account) },
    ],
  };
}

/** The account's login is signed out: its runs wait until a check passes. `since` is when the episode began. */
export function signedOutRefusal(account: string, detail: string, login: string, since: number): Refusal {
  return {
    rule: "capacity.account_signed_out",
    reason: `account ${account} is signed out`,
    facts: [{ name: "sign-in check", value: detail, at: since }],
    unblock: [
      { by: "captain", action: login },
      { by: "flowryn", action: "starts it once the account's sign-in check passes" },
    ],
  };
}

export function harnessRefusalOf(check: Exclude<HarnessCheck, { state: "verified" }>, attempt: AutoAttempt | null, now: number): Refusal {
  const auto = attempt && check.state === "unverified" ? `an automatic contract check of ${check.harness} ${check.version} is ${attempt.state === "running" ? "running" : `queued (${attempt.wait ?? "waiting"})`}; it launches once that passes` : null;
  return {
    rule: "capacity.harness_unverified",
    reason: check.state === "missing" ? `the harness cannot launch: ${check.detail}` : harnessWaitReason(check),
    facts: harnessFacts(check, now),
    unblock: harnessUnblock(check, "launches it", auto),
  };
}

/**
 * The host check's refusal. It names the reason recorded when the holds began (stable while they last, so the
 * explanation is not rewritten each check), without the holds a light or research grant does not wait on (holdsFor).
 */
export function hostRefusal(host: HostState | null, cfg: HostCheckConfig, verdict: HostVerdict, now: number, weight: GrantWeight): Refusal {
  const since = host?.since ?? now;
  const held = reasonFor(host ?? verdict, weight);
  return {
    rule: "capacity.host_check",
    reason: `the host check fails: ${held}`,
    facts: [
      { name: "host check", value: held, at: since },
      ...(host?.free_mem_gb != null ? [{ name: "free memory", value: `${host.free_mem_gb} GB (needs ${cfg.min_free_mem_gb})`, at: since }] : []),
      ...(weight === "heavy" && host?.load_per_core != null ? [{ name: "load per core", value: `${host.load_per_core} (under ${cfg.max_load_per_core})`, at: since }] : []),
    ],
    unblock: [{ by: "flowryn", action: `grants once the host check passes (${hostNeeds(cfg)})` }],
  };
}

/**
 * A docker_env grant held while the Docker VM's disk is nearly full: other work still starts. The
 * recorded hold (written when it starts) is named, so a figure that moves each read is one wait.
 */
export function dockerDiskRefusal(host: HostState | null, hold: string, now: number): Refusal {
  const recorded = host?.docker_hold ?? hold;
  return {
    rule: "capacity.docker_disk",
    reason: `Docker work waits: ${recorded}`,
    facts: [{ name: "Docker VM disk", value: recorded, at: now }],
    unblock: [
      { by: "flowryn", action: `grants once the Docker VM's disk has over ${DOCKER_DISK_RELEASE_GB} GB free` },
      { by: "captain", action: "docker builder prune; docker volume ls --filter name=flowryn- lists the leftover volumes to remove (docker volume rm)" },
    ],
  };
}

export function poolsRefusal(db: Db, caps: Record<string, number>, full: readonly string[], now: number): Refusal {
  const counts = liveCounts(db);
  const facts = full.map((pool) => {
    // Runs by task id, and heavy work that is not a run (a flowryn verify) by its job id: the same leases liveCounts counts.
    const holders = (
      db
        .query(
          `SELECT holder FROM (
             SELECT DISTINCT r.task_id AS holder FROM pool_leases l JOIN runs r ON r.id = l.run_id WHERE l.pool = ?1 AND l.released_at IS NULL
             UNION SELECT kind || ' ' || job_id FROM job_leases WHERE pool = ?1 AND released_at IS NULL)
           ORDER BY holder`,
        )
        .all(pool) as { holder: string }[]
    ).map((h) => h.holder);
    return { name: `pool ${pool}`, value: `${counts[pool] ?? 0}/${caps[pool] ?? 0} held by ${holders.join(", ") || "-"}`, at: now };
  });
  return {
    rule: "capacity.pools_full",
    reason: `no free slot in ${full.join(", ")}`,
    facts,
    unblock: [
      { by: "flowryn", action: `grants when a slot in ${full.join(", ")} frees (a holder's stage, run or job ends)` },
      { by: "captain", action: `raise [capacity] ${full[0]} in config.toml` },
    ],
  };
}

/** A fan-out stage waits for its review panel (docs/notes/2026-11-28-phase-fan-out-p9.md): how far the round is. */
export function panelRefusal(round: { id: string; created_at: number }, lenses: readonly Pick<LensRow, "lens" | "state" | "started_at">[], now: number, reads: "change" | "design" = "change"): Refusal {
  const running = lenses.filter((l) => l.state === "running");
  return {
    rule: "capacity.review_panel",
    reason: `${reads === "design" ? "the design panel is reading the design" : "the review panel is reading the change"} (${lensSummary(lenses)})`,
    facts: [{ name: "panel round", value: round.id, at: round.created_at }, ...running.map((l) => ({ name: `lens ${l.lens}`, value: "running", at: l.started_at ?? now }))],
    unblock: [{ by: "flowryn", action: reads === "design" ? "steers the designer with the merged findings once every lens has ended" : "starts the stage with the merged findings once every lens has ended" }],
  };
}

export function projectLimitRefusal(db: Db, limit: ProjectLimit, now: number): Refusal {
  const holders = projectWorkerHolders(db, limit.project);
  return {
    rule: "capacity.project_full",
    reason: `project ${limit.project} is at its worker limit (${holders.length}/${limit.max})`,
    facts: [{ name: `project ${limit.project} workers`, value: `${holders.length}/${limit.max} held by ${holders.join(", ") || "-"}`, at: now }],
    unblock: [
      { by: "flowryn", action: `grants when one of project ${limit.project}'s workers ends` },
      { by: "captain", action: `raise [projects.${limit.project}] max_workers in config.toml` },
    ],
  };
}

/** A launch whose prep git was cut off at its deadline waits before its retry (src/lifecycle/launch-retry.ts). */
export function launchRetryRefusal(deferrals: GitDeferrals & { last: NonNullable<GitDeferrals["last"]> }, retryAt: number, task: string): Refusal {
  const { step, deadlineMs, at } = deferrals.last;
  return {
    rule: "capacity.launch_retry",
    reason: `its launch's git ${step} did not finish within ${deadlineMs} ms (${deferrals.count} of ${GIT_DEADLINE_RETRIES}); it retries at ${clock(retryAt)}`,
    facts: [
      { name: "git step cut off", value: `git ${step} after ${deadlineMs} ms`, at },
      { name: "deferrals in a row", value: `${deferrals.count} of ${GIT_DEADLINE_RETRIES}`, at },
      { name: "retry at", value: iso(retryAt), at },
    ],
    unblock: [
      { by: "flowryn", action: `launches it again at ${clock(retryAt)}; one more cut-off after ${GIT_DEADLINE_RETRIES} fails the run` },
      { by: "captain", action: `flowryn cancel ${task}` },
    ],
  };
}

/** A worker whose slot was freed while it waited took a turn since (a steer): the grant would stop it mid-turn. */
export function workerTurnRefusal(): Refusal {
  return {
    rule: "capacity.worker_turn",
    reason: "its worker is in a turn, and the start would stop it",
    facts: [],
    unblock: [{ by: "flowryn", action: "starts it once the worker's turn ends" }],
  };
}

export function operationModeRefusal(op: Pick<OperationRow, "id" | "kind" | "mode" | "task_id" | "created_at">, launch: string): Refusal {
  return {
    rule: "capacity.operation_mode",
    reason: `its open ${op.kind} ${op.id} is a ${op.mode ?? "modeless"} launch, not the ${launch} launch the grant would start`,
    facts: [{ name: "operation", value: `${op.id} (${op.kind}, ${op.mode ?? "no mode"})`, at: op.created_at }],
    unblock: [
      { by: "captain", action: `flowryn resume ${op.task_id}` },
      { by: "captain", action: `flowryn cancel ${op.task_id}` },
    ],
  };
}
