import type { NewEvent } from "../db/events.ts";

/**
 * Exit codes from design section 12. Every error code maps to exactly one of
 * them, so scripts and agents can branch on the exit status alone.
 */
export const EXIT = {
  ok: 0,
  failure: 1,
  policy: 2,
  validation: 3,
  notFound: 4,
  unavailable: 69,
  spooled: 75,
  protocol: 76,
  role: 77,
} as const;

export type ExitCode = (typeof EXIT)[keyof typeof EXIT];

/**
 * Stable machine codes. Adding one is fine; renaming one breaks callers. Kept
 * in alphabetical order (a unit test checks), so codes added by parallel PRs
 * land at different lines instead of all at the end of one group.
 */
export const ERROR_CODES = {
  // accounts (docs/notes/2026-10-22-multiple-ai-provider-u9.md): an account outside the project's scope, a signed-out login
  account_scope_mismatch: EXIT.policy,
  account_signed_out: EXIT.unavailable,
  // flowryn home adopt: the old home is live, or its work clashes with this home's or its scope rules
  adopt_refused: EXIT.policy,
  // a merge whose commits or PR body carry an AI co-author line (docs/notes/2026-11-08-never-commit-claude-ks.md)
  ai_attribution: EXIT.policy,
  already_exists: EXIT.validation,
  already_running: EXIT.failure,
  approval_required: EXIT.policy,
  bad_args: EXIT.validation,
  bad_envelope: EXIT.validation,
  bad_token: EXIT.role,
  // a PR that targets another branch than its run's base (docs/notes/2026-10-27-stack-a-plan-4y.md)
  base_mismatch: EXIT.policy,
  binary_broken: EXIT.policy,
  blockers_not_landed: EXIT.policy,
  brief_invalid: EXIT.validation,
  // flowryn export / import (docs/notes/2026-11-28-flowryn-export-import-by.md): tar failed, or a bundle it did not write
  bundle_failed: EXIT.failure,
  bundle_invalid: EXIT.validation,
  challenge_failed: EXIT.validation,
  checks_pending: EXIT.policy,
  // a verifier's claims file (docs/notes/2026-11-28-phase-adversarial-verifi-7e.md): a missing verdict, bad evidence, bad JSON
  claims_invalid: EXIT.validation,
  cleanup_refused: EXIT.policy,
  config_invalid: EXIT.failure,
  contract_unverified: EXIT.policy,
  daemon_unavailable: EXIT.unavailable,
  // flowryn dismiss on an item whose question is still open: answer or defer it first, or the answer is lost
  decision_open: EXIT.policy,
  delivery_refused: EXIT.policy,
  design_changed: EXIT.policy,
  design_page_invalid: EXIT.validation,
  // notes drafts (docs/notes/2026-10-30-notes-projects-non-8d.md): the delivered file is not the approved one, a bad draft file or page
  draft_changed: EXIT.policy,
  draft_invalid: EXIT.validation,
  draft_page_invalid: EXIT.validation,
  forge_unavailable: EXIT.failure,
  fork_pr: EXIT.policy,
  // a chat-answer grant names another item or choice than the command
  grant_mismatch: EXIT.policy,
  handoff_invalid: EXIT.validation,
  // flowryn drop: the task still blocks others
  has_dependents: EXIT.policy,
  head_mismatch: EXIT.policy,
  head_moved: EXIT.policy,
  head_not_on_remote: EXIT.policy,
  herdr_unavailable: EXIT.failure,
  human_only: EXIT.role,
  // flowryn import: a daemon runs, the target already has state (without --force), or the bundle is from a newer build
  import_refused: EXIT.policy,
  internal: EXIT.failure,
  interrupt_refused: EXIT.policy,
  invalid_project: EXIT.validation,
  invalid_report: EXIT.validation,
  invalid_todo: EXIT.validation,
  // a fix diff loosens a gate (raised budget or timeout, new skip, wider allowlist) without the leader's countersign
  loosened_gate: EXIT.policy,
  // main moved since a direct PR's last green run, and its merge with today's main failed the merge check (merge_verify)
  merge_check_failed: EXIT.policy,
  // main moved since a direct PR's last green run, and no merge check of its merge with today's main passed
  merge_check_required: EXIT.policy,
  merge_in_flight: EXIT.policy,
  merge_refused: EXIT.policy,
  // a project's account scope with none for the harness (docs/notes/2026-10-22-multiple-ai-provider-u9.md)
  no_account: EXIT.validation,
  // heavy work outside a run (a verify) refused: its pool is full or the host check fails
  no_capacity: EXIT.policy,
  no_change: EXIT.policy,
  // `flowryn back` with no away to end and no recent brief to reprint
  not_away: EXIT.validation,
  // a project with no [projects.<id>] verify steps, or flowryn notify test with no [notify] command
  not_configured: EXIT.validation,
  not_fast_forward: EXIT.policy,
  not_found: EXIT.notFound,
  // a leader contract record from a build the daemon does not run
  not_installed_build: EXIT.policy,
  not_landed: EXIT.policy,
  not_leader: EXIT.role,
  not_ready: EXIT.policy,
  not_supervised: EXIT.policy,
  not_supported: EXIT.validation,
  // flowryn notify test: [notify] command exited non-zero or timed out
  notify_failed: EXIT.failure,
  // a delivery or merge whose reads were overtaken by a newer change to the run (docs/notes/2026-10-13-next-steps-md-av.md)
  observation_stale: EXIT.policy,
  // leaving a fan-out stage while its review panel's findings have no answer (docs/notes/2026-11-28-phase-fan-out-p9.md)
  panel_unanswered: EXIT.policy,
  // flowryn drop: a phase of the plan has started
  phase_started: EXIT.policy,
  plist_drift: EXIT.policy,
  pr_closed: EXIT.policy,
  pr_draft: EXIT.policy,
  primary_checkout_tangle: EXIT.policy,
  // flowryn project rm: the project still has live runs, queued tasks, open phases, decisions, batches or watches
  project_busy: EXIT.policy,
  protocol_mismatch: EXIT.protocol,
  qa_page_invalid: EXIT.validation,
  // a review gate whose own questions are still open
  questions_open: EXIT.policy,
  red_checks: EXIT.policy,
  rejected_by_tasks_axi: EXIT.validation,
  reserved_decision: EXIT.policy,
  restart_blocked: EXIT.policy,
  restart_cooldown: EXIT.policy,
  restart_dropped: EXIT.policy,
  restart_in_progress: EXIT.policy,
  // a review reply to a review gate that closed, or whose page's Lavish session ended
  review_closed: EXIT.policy,
  // a review URL that is not lavish's page for the review page (Q3)
  review_invalid: EXIT.validation,
  role_refused: EXIT.role,
  run_not_active: EXIT.validation,
  // a leader reaching another scope's task, or a session whose login is unconfirmed (docs/notes/2026-10-24-leader-scoping-and-vj.md)
  scope_refused: EXIT.role,
  // --sensitive from a leader on a yolo project, whose leader merges its own work: only you mark a task sensitive there
  sensitive_refused: EXIT.role,
  spec_invalid: EXIT.validation,
  // a stacked run's merge while the task beneath it has not landed (docs/notes/2026-10-27-stack-a-plan-4y.md)
  stack_not_landed: EXIT.policy,
  stage_waiting: EXIT.policy,
  // the leader holds the task: an automatic gate pass, or a plan phase it blocks (docs/notes/2026-11-28-a-leader-can-nu.md)
  task_held: EXIT.policy,
  // flowryn drop: the task has landed
  task_landed: EXIT.policy,
  // flowryn drop: the task has started
  task_started: EXIT.policy,
  tool_missing: EXIT.failure,
  unknown_verb: EXIT.validation,
  // a verifier changed what it judges: HEAD moved or tracked files changed since its stage started
  verifier_changed_tree: EXIT.policy,
  // a queued verify that never started: its PR closed, its head moved, its project lost its verify steps
  verify_cancelled: EXIT.policy,
  verify_failed: EXIT.policy,
  // a project with verify steps merges only on a passing verify of exactly the head, and none has finished there
  verify_required: EXIT.policy,
  // a weekly verify-skill refresh's branch changes a file outside .claude/skills/verify-*/
  verify_skill_scope: EXIT.policy,
  // a local verify at this head ran under another verify policy than today's (or none recorded)
  verify_stale: EXIT.policy,
  worker_token: EXIT.role,
  // flowryn drop: the task keeps a worktree
  worktree_kept: EXIT.policy,
  wrong_stage: EXIT.policy,
} as const satisfies Record<string, ExitCode>;

export type ErrorCode = keyof typeof ERROR_CODES;

export function exitCodeFor(code: string): ExitCode {
  return (ERROR_CODES as Record<string, ExitCode>)[code] ?? EXIT.failure;
}

export interface ErrorBody {
  code: ErrorCode;
  message: string;
  help?: string;
}

/** An expected, user-facing failure. Anything else thrown is reported as `internal`. */
export class FlowrynError extends Error {
  readonly code: ErrorCode;
  readonly help: string | undefined;
  /** An event the gateway appends after the refused apply rolled back, so the refusal itself stays on record. */
  readonly refusalEvent: NewEvent | undefined;

  constructor(code: ErrorCode, message: string, help?: string, refusalEvent?: NewEvent) {
    super(message);
    this.name = "FlowrynError";
    this.code = code;
    this.help = help;
    this.refusalEvent = refusalEvent;
  }

  toBody(): ErrorBody {
    return this.help ? { code: this.code, message: this.message, help: this.help } : { code: this.code, message: this.message };
  }
}

export function toErrorBody(error: unknown): ErrorBody {
  if (error instanceof FlowrynError) return error.toBody();
  const message = error instanceof Error ? error.message : String(error);
  return { code: "internal", message };
}
