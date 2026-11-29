import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { isIPv4 } from "node:net";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { reachableAddresses } from "./lan-address.ts";

const run = promisify(execFile);
export interface LanInterface {
  name: string;
  address: string;
  netmask: string;
}

function privateV4(address: string): boolean {
  if (!isIPv4(address)) return false;
  const [a, b] = address.split(".").map(Number);
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

const bits = (ip: string) => ip.split(".").reduce((word, octet) => (word << 8) | Number(octet), 0);

export function lanPeer(network: LanInterface, peer: string | undefined): boolean {
  return !!peer && privateV4(peer) && ((bits(peer) ^ bits(network.address)) & bits(network.netmask)) === 0;
}

export function lanInterfaces(interfaces: ReturnType<typeof networkInterfaces>, hardware: ReadonlySet<string>): LanInterface[] {
  const candidates: LanInterface[] = [];
  // A bind to an IPv4 address cannot distinguish adapters that share that address.
  const all = Object.values(interfaces).flatMap(entries => entries ?? []).map(entry => entry.address);
  for (const [name, entries] of Object.entries(interfaces)) {
    if (!entries || !hardware.has(name)) continue;
    const { lan } = reachableAddresses({ [name]: entries });
    for (const { address, netmask } of entries) {
      if (!lan.includes(address) || !privateV4(address) || !isIPv4(netmask)) continue;
      if (all.indexOf(address) !== all.lastIndexOf(address)) continue;
      const mask = bits(netmask);
      if (!mask || ((~mask + 1) & ~mask) !== 0) continue;
      candidates.push({ name, address, netmask });
    }
  }
  return candidates;
}

/** Only OS-reported hardware ports qualify. A private address or a familiar adapter name alone proves nothing. */
export async function physicalLanInterfaces(): Promise<LanInterface[]> {
  const interfaces = networkInterfaces();
  const options = { timeout: 2500, windowsHide: true, encoding: "utf8" as const };
  let names: string[];
  if (process.platform === "darwin") {
    const { stdout } = await run("/usr/sbin/networksetup", ["-listallhardwareports"], options);
    names = Array.from(stdout.matchAll(/^Device: (en\d+)\s*$/gm), match => match[1]);
  } else if (process.platform === "win32") {
    const powershell = join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const { stdout } = await run(powershell, ["-NoProfile", "-NonInteractive", "-Command",
      "[Console]::OutputEncoding = [Text.Encoding]::UTF8; (Get-NetAdapter -Physical -ErrorAction Stop).Name"], options);
    names = stdout.trim().split(/\r?\n/);
  } else if (process.platform === "linux") {
    names = Object.keys(interfaces).filter(name => existsSync(join("/sys/class/net", name, "device")));
  } else {
    names = [];
  }
  return lanInterfaces(interfaces, new Set(names));
}
