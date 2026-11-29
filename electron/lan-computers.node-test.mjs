import assert from "node:assert/strict";
import test from "node:test";
import { EventEmitter } from "node:events";
import { createLanComputers, trackLanPage } from "./lan-computers.mjs";

function fixture(timeoutMs = 3000) {
  const records = new Map();
  const messages = [];
  let permitted = true;
  const control = createLanComputers({
    timeoutMs,
    allowed: () => permitted,
    preference: dir => ({
      read: () => records.get(dir),
      write: value => records.set(dir, value),
    }),
  });
  function child(automatic = true) {
    const proc = {
      postMessage(msg) {
        messages.push(msg);
        if (automatic) queueMicrotask(() => control.receive(proc, {
          type: "mymausbot:lan-share-state", on: msg.on,
          origin: msg.on ? "http://192.168.1.2:8799" : null, error: null,
        }));
      },
    };
    return proc;
  }
  return { control, child, messages, records, policy: value => { permitted = value; control.recheck(); } };
}

test("a local workspace opts in once and a different workspace starts with sharing off", async () => {
  const f = fixture(), first = f.child();
  f.control.attach(first, "/workspace-a");
  assert.equal(f.messages.at(-1).on, false);
  assert.equal((await f.control.set(true, "/workspace-a")).origin, "http://192.168.1.2:8799");
  f.control.detach(first);
  const second = f.child();
  f.control.attach(second, "/workspace-b");
  assert.equal(f.messages.at(-1).on, false);
  assert.equal(f.control.receive(first, { type: "mymausbot:lan-share-state", on: true, origin: "old" }), false);
  f.control.detach(second);
  f.control.attach(f.child(), "/workspace-a");
  assert.equal(f.messages.at(-1).on, true);
  assert.equal((await f.control.set(false, "/workspace-a")).origin, null);
  assert.deepEqual(f.records.get("/workspace-a"), { on: false });
});

test("policy revocation removes the advertised address and stops sharing", async () => {
  const f = fixture();
  f.control.attach(f.child(), "/a");
  await f.control.set(true, "/a");
  f.policy(false);
  assert.equal(f.messages.at(-1).on, false);
  assert.equal(f.control.state().origin, null);
  await assert.rejects(f.control.set(true, "/a"), /policy/);
  await f.control.set(false, "/a");
  f.policy(true);
  assert.equal(f.messages.at(-1).on, false);
});

function report(control, proc, on, error = null) {
  return control.receive(proc, {
    type: "mymausbot:lan-share-state", on,
    origin: on ? "http://192.168.1.2:8799" : null, error,
  });
}

test("only a committed local document for the running workspace can change sharing", () => {
  const contents = new EventEmitter();
  const url = "http://127.0.0.1:8799/";
  let dir = "/a", switching = false;
  const pageFor = trackLanPage(contents, address => address === url ? dir : null, () => switching);
  const start = () => contents.emit("did-start-navigation", { url, isMainFrame: true, isSameDocument: false });
  const commit = () => contents.emit("did-navigate", {}, url);
  const event = () => ({ sender: contents, senderFrame: contents.mainFrame });
  contents.mainFrame = { url };
  start(); commit();
  const first = pageFor(event());
  assert.equal(first.workspace, "/a");
  assert.throws(() => pageFor({ ...event(), senderFrame: { url } }));
  assert.throws(() => pageFor({ ...event(), sender: {} }));
  switching = true;
  assert.throws(() => pageFor(event()));
  start(); // A navigation that began in A cannot complete as B.
  dir = "/b";
  switching = false;
  commit();
  assert.throws(() => pageFor(event()));
  start();
  assert.throws(() => pageFor(event()));
  const stale = event();
  contents.mainFrame = { url };
  commit();
  assert.equal(pageFor(event()).workspace, "/b");
  assert.throws(() => pageFor(stale));
  dir = "/c"; // The new child is ready but the old document is still on screen.
  assert.throws(() => pageFor(event()));
});

test("stop timeout preserves uncertainty, hides the address, and coalesces a retry until confirmed", async () => {
  const f = fixture(15), proc = f.child(false);
  f.control.attach(proc, "/a");
  report(f.control, proc, false);
  const opening = f.control.set(true, "/a");
  report(f.control, proc, true);
  await opening;
  const stop = f.control.set(false, "/a");
  assert.deepEqual(f.control.state(), { on: true, origin: null, error: null });
  const timedOut = await stop;
  assert.equal(timedOut.on, true);
  assert.match(timedOut.error, /Retry/);
  report(f.control, proc, true); // An unsolicited old address cannot clear the warning.
  assert.deepEqual(f.control.state(), timedOut);
  const retries = [f.control.set(false, "/a"), f.control.set(false, "/a")];
  assert.deepEqual(f.messages.map(msg => msg.on), [false, true, false, false]);
  report(f.control, proc, false);
  for (const result of await Promise.all(retries)) assert.deepEqual(result, { on: false, origin: null, error: null });
  report(f.control, proc, false);
  assert.equal(f.control.state().on, false);
});

