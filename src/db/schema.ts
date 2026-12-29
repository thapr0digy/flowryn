/**
 * Numbered, forward-only migrations. Each one runs in its own transaction
 * together with the meta.schema_version bump and, from migration 31, its row
 * in schema_migrations. Never edit a released migration; add the next number
 * instead. Two branches that both add the same number collide: migrate()
 * refuses a database whose recorded name for a number differs from this
 * binary's, and a unit test requires the numbers to run 1..N with unique names.
 */
export interface Migration {
  version: number;
  name: string;
  sql: string;
  /**
   * The migration rebuilds a table other tables reference (SQLite cannot alter a CHECK): it runs
   * with foreign keys off, SQLite's documented table-rebuild procedure, and must leave
   * `PRAGMA foreign_key_check` clean before it commits.
   */
  rebuildsReferencedTable?: boolean;
}

/** Design section 13, verbatim apart from the append-only triggers on events. */
const INIT_SQL = /* sql */ `
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);

CREATE TABLE events (
  seq INTEGER PRIMARY KEY, ulid TEXT UNIQUE NOT NULL, ts INTEGER NOT NULL,
  source TEXT NOT NULL,
  run_id TEXT, task_id TEXT, kind TEXT NOT NULL, payload TEXT NOT NULL);
CREATE INDEX events_run ON events(run_id, seq);
CREATE TRIGGER events_append_only_update BEFORE UPDATE ON events
  BEGIN SELECT RAISE(ABORT, 'events is append-only'); END;
CREATE TRIGGER events_append_only_delete BEFORE DELETE ON events
  BEGIN SELECT RAISE(ABORT, 'events is append-only'); END;

CREATE TABLE projects (
  id TEXT PRIMARY KEY, repo_url TEXT NOT NULL, path TEXT NOT NULL, default_branch TEXT NOT NULL,
  delivery_mode TEXT NOT NULL CHECK (delivery_mode IN ('no-mistakes','direct-PR','local-only')),
  yolo INTEGER NOT NULL DEFAULT 0, priority INTEGER NOT NULL DEFAULT 2,
  harness TEXT NOT NULL DEFAULT 'claude' CHECK (harness IN ('claude','pi')),
  workflow TEXT NOT NULL DEFAULT 'fix', autonomy TEXT NOT NULL DEFAULT 'plan');

CREATE TABLE task_policy (
  task_id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id),
  kind TEXT NOT NULL CHECK (kind IN ('ship','scout')),
  delivery_mode TEXT NOT NULL, yolo INTEGER NOT NULL, sensitive INTEGER NOT NULL DEFAULT 0,
  workflow TEXT NOT NULL, auto INTEGER NOT NULL DEFAULT 0,
  reason TEXT, created_at INTEGER NOT NULL);

CREATE TABLE runs (
  id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES task_policy(task_id),
  harness TEXT NOT NULL, harness_version TEXT NOT NULL, model TEXT, effort TEXT,
  state TEXT NOT NULL,
  liveness TEXT NOT NULL,
  workflow TEXT NOT NULL, stage TEXT NOT NULL,
  herdr_session TEXT, pane_id TEXT, agent_session TEXT,
  worktree_path TEXT NOT NULL, branch TEXT NOT NULL, base_sha TEXT NOT NULL,
  proc_pid INTEGER, proc_start INTEGER, proc_exe TEXT,
  token_hash TEXT NOT NULL, resume_count INTEGER NOT NULL DEFAULT 0,
  started_at INTEGER NOT NULL, ended_at INTEGER, updated_at INTEGER NOT NULL);
CREATE UNIQUE INDEX one_open_run_per_task ON runs(task_id)
  WHERE state NOT IN ('cleaned','failed','cancelled');

CREATE TABLE run_evidence (
  run_id TEXT NOT NULL REFERENCES runs(id), source TEXT NOT NULL, rank INTEGER NOT NULL,
  value TEXT NOT NULL, observed_at INTEGER NOT NULL, PRIMARY KEY (run_id, source));

CREATE TABLE divergences (
  id TEXT PRIMARY KEY, run_id TEXT, task_id TEXT, higher TEXT NOT NULL, lower TEXT NOT NULL,
  summary TEXT NOT NULL, opened_at INTEGER NOT NULL, resolved_at INTEGER, resolution TEXT);

CREATE TABLE decisions (
  id TEXT PRIMARY KEY, task_id TEXT NOT NULL, run_id TEXT, question TEXT NOT NULL,
  options TEXT NOT NULL, blocking INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('open','answered','dismissed')),
  answer TEXT, answered_via TEXT, answered_at INTEGER);

CREATE TABLE items (
  id TEXT PRIMARY KEY,
  event_seq INTEGER NOT NULL REFERENCES events(seq),
  class TEXT NOT NULL CHECK (class IN ('actionable','info')),
  lane TEXT NOT NULL CHECK (lane IN ('P0','P1','P2')),
  kind TEXT NOT NULL, task_id TEXT, run_id TEXT, decision_id TEXT,
  line TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'open',
  resolved_by TEXT, opened_at INTEGER NOT NULL, resolved_at INTEGER,
  attempts INTEGER NOT NULL DEFAULT 0, last_notified_at INTEGER);
CREATE INDEX items_open ON items(lane, state) WHERE state IN ('open','presented');

CREATE TABLE presentations (
  item_id TEXT NOT NULL REFERENCES items(id), session_id TEXT NOT NULL, turn_no INTEGER NOT NULL,
  path TEXT NOT NULL,
  state TEXT NOT NULL,
  carried_at INTEGER NOT NULL, confirmed_at INTEGER,
  PRIMARY KEY (item_id, session_id, turn_no));
CREATE UNIQUE INDEX one_p0_path ON presentations(item_id)
  WHERE state = 'carried' AND path IN ('continuation','waiter','trigger');

CREATE TABLE leader_sessions (
  session_id TEXT PRIMARY KEY, harness TEXT NOT NULL, pane_id TEXT, turn_no INTEGER NOT NULL DEFAULT 0,
  busy INTEGER NOT NULL DEFAULT 0, busy_until INTEGER, user_inactive_since INTEGER,
  waiter_id TEXT, triggered_turns_hour INTEGER NOT NULL DEFAULT 0, last_event_at INTEGER);

CREATE TABLE leader_lease (
  id INTEGER PRIMARY KEY CHECK (id = 1), session_id TEXT, harness TEXT, pane_id TEXT,
  epoch INTEGER NOT NULL, token_hash TEXT, approval_key_hash TEXT,
  claimed_at INTEGER, heartbeat_at INTEGER);

CREATE TABLE messages (
  id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id), body TEXT NOT NULL,
  created_at INTEGER NOT NULL, rings INTEGER NOT NULL DEFAULT 0, last_rung_at INTEGER,
  carried_at INTEGER, acked_at INTEGER);

CREATE TABLE approval_attempts (
  id TEXT PRIMARY KEY, session_id TEXT NOT NULL, tool_use_id TEXT NOT NULL,
  args_hash TEXT NOT NULL, permission_mode TEXT NOT NULL,
  created_at INTEGER NOT NULL, matched_at INTEGER);

CREATE TABLE approvals (
  id TEXT PRIMARY KEY, task_id TEXT NOT NULL, pr_url TEXT NOT NULL, head_sha TEXT NOT NULL,
  channel TEXT NOT NULL CHECK (channel IN ('claude-ask','pi-confirm','cli-tty','board','yolo')),
  actor TEXT NOT NULL, action TEXT NOT NULL DEFAULT 'merge',
  allow_red_check TEXT, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
  consumed_at INTEGER);

CREATE TABLE merges (
  id TEXT PRIMARY KEY, task_id TEXT NOT NULL, pr_url TEXT NOT NULL, head_sha TEXT NOT NULL,
  approval_id TEXT NOT NULL REFERENCES approvals(id), requested_at INTEGER NOT NULL,
  state TEXT NOT NULL,
  merge_sha TEXT, proven_at INTEGER);

CREATE TABLE gates (
  id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id), stage TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('review','merge')), review_url TEXT,
  state TEXT NOT NULL CHECK (state IN ('open','passed','changes')),
  approval_id TEXT REFERENCES approvals(id), feedback TEXT,
  opened_at INTEGER NOT NULL, closed_at INTEGER);

CREATE TABLE pool_leases (
  pool TEXT NOT NULL, run_id TEXT NOT NULL REFERENCES runs(id), stage TEXT NOT NULL,
  granted_at INTEGER NOT NULL, released_at INTEGER,
  PRIMARY KEY (pool, run_id, stage));
CREATE INDEX pool_live ON pool_leases(pool) WHERE released_at IS NULL;

CREATE TABLE intents (
  id TEXT PRIMARY KEY, seq INTEGER UNIQUE NOT NULL, file TEXT NOT NULL,
  verb TEXT NOT NULL, args TEXT NOT NULL, task_id TEXT,
  state TEXT NOT NULL CHECK (state IN ('pending','applied','failed')),
  attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT,
  created_at INTEGER NOT NULL, applied_at INTEGER);

CREATE TABLE backlog_snapshot (file TEXT PRIMARY KEY, content_hash TEXT NOT NULL,
  parsed TEXT NOT NULL, read_at INTEGER NOT NULL);
CREATE TABLE artifacts (id TEXT PRIMARY KEY, task_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('pr','report','file')), ref TEXT NOT NULL,
  head_sha TEXT, created_at INTEGER NOT NULL);
CREATE TABLE idempotency (ulid TEXT PRIMARY KEY, verb TEXT NOT NULL,
  reply TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE spool_ingested (ulid TEXT PRIMARY KEY, run_id TEXT, ingested_at INTEGER NOT NULL);
CREATE TABLE notifications (id TEXT PRIMARY KEY, item_ids TEXT NOT NULL,
  channel TEXT NOT NULL, sent_at INTEGER NOT NULL);
CREATE TABLE harness_contracts (harness TEXT NOT NULL, version TEXT NOT NULL,
  passed_at INTEGER NOT NULL, report_path TEXT, PRIMARY KEY (harness, version));
`;

/**
 * M2: what the runtime and the reconciler need on a run beyond section 13.
 * workspace_id is the Herdr workspace holding the run's pane; busy_until is
 * the busy lease hooks refresh (an interrupt fires no hook, so busy expires);
 * launched_at is the latest launch or resume, and worker_started_at the
 * worker-start report (none within 30 s of a launch is the trust wedge); transcript_path lets an interrupt be verified from
 * Claude's own transcript. messages gains the decision an answer steer closes.
 */
const RUNTIME_SQL = /* sql */ `
ALTER TABLE runs ADD COLUMN workspace_id TEXT;
ALTER TABLE runs ADD COLUMN busy_until INTEGER;
ALTER TABLE runs ADD COLUMN last_hook_at INTEGER;
ALTER TABLE runs ADD COLUMN idle_since INTEGER;
ALTER TABLE runs ADD COLUMN worker_started_at INTEGER;
ALTER TABLE runs ADD COLUMN launched_at INTEGER;
ALTER TABLE runs ADD COLUMN transcript_path TEXT;
ALTER TABLE messages ADD COLUMN decision_id TEXT;
CREATE INDEX runs_open ON runs(state) WHERE state NOT IN ('cleaned','failed','cancelled');
CREATE INDEX messages_open ON messages(run_id) WHERE acked_at IS NULL;
`;

/**
 * M3: leaders and attention. A leader session is one `flowryn lead` launch,
 * named by Flowryn (`L<n>`), so a Claude /clear or a Pi session switch inside
 * the same process stays the same leader. token_hash is the session's CLI and
 * hook credential; it carries the leader role only while the lease names this
 * session. harness_session is the harness's own session id, proc_* the
 * harness process (a holder is stale only once its process is gone),
 * continuations the Stop continuations since the last prompt, banner a
 * one-line notice for the next hook (leadership moved), has_ui whether a Pi
 * leader has its TUI (without one a P0 never starts a turn), brief_pending that
 * a session took the lease mid-conversation and gets the full briefing with its
 * next prompt. items.due orders overdue to-dos within their lane. A P0 handed
 * to a Pi extension is `offered` until the extension reports how it delivered
 * it; the per-item lease covers offers as well as carries.
 */
const LEADER_SQL = /* sql */ `
ALTER TABLE leader_sessions ADD COLUMN token_hash TEXT;
ALTER TABLE leader_sessions ADD COLUMN harness_session TEXT;
ALTER TABLE leader_sessions ADD COLUMN transcript_path TEXT;
ALTER TABLE leader_sessions ADD COLUMN cwd TEXT;
ALTER TABLE leader_sessions ADD COLUMN proc_pid INTEGER;
ALTER TABLE leader_sessions ADD COLUMN proc_start INTEGER;
ALTER TABLE leader_sessions ADD COLUMN proc_exe TEXT;
ALTER TABLE leader_sessions ADD COLUMN continuations INTEGER NOT NULL DEFAULT 0;
ALTER TABLE leader_sessions ADD COLUMN banner TEXT;
ALTER TABLE leader_sessions ADD COLUMN has_ui INTEGER NOT NULL DEFAULT 1;
ALTER TABLE leader_sessions ADD COLUMN brief_pending INTEGER NOT NULL DEFAULT 0;
ALTER TABLE leader_sessions ADD COLUMN started_at INTEGER;
ALTER TABLE leader_sessions ADD COLUMN ended_at INTEGER;
CREATE UNIQUE INDEX leader_sessions_token ON leader_sessions(token_hash) WHERE token_hash IS NOT NULL;
ALTER TABLE items ADD COLUMN due TEXT;
CREATE INDEX presentations_session ON presentations(session_id, state);
CREATE UNIQUE INDEX one_p0_offer ON presentations(item_id)
  WHERE state IN ('carried','offered') AND path IN ('continuation','waiter','trigger');
`;

