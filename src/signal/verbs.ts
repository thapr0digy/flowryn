import type { VerbSpec } from "../api/verbs.ts";
import { lensFor } from "../leader/scope.ts";
import { signalFixesReport, signalKeyReport } from "./watch.ts";

/**
 * The daemon's `flowryn signal` reads (docs/notes/2026-12-29-signal-s-fixable-yy.md). `signal key set`
 * and `signal key clear` run in your own terminal (src/cli/commands/signal.ts), so the key never
 * crosses the socket.
 */

const signalFixesVerb: VerbSpec = {
  name: "signal fixes",
  summary: "Signal's fixable vulnerabilities as Flowryn last read them: the rows, those refused by shape, and the key's state",
  positionals: [],
  flags: {},
  kind: "read",
  roles: ["leader", "reader", "human"],
  // A scoped leader sees only the rows of repositories its scope's projects hold.
  scope: { kind: "list" },
  read(ctx) {
    return { data: signalFixesReport(ctx.db, ctx.config, ctx.now, lensFor(ctx.db, ctx.config, ctx.caller.scope)) };
  },
};

const signalKeyShowVerb: VerbSpec = {
  name: "signal key show",
  summary: "The Signal key's last four letters, when it was set, the days left and whether Signal refused it (your own terminal)",
  positionals: [],
  flags: {},
  kind: "read",
  roles: ["human"],
  read(ctx) {
    return { data: signalKeyReport(ctx.db, ctx.config, ctx.now) };
  },
};

export const SIGNAL_SERVER_VERBS: VerbSpec[] = [signalFixesVerb, signalKeyShowVerb];
