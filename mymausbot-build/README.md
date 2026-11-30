# MyMausBot macOS build

This kit produces the Apple Silicon MyMausBot 0.1.187 build 6. The upstream
OpenMausBot tag `v0.1.187` identifies commit
`238f2c67eae3018c17ee4ac2431f7a818d279fff` and the matching official macOS app.
Build from a downstream MyMausBot commit that includes the pinned upstream
commit, the client changes, and this directory. The script archives Git
`HEAD` into a temporary directory, so only committed source, helpers, pins,
and icon inputs enter the build.

## Required inputs

- Apple Silicon macOS, Git, Node.js 24 or newer, pnpm 10.33.0 (the version in
  `package.json`), Python 3, and Xcode Command Line Tools.
- The official Apple Silicon OpenMausBot 0.1.187 app at
  `/Applications/OpenMausBot.app`. Set `OMB_OFFICIAL_APP` to use another
  location. The script verifies the official Apple signing identity and checks
  that the app version matches the pinned release and downstream package.
- The committed `pnpm-lock.yaml` and `MyMausBot-sci-fi.png`. The script installs
  dependencies with the frozen lockfile and verifies the master PNG against its
  SHA-256 pin. The PNG supplies the Dock and window icon and the ten Finder
  ICNS representations.

`OMB_BUILD_DEPS` optionally points to an existing frozen pnpm install with
`pnpm-lock.yaml` and `node_modules`. The lockfile must match the downstream
commit byte for byte. `OMB_ELECTRON_DIST` optionally points to an extracted
Apple Silicon Electron runtime whose `version` file matches the installed
Electron package. Relative override paths are resolved from the caller's
directory.

## Build and verify

From the fork checkout root, run:

```sh
TMPDIR=/private/tmp ./mymausbot-build/rebuild-mac.sh
```

Use a short temporary path for the test fixtures' Unix sockets. The script
prints the downstream commit and build directory. It runs the focused tests
and packaged-server smoke check, builds the UI, server, companion and desktop
app, and checks the copied native resources against the official app before
signing. It verifies the output's ad hoc signature, app and helper identities,
icons, packaged desktop modules, UI markers and server contents. On success,
it prints the path to the verified `MyMausBot.app`.

The app retains bundle ID `local.sean.openmausbot.egolite` for existing
MyMausBot profiles. Replace version r4 or older once after quitting the app.
If r5 hits the GitHub API rate limit, install r6 from GitHub Releases once.
MyMausBot checks GitHub Release downloads, verifies the signed update manifest
and archive, and installs at a quiet moment or after quitting.
Install the app in an Applications directory writable by your account.
macOS can require approval for an ad hoc signed app after a replacement.

When updating the fork, integrate the next upstream release into the downstream
branch and update `mac/pins.json` with the matching upstream tag and commit.
Review the downstream build number, package lock and native-resource layout
for that release. Build from the resulting downstream commit with the matching
signed official app.

## GitHub releases

The default branch of the fork is `mymausbot`. GitHub Actions checks the
upstream repository for a new stable release every six hours. You can also
start a check from the Actions tab. A Linux runner checks the upstream tag
and prepares a candidate commit. A GitHub-hosted Apple Silicon runner builds
the candidate and verifies the packaged app before publication.

Successful releases include the macOS arm64 ZIP, its SHA-256 checksum and the
Ed25519-signed update manifest. The publish job uses the repository secret
`MYMAUSBOT_UPDATE_PRIVATE_KEY`. Desktop builds include only the matching
public key.
The public build excludes the upstream enterprise module and Google Android
platform-tools. For USB device support, install Android platform-tools and
set `OMB_ADB_PATH` to your `adb` executable if it is outside the normal SDK
and PATH locations. This personal fork uses ad hoc macOS signing.

Git reuses reviewed resolutions in `mymausbot-build/ci/rerere/` when the
conflict matches. If a new conflict appears, review the failed Actions run,
resolve it on the maintenance branch, and rerun the workflow. The CI
definitions under `mymausbot-build/upstream-workflows/` are archived copies
for reference.