/**
 * M4: delivery and policy. artifacts gains the kind `local`, a local-only
 * ship's delivered branch head (SQLite cannot alter a CHECK, so the table is
 * rebuilt; nothing references it). approval_attempts records what the Claude
 * PreToolUse hook showed you: the task, the action and the PR and head the
 * prompt named, so the merge binds to what you saw. merges keeps the merge
 * method, the forge's answer and when the proof was last checked. runs gains
 * the cleanup outcome after landing (null, refused or done) and why.
 */
const DELIVERY_SQL = /* sql */ `
CREATE TABLE artifacts_m4 (id TEXT PRIMARY KEY, task_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('pr','report','file','local')), ref TEXT NOT NULL,
  head_sha TEXT, created_at INTEGER NOT NULL);
INSERT INTO artifacts_m4 (id, task_id, kind, ref, head_sha, created_at) SELECT id, task_id, kind, ref, head_sha, created_at FROM artifacts;
DROP TABLE artifacts;
ALTER TABLE artifacts_m4 RENAME TO artifacts;
CREATE INDEX artifacts_task ON artifacts(task_id, kind);
ALTER TABLE approval_attempts ADD COLUMN task_id TEXT;
ALTER TABLE approval_attempts ADD COLUMN action TEXT NOT NULL DEFAULT 'merge';
ALTER TABLE approval_attempts ADD COLUMN pr_url TEXT;
ALTER TABLE approval_attempts ADD COLUMN head_sha TEXT;
ALTER TABLE merges ADD COLUMN method TEXT;
ALTER TABLE merges ADD COLUMN detail TEXT;
ALTER TABLE merges ADD COLUMN checked_at INTEGER;
ALTER TABLE runs ADD COLUMN cleanup TEXT;
ALTER TABLE runs ADD COLUMN cleanup_detail TEXT;
CREATE INDEX approvals_open ON approvals(task_id) WHERE consumed_at IS NULL;
CREATE INDEX merges_open ON merges(state) WHERE state IN ('requested','unproven');
`;

/**
 * M5: workflows, capacity and autonomy (design section 11). A run's stage
 * gains its state: waiting (for a capacity grant), active, review (a review
 * gate is open) or done (the last stage delivered); waiting_since orders the
 * queue and times its alert; pending_launch is the launch a grant must start
 * (fresh, resume or a fresh stage worker); stage_note is the steer the stage
 * start carries. pool_leases is rebuilt with its own id, so a stage granted
 * again after a release (changes requested, a declined delivery) gets a new
 * row; one live lease per pool and run. Every open run already has a live
 * worker, so each gets its worker lease. plans and plan_phases hold a phased
 * feature (design section 11): the phases reach the backlog only once the plan
 * is approved. runs.workflow_def freezes the workflow a run already open
 * before M5 finishes under, the contract its worker was given: a ship builds
 * then ships (the ship stage holds a validation slot and ends at the merge
 * gate) and a scout investigates, whatever its workflow id names today. Both
 * are marked legacy_m4: such a ship's slot is granted at delivery time.
 */
/** The workflow migration 5 freezes for a ship already open before M5 (marked legacy_m4). */
export const M4_SHIP_WORKFLOW = JSON.stringify({
  id: "fix",
  stages: [
    { id: "build", skill: null, gate: "none", pools: [], fresh: false },
    { id: "ship", skill: null, gate: "merge", pools: ["validation"], fresh: false },
  ],
  legacy_m4: true,
});

/** The workflow migration 5 freezes for a scout already open before M5. */
const M4_SCOUT_WORKFLOW = JSON.stringify({ id: "scout", stages: [{ id: "investigate", skill: null, gate: "none", pools: [], fresh: false }], legacy_m4: true });

const WORKFLOW_SQL = /* sql */ `
ALTER TABLE runs ADD COLUMN workflow_def TEXT;
UPDATE runs SET workflow_def = CASE
    WHEN (SELECT kind FROM task_policy tp WHERE tp.task_id = runs.task_id) = 'scout'
      THEN '${M4_SCOUT_WORKFLOW}'
    ELSE '${M4_SHIP_WORKFLOW}'
  END
  WHERE state NOT IN ('cleaned','failed','cancelled');
ALTER TABLE runs ADD COLUMN stage_state TEXT NOT NULL DEFAULT 'active';
ALTER TABLE runs ADD COLUMN stage_started_at INTEGER;
ALTER TABLE runs ADD COLUMN waiting_since INTEGER;
ALTER TABLE runs ADD COLUMN pending_launch TEXT;
ALTER TABLE runs ADD COLUMN stage_note TEXT;
CREATE TABLE pool_leases_m5 (
  id INTEGER PRIMARY KEY, pool TEXT NOT NULL, run_id TEXT NOT NULL REFERENCES runs(id), stage TEXT NOT NULL,
  granted_at INTEGER NOT NULL, released_at INTEGER, released_by TEXT);
INSERT INTO pool_leases_m5 (pool, run_id, stage, granted_at, released_at) SELECT pool, run_id, stage, granted_at, released_at FROM pool_leases;
DROP TABLE pool_leases;
ALTER TABLE pool_leases_m5 RENAME TO pool_leases;
CREATE UNIQUE INDEX pool_one_live ON pool_leases(pool, run_id) WHERE released_at IS NULL;
CREATE INDEX pool_live ON pool_leases(pool) WHERE released_at IS NULL;
INSERT INTO pool_leases (pool, run_id, stage, granted_at)
  SELECT 'worker', id, stage, CAST(strftime('%s', 'now') AS INTEGER) * 1000 FROM runs WHERE state NOT IN ('cleaned','failed','cancelled');
CREATE INDEX runs_waiting ON runs(waiting_since) WHERE stage_state = 'waiting' OR pending_launch IS NOT NULL;
CREATE INDEX gates_open ON gates(run_id) WHERE state = 'open';
CREATE TABLE plans (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), title TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending','approved','discarded')),
  source_task TEXT, gate_id TEXT, filed_by TEXT NOT NULL, created_at INTEGER NOT NULL,
  approved_at INTEGER, approved_via TEXT);
CREATE TABLE plan_phases (
  plan_id TEXT NOT NULL REFERENCES plans(id), phase_no INTEGER NOT NULL, task_id TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL, body TEXT NOT NULL, workflow TEXT NOT NULL, harness TEXT, blocked_by TEXT NOT NULL,
  PRIMARY KEY (plan_id, phase_no));
`;

/**
 * Cutover C1: decisions stand on their own (docs/cutover-notes.md). A
 * standalone decision (k<N>) owns a backlog task of kind decision, held for
 * the user; run-scoped questions (q<N>) keep their run. origin and key name
 * where it came from (unique together), context and recommendation what the
 * source said, reserved_reason why only the user may answer (null: the
 * leader may), defer_until a date before which the briefing leaves it out,
 * answered_by who decided (answered_via keeps the channel) and rationale the
 * leader's reason or the user's words verbatim. run_id was already nullable.
 */
const DECISIONS_SQL = /* sql */ `
ALTER TABLE decisions ADD COLUMN origin TEXT;
ALTER TABLE decisions ADD COLUMN key TEXT;
ALTER TABLE decisions ADD COLUMN context TEXT;
ALTER TABLE decisions ADD COLUMN recommendation TEXT;
ALTER TABLE decisions ADD COLUMN reserved_reason TEXT;
ALTER TABLE decisions ADD COLUMN defer_until TEXT;
ALTER TABLE decisions ADD COLUMN answered_by TEXT;
ALTER TABLE decisions ADD COLUMN rationale TEXT;
ALTER TABLE decisions ADD COLUMN created_at INTEGER;
CREATE UNIQUE INDEX decisions_origin_key ON decisions(origin, key) WHERE origin IS NOT NULL AND key IS NOT NULL;
CREATE INDEX decisions_open ON decisions(state) WHERE state = 'open';
`;

/**
 * Cutover C3: what an import created carries its source (<prefix>:<id>), so a
 * second import changes nothing; a dispatch may override its project's
 * delivery mode for one task, with the reason kept beside it.
 */
const IMPORT_SQL = /* sql */ `
ALTER TABLE projects ADD COLUMN import_source TEXT;
ALTER TABLE task_policy ADD COLUMN import_source TEXT;
ALTER TABLE task_policy ADD COLUMN mode_reason TEXT;
ALTER TABLE decisions ADD COLUMN import_source TEXT;
CREATE UNIQUE INDEX projects_import ON projects(import_source) WHERE import_source IS NOT NULL;
CREATE UNIQUE INDEX decisions_import ON decisions(import_source) WHERE import_source IS NOT NULL;
`;

/**
 * Steer latency: when a carried steer was provably in a model request
 * (seen_at, the first time), and the latest ring's state: carried, seen or
 * lost (a known-lost carry rings again at once). ring_idle marks a carry to an
 * idle worker, which must be seen within seconds or it rings again. seen_via
 * names what marked the latest ring seen (a Claude hook, Pi's context event).
 */
const STEER_SEEN_SQL = /* sql */ `
ALTER TABLE messages ADD COLUMN seen_at INTEGER;
ALTER TABLE messages ADD COLUMN ring_state TEXT;
ALTER TABLE messages ADD COLUMN ring_idle INTEGER NOT NULL DEFAULT 0;
ALTER TABLE messages ADD COLUMN seen_via TEXT;
UPDATE messages SET ring_state = 'carried' WHERE rings > 0;
`;

/**
 * The cutover import is retired: every source it recorded, whatever the old
 * orchestrator's prefix, becomes legacy:<id>. Only that import ever wrote the
 * column, so "not yet legacy" is exactly its rows. The swap is one-to-one, so
 * the unique import indexes still hold.
 */
const LEGACY_SOURCE_SQL = /* sql */ `
UPDATE projects SET import_source = 'legacy:' || substr(import_source, instr(import_source, ':') + 1)
  WHERE import_source IS NOT NULL AND import_source NOT LIKE 'legacy:%';
UPDATE task_policy SET import_source = 'legacy:' || substr(import_source, instr(import_source, ':') + 1)
  WHERE import_source IS NOT NULL AND import_source NOT LIKE 'legacy:%';
UPDATE decisions SET import_source = 'legacy:' || substr(import_source, instr(import_source, ':') + 1)
  WHERE import_source IS NOT NULL AND import_source NOT LIKE 'legacy:%';
`;

/**
 * Urgent steers (steer latency Tier 2): an urgent steer blocks the worker's
 * next tool call and cancels a tool that has run past steer_preempt_after_ms;
 * preempted_at is when Flowryn cancelled a tool for it (at most once).
 */
const STEER_URGENT_SQL = /* sql */ `
ALTER TABLE messages ADD COLUMN urgent INTEGER NOT NULL DEFAULT 0;
ALTER TABLE messages ADD COLUMN preempted_at INTEGER;
`;

/**
 * Gate questions: a review gate may carry the worker's questions for the user
 * (`stage done --questions-file`), each a run-scoped decision bound to the
 * gate (gate_id) with its kind (single, multi or text; NULL is a plain
 * single choice), the choice it blocks and the worker's why (note). The gate
 * keeps the page Flowryn writes the question widget beside (page_path), the
 * worker's own decisions (decided, JSON), whether the user ended the Lavish
 * session (lavish_ended) and where the Lavish notes the poll took went
 * (notes_path). A worker's `ask` records what it blocks too.
 */
const GATE_QUESTIONS_SQL = /* sql */ `
ALTER TABLE decisions ADD COLUMN kind TEXT;
ALTER TABLE decisions ADD COLUMN gate_id TEXT;
ALTER TABLE decisions ADD COLUMN note TEXT;
ALTER TABLE decisions ADD COLUMN blocks TEXT;
CREATE INDEX decisions_gate ON decisions(gate_id) WHERE gate_id IS NOT NULL;
ALTER TABLE gates ADD COLUMN page_path TEXT;
ALTER TABLE gates ADD COLUMN decided TEXT;
ALTER TABLE gates ADD COLUMN lavish_ended INTEGER NOT NULL DEFAULT 0;
ALTER TABLE gates ADD COLUMN notes_path TEXT;
`;

/**
 * Gate comment: what the user wrote in the review page's "anything else for
 * the worker" box, verbatim, each Send appended (the verdict steer carries it).
 */
const GATE_COMMENT_SQL = /* sql */ `
ALTER TABLE gates ADD COLUMN comment TEXT;
`;

/**
 * A Claude prompt can carry a red-check waiver: the attempt names the one
 * check the prompt showed, and only a merge naming that same check matches it.
 */
const ATTEMPT_WAIVER_SQL = /* sql */ `
ALTER TABLE approval_attempts ADD COLUMN allow_red_check TEXT;
`;

/**
 * A steer the leader sent with --end-turn tells the worker to end its turn
 * (to wait, or because it only informs): the turn-end guard stands aside for
 * that episode.
 */
const STEER_END_TURN_SQL = /* sql */ `
ALTER TABLE messages ADD COLUMN end_turn INTEGER NOT NULL DEFAULT 0;
`;

/**
 * An item's line is cut to one digest line (200 characters); full_line keeps
 * the whole sanitized line when it was cut, for `flowryn show <item> --full`.
 */
const ITEM_FULL_LINE_SQL = /* sql */ `
ALTER TABLE items ADD COLUMN full_line TEXT;
`;

