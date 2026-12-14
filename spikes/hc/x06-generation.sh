#!/usr/bin/env bash
# hc proof 6: the protocol pin. `hello` reports the core's generation and
# features; a client asking for a generation the core does not speak gets a
# typed error. Gate: generation is an integer, and asking for generation + 1
# returns error.data.kind = "unsupported_generation".
set -u
. "$(dirname "$0")/../lib/lab.sh"
. "$(dirname "$0")/../lib/hc-lab.sh"
ID=x06-generation
hc_lab_ensure x06
dir=$(spike_workdir "$ID")

hc_rpc '{"jsonrpc":"2.0","id":1,"method":"hello","params":{}}' > "$dir/hello.json"
gen=$(jq -r '.result.generation // empty' "$dir/hello.json")
features=$(jq -c '.result.features // []' "$dir/hello.json")
case "$gen" in
  ''|*[!0-9]*) spike_verdict "$ID" "refuted: hello carried no integer generation" "$(hc_version)" "$(head -c 400 "$dir/hello.json")"; exit 1 ;;
esac
hc_rpc "{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"hello\",\"params\":{\"generation\":$gen}}" > "$dir/hello-same.json"
hc_rpc "{\"jsonrpc\":\"2.0\",\"id\":3,\"method\":\"hello\",\"params\":{\"generation\":$((gen + 1))}}" > "$dir/hello-next.json"
same_ok=$(jq -r '.result.generation != null' "$dir/hello-same.json")
mismatch=$(jq -c '.error // null' "$dir/hello-next.json")
kind=$(printf '%s' "$mismatch" | jq -r '.data.kind // empty')

evidence="generation=$gen features=$features; hello with generation $gen ok=$same_ok; hello with generation $((gen + 1)) -> $mismatch"
if [ "$same_ok" = true ] && [ "$kind" = unsupported_generation ]; then verdict=confirmed; else verdict="refuted: mismatch not reported as unsupported_generation"; fi
spike_verdict "$ID" "$verdict" "$(hc_version)" "$evidence"
