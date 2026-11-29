import { callRuntimeAuthJson, readResponseError } from "../_bridge.js";
import {
  buildRedirectUrl,
  clearAuthFlowCookie,
  extractSealedSessionFromProviderPayload,
  readVerifiedAuthFlow,
  setSealedAuthSessionCookie,
  timingSafeStringEquals,
} from "../_cookies.js";

function redirect(res, location) {
  res.statusCode = 302;
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Location", location);
  res.end();
}

function readString(value) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

export default async function handler(req, res) {
  if (req.method !== "GET") {
    res.statusCode = 405;
    res.end("Method not allowed.");
    return;
  }

  let pending = null;
  try {
    pending = readVerifiedAuthFlow(req);
  } catch (error) {
    clearAuthFlowCookie(res, req);
    redirect(
      res,
      buildRedirectUrl(req, "/", {
        error: "auth_callback_failed",
        error_description: error instanceof Error ? error.message : "Auth configuration error.",
      }),
    );
    return;
  }

  const fallbackReturnTo = pending?.returnTo ?? "/";
  const redirectWithError = async (errorDescription) => {
    clearAuthFlowCookie(res, req);
    redirect(
      res,
      buildRedirectUrl(req, fallbackReturnTo, {
        error: "auth_callback_failed",
        error_description: errorDescription || "Google sign-in failed.",
      }),
    );
  };

  if (!pending) {
    await redirectWithError("Missing or expired auth flow state.");
    return;
  }

  // Verify CSRF state BEFORE trusting error/error_description query params.
  const callbackState = readString(req.query?.state);
  if (!callbackState || !timingSafeStringEquals(callbackState, pending.state)) {
    await redirectWithError("Invalid OAuth callback state.");
    return;
  }

  const oauthError =
    readString(req.query?.error_description) ?? readString(req.query?.error) ?? readString(req.query?.error_code);
  if (oauthError) {
    await redirectWithError(oauthError);
    return;
  }

  const authCode = readString(req.query?.code);
  if (!authCode) {
    await redirectWithError("Missing OAuth authorization code.");
    return;
  }

  let exchangeResponse;
  try {
    exchangeResponse = await callRuntimeAuthJson("/runtime/auth_exchange_pkce_code", {
      auth_code: authCode,
      code_verifier: pending.codeVerifier,
      redirect_to: pending.redirectTo,
    });
  } catch (error) {
    await redirectWithError(error instanceof Error ? error.message : "Auth exchange failed.");
    return;
  }

  if (!exchangeResponse.ok) {
    await redirectWithError(await readResponseError(exchangeResponse));
    return;
  }

  let payload = null;
  try {
    payload = await exchangeResponse.json();
  } catch {
    payload = null;
  }

  const sealedSession = extractSealedSessionFromProviderPayload(payload);
  if (!sealedSession) {
    await redirectWithError("Session exchange response was incomplete.");
    return;
  }

  try {
    setSealedAuthSessionCookie(res, req, sealedSession);
  } catch (error) {
    await redirectWithError(
      error instanceof Error && error.message === "cookie_size_exceeded"
        ? "Session payload exceeded cookie size limits."
        : "Unable to persist auth session.",
    );
    return;
  }
  clearAuthFlowCookie(res, req);
  redirect(res, buildRedirectUrl(req, pending.returnTo));
}
