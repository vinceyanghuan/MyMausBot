// Runs in the exported source tree, after its frozen dependency install.
const fs = require("node:fs");
const YAML = require("yaml");
const pins = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const config = YAML.parse(fs.readFileSync("electron-builder.yml", "utf8"));
config.appId = pins.bundleId;
config.productName = pins.productName;
config.extraMetadata = { ...config.extraMetadata, name: pins.packageName, productName: pins.productName, localClientId: pins.bundleId };
config.directories.output = "../candidate-r" + pins.buildNumber;
config.publish = null;
config.protocols = [];
config.files.push("!electron/vendor/electron-updater.cjs");
config.artifactName = pins.productName + "-${version}-r" + pins.buildNumber + "-${arch}.${ext}";
config.mac.target = ["dir"];
config.mac.bundleVersion = pins.buildNumber;
config.mac.identity = "-";
const speech = config.mac.extraResources.find(entry => entry.to === "OpenMausBot Speech.app");
speech.to = pins.productName + " Speech.app";
config.mac.icon = "build/MyMausBot.icns";
config.electronDist = process.env.MMB_ELECTRON_RUNTIME;
if (process.env.MMB_PUBLIC_BUILD === "1") {
  const path = require("node:path");
  const resources = path.join(process.env.OMB_OFFICIAL_APP, "Contents", "Resources");
  const native = new Set(["cua-driver", "cua-sdk", "cloudflared/cloudflared", "browser-engine", "duckdb/node_modules"]);
  config.mac.extraResources = config.mac.extraResources.map(entry => {
    if (entry === speech) return entry;
    if (!native.delete(entry.to)) throw Error("Unreviewed native resource: " + entry.to);
    return { ...entry, from: path.join(resources, entry.to) };
  });
  if (native.size) throw Error("Missing native resource " + [...native].join(", "));
  config.extraResources = config.extraResources.filter(entry => entry.to !== "android-platform-tools");
  for (const { from, to } of config.extraResources) {
    if (!["dist", "dist-server", "dist-companion", "skills"].includes(from) && !to.startsWith("licenses/")) {
      throw Error("Unreviewed public resource: " + from);
    }
  }
  config.extraResources.push({ from: "dist-public-notices", to: "licenses/public" });
}
config.afterPack = "./local-resources.mjs";
config.mac.extendInfo = Object.fromEntries(Object.entries(config.mac.extendInfo).map(([key, value]) => [
  key, typeof value === "string" ? value.replaceAll("OpenMausBot", pins.productName) : value
]));
config.forceCodeSigning = true;
config.mac.notarize = false;
fs.writeFileSync("build-local.json", JSON.stringify(config, null, 2), { flag: "w" });
