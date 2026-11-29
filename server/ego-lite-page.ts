import { execFile, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { accessSync, constants, existsSync, realpathSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ToolCall } from "./mcp-bridge.ts";

const actions = ["open", "snapshot", "click", "finish"] as const;
type Action = typeof actions[number];
type Options = {
  signal: AbortSignal;
  authorize: (action: Action, origin: string) => Promise<void>;
  stillAllowed: (origin: string) => Promise<boolean>;
};

export const egoLitePageTool = {
  name: "ego_lite_page",
  description: "Use one private ego lite page on this Mac. Open a user-specified HTTP(S) URL, read a snapshot, click a ref from the latest snapshot, or finish. Browser actions may bring ego lite to the foreground. The person approves this site for this turn and can take control at any time.",
  inputSchema: {
    type: "object", additionalProperties: false, required: ["action"],
    properties: {
      action: { type: "string", enum: actions },
      url: { type: "string", description: "User-specified URL for open." },
      ref: { type: "string", description: "Ref such as @1 from the latest snapshot, for click." },
    },
  },
} as const;

const framework = "/Applications/ego lite.app/Contents/Frameworks/ego Framework.framework/Versions/";
const signature = 'anchor apple generic and identifier "com.citrolabs.ego.ego-browser" and certificate leaf[subject.OU] = "JGQLC6YQYJ"';

function officialCli(): string | null {
  if (process.platform !== "darwin") return null;
  try {
    const binary = realpathSync(framework + "Current/Helpers/ego-browser");
    if (!binary.startsWith(framework) || !/^\d+(?:\.\d+)+\/Helpers\/ego-browser$/.test(binary.slice(framework.length))) return null;
    if (existsSync(join(homedir(), "Library/Application Support/Citro Labs/debug/index.js"))) return null;
    accessSync(binary, constants.X_OK);
    execFileSync("/usr/bin/codesign", ["--verify", "-R=" + signature, binary], { stdio: "ignore", timeout: 2000 });
    return binary;
  } catch {
    return null;
  }
}

export function egoLiteAvailable(): boolean { return officialCli() !== null; }

type Request = { action: "open"; url: URL } | { action: "click"; ref: string } | { action: "snapshot" | "finish" };
type PageIdentity = { id: number; target: string };
type Target = { line: string; ref: string; document: string; timeOrigin: number };

function parse(args: Record<string, unknown>): Request {
  const { action, url, ref, ...rest } = args;
  if (!Object.keys(rest).length) {
    if (action === "open" && ref === undefined && typeof url === "string" && url.length <= 8192 && /^https?:\/\//i.test(url)) {
      const parsed = URL.parse(url);
      if (parsed && !parsed.username && !parsed.password) return { action, url: parsed };
    }
    if (action === "click" && url === undefined && typeof ref === "string" && /^@[1-9]\d{0,14}$/.test(ref)) return { action, ref };
    if ((action === "snapshot" || action === "finish") && url === undefined && ref === undefined) return { action };
  }
  throw new Error("Invalid ego lite page arguments.");
}

// The SDK runner lives in ego lite, outside the CLI process. A dead proxy, expired call, or aborted turn
// must revoke its permit even if killing the CLI left the SDK round alive.
async function withPermit({ signal, stillAllowed }: Options, origin: string, run: (permit: string) => Promise<void>): Promise<Receipt> {
  const path = "/" + randomUUID();
  let active = true;
  let receipt: Receipt | undefined;
  const server = createServer(async (req, res) => {
    let allowed = false;
    try {
      const resultPath = req.url === path + "/result";
      if (active && !signal.aborted && req.method === "POST" && (req.url === path || resultPath)) {
        allowed = await stillAllowed(origin) === true;
        if (allowed && active && !signal.aborted && resultPath && !receipt) {
          const size = Number(req.headers["content-length"]);
          if (!Number.isSafeInteger(size) || size < 1 || size > 256 * 1024) throw Error("Invalid receipt size.");
          const chunks: Buffer[] = [];
          for await (const chunk of req) chunks.push(chunk);
          receipt = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        }
      }
    } catch { allowed = false; }
    res.writeHead(allowed && active && !signal.aborted ? 204 : 403).end();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject).listen(0, "127.0.0.1", resolve);
  });
  try {
    signal.throwIfAborted();
    await run("http://127.0.0.1:" + (server.address() as AddressInfo).port + path);
    signal.throwIfAborted();
    if (!receipt) throw new Error("ego lite did not confirm the operation. Check the page before retrying.");
    return receipt;
  } finally {
    active = false;
    server.close();
    server.closeAllConnections();
  }
}

