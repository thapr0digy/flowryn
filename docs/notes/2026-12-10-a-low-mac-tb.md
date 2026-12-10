# A low Mac disk trims the Go build cache

- Status: done
- Open: not yet seen live on a filling disk
- Config: `[capacity.host] trim_go_cache`

Seen 2026-12-06 and again 2026-12-10: the shared Go build cache (`~/Library/Caches/go-build`) grew past 500 GB in days, filled the Mac's disk and stalled workers until the leader cleared it by hand (learning l110). Go trims only entries unused for 5 days; a fleet of workers building many trees fills that much faster. Deleting the files untouched for a day freed 316 GB with builds running. Plain code; no model.

## When it runs

On every host check that holds on the Mac disk (`disk`, under 15 GB free; docs/notes/2026-12-06-host-check-holds-rd.md), the scheduler starts a trim unless one is running or one started within the hour. The hour is counted from the last trim's start, kept in meta (`go_cache_trim`), so a daemon restart keeps it. The trim runs in the background: no host check or pass waits on it. When it ends the scheduler is kicked; heavy starts resume once the disk reads over 20 GB free, as before. No leader action.

`[capacity.host] trim_go_cache = false` turns it off (default on). It needs `pressure` on, since only then is the Mac disk read. Test homes run with `pressure = false`, and unit-test schedulers get no trim unless a test passes one.

## What it deletes

1. The cache directory: `go env GOCACHE` (5 s deadline, through runBounded). No `go` on PATH: skipped. `off` or a relative path: skipped. `go env` failing: Go's default (`~/Library/Caches/go-build` on macOS, else `$XDG_CACHE_HOME/go-build` or `~/.cache/go-build`), noted in the log.
2. Its real path. Missing: skipped. The home directory or any ancestor of it (so `/`): refused.
3. A walk of that tree in-process (no external command): every entry is `lstat`ed, a symlink is neither followed nor deleted, a directory on another device is not entered, no directory is removed. Regular files whose mtime is over 24 h old are unlinked; their allocated bytes are summed. Go refreshes an entry's mtime when it uses one (at most hourly), so such a file is unused, and a build that wants it rebuilds it. `go clean -cache` is never run: it wipes everything and disturbs running builds.
4. A 10 minute deadline and the daemon's stop end the walk early, keeping what it freed (`cut_off`). It is not retried before the hour.

An entry that vanishes or cannot be read or deleted mid-walk (a running build) is left alone and counted in `errors`.

## What it records

One `sched.go_cache_trimmed` event per trim, its payload the trim: `at`, `dir`, `bytes_freed`, `files`, `errors`, `cut_off`, `skipped`, `failure`, `note`. The open `host_disk_low` item gains ` · Go build cache trim: freed 312.4 GB (… files unused for a day)` (or `skipped: …` / `failed: …`); a later trim replaces that part. The daemon log says when one starts and what it did. The disk wait's hint now reads "usually the Go build cache (auto-trimmed) or the Docker VM image (~/.colima)".

## Tests

`test/unit/go-cache.test.ts` (temp dirs as GOCACHE, a stand-in `go` script): old files removed and counted, fresh files and directories kept; a symlink to an outside dir or file is not followed; the deadline and an abort cut the walk off; home, an ancestor of it, `/` and a symlink to home are refused; a missing cache and no go are skips; `go env` failure falls back to the default; one end-to-end trim. `test/unit/explanations.test.ts`: a disk hold starts one trim, none while it runs or within the hour (a restarted scheduler too), one after; the event and the item text; none without a hold or with the key off. `test/unit/workflows.test.ts`: the key parses, defaults on, rejects a non-boolean.