/**
 * `flowryn verify`: one row per local run of a project's verify steps at a
 * PR head, in a clean worktree. A project with verify steps merges only on a
 * passing one at the merge head (src/policy/merge.ts).
 */
const VERIFICATIONS_SQL = /* sql */ `
CREATE TABLE verifications (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL, pr_url TEXT NOT NULL, task_id TEXT,
  head_sha TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('running','passed','failed','error')),
  steps TEXT NOT NULL, tests TEXT, detail TEXT, binary_path TEXT,
  dir TEXT NOT NULL, worktree_path TEXT NOT NULL, project_path TEXT NOT NULL,
  started_at INTEGER NOT NULL, finished_at INTEGER);
CREATE INDEX verifications_pr ON verifications(pr_url, started_at);
`;

/**
 * Chat-answer grants (docs/notes/2026-10-10-chat-answers-authorise-5g.md): a leader
 * AskUserQuestion answer authorises the one action it names. chat_questions holds each binding
 * question the Claude leader's PreToolUse hook let through (one row per tool use, so a replayed or
 * forged hook call for a tool use id already seen records nothing); captain_grants the grant each
 * answer made, single use and short-lived. approvals is rebuilt for the new channel claude-chat
 * (merges and gates reference it, so foreign keys are off while it is swapped).
 */
const CHAT_GRANTS_SQL = /* sql */ `
CREATE TABLE approvals_v17 (
  id TEXT PRIMARY KEY, task_id TEXT NOT NULL, pr_url TEXT NOT NULL, head_sha TEXT NOT NULL,
  channel TEXT NOT NULL CHECK (channel IN ('claude-ask','claude-chat','pi-confirm','cli-tty','board','yolo')),
  actor TEXT NOT NULL, action TEXT NOT NULL DEFAULT 'merge',
  allow_red_check TEXT, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
  consumed_at INTEGER);
INSERT INTO approvals_v17 (id, task_id, pr_url, head_sha, channel, actor, action, allow_red_check, created_at, expires_at, consumed_at)
  SELECT id, task_id, pr_url, head_sha, channel, actor, action, allow_red_check, created_at, expires_at, consumed_at FROM approvals;
DROP TABLE approvals;
ALTER TABLE approvals_v17 RENAME TO approvals;
CREATE INDEX approvals_open ON approvals(task_id) WHERE consumed_at IS NULL;
CREATE TABLE chat_questions (
  tool_use_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, input_hash TEXT NOT NULL,
  refs TEXT NOT NULL, created_at INTEGER NOT NULL, answered_at INTEGER);
CREATE TABLE captain_grants (
  id TEXT PRIMARY KEY, session_id TEXT NOT NULL, tool_use_id TEXT NOT NULL,
  item TEXT NOT NULL, action TEXT NOT NULL, task_id TEXT, choice TEXT NOT NULL,
  words TEXT, question TEXT NOT NULL, answer TEXT NOT NULL, binds TEXT, transcript_path TEXT NOT NULL,
  created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, verified_at INTEGER,
  consumed_at INTEGER, consumed_by TEXT, voided_at INTEGER, void_reason TEXT,
  UNIQUE (tool_use_id, item));
CREATE INDEX captain_grants_live ON captain_grants(session_id, item) WHERE consumed_at IS NULL AND voided_at IS NULL;
CREATE INDEX captain_grants_task ON captain_grants(task_id);
`;

/**
 * Review pages open in your browser (docs/notes/2026-10-10-review-pages-open-4b.md): a review
 * gate's open_state (pending, opening once claimed, then opened or failed; off when the setting or
 * the environment turns it off; skipped when the page was already opened for the run, or the gate
 * was open before this), what happened (open_detail) and when (open_at). A gate open at upgrade
 * is skipped: no burst of tabs for pages you may already have open.
 */
const GATE_BROWSER_OPEN_SQL = /* sql */ `
ALTER TABLE gates ADD COLUMN open_state TEXT CHECK (open_state IN ('pending','opening','opened','failed','off','skipped'));
ALTER TABLE gates ADD COLUMN open_detail TEXT;
ALTER TABLE gates ADD COLUMN open_at INTEGER;
UPDATE gates SET open_state = 'skipped', open_detail = 'open before Flowryn opened review pages' WHERE kind = 'review' AND state = 'open';
`;

/**
 * Leader repin (docs/notes/2026-10-11-flowryn-leader-repin-xv.md): when you last moved the
 * session's pinned directory from your terminal; every chat-answer grant, question and answer
 * from before it is refused.
 */
const LEADER_REPIN_SQL = /* sql */ `
ALTER TABLE leader_sessions ADD COLUMN pinned_at INTEGER;
`;

/**
 * Review-channel health (docs/notes/2026-10-12-next-steps-md-7b.md): whether the daemon's Lavish
 * poll of a gate's page delivers. When it last turned healthy, since when it fails, how many polls
 * in a row, why, when it tries again, and the review_channel item the failing episode opened.
 * Gates from before carry nothing: an upgrade says nothing about a channel it never watched.
 */
const GATE_CHANNEL_SQL = /* sql */ `
ALTER TABLE gates ADD COLUMN channel_ok_at INTEGER;
ALTER TABLE gates ADD COLUMN channel_failing_since INTEGER;
ALTER TABLE gates ADD COLUMN channel_failures INTEGER NOT NULL DEFAULT 0;
ALTER TABLE gates ADD COLUMN channel_reason TEXT;
ALTER TABLE gates ADD COLUMN channel_retry_at INTEGER;
ALTER TABLE gates ADD COLUMN channel_item TEXT;
`;

/**
 * Job leases (docs/notes/2026-10-12-next-steps-md-64.md): a capacity slot held by
 * heavy work that is not a run (a `flowryn verify`), counted with pool_leases
 * against the same caps, so no run is fabricated for it. One live row per pool
 * and job; proc_* is the identity of the job's running step (its process group
 * leader), so a daemon that restarts can end it before it frees the slot.
 * A verification running at upgrade has no lease: startup recovery handles it as before.
 */
const JOB_LEASES_SQL = /* sql */ `
CREATE TABLE job_leases (
  id INTEGER PRIMARY KEY, pool TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('verify')), job_id TEXT NOT NULL,
  task_id TEXT, granted_at INTEGER NOT NULL, released_at INTEGER, released_by TEXT,
  proc_pid INTEGER, proc_start INTEGER, proc_exe TEXT);
CREATE UNIQUE INDEX job_one_live ON job_leases(pool, kind, job_id) WHERE released_at IS NULL;
CREATE INDEX job_live ON job_leases(pool) WHERE released_at IS NULL;
`;

/**
 * Wait explanations (docs/notes/2026-10-12-next-steps-md-wz.md): one row per decision that holds,
 * refuses or resumes a run (a dialog, a capacity refusal, a resume), with the rule, its reason, the
 * facts it decided on and when each was observed, and who or what can end the wait. Written only
 * when the explanation changes; open while the wait lasts. `operation` names the launch, resume or
 * cancel the explanation belongs to (migration 25), when it belongs to one. Databases from before start empty.
 */
const EXPLANATIONS_SQL = /* sql */ `
CREATE TABLE explanations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL, task_id TEXT NOT NULL, stage TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('dialog','capacity','resume')),
  rule TEXT NOT NULL, reason TEXT NOT NULL, facts TEXT NOT NULL, unblock TEXT NOT NULL,
  signature TEXT NOT NULL, item_id TEXT, operation TEXT, event_seq INTEGER NOT NULL,
  opened_at INTEGER NOT NULL, closed_at INTEGER, closed_by TEXT);
CREATE INDEX explanations_open ON explanations(run_id) WHERE closed_at IS NULL;
CREATE INDEX explanations_task ON explanations(task_id, id);
`;

/**
 * Contract revision (docs/notes/2026-10-12-next-steps-md-ez.md): a pass is identified by harness,
 * version and the adapter/contract compatibility revision it proved, with the platform, Herdr version
 * and launch profile it ran on. Passes recorded before this carry over as revision 1, the baseline:
 * revision 1 is defined as the adapter behaviour when revisions were introduced, which is what they
 * proved (this migration's change proves no new behaviour), so an upgrade refuses nothing. Only a
 * later bump of CONTRACT_REVISIONS makes them stale.
 */
const CONTRACT_REVISION_SQL = /* sql */ `
CREATE TABLE harness_contracts_v23 (harness TEXT NOT NULL, version TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  passed_at INTEGER NOT NULL, report_path TEXT,
  platform TEXT, herdr_version TEXT, launch_profile TEXT,
  PRIMARY KEY (harness, version, revision));
INSERT INTO harness_contracts_v23 (harness, version, revision, passed_at, report_path)
  SELECT harness, version, 1, passed_at, report_path FROM harness_contracts;
DROP TABLE harness_contracts;
ALTER TABLE harness_contracts_v23 RENAME TO harness_contracts;
`;

/** Each verification's verify policy identity (docs/notes/2026-10-13-next-steps-md-y4.md); NULL on a row from before it. */
const VERIFY_POLICY_SQL = /* sql */ `
ALTER TABLE verifications ADD COLUMN policy_id TEXT;
`;

/**
 * Lifecycle operations (docs/notes/2026-10-13-next-steps-md-rz.md): one row per launch, resume or
 * cancel Flowryn was asked for, with the phase it reached (requested, effect_issued, then confirmed,
 * failed or escalated), the candidate committed before Herdr's agent.start (pane, agent name, when)
 * and the worker identity it confirmed. At most one open (requested or effect_issued) row per run.
 * Databases from before start empty; recovery reads a run left mid-launch from its own row.
 */
const OPERATIONS_SQL = /* sql */ `
CREATE TABLE operations (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL, task_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('launch','resume','cancel')),
  mode TEXT CHECK (mode IN ('fresh','resume','stage','relaunch')),
  generation INTEGER NOT NULL,
  desired TEXT NOT NULL CHECK (desired IN ('worker_running','run_cancelled')),
  phase TEXT NOT NULL CHECK (phase IN ('requested','effect_issued','confirmed','failed','escalated')),
  requested_by TEXT NOT NULL, reason TEXT,
  pane_id TEXT, agent_name TEXT, issued_at INTEGER, attempts INTEGER NOT NULL DEFAULT 0,
  proc_pid INTEGER, proc_start INTEGER, detail TEXT, item_id TEXT,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, settled_at INTEGER);
CREATE UNIQUE INDEX operations_one_open ON operations(run_id) WHERE phase IN ('requested','effect_issued');
CREATE INDEX operations_run ON operations(run_id, created_at);
`;

/**
 * `flowryn drop` (docs/notes/2026-10-15-add-flowryn-drop-mv.md): a plan may be dropped, so plans
 * is rebuilt with that state; drops keeps one row per task dropped (the backlog no longer holds it):
 * its plan, title, the reason given, who dropped it, the tasks it unblocked and when.
 */
const DROPS_SQL = /* sql */ `
CREATE TABLE plans_v26 (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), title TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending','approved','discarded','dropped')),
  source_task TEXT, gate_id TEXT, filed_by TEXT NOT NULL, created_at INTEGER NOT NULL,
  approved_at INTEGER, approved_via TEXT);
INSERT INTO plans_v26 (id, project_id, title, state, source_task, gate_id, filed_by, created_at, approved_at, approved_via)
  SELECT id, project_id, title, state, source_task, gate_id, filed_by, created_at, approved_at, approved_via FROM plans;
DROP TABLE plans;
ALTER TABLE plans_v26 RENAME TO plans;
CREATE TABLE drops (
  task_id TEXT PRIMARY KEY, plan_id TEXT, title TEXT NOT NULL, reason TEXT NOT NULL,
  dropped_by TEXT NOT NULL, unblocked TEXT NOT NULL DEFAULT '[]', dropped_at INTEGER NOT NULL);
`;

/**
 * Migration 27: the verify that let a merge through (docs/notes/2026-10-15-merge-gate-require-bf.md),
 * in its own column so a waiver beside it or an unproven result's detail never hides it. Older rows
 * keep it in detail ("local green v<n>") or have none.
 */
const MERGE_LOCAL_GREEN_SQL = /* sql */ `
ALTER TABLE merges ADD COLUMN local_green TEXT;
`;

/**
 * Migration 28 (docs/notes/2026-10-17-p1-lane-means-8v.md): the informational items left open before
 * they closed by themselves. A contract_recorded item with a newer one for its harness (the line's
 * first word) is superseded; the newest one per harness gets its key (task_id `harness:<id>`), so the
 * next record supersedes it; then any info item opened over a day ago is resolved.
 */
const INFO_ITEMS_CLOSE_SQL = /* sql */ `
UPDATE items SET state = 'resolved', resolved_by = 'superseded by a newer contract record', resolved_at = CAST(strftime('%s','now') AS INTEGER) * 1000
WHERE kind = 'contract_recorded' AND state IN ('open','presented')
  AND EXISTS (SELECT 1 FROM items n WHERE n.kind = 'contract_recorded'
    AND substr(n.line, 1, instr(n.line, ' ') - 1) = substr(items.line, 1, instr(items.line, ' ') - 1)
    AND (n.opened_at > items.opened_at OR (n.opened_at = items.opened_at AND n.rowid > items.rowid)));
UPDATE items SET task_id = 'harness:' || substr(line, 1, instr(line, ' ') - 1)
WHERE kind = 'contract_recorded' AND task_id IS NULL AND state IN ('open','presented') AND substr(line, 1, instr(line, ' ') - 1) IN ('claude','pi');
UPDATE items SET state = 'resolved', resolved_by = 'informational, open over a day before items closed by themselves', resolved_at = CAST(strftime('%s','now') AS INTEGER) * 1000
WHERE class = 'info' AND state IN ('open','presented') AND opened_at < CAST(strftime('%s','now') AS INTEGER) * 1000 - 86400000;
`;

