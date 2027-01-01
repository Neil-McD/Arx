// Sign in with Polynet (/oauth/authorize): OAuth 2.1 + PKCE S256 consent screen
// for connected apps. Never redirects to an unverified redirect_uri; if signed
// out, bounces through /login?returnTo=... so the user returns right here.
import { useEffect, useMemo, useRef, useState } from "react";
import { bootstrapSessionDetailed, type AuthSession } from "../auth";
import {
  approveConnectedAppAuthorization,
  fetchConnectedAppAuthorizeContext,
  type ConnectedAppAuthorizeContext,
} from "../../../../shared/cloudConnectedAppsGateway";
import {
  SETUP_RETURN_TARGET_STORAGE_KEY,
  sanitizeOAuthAuthorizeReturnPath,
  stripShellVariantFromPathname,
} from "../../../../shared/webAppRouteState";
import { rememberAuthorization } from "../../../../shared/publicPlanJoin";
import { parseConnectedAppScopes, requestsDesktopMembers, requestsDesktopPosting, requestsDesktopReadSync, requestsDesktopRenewal } from "../../../../shared/connectedAppMemberScopes";
import { bindGlobalAttributionToCommunity } from "../../../../shared/distributionAttribution";
import "./WebCommunityLandingPage.css";

export function isConnectedAppAuthorizePathname(pathname: string): boolean {
  const stripped = stripShellVariantFromPathname(pathname || "/").replace(/\/+$/, "") || "/";
  return stripped === "/oauth/authorize";
}

export function buildOAuthRedirectUrl(
  redirectUri: string,
  params: { code?: string; error?: string; state?: string | null },
): string {
  const target = new URL(redirectUri);
  if (params.code) target.searchParams.set("code", params.code);
  if (params.error) target.searchParams.set("error", params.error);
  if (params.state) target.searchParams.set("state", params.state);
  return target.toString();
}

function errorMessageForCode(code: string): string {
  switch (code) {
    case "invalid_client":
      return "This app isn't connected to an active Polynet community.";
    case "invalid_redirect_uri":
      return "This sign-in callback address isn't registered for this app in Polynet Settings.";
    case "invalid_scope":
      return "This app requested an unsupported permission. Go back to the app and ask for a new sign-in link.";
    case "invalid_pkce":
      return "This app's sign-in request is missing a valid PKCE S256 challenge.";
    case "invalid_response_type":
      return "This app requested an unsupported sign-in response type.";
    default:
      return "This sign-in link isn't valid. Go back to the app and try again.";
  }
}

function formatSessionDuration(seconds: number): string {
  if (seconds >= 86400 && seconds % 86400 === 0) {
    return seconds === 86400 ? "1 day" : `${seconds / 86400} days`;
  }
  if (seconds >= 3600 && seconds % 3600 === 0) {
    const hours = seconds / 3600;
    return hours === 1 ? "1 hour" : `${hours} hours`;
  }
  const minutes = Math.max(1, Math.round(seconds / 60));
  return minutes === 1 ? "1 minute" : `${minutes} minutes`;
}

// What a Mac sign-in covers, before anyone allows it.
export function DesktopAccessNote(props: { community: string; posting: boolean; members: boolean }) {
  return (
    <>
      <p>
        This Mac can save posts, replies, courses and events you can see.
        {props.posting ? " It can post and reply as you. Messages you send offline are queued until you reconnect." : null}
        {" "}End access in Settings → Account. Anything already copied stays on the Mac.
      </p>
      {props.members ? (
        <p>It can also show you the member directory of {props.community} and the profiles people share there.</p>
      ) : null}
    </>
  );
}

// Its own choice, apart from reading and posting. Unchecking it still signs in.
export function DesktopReadSyncChoice(props: {
  community: string; checked: boolean; disabled: boolean; onChange: (checked: boolean) => void;
}) {
  return (
    <div className="cl-tile">
      <label className="cl-choice">
        <input type="checkbox" checked={props.checked} disabled={props.disabled}
          onChange={event => props.onChange(event.target.checked)} aria-describedby="desktop-read-sync-note" />
        <span>Sync what you’ve read on this Mac</span>
      </label>
      <p id="desktop-read-sync-note">
        Reading a channel or pod in {props.community} here also marks it read for you in Polynet on your other devices.
        This choice doesn’t add posting, replies or reactions. Uncheck it to keep reads on this Mac local.
      </p>
    </div>
  );
}

