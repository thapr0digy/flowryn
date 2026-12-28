import type { FlowrynConfig } from "../config/config.ts";
import { cleanupConfig } from "../config/delivery.ts";
import { workersConfig } from "../config/workers.ts";
import { tx, type Db } from "../db/db.ts";
import { appendEvent } from "../db/events.ts";
import { machineHelpers, orphanRunIds, reapRun, type ReapedProcess, type ReapResult, type RunReapScope, type SparedProcess } from "../policy/reap.ts";
import { PROC_ARGS_SUPPORTED, readProcArgs } from "../runtime/proc-env.ts";
import { aliveOrUnknown, psRunner, readProcessTable, type PsRunner } from "../runtime/proc.ts";
import { defaultTmpRoot, runTmpDir } from "./run-tmp.ts";
import { getRun, TASK_ENDED, type RunRow } from "./runs.ts";

/**
 * Stop what a worker's stage left running (docs/notes/2026-12-21-a-process-a-jk.md).
 * After a `stage.done`, `stage.delivered`, `run.cancelled` or `run.failed` event commits, the run's marked
 * processes are reaped (src/policy/reap.ts, `reapRun`), sparing its live
 * harness and everything under it, and anything started since the stage
 * ended: a live run is never reaped mid-stage. Each reap that found anything
 * appends `run.reaped`; one that could not look appends `run.reap_failed`.
 *
 * A sweep, at most once per `SWEEP_EVERY_MS`, catches what those missed (a run that ended while the daemon was
 * down, a skipped cleanup): a detached process carrying the marker of a run that has ended is reaped as that
 * run's (`detachedOnly`), recorded at `run_end`.
 */

export const REAPED_KIND = "run.reaped";
export const REAP_FAILED_KIND = "run.reap_failed";
/** How often the sweep for ended runs' detached leftovers runs; the first is at the first kick. */
export const SWEEP_EVERY_MS = 600_000;

/** Each list in the record holds at most this many entries; `more` counts the rest. */
const RECORD_CAP = 50;

function capped<T>(items: T[]): { items: T[]; more: number } {
  return { items: items.slice(0, RECORD_CAP), more: Math.max(0, items.length - RECORD_CAP) };
}

export interface ReapedPayload {
  at: "stage_end" | "run_end" | "cleanup";
  stage: string | null;
  processes: ReapedProcess[];
  processes_more: number;
  signal: ReapResult["signal"];
  survivors: number[];
  spared: SparedProcess[];
  spared_more: number;
}

/** Whether a reap found anything worth a record: a process signalled, or one left. */
export function reapFound(result: ReapResult): boolean {
  return result.processes.length > 0 || (!result.ok && result.reason === "survivors");
}

export function reapedPayload(at: ReapedPayload["at"], stage: string | null, result: ReapResult): ReapedPayload {
  const processes = capped(result.processes);
  const spared = capped(result.spared);
  return { at, stage, processes: processes.items, processes_more: processes.more, signal: result.signal, survivors: result.ok ? [] : (result.survivors ?? []).slice(0, RECORD_CAP), spared: spared.items, spared_more: spared.more };
}

/** Append the reap's record. Call inside a transaction (the cleanup's own, or one of its own at a stage's end). */
export function appendReaped(db: Db, run: { id: string; task_id: string }, at: ReapedPayload["at"], stage: string | null, result: ReapResult, now: number): void {
  appendEvent(db, { source: "daemon", kind: REAPED_KIND, runId: run.id, taskId: run.task_id, payload: reapedPayload(at, stage, result), ts: now });
}

/** One line for `flowryn show`: "stopped 15 (yes x15); 0 left; spared 1 (lavish_axi)". */
export function reapedLine(payload: ReapedPayload): string {
  const names = new Map<string, number>();
  for (const p of payload.processes) names.set(p.command, (names.get(p.command) ?? 0) + 1);
  const stopped = payload.processes.length + payload.processes_more;
  const list = [...names].map(([name, n]) => (n > 1 ? `${name} x${n}` : name)).join(", ");
  const where = reapWhere(payload.at, payload.stage);
  const spared = payload.spared.length + payload.spared_more;
  const sparedWhy = [...new Set(payload.spared.map((s) => s.why))].join(", ");
  return `${where}: stopped ${stopped}${list ? ` (${list})` : ""}; ${payload.survivors.length} left${spared > 0 ? `; spared ${spared} (${sparedWhy})` : ""}`;
}

