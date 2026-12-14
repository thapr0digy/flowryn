# Opt-in live: one project on herdr-core first

- Status: partial
- Open: rollout steps F1 to F3 (config flips and two watched weeks) are the leader's; their after numbers are not in yet
- Config: `[projects.<id>] terminal`

Plan p365, phase 4. Phase 3 (docs/notes/2026-12-14-hc-backend-s5.md) let workers run on herdr-core (`hc`) with one global switch. This phase moves one project first, watches a week of liveness numbers, and only then moves the rest. All plain code: a config key, a host registry, and a read-only SQL report with a fixed regression rule. No model call.

## Config

```toml
[projects.flowryn]
terminal = "hc"       # "herdr" or "hc"; unset: [workers] terminal
```

- A project's new worker terminals open on its own `terminal`, else on `[workers] terminal`. Any other value is `config_invalid` (`[projects.<id>] terminal must be one of herdr, hc`).
- `flowryn config` shows the per-project values under `workers` as `project_terminals`, beside `terminal`. They are read with the workers config, so they are listed there, not in the projects section.
- `flowryn doctor` checks the hc core when any project or the global key uses it, and names which.
- A SIGHUP reload moves the next launch. Live runs are not moved.

## Behaviour

- **One registry of hosts** (`TerminalHosts`, `src/runtime/terminal-backend.ts`). The daemon keeps one runtime per host. A run is always reached on the host its `herdr_session` names (`hc:<socket>` is hc, a bare socket is Herdr). A run that has none yet uses its project's host. An hc run recorded on another socket is reached at that socket. This replaces phase 3's rule that a run on the other host reads `unknown`.
- **Hosts in use**: the hosts the config names, plus the host of every run not yet ended. Each one in use gets its own event watcher and orphan scan. A host nothing uses is never opened, and its watcher stops once its last run ends.
- **Herdr lookups.** A missing Herdr is looked up again in the background at most every 30 s. hc is built straight from its socket, and nothing is ever run to find or start a core.
- **Health per host.** Each host has its own outage episode and its own `herdr_unreachable` P1. Herdr keeps its old meta keys and item key; hc uses `hc_*` keys and the item key `terminal:hc`. Herdr answering never ends an hc outage. The P1 counts only that host's open runs. A host that goes out of use (at a steady pass, including after a restart) has its outage ended and its P1 resolved as "no longer in use" (event `herdr.unused`), so a rollback mid-outage leaves no stale alert.
- **Dispatch** refuses with `herdr_unavailable` when the project's own host does not answer, and names that host and the project.

## The liveness report

`scripts/hc-liveness.ts` opens `flowryn.db` read-only. For each host and two windows, it prints each metric's count and its rate per 100 launches:

```sh
bun scripts/hc-liveness.ts --project flowryn --before 2026-12-14..2026-12-21 --after 2026-12-21..2026-12-28
```

| Metric | Counted from |
|---|---|
| launches | `run.launched` events |
| blocked | items `blocked_prompt`, `prompt_repeat`, `trust_dialog` |
| idle | items `worker_stalled`, `steer_unacked` |
| relaunches | operations with `requested_by = 'reconciler'` |
| escalations | items `operation_escalated` |
| unsure | `run.liveness` events to `unknown` |

- Windows are local dates. The start date is included and the end date is not. A run's host is its recorded endpoint. `--db` defaults to the configured state directory's `flowryn.db`.
- **Regression rule.** The after window regressed if either of these holds:
  - Any metric's per-100 rate is more than 50% above the before window's rate, and its count is at least 2 more than the before rate predicts for the after window's launches.
  - Any operation escalated on hc.
- The threshold is a guess. It should be tight enough to catch a real liveness bug in a week of about 40 flowryn launches, and loose enough that one stray alert does not stop the move.
- **Exit codes:** 0 clean, 1 regression, 2 bad arguments or no database, 3 no baseline (the before window has no launches, which is never read as clean).

### Before numbers (flowryn on Herdr)

Measured on 2026-12-14 with `--project flowryn`:

| Window | Launches | Blocked | Idle | Relaunches | Escalations | Unsure |
|---|---|---|---|---|---|---|
| 2026-11-30..2026-12-07 | 58 | 0 | 1 (1.7) | 0 | 0 | 0 |
| 2026-12-07..2026-12-14 | 38 | 1 (2.6) | 2 (5.3) | 0 | 0 | 0 |

For all projects, the 2026-12-07..2026-12-14 window had 756 launches, 8 blocked (1.1), 14 idle (1.9), 0 relaunches and 9 unsure (1.2).

## Rollout

The leader does these steps, because a worker cannot write `~/.flowryn/config.toml` and a week does not fit in a run. Liveness is checked in the user's default core, on the labelled `flowryn-*` terminals only.

1. **F1.** Add `terminal = "hc"` under `[projects.flowryn]`; the config-reload hook delivers the SIGHUP. Herdr.app must be running, because Flowryn never starts a core. `flowryn doctor` then shows the hc check passing.
2. **F2, seven days after F1.** Run `bun scripts/hc-liveness.ts --project flowryn --before <F1-7d>..<F1> --after <F1>..<F1+7d>` and paste both windows here. On exit 1, remove the key and report the numbers. New launches then return to Herdr, and live hc runs finish on hc.
3. **F3.** On a clean week, set `[workers] terminal = "hc"`, remove the project key, and run the report for all projects a week later. Handle a regression the same way.

## Not done here

- **The contract gate stays per harness.** A pass recorded for the active terminal is phase 5's, when Herdr goes. Launch behaviour on one host is unchanged, so `CONTRACT_REVISIONS` is not bumped.
- **Rejected:**
  - A global flip with no code. Every project would move at once, and rollback would strand live runs.
  - One composite runtime routed by pane id.
  - Two daemons.
  - Keeping other-host runs `unknown`. They would not be watched for the whole week the report measures.
  - A `flowryn liveness` verb. It would need scope, registry and docs, all deleted in phase 5. The script is used twice.

## Tests

- `test/unit/runtime.test.ts` covers:
  - host choice per project, and the refused values;
  - routing by recorded endpoint;
  - hosts in use, and that hc is never opened while unused;
  - the Herdr retry interval.
- `test/unit/herdr-health.test.ts` checks that each host keeps its own episode and P1, that a host going out of use ends its episode, and that a watcher stopped mid-subscribe closes the late subscription.
- `test/integration/outages.test.ts` checks that an hc outage left open across a restart ends once hc is out of use.
- `test/unit/hc-liveness.test.ts` covers:
  - counts per host and project;
  - rates;
  - the edges of the regression rule;
  - parsing of windows.
- `test/integration/hc-worker.test.ts` runs a fleet with a fake Herdr and a fake hc side by side (`makeFleetEnv({ hcBeside: true })`):
  - a reload moves the project's next launch to hc;
  - the Herdr run is read on Herdr and delivers;
  - losing the hc holder resumes only the hc run.
