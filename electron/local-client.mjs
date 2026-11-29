// This flag is baked into the independent app's manifest at packaging time.
import { createRequire } from "node:module";
import fs, { mkdirSync, realpathSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { acquireDataDirLease, describeDataDirLease } from "./data-dir-lease.mjs";

export const localClientId = "local.sean.openmausbot.egolite";
const manifest = createRequire(import.meta.url)("../package.json");
export const localClient = manifest.localClientId === localClientId;
import environments from "./environments.cjs";
import { createEnvironmentsFile } from "./environments-file.mjs";
import { cloudTarget } from "./cloud-account.mjs";

export let localBootState;
const name = manifest.productName;
let lease = null;
let directory = null;

export function acquireLocalBootLease(dir) {
  for (const target of [dir, path.join(dir, ".openmausbot-server-child")]) {
    const state = describeDataDirLease(target).state;
    if (state !== "none" && state !== "dead") throw new Error("请先正常退出原版 OpenMausBot 或占用该目录的服务，再打开本机版。");
  }
  // The exclusive link is authoritative even if another app started after the read-only check.
  return acquireDataDirLease(dir);
}

export function prepareLocalProfile(app, dialog) {
  if (!localClient) return true;
  try {
    let support = realpathSync(app.getPath("appData"));
    if (process.env.OMB_SMOKE_TEST === "1" && process.env.EGO_LITE_QA_ROOT) {
      const qa = realpathSync(process.env.EGO_LITE_QA_ROOT);
      if (path.dirname(qa) !== realpathSync(tmpdir()) || !path.basename(qa).startsWith("ego-lite-qa-") ||
          !process.env.OMB_DATA_DIR || path.dirname(path.resolve(process.env.OMB_DATA_DIR)) !== qa) {
        throw new Error("QA profile and workspace must be isolated under the temporary directory.");
      }
      support = qa;
    }
    const profile = path.join(support, localClientId);
    mkdirSync(profile, { mode: 0o700, recursive: true });
    if (realpathSync(profile) !== profile) throw new Error("应用配置目录不能是符号链接。");
    app.setName(name);
    app.setPath("userData", profile);
    app.setPath("sessionData", profile);
    app.setAppLogsPath(path.join(profile, "Logs"));
    if (!app.requestSingleInstanceLock()) return false;
    directory = process.env.OMB_DATA_DIR || path.join(app.getPath("home"), ".openmausbot");
    if (!path.isAbsolute(directory)) throw new Error("OMB_DATA_DIR 必须是绝对路径。");
    localBootState = createEnvironmentsFile({
      fs, path, file: () => path.join(profile, cloudTarget(process.env).environments),
    }).read();
    const selected = environments.activeEnvironment(localBootState);
    if (selected?.missing) throw new Error("所选工作区目录不存在。请恢复该目录后重试。");
    // A saved companion connection can select relay-only mode. Its encrypted record
    // becomes readable after app readiness. Defer leasing until that choice is known.
    if (environments.activeRemote(localBootState)) directory = null;
    else {
      directory = environments.startupEnvironmentDir(localBootState, directory);
      if (!fs.existsSync(path.join(profile, "credentials.bin"))) lease = acquireLocalBootLease(directory);
    }
    process.once("exit", () => lease?.release());
    return true;
  } catch (error) {
    const message = "无法独占工作区。请先正常退出原版 OpenMausBot 并确认其服务已停止。\n" + error.message;
    if (process.env.OMB_SMOKE_TEST === "1" && process.env.EGO_LITE_QA_ROOT) console.error(message);
    else dialog.showErrorBox(name, message);
    return false;
  }
}

export function takeLocalBootLease(dir) {
  if (directory !== dir) throw new Error("启动工作区与已持有的租约不一致。");
  const current = lease ?? acquireLocalBootLease(dir);
  lease = null;
  return current;
}
