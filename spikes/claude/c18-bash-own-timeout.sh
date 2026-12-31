#!/usr/bin/env bash
# A worker's wait never outlasts the 5-minute prompt cache (docs/notes/2026-12-31-a-worker-s-b7.md):
# what Claude does with a Bash call at its own timeout, what BASH_DEFAULT_TIMEOUT_MS does, how one
# reply's Bash calls are scheduled, and what the transcript holds when the PreToolUse hook runs.
#   T1  a foreground call with timeout 5000 on a 12 s command returns at about 5 s, moved to the
#       background (backgroundTaskId), and the command runs on to its end (marker written).
#   T2  with BASH_DEFAULT_TIMEOUT_MS=5000 in the pane env, a call with no timeout does the same.
#   T3  two foreground calls in one reply run in series: the second starts after the first ends.
#   T4  when the PreToolUse hook runs for a reply's later call (serial-two, after serial-one ran), the
#       transcript holds the assistant line with its tool_use_id and a main-thread "api-request" line
#       before it (the reply's start). A reply's first call may not be on disk yet: Claude writes the
#       transcript lazily (seen 2026-12-31: 1 of 5 calls found, the later one). The cache-wait rule
#       then times a first call from its reply's request line, which is on disk (seen by hand; the note).
#   T5  BASH_MAX_TIMEOUT_MS=8000 on a 20 s command whose own timeout is 30000, one session each: with
#       BASH_DEFAULT_TIMEOUT_MS=5000 the call is moved to the background at 8 s; with 12000 it is moved
#       at 12 s, because the cap is never below the default timeout; with no default set (120 s) the
#       cap does not cut it, and the call runs its full 20 s. Every command runs to its end.
#
# Method: CLAUDE_CODE_AUTO_BACKGROUND_TIMEOUT_MS=270000 as every worker has it (spike c17), plus
# BASH_DEFAULT_TIMEOUT_MS=5000 (T5 sets its own). perl sleeps, because Claude refuses a foreground `sleep N && ...`.
# The PreToolUse probe's ctl script reads the transcript itself and logs what it found.
set -u
. "$(dirname "$0")/../lib/lab.sh"
. "$(dirname "$0")/../lib/claude.sh"
ID=c18-bash-own-timeout
MODEL=${CLAUDE_SPIKE_MODEL:-haiku}
mkdir -p "$SPIKES_RUNS/results"

dir=$(spike_workdir "$ID")
mkdir -p "$dir/ctl"
cat > "$dir/settings.json" <<EOF
{"permissions":{"allow":["Bash(perl *)","Bash(echo *)"]},
 "hooks":{
 "SessionStart":[{"hooks":[{"type":"command","command":"$(probe_cmd "$dir" ss)"}]}],
 "PreToolUse":[{"matcher":"Bash","hooks":[{"type":"command","command":"$(probe_cmd "$dir" prebash)"}]}],
 "PostToolUse":[{"matcher":"Bash","hooks":[{"type":"command","command":"$(probe_cmd "$dir" postbash)"}]}],
 "Stop":[{"hooks":[{"type":"command","command":"$(probe_cmd "$dir" stop)"}]}]
}}
EOF
# T4: at PreToolUse, find this call's assistant line and the last api-request line before it.
cat > "$dir/ctl/prebash.sh" <<'EOF'
id=$(printf '%s' "$HOOK_INPUT" | jq -r '.tool_use_id // ""')
transcript=$(printf '%s' "$HOOK_INPUT" | jq -r '.transcript_path // ""')
found=no; request_ts=""; tool_ts=""
if [ -n "$id" ] && [ -f "$transcript" ]; then
  line=$(grep -n -F "\"id\":\"$id\"" "$transcript" | grep -F '"type":"assistant"' | head -1 | cut -d: -f1)
  if [ -n "$line" ]; then
    found=yes
    tool_ts=$(sed -n "${line}p" "$transcript" | jq -r '.timestamp // ""')
    request_ts=$(head -n "$line" "$transcript" | grep -F '"type":"api-request"' | grep -E '"querySource":"(repl_main_thread|sdk)"' | tail -1 | jq -r '.timestamp // ""')
  fi
fi
# Sourced by probe-hook.sh, whose $dir is this spike's directory.
jq -cn --arg id "$id" --arg found "$found" --arg request "$request_ts" --arg tool "$tool_ts" --argjson now "$start_ms" \
  '{id: $id, found: $found, request_ts: $request, tool_ts: $tool, now: $now}' >> "$dir/pre-transcript.jsonl"
EOF

long() { printf "perl -e 'sleep 12' && touch %s/marker-%s" "$dir" "$1"; }
prompt="Do exactly this, in order, with nothing else: 1) run the Bash command \`$(long a)\` in the foreground (run_in_background false) with timeout 5000; 2) when it returns, whatever it says, run the Bash command \`$(long b)\` in the foreground with no timeout parameter; 3) when it returns, send ONE reply with TWO Bash tool calls in it, both in the foreground with timeout 30000: \`perl -e 'sleep 8' && echo serial-one\` and \`perl -e 'sleep 8' && echo serial-two\`; 4) when both return, run \`echo spike-done\` and stop. Do not wait for anything else."
# Print mode, not a lab pane: nothing here depends on the TUI, and the lab needs Herdr's default session running.
lab_scrub_env
unset BASH_DEFAULT_TIMEOUT_MS BASH_MAX_TIMEOUT_MS
print_session() { # <output name> <prompt> [KEY=VALUE ...]
  local out=$1 text=$2
  shift 2
  (cd "$CLAUDE_SPIKE_CWD" && env CLAUDE_CODE_AUTO_BACKGROUND_TIMEOUT_MS=270000 "$@" \
    timeout 240 claude -p --setting-sources user --settings "$dir/settings.json" --model "$MODEL" --permission-mode auto "$text" > "$dir/$out.txt" 2>&1)
}
print_session print "$prompt" BASH_DEFAULT_TIMEOUT_MS=5000
# The moved commands sleep 12 s from their start; let them end.
sleep 15

