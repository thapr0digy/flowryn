#!/usr/bin/env bash
# Reruns every hc go/no-go proof (x01..x06, x08), each in its own scratch core, and
# prints one PASS / FAIL / INCONCLUSIVE line per proof. x07 (the user's default
# core) never runs from here: run it by name, and only with the user's OK.
#   spikes/hc/run.sh [x01 x03 ...]
set -u
here=$(cd "$(dirname "$0")" && pwd)
results="${SPIKES_RUNS:-$here/../.runs}/results"
ids=("$@")
[ "${#ids[@]}" -gt 0 ] || ids=(x01 x02 x03 x04 x05 x06 x08)
status=0
for id in "${ids[@]}"; do
  case "$id" in x07*) echo "skip $id: run spikes/hc/x07-default-core.sh by name"; continue ;; esac
  script=$(ls "$here/$id"-*.sh 2>/dev/null | head -n 1)
  [ -n "$script" ] || { echo "FAIL $id: no script"; status=1; continue; }
  name=$(basename "$script" .sh)
  rm -f "$results/$name.json"
  "$script" > "${TMPDIR:-/tmp}/$name.out" 2>&1
  verdict=$(jq -r '.verdict // empty' "$results/$name.json" 2>/dev/null)
  case "$verdict" in
    confirmed) echo "PASS $name" ;;
    inconclusive*|blocked*) echo "INCONCLUSIVE $name: $verdict"; status=1 ;;
    '') echo "FAIL $name: no verdict (log: ${TMPDIR:-/tmp}/$name.out)"; status=1 ;;
    *) echo "FAIL $name: $verdict"; status=1 ;;
  esac
done
exit "$status"
