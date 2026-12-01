#!/usr/bin/env bash
# scout_local_only_commits_land_on_main - builds the git state and fake tools for this cleanup-order case.
# Flowryn's own case (docs/notes/2026-12-01-a-scout-s-w2.md): a local-only scout's commit lands before cleanup.
# Usage: build.sh <out-dir>
# shellcheck source=../lib/order-common.sh
. "$(dirname "${BASH_SOURCE[0]}")/../lib/order-common.sh"
fx_init "${1:-}" "$(dirname "${BASH_SOURCE[0]}")"

fx_wt_commit_file threat-model.md "the scout's threat model" "Add the threat model"

oc_finish
