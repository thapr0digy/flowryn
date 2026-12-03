# Host check reads memory pressure, swap-out and the Docker VM's CPU pressure

- Status: done
- Open: not yet run under a real memory squeeze (the limits come from the measurements below)
- Config: `[capacity.host] pressure`

F3 of the gate speed-up scout (speed-up-signal-a3). On 2026-11-24 the host was 22 of 24 GB used with a 9.85 GB compressor and 15.0 of 16.4 GB swap used, 32% of CPU in the kernel, while the free-memory check said memory was fine. The Colima `default` VM (8 vCPUs) reported CPU pressure "some" avg300 21.5% at load 11.8, and verify timeouts fired when two DB-heavy steps overlapped. The host check (`src/sched/host.ts`, the one that holds every new worker, stage and verify start) now also holds on all three.

## What holds

| Reading | Read with | Holds | Releases | Never holds when |
|---|---|---|---|---|
| System-wide memory free percentage (what `memory_pressure` prints) | `/usr/sbin/sysctl -n kern.memorystatus_level` (macOS) | under 20% | over 25% | the read fails, or not macOS |
| Swap-out rate, MB/s | the `Swapouts` counter of `/usr/bin/vm_stat` (already read for free memory), between two readings at least 30 s apart (`SWAP_WINDOW_MS`) | over 5 MB/s in two windows in a row (`SWAP_HOLD_WINDOWS`), and only heavy grants | under 1 MB/s | the first reading or one after a gap over 120 s (no rate yet), the counter is missing, a counter reset, or not macOS |
| Docker VM CPU pressure, "some" avg60 | `colima ssh -- cat /proc/pressure/cpu` (the `default` profile, colima from PATH) | over 30% | under 20% | the read fails, colima is absent or the VM is stopped |

- **Swap: the rate, not the amount** (capacity-check-reads-wf). The first version held on swap used/total (over 90%, release under 85%). macOS grows swap files on demand and keeps swapped pages long after the pressure that wrote them, so used/total reads nearly full on a healthy host: on 2026-11-26 it read 94% (6.7 of 7.2 GB) at 45% memory free and load about 3, and held an appsec-signal ship for over 11 minutes (host-check-swap-ws). The swap-out rate is the pressure happening now: on 2026-11-30, with 9.2 GB of swap in use, 42% memory free and load about 5 on 18 cores, it read 0 pages/s over a minute. 5 MB/s is 150 MB pushed to swap in one 30 s window, which a host with room never does. Swap used (`sysctl -n vm.swapusage`) is read beside it and shown, never held on.
- **Swap-out holds only heavy starts, and only once it lasts** (the-host-check-hv). On 2026-12-02 15:05-16:43 swap-out over 5 MB/s held every grant about 51 of 98 min with 47% memory free, and ships that only push and open a PR waited behind it (the verify-capacity scout, why-is-the-bn). Now:
  - A grant is light or heavy (`GrantWeight`, `grantWeight` in `src/lifecycle/stages.ts`). Light is only the ship's last stage on a direct-PR or local-only run whose worker carries on (no launch pending): it pushes and opens a PR, or delivers its local commits, and starts nothing. Heavy is everything else: a worker launch (fresh, stage or relaunch), a no-mistakes ship (its pipeline runs in the stage), build, QA and every other stage, and the work outside a run that reads `Scheduler.hostCheck` (verifies, landing-batch verifies, panel lenses). A delivery's verify is its own job with its own host check, so the light grant does not hide it.
  - A light grant sees the verdict without swap-out (`verdictFor`): memory, load, memory free level, Docker VM pressure and a failed probe still hold it. Its wait names only those (`reasonFor`): the verdict keeps each hold's own problem (`problems`), and the recorded host state keeps them too, so the explanation is built from the problems recorded when the holds began and stays stable while they last. A run's host wait item (`hostCause`, `src/reconcile/waits.ts`) takes the run's grant weight too and names the same holds from the same recorded problems (`holdsFor`, `problemOf`). A state recorded before this change has no problems and names its holds by id.
  - Swap-out starts to hold after two windows in a row over 5 MB/s (`SwapReading.over_windows`, counted by `swapReading`; with a probe, each probe read is a window). One 30 s window over the line is a burst. A window under it, or one with no rate (a gap, a counter reset), starts the count again. Once held, the release stays at under 1 MB/s.
  - No cleanup takes a grant: a scout's or ship's cleanup needs no pool, so the host check never saw it.