/** Where a reap happened, for `flowryn show`: "at cleanup", "end of run", "end of stage build". */
export function reapWhere(at: ReapedPayload["at"], stage: string | null): string {
  if (at === "cleanup") return "at cleanup";
  if (at === "run_end") return "end of run";
  return `end of stage ${stage ?? "?"}`;
}

/** The run's own folders: its worktree and its temp directory (src/lifecycle/run-tmp.ts). */
export function runHomes(config: FlowrynConfig | null, run: { id: string; worktree_path: string }): string[] {
  return [run.worktree_path, runTmpDir(config ? workersConfig(config).tmp_root : defaultTmpRoot(), run.id)];
}

export interface StageReaperDeps {
  db: Db;
  config(): FlowrynConfig;
  lsof(): string | null;
  ps?: PsRunner;
  kill?: (pid: number, signal: NodeJS.Signals) => void;
  now(): number;
  log(line: string): void;
  /** Stand-ins for tests (RunReapScope); the real process table, kernel readers and helper roots by default. */
  scope?: Pick<RunReapScope, "table" | "procArgs" | "cwd" | "terminal" | "helpers">;
}

interface StageEnd {
  seq: number;
  ts: number;
  kind: string;
  run_id: string;
  payload: string;
}

/** Events after which the run's leftovers are reaped: a stage's end, and the run's end by cancel or failure. */
const RUN_END_KINDS = ["run.cancelled", "run.failed"];

/**
 * Follows the event log for stage ends and run ends, from the highest seq at
 * its start (one missed while the daemon was down is caught by the next one, or
 * the cleanup). `kick` after each committed mutation and on each steady pass;
 * reaps run one at a time, in event order, never blocking the caller.
 */
export class StageReaper {
  private cursor: number;
  private running: Promise<void> | null = null;
  private again = false;
  private failing = false;
  private lastSweep: number | null = null;

  constructor(private readonly deps: StageReaperDeps) {
    this.cursor = (deps.db.query("SELECT COALESCE(MAX(seq), 0) AS seq FROM events").get() as { seq: number }).seq;
  }

  kick(): void {
    if (this.running) {
      this.again = true;
      return;
    }
    this.running = this.drain().finally(() => {
      this.running = null;
    });
  }

  /** Resolves once every stage end recorded so far has been reaped (tests, shutdown). */
  async settled(): Promise<void> {
    while (this.running) await this.running;
  }

  private async drain(): Promise<void> {
    do {
      this.again = false;
      try {
        for (const end of this.pending()) {
          await this.reap(end);
          this.cursor = end.seq;
        }
        this.failing = false;
        if (this.lastSweep === null || this.deps.now() - this.lastSweep >= SWEEP_EVERY_MS) await this.sweep();
      } catch (error) {
        // The cursor stays before the failed stage end: the next kick tries it again.
        if (!this.failing) this.deps.log(`reap: a stage-end reap failed: ${(error as Error).message}`);
        this.failing = true;
        return;
      }
    } while (this.again);
  }

  private pending(): StageEnd[] {
    return this.deps.db.query("SELECT seq, ts, kind, run_id, payload FROM events WHERE seq > ?1 AND kind IN ('stage.done', 'stage.delivered', 'run.cancelled', 'run.failed') AND run_id IS NOT NULL ORDER BY seq").all(this.cursor) as StageEnd[];
  }

