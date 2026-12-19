# Review pages open only while you are at the Mac

- Status: done
- Open: the ioreg reads were run live from a worker shell on this Mac (idle 44m, unlocked), not yet from inside the launchd daemon; the lock key not yet seen with the screen locked

The user, 2026-11-30: "we don't need to spin up a lavish artifact if I'm away. Only do it when I'm at my computer. Do that deterministically". Before this, `flowryn away` was set for days and the opener still opened g1504, g1510 and others in Chrome on an empty desk. Now the opener (`src/lavish/opener.ts`, docs/notes/2026-10-10-review-pages-open-4b.md) asks first whether you are at the Mac, and a page that would open on an empty desk waits as `deferred`. Plain code over machine signals: no model.

## Are you at the Mac

`src/attention/at-mac.ts`. Away, in this order:

1. **`flowryn away` is on**: yours, your chat answer's, or the leader's on your words (`getAway`, `by` other than `auto`), whatever the keyboard says. Automatic away (`by: auto`) does not count: it only means you have not typed to the leader, and you may be reading in Chrome.
2. **The screen is locked**: `"IOConsoleLocked" = Yes` on the IORegistry root, or a console session's `"CGSSessionScreenIsLocked"=Yes` (`/usr/sbin/ioreg -n Root -d 1`).
3. **No input for ten minutes** (`IDLE_AWAY_MS`): IOHIDSystem's `HIDIdleTime`, in nanoseconds (`/usr/sbin/ioreg -c IOHIDSystem -d 4 -r -k HIDIdleTime`). Ten minutes: a pause to read or think is not leaving; a meeting or the evening is. A constant, not a setting.

Both reads go through `runBounded` (5 s each, in parallel). They are IORegistry reads, which need no desktop session, so they answer from the daemon's launchd context (this Mac has had no GUI session for launchd agents since 11-17). A signal that cannot be read is not evidence of absence: one unreadable judges by the other, and with neither (ioreg missing, another OS) you count as here, as before, and the daemon log says `browser: cannot tell whether you are at the Mac (…)`.

## The opener

- An offered gate (`pending`, or `deferred` from before) asks first. Away: `pending → deferred`, with why in `open_detail` (`away: flowryn away is on`, `screen locked`, `away: idle 42m`), a `gate.browser_deferred` event and the gate_ready item's suffix, in one transaction. Nothing is probed, claimed or keyed: the pass key is minted only by the claim. A gate already deferred keeps its first reason and writes nothing.
- While any review gate is deferred, the opener offers each again every 30 s (`DEFERRED_RECHECK_MS`). A daemon start offers them too, as its poller starts each gate's poll. The first offer that finds you here goes on as before (Lavish presence, the claim `pending|deferred → opening`, `open`), so a page opens once however many offers race.
- A deferred gate that closes is never opened. One whose `[review] open_browser` turns off settles `off`; one whose Lavish presence never shows settles `failed`. The item's deferral gives way to the later result.

## What you see

The item tells the leader to show the page another way:

```
design ready for review (g1510): … http://127.0.0.1:4387/session/254e… · deferred: you are away (away: idle 42m); show the page another way (a private claude.ai artifact); it opens here when you are back
```

Once opened, the suffix becomes ` · opened in Google Chrome`. `flowryn show <task>`:

```
g1510 review design: open http://… page …; browser: deferred 21:11 (away: idle 42m), opens when you are back at the Mac; open by hand: http://…
```

## Agents: no Lavish page while you are away (review-page-away)

The user, 2026-12-01: "No not lavish, a Claude artifact since I'm away. Fix that in flowryn so we do it deterministically", after a leader's subagent ran `lavish-axi <file>` for mockups with `flowryn away` on. The opener above covers the daemon's own opens; the toolkit rule `review-page-away` (src/policy/toolkit.ts) covers everyone else's, in the tool-call hook:

- Refused while `flowryn away` is on (yours or on your words, not `by: auto`): `lavish-axi <page>`, with or without `--reopen`, by a worker, a leader or a leader's subagent (their Bash calls go through the leader's hook). The reason, for a Claude leader: `the user is away: publish the page as a private claude.ai artifact (Artifact tool) and send the link; Lavish opens only when they're back`. A Pi leader has no Artifact tool and is told to send what the page says in chat. A worker (any harness) has no Artifact tool either (docs/notes/2026-12-14-leaner-worker-starting-ve.md) and is told that a stage page still goes through stage done with `lavish-axi --no-open`, and to send any other page's path to its leader (`$FLOWRYN_BIN report finding`).
- Allowed: `lavish-axi --no-open <page>` (or `LAVISH_AXI_NO_OPEN=1`), which only hosts it; every stage skill hosts its review page that way, and the opener above decides whether it opens. `poll`, `reply`, `end`, `stop`, `export`, `playbook`, `design` and the rest are untouched.
- Away here is the away flag alone (`readAwayFlag`, one meta row of flowryn.db opened read-only), read only when the line opens a page. No ioreg probe in a hook: an idle or locked Mac does not refuse. An unreadable database counts as here (fail open: a convenience rule only adds refusals).
- The flag is read in the hook process, so the refusal holds with the daemon down. Claude's static settings cannot read state, so the rule has no static layer (src/policy/static.ts).
- The leader's tool map says "Visuals: lavish-axi; user away: a private claude.ai artifact." (its other lines shortened to keep the worker contract in its budget), and the leader skill says the same. A worker's says "user away: report finding: the page's path." (`toolMap(role)`).

## Data

Migration 78 `gate-deferred`: `gates.open_state` takes `deferred`. The CHECK sits on the column alone, so the migration swaps the column (add `open_state_v78` with the wider CHECK, copy, drop, rename) rather than rebuilding `gates`, which other tables reference. Event: `gate.browser_deferred`.

## Tests never read this Mac

- The test preload (`test/helpers/no-notifications.ts`) refuses `/usr/sbin/ioreg` in-process, like `open` and osascript; `test/unit/notify-guard.test.ts` checks it and that an unreadable read counts as here.
- `FLOWRYN_OPENER=record:<path>` reads the Mac from `<path>.at-mac`: absent is here, `idle <minutes>`, or `locked`.
- `test/unit/at-mac.test.ts`: the verdict (the away flag, the lock, the ten-minute line, unreadable signals), which aways count, and the ioreg parsers on excerpts of real output.
- `test/unit/review-opener.test.ts`: deferred by the away flag, by idle and by the lock (nothing probed, opened or keyed); automatic away alone opens; deferred → opened by the recheck once input resumes, keyed then, once, with the item saying opened; a second offer never opens twice; a deferred gate that closes, turns off or fails; unreadable signals open; the recorder's file; migration 78.
- `test/integration/review-open.test.ts`: through the fake fleet, an idle Mac defers the page (item, `show`, no pass key, nothing recorded); back at the Mac, a restarted daemon opens it once.

## Choices

- Away also when only the away flag says so, as the user asked, though the flag can outlast an absence: `flowryn back` ends it.
- Unreadable signals open the page (the old behaviour) rather than deferring it for good on a Mac where ioreg fails.
- A fixed 30 s recheck rather than a wake on input: there is no input event to wait on without a GUI session, and two ioreg reads cost about 30 ms.
