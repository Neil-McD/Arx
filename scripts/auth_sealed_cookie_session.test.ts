// @vitest-environment node
import { afterEach, describe, expect, test, vi } from "vitest";
import sessionHandler from "../api/auth/session.js";
import refreshHandler from "../api/auth/refresh.js";
import callbackHandler from "../api/auth/google/callback.js";
import {
  extractJwtSessionId,
  extractSealedSessionFromProviderPayload,
  sealAuthSession,
  setAuthFlowCookie,
  unsealAuthSession,
} from "../api/auth/_cookies.js";
import { registerRuntimeAuthRoutes } from "../convex/httpAuth";

function encodeJwt(payload: Record<string, unknown>): string {
  const b64 = (obj: unknown) =>
    Buffer.from(JSON.stringify(obj), "utf8")
      .toString("base64")
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/g, "");
  return `${b64({ alg: "RS256", typ: "JWT" })}.${b64(payload)}.signature`;
}

function makeRes() {
  const headers = new Map<string, unknown>();
  let rawBody = "";
  const res = {
    statusCode: 0,
    setHeader: (name: string, value: unknown) => {
      headers.set(name, value);
    },
    getHeader: (name: string) => headers.get(name),
    end: (value?: string) => {
      rawBody = value ?? "";
    },
  };
  return {
    res,
    headers,
    json: () => (rawBody ? JSON.parse(rawBody) : null),
  };
}

