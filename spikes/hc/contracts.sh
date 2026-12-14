#!/usr/bin/env bash
# Flowryn's contract checks with workers on herdr-core (docs/notes/2026-12-14-hc-backend-s5.md),
# in a scratch core: `flowryn doctor --contracts --verify-only --hc-socket <lab socket>`.
#
#   spikes/hc/contracts.sh               the terminal suite only (proofs 3-6; no harness, no model)
#   spikes/hc/contracts.sh claude|pi     the terminal suite, then that harness's suite on hc
#
# Nothing is recorded: a pass on a lab core proves hc, not the gate's Herdr. Pi plays the offline
# scripted model; Claude runs with your own sign-in, as every contract run does. Run outside a
# command sandbox: it starts a core, a scratch daemon and a worker.
set -u
. "$(dirname "$0")/../lib/lab.sh"
. "$(dirname "$0")/../lib/hc-lab.sh"

harness=${1:-}
case "$harness" in
  ""|claude|pi) ;;
  *) lab_die "usage: $0 [claude|pi]" ;;
esac
repo=$(cd "$SPIKES_ROOT/.." && pwd -P)

hc_lab_ensure contracts
socket=$(hc_lab_socket) || lab_die "no lab socket"
[ -S "$socket" ] || lab_die "the scratch core has no socket at $socket"

args=(doctor --contracts --verify-only --hc-socket "$socket")
# Without --harness, --hc-socket runs the terminal suite only.
[ -n "$harness" ] && args+=(--harness "$harness")
# The scratch core and the scratch daemon get no hc scope or XDG folders of the core: the daemon
# reaches the core by its socket alone.
env -u HC_SESSION -u XDG_CONFIG_HOME -u XDG_STATE_HOME -u XDG_RUNTIME_DIR bun "$repo/src/main.ts" "${args[@]}"
