#!/usr/bin/env python3
"""Pinned arm64 build and read-only gates. Never install, publish or launch an app."""
import argparse
import hashlib
import json
import plistlib
import struct
import shutil
import tempfile
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
P = json.loads((HERE / "pins.json").read_text())


def require(ok, reason):
    if not ok:
        raise ValueError(reason)


def output(*cmd, cwd=None):
    return subprocess.check_output(cmd, cwd=cwd, text=True).strip()


def png_size(path):
    with path.open("rb") as f:
        header = f.read(24)
    require(header[:8] == b"\x89PNG\r\n\x1a\n" and header[12:16] == b"IHDR", "invalid PNG: " + str(path))
    return struct.unpack(">II", header[16:24])


def make_icon(png, destination):
    require(hashlib.sha256(png.read_bytes()).hexdigest() == P["iconPngSha256"], "unexpected master icon PNG")
    with tempfile.TemporaryDirectory() as tmp:
        iconset = Path(tmp) / "MyMausBot.iconset"
        iconset.mkdir()
        for base in (16, 32, 128, 256, 512):
            for scale in (1, 2):
                pixels = str(base * scale)
                suffix = "@2x" if scale == 2 else ""
                file = iconset / f"icon_{base}x{base}{suffix}.png"
                output("sips", "-z", pixels, pixels, png, "--out", file)
        output("iconutil", "-c", "icns", "-o", destination, iconset)


def asar_metadata(path):
    with path.open("rb") as f:
        header = f.read(16)
        require(len(header) == 16, "truncated asar")
        size = struct.unpack_from("<I", header, 12)[0]
        require(0 < size <= 32 * 1024 * 1024, "invalid asar index size")
        files = json.loads(f.read(size))["files"]
        data_start = 8 + struct.unpack_from("<I", header, 4)[0]

        def read(entry):
            item = {"files": files}
            for part in entry.split("/"):
                item = item["files"][part]
            require("offset" in item and 0 < item["size"] <= 16 * 1024 * 1024, "invalid ASAR entry: " + entry)
            f.seek(data_start + int(item["offset"]))
            return f.read(item["size"])

        return files, json.loads(read("package.json")), read("electron/resources/app-icon.png"), read("electron/main.mjs"), read("electron/lan-computers.mjs")


def verify_icons(res, info, png, main):
    require(b'app.dock.setIcon(APP_ICON)' in main and b'icon: APP_ICON' in main
            and b'const APP_ICON = path.join(__dirname, "resources/app-icon.png")' in main,
            "packaged Dock/window icon reference mismatch")
    filename = info["CFBundleIconFile"]
    require(Path(filename).name == filename, "invalid icon filename in Info.plist")
    icns = res / (filename if filename.endswith(".icns") else filename + ".icns")
    with tempfile.TemporaryDirectory() as tmp:
        master = Path(tmp) / "app-icon.png"
        master.write_bytes(png)
        expected = Path(tmp) / "expected.icns"
        make_icon(master, expected)
        require(icns.read_bytes() == expected.read_bytes(), "Finder ICNS differs from master PNG conversion")
        extracted = Path(tmp) / "actual.iconset"
        output("iconutil", "-c", "iconset", "-o", extracted, icns)
        for base in (16, 32, 128, 256, 512):
            for scale in (1, 2):
                suffix = "@2x" if scale == 2 else ""
                require(png_size(extracted / f"icon_{base}x{base}{suffix}.png") == (base * scale,) * 2,
                        "incorrect ICNS representation")
    print("Finder: 10 standard ICNS representations, 16–1024 px. Dock/windows: verified packaged master PNG.")


