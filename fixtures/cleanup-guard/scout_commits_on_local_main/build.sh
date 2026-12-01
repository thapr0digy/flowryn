#!/usr/bin/env bash
# scout_commits_on_local_main - builds the git state and fake forge for this cleanup-guard case.
# Flowryn's own case (docs/notes/2026-12-01-a-scout-s-w2.md): a scout's commit, landed on local main.
# Usage: build.sh <out-dir>
# shellcheck source=../lib/build-common.sh
. "$(dirname "${BASH_SOURCE[0]}")/../lib/build-common.sh"
fx_init "${1:-}" "$(dirname "${BASH_SOURCE[0]}")"

fx_wt_commit_file threat-model.md "the scout's threat model" "Add the threat model"
git -C "$FX_PRIMARY" merge -q --ff-only "$(git -C "$FX_WT" rev-parse HEAD)"

fx_finish
