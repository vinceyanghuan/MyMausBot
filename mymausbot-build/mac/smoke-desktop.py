"""Check the unzipped app's isolated packaged server and real Electron renderer."""
import json
import os
import re
import signal
import socket
import subprocess
import sys
import tempfile
import time
from contextlib import contextmanager
from pathlib import Path
from urllib.error import URLError
from urllib.request import ProxyHandler, build_opener

TMP = Path("/private/tmp")
HTTP = build_opener(ProxyHandler({}))


def require(condition, message):
    if not condition:
        raise ValueError(message)


def environment(root):
    home = root / "home"
    (home / "Library/Application Support").mkdir(parents=True)
    workspace = root / "workspace"
    workspace.mkdir(mode=0o700)
    return {
        "HOME": str(home), "PATH": "/usr/bin:/bin:/usr/sbin:/sbin", "TMPDIR": str(TMP),
        "OMB_DATA_DIR": str(workspace), "OMB_WEBHOOK_PORT": "0",
        "OMB_BROWSER_CONNECTION": str(root / "browser-connection.json"),
        "OMB_DISABLE_MODEL_MANIFEST_FETCH": "1", "OMB_DISABLE_ANNOUNCEMENTS": "1",
    }


@contextmanager
def child(command, root, env):
    path = root / "process.log"
    with path.open("wb") as log:
        proc = subprocess.Popen(command, cwd=root, env=env, stdin=subprocess.DEVNULL,
                                stdout=log, stderr=subprocess.STDOUT, start_new_session=True)
        try:
            yield proc, path
        except Exception:
            print(path.read_text(errors="replace")[-6000:], file=sys.stderr)
            raise
        finally:
            try:
                os.killpg(proc.pid, signal.SIGTERM)
            except ProcessLookupError:
                pass
            try:
                proc.wait(timeout=8)
            except subprocess.TimeoutExpired:
                os.killpg(proc.pid, signal.SIGKILL)
                proc.wait()


def get_json(url):
    with HTTP.open(url, timeout=2) as response:
        return json.load(response)


def check_edition(app, executable, version):
    with tempfile.TemporaryDirectory(prefix="mmb-oss-", dir=TMP) as tmp:
        root = Path(tmp)
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            port = sock.getsockname()[1]
        resources = app / "Contents/Resources"
        env = dict(environment(root), ELECTRON_RUN_AS_NODE="1", OMB_PORT=str(port),
                   OMB_LICENSE_KEY="omb1.not.real", OMB_RESOURCES_PATH=str(resources))
        with child([executable, resources / "server/index.js"], root, env) as (proc, _):
            url = "http://127.0.0.1:" + str(port)
            deadline = time.monotonic() + 60
            while time.monotonic() < deadline and proc.poll() is None:
                try:
                    health = get_json(url + "/api/health")
                except (URLError, TimeoutError):
                    time.sleep(0.25)
                    continue
                require(health.get("pid") == proc.pid and health.get("version") == version,
                        "Unexpected packaged server identity")
                edition = get_json(url + "/api/edition")
                require(edition.get("edition") == "oss" and edition.get("features") == []
                        and "no enterprise layer exists" in edition.get("notice", ""),
                        "Expected the key-present, enterprise-absent OSS response")
                print("Packaged /api/edition reported oss and the absent enterprise layer")
                return
            raise ValueError("Packaged server failed to start")


def check_crashes(root, body, summary):
    logs = root / "local.sean.openmausbot.egolite/Logs"
    crash_log = logs / "desktop-crashes.log"
    require(not crash_log.exists() or not crash_log.read_bytes().strip(), "Electron recorded a desktop crash")
    server_log = logs / "server.log"
    output = body + (server_log.read_text(errors="replace") if server_log.exists() else "")
    failure = re.search(
        r"Unhandled(?:Promise)?Rejection|unhandled (?:promise )?rejection|uncaught(?:Exception| exception)"
        r"|thread [^\n]*panicked at|segmentation fault|signal (?:SIGABRT|SIGSEGV)"
        r"|(?:cua|driver|daemon)[^\n]{0,100}(?:exited unexpectedly|crash loop|crashed)", output, re.I)
    require(not failure, "Runtime failure: " + (failure.group(0) if failure else ""))
    require(not summary.get("cuaCrashReason"), "CUA reported a crash")
    for state in ("initialCapabilities", "capabilities"):
        reason = summary[state]["localComputer"].get("reasonCode")
        require(reason not in ("daemon-exited", "driver-crashed", "crash-loop"), "CUA crashed: " + str(reason))


def check_gui(executable, version):
    with tempfile.TemporaryDirectory(prefix="ego-lite-qa-", dir=TMP) as tmp:
        root = Path(tmp)
        env = dict(environment(root), OMB_SMOKE_TEST="1", EGO_LITE_QA_ROOT=str(root))
        with child([executable, "--use-mock-keychain",
                    "--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1 , EXCLUDE localhost"],
                   root, env) as (proc, log):
            require(proc.wait(timeout=120) == 0, "Electron exited unsuccessfully")
            body = log.read_text(errors="replace")
            tag = "[smoke] renderer-ready "
            rows = [line.partition(tag)[2] for line in body.splitlines() if tag in line]
            require(len(rows) == 1 and "[smoke] renderer-failed" not in body, "Renderer smoke failed")
            summary = json.loads(rows[0])
            check_crashes(root, body, summary)
            host = summary["capabilities"]["host"]
            require(host["packaged"] is True and Path(host["homeDir"]).resolve() == root / "home",
                    "Renderer used an unexpected profile")
            require(summary["health"]["version"] == version and summary["health"]["static"] is True,
                    "Renderer failed to reach packaged server/UI")
            require((root / "local.sean.openmausbot.egolite").is_dir(), "Missing isolated GUI profile")
            require(not list((root / "workspace").rglob("openmausbot-server.lease")), "Server lease leaked")
            print("Packaged renderer, authenticated desktop request and lease cleanup passed")


if __name__ == "__main__":
    bundle = Path(sys.argv[1]).resolve()
    exe = bundle / "Contents/MacOS/MyMausBot"
    check_edition(bundle, exe, sys.argv[2])
    check_gui(exe, sys.argv[2])