test("late confirmation after timeout restores actual state without another click", async () => {
  const f = fixture(10), proc = f.child(false);
  f.control.attach(proc, "/a");
  report(f.control, proc, false);
  const opening = f.control.set(true, "/a");
  report(f.control, proc, true);
  await opening;
  assert.ok((await f.control.set(false, "/a")).error);
  report(f.control, proc, false);
  assert.deepEqual(f.control.state(), { on: false, origin: null, error: null });
});

test("replacement cancels pending callers and rejects stale workspace writes and child reports", async () => {
  const f = fixture(), first = f.child(false), second = f.child(false);
  f.control.attach(first, "/a");
  report(f.control, first, false);
  const oldRequest = f.control.set(true, "/a");
  f.control.attach(second, "/b");
  await assert.rejects(oldRequest, /superseded/);
  await assert.rejects(f.control.set(true, "/a"), /current local workspace/);
  assert.equal(report(f.control, first, true), false);
  f.control.detach(first);
  report(f.control, second, false);
  assert.equal(f.records.has("/b"), false);
  assert.deepEqual(f.control.state(), { on: false, origin: null, error: null });
});

test("an earlier stop acknowledgement cannot confirm a newer stop across an intervening enable", async () => {
  const f = fixture(), proc = f.child(false);
  f.control.attach(proc, "/a");
  const enable = f.control.set(true, "/a");
  const close = f.control.set(false, "/a");
  await assert.rejects(enable, /superseded/);
  report(f.control, proc, false); // The default-off command from attach.
  report(f.control, proc, true);
  assert.deepEqual(f.control.state(), { on: true, origin: null, error: null });
  report(f.control, proc, false);
  assert.deepEqual(await close, { on: false, origin: null, error: null });
});

test("a fresh enable report restores the address after a retried stop produced only one reply", async () => {
  const f = fixture(10), proc = f.child(false);
  f.control.attach(proc, "/a");
  report(f.control, proc, false);
  const opening = f.control.set(true, "/a");
  report(f.control, proc, true);
  await opening;
  await f.control.set(false, "/a");
  await assert.rejects(f.control.set(true, "/a"), /stopped/);
  const retry = f.control.set(false, "/a");
  report(f.control, proc, false);
  await retry;
  const reopening = f.control.set(true, "/a");
  report(f.control, proc, true);
  assert.ok((await reopening).origin);
  const close = f.control.set(false, "/a");
  report(f.control, proc, false);
  assert.equal((await close).on, false);
});

test("restored policy waits for its previous stop before reapplying the saved preference", async () => {
  const f = fixture(), proc = f.child(false);
  f.control.attach(proc, "/a");
  report(f.control, proc, false);
  const opening = f.control.set(true, "/a");
  report(f.control, proc, true);
  await opening;
  f.policy(false);
  f.policy(true);
  assert.equal(f.messages.at(-1).on, false);
  assert.equal(f.control.state().origin, null);
  report(f.control, proc, false);
  assert.equal(f.messages.at(-1).on, true);
  report(f.control, proc, true);
  assert.ok(f.control.state().origin);
});

test("the person can cancel a requested share while no usable interface is present", async () => {
  let saved = null;
  const control = createLanComputers({ allowed: () => true, preference: () => ({
    read: () => saved, write: value => { saved = value; },
  }) });
  const messages = [];
  const proc = { postMessage: message => messages.push(message) };
  const directory = "/waiting";
  const acknowledge = error => control.receive(proc, { type: "mymausbot:lan-share-state", on: false, origin: null, error });
  control.attach(proc, directory);
  acknowledge(null);
  const enable = control.set(true, directory);
  acknowledge("No physical LAN interface");
  assert.deepEqual(await enable, { on: true, origin: null, error: "No physical LAN interface" });
  const disable = control.set(false, directory);
  acknowledge(null);
  assert.equal((await disable).on, false);
  assert.deepEqual(saved, { on: false });
  assert.equal(messages.at(-1).on, false);
});
