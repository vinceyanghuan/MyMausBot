// Verify byte identity before local signing changes Mach-O code signatures.
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, readlinkSync, realpathSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { browserBundleSpec } from "./server/browser-bundle-release.ts";

const mappings = {
  ...(process.env.MMB_PUBLIC_BUILD === "1" ? {} : { "android-platform-tools": "android-platform-tools" }),
  "browser-engine": "browser-engine",
  cloudflared: "cloudflared", "cua-driver": "cua-driver", "cua-sdk": "cua-sdk",
  "duckdb/node_modules": "duckdb/node_modules",
};

function contents(root, path = root, entries = {}) {
  const key = path.slice(root.length);
  const st = lstatSync(path);
  if (st.isSymbolicLink()) {
    assert(realpathSync(path).startsWith(resolve(root) + sep), "external native symlink");
    entries[key] = "link " + readlinkSync(path);
  } else if (st.isDirectory()) {
    for (const name of readdirSync(path).sort()) contents(root, join(path, name), entries);
  } else {
    assert(st.isFile(), "unexpected native file");
    entries[key] = createHash("sha256").update(readFileSync(path)).digest("hex");
  }
  return entries;
}
export default function checkNative(context) {
  const official = join(realpathSync(process.env.OMB_OFFICIAL_APP || "/Applications/OpenMausBot.app"), "Contents", "Resources");
  const out = context.packager.getResourcesDir(context.appOutDir);
  const frameworks = join(dirname(out), "Frameworks");
  const productName = context.packager.appInfo.productName;
  for (const bundle of readdirSync(frameworks).filter(name => name.endsWith(".app"))) {
    const name = bundle.slice(0, -4);
    assert(name.startsWith(productName + " Helper"), "unexpected nested app: " + name);
    execFileSync("/usr/libexec/PlistBuddy", ["-c", "Set :CFBundleName " + name, join(frameworks, bundle, "Contents/Info.plist")]);
  }
  const paths = {};
  for (const [dest, source] of Object.entries(mappings)) {
    const entries = contents(join(out, dest));
    assert.deepEqual(entries, contents(join(official, source)), dest);
    paths[dest] = Object.keys(entries).sort();
  }
  const { files, ...spec } = JSON.parse(readFileSync(join(out, "browser-engine/manifest.json"), "utf8"));
  assert.deepEqual(spec, browserBundleSpec("darwin-arm64"));
  assert(files.length, "empty browser inventory");
  if (process.env.MMB_PUBLIC_BUILD === "1") {
    // The signed release changes executable hashes; the manifest still names every file.
    const expected = files.filter(item => item.kind !== "directory").map(item => "/" + item.path);
    assert.deepEqual(paths["browser-engine"], [...expected, "/manifest.json"].sort(), "unreviewed browser payload");
    assert.deepEqual(paths["cua-sdk"], [
      "/cua-sdk.mjs", "/native/cua_driver_node_runtime.node", "/native/libcua_driver_sdk.dylib",
    ], "unreviewed CUA SDK payload");
  }
  console.log("Native trees match the sealed official distribution before signing");
}
