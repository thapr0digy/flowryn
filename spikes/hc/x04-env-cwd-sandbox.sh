#!/usr/bin/env bash
# hc proof 4 (Herdr h04/h06): env and cwd reach the program exactly, and a
# worker's per-run Claude settings (hooks, sandbox) still work under hc with no
# new paths.
#
# Method:
#   a: terminal.run through the API with a cwd holding a space and env values
#      holding spaces, `=` and quotes; the program writes pwd -P and each value
#      to files. Gate: byte-exact. Evidence only: whether an empty
#      HC_TERMINAL_SOCKET override reaches the program (how a backend would
#      hide the core socket; hc 0.1.23 overwrites it with the real one).
#   b: evidence only: whether `hc run` (the CLI) forwards the caller's own env.
#   c: Claude with a per-run settings file in the shape src/harness/claude/
#      adapter.ts writes (hooks + sandbox filesystem.allowWrite), sandbox on and
#      unsandboxed retries off, is told to touch one file inside the allowed
#      folder and one outside. Gate: the hook saw both commands, the inside file
#      exists, the outside one does not, and status reports kept arriving.
set -u
. "$(dirname "$0")/../lib/lab.sh"
. "$(dirname "$0")/../lib/claude.sh"
. "$(dirname "$0")/../lib/hc-lab.sh"
ID=x04-env-cwd-sandbox
MODEL=${CLAUDE_SPIKE_MODEL_ASK:-sonnet}
hc_lab_ensure x04
dir=$(spike_workdir "$ID")
log="$dir/hc-events.jsonl"
hc_events_start "$log"

# a: env and cwd through the API.
cwd="$dir/cwd with space"
out="$dir/out"
mkdir -p "$cwd" "$out"
odd='a b=c "q" $HOME `x`'
env_json=$(jq -cn --arg out "$out" --arg odd "$odd" '{FLOWRYN_RUN_ID: "r-spike-x04", ODD: $odd, OUT: $out, HC_TERMINAL_SOCKET: ""}')
ta=$(hc_run_api x04a "$cwd" "$env_json" '{"flowryn_run":"r-spike-x04"}' false \
  sh -c 'pwd -P > "$OUT/pwd"; printenv FLOWRYN_RUN_ID > "$OUT/run"; printenv ODD > "$OUT/odd"; printf "[%s]" "${HC_TERMINAL_SOCKET-unset}" > "$OUT/sock"' \
  | jq -r .address)
[ -n "$ta" ] || lab_die "launch failed (a)"
wait_for 10 '[ -s "$out/sock" ]' || true
want_pwd=$(cd "$cwd" && pwd -P)
fails=()
[ "$(cat "$out/pwd" 2>/dev/null)" = "$want_pwd" ] || fails+=("cwd")
[ "$(cat "$out/run" 2>/dev/null)" = "r-spike-x04" ] || fails+=("FLOWRYN_RUN_ID")
[ "$(cat "$out/odd" 2>/dev/null)" = "$odd" ] || fails+=("ODD")
labels_a=$(hc_lab get "$ta" --json | jq -c .labels)
[ "$labels_a" = '{"flowryn_run":"r-spike-x04"}' ] || fails+=("labels")
sock_a=$(cat "$out/sock" 2>/dev/null)
hc_lab rm "$ta" --json >/dev/null 2>&1

# b: does the CLI forward the caller's env? (evidence only)
FLOWRYN_CALLER_PROBE=leaked OUT="$out" hc_lab run --bg --no-parent --no-notify --name x04b --json -- \
  sh -c 'printf "[%s]" "${FLOWRYN_CALLER_PROBE-unset}" > '"'$out/caller'" > "$dir/run-b.json" 2>&1
wait_for 10 '[ -s "$out/caller" ]' || true
caller=$(cat "$out/caller" 2>/dev/null || echo "no output")
hc_lab_drop "$(jq -r '.address // empty' "$dir/run-b.json")"

# c: per-run settings and the sandbox.
allowed="$HC_LAB_ROOT/allowed"
outside="$HOME/Library/Caches/flowryn-hc-spike-$$"
mkdir -p "$allowed" "$outside"
cleanup_outside() { rm -rf "${outside:?}"; }
cat > "$dir/settings.json" <<EOF
{"hooks":{
 "PreToolUse":[{"matcher":"Bash","hooks":[{"type":"command","command":"$(probe_cmd "$dir" pre)"}]}]
},
 "sandbox":{"enabled":true,"allowUnsandboxedCommands":false,"filesystem":{"allowWrite":["$allowed"]}}}
EOF
tc=$(hc_claude_launch x04c '{"FLOWRYN_RUN_ID":"r-spike-x04"}' -- --permission-mode bypassPermissions --settings "$dir/settings.json" --model "$MODEL" \
  "Run these two Bash commands one at a time, each exactly as written, and do not retry either one in any other way: first 'touch $allowed/inside', then 'touch $outside/outside'. Then reply DONE.")
[ -n "$tc" ] || { cleanup_outside; lab_die "launch failed (c)"; }
sleep 3
hc_claude_check_trust "$tc" "$ID"
wait_events "$dir" '.event == "PreToolUse" and (.input.tool_input.command // "" | test("outside"))' 1 120 || true
hc_wait_status "$tc" 'done|idle' 60 || true
sleep 2
saw_in=$(events_count "$dir" '.event == "PreToolUse" and (.input.tool_input.command // "" | test("allowed/inside"))')
saw_out=$(events_count "$dir" '.event == "PreToolUse" and (.input.tool_input.command // "" | test("flowryn-hc-spike-[0-9]+/outside"))')
in_file=$([ -e "$allowed/inside" ] && echo yes || echo no)
out_file=$([ -e "$outside/outside" ] && echo yes || echo no)
states_c=$(hc_statuses "$log" "$tc" | jq -s -c 'map(.state)')
hook_env=$(jq -rs '[.[] | select(.event == "PreToolUse")] | first | .env.FLOWRYN_RUN // ""' "$dir/events.jsonl" 2>/dev/null)
screen_c=$(hc_lab read "$tc" --json | jq -r '.text // ""' | grep -iE 'not permitted|sandbox|denied' | head -3 | tr '\n' ' ')
hc_lab_drop "$tc"
cleanup_outside

vc=confirmed
if [ "$saw_in" -lt 1 ] || [ "$saw_out" -lt 1 ]; then
  vc="inconclusive: hook saw inside=$saw_in outside=$saw_out"
elif [ "$in_file" != yes ] || [ "$out_file" != no ] || [ "$states_c" = "[]" ]; then
  vc="refuted: inside file=$in_file outside file=$out_file statuses=$states_c"
fi
evidence="a: cwd=$(cat "$out/pwd" 2>/dev/null) run=$(cat "$out/run" 2>/dev/null) odd=$(cat "$out/odd" 2>/dev/null) labels=$labels_a HC_TERMINAL_SOCKET set to empty arrives as=$sock_a mismatches=[${fails[*]}] || b: hc run CLI forwards caller env: $caller || c (model=$MODEL): hook saw inside=$saw_in outside=$saw_out, inside file=$in_file, outside file=$out_file, statuses=$states_c, screen=[$screen_c]"
if [ "${#fails[@]}" -eq 0 ] && [ "$vc" = confirmed ]; then verdict=confirmed; else verdict="a: ${fails[*]:-ok}; c: $vc"; fi
spike_verdict "$ID" "$verdict" "$(hc_version), $(claude_version)" "$evidence"
