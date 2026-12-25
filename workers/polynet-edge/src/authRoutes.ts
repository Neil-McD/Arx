import {
  callAuthBridgeJson,
  callRuntimeAuthJson,
  isSameOriginPost,
  readResponseError,
} from "./bridge";
import {
  appendAuthFlowCookie,
  appendClearAuthFlowCookie,
  appendClearAuthSessionCookie,
  appendSealedAuthSessionCookie,
  buildRedirectUrl,
  encodeBase64Url,
  extractJwtSessionId,
  extractSealedSessionFromProviderPayload,
  getRequestOrigin,
  normalizeReturnToPath,
  readSealedAuthSession,
  readVerifiedAuthFlow,
  timingSafeStringEquals,
  toClientSessionPayload,
} from "./cookies";
import type { EdgeEnv } from "./env";
import { readSignInMethod, type SignInMethod } from "../../../shared/signInMethod";

const BOOTSTRAP_FRESH_THRESHOLD_SEC = 60;
const IDLE_TOUCH_INTERVAL_MS = 15 * 60 * 1000;
const REFRESH_FRESH_THRESHOLD_SEC = 120;
const UPSTREAM_REFRESH_TIMEOUT_MS = 8_000;
const UPSTREAM_LOGOUT_TIMEOUT_MS = 5_000;

const encoder = new TextEncoder();

function jsonResponse(status: number, payload: unknown, headers = new Headers()): Response {
  headers.set("Content-Type", "application/json; charset=utf-8");
  headers.set("Cache-Control", "no-store");
  return new Response(JSON.stringify(payload), { status, headers });
}

function redirectResponse(location: string, headers = new Headers()): Response {
  headers.set("Cache-Control", "no-store");
  headers.set("Location", location);
  return new Response(null, { status: 302, headers });
}

function readString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function randomBase64Url(bytes: number): string {
  const view = crypto.getRandomValues(new Uint8Array(bytes));
  return encodeBase64Url(view);
}

async function createCodeChallenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(verifier));
  return encodeBase64Url(new Uint8Array(digest));
}

async function readErrorCode(response: Response): Promise<string | null> {
  try {
    const json = (await response.clone().json()) as Record<string, unknown>;
    return typeof json?.code === "string" ? json.code.trim() : null;
  } catch {
    return null;
  }
}

