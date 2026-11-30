import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { closeSync, constants, fstatSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { fetchUpdateManifest, isNewerMyMausBotUpdate, readUpdateKey } from "./mymausbot-update-feed.mjs";
import { confirmMyMausBotStartup, inspectInstallTarget, stageMyMausBotUpdate, SYSTEM_ENV } from "./mymausbot-update-mac.mjs";

const KEY_FILE = new URL("./mymausbot-update-key.pem", import.meta.url);
const INSTALL_SCRIPT = new URL("./mymausbot-update-install.sh", import.meta.url);

export function myMausBotChromiumFetch(net, url, options) {
  if (url.origin !== "https://github.com" ||
      !/^\/vinceyanghuan\/MyMausBot\/releases\/(?:latest\/download|download\/[^/]+)\/[^/]+$/.test(url.pathname)) {
    return net.fetch(url.href, { ...options, redirect: "error" });
  }

  // Electron net.fetch does not expose the ClientRequest redirect event in manual mode.
  return new Promise((resolve, reject) => {
    const { signal, credentials, headers = {}, redirect } = options;
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const request = net.request({ url: url.href, method: "GET", credentials, redirect });
    const abort = () => {
      request.abort();
      reject(signal.reason);
    };
    signal.addEventListener("abort", abort, { once: true });
    request.once("close", () => signal.removeEventListener("abort", abort));
    request.once("error", reject);
    request.once("redirect", (status, _method, location) => {
      resolve(new Response(null, { status, headers: { location } }));
      request.abort();
    });
    request.once("response", (incoming) => {
      const headers = new Headers();
      for (const [name, value] of Object.entries(incoming.headers)) {
        headers.set(name, Array.isArray(value) ? value.join(", ") : value);
      }
      const empty = [204, 205, 304].includes(incoming.statusCode);
      if (empty) incoming.resume();
      resolve(new Response(empty ? null : Readable.toWeb(incoming), { status: incoming.statusCode, headers }));
    });
    for (const [name, value] of Object.entries(headers)) request.setHeader(name, value);
    request.end();
  });
}

function openLock(directory) {
  const uid = process.getuid();
  const fd = openSync(join(directory, `.mymausbot-install-${uid}.lock`), constants.O_CREAT | constants.O_RDONLY | constants.O_NOFOLLOW, 0o600);
  const stat = fstatSync(fd);
  if (stat.isFile() && stat.uid === uid && stat.nlink === 1 && !(stat.mode & 0o077)) return fd;
  closeSync(fd);
  throw new Error("Invalid MyMausBot installation lock.");
}

export function launchMyMausBotInstaller({ target, staged, logDirectory, pid = process.pid }) {
  const script = join(staged.directory, "install.sh");
  writeFileSync(script, readFileSync(INSTALL_SCRIPT), { mode: 0o600 });
  mkdirSync(logDirectory, { recursive: true, mode: 0o700 });
  const lock = openLock(target.parent);
  let log;
  try {
    log = openSync(join(logDirectory, "mymausbot-install.log"),
      constants.O_CREAT | constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
    if (!fstatSync(log).isFile()) throw new Error("Invalid MyMausBot installation log.");
    return spawn("/usr/bin/lockf", ["-t", "0", "/dev/fd/3", "/bin/bash", script, String(pid), target.path,
      staged.directory, target.parentIdentity, target.identity, staged.directoryIdentity, staged.identity, staged.codeDirectoryHash,
      staged.quarantine], {
      detached: true, cwd: staged.directory, env: SYSTEM_ENV, stdio: ["ignore", log, log, lock, "pipe"],
    });
  } finally {
    if (log !== undefined) closeSync(log);
    closeSync(lock);
  }
}

export function createMyMausBotUpdater(app, {
  publicKey = readUpdateKey(readFileSync(KEY_FILE)),
  execPath = process.execPath,
  inspect = inspectInstallTarget,
  confirmStartup = confirmMyMausBotStartup,
  getManifest = fetchUpdateManifest,
  stage = stageMyMausBotUpdate,
  launch = launchMyMausBotInstaller,
  fetchImpl,
} = {}) {
  const updater = new EventEmitter();
  let available = null;
  let staged = null;
  let installing = false;
  let appQuitting = false;
  let handoffCancelled = false;

  app.on("quit", () => {
    appQuitting = true;
    if (!installing && staged) {
      try {
        rmSync(staged.directory, { recursive: true, force: true });
      } catch (error) {
        updater.logger?.warn(error);
      }
    }
  });

  updater.checkForUpdates = async () => {
    updater.emit("checking-for-update");
    const target = await inspect(execPath, app.getVersion());
    const candidate = await getManifest(publicKey, fetchImpl);
    const latest = staged && !isNewerMyMausBotUpdate(candidate, staged.update) ? staged.update : candidate;
    available = isNewerMyMausBotUpdate(latest, target) ? { target, update: latest } : null;
    updater.emit(available ? "update-available" : "update-not-available", available ? updateInfo(latest) : undefined);
  };

  updater.downloadUpdate = async () => {
    const { target, update } = available;
    if (!staged || staged.update !== update || staged.target.identity !== target.identity) {
      if (staged) await rm(staged.directory, { recursive: true, force: true });
      staged = null;
      const next = await stage(target, update, (progress) => updater.emit("download-progress", progress), fetchImpl);
      staged = { ...next, target, update };
    }
    updater.emit("update-downloaded", updateInfo(update));
    return [staged.path];
  };

  updater.quitAndInstall = () => {
    if (!staged || installing) throw new Error("No MyMausBot update is ready to install.");
    const { target, directory } = staged;
    const child = launch({ target, staged, logDirectory: app.getPath("logs") });
    installing = true;
    handoffCancelled = false;
    const commit = () => {
      try {
        writeFileSync(join(directory, "quit-confirmed"), handoffCancelled ? "abort" : "", { flag: "wx", mode: 0o600 });
      } catch (error) {
        updater.logger?.error(error);
      }
    };
    let ready = "";
    let ended = false;
    const setupTimer = setTimeout(() => failed(new Error("The MyMausBot installer did not become ready.")), 10_000);
    setupTimer.unref();

    function failed(error) {
      if (ended || appQuitting) return;
      ended = true;
      installing = false;
      clearTimeout(setupTimer);
      app.removeListener("quit", commit);
      child.stdio[4].destroy();
      updater.logger?.error(error);
      updater.emit("error", error);
    }

    child.once("error", failed);
    child.once("exit", (code) => failed(new Error(`MyMausBot installation stopped (exit ${code}). See mymausbot-install.log.`)));
    child.stdio[4].once("error", failed);
    child.stdio[4].on("data", (chunk) => {
      if (ended) return;
      ready += chunk;
      if (!"ready\n".startsWith(ready)) {
        failed(new Error("Unexpected MyMausBot installer response."));
        return;
      }
      if (ready !== "ready\n") return;
      clearTimeout(setupTimer);
      child.stdio[4].destroy();
      app.once("quit", commit);
      child.unref();
      try {
        app.quit();
      } catch (error) {
        failed(error);
      }
    });
  };

  updater.cancelInstallOnQuit = () => { handoffCancelled = true; };
  updater.confirmStartup = () => inspect(execPath, app.getVersion()).then(confirmStartup).catch((error) => updater.logger?.warn(error));
  return updater;
}

function updateInfo({ version, build }) {
  return {
    version,
    build,
    releaseNotes: `MyMausBot build ${build}. macOS may require approval in Privacy & Security after restart.`,
  };
}
