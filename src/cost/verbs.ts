import { FlowrynError } from "../api/errors.ts";
import { stringArg, type ReadCtx, type VerbSpec } from "../api/verbs.ts";
import { parseSince } from "../attention/stats.ts";
import { lensFor } from "../leader/scope.ts";
import { getProject } from "../lifecycle/projects.ts";
import { costSources } from "./sources.ts";

/**
 * The daemon's half of `flowryn cost` (docs/notes/2026-12-02-flowryn-cost-53.md;
 * the CLI's half is src/cli/commands/cost.ts). The daemon never parses
 * transcripts on a caller's behalf: this read names the sessions, stages and
 * reported costs the caller may see (its scope lens applies here), and the CLI
 * reads the transcripts and prices them in its own process.
 */

export const DEFAULT_SINCE = "7d";

/** A worker may read cost only for its own run's project: the maintainability scout's measure. */
function workerProject(ctx: ReadCtx, project: string | undefined): void {
  if (ctx.caller.role !== "worker") return;
  const own = ctx.db.query("SELECT tp.project_id AS project FROM runs r JOIN task_policy tp ON tp.task_id = r.task_id WHERE r.id = ?1").get(ctx.caller.runId ?? "") as { project: string } | null;
  if (!own || project !== own.project) throw new FlowrynError("worker_token", "a worker reads cost only for its own project", `$FLOWRYN_BIN cost --project ${own?.project ?? "<your project>"}`);
}

export const costSourcesVerb: VerbSpec = {
  name: "cost.sources",
  summary: "What `flowryn cost` reads: each run's Claude sessions and stage starts, the leader's sessions, and reported call costs",
  positionals: [],
  flags: {
    since: { type: "string", help: "the window: 7d, 24h, 90m or YYYY-MM-DD", placeholder: "window" },
    project: { type: "string", help: "only this project's tasks", placeholder: "id" },
  },
  kind: "read",
  roles: ["leader", "reader", "human", "worker"],
  scope: { kind: "project", arg: "project", optional: true },
  read(ctx, args) {
    const project = stringArg(args, "project");
    workerProject(ctx, project);
    if (project !== undefined && !getProject(ctx.db, project)) throw new FlowrynError("not_found", `no project ${project}`, "flowryn project list");
    const since = parseSince(stringArg(args, "since") ?? DEFAULT_SINCE, ctx.now);
    const sources = costSources(ctx.db, ctx.config, { since, until: ctx.now, project: project ?? null, lens: lensFor(ctx.db, ctx.config, ctx.caller.scope) });
    return { data: { sources } };
  },
};

export const COST_SERVER_VERBS: VerbSpec[] = [costSourcesVerb];
