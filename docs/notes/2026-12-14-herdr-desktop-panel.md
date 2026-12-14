# Flowryn panel in Herdr Desktop

- Status: done
- Open: the copied layout and tab bar (`flowryn`, `flowryn-tabs`) live only in `~/.config/herdr-app` and miss Herdr's later changes to `main` and `sheet-tabs`

`integrations/herdr-app/mods/flowryn/` is a Herdr Desktop mod: a native panel beside Files and Changes. Top to bottom: count chips, "Decisions for you" (reserved decisions), "Needs you" (each item's kind, title, project and check state, P0 marked) and "In flight" (workers by project, a spinner while busy, stage and age). It reads `flowryn brief --json` and `flowryn fleet --json` every 30 s while the window is visible (Refresh reads at once). Clicking a row opens a tab running `flowryn show <id>`.

`brief --json` now carries `needs` (every actionable item, uncut: `id`, `lane`, `kind`, `task`, `line`, `opened_at`) and `decisions` (reserved: `id`, `task`, `question`, `reason`) beside the text `briefing`.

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