const program = String.raw`
const check = async () => {
  const response = await fetch(input.permit, { method: "POST", redirect: "error", signal: AbortSignal.timeout(1500) });
  if (response.status !== 204) throw Error("revoked");
};
const originOf = value => {
  const url = new URL(value);
  return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password ? url.origin : null;
};
let identity = input.identity;
let receipt;
try {
  await check();
  const existing = (await listTaskSpaces()).filter(s => s.name === input.name);
  if (identity ? existing.length !== 1 || existing[0].id !== identity.id || existing[0].ownership !== "agent"
               : existing.length !== 0 || input.action !== "open") throw Error("space");
  await check();
  const task = await taskSpace(identity?.id ?? input.name);
  if (task.name !== input.name || task.ownership !== "agent" || !Number.isSafeInteger(task.spaceId) || task.spaceId < 1 ||
      (identity && identity.id !== task.spaceId)) throw Error("space");
  const ownPage = async () => {
    const tabs = await task.tabs();
    if (tabs.length !== 1) throw Error("tabs");
    const tab = tabs[0];
    if (tab.label !== "p1" || tab.openedBy !== "agent" || typeof tab.targetId !== "string" || !tab.targetId ||
        (identity && tab.targetId !== identity.target)) throw Error("page");
    return tab;
  };
  const initial = await ownPage();
  identity ??= { id: task.spaceId, target: initial.targetId };
  const page = initial.page;
  const approved = async () => {
    const tab = await ownPage();
    if (originOf(tab.url) !== input.origin) throw Error("origin");
    await check();
  };
  const documentId = async () => {
    await approved();
    const result = await page.cdp("Page.getFrameTree");
    const frame = (result.frameTree ?? result.result?.frameTree)?.frame;
    if (!frame?.loaderId || originOf(frame.url) !== input.origin) throw Error("document");
    return frame.loaderId;
  };
  const navigationTimeOrigin = async () => {
    const stamp = await page.evaluate(() => ({ origin: location.origin, timeOrigin: performance.timeOrigin }));
    if (stamp?.origin !== input.origin || !Number.isFinite(stamp.timeOrigin) || stamp.timeOrigin <= 0) throw Error("document");
    return stamp.timeOrigin;
  };
  if (input.action === "finish") {
    await check();
    const result = await task.finish({ keep: [] });
    if (result.closedSpace !== true) throw Error("finish");
    receipt = { closed: true };
  } else if (input.action === "open") {
    if (input.identity) await approved();
    await check();
    await page.goto(input.url, { timeout: 10000 });
    await approved();
    receipt = { ok: true };
  } else {
    const document = await documentId();
    if (input.target && input.target.document !== document) throw Error("stale");
    // Raw CDP invalidates SDK refs. Recapture on the pinned document before dispatching a click.
    await approved();
    const timeOrigin = await navigationTimeOrigin();
    if (input.target && input.target.timeOrigin !== timeOrigin) throw Error("stale");
    const raw = await page.snapshot({ includeStableLocator: false });
    const rows = raw.split("\n").slice(1);
    const lines = [];
    let frameDepth = Infinity;
    let size = 0;
    for (const line of rows) {
      const depth = line.length - line.trimStart().length;
      if (depth > frameDepth || !line.trim()) continue;
      frameDepth = Infinity;
      if (/^\s*(?:iframe|frame)\b/i.test(line)) { frameDepth = depth; continue; }
      size += line.length + 1;
      if (size > 24000) break;
      lines.push(line);
    }
    if (input.action === "snapshot") {
      if (await documentId() !== document) throw Error("changed");
      receipt = { document, timeOrigin, lines };
    } else {
      if (!lines.includes(input.target.line)) throw Error("stale");
      await approved();
      // A read-only SDK evaluation preserves the recaptured ref. The SDK checks the ref again during click dispatch.
      if (await navigationTimeOrigin() !== timeOrigin) throw Error("changed");
      await page.click(input.target.ref, { timeout: 2500, label: "Click approved page control" });
      await approved();
      receipt = { ok: true };
    }
  }
} catch {
  receipt = { failed: true };
}
const reply = await fetch(input.permit + "/result", {
  method: "POST", redirect: "error", body: JSON.stringify({ identity, ...receipt }), signal: AbortSignal.timeout(2000),
});
if (reply.status !== 204) throw Error("Page control ended.");
`;

type Receipt = { identity?: PageIdentity; failed?: boolean; closed?: boolean; ok?: boolean; document?: string; timeOrigin?: number; lines?: string[] };

async function dispatch(binary: string, input: Record<string, unknown> & { origin: string }, options: Options): Promise<Receipt> {
  return withPermit(options, input.origin, permit => new Promise((resolve, reject) => {
    const child = execFile(binary, ["nodejs"], {
      env: { HOME: homedir(), PATH: "/usr/bin:/bin" }, shell: false, encoding: "utf8",
      signal: options.signal, timeout: 20_000, maxBuffer: 256 * 1024, killSignal: "SIGKILL",
    }, error => {
      if (error) reject(new Error("ego lite did not confirm the operation. Check the page before retrying."));
      else resolve();
    });
    child.stdin?.on("error", () => { /* execFile reports early process exits. */ });
    const data = Buffer.from(JSON.stringify({ ...input, permit })).toString("base64");
    child.stdin?.end('const input = JSON.parse(Buffer.from("' + data + '", "base64").toString("utf8"));\n' + program);
  }));
}