async function readOptionalJsonBody(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const text = await request.text();
    if (!text.trim()) return null;
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

// One opaque correlation id per attempt, independent of OAuth state. Never
// log URLs, provider payloads, account identifiers, codes or credentials.
function authEvent(attempt: string, outcome: "started" | "start_failed" | "needs_verification" | "callback_failed" | "signed_in") {
  console.info({ event: "polynet_sign_in", attempt, outcome });
}

export async function handleGoogleAuthStart(request: Request, env: EdgeEnv): Promise<Response> {
  if (request.method !== "GET") {
    return new Response("Method not allowed.", { status: 405 });
  }

  const url = new URL(request.url);
  const attempt = crypto.randomUUID();
  authEvent(attempt, "started");
  return await beginSignIn(request, env, {
    attempt,
    returnTo: normalizeReturnToPath(url.searchParams.get("return_to")),
    method: readSignInMethod(url.searchParams.get("with")),
  });
}

// Every pass gets its own PKCE verifier, state and signed cookie.
async function beginSignIn(
  request: Request,
  env: EdgeEnv,
  { attempt, returnTo, method }: { attempt: string; returnTo: string; method?: SignInMethod },
): Promise<Response> {
  const origin = getRequestOrigin(request);
  if (!origin) {
    return new Response("Missing host header.", { status: 400 });
  }
  const redirectTo = new URL("/api/auth/google/callback", origin).toString();
  const codeVerifier = randomBase64Url(64);
  const codeChallenge = await createCodeChallenge(codeVerifier);
  const state = randomBase64Url(24);

  const startFailed = () => {
    authEvent(attempt, "start_failed");
    return redirectResponse(buildRedirectUrl(request, returnTo, {
      error: "auth_start_failed",
      error_description: "Unable to start sign-in. Please try again.",
    }));
  };
  let authUrl: string | null;
  try {
    const response = await callRuntimeAuthJson(
      "/runtime/auth_begin_google_sign_in",
      {
        redirect_to: redirectTo,
        code_challenge: codeChallenge,
        code_challenge_method: "S256",
        state,
        ...(method ? { method } : null),
      },
      env,
    );
    if (!response.ok) return startFailed();
    const payload = (await response.json()) as Record<string, unknown>;
    authUrl = readString(payload?.auth_url) ?? readString(payload?.authUrl) ?? readString(payload?.url);
  } catch {
    return startFailed();
  }
  if (!authUrl) return startFailed();

  const headers = new Headers();
  await appendAuthFlowCookie(
    headers,
    request,
    {
      state,
      attempt,
      method,
      codeVerifier,
      redirectTo,
      returnTo,
      createdAtMs: Date.now(),
    },
    env,
  );
  return redirectResponse(authUrl, headers);
}

export async function handleGoogleAuthCallback(request: Request, env: EdgeEnv): Promise<Response> {
  if (request.method !== "GET") {
    return new Response("Method not allowed.", { status: 405 });
  }

  const url = new URL(request.url);
  let pending = null;
  try {
    pending = await readVerifiedAuthFlow(request, env);
  } catch {
    authEvent(crypto.randomUUID(), "callback_failed");
    const headers = new Headers();
    appendClearAuthFlowCookie(headers, request, env);
    return redirectResponse(
      buildRedirectUrl(request, "/", {
        error: "auth_callback_failed",
        error_description: "Unable to resume sign-in. Please try again.",
      }),
      headers,
    );
  }

  const attempt = pending?.attempt ?? crypto.randomUUID();
  const fallbackReturnTo = pending?.returnTo ?? "/";
  const redirectWithError = (errorDescription: string): Response => {
    authEvent(attempt, "callback_failed");
    const headers = new Headers();
    appendClearAuthFlowCookie(headers, request, env);
    return redirectResponse(
      buildRedirectUrl(request, fallbackReturnTo, {
        error: "auth_callback_failed",
        error_description: errorDescription || "Sign-in failed.",
      }),
      headers,
    );
  };

  if (!pending) {
    return redirectWithError("Missing or expired auth flow state.");
  }

  // Verify CSRF state BEFORE trusting error/error_description query params.
  const callbackState = readString(url.searchParams.get("state"));
  if (!callbackState || !timingSafeStringEquals(callbackState, pending.state)) {
    return redirectWithError("Invalid OAuth callback state.");
  }

  const oauthError =
    readString(url.searchParams.get("error_description")) ??
    readString(url.searchParams.get("error")) ??
    readString(url.searchParams.get("error_code"));
  if (oauthError) {
    return redirectWithError("Sign-in was not completed. Please try again.");
  }

  const authCode = readString(url.searchParams.get("code"));
  if (!authCode) {
    return redirectWithError("Missing OAuth authorization code.");
  }

  let exchangeResponse: Response;
  try {
    exchangeResponse = await callRuntimeAuthJson(
      "/runtime/auth_exchange_pkce_code",
      {
        auth_code: authCode,
        code_verifier: pending.codeVerifier,
        redirect_to: pending.redirectTo,
      },
      env,
    );
  } catch {
    return redirectWithError("Sign-in failed. Please try again.");
  }

  if (!exchangeResponse.ok) {
    // Google vouched for them, but WorkOS still wants to check this inbox. Its
    // own page can do that, so carry on there to the same place. Only once:
    // that pass has no method, so a second refusal is an ordinary failure.
    if (pending.method === "google" && (await readErrorCode(exchangeResponse)) === "email_verification_required") {
      authEvent(attempt, "needs_verification");
      return await beginSignIn(request, env, { attempt, returnTo: pending.returnTo });
    }
    // Never reflect an upstream response (which may include a pending
    // authentication token) into a redirect.
    return redirectWithError("Sign-in could not be completed. Please try again.");
  }

  let payload: unknown = null;
  try {
    payload = await exchangeResponse.json();
  } catch {
    payload = null;
  }

  const sealedSession = extractSealedSessionFromProviderPayload(payload);
  if (!sealedSession) {
    return redirectWithError("Session exchange response was incomplete.");
  }

  const headers = new Headers();
  try {
    await appendSealedAuthSessionCookie(headers, request, sealedSession, env);
  } catch (error) {
    return redirectWithError(
      error instanceof Error && error.message === "cookie_size_exceeded"
        ? "Session payload exceeded cookie size limits."
        : "Unable to persist auth session.",
    );
  }
  appendClearAuthFlowCookie(headers, request, env);
  authEvent(attempt, "signed_in");
  return redirectResponse(buildRedirectUrl(request, pending.returnTo), headers);
}

export async function handleAuthSession(request: Request, env: EdgeEnv): Promise<Response> {
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204 });
  }

  if (request.method !== "GET") {
    return jsonResponse(405, { ok: false, error: "Method not allowed." });
  }

  if (!isSameOriginPost(request, { rejectNavigate: true })) {
    return jsonResponse(403, { ok: false, error: "Origin mismatch." });
  }

  const nowMs = Date.now();
  const nowSec = Math.floor(nowMs / 1000);
  const sealedResult = await readSealedAuthSession(request, env, nowMs);

  if (sealedResult.status === "missing") {
    return jsonResponse(200, {
      ok: true,
      session: null,
      trace: {
        bootstrap_path: "missing_cookie",
      },
    });
  }

  if (sealedResult.status === "misconfigured") {
    return jsonResponse(503, {
      ok: false,
      error: "Auth session secret is not configured.",
    });
  }

  if (sealedResult.status !== "ok") {
    const headers = new Headers();
    appendClearAuthSessionCookie(headers, request, env);
    return jsonResponse(
      200,
      {
        ok: true,
        session: null,
        trace: {
          bootstrap_path: "cleared_invalid_session",
        },
      },
      headers,
    );
  }

  const current = sealedResult.session;
  if (current.exp > nowSec + BOOTSTRAP_FRESH_THRESHOLD_SEC) {
    const headers = new Headers();
    if (nowMs - current.lu >= IDLE_TOUCH_INTERVAL_MS) {
      try {
        await appendSealedAuthSessionCookie(headers, request, { ...current, lu: nowMs }, env);
      } catch {
        // Keep serving the valid token even if touching lu fails.
      }
    }
    return jsonResponse(
      200,
      {
        ok: true,
        session: toClientSessionPayload(current, nowMs),
        trace: {
          bootstrap_path: "sealed_cookie_fresh",
        },
      },
      headers,
    );
  }

  const startedAtMs = Date.now();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), UPSTREAM_REFRESH_TIMEOUT_MS);
  try {
    let response: Response;
    try {
      response = await callAuthBridgeJson(
        "/runtime/auth_refresh_workos_token",
        {
          payload: { refresh_token: current.rt },
          signal: controller.signal,
        },
        env,
      );
    } catch (error) {
      return jsonResponse(503, {
        ok: false,
        error: error instanceof Error ? error.message : "Auth refresh is unavailable.",
      });
    }

    const upstreamRefreshMs = Math.max(0, Date.now() - startedAtMs);

    if (response.ok) {
      let payload: unknown = null;
      try {
        payload = await response.json();
      } catch {
        payload = null;
      }
      const refreshed = extractSealedSessionFromProviderPayload(payload, {
        fallback: current,
        nowMs: Date.now(),
      });
      if (!refreshed) {
        return jsonResponse(503, {
          ok: false,
          error: "Auth refresh returned an incomplete session.",
        });
      }
      const headers = new Headers();
      try {
        await appendSealedAuthSessionCookie(headers, request, refreshed, env);
      } catch {
        return jsonResponse(503, {
          ok: false,
          error: "Unable to persist refreshed auth session.",
        });
      }
      return jsonResponse(
        200,
        {
          ok: true,
          session: toClientSessionPayload(refreshed),
          trace: {
            bootstrap_path: "sealed_cookie_refreshed",
            upstream_refresh_ms: upstreamRefreshMs,
          },
        },
        headers,
      );
    }

    if (response.status === 401) {
      const code = await readErrorCode(response);
      // Only clear the user's cookie on an explicitly invalid user session;
      // bridge secret drift (auth_bridge_unauthorized) or proxy 401s must preserve the cookie.
      if (code === "auth_session_invalid") {
        const headers = new Headers();
        appendClearAuthSessionCookie(headers, request, env);
        return jsonResponse(
          200,
          {
            ok: true,
            session: null,
            trace: {
              bootstrap_path: "cleared_invalid_session",
            },
          },
          headers,
        );
      }
      return jsonResponse(503, {
        ok: false,
        error: await readResponseError(response),
      });
    }

    return jsonResponse(503, {
      ok: false,
      error: await readResponseError(response),
    });
  } finally {
    clearTimeout(timeout);
  }
}

