"""Prepare a fork merge on Linux, or publish a previously verified candidate."""

import base64
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import time
import zipfile

FORK = "vinceyanghuan/MyMausBot"
OFFICIAL = "milind-soni/OpenMausBot"
BRANCH = "mymausbot"
PINS = "mymausbot-build/mac/pins.json"
RERERE_CACHE = "mymausbot-build/ci/rerere"
UPDATE_KEY = "electron/mymausbot-update-key.pem"
PROTECTED = [".github", ".gitattributes", "mymausbot-build", UPDATE_KEY]
UPDATE_JSON = "mymausbot-update.json"
UPDATE_SIG = "mymausbot-update.sig"
LEGACY_TAG = "mymausbot-v0.1.187-r4"
SEMVER = r"v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)"
SHA = r"[a-f0-9]{40}"
DIGEST = r"[a-f0-9]{64}"


def require(condition, message):
    if not condition:
        raise ValueError(message)


def checked(value, pattern):
    require(isinstance(value, str) and re.fullmatch(pattern, value), f"Invalid {pattern}")
    return value


def run(*args):
    return subprocess.check_output(args, text=True).strip()


def git(*args):
    return run("git", "-c", "core.hooksPath=/dev/null", *args)


def ancestor(older, newer):
    git("merge-base", "--is-ancestor", older, newer)


def api(path):
    return json.loads(run("gh", "api", path))


def official_release(endpoint):
    release = api(f"repos/{OFFICIAL}/releases/{endpoint}")
    require(release["draft"] is False and release["prerelease"] is False, "Expected stable release")
    tag = checked(release["tag_name"], SEMVER)
    name = f"OpenMausBot-{tag[1:]}-arm64.zip"
    url = f"https://github.com/{OFFICIAL}/releases/download/{tag}/{name}"
    asset, = [a for a in release["assets"] if a["name"] == name]
    require(asset["browser_download_url"] == url and asset["state"] == "uploaded", "Invalid official ZIP")
    digest = checked(asset["digest"], "sha256:" + DIGEST)[7:]
    return tag, url, digest


def release_tag(tag, build):
    return f"mymausbot-{tag}-r{build}"


def asset_name(tag, build):
    return f"MyMausBot-{tag[1:]}-r{build}-mac-arm64.zip"


def tagged_commit(tag):
    ref = f"refs/tags/{tag}"
    row = git("ls-remote", "--refs", f"https://github.com/{FORK}.git", ref)
    if not row:
        return None
    oid, found = row.split()
    require(found == ref, "Unexpected fork tag")
    return checked(oid, SHA)  # This workflow creates lightweight tags atomically with the branch.


def live_tip():
    git("fetch", "--no-tags", f"https://github.com/{FORK}.git", f"refs/heads/{BRANCH}")
    return checked(git("rev-parse", "FETCH_HEAD^{commit}"), SHA)


def fork_release(tag):
    pages = json.loads(run("gh", "api", "--paginate", "--slurp", "-H", "Cache-Control: no-cache",
                           f"repos/{FORK}/releases?per_page=100"))
    matches = [r for page in pages for r in page if r["tag_name"] == tag]
    require(len(matches) <= 1, "Ambiguous fork release")
    return matches[0] if matches else None


def wait_for_release(tag, *, draft, asset_digests=None):
    for delay in (0, 1, 2, 4, 8, 12):
        time.sleep(delay)
        release = fork_release(tag)
        if release and release["draft"] is draft:
            available = {asset["name"]: asset["digest"] for asset in release["assets"]
                         if asset["state"] == "uploaded"}
            if asset_digests is None or asset_digests.items() <= available.items():
                return release
    raise ValueError(f"GitHub did not report the expected release state for {tag}")


def notes(candidate, tag, upstream, digest):
    return ("MyMausBot is an independent open-source fork of OpenMausBot. "
            "This macOS arm64 build uses an ad hoc signature. Android device support uses "
            "an optional external adb installation.\n\n"
            f"Fork commit: {candidate}\nOfficial release: {tag} ({upstream})\nOfficial arm64 ZIP SHA-256: {digest}")


def require_identity(release, body):
    require(release["body"].strip() == body and release["prerelease"] is False,
            "Fork release provenance differs; inspect it manually")


