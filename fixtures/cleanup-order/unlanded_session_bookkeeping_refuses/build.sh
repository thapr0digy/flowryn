#!/usr/bin/env bash
# unlanded_session_bookkeeping_refuses - builds the git state and fake tools for this cleanup-order case.
# Flowryn's own case (cleanup-of-a-7z): unlanded work whose one change is an untracked .claude/SESSION.md.
# Usage: build.sh <out-dir>
# shellcheck source=../lib/order-common.sh
. "$(dirname "${BASH_SOURCE[0]}")/../lib/order-common.sh"
fx_init "${1:-}" "$(dirname "${BASH_SOURCE[0]}")"

fx_wt_commit "unpushed work"

oc_finish
mkdir -p "$FX_WT/.claude"
printf '%s\n' "# Session State" > "$FX_WT/.claude/SESSION.md"
