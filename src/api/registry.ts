import { PROJECT_VERBS } from "../lifecycle/projects.ts";
import { PROJECT_RM_VERBS } from "../lifecycle/project-rm.ts";
import { TODO_VERBS } from "../lifecycle/todos.ts";
import { WORKER_VERBS } from "../lifecycle/worker.ts";
import { HOOK_VERBS } from "../lifecycle/hooks.ts";
import { dispatchVerb, planVerb } from "../lifecycle/dispatch.ts";
import { STAGE_VERBS } from "../lifecycle/stages.ts";
import { DRAFT_VERBS } from "../lifecycle/draft.ts";
import { REVIEW_VERBS } from "../lifecycle/review-verbs.ts";
import { LAVISH_VERBS } from "../lavish/verbs.ts";
import { BRIEF_VERBS } from "../lifecycle/brief-verbs.ts";
import { GATE_VERBS } from "../policy/gates.ts";
import { SCHED_VERBS } from "../sched/verbs.ts";
import { LEADER_RUN_VERBS } from "../lifecycle/leader-verbs.ts";
import { HOLD_VERBS } from "../lifecycle/hold.ts";
import { SHARED_FAILURE_VERBS } from "../reconcile/shared-failures.ts";
import { DECISION_VERBS } from "../lifecycle/decision-verbs.ts";
import { DIVERGENCE_VERBS } from "../lifecycle/divergences.ts";
import { DROP_VERBS } from "../lifecycle/drop.ts";
import { PROMOTE_VERBS } from "../lifecycle/promote.ts";
import { CONTRACT_VERBS } from "../contracts/verbs.ts";
import { systemVerbs } from "../daemon/system-verbs.ts";
import { LEASE_VERBS } from "../lease/verbs.ts";
import { ATTENTION_VERBS } from "../attention/verbs.ts";
import { POLICY_VERBS } from "../policy/verbs.ts";
import { VERIFY_VERBS } from "../verify/verbs.ts";
import { GRANT_VERBS } from "../policy/grant-verbs.ts";
import { DIAG_VERBS } from "../lifecycle/diag.ts";
import { STATS_VERBS } from "../attention/stats.ts";
import { TIMINGS_VERBS } from "../attention/timings.ts";
import { COST_SERVER_VERBS } from "../cost/verbs.ts";
import { ACCOUNT_VERBS } from "../lifecycle/account-verbs.ts";
import { HOME_VERBS } from "../lifecycle/home-adopt.ts";
import { LEARNING_VERBS } from "../leader/learning-verbs.ts";
import { SIGNAL_SERVER_VERBS } from "../signal/verbs.ts";
import type { VerbSpec } from "./verbs.ts";

/** Every verb the daemon serves over the socket. The CLI adds its local verbs on top. */
export const SERVER_VERBS: readonly VerbSpec[] = [
  dispatchVerb,
  planVerb,
  ...STAGE_VERBS,
  ...DRAFT_VERBS,
  ...REVIEW_VERBS,
  ...LAVISH_VERBS,
  ...BRIEF_VERBS,
  ...GATE_VERBS,
  ...SCHED_VERBS,
  ...LEADER_RUN_VERBS,
  ...HOLD_VERBS,
  ...SHARED_FAILURE_VERBS,
  ...DECISION_VERBS,
  ...DIVERGENCE_VERBS,
  ...DROP_VERBS,
  ...PROMOTE_VERBS,
  ...WORKER_VERBS,
  ...TODO_VERBS,
  ...PROJECT_VERBS,
  ...PROJECT_RM_VERBS,
  ...HOOK_VERBS,
  ...CONTRACT_VERBS,
  ...LEASE_VERBS,
  ...ATTENTION_VERBS,
  ...POLICY_VERBS,
  ...VERIFY_VERBS,
  ...GRANT_VERBS,
  ...DIAG_VERBS,
  ...STATS_VERBS,
  ...TIMINGS_VERBS,
  ...COST_SERVER_VERBS,
  ...ACCOUNT_VERBS,
  ...HOME_VERBS,
  ...LEARNING_VERBS,
  ...SIGNAL_SERVER_VERBS,
  ...systemVerbs(),
];

const byName = new Map(SERVER_VERBS.map((v) => [v.name, v]));

export function serverVerb(name: string): VerbSpec | undefined {
  return byName.get(name);
}
