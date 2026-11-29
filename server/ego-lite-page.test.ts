import { runInNewContext } from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createEgoLiteRelay, egoLiteAvailable, egoLitePageTool } from "./ego-lite-page.ts";

const native = vi.hoisted(() => ({
  realpath: vi.fn(), exists: vi.fn(), verify: vi.fn(), execute: vi.fn(),
}));
vi.mock("node:fs", async original => ({
  ...await original<typeof import("node:fs")>(), realpathSync: native.realpath, existsSync: native.exists, accessSync: vi.fn(),
}));
vi.mock("node:child_process", () => ({ execFileSync: native.verify, execFile: native.execute }));

const binary = "/Applications/ego lite.app/Contents/Frameworks/ego Framework.framework/Versions/0.6.3.17/Helpers/ego-browser";
const site = "https://fixture.test";
const snapshot = [
  "[p1 | private tab header]",
  "root",
  '  button "Save" [ref=12]',
  '  text "literal [ref=77]"',
  '  anchor "External" [ref=13, url=https://other.test]',
  '  anchor "Local" [ref=14, url=file:///tmp/test]',
  "  iframe [ref=20]",
  '    button "Other frame" [ref=21]',
].join("\n");

function fixture() {
  const state = {
    names: [] as string[], owner: "agent", label: "p1", openedBy: "agent", targetId: "page-1", url: "about:blank",
    document: "doc-1", timeOrigin: 1000, snapshot, clickCalls: [] as string[], clicks: [] as string[], opens: [] as string[], finished: 0, extras: 0,
    onSnapshot() {}, beforeSdkClick() {}, onClick() {}, onGoto() {},
  };
  let refDocument: string | undefined;
  const page = {
    async cdp(method: string) {
      expect(method).toBe("Page.getFrameTree");
      refDocument = undefined;
      return { frameTree: { frame: { url: state.url, loaderId: state.document } } };
    },
    async goto(url: string) { state.url = url; state.opens.push(url); state.onGoto(); },
    async evaluate(read: () => unknown) {
      return runInNewContext("(" + read.toString() + ")()", {
        location: new URL(state.url), performance: { timeOrigin: state.timeOrigin },
      });
    },
    async snapshot() { refDocument = state.document; state.onSnapshot(); return state.snapshot; },
    async click(ref: string) {
      state.clickCalls.push(ref);
      state.beforeSdkClick();
      if (refDocument !== state.document) throw new Error("Stale SDK ref.");
      state.clicks.push(ref);
      state.onClick();
    },
  };
  const taskSpace = async (key: string | number) => {
    if (typeof key === "string") state.names.push(key);
    const id = typeof key === "number" ? key : state.names.length;
    return {
      spaceId: id, name: state.names[id - 1], ownership: state.owner,
      async tabs() { return [{ ...state, page }, ...Array(state.extras).fill({ label: "p2" })]; },
      async finish() { ++state.finished; return { closedSpace: true }; },
    };
  };
  native.execute.mockImplementation((file, argv, opts, callback) => {
    expect(file).toBe(binary);
    expect(argv).toEqual(["nodejs"]);
    expect(opts.shell).toBe(false);
    expect(Object.keys(opts.env).sort()).toEqual(["HOME", "PATH"]);
    return { stdin: { on() {}, end(source: string) {
      const globals = {
        listTaskSpaces: () => state.names.map((name, index) => ({ name, id: index + 1, ownership: state.owner })),
        taskSpace, fetch, URL, Buffer, AbortSignal,
      };
      runInNewContext("(async () => {" + source + "})()", globals).then(() => callback(null), () => callback(Error("CLI failed")));
    } } };
  });

  const controller = new AbortController();
  const authorize = vi.fn(async (_action: string, _origin: string) => {});
  const stillAllowed = vi.fn(async (_origin: string) => true);
  const options = { signal: controller.signal, authorize, stillAllowed };
  const relay = createEgoLiteRelay(options);
  const call = async (action: string, args: Record<string, unknown> = {}) =>
    await relay({ name: egoLitePageTool.name, arguments: { action, ...args } }) as { isError?: boolean; content: { text: string }[] };
  return { state, options, relay, call, authorize, stillAllowed, controller,
    open: () => call("open", { url: site }), click: (ref = "@1") => call("click", { ref }) };
}

beforeEach(() => {
  vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
  native.realpath.mockReturnValue(binary);
  native.exists.mockReturnValue(false);
  native.verify.mockReset();
});
afterEach(() => { vi.restoreAllMocks(); vi.clearAllMocks(); });

