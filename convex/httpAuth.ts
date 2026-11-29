import { internal } from "./_generated/api";

type RuntimeAuthBeginGoogleSignInInput = {
  redirect_to?: unknown;
  code_challenge?: unknown;
  code_challenge_method?: unknown;
  state?: unknown;
};

type RuntimeAuthPkceExchangeInput = {
  auth_code?: unknown;
  code_verifier?: unknown;
  redirect_to?: unknown;
};

type RuntimeAuthRefreshWorkosTokenInput = {
  refresh_token?: unknown;
};

type RuntimeAuthRevokeWorkosSessionInput = {
  session_id?: unknown;
};

type HttpRouteMethod = "GET" | "POST" | "DELETE" | "OPTIONS" | "PUT" | "PATCH";

type HttpRouterLike = {
  route: (config: {
    path: string;
    method: HttpRouteMethod;
    handler: any;
  }) => void;
};

type HttpActionLike = (handler: (ctx: unknown, req: Request) => Promise<Response>) => any;

type RegisterRuntimeAuthRoutesArgs = {
  http: HttpRouterLike;
  httpAction: HttpActionLike;
  buildCorsHeaders: (req: Request) => Headers;
  jsonResponse: (req: Request, status: number, payload: unknown) => Response;
  optionsResponse: (req: Request) => Response;
  parseOptionalString: (raw: unknown, maxLen: number) => string | null;
};

const DEFAULT_OAUTH_SCOPE = "openid profile email offline_access";
const WORKOS_AUTHORIZE_UPSTREAM_URL = "https://api.workos.com/user_management/authorize";
const WORKOS_AUTHENTICATE_UPSTREAM_URL = "https://api.workos.com/user_management/authenticate";
const WORKOS_REVOKE_SESSION_UPSTREAM_URL = "https://api.workos.com/user_management/sessions/revoke";
const WORKOS_REVOKE_TIMEOUT_MS = 4_000;

function readEnv(name: string): string {
  try {
    const value = (globalThis as any)?.process?.env?.[name];
    if (typeof value === "string" && value.trim()) return value.trim();
  } catch {
    // ignore
  }
  return "";
}

function resolveWorkOsApiKey(): string {
  return readEnv("ARX_WORKOS_API_KEY") || readEnv("WORKOS_API_KEY");
}

function isTerminalRefreshFailureStatus(status: number, bodyText: string): boolean {
  if (status !== 400 && status !== 401 && status !== 403) return false;
  const lower = bodyText.toLowerCase();
  return (
    lower.includes("invalid_grant") ||
    lower.includes("invalid_token") ||
    lower.includes("expired_token") ||
    lower.includes("session_revoked") ||
    lower.includes("revoked") ||
    lower.includes("not_found") ||
    lower.includes("refresh_token") ||
    lower.includes("session_expired") ||
    lower.includes("unauthorized")
  );
}

function resolveOAuthAuthorizeUrl(): string {
  return readEnv("ARX_AUTH_AUTHORIZE_URL");
}

function resolveOAuthTokenUrl(): string {
  return readEnv("ARX_AUTH_TOKEN_URL");
}

function resolveOAuthClientId(): string {
  return readEnv("ARX_AUTH_CLIENT_ID");
}

function resolveOAuthClientSecret(): string {
  return readEnv("ARX_AUTH_CLIENT_SECRET");
}

function resolveOAuthScope(): string {
  return readEnv("ARX_AUTH_SCOPE") || DEFAULT_OAUTH_SCOPE;
}

function resolveOAuthAudience(): string {
  return readEnv("ARX_AUTH_AUDIENCE");
}

function resolveAuthBridgeSecret(): string {
  return readEnv("ARX_AUTH_BRIDGE_SECRET");
}

function safeStringEquals(left: string, right: string): boolean {
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let index = 0; index < left.length; index += 1) {
    diff |= left.charCodeAt(index) ^ right.charCodeAt(index);
  }
  return diff === 0;
}

