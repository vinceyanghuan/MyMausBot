#!/bin/bash
set -euo pipefail

die() { printf '%s\n' "$*" >&2; exit 1; }
[[ $# == 4 ]] || die "Usage: $0 OFFICIAL_TAG OFFICIAL_ZIP_URL SHA256 OUTPUT_DIRECTORY"
tag=$1
url=$2
digest=$3
[[ $tag =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "Invalid stable release tag"
[[ $url == "https://github.com/milind-soni/OpenMausBot/releases/download/$tag/OpenMausBot-${tag#v}-arm64.zip" ]] || die "Unexpected official release URL"
[[ $digest =~ ^[0-9a-f]{64}$ ]] || die "Expected lowercase SHA-256"
[[ $(uname -sm) == 'Darwin arm64' ]] || die "Apple Silicon macOS required"
kit=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd -P)
[[ $tag == "$(node -p 'require(process.argv[1]).upstreamTag' "$kit/mac/pins.json")" ]] || die "Tag differs from downstream pin"

export TMPDIR=/private/tmp
work=$(mktemp -d "$TMPDIR/mmb-download.XXXXXX")
trap 'rm -rf -- "$work"' EXIT
mkdir -p -- "$4"
out=$(cd -- "$4" && pwd -P)
df -h "$work" "$out"
curl --fail --show-error --silent --location --proto '=https' --proto-redir '=https' \
  --retry 3 --output "$work/official.zip" "$url"
(cd "$work" && printf '%s  official.zip\n' "$digest" | shasum -a 256 -c -)
ditto -x -k "$work/official.zip" "$work/input"
rm "$work/official.zip"
unset OMB_BUILD_DEPS OMB_ELECTRON_DIST
OMB_OFFICIAL_APP="$work/input/OpenMausBot.app" "$kit/rebuild-mac.sh" --public "$tag" "$out"
