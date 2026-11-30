#!/bin/bash
set -euo pipefail

die() {
  printf '%s\n' "$*" >&2
  exit 1
}

public=0
if [[ $# == 3 && $1 == --public ]]; then
  public=1
  requested_tag=$2
  output_dir=$(cd -- "$3" && pwd -P)
elif [[ $# != 0 ]]; then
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

if [[ $public == 1 ]]; then
  export TMPDIR=/private/tmp
else
  export TMPDIR="${TMPDIR:-/private/tmp}"
fi
scratch=$(mktemp -d "${TMPDIR%/}/mymausbot-build.XXXXXX")
printf 'Downstream commit: %s\nBuild directory: %s\n' "$revision" "$scratch"
if [[ $public == 1 ]]; then
  trap 'rm -rf -- "$scratch"' EXIT
  git -C "$repo" archive --prefix=src/ "$revision" | tar --exclude 'src/enterprise' -xf - -C "$scratch"
  [[ ! -e "$scratch/src/enterprise" ]] || die 'Enterprise source entered public export'
else
  mkdir "$scratch/src"
  git -C "$repo" archive "$revision" | tar -xf - -C "$scratch/src"
fi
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

export MMB_PUBLIC_BUILD="$public"
if [[ $public == 1 ]]; then
  [[ $requested_tag == "$upstream_tag" ]] || die 'Tag differs from exported pin'
  [[ $build_number =~ ^[1-9][0-9]*$ ]] || die 'Invalid build number'
  [[ $(node -p 'process.arch') == arm64 ]] || die 'An arm64 Node runtime is required'
  [[ $(pnpm --version) == "$(node -p 'require("./package.json").packageManager.split("@")[1]')" ]] || die 'Use the pinned pnpm version'
  lock_sha=$(node -p 'require(process.argv[1]).lockSha256' "$pins")
  printf '%s  pnpm-lock.yaml\n' "$lock_sha" | shasum -a 256 -c -
  [[ $(lipo -archs "$official/Contents/MacOS/OpenMausBot") == arm64 ]] || die 'Expected official arm64 app'
fi

if [[ -n "$deps" ]]; then
  cmp pnpm-lock.yaml "$deps/pnpm-lock.yaml"
  [[ -d "$deps/node_modules" ]] || die 'OMB_BUILD_DEPS must contain node_modules.'
  ln -s "$deps/node_modules" node_modules
else
  pnpm install --frozen-lockfile
fi

node --test electron/lan-computers.node-test.mjs electron/server-supervisor.node-test.mjs
node --test electron/mymausbot-updater.node-test.mjs electron/updater-coordinator.node-test.mjs \
  electron/updater-staged-recheck.node-test.mjs electron/update-when-quiet.node-test.mjs
pnpm exec vitest run server/ego-lite-consent.test.ts server/ego-lite-page.test.ts server/surface.test.ts server/host-lazy-claim.e2e.test.ts
if [[ $public == 1 ]]; then
  pnpm exec vitest run server/enterprise.test.ts server/brand.test.ts electron/android-device.test.mjs
fi
pnpm run build:server
NODE_OPTIONS="${NODE_OPTIONS:---max-old-space-size=4096}" pnpm exec vite build
pnpm exec tsc -p tsconfig.companion.build.json
node scripts/mark-module-scope.mjs dist-companion
if [[ $public == 0 ]]; then node scripts/smoke-packaged-server.mjs; fi

if [[ -z "$runtime" ]]; then
  runtime="$PWD/node_modules/electron/dist"
  if [[ ! -f "$runtime/version" ]]; then node node_modules/electron/install.js; fi
fi
[[ $(cat "$runtime/version") == "$(node -p 'require("electron/package.json").version')" ]] || die 'Electron runtime version must match the installed package.'
runtime=$(cd -- "$runtime" && pwd -P)
export MMB_ELECTRON_RUNTIME="$runtime"

resources="$official/Contents/Resources"
if [[ $public == 1 ]]; then
  python3 -B "$kit/mac/public-notices.py" "$PWD" "$resources" "$runtime"
else
  mkdir -p dist-native/{arm64,cloudflared/darwin-arm64,browser,duckdb/darwin-arm64}
  ditto "$resources/cua-driver" dist-native/arm64/cua-driver
  ditto "$resources/cua-sdk" dist-native/arm64/cua-sdk
  ditto "$resources/android-platform-tools" dist-native/android-platform-tools
  ditto "$resources/duckdb" dist-native/duckdb/darwin-arm64
  ditto "$resources/cloudflared" dist-native/cloudflared/darwin-arm64
  ditto "$resources/browser-engine" dist-native/browser/darwin-arm64
fi

python3 -B "$kit/mac/package.py" icon "$kit/MyMausBot-sci-fi.png" "$PWD"
node electron/build-speech-helper.mjs
cp "$kit/mac/config.cjs" local-config.cjs
cp "$kit/mac/resources.mjs" local-resources.mjs
node local-config.cjs "$pins"
CSC_IDENTITY_AUTO_DISCOVERY=false pnpm exec electron-builder --config build-local.json --mac dir --arm64 --publish never

app="$scratch/candidate-r$build_number/mac-arm64/MyMausBot.app"
if [[ $public == 1 ]]; then
  python3 -B "$kit/mac/package.py" verify --public "$app"
else
  python3 -B "$kit/mac/package.py" verify "$app"
fi
shasum -a 256 dist-server/index.js dist-server/local-computer-proxy.js > "$scratch/rebuild.sha256"
python3 -B "$kit/mac/check-artifact.py" "$app" "$scratch/rebuild.sha256" "$PWD"
diff -qr dist-server "$app/Contents/Resources/server"
printf 'Verified application: %s\n' "$app"
if [[ $public == 1 ]]; then
  OMB_SMOKE_DIST="$app/Contents/Resources/server" node scripts/smoke-packaged-server.mjs
  archive="MyMausBot-$version-r$build_number-mac-arm64.zip"
  stage=$(mktemp -d "$output_dir/.mmb-package.XXXXXX")
  trap 'rm -rf -- "$scratch" "$stage"' EXIT
  ditto -c -k --norsrc --keepParent "$app" "$stage/$archive"
  # Verify the delivered bytes, including signatures, symlinks and executable bits.
  rm -rf "$scratch/candidate-r$build_number"
  ditto -x -k "$stage/$archive" "$scratch/unzipped"
  unpacked="$scratch/unzipped/MyMausBot.app"
  python3 -B "$kit/mac/package.py" verify --public "$unpacked"
  python3 -B "$kit/mac/smoke-desktop.py" "$unpacked" "$version"
  (cd "$stage" && shasum -a 256 "$archive" > "$archive.sha256" && shasum -a 256 -c "$archive.sha256")
  mv "$stage/$archive" "$stage/$archive.sha256" "$output_dir/"
fi
