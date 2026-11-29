// The descriptor and turn token travel in environment variables, never argv or logs.
import { homedir } from "node:os";
import { createControlClient, controlRefusal, CONTROL_ACT_WITHIN_MS } from "./control-client.ts";
import { createEgoLiteRelay, egoLiteAvailable, egoLitePageTool } from "./ego-lite-page.ts";
import { runMcpBridge } from "./mcp-bridge.ts";
import { augmentedPath } from "./env-path.ts";
import { HOST_FILE_TOOLS, hostFileRelay } from "./host-file-tools.ts";
import { localComputerCallQuery, localComputerRelay, localComputerResultLine } from "./local-computer-guidance.ts";
import { journalUrl } from "./saved-steps/journal-tap.ts";
import { COMPUTER_HELPER_STOPPED } from "../shared/your-computer.ts";

const {
  OMB_CUA_COMMAND: command,
  OMB_CUA_ARGS: encodedArgs,
  OMB_CUA_PLATFORM: platform,
  OMB_CONTROL_URL: url,
  OMB_CONTROL_TOKEN: token,
  OMB_COMPUTER_JOURNAL: journal,
  OMB_HOST_FILES: hostFiles,
  OMB_EGO_LITE: egoEnabled,
  ...childEnv
} = process.env;

let args: string[];
try {
  const parsed: unknown = JSON.parse(encodedArgs ?? "");
  const endpoint = new URL(url ?? "");
  if (!command?.trim() || command.includes("\0") ||
      !Array.isArray(parsed) || !parsed.every((arg) => typeof arg === "string" && !arg.includes("\0")) ||
      !token || !["http:", "https:"].includes(endpoint.protocol) ||
      !["127.0.0.1", "localhost", "[::1]"].includes(endpoint.hostname) || endpoint.username || endpoint.password) {
    throw new Error("invalid connection");
  }
  args = parsed;
} catch {
  process.stderr.write("invalid local computer proxy connection\n");
  process.exit(2);
}

const screenRelay = localComputerRelay(platform ?? process.platform);
const fileRelay = hostFiles === "1" ? hostFileRelay(homedir()) : null;

const hasEgo = egoEnabled === "1" && process.platform === "darwin" && platform === "darwin" && egoLiteAvailable();
const ownTools = [...(fileRelay ? HOST_FILE_TOOLS : []), ...(hasEgo ? [egoLitePageTool] : [])];
const lifetime = new AbortController();
const consent = createControlClient({ url, token });
const watch = createControlClient({ url, token, timeoutMs: 1500 });
let monitor: ReturnType<typeof setInterval> | undefined;
let watching = false;
const egoRelay = hasEgo ? createEgoLiteRelay({
  signal: lifetime.signal,
  stillAllowed: async origin => !(await watch.state(true, { egoOrigin: origin, egoWatch: "1" })).held,
  authorize: async (action, origin) => {
    const started = Date.now();
    const needsExistingGrant = action === "click" || action === "finish";
    const state = await consent.state(true, { egoOrigin: origin, ...(needsExistingGrant ? { egoWatch: "1" } : {}) });
    if (state.held) throw new Error(controlRefusal(state));
    if (Date.now() - started > CONTROL_ACT_WITHIN_MS) {
      const retry = action === "click" ? "Take a fresh snapshot before clicking." : "Retry " + action + " with the same arguments.";
      throw new Error("Site approved. The page action was not performed. " + retry);
    }
    if (monitor) clearInterval(monitor);
    monitor = setInterval(async () => {
      if (watching) return;
      watching = true;
      try {
        const current = await watch.state(true, { egoOrigin: origin, egoWatch: "1" });
        if (current.held) lifetime.abort();
      } finally {
        watching = false;
      }
    }, 250);
    monitor.unref();
  },
}) : null;
if (hasEgo) {
  process.stdin.once("end", () => lifetime.abort());
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => lifetime.abort());
}

runMcpBridge({
  command: command!,
  args,
  env: { ...childEnv, PATH: augmentedPath() },
  label: "Local Cua Driver",
  gate: { url: url!, token: token!, describe: localComputerCallQuery },
  ...(journal === "1" ? { journal: { url: journalUrl(url!), token: token! } } : {}),
  rewriteResponse: localComputerResultLine,
  relay: (call, child) => {
    const response = egoRelay?.(call);
    if (response) return response.finally(() => { if (monitor) clearInterval(monitor); });
    return fileRelay?.(call) ?? screenRelay(call, child);
  },
  ...(ownTools.length ? { ownTools } : {}),
  respawn: { stopped: COMPUTER_HELPER_STOPPED },
});
