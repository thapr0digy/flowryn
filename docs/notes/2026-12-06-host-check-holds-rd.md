# The host check holds heavy starts on a low Mac disk

- Status: done
- Open: not yet seen live on a filling disk

Seen 2026-12-06: the shared Go build cache (`~/Library/Caches/go-build`) reached 582 GB and filled the Mac's disk; workers failed with "no space left on device" until the leader ran `go clean -cache` (learning l110). The host check already held Docker work on the Docker VM's disk, but never read the Mac's own. Plain code; no model.

## The reading

With `[capacity.host] pressure` on (the default), every host check reads free space with `statfs` (in-process, no command) on the volumes holding `$HOME` and the configured `data_dir`. The tightest of them is the reading, named by its path (`HostSample.disk`). A path that cannot be read is a note (`Mac disk not read (<path>: <error>)`), logged once like the other unread values, and holds nothing. A probe may report `disk_free_gb`. With `pressure` off nothing is read, so test homes never read this Mac.

## The hold

| Free on the Mac disk | Heavy starts | Light starts |
|---|---|---|
| under 15 GB (`HOST_DISK_HOLD_GB`) | wait | start |
| 15 to 20 GB | keep the last state | start |
| over 20 GB (`HOST_DISK_RELEASE_GB`) | start | start |

The hold is `disk`, one of the pressure holds, heavy-only like swap-out: a ship that only pushes and opens a PR writes almost nothing. Fixed lines, no config key: a disk fails near zero whatever its size, so one GB floor means the same on every Mac. The wait names the free GB, the path and the usual culprits: `Mac disk 12.0 GB free (/Users/me), under 15 GB; usually the Go build cache (auto-trimmed) or the Docker VM image (~/.colima)`. Running work goes on. The hold also trims the Go build cache's files unused for a day (docs/notes/2026-12-10-a-low-mac-tb.md); anything else is the leader's call.

## The leader's item

When the hold starts (the recorded host state did not hold on `disk`), the scheduler opens one `host_disk_low` item (P1, the leader's to act on) on the `sched.host_blocked` event: the hold's problem plus "heavy starts wait until it is over 20 GB free; flowryn capacity". Later passes during the same hold, another hold joining, or a daemon restart (the state is in `meta`) open nothing more. When the hold ends the item resolves itself (`the Mac disk has room again`).

## Where it shows

`flowryn capacity` host_readings and `flowryn doctor` add `Mac disk N GB free`; the stated needs end `heavy starts: swap-out under 5 MB/s, Mac disk over 15 GB free`. That line was reworded (Docker VM "CPU pressure" to "CPU") to stay within the 200 characters a wait's unblock action shows.

## Tests

`test/unit/host-check.test.ts` "Mac disk": hold with the named wait, light grant passes, hysteresis both ways, pressure off reads nothing, tightest readable volume and an unreadable path, probe field and readings. `test/unit/explanations.test.ts`: one item per hold, resolved on release.