function setupEnv() {
  vi.stubEnv("VITE_CONVEX_SITE_URL", "https://synthetic.convex.site");
  vi.stubEnv("ARX_AUTH_BRIDGE_SECRET", "super-strong-synthetic-bridge-secret-32-chars");
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("stateless AES-256-GCM sealed auth session cookie", () => {
  test("seals, unseals, rejects tampering/wrong secret/legacy opaque cookies, and stays under 4KB", () => {
    setupEnv();
    const nowMs = 1_800_000_000_000;
    const expSec = Math.floor(nowMs / 1000) + 300;
    const accessToken = encodeJwt({
      sub: "user_01SEAL",
      sid: "session_01SEAL",
      email: "founder@polynet.ai",
      exp: expSec,
    });
    const session = extractSealedSessionFromProviderPayload(
      {
        access_token: accessToken,
        refresh_token: "rt_secret_value_123",
        user: { id: "user_01SEAL", email: "founder@polynet.ai", first_name: "Ada", last_name: "Lovelace" },
      },
      { nowMs },
    );
    expect(session).not.toBeNull();
    expect(extractJwtSessionId(session!.at)).toBe("session_01SEAL");

    const sealed = sealAuthSession(session!);
    expect(sealed.startsWith("v2.")).toBe(true);
    expect(Buffer.byteLength(sealed, "utf8")).toBeLessThan(3_500);
    // Sealed cookie must not expose raw refresh token or access token in plaintext.
    expect(sealed).not.toContain("rt_secret_value_123");
    expect(sealed).not.toContain("founder@polynet.ai");

    const ok = unsealAuthSession(sealed, nowMs + 1_000);
    expect(ok.status).toBe("ok");
    if (ok.status === "ok") {
      expect(ok.session.u).toEqual({
        id: "user_01SEAL",
        email: "founder@polynet.ai",
        displayName: "Ada Lovelace",
      });
    }

    // Tampering fails closed.
    const tampered = `${sealed.slice(0, -4)}AAAA`;
    expect(unsealAuthSession(tampered, nowMs + 1_000)).toEqual({ status: "legacy_or_invalid" });

    // Legacy opaque session id fails closed cleanly so user re-signs in once.
    expect(unsealAuthSession("arx_sess_legacy_opaque_id", nowMs)).toEqual({
      status: "legacy_or_invalid",
      rawValue: "arx_sess_legacy_opaque_id",
    });

    // Wrong secret fails closed.
    vi.stubEnv("ARX_AUTH_BRIDGE_SECRET", "a-completely-different-secret-value-999");
    expect(unsealAuthSession(sealed, nowMs + 1_000)).toEqual({ status: "legacy_or_invalid" });

    // Missing secret returns misconfigured (never legacy_or_invalid) so cookies aren't wiped!
    vi.stubEnv("ARX_AUTH_BRIDGE_SECRET", "");
    expect(unsealAuthSession(sealed, nowMs + 1_000)).toEqual({ status: "misconfigured" });
  });

  test("enforces 30-day idle expiry and 90-day absolute expiry while retaining session for logout revocation", () => {
    setupEnv();
    const dayMs = 24 * 60 * 60 * 1000;
    const createdAt = 1_800_000_000_000;
    const base = {
      v: 2,
      at: encodeJwt({ sub: "user_exp", sid: "session_exp", exp: Math.floor(createdAt / 1000) + 300 }),
      rt: "rt_exp",
      exp: Math.floor(createdAt / 1000) + 300,
      u: { id: "user_exp" },
      ca: createdAt,
      lu: createdAt,
    };

    const sealed = sealAuthSession(base);
    expect(unsealAuthSession(sealed, createdAt + 29 * dayMs).status).toBe("ok");
    expect(unsealAuthSession(sealed, createdAt + 31 * dayMs)).toMatchObject({
      status: "expired",
      reason: "idle_expired",
      session: { u: { id: "user_exp" } },
    });

    // Even if last-used is recent, 90-day absolute lifetime fails closed.
    const oldSession = sealAuthSession({ ...base, lu: createdAt + 89 * dayMs });
    expect(unsealAuthSession(oldSession, createdAt + 91 * dayMs)).toMatchObject({
      status: "expired",
      reason: "absolute_expired",
      session: { u: { id: "user_exp" } },
    });
  });

  test("GET /api/auth/session serves fresh sealed cookies with zero network calls and refreshes near expiry", async () => {
    setupEnv();
    const nowMs = Date.now();
    const nowSec = Math.floor(nowMs / 1000);
    const freshCookie = sealAuthSession({
      v: 2,
      at: encodeJwt({ sub: "user_fresh", exp: nowSec + 240 }),
      rt: "rt_1",
      exp: nowSec + 240,
      u: { id: "user_fresh", email: "fresh@polynet.ai" },
      ca: nowMs,
      lu: nowMs,
    });

    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const freshReply = makeRes();
    await sessionHandler(
      {
        method: "GET",
        headers: { host: "localhost", "x-forwarded-proto": "http", origin: "http://localhost", cookie: `arx-auth-session=${freshCookie}` },
      },
      freshReply.res,
    );
    expect(freshReply.res.statusCode).toBe(200);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(freshReply.json()?.session?.access_token).toBeTruthy();
    expect(freshReply.json()?.session?.refresh_token).toBeUndefined();
    expect(freshReply.json()?.trace?.bootstrap_path).toBe("sealed_cookie_fresh");

    // Near-expiry token (<60s left) calls stateless WorkOS refresh and re-seals cookie.
    const nearExpiryCookie = sealAuthSession({
      v: 2,
      at: encodeJwt({ sub: "user_fresh", exp: nowSec + 20 }),
      rt: "rt_old",
      exp: nowSec + 20,
      u: { id: "user_fresh" },
      ca: nowMs,
      lu: nowMs,
    });
    const nextToken = encodeJwt({ sub: "user_fresh", exp: nowSec + 300 });
    fetchSpy.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          access_token: nextToken,
          refresh_token: "rt_new",
          user: { id: "user_fresh", email: "fresh@polynet.ai" },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    const refreshedReply = makeRes();
    await sessionHandler(
      {
        method: "GET",
        headers: { host: "localhost", "x-forwarded-proto": "http", origin: "http://localhost", cookie: `arx-auth-session=${nearExpiryCookie}` },
      },
      refreshedReply.res,
    );
    expect(refreshedReply.res.statusCode).toBe(200);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(String(fetchSpy.mock.calls[0]?.[0])).toContain("/runtime/auth_refresh_workos_token");
    expect(refreshedReply.json()?.session?.access_token).toBe(nextToken);
    expect(String(refreshedReply.headers.get("Set-Cookie"))).toContain("arx-auth-session=v2.");
  });

  test("POST /api/auth/refresh skips upstream call when fresh and non-forced, forces on force_refresh, and preserves cookie on 503", async () => {
    setupEnv();
    const nowMs = Date.now();
    const nowSec = Math.floor(nowMs / 1000);
    const freshCookie = sealAuthSession({
      v: 2,
      at: encodeJwt({ sub: "user_ref", exp: nowSec + 250 }),
      rt: "rt_a",
      exp: nowSec + 250,
      u: { id: "user_ref" },
      ca: nowMs,
      lu: nowMs,
    });

    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const routineReply = makeRes();
    await refreshHandler(
      {
        method: "POST",
        headers: { host: "localhost", "x-forwarded-proto": "http", origin: "http://localhost", cookie: `arx-auth-session=${freshCookie}` },
        body: JSON.stringify({}),
      },
      routineReply.res,
    );
    expect(routineReply.res.statusCode).toBe(200);
    expect(fetchSpy).not.toHaveBeenCalled();

    // Transient 503 on forced refresh keeps the cookie intact.
    fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify({ error: "upstream_503" }), { status: 503 }));
    const transientReply = makeRes();
    await refreshHandler(
      {
        method: "POST",
        headers: { host: "localhost", "x-forwarded-proto": "http", origin: "http://localhost", cookie: `arx-auth-session=${freshCookie}` },
        body: JSON.stringify({ force_refresh: true }),
      },
      transientReply.res,
    );
    expect(transientReply.res.statusCode).toBe(503);
    expect(transientReply.headers.has("Set-Cookie")).toBe(false);

    // Bridge-secret 401 (auth_bridge_unauthorized) MUST preserve the cookie and return 503!
    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify({ code: "auth_bridge_unauthorized", error: "auth_bridge_unauthorized" }), {
        status: 401,
      }),
    );
    const bridgeUnauthReply = makeRes();
    await refreshHandler(
      {
        method: "POST",
        headers: { host: "localhost", "x-forwarded-proto": "http", origin: "http://localhost", cookie: `arx-auth-session=${freshCookie}` },
        body: JSON.stringify({ force_refresh: true }),
      },
      bridgeUnauthReply.res,
    );
    expect(bridgeUnauthReply.res.statusCode).toBe(503);
    expect(bridgeUnauthReply.headers.has("Set-Cookie")).toBe(false);

    // Terminal 401 auth_session_invalid clears cookie.
    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify({ code: "auth_session_invalid", error: "auth_session_invalid" }), {
        status: 401,
      }),
    );
    const terminalReply = makeRes();
    await refreshHandler(
      {
        method: "POST",
        headers: { host: "localhost", "x-forwarded-proto": "http", origin: "http://localhost", cookie: `arx-auth-session=${freshCookie}` },
        body: JSON.stringify({ force_refresh: true }),
      },
      terminalReply.res,
    );
    expect(terminalReply.res.statusCode).toBe(401);
    expect(String(terminalReply.headers.get("Set-Cookie"))).toContain("Max-Age=0");
  });

  test("GET /api/auth/google/callback seals cookie directly without any Convex DB session-create call", async () => {
    setupEnv();
    const nowSec = Math.floor(Date.now() / 1000);
    const flowRes = makeRes();
    const reqBase = { headers: { host: "localhost", "x-forwarded-proto": "http" } };
    setAuthFlowCookie(flowRes.res, reqBase, {
      state: "state_xyz",
      codeVerifier: "verifier_xyz",
      redirectTo: "http://localhost/api/auth/google/callback",
      returnTo: "/discover",
    });
    const flowCookieHeader = String(flowRes.headers.get("Set-Cookie")).split(";")[0];

    const accessToken = encodeJwt({ sub: "user_cb", sid: "session_cb", exp: nowSec + 300 });
    const fetchSpy = vi.fn(async () =>
      new Response(
        JSON.stringify({
          access_token: accessToken,
          refresh_token: "rt_cb",
          user: { id: "user_cb", email: "cb@polynet.ai" },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetchSpy);

    const cbRes = makeRes();
    await callbackHandler(
      {
        method: "GET",
        headers: { host: "localhost", "x-forwarded-proto": "http", cookie: flowCookieHeader },
        query: { code: "code_123", state: "state_xyz" },
      },
      cbRes.res,
    );
    expect(cbRes.res.statusCode).toBe(302);
    expect(cbRes.headers.get("Location")).toBe("http://localhost/discover");
    // Only ONE upstream call (PKCE exchange) — zero auth_bridge_session_create calls!
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(String(fetchSpy.mock.calls[0]?.[0])).toContain("/runtime/auth_exchange_pkce_code");
    const setCookies = cbRes.headers.get("Set-Cookie") as string[];
    expect(setCookies.some((c) => c.startsWith("arx-auth-session=v2."))).toBe(true);
  });

  test("Convex stateless auth routes fail closed without bridge secret and classify terminal vs transient errors", async () => {
    vi.stubEnv("ARX_AUTH_BRIDGE_SECRET", "bridge-secret-123");
    vi.stubEnv("ARX_AUTH_CLIENT_ID", "client_01TEST");
    vi.stubEnv("ARX_AUTH_AUTHORIZE_URL", "https://api.workos.com/user_management/authorize");
    vi.stubEnv("ARX_AUTH_TOKEN_URL", "https://api.workos.com/user_management/authenticate");
    vi.stubEnv("ARX_WORKOS_API_KEY", "sk_test_123");

    const routes = new Map<string, (ctx: unknown, req: Request) => Promise<Response>>();
    registerRuntimeAuthRoutes({
      http: {
        route: ({ path, method, handler }) => {
          routes.set(`${method} ${path}`, handler);
        },
      },
      httpAction: (handler) => handler,
      buildCorsHeaders: () => new Headers(),
      jsonResponse: (_req, status, payload) =>
        new Response(JSON.stringify(payload), { status, headers: { "Content-Type": "application/json" } }),
      optionsResponse: () => new Response(null, { status: 204 }),
      parseOptionalString: (raw) => (typeof raw === "string" && raw.trim() ? raw.trim() : null),
    });

    const refreshRoute = routes.get("POST /runtime/auth_refresh_workos_token")!;
    const revokeRoute = routes.get("POST /runtime/auth_revoke_workos_session")!;
    expect(refreshRoute).toBeDefined();
    expect(revokeRoute).toBeDefined();

    // Missing bridge secret fails closed (401).
    const unauth = await refreshRoute(
      {},
      new Request("https://synthetic.convex.site/runtime/auth_refresh_workos_token", {
        method: "POST",
        body: JSON.stringify({ refresh_token: "rt_1" }),
      }),
    );
    expect(unauth.status).toBe(401);

    // Terminal invalid_grant from WorkOS maps to 401 auth_session_invalid.
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 })),
    );
    const invalidGrant = await refreshRoute(
      {},
      new Request("https://synthetic.convex.site/runtime/auth_refresh_workos_token", {
        method: "POST",
        headers: { "X-Arx-Auth-Bridge-Secret": "bridge-secret-123" },
        body: JSON.stringify({ refresh_token: "rt_spent" }),
      }),
    );
    expect(invalidGrant.status).toBe(401);
    expect((await invalidGrant.json()).code).toBe("auth_session_invalid");

    // Revoke returns 200 on WorkOS 200/404 and 503 on WorkOS 500.
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 204 })));
    const revokedOk = await revokeRoute(
      {},
      new Request("https://synthetic.convex.site/runtime/auth_revoke_workos_session", {
        method: "POST",
        headers: { "X-Arx-Auth-Bridge-Secret": "bridge-secret-123" },
        body: JSON.stringify({ session_id: "session_01ABC" }),
      }),
    );
    expect(revokedOk.status).toBe(200);
    expect((await revokedOk.json()).ok).toBe(true);

    vi.stubGlobal("fetch", vi.fn(async () => new Response("server error", { status: 500 })));
    const revokedFail = await revokeRoute(
      {},
      new Request("https://synthetic.convex.site/runtime/auth_revoke_workos_session", {
        method: "POST",
        headers: { "X-Arx-Auth-Bridge-Secret": "bridge-secret-123" },
        body: JSON.stringify({ session_id: "session_01ABC" }),
      }),
    );
    expect(revokedFail.status).toBe(503);
    expect((await revokedFail.json()).code).toBe("logout_unconfirmed");

    // Missing WorkOS API key MUST fail closed (503 logout_unconfirmed), never falsely confirm logout!
    vi.stubEnv("ARX_WORKOS_API_KEY", "");
    vi.stubEnv("WORKOS_API_KEY", "");
    const missingKey = await revokeRoute(
      {},
      new Request("https://synthetic.convex.site/runtime/auth_revoke_workos_session", {
        method: "POST",
        headers: { "X-Arx-Auth-Bridge-Secret": "bridge-secret-123" },
        body: JSON.stringify({ session_id: "session_01ABC" }),
      }),
    );
    expect(missingKey.status).toBe(503);
    expect((await missingKey.json()).error).toBe("logout_unconfirmed");

    // Non-session 401/400 errors (invalid_client, WAF HTML) stay transient 503 instead of 401!
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ error: "invalid_client", error_description: "Unauthorized client" }), { status: 401 })),
    );
    const invalidClient = await refreshRoute(
      {},
      new Request("https://synthetic.convex.site/runtime/auth_refresh_workos_token", {
        method: "POST",
        headers: { "X-Arx-Auth-Bridge-Secret": "bridge-secret-123" },
        body: JSON.stringify({ refresh_token: "rt_valid" }),
      }),
    );
    expect(invalidClient.status).toBe(503);
  });
});
