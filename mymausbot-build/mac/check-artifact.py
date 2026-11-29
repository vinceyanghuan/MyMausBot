#!/usr/bin/env python3
"""Check compiled desktop UI and LAN server inputs in the packaged app."""
import argparse
import hashlib
import json
from pathlib import Path

from package import asar_metadata

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("root", type=Path)
parser.add_argument("manifest", type=Path)
parser.add_argument("source", type=Path)
args = parser.parse_args()
resources = args.root / "Contents/Resources"
server = resources / "server"
ui = resources / "ui"


def require(ok, message):
    if not ok:
        raise SystemExit(message)


entries = dict(line.split(maxsplit=1)[::-1] for line in args.manifest.read_text().splitlines())
require(set(entries) == {"dist-server/index.js", "dist-server/local-computer-proxy.js"}, "unexpected SHA manifest entries")
for path, digest in entries.items():
    file = server / Path(path).name
    require(hashlib.sha256(file.read_bytes()).hexdigest() == digest, f"SHA mismatch: {file}")
    print(digest, file.name)

# esbuild may wrap long string literals with JS line continuations.
bundle = (server / "index.js").read_bytes().replace(b"\\" + b"\n", b"")
for marker in (b"function createLanShare(", b'"mymausbot:lan-share-state"', b'"mymausbot:lan-share"',
               b"lanShare.receive(", b"lanShare.start()", b"lanShare.close()"):
    require(marker in bundle, f"missing LAN code in bundled index.js: {marker!r}")
print("LAN listener, control IPC and startup/shutdown verified in index.js")

assets = {f.name: f.read_bytes() for f in (ui / "assets").glob("*.js")}
consent = {"approval.yourComputer.egoSite", "approval.yourComputer.egoDetail"}
required_lan = {"devices.lan." + key for key in ("route", "share", "method", "warning", "waiting", "otherComputer")}
for locale in ("en", "zh"):
    doc = json.loads((args.source / "src/locales" / (locale + ".json")).read_bytes())
    lan = {key for key in doc if key.startswith("devices.lan.")}
    require(required_lan <= lan, f"{locale}: missing LAN copy in source locale")
    require("{origin}" in doc["approval.yourComputer.egoSite"], f"{locale}: missing consent origin")
    copy = [doc[key].encode() for key in sorted(lan | consent)]
    matches = [name for name, data in assets.items() if all(value and value in data for value in copy)]
    require(matches, f"{locale}: expected compiled LAN and consent copy in {ui}")
    print(f"{locale}: {len(lan)} LAN strings and {len(consent)} consent strings in {', '.join(matches)}")

for markers in ((b".egoOrigin", b"approval.yourComputer.egoSite"),
                (b"data-lan-sharing", b"setLanComputers", b"devices.lan.share", b"devices.lan.warning")):
    require(any(all(marker in data for marker in markers) for data in assets.values()),
            f"compiled UI component missing: {markers!r}")


desktop_modules = ("electron/main.mjs", "electron/lan-computers.mjs")
_, _, _, main_script, lan_script = asar_metadata(resources / "app.asar")
packaged_modules = [main_script, lan_script]
for name, data in zip(desktop_modules, packaged_modules):
    require(data == (args.source / name).read_bytes(), f"stale desktop module: {name}")
    print(hashlib.sha256(data).hexdigest(), name)