function hasValidAuthBridgeSecret(req: Request): boolean {
  const expected = resolveAuthBridgeSecret();
  const provided = String(req.headers.get("x-arx-auth-bridge-secret") ?? "").trim();
  return Boolean(expected && provided && safeStringEquals(expected, provided));
}

function isLikelyWorkOsAuthUrl(value: string): boolean {
  const raw = String(value ?? "").trim();
  if (!raw) return false;
  try {
    const parsed = new URL(raw);
    const host = parsed.hostname.trim().toLowerCase();
    const path = parsed.pathname.trim().toLowerCase();
    if (host === "api.workos.com" && path.startsWith("/user_management/")) return true;
    if (host.endsWith(".authkit.app")) return true;
    return false;
  } catch {
    return false;
  }
}

function isLikelyWorkOsAuthConfiguration(params: {
  authorizeUrl?: string;
  tokenUrl?: string;
  clientId?: string;
  issuer?: string;
  jwksUrl?: string;
}): boolean {
  const clientId = String(params.clientId ?? "").trim();
  if (!clientId.startsWith("client_")) return false;
  const candidates = [params.authorizeUrl, params.tokenUrl, params.issuer, params.jwksUrl];
  return candidates.some((value) => isLikelyWorkOsAuthUrl(String(value ?? "")));
}

function buildAuthFormHeaders(): Headers {
  const headers = new Headers();
  headers.set("Content-Type", "application/x-www-form-urlencoded");
  return headers;
}

function toAuthMisconfiguredResponse(
  req: Request,
  jsonResponse: RegisterRuntimeAuthRoutesArgs["jsonResponse"],
  message: string,
): Response {
  return jsonResponse(req, 503, {
    ok: false,
    code: "auth_verifier_misconfigured",
    error: "auth_verifier_misconfigured",
    message,
  });
}

function toAuthBridgeUnauthorizedResponse(
  req: Request,
  jsonResponse: RegisterRuntimeAuthRoutesArgs["jsonResponse"],
): Response {
  return jsonResponse(req, 401, {
    ok: false,
    code: "auth_bridge_unauthorized",
    error: "auth_bridge_unauthorized",
    message: "Auth bridge authorization is required.",
  });
}

async function proxyUpstreamResponse(params: {
  req: Request;
  upstream: Response;
  buildCorsHeaders: RegisterRuntimeAuthRoutesArgs["buildCorsHeaders"];
}): Promise<Response> {
  const headers = params.buildCorsHeaders(params.req);
  headers.set(
    "Content-Type",
    String(params.upstream.headers.get("content-type") ?? "application/json; charset=utf-8"),
  );
  const bodyText = await params.upstream.text();
  return new Response(bodyText, {
    status: params.upstream.status,
    headers,
  });
}