export async function handleAuthRefresh(request: Request, env: EdgeEnv): Promise<Response> {
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204 });
  }

  if (request.method !== "POST") {
    return jsonResponse(405, { ok: false, error: "Method not allowed." });
  }

  if (!isSameOriginPost(request)) {
    return jsonResponse(403, { ok: false, error: "Origin mismatch." });
  }

  const nowMs = Date.now();
  const nowSec = Math.floor(nowMs / 1000);
  const sealedResult = await readSealedAuthSession(request, env, nowMs);

  if (sealedResult.status === "misconfigured") {
    return jsonResponse(503, { ok: false, error: "Auth session secret is not configured." });
  }

  if (sealedResult.status !== "ok") {
    const headers = new Headers();
    appendClearAuthSessionCookie(headers, request, env);
    return jsonResponse(401, { ok: false, error: "Missing auth session." }, headers);
  }

  const current = sealedResult.session;
  const body = await readOptionalJsonBody(request);
  const forceRefresh = body?.force_refresh === true;

  if (!forceRefresh && current.exp > nowSec + REFRESH_FRESH_THRESHOLD_SEC) {
    return jsonResponse(200, {
      ok: true,
      session: toClientSessionPayload(current, nowMs),
    });
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), UPSTREAM_REFRESH_TIMEOUT_MS);
  try {
    let response: Response;
    try {
      response = await callAuthBridgeJson(
        "/runtime/auth_refresh_workos_token",
        {
          payload: { refresh_token: current.rt },
          signal: controller.signal,
        },
        env,
      );
    } catch (error) {
      return jsonResponse(503, {
        ok: false,
        error: error instanceof Error ? error.message : "Auth refresh is unavailable.",
      });
    }

    if (response.ok) {
      let payload: unknown = null;
      try {
        payload = await response.json();
      } catch {
        payload = null;
      }
      const refreshed = extractSealedSessionFromProviderPayload(payload, {
        fallback: current,
        nowMs: Date.now(),
      });
      if (!refreshed) {
        return jsonResponse(503, {
          ok: false,
          error: "Auth refresh returned an incomplete session.",
        });
      }
      const headers = new Headers();
      try {
        await appendSealedAuthSessionCookie(headers, request, refreshed, env);
      } catch {
        return jsonResponse(503, {
          ok: false,
          error: "Unable to persist refreshed auth session.",
        });
      }
      return jsonResponse(
        200,
        {
          ok: true,
          session: toClientSessionPayload(refreshed),
        },
        headers,
      );
    }

    if (response.status === 401) {
      const code = await readErrorCode(response);
      if (code === "auth_session_invalid") {
        const headers = new Headers();
        appendClearAuthSessionCookie(headers, request, env);
        return jsonResponse(401, { ok: false, error: await readResponseError(response) }, headers);
      }
      return jsonResponse(503, { ok: false, error: await readResponseError(response) });
    }

    return jsonResponse(503, {
      ok: false,
      error: await readResponseError(response),
    });
  } finally {
    clearTimeout(timeout);
  }
}

