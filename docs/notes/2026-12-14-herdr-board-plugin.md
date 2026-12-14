# Herdr plugin for the Flowryn board

- Status: done
- Open: whether Herdr restarts the pane after `flowryn board` exits is not documented

`integrations/herdr/flowryn-board/` is a Herdr plugin (Herdr 0.9.5 plugin v1) that opens `flowryn board` in a Herdr tab. It adds no Flowryn code: the board already shows what needs you, the fleet, updates and to-dos, and `a` approves.

The plugin works in the Herdr terminal client (`herdr`, socket `~/.config/herdr/herdr.sock`) only. Herdr Desktop runs its own core (`herdr-core`, `hc`, socket `~/.config/herdr-app/herdr-app.sock`), which has no plugins and no API for tabs beside Files and Changes. In the desktop app, start the board as a terminal instead:

```sh
hc run --bg --name flowryn-board --no-parent --outlive-parent flowryn board
```

## Setup

```sh
herdr plugin link integrations/herdr/flowryn-board
herdr plugin pane open --plugin flowryn.board --entrypoint board
```

A plugin cannot bind its own key. To open the board with a key, add a `[[keys.command]]` entry with `type = "plugin_action"` for the action `open-board` to `~/.config/herdr/config.toml`.

`board.sh` looks for `flowryn` on PATH first, then at `~/.flowryn/leader/bin/flowryn`, because Herdr runs plugin commands without a shell.
