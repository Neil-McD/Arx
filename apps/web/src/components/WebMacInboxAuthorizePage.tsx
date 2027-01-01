// Consent for the native Inbox in PolyNet for Mac (/oauth/authorize with
// client_id=polynet-mac-inbox). Separate from Sign in with Polynet: it covers
// a person's whole account, has no community, and always asks.
import { useEffect, useMemo, useState } from "react";
import { bootstrapSessionDetailed, type AuthSession } from "../auth";
import { approveMacInbox, fetchMacInboxConsent, type MacInboxConsent } from "../../../../shared/cloudConnectedAppsGateway";
import { DESKTOP_CALLBACK } from "../../../../shared/connectedAppMemberScopes";
import { MAC_INBOX_CLIENT_ID, parseMacInboxAuthorize } from "../../../../shared/macInbox";
import { SETUP_RETURN_TARGET_STORAGE_KEY, sanitizeOAuthAuthorizeReturnPath } from "../../../../shared/webAppRouteState";
import { buildOAuthRedirectUrl } from "./WebConnectedAppAuthorizePage";
import "./WebCommunityLandingPage.css";

export function MacInboxConsentCard(props: {
  consent: MacInboxConsent;
  // The Mac also asked to send first messages.
  start?: boolean;
  busy: boolean;
  error: string | null;
  onAllow: (remember: boolean) => void;
  onCancel: () => void;
  onFinishSetup: () => void;
}) {
  const { consent, busy } = props;
  return (
    <div className="cl-card">
      <h1 className="cl-card-title" style={{ fontSize: 20, margin: 0 }}>Open your messages on this Mac?</h1>
      <p className="cl-card-note">
        This approval covers your whole Polynet account. You control it separately from community access.
      </p>
      <div className="cl-tile">
        <div className="cl-tile-label">Signed in as</div>
        <div style={{ display: "grid", gap: 2, overflowWrap: "anywhere" }}>
          <span>{consent.name || "Your account"}</span>
          {consent.email ? <span className="cl-dim">{consent.email}</span> : null}
        </div>
        <p className="cl-fine">Wrong account? Cancel and sign out in this browser.</p>
      </div>
      <div className="cl-tile">
        <div className="cl-tile-label">This Mac will be able to</div>
        <p>Read and save a copy of all your direct messages, from every community.</p>
        <p>Mark messages as read on the web when you read them here.</p>
        <p>Reply as you in existing conversations. Replies written offline and queued with Send go out when you reconnect.</p>
        {props.start ? (
          <p>Send the first message as you to community members you’re allowed to message. Nothing is sent until you press Send.</p>
        ) : null}
        <p className="cl-fine">
          Stop access in Settings → Account on the web. Saved messages stay on the Mac after access ends until you remove them in Personal Settings.
        </p>
      </div>
      {props.error ? <p className="cl-error" role="alert">{props.error}</p> : null}
      {!consent.email_verified ? (
        <p className="cl-error" role="alert">Verify your email in Polynet before opening your messages on a Mac.</p>
      ) : consent.setup_required ? (
        <>
          <p className="cl-card-note">Finish setting up your Polynet profile and terms first.</p>
          <button type="button" className="cl-primary" disabled={busy} onClick={props.onFinishSetup}>Finish setup</button>
        </>
      ) : (
        <>
          <button type="button" className="cl-primary" disabled={busy} onClick={() => props.onAllow(true)}>
            {busy ? "Opening your messages…" : "Allow for 30 days"}
          </button>
          <button type="button" className="cl-secondary" disabled={busy} onClick={() => props.onAllow(false)}>
            Allow for 4 hours only
          </button>
        </>
      )}
      <button type="button" className="cl-secondary" disabled={busy} onClick={props.onCancel}>Cancel</button>
    </div>
  );
}