/**
 * Migration 29: the verify queue (docs/notes/2026-10-22-daemon-run-verify-y3.md). Every
 * `flowryn verify` is a request; it starts at once when a validation slot is free, or
 * waits here in rank and request order. The verifications table, which the merge gate
 * reads, only ever holds jobs that started.
 */
const VERIFY_QUEUE_SQL = /* sql */ `
CREATE TABLE verify_queue (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL, pr_url TEXT NOT NULL, task_id TEXT,
  head_sha TEXT NOT NULL, policy_id TEXT NOT NULL,
  pr_number INTEGER, head_ref TEXT, worktree TEXT,
  source TEXT NOT NULL CHECK (source IN ('cli','auto','recovered')),
  path TEXT, rank INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL CHECK (state IN ('queued','started','cancelled')),
  verification_id TEXT, recovered_from TEXT, detail TEXT,
  requested_at INTEGER NOT NULL, ended_at INTEGER);
CREATE INDEX verify_queue_order ON verify_queue(state, rank, requested_at);
CREATE INDEX verify_queue_verification ON verify_queue(verification_id);
`;

/**
 * Migration 30: the account a run starts on (docs/notes/2026-10-22-multiple-ai-provider-u9.md), fixed at
 * dispatch because a resume must stay in the login that holds the session; a plan phase's `account:`
 * line waits beside its harness. Rows from before name their harness's implicit account.
 */
const ACCOUNTS_SQL = /* sql */ `
ALTER TABLE runs ADD COLUMN account TEXT;
UPDATE runs SET account = harness;
ALTER TABLE plan_phases ADD COLUMN account TEXT;
`;

/**
 * Migration 31: the name each applied migration had (docs/notes/2026-10-22-remove-conflict-hotspots-24.md),
 * so a database that ran another branch's migration under the same number is refused instead of
 * silently skipping this one. Rows for migrations applied before the table existed are backfilled by
 * migrate() from this binary's names, with no applied_at.
 */
const SCHEMA_MIGRATIONS_SQL = /* sql */ `
CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER);
`;

/**
 * Migration 32 (docs/notes/2026-10-22-verify-reliability-per-xe.md): every step process a job
 * started (its process group leader), one row each, since the steps of a parallel group run at
 * once and job_leases holds one. Startup recovery ends each by identity (a gone or reused pid is
 * never signalled). Leases from before keep their one step in job_leases.proc_*.
 */
const JOB_PROCS_SQL = /* sql */ `
CREATE TABLE job_procs (
  id INTEGER PRIMARY KEY, lease_id INTEGER NOT NULL REFERENCES job_leases(id),
  proc_pid INTEGER NOT NULL, proc_start INTEGER NOT NULL, proc_exe TEXT NOT NULL, recorded_at INTEGER NOT NULL);
CREATE INDEX job_procs_lease ON job_procs(lease_id);
`;

/**
 * Migration 33 (docs/notes/2026-10-23-read-pr-reviews-fn.md): one row per review or comment the
 * delivery watcher has read on a delivered PR (src/reconcile/reviews.ts), keyed per task by the
 * forge's own id, so each steers its worker once and a tracked thread is raised again until it is
 * answered. `pr_feedback_since` (ms) is when Flowryn started reading them: anything written before
 * is a baseline, recorded and never sent, so the upgrade does not flood open PRs with old comments.
 */
const PR_FEEDBACK_SQL = /* sql */ `
CREATE TABLE pr_feedback (
  task_id TEXT NOT NULL, run_id TEXT NOT NULL, pr_url TEXT NOT NULL, key TEXT NOT NULL,
  kind TEXT NOT NULL, author TEXT NOT NULL, url TEXT NOT NULL, written_at INTEGER NOT NULL,
  tracked INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('baseline','ignored','held','sent','answered','escalated')),
  sends INTEGER NOT NULL DEFAULT 0, first_sent_at INTEGER, last_sent_at INTEGER,
  answered_at INTEGER, answered_how TEXT, seen_at INTEGER NOT NULL,
  PRIMARY KEY (task_id, key));
CREATE INDEX pr_feedback_run ON pr_feedback(run_id, state);
INSERT INTO meta (key, value) VALUES ('pr_feedback_since', CAST(strftime('%s', 'now') AS INTEGER) * 1000)
  ON CONFLICT(key) DO NOTHING;
`;

/**
 * Migration 34: yolo auto-merge (docs/notes/2026-10-22-daemon-run-verify-y3.md, phase 2). One
 * row per delivery of an opted-in yolo ship, driven from queued to merged, or held or superseded,
 * by src/verify/auto-merge.ts. A run has at most one live row.
 */
const AUTO_MERGES_SQL = /* sql */ `
CREATE TABLE auto_merges (
  id TEXT PRIMARY KEY, run_id TEXT NOT NULL, task_id TEXT NOT NULL, project_id TEXT NOT NULL,
  ref TEXT NOT NULL, head_sha TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('queued','verifying','waiting_checks','merging','merged','held','superseded','sent_back')),
  request_id TEXT, verification_id TEXT, merge_id TEXT,
  reason TEXT, detail TEXT,
  created_at INTEGER NOT NULL, state_since INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE UNIQUE INDEX auto_merges_live ON auto_merges(run_id) WHERE state IN ('queued','verifying','waiting_checks','merging');
CREATE INDEX auto_merges_merge ON auto_merges(merge_id);
`;

/**
 * Migration 35 (docs/notes/2026-10-24-leader-scoping-and-vj.md): a leader per scope. The lease is one
 * row per scope (`id` stays the rowid, its old `id = 1` check goes), and a leader session records the
 * account its login matched and that account's scope ('' while the login is unconfirmed: it sees
 * nothing). Existing rows take the implicit scope `default`, which the daemon moves to `[scopes] default`
 * when that is another scope (src/leader/scope.ts). A task with no project (a to-do, a standalone
 * decision) remembers the scope of the leader that created it; your terminal's are in the default scope.
 */
const LEADER_SCOPES_SQL = /* sql */ `
CREATE TABLE leader_lease_scoped (
  id INTEGER PRIMARY KEY, scope TEXT NOT NULL DEFAULT 'default', session_id TEXT, harness TEXT, pane_id TEXT,
  epoch INTEGER NOT NULL, token_hash TEXT, approval_key_hash TEXT,
  claimed_at INTEGER, heartbeat_at INTEGER);
INSERT INTO leader_lease_scoped (id, scope, session_id, harness, pane_id, epoch, token_hash, approval_key_hash, claimed_at, heartbeat_at)
  SELECT id, 'default', session_id, harness, pane_id, epoch, token_hash, approval_key_hash, claimed_at, heartbeat_at FROM leader_lease;
DROP TABLE leader_lease;
ALTER TABLE leader_lease_scoped RENAME TO leader_lease;
CREATE UNIQUE INDEX leader_lease_scope ON leader_lease(scope);
ALTER TABLE leader_sessions ADD COLUMN account TEXT;
ALTER TABLE leader_sessions ADD COLUMN scope TEXT NOT NULL DEFAULT 'default';
CREATE TABLE task_scopes (task_id TEXT PRIMARY KEY, scope TEXT NOT NULL);
`;

/**
 * Migration 36: how many background notices a chat-answer grant was held across
 * (docs/notes/2026-10-17-chat-answers-survive-es.md). Each must show in Claude's transcript
 * as a notice before the grant is used.
 */
const GRANT_HELD_SQL = /* sql */ `
ALTER TABLE captain_grants ADD COLUMN held_prompts INTEGER NOT NULL DEFAULT 0;
`;

/**
 * Migration 37: the head a delivery carries its standing from (docs/notes/2026-10-23-a-clean-merge-fm.md):
 * set when a routine PR's new head was proven to be the delivered one plus only clean merges of main.
 */
const ARTIFACT_CARRIED_FROM_SQL = /* sql */ `
ALTER TABLE artifacts ADD COLUMN carried_from TEXT;
`;

/**
 * Migration 38 (docs/notes/2026-10-24-model-and-effort-sc.md): the model and effort a task chose
 * at dispatch (`dispatch --model/--effort`, a plan phase's `model:` and `effort:` lines). Null is
 * "not chosen": the workflow's default, then the account's, then the harness's apply at each launch.
 */
const MODEL_CHOICE_SQL = /* sql */ `
ALTER TABLE runs ADD COLUMN model_pin TEXT;
ALTER TABLE runs ADD COLUMN effort_pin TEXT;
ALTER TABLE plan_phases ADD COLUMN model TEXT;
ALTER TABLE plan_phases ADD COLUMN effort TEXT;
`;

/**
 * Migration 39 (docs/notes/2026-10-26-review-pages-the-ah.md): a review page's conversation. One row
 * per message: the user's (from the daemon's poll), the worker's (`review reply`) and Flowryn's own
 * notes, in order per gate; `steer_id` is the steer that carried a user message to the worker. The
 * gate records its one summary for the leader (`summary_item`, `summarized_at`, the conversation file
 * it wrote in `conversation_path`) and how many workers a page message resumed (`page_resumes`).
 */
const REVIEW_CHAT_SQL = /* sql */ `
CREATE TABLE review_messages (
  gate_id TEXT NOT NULL REFERENCES gates(id), seq INTEGER NOT NULL,
  author TEXT NOT NULL CHECK (author IN ('user','worker','flowryn')),
  body TEXT NOT NULL, steer_id TEXT, created_at INTEGER NOT NULL,
  PRIMARY KEY (gate_id, seq));
ALTER TABLE gates ADD COLUMN summary_item TEXT;
ALTER TABLE gates ADD COLUMN summarized_at INTEGER;
ALTER TABLE gates ADD COLUMN page_resumes INTEGER NOT NULL DEFAULT 0;
ALTER TABLE gates ADD COLUMN conversation_path TEXT;
`;

/**
 * Migration 40 (docs/notes/2026-10-26-review-pages-the-ah.md, phase 2): a review whose run is gone
 * for good (failed, its worktree cleaned up) is carried on by a new run of its task. A page message
 * asks for one (`revive_requested_at`; the scheduler starts it); the old gate closes with the new
 * run's id in `replaced_by`.
 */
const REVIEW_REVIVAL_SQL = /* sql */ `
ALTER TABLE gates ADD COLUMN revive_requested_at INTEGER;
ALTER TABLE gates ADD COLUMN replaced_by TEXT;
`;

/**
 * Event waits (docs/notes/2026-10-25-when-x-then-yv.md): `dispatch --after pr:<n>|report:<task>`.
 * Each row backs a held backlog task that the queued task is blocked by; the daemon completes
 * it when the event happens (fired), or when nothing waits for it any more (closed).
 */
const WATCHES_SQL = /* sql */ `
CREATE TABLE watches (
  id TEXT PRIMARY KEY, task_id TEXT NOT NULL UNIQUE, waiter_task TEXT NOT NULL, project_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('pr','report')), target TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open','fired','closed')),
  detail TEXT, checked_at INTEGER, created_at INTEGER NOT NULL, ended_at INTEGER);
CREATE INDEX watches_state ON watches(state);
CREATE INDEX watches_waiter ON watches(waiter_task);
`;

// The leader's lessons (docs/notes/2026-10-29-leader-learnings-file-j6.md): rows are set aside, never deleted.
const LEARNINGS_SQL = /* sql */ `
CREATE TABLE learnings (
  id INTEGER PRIMARY KEY AUTOINCREMENT, scope TEXT NOT NULL, project TEXT, text TEXT NOT NULL, norm TEXT NOT NULL,
  created_at INTEGER NOT NULL, reinforced_at INTEGER NOT NULL, until TEXT,
  archived_at INTEGER, archive_reason TEXT CHECK (archive_reason IN ('cap','expired','unlearned','replaced')), replaced_by INTEGER);
CREATE INDEX learnings_scope ON learnings(scope, archived_at, reinforced_at);
`;

/**
 * Migration 43 (docs/notes/2026-10-29-why-waiting-covers-fy.md): wait explanations for reviews,
 * decisions and merges. SQLite cannot widen a CHECK, so the table is rebuilt with its ids and its
 * AUTOINCREMENT sequence kept (events name rows as x<N>), and gains `subject`: what a wait is about
 * (a gate id, a decision id, `merge`), so a run's two open questions are two rows. A held
 * auto-merge keeps the command its item line names (`next`).
 */
const HUMAN_WAITS_SQL = /* sql */ `
CREATE TABLE explanations_v43 (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL, task_id TEXT NOT NULL, stage TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('dialog','capacity','resume','gate','decision','merge')),
  rule TEXT NOT NULL, reason TEXT NOT NULL, facts TEXT NOT NULL, unblock TEXT NOT NULL,
  signature TEXT NOT NULL, item_id TEXT, operation TEXT, event_seq INTEGER NOT NULL,
  opened_at INTEGER NOT NULL, closed_at INTEGER, closed_by TEXT, subject TEXT);
INSERT INTO explanations_v43 (id, run_id, task_id, stage, kind, rule, reason, facts, unblock, signature, item_id, operation, event_seq, opened_at, closed_at, closed_by)
  SELECT id, run_id, task_id, stage, kind, rule, reason, facts, unblock, signature, item_id, operation, event_seq, opened_at, closed_at, closed_by FROM explanations;
DELETE FROM sqlite_sequence WHERE name = 'explanations_v43';
INSERT INTO sqlite_sequence (name, seq) SELECT 'explanations_v43', seq FROM sqlite_sequence WHERE name = 'explanations';
DROP TABLE explanations;
ALTER TABLE explanations_v43 RENAME TO explanations;
CREATE INDEX explanations_open ON explanations(run_id) WHERE closed_at IS NULL;
CREATE INDEX explanations_task ON explanations(task_id, id);
ALTER TABLE auto_merges ADD COLUMN next TEXT;
`;

