import { errorReply, okReply, type Reply } from "../../api/envelope.ts";
import { intArg, stringArg, type Args, type CliIo, type VerbSpec } from "../../api/verbs.ts";
import { buildReport, readSessions } from "../../cost/report.ts";
import type { CostSources } from "../../cost/sources.ts";
import { TranscriptReader } from "../../cost/transcript.ts";
import { costSourcesVerb, DEFAULT_SINCE } from "../../cost/verbs.ts";
import { callServerVerb } from "../client.ts";
import { exitCodeOf, renderReply } from "../render.ts";

/**
 * `flowryn cost [--since] [--project] [--top]` (docs/notes/2026-12-02-flowryn-cost-53.md):
 * asks the daemon what to read (`cost.sources`, under the caller's scope), then
 * reads and prices the transcripts here, in the caller's own process.
 */

const DEFAULT_TOP = 20;
const MAX_TOP = 500;

async function costReply(args: Args, io: CliIo): Promise<Reply> {
  const top = intArg(args, "top") ?? DEFAULT_TOP;
  if (top < 1 || top > MAX_TOP) return errorReply({ code: "bad_args", message: `--top must be 1 to ${MAX_TOP}` });
  const asked = await callServerVerb(costSourcesVerb, { since: stringArg(args, "since"), project: stringArg(args, "project") }, io);
  if (!asked.ok) return errorReply(asked.error ?? { code: "internal", message: "the daemon sent no cost sources" });
  const sources = asked.data.sources as CostSources;
  const report = buildReport(sources, await readSessions(sources, new TranscriptReader()), top);
  const window = { since: stringArg(args, "since") ?? DEFAULT_SINCE, project: sources.project ?? "all" };
  return okReply({ window, ...report }, ["prices: API list prices (src/cost/prices.ts)", "flowryn timings <project>: how long the same work took"]);
}

const costVerb: VerbSpec = {
  name: "cost",
  summary: "What the work cost at API list prices, from the session transcripts: per task (with its main driver), stage, model and leader wake",
  positionals: [],
  flags: {
    since: { type: "string", help: `the window: 7d, 24h, 90m or YYYY-MM-DD (default ${DEFAULT_SINCE})`, placeholder: "window" },
    project: { type: "string", help: "only this project's tasks (leaves the leader out)", placeholder: "id", complete: "project" },
    top: { type: "int", help: `tasks listed, costliest first (default ${DEFAULT_TOP})`, placeholder: "n" },
  },
  kind: "local",
  roles: ["leader", "reader", "human", "worker"],
  scope: { kind: "project", arg: "project", optional: true },
  async local(args, io) {
    const reply = await costReply(args, io);
    io.stdout(renderReply(reply, { json: io.json }));
    return exitCodeOf(reply);
  },
};

export const COST_CLI_VERBS: VerbSpec[] = [costVerb];
