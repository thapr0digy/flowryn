# One duration label

- Status: done

Seven copies of the `s < 90 → s, < 90 min → m, < 48 h → h, else d` ladder (board, explanations, lease and sched verbs, the wait registry's `shortDuration`, `ask` views and `ageLabel`) are now one: `durationLabel(ms)` in `src/util/age.ts`, with `ageLabel(now, since)` calling it. The wait registry's importers (`panel/view.ts`, `lifecycle/dispatch.ts`, `lifecycle/leader-verbs.ts`) import `durationLabel` or `ageLabel` from there.

One visible change: explanation lines (`show --why`, the unresolved line in `flowryn capacity`), `flowryn leader status` and `flowryn capacity` had no day tier, so a 3-day wait read "72h" there and "3d" on the board. All now read "3d".

`src/reconcile/delivery.ts` keeps its own `shortDuration`: it prints "1h5m", a different format.

Tests: `test/unit/duration-label.test.ts` pins the 90 s, 90 min and 48 h edges and the negative-span floor.