export async function handleAuthLogout(request: Request, env: EdgeEnv): Promise<Response> {
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204 });
  }

  if (request.method !== "POST") {
    return jsonResponse(405, { ok: false, error: "Method not allowed." });
  }

  if (!isSameOriginPost(request)) {
    return jsonResponse(403, { ok: false, error: "Origin mismatch." });
  }

  const sealedResult = await readSealedAuthSession(request, env);
  if (sealedResult.status === "misconfigured") {
    return jsonResponse(503, {
      ok: false,
      error: "logout_unconfirmed",
      message: "Sign out couldn't be confirmed. Try again.",
    });
  }

  const workosSessionId =
    sealedResult.status === "ok" || sealedResult.status === "expired"
      ? extractJwtSessionId(sealedResult.session?.at)
      : null;

  if (workosSessionId) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), UPSTREAM_LOGOUT_TIMEOUT_MS);
    try {
      const response = await callAuthBridgeJson(
        "/runtime/auth_revoke_workos_session",
        {
          payload: { session_id: workosSessionId },
          signal: controller.signal,
        },
        env,
      );
      const payload =
        response.ok || response.status === 401
          ? ((await response.json()) as Record<string, unknown>)
          : null;
      const sessionInvalid = response.status === 401 && payload?.code === "auth_session_invalid";
      const confirmedOk = response.ok && payload?.ok === true && payload?.revoked !== false;
      if (!sessionInvalid && !confirmedOk) throw new Error("logout_unconfirmed");
    } catch {
      return jsonResponse(503, {
        ok: false,
        error: "logout_unconfirmed",
        message: "Sign out couldn't be confirmed. Try again.",
      });
    } finally {
      clearTimeout(timeout);
    }
  }

  const headers = new Headers();
  appendClearAuthSessionCookie(headers, request, env);
  appendClearAuthFlowCookie(headers, request, env);
  return jsonResponse(200, { ok: true }, headers);
}
