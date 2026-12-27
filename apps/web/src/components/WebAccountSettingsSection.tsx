import { useEffect, useState } from "react";

import type { CloudFounderBillingOverview } from "../../../../shared/cloudFounderBillingGateway";
import { endDesktopSignIn, fetchDesktopSignIns, type DesktopSignIn } from "../../../../shared/cloudConnectedAppsGateway";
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
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState(false);
  const [reload, setReload] = useState(0);
  useEffect(() => {
    let active = true;
    void fetchDesktopSignIns(session).then(next => {
      if (active) { setRows(next); setError(false); }
    }).catch(() => { if (active) setError(true); });
    return () => { active = false; };
  }, [session, reload]);
  const revoke = async (id: string) => {
    if (busy) return;
    setBusy(id);
    try {
      await endDesktopSignIn(session, id);
      setRows(current => current.filter(row => row.id !== id));
      setReload(n => n + 1);
    } catch {
      setError(true);
    } finally {
      setBusy(null);
    }
  };
  if (!rows.length && !error) return null;
  return (
    <>
      <SettingsGroup label="Desktop sign-ins">
        {rows.map(row => (
          <SettingsRow key={row.id} label={`${row.app} · ${row.community}`}
            help={`${row.posting ? "Read, post and reply" : "Read only"} · Signed in ${new Date(row.createdAt).toLocaleString()} · Expires ${new Date(row.expiresAt).toLocaleString()}`}>
            <SettingsButton disabled={Boolean(busy)} onClick={() => void revoke(row.id)}>
              {busy === row.id ? "Stopping…" : row.posting ? "Sign out Mac" : "Stop updates"}
            </SettingsButton>
          </SettingsRow>
        ))}
        {error && <SettingsRow label="Couldn’t confirm your desktop sign-ins">
          <SettingsButton onClick={() => setReload(n => n + 1)}>Retry</SettingsButton>
        </SettingsRow>}
      </SettingsGroup>
      {rows.length > 0 && <SettingsNote>Signing out stops updates and queued sends. Copies already on that computer stay there.</SettingsNote>}
    </>
  );
}
