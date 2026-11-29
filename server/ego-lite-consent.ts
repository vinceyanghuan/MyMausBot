import type { ControlState } from "./control-client.ts";

interface SiteDecision {
  origin: string;
  taken: number;
  allowed: Promise<boolean>;
  approved: boolean;
}

export function createEgoLiteConsent() {
  const decisions = new WeakMap<object, SiteDecision>();
  const refused = (blockedReason: string): ControlState => ({ held: true, helpOpen: false, blockedReason });

  return async (owner: object, rawOrigin: string, checkSeat: () => number | null, ask: (site: string) => Promise<void>, observeOnly = false): Promise<ControlState> => {
    const taken = checkSeat();
    if (taken === null) return refused("This turn does not currently control this Mac.");
    let site: URL;
    try { site = new URL(rawOrigin); } catch { return refused("The page needs an HTTP or HTTPS origin."); }
    if (!["http:", "https:"].includes(site.protocol) || rawOrigin !== site.origin) return refused("Invalid page origin.");
    let decision = decisions.get(owner);
    if (observeOnly) {
      return decision?.approved && decision.taken === taken && decision.origin === site.origin
        ? { held: false, helpOpen: false } : refused("This browser request no longer has control.");
    }
    if (!decision || decision.taken !== taken || decision.origin !== site.origin) {
      decision = { origin: site.origin, taken, approved: false, allowed: ask(site.origin).then(() => true, () => false) };
      decisions.set(owner, decision);
    }
    if (!await decision.allowed) return refused("The person declined this browser request.");
    if (decisions.get(owner) !== decision || checkSeat() !== taken) return refused("Computer control changed. Request the page again.");
    decision.approved = true;
    return { held: false, helpOpen: false };
  };
}
