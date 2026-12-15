#!/usr/bin/env bash
# hc proof 8 (docs/notes/2026-12-14-leader-on-hc-sn.md): Flowryn's leader keys
# reach a Claude leader in an hc terminal. Claude runs as the child of a shell
# in front, as it does under `flowryn lead`; spikes/hc/leader-keys.ts drives
# the real typeWhenSafe through the real HcClient against it.
#   A4: terminal.get names the shell in front, and runsLeader finds Claude
#       under it (typeWhenSafe does not refuse "does not run this leader").
#   A1: after a turn, the empty composer reads empty in plain text, so the
#       wake line is typed, and it runs (its marker appears).
#   A2: hc's `if` refuses a paste when the terminal is not in that state
#       (status_mismatch), and nothing is typed. It takes only idle or working
#       (seen 2026-12-14: `done`, what Claude reads after a turn, is
#       invalid_params), so Flowryn guards only an idle leader's keys.
#   A3: a pasted /clear runs: the earlier replies leave the screen.
set -u
. "$(dirname "$0")/../lib/lab.sh"
. "$(dirname "$0")/../lib/claude.sh"
. "$(dirname "$0")/../lib/hc-lab.sh"
ID=x08-leader-keys
MODEL=${CLAUDE_SPIKE_MODEL:-haiku}
REPO=$(cd "$(dirname "$0")/../.." && pwd)
hc_lab_ensure x08
dir=$(spike_workdir "$ID")
socket=$(hc_lab_socket)
keys() { bun "$REPO/spikes/hc/leader-keys.ts" "$socket" "$@"; }
screen() { hc_lab read "$1" --json | jq -r '.text // ""'; }

addr=$(hc_run_api x08 "$CLAUDE_SPIKE_CWD" '{}' '{"flowryn_run":"spike"}' false \
  bash -c "claude --setting-sources user --permission-mode bypassPermissions --model $MODEL 'Reply with the single word FIRST-X08 and nothing else.'; :" | jq -r '.address // empty')
[ -n "$addr" ] || lab_die "launch failed"
sleep 3
hc_claude_check_trust "$addr" "$ID"
hc_wait_status "$addr" 'done|idle' 90 || true
sleep 2

# A4: the shell in front, Claude its child.
front=$(hc_lab get "$addr" --json | jq -r '.foreground.pid // empty')
leader=$(ps -Ao pid=,ppid=,comm= | awk -v f="$front" '$2 == f && $3 ~ /claude/ {print $1; exit}')
front_cmd=$(ps -o comm= -p "${front:-0}" 2>/dev/null | tr -d ' ')
[ -n "$leader" ] || { spike_verdict "$ID" "inconclusive: no claude under the foreground pid ${front:-none} ($front_cmd)" "$(hc_version), $(claude_version)" "$(screen "$addr" | tail -n 8)"; exit 1; }

# A1 (and A4 through typeWhenSafe's own checks): the wake line on an idle leader.
status_before=$(hc_lab get "$addr" --json | jq -r '.status.state // "null"')
screen "$addr" > "$dir/before.txt"
woke=$(keys "$addr" "$leader" "Reply with the single word SECOND-X08 and nothing else.")
hc_wait_status "$addr" working 15 || true
hc_wait_status "$addr" 'done|idle' 90 || true
sleep 2
second=$(screen "$addr" | grep -c 'SECOND-X08' || true)

# A2: a paste guarded by a state the terminal is not in.
mismatch=$(keys "$addr" --send-if working "THIRD-X08 must not appear")
sleep 2
third=$(screen "$addr" | grep -c 'THIRD-X08' || true)
# A2b: `if: done` (the state a settled Claude reads after a turn) is not a value hc takes.
settled=$(hc_lab get "$addr" --json | jq -r '.status.state // "null"')
guarded=$(keys "$addr" --send-if done "FOURTH-X08 must not appear")
sleep 2
fourth=$(screen "$addr" | grep -c 'FOURTH-X08' || true)

# A3: /clear through typeWhenSafe.
cleared=$(keys "$addr" "$leader" "/clear")
sleep 5
screen "$addr" > "$dir/after-clear.txt"
left=$(grep -c 'FIRST-X08\|SECOND-X08\|FOURTH-X08' "$dir/after-clear.txt" || true)
hc_lab_drop "$addr"

a4=$([ "$(printf '%s' "$woke" | jq -r '.refused // ""')" = "the leader's pane does not run this leader's process; type to it" ] && echo refuted || echo confirmed)
a1=$([ "$(printf '%s' "$woke" | jq -r '.typed // empty')" != "" ] && [ "$second" -gt 0 ] && echo confirmed || echo refuted)
a2=$([ "$(printf '%s' "$mismatch" | jq -r '.code // empty')" = status_mismatch ] && [ "$third" -eq 0 ] \
  && [ "$(printf '%s' "$guarded" | jq -r '.code // empty')" = invalid_params ] && [ "$fourth" -eq 0 ] && echo confirmed || echo refuted)
a3=$([ "$(printf '%s' "$cleared" | jq -r '.typed // empty')" = /clear ] && [ "$left" -eq 0 ] && echo confirmed || echo refuted)

evidence="model=$MODEL; front=$front ($front_cmd) leader=$leader; status before wake=$status_before; wake -> $woke, SECOND-X08 lines=$second; if:working -> $mismatch, THIRD-X08 lines=$third; state=$settled, if:done -> $guarded, FOURTH-X08 lines=$fourth; /clear -> $cleared, earlier replies left=$left; A4=$a4 A1=$a1 A2=$a2 A3=$a3"
if [ "$a1$a2$a3$a4" = confirmedconfirmedconfirmedconfirmed ]; then verdict=confirmed; else verdict="A1 $a1, A2 $a2, A3 $a3, A4 $a4"; fi
spike_verdict "$ID" "$verdict" "$(hc_version), $(claude_version)" "$evidence"