describe("ego lite page", () => {
  it("only offers the signed macOS CLI in the official bundle using the bundled SDK", () => {
    expect(egoLiteAvailable()).toBe(true);
    expect(native.verify.mock.calls[0][1]).toContain(binary);
    native.exists.mockReturnValue(true);
    expect(egoLiteAvailable()).toBe(false);
    native.exists.mockReturnValue(false);
    native.realpath.mockReturnValue("/tmp/ego-browser");
    expect(egoLiteAvailable()).toBe(false);
    native.realpath.mockReturnValue(binary);
    native.verify.mockImplementation(() => { throw Error("unsigned"); });
    expect(egoLiteAvailable()).toBe(false);
    vi.spyOn(process, "platform", "get").mockReturnValue("linux");
    expect(egoLiteAvailable()).toBe(false);
  });

  it("routes only its own tool, validates arguments and denies a second origin", async () => {
    const f = fixture();
    expect(f.relay({ name: "other", arguments: {} })).toBeNull();
    for (const url of ["file:///tmp/x", "chrome-extension://abc/x", "data:text/plain,x", "https://u:p@host/"]) {
      expect((await f.call("open", { url })).isError).toBe(true);
    }
    expect((await f.call("open", { url: site, space: 7 })).isError).toBe(true);
    expect(f.authorize).not.toHaveBeenCalled();
    await f.open();
    expect((await f.call("open", { url: "https://other.test" })).isError).toBe(true);
    expect(f.authorize).toHaveBeenCalledTimes(1);
  });

  it("binds public refs to one snapshot and consumes them after clicking", async () => {
    const f = fixture();
    expect((await f.open()).isError).toBeUndefined();
    const text = (await f.call("snapshot")).content[0].text;
    expect(text).toContain('button "Save" [@1]');
    expect(text).not.toMatch(/Other frame|private tab header/);
    expect(text.match(/\[@\d+\]/g)).toEqual(["[@1]"]);
    await f.call("snapshot");
    expect((await f.click("@1")).isError).toBe(true);
    expect((await f.click("@2")).isError).toBeUndefined();
    expect((await f.click("@2")).isError).toBe(true);
    expect(f.state.clicks).toEqual(["@12"]);
    expect(f.authorize.mock.calls).toContainEqual(["click", site]);
    expect(f.stillAllowed.mock.calls.every(([origin]) => origin === site)).toBe(true);
    expect((await f.call("finish")).isError).toBeUndefined();
    expect(f.state.finished).toBe(1);
    expect((await f.open()).isError).toBe(true);
  });

  it("keeps two relay instances in distinct random spaces", async () => {
    const f = fixture();
    await f.open();
    const second = createEgoLiteRelay(f.options);
    expect(await second({ name: "ego_lite_page", arguments: { action: "open", url: site } })).not.toHaveProperty("isError");
    expect(new Set(f.state.names).size).toBe(2);
  });

  it.each(["owner", "openedBy", "label", "targetId", "extras", "document", "url"] as const)(
    "stops a pending click when %s changes", async key => {
      const f = fixture();
      await f.open();
      await f.call("snapshot");
      if (key === "extras") f.state.extras = 1;
      else f.state[key] = key === "url" ? "https://other.test/" : "changed";
      expect((await f.click()).isError).toBe(true);
      expect(f.state.clicks).toEqual([]);
    },
  );

  it("rejects redirects and post-click navigation without exposing page text", async () => {
    const f = fixture();
    f.state.onGoto = () => { f.state.url = "file:///tmp/private"; };
    expect((await f.open()).isError).toBe(true);
    expect((await f.call("snapshot")).isError).toBe(true);
    expect((await f.call("finish")).isError).toBeUndefined();
    const g = fixture();
    await g.open();
    await g.call("snapshot");
    g.state.onClick = () => { g.state.url = "chrome-extension://private/page"; };
    expect((await g.click()).isError).toBe(true);
    expect(g.state.clicks).toHaveLength(1);
    expect((await g.call("snapshot")).isError).toBe(true);
  });

  it("rechecks the actual click after snapshot recapture, even within the polling interval", async () => {
    const f = fixture();
    await f.open();
    await f.call("snapshot");
    f.state.onSnapshot = () => { f.stillAllowed.mockResolvedValue(false); };
    expect((await f.click()).isError).toBe(true);
    expect(f.state.clicks).toEqual([]);
  });

  it("refuses a same-URL replacement during the final permit check without dispatching a click", async () => {
    const f = fixture();
    await f.open();
    await f.call("snapshot");
    f.state.onSnapshot = () => {
      f.stillAllowed.mockImplementationOnce(async () => {
        f.state.document = "doc-2";
        f.state.timeOrigin++;
        return true;
      });
    };
    expect((await f.click()).isError).toBe(true);
    expect(f.state.document).toBe("doc-2");
    expect(f.state.clickCalls).toEqual([]);
    expect(f.state.clicks).toEqual([]);
  });

  it("propagates SDK ref invalidation if the document changes during click dispatch", async () => {
    const f = fixture();
    await f.open();
    await f.call("snapshot");
    f.state.beforeSdkClick = () => { f.state.document = "doc-2"; f.state.timeOrigin++; };
    expect((await f.click()).isError).toBe(true);
    expect(f.state.clickCalls).toEqual(["@12"]);
    expect(f.state.clicks).toEqual([]);
  });

  it("denies on an unavailable authorization service, and on abort during the live permit check", async () => {
    const f = fixture();
    f.stillAllowed.mockRejectedValue(Error("offline"));
    expect((await f.open()).isError).toBe(true);
    expect(f.state.names).toHaveLength(0);
    const g = fixture();
    g.stillAllowed.mockImplementation(async () => { g.controller.abort(); return true; });
    expect((await g.open()).isError).toBe(true);
    expect(g.state.names).toHaveLength(0);
  });

  it("ends an unanswered approval on abort and refuses concurrent dispatch", async () => {
    const f = fixture();
    f.authorize.mockImplementation(() => new Promise<void>(() => {}));
    const opened = f.open();
    await Promise.resolve();
    expect((await f.open()).isError).toBe(true);
    f.controller.abort();
    expect((await opened).isError).toBe(true);
    expect(native.execute).not.toHaveBeenCalled();
  });
});