function approvalError(failure: unknown): string {
  const code = failure instanceof Error ? failure.message : String(failure ?? "");
  if (code.includes("rate_limited")) return "Too many attempts. Wait a minute and try again.";
  if (code.includes("verified_email_required")) return "Verify your email in Polynet first.";
  if (code.includes("account_setup_required")) return "Finish setting up your Polynet account first.";
  return "Couldn’t finish. Try again.";
}

export function WebMacInboxAuthorizePage() {
  const request = useMemo(() => parseMacInboxAuthorize(window.location.search), []);
  const login = useMemo(() => {
    const params = new URLSearchParams(window.location.search);
    const failed = params.has("error");
    params.delete("error");
    params.delete("error_description");
    return { failed, href: `/login?returnTo=${encodeURIComponent(`/oauth/authorize?${params}`)}` };
  }, []);
  const [session, setSession] = useState<AuthSession | null>(null);
  const [consent, setConsent] = useState<MacInboxConsent | null>(null);
  const [blocked, setBlocked] = useState<"login" | "load" | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!request) return;
    let active = true;
    document.title = "Messages on your Mac · Polynet";
    void (async () => {
      try {
        const { session: current } = await bootstrapSessionDetailed();
        if (!active) return;
        if (!current) {
          // Never loop if login itself came back with an error.
          if (login.failed) setBlocked("login");
          else window.location.replace(login.href);
          return;
        }
        const next = await fetchMacInboxConsent(current);
        if (!active) return;
        setSession(current);
        setConsent(next);
      } catch {
        if (active) setBlocked("load");
      }
    })();
    return () => { active = false; };
  }, [request, login]);

  const allow = async (remember: boolean) => {
    if (!session || !request || busy) return;
    setBusy(true);
    setError(null);
    try {
      const { code } = await approveMacInbox(session, { codeChallenge: request.codeChallenge, remember, ...(request.start ? { start: true } : {}) });
      window.location.assign(buildOAuthRedirectUrl(DESKTOP_CALLBACK, { code, state: request.state }));
    } catch (failure) {
      setError(approvalError(failure));
      setBusy(false);
    }
  };
  const cancel = () => {
    if (request && !busy) {
      window.location.assign(buildOAuthRedirectUrl(DESKTOP_CALLBACK, { error: "access_denied", state: request.state }));
    }
  };
  const finishSetup = () => {
    const path = sanitizeOAuthAuthorizeReturnPath(`/oauth/authorize${window.location.search}`, MAC_INBOX_CLIENT_ID);
    try {
      if (path) window.sessionStorage.setItem(SETUP_RETURN_TARGET_STORAGE_KEY, JSON.stringify({ kind: "oauth", path }));
    } catch { /* Setup still works; the person starts again from the Mac. */ }
    window.location.assign("/onboarding?oauth=1");
  };

  return (
    <div className="cl-page">
      <header className="cl-top"><a href="/" className="cl-brand">Polynet</a></header>
      <main style={{ maxWidth: 500, margin: "8px auto 24px", padding: "0 20px" }}>
        {!request ? (
          <div className="cl-card">
            <h1 className="cl-card-title">This link isn’t valid</h1>
            <p className="cl-card-note">Go back to PolyNet for Mac and open Inbox again.</p>
            <a className="cl-secondary" href="/">Go to Polynet</a>
          </div>
        ) : blocked ? (
          <div className="cl-card">
            <h1 className="cl-card-title">{blocked === "login" ? "Sign-in didn’t finish" : "Couldn’t load this page"}</h1>
            {blocked === "login"
              ? <a className="cl-primary" href={login.href}>Try signing in again</a>
              : <button type="button" className="cl-primary" onClick={() => window.location.reload()}>Try again</button>}
          </div>
        ) : consent ? (
          <MacInboxConsentCard consent={consent} start={request.start} busy={busy} error={error}
            onAllow={remember => void allow(remember)} onCancel={cancel} onFinishSetup={finishSetup} />
        ) : (
          <div className="cl-card">
            <h1 className="cl-card-title"><span className="cl-spin" aria-hidden="true" />Checking sign-in…</h1>
          </div>
        )}
      </main>
    </div>
  );
}