/**
 * Migration 44 (docs/notes/2026-10-27-stack-a-plan-4y.md): a task's base branch, the branch it
 * starts from and its PR targets (`dispatch --base`); null is the project's default branch. The
 * task keeps what was asked; the run keeps the branch its PR targets now.
 */
const BASE_BRANCH_SQL = /* sql */ `
ALTER TABLE task_policy ADD COLUMN base_branch TEXT;
ALTER TABLE runs ADD COLUMN base_branch TEXT;
`;

/**
 * Migration 45 (docs/notes/2026-10-27-stack-a-plan-4y.md, phase 2): a stacked plan starts a phase
 * on the open PR of the one task it still waits for. `plans.stack` is the plan's opt-in;
 * `runs.stacked_on` the task whose branch the run's PR targets until that task lands (null: not
 * stacked, or retargeted since).
 */
const STACKED_PLANS_SQL = /* sql */ `
ALTER TABLE plans ADD COLUMN stack INTEGER NOT NULL DEFAULT 0;
ALTER TABLE runs ADD COLUMN stacked_on TEXT;
CREATE INDEX runs_stacked_on ON runs(stacked_on) WHERE stacked_on IS NOT NULL;
`;

/**
 * Migration 46, the review page's pass code (docs/notes/2026-10-30-pass-a-review-c6.md): approvals is rebuilt
 * for the new human channel page, as migration 17 rebuilt it for claude-chat (merges and gates
 * reference it, so foreign keys are off while it is swapped).
 */
const PAGE_CHANNEL_SQL = /* sql */ `
CREATE TABLE approvals_v46 (
  id TEXT PRIMARY KEY, task_id TEXT NOT NULL, pr_url TEXT NOT NULL, head_sha TEXT NOT NULL,
  channel TEXT NOT NULL CHECK (channel IN ('claude-ask','claude-chat','pi-confirm','cli-tty','board','page','yolo')),
  actor TEXT NOT NULL, action TEXT NOT NULL DEFAULT 'merge',
  allow_red_check TEXT, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
  consumed_at INTEGER);
INSERT INTO approvals_v46 (id, task_id, pr_url, head_sha, channel, actor, action, allow_red_check, created_at, expires_at, consumed_at)
  SELECT id, task_id, pr_url, head_sha, channel, actor, action, allow_red_check, created_at, expires_at, consumed_at FROM approvals;
DROP TABLE approvals;
ALTER TABLE approvals_v46 RENAME TO approvals;
CREATE INDEX approvals_open ON approvals(task_id) WHERE consumed_at IS NULL;
`;

/**
 * Migration 47 (docs/notes/2026-10-30-ask-a-lightweight-4v.md): asks, the headless question runs.
 * An ask is not a task: no backlog entry, no run, no worktree. `answer` holds at most
 * [ask] max_answer_bytes, `answer_path` the whole reply when it was cut.
 */
const ASKS_SQL = /* sql */ `
CREATE TABLE asks (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL, title TEXT NOT NULL, question TEXT NOT NULL,
  harness TEXT NOT NULL, account TEXT NOT NULL, model_pin TEXT, effort_pin TEXT,
  max_usd REAL NOT NULL, no_promote INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL DEFAULT 'queued' CHECK (state IN ('queued','running','answered','promoted','failed','cancelled')),
  attempts INTEGER NOT NULL DEFAULT 0, created_by TEXT NOT NULL, created_at INTEGER NOT NULL,
  started_at INTEGER, ended_at INTEGER, cost_usd REAL, answer TEXT, answer_path TEXT, reason TEXT, promoted_task TEXT);
CREATE INDEX asks_open ON asks(state, created_at) WHERE state IN ('queued','running');
CREATE INDEX asks_project ON asks(project_id, created_at);
`;

/**
 * Migration 48 (docs/notes/2026-10-30-landing-queue-the-65.md): the landing queue. One row per
 * time a delivered PR joins its project's line, driven by src/verify/landing-queue.ts from
 * waiting through landing (its auto_merges row) to landed, or left with a reason. A run has at
 * most one live row; `approval_id` is the human approval it waits to merge under (null: routine).
 */
const LANDING_QUEUE_SQL = /* sql */ `
CREATE TABLE landing_queue (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL, run_id TEXT NOT NULL, task_id TEXT NOT NULL,
  ref TEXT NOT NULL, entered_head TEXT NOT NULL, head_sha TEXT NOT NULL, approval_id TEXT,
  state TEXT NOT NULL CHECK (state IN ('waiting','landing','landed','left')),
  auto_merge_id TEXT, integrations INTEGER NOT NULL DEFAULT 0,
  reason TEXT, detail TEXT, blocked_since INTEGER,
  enqueued_at INTEGER NOT NULL, state_since INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE UNIQUE INDEX landing_queue_live ON landing_queue(run_id) WHERE state IN ('waiting','landing');
CREATE INDEX landing_queue_project ON landing_queue(project_id, state, enqueued_at);
`;

/** The kind of a reserved question, recorded when it opens: what `[decisions] default_classes` matches (deadline defaults). */
/** The daemon's no-mistakes read for an ask --nomistakes (docs/notes/2026-11-10-unattended-mode-decide-8k.md). */
const NM_RECORD_SQL = /* sql */ `
ALTER TABLE decisions ADD COLUMN nm_record TEXT;
`;

/**
 * A worker question's option costs (docs/notes/2026-11-15-worker-questions-carry-gn.md): each
 * option's one-line consequence as a JSON object keyed by option, and the recommended choice's
 * main downside. Null on older rows and on the leader's standalone decisions.
 */
const OPTION_COSTS_SQL = /* sql */ `
ALTER TABLE decisions ADD COLUMN consequences TEXT;
ALTER TABLE decisions ADD COLUMN downside TEXT;
`;

/**
 * Migration 64, landing batches (docs/notes/2026-11-21-landing-batches-one-27.md): a batch
 * project's ready branches merged onto local main in one batch head (object store only) and
 * verified once. Members are landing_queue rows with batch_id and their place in it. At most
 * one live batch per project (verifying, landing, held).
 */
const LANDING_BATCHES_SQL = /* sql */ `
CREATE TABLE landing_batches (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  state TEXT NOT NULL,
  base_sha TEXT NOT NULL,
  head_sha TEXT NOT NULL,
  request_id TEXT,
  verification_id TEXT,
  integrations INTEGER NOT NULL DEFAULT 0,
  retried_head TEXT,
  item_id TEXT,
  culprit TEXT,
  reason TEXT,
  detail TEXT,
  created_at INTEGER NOT NULL,
  state_since INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX landing_batches_live ON landing_batches(project_id) WHERE state IN ('verifying','landing','held');
ALTER TABLE landing_queue ADD COLUMN batch_id TEXT;
ALTER TABLE landing_queue ADD COLUMN batch_pos INTEGER;
`;

/**
 * Migration 65, a red landing batch fixed forward (docs/notes/2026-11-21-landing-batches-one-27.md,
 * phase 2): the batch's one fix task, the head it starts from, where it stands and since when.
 * `fixing` is a live state, so the one-live-batch index is rebuilt with it.
 */
const BATCH_FIX_SQL = /* sql */ `
ALTER TABLE landing_batches ADD COLUMN fix_task TEXT;
ALTER TABLE landing_batches ADD COLUMN fix_base TEXT;
ALTER TABLE landing_batches ADD COLUMN fix_state TEXT;
ALTER TABLE landing_batches ADD COLUMN fix_since INTEGER;
DROP INDEX landing_batches_live;
CREATE UNIQUE INDEX landing_batches_live ON landing_batches(project_id) WHERE state IN ('verifying','fixing','landing','held');
`;

/**
 * Migration 66, flakes earn one rerun (docs/notes/2026-11-22-phase-flake-earns-a3.md): a red batch's
 * failing tests rerun once at the same head (landing_batches.flake, JSON: src/verify/flake.ts), and
 * each test that then passed is a flaky_tests row, with the one fix task filed for it.
 */
const FLAKY_TESTS_SQL = /* sql */ `
ALTER TABLE landing_batches ADD COLUMN flake TEXT;
CREATE TABLE flaky_tests (
  project_id TEXT NOT NULL,
  test TEXT NOT NULL,
  target TEXT NOT NULL,
  flakes INTEGER NOT NULL,
  first_seen INTEGER NOT NULL,
  last_seen INTEGER NOT NULL,
  last_verification TEXT NOT NULL,
  task_id TEXT,
  task_filed_at INTEGER,
  PRIMARY KEY (project_id, test)
);
`;

/**
 * Migration 67, project rm (docs/notes/2026-11-22-flowryn-project-rm-74.md): a removed project
 * keeps its row (runs, plans and events still name it) with the time and reason it was removed;
 * upkeep, the scheduler and project list skip it from then on.
 */
const PROJECT_REMOVED_SQL = /* sql */ `
ALTER TABLE projects ADD COLUMN removed_at INTEGER;
ALTER TABLE projects ADD COLUMN removed_reason TEXT;
`;

/**
 * Migration 68, corrections become checks (docs/notes/2026-11-22-phase-corrections-become-7t.md):
 * a lesson that records the user correcting the leader (`flowryn learn --correction`). Only those
 * count as corrections for the weekly corrections scout; other lessons are plain facts.
 */
const LESSON_CORRECTION_SQL = /* sql */ `
ALTER TABLE learnings ADD COLUMN correction INTEGER NOT NULL DEFAULT 0;
`;

/**
 * Migration 69 (docs/notes/2026-11-23-phase-gates-pass-8f.md): a review gate may pass on objective
 * evidence (`[projects.<id>] gate_pass = "evidence"`), so `approvals` takes the channel `evidence`;
 * and a validator round records why it ran (`basis`): under an away the user started, or as the
 * evidence gate's independent reviewer.
 */
const EVIDENCE_GATES_SQL = /* sql */ `
ALTER TABLE gate_validations ADD COLUMN basis TEXT NOT NULL DEFAULT 'away' CHECK (basis IN ('away','evidence'));
CREATE TABLE approvals_v69 (
  id TEXT PRIMARY KEY, task_id TEXT NOT NULL, pr_url TEXT NOT NULL, head_sha TEXT NOT NULL,
  channel TEXT NOT NULL CHECK (channel IN ('claude-ask','claude-chat','pi-confirm','cli-tty','board','page','yolo','autonomous','validator','away-validator','evidence')),
  actor TEXT NOT NULL, action TEXT NOT NULL DEFAULT 'merge',
  allow_red_check TEXT, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
  consumed_at INTEGER);
INSERT INTO approvals_v69 (id, task_id, pr_url, head_sha, channel, actor, action, allow_red_check, created_at, expires_at, consumed_at)
  SELECT id, task_id, pr_url, head_sha, channel, actor, action, allow_red_check, created_at, expires_at, consumed_at FROM approvals;
DROP TABLE approvals;
ALTER TABLE approvals_v69 RENAME TO approvals;
CREATE INDEX approvals_open ON approvals(task_id) WHERE consumed_at IS NULL;
`;

/**
 * Migration 70, landing batches split on red and retry by themselves
 * (docs/notes/2026-11-21-landing-batches-one-27.md "Split and retry"): a batch's automatic
 * retries of a failure that looks environmental and when the next one may start, and its split
 * stack (JSON {since, halves}: the halves of a red batch still to verify, in line order).
 */
const BATCH_SPLIT_SQL = /* sql */ `
ALTER TABLE landing_batches ADD COLUMN auto_retries INTEGER NOT NULL DEFAULT 0;
ALTER TABLE landing_batches ADD COLUMN retry_at INTEGER;
ALTER TABLE landing_batches ADD COLUMN split_rest TEXT;
`;

/**
 * Migration 71, a verify reuses a pass at the same tree (docs/notes/2026-11-25-skip-a-batch-z7.md):
 * the head's tree and the base it was diffed against, recorded when both held still through the
 * run, and the verification a reused pass took its result from.
 */
const VERIFY_REUSE_SQL = /* sql */ `
ALTER TABLE verifications ADD COLUMN tree_sha TEXT;
ALTER TABLE verifications ADD COLUMN base_key TEXT;
ALTER TABLE verifications ADD COLUMN reused_from TEXT;
CREATE INDEX verifications_tree ON verifications(project_id, tree_sha);
`;

/**
 * Migration 77, a reused pass must come from the same Flowryn build (docs/notes/2026-11-25-skip-a-batch-z7.md):
 * the build that ran a keyed pass, recorded with `tree_sha` and `base_key`. Older rows have none and are never reused.
 */
const VERIFY_BUILD_SQL = /* sql */ `
ALTER TABLE verifications ADD COLUMN build_id TEXT;
`;

/**
 * A leader's hold on a running task (docs/notes/2026-11-28-a-leader-can-nu.md):
 * no idle nudges, no automatic gate pass or merge, no plan successor, until
 * `flowryn release`. Null held_at: not held.
 */
const RUN_HOLD_SQL = /* sql */ `
ALTER TABLE runs ADD COLUMN held_at INTEGER;
ALTER TABLE runs ADD COLUMN held_reason TEXT;
`;

