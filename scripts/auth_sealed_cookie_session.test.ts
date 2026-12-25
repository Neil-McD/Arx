// @vitest-environment node
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  handleAuthRefresh,
  handleAuthSession,
  handleGoogleAuthCallback,
  handleGoogleAuthStart,
} from "../workers/polynet-edge/src/authRoutes";
import {
  appendAuthFlowCookie,
  extractJwtSessionId,
  extractSealedSessionFromProviderPayload,
  sealAuthSession,
  unsealAuthSession,
} from "../workers/polynet-edge/src/cookies";
import type { EdgeEnv } from "../workers/polynet-edge/src/env";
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

function getSetCookies(res: Response): string[] {
  const headers = res.headers as Headers & { getSetCookie?: () => string[] };
  if (typeof headers.getSetCookie === "function") return headers.getSetCookie();
  const single = res.headers.get("set-cookie");
  return single ? [single] : [];
}

const baseEnv: EdgeEnv = {
  VITE_CONVEX_SITE_URL: "https://synthetic.convex.site",
  ARX_AUTH_BRIDGE_SECRET: "super-strong-synthetic-bridge-secret-32-chars",
};

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("stateless AES-256-GCM sealed auth session cookie", () => {
  test("seals, unseals, rejects tampering/wrong secret/legacy opaque cookies, and stays under 4KB", async () => {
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

    const sealed = await sealAuthSession(session!, baseEnv);
    expect(sealed.startsWith("v2.")).toBe(true);
    expect(Buffer.byteLength(sealed, "utf8")).toBeLessThan(3_500);
    expect(sealed).not.toContain("rt_secret_value_123");
    expect(sealed).not.toContain("founder@polynet.ai");

    const ok = await unsealAuthSession(sealed, baseEnv, nowMs + 1_000);
    expect(ok.status).toBe("ok");
    if (ok.status === "ok") {
      expect(ok.session.u).toEqual({
        id: "user_01SEAL",
        email: "founder@polynet.ai",
        displayName: "Ada Lovelace",
      });
    }

    // Tampering fails closed.
    const parts = sealed.split(".");
    const ct = parts[3]!;
    const tampered = `${parts[0]}.${parts[1]}.${parts[2]}.${ct.startsWith("A") ? "B" : "A"}${ct.slice(1)}`;
    expect(await unsealAuthSession(tampered, baseEnv, nowMs + 1_000)).toEqual({
      status: "legacy_or_invalid",
    });

    // Legacy opaque session id fails closed cleanly so user re-signs in once.
    expect(await unsealAuthSession("arx_sess_legacy_opaque_id", baseEnv, nowMs)).toEqual({
      status: "legacy_or_invalid",
    });

    // Wrong secret fails closed.
    expect(
      await unsealAuthSession(
        sealed,
        { ...baseEnv, ARX_AUTH_BRIDGE_SECRET: "a-completely-different-secret-value-999" },
        nowMs + 1_000,
      ),
    ).toEqual({ status: "legacy_or_invalid" });

    // Missing secret returns misconfigured (never legacy_or_invalid) so cookies aren't wiped!
    expect(
      await unsealAuthSession(sealed, { ...baseEnv, ARX_AUTH_BRIDGE_SECRET: "" }, nowMs + 1_000),
    ).toEqual({ status: "misconfigured" });
  });

  test("enforces 30-day idle expiry and 90-day absolute expiry while retaining session for logout revocation", async () => {
    const dayMs = 24 * 60 * 60 * 1000;
    const createdAt = 1_800_000_000_000;
    const base = {
      v: 2 as const,
      at: encodeJwt({ sub: "user_exp", sid: "session_exp", exp: Math.floor(createdAt / 1000) + 300 }),
      rt: "rt_exp",
      exp: Math.floor(createdAt / 1000) + 300,
      u: { id: "user_exp" },
      ca: createdAt,
      lu: createdAt,
    };

    const sealed = await sealAuthSession(base, baseEnv);
    expect((await unsealAuthSession(sealed, baseEnv, createdAt + 29 * dayMs)).status).toBe("ok");
    expect(await unsealAuthSession(sealed, baseEnv, createdAt + 31 * dayMs)).toMatchObject({
      status: "expired",
      reason: "idle_expired",
      session: { u: { id: "user_exp" } },
    });

    // Even if last-used is recent, 90-day absolute lifetime fails closed.
    const oldSession = await sealAuthSession({ ...base, lu: createdAt + 89 * dayMs }, baseEnv);
    expect(await unsealAuthSession(oldSession, baseEnv, createdAt + 91 * dayMs)).toMatchObject({
      status: "expired",
      reason: "absolute_expired",
      session: { u: { id: "user_exp" } },
    });
  });

  test("GET /api/auth/session serves fresh sealed cookies with zero network calls and refreshes near expiry", async () => {
    const nowMs = Date.now();
    const nowSec = Math.floor(nowMs / 1000);
    const freshCookie = await sealAuthSession(
      {
        v: 2,
        at: encodeJwt({ sub: "user_fresh", exp: nowSec + 240 }),
        rt: "rt_1",
        exp: nowSec + 240,
        u: { id: "user_fresh", email: "fresh@polynet.ai" },
        ca: nowMs,
        lu: nowMs,
      },
      baseEnv,
    );

    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const freshReply = await handleAuthSession(
      new Request("http://localhost/api/auth/session", {
        method: "GET",
        headers: { origin: "http://localhost", cookie: `arx-auth-session=${freshCookie}` },
      }),
      baseEnv,
    );
    expect(freshReply.status).toBe(200);
    expect(fetchSpy).not.toHaveBeenCalled();
    const freshJson = (await freshReply.json()) as any;
    expect(freshJson?.session?.access_token).toBeTruthy();
    expect(freshJson?.session?.refresh_token).toBeUndefined();
    expect(freshJson?.trace?.bootstrap_path).toBe("sealed_cookie_fresh");

    // Near-expiry token (<60s left) calls stateless WorkOS refresh and re-seals cookie.
    const nearExpiryCookie = await sealAuthSession(
      {
        v: 2,
        at: encodeJwt({ sub: "user_fresh", exp: nowSec + 20 }),
        rt: "rt_old",
        exp: nowSec + 20,
        u: { id: "user_fresh" },
        ca: nowMs,
        lu: nowMs,
      },
      baseEnv,
    );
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
    const refreshedReply = await handleAuthSession(
      new Request("http://localhost/api/auth/session", {
        method: "GET",
        headers: { origin: "http://localhost", cookie: `arx-auth-session=${nearExpiryCookie}` },
      }),
      baseEnv,
    );
    expect(refreshedReply.status).toBe(200);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(String(fetchSpy.mock.calls[0]?.[0])).toContain("/runtime/auth_refresh_workos_token");
    expect(((await refreshedReply.json()) as any)?.session?.access_token).toBe(nextToken);
    expect(String(refreshedReply.headers.get("set-cookie"))).toContain("arx-auth-session=v2.");
  });

  test("POST /api/auth/refresh skips upstream call when fresh and non-forced, forces on force_refresh, and preserves cookie on 503", async () => {
    const nowMs = Date.now();
    const nowSec = Math.floor(nowMs / 1000);
    const freshCookie = await sealAuthSession(
      {
        v: 2,
        at: encodeJwt({ sub: "user_ref", exp: nowSec + 250 }),
        rt: "rt_a",
        exp: nowSec + 250,
        u: { id: "user_ref" },
        ca: nowMs,
        lu: nowMs,
      },
      baseEnv,
    );

    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const routineReply = await handleAuthRefresh(
      new Request("http://localhost/api/auth/refresh", {
        method: "POST",
        headers: { origin: "http://localhost", cookie: `arx-auth-session=${freshCookie}` },
        body: JSON.stringify({}),
      }),
      baseEnv,
    );
    expect(routineReply.status).toBe(200);
    expect(fetchSpy).not.toHaveBeenCalled();

    // Transient 503 on forced refresh keeps the cookie intact.
    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: "upstream_503" }), { status: 503 }),
    );
    const transientReply = await handleAuthRefresh(
      new Request("http://localhost/api/auth/refresh", {
        method: "POST",
        headers: { origin: "http://localhost", cookie: `arx-auth-session=${freshCookie}` },
        body: JSON.stringify({ force_refresh: true }),
      }),
      baseEnv,
    );
    expect(transientReply.status).toBe(503);
    expect(transientReply.headers.has("set-cookie")).toBe(false);

    // Bridge-secret 401 (auth_bridge_unauthorized) MUST preserve the cookie and return 503!
    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify({ code: "auth_bridge_unauthorized", error: "auth_bridge_unauthorized" }), {
        status: 401,
      }),
    );
    const bridgeUnauthReply = await handleAuthRefresh(
      new Request("http://localhost/api/auth/refresh", {
        method: "POST",
        headers: { origin: "http://localhost", cookie: `arx-auth-session=${freshCookie}` },
        body: JSON.stringify({ force_refresh: true }),
      }),
      baseEnv,
    );
    expect(bridgeUnauthReply.status).toBe(503);
    expect(bridgeUnauthReply.headers.has("set-cookie")).toBe(false);

    // Terminal 401 auth_session_invalid clears cookie.
    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify({ code: "auth_session_invalid", error: "auth_session_invalid" }), {
        status: 401,
      }),
    );
    const terminalReply = await handleAuthRefresh(
      new Request("http://localhost/api/auth/refresh", {
        method: "POST",
        headers: { origin: "http://localhost", cookie: `arx-auth-session=${freshCookie}` },
        body: JSON.stringify({ force_refresh: true }),
      }),
      baseEnv,
    );
    expect(terminalReply.status).toBe(401);
    expect(String(terminalReply.headers.get("set-cookie"))).toContain("Max-Age=0");
  });

  test("GET /api/auth/google/callback seals cookie directly without any Convex DB session-create call", async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const flowHeaders = new Headers();
    const reqBase = new Request("http://localhost/api/auth/google/start");
    await appendAuthFlowCookie(
      flowHeaders,
      reqBase,
      {
        state: "state_xyz",
        codeVerifier: "verifier_xyz",
        redirectTo: "http://localhost/api/auth/google/callback",
        returnTo: "/discover",
      },
      baseEnv,
    );
    const flowCookieHeader = String(flowHeaders.get("set-cookie")).split(";")[0]!;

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

    const cbRes = await handleGoogleAuthCallback(
      new Request("http://localhost/api/auth/google/callback?code=code_123&state=state_xyz", {
        method: "GET",
        headers: { cookie: flowCookieHeader },
      }),
      baseEnv,
    );
    expect(cbRes.status).toBe(302);
    expect(cbRes.headers.get("location")).toBe("http://localhost/discover");
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(String(fetchSpy.mock.calls[0]?.[0])).toContain("/runtime/auth_exchange_pkce_code");
    const setCookies = getSetCookies(cbRes);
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
    expect(((await invalidGrant.json()) as any).code).toBe("auth_session_invalid");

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
    expect(((await revokedOk.json()) as any).ok).toBe(true);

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
    expect(((await revokedFail.json()) as any).code).toBe("logout_unconfirmed");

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
    expect(((await missingKey.json()) as any).error).toBe("logout_unconfirmed");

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

describe("hosted sign-in for business email and Google", () => {
  function setup() {
    vi.stubEnv("ARX_AUTH_BRIDGE_SECRET", baseEnv.ARX_AUTH_BRIDGE_SECRET!);
    vi.stubEnv("ARX_AUTH_CLIENT_ID", "client_01TEST");
    vi.stubEnv("ARX_AUTH_AUTHORIZE_URL", "https://test.authkit.app/oauth2/authorize");
    vi.stubEnv("ARX_AUTH_TOKEN_URL", "https://test.authkit.app/oauth2/token");
    const routes = new Map<string, (ctx: unknown, req: Request) => Promise<Response>>();
    registerRuntimeAuthRoutes({
      http: { route: ({ path, method, handler }) => routes.set(method + " " + path, handler) },
      httpAction: fn => fn,
      buildCorsHeaders: () => new Headers(),
      jsonResponse: (_req, status, body) => Response.json(body, { status }),
      optionsResponse: () => new Response(null, { status: 204 }),
      parseOptionalString: value => typeof value === "string" ? value : null,
    });
    const log = vi.spyOn(console, "info").mockImplementation(() => {});
    const workos = vi.fn<(request: Request) => Promise<Response>>();
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      const req = new Request(url, init);
      if (new URL(url).origin === baseEnv.VITE_CONVEX_SITE_URL) {
        return routes.get("POST " + new URL(url).pathname)!({}, req);
      }
      return workos(req);
    });
    return { log, workos };
  }

  const origin = "https://www.polynet.ai";
  const path = "/c/ai-employee-builders?intent=join&ref=invite";
  async function start(choice = "", provider = "authkit") {
    const start = await handleGoogleAuthStart(
      new Request(origin + "/api/auth/google/start?return_to=" + encodeURIComponent(path) + choice), baseEnv,
    );
    return follow(start, provider);
  }
  function follow(start: Response, provider: string) {
    const url = new URL(start.headers.get("location")!);
    expect(url.origin + url.pathname).toBe("https://api.workos.com/user_management/authorize");
    expect(url.searchParams.get("provider")).toBe(provider);
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    const callback = url.searchParams.get("redirect_uri");
    expect(callback).toBe(origin + "/api/auth/google/callback");
    const cookie = start.headers.get("set-cookie")!.split(";")[0]!;
    const state = url.searchParams.get("state")!;
    return { url, state, callback: () => handleGoogleAuthCallback(new Request(
      callback + "?state=" + state + "&code=hosted_code", { headers: { cookie } },
    ), baseEnv) };
  }

  test("uses hosted verification, preserves PKCE and resumes the original gated join", async () => {
    const { workos, log } = setup();
    const flow = await start();
    const token = encodeJwt({ sub: "user_demo", sid: "session_demo", exp: Math.floor(Date.now()/1000) + 300 });
    workos.mockResolvedValueOnce(Response.json({ access_token: token, refresh_token: "synthetic_refresh",
      user: { id: "user_demo", email: "person@business.example", email_verified: true } }));
    const result = await flow.callback();
    expect(result.headers.get("location")).toBe(origin + path);
    expect(getSetCookies(result).some(c => c.startsWith("__Secure-arx-auth-session=v2."))).toBe(true);
    const req = workos.mock.calls[0]![0];
    expect(req.url).toBe("https://api.workos.com/user_management/authenticate");
    const body = new URLSearchParams(await req.text());
    expect(body.get("code")).toBe("hosted_code");
    expect(body.get("grant_type")).toBe("authorization_code");
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body.get("code_verifier")!));
    expect(Buffer.from(digest).toString("base64url")).toBe(flow.url.searchParams.get("code_challenge"));
    const attempt = log.mock.calls[0]![0].attempt;
    expect(attempt).toBeTruthy();
    expect(attempt).not.toBe(flow.state);
    expect(log.mock.calls).toEqual(["started", "signed_in"].map(outcome => [{ event: "polynet_sign_in", attempt, outcome }]));
  });

  test("a provider challenge is never a session and its contents stay out of redirects and logs", async () => {
    const { workos, log } = setup();
    const flow = await start();
    workos.mockResolvedValueOnce(Response.json({ code: "email_verification_required",
      pending_authentication_token: "secret_pending", email: "person@business.example" }, {status: 403}));
    const response = await flow.callback();
    const location = response.headers.get("location");
    expect(location).toContain(path + "&error=auth_callback_failed");
    expect(response.headers.get("set-cookie")).not.toContain("auth-session=");
    expect(log).toHaveBeenLastCalledWith(expect.objectContaining({ outcome: "callback_failed" }));
    expect(JSON.stringify([location, log.mock.calls])).not.toMatch(/secret_pending|business|hosted_code/);
  });

  test("someone who picked Google goes straight there, and someone who picked email starts at sign-up", async () => {
    setup();
    const google = await start("&with=google", "GoogleOAuth");
    expect(google.url.searchParams.get("screen_hint")).toBeNull();
    expect((await start("&with=email")).url.searchParams.get("screen_hint")).toBe("sign-up");
    for (const other of ["", "&with=", "&with=Google", "&with=GitHubOAuth"]) {
      expect((await start(other)).url.searchParams.get("screen_hint")).toBeNull();
    }
  });

  test("a Google address that still needs checking carries on at the hosted page, once, to the same place", async () => {
    const { workos, log } = setup();
    const google = await start("&with=google", "GoogleOAuth");
    const challenge = () => Response.json({ code: "email_verification_required",
      pending_authentication_token: "secret_pending", email: "person@business.example" }, { status: 403 });
    workos.mockResolvedValueOnce(challenge());
    const onward = await google.callback();
    const hosted = follow(onward, "authkit");
    // A fresh attempt in every way that matters, under the same log id.
    expect(hosted.state).not.toBe(google.state);
    expect(hosted.url.searchParams.get("code_challenge")).not.toBe(google.url.searchParams.get("code_challenge"));
    expect(getSetCookies(onward).some((c) => c.includes("auth-session="))).toBe(false);

    const token = encodeJwt({ sub: "user_demo", sid: "session_demo", exp: Math.floor(Date.now() / 1000) + 300 });
    workos.mockResolvedValueOnce(Response.json({ access_token: token, refresh_token: "synthetic_refresh",
      user: { id: "user_demo", email: "person@business.example", email_verified: true } }));
    expect((await hosted.callback()).headers.get("location")).toBe(origin + path);
    expect(log.mock.calls.map(([event]) => event.outcome)).toEqual(["started", "needs_verification", "signed_in"]);
    expect(new Set(log.mock.calls.map(([event]) => event.attempt)).size).toBe(1);

    // Asked again there, it stops instead of going round and round.
    workos.mockResolvedValueOnce(challenge()).mockResolvedValueOnce(challenge());
    const second = await (await follow(await (await start("&with=google", "GoogleOAuth")).callback(), "authkit")).callback();
    expect(second.headers.get("location")).toContain("error=auth_callback_failed");
    expect(JSON.stringify([onward.headers.get("location"), second.headers.get("location"), log.mock.calls])).not.toMatch(/secret_pending|business|hosted_code/);
  });

  test("any other refusal from Google is an ordinary failure", async () => {
    const { workos } = setup();
    const google = await start("&with=google", "GoogleOAuth");
    workos.mockResolvedValueOnce(Response.json({ code: "invalid_grant" }, { status: 400 }));
    expect((await google.callback()).headers.get("location")).toContain("error=auth_callback_failed");
  });
});