async function forwardAuthFormRequest(params: {
  req: Request;
  upstreamUrl: string;
  formData: URLSearchParams;
  buildCorsHeaders: RegisterRuntimeAuthRoutesArgs["buildCorsHeaders"];
  jsonResponse: RegisterRuntimeAuthRoutesArgs["jsonResponse"];
}): Promise<Response> {
  let upstreamUrl: URL;
  try {
    upstreamUrl = new URL(params.upstreamUrl);
  } catch {
    return toAuthMisconfiguredResponse(params.req, params.jsonResponse, "Auth upstream URL is invalid.");
  }

  let upstream: Response;
  try {
    upstream = await fetch(upstreamUrl.toString(), {
      method: "POST",
      headers: buildAuthFormHeaders(),
      body: params.formData.toString(),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return params.jsonResponse(params.req, 503, {
      ok: false,
      code: "auth_upstream_unavailable",
      error: "auth_upstream_unavailable",
      message: message || "Auth upstream is unavailable.",
    });
  }

  return await proxyUpstreamResponse({
    req: params.req,
    upstream,
    buildCorsHeaders: params.buildCorsHeaders,
  });
}

function decodeJwtSubFromToken(token: string): string | null {
  const parts = token.split(".");
  if (parts.length < 2) return null;
  try {
    const normalized = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = normalized.padEnd(normalized.length + ((4 - (normalized.length % 4)) % 4), "=");
    const parsed = JSON.parse(atob(padded)) as Record<string, unknown>;
    const sub = typeof parsed?.sub === "string" ? parsed.sub.trim() : "";
    return sub || null;
  } catch {
    return null;
  }
}

async function syncAuthenticatedActorOnPkceSignIn(ctx: any, bodyText: string): Promise<void> {
  if (!ctx || typeof ctx.runMutation !== "function") return;
  let parsed: Record<string, unknown> | null = null;
  try {
    const candidate = JSON.parse(bodyText) as unknown;
    if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
      parsed = candidate as Record<string, unknown>;
    }
  } catch {
    return;
  }
  if (!parsed) return;
  const accessToken =
    typeof parsed.access_token === "string"
      ? parsed.access_token.trim()
      : typeof parsed.accessToken === "string"
        ? parsed.accessToken.trim()
        : "";
  const rawUser =
    parsed.user && typeof parsed.user === "object" && !Array.isArray(parsed.user)
      ? (parsed.user as Record<string, unknown>)
      : null;
  const userId =
    typeof rawUser?.id === "string" ? rawUser.id.trim() : "";
  const jwtSub = accessToken ? decodeJwtSubFromToken(accessToken) : null;
  const authSubject = jwtSub || userId;
  if (!authSubject) return;
  if (jwtSub && userId && jwtSub !== userId) return;

  const email = typeof rawUser?.email === "string" ? rawUser.email.trim() : "";
  const emailVerified = Boolean(
    email && (rawUser?.email_verified === true || rawUser?.emailVerified === true),
  );
  const firstName =
    typeof rawUser?.first_name === "string"
      ? rawUser.first_name.trim()
      : typeof rawUser?.firstName === "string"
        ? rawUser.firstName.trim()
        : "";
  const lastName =
    typeof rawUser?.last_name === "string"
      ? rawUser.last_name.trim()
      : typeof rawUser?.lastName === "string"
        ? rawUser.lastName.trim()
        : "";
  const displayName =
    [firstName, lastName].filter(Boolean).join(" ").trim() ||
    (typeof rawUser?.name === "string" ? rawUser.name.trim() : "");
  const avatarUrl =
    typeof rawUser?.profile_picture_url === "string"
      ? rawUser.profile_picture_url.trim()
      : typeof rawUser?.profilePictureUrl === "string"
        ? rawUser.profilePictureUrl.trim()
        : "";

  const actor = (await ctx.runMutation(
    internal.authActor.ensureAuthenticatedActorByExplicitSubjectInternal as any,
    {
      authSubject,
      ...(email ? { email } : null),
      emailVerified,
      ...(emailVerified ? { emailVerificationSource: "oauth_provider" as const } : null),
      ...(displayName ? { displayName } : null),
      ...(avatarUrl ? { avatarUrl } : null),
      nowMs: Date.now(),
    },
  )) as { dbUserId?: any } | null;

  if (emailVerified && email && actor?.dbUserId) {
    // Paid for a community before signing in with this verified email: attach it now.
    await ctx.runMutation(
      internal.communityCheckoutBuyer.attachPaidCheckoutsForVerifiedEmailInternal,
      {
        userId: actor.dbUserId,
        email,
      },
    );
  }
}

export function registerRuntimeAuthRoutes(args: RegisterRuntimeAuthRoutesArgs): void {
  const { http, httpAction, buildCorsHeaders, jsonResponse, optionsResponse, parseOptionalString } = args;

  http.route({
    path: "/runtime/auth_begin_google_sign_in",
    method: "OPTIONS",
    handler: httpAction(async (_ctx, req) => optionsResponse(req)),
  });

  http.route({
    path: "/runtime/auth_exchange_pkce_code",
    method: "OPTIONS",
    handler: httpAction(async (_ctx, req) => optionsResponse(req)),
  });

  http.route({
    path: "/runtime/auth_begin_google_sign_in",
    method: "POST",
    handler: httpAction(async (_ctx, req) => {
      if (!hasValidAuthBridgeSecret(req)) {
        return toAuthBridgeUnauthorizedResponse(req, jsonResponse);
      }

      let input: RuntimeAuthBeginGoogleSignInInput;
      try {
        input = (await req.json()) as RuntimeAuthBeginGoogleSignInInput;
      } catch {
        return jsonResponse(req, 400, {
          ok: false,
          code: "invalid_request",
          error: "invalid_request",
          message: "Invalid JSON payload.",
        });
      }

      const authorizeUrlRaw = resolveOAuthAuthorizeUrl();
      const clientId = resolveOAuthClientId();
      const isWorkOsAuth = isLikelyWorkOsAuthConfiguration({
        authorizeUrl: authorizeUrlRaw,
        tokenUrl: resolveOAuthTokenUrl(),
        clientId,
        issuer: readEnv("ARX_AUTH_JWT_ISSUER"),
        jwksUrl: readEnv("ARX_AUTH_JWT_JWKS_URL"),
      });
      const redirectTo = parseOptionalString(input.redirect_to, 2048);
      const codeChallenge = parseOptionalString(input.code_challenge, 1024);
      const codeChallengeMethod = parseOptionalString(input.code_challenge_method, 64) || "S256";
      const state = parseOptionalString(input.state, 1024);
      if (!redirectTo || !codeChallenge) {
        return jsonResponse(req, 400, {
          ok: false,
          code: "invalid_request",
          error: "invalid_request",
          message: "redirect_to and code_challenge are required.",
        });
      }

      if (!authorizeUrlRaw) {
        return jsonResponse(req, 503, {
          ok: false,
          code: "auth_verifier_misconfigured",
          error: "auth_verifier_misconfigured",
          message: "Auth authorize URL is not configured.",
        });
      }
      if (!clientId) {
        return jsonResponse(req, 503, {
          ok: false,
          code: "auth_verifier_misconfigured",
          error: "auth_verifier_misconfigured",
          message: "Auth client id is not configured.",
        });
      }

      let authUrl: URL;
      try {
        authUrl = new URL(isWorkOsAuth ? WORKOS_AUTHORIZE_UPSTREAM_URL : authorizeUrlRaw);
      } catch {
        return jsonResponse(req, 503, {
          ok: false,
          code: "auth_verifier_misconfigured",
          error: "auth_verifier_misconfigured",
          message: "Auth authorize URL is invalid.",
        });
      }
      authUrl.searchParams.set("response_type", "code");
      authUrl.searchParams.set("client_id", clientId);
      authUrl.searchParams.set("redirect_uri", redirectTo);
      authUrl.searchParams.set("code_challenge", codeChallenge);
      authUrl.searchParams.set("code_challenge_method", codeChallengeMethod);
      if (isWorkOsAuth) {
        authUrl.searchParams.set("provider", "GoogleOAuth");
      } else {
        authUrl.searchParams.set("scope", resolveOAuthScope());
        const audience = resolveOAuthAudience();
        if (audience) authUrl.searchParams.set("audience", audience);
      }
      if (state) authUrl.searchParams.set("state", state);

      return jsonResponse(req, 200, {
        ok: true,
        auth_url: authUrl.toString(),
      });
    }),
  });

  http.route({
    path: "/runtime/auth_exchange_pkce_code",
    method: "POST",
    handler: httpAction(async (ctx, req) => {
      if (!hasValidAuthBridgeSecret(req)) {
        return toAuthBridgeUnauthorizedResponse(req, jsonResponse);
      }

      let input: RuntimeAuthPkceExchangeInput;
      try {
        input = (await req.json()) as RuntimeAuthPkceExchangeInput;
      } catch {
        return jsonResponse(req, 400, {
          ok: false,
          code: "invalid_request",
          error: "invalid_request",
          message: "Invalid JSON payload.",
        });
      }

      const authCode = parseOptionalString(input.auth_code, 2048);
      const codeVerifier = parseOptionalString(input.code_verifier, 2048);
      const redirectTo = parseOptionalString(input.redirect_to, 2048);
      if (!authCode || !codeVerifier) {
        return jsonResponse(req, 400, {
          ok: false,
          code: "invalid_request",
          error: "invalid_request",
          message: "auth_code and code_verifier are required.",
        });
      }
      const tokenUrlRaw = resolveOAuthTokenUrl();
      if (!tokenUrlRaw) {
        return jsonResponse(req, 503, {
          ok: false,
          code: "auth_verifier_misconfigured",
          error: "auth_verifier_misconfigured",
          message: "Auth token URL is not configured.",
        });
      }
      const clientId = resolveOAuthClientId();
      if (!clientId) {
        return jsonResponse(req, 503, {
          ok: false,
          code: "auth_verifier_misconfigured",
          error: "auth_verifier_misconfigured",
          message: "Auth client id is not configured.",
        });
      }
      const isWorkOsAuth = isLikelyWorkOsAuthConfiguration({
        authorizeUrl: resolveOAuthAuthorizeUrl(),
        tokenUrl: tokenUrlRaw,
        clientId,
        issuer: readEnv("ARX_AUTH_JWT_ISSUER"),
        jwksUrl: readEnv("ARX_AUTH_JWT_JWKS_URL"),
      });
      const form = new URLSearchParams();
      form.set("grant_type", "authorization_code");
      form.set("code", authCode);
      form.set("code_verifier", codeVerifier);
      form.set("client_id", clientId);
      if (redirectTo) form.set("redirect_uri", redirectTo);
      if (!isWorkOsAuth) {
        const clientSecret = resolveOAuthClientSecret();
        if (clientSecret) form.set("client_secret", clientSecret);
        const audience = resolveOAuthAudience();
        if (audience) form.set("audience", audience);
      }

      const proxied = await forwardAuthFormRequest({
        req,
        upstreamUrl: isWorkOsAuth ? WORKOS_AUTHENTICATE_UPSTREAM_URL : tokenUrlRaw,
        formData: form,
        buildCorsHeaders,
        jsonResponse,
      });
      if (proxied.ok) {
        const bodyText = await proxied.clone().text().catch(() => "");
        await syncAuthenticatedActorOnPkceSignIn(ctx, bodyText);
      }
      return proxied;
    }),
  });

  // Stateless refresh proxy: exchanges a refresh token with WorkOS directly without
  // touching Convex database tables (WorkOS provides a 30s replay grace window for
  // concurrent multi-tab refreshes).
  http.route({
    path: "/runtime/auth_refresh_workos_token",
    method: "OPTIONS",
    handler: httpAction(async (_ctx, req) => optionsResponse(req)),
  });

  http.route({
    path: "/runtime/auth_refresh_workos_token",
    method: "POST",
    handler: httpAction(async (_ctx, req) => {
      if (!hasValidAuthBridgeSecret(req)) {
        return toAuthBridgeUnauthorizedResponse(req, jsonResponse);
      }

      let input: RuntimeAuthRefreshWorkosTokenInput;
      try {
        input = (await req.json()) as RuntimeAuthRefreshWorkosTokenInput;
      } catch {
        return jsonResponse(req, 400, {
          ok: false,
          code: "invalid_request",
          error: "invalid_request",
          message: "Invalid JSON payload.",
        });
      }

      const refreshToken = parseOptionalString(input.refresh_token, 4096);
      if (!refreshToken) {
        return jsonResponse(req, 401, {
          ok: false,
          code: "auth_session_invalid",
          error: "auth_session_invalid",
          message: "Refresh token is required.",
        });
      }

      const tokenUrlRaw = resolveOAuthTokenUrl();
      const clientId = resolveOAuthClientId();
      if (!tokenUrlRaw || !clientId) {
        return toAuthMisconfiguredResponse(
          req,
          jsonResponse,
          "Auth refresh configuration is incomplete.",
        );
      }

      const isWorkOsAuth = isLikelyWorkOsAuthConfiguration({
        authorizeUrl: resolveOAuthAuthorizeUrl(),
        tokenUrl: tokenUrlRaw,
        clientId,
        issuer: readEnv("ARX_AUTH_JWT_ISSUER"),
        jwksUrl: readEnv("ARX_AUTH_JWT_JWKS_URL"),
      });

      const form = new URLSearchParams();
      form.set("grant_type", "refresh_token");
      form.set("refresh_token", refreshToken);
      form.set("client_id", clientId);
      if (isWorkOsAuth) {
        const scope = resolveOAuthScope();
        if (scope) form.set("scope", scope);
      } else {
        const clientSecret = resolveOAuthClientSecret();
        if (clientSecret) form.set("client_secret", clientSecret);
        const audience = resolveOAuthAudience();
        if (audience) form.set("audience", audience);
      }

      let upstream: Response;
      try {
        upstream = await fetch(
          isWorkOsAuth ? WORKOS_AUTHENTICATE_UPSTREAM_URL : tokenUrlRaw,
          {
            method: "POST",
            headers: buildAuthFormHeaders(),
            body: form.toString(),
          },
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return jsonResponse(req, 503, {
          ok: false,
          code: "auth_upstream_unavailable",
          error: "auth_upstream_unavailable",
          message: message || "Unable to reach upstream auth provider.",
        });
      }

      if (upstream.ok) {
        return await proxyUpstreamResponse({ req, upstream, buildCorsHeaders });
      }

      const bodyText = (await upstream.text().catch(() => "")).trim();
      if (isTerminalRefreshFailureStatus(upstream.status, bodyText)) {
        return jsonResponse(req, 401, {
          ok: false,
          code: "auth_session_invalid",
          error: "auth_session_invalid",
          message: bodyText || "Auth session is no longer valid.",
        });
      }

      return jsonResponse(req, 503, {
        ok: false,
        code: "auth_upstream_unavailable",
        error: "auth_upstream_unavailable",
        message: bodyText || `Upstream auth refresh failed (${upstream.status}).`,
      });
    }),
  });

  // Stateless session revocation: revokes the upstream WorkOS session by `sid`
  // when logging out, without maintaining a local Convex session table.
  http.route({
    path: "/runtime/auth_revoke_workos_session",
    method: "OPTIONS",
    handler: httpAction(async (_ctx, req) => optionsResponse(req)),
  });

  http.route({
    path: "/runtime/auth_revoke_workos_session",
    method: "POST",
    handler: httpAction(async (_ctx, req) => {
      if (!hasValidAuthBridgeSecret(req)) {
        return toAuthBridgeUnauthorizedResponse(req, jsonResponse);
      }

      let input: RuntimeAuthRevokeWorkosSessionInput;
      try {
        input = (await req.json()) as RuntimeAuthRevokeWorkosSessionInput;
      } catch {
        return jsonResponse(req, 400, {
          ok: false,
          code: "invalid_request",
          error: "invalid_request",
          message: "Invalid JSON payload.",
        });
      }

      const sessionId = parseOptionalString(input.session_id, 512);
      if (!sessionId) {
        return jsonResponse(req, 200, { ok: true, revoked: false });
      }

      const apiKey = resolveWorkOsApiKey();
      if (!apiKey) {
        return jsonResponse(req, 200, { ok: true, revoked: false });
      }

      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), WORKOS_REVOKE_TIMEOUT_MS);
      try {
        const upstream = await fetch(WORKOS_REVOKE_SESSION_UPSTREAM_URL, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${apiKey}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ session_id: sessionId }),
          signal: controller.signal,
        });
        if (upstream.ok || upstream.status === 404) {
          return jsonResponse(req, 200, { ok: true, revoked: true });
        }
        if (upstream.status === 400 || upstream.status === 422) {
          return jsonResponse(req, 401, {
            ok: false,
            code: "auth_session_invalid",
            error: "auth_session_invalid",
            message: "Upstream session is already invalid.",
          });
        }
        return jsonResponse(req, 503, {
          ok: false,
          code: "logout_unconfirmed",
          error: "logout_unconfirmed",
          message: `Upstream session revocation failed (${upstream.status}).`,
        });
      } catch {
        return jsonResponse(req, 503, {
          ok: false,
          code: "logout_unconfirmed",
          error: "logout_unconfirmed",
          message: "Upstream session revocation timed out or failed.",
        });
      } finally {
        clearTimeout(timeout);
      }
    }),
  });
}