const RESERVED_CLASS_SQL = /* sql */ `
ALTER TABLE decisions ADD COLUMN reserved_class TEXT;
`;

/**
/**
 * Migration 50, notes projects (docs/notes/2026-10-30-notes-projects-non-8d.md): a project's
 * kind, and on a draft review gate the file it showed, that file's git blob and
 * the digest of the page that showed it, so a pass needs that page unchanged
 * and the delivery lands exactly what was approved.
 */
const NOTES_PROJECTS_SQL = /* sql */ `
ALTER TABLE projects ADD COLUMN kind TEXT NOT NULL DEFAULT 'code' CHECK (kind IN ('code','notes'));
ALTER TABLE gates ADD COLUMN draft_path TEXT;
ALTER TABLE gates ADD COLUMN draft_blob TEXT;
ALTER TABLE gates ADD COLUMN draft_page TEXT;
`;

/**
 * A run's worktree borrowed from Flowryn's treehouse pool (docs/notes/2026-11-04-use-treehouse-for-2b.md):
 * the lease id treehouse gave it, while the run holds the slot at worktree_path. Null for a plain git
 * worktree, and once the cleanup returned the slot.
 */
const WORKTREE_LEASE_SQL = /* sql */ `
ALTER TABLE runs ADD COLUMN worktree_lease TEXT;
`;

/**
 * Rich briefs (docs/notes/2026-11-05-workers-get-rich-hx.md): a design
 * gate pins its build spec and page by digest and keeps the spec's text;
 * a leader's plan keeps its shared brief; a stage's handoff to the next.
 */
const RICH_BRIEFS_SQL = /* sql */ `
ALTER TABLE gates ADD COLUMN spec_path TEXT;
ALTER TABLE gates ADD COLUMN spec_text TEXT;
ALTER TABLE gates ADD COLUMN spec_digest TEXT;
ALTER TABLE gates ADD COLUMN page_digest TEXT;
ALTER TABLE plans ADD COLUMN preamble TEXT;
CREATE TABLE stage_handoffs (
  id INTEGER PRIMARY KEY,
  run_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  stage TEXT NOT NULL,
  text TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX stage_handoffs_task ON stage_handoffs(task_id, created_at);
`;

// One-click approve (docs/notes/2026-11-05-one-click-approve-3y.md): the SHA-256 of the pass key
// the daemon opened the review tab with (never the key), the HEAD the review opened at, and the
// worker's page the daemon's copy (page_path, under <state_dir>/review-pages) is taken from.
const PAGE_PASS_KEY_SQL = /* sql */ `
ALTER TABLE gates ADD COLUMN pass_key_hash TEXT;
ALTER TABLE gates ADD COLUMN pass_head TEXT;
ALTER TABLE gates ADD COLUMN source_page TEXT;
`;

/**
 * Unattended mode (docs/notes/2026-11-05-unattended-mode-one-9e.md): the standing approval
 * the user grants when they leave (`flowryn away --autonomous`), one row per grant, at most
 * one live; the approvals channel `autonomous` for what it allowed (each gate pass and merge
 * mints its own row); and on a decision, the grant that decided or parked it.
 */
const AUTONOMY_SQL = /* sql */ `
CREATE TABLE autonomy_grants (
  id TEXT PRIMARY KEY,
  channel TEXT NOT NULL CHECK (channel IN ('cli-tty','claude-chat')),
  actor TEXT NOT NULL,
  grant_id TEXT,
  projects TEXT NOT NULL,
  words TEXT,
  terms_hash TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  ended_at INTEGER,
  end_reason TEXT
);
CREATE UNIQUE INDEX autonomy_grants_live ON autonomy_grants((1)) WHERE ended_at IS NULL;
CREATE TABLE approvals_v54 (
  id TEXT PRIMARY KEY, task_id TEXT NOT NULL, pr_url TEXT NOT NULL, head_sha TEXT NOT NULL,
  channel TEXT NOT NULL CHECK (channel IN ('claude-ask','claude-chat','pi-confirm','cli-tty','board','page','yolo','autonomous')),
  actor TEXT NOT NULL, action TEXT NOT NULL DEFAULT 'merge',
  allow_red_check TEXT, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
  consumed_at INTEGER);
INSERT INTO approvals_v54 (id, task_id, pr_url, head_sha, channel, actor, action, allow_red_check, created_at, expires_at, consumed_at)
  SELECT id, task_id, pr_url, head_sha, channel, actor, action, allow_red_check, created_at, expires_at, consumed_at FROM approvals;
DROP TABLE approvals;
ALTER TABLE approvals_v54 RENAME TO approvals;
CREATE INDEX approvals_open ON approvals(task_id) WHERE consumed_at IS NULL;
ALTER TABLE decisions ADD COLUMN autonomy_id TEXT;
ALTER TABLE decisions ADD COLUMN autonomy_state TEXT CHECK (autonomy_state IN ('decided','parked'));
`;

/**
 * The wait registry (src/reconcile/waits.ts, docs/notes/2026-11-06-no-silent-waits-vj.md): one row per
 * wait past its deadline, from its recovery until it ends; item_id once it was itemized.
 */
const WAITS_SQL = /* sql */ `
CREATE TABLE waits (
  key TEXT PRIMARY KEY, kind TEXT NOT NULL, task_id TEXT, run_id TEXT,
  since INTEGER NOT NULL, due INTEGER NOT NULL, recovered_at INTEGER NOT NULL,
  item_id TEXT, updated_at INTEGER NOT NULL);
`;

/**
 * Migration 57, the landing train (docs/notes/2026-11-07-faster-landing-test-q7.md): a waiting
 * entry's speculative candidate, its head built on the entry ahead (train_head, train_base), and
 * the verify request that tests it. A landing entry promoted from its candidate keeps train_base:
 * its merge needs main to hold exactly that base.
 */
const LANDING_TRAIN_SQL = /* sql */ `
ALTER TABLE landing_queue ADD COLUMN train_head TEXT;
ALTER TABLE landing_queue ADD COLUMN train_base TEXT;
ALTER TABLE landing_queue ADD COLUMN train_request TEXT;
`;

/**
 * Migration 58 (docs/notes/2026-11-07-verify-queue-record-p9.md): why the drain made a queued
 * request wait on its own PR and let the ones behind it go first, and since when, so the wait
 * registry gives each such request its own deadline. `wait_reason` is a fixed code
 * (src/verify/queue.ts OWN_WAIT_REASONS), `wait_ref` an id it names (a short head, a forge error
 * kind and status), never PR text; both are null while the request is not waiting on its own.
 */
const VERIFY_WAIT_SQL = /* sql */ `
ALTER TABLE verify_queue ADD COLUMN wait_reason TEXT;
ALTER TABLE verify_queue ADD COLUMN wait_ref TEXT;
ALTER TABLE verify_queue ADD COLUMN wait_since INTEGER;
`;

/**
 * Migration 55 (docs/notes/2026-11-06-auto-verify-every-t8.md): every delivery on a project with
 * verify steps gets an auto_merges row. `merge = 0` marks one that only verifies (the project or
 * the task does not auto-merge): it ends `verified` on a pass, and a failure goes back to the
 * worker as an auto-merge's does. The rebuild widens the state check; rows copy as merge = 1.
 */
const AUTO_VERIFY_SQL = /* sql */ `
CREATE TABLE auto_merges_v55 (
  id TEXT PRIMARY KEY, run_id TEXT NOT NULL, task_id TEXT NOT NULL, project_id TEXT NOT NULL,
  ref TEXT NOT NULL, head_sha TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('queued','verifying','waiting_checks','merging','merged','held','superseded','sent_back','verified')),
  request_id TEXT, verification_id TEXT, merge_id TEXT,
  reason TEXT, detail TEXT,
  created_at INTEGER NOT NULL, state_since INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  next TEXT,
  merge INTEGER NOT NULL DEFAULT 1 CHECK (merge IN (0, 1)));
INSERT INTO auto_merges_v55 (id, run_id, task_id, project_id, ref, head_sha, state, request_id, verification_id, merge_id, reason, detail, created_at, state_since, updated_at, next, merge)
  SELECT id, run_id, task_id, project_id, ref, head_sha, state, request_id, verification_id, merge_id, reason, detail, created_at, state_since, updated_at, next, 1 FROM auto_merges;
DROP TABLE auto_merges;
ALTER TABLE auto_merges_v55 RENAME TO auto_merges;
CREATE UNIQUE INDEX auto_merges_live ON auto_merges(run_id) WHERE state IN ('queued','verifying','waiting_checks','merging');
CREATE INDEX auto_merges_merge ON auto_merges(merge_id);
`;

/**
 * Migration 59 (docs/notes/2026-11-08-unattended-loops-answer-4y.md): the review-gate validator.
 * One row per validator round (`j<N>`): the gate, the away it ran under (rounds count per away),
 * the head it judged, its state, the parsed verdict, why it failed, held or only advised, its
 * spend and the report on disk; and the approvals channel `validator` for the gates it passed.
 */
const GATE_VALIDATIONS_SQL = /* sql */ `
CREATE TABLE gate_validations (
  id TEXT PRIMARY KEY, gate_id TEXT NOT NULL, run_id TEXT NOT NULL, task_id TEXT NOT NULL, stage TEXT NOT NULL,
  away_since INTEGER NOT NULL, head TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('running','passed','changes','held','failed','advised')),
  verdict_json TEXT, reason TEXT, cost_usd REAL, waited_ms INTEGER NOT NULL, report_path TEXT,
  started_at INTEGER NOT NULL, ended_at INTEGER);
CREATE INDEX gate_validations_gate ON gate_validations(gate_id);
CREATE INDEX gate_validations_rounds ON gate_validations(task_id, stage, away_since);
CREATE TABLE approvals_v59 (
  id TEXT PRIMARY KEY, task_id TEXT NOT NULL, pr_url TEXT NOT NULL, head_sha TEXT NOT NULL,
  channel TEXT NOT NULL CHECK (channel IN ('claude-ask','claude-chat','pi-confirm','cli-tty','board','page','yolo','autonomous','validator')),
  actor TEXT NOT NULL, action TEXT NOT NULL DEFAULT 'merge',
  allow_red_check TEXT, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
  consumed_at INTEGER);
INSERT INTO approvals_v59 (id, task_id, pr_url, head_sha, channel, actor, action, allow_red_check, created_at, expires_at, consumed_at)
  SELECT id, task_id, pr_url, head_sha, channel, actor, action, allow_red_check, created_at, expires_at, consumed_at FROM approvals;
DROP TABLE approvals;
ALTER TABLE approvals_v59 RENAME TO approvals;
CREATE INDEX approvals_open ON approvals(task_id) WHERE consumed_at IS NULL;
`;

/**
 * Migration 60 (docs/notes/2026-11-08-merge-sensitive-prs-rr.md): a validator round may judge a
 * delivered PR before it merges (stage 'merge', no gate, the PR in `ref`), so `gate_id` is
 * nullable; and `approvals` takes the channel `away-validator`, the record such a pass leaves.
 */
const AWAY_MERGES_SQL = /* sql */ `
CREATE TABLE gate_validations_v60 (
  id TEXT PRIMARY KEY, gate_id TEXT, run_id TEXT NOT NULL, task_id TEXT NOT NULL, stage TEXT NOT NULL,
  away_since INTEGER NOT NULL, head TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('running','passed','changes','held','failed','advised')),
  verdict_json TEXT, reason TEXT, cost_usd REAL, waited_ms INTEGER NOT NULL, report_path TEXT,
  started_at INTEGER NOT NULL, ended_at INTEGER, ref TEXT);
INSERT INTO gate_validations_v60 (id, gate_id, run_id, task_id, stage, away_since, head, state, verdict_json, reason, cost_usd, waited_ms, report_path, started_at, ended_at)
  SELECT id, gate_id, run_id, task_id, stage, away_since, head, state, verdict_json, reason, cost_usd, waited_ms, report_path, started_at, ended_at FROM gate_validations;
DROP TABLE gate_validations;
ALTER TABLE gate_validations_v60 RENAME TO gate_validations;
CREATE INDEX gate_validations_gate ON gate_validations(gate_id);
CREATE INDEX gate_validations_rounds ON gate_validations(task_id, stage, away_since);
CREATE TABLE approvals_v60 (
  id TEXT PRIMARY KEY, task_id TEXT NOT NULL, pr_url TEXT NOT NULL, head_sha TEXT NOT NULL,
  channel TEXT NOT NULL CHECK (channel IN ('claude-ask','claude-chat','pi-confirm','cli-tty','board','page','yolo','autonomous','validator','away-validator')),
  actor TEXT NOT NULL, action TEXT NOT NULL DEFAULT 'merge',
  allow_red_check TEXT, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
  consumed_at INTEGER);
INSERT INTO approvals_v60 (id, task_id, pr_url, head_sha, channel, actor, action, allow_red_check, created_at, expires_at, consumed_at)
  SELECT id, task_id, pr_url, head_sha, channel, actor, action, allow_red_check, created_at, expires_at, consumed_at FROM approvals;
DROP TABLE approvals;
ALTER TABLE approvals_v60 RENAME TO approvals;
CREATE INDEX approvals_open ON approvals(task_id) WHERE consumed_at IS NULL;
`;