- **Hysteresis.** A reading between its two levels keeps its last state: the scheduler passes its last verdict (with its `holds`) to the next check. This answers learning l72, where a threshold that flapped at its line blocked verify starts for about 7 h. Memory and load keep their single limits.
- **Why these numbers.** The fleet at work reads 40 to 47% free (2026-11-26, swap 93% used, load about 3), so 20% holds only well below a busy healthy host. The 2026-11-24 squeeze (about 2 of 24 GB unused, a 9.85 GB compressor) is the state it is meant to catch; its level was not recorded then. 25% to release gives 5 points of band, about 1.2 GB on this 24 GB Mac. One DB-heavy step alone read VM avg60 25 to 28% at VM load 9.6 on 8 vCPUs (2026-11-25), so 30% holds only beyond one step's own pressure.
- **The rate's window.** The rate is the Swapouts delta (pages times vm_stat's page size) over the time since the reading it is measured from; a reading younger than 30 s is reused, so a burst of a few seconds between two close checks cannot hold. A base older than 120 s (four windows, so a steady 30 s pass that skips a beat or runs late still measures; e.g. after a quiet gap with no grant tried) is not averaged over: the reading restarts the base with no rate, so a diluted figure is never judged or shown, and the next reading, 30 s later, is current.
- **Cost.** `kern.memorystatus_level` is read on every check (a few ms), `vm.swapusage` once per swap window. `colima ssh` takes about 0.4 s, so one VM reading serves the checks for 30 s (`VM_READ_MS`); avg60 moves slowly anyway. All go through `runBounded` with a 5 s deadline, as `vm_stat` and the probe do too.
- **A failed read holds nothing.** It is named in the verdict's `notes`; the daemon logs `sched: host check reads unknown, not holding: …` once when that changes, and `flowryn doctor` shows it on its host check line.
- **CPU pressure counts as load.** A verify that went red while the VM's pressure held is judged `load`, like one under host load (`src/verify/batch-retry.ts` `envCause`). Memory pressure and swap-out do not.

## What you see

`flowryn capacity`'s host line names the hold and the needs, and `host_readings` gives every reading, for example:

```
host: blocked: swapping out 12.3 MB/s, over 5 MB/s (since 2m ago; needs 2 GB free, load per core under 1.25, system-wide memory free over 20%, swap-out under 5 MB/s (heavy starts), Docker VM CPU pressure under 30%)
host_readings: 7.9 GB available, load 0.28 per core, memory free 43%, swap-out 12.3 MB/s (9.2 GB swap used), Docker VM CPU pressure 12.3% (read 4s ago)
```

The host line shows the reason recorded when that hold began. The recorded host state changes only when the check flips or the set of holds changes (load to memory, say), so the line never names a cause that has cleared. While a hold stays inside its band it keeps the reading from when it began: free memory rising from 15% to 22% still shows `system-wide memory free 15%, under 20%` until it passes 25% and the check passes. A run's wait explanation gives the same needs.

`host_readings` is the scheduler's last sample, from the daemon's memory (`Scheduler.lastHostSample`, passed to reads as `ReadCtx.hostReading`), so it moves with every check without a database write. It reads `none (read at the next grant)` before the first check or after a probe that failed, and is absent in the read-only fallback (no daemon) and on the dashboard. A reading the sample lacks is left out; a swap-out rate not measured yet says so. `flowryn doctor`'s host check line shows the same readings from its own single sample, so its swap-out rate always reads not measured yet.

## Config

Fixed limits, not keys: they are rules about the host, not preferences, and every new key is one more thing to tune wrongly. The one key is an off switch, because some homes must not be held by them:

- `[capacity.host] pressure = false` turns all three readings off. The contract runner's scratch home sets it (its worker runs no Docker, and a busy fleet's pressure must not stall the suite), and so do test homes (`test/helpers/harness.ts`), so no test reads this machine's memory, swap or a real Colima.
- A `[capacity.host] probe` replaces every reading. It may print `mem_free_pct`, `swap_out_mb_s`, `swap_used_gb` and `vm_cpu_some_avg60` beside `free_mem_gb` and `load_per_core`; any it leaves out hold nothing.

## Tests

`test/unit/host-check.test.ts`: the memorystatus_level, Swapouts, swapusage and PSI parsers; memory free under the limit holds; inside the band it keeps its last state, both ways; 45% free and `pressure = false` hold nothing; the swap-out rate over its window (no rate on the first reading, a young reading reused, a counter reset restarts it); swapping out over 5 MB/s for two windows holds, one window over does not, `swapReading` counts the windows in a row and restarts on a window under the line or a gap, inside the band keeps its state, and 15 GB of swap used at 0 MB/s holds nothing; VM pressure over the limit holds and one step's 28% does not; a failed, absent or garbled VM read passes with a note; one VM read is reused for `VM_READ_MS` (a stand-in colima records its argv); a probe's optional fields, including the swap hold carried through `checkHost`; the readings line; a light grant passes a swap-out hold but not the others, and which grants are light. `test/unit/explanations.test.ts`: under a swap-out hold the scheduler starts a local-only ship stage and refuses a middle stage and a no-mistakes ship, and a light ship under load and swap-out waits on load alone; the scheduler records the host state when the holds change, passes each check its last verdict, and keeps its last sample without sampling again. `test/integration/capacity.test.ts`: `flowryn capacity` shows the daemon's live readings. `test/unit/batch-retry.test.ts`: VM pressure is a `load` cause, memory pressure is not.
