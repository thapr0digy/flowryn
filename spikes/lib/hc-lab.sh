# shellcheck shell=bash
# Scratch herdr-core (hc) cores for the hc spikes (spikes/hc/).
#
# Source after lab.sh (and claude.sh when the spike runs Claude). hc_lab_ensure
# starts a private core: HC_SESSION=fl-lab-hc-<label> with its config,
# state and runtime folders under a fresh mktemp directory (so two spikes with
# the same label never share a core), from a scrubbed
# environment. Every hc call goes through hc_lab, which refuses unless that
# scratch session and its folders are the ones in the environment, so no call
# here can reach the user's default core (the one Herdr.app shows).
#
# Found while building these spikes (docs/notes/2026-12-14-herdr-core-go-j2.md):
# - A core copies the environment of the shell that starts it into every
#   terminal, so the Flowryn run token and CLAUDE_CODE_* identity must be
#   scrubbed before the first hc call.
# - Any hc call, `hc server status` included, starts a stopped core. Cleanup
#   therefore stops the core last and calls nothing after it.

HC_LAB_ROOT=""
HC_LAB_EVENT_PIDS=()

hc_version() {
  hc --version 2>/dev/null | awk '{print "hc " $2}'
}

# lab_scrub_env, plus the run's own identity and any hc session in scope.
hc_lab_scrub() {
  local var
  lab_scrub_env
  for var in $(compgen -e); do
    case "$var" in
      FLOWRYN_NOTIFY) ;;
      FLOWRYN_*|HC_*|XDG_CONFIG_HOME|XDG_STATE_HOME|XDG_RUNTIME_DIR) unset "$var" ;;
    esac
  done
}

hc_lab_ensure() { # <label>
  command -v hc >/dev/null || lab_die "hc not found on PATH"
  command -v timeout >/dev/null || lab_die "timeout (coreutils) not found on PATH"
  hc_lab_scrub
  # A Unix socket path is at most 103 bytes on macOS, and hc puts the session
  # name twice in its holder socket's path: short root, short name.
  HC_LAB_ROOT=$(mktemp -d "/tmp/flhc.XXXXXX") || lab_die "mktemp failed"
  export HC_SESSION="fl-lab-hc-$1"
  export XDG_CONFIG_HOME="$HC_LAB_ROOT/config" XDG_STATE_HOME="$HC_LAB_ROOT/state" XDG_RUNTIME_DIR="$HC_LAB_ROOT/run"
  mkdir -p "$XDG_CONFIG_HOME/herdr-core" "$XDG_STATE_HOME" "$XDG_RUNTIME_DIR"
  # As in run-flowryn-s-83: no notes typed into any terminal.
  printf 'notes = false\n' > "$XDG_CONFIG_HOME/herdr-core/config.toml"
  trap hc_lab_on_exit EXIT
  trap 'exit 130' INT TERM HUP
  hc_lab server start --json > "$HC_LAB_ROOT/server-start.json" 2>&1 \
    || lab_die "blocked: scratch core did not start ($(cat "$HC_LAB_ROOT/server-start.json" 2>/dev/null))"
}

hc_lab_guard() {
  case "${HC_SESSION:-}" in
    fl-lab-hc-*) ;;
    *) echo "spike: refusing hc call outside a fl-lab-hc-* session (HC_SESSION=${HC_SESSION:-unset})" >&2; return 1 ;;
  esac
  [ -n "$HC_LAB_ROOT" ] && [ "${XDG_STATE_HOME:-}" = "$HC_LAB_ROOT/state" ] && [ "${XDG_RUNTIME_DIR:-}" = "$HC_LAB_ROOT/run" ] || {
    echo "spike: refusing hc call: state folders are not this spike's scratch folders" >&2
    return 1
  }
}

hc_lab() {
  hc_lab_guard || return 1
  hc "$@"
}

# The scratch core's socket, where hc puts it with XDG_RUNTIME_DIR set (and
# where src/contracts/terminal-suite.ts expects a lab core's).
hc_lab_socket() {
  hc_lab_guard || return 1
  printf '%s\n' "$XDG_RUNTIME_DIR/herdr-core/$HC_SESSION.sock"
}

# One JSON-RPC request through `hc connect`; prints the response line.
hc_rpc() { # <json-request>
  hc_lab_guard || return 1
  printf '%s\n' "$1" | timeout 15 hc connect | head -n 1
}

