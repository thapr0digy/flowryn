#!/usr/bin/env bash
# A waiting worker stops its leftover jobs (docs/notes/2026-12-31-a-worker-idle-p7.md): what Claude
# writes when a background Bash job is stopped with TaskStop.
#   T1  TaskStop's result is in the transcript as a user line whose toolUseResult starts
#       {"message":"Successfully stopped task: <id>, the string Flowryn reads as the job's end.
#   T2  no <task-notification> naming the job follows, so nothing else marks its end.
#   T3  the command is killed: its marker is never written.
#
# Method: print mode (the lab needs Herdr's default session; nothing here depends on the TUI). One
# background `perl -e 'sleep 40' && touch <marker>`, stopped with TaskStop at once, then a 50 s
# foreground perl so the session outlives the command's own end. perl sleeps, because Claude refuses
# a foreground `sleep N && ...`.
set -u
. "$(dirname "$0")/../lib/lab.sh"
. "$(dirname "$0")/../lib/claude.sh"
ID=c19-taskstop-no-notice
MODEL=${CLAUDE_SPIKE_MODEL:-haiku}
mkdir -p "$SPIKES_RUNS/results"

dir=$(spike_workdir "$ID")
cat > "$dir/settings.json" <<EOF
{"permissions":{"allow":["Bash(perl *)","Bash(echo *)","TaskStop"]},
 "hooks":{
 "SessionStart":[{"hooks":[{"type":"command","command":"$(probe_cmd "$dir" ss)"}]}],
 "PostToolUse":[{"hooks":[{"type":"command","command":"$(probe_cmd "$dir" post)"}]}],
 "Stop":[{"hooks":[{"type":"command","command":"$(probe_cmd "$dir" stop)"}]}]
}}
EOF

prompt="Do exactly this, in order, with nothing else: 1) run the Bash command \`perl -e 'sleep 40' && touch $dir/marker\` with run_in_background true; 2) at once, stop that background task with the TaskStop tool, passing its task id; 3) run the Bash command \`perl -e 'sleep 50' && echo waited\` in the foreground (run_in_background false) with timeout 60000; 4) run \`echo spike-done\` and stop."
lab_scrub_env
(cd "$CLAUDE_SPIKE_CWD" && timeout 240 claude -p --setting-sources user --settings "$dir/settings.json" --model "$MODEL" --permission-mode auto "$prompt" > "$dir/print.txt" 2>&1)

job=$(jq -rs '[.[] | select(.label == "post" and .input.tool_name == "Bash")] | first | .input.tool_response.backgroundTaskId // ""' "$dir/events.jsonl")
transcript=$(jq -rs '[.[] | select(.label == "ss")] | first | .input.transcript_path // ""' "$dir/events.jsonl")
T1=no; T2=no; T3=no
if [ -n "$job" ] && [ -f "$transcript" ]; then
  grep -F '"type":"user"' "$transcript" | grep -qF "\"toolUseResult\":{\"message\":\"Successfully stopped task: $job" && T1=yes
  grep -qF "<task-id>$job</task-id>" "$transcript" || T2=yes
fi
[ -f "$dir/marker" ] || T3=yes
evidence="model=$MODEL job=${job:-none} T1=$T1 (stop result line) T2=$T2 (no notice for the job) T3=$T3 (marker not written)"
if [ "$T1" = yes ] && [ "$T2" = yes ] && [ "$T3" = yes ]; then verdict=confirmed
elif [ "$T1" = no ]; then verdict=refuted
else verdict=partial
fi
spike_verdict "$ID" "$verdict" "$(claude_version)" "$evidence"
