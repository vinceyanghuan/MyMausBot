#!/usr/bin/env bash
set -euo pipefail
[[ "$CANDIDATE" =~ ^[a-f0-9]{40}$ ]]
git bundle verify "$BUNDLE"
git -c fetch.fsckObjects=true fetch --no-tags "$BUNDLE" refs/heads/release-candidate
test "$(git rev-parse 'FETCH_HEAD^{commit}')" = "$CANDIDATE"
