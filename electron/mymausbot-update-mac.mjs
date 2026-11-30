import { execFile, execFileSync } from "node:child_process";
import { constants } from "node:fs";
import { access, lstat, mkdir, mkdtemp, open, readdir, readlink, realpath, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { downloadUpdateZip, updateIntegrityError, validMyMausBotVersion } from "./mymausbot-update-feed.mjs";

export const MYMAUSBOT_APP = "MyMausBot.app";
export const SYSTEM_ENV = { HOME: homedir(), PATH: "/usr/bin:/bin:/usr/sbin:/sbin", LC_ALL: "en_US.UTF-8" };
const BUNDLE_ID = "local.sean.openmausbot.egolite";
const EXECUTABLE = join("Contents", "MacOS", "MyMausBot");
const STAGE_PREFIX = ".mymausbot-update-";
const ZIP_MAGIC = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
const exec = promisify(execFile);

const QUARANTINE_DOWNLOAD = `
ObjC.import("Foundation");
ObjC.import("CoreServices");
function run(args) {
  const properties = $.NSMutableDictionary.alloc.init;
  properties.setObjectForKey($.kLSQuarantineTypeOtherDownload, $.kLSQuarantineTypeKey);
  properties.setObjectForKey($(args[0]), $.kLSQuarantineOriginURLKey);
  properties.setObjectForKey($(args[1]), $.kLSQuarantineDataURLKey);
  properties.setObjectForKey($.NSDate.date, $.kLSQuarantineTimeStampKey);
  properties.setObjectForKey($("MyMausBot"), $.kLSQuarantineAgentNameKey);
  properties.setObjectForKey($("${BUNDLE_ID}"), $.kLSQuarantineAgentBundleIdentifierKey);
  for (const path of args.slice(2)) {
    const error = Ref();
    const url = $.NSURL.fileURLWithPath(path);
    if (!url.setResourceValueForKeyError(properties, $.NSURLQuarantinePropertiesKey, error)) {
      throw Error(ObjC.unwrap(error[0].localizedDescription));
    }
  }
}`;

async function system(tool, args, { timeout = 30_000, maxBuffer = 1024 * 1024 } = {}) {
  const { stdout } = await exec(`/usr/bin/${tool}`, args, { env: SYSTEM_ENV, timeout, maxBuffer });
  return stdout.trimEnd();
}

function permissionError(detail) {
  return Object.assign(new Error(detail), { code: "EACCES" });
}

function fileIdentity(stats) {
  return `${stats.dev}:${stats.ino}`;
}

async function readBundle(path) {
  const plist = join(path, "Contents", "Info.plist");
  const executable = join(path, EXECUTABLE);
  for (const file of [plist, executable]) {
    if (!(await lstat(file)).isFile() || await realpath(file) !== file) {
      throw updateIntegrityError("MyMausBot Info.plist and executable must be regular files within the app.");
    }
  }
  const info = JSON.parse(await system("plutil", ["-convert", "json", "-o", "-", "--", plist]));
  const { CFBundleIdentifier, CFBundlePackageType, CFBundleName, CFBundleDisplayName, CFBundleExecutable,
    CFBundleVersion, CFBundleShortVersionString } = info;
  const build = Number(CFBundleVersion);
  if (CFBundleIdentifier !== BUNDLE_ID || CFBundlePackageType !== "APPL" || CFBundleName !== "MyMausBot" ||
      CFBundleDisplayName !== "MyMausBot" || CFBundleExecutable !== "MyMausBot" ||
      !validMyMausBotVersion(CFBundleShortVersionString) ||
      !Number.isSafeInteger(build) || build < 1 || String(build) !== CFBundleVersion) {
    throw updateIntegrityError("Unexpected MyMausBot bundle identity or version.");
  }
  return { executable, version: CFBundleShortVersionString, build };
}

export async function inspectInstallTarget(executable, currentVersion) {
  const path = dirname(dirname(dirname(executable)));
  const parent = dirname(path);
  if (process.getuid() === 0 || !isAbsolute(executable) || basename(path) !== MYMAUSBOT_APP ||
      path.includes("/AppTranslocation/") || join(path, EXECUTABLE) !== executable || await realpath(path) !== path) {
    throw permissionError("Move MyMausBot.app to a user-writable folder before updating.");
  }
  const [bundle, directory] = await Promise.all([lstat(path, { bigint: true }), lstat(parent, { bigint: true })]);
  if (!bundle.isDirectory() || !directory.isDirectory() || bundle.dev !== directory.dev ||
      bundle.uid !== BigInt(process.getuid()) || (directory.mode & 0o002n)) {
    throw permissionError("MyMausBot.app must be owned by this user and in a writable, non-world-writable folder.");
  }
  await access(parent, constants.W_OK | constants.X_OK);
  const { version, build } = await readBundle(path);
  if (version !== currentVersion) throw updateIntegrityError("Running version differs from the installed MyMausBot bundle.");
  return { path, parent, version, build, identity: fileIdentity(bundle), parentIdentity: fileIdentity(directory) };
}

export function installedMyMausBotBuild(executable = process.execPath) {
  const plist = join(dirname(dirname(executable)), "Info.plist");
  const build = Number(execFileSync("/usr/bin/plutil", ["-extract", "CFBundleVersion", "raw", "-o", "-", "--", plist],
    { encoding: "utf8", env: SYSTEM_ENV, timeout: 2000 }));
  return Number.isSafeInteger(build) && build > 0 ? build : null;
}

export function validateArchivePaths(listing) {
  const seen = new Set();
  let root = false;
  for (const name of listing.split("\n")) {
    const parts = name.replace(/\/$/, "").split("/");
    if (parts[0] !== MYMAUSBOT_APP || /[\\\p{Cc}]/u.test(name) ||
        parts.some((part) => !part || part === "." || part === "..")) {
      throw updateIntegrityError("Unexpected path in the MyMausBot ZIP.");
    }
    const folded = parts.join("/").normalize("NFD").toLowerCase();
    if (seen.has(folded)) throw updateIntegrityError("Duplicate path in the MyMausBot ZIP.");
    seen.add(folded);
    if (name === `${MYMAUSBOT_APP}/`) root = true;
  }
  if (!root) throw updateIntegrityError("The MyMausBot ZIP must contain one app bundle.");
}

function inBundle(root, path) {
  const tail = relative(root, path);
  return tail !== ".." && !tail.startsWith(`..${sep}`) && !isAbsolute(tail);
}

async function validateBundleTree(root, directory = root) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      await validateBundleTree(root, path);
    } else if (entry.isSymbolicLink()) {
      const link = await readlink(path);
      if (isAbsolute(link) || !inBundle(root, resolve(directory, link)) || !inBundle(root, await realpath(path))) {
        throw updateIntegrityError("A MyMausBot bundle symlink points outside the app.");
      }
    } else if (!entry.isFile() || (await lstat(path)).nlink !== 1) {
      throw updateIntegrityError("Unexpected file type in the MyMausBot bundle.");
    }
  }
}

