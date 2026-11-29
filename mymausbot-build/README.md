# MyMausBot macOS build

This kit produces the Apple Silicon MyMausBot 0.1.187 build 3. The upstream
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
MyMausBot profiles. Install by replacing the prior MyMausBot app after quitting
it. macOS may ask for system permissions again after an ad hoc rebuild.

When updating the fork, integrate the next upstream release into the downstream
branch and update `mac/pins.json` with the matching upstream tag and commit.
Review the downstream build number, package lock and native-resource layout
for that release. Build from the resulting downstream commit with the matching
signed official app.
