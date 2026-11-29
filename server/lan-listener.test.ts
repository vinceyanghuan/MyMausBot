import { once } from "node:events";
import { request } from "node:http";
import type { Socket } from "node:net";
import type { NetworkInterfaceInfo } from "node:os";
import { expect, it, vi } from "vitest";

import { lanInterfaces, lanPeer, physicalLanInterfaces } from "./lan-interface.ts";
import { createLanShare, type LanShareState } from "./lan-listener.ts";
import { createUpgrades } from "./routes/upgrades.ts";
import { freePortBlock } from "./testing/ports.ts";

const network = { name: "en0", address: "192.168.1.65", netmask: "255.255.255.192" };
const v4 = (address: string, netmask = network.netmask): NetworkInterfaceInfo =>
  ({ family: "IPv4", internal: false, address, netmask, cidr: null, mac: "02:00:00:00:00:01" });

it("selects physical RFC1918 addresses with a usable contiguous mask and checks the source subnet", () => {
  expect(lanInterfaces({
    en0: [v4(network.address), v4("192.168.55.1"), v4("100.65.1.1"), v4("127.0.0.1"), v4("172.16.2.3", "0.0.0.0"), v4("10.0.2.5", "255.0.255.0")],
    "Virtual Ethernet": [v4("192.168.55.1")], utun0: [v4("10.11.12.13")],
  }, new Set(["en0", "utun0"]))).toEqual([network]);
  expect(lanPeer(network, "192.168.1.66")).toBe(true);
  for (const peer of ["192.168.1.128", "10.0.0.5", "127.0.0.1", "::1", undefined]) expect(lanPeer(network, peer)).toBe(false);
  expect(lanPeer({ ...network, address: "172.16.1.2", netmask: "255.0.0.0" }, "172.32.1.3")).toBe(false);
});

const hardware = await physicalLanInterfaces();
it.skipIf(!hardware.length)("off, interface loss, and policy revocation each drop an upgraded socket", async () => {
  const port = await freePortBlock([0]);
  const upgrades = createUpgrades();
  upgrades.route(path => path === "/stream");
  let allowed = true;
  let networks = hardware;
  const states: LanShareState[] = [];
  const share = createLanShare({
    port, networks: async () => networks, allowed: () => allowed, report: state => states.push(state),
    upgrade: upgrades.accept,
    handle: async (req, res) => {
      const pending = upgrades.pending(req)!;
      pending.release();
      res.detachSocket(pending.socket);
      pending.socket.write("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n");
    },
  });
  const set = (on: boolean) => share.receive({ type: "mymausbot:lan-share", on });
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  share.start();
  try {
    for (const reason of ["off", "interface", "policy", "policy poll"]) {
      networks = hardware;
      allowed = true;
      set(true);
      await vi.waitFor(() => expect(states.at(-1)?.on).toBe(true));
      const req = request(states.at(-1)!.origin + "/stream", { headers: { connection: "Upgrade", upgrade: "websocket" } });
      const handshake = once(req, "upgrade");
      req.end();
      const [, socket] = await handshake as [unknown, Socket];
      const closed = once(socket, "close");
      if (reason === "policy") { allowed = false; share.policyChanged(); }
      else if (reason === "policy poll") { allowed = false; await vi.advanceTimersByTimeAsync(15_000); }
      else if (reason === "interface") { networks = []; await vi.advanceTimersByTimeAsync(15_000); }
      else set(false);
      await closed;
      expect(states.at(-1)?.origin).toBeNull();
    }
  } finally {
    await share.close();
    upgrades.close();
    vi.useRealTimers();
  }
});
