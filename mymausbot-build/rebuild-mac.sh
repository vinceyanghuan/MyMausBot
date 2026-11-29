#!/bin/bash
set -euo pipefail

die() {
  printf '%s\n' "$*" >&2
  exit 1
}

if [[ $# != 0 ]]; then
  printf 'Usage: %s\n' "$0" >&2
  exit 2
fi

script_dir=$(CDPATH= cd -- "$(dirname "$0")" && pwd -P)
repo=$(git -C "$script_dir" rev-parse --show-toplevel)
revision=$(git -C "$repo" rev-parse HEAD)
if ! git -C "$repo" show "$revision:mymausbot-build/rebuild-mac.sh" 2>/dev/null | cmp -s - "$script_dir/rebuild-mac.sh"; then
  die 'Run the committed build script from a downstream HEAD containing mymausbot-build/.'
fi

[[ $(uname -sm) == 'Darwin arm64' ]] || die 'Apple Silicon macOS required.'
node -e 'if (+process.versions.node.split(".")[0] < 24) throw Error("Node 24+ required")'

official=$(CDPATH= cd -- "${OMB_OFFICIAL_APP:-/Applications/OpenMausBot.app}" && pwd -P)
export OMB_OFFICIAL_APP="$official"
codesign --verify --deep --strict -R='anchor apple generic and identifier "com.openmausbot.app" and certificate leaf[subject.OU] = "993D98NH4J"' "$official"
version=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$official/Contents/Info.plist")

deps=""
if [[ -n ${OMB_BUILD_DEPS:-} ]]; then
  deps=$(CDPATH= cd -- "$OMB_BUILD_DEPS" && pwd -P)
fi
runtime=""
if [[ -n ${OMB_ELECTRON_DIST:-} ]]; then
  runtime=$(CDPATH= cd -- "$OMB_ELECTRON_DIST" && pwd -P)
fi

export TMPDIR="${TMPDIR:-/private/tmp}"
scratch=$(mktemp -d "${TMPDIR%/}/mymausbot-build.XXXXXX")
printf 'Downstream commit: %s\nBuild directory: %s\n' "$revision" "$scratch"
mkdir "$scratch/src"
git -C "$repo" archive "$revision" | tar -xf - -C "$scratch/src"
cd "$scratch/src"

kit="$PWD/mymausbot-build"
pins="$kit/mac/pins.json"
upstream_tag=$(node -p 'require(process.argv[1]).upstreamTag' "$pins")
upstream_commit=$(node -p 'require(process.argv[1]).upstreamCommit' "$pins")
build_number=$(node -p 'require(process.argv[1]).buildNumber' "$pins")
git -C "$repo" merge-base --is-ancestor "$upstream_commit" "$revision" ||
  die "The downstream commit must contain pinned upstream $upstream_tag ($upstream_commit). Fetch the release history if the clone is shallow."
[[ "v$version" == "$upstream_tag" ]] || die "Expected official OpenMausBot $upstream_tag, found v$version."
[[ $(node -p 'require("./package.json").version') == "$version" ]] || die "Downstream package version must match the official app ($version)."

if [[ -n "$deps" ]]; then
  cmp pnpm-lock.yaml "$deps/pnpm-lock.yaml"
  [[ -d "$deps/node_modules" ]] || die 'OMB_BUILD_DEPS must contain node_modules.'
  ln -s "$deps/node_modules" node_modules
else
  pnpm install --frozen-lockfile
fi

node --test electron/lan-computers.node-test.mjs electron/server-supervisor.node-test.mjs
pnpm exec vitest run server/ego-lite-consent.test.ts server/ego-lite-page.test.ts server/surface.test.ts server/host-lazy-claim.e2e.test.ts
pnpm run build:server
pnpm exec vite build
pnpm exec tsc -p tsconfig.companion.build.json
node scripts/mark-module-scope.mjs dist-companion
node scripts/smoke-packaged-server.mjs

runtime=${runtime:-"$PWD/node_modules/electron/dist"}
[[ $(cat "$runtime/version") == "$(node -p 'require("electron/package.json").version')" ]] || die 'Electron runtime version must match the installed package.'
ditto "$runtime" "$scratch/electron-runtime"

resources="$official/Contents/Resources"
mkdir -p dist-native/{arm64,cloudflared/darwin-arm64,browser,duckdb/darwin-arm64}
ditto "$resources/cua-driver" dist-native/arm64/cua-driver
ditto "$resources/cua-sdk" dist-native/arm64/cua-sdk
ditto "$resources/android-platform-tools" dist-native/android-platform-tools
ditto "$resources/duckdb" dist-native/duckdb/darwin-arm64
ditto "$resources/cloudflared" dist-native/cloudflared/darwin-arm64
ditto "$resources/browser-engine" dist-native/browser/darwin-arm64

python3 -B "$kit/mac/package.py" icon "$kit/MyMausBot-sci-fi.png" "$PWD"
node electron/build-speech-helper.mjs
cp "$kit/mac/config.cjs" local-config.cjs
cp "$kit/mac/resources.mjs" local-resources.mjs
node local-config.cjs "$pins"
CSC_IDENTITY_AUTO_DISCOVERY=false pnpm exec electron-builder --config build-local.json --mac dir --arm64 --publish never

app="$scratch/candidate-r$build_number/mac-arm64/MyMausBot.app"
python3 -B "$kit/mac/package.py" verify "$app"
shasum -a 256 dist-server/index.js dist-server/local-computer-proxy.js > "$scratch/rebuild.sha256"
python3 -B "$kit/mac/check-artifact.py" "$app" "$scratch/rebuild.sha256" "$PWD"
diff -qr dist-server "$app/Contents/Resources/server"
printf 'Verified application: %s\n' "$app"