  private async reap(end: StageEnd): Promise<void> {
    const { db } = this.deps;
    const run = getRun(db, end.run_id);
    if (!run) return;
    const at: ReapedPayload["at"] = RUN_END_KINDS.includes(end.kind) ? "run_end" : "stage_end";
    const stage = at === "run_end" ? run.stage : ((JSON.parse(end.payload) as { stage?: string }).stage ?? null);
    const ps = this.deps.ps ?? psRunner;
    let harnessPid: number | null = null;
    if (run.proc_pid !== null && run.proc_start !== null) {
      // pid and start time only: the harness may have exec'd since it was recorded.
      const alive = await aliveOrUnknown({ pid: run.proc_pid, start: run.proc_start, exe: run.proc_exe ?? "" }, ps, true);
      if (alive === null) return this.failed(run, at, stage, "ps_unavailable", `cannot verify the harness ${run.proc_pid}`);
      if (alive) harnessPid = run.proc_pid;
    }
    // Once the run's worktree went back to its pool, the next run's work may be in it: only the marker proves then.
    const homes = run.cleanup === "done" ? [] : runHomes(this.deps.config(), run);
    await this.reapRecorded(run, at, stage, { homes, stageEnd: { harnessPid, endedAt: end.ts } });
  }

  /**
   * The sweep: every detached process carrying the marker of a run that has ended (landed, cleaned, failed,
   * cancelled) is reaped as that run's. Marker proof only (no folders: the worktree may be the next run's), and
   * only detached trees, so a landed run's live harness is never touched. A table that cannot be read signals
   * nothing; the next sweep tries again.
   */
  private async sweep(): Promise<void> {
    this.lastSweep = this.deps.now();
    const procArgs = this.deps.scope?.procArgs ?? (PROC_ARGS_SUPPORTED ? readProcArgs : null);
    if (!procArgs) return;
    let ids: string[];
    try {
      ids = orphanRunIds(await (this.deps.scope?.table ?? (() => readProcessTable()))(), procArgs);
    } catch (error) {
      this.deps.log(`reap sweep: cannot read the process table: ${(error as Error).message}`);
      return;
    }
    for (const id of ids) {
      const run = getRun(this.deps.db, id);
      if (run && TASK_ENDED.includes(run.state)) await this.reapRecorded(run, "run_end", run.stage, { homes: [], detachedOnly: true });
    }
  }

  /** Reap one run with the scope given and record what it found, or why it could not look. */
  private async reapRecorded(run: RunRow, at: ReapedPayload["at"], stage: string | null, scope: Pick<RunReapScope, "homes" | "stageEnd" | "detachedOnly">): Promise<void> {
    const config = this.deps.config();
    const cleanup = cleanupConfig(config);
    const result = await reapRun(
      { runId: run.id, helpers: machineHelpers(config), ...scope, ...this.deps.scope },
      { lsof: this.deps.lsof(), ps: this.deps.ps ?? psRunner, graceMs: cleanup.reap_grace_ms, passes: cleanup.reap_passes, kill: this.deps.kill, log: (line) => this.deps.log(`reap ${run.task_id}: ${line}`) },
    );
    if (result.ok && result.skipped === "unsupported") return this.failed(run, at, stage, "unsupported", `no kernel environment reader on ${process.platform}`);
    if (!result.ok && result.reason !== "survivors") return this.failed(run, at, stage, "ps_unavailable", result.detail);
    if (!reapFound(result)) return;
    tx(this.deps.db, () => appendReaped(this.deps.db, run, at, stage, result, this.deps.now()));
  }

  private failed(run: RunRow, at: ReapedPayload["at"], stage: string | null, reason: "ps_unavailable" | "unsupported", detail: string): void {
    const { db } = this.deps;
    if (reason === "unsupported" && db.query("SELECT 1 FROM events WHERE run_id = ?1 AND kind = ?2").get(run.id, REAP_FAILED_KIND)) return;
    this.deps.log(`reap ${run.task_id}: could not look for processes left at the ${reapWhere(at, stage)}: ${detail}`);
    tx(db, () => appendEvent(db, { source: "daemon", kind: REAP_FAILED_KIND, runId: run.id, taskId: run.task_id, payload: { at, stage, reason, detail }, ts: this.deps.now() }));
  }
}
