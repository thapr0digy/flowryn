# Flowryn panel in Herdr Desktop

- Status: done
- Open: the copied layout and tab bar (`flowryn`, `flowryn-tabs`) live only in `~/.config/herdr-app` and miss Herdr's later changes to `main` and `sheet-tabs`

`integrations/herdr-app/mods/flowryn/` is a Herdr Desktop mod: a native panel beside Files and Changes. It reads `flowryn brief --json` and `flowryn fleet --json` every 30 s while the window is visible (Refresh reads at once), one refresh at a time. A tick skipped while the window was hidden is made up by one read on the first draw once it is visible again and no read is running (`catchUp`, deferred through `cx.timer.after(0)` because `cx.notify` throws in `render`). Each call may run 35 s (`EXEC_TIMEOUT_MS`), longer than the CLI's own 1 s connect and 30 s reply limits (`LEADER_TIMEOUTS`, src/cli/client.ts), so a slow daemon's answer is used and a real failure carries the CLI's message. `flowryn` on the PATH is tried first; `~/.flowryn/leader/bin/flowryn` follows only when that call is rejected before the 35 s are up (the program could not start) and no command has worked yet. The panel keeps the command that worked. A rejection that took the full 35 s is a timeout and is reported, never retried, so a timeout never starts a second pair of processes, on the first read or later. After a failed refresh the rows of the last good read stay, the header shows `out of date · as of 10:07` (the error is its tooltip), and the error is drawn above the lanes; the next good read clears both. With the daemon down the CLI answers from its saved state with a `banner`: the panel draws those rows, and the header shows `daemon down · as of 10:07` (the last live read; no time when there was none) with the banner as its tooltip, until a live read.

Count chips head it, then folding lanes by what you do next, each hidden when empty (`LANES` in `main.js`):

| Lane | Rows |
|---|---|
| Your answer | worker questions, reviews and reports to read; reserved decisions that are not credentials |
| Only you can set | reserved decisions whose reason starts with `credential` |
| Needs a look | red or failing deliveries, failures and every other kind (a new kind lands here) |
| Ready to merge | `pr_ready` / `sensitive_action_waiting` with green checks or no checks (nothing to wait on), or a local-only branch; grouped into review posts |
| Waiting on checks | the same kinds pending or with checks unknown; folded by default, grouped by project; a pending PR of a post in Ready to merge is drawn there instead |
| In flight | workers by project, a spinner while busy, stage and age |

A lane is picked from the item's kind and the check words of its line (`checksLine`, src/forge/types.ts); a line starting `Branch ready` or `Sensitive local-only branch` (src/lifecycle/delivery.ts) is a local-only branch. Folds persist in Herdr's `localStorage` (`flowryn.panel.folds`). P0 rows keep a P0 pill.

Clicking a row opens its `url` in the browser through Herdr's `cx.open_url` (absolute http(s) only; no process starts); a row without one opens a tab running `flowryn show <id>`, as does the `›_` button on every row. The second line names the link (`#2920`, `SEC-174`, `review page`) and the check summary.

Ready to merge draws the review posts of `brief --json` `posts` (docs/notes/2026-12-16-flowryn-groups-ready-54.md). A post of two or more PRs is a block once any of its PRs is ready: its tickets, `N PRs · in order|any order|M waiting` (and `K in Needs a look` for a red one, whose row stays there), a Copy post button, a `tag` line, then its rows, numbered by merge step with `after #n` when the order is known. Its PRs still waiting on checks move into the block, so no row is drawn twice. A one-PR post is an ordinary row whose second line adds its first tag, with a `⧉` copy button in place of `↗`. Copying writes the post's Slack text with `cx.write_to_clipboard` and shows `✓ Copied` for 2 s; Flowryn never posts. The lane's count is the rows it draws; the header chips still count by check state.

`brief --json` carries `needs` (every actionable item, uncut: `id`, `lane`, `kind`, `task`, `line`, `opened_at`, `url`) and `decisions` (reserved: `id`, `task`, `question`, `reason`, `url`) beside the text `briefing`. `url` (`itemUrl`, src/attention/briefing.ts) is the page to act on, from Flowryn's own records, no forge or Jira read: a review item's (or a decision's) open review page, else the task's delivered PR, else the run's Jira ticket when the acli config names the site, else null. Anything but an absolute http(s) URL is dropped.

Herdr Desktop runs its own core (`herdr-core`, `hc`), separate from the `herdr` terminal client, and its panels are mods (GPUI JavaScript, documented in `~/.config/herdr-app/AGENTS.md`). The terminal client's plugins never reach it, so the first attempt (a `herdr` plugin wrapping `flowryn board`) was removed.

`fleet` and `brief` now also answer an anonymous caller (no token, no terminal): the mod's `exec` has no terminal, and the daemon socket is only reachable by the user's own processes, which could open a terminal anyway. It stays read-only.

## Setup

```sh
# a copy, not a symlink: Herdr's hot reload does not follow a linked folder
mkdir -p ~/.config/herdr-app/mods/flowryn
cp integrations/herdr-app/mods/flowryn/{main.js,mod.json,flowryn.svg} ~/.config/herdr-app/mods/flowryn/
herdr-app do mod.clone '{"name":"sheet-tabs","as":"flowryn-tabs"}'
herdr-app do layout.clone '{"name":"main","as":"flowryn"}'
```

Then, in `~/.config/herdr-app`:

- `mods/flowryn-tabs/main.js`: add `"flowryn"` to `enabled`, count it in `panelWidths` and `iconWidths`, and add `panelButton("flowryn", "Flowryn", "mods/flowryn/flowryn.svg")` after the Changes button.
- `layouts/flowryn.json`: point the `tabs` block at `flowryn-tabs` and add a `flowryn` block (`"mod": "flowryn", "props": {"bare": true}`) to the `panel-body` stack.
- `herdr-app check` both mods, then `herdr-app do layout.switch '{"name":"flowryn"}'`. `ctrl-shift-l` switches back to Herdr's own layout.

After an update to the mod, copy `main.js` again and `herdr-app check ~/.config/herdr-app/mods/flowryn`. Hot reload did not pick the copy up on 2026-12-15 (no error in `herdr-app status`); switching layouts away and back (`layout.switch` `main`, then `flowryn`) remounted it with the new code. Links need a daemon with the `url` field: until it runs, every row opens `flowryn show`.
