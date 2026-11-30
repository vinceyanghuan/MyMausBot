import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { copyFile, lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import { downloadUpdateZip, fetchUpdateManifest, isNewerMyMausBotUpdate, verifyUpdateManifest } from "./mymausbot-update-feed.mjs";
import { confirmMyMausBotStartup, inspectInstallTarget, stageMyMausBotUpdate, validateArchivePaths } from "./mymausbot-update-mac.mjs";
import { createMyMausBotUpdater, launchMyMausBotInstaller, myMausBotChromiumFetch } from "./mymausbot-updater.mjs";
import { createUpdaterCoordinator } from "./updater-coordinator.mjs";

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const tag = "mymausbot-v0.1.187-r5";
const zipBytes = Buffer.from("fixture download with enough bytes");
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const manifest = { schema: 1, version: "0.1.187", build: 5, tag, file: "MyMausBot-0.1.187-r5-mac-arm64.zip",
  size: zipBytes.length, sha256: hash(zipBytes) };
const payload = (value) => Buffer.from(JSON.stringify(value) + "\n");
const signature = (bytes) => Buffer.from(sign(null, bytes, privateKey).toString("base64"));
const api = "https://api.github.com/repos/vinceyanghuan/MyMausBot/releases";
const cdn = "https://release-assets.githubusercontent.com/github-production-release-asset/1476743065/12345678-1234-1234-1234-123456789abc?token=fixture";
const appName = "MyMausBot.app";
const bundleId = "local.sean.openmausbot.egolite";
const macOnly = process.platform !== "darwin" || process.arch !== "arm64" || process.getuid() === 0;

async function workspace(t) {
  const directory = await mkdtemp(join(await realpath(tmpdir()), "mymausbot-updater-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test("Ed25519 verifies raw bytes, exact version/build/tag/name and canonical signature", () => {
  const bytes = payload(manifest), sig = signature(bytes);
  assert.deepEqual(verifyUpdateManifest(bytes, Buffer.concat([sig, Buffer.from("\n")]), publicKey, tag), manifest);
  assert.throws(() => verifyUpdateManifest(Buffer.concat([bytes, Buffer.from(" ")]), sig, publicKey, tag), /signature/);
  assert.throws(() => verifyUpdateManifest(bytes, Buffer.from(sig.toString().replace(/=$/, "")), publicKey, tag), /signature/);
  assert.throws(() => verifyUpdateManifest(bytes, sig, publicKey, tag.replace("r5", "r6")), /fields/);
  for (const patch of [{ build: 4 }, { version: "0.01.187" }, { file: "../" + manifest.file }, { size: 4 },
    { sha256: manifest.sha256.toUpperCase() }, { url: "https://elsewhere.invalid" }]) {
    const invalid = payload({ ...manifest, ...patch });
    assert.throws(() => verifyUpdateManifest(invalid, signature(invalid), publicKey, tag), /fields/);
  }
  assert.equal(isNewerMyMausBotUpdate(manifest, { version: manifest.version, build: 4 }), true);
  assert.equal(isNewerMyMausBotUpdate(manifest, { version: manifest.version, build: 5 }), false);
  assert.equal(isNewerMyMausBotUpdate(manifest, { version: "0.1.188", build: 1 }), false);
});

function mockedRelease({ location = cdn, override = {} } = {}) {
  const calls = [];
  const bytes = payload(manifest), sig = signature(bytes);
  const assets = [["mymausbot-update.json", 20, bytes.length], ["mymausbot-update.sig", 21, sig.length],
    [manifest.file, 22, manifest.size]].map(([name, id, size]) => ({
    name, id, size, state: "uploaded", url: "https://ignored.invalid/", browser_download_url: "file:///ignored",
  }));
  const request = async (url, options) => {
    assert.equal(options.redirect, "manual");
    assert.equal(options.credentials, "omit");
    calls.push(url.href);
    if (url.href === api + "/latest") {
      assert.equal(options.headers.accept, "application/vnd.github+json");
      return Response.json({ tag_name: tag, draft: false, prerelease: false, assets, ...override });
    }
    assert.equal(options.headers.accept, "application/octet-stream");
    if (url.href === api + "/assets/20") return new Response(null, { status: 302, headers: { location } });
    if (url.href === cdn) return new Response(bytes, { headers: { "content-type": "application/json" } });
    if (url.href === api + "/assets/21") return new Response(sig);
    if (url.href === api + "/assets/22") return new Response(zipBytes);
    assert.fail(`Unexpected request to ${url}`);
  };
  return { calls, request, assets };
}

test("release discovery uses numeric API URLs and only the fork CDN", async (t) => {
  const { calls, request } = mockedRelease();
  const update = await fetchUpdateManifest(publicKey, request);
  assert.deepEqual(update, { ...manifest, assetId: 22 });
  const file = join(await workspace(t), "test.zip");
  await downloadUpdateZip(update, file, () => {}, request);
  assert.deepEqual(await readFile(file), zipBytes);
  assert.deepEqual(calls, [api + "/latest", api + "/assets/20", cdn, api + "/assets/21", api + "/assets/22"]);
});

test("rejects redirect host, repo ID, draft, duplicate asset, and oversized metadata", async () => {
  for (const url of [cdn.replace("1476743065", "8"), cdn.replace("githubusercontent.com", "example.com"), "file:///tmp/asset"]) {
    const { calls, request } = mockedRelease({ location: url });
    await assert.rejects(fetchUpdateManifest(publicKey, request), /left the fork/);
    assert.equal(calls.length, 2);
  }
  await assert.rejects(fetchUpdateManifest(publicKey, mockedRelease({ override: { draft: true } }).request), /metadata/);
  const { request, assets } = mockedRelease();
  assets.push(assets[0]);
  await assert.rejects(fetchUpdateManifest(publicKey, request), /asset/);
  await assert.rejects(fetchUpdateManifest(publicKey, async () => new Response(" ".repeat(1024 ** 2 + 1))), /size limit/);
});

test("ZIP validation rejects HTTP length, truncated, oversized and altered bodies", async (t) => {
  const directory = await workspace(t);
  for (const [i, response] of [
    new Response(zipBytes, { headers: { "content-length": "0" } }),
    new Response(zipBytes.subarray(1)),
    new Response(Buffer.concat([zipBytes, zipBytes])),
    new Response(Buffer.alloc(zipBytes.length)),
  ].entries()) {
    await assert.rejects(downloadUpdateZip({ ...manifest, assetId: 22 }, join(directory, `bad-${i}`),
      () => {}, async () => response), /size|Length|SHA-256/);
  }
});

test("Chromium transport exposes one manual API redirect without following it", async () => {
  const redirect = new EventEmitter();
  redirect.setHeader = () => {};
  redirect.end = () => redirect.emit("redirect", 302, "GET", cdn);
  let aborted = false;
  redirect.abort = () => { aborted = true; };
  const options = { redirect: "manual", credentials: "omit", signal: new AbortController().signal, headers: { accept: "application/octet-stream" } };
  const net = {
    request: (requestOptions) => {
      assert.deepEqual(requestOptions, { url: api + "/assets/20", method: "GET", credentials: "omit", redirect: "manual" });
      return redirect;
    },
    fetch: (url, fetchOptions) => {
      assert.equal(url, cdn);
      assert.equal(fetchOptions.redirect, "error");
      assert.equal(fetchOptions.credentials, "omit");
      return new Response("bytes");
    },
  };
  const response = await myMausBotChromiumFetch(net, new URL(api + "/assets/20"), options);
  assert.equal(response.headers.get("location"), cdn);
  assert.equal(aborted, true);
  assert.equal(await (await myMausBotChromiumFetch(net, new URL(cdn), options)).text(), "bytes");
});

test("coordinator stages newer same-version builds and waits for helper readiness before quit", async (t) => {
  const directory = await workspace(t);
  const app = new EventEmitter();
  app.getVersion = () => manifest.version;
  app.getPath = () => directory;
  let quits = 0, launches = 0, downloads = 0;
  app.quit = () => { quits += 1; app.emit("quit"); };
  const child = new EventEmitter();
  const output = new EventEmitter();
  output.destroy = () => {};
  child.stdio = [null, null, null, null, output];
  child.unref = () => {};
  let update = manifest;
  const updater = createMyMausBotUpdater(app, { publicKey,
    inspect: async () => ({ version: manifest.version, build: 4, identity: "fake" }),
    getManifest: async () => update,
    stage: async (_target, next) => {
      downloads += 1;
      const dir = join(directory, String(next.build));
      await mkdir(dir);
      return { directory: dir, path: join(dir, appName) };
    },
    launch: () => { launches += 1; return child; },
  });
  let state;
  const coordinator = createUpdaterCoordinator(updater, (patch) => { state = { ...state, ...patch }; },
    { requireStaged: true, isNewerUpdate: isNewerMyMausBotUpdate });
  coordinator.install();
  await coordinator.check();
  while (state.status !== "downloaded") await setImmediate();
  assert.equal(state.build, 5);
  update = { ...manifest, build: 6 };
  await coordinator.check();
  while (state.status !== "downloaded") await setImmediate();
  assert.equal(downloads, 2);
  assert.deepEqual(coordinator.installable(), { version: manifest.version, build: 6 });
  coordinator.install();
  coordinator.install();
  assert.equal(launches, 1);
  assert.equal(quits, 0);
  output.emit("data", Buffer.from("ready\n"));
  assert.equal(quits, 1);
  assert.equal(await readFile(join(directory, "6", "quit-confirmed"), "utf8"), "");
});

test("archive preflight rejects traversal, absolute paths, aliases and extra roots", () => {
  assert.doesNotThrow(() => validateArchivePaths("MyMausBot.app/\nMyMausBot.app/a"));
  for (const member of ["../file", "/MyMausBot.app/a", "MyMausBot.app/../other", "Other.app/a",
    "MyMausBot.app/a\\b", "MyMausBot.app/a\nMyMausBot.app/A"]) {
    assert.throws(() => validateArchivePaths(`MyMausBot.app/\n${member}`), /path/);
  }
});

const run = (command, args, options) => execFileSync(command, args, { stdio: "pipe", ...options });
const identity = async (file) => {
  const stat = await lstat(file, { bigint: true });
  return `${stat.dev}:${stat.ino}`;
};

async function signedApp(path, binary, build) {
  const executable = join(path, "Contents", "MacOS", "MyMausBot");
  await mkdir(dirname(executable), { recursive: true });
  await copyFile(binary, executable);
  const fields = { CFBundleIdentifier: bundleId, CFBundlePackageType: "APPL", CFBundleName: "MyMausBot",
    CFBundleDisplayName: "MyMausBot", CFBundleExecutable: "MyMausBot", CFBundleVersion: build,
    CFBundleShortVersionString: manifest.version };
  await writeFile(join(path, "Contents", "Info.plist"), `<?xml version="1.0"?><plist version="1.0"><dict>${
    Object.entries(fields).map(([key, value]) => `<key>${key}</key><string>${value}</string>`).join("")
  }</dict></plist>`);
  run("/usr/bin/codesign", ["--force", "--sign", "-", "--identifier", bundleId, path]);
  return executable;
}

test("macOS bsdtar extraction, quit/PID gate, CodeDirectory pin, startup confirmation and atomic rollback", { skip: macOnly, timeout: 45_000 }, async (t) => {
  const root = await workspace(t);
  const binary = join(root, "fixture");
  run("/usr/bin/xcrun", ["clang", "-arch", "arm64", "-x", "c", "-", "-o", binary], { input: "int main(void) { return 0; }" });
  const input = join(root, "input", appName);
  await signedApp(input, binary, 5);
  const archive = join(root, "fixture.zip");
  run("/usr/bin/ditto", ["-c", "-k", "--norsrc", "--keepParent", input, archive]);
  const bytes = await readFile(archive);
  const scriptSource = await readFile(new URL("./mymausbot-update-install.sh", import.meta.url), "utf8");
  for (const scenario of ["unconfirmed-quit", "open-failure", "no-startup", "running-no-startup", "resigned", "confirmed"]) {
    await t.test(scenario, async () => {
      const parent = join(root, scenario);
      const targetPath = join(parent, appName);
      const executable = await signedApp(targetPath, binary, 4);
      const target = await inspectInstallTarget(executable, manifest.version);
      run("/usr/bin/xattr", ["-w", "com.apple.quarantine", "0081;00000000;Fixture;", targetPath]);
      const quarantined = run("/usr/bin/xattr", ["-p", "com.apple.quarantine", targetPath]);
      const staged = await stageMyMausBotUpdate(target, { ...manifest, assetId: 22, size: bytes.length, sha256: hash(bytes) },
        () => {}, async () => new Response(bytes));
      assert.match(run("/usr/bin/xattr", ["-p", "com.apple.quarantine", staged.path], { encoding: "utf8" }), /;/);
      if (scenario === "resigned") {
        await mkdir(join(staged.path, "Contents", "Resources"));
        await writeFile(join(staged.path, "Contents", "Resources", "changed"), "different content");
        run("/usr/bin/codesign", ["--force", "--sign", "-", "--identifier", bundleId, staged.path]);
        assert.equal(await identity(staged.path), staged.identity);
      }
      const installer = join(staged.directory, "fixture-install.sh");
      const open = `fixture_open() {
        if matches_directory "$target" "$candidateIdentity"; then
          printf 'candidate opened\\n'
          return ${scenario === "open-failure" ? 1 : 0}
        fi
        printf 'previous opened\\n'
      }`;
      const script = scriptSource.replace("rollbackCreated=false", `${open}\nrollbackCreated=false`)
        .replaceAll('/usr/bin/open -a "$target"', "fixture_open")
        .replace("  local commands", scenario === "running-no-startup"
          ? '  if matches_directory "$target" "$candidateIdentity"; then return 0; fi\n  local commands' : "  local commands")
        .replace("SECONDS + 75", scenario === "confirmed" ? "SECONDS + 20" : "SECONDS + 2");
      await writeFile(installer, script);
      const parentProcess = spawn("/bin/sleep", ["30"]);
      t.after(() => parentProcess.kill());
      const child = scenario === "unconfirmed-quit"
        ? launchMyMausBotInstaller({ target, staged, logDirectory: parent, pid: parentProcess.pid })
        : spawn("/bin/bash", [installer, String(parentProcess.pid), target.path, staged.directory,
        target.parentIdentity, target.identity, staged.directoryIdentity, staged.identity, staged.codeDirectoryHash, staged.quarantine],
      { stdio: ["ignore", "pipe", "pipe", "ignore", "pipe"] });
      t.after(() => child.kill());
      let stdout = "", stderr = "";
      child.stdout?.on("data", (bytes) => { stdout += bytes; });
      child.stderr?.on("data", (bytes) => { stderr += bytes; });
      const closed = once(child, "close");
      const [ready] = await Promise.race([once(child.stdio[4], "data"), closed.then(([code]) => assert.fail(`Helper exited before ready (${code}): ${stderr}`))]);
      assert.equal(ready.toString(), "ready\n");
      if (scenario !== "unconfirmed-quit") await writeFile(join(staged.directory, "quit-confirmed"), "");
      assert.equal(await identity(targetPath), target.identity);
      const parentExit = once(parentProcess, "exit");
      parentProcess.kill();
      await parentExit;
      if (scenario === "confirmed") {
        const effect = Date.now() + 10_000;
        while (!stdout.includes("candidate opened") && Date.now() < effect) await new Promise((resolve) => setTimeout(resolve, 30));
        assert.match(stdout, /candidate opened/, stderr);
        assert.equal(await identity(targetPath), staged.identity);
        await confirmMyMausBotStartup(await inspectInstallTarget(executable, manifest.version));
      }
      const [status] = await closed;
      if (scenario === "unconfirmed-quit") {
        assert.equal(status, 1);
        assert.equal(await identity(targetPath), target.identity);
        assert.match(await readFile(join(parent, "mymausbot-install.log"), "utf8"), /quit was not confirmed/);
      } else if (scenario === "confirmed") {
        assert.equal(status, 0, stderr);
        assert.equal(await identity(targetPath), staged.identity);
      } else if (scenario === "running-no-startup") {
        assert.equal(status, 1, stderr);
        assert.equal(await identity(targetPath), staged.identity);
        assert.equal(await identity(join(parent, `.mymausbot-rollback-${process.getuid()}`, appName)), target.identity);
        assert.match(stderr, /Rollback path/);
        await confirmMyMausBotStartup(await inspectInstallTarget(executable, manifest.version));
      } else {
        assert.equal(status, 1, stderr);
        assert.equal(await identity(targetPath), target.identity);
        assert.deepEqual(run("/usr/bin/xattr", ["-p", "com.apple.quarantine", targetPath]), quarantined);
        assert.match(stdout, /previous opened/);
        if (scenario === "resigned") assert.match(stderr, /CodeDirectory/);
        if (scenario === "no-startup") assert.match(stderr, /did not confirm startup/);
      }
      await assert.rejects(lstat(join(parent, `.mymausbot-rollback-${process.getuid()}`)), { code: "ENOENT" });
    });
  }
});
