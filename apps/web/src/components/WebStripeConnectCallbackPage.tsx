// Stripe Connect Standard OAuth callback (/stripe/connect/callback).
// Exchanges the single-use authorization code + Convex-verified state for the
// founder's existing Stripe account, then returns them to Settings.
import { useEffect, useMemo, useState } from "react";
import { bootstrapSessionDetailed } from "../auth";
import { completeCloudStandardConnectOAuth } from "../../../../shared/cloudAccountCommerceGateway";
import { stripShellVariantFromPathname } from "../../../../shared/webAppRouteState";
import "./WebCommunityLandingPage.css";

export function isStripeConnectCallbackPathname(pathname: string): boolean {
  const stripped = stripShellVariantFromPathname(pathname || "/").replace(/\/+$/, "") || "/";
  return stripped === "/stripe/connect/callback";
}

function errorMessageForCode(code: string): string {
  switch (code) {
    case "access_denied":
      return "You canceled connecting your Stripe account. You can retry anytime from Settings.";
    case "stripe_connect_account_in_use":
      return "That Stripe account is already connected to a different Polynet account.";
    case "stripe_connect_account_locked":
      return "Your Polynet payout account is already active and locked to protect existing plans and subscribers.";
    case "stripe_connect_mode_mismatch":
      return "Stripe returned an account from the wrong mode (test vs. live). Try again from your live Stripe account.";
    case "stripe_connect_oauth_state_expired":
    case "stripe_connect_oauth_state_used":
    case "stripe_connect_oauth_state_invalid":
    case "stripe_connect_oauth_state_mismatch":
      return "This Stripe connection link expired or wasn't started from your account. Go back to Settings and try again.";
    case "stripe_connect_standard_unavailable":
      return "Connecting an existing Stripe account isn't enabled on this environment yet.";
    default:
      return "Couldn't finish connecting your Stripe account. Go back to Settings and try again.";
  }
}

export function WebStripeConnectCallbackPage() {
  const [error, setError] = useState<string | null>(null);
  const [returnHref, setReturnHref] = useState<string>("/settings/account");

  const query = useMemo(() => {
    const params = new URLSearchParams(window.location.search);
    return {
      code: String(params.get("code") ?? "").trim(),
      state: String(params.get("state") ?? "").trim(),
      oauthError: String(params.get("error") ?? "").trim(),
      oauthErrorDescription: String(params.get("error_description") ?? "").trim(),
    };
  }, []);

  useEffect(() => {
    document.title = "Connecting Stripe · Polynet";
    if (query.oauthError) {
      setError(
        query.oauthError === "access_denied"
          ? errorMessageForCode("access_denied")
          : query.oauthErrorDescription || errorMessageForCode(query.oauthError),
      );
      return;
    }
    if (!query.code || !query.state) {
      setError(errorMessageForCode("stripe_connect_oauth_state_invalid"));
      return;
    }

    let cancelled = false;
    void (async () => {
      try {
        const result = await bootstrapSessionDetailed();
        if (cancelled) return;
        if (!result.session) {
          setError("Sign in to Polynet first, then restart connecting your Stripe account from Settings.");
          return;
        }
        const completed = await completeCloudStandardConnectOAuth({
          session: result.session,
          code: query.code,
          state: query.state,
        });
        if (cancelled) return;
        if (completed.redirectPath) {
          setReturnHref(completed.redirectPath);
        }
        if (completed.ok) {
          window.location.replace(completed.redirectPath || "/settings/account");
          return;
        }
        setError(errorMessageForCode(completed.error));
      } catch {
        if (!cancelled) {
          setError(errorMessageForCode("stripe_connect_oauth_failed"));
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [query]);

  return (
    <div className="cl-page">
      <header className="cl-top">
        <a href="/" className="cl-brand">Polynet</a>
      </header>
      <main style={{ maxWidth: 440, margin: "64px auto 48px", padding: "0 20px" }}>
        {error ? (
          <div className="cl-card">
            <h1 className="cl-card-title">Couldn&apos;t connect Stripe</h1>
            <p className="cl-card-note">{error}</p>
            <a className="cl-primary" href={returnHref}>Back to Settings</a>
          </div>
        ) : (
          <div className="cl-card">
            <h1 className="cl-card-title">
              <span className="cl-spin" aria-hidden="true" />
              Connecting your Stripe account…
            </h1>
            <p className="cl-card-note">Verifying your Stripe connection and returning to Settings.</p>
          </div>
        )}
      </main>
    </div>
  );
}
