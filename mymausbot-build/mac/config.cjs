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
config.electronDist = "../electron-runtime";
config.afterPack = "./local-resources.mjs";
config.mac.extendInfo = Object.fromEntries(Object.entries(config.mac.extendInfo).map(([key, value]) => [
  key, typeof value === "string" ? value.replaceAll("OpenMausBot", pins.productName) : value
]));
config.forceCodeSigning = true;
config.mac.notarize = false;
fs.writeFileSync("build-local.json", JSON.stringify(config, null, 2), { flag: "w" });
