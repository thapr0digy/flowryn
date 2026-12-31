# A ship worker waiting on CI ends its turn and is woken only by a result

- Status: partial
- Open: a no-mistakes ship still drives its pipeline in the foreground while the pipeline's `ci` step waits on CI (a `--wait 4m` call every 4 minutes, with the cache kept warm). Letting it end its turn there needs a wake when the pipeline parks or ends, which nothing sends yet. Not yet seen live.
- Config: `[upkeep] send_back_red`

The 2026-12-18 transcript analysis counted 84 ship-stage Bash loops that polled `gh-axi pr checks` or `pr view`, and more that slept before `deliver`. Each poll is a response that re-reads about 150k tokens of context to learn "still running". Plain code and fixed text; no model.

## The ship text

`deliveryLines` (`src/harness/contract-text.ts`), which is the last stage's text in the task file, now says for both PR modes:

- direct-PR: "Finished, once the PR is open (not when its checks finish): $FLOWRYN_BIN deliver --pr <url>". `deliver` never needed green checks.
- after `deliver` (`AFTER_PR_DELIVERY_LINE`): "Then end your turn. Never wait on its checks, reviews or merge (no gh-axi checks polls, sleep or background watcher): Flowryn watches the PR and sends you back on a red check, review feedback or a conflict."

local-only and scouts are unchanged: they have no PR to wait on. The worker contract (system prompt) is unchanged, so its token budget and `CONTRACT_REVISIONS` stay as they were.

## What wakes the worker

After `deliver` the worker's slot is freed and the scheduler retires it. A send-back (`sendBack`, `src/lifecycle/send-back.ts`) brings it back in its stored session, with the send-back text as the stage note. Each actionable result the delivery watcher already reads now has one:

| Result | Send-back text starts | Switch |
|---|---|---|
| Checks finished with a red one of the PR's own | "Your PR <url> has failing checks at <head>: <names>." | `[upkeep] send_back_red` (new, default on) |
| PR conflicts with its base | "Your PR <url> conflicts with <base>: ..." | `[upkeep] nudge_conflicts` |
| Review or comment | the review steer (src/reconcile/reviews.ts) | `[upkeep] steer_reviews` |
| Merge gate sent back (`gate changes`, `decline`) | the leader's or user's words | none |

A pending check, a pending check beside a red one, a green read and a green PR not yet merged send nothing back.

## The red send-back

`sendRedBack` (`src/reconcile/delivery.ts`) runs in `applyPrObservation` after the rules that already own a red read: main's shared failure holds the PR, two strikes holds it, and a held run waits for its release. Then, with `send_back_red` on:

- If any check is still pending, the worker is not sent back: it hears once, with the whole result. The red read is the leader's `checks_red` item meanwhile, so a check that never finishes (an environment approval, a workflow that never reports) does not silence the PR. The watcher reads a red summary with a pending check again on its next poll instead of treating it as settled for 5 polls (`checksOf`, `src/watch/delivery.ts`), so the send-back follows the last check within one poll.
- If a red check GitHub never started (billing) is among them, there is nothing for the worker to fix: the `checks_red` item goes to the leader as before.
- If the PR's head is not the delivered head (someone else pushed and it was not carried) or the PR is a draft, the worker is not sent back to a head it does not have: the red read is the leader's `checks_red` item.
- Otherwise the ship is sent back with a `run.red_sent_back` event (`pr`, `head`, `red`) and a `checks_sent_back` P1 info line (none when the send-back is held at the task's cost cap, docs/notes/2026-12-31-a-task-past-q7.md), and the leader's open `checks_red` item, if any, is resolved. The text names the checks and links the PR, never log lines, so no secret in a log reaches the steer.
- Once per head. If the worker delivers the same head again (it reported the failure as not its change's, as the text tells it), the red read goes to the leader as a `checks_red` item, so a waiver (`merge --allow-red`) still works. A second head failing the same way is held by two strikes as before.

With `send_back_red = false` a red read is the leader's `checks_red` item, as before this change. The tests of the waiver flows (`test/integration/allow-red.test.ts`, `chat-approvals.test.ts`) run with it off, because a waived PR must stay delivered.

## The background hold

The background hold (docs/notes/2026-11-27-a-worker-cannot-w5.md) keeps a turn open only while the run is `running` with its stage active (`waitBesidesOwnJobs`). A delivered run is `ready` and a running pipeline is `validating`, so a background CI watcher never traps the worker after `deliver`; its turn ends. Before `deliver`, the text no longer gives a reason to start one.

## Tests

- `test/unit/shared-failures.test.ts` "the red send-back": a red check with another pending sends nothing back but raises `checks_red`, then one send-back once all have finished resolves it; a moved head or a draft is the leader's `checks_red`; pending-only and green send nothing; the same head delivered again goes to the leader; a second head failing the same way is held by two strikes; a held run is not sent back; switched off, a red read is `checks_red`. Through the watcher and the fake GitHub: a red read with a pending check is read again one poll later and sends the ship back once.
- `test/unit/harness.test.ts`: both PR modes end with `AFTER_PR_DELIVERY_LINE`; direct-PR delivers once the PR is open; local-only and scouts do not carry it.
- `test/unit/background-hold.test.ts`: a delivered ship's background `gh-axi pr checks --watch` does not hold its turn end.
- `test/unit/upkeep-sync.test.ts`: the new key's default and switch.
