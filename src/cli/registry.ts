import { SERVER_VERBS } from "../api/registry.ts";
import type { VerbSpec } from "../api/verbs.ts";
import { DAEMON_VERBS } from "./commands/daemon.ts";
import { SETUP_VERBS } from "./commands/setup.ts";
import { HOOK_CLI_VERBS } from "./commands/hook.ts";
import { LEAD_VERBS } from "./commands/lead.ts";
import { BOARD_VERBS } from "./commands/board.ts";
import { DASHBOARD_VERBS } from "../dashboard/verbs.ts";
import { APPROVE_VERBS } from "./commands/approve.ts";
import { AWAY_CLI_VERBS } from "./commands/away.ts";
import { LEADER_REPIN_VERBS } from "./commands/leader-repin.ts";
import { VERIFY_CLI_VERBS } from "./commands/verify.ts";
import { DIAG_CLI_VERBS } from "./commands/diag.ts";
import { COMPLETION_VERBS } from "./commands/completion.ts";
import { BUNDLE_VERBS } from "./commands/bundle.ts";
import { COST_CLI_VERBS } from "./commands/cost.ts";
import { SIGNAL_CLI_VERBS } from "./commands/signal.ts";

/**
 * The one command registry (design section 12): every verb the CLI accepts,
 * whether the daemon serves it or it runs locally. Socket verbs whose names
 * contain a dot are internal (the handshake, stop) and never parsed from argv.
 */
export const CLI_VERBS: readonly VerbSpec[] = [
  // away and unattended on run locally first: in your terminal they ask for your /dev/tty code (src/cli/commands/away.ts).
  ...SERVER_VERBS.filter((v) => !v.name.includes(".") && !AWAY_CLI_VERBS.some((l) => l.name === v.name)),
  ...AWAY_CLI_VERBS,
  ...DAEMON_VERBS,
  ...SETUP_VERBS,
  ...HOOK_CLI_VERBS,
  ...LEAD_VERBS,
  ...BOARD_VERBS,
  ...DASHBOARD_VERBS,
  ...APPROVE_VERBS,
  ...LEADER_REPIN_VERBS,
  ...VERIFY_CLI_VERBS,
  ...DIAG_CLI_VERBS,
  ...COMPLETION_VERBS,
  ...BUNDLE_VERBS,
  ...COST_CLI_VERBS,
  ...SIGNAL_CLI_VERBS,
];
