import { useEffect, useState } from "react";

import type { CloudFounderBillingOverview } from "../../../../shared/cloudFounderBillingGateway";
import {
  endDesktopSignIn, endMacInboxSignIn, fetchDesktopSignIns, fetchMacInboxSignIns, type DesktopSignIn, type MacInboxSignIn,
} from "../../../../shared/cloudConnectedAppsGateway";
import { SettingsButton, SettingsGroup, SettingsRow, SettingsNote } from "./SettingsRows";
import { SIGN_OUT_FAILED } from "./WebAccountMenu";

type SessionLike = {
  user: {
    id: string;
    email?: string | null;
  };
} | null;

export type WebAccountSettingsSectionProps = {
  session: SessionLike;
  authError: string | null;
  requireSignIn: () => void;
  handleSignOut: () => Promise<void> | void;
  founderBillingOverview: CloudFounderBillingOverview;
  founderBillingActionCommunityId: string | null;
  founderBillingError: string | null;
  retryCommunityArchive: (communityId: string) => Promise<void> | void;
  restoreCommunityWithoutPayment: (
    communityId: string,
    lifecycleGeneration: number,
  ) => Promise<void> | void;
};

export function WebAccountSettingsSection(
  props: WebAccountSettingsSectionProps,
) {
  const [isSubmittingSignOut, setIsSubmittingSignOut] = useState(false);
  const [signOutError, setSignOutError] = useState<string | null>(null);

  const hasSession = Boolean(props.session);

  useEffect(() => {
    if (hasSession) return;
    setIsSubmittingSignOut(false);
  }, [hasSession]);

  const handleConfirmSignOut = async (): Promise<void> => {
    if (isSubmittingSignOut) return;
    setSignOutError(null);
    setIsSubmittingSignOut(true);
    try {
      await props.handleSignOut();
    } catch {
      setSignOutError(SIGN_OUT_FAILED);
    } finally {
      setIsSubmittingSignOut(false);
    }
  };

  return (
    <>
      <SettingsGroup>
        {props.session ? (
          <>
            <SettingsRow label="Email" help="You sign in with this.">
              <span className="settings-v1-value">
                {props.session.user.email ?? props.session.user.id}
              </span>
            </SettingsRow>
            <SettingsRow
              label="Sign out"
              help={
                signOutError || props.authError ? (
                  <span className="settings-v1-error" role="alert">{signOutError ?? props.authError}</span>
                ) : (
                  "On this device."
                )
              }
            >
              <button
                className="settings-v1-button"
                type="button"
                disabled={isSubmittingSignOut}
                onClick={() => void handleConfirmSignOut()}
              >
                {isSubmittingSignOut ? "Signing out…" : "Sign out"}
              </button>
            </SettingsRow>
          </>
        ) : (
          <SettingsRow
            label="Not signed in"
            help={
              props.authError ? (
                <span className="settings-v1-error">{props.authError}</span>
              ) : undefined
            }
          >
            <button
              className="settings-v1-button"
              type="button"
              onClick={props.requireSignIn}
            >
              Sign in
            </button>
          </SettingsRow>
        )}
      </SettingsGroup>
      {props.session && <DesktopSignIns key={props.session.user.id} session={props.session} />}
    </>
  );
}

function DesktopSignIns({ session }: { session: NonNullable<SessionLike> }) {
  const [rows, setRows] = useState<DesktopSignIn[]>([]);
  const [inboxes, setInboxes] = useState<MacInboxSignIn[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState(false);
  const [reload, setReload] = useState(0);
  useEffect(() => {
    let active = true;
    // One list failing must not hide a sign-in the other one can still stop.
    void Promise.allSettled([fetchDesktopSignIns(session), fetchMacInboxSignIns(session)]).then(([apps, inbox]) => {
      if (!active) return;
      if (apps.status === "fulfilled") setRows(apps.value);
      if (inbox.status === "fulfilled") setInboxes(inbox.value);
      setError(apps.status === "rejected" || inbox.status === "rejected");
    });
    return () => { active = false; };
  }, [session, reload]);
  const revoke = async (id: string, end: typeof endDesktopSignIn) => {
    if (busy) return;
    setBusy(id);
    try {
      await end(session, id);
      setRows(current => current.filter(row => row.id !== id));
      setInboxes(current => current.filter(row => row.id !== id));
      setReload(n => n + 1);
    } catch {
      setError(true);
    } finally {
      setBusy(null);
    }
  };
  return <DesktopSignInRows rows={rows} inboxes={inboxes} busy={busy} error={error} onRetry={() => setReload(n => n + 1)}
    onEndApp={id => void revoke(id, endDesktopSignIn)} onEndInbox={id => void revoke(id, endMacInboxSignIn)} />;
}

function desktopAccess(row: DesktopSignIn) {
  if (row.posting) return row.readSync ? "Read, post, reply and sync what you’ve read" : "Read, post and reply";
  return row.readSync ? "Read and sync what you’ve read" : "Read only";
}

export function DesktopSignInRows(props: {
  rows: DesktopSignIn[]; inboxes: MacInboxSignIn[]; busy: string | null; error: boolean;
  onEndApp: (id: string) => void; onEndInbox: (id: string) => void; onRetry: () => void;
}) {
  const { rows, inboxes, busy, error } = props;
  const any = rows.length + inboxes.length > 0;
  if (!any && !error) return null;
  const dates = (row: { createdAt: number; expiresAt: number }) =>
    `Signed in ${new Date(row.createdAt).toLocaleString()} · Expires ${new Date(row.expiresAt).toLocaleString()}`;
  return (
    <>
      <SettingsGroup label="Desktop sign-ins">
        {inboxes.map(row => (
          <SettingsRow key={row.id} label="PolyNet for Mac · Your messages"
            help={`Read, mark read and reply in all your direct messages${row.start ? ", and message members first" : ""} · ${dates(row)}`}>
            <SettingsButton disabled={Boolean(busy)} onClick={() => props.onEndInbox(row.id)}>
              {busy === row.id ? "Stopping…" : "Sign out messages"}
            </SettingsButton>
          </SettingsRow>
        ))}
        {rows.map(row => (
          <SettingsRow key={row.id} label={`${row.app} · ${row.community}`}
            help={`${desktopAccess(row)}${row.media ? row.posting ? " · Files, reactions and edits" : " · Open files" : ""}${row.members ? " · See members and profiles" : ""} · ${dates(row)}`}>
            <SettingsButton disabled={Boolean(busy)} onClick={() => props.onEndApp(row.id)}>
              {busy === row.id ? "Stopping…" : row.posting ? "Sign out Mac" : "Stop updates"}
            </SettingsButton>
          </SettingsRow>
        ))}
        {error && <SettingsRow label="Couldn’t confirm your desktop sign-ins">
          <SettingsButton onClick={props.onRetry}>Retry</SettingsButton>
        </SettingsRow>}
      </SettingsGroup>
      {any && <SettingsNote>Signing out stops updates and queued sends. Copies already on that computer stay there. Messages and communities are signed out separately.</SettingsNote>}
    </>
  );
}
