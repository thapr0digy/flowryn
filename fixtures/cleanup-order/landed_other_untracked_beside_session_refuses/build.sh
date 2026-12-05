#!/usr/bin/env bash
# landed_other_untracked_beside_session_refuses - builds the git state and fake tools for this cleanup-order case.
# Flowryn's own case (cleanup-of-a-7z): landed work with another untracked file beside .claude/SESSION.md.
# Usage: build.sh <out-dir>
# shellcheck source=../lib/order-common.sh
. "$(dirname "${BASH_SOURCE[0]}")/../lib/order-common.sh"
fx_init "${1:-}" "$(dirname "${BASH_SOURCE[0]}")"

oc_land_shippable_commit

oc_finish
mkdir -p "$FX_WT/.claude"
printf '%s\n' "# Session State" > "$FX_WT/.claude/SESSION.md"
printf '%s\n' "not bookkeeping" > "$FX_WT/.claude/notes.md"
