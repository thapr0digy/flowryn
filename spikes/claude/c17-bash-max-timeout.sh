#!/usr/bin/env bash
# Workers never block a tool call longer than 270 s (docs/notes/2026-12-14-workers-never-block-pc.md):
# what Claude does with a foreground Bash call that reaches its wait limit.
#   T1  a call asking for more (timeout 600000) returns to the model at the limit, not at its
#       own timeout or at the command's end.
#   T2  the command is moved to the background at the limit, not killed: it runs on to its end.
#   T3  a call with no timeout returns at the limit too.
#   T4  the end of a moved command reaches the model as a task notification.
#   T5  a moved command outlives its own smaller timeout (30000 on a 40 s command): the call's
#       timeout does not kill it once it is in the background.
#   T6  a foreground until-loop with a sleep inside, waiting on that moved command, is not refused
#       by Claude's sleep guard and returns once the command has ended (the background hold's wait).
#
# Method: the switch under test (C17_CAP_VAR, default CLAUDE_CODE_AUTO_BACKGROUND_TIMEOUT_MS) at
# 20000 in the pane's env. The model runs three foreground commands that each sleep 40 s and then
# touch a marker file: timeout 600000, none, and 30000. perl sleeps, because Claude Code 2.1.346
# refuses a foreground `sleep N && …` before it runs (pointing at Monitor or run_in_background).
# A PostToolUse probe logs each call's tool_response and when it came back; the spike then waits
# past the commands' ends and checks the markers.
# C17_CAP_VAR=BASH_MAX_TIMEOUT_MS reproduces the refuted variant: on 2.1.346 it does not cut a
# foreground call at 20000 (the calls ran their full 40 s), because the default timeout was unset:
# the cap is never below it (spike c18, T5).
set -u
. "$(dirname "$0")/../lib/lab.sh"
. "$(dirname "$0")/../lib/claude.sh"
ID=c17-bash-max-timeout
MODEL=${CLAUDE_SPIKE_MODEL:-haiku}
CAP_VAR=${C17_CAP_VAR:-CLAUDE_CODE_AUTO_BACKGROUND_TIMEOUT_MS}
CAP_MS=${C17_CAP_MS:-20000}
lab_ensure

dir=$(spike_workdir "$ID")
cat > "$dir/settings.json" <<EOF
{"permissions":{"allow":["Bash(perl *)","Bash(echo *)","Bash(until *)"]},
 "hooks":{
 "SessionStart":[{"hooks":[{"type":"command","command":"$(probe_cmd "$dir" ss)"}]}],
 "UserPromptSubmit":[{"hooks":[{"type":"command","command":"$(probe_cmd "$dir" prompt)"}]}],
 "PreToolUse":[{"matcher":"Bash","hooks":[{"type":"command","command":"$(probe_cmd "$dir" prebash)"}]}],
 "PostToolUse":[{"matcher":"Bash","hooks":[{"type":"command","command":"$(probe_cmd "$dir" postbash)"}]}],
 "PostToolUseFailure":[{"matcher":"Bash","hooks":[{"type":"command","command":"$(probe_cmd "$dir" failbash)"}]}],
 "Stop":[{"hooks":[{"type":"command","command":"$(probe_cmd "$dir" stop)"}]}]
}}
EOF

long() { printf "perl -e 'sleep 40' && touch %s/marker-%s" "$dir" "$1"; }
pane=$(claude_launch "$dir" "$ID" "$CAP_VAR=$CAP_MS" -- --settings "$dir/settings.json" --model "$MODEL" --permission-mode auto) || lab_die "launch failed"
claude_wait_ready "$dir" || lab_die "no SessionStart"
claude_send "$pane" "Do exactly this, in order, with nothing else: 0) run the Bash command \`echo cap=\$$CAP_VAR\`; 1) run the Bash command \`$(long a)\` in the foreground (run_in_background false) with timeout 600000; 2) when it returns, whatever it says, run the Bash command \`$(long b)\` in the foreground with no timeout parameter; 3) when it returns, run the Bash command \`$(long c)\` in the foreground with timeout 30000; 4) when it returns, run the Bash command \`until [ -f $dir/marker-c ]; do sleep 2; done; echo waited\` in the foreground with timeout 120000; 5) when that returns, run \`echo spike-done\` and stop. Do not wait for anything else and do not run anything else."
wait_events "$dir" '.label == "prebash" and (.input.tool_input.command // "" | contains("spike-done"))' 1 300 || true
# Each command sleeps 40 s from its start; give the last one time to end if it survived.
sleep 50
lab_pane_read "$pane" 60 > "$dir/screen.txt"
claude_stop "$pane"

first_t() { # <labels jq> <marker>
  jq -rs --arg m "marker-$2" "[.[] | select(($1) and (.input.tool_input.command // \"\" | contains(\$m)))] | first | .t // 0" "$dir/events.jsonl"
}
took() { # <marker>: seconds from the call to its return
  awk -v a="$(first_t '.label == "prebash"' "$1")" -v b="$(first_t '.label == "postbash" or .label == "failbash"' "$1")" \
    'BEGIN { if (a == 0 || b == 0) print "-"; else printf "%.0f", (b - a) / 1000 }'
}
response() { # <marker>
  jq -cs --arg m "marker-$1" '[.[] | select((.label == "postbash" or .label == "failbash") and (.input.tool_input.command // "" | contains($m)))] | first | (.input.tool_response // .input.error) // null' "$dir/events.jsonl"
}
has() { [ -f "$dir/marker-$1" ] && echo yes || echo no; }
within() { [ "$1" != "-" ] && [ "$1" -ge 15 ] && [ "$1" -le 35 ]; }
seen_cap=$(jq -rs '[.[] | select(.label == "postbash" and (.input.tool_input.command // "" | startswith("echo cap=")))] | first | .input.tool_response.stdout // "-"' "$dir/events.jsonl")
took_a=$(took a); took_b=$(took b); took_c=$(took c)
transcript=$(claude_transcript "$dir")
T1=no; within "$took_a" && T1=yes
T2=no; [ "$(has a)" = yes ] && [ "$(has b)" = yes ] && T2=yes
T3=no; within "$took_b" && T3=yes
T4=no; [ -n "$transcript" ] && [ -f "$transcript" ] && grep -q 'task-notification' "$transcript" && T4=yes
T5=$(has c)
waited=$(jq -rs '[.[] | select((.label == "postbash" or .label == "failbash") and (.input.tool_input.command // "" | startswith("until ")))] | first | "\(.label) \((.input.tool_response.stdout // .input.error // "") | tostring | .[0:120])"' "$dir/events.jsonl")
T6=no; case "$waited" in "postbash waited"*) T6=yes ;; esac
resp_a=$(response a)
evidence="model=$MODEL $CAP_VAR=${CAP_MS}ms (Bash saw $seen_cap); T1=$T1 (a returned after ${took_a}s) T2=$T2 (markers a=$(has a) b=$(has b)) T3=$T3 (b returned after ${took_b}s) T4=$T4 T5=$T5 (c returned after ${took_c}s) T6=$T6 (until-loop: $waited); response_a=${resp_a:0:200}; response_c=$(response c | cut -c1-200)"
if [ "$T1" = yes ] && [ "$T2" = yes ] && [ "$T3" = yes ] && [ "$T4" = yes ] && [ "$T6" = yes ]; then verdict=confirmed
elif [ "$T1" = yes ] && [ "$T2" = no ]; then verdict=refuted
else verdict=partial
fi
spike_verdict "$ID" "$verdict" "$(claude_version)" "$evidence"
