"""Prepare a fork merge on Linux, or publish a previously verified candidate."""

import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import time
import zipfile

FORK = "vinceyanghuan/MyMausBot"
OFFICIAL = "milind-soni/OpenMausBot"
BRANCH = "mymausbot"
PINS = "mymausbot-build/mac/pins.json"
PROTECTED = [".github", ".gitattributes", "mymausbot-build"]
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


def wait_for_release(tag, *, draft, asset_names=()):
    for delay in (0, 1, 2, 4, 8, 12):
        time.sleep(delay)
        release = fork_release(tag)
        if release and release["draft"] is draft:
            available = {asset["name"] for asset in release["assets"]
                         if asset["state"] == "uploaded" and asset["digest"]}
            if set(asset_names) <= available:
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


def verify_remote(release, filename):
    assets = {a["name"]: a for a in release["assets"]}
    require(set(assets) == {filename, filename + ".sha256"}, "Incomplete release asset set")
    archive, checksum = assets[filename], assets[filename + ".sha256"]
    require(all(a["state"] == "uploaded" for a in assets.values()) and archive["size"] > 0
            and 0 < checksum["size"] <= 512, "Invalid release asset size or state")
    asset_id = checked(str(checksum["id"]), r"[1-9][0-9]*")
    data = subprocess.check_output(["gh", "api", "-H", "Accept: application/octet-stream",
                                    f"repos/{FORK}/releases/assets/{asset_id}"])
    require("sha256:" + hashlib.sha256(data).hexdigest() == checksum["digest"]
            and "sha256:" + checksum_line(data, filename) == archive["digest"], "Remote checksum mismatch")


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


def merge_candidate(base, pins, upstream, tag, build):
    require(not git("ls-tree", upstream, "--", "mymausbot-build"), "Upstream claims fork-owned build paths")
    git("config", "--local", "user.name", "github-actions[bot]")
    git("config", "--local", "user.email", "41898282+github-actions[bot]@users.noreply.github.com")
    # Renames can cross the archived-workflow boundary. Restore both fork-owned trees.
    merged = subprocess.run(["git", "-c", "core.hooksPath=/dev/null", "merge", "--no-ff",
                             "--no-commit", upstream], check=False)
    require(merged.returncode in (0, 1), "Cannot merge official release")
    merge_head = git("rev-parse", "--verify", "MERGE_HEAD")
    require(merge_head == upstream, "Expected a pending upstream merge")
    git("restore", "--source", base, "--staged", "--worktree", "--", *PROTECTED)
    require(not git("ls-files", "--unmerged"), "Upstream merge conflicts require review")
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
        # Finish an interrupted publication even if another official version has appeared.
        if tag != old_tag and (not current_release or current_release["draft"]):
            tag, url, digest = official_release(f"tags/{old_tag}")
            require(tag == old_tag, "Unexpected recovery release")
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
            verify_remote(current_release, asset_name(tag, build))
            output(needed="false")
            return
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


def publish(base):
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
    filename = asset_name(tag, build)
    local = local_assets(Path(os.environ["DIST"]), filename)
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
            verify_remote(release, filename)
            return
        require(all(a["name"] in {p.name for p in local} for a in release["assets"]), "Unexpected draft assets")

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
    names = [path.name for path in local]
    staged = wait_for_release(target, draft=True, asset_names=names)
    require(staged and staged["draft"], "Draft changed during upload")
    require_identity(staged, body)
    verify_remote(staged, filename)
    require({a["name"]: a["digest"] for a in staged["assets"]} == {p.name: sha for p, sha in local.items()},
            "Draft differs from verified build")
    require(tagged_commit(target) == candidate, "Fork tag changed during publication")
    run("gh", "release", "edit", target, "--repo", FORK, "--draft=false")
    published = wait_for_release(target, draft=False, asset_names=names)
    require(published and not published["draft"], "Expected a published release")
    verify_remote(published, filename)


if __name__ == "__main__":
    require(os.environ["GITHUB_REPOSITORY"] == FORK and os.environ["GITHUB_REF"] == f"refs/heads/{BRANCH}",
            "Unexpected repository or branch")
    base = checked(os.environ["GITHUB_SHA"], SHA)
    command = sys.argv[1]
    if command == "verify-files":
        local_assets(Path(sys.argv[2]), expected_filename())
    elif command == "unpack":
        unpack(Path(sys.argv[2]), Path(sys.argv[3]))
    else:
        {"prepare": prepare, "publish": publish}[command](base)