/** A permission prompt that held a worker, and what became of it (docs/notes/2026-11-08-keep-workers-off-pp.md). */
const PROMPT_EPISODES_SQL = /* sql */ `
CREATE TABLE prompt_episodes (
  id INTEGER PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id),
  item_id TEXT,
  held_tool TEXT,
  prompt TEXT NOT NULL,
  opened_at INTEGER NOT NULL,
  outcome TEXT NOT NULL DEFAULT 'pending' CHECK (outcome IN ('pending','answered','denied','void')),
  decided_at INTEGER,
  via TEXT,
  steer_id TEXT);
CREATE INDEX prompt_episodes_run ON prompt_episodes(run_id, opened_at);
`;

/**
 * Fan-out stages (docs/notes/2026-11-28-phase-fan-out-p9.md): a review panel's rounds, its lenses
 * (one read-only call each, under a job lease of kind panel) and the merged findings the builder
 * answers. job_leases is rebuilt to let its kind be panel (SQLite cannot alter a CHECK); ids are kept,
 * so job_procs still points at its lease.
 */
const PANEL_SQL = /* sql */ `
CREATE TABLE job_leases_panel (
  id INTEGER PRIMARY KEY, pool TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('verify','panel')), job_id TEXT NOT NULL,
  task_id TEXT, granted_at INTEGER NOT NULL, released_at INTEGER, released_by TEXT,
  proc_pid INTEGER, proc_start INTEGER, proc_exe TEXT);
INSERT INTO job_leases_panel SELECT id, pool, kind, job_id, task_id, granted_at, released_at, released_by, proc_pid, proc_start, proc_exe FROM job_leases;
DROP TABLE job_leases;
ALTER TABLE job_leases_panel RENAME TO job_leases;
CREATE UNIQUE INDEX job_one_live ON job_leases(pool, kind, job_id) WHERE released_at IS NULL;
CREATE INDEX job_live ON job_leases(pool) WHERE released_at IS NULL;
CREATE TABLE panel_rounds (
  id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id), task_id TEXT NOT NULL, stage TEXT NOT NULL,
  round_no INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('queued','running','settled','cancelled')),
  head_sha TEXT, base_sha TEXT, diff_stat TEXT, dir TEXT, note TEXT, created_at INTEGER NOT NULL, settled_at INTEGER,
  UNIQUE (run_id, stage, round_no));
CREATE INDEX panel_rounds_open ON panel_rounds(state) WHERE state IN ('queued','running');
CREATE TABLE panel_lenses (
  round_id TEXT NOT NULL REFERENCES panel_rounds(id), lens TEXT NOT NULL, is_lead INTEGER NOT NULL, def TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('queued','running','done','failed','cancelled')),
  attempts INTEGER NOT NULL DEFAULT 0, reason TEXT, findings TEXT, notes TEXT, cost_usd REAL, started_at INTEGER, ended_at INTEGER,
  PRIMARY KEY (round_id, lens));
CREATE TABLE panel_findings (
  round_id TEXT NOT NULL REFERENCES panel_rounds(id), id TEXT NOT NULL, lenses TEXT NOT NULL, file TEXT NOT NULL, line INTEGER,
  severity TEXT NOT NULL CHECK (severity IN ('blocker','major','minor')), finding TEXT NOT NULL, evidence TEXT NOT NULL,
  answer TEXT CHECK (answer IN ('fixed','not-a-problem')), why TEXT, answered_at INTEGER,
  PRIMARY KEY (round_id, id));
`;

/**
 * Verifier stages (docs/notes/2026-11-28-phase-adversarial-verifi-7e.md): a round per entry into a verifier
 * stage, its claims (frozen from the brief, then judged) as JSON, since they are only ever read whole; and the
 * builder's session parked while a fresh verifier works, resumed when the run leaves the stage.
 */
const CLAIMS_SQL = /* sql */ `
ALTER TABLE runs ADD COLUMN parked_session TEXT;
CREATE TABLE claim_rounds (
  id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id), task_id TEXT NOT NULL, stage TEXT NOT NULL,
  round_no INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('open','passed','failed','untested','cancelled')),
  head_sha TEXT, tree_sha TEXT, claims TEXT NOT NULL, note TEXT, created_at INTEGER NOT NULL, settled_at INTEGER,
  UNIQUE (run_id, stage, round_no));
CREATE INDEX claim_rounds_task ON claim_rounds(task_id, created_at);
`;

/**
 * Parallel plan phases (docs/notes/2026-11-29-phase-parallel-plan-8v.md): a
 * phase's `touches:` globs (JSON array; NULL: not declared, never checked) and,
 * on a plan a design handed in, the design task's own (`source_touches`). Two
 * phases of one plan whose touches overlap never run at once.
 */
const PLAN_TOUCHES_SQL = /* sql */ `
ALTER TABLE plan_phases ADD COLUMN touches TEXT;
ALTER TABLE plans ADD COLUMN source_touches TEXT;
`;

/**
 * Design panels (docs/notes/2026-11-29-phase-a-design-9b.md): a round that reads a design rather than a change
 * keeps what it read (the daemon's copy of the page and spec, and their digest, as JSON), and the review gate its
 * answers opened; each finding keeps the automated check a lens says would catch it next time.
 */
const DESIGN_PANEL_SQL = /* sql */ `
ALTER TABLE panel_rounds ADD COLUMN design TEXT;
ALTER TABLE panel_rounds ADD COLUMN gate_id TEXT;
ALTER TABLE panel_findings ADD COLUMN next_check TEXT;
`;

/**
 * Migration 78, review pages open only while you are at the Mac (docs/notes/2026-11-30-open-review-pages-q5.md):
 * `gates.open_state` takes `deferred`. Its CHECK is on the column alone, so the column is swapped
 * (add, copy, drop, rename) instead of rebuilding `gates`, which other tables reference.
 */
const GATE_DEFERRED_SQL = /* sql */ `
ALTER TABLE gates ADD COLUMN open_state_v78 TEXT CHECK (open_state_v78 IN ('pending','opening','opened','failed','off','skipped','deferred'));
UPDATE gates SET open_state_v78 = open_state;
ALTER TABLE gates DROP COLUMN open_state;
ALTER TABLE gates RENAME COLUMN open_state_v78 TO open_state;
`;

/**
 * Migration 79, typed chat answers (docs/notes/2026-11-30-accept-the-user-bk.md): the one item a
 * Claude leader session last printed with `flowryn chat-question`, so the user's next prompt can
 * answer it by typing "pass" or "changes: <text>". One row per session; a newer one replaces it.
 */
const CHAT_PENDING_SQL = /* sql */ `
CREATE TABLE chat_pending (
  session_id TEXT PRIMARY KEY, item TEXT NOT NULL, question_hash TEXT NOT NULL, created_at INTEGER NOT NULL);
`;

/**
 * Migration 80, shared red checks (docs/notes/2026-12-05-a-red-check-uq.md): `check_failures` keeps each red
 * check's failure signature, one row per PR (its URL) or project main ('main') and check, replaced as it is read
 * again; `shared_failures` is a signature seen on main or on two PRs that do not touch it, once while it is open,
 * with its fix task; `shared_failure_holds` the runs held for one until its fix lands.
 */
const SHARED_FAILURES_SQL = /* sql */ `
CREATE TABLE check_failures (
  source TEXT NOT NULL,
  check_name TEXT NOT NULL,
  project_id TEXT NOT NULL,
  run_id TEXT,
  head_sha TEXT NOT NULL,
  failure_key TEXT NOT NULL,
  lines TEXT NOT NULL,
  touched INTEGER NOT NULL DEFAULT 0,
  seen_at INTEGER NOT NULL,
  PRIMARY KEY (source, check_name)
);
CREATE INDEX check_failures_key ON check_failures (project_id, failure_key);
CREATE TABLE shared_failures (
  id INTEGER PRIMARY KEY,
  project_id TEXT NOT NULL,
  check_name TEXT NOT NULL,
  failure_key TEXT NOT NULL,
  lines TEXT NOT NULL,
  first_seen INTEGER NOT NULL,
  fix_task TEXT,
  on_main INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open','fixed')),
  fixed_at INTEGER,
  fixed_by TEXT
);
CREATE UNIQUE INDEX shared_failures_open ON shared_failures (project_id, failure_key) WHERE state = 'open';
CREATE TABLE shared_failure_holds (
  failure_id INTEGER NOT NULL REFERENCES shared_failures(id),
  run_id TEXT NOT NULL,
  held_at INTEGER NOT NULL,
  released_at INTEGER,
  PRIMARY KEY (failure_id, run_id)
);
`;

/**
 * Migration 81, away brings unattended mode (docs/notes/2026-12-08-away-brings-unattended-et.md): a grant the
 * user's standing consent started for an away (followConsent), so it ends with that away and is never offered for renewal.
 */
const UNATTENDED_CONSENT_SQL = /* sql */ `
ALTER TABLE autonomy_grants ADD COLUMN from_consent INTEGER NOT NULL DEFAULT 0;
`;

/**
 * Migration 82, a PR merges as tested (docs/notes/2026-12-09-a-pr-merges-as.md): an auto-merge whose PR's last green
 * run tested an older main waits in `merge_checking` while the merge check runs on its merge with today's main:
 * the merge commit (check_head), the main it was built on (check_main), and its verify request and verification.
 * The rebuild widens the state check, and the live index counts the new state as live.
 */
const MERGE_CHECK_SQL = /* sql */ `
CREATE TABLE auto_merges_v82 (
  id TEXT PRIMARY KEY, run_id TEXT NOT NULL, task_id TEXT NOT NULL, project_id TEXT NOT NULL,
  ref TEXT NOT NULL, head_sha TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('queued','verifying','waiting_checks','merge_checking','merging','merged','held','superseded','sent_back','verified')),
  request_id TEXT, verification_id TEXT, merge_id TEXT,
  reason TEXT, detail TEXT,
  created_at INTEGER NOT NULL, state_since INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  next TEXT,
  merge INTEGER NOT NULL DEFAULT 1 CHECK (merge IN (0, 1)),
  check_head TEXT, check_main TEXT, check_request TEXT, check_verification TEXT);
INSERT INTO auto_merges_v82 (id, run_id, task_id, project_id, ref, head_sha, state, request_id, verification_id, merge_id, reason, detail, created_at, state_since, updated_at, next, merge)
  SELECT id, run_id, task_id, project_id, ref, head_sha, state, request_id, verification_id, merge_id, reason, detail, created_at, state_since, updated_at, next, merge FROM auto_merges;
DROP TABLE auto_merges;
ALTER TABLE auto_merges_v82 RENAME TO auto_merges;
CREATE UNIQUE INDEX auto_merges_live ON auto_merges(run_id) WHERE state IN ('queued','verifying','waiting_checks','merge_checking','merging');
CREATE INDEX auto_merges_merge ON auto_merges(merge_id);
`;

/**
 * Lookups of events by kind ("the latest X", "count of X for this merge") scanned the whole
 * log, which froze the daemon for minutes on a large database. events_kind serves kind-only
 * lookups; events_run_kind keeps "this run's events of kind X" on a per-run seek, because with
 * events_kind alone and no statistics SQLite picks events_kind for those and reads every row
 * of a common kind. events_run stays for run-ordered reads. docs/notes/2026-12-15-the-daemon-stops-uw.md
 */
const EVENTS_KIND_INDEX_SQL = /* sql */ `
CREATE INDEX events_kind ON events(kind, seq);
CREATE INDEX events_run_kind ON events(run_id, kind, seq);
`;

/**
 * Migration 84, review posts (docs/notes/2026-12-16-flowryn-groups-ready-54.md): what the delivery watcher read of
 * each PR waiting for the user's review that the run's PR evidence does not hold: its author, the PRs its
 * description depends on, its go.mod pins and the open PRs they resolve to (pinned_prs, matched every pass, so a
 * PR that becomes ready later is still found), and who owns its changed files by CODEOWNERS. Read again when the
 * head or the description changes; a row goes when its run is no longer ready.
 *
 * ticket_priority: each waiting post's Jira tickets' priority (jira-axi, read again after an hour), or why it
 * could not be read. review_posted: a post the user put in #reviews (`flowryn reviews posted`), with the PR set it
 * had then; the post is out of the queue while its PR set is the same. review_github_prs: the user's open PRs in
 * their orgs that GitHub's search found and no live Flowryn run holds (task_id: the task that delivered it, if
 * one did), with the PR evidence a run would have (null for a draft, which is only counted). review_facts rows
 * of such PRs have no task or run.
 */
const REVIEW_FACTS_SQL = /* sql */ `
CREATE TABLE review_facts (
  pr_url TEXT PRIMARY KEY, task_id TEXT, run_id TEXT,
  head_sha TEXT NOT NULL, body_hash TEXT NOT NULL, author TEXT,
  depends_on TEXT NOT NULL, pins TEXT NOT NULL, pinned_prs TEXT NOT NULL,
  owners TEXT NOT NULL, owners_note TEXT,
  read_at INTEGER NOT NULL);
CREATE INDEX review_facts_run ON review_facts(run_id);
CREATE TABLE ticket_priority (
  key TEXT PRIMARY KEY, priority TEXT, error TEXT, read_at INTEGER NOT NULL);
CREATE TABLE review_posted (
  post_id TEXT PRIMARY KEY, pr_set TEXT NOT NULL, link TEXT NOT NULL,
  posted_by TEXT NOT NULL, posted_at INTEGER NOT NULL);
CREATE TABLE review_github_prs (
  pr_url TEXT PRIMARY KEY, task_id TEXT, title TEXT NOT NULL, tickets TEXT NOT NULL,
  draft INTEGER NOT NULL, changes_requested INTEGER NOT NULL, base_ref TEXT, evidence TEXT,
  created_at INTEGER NOT NULL, read_at INTEGER NOT NULL);
`;

