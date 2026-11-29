import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Socket } from "node:net";

import { IDLE_HTTP_SERVER } from "./due-timer.ts";
import { lanPeer, physicalLanInterfaces, type LanInterface } from "./lan-interface.ts";
import type { Upgrades } from "./routes/upgrades.ts";

export type LanShareState = { type: "mymausbot:lan-share-state"; on: boolean; origin: string | null; error: string | null };
type Binding = { network: LanInterface; server: Server; sockets: Set<Socket> };

export function createLanShare(options: {
  port: number;
  allowed: () => boolean;
  handle: (req: IncomingMessage, res: ServerResponse) => Promise<unknown>;
  upgrade: Upgrades["accept"];
  report: (state: LanShareState) => void;
  networks?: () => Promise<LanInterface[]>;
}) {
  let ready = false;
  let wanted = false;
  let generation = 0;
  let active: Binding | undefined;
  let error: string | null = null;
  let timer: NodeJS.Timeout | undefined;
  let applying = Promise.resolve();
  let previous = "";
  const allowed = () => ready && wanted && options.allowed();
  const origin = () => active && allowed() ? new URL(`http://${active.network.address}:${options.port}`).origin : null;

  function report(force = false) {
    const url = origin();
    const state: LanShareState = { type: "mymausbot:lan-share-state", on: !!url, origin: url, error };
    const key = JSON.stringify(state);
    if (force || previous !== key) options.report(state);
    previous = key;
  }

  function drop() {
    if (!active) return;
    const { server, sockets } = active;
    active = undefined;
    server.close();
    // Node's closeAllConnections omits sockets handed off to a WebSocket route.
    for (const socket of sockets) socket.destroy();
  }

  function stop(reason: string | null) {
    generation++;
    wanted = false;
    clearInterval(timer);
    timer = undefined;
    drop();
    error = reason;
  }

  function open(network: LanInterface): Promise<Binding> {
    const server = createServer(IDLE_HTTP_SERVER);
    const binding = { server, network, sockets: new Set<Socket>() };
    const authority = `${network.address}:${options.port}`;
    const admits = (socket: Socket) => active === binding && allowed() &&
      socket.localAddress === network.address && lanPeer(network, socket.remoteAddress);
    const addressed = (req: IncomingMessage) => req.headersDistinct.host?.length === 1 &&
      (req.headers.host === authority || (options.port === 80 && req.headers.host === network.address));

    server.on("connection", socket => {
      if (!admits(socket)) return void socket.destroy();
      binding.sockets.add(socket);
      socket.once("close", () => binding.sockets.delete(socket));
    });
    server.on("request", (req, res) => {
      if (!admits(req.socket)) return void req.socket.destroy();
      if (!addressed(req)) return void res.writeHead(421, { connection: "close" }).end();
      void options.handle(req, res);
    });
    server.on("upgrade", (req, socket, head) => {
      if (!admits(req.socket)) return void socket.destroy();
      if (!addressed(req)) return void socket.end("HTTP/1.1 421 Misdirected Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      options.upgrade(req, socket, head, options.handle);
    });
    return new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(options.port, network.address, () => {
        server.off("error", reject);
        server.on("error", () => {
          if (active !== binding) return;
          drop();
          error = "The LAN listener failed.";
          report();
        });
        resolve(binding);
      });
    });
  }

  async function reconcile(epoch: number) {
    if (epoch !== generation || !ready || !wanted) return;
    if (!options.allowed()) {
      stop(policyError);
      report(true);
      return;
    }
    try {
      const networks = await (options.networks ?? physicalLanInterfaces)();
      if (epoch !== generation || !allowed()) return;
      const keep = active?.network;
      if (keep && networks.some(n => n.name === keep.name && n.address === keep.address && n.netmask === keep.netmask)) return;
      drop();
      error = "No physical LAN interface has an RFC1918 IPv4 address.";
      for (const network of networks) {
        try {
          const binding = await open(network);
          if (epoch !== generation || !allowed()) {
            binding.server.close();
            return;
          }
          active = binding;
          error = null;
          return;
        } catch (failure) {
          if (epoch !== generation || !allowed()) return;
          error = `Could not bind ${network.address}: ${(failure as NodeJS.ErrnoException).code ?? "listen failed"}`;
        }
      }
    } catch {
      if (epoch !== generation) return;
      drop();
      error = "Could not read physical LAN interfaces.";
    }
  }

  function refresh(force = false) {
    const epoch = generation;
    applying = applying.then(() => reconcile(epoch)).then(() => {
      if (epoch === generation) report(force);
    });
    return applying;
  }

  function follow() {
    if (!timer && allowed()) timer = setInterval(() => void refresh(), 15_000).unref();
    return refresh(true);
  }

  const policyError = "Desktop LAN sharing is unavailable under the current remote access policy.";
  return {
    receive(message: unknown) {
      if (!message || typeof message !== "object" || !("type" in message) || message.type !== "mymausbot:lan-share") return false;
      if (!("on" in message) || typeof message.on !== "boolean") {
        stop("LAN sharing requires a boolean on field.");
        report(true);
      } else if (!message.on) {
        stop(null);
        report(true);
      } else if (!options.allowed()) {
        stop(policyError);
        report(true);
      } else {
        wanted = true;
        error = null;
        if (ready) void follow();
      }
      return true;
    },
    start() {
      ready = true;
      if (wanted) return follow();
    },
    policyChanged() {
      if (!wanted) return;
      if (options.allowed()) {
        error = null;
        if (ready) void follow();
      } else {
        stop(policyError);
        report(true);
      }
    },
    close() {
      ready = false;
      stop(null);
      if (previous) report(true);
      return applying;
    },
  };
}
