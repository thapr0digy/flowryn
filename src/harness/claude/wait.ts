/**
 * How long one Claude worker tool call may block (docs/notes/2026-12-14-workers-never-block-pc.md).
 * A worker's prompt cache lives 5 minutes (promptCacheTtl("5m")); a step that blocks longer makes
 * the next one rewrite the whole conversation. Claude Code 2.1.346 moves a foreground Bash call
 * still running at CLAUDE_CODE_AUTO_BACKGROUND_TIMEOUT_MS to the background without stopping it,
 * whatever the call's own timeout, and notifies its end (spike c17). BASH_MAX_TIMEOUT_MS
 * caps a foreground call only at the larger of itself and the default timeout (120 s when unset;
 * spike c18), so it stays unset. Its own module, so the hook's toolkit rule and the contract
 * text quote the same values without loading the adapter.
 */
export const WORKER_WAIT_MS = 270_000;

/**
 * How long one worker reply may spend on its own tool calls, from its request's start, before the next
 * request would find the 5-minute cache gone: the cache less 10 s for the result to reach that request.
 * Claude runs a reply's Bash calls one after another, each capped at WORKER_WAIT_MS but not their sum
 * (spike c18), so the hook's cache-wait rule refuses a call that could carry the reply past this
 * (docs/notes/2026-12-31-a-worker-s-b7.md).
 */
export const CACHE_BUDGET_MS = 290_000;

/** How long Claude lets a Bash call with no timeout run before it moves it to the background (BASH_DEFAULT_TIMEOUT_MS unset; spike c18). */
export const CLAUDE_BASH_DEFAULT_MS = 120_000;

/** The Claude env switch that moves a foreground Bash call to the background at its value (spike c17). */
export const AUTO_BACKGROUND_ENV = "CLAUDE_CODE_AUTO_BACKGROUND_TIMEOUT_MS";

/** no-mistakes' --wait for a Claude worker: it returns on elapsed wait before WORKER_WAIT_MS moves the call. */
export const PIPELINE_WAIT_MINUTES = 4;

/** The pipeline drive call a Claude worker makes, and its Bash timeout (so it is not moved at Claude's 2-minute default). */
export const PIPELINE_DRIVE = `no-mistakes axi run --wait ${PIPELINE_WAIT_MINUTES}m`;
export const PIPELINE_TIMEOUT = `Bash timeout ${WORKER_WAIT_MS}`;