/**
 * Migration 85: a panel round's members by role (docs/notes/2026-12-16-review-panel-findings-sg.md): a reviewer,
 * the lead that joins findings, or the checker that tries to disprove the serious ones. One column replaces the
 * lead flag, so no reviewer filter has to know about the checker.
 */
const PANEL_CHECKER_SQL = /* sql */ `
ALTER TABLE panel_lenses ADD COLUMN role TEXT NOT NULL DEFAULT 'reviewer' CHECK (role IN ('reviewer','lead','checker'));
UPDATE panel_lenses SET role = 'lead' WHERE is_lead = 1;
ALTER TABLE panel_lenses DROP COLUMN is_lead;
`;

/**
 * Migration 86 (docs/notes/2026-12-17-the-daemon-never-3f.md): the verify queue's requests by the verification they
 * started or followed, then state and place in line. The waits pass asks, per running verification, whether a started
 * request of it is ahead of the first in line; with only verify_queue(verification_id) SQLite walked every started
 * request by verify_queue_order instead, which on 20,000 started rows held the daemon 14-28 s a pass. This index
 * replaces verify_queue_verification, whose one column it starts with.
 */
const VERIFY_QUEUE_FOLLOWS_SQL = /* sql */ `
DROP INDEX verify_queue_verification;
CREATE INDEX verify_queue_follows ON verify_queue(verification_id, state, rank, requested_at);
`;

/**
 * Migration 87 (docs/notes/2026-12-23-review-panels-run-hs.md): a review lens whose `when_changed` globs match no file
 * the change touched is recorded `skipped`, with why in its reason. SQLite cannot widen a CHECK in place, so the table is
 * rebuilt with the same columns, key and rows; nothing references it.
 */
const PANEL_LENS_SKIPPED_SQL = /* sql */ `
CREATE TABLE panel_lenses_skipped (
  round_id TEXT NOT NULL REFERENCES panel_rounds(id), lens TEXT NOT NULL, def TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('queued','running','done','failed','cancelled','skipped')),
  attempts INTEGER NOT NULL DEFAULT 0, reason TEXT, findings TEXT, notes TEXT, cost_usd REAL, started_at INTEGER, ended_at INTEGER,
  role TEXT NOT NULL DEFAULT 'reviewer' CHECK (role IN ('reviewer','lead','checker')),
  PRIMARY KEY (round_id, lens));
INSERT INTO panel_lenses_skipped (round_id, lens, def, state, attempts, reason, findings, notes, cost_usd, started_at, ended_at, role)
  SELECT round_id, lens, def, state, attempts, reason, findings, notes, cost_usd, started_at, ended_at, role FROM panel_lenses ORDER BY rowid;
DROP TABLE panel_lenses;
ALTER TABLE panel_lenses_skipped RENAME TO panel_lenses;
`;

/**
 * The ledger of Signal fixes filed (docs/notes/2026-12-29-signal-s-fixable-yy.md): one row per package
 * upgrade a filed ship makes, keyed by repository, ecosystem and package with the target version. A
 * dropped or failed task keeps its row: it is the "do not file this version again" record.
 */
const SIGNAL_FIXES_SQL = /* sql */ `
CREATE TABLE signal_fixes (
  id INTEGER PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  fix_key TEXT NOT NULL,
  package TEXT NOT NULL,
  to_version TEXT NOT NULL,
  from_version TEXT NOT NULL,
  advisories TEXT NOT NULL,
  severity TEXT NOT NULL,
  major INTEGER NOT NULL,
  signal_group TEXT NOT NULL,
  task_id TEXT NOT NULL,
  filed_at INTEGER NOT NULL,
  UNIQUE (fix_key, to_version));
CREATE INDEX signal_fixes_filed ON signal_fixes(filed_at);
CREATE INDEX signal_fixes_task ON signal_fixes(task_id);
`;

/**
 * Migration 89 (docs/notes/2026-12-29-the-daemon-reads-2a.md): the manual verify router (src/verify/route.ts,
 * every auto-merge pass) reads verifications finished since its mark, ordered by finished_at. Without this
 * index that read scanned the whole table, pausing the daemon 0.5 to 4 s per pass on a 61 MB table.
 */
const VERIFICATIONS_FINISHED_INDEX_SQL = /* sql */ `
CREATE INDEX verifications_finished ON verifications(finished_at);
`;

/**
 * Migration 90, the maintainability scout's opt-in (docs/notes/2026-12-01-a-weekly-maintainability-45.md):
 * off by default; on, by origin remote, for slidehq/signal and every repository under github.com/thapr0digy
 * (the user's rule of 2026-12-29), in the https, scp and ssh forms `project add` stores.
 */
const MAINTAINABILITY_OPT_IN_SQL = /* sql */ `
ALTER TABLE projects ADD COLUMN maintainability_scout INTEGER NOT NULL DEFAULT 0 CHECK (maintainability_scout IN (0, 1));
UPDATE projects SET maintainability_scout = 1
 WHERE lower(rtrim(repo_url, '/')) IN (
         'https://github.com/slidehq/signal', 'https://github.com/slidehq/signal.git',
         'git@github.com:slidehq/signal', 'git@github.com:slidehq/signal.git',
         'ssh://git@github.com/slidehq/signal', 'ssh://git@github.com/slidehq/signal.git')
    OR lower(repo_url) LIKE 'https://github.com/thapr0digy/_%'
    OR lower(repo_url) LIKE 'git@github.com:thapr0digy/_%'
    OR lower(repo_url) LIKE 'ssh://git@github.com/thapr0digy/_%';
`;

export const MIGRATIONS: readonly Migration[] = [
  { version: 1, name: "init", sql: INIT_SQL },
  { version: 2, name: "runtime", sql: RUNTIME_SQL },
  { version: 3, name: "leader", sql: LEADER_SQL },
  { version: 4, name: "delivery", sql: DELIVERY_SQL },
  { version: 5, name: "workflows", sql: WORKFLOW_SQL },
  { version: 6, name: "decisions", sql: DECISIONS_SQL },
  { version: 7, name: "import", sql: IMPORT_SQL },
  { version: 8, name: "steer-seen", sql: STEER_SEEN_SQL },
  { version: 9, name: "legacy-source", sql: LEGACY_SOURCE_SQL },
  { version: 10, name: "steer-urgent", sql: STEER_URGENT_SQL },
  { version: 11, name: "gate-questions", sql: GATE_QUESTIONS_SQL },
  { version: 12, name: "gate-comment", sql: GATE_COMMENT_SQL },
  { version: 13, name: "attempt-waiver", sql: ATTEMPT_WAIVER_SQL },
  { version: 14, name: "steer-end-turn", sql: STEER_END_TURN_SQL },
  { version: 15, name: "item-full-line", sql: ITEM_FULL_LINE_SQL },
  { version: 16, name: "verifications", sql: VERIFICATIONS_SQL },
  { version: 17, name: "chat-grants", sql: CHAT_GRANTS_SQL, rebuildsReferencedTable: true },
  { version: 18, name: "gate-browser-open", sql: GATE_BROWSER_OPEN_SQL },
  { version: 19, name: "leader-repin", sql: LEADER_REPIN_SQL },
  { version: 20, name: "gate-channel", sql: GATE_CHANNEL_SQL },
  { version: 21, name: "job-leases", sql: JOB_LEASES_SQL },
  { version: 22, name: "explanations", sql: EXPLANATIONS_SQL },
  { version: 23, name: "contract-revision", sql: CONTRACT_REVISION_SQL },
  { version: 24, name: "verify-policy", sql: VERIFY_POLICY_SQL },
  { version: 25, name: "operations", sql: OPERATIONS_SQL },
  { version: 26, name: "drops", sql: DROPS_SQL, rebuildsReferencedTable: true },
  { version: 27, name: "merge-local-green", sql: MERGE_LOCAL_GREEN_SQL },
  { version: 28, name: "info-items-close", sql: INFO_ITEMS_CLOSE_SQL },
  { version: 29, name: "verify-queue", sql: VERIFY_QUEUE_SQL },
  { version: 30, name: "accounts", sql: ACCOUNTS_SQL },
  { version: 31, name: "migration-names", sql: SCHEMA_MIGRATIONS_SQL },
  { version: 32, name: "job-procs", sql: JOB_PROCS_SQL },
  { version: 33, name: "pr-feedback", sql: PR_FEEDBACK_SQL },
  { version: 34, name: "auto-merges", sql: AUTO_MERGES_SQL },
  { version: 35, name: "leader-scopes", sql: LEADER_SCOPES_SQL },
  { version: 36, name: "grant-held", sql: GRANT_HELD_SQL },
  { version: 37, name: "artifact-carried-from", sql: ARTIFACT_CARRIED_FROM_SQL },
  { version: 38, name: "model-choice", sql: MODEL_CHOICE_SQL },
  { version: 39, name: "review-chat", sql: REVIEW_CHAT_SQL },
  { version: 40, name: "review-revival", sql: REVIEW_REVIVAL_SQL },
  { version: 41, name: "watches", sql: WATCHES_SQL },
  { version: 42, name: "learnings", sql: LEARNINGS_SQL },
  { version: 43, name: "human-waits", sql: HUMAN_WAITS_SQL },
  { version: 44, name: "base-branch", sql: BASE_BRANCH_SQL },
  { version: 45, name: "stacked-plans", sql: STACKED_PLANS_SQL },
  { version: 46, name: "page-channel", sql: PAGE_CHANNEL_SQL, rebuildsReferencedTable: true },
  { version: 47, name: "asks", sql: ASKS_SQL },
  { version: 48, name: "landing-queue", sql: LANDING_QUEUE_SQL },
  { version: 49, name: "reserved-class", sql: RESERVED_CLASS_SQL },
  { version: 50, name: "notes-projects", sql: NOTES_PROJECTS_SQL },
  { version: 51, name: "worktree-lease", sql: WORKTREE_LEASE_SQL },
  { version: 52, name: "rich-briefs", sql: RICH_BRIEFS_SQL },
  { version: 53, name: "page-pass-key", sql: PAGE_PASS_KEY_SQL },
  { version: 54, name: "autonomy", sql: AUTONOMY_SQL, rebuildsReferencedTable: true },
  { version: 55, name: "auto-verify", sql: AUTO_VERIFY_SQL },
  { version: 56, name: "waits", sql: WAITS_SQL },
  { version: 57, name: "landing-train", sql: LANDING_TRAIN_SQL },
  { version: 58, name: "verify-wait", sql: VERIFY_WAIT_SQL },
  { version: 59, name: "gate-validations", sql: GATE_VALIDATIONS_SQL, rebuildsReferencedTable: true },
  { version: 60, name: "away-merges", sql: AWAY_MERGES_SQL, rebuildsReferencedTable: true },
  { version: 61, name: "prompt-episodes", sql: PROMPT_EPISODES_SQL },
  { version: 62, name: "decisions-nm-record", sql: NM_RECORD_SQL },
  { version: 63, name: "decisions-option-costs", sql: OPTION_COSTS_SQL },
  { version: 64, name: "landing-batches", sql: LANDING_BATCHES_SQL },
  { version: 65, name: "batch-fix", sql: BATCH_FIX_SQL },
  { version: 66, name: "flaky-tests", sql: FLAKY_TESTS_SQL },
  { version: 67, name: "project-removed", sql: PROJECT_REMOVED_SQL },
  { version: 68, name: "lesson-correction", sql: LESSON_CORRECTION_SQL },
  { version: 69, name: "evidence-gates", sql: EVIDENCE_GATES_SQL, rebuildsReferencedTable: true },
  { version: 70, name: "batch-split", sql: BATCH_SPLIT_SQL },
  { version: 71, name: "verify-reuse", sql: VERIFY_REUSE_SQL },
  { version: 72, name: "run-hold", sql: RUN_HOLD_SQL },
  { version: 73, name: "panel", sql: PANEL_SQL, rebuildsReferencedTable: true },
  { version: 74, name: "claims", sql: CLAIMS_SQL },
  { version: 75, name: "plan-touches", sql: PLAN_TOUCHES_SQL },
  { version: 76, name: "design-panel", sql: DESIGN_PANEL_SQL },
  { version: 77, name: "verify-build", sql: VERIFY_BUILD_SQL },
  { version: 78, name: "gate-deferred", sql: GATE_DEFERRED_SQL },
  { version: 79, name: "chat-pending", sql: CHAT_PENDING_SQL },
  { version: 80, name: "shared-failures", sql: SHARED_FAILURES_SQL },
  { version: 81, name: "unattended-consent", sql: UNATTENDED_CONSENT_SQL },
  { version: 82, name: "merge-check", sql: MERGE_CHECK_SQL },
  { version: 83, name: "events-kind-index", sql: EVENTS_KIND_INDEX_SQL },
  { version: 84, name: "review-facts", sql: REVIEW_FACTS_SQL },
  { version: 85, name: "panel-checker", sql: PANEL_CHECKER_SQL },
  { version: 86, name: "verify-queue-follows", sql: VERIFY_QUEUE_FOLLOWS_SQL },
  { version: 87, name: "panel-lens-skipped", sql: PANEL_LENS_SKIPPED_SQL },
  { version: 88, name: "signal-fixes", sql: SIGNAL_FIXES_SQL },
  { version: 89, name: "verifications-finished-index", sql: VERIFICATIONS_FINISHED_INDEX_SQL },
  { version: 90, name: "maintainability-opt-in", sql: MAINTAINABILITY_OPT_IN_SQL },
];

export const LATEST_SCHEMA_VERSION = MIGRATIONS[MIGRATIONS.length - 1]!.version;