export async function validateStagedBundle(path, update) {
  const bundle = await lstat(path, { bigint: true });
  if (basename(path) !== MYMAUSBOT_APP || !bundle.isDirectory() || await realpath(path) !== path) {
    throw updateIntegrityError("Expected a staged MyMausBot.app directory.");
  }
  await validateBundleTree(path);
  const { executable, version, build } = await readBundle(path);
  if (version !== update.version || build !== update.build || !await isArm64Executable(executable)) {
    throw updateIntegrityError("MyMausBot bundle architecture, version or build differs from the signed manifest.");
  }
  let codeDirectoryHash;
  try {
    await system("codesign", ["--verify", "--deep", "--strict", `-R=identifier "${BUNDLE_ID}"`, path], { timeout: 120_000 });
    const { stderr } = await exec("/usr/bin/codesign", ["-d", "--verbose=4", path], { env: SYSTEM_ENV, timeout: 30_000 });
    codeDirectoryHash = /^CandidateCDHashFull sha256=([a-f0-9]{64})$/m.exec(stderr)?.[1];
    if (!codeDirectoryHash) throw new Error("Missing SHA-256 CodeDirectory digest.");
  } catch {
    throw updateIntegrityError("MyMausBot bundle failed strict codesign verification.");
  }
  return { identity: fileIdentity(bundle), codeDirectoryHash };
}

