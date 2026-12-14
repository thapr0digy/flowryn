#!/usr/bin/env bash
# hc proof 7: ONE labelled terminal in the user's DEFAULT hc core, the core
# Herdr.app shows. Approved by the user on 2026-12-14 for task
# herdr-core-go-j2; run it only by name and only with that approval.
#
# It starts `echo flowryn spike; sleep 600` (no agent) labelled
# herdr.space=flowryn-spike and herdr.tab=<task>, confirms through hc that it
# is listed with those labels, holds it for HC_SPIKE_HOLD seconds (default 20)
# so a person can look in Herdr.app, then kills and removes that one address.
# It touches nothing else in the core, and refuses to run when the default
# core is not already up (any hc call would otherwise start one from this
# shell's environment).
set -u
. "$(dirname "$0")/../lib/lab.sh"
. "$(dirname "$0")/../lib/hc-lab.sh"
ID=x07-default-core
TASK=${HC_SPIKE_TASK:-herdr-core-go-j2}
HOLD=${HC_SPIKE_HOLD:-20}
NAME=flowryn-spike-${TASK: -2}

# The default core: no session or folder overrides, and none of this run's identity.
hc_lab_scrub
sock="$HOME/.local/state/herdr-core/default/default.sock"
python3 -I -c 'import socket,sys; s=socket.socket(socket.AF_UNIX); s.settimeout(2); s.connect(sys.argv[1])' "$sock" 2>/dev/null \
  || lab_die "blocked: the default core is not running at $sock (start Herdr.app first; this spike never starts it)"

addr=$(hc run --bg --no-parent --no-notify --name "$NAME" --label herdr.space=flowryn-spike --label "herdr.tab=$TASK" \
  --label flowryn_run=spike --json -- sh -c 'echo flowryn spike; sleep 600' | jq -r '.address // empty')
[ -n "$addr" ] || lab_die "launch failed in the default core"
cleanup() { hc kill "$addr" --json >/dev/null 2>&1; hc rm "$addr" --json >/dev/null 2>&1; }
trap cleanup EXIT
trap 'exit 130' INT TERM HUP

listed=$(hc ls --label herdr.space=flowryn-spike --label "herdr.tab=$TASK" --json | jq -c --arg a "$addr" '[.terminals[] | select(.address == $a)]')
labels=$(hc get "$addr" --json | jq -c '{labels, keep, state, title}')
echo "started $addr in the default core: $labels"
echo "look in Herdr.app for space flowryn-spike, tab $TASK; holding ${HOLD}s"
sleep "$HOLD"
screen=$(hc read "$addr" --json | jq -r '.text // ""' | grep -c 'flowryn spike' || true)
# Herdr.app adopting a labelled terminal turns keep on (api-mapping.md): a
# machine sign that the app saw it. Added after the 2026-12-14 run.
adopted=$(hc get "$addr" --json | jq -r '.keep')
cleanup
trap - EXIT
gone=$(hc ls --all --json | jq --arg a "$addr" '[.terminals[] | select(.address == $a)] | length')

evidence="address=$addr name=$NAME; listed by label=$listed; get=$labels; screen shows 'flowryn spike'=$screen; keep after ${HOLD}s (true = adopted by Herdr.app)=$adopted; after kill+rm still listed=$gone; Herdr.app visibility needs the user's eyes"
if [ "$(printf '%s' "$listed" | jq length)" = 1 ] && [ "$gone" = 0 ]; then
  verdict="confirmed (hc side); Herdr.app: ask the user"
else
  verdict="refuted: listed=$listed removed=$([ "$gone" = 0 ] && echo yes || echo no)"
fi
spike_verdict "$ID" "$verdict" "$(hc_version)" "$evidence"
