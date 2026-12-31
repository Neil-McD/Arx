import type { ReactNode } from "react";
import type { DesktopAccess } from "../../../../shared/cloudConnectedAppsGateway";
import { SettingsButton, SettingsRow } from "./SettingsRows";

export function CommunityMacAccess(props: {
  desktop: DesktopAccess;
  busy: boolean;
  copied: boolean;
  onEnable: () => void;
  onCopy: (url: string) => void;
  manage?: ReactNode;
  appName?: string;
}) {
  const { desktop } = props;
  if (desktop.status === "conflict") {
    return <SettingsRow label="PolyNet for Mac" help={
      `“${desktop.name}” already uses the Mac sign-in address. Review it under Manage. Only disconnect it if it’s no longer in use, then enable Mac access.`
    } />;
  }
  if (desktop.status === "full") {
    return <SettingsRow label="PolyNet for Mac" help="All three app slots are in use. To free one, choose Manage on an unused app and disconnect it." />;
  }
  const permissions = "Members approve a read-only offline copy on their Mac. Text posts and replies need separate approval. Disconnecting won’t erase saved copies.";
  if (desktop.status === "available") {
    return (
      <SettingsRow label="PolyNet for Mac" help={permissions}>
        <SettingsButton disabled={props.busy} onClick={props.onEnable}>Enable Mac access</SettingsButton>
      </SettingsRow>
    );
  }
  return (
    <>
      <SettingsRow label="PolyNet for Mac" help={<span role="status">
        {props.appName && props.appName !== "PolyNet for Mac" ? `Enabled through “${props.appName}”.` : "Enabled."} {permissions}
      </span>}>
        {props.manage}
      </SettingsRow>
      <SettingsRow label="Share with members" help={
        <>Members paste this link into Connect in the Mac app, then sign in through their browser.<br />
          <span style={{ overflowWrap: "anywhere", userSelect: "all" }}>{desktop.communityUrl}</span>
        </>
      }>
        <SettingsButton aria-live="polite" onClick={() => props.onCopy(desktop.communityUrl)}>
          {props.copied ? "Copied" : "Copy community link"}
        </SettingsButton>
      </SettingsRow>
    </>
  );
}
