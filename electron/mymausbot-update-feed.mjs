import { createHash, createPublicKey, verify } from "node:crypto";
import { createWriteStream } from "node:fs";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

const RELEASES = "https://api.github.com/repos/vinceyanghuan/MyMausBot/releases";
const ASSET_ORIGIN = "https://release-assets.githubusercontent.com";
const ASSET_PATH = /^\/github-production-release-asset\/1476743065\/[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/;
const VERSION = "(?:0|[1-9][0-9]{0,8})(?:\\.(?:0|[1-9][0-9]{0,8})){2}";
const VERSION_PATTERN = new RegExp(`^${VERSION}$`);
const TAG_PATTERN = new RegExp(`^mymausbot-v${VERSION}-r[1-9][0-9]{0,15}$`);
const MANIFEST = "mymausbot-update.json";
const SIGNATURE = "mymausbot-update.sig";
const MAX_ZIP_BYTES = 2 * 1024 ** 3;
const METADATA_TIMEOUT_MS = 40_000;
const ZIP_TIMEOUT_MS = 30 * 60_000;

export function updateIntegrityError(detail) {
  return Object.assign(new Error(detail), { code: "ERR_UPDATER_INVALID_SIGNATURE" });
}

export function validMyMausBotVersion(version) {
  return typeof version === "string" && VERSION_PATTERN.test(version);
}

export function readUpdateKey(pem) {
  const key = createPublicKey(pem);
  if (key.asymmetricKeyType !== "ed25519") throw updateIntegrityError("Expected the MyMausBot Ed25519 public key.");
  return key;
}

export function verifyUpdateManifest(bytes, signature, publicKey, expectedTag) {
  const base64 = signature.toString("utf8").trim();
  const decoded = Buffer.from(base64, "base64");
  if (decoded.length !== 64 || decoded.toString("base64") !== base64 || !verify(null, bytes, publicKey, decoded)) {
    throw updateIntegrityError("Invalid MyMausBot manifest signature.");
  }

  let update;
  try {
    update = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw updateIntegrityError("Invalid MyMausBot manifest JSON.");
  }
  if (!update || Object.keys(update).length !== 7 || update.schema !== 1 ||
      !validMyMausBotVersion(update.version) || !Number.isSafeInteger(update.build) || update.build < 1 ||
      update.tag !== `mymausbot-v${update.version}-r${update.build}` || update.tag !== expectedTag ||
      update.file !== `MyMausBot-${update.version}-r${update.build}-mac-arm64.zip` ||
      !Number.isSafeInteger(update.size) || update.size < 22 || update.size > MAX_ZIP_BYTES ||
      typeof update.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(update.sha256)) {
    throw updateIntegrityError("Invalid MyMausBot manifest fields.");
  }
  return update;
}

export function isNewerMyMausBotUpdate(candidate, installed) {
  if (!validMyMausBotVersion(candidate?.version) || !validMyMausBotVersion(installed?.version)) return false;
  const base = installed.version.split(".").map(Number);
  for (const [index, part] of candidate.version.split(".").entries()) {
    const difference = Number(part) - base[index];
    if (difference) return difference > 0;
  }
  return candidate.build > installed.build;
}

function validAssetId(id) {
  return Number.isSafeInteger(id) && id > 0;
}

function assetHttpError(message, status) {
  return Object.assign(new Error(message), { status });
}

async function fetchAsset(fetchImpl, assetId, signal) {
  if (!validAssetId(assetId)) throw updateIntegrityError("Invalid MyMausBot release asset ID.");
  const options = { redirect: "manual", credentials: "omit", signal, headers: { accept: "application/octet-stream" } };
  let response = await fetchImpl(new URL(`${RELEASES}/assets/${assetId}`), options);
  if (response.status === 302) {
    const location = response.headers.get("location");
    await response.body?.cancel();
    const next = URL.parse(location ?? "");
    if (!next || next.username || next.password || next.hash || next.origin !== ASSET_ORIGIN || !ASSET_PATH.test(next.pathname)) {
      throw updateIntegrityError("MyMausBot release redirect left the fork's asset endpoint.");
    }
    response = await fetchImpl(next, options);
  }
  if (response.status !== 200 || !response.body) {
    await response.body?.cancel();
    throw assetHttpError(`MyMausBot release asset ${assetId} did not return binary content (HTTP ${response.status}).`, response.status);
  }
  return response;
}

async function smallAsset(response, limit) {
  let size = 0;
  const chunks = [];
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > limit) throw updateIntegrityError("MyMausBot release metadata exceeded its size limit.");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

export async function fetchUpdateManifest(publicKey, fetchImpl = fetch) {
  try {
    return await fetchManifestOnce(publicKey, fetchImpl);
  } catch (error) {
    const temporary = error.name === "TimeoutError" || [408, 502, 503, 504].includes(error.status) ||
      /ERR_(?:TIMED_OUT|CONNECTION_RESET|CONNECTION_CLOSED|NETWORK_CHANGED)/.test(error.message);
    if (!temporary) throw error;
    return fetchManifestOnce(publicKey, fetchImpl);
  }
}

async function fetchManifestOnce(publicKey, fetchImpl) {
  const signal = AbortSignal.timeout(METADATA_TIMEOUT_MS);
  const response = await fetchImpl(new URL(`${RELEASES}/latest`), {
    redirect: "manual", credentials: "omit", signal, headers: { accept: "application/vnd.github+json" },
  });
  if (response.status !== 200 || !response.body) {
    await response.body?.cancel();
    throw assetHttpError(`Latest MyMausBot release returned HTTP ${response.status}.`, response.status);
  }
  const release = JSON.parse((await smallAsset(response, 1024 * 1024)).toString("utf8"));
  if (!TAG_PATTERN.test(release?.tag_name) || release.draft !== false || release.prerelease !== false || !Array.isArray(release.assets)) {
    throw updateIntegrityError("Invalid MyMausBot latest release metadata.");
  }
  const assetNamed = (name, maxSize) => {
    const matches = release.assets.filter((asset) => asset?.name === name);
    const [asset] = matches;
    if (matches.length !== 1 || !validAssetId(asset.id) || asset.state !== "uploaded" ||
        !Number.isSafeInteger(asset.size) || asset.size < 1 || asset.size > maxSize) {
      throw new Error(`Invalid or missing MyMausBot release asset ${name}.`);
    }
    return asset;
  };
  if (!release.assets.some((asset) => asset?.name === MANIFEST || asset?.name === SIGNATURE)) return null;
  const manifestAsset = assetNamed(MANIFEST, 4096);
  const signatureAsset = assetNamed(SIGNATURE, 128);
  const bytes = await smallAsset(await fetchAsset(fetchImpl, manifestAsset.id, signal), 4096);
  const signature = await smallAsset(await fetchAsset(fetchImpl, signatureAsset.id, signal), 128);
  const update = verifyUpdateManifest(bytes, signature, publicKey, release.tag_name);
  const zip = assetNamed(update.file, MAX_ZIP_BYTES);
  if (zip.size !== update.size || new Set([zip.id, manifestAsset.id, signatureAsset.id]).size !== 3) {
    throw updateIntegrityError("GitHub asset identity or size differs from the signed MyMausBot manifest.");
  }
  return { ...update, assetId: zip.id };
}

export async function downloadUpdateZip(update, destination, progress, fetchImpl = fetch) {
  const signal = AbortSignal.timeout(ZIP_TIMEOUT_MS);
  const response = await fetchAsset(fetchImpl, update.assetId, signal);
  const contentLength = response.headers.get("content-length");
  if (contentLength !== null && contentLength !== String(update.size)) {
    await response.body.cancel();
    throw updateIntegrityError("MyMausBot ZIP Content-Length differs from the manifest.");
  }
  let size = 0;
  let lastPercent = -1;
  const sha256 = createHash("sha256");
  const check = new Transform({
    transform(chunk, _encoding, callback) {
      size += chunk.length;
      if (size > update.size) {
        callback(updateIntegrityError("MyMausBot ZIP exceeded the signed size."));
        return;
      }
      sha256.update(chunk);
      const percent = Math.floor(100 * size / update.size);
      if (percent !== lastPercent) progress({ percent });
      lastPercent = percent;
      callback(null, chunk);
    },
    flush(callback) {
      if (size !== update.size || sha256.digest("hex") !== update.sha256) {
        callback(updateIntegrityError("MyMausBot ZIP size or SHA-256 differs from the manifest."));
        return;
      }
      callback();
    },
  });
  await pipeline(Readable.fromWeb(response.body), check, createWriteStream(destination, { flags: "wx", mode: 0o600 }), { signal });
}