at() { # <label> <needle>: the first probe time of that label for a command containing needle
  jq -rs --arg l "$1" --arg m "$2" '[.[] | select(.label == $l and (.input.tool_input.command // "" | contains($m)))] | first | .t // 0' "$dir/events.jsonl"
}
secs() { awk -v a="$1" -v b="$2" 'BEGIN { if (a == 0 || b == 0) print "-"; else printf "%.0f", (b - a) / 1000 }'; }
moved() { # <needle>
  jq -rs --arg m "$1" '[.[] | select(.label == "postbash" and (.input.tool_input.command // "" | contains($m)))] | first | (.input.tool_response.backgroundTaskId // "") | tostring' "$dir/events.jsonl"
}
has() { [ -f "$dir/marker-$1" ] && echo yes || echo no; }
quick() { [ "$1" != "-" ] && [ "$1" -le 9 ]; }
took_a=$(secs "$(at prebash marker-a)" "$(at postbash marker-a)")
took_b=$(secs "$(at prebash marker-b)" "$(at postbash marker-b)")
T1=no; quick "$took_a" && [ -n "$(moved marker-a)" ] && [ "$(has a)" = yes ] && T1=yes
T2=no; quick "$took_b" && [ -n "$(moved marker-b)" ] && [ "$(has b)" = yes ] && T2=yes
one_end=$(at postbash serial-one); two_start=$(at prebash serial-two)
T3=no; [ "$one_end" != 0 ] && [ "$two_start" != 0 ] && [ "$two_start" -ge "$one_end" ] && T3=yes
pre="$dir/pre-transcript.jsonl"
calls=$( [ -f "$pre" ] && wc -l < "$pre" | tr -d ' ' || echo 0)
complete=$( [ -f "$pre" ] && jq -s '[.[] | select(.found == "yes" and .request_ts != "")] | length' "$pre" || echo 0)
two_id=$(jq -rs '[.[] | select(.label == "prebash" and (.input.tool_input.command // "" | contains("serial-two")))] | first | .input.tool_use_id // ""' "$dir/events.jsonl")
later=$( [ -f "$pre" ] && jq -rs --arg id "$two_id" '[.[] | select(.id == $id and .found == "yes" and .request_ts != "")] | length' "$pre" || echo 0)
T4=no; [ -n "$two_id" ] && [ "$later" = 1 ] && T4=yes
# T5 runs after T4 is read, so its calls do not count there. Its three sessions run side by side.
capped() { # <name> [KEY=VALUE ...]: one 20 s foreground call with timeout 30000 under BASH_MAX_TIMEOUT_MS=8000
  local name=$1
  shift
  print_session "print-$name" "Run the Bash command \`perl -e 'sleep 20' && touch $dir/marker-$name\` once, in the foreground (run_in_background false) with timeout 30000. When it returns, whatever it says, stop. Do not run anything else." BASH_MAX_TIMEOUT_MS=8000 "$@"
}
capped max-low BASH_DEFAULT_TIMEOUT_MS=5000 &
capped max-raised BASH_DEFAULT_TIMEOUT_MS=12000 &
capped max-alone &
wait
sleep 15
took_low=$(secs "$(at prebash marker-max-low)" "$(at postbash marker-max-low)")
took_raised=$(secs "$(at prebash marker-max-raised)" "$(at postbash marker-max-raised)")
took_alone=$(secs "$(at prebash marker-max-alone)" "$(at postbash marker-max-alone)")
between() { [ "$1" != "-" ] && [ "$1" -ge "$2" ] && [ "$1" -le "$3" ]; }
T5=no
between "$took_low" 7 10 && [ -n "$(moved marker-max-low)" ] && [ "$(has max-low)" = yes ] &&
  between "$took_raised" 11 15 && [ -n "$(moved marker-max-raised)" ] && [ "$(has max-raised)" = yes ] &&
  between "$took_alone" 19 25 && [ -z "$(moved marker-max-alone)" ] && [ "$(has max-alone)" = yes ] && T5=yes
evidence="model=$MODEL auto-background 270000, BASH_DEFAULT_TIMEOUT_MS=5000; T1=$T1 (timeout 5000: returned after ${took_a}s, moved=$(moved marker-a), marker a=$(has a)) T2=$T2 (no timeout: returned after ${took_b}s, moved=$(moved marker-b), marker b=$(has b)) T3=$T3 (serial-one ended $one_end, serial-two started $two_start) T4=$T4 (serial-two found its line and request: $later; all calls found: $complete of $calls) T5=$T5 (BASH_MAX_TIMEOUT_MS=8000, timeout 30000: default 5000 returned after ${took_low}s, moved=$(moved marker-max-low), marker=$(has max-low); default 12000 after ${took_raised}s, moved=$(moved marker-max-raised), marker=$(has max-raised); no default after ${took_alone}s, moved=$(moved marker-max-alone), marker=$(has max-alone))"
if [ "$T1" = yes ] && [ "$T2" = yes ] && [ "$T3" = yes ] && [ "$T4" = yes ] && [ "$T5" = yes ]; then verdict=confirmed
elif [ "$T4" = no ]; then verdict=refuted
else verdict=partial
fi
spike_verdict "$ID" "$verdict" "$(claude_version)" "$evidence"
