import { t } from "@/lib/i18n";
import { companionBridge, pageIsThisComputer } from "@/lib/companion-bridge";
import { isOwnerOrAdmin } from "@/lib/session";
import type { ConfigStatus } from "@/state/config-status";
import type { CompanionState } from "@/lib/companion-types";
import type { PhoneSetupController } from "../PhoneSetupFlow";
import { sameWifiOnlyLink, ServerPairingCard } from "../ServerPairingCard";
import { SettingRow, SettingsRows, Switch } from "../SettingsPrimitives";
import { PairCodePanel, type usePairAccess } from "./PairCodePanel";

export function localLanShare(state: CompanionState | null) {
  return state?.lanShare && pageIsThisComputer() && companionBridge()?.setLanComputers ? state.lanShare : null;
}

export function computerSharingAccess(config: ConfigStatus | null, { session, pairingCodes }: ReturnType<typeof usePairAccess>) {
  const admin = isOwnerOrAdmin(session) && !(session?.kind === "session" && session.team);
  const blocked = config?.managedPolicy?.remoteAccess === false ? t("policy.remoteBlocked", { organization: config.managedPolicy.organizationName })
    : !admin ? t("devicesPage.addFlow.adminOnly") : pairingCodes === false ? t("remote.serverPairing.portalShort") : null;
  return { mayManage: admin && Boolean(config) && pairingCodes !== null, blocked };
}

function shareOrigin(share: NonNullable<CompanionState["lanShare"]>) {
  if (!share.on || share.error || !share.origin || !sameWifiOnlyLink(share.origin)) return null;
  const url = new URL(share.origin);
  return url.protocol === "http:" && url.pathname === "/" && !url.search && !url.hash && !url.username && !url.password ? url.origin : null;
}

export function LanComputerSharing({ share, controller, blocked, mayManage, advanced, onConnected }: {
  share: NonNullable<CompanionState["lanShare"]>;
  controller: PhoneSetupController;
  blocked: string | null;
  mayManage: boolean;
  advanced: boolean;
  onConnected?: () => void;
}) {
  const origin = shareOrigin(share);
  const allowed = mayManage && !blocked;
  const message = blocked ?? controller.error ?? share.error ?? (share.on ? origin ?? t("devices.lan.waiting") : null);
  return <div data-lan-sharing="" className="flex flex-col gap-3">
    <SettingsRows>
      <SettingRow title={t("devices.lan.share")} subtitle={t("devices.lan.warning")}
        message={message && <span aria-live="polite" className="select-text break-all">{message}</span>}>
        <Switch checked={share.on} aria-label={t("devices.lan.share")} disabled={controller.busy || !mayManage || (!share.on && !allowed)}
          onClick={() => void controller.act((bridge) => bridge.setLanComputers?.(!share.on) ?? bridge.state())} />
      </SettingRow>
    </SettingsRows>
    {allowed && origin && (onConnected
      ? <PairCodePanel key={origin} kind="computer" address={origin} useLanOrigin advanced={advanced} onConnected={onConnected} />
      : <ServerPairingCard key={origin} simple={!advanced} reveal={false} forComputer address={origin} useLanOrigin />)}
  </div>;
}
