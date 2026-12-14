#!/usr/bin/env bash
# hc proof 3 (Herdr h02's exit side): a harness exit and a terminal close are
# events, in seq order, carrying their data.
#
# Method: three terminals in a scratch core, one event log:
#   p: a plain program that exits 7            -> finished {reason exited, exit_code 7}
#   k: `sleep 600`, then `hc kill`             -> finished {reason killed, signal}
#   c: Claude, idle, then `/exit` typed        -> finished {reason exited, exit_code 0}
# then `hc rm` on each -> removed. Gate: each terminal's events run created,
# finished, removed with strictly increasing seq, and the data match.
set -u
. "$(dirname "$0")/../lib/lab.sh"
. "$(dirname "$0")/../lib/claude.sh"
. "$(dirname "$0")/../lib/hc-lab.sh"
ID=x03-exit-events
MODEL=${CLAUDE_SPIKE_MODEL:-haiku}
hc_lab_ensure x03
dir=$(spike_workdir "$ID")
log="$dir/hc-events.jsonl"
hc_events_start "$log"

tp=$(hc_run_api x03p "$dir" '{}' '{}' false sh -c 'echo bye; exit 7' | jq -r .address)
tk=$(hc_run_api x03k "$dir" '{}' '{}' false sleep 600 | jq -r .address)
tc=$(hc_claude_launch x03c '{}' -- --permission-mode bypassPermissions --model "$MODEL")
[ -n "$tp" ] && [ -n "$tk" ] && [ -n "$tc" ] || lab_die "launch failed"
sleep 1
hc_lab kill "$tk" --json > "$dir/kill.json"
hc_wait_status "$tc" 'idle|done' 60 || true
hc_claude_check_trust "$tc" "$ID"
hc_lab send "$tc" "/exit" --json > "$dir/send-exit.json" 2>&1
wait_for 30 '[ "$(hc_lab get "$tc" --json | jq -r .state)" = finished ]' || true
for a in "$tp" "$tk" "$tc"; do hc_lab rm "$a" --json >> "$dir/rm.json" 2>&1; done
sleep 1

# Per terminal: [type, seq, data] for lifecycle events only.
life() { # <address>
  hc_events "$log" | jq -s -c --arg t "$1" '[.[] | select(.terminal == $t and (.type == "created" or .type == "finished" or .type == "removed"))
    | {type, seq, reason: .data.reason, exit_code: .data.exit_code, signal: .data.signal}]'
}
lp=$(life "$tp"); lk=$(life "$tk"); lc=$(life "$tc")
all_seq_increasing=$(hc_events "$log" | jq -s '[.[].seq] as $s | [range(1; $s | length) | $s[.] > $s[. - 1]] | all')

check() { # <life-json> <reason> <exit_code|any>
  printf '%s' "$1" | jq -e --arg r "$2" --arg c "$3" '
    (map(.type) == ["created", "finished", "removed"])
    and ([.[].seq] | . == sort)
    and (.[1].reason == $r)
    and ($c == "any" or (.[1].exit_code | tostring) == $c)' >/dev/null
}
fails=()
check "$lp" exited 7 || fails+=("plain exit 7")
check "$lk" killed any || fails+=("kill")
check "$lc" exited 0 || fails+=("claude /exit")
[ "$all_seq_increasing" = true ] || fails+=("seq not strictly increasing")

evidence="plain=$lp || killed=$lk || claude=$lc || every seq increasing=$all_seq_increasing"
if [ "${#fails[@]}" -eq 0 ]; then verdict=confirmed; else verdict="refuted: ${fails[*]}"; fi
spike_verdict "$ID" "$verdict" "$(hc_version), $(claude_version)" "$evidence"