def checksum_line(data, filename):
    pattern = rb"(" + DIGEST.encode() + rb") [ *]" + re.escape(filename.encode()) + rb"\n?"
    match = re.fullmatch(pattern, data)
    require(match, "Expected one SHA-256 record naming the release ZIP")
    return match[1].decode()


def remote_bytes(asset, limit):
    require(0 < asset["size"] <= limit, "Invalid release sidecar size")
    asset_id = checked(str(asset["id"]), r"[1-9][0-9]*")
    data = subprocess.check_output(["gh", "api", "-H", "Accept: application/octet-stream",
                                    f"repos/{FORK}/releases/assets/{asset_id}"])
    require(len(data) == asset["size"] and "sha256:" + hashlib.sha256(data).hexdigest() == asset["digest"],
            "Remote sidecar digest or size mismatch")
    return data


def openssl(*args, data=None):
    result = subprocess.run(["openssl", *args], input=data, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    require(result.returncode == 0, "Update signing or verification failed")
    return result.stdout


def read_update_key(base):
    require(git("ls-tree", base, "--", UPDATE_KEY), "Missing tracked update public key")
    public_key = subprocess.check_output(["git", "show", f"{base}:{UPDATE_KEY}"])
    der = openssl("pkey", "-pubin", "-outform", "DER", data=public_key)
    # RFC 8410 SubjectPublicKeyInfo with the Ed25519 OID and a 32-byte key.
    require(len(der) == 44 and der.startswith(bytes.fromhex("302a300506032b6570032100")),
            "Expected an Ed25519 update public key")
    return public_key


def update_metadata(tag, build, size, digest):
    return {
        "schema": 1,
        "version": tag[1:],
        "build": int(build),
        "tag": release_tag(tag, build),
        "file": asset_name(tag, build),
        "size": size,
        "sha256": digest,
    }


def verify_signature(payload, signature, public_key):
    with tempfile.TemporaryDirectory() as temp:
        folder = Path(temp)
        files = {"manifest": payload, "signature": signature, "key": public_key}
        for name, data in files.items():
            (folder / name).write_bytes(data)
        openssl("pkeyutl", "-verify", "-rawin", "-pubin", "-inkey", str(folder / "key"),
                "-in", str(folder / "manifest"), "-sigfile", str(folder / "signature"))


def signed_assets(folder, metadata, private_key, public_key):
    pem = private_key.strip().encode()
    lines = pem.splitlines()
    require(lines[:1] == [b"-----BEGIN PRIVATE KEY-----"] and lines[-1:] == [b"-----END PRIVATE KEY-----"],
            "MYMAUSBOT_UPDATE_PRIVATE_KEY must contain a PKCS#8 PEM private key")
    payload = json.dumps(metadata, separators=(",", ":")).encode() + b"\n"
    manifest, signature_file = folder / UPDATE_JSON, folder / UPDATE_SIG
    manifest.write_bytes(payload)
    signature = openssl("pkeyutl", "-sign", "-rawin", "-inkey", "/dev/stdin",
                        "-passin", "pass:", "-in", str(manifest), data=pem + b"\n")
    require(len(signature) == 64, "Expected a 64-byte Ed25519 signature")
    verify_signature(payload, signature, public_key)
    encoded = base64.b64encode(signature)
    signature_file.write_bytes(encoded)
    return {manifest: "sha256:" + hashlib.sha256(payload).hexdigest(),
            signature_file: "sha256:" + hashlib.sha256(encoded).hexdigest()}


def verify_remote(release, tag, build, base, *, allow_legacy=False):
    filename = asset_name(tag, build)
    target = release_tag(tag, build)
    assets = {a["name"]: a for a in release["assets"]}
    require(len(assets) == len(release["assets"]), "Duplicate release assets")
    checksummed = {filename, filename + ".sha256"}
    legacy = allow_legacy and target == LEGACY_TAG and release["draft"] is False and set(assets) == checksummed
    require(legacy or set(assets) == checksummed | {UPDATE_JSON, UPDATE_SIG}, "Incomplete release asset set")
    archive, checksum = assets[filename], assets[filename + ".sha256"]
    require(all(a["state"] == "uploaded" for a in assets.values()) and archive["size"] > 0,
            "Invalid release asset size or state")
    digest = checksum_line(remote_bytes(checksum, 512), filename)
    require("sha256:" + digest == archive["digest"], "Remote checksum mismatch")
    if legacy:
        return
    payload = remote_bytes(assets[UPDATE_JSON], 4096)
    encoded = remote_bytes(assets[UPDATE_SIG], 88)
    signature = base64.b64decode(encoded, validate=True)
    require(len(signature) == 64 and base64.b64encode(signature) == encoded, "Invalid Ed25519 signature encoding")
    verify_signature(payload, signature, read_update_key(base))
    metadata = json.loads(payload)
    require(metadata == update_metadata(tag, build, archive["size"], digest)
            and all(type(metadata[key]) is int for key in ("schema", "build", "size")),
            "Signed update metadata differs from release assets")


def read_pins(revision):
    pins = json.loads(git("show", f"{revision}:{PINS}"))
    checked(pins["upstreamTag"], SEMVER)
    checked(pins["upstreamCommit"], SHA)
    checked(pins["buildNumber"], r"[1-9][0-9]*")
    return pins


def output(**fields):
    with open(os.environ["GITHUB_OUTPUT"], "a") as out:
        for key, value in fields.items():
            require("\n" not in value and "\r" not in value, "Invalid job output")
            print(f"{key}={value}", file=out)


def verify_rerere_ids(pairs):
    if not pairs:
        return
    with tempfile.TemporaryDirectory() as temp:
        folder = Path(temp)
        probe = ["git", "-C", temp, "-c", "core.hooksPath=/dev/null"]
        subprocess.run([*probe, "init", "-q", "--object-format=sha1"], check=True)
        blob = subprocess.check_output([*probe, "hash-object", "-w", "--stdin"], input=b"").strip()
        index, attributes, expected = [], [], set()
        for conflict, images in pairs.items():
            preimage = subprocess.check_output(["git", "cat-file", "blob", images["preimage"]])
            marker = re.search(rb"(?m)^<+\n", preimage)
            require(marker, f"Missing conflict markers in rerere preimage {conflict}")
            size = len(marker[0]) - 1
            # Git's rerere parser expects labels on the outer marker lines that its cache omits.
            pattern = rb"(?m)^(?:<{" + str(size).encode() + rb"}|>{" + str(size).encode() + rb"})$"
            (folder / conflict).write_bytes(re.sub(pattern, rb"\g<0> probe", preimage))
            attributes.append(f"{conflict} conflict-marker-size={size}\n")
            name = conflict.encode()
            index.extend(b"100644 " + blob + b" " + stage + b"\t" + name + b"\n" for stage in (b"2", b"3"))
            expected.add(name + b"\t" + name)
        (folder / ".gitattributes").write_text("".join(attributes))
        subprocess.run([*probe, "update-index", "--index-info"], input=b"".join(index), check=True)
        subprocess.run([*probe, "-c", "rerere.enabled=true", "-c", "rerere.autoupdate=false", "rerere"],
                       stderr=subprocess.PIPE, check=True)
        actual = set((folder / ".git" / "MERGE_RR").read_bytes().split(b"\0")) - {b""}
        mismatched = sorted(row.split(b"\t")[1].decode() for row in expected - actual)
        require(not mismatched, f"Rerere preimage hash differs from its directory: {', '.join(mismatched)}")


def load_rerere(base):
    tree = subprocess.check_output(["git", "ls-tree", "-rz", "--full-tree", base, "--", RERERE_CACHE])
    pattern = re.escape(RERERE_CACHE.encode()) + rb"/(" + SHA.encode() + rb")/(preimage|postimage)"
    pairs = {}
    for entry in tree.split(b"\0")[:-1]:
        info, path = entry.split(b"\t", 1)
        mode, kind, oid = info.split()
        match = re.fullmatch(pattern, path)
        require(mode == b"100644" and kind == b"blob" and match, f"Invalid tracked rerere path {path!r}")
        conflict, image = map(bytes.decode, match.groups())
        pairs.setdefault(conflict, {})[image] = oid.decode()
    for conflict, images in pairs.items():
        require(images.keys() == {"preimage", "postimage"}, f"Incomplete tracked rerere pair {conflict}")
    verify_rerere_ids(pairs)

    cache = Path(git("rev-parse", "--git-path", "rr-cache"))
    require(not cache.is_symlink() and (not cache.exists() or (cache.is_dir() and not any(cache.iterdir()))),
            "Expected a fresh Git rerere cache")
    cache.mkdir(mode=0o700, exist_ok=True)
    for conflict, images in pairs.items():
        folder = cache / conflict
        folder.mkdir(mode=0o700)
        for image, oid in images.items():
            with (folder / image).open("xb") as dest:
                subprocess.run(["git", "cat-file", "blob", oid], stdout=dest, check=True)


def merge_candidate(base, pins, upstream, tag, build):
    require(not git("ls-tree", upstream, "--", "mymausbot-build"), "Upstream claims fork-owned build paths")
    git("config", "--local", "user.name", "github-actions[bot]")
    git("config", "--local", "user.email", "41898282+github-actions[bot]@users.noreply.github.com")
    load_rerere(base)
    merged = subprocess.run(["git", "-c", "core.hooksPath=/dev/null", "-c", "rerere.enabled=true",
                             "-c", "rerere.autoupdate=true", "merge", "--no-ff", "--no-commit", upstream],
                            check=False)
    require(merged.returncode in (0, 1), "Cannot merge official release")
    merge_head = git("rev-parse", "--verify", "MERGE_HEAD")
    require(merge_head == upstream, "Expected a pending upstream merge")
    protected = PROTECTED
    if not git("ls-tree", base, "--", UPDATE_KEY) and not git("ls-files", "--", UPDATE_KEY):
        protected = [path for path in PROTECTED if path != UPDATE_KEY]
    # Renames can cross fork-owned paths.
    git("restore", "--source", base, "--staged", "--worktree", "--", *protected)
    unresolved = git("diff", "--name-only", "--diff-filter=U")
    require(not unresolved, f"Upstream merge conflicts require review:\n{unresolved}")
    git("diff", "--cached", "--exit-code", base, "--", *PROTECTED)
    pins.update(upstreamTag=tag, upstreamCommit=upstream, buildNumber=build)
    if "lockSha256" in pins:
        lock = subprocess.check_output(["git", "show", ":pnpm-lock.yaml"])
        pins["lockSha256"] = hashlib.sha256(lock).hexdigest()
    Path(PINS).write_text(json.dumps(pins, indent=2) + "\n")
    git("add", "--", PINS)
    git("commit", "-m", f"Merge OpenMausBot {tag} for MyMausBot r{build}")
    candidate = checked(git("rev-parse", "HEAD"), SHA)
    require(git("show", "-s", "--format=%P", candidate) == f"{base} {upstream}", "Unexpected merge parents")
    return candidate


def prepare(base):
    pins = read_pins(base)
    old_tag, old_commit, build = pins["upstreamTag"], pins["upstreamCommit"], pins["buildNumber"]
    ancestor(old_commit, base)
    tag, url, digest = official_release("latest")
    current = release_tag(old_tag, build)
    tagged = tagged_commit(current)
    current_release = fork_release(current)
    require(tagged or not current_release, "Release exists without the expected fork tag")
    if tagged:
        ancestor(tagged, base)
    # Finish publishing the pinned revision before advancing upstream.
    if tag != old_tag and (not current_release or current_release["draft"]):
        tag, url, digest = official_release(f"tags/{old_tag}")
        require(tag == old_tag, "Unexpected pinned official release")
    git("fetch", "--no-tags", f"https://github.com/{OFFICIAL}.git", f"refs/tags/{tag}")
    upstream = checked(git("rev-parse", "FETCH_HEAD^{commit}"), SHA)
    ancestor(old_commit, upstream)
    candidate = base
    if tag == old_tag:
        require(upstream == old_commit, "Official tag moved")
        if tagged:
            candidate = tagged
            require(read_pins(candidate) == pins, "Tagged candidate pins differ")
    else:
        version = lambda t: tuple(map(int, re.fullmatch(SEMVER, t).groups()))
        require(version(tag) > version(old_tag) and old_commit != upstream, "Non-advancing official release")
        build = str(int(build) + 1)
        target = release_tag(tag, build)
        tagged = tagged_commit(target)
        current_release = fork_release(target)
        require(tagged or not current_release, "Release exists without fork tag")
        if tagged:
            # A complete rerun uses its original GITHUB_SHA, including after a successful atomic push.
            live = live_tip()
            ancestor(tagged, live)
            require(git("show", "-s", "--format=%P", tagged) == f"{base} {upstream}", "Fork tag collision")
            git("diff", "--exit-code", base, tagged, "--", *PROTECTED, f":(exclude){PINS}")
            candidate = tagged
        else:
            candidate = merge_candidate(base, pins, upstream, tag, build)
    planned = read_pins(candidate)
    require((planned["upstreamTag"], planned["upstreamCommit"], planned["buildNumber"]) == (tag, upstream, build),
            "Candidate pins differ from the official release")
    if current_release:
        require_identity(current_release, notes(candidate, tag, upstream, digest))
        if not current_release["draft"]:
            verify_remote(current_release, tag, build, base, allow_legacy=True)
            output(needed="false")
            return
    git("diff", "--exit-code", base, candidate, "--", UPDATE_KEY)
    read_update_key(base)
    ancestor(upstream, candidate)
    require(json.loads(git("show", f"{candidate}:package.json"))["version"] == tag[1:], "Package version mismatch")
    git("update-ref", "refs/heads/release-candidate", candidate)
    # Include one common commit so bootstrap also produces a non-empty incremental bundle.
    common = git("merge-base", base, candidate)
    git("bundle", "create", os.environ["BUNDLE"], "refs/heads/release-candidate", "^" + common + "^1")
    output(needed="true", candidate=candidate, tag=tag, url=url, digest=digest, build=build)


def local_assets(folder, filename):
    expected = {filename, filename + ".sha256"}
    require({p.name for p in folder.iterdir()} == expected, "Unexpected build artifact files")
    archive, checksum = folder / filename, folder / (filename + ".sha256")
    require(all(p.is_file() and not p.is_symlink() for p in (archive, checksum))
            and archive.stat().st_size > 0 and checksum.stat().st_size <= 512, "Invalid build artifact files")
    with archive.open("rb") as stream:
        hasher = hashlib.sha256()
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            hasher.update(block)
        digest = hasher.hexdigest()
    require(checksum_line(checksum.read_bytes(), filename) == digest, "ZIP digest mismatch")
    return {archive: "sha256:" + digest, checksum: "sha256:" + hashlib.sha256(checksum.read_bytes()).hexdigest()}


def expected_filename():
    return asset_name(checked(os.environ["OFFICIAL_TAG"], SEMVER),
                      checked(os.environ["BUILD_NUMBER"], r"[1-9][0-9]*"))


def unpack(envelope, folder):
    archive, = envelope.iterdir()
    filename = expected_filename()
    # Build artifacts cross a trust boundary. Never extract arbitrary paths or link metadata.
    with zipfile.ZipFile(archive) as package:
        require(sorted(package.namelist()) == sorted([filename, filename + ".sha256"]),
                "Expected only the named release ZIP and checksum")
        folder.mkdir()
        for entry in package.infolist():
            limit = 2 * 1024**3 if entry.filename == filename else 512
            require(0 < entry.file_size <= limit, "Invalid artifact entry size")
            with package.open(entry) as source, (folder / entry.filename).open("xb") as dest:
                shutil.copyfileobj(source, dest, 1024 * 1024)


def publish(base, signing_folder, private_key):
    candidate = checked(os.environ["CANDIDATE"], SHA)
    if git("ls-tree", candidate, "--", "enterprise"):
        attribute = git("check-attr", f"--source={candidate}", "export-ignore", "--", "enterprise")
        require(attribute == "enterprise: export-ignore: set", "The release source archive includes enterprise files")
    tag = checked(os.environ["OFFICIAL_TAG"], SEMVER)
    build = checked(os.environ["BUILD_NUMBER"], r"[1-9][0-9]*")
    digest = checked(os.environ["OFFICIAL_SHA256"], DIGEST)
    pins = read_pins(candidate)
    require((tag, build) == (pins["upstreamTag"], pins["buildNumber"]), "Candidate pins differ")
    upstream = pins["upstreamCommit"]
    ancestor(upstream, candidate)
    git("diff", "--exit-code", base, candidate, "--", UPDATE_KEY)
    filename = asset_name(tag, build)
    dist = Path(os.environ["DIST"])
    local = local_assets(dist, filename)
    target = release_tag(tag, build)
    existing = tagged_commit(target)
    branch_tip = candidate
    if existing:
        require(existing == candidate, "Fork tag collision")
        branch_tip = live_tip()
        ancestor(candidate, branch_tip)
    else:
        ancestor(base, candidate)
        row = git("ls-remote", "--refs", f"https://github.com/{FORK}.git", f"refs/heads/{BRANCH}").split()
        require(row == [base, f"refs/heads/{BRANCH}"], "Fork branch advanced; start a new run")
        if candidate != base:
            require(git("show", "-s", "--format=%P", candidate) == f"{base} {upstream}", "Unexpected merge parents")
            git("diff", "--exit-code", base, candidate, "--", *PROTECTED, f":(exclude){PINS}")
    body = notes(candidate, tag, upstream, digest)
    release = fork_release(target)
    if release:
        require(existing, "Release exists without expected fork tag")
        require_identity(release, body)
        if not release["draft"]:
            verify_remote(release, tag, build, base, allow_legacy=True)
            return

    archive = dist / filename
    metadata = update_metadata(tag, build, archive.stat().st_size, local[archive][7:])
    local.update(signed_assets(signing_folder, metadata, private_key, read_update_key(base)))
    expected = {path.name: digest for path, digest in local.items()}
    if release:
        require(all(a["name"] in expected for a in release["assets"]), "Unexpected draft assets")

    # Neither refspec permits forced updates. Concurrent branch/tag changes reject the transaction.
    git("push", "--atomic", f"https://github.com/{FORK}.git",
        f"{branch_tip}:refs/heads/{BRANCH}", f"{candidate}:refs/tags/{target}")
    if not release:
        run("gh", "release", "create", target, "--repo", FORK, "--verify-tag", "--draft",
            "--target", candidate, "--title", f"MyMausBot {tag[1:]} r{build}", "--notes", body)
        release = wait_for_release(target, draft=True)
    require(release and release["draft"], "Expected a draft release")
    require_identity(release, body)
    uploaded = {a["name"]: a for a in release["assets"]}
    for path, sha in local.items():
        asset = uploaded.get(path.name)
        if not asset or asset["state"] != "uploaded" or asset["digest"] != sha:
            run("gh", "release", "upload", target, str(path), "--repo", FORK, "--clobber")
    staged = wait_for_release(target, draft=True, asset_digests=expected)
    require(staged and staged["draft"], "Draft changed during upload")
    require_identity(staged, body)
    verify_remote(staged, tag, build, base)
    require(tagged_commit(target) == candidate, "Fork tag changed during publication")
    run("gh", "release", "edit", target, "--repo", FORK, "--draft=false")
    published = wait_for_release(target, draft=False, asset_digests=expected)
    require(published and not published["draft"], "Expected a published release")
    require_identity(published, body)
    verify_remote(published, tag, build, base)


if __name__ == "__main__":
    require(os.environ["GITHUB_REPOSITORY"] == FORK and os.environ["GITHUB_REF"] == f"refs/heads/{BRANCH}",
            "Unexpected repository or branch")
    base = checked(os.environ["GITHUB_SHA"], SHA)
    command = sys.argv[1]
    if command == "verify-files":
        local_assets(Path(sys.argv[2]), expected_filename())
    elif command == "unpack":
        unpack(Path(sys.argv[2]), Path(sys.argv[3]))
    elif command == "publish":
        private_key = os.environ.pop("MYMAUSBOT_UPDATE_PRIVATE_KEY", "")
        with tempfile.TemporaryDirectory() as temp:
            publish(base, Path(temp), private_key)
    elif command == "prepare":
        prepare(base)
    else:
        raise ValueError(f"Unknown release command {command}")
