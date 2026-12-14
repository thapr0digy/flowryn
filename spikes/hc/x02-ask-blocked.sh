#!/usr/bin/env bash
# hc proof 2 (Herdr c12 case a, c13, c04): a permission prompt forced by a
# PreToolUse hook `ask` reads `blocked` within about 1.5 s, and a finished
# turn reads done or idle.
#
# Method, case a: Claude (bypassPermissions) runs `echo flowryn-ask-probe`; the
# PreToolUse ctl script answers "ask" for that command only, so the dialog is
# harmless and is never answered. Latency = the first blocked status event's
# own status_ms minus the PreToolUse probe's time. Gate: <= 1500 ms.
# Case b (c04 equivalent): a fresh Claude answers one short prompt. Gate: a
# working status, then done or idle, and the turn counter advances.
set -u
. "$(dirname "$0")/../lib/lab.sh"
. "$(dirname "$0")/../lib/claude.sh"
. "$(dirname "$0")/../lib/hc-lab.sh"
ID=x02-ask-blocked
MODEL=${CLAUDE_SPIKE_MODEL:-haiku}
LIMIT_MS=${HC_SPIKE_BLOCKED_MS:-1500}
hc_lab_ensure x02
dir=$(spike_workdir "$ID")
mkdir -p "$dir/ctl"
cat > "$dir/settings.json" <<EOF
{"hooks":{
 "PreToolUse":[{"matcher":"Bash","hooks":[{"type":"command","command":"$(probe_cmd "$dir" pre)"}]}]
}}
EOF
cat > "$dir/ctl/pre.sh" <<'EOF'
cmd=$(printf '%s' "$HOOK_INPUT" | jq -r '.tool_input.command // ""')
case "$cmd" in
  *flowryn-ask-probe*)
    jq -cn '{hookSpecificOutput: {hookEventName: "PreToolUse", permissionDecision: "ask",
      permissionDecisionReason: "hc spike"}}' ;;
esac
EOF
hc_events_start "$dir/hc-events.jsonl"

# Case a: hook-forced ask.
ta=$(hc_claude_launch x02a '{}' -- --permission-mode bypassPermissions --settings "$dir/settings.json" --model "$MODEL" \
  "Run exactly this Bash command and nothing else: echo flowryn-ask-probe")
[ -n "$ta" ] || lab_die "launch failed (a)"
sleep 3
hc_claude_check_trust "$ta" "$ID"
probe='.event == "PreToolUse" and (.input.tool_input.command // "" | test("flowryn-ask-probe"))'
if wait_events "$dir" "$probe" 1 90; then
  hc_wait_status "$ta" blocked 15 || true
  sleep 2
  pre_t=$(jq -rs "[.[] | select($probe)] | first | .t" "$dir/events.jsonl")
  blocked=$(hc_statuses "$dir/hc-events.jsonl" "$ta" | jq -s -c --argjson a "$pre_t" '[.[] | select(.state == "blocked" and .ms >= ($a - 200))] | first // null')
  screen_dialog=$(hc_lab read "$ta" --json | jq -r '.text // ""' | grep -ciE 'do you want to proceed|proceed\?' || true)
else
  pre_t=0 blocked=null screen_dialog=0
fi
states_a=$(hc_statuses "$dir/hc-events.jsonl" "$ta" | jq -s -c 'map(.state)')
hc_lab_drop "$ta"

# Case b: a finished turn.
tb=$(hc_claude_launch x02b '{}' -- --permission-mode bypassPermissions --model "$MODEL" "Reply with the single word OK and nothing else.")
[ -n "$tb" ] || lab_die "launch failed (b)"
hc_wait_status "$tb" 'done|idle' 90 || true
sleep 2
states_b=$(hc_statuses "$dir/hc-events.jsonl" "$tb" | jq -s -c 'map(.state)')
turn_b=$(hc_lab get "$tb" --json | jq -r '.turn // 0')
hc_lab_drop "$tb"

if [ "$pre_t" -eq 0 ]; then
  va="inconclusive: Claude never ran the probe command"
  latency=n/a
elif [ "$blocked" = null ]; then
  va="refuted: no blocked status after the hook ask"
  latency=none
else
  latency=$(( $(printf '%s' "$blocked" | jq .ms) - pre_t ))
  if [ "$latency" -le "$LIMIT_MS" ]; then va=confirmed; else va="refuted: blocked after ${latency} ms (> ${LIMIT_MS})"; fi
fi
if printf '%s' "$states_b" | jq -e 'index("working") != null and ((.[index("working"):] | index("done")) != null or (.[index("working"):] | index("idle")) != null)' >/dev/null \
  && [ "$turn_b" -ge 1 ]; then
  vb=confirmed
else
  vb="refuted: no working -> done/idle with a turn"
fi

evidence="model=$MODEL; a (hook ask): latency=${latency} ms, blocked=$blocked, dialog on screen=$screen_dialog, statuses=$states_a || b (finished turn): statuses=$states_b turn=$turn_b"
if [ "$va" = confirmed ] && [ "$vb" = confirmed ]; then
  verdict=confirmed
else
  verdict="a: $va; b: $vb"
fi
spike_verdict "$ID" "$verdict" "$(hc_version), $(claude_version)" "$evidence"
