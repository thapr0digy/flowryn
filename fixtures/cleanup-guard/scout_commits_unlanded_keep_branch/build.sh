#!/usr/bin/env bash
# scout_commits_unlanded_keep_branch - builds the git state and fake forge for this cleanup-guard case.
# Flowryn's own case (docs/notes/2026-12-01-a-scout-s-w2.md): a scout that committed in its worktree.
# Usage: build.sh <out-dir>
# shellcheck source=../lib/build-common.sh
. "$(dirname "${BASH_SOURCE[0]}")/../lib/build-common.sh"
fx_init "${1:-}" "$(dirname "${BASH_SOURCE[0]}")"

fx_wt_commit_file threat-model.md "the scout's threat model" "Add the threat model"

fx_finish
