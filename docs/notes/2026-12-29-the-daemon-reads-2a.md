# The daemon reads verifications by finished_at through an index

- Status: done

While the Herdr panel looked frozen (2026-12-29), a scout found the manual verify router (`routeManualVerifies`, `src/verify/route.ts`) read the whole verifications table on every auto-merge pass: its query filters `finished_at >= mark` and orders by `finished_at`, and no index covered that column. On the live 61 MB table each read paused the daemon 0.5 to 4 s, long enough for panel and CLI calls to time out under load.

Migration 89 (`verifications-finished-index`) adds `verifications_finished ON verifications(finished_at)`. The query is unchanged: its `state` filter is an `OR`, so a composite led by `state` would not serve it, while `finished_at` is a top-level range term the index seeks and returns in order. The plan goes from `SCAN verifications` to `SEARCH verifications USING INDEX verifications_finished (finished_at>?)`.

`test/unit/verify-route.test.ts` ("its read of verifications finished since the mark seeks verifications_finished") captures the statement `routeManualVerifies` really runs and checks its EXPLAIN QUERY PLAN, so an edit to the query is still guarded, and the check holds under load where a timing would not.

Not changed: the router's `NOT EXISTS` on `auto_merges.verification_id` still scans that small table per matched row, and old verification rows are not pruned (both out of scope).
