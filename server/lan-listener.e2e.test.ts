import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";

import { verificationServerArgs, verificationServerEnvironment } from "../scripts/control-omb.ts";
import { physicalLanInterfaces } from "./lan-interface.ts";
import type { LanShareState } from "./lan-listener.ts";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { freePortBlock } from "./testing/ports.ts";

const hardware = await physicalLanInterfaces();

it.skipIf(!hardware.length)("pairs a personal desktop's LAN client once, revokes it, and obeys organization policy", async () => {
  const port = await freePortBlock([0, 1]);
  const local = `http://127.0.0.1:${port}`;
  const dataDir = mkdtempSync(join(tmpdir(), "omb-lan-"));
  mkdirSync(join(dataDir, "tmp"));
  const owner = randomBytes(32).toString("base64url");
  const env = verificationServerEnvironment({ OMB_TEST_DESKTOP_OWNER_TOKEN: owner }, dataDir, port);
  const fake = fileURLToPath(new URL("./testing/fake-claude-cli.ts", import.meta.url));
  writeFileSync(join(dataDir, "config.json"), JSON.stringify({ instances: { claude: { driver: "claudeAgent", config: { cli: fake } } } }));
  const child = spawn(process.execPath, verificationServerArgs(env), { env, stdio: ["ignore", "pipe", "pipe", "ipc"] });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) stream?.on("data", chunk => { output = (output + chunk).slice(-16000); });
  const states: LanShareState[] = [];
  child.on("message", msg => {
    if (typeof msg === "object" && msg && "type" in msg && msg.type === "mymausbot:lan-share-state") states.push(msg as LanShareState);
  });
  const nextState = async (message: object) => {
    const count = states.length;
    child.send(message);
    await vi.waitFor(() => expect(states.length).toBeGreaterThan(count), { timeout: 5000 });
    return states.at(-1)!;
  };
  const on = { type: "mymausbot:lan-share", on: true };
  const ownerHeaders = { "x-openmausbot-desktop-owner": owner, "content-type": "application/json" };
  try {
    await vi.waitFor(() => expect(output).toContain(`openmausbot server on ${local}`), { timeout: 35000 });
    const shared = await nextState(on);
    expect(shared).toMatchObject({ on: true, error: null });
    const origin = shared.origin!;
    expect(hardware.some(n => origin === `http://${n.address}:${port}`)).toBe(true);
    // Dial the endpoint acknowledged by this fixture's private child channel, never an ambient server.
    expect((await fetch(origin + "/api/bots", { headers: ownerHeaders })).status).toBe(403);
    const wsStatus = (host: string) => new Promise<number | undefined>((resolve, reject) => {
      const req = request(origin + "/api/shared-computers/fixture/link", {
        headers: { host, connection: "Upgrade", upgrade: "websocket", ...ownerHeaders },
      }, res => { res.resume(); resolve(res.statusCode); });
      req.on("error", reject);
      req.on("upgrade", (_, socket) => { socket.destroy(); resolve(101); });
      req.end();
    });
    expect(await wsStatus(new URL(local).host)).toBe(421);
    expect(await wsStatus(new URL(origin).host)).toBe(403);
    const offer = await fetch(local + "/api/auth/pairing", { method: "POST", headers: ownerHeaders, body: JSON.stringify({ scopes: ["client"] }) });
    expect(offer.status).toBe(200);
    const { code, url } = await offer.json() as { code: string; url: string | null };
    expect(url).toBeNull();
    const pair = () => fetch(origin + "/api/auth/pair", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code, label: "Fixture LAN client" }) });
    const accepted = await pair();
    expect(accepted.status).toBe(200);
    const { token, session } = await accepted.json() as { token: string; session: { id: string } };
    expect((await pair()).status).toBe(401);
    const client = () => fetch(origin + "/api/auth/session", { headers: { authorization: `Bearer ${token}` } });
    expect(await (await client()).json()).toMatchObject({ kind: "session", id: session.id, scopes: ["client"] });
    expect((await fetch(local + "/api/auth/sessions/" + session.id, { method: "DELETE", headers: ownerHeaders })).status).toBe(200);
    expect((await client()).status).toBe(401);

    const nativeOffer = await fetch(local + "/api/auth/pairing", { method: "POST", headers: ownerHeaders, body: JSON.stringify({ scopes: ["client"] }) });
    const { credential } = await nativeOffer.json() as { credential: string };
    const redeem = () => fetch(origin + "/api/pair", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ credential, deviceName: "Fixture native client" }) });
    const native = await redeem();
    expect(native.status).toBe(200);
    expect(await native.json()).toMatchObject({ device: { name: "Fixture native client" }, token: expect.any(String) });
    expect((await redeem()).status).toBe(401);

    const revoked = await nextState({ type: "openmausbot:managed-desktop-policy", policy: {
      organizationId: "fixture", organizationName: "Fixture", expiresAt: null, version: 1, companyModelsOnly: false,
      allowedEngines: "all", mcp: { allowCustom: true, allowlist: [] },
      computers: { thisComputer: true, localVm: true, box: true, vps: true }, remoteAccess: false,
    } });
    expect(revoked).toMatchObject({ on: false, origin: null, error: expect.any(String) });
    expect(await nextState(on)).toEqual(revoked);
    expect(await nextState({ ...on, on: false })).toMatchObject({ on: false, origin: null, error: null });
  } finally {
    await waitForExit(child, { signal: "SIGTERM" });
    await removeTempDir(dataDir);
  }
}, 60_000);
