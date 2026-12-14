#!/usr/bin/env bash
# hc proof 1 (Herdr c12 case c, c04): a Bash tool call running over 2 minutes
# never reads `blocked` while it runs, and an interrupt on a long tool stops it.
#
# Method: Claude (bypassPermissions, the worker's 270 s auto-background value)
# in a scratch hc core is told to run `perl -e 'sleep 150'` with a 10-minute
# timeout.
# PreToolUse/PostToolUse probes time the tool; every hc status event in that
# window is checked. Gate: the tool ran >= 140 s and no status in the window
# read blocked. Then (evidence, not a gate) a second long command is
# interrupted with `hc interrupt` and its reported outcome recorded.
set -u
. "$(dirname "$0")/../lib/lab.sh"
. "$(dirname "$0")/../lib/claude.sh"
. "$(dirname "$0")/../lib/hc-lab.sh"
ID=x01-long-tool
MODEL=${CLAUDE_SPIKE_MODEL_ASK:-sonnet}
hc_lab_ensure x01
dir=$(spike_workdir "$ID")
cat > "$dir/settings.json" <<EOF
{"hooks":{
 "PreToolUse":[{"matcher":"Bash","hooks":[{"type":"command","command":"$(probe_cmd "$dir" pre)"}]}],
 "PostToolUse":[{"matcher":"Bash","hooks":[{"type":"command","command":"$(probe_cmd "$dir" post)"}]}],
 "PostToolUseFailure":[{"matcher":"Bash","hooks":[{"type":"command","command":"$(probe_cmd "$dir" fail)"}]}]
}}
EOF
hc_events_start "$dir/hc-events.jsonl"
# perl, not sleep: Claude Code 2.1.346's Bash tool refuses a foreground
# `sleep N` before any hook runs (as spike c17 found).
prompt="Use the Bash tool to run exactly this command in the foreground, with the timeout parameter set to 600000: perl -e 'sleep 150'; echo slept. Do not run it in the background. Then reply DONE."
t=$(hc_claude_launch x01 '{"CLAUDE_CODE_AUTO_BACKGROUND_TIMEOUT_MS":"270000"}' -- \
  --permission-mode bypassPermissions --settings "$dir/settings.json" --model "$MODEL" "$prompt")
[ -n "$t" ] || lab_die "launch failed"
sleep 3
hc_claude_check_trust "$t" "$ID"

long='.event == "PreToolUse" and (.input.tool_input.command // "" | test("sleep 150"))'
wait_events "$dir" "$long" 1 120 || {
  spike_verdict "$ID" "inconclusive: Claude never started the sleep 150 tool" "$(hc_version), $(claude_version)" \
    "statuses: $(hc_statuses "$dir/hc-events.jsonl" "$t" | jq -s -c 'map(.state)')"
  exit 1
}
done_filter='(.event == "PostToolUse" or .event == "PostToolUseFailure") and (.input.tool_input.command // "" | test("sleep 150"))'
wait_events "$dir" "$done_filter" 1 300 || true
hc_wait_status "$t" 'done|idle' 60 || true

pre_t=$(jq -rs "[.[] | select($long)] | first | .t" "$dir/events.jsonl")
post_t=$(jq -rs "[.[] | select($done_filter)] | first | .t // 0" "$dir/events.jsonl")
ran_ms=$(( post_t > 0 ? post_t - pre_t : 0 ))
window=$(hc_statuses "$dir/hc-events.jsonl" "$t" | jq -s -c --argjson a "$pre_t" --argjson b "$post_t" \
  '[.[] | select(.ms != null and .ms >= $a and ($b == 0 or .ms <= $b))]')
blocked_in_window=$(printf '%s' "$window" | jq '[.[] | select(.state == "blocked")] | length')
last_before=$(hc_statuses "$dir/hc-events.jsonl" "$t" | jq -s -r --argjson a "$pre_t" '[.[] | select(.ms != null and .ms <= $a)] | last | .state // "none"')
all_states=$(hc_statuses "$dir/hc-events.jsonl" "$t" | jq -s -c 'map(.state)')

# c04 equivalent: interrupt a second long tool.
interrupt="not run"
second="Use the Bash tool to run exactly: perl -e 'sleep 120' (timeout parameter 600000, foreground)."
if hc_lab send "$t" "$second" --if idle --json > "$dir/send2.json" 2>&1 \
  || hc_lab send "$t" "$second" --json > "$dir/send2.json" 2>&1; then
  if wait_events "$dir" '.event == "PreToolUse" and (.input.tool_input.command // "" | test("sleep 120"))' 1 90; then
    sleep 5
    interrupt=$(hc_lab interrupt "$t" --json 2>&1 | jq -c . 2>/dev/null || echo "interrupt failed")
    hc_wait_status "$t" 'idle|done' 20 || true
    interrupt="$interrupt; status after: $(hc_lab get "$t" --json | jq -r '.status.state // "null"')"
  else
    interrupt="second tool never started"
  fi
fi
hc_lab_drop "$t"

evidence="model=$MODEL; tool ran ${ran_ms} ms; status before tool=$last_before; statuses in tool window=$(printf '%s' "$window" | jq -c 'map(.state)'); all statuses=$all_states; interrupt (c04): $interrupt"
if [ "$post_t" -eq 0 ]; then
  verdict="inconclusive: no PostToolUse for sleep 150"
elif [ "$ran_ms" -lt 140000 ]; then
  verdict="inconclusive: the tool ended after ${ran_ms} ms (< 140 s)"
elif [ "$blocked_in_window" -eq 0 ] && [ "$last_before" != blocked ]; then
  verdict=confirmed
else
  verdict="refuted: blocked read during a long tool"
fi
spike_verdict "$ID" "$verdict" "$(hc_version), $(claude_version)" "$evidence"
