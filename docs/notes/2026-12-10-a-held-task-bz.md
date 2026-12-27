# Red PR checks: one item per head, none while held

- Status: done
- Open: not yet seen live

On 2026-12-10 an appsec-signal task was held (`flowryn hold … --until "task:signal-builds-with-7i lands"`) because its lint was red on govulncheck until a Go upgrade landed. Its head did not change, yet Flowryn raised five "PR checks failed at 9c6c85fa … lint" items in seven minutes: the leader dismissed each one, and the next delivery-watcher pass raised it again. Each blocked the leader's Stop hook. The raise only looked for an *open* item, so a dismissed one counted as none.

## The rule

`applyPrObservation` in `src/reconcile/delivery.ts`, on a red read of a ready run's PR, after the shared-failure check (docs/notes/2026-12-05-a-red-check-uq.md):

- **Held: no item.** A run held by anyone but the shared-failure rule raises no `checks_red` item. A shared-failure hold still raises one for a red check of the PR's own, which nothing else would tell the leader. `flowryn hold` (`holdRun`, `src/lifecycle/hold.ts`) resolves an open `checks_red` item with `run.held`, beside `worker_idle` and `worker_stalled`.
- **The key.** A raise is keyed by its `pr.checks_red` event's payload, `{ pr, head, red }`. The last raise is the newest `checks_red` item of the run raised after its newest `run.released` or `pr.checks_green` event.
- **Nothing new: nothing raised.** If that item is still open (or presented) or was dismissed, for the same head, and no check outside its `red` set fails now, the pass does nothing: no event, no item. A set that only shrank (a re-run went green) is not news.
- **Otherwise one new item.** A new head, or a check failing that was not in the set, resolves the open item (`new head` or `new failing check`) and raises one new item with its `pr.checks_red` event. An item closed any other way (a send-back, a delivery) is no match, so red again after it raises again. An event whose `head` or `red` cannot be read is no match too: the worst case is the old behaviour, never a hidden item.
- **Green ends it.** A green (or no-checks) read whose last raise is still standing (open, presented or dismissed) appends a `pr.checks_green` event (`{ pr, head }`) and resolves an open item (`checks green`). Items raised before it do not count, so red again at the same head raises one item, even after a dismiss. A green read with nothing standing writes no event, so a green PR adds none per pass.
- **Release looks again.** Items raised before the newest `run.released` do not count, so the first red read after `flowryn release` raises one item, even if the same key was dismissed before the hold.

No table, column or migration: the key is already in the event every raise writes.

## The parked-work item

A held task the parked-work item lists (docs/notes/2026-12-03-a-free-worker-gf.md) now carries its PR's red checks as last read, after its reason: `[t1] Cart API (held 2h ago: resume when: task:go-127 lands · lint red on govulncheck; PR checks red at 9c6c85fa: lint) → flowryn release t1 (no body: Flowryn tells it to merge main)`. `ParkedTask.checks` (`src/attention/parked-work.ts`) reads the run's PR evidence (`prEvidence`). The item lists only the holds it is built for: a leader hold, old enough, whose `--until` blockers have landed, and only while a worker slot is free. While a held task is not listed there (not ready, held by someone other than the leader, or no free slot), no item shows its red checks; `flowryn show` does, as before. The parked item is also not refreshed when the red set or head changes while it stays open: its news key is the pause (`taskId@since`), not the checks.

## Tests

`test/unit/shared-failures.test.ts`, "a PR's own red checks": same head and checks after a dismiss raise nothing (fails on the old raise); an open item kept at the same head and a shrinking set; a new failing check or a new head raising again; green then red again; a held task raising none and the hold resolving the open one (fails on the old raise); a shared-failure hold still raising a check of the PR's own; release looking again; a green read ending a dismissal. `test/unit/capacity-alert.test.ts`: a held task's red checks in its parked entry.