# terminal.run through the API, the way a Flowryn backend would call it.
# Prints the result object (or the error) as one JSON line.
#   hc_run_api <name> <cwd> <env-json> <labels-json> <keep:true|false> <argv...>
hc_run_api() {
  local name=$1 cwd=$2 env=$3 labels=$4 keep=$5 argv req
  shift 5
  # NUL-separated, so an argument that looks like a jq option stays an argument.
  argv=$(printf '%s\0' "$@" | jq -Rsc 'split("\u0000") | .[:-1]')
  req=$(jq -cn --arg name "$name" --arg cwd "$cwd" --argjson env "$env" --argjson labels "$labels" \
    --argjson keep "$keep" --argjson argv "$argv" '{jsonrpc: "2.0", id: 1, method: "terminal.run",
      params: {argv: $argv, name: $name, cwd: $cwd, env: $env, labels: $labels,
        keep: $keep, no_parent: true, no_notify: true, size: {cols: 160, rows: 48}}}')
  hc_rpc "$req" | jq -c '.result // .error'
}

# Records `hc events` (one JSON line each) to a file in the background.
hc_events_start() { # <file>
  hc_lab_guard || return 1
  hc events --json > "$1" 2>&1 &
  HC_LAB_EVENT_PIDS+=($!)
  sleep 0.5
}

# Event params (type, terminal, seq, data) of a recorded log, one per line.
hc_events() { # <file>
  jq -c 'select(.method == "event") | .params' "$1" 2>/dev/null
}

# Status events of one terminal as {seq, state, kind, msg, ms}.
hc_statuses() { # <file> <address>
  hc_events "$1" | jq -c --arg t "$2" 'select(.terminal == $t and .type == "status")
    | {seq, state: (.data.status.state // null), kind: (.data.status.kind // null), msg: (.data.status.msg // null), ms: .data.status_ms}'
}

# Waits until a terminal's live status equals one of the words (a|b|c).
hc_wait_status() { # <address> <regex> <timeout-s>
  local deadline=$(( $(date +%s) + $3 )) s
  while [ "$(date +%s)" -lt "$deadline" ]; do
    s=$(hc_lab get "$1" --json 2>/dev/null | jq -r '.status.state // "null"')
    printf '%s' "$s" | grep -qxE "$2" && return 0
    sleep 0.25
  done
  return 1
}

# Kills and removes one terminal by address (scratch core only).
hc_lab_drop() { # <address>
  hc_lab kill "$1" --json >/dev/null 2>&1 || true
  hc_lab rm "$1" --json >/dev/null 2>&1 || true
}

# EXIT handler: stop event readers, end every terminal, stop the core, remove
# the scratch folders. Nothing calls hc after `server stop` (it would start the
# core again).
hc_lab_on_exit() {
  local pid addr
  for pid in "${HC_LAB_EVENT_PIDS[@]}"; do kill "$pid" 2>/dev/null || true; done
  [ -n "$HC_LAB_ROOT" ] || return 0
  if hc_lab_guard 2>/dev/null; then
    for addr in $(hc ls --json 2>/dev/null | jq -r '.terminals[]?.address'); do
      hc kill "$addr" >/dev/null 2>&1 || true
    done
    # Claude writes lock files under XDG_STATE_HOME as it exits: let every
    # terminal finish before the folders go.
    wait_for 15 '[ "$(hc ls --json 2>/dev/null | jq ".terminals | length")" = 0 ]' || true
    hc server stop --json >/dev/null 2>&1 || true
  fi
  # A Claude process can still recreate its lock folders a moment after its
  # terminal reads finished: remove until the folder stays gone for 3 s.
  local gone=0 tries=0
  while [ "$gone" -lt 3 ] && [ "$tries" -lt 20 ]; do
    if [ -e "$HC_LAB_ROOT" ]; then rm -rf "${HC_LAB_ROOT:?}"; gone=0; else gone=$((gone + 1)); fi
    tries=$((tries + 1))
    sleep 1
  done
}

# Claude in a scratch-core terminal, from the repo root (a folder Claude Code
# already trusts, as spikes/lib/claude.sh explains), with --setting-sources
# user and the spike's own settings file. Prints the terminal address.
#   hc_claude_launch <name> <env-json> [--keep] -- <claude args...>
hc_claude_launch() {
  local name=$1 env=$2 keep=false
  shift 2
  [ "${1:-}" = "--keep" ] && { keep=true; shift; }
  [ "${1:-}" = "--" ] && shift
  hc_run_api "$name" "$CLAUDE_SPIKE_CWD" "$env" '{"flowryn_run":"spike"}' "$keep" \
    claude --setting-sources user "$@" | jq -r '.address // empty'
}

# Fails the spike with a clear verdict when Claude stops at its trust dialog.
hc_claude_check_trust() { # <address> <spike-id>
  local msg
  msg=$(hc_lab get "$1" --json 2>/dev/null | jq -r '.status.msg // ""')
  case "$msg" in
    *"trust this folder"*)
      spike_verdict "$2" "blocked: untrusted path $CLAUDE_SPIKE_CWD (Claude shows its trust dialog; run from a checkout Claude already trusts)" \
        "$(hc_version), $(claude_version)" "status msg: $msg"
      exit 1 ;;
  esac
}
