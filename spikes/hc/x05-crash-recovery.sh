#!/usr/bin/env bash
# hc proof 5: crash recovery. What comes back after `hc server restart`, after
# the core process is killed, and after the holder (the process that owns the
# terminals) is killed, and how Flowryn would read "harness gone".
#
# Method: in a scratch core, a Claude terminal started with keep (as Herdr.app
# adoption turns keep on) and env FLOWRYN_RUN_ID, and a plain `sleep 600`
# without keep. Then, each with its own event log:
#   a: hc server restart          gate: both still live, same pids
#   b: kill -9 the core process   gate: both still live, same pids (the next hc
#                                 call starts a core); record the new log's seq
#   c: kill -9 the holder         gate: the plain one finishes with reason
#                                 holder_lost; the kept one is restarted as a
#                                 shell (foreground no longer claude: "harness
#                                 gone"), and that shell still has the run's env
# Only processes holding this spike's scratch folders are ever signalled.
set -u
. "$(dirname "$0")/../lib/lab.sh"
. "$(dirname "$0")/../lib/claude.sh"
. "$(dirname "$0")/../lib/hc-lab.sh"
ID=x05-crash-recovery
MODEL=${CLAUDE_SPIKE_MODEL:-haiku}
hc_lab_ensure x05
dir=$(spike_workdir "$ID")

tc=$(hc_claude_launch x05c '{"FLOWRYN_RUN_ID":"r-spike-x05"}' --keep -- --permission-mode bypassPermissions --model "$MODEL")
tp=$(hc_run_api x05p "$dir" '{}' '{}' false sleep 600 | jq -r .address)
[ -n "$tc" ] && [ -n "$tp" ] || lab_die "launch failed"
hc_wait_status "$tc" 'idle|done' 60 || true
hc_claude_check_trust "$tc" "$ID"

snap() { # <address> -> {state, pid, reason, fg}
  hc_lab get "$1" --json | jq -c '{state, pid, reason, fg: (.foreground.argv[0] // null)}'
}
core_pid() { hc_lab server status --json | jq -r .pid; }
# True when a pid has this spike's scratch folders open or in its arguments.
ours() { # <pid>
  ps -o command= -p "$1" 2>/dev/null | grep -qF "$HC_LAB_ROOT" && return 0
  lsof -p "$1" 2>/dev/null | grep -qF "$HC_LAB_ROOT"
}
first_seq() { head -n 1 "$1" | jq -r '.seq // .result.seq // "?"'; }

before_c=$(snap "$tc"); before_p=$(snap "$tp")
pid_c=$(printf '%s' "$before_c" | jq -r .pid); pid_p=$(printf '%s' "$before_p" | jq -r .pid)

# a: graceful restart.
hc_events_start "$dir/events-a.jsonl"
core_a=$(core_pid)
hc_lab server restart --json > "$dir/restart.json" 2>&1
sleep 2
after_a_c=$(snap "$tc"); after_a_p=$(snap "$tp"); core_a2=$(core_pid)
last_seq_a=$(hc_events "$dir/events-a.jsonl" | jq -s -r 'map(.seq) | max // "none"')
hc_events_start "$dir/events-a2.jsonl"
seq_after_restart=$(first_seq "$dir/events-a2.jsonl")
va=ok
[ "$(printf '%s' "$after_a_c" | jq -r .pid)" = "$pid_c" ] && [ "$(printf '%s' "$after_a_p" | jq -r .pid)" = "$pid_p" ] || va="terminals changed"

# b: kill the core.
core_b=$(core_pid)
ours "$core_b" || lab_die "refusing to signal core pid $core_b: it does not hold this spike's folders"
kill -9 "$core_b"
sleep 1
after_b_c=$(snap "$tc"); after_b_p=$(snap "$tp"); core_b2=$(core_pid)
hc_events_start "$dir/events-b.jsonl"
seq_after_kill=$(first_seq "$dir/events-b.jsonl")
vb=ok
[ "$(printf '%s' "$after_b_c" | jq -r .pid)" = "$pid_c" ] && [ "$(printf '%s' "$after_b_p" | jq -r .pid)" = "$pid_p" ] || vb="terminals changed"

# c: kill the holder.
holder=$(hc_lab server status --json | jq -r '.holders[0].pid // empty')
[ -n "$holder" ] && ours "$holder" || lab_die "refusing to signal holder pid ${holder:-none}: not this spike's"
hc_events_start "$dir/events-c.jsonl"
kill -9 "$holder"
wait_for 30 '[ "$(snap "$tc" | jq -r .fg)" != claude ] && [ "$(snap "$tc" | jq -r .fg)" != null ]' || true
sleep 2
after_c_c=$(snap "$tc"); after_c_p=$(hc_lab get "$tp" --json | jq -c '{state, reason, exit_code}')
hc_lab send "$tc" "printenv FLOWRYN_RUN_ID > '$dir/kept-env'" --json > "$dir/send-kept.json" 2>&1
wait_for 15 '[ -s "$dir/kept-env" ]' || true
kept_env=$(cat "$dir/kept-env" 2>/dev/null || echo "none")
events_c=$(hc_events "$dir/events-c.jsonl" | jq -s -c 'map({seq, type, terminal, reason: .data.reason})')
vc=ok
[ "$(printf '%s' "$after_c_p" | jq -r .reason)" = holder_lost ] || vc="plain terminal not holder_lost"
fg_c=$(printf '%s' "$after_c_c" | jq -r .fg)
case "$fg_c" in claude|*/claude|null) vc="$vc; kept terminal foreground=$fg_c (expected a shell)" ;; esac
[ "$kept_env" = r-spike-x05 ] || vc="$vc; kept shell env=$kept_env"
[ "$vc" = ok ] || vc=${vc#ok; }

evidence="before: claude=$before_c plain=$before_p || a restart: core $core_a->$core_a2 claude=$after_a_c plain=$after_a_p last seq before=$last_seq_a first seq after=$seq_after_restart || b core kill -9: core $core_b->$core_b2 claude=$after_b_c plain=$after_b_p first seq after=$seq_after_kill || c holder kill -9: claude=$after_c_c plain=$after_c_p kept shell FLOWRYN_RUN_ID=$kept_env events=$events_c"
if [ "$va" = ok ] && [ "$vb" = ok ] && [ "$vc" = ok ]; then verdict=confirmed; else verdict="a: $va; b: $vb; c: $vc"; fi
spike_verdict "$ID" "$verdict" "$(hc_version), $(claude_version)" "$evidence"
