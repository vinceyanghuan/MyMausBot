# MyMausBot for Apple Silicon

MyMausBot is an independent fork of OpenMausBot. This distribution includes a
custom desktop identity, icon, LAN sharing and Ego Lite browser integration.
The package uses the open-source edition. The project license and upstream
NOTICE accompany this file.

For Android USB support, install your own Android platform-tools and point
`OMB_ADB_PATH` to the executable or place `adb` on the app's `PATH`.
The public app omits Google's binary platform-tools archive.

## Native component sources

- Cua Driver and SDK 0.45.4 use the MIT license. The Darwin Node runtime is
  covered by MPL-2.0. See `CUA-MIT.txt`, `MPL-2.0.txt` and
  `node-runtime-NOTICE.md`. The release source tree contains the build scripts
  and the transformations for the native runtime.
  <https://github.com/trycua/cua/tree/d96e1bc359b2cc638c7a406aad01a7276b1b416f>
- The Darwin Cua executable embeds ring 0.17.14 (Apache-2.0 AND ISC) and
  rustls-webpki 0.103.16 (ISC). Their copyright notices and license texts
  are in `CUA-supplemental-Linux-licenses.html`. OpenMausBot prepared that
  collection for its Cua 0.41.3 Linux release. It supplies the license texts
  for these shared crate versions. Its component inventory describes Linux.
- resvg-js 2.6.2 uses MPL-2.0. The corresponding source is available at
  <https://github.com/thx/resvg-js/tree/9ca058462ac529120c8cc84ddcd6fef644cc5406>.
- Electron and its Chromium distribution carry the accompanying
  `Electron-LICENSE` and `Electron-LICENSES.chromium.html`.
- The separate headless browser carries its release provenance, ABOUT,
  Chromium third-party license file, agent-browser license and axe-core notices
  under `browser-engine/`. Cloudflare's executable provenance and license are
  under `licenses/`. DuckDB, resvg and 1Password terms are under
  `duckdb/node_modules/` and `licenses/`.
- The noVNC source and notices are listed in `ui/novnc-NOTICE.txt`. The
  npm production dependency inventory, package locations and supplied notices
  follow in `npm-notices.txt`.
