# Signal fixes

- Status: partial
- Open: phases 3-4 (the rule that picks ships, filing, the brief, the delivery check); Signal's S1 route (`GET /api/v1/decide/fixes`) is not on Signal's main yet, so no read has run against a real Signal
- Config: `[signal_fixes] url`, `[signal_fixes] daily_cap`, `[signal_fixes] min_severity`, `[signal_fixes] skip_projects`, `[signal_fixes] interval_ms`

Flowryn reads Signal's list of fixable dependency vulnerabilities, so that a later phase can file a ship per fix. This phase (2 of the design signal-s-fixable-yy) only reads: nothing is filed, no task is added, `daily_cap`, `min_severity` and `skip_projects` are validated and shown but used by no rule yet.

## Setup

1. In Signal, issue a service-account key with `items:read` (it starts `sigsvc_`; Signal keys last 90 days).
2. In your own terminal: `flowryn signal key set`, then paste the key. It is read with echo off, never from argv or a pipe, and written to `<state_dir>/secrets/signal-key` (folder 0700, file 0600).
3. In `~/.flowryn/config.toml`:

```toml
[signal_fixes]
url = "https://signal.example.com"   # https, or http to 127.0.0.1, [::1] or localhost
daily_cap = 3                        # 0..20 ships a day (used from phase 3)
min_severity = "high"                # low | medium | high | critical (used from phase 3)
skip_projects = ["notes"]            # project ids never filed (used from phase 3)
```

4. `flowryn signal fixes` shows the last read within the hour.

No `url` turns the feature off (the other keys are still checked). `interval_ms` (default 3600000) is the read's period; it exists so tests can shrink it. Unknown keys are refused, so a key value pasted into the config by mistake fails the load.

## Verbs

- `flowryn signal key set` / `flowryn signal key clear`: your own terminal only (stdin and stdout a terminal, no token). They run in the CLI process; the key never crosses the daemon's socket.
- `flowryn signal key show`: your own terminal only (role `human`, no leader scope). The key as `sigsvc_…` plus its last four letters, the day it was set (the file's mtime), days left of the assumed 90, and whether Signal refused it.
- `flowryn signal fixes [--json]`: leader, reader and you. The state, the URL, the key's state in words (`set`, `refused by Signal: …`, `unreadable: …`, `set 82 days ago: …`), the last pass (outcome, failures in a row, why), the next read, and the last read: rows, `bad_shape` counts by field, Signal's `total`, pages, `pulls_complete`, truncation. Rows show repo, package, ecosystem, from, to, distance, severity, advisories, fix PR, first seen. A scoped leader sees only rows whose repo belongs to a project in its scope (`scope: list`).

## The read

The upkeep loop (`src/upkeep/upkeep.ts`, after the cost pass) calls `SignalWatch.pass` (`src/signal/watch.ts`); it sends a request at most once per `interval_ms`, or later when a 429 asked for longer. A replaced key reads at once.

`src/signal/client.ts` sends `GET <url>/api/v1/decide/fixes?limit=200[&cursor=…]` with `Authorization: Bearer <key>`: 15 s per page, at most 2 MiB a page (read in chunks and cut, never buffered whole), at most 10 pages (past that it keeps what it read, marked truncated). `redirect: "manual"`: any 3xx is a failed read, so the key never follows to another host. The daemon's stop aborts a read in flight.

Wire contract assumed (Signal's S1 route, not landed): a page is `{"items": [...], "next_cursor"?: "1.<base64url>", "total"?: n, "pulls_complete": bool}`. Each row is checked field by field (`src/leader/signal-fixes.ts` `validRow`) against fixed patterns, since its text comes from the repositories themselves: `finding` (`finding:<digits>`), `group` (16 hex), `repo` (`owner/name`), `ecosystem` (OSV's names: npm, Go, PyPI, Maven, NuGet, RubyGems, crates.io, Packagist, Pub, Hex, GitHub Actions), `package`, `versions[]` (at most 20), `min_safe`, `distance` (patch, minor, major, unknown), `manifest_paths[]` (relative, at most 20), `advisories[]` (GHSA, CVE, GO, PYSEC ids; more than 10 are counted, not kept), `severity`, `due` (RFC 3339 or null), `first_seen`, `fix_pr` (`{number, opened}` or null), `security_updates` (on, off, unknown). A row with any bad field is dropped and counted under that field's name; its value is never logged or shown.

## State, items, events

No migration: the read lives in `meta` (`signal_last_read`: the checked rows; `signal_last_pass`: outcome, failures in a row, retry time, key fingerprint; `signal_key_refused`: the refused key's fingerprint and status; `signal_key_problem`: the open item's reason). A fingerprint is the first 8 hex of the key's SHA-256; Flowryn stores and logs nothing else of the key.

One `signal_key` item (P1, actionable; a plain global kind, so every leader sees it) at a time, for the first of:

- `unreadable`: no key, or a key file refused (not 0600, a symlink, not a regular file, another owner, the wrong shape); the line names the fix (`chmod 600 <path>`, `flowryn signal key set`). No request is sent.
- `refused`: Signal answered 401 or 403. No request is sent again until the key file changes (a new fingerprint), then the next pass reads at once.
- `failing`: 6 failed reads in a row (network, 5xx, redirect, bad JSON, over 2 MiB). A 429 is not a failure.
- `expiring`: the key file was written 80 or more days ago.

The same problem never opens a second item, and one you dismissed stays dismissed while it lasts. When the problem goes, the item resolves.

Events: `signal_fix.pass` (counts only: outcome, rows, bad_shape, total, pages, pulls_complete, truncated, or the failure's why) once per request; `signal_fix.key` (`{state: refused, status}`, `{state: replaced}`, `{problem: <reason>}` when an item opens, `{problem: null, was}` when it resolves).

## Security

- The key file is read with `O_NOFOLLOW` after an `lstat`, and refused unless a regular file the daemon's user owns, mode 0600, at most 128 bytes, matching `^sigsvc_[a-z2-7]{52}\n?$`. No refusal, log line, event, item or reply holds its text (the unit and integration tests search for it).
- Toolkit rule `signal-key` (`src/policy/toolkit.ts`, for workers and leaders): a shell line naming the secrets folder (absolute, `~`, `$HOME`, or relative after a `cd`) and a file tool on a path in it are refused, pointing at `flowryn signal fixes`.
- Every agent's Claude settings deny `Read(<state_dir>/secrets/**)` (`src/policy/static.ts`), which Claude applies to its file tools and to the Bash sandbox's reads.

## Tests

- `test/unit/signal-key.test.ts`: the file's checks, round trip, echo-off line editing.
- `test/unit/signal-fixes-shape.test.ts`: every field pattern, accepted and refused shapes, the config.
- `test/unit/signal-watch.test.ts`: paging, the 10-page bound, the 2 MiB bound, redirects, 401/403, 429, 6 failures, 80 days, dismissal, the key search.
- `test/integration/signal-fixes.test.ts`: the real daemon against `test/helpers/fake-signal.ts`; `signal key set` in a pty.
- `test/unit/toolkit.test.ts` `rule: signal-key`, and one deny through the real hook in `test/integration/toolkit.test.ts`.
