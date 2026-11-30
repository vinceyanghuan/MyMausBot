"""Stage notices for the source export and pinned Darwin resources before signing."""
import json
import re
import shutil
import subprocess
import sys
from pathlib import Path
from urllib.parse import quote


def copy(source, target):
    if not source.is_file() or source.stat().st_size == 0:
        raise ValueError("Missing license/notice: " + str(source))
    target.parent.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(source, target)


def npm_notices(root, target):
    inventory = json.loads(subprocess.check_output(
        ["pnpm", "licenses", "list", "--prod", "--json"], cwd=root))
    if not inventory:
        raise ValueError("No npm license inventory")
    with target.open("w", encoding="utf-8") as combined:
        for license_id, packages in sorted(inventory.items()):
            for package in sorted(packages, key=lambda p: p["name"]):
                for directory in sorted(map(Path, package["paths"])):
                    meta = json.loads((directory / "package.json").read_bytes())
                    name, version = meta["name"], meta["version"]
                    if name != package["name"] or version not in package["versions"]:
                        raise ValueError("Unexpected license inventory entry: " + name)
                    print(name, version, license_id, file=combined)
                    print("https://registry.npmjs.org/" + quote(name, safe="@") + "/" + version, file=combined)
                    for path in sorted(directory.iterdir()):
                        if path.is_file() and re.match(r"^(licen[cs]e|notice|copying|copyright|ofl)([._-]|$)", path.name, re.I):
                            print(path.name, path.read_text(encoding="utf-8", errors="replace"), sep="\n", file=combined)
                    print(file=combined)


def check_native_modules(modules):
    licenses = {
        "@1password/sdk": "MIT", "@1password/sdk-core": "MIT",
        "@duckdb/node-api": "MIT", "@duckdb/node-bindings": "MIT", "@duckdb/node-bindings-darwin-arm64": "MIT",
        "@resvg/resvg-js": "MPL-2.0", "@resvg/resvg-js-darwin-arm64": "MPL-2.0",
    }
    expected_scopes = {name.split("/")[0] for name in licenses}
    if {p.name for p in modules.iterdir()} != expected_scopes:
        raise ValueError("Review new native package scope or file")
    found = {}
    for package in modules.glob("*/*"):
        manifest = json.loads((package / "package.json").read_bytes())
        name = package.relative_to(modules).as_posix()
        if manifest["name"] != name:
            raise ValueError("Unexpected native package: " + name)
        found[name] = manifest.get("license")
    if found != licenses:
        raise ValueError("Review native package membership and redistribution terms: " + repr(found))


def stage(root, resources, runtime):
    out = root / "dist-public-notices"
    out.mkdir()
    deps = root / "node_modules"
    sdk = (deps / "@trycua/cua-driver").resolve()
    darwin = sdk.parent / "cua-driver-darwin-arm64"
    modules = resources / "duckdb/node_modules"
    check_native_modules(modules)
    resvg = modules / "@resvg/resvg-js"
    for path, version in [(sdk, "0.45.4"), (darwin, "0.45.4"), (resvg, "2.6.2")]:
        if json.loads((path / "package.json").read_bytes())["version"] != version:
            raise ValueError("Review native source notices for new version: " + str(path))
    for source, name in [
        (Path(__file__).with_name("PUBLIC-DISTRIBUTION.md"), "PUBLIC-DISTRIBUTION.md"),
        (runtime / "LICENSE", "Electron-LICENSE"),
        (runtime / "LICENSES.chromium.html", "Electron-LICENSES.chromium.html"),
        (root / "third_party/cua-driver/LICENSE.md", "CUA-MIT.txt"),
        (root / "third_party/cua-driver/THIRD_PARTY_LICENSES.html", "CUA-supplemental-Linux-licenses.html"),
        (root / "third_party/cua-driver/Inter-OFL-1.1.txt", "Inter-OFL-1.1.txt"),
        (darwin / "node-runtime-NOTICE.md", "node-runtime-NOTICE.md"),
        (resvg / "LICENSE", "MPL-2.0.txt"),
        (root / "packages/phone-protocol/src/open-bot-avatar/LICENSE", "Open-Bot-Avatar-LICENSE"),
    ]:
        copy(source, out / name)
    for source in sorted((root / "third_party").rglob("*")):
        if "cua-driver" in source.parts:
            continue  # This directory's dependency inventory describes the Linux release.
        if source.is_file() and (source.name.startswith(("LICENSE", "NOTICE", "README")) or "LICENSE" in source.name):
            copy(source, out / source.relative_to(root))
    npm_notices(root, out / "npm-notices.txt")


if __name__ == "__main__":
    stage(*(Path(arg).resolve() for arg in sys.argv[1:]))
