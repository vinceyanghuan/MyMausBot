import { createHash, createPublicKey, verify } from "node:crypto";
import { createWriteStream } from "node:fs";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

const RELEASES = "https://github.com/vinceyanghuan/MyMausBot/releases";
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
      !validUpdateIdentity(update) || update.tag !== expectedTag ||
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

function validUpdateIdentity({ version, build, tag, file }) {
  return validMyMausBotVersion(version) && Number.isSafeInteger(build) && build > 0 &&
    tag === `mymausbot-v${version}-r${build}` && file === `MyMausBot-${version}-r${build}-mac-arm64.zip`;
}

function releaseAssetUrl(tag, name) {
  return new URL(`${RELEASES}/download/${tag}/${name}`);
}

export function myMausBotUpdateZipUrl(update) {
  if (!validUpdateIdentity(update)) throw updateIntegrityError("Invalid MyMausBot ZIP release identity.");
  return releaseAssetUrl(update.tag, update.file);
}

function assetHttpError(message, status) {
  return Object.assign(new Error(message), { status });
}

async function fetchReleaseRedirect(fetchImpl, url, signal, allowMissing = false) {
  const response = await fetchImpl(url, { redirect: "manual", credentials: "omit", signal });
  await response.body?.cancel();
  if (allowMissing && response.status === 404) return null;
  if (response.status !== 302) {
    throw assetHttpError(`MyMausBot release asset ${url.pathname} did not redirect (HTTP ${response.status}).`, response.status);
  }
  const location = response.headers.get("location");
  if (!location) throw updateIntegrityError("MyMausBot release redirect has no Location.");
  return location;
}

async function fetchAsset(fetchImpl, url, signal, allowMissing = false) {
  const location = await fetchReleaseRedirect(fetchImpl, url, signal, allowMissing);
  if (location === null) return null;
  const next = URL.parse(location);
  if (!next || next.username || next.password || next.href.includes("#") ||
      next.origin !== ASSET_ORIGIN || !ASSET_PATH.test(next.pathname)) {
    throw updateIntegrityError("MyMausBot release redirect left the fork's asset endpoint.");
  }
  const response = await fetchImpl(next, { redirect: "error", credentials: "omit", signal });
  if (response.status !== 200 || !response.body) {
    await response.body?.cancel();
    throw assetHttpError(`MyMausBot release asset ${url.pathname} did not return binary content (HTTP ${response.status}).`, response.status);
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
  const latest = new URL(`${RELEASES}/latest/download/${MANIFEST}`);
  const location = await fetchReleaseRedirect(fetchImpl, latest, signal, true);
  if (location === null) return null;
  const pinnedManifest = URL.parse(location, latest);
  const tag = pinnedManifest?.pathname.split("/").at(-2);
  if (!TAG_PATTERN.test(tag) || pinnedManifest.href !== releaseAssetUrl(tag, MANIFEST).href) {
    throw updateIntegrityError("MyMausBot latest release redirect did not pin the fork's manifest to a valid tag.");
  }
  const response = await fetchAsset(fetchImpl, pinnedManifest, signal, true);
  const bytes = response ? await smallAsset(response, 4096) : null;
  const signatureResponse = await fetchAsset(fetchImpl, releaseAssetUrl(tag, SIGNATURE), signal, bytes === null);
  if (bytes === null) {
    if (!signatureResponse) return null;
    await signatureResponse.body.cancel();
    throw updateIntegrityError("MyMausBot release has a signature but no manifest.");
  }
  const signature = await smallAsset(signatureResponse, 128);
  return verifyUpdateManifest(bytes, signature, publicKey, tag);
}

export async function downloadUpdateZip(update, destination, progress, fetchImpl = fetch) {
  const signal = AbortSignal.timeout(ZIP_TIMEOUT_MS);
  const response = await fetchAsset(fetchImpl, myMausBotUpdateZipUrl(update), signal);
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