function result(text: string, failed = false) {
  return { content: [{ type: "text", text }], ...(failed ? { isError: true } : {}) };
}

async function checkConsent(options: Options, action: Action, origin: string): Promise<void> {
  const { signal } = options;
  signal.throwIfAborted();
  let stop: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    stop = () => reject(new Error("Page control ended."));
    signal.addEventListener("abort", stop, { once: true });
  });
  try {
    await Promise.race([options.authorize(action, origin), cancelled]);
  } finally {
    signal.removeEventListener("abort", stop!);
  }
}

/** Create once per proxy/turn. The owner must abort the signal on takeover and turn end.
 * authorize handles foreground consent for this site and turn. stillAllowed rechecks that grant at every SDK permit. */
export function createEgoLiteRelay(options: Options): (call: ToolCall) => Promise<unknown> | null {
  const { signal } = options;
  const name = "OpenMausBot-" + randomUUID();
  const refs = new Map<string, Target>();
  let nextRef = 1;
  let identity: PageIdentity | undefined;
  let origin = "";
  let stopped = false;
  let busy = false;

  async function perform(request: Request) {
    signal.throwIfAborted();
    const approvedOrigin = request.action === "open" ? request.url.origin : origin;
    if (stopped && (request.action !== "finish" || !identity)) throw new Error("This ego lite page has stopped.");
    if (!approvedOrigin || (origin && origin !== approvedOrigin)) throw new Error("Use the approved origin for this turn.");
    const target = request.action === "click" ? refs.get(request.ref) : undefined;
    if (request.action === "click" && !target) throw new Error("Use a ref from the latest snapshot.");
    const cli = officialCli();
    if (!cli) throw new Error("The signed ego lite CLI for macOS is unavailable.");
    await checkConsent(options, request.action, approvedOrigin);
    signal.throwIfAborted();
    refs.clear();
    origin = approvedOrigin;
    stopped = true;
    const receipt = await dispatch(cli, {
      name, identity, origin, action: request.action, url: request.action === "open" ? request.url.href : undefined, target,
    }, options);
    signal.throwIfAborted();
    const page = receipt?.identity;
    if (!page || !Number.isSafeInteger(page.id) || page.id < 1 || typeof page.target !== "string" || !page.target ||
        (identity && (identity.id !== page.id || identity.target !== page.target))) throw new Error("ego lite could not confirm the owned page.");
    identity = page;
    if (receipt.failed) throw new Error("ego lite stopped. Page ownership, origin, document, or action could not be confirmed.");
    if (request.action === "finish" && receipt.closed === true) {
      identity = undefined;
      return result("Finished the ego lite page.");
    }
    if (request.action === "snapshot" && typeof receipt.document === "string" && receipt.document &&
        typeof receipt.timeOrigin === "number" && Number.isFinite(receipt.timeOrigin) && receipt.timeOrigin > 0 && Array.isArray(receipt.lines)) {
      const { document, timeOrigin } = receipt;
      const lines = receipt.lines.map(line => {
        // Only SDK node metadata following a role and optional escaped accessible name can mint a ref.
        const match = /^(\s*[\w-]+(?: "(?:[^"\\]|\\.)*")?) \[ref=([1-9]\d*)(?:, (.*))?\]$/.exec(line);
        if (!match) return line;
        const [, title, native, metadata] = match;
        const href = metadata?.match(/(?:^|, )url=(.*)$/)?.[1];
        if (href) {
          const link = URL.parse(href, origin);
          if (!link || !["http:", "https:"].includes(link.protocol) || link.username || link.password || link.origin !== origin) {
            return title + " (link outside approved origin)";
          }
        }
        const ref = "@" + nextRef++;
        refs.set(ref, { ref: "@" + native, document, timeOrigin, line });
        return title + " [" + ref + "]";
      });
      stopped = false;
      return result(lines.join("\n") || "(empty page)");
    }
    if ((request.action === "click" || request.action === "open") && receipt.ok === true) {
      stopped = false;
      return result(request.action === "click" ? "Clicked. Take a new snapshot." : "Opened the approved page.");
    }
    throw new Error("ego lite returned an unexpected receipt.");
  }

  return call => {
    if (call.name !== egoLitePageTool.name) return null;
    if (busy) return Promise.resolve(result("An ego lite action is still pending.", true));
    busy = true;
    return Promise.resolve().then(() => perform(parse(call.arguments)))
      .catch((error: unknown) => result(signal.aborted ? "Page control ended." : error instanceof Error ? error.message : "Page action denied.", true))
      .finally(() => { busy = false; });
  };
}