export function WebConnectedAppAuthorizePage() {
  const [session, setSession] = useState<AuthSession | null>(null);
  const [checkingSession, setCheckingSession] = useState(true);
  const [context, setContext] = useState<ConnectedAppAuthorizeContext | null>(null);
  const [loadingContext, setLoadingContext] = useState(false);
  const [busy, setBusy] = useState(false);
  const [autoReturning, setAutoReturning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [readSync, setReadSync] = useState(true);
  const autoApprovedRef = useRef(false);

  const query = useMemo(() => {
    const params = new URLSearchParams(window.location.search);
    return {
      responseType: String(params.get("response_type") ?? "").trim(),
      clientId: String(params.get("client_id") ?? "").trim(),
      redirectUri: String(params.get("redirect_uri") ?? "").trim(),
      codeChallenge: String(params.get("code_challenge") ?? "").trim(),
      codeChallengeMethod: String(params.get("code_challenge_method") ?? "").trim(),
      scope: params.get("scope") ?? undefined,
      desktopRenewal: requestsDesktopRenewal(params),
      desktopPosting: params.has("desktop_posting"),
      invalidPosting: params.has("desktop_posting") && !requestsDesktopPosting(params),
      desktopReadSync: params.has("desktop_read_sync"),
      invalidReadSync: params.has("desktop_read_sync") && !requestsDesktopReadSync(params),
      desktopMembers: params.has("desktop_members"),
      invalidMembers: params.has("desktop_members") && !requestsDesktopMembers(params),
      duplicateScope: params.getAll("scope").length > 1,
      state: params.get("state"),
      prompt: String(params.get("prompt") ?? "").trim().toLowerCase(),
      authError: params.get("error"),
      authErrorDescription: params.get("error_description"),
    };
  }, []);

  const cleanRetryHref = useMemo(() => {
    const clean = new URLSearchParams(window.location.search);
    clean.delete("error");
    clean.delete("error_description");
    const search = clean.toString();
    const returnTo = `${window.location.pathname}${search ? `?${search}` : ""}`;
    return `/login?returnTo=${encodeURIComponent(returnTo)}`;
  }, []);

  const paramError = useMemo(() => {
    if (query.responseType !== "code") return "invalid_response_type";
    if (query.invalidPosting || query.invalidReadSync || query.invalidMembers || query.duplicateScope || !parseConnectedAppScopes(query.scope)) return "invalid_scope";
    if (!query.clientId) return "invalid_client";
    if (!query.redirectUri) return "invalid_redirect_uri";
    if (query.codeChallengeMethod !== "S256" || !/^[A-Za-z0-9_-]{43,128}$/.test(query.codeChallenge)) {
      return "invalid_pkce";
    }
    return null;
  }, [query]);

  useEffect(() => {
    if (paramError) {
      setCheckingSession(false);
      return;
    }
    let cancelled = false;
    void bootstrapSessionDetailed()
      .then((result) => {
        if (cancelled) return;
        if (!result.session) {
          // Never auto-redirect in a loop if the upstream login returned an error.
          if (query.authError) {
            setError(query.authErrorDescription || "Sign-in didn't complete. Try signing in again.");
            setCheckingSession(false);
            return;
          }
          window.location.replace(cleanRetryHref);
          return;
        }
        setLoadingContext(true);
        setSession(result.session);
        setCheckingSession(false);
      })
      .catch(() => {
        if (cancelled) return;
        setError("Couldn't verify your Polynet session. Refresh and try again.");
        setCheckingSession(false);
      });
    return () => { cancelled = true; };
  }, [paramError, query.authError, query.authErrorDescription, cleanRetryHref]);

  useEffect(() => {
    if (!session || paramError) return;
    let cancelled = false;
    setLoadingContext(true);
    void fetchConnectedAppAuthorizeContext({
      session,
      desktopRenewal: query.desktopRenewal,
      desktopPosting: query.desktopPosting,
      desktopReadSync: query.desktopReadSync,
      desktopMembers: query.desktopMembers,
      clientId: query.clientId,
      redirectUri: query.redirectUri,
      codeChallenge: query.codeChallenge,
      codeChallengeMethod: query.codeChallengeMethod,
      scope: query.scope,
    })
      .then((next) => {
        if (cancelled) return;
        setContext(next);
        if (next.ok) {
          document.title = `Sign in to ${next.app.name} · Polynet`;
          bindGlobalAttributionToCommunity(next.community.slug);
        }
      })
      .catch(() => {
        if (cancelled) return;
        setError("Couldn't load sign-in details. Refresh and try again.");
      })
      .finally(() => {
        if (!cancelled) setLoadingContext(false);
      });
    return () => { cancelled = true; };
  }, [session, paramError, query]);

  const handleApprove = async (options?: { joinCommunity?: boolean; remember?: boolean }) => {
    if (!session || !context || !context.ok || busy) return;
    const inlineJoin = Boolean(options?.joinCommunity && context.can_join_inline);
    if (query.scope !== undefined && !context.access.allowed && !inlineJoin) return;
    setBusy(true);
    setError(null);
    try {
      const approved = await approveConnectedAppAuthorization({
        session,
        desktopRenewal: Boolean(query.desktopRenewal && context.desktop_ttl_seconds && options?.remember),
        desktopPosting: query.desktopPosting,
        desktopReadSync: query.desktopReadSync && readSync,
        desktopMembers: query.desktopMembers,
        clientId: query.clientId,
        redirectUri: context.redirect_uri,
        codeChallenge: query.codeChallenge,
        codeChallengeMethod: query.codeChallengeMethod,
        scope: query.scope,
        ...(inlineJoin ? { joinCommunity: true } : {}),
      });
      window.location.assign(
        buildOAuthRedirectUrl(approved.redirect_uri, {
          code: approved.code,
          state: query.state,
        }),
      );
    } catch (failure) {
      const code = failure instanceof Error ? failure.message : String(failure ?? "");
      setError(
        code.includes("invalid_scope") ? errorMessageForCode("invalid_scope")
          : code.includes("member_access_denied") ? "You need to join this community before continuing."
          : code.includes("verified_email_required")
          ? "Verify your email in Polynet before signing in to connected apps."
          : code.includes("account_setup_required")
            ? "Finish setting up your Polynet account before signing in to connected apps."
            : code.includes("community_user_blocked")
              ? "You can't sign in to this community's connected app."
              : code.includes("rate_limited")
                ? "Too many sign-in attempts. Wait a minute and try again."
                : "Couldn't finish signing in. Try again.",
      );
      setAutoReturning(false);
      setBusy(false);
    }
  };

  useEffect(() => {
    if (
      !session ||
      !context ||
      !context.ok ||
      !context.already_approved ||
      query.desktopRenewal ||
      query.prompt === "consent" ||
      autoApprovedRef.current
    ) {
      return;
    }
    autoApprovedRef.current = true;
    setAutoReturning(true);
    void handleApprove();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session, context, query.prompt, query.desktopRenewal]);

  const handleCancel = () => {
    if (!context || !context.ok || busy) return;
    window.location.assign(
      buildOAuthRedirectUrl(context.redirect_uri, {
        error: "access_denied",
        state: query.state,
      }),
    );
  };

  const renderCard = () => {
    if (paramError) {
      return (
        <div className="cl-card">
          <h1 className="cl-card-title">Sign-in link isn&apos;t valid</h1>
          <p className="cl-card-note">{errorMessageForCode(paramError)}</p>
          <a className="cl-secondary" href="/">Go to Polynet</a>
        </div>
      );
    }
    if (checkingSession || loadingContext || (session && !context && !error)) {
      return (
        <div className="cl-card">
          <h1 className="cl-card-title"><span className="cl-spin" aria-hidden="true" />Checking sign-in…</h1>
          <p className="cl-card-note">Preparing your Polynet connection.</p>
        </div>
      );
    }
    if (context && !context.ok) {
      return (
        <div className="cl-card">
          <h1 className="cl-card-title">Can&apos;t sign in to this app</h1>
          <p className="cl-card-note">{errorMessageForCode(context.error)}</p>
          <a className="cl-secondary" href="/">Go to Polynet</a>
        </div>
      );
    }
    if (!context || !context.ok) {
      return (
        <div className="cl-card">
          <h1 className="cl-card-title">{!session && query.authError ? "Sign-in didn't finish" : "Couldn't load sign-in"}</h1>
          <p className="cl-card-note">{error ?? "Refresh and try again."}</p>
          {!session ? (
            <a className="cl-primary" href={cleanRetryHref}>Try signing in again</a>
          ) : (
            <button type="button" className="cl-primary" onClick={() => window.location.reload()}>Try again</button>
          )}
        </div>
      );
    }

    if (autoReturning && context && context.ok && !error) {
      return (
        <div className="cl-card">
          <h1 className="cl-card-title"><span className="cl-spin" aria-hidden="true" />Returning to {context.app.name}…</h1>
          <p className="cl-card-note">Completing your Polynet sign-in.</p>
        </div>
      );
    }

    const { app, community, user, access } = context;
    const setupRequired = Boolean(user.setup_required);
    const delegated = query.scope !== undefined;
    const canJoinInline = Boolean(context.can_join_inline);
    const cannotApprove =
      !user.email_verified ||
      user.is_blocked ||
      setupRequired ||
      (delegated && !access.allowed && !canJoinInline);
    const joinUrl = `/c/${encodeURIComponent(community.slug)}?app=${encodeURIComponent(app.app_id)}`;
    const currentAuthorizePath = sanitizeOAuthAuthorizeReturnPath(
      `${window.location.pathname}${window.location.search}`,
      app.app_id,
    );
    const rememberAuthorizeForJoin = () => {
      if (currentAuthorizePath) rememberAuthorization(app.app_id, community.slug, currentAuthorizePath);
    };
    const handleFinishSetup = () => {
      if (currentAuthorizePath) {
        try {
          window.sessionStorage.setItem(
            SETUP_RETURN_TARGET_STORAGE_KEY,
            JSON.stringify({ kind: "oauth", path: currentAuthorizePath }),
          );
        } catch {
          // Ignore storage error and proceed to onboarding.
        }
      }
      window.location.assign("/onboarding?oauth=1");
    };

    const isPublicBrowserApp = context.client_kind === "public";
    const desktop = query.desktopRenewal && context.desktop_ttl_seconds
      ? formatSessionDuration(context.desktop_ttl_seconds) : null;

    return (
      <div className={desktop ? "cl-card cl-mac" : "cl-card"}>
        <h1 className="cl-card-title">Sign in to {app.name}</h1>
        <p className="cl-card-note">
          Connected to <strong>{community.name}</strong>.{" "}
          {desktop ? (
            <>The app gets your display name, an app-specific ID and your membership details. Your email stays private.</>
          ) : isPublicBrowserApp ? (
            <>
              Continuing shares your Polynet account ID, display name, and membership access in{" "}
              {community.name}. Your email address is not shared.
            </>
          ) : (
            <>
              Continuing shares your Polynet account ID, verified email
              {user.email ? ` (${user.email})` : ""}, display name, and membership access in{" "}
              {community.name}.
            </>
          )}
        </p>
        {context.scopes?.includes("member:read") ? (
          <div className="cl-tile">
            <div className="cl-tile-label">
              {query.desktopPosting ? "Read, post and reply on this Mac" : desktop ? "Read-only access on this Mac" : `Allow ${app.name} for ${formatSessionDuration(context.session_ttl_seconds)}`}
            </div>
            {desktop ? (
              <DesktopAccessNote community={community.name} posting={query.desktopPosting} members={query.desktopMembers} />
            ) : <p>Read your membership, plan, and visible community content in {community.name}.</p>}
            {!query.desktopPosting && context.scopes.includes("member:write") ? (
              <p>
                Post and reply in channels, add reactions, mark channels read, update your lesson
                progress, request to join pods, and join live call rooms in {community.name}.
              </p>
            ) : null}
            {context.scopes.includes("guide:chat") ? (
              <p>
                Chat with {community.name}&apos;s community Guide in a separate app conversation
                and approve posts you ask it to share.
              </p>
            ) : null}
            <p className="cl-fine">{desktop ? "Returns to this Mac at " : "After approval, you’ll return to "}{new URL(context.redirect_uri).origin}.</p>
          </div>
        ) : null}
        {query.desktopReadSync ? (
          <DesktopReadSyncChoice community={community.name} checked={readSync} disabled={busy} onChange={setReadSync} />
        ) : null}
        <div className={desktop ? "cl-mac-status" : "cl-tile"}>
          {!desktop && <div className="cl-tile-label">Your status in {community.name}</div>}
          <div className="cl-row">
            <span>{desktop && "Signed in as "}{user.display_name || user.email || "Your account"}</span>
            <span className="cl-dim">
              {user.is_blocked
                ? "Blocked"
                : access.allowed
                  ? access.tier?.name ?? "Member"
                  : "Not a member yet"}
            </span>
          </div>
        </div>
        {user.is_blocked ? (
          <p className="cl-error" role="alert">You don&apos;t have access to {community.name}.</p>
        ) : !user.email_verified ? (
          <p className="cl-error" role="alert">A verified email address is required to sign in to connected apps.</p>
        ) : setupRequired ? (
          <p className="cl-card-note">
            Finish setting up your Polynet profile and terms before signing in to {app.name}.
          </p>
        ) : delegated && !access.allowed && canJoinInline ? (
          <p className="cl-fine">
            You&apos;ll join <strong>{community.name}</strong> and sign in to {app.name} in one step.
          </p>
        ) : delegated && !access.allowed ? (
          <p className="cl-fine">
            <a href={joinUrl} onClick={rememberAuthorizeForJoin}>Join {community.name}</a> before granting access to {app.name}.
          </p>
        ) : !access.allowed ? (
          <p className="cl-fine">
            You aren&apos;t a member of {community.name} yet. You can still sign in now, or{" "}
            <a href={joinUrl} onClick={rememberAuthorizeForJoin}>join {community.name} first</a>.
          </p>
        ) : null}
        {error ? <p className="cl-error" role="alert">{error}</p> : null}
        {setupRequired && !user.is_blocked && user.email_verified ? (
          <button
            type="button"
            className="cl-primary"
            disabled={busy}
            onClick={handleFinishSetup}
          >
            Finish setup
          </button>
        ) : (
          <button
            type="button"
            className="cl-primary"
            disabled={busy || cannotApprove}
            onClick={() => void handleApprove({ joinCommunity: canJoinInline && !access.allowed, remember: Boolean(desktop) })}
          >
            {busy
              ? `Signing in to ${app.name}…`
              : desktop
                ? `${canJoinInline && !access.allowed ? "Join & allow" : "Allow"} for ${desktop}`
              : canJoinInline && !access.allowed
                ? `Join ${community.name} & continue`
                : `Continue to ${app.name}`}
          </button>
        )}
        {desktop && !setupRequired && !cannotApprove ? (
          <button type="button" className="cl-secondary" disabled={busy}
            onClick={() => void handleApprove({ joinCommunity: canJoinInline && !access.allowed })}>
            {canJoinInline && !access.allowed ? "Join & allow" : "Allow"} for {formatSessionDuration(context.session_ttl_seconds)} only
          </button>
        ) : null}
        <button
          type="button"
          className="cl-secondary"
          disabled={busy}
          onClick={handleCancel}
        >
          Cancel
        </button>
      </div>
    );
  };

  return (
    <div className="cl-page">
      <header className="cl-top">
        <a href="/" className="cl-brand">Polynet</a>
      </header>
      <main style={{ maxWidth: query.desktopRenewal ? 552 : 440, margin: query.desktopRenewal ? "8px auto 24px" : "64px auto 48px", padding: "0 20px" }}>
        {renderCard()}
      </main>
    </div>
  );
}