export async function confirmMyMausBotStartup(target) {
  const rollback = join(target.parent, `.mymausbot-rollback-${process.getuid()}`);
  const receipt = join(rollback, "pending");
  try {
    const directory = await lstat(rollback);
    if (!directory.isDirectory() || directory.uid !== process.getuid() || (directory.mode & 0o777) !== 0o700) return;
    const marker = await open(receipt, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    let expected;
    try {
      const stat = await marker.stat();
      if (!stat.isFile() || stat.uid !== directory.uid || stat.nlink !== 1 || stat.size > 128) return;
      expected = (await marker.readFile("utf8")).trim();
    } finally {
      await marker.close();
    }
    if (!expected.startsWith(`${target.identity} `)) return;
    const { identity, codeDirectoryHash } = await validateStagedBundle(target.path, target);
    if (expected !== `${identity} ${codeDirectoryHash}` ||
        fileIdentity(await lstat(rollback)) !== fileIdentity(directory)) return;
    await writeFile(join(rollback, "booted"), `${expected}\n`, { flag: "wx", mode: 0o600 })
      .catch((error) => { if (error.code !== "EEXIST") throw error; });
    // A timed-out helper leaves this last, after it has stopped trying to swap the bundles.
    const deferred = await lstat(join(rollback, "deferred"));
    if (deferred.isFile() && deferred.uid === directory.uid &&
        fileIdentity(await lstat(rollback)) === fileIdentity(directory)) await rm(rollback, { recursive: true });
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

async function isArm64Executable(path) {
  const handle = await open(path, "r");
  try {
    const header = Buffer.alloc(32);
    const { bytesRead } = await handle.read(header, 0, header.length, 0);
    return bytesRead === header.length && header.readUInt32LE(0) === 0xfeedfacf &&
      header.readUInt32LE(4) === 0x0100000c && (header.readUInt32LE(8) & 0x00ffffff) === 0 &&
      header.readUInt32LE(12) === 2; // MH_EXECUTE
  } finally {
    await handle.close();
  }
}

async function unpackZip(zip, unpacked) {
  const handle = await open(zip, "r");
  try {
    const magic = Buffer.alloc(4);
    await handle.read(magic, 0, magic.length, 0);
    if (!magic.equals(ZIP_MAGIC)) throw updateIntegrityError("The MyMausBot asset is not a ZIP archive.");
  } finally {
    await handle.close();
  }
  try {
    const listing = await system("bsdtar", ["-tf", zip], { maxBuffer: 16 * 1024 * 1024 });
    validateArchivePaths(listing);
    // libarchive rejects traversal and symlink ancestors unless absolute path mode is enabled.
    await system("bsdtar", ["-xkf", zip, "-C", unpacked, "--safe-writes", "--no-same-owner",
      "--no-same-permissions", "--no-acls", "--no-fflags", "--no-mac-metadata"], { timeout: 5 * 60_000 });
  } catch (error) {
    if (error.code === "ERR_UPDATER_INVALID_SIGNATURE" || /no space left on device/i.test(error.stderr ?? "")) throw error;
    throw updateIntegrityError("The MyMausBot ZIP could not be safely extracted.");
  }
  const roots = await readdir(unpacked);
  if (roots.length !== 1 || roots[0] !== MYMAUSBOT_APP) throw updateIntegrityError("Unexpected MyMausBot ZIP contents.");
}

export async function stageMyMausBotUpdate(target, update, progress, fetchImpl) {
  const directory = await mkdtemp(join(target.parent, STAGE_PREFIX));
  const zip = join(directory, "download.zip");
  const unpacked = join(directory, "unpacked");
  const path = join(unpacked, MYMAUSBOT_APP);
  try {
    const stats = await lstat(directory, { bigint: true });
    if ((stats.mode & 0o777n) !== 0o700n) throw permissionError("MyMausBot staging directory must be private.");
    await downloadUpdateZip(update, zip, progress, fetchImpl);
    await mkdir(unpacked, { mode: 0o700 });
    await unpackZip(zip, unpacked);
    const identity = await validateStagedBundle(path, update);
    await system("osascript", ["-l", "JavaScript", "-e", QUARANTINE_DOWNLOAD,
      "https://github.com/vinceyanghuan/MyMausBot/releases",
      `https://api.github.com/repos/vinceyanghuan/MyMausBot/releases/assets/${update.assetId}`, path]);
    const quarantine = await system("xattr", ["-p", "com.apple.quarantine", path]);
    if (!quarantine) throw updateIntegrityError("macOS did not quarantine the MyMausBot update.");
    await rm(zip);
    return { directory, directoryIdentity: fileIdentity(stats), path, ...identity, quarantine, update };
  } catch (error) {
    await rm(directory, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}