def verify(app, public=False):
    info = plistlib.loads((app / "Contents/Info.plist").read_bytes())
    require(info["CFBundleIdentifier"] == P["bundleId"] and info["CFBundleName"] == P["productName"]
            and info["CFBundleDisplayName"] == info["CFBundleExecutable"] == P["productName"]
            and app.name == P["productName"] + ".app", "unexpected app identity")
    require(info["CFBundleShortVersionString"] == P["upstreamTag"][1:]
            and info["CFBundleVersion"] == P["buildNumber"], "unexpected version/revision")
    require(not info.get("CFBundleURLTypes"), "registered protocol in manual-channel build")
    res = app / "Contents/Resources"
    require(not (res / "app-update.yml").exists(), "unexpected upstream update feed")
    files, manifest, png, main_script, _ = asar_metadata(res / "app.asar")
    verify_icons(res, info, png, main_script)
    require(manifest.get("productName") == P["productName"] and manifest.get("localClientId") == P["bundleId"],
            "runtime product name or profile identity differs in packaged app.asar")
    require("lan-computers.mjs" in files["electron"]["files"], "desktop LAN module missing in app.asar")
    electron_files = files["electron"]["files"]
    for name in ("mymausbot-updater.mjs", "mymausbot-update-feed.mjs",
                 "mymausbot-update-mac.mjs", "mymausbot-update-install.sh"):
        require(name in electron_files, "Missing desktop update component: " + name)
    update_key = electron_files["mymausbot-update-key.pem"]
    key_path = HERE.parent.parent / "electron/mymausbot-update-key.pem"
    require(update_key["integrity"]["hash"] == hashlib.sha256(key_path.read_bytes()).hexdigest(),
            "Unexpected desktop update public key")
    vendor = files["electron"]["files"].get("vendor", {}).get("files", {})
    require("electron-updater.cjs" not in vendor, "desktop updater still packaged")
    speeches = [p for p in res.glob("*.app") if plistlib.loads(
        (p / "Contents/Info.plist").read_bytes()).get("CFBundleIdentifier") == P["bundleId"] + ".speech-helper"]
    require(len(speeches) == 1, "own speech helper ID required")
    speech = speeches[0]
    speech_info = plistlib.loads((speech / "Contents/Info.plist").read_bytes())
    require(speech_info["CFBundleName"] == speech_info["CFBundleDisplayName"] == speech.stem
            == P["productName"] + " Speech", "speech helper display name mismatch")
    for plist in (info, speech_info):
        for key, value in plist.items():
            if key.endswith("UsageDescription"):
                require("OpenMausBot" not in value, "stale privacy prompt: " + key)
    helpers = sorted((app / "Contents/Frameworks").glob("*.app"))
    expected = {P["productName"] + " Helper" + suffix for suffix in ("", " (GPU)", " (Plugin)", " (Renderer)")}
    require({h.stem for h in helpers} == expected, "unexpected Electron helpers")
    for helper in helpers:
        meta = plistlib.loads((helper / "Contents/Info.plist").read_bytes())
        require(meta["CFBundleName"] == meta["CFBundleDisplayName"] == meta["CFBundleExecutable"] == helper.stem,
                "helper executable/display name mismatch: " + helper.stem)
    chrome = list((res / "browser-engine/chrome").glob("*/chrome-headless-shell"))
    require(len(chrome) == 1, "browser binary missing or ambiguous")
    required = [app, *helpers, speech, res / "cua-driver", res / "cloudflared/cloudflared",
                res / "browser-engine/agent-browser", chrome[0],
                res / "cua-sdk/native/libcua_driver_sdk.dylib", res / "cua-sdk/native/cua_driver_node_runtime.node"]
    if public:
        require(output("lipo", "-archs", app / "Contents/MacOS/MyMausBot") == "arm64", "expected arm64 executable")
        forbidden = {"enterprise", "android-platform-tools", "adb", "fastboot", "adb.exe", "fastboot.exe"}
        require(not any(p.name.lower() in forbidden for p in app.rglob("*")), "enterprise or Android SDK payload found")

        def checked_asar(tree):
            for name, item in tree.items():
                require(name.lower() not in forbidden, "unexpected ASAR entry: " + name)
                checked_asar(item.get("files", {}))

        checked_asar(files)
        notices = res / "licenses/public"
        for name in ("PUBLIC-DISTRIBUTION.md", "Electron-LICENSE", "Electron-LICENSES.chromium.html",
                     "CUA-MIT.txt", "MPL-2.0.txt", "node-runtime-NOTICE.md", "npm-notices.txt",
                     "Open-Bot-Avatar-LICENSE", "Inter-OFL-1.1.txt", "third_party/provider-icons/LICENSE-Lobe-Icons.txt"):
            require((notices / name).stat().st_size > 0, "empty notice: " + name)
        supplemental = (notices / "CUA-supplemental-Linux-licenses.html").read_text()
        require(all(text in supplemental for text in ("ring 0.17.14", "rustls-webpki 0.103.16",
                                                      "ISC License")), "incomplete CUA dependency notices")
        for name in ("ui/novnc-NOTICE.txt", "browser-engine/licenses/README.md",
                     "browser-engine/licenses/LICENSE-axe-core.txt", "browser-engine/licenses/agent-browser-LICENSE.txt",
                     "browser-engine/licenses/LICENSE-axe-core-THIRD-PARTY.txt", "licenses/1password-sdk-LICENSE.txt",
                     "licenses/cloudflared-README.md", "duckdb/node_modules/@duckdb/node-api/LICENSE",
                     "duckdb/node_modules/@resvg/resvg-js/LICENSE"):
            require((res / name).stat().st_size > 0, "empty notice: " + name)
        for name in ("ABOUT", "LICENSE.headless_shell"):
            require((chrome[0].parent / name).stat().st_size > 0, "empty browser notice: " + name)
    else:
        required.append(res / "android-platform-tools/darwin/adb")
    for binary in required:
        subprocess.run(["codesign", "--verify", "--deep", "--strict", binary], check=True)
        sig = subprocess.check_output(["codesign", "-dv", "--verbose=4", binary],
                                      stderr=subprocess.STDOUT, text=True).splitlines()
        require("Signature=adhoc" in sig and "TeamIdentifier=not set" in sig, "expected local ad hoc signature: " + str(binary))
    for file in ("ui/index.html", "server/index.js", "licenses/OpenMausBot-NOTICE.txt", "licenses/OpenMausBot-LICENSE.txt"):
        require((res / file).is_file(), "missing " + file)
    print("Bundle checks passed:", app)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="cmd", required=True)
    sub = commands.add_parser("icon")
    sub.add_argument("png", type=Path)
    sub.add_argument("tree", type=Path)
    sub = commands.add_parser("verify")
    sub.add_argument("app", type=Path)
    sub.add_argument("--public", action="store_true")
    args = parser.parse_args()
    if args.cmd == "icon":
        make_icon(args.png, args.tree / "build/MyMausBot.icns")
        shutil.copyfile(args.png, args.tree / "electron/resources/app-icon.png")
    else:
        verify(args.app.resolve(), args.public)


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, KeyError, subprocess.CalledProcessError) as error:
        sys.exit(str(error))
