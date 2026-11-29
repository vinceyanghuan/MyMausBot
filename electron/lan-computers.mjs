import { createHash } from "node:crypto";
import path from "node:path";
import { jsonFile } from "./desktop-prefs.mjs";

export function lanPreference(profile, workspace) {
  const key = createHash("sha256").update(path.resolve(workspace)).digest("hex");
  return jsonFile(path.join(profile, `lan-computers-${key}.json`));
}

// Both local workspaces use the same origin. Bind at document navigation, never
// infer the displayed workspace from whichever child is running at click time.
export function trackLanPage(contents, workspaceForUrl, switching) {
  let navigating;
  let loaded;
  contents.on("did-start-navigation", ({ url, isMainFrame, isSameDocument }) => {
    if (!isMainFrame || isSameDocument) return;
    loaded = undefined;
    navigating = workspaceForUrl(url);
  });
  contents.on("did-navigate", (_event, url) => {
    loaded = navigating && navigating === workspaceForUrl(url)
      ? { frame: contents.mainFrame, workspace: navigating } : undefined;
    navigating = undefined;
  });
  return event => {
    if (switching() || !loaded || event.sender !== contents || event.senderFrame !== loaded.frame ||
        loaded.frame !== contents.mainFrame || loaded.workspace !== workspaceForUrl(loaded.frame.url)) {
      throw new Error("Wait for the current local workspace to load.");
    }
    return loaded;
  };
}

export function createLanComputers({ preference, allowed, timeoutMs = 3000 }) {
  let current;
  const state = () => ({
    on: !!current && (current.wanted || current.on),
    origin: current?.target && allowed() ? current.origin : null,
    error: current?.error ?? null,
  });

  function synchronize(session, retry = false) {
    const target = session.wanted && allowed();
    const same = session.target === target;
    if (same && (session.pending || !retry || !session.error)) return session.pending?.reply;
    // An acknowledgement for the previous open must not be mistaken for a
    // later open. Finish the intervening stop before allowing another enable.
    if (target && session.target === false && session.on) return;
    session.pending?.finish();
    // A listener without an address may be retrying its bind in the child.
    if (target || session.target === true) session.on = true;
    if (!same) {
      session.intent = {};
      session.target = target;
    }
    session.origin = null;
    session.error = null;
    let finish;
    const reply = new Promise(resolve => {
      const timer = setTimeout(() => {
        session.error = target ? "LAN sharing was not confirmed. Retry or turn sharing off."
          : "LAN sharing may still be active. Retry turning it off.";
        finish();
      }, timeoutMs);
      finish = () => { clearTimeout(timer); session.pending = null; resolve(); };
    });
    session.pending = { reply, finish };
    // The private channel is FIFO. Each stop produces exactly one clean off
    // reply, even before server readiness. Attribute retries to the same intent.
    if (!target) session.stops.push(session.intent);
    try {
      session.proc.postMessage({ type: "mymausbot:lan-share", on: target });
    } catch {
      if (!target) session.stops.pop();
      session.error = "The LAN sharing request could not be sent. Retry.";
      finish();
    }
    return reply;
  }

  return {
    state,
    attach(proc, workspace) {
      current?.pending?.finish();
      const file = preference(workspace);
      let wanted = false;
      try { wanted = file.read()?.on === true; } catch { /* Missing or unreadable means off. */ }
      current = { proc, workspace, file, wanted, on: false, origin: null, error: null, stops: [] };
      synchronize(current);
    },
    detach(proc) {
      if (current?.proc !== proc) return;
      current.pending?.finish();
      current = undefined;
    },
    async set(on, workspace) {
      const session = current;
      if (typeof on !== "boolean" || !session || session.workspace !== workspace) throw new Error("Open the current local workspace first.");
      if (on && !allowed()) throw new Error("Remote access is unavailable under the current organization policy.");
      if (on && session.target === false && session.on) throw new Error("Confirm LAN sharing has stopped before turning it on again.");
      session.file.write({ on });
      session.wanted = on;
      const reply = synchronize(session, true);
      const intent = session.intent;
      await reply;
      if (current !== session || session.intent !== intent) throw new Error("The LAN sharing request was superseded.");
      return state();
    },
    recheck() { if (current) synchronize(current); },
    receive(proc, msg) {
      const session = current;
      if (!session || proc !== session.proc || msg?.type !== "mymausbot:lan-share-state") return false;
      if (typeof msg.on !== "boolean") return true;
      if (!msg.on && msg.error === null && msg.origin === null) {
        const stopped = session.stops.shift();
        if (session.target || stopped !== session.intent) return true;
      } else if (!session.target) {
        // Earlier enables can still report while a stop is crossing the channel.
        return true;
      } else {
        // A fresh open report follows every earlier stop on this FIFO channel.
        session.stops.length = 0;
      }
      session.on = msg.on;
      session.origin = msg.on ? msg.origin ?? null : null;
      session.error = msg.error ?? null;
      session.pending?.finish();
      if (!session.target && session.wanted && allowed()) synchronize(session);
      return true;
    },
  };
}
