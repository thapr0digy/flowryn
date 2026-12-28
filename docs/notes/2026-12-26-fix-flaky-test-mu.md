# A stale review read no longer holds off a thread's resolution for five minutes

- Status: done

In verify v3745 (task a-ship-that-p7) `test/integration/pr-reviews.test.ts` "a thread resolved on GitHub is read through GraphQL and answers its comment" failed under `FLOWRYN_TEST_JOBS=8` after 42 s: about 12 s to deliver, then its 30 s wait for "the thread answered" ran out. It passed 3 of 3 alone (v3750).

## The cause

A product bug that load exposes. The reviewer's comment sends the delivered ship back, and the scheduler then relaunches it: `state` ready → running, `stage_state` done → waiting → active. The next review read is the first to read thread resolution (GraphQL, `reviewThreads`). If a relaunch step lands while that read awaits GitHub, `deliveryTransition` drops it as stale (`run.observation_stale`, transition `review_observation`), as it should. But `watchReviews` (`src/watch/delivery.ts`) had already stamped `threadsReadAt` for the PR, so the next read skipped GraphQL for `REVIEW_THREADS_MIN_GAP_MS` (5 min). The resolution went unrecorded for five minutes in the daemon, and past the test's 30 s wait.

A probe in the test showed the send-back and the relaunch's stale `live_checks` read beside it on a passing run. Plain repetition passed (6 runs side by side); the overlap needs a slow relaunch.

## The fix

`threadsReadAt` is stamped only when the review observation applied. A dropped read recorded nothing, so the next review read asks GitHub again. Applied reads still hold to the five-minute gap.

The feedback read's own gap (`feedbackReadAt`, every `QUIET_READ_POLLS` polls) follows the same rule since stamp-the-review-6a: it was stamped before the observation, so a dropped read still held off the next review read, and the threads re-read with it, for five polls. Both stamps now sit under `observed.applied`. A read that throws after GitHub answered stamps nothing either; the forge backoff spaces the retry.

The integration test no longer expects exactly one GraphQL read: each review read dropped between the send-back and the answer also read GraphQL. It expects 1 + those dropped reads, and no more reads once the thread is answered. No retry, skip or longer timeout.

## Tests

- `test/unit/github-spend.test.ts` "a review read dropped as stale reads the threads' resolution again at the next review read" moves the run's `stage_state` during the GraphQL read. It fails on the old code (no second GraphQL read, the comment left unanswered) and passes with the fix. Since stamp-the-review-6a it also runs a pass with no clock advance right after the dropped read and expects a review read on it; that fails while the feedback stamp sits before the observation.
- `test/integration/pr-reviews.test.ts`: the whole file passed 6 of 6 runs side by side.
