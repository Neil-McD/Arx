// @vitest-environment node
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  readVerifiedAuthFlow as nodeReadVerifiedAuthFlow,
  sealAuthSession as nodeSealAuthSession,
  setAuthFlowCookie as nodeSetAuthFlowCookie,
  unsealAuthSession as nodeUnsealAuthSession,
} from "../api/auth/_cookies.js";
import { visitorHash as nodeVisitorHash } from "../api/community-checkout.js";
import edgeWorker, { handleEdgeRequest } from "../workers/polynet-edge/src/index";
import {
  appendAuthFlowCookie,
  readVerifiedAuthFlow,
  sealAuthSession,
  unsealAuthSession,
  type SealedAuthSession,
} from "../workers/polynet-edge/src/cookies";
import { visitorHash as workerVisitorHash } from "../workers/polynet-edge/src/communityCheckout";
import type { AssetsFetcher, EdgeEnv } from "../workers/polynet-edge/src/env";

const TEST_BRIDGE_SECRET = "test-bridge-secret-cloudflare-cutover-parity-32bytes";
const TEST_FETCHER_SECRET = "test-source-fetcher-secret-32bytes";
const TEST_CONVEX_CLOUD = "https://wry-hawk-715.convex.cloud";
const TEST_CONVEX_SITE = "https://wry-hawk-715.convex.site";
const TEST_API_KEY = "test-convex-public-key";

const SAMPLE_INDEX_HTML = `<!doctype html>
<html>
  <head>
    <title>Polynet</title>
    <meta name="description" content="Default description" />
    <meta property="og:title" content="Polynet" />
    <meta property="og:description" content="Default description" />
    <meta property="og:url" content="https://www.polynet.ai" />
    <meta property="og:image" content="https://www.polynet.ai/og-image.png" />
    <meta property="og:image:width" content="1200" />
    <meta property="og:image:height" content="630" />
    <meta name="twitter:title" content="Polynet" />
    <meta name="twitter:description" content="Default description" />
    <meta name="twitter:image" content="https://www.polynet.ai/og-image.png" />
  </head>
  <body><div id="root"></div></body>
</html>`;

function encodeJwt(payload: Record<string, unknown>): string {
  const b64 = (obj: unknown) =>
    Buffer.from(JSON.stringify(obj), "utf8")
      .toString("base64")
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/g, "");
  return `${b64({ alg: "RS256", typ: "JWT" })}.${b64(payload)}.signature`;
}

function makeAssets(files: Record<string, { body: string; contentType?: string }>): AssetsFetcher {
  return {
    async fetch(input: RequestInfo | URL): Promise<Response> {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
      const entry = files[url.pathname];
      if (!entry) return new Response("Not found", { status: 404 });
      return new Response(entry.body, {
        status: 200,
        headers: { "content-type": entry.contentType ?? "text/html; charset=utf-8" },
      });
    },
  };
}

function makeEnv(overrides: Partial<EdgeEnv> = {}): EdgeEnv {
  return {
    VITE_CONVEX_URL: TEST_CONVEX_CLOUD,
    VITE_CONVEX_SITE_URL: TEST_CONVEX_SITE,
    VITE_CONVEX_PUBLIC_KEY: TEST_API_KEY,
    ARX_AUTH_BRIDGE_SECRET: TEST_BRIDGE_SECRET,
    ARX_SOURCE_URL_FETCHER_SECRET: TEST_FETCHER_SECRET,
    ASSETS: makeAssets({
      "/index.html": { body: SAMPLE_INDEX_HTML, contentType: "text/html; charset=utf-8" },
      "/ai.html": { body: "<h1>Polynet AI</h1>", contentType: "text/html; charset=utf-8" },
      "/privacy.html": { body: "<h1>Privacy</h1>", contentType: "text/html; charset=utf-8" },
      "/terms.html": { body: "<h1>Terms</h1>", contentType: "text/html; charset=utf-8" },
      "/.well-known/openai-apps-challenge": {
        body: "openai-verification-token",
        contentType: "application/octet-stream",
      },
      "/assets/app.js": { body: "console.log('ok');", contentType: "application/javascript" },
    }),
    ...overrides,
  };
}

function getSetCookies(response: Response): string[] {
  const headers = response.headers as Headers & { getSetCookie?: () => string[] };
  if (typeof headers.getSetCookie === "function") {
    return headers.getSetCookie();
  }
  const single = response.headers.get("set-cookie");
  return single ? [single] : [];
}

function extractCookiePair(setCookies: string[], name: string): string {
  const found = setCookies.find((c) => c.startsWith(`${name}=`));
  expect(found).toBeDefined();
  return found!.split(";")[0]!;
}

const originalEnv = { ...process.env };

afterEach(() => {
  vi.restoreAllMocks();
  for (const key of Object.keys(process.env)) {
    if (!(key in originalEnv)) delete process.env[key];
  }
  Object.assign(process.env, originalEnv);
});

describe("Cloudflare Worker ↔ Vercel Node wire compatibility", () => {
  test("v2 AES-256-GCM sealed session cookies round-trip bidirectionally between Node and Worker", async () => {
    process.env.ARX_AUTH_BRIDGE_SECRET = TEST_BRIDGE_SECRET;
    const env = makeEnv();
    const nowMs = Date.now();
    const nowSec = Math.floor(nowMs / 1000);
    const session: SealedAuthSession = {
      v: 2,
      at: encodeJwt({ sub: "user_42", sid: "session_abc", exp: nowSec + 600 }),
      rt: "rt_live_refresh_token_12345",
      exp: nowSec + 600,
      u: { id: "user_42", email: "founder@polynet.ai", displayName: "Neil McDevitt" },
      ca: nowMs - 10_000,
      lu: nowMs,
    };

    // 1. Sealed on Vercel (Node) -> unsealed on Cloudflare Worker (Web Crypto)
    const sealedByNode = nodeSealAuthSession(session);
    expect(sealedByNode.startsWith("v2.")).toBe(true);
    const unsealedByWorker = await unsealAuthSession(sealedByNode, env, nowMs);
    expect(unsealedByWorker).toEqual({ status: "ok", session });

    // 2. Sealed on Cloudflare Worker (Web Crypto) -> unsealed on Vercel (Node)
    const sealedByWorker = await sealAuthSession(session, env);
    expect(sealedByWorker.startsWith("v2.")).toBe(true);
    const unsealedByNode = nodeUnsealAuthSession(sealedByWorker, nowMs);
    expect(unsealedByNode).toEqual({ status: "ok", session });

    // 3. Tampered ciphertext fails closed in both runtimes
    const parts = sealedByNode.split(".");
    // Flip the first base64url character: all six of its bits are data. (The last
    // character can carry only padding bits, so changing it may not change the bytes.)
    const ciphertext = parts[3]!;
    const tampered = `${parts[0]}.${parts[1]}.${parts[2]}.${ciphertext.startsWith("A") ? "B" : "A"}${ciphertext.slice(1)}`;
    expect(await unsealAuthSession(tampered, env, nowMs)).toEqual({ status: "legacy_or_invalid" });
    expect(nodeUnsealAuthSession(tampered, nowMs)).toEqual({ status: "legacy_or_invalid" });

    // 4. Missing secret returns misconfigured without clearing cookie
    expect(await unsealAuthSession(sealedByNode, makeEnv({ ARX_AUTH_BRIDGE_SECRET: "" }), nowMs)).toEqual({
      status: "misconfigured",
    });

    // 5. Idle 15m touch on /api/auth/session re-seals cookie with updated lu
    const staleIdleSession: SealedAuthSession = {
      ...session,
      lu: nowMs - 20 * 60 * 1000,
    };
    const staleIdleCookie = await sealAuthSession(staleIdleSession, env);
    const touchedRes = await handleEdgeRequest(
      new Request("https://www.polynet.ai/api/auth/session", {
        headers: { cookie: `__Secure-arx-auth-session=${staleIdleCookie}` },
      }),
      env,
    );
    expect(touchedRes.status).toBe(200);
    const touchedCookie = getSetCookies(touchedRes).find((c) =>
      c.startsWith("__Secure-arx-auth-session=v2."),
    );
    expect(touchedCookie).toBeDefined();
    const touchedToken = touchedCookie!.split(";")[0]!.slice("__Secure-arx-auth-session=".length);
    const touchedUnsealed = nodeUnsealAuthSession(touchedToken, Date.now());
    expect(touchedUnsealed.status).toBe("ok");
    if (touchedUnsealed.status === "ok") {
      expect(touchedUnsealed.session.lu).toBeGreaterThan(staleIdleSession.lu);
    }
  });

  test("HMAC-SHA256 OAuth flow cookies round-trip bidirectionally between Node and Worker", async () => {
    process.env.ARX_AUTH_BRIDGE_SECRET = TEST_BRIDGE_SECRET;
    const env = makeEnv();
    const nowMs = Date.now();

    // 1. Signed by Node -> verified by Worker
    const nodeHeaders = new Map<string, string | string[]>();
    const fakeNodeRes = {
      getHeader: (name: string) => nodeHeaders.get(name),
      setHeader: (name: string, value: string | string[]) => nodeHeaders.set(name, value),
    };
    const fakeNodeReq = {
      headers: { host: "www.polynet.ai", "x-forwarded-proto": "https" },
    };
    nodeSetAuthFlowCookie(fakeNodeRes, fakeNodeReq, {
      state: "state_node_123",
      codeVerifier: "verifier_node_456",
      redirectTo: "https://www.polynet.ai/api/auth/google/callback",
      returnTo: "/c/builders",
      createdAtMs: nowMs,
    });
    const nodeCookiePair = String(nodeHeaders.get("Set-Cookie")).split(";")[0]!;
    const workerReq = new Request("https://www.polynet.ai/api/auth/google/callback", {
      headers: { cookie: nodeCookiePair },
    });
    const verifiedByWorker = await readVerifiedAuthFlow(workerReq, env, nowMs);
    expect(verifiedByWorker).toEqual({
      state: "state_node_123",
      codeVerifier: "verifier_node_456",
      redirectTo: "https://www.polynet.ai/api/auth/google/callback",
      returnTo: "/c/builders",
      createdAtMs: nowMs,
    });

    // 2. Signed by Worker -> verified by Node
    const workerHeaders = new Headers();
    await appendAuthFlowCookie(
      workerHeaders,
      workerReq,
      {
        state: "state_worker_789",
        codeVerifier: "verifier_worker_012",
        redirectTo: "https://www.polynet.ai/api/auth/google/callback",
        returnTo: "/settings",
        createdAtMs: nowMs,
      },
      env,
    );
    const workerCookiePair = workerHeaders.get("set-cookie")!.split(";")[0]!;
    const verifiedByNode = nodeReadVerifiedAuthFlow({
      headers: {
        host: "www.polynet.ai",
        "x-forwarded-proto": "https",
        cookie: workerCookiePair,
      },
    });
    expect(verifiedByNode).toEqual({
      state: "state_worker_789",
      codeVerifier: "verifier_worker_012",
      redirectTo: "https://www.polynet.ai/api/auth/google/callback",
      returnTo: "/settings",
      createdAtMs: nowMs,
    });
  });

  test("guest checkout visitorHash matches Node api/community-checkout.js byte-for-byte", async () => {
    const ip = "203.0.113.42";
    const expected = nodeVisitorHash(ip, TEST_BRIDGE_SECRET);
    const actual = await workerVisitorHash(ip, TEST_BRIDGE_SECRET);
    expect(actual).toBe(expected);
  });
});

describe("Cloudflare Worker auth routes parity", () => {
  test("Google OAuth start -> callback verifies CSRF state before error params, exchanges code, and sets sealed cookie", async () => {
    const env = makeEnv();
    const nowSec = Math.floor(Date.now() / 1000);
    const accessToken = encodeJwt({ sub: "user_99", sid: "sid_99", email: "a@b.com", exp: nowSec + 600 });

    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === `${TEST_CONVEX_SITE}/runtime/auth_begin_google_sign_in`) {
        const body = JSON.parse(String(init?.body)) as Record<string, string>;
        expect(body.redirect_to).toBe("https://www.polynet.ai/api/auth/google/callback");
        expect(body.code_challenge_method).toBe("S256");
        return new Response(JSON.stringify({ auth_url: `https://auth.workos.test/authorize?state=${body.state}` }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url === `${TEST_CONVEX_SITE}/runtime/auth_exchange_pkce_code`) {
        return new Response(
          JSON.stringify({
            access_token: accessToken,
            refresh_token: "rt_new_99",
            user: { id: "user_99", email: "a@b.com", display_name: "Alice" },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    // 1. Start with hostile return_to -> normalized to "/"
    const startRes = await handleEdgeRequest(
      new Request("https://www.polynet.ai/api/auth/google/start?return_to=//evil.example/steal"),
      env,
    );
    expect(startRes.status).toBe(302);
    const authUrl = new URL(startRes.headers.get("location")!);
    const state = authUrl.searchParams.get("state")!;
    expect(state).toBeTruthy();
    const flowCookiePair = extractCookiePair(getSetCookies(startRes), "__Secure-arx-auth-flow");

    // 2. Callback with wrong state + spoofed error_description MUST fail with invalid state, not spoofed text
    const badStateRes = await handleEdgeRequest(
      new Request(
        "https://www.polynet.ai/api/auth/google/callback?state=wrong&error_description=phishing_text",
        { headers: { cookie: flowCookiePair } },
      ),
      env,
    );
    expect(badStateRes.status).toBe(302);
    expect(badStateRes.headers.get("location")).toContain("Invalid+OAuth+callback+state");
    expect(badStateRes.headers.get("location")).not.toContain("phishing_text");

    // 3. Valid callback exchanges PKCE code, sets session cookie, and clears flow cookie
    const okRes = await handleEdgeRequest(
      new Request(`https://www.polynet.ai/api/auth/google/callback?state=${encodeURIComponent(state)}&code=auth_code_1`, {
        headers: { cookie: flowCookiePair },
      }),
      env,
    );
    expect(okRes.status).toBe(302);
    expect(okRes.headers.get("location")).toBe("https://www.polynet.ai/");
    const cookies = getSetCookies(okRes);
    expect(cookies.some((c) => c.startsWith("__Secure-arx-auth-session=v2."))).toBe(true);
    expect(cookies.some((c) => c.startsWith("__Secure-arx-auth-flow=; Path=/; Max-Age=0"))).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  test("/api/auth/session rejects navigate/cross-site, fast-paths fresh cookie, and preserves cookie on bridge 401", async () => {
    const env = makeEnv();
    const nowMs = Date.now();
    const nowSec = Math.floor(nowMs / 1000);

    // Rejects Sec-Fetch-Mode: navigate
    const navRes = await handleEdgeRequest(
      new Request("https://www.polynet.ai/api/auth/session", {
        headers: { "sec-fetch-mode": "navigate" },
      }),
      env,
    );
    expect(navRes.status).toBe(403);

    // Fast path for fresh token (> 60s left) with zero upstream calls
    const freshSealed = await sealAuthSession(
      {
        v: 2,
        at: encodeJwt({ sub: "user_1", sid: "sid_1", exp: nowSec + 300 }),
        rt: "rt_1",
        exp: nowSec + 300,
        u: { id: "user_1" },
        ca: nowMs - 60_000,
        lu: nowMs,
      },
      env,
    );
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const freshRes = await handleEdgeRequest(
      new Request("https://www.polynet.ai/api/auth/session", {
        headers: {
          cookie: `__Secure-arx-auth-session=${freshSealed}`,
          "sec-fetch-site": "same-origin",
          "sec-fetch-mode": "cors",
        },
      }),
      env,
    );
    expect(freshRes.status).toBe(200);
    const freshBody = (await freshRes.json()) as { ok: boolean; trace: { bootstrap_path: string } };
    expect(freshBody.ok).toBe(true);
    expect(freshBody.trace.bootstrap_path).toBe("sealed_cookie_fresh");
    expect(fetchSpy).not.toHaveBeenCalled();

    // Expiring token + bridge 401 (auth_bridge_unauthorized) MUST preserve cookie and return 503
    const expiringSealed = await sealAuthSession(
      {
        v: 2,
        at: encodeJwt({ sub: "user_1", sid: "sid_1", exp: nowSec + 10 }),
        rt: "rt_1",
        exp: nowSec + 10,
        u: { id: "user_1" },
        ca: nowMs - 60_000,
        lu: nowMs,
      },
      env,
    );
    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify({ code: "auth_bridge_unauthorized", error: "Bridge secret mismatch" }), {
        status: 401,
        headers: { "content-type": "application/json" },
      }),
    );
    const driftRes = await handleEdgeRequest(
      new Request("https://www.polynet.ai/api/auth/session", {
        headers: { cookie: `__Secure-arx-auth-session=${expiringSealed}` },
      }),
      env,
    );
    expect(driftRes.status).toBe(503);
    expect(getSetCookies(driftRes)).toEqual([]);

    // Expiring token + explicit auth_session_invalid clears cookie and returns session: null
    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify({ code: "auth_session_invalid", error: "Revoked" }), {
        status: 401,
        headers: { "content-type": "application/json" },
      }),
    );
    const invalidRes = await handleEdgeRequest(
      new Request("https://www.polynet.ai/api/auth/session", {
        headers: { cookie: `__Secure-arx-auth-session=${expiringSealed}` },
      }),
      env,
    );
    expect(invalidRes.status).toBe(200);
    expect(getSetCookies(invalidRes).some((c) => c.startsWith("__Secure-arx-auth-session=; Path=/; Max-Age=0"))).toBe(true);
  });

  test("/api/auth/refresh honors 120s short-circuit and force_refresh; /api/auth/logout preserves cookie on unconfirmed revocation", async () => {
    const env = makeEnv();
    const nowMs = Date.now();
    const nowSec = Math.floor(nowMs / 1000);
    const sealed = await sealAuthSession(
      {
        v: 2,
        at: encodeJwt({ sub: "user_2", sid: "sid_revoke_2", exp: nowSec + 250 }),
        rt: "rt_2",
        exp: nowSec + 250,
        u: { id: "user_2" },
        ca: nowMs - 60_000,
        lu: nowMs,
      },
      env,
    );

    const fetchSpy = vi.spyOn(globalThis, "fetch");
    // Short-circuit when >120s left
    const shortRes = await handleEdgeRequest(
      new Request("https://www.polynet.ai/api/auth/refresh", {
        method: "POST",
        headers: {
          origin: "https://www.polynet.ai",
          cookie: `__Secure-arx-auth-session=${sealed}`,
        },
        body: JSON.stringify({}),
      }),
      env,
    );
    expect(shortRes.status).toBe(200);
    expect(fetchSpy).not.toHaveBeenCalled();

    // force_refresh triggers upstream refresh
    const rotatedJwt = encodeJwt({ sub: "user_2", sid: "sid_revoke_2", exp: nowSec + 600 });
    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify({ access_token: rotatedJwt, refresh_token: "rt_2_next" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    const forceRes = await handleEdgeRequest(
      new Request("https://www.polynet.ai/api/auth/refresh", {
        method: "POST",
        headers: {
          origin: "https://www.polynet.ai",
          cookie: `__Secure-arx-auth-session=${sealed}`,
        },
        body: JSON.stringify({ force_refresh: true }),
      }),
      env,
    );
    expect(forceRes.status).toBe(200);
    expect(getSetCookies(forceRes).some((c) => c.startsWith("__Secure-arx-auth-session=v2."))).toBe(true);

    // Logout fails closed when upstream returns revoked: false (preserves cookie)
    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: true, revoked: false }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    const failedLogoutRes = await handleEdgeRequest(
      new Request("https://www.polynet.ai/api/auth/logout", {
        method: "POST",
        headers: {
          origin: "https://www.polynet.ai",
          cookie: `__Secure-arx-auth-session=${sealed}`,
        },
      }),
      env,
    );
    expect(failedLogoutRes.status).toBe(503);
    expect(getSetCookies(failedLogoutRes)).toEqual([]);

    // Logout clears cookie when upstream confirms revocation
    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: true, revoked: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    const okLogoutRes = await handleEdgeRequest(
      new Request("https://www.polynet.ai/api/auth/logout", {
        method: "POST",
        headers: {
          origin: "https://www.polynet.ai",
          cookie: `__Secure-arx-auth-session=${sealed}`,
        },
      }),
      env,
    );
    expect(okLogoutRes.status).toBe(200);
    expect(getSetCookies(okLogoutRes).some((c) => c.startsWith("__Secure-arx-auth-session=; Path=/; Max-Age=0"))).toBe(true);
  });
});

describe("Cloudflare Worker community landing, checkout, MCP proxy, source fetch, and static routes", () => {
  test("/c/:slug rewrites OG tags + noindex on unlisted, supports *.workers.dev, and rejects foreign hosts", async () => {
    const env = makeEnv();
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          status: "success",
          value: {
            ok: true,
            listed: false,
            community: {
              name: "Builders & Founders",
              one_liner: "Ship collective intelligence",
              banner_url: "https://cdn.polynet.ai/banner.png",
            },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );

    const res = await edgeWorker.fetch(
      new Request("https://polynet-web-staging.polynet.workers.dev/c/builders-club"),
      env,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe(
      "public, max-age=0, s-maxage=60, stale-while-revalidate=600",
    );
    const html = await res.text();
    expect(html).toContain("<title>Builders &amp; Founders · Polynet</title>");
    expect(html).toContain('<meta property="og:image" content="https://cdn.polynet.ai/banner.png" />');
    expect(html).not.toContain("og:image:width");
    expect(html).toContain('<meta name="robots" content="noindex" />');

    const foreignHostRes = await handleEdgeRequest(
      new Request("https://evil.example.com/c/builders-club"),
      env,
    );
    expect(foreignHostRes.status).toBe(400);
  });

  test("POST /api/community-checkout prefers CF-Connecting-IP and forwards HMAC visitorHash", async () => {
    const env = makeEnv();
    let capturedBody: Record<string, unknown> | null = null;
    let capturedBridgeSecret = "";
    vi.spyOn(globalThis, "fetch").mockImplementationOnce(async (_input, init) => {
      capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      capturedBridgeSecret = new Headers(init?.headers).get("x-arx-auth-bridge-secret") ?? "";
      return new Response(JSON.stringify({ ok: true, checkoutUrl: "https://checkout.stripe.test/c" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    const res = await handleEdgeRequest(
      new Request("https://www.polynet.ai/api/community-checkout", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "cf-connecting-ip": "198.51.100.7",
          "x-forwarded-for": "1.2.3.4",
        },
        body: JSON.stringify({
          communitySlug: "builders",
          billingPeriod: "monthly",
          distributionAttribution: { utmSource: "youtube", referralCode: "ref1" },
        }),
      }),
      env,
    );
    expect(res.status).toBe(200);
    expect(capturedBridgeSecret).toBe(TEST_BRIDGE_SECRET);
    expect(capturedBody?.visitorHash).toBe(nodeVisitorHash("198.51.100.7", TEST_BRIDGE_SECRET));
    expect(capturedBody?.distributionAttribution).toEqual({
      utmSource: "youtube",
      referralCode: "ref1",
    });
  });

  test("MCP and OAuth discovery routes enforce strict header allowlist and propagate x-arx-request-id", async () => {
    const env = makeEnv();
    let forwardedHeaders: Headers | null = null;
    let forwardedUrl = "";

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      forwardedUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      forwardedHeaders = new Headers(init?.headers);
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    const res = await handleEdgeRequest(
      new Request("https://www.polynet.ai/runtime/mcp", {
        method: "POST",
        headers: {
          authorization: "Bearer mcp_token",
          "content-type": "application/json",
          cookie: "__Secure-arx-auth-session=must_not_leak",
          "x-evil-header": "drop-me",
          "mcp-session-id": "sess-1",
          connection: "mcp-session-id",
        },
        body: JSON.stringify({ jsonrpc: "2.0", method: "ping", id: 1 }),
      }),
      env,
    );

    expect(res.status).toBe(200);
    expect(forwardedUrl).toBe(`${TEST_CONVEX_SITE}/runtime/mcp`);
    expect(forwardedHeaders!.get("authorization")).toBe("Bearer mcp_token");
    expect(forwardedHeaders!.get("cookie")).toBeNull();
    expect(forwardedHeaders!.get("x-evil-header")).toBeNull();
    // Stripped because named in Connection header
    expect(forwardedHeaders!.get("mcp-session-id")).toBeNull();
    expect(forwardedHeaders!.get("apikey")).toBe(TEST_API_KEY);
    expect(forwardedHeaders!.get("x-forwarded-host")).toBe("www.polynet.ai");
    expect(res.headers.get("x-arx-request-id")).toBe(forwardedHeaders!.get("x-arx-request-id"));

    // /.well-known/oauth-protected-resource/runtime/mcp proxies to /.well-known/oauth-protected-resource
    await handleEdgeRequest(
      new Request("https://www.polynet.ai/.well-known/oauth-protected-resource/runtime/mcp"),
      env,
    );
    expect(forwardedUrl).toBe(`${TEST_CONVEX_SITE}/.well-known/oauth-protected-resource`);
  });

  test("POST /api/source-url-fetch enforces auth, DoH private IPv4/IPv6 blocking, redirect SSRF defense, PDF rejection, and HTML/OG extraction", async () => {
    const env = makeEnv();

    // 1. Missing bearer -> 401
    const unauthRes = await handleEdgeRequest(
      new Request("https://www.polynet.ai/api/source-url-fetch", {
        method: "POST",
        body: JSON.stringify({ url: "https://example.org" }),
      }),
      env,
    );
    expect(unauthRes.status).toBe(401);

    // 2. Literal IP -> 403
    const literalIpRes = await handleEdgeRequest(
      new Request("https://www.polynet.ai/api/source-url-fetch", {
        method: "POST",
        headers: { authorization: `Bearer ${TEST_FETCHER_SECRET}` },
        body: JSON.stringify({ url: "https://169.254.169.254/latest/meta-data" }),
      }),
      env,
    );
    expect(literalIpRes.status).toBe(403);

    // 3. DoH private IPv6 (IPv4-mapped loopback ::ffff:7f00:1) -> 403
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith("https://cloudflare-dns.com/dns-query?") && url.endsWith("type=A")) {
        return new Response(JSON.stringify({ Status: 0, Answer: [{ type: 1, data: "93.184.216.34" }] }), {
          status: 200,
        });
      }
      if (url.startsWith("https://cloudflare-dns.com/dns-query?") && url.endsWith("type=AAAA")) {
        return new Response(JSON.stringify({ Status: 0, Answer: [{ type: 28, data: "::ffff:7f00:1" }] }), {
          status: 200,
        });
      }
      throw new Error(`Unexpected or IP-literal fetch: ${url}`);
    });
    const privateIpv6Res = await handleEdgeRequest(
      new Request("https://www.polynet.ai/api/source-url-fetch", {
        method: "POST",
        headers: { authorization: `Bearer ${TEST_FETCHER_SECRET}` },
        body: JSON.stringify({ url: "https://dualstack-evil.example.org/page" }),
      }),
      env,
    );
    expect(privateIpv6Res.status).toBe(403);
    expect(((await privateIpv6Res.json()) as { error_code: string }).error_code).toBe(
      "community_source_url_private_address_denied",
    );

    // 4. Redirect to metadata.google.internal -> 403
    vi.restoreAllMocks();
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("dns-query") && url.endsWith("type=A")) {
        return new Response(JSON.stringify({ Status: 0, Answer: [{ type: 1, data: "93.184.216.34" }] }), {
          status: 200,
        });
      }
      if (url.includes("dns-query") && url.endsWith("type=AAAA")) {
        return new Response(JSON.stringify({ Status: 0, Answer: [] }), { status: 200 });
      }
      if (url === "https://public.example.org/redirect") {
        return new Response(null, {
          status: 302,
          headers: { location: "https://metadata.google.internal/computeMetadata/v1/" },
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    const redirectSsrfRes = await handleEdgeRequest(
      new Request("https://www.polynet.ai/api/source-url-fetch", {
        method: "POST",
        headers: { authorization: `Bearer ${TEST_FETCHER_SECRET}` },
        body: JSON.stringify({ url: "https://public.example.org/redirect" }),
      }),
      env,
    );
    expect(redirectSsrfRes.status).toBe(403);

    // 5. Valid public HTML -> 200 with title, text, and OpenGraph (asserting hostname DoH endpoint)
    vi.restoreAllMocks();
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith("https://cloudflare-dns.com/dns-query?") && url.endsWith("type=A")) {
        return new Response(JSON.stringify({ Status: 0, Answer: [{ type: 1, data: "93.184.216.34" }] }), {
          status: 200,
        });
      }
      if (url.startsWith("https://cloudflare-dns.com/dns-query?") && url.endsWith("type=AAAA")) {
        return new Response(JSON.stringify({ Status: 0, Answer: [] }), { status: 200 });
      }
      if (url === "https://docs.example.org/guide") {
        return new Response(
          `<html><head><title>Builder Guide</title><meta property="og:image" content="/cover.png" /><meta name="description" content="How to build" /></head><body><script>bad()</script><h1>Welcome</h1><p>Read this guide.</p></body></html>`,
          { status: 200, headers: { "content-type": "text/html; charset=utf-8" } },
        );
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    const okHtmlRes = await handleEdgeRequest(
      new Request("https://www.polynet.ai/api/source-url-fetch", {
        method: "POST",
        headers: { authorization: `Bearer ${TEST_FETCHER_SECRET}` },
        body: JSON.stringify({ url: "https://docs.example.org/guide" }),
      }),
      env,
    );
    expect(okHtmlRes.status).toBe(200);
    const body = (await okHtmlRes.json()) as Record<string, unknown>;
    expect(body.ok).toBe(true);
    expect(body.title).toBe("Builder Guide");
    expect(body.text).toContain("Read this guide.");
    expect(body.text).not.toContain("bad()");
    expect(body.og_image).toBe("https://docs.example.org/cover.png");
    expect(body.og_description).toBe("How to build");

    // 6. PDF content-type -> 415
    vi.restoreAllMocks();
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("dns-query") && url.endsWith("type=A")) {
        return new Response(JSON.stringify({ Status: 0, Answer: [{ type: 1, data: "93.184.216.34" }] }), {
          status: 200,
        });
      }
      if (url.includes("dns-query") && url.endsWith("type=AAAA")) {
        return new Response(JSON.stringify({ Status: 0, Answer: [] }), { status: 200 });
      }
      return new Response("%PDF-1.7", {
        status: 200,
        headers: { "content-type": "application/pdf" },
      });
    });
    const pdfRes = await handleEdgeRequest(
      new Request("https://www.polynet.ai/api/source-url-fetch", {
        method: "POST",
        headers: { authorization: `Bearer ${TEST_FETCHER_SECRET}` },
        body: JSON.stringify({ url: "https://docs.example.org/handbook.pdf" }),
      }),
      env,
    );
    expect(pdfRes.status).toBe(415);
    expect(((await pdfRes.json()) as { error_code: string }).error_code).toBe(
      "community_source_pdf_ingestion_not_supported",
    );

    // 7. Oversized streamed body -> 413
    vi.restoreAllMocks();
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("dns-query") && url.endsWith("type=A")) {
        return new Response(JSON.stringify({ Status: 0, Answer: [{ type: 1, data: "93.184.216.34" }] }), {
          status: 200,
        });
      }
      if (url.includes("dns-query") && url.endsWith("type=AAAA")) {
        return new Response(JSON.stringify({ Status: 0, Answer: [] }), { status: 200 });
      }
      return new Response("x".repeat(512), {
        status: 200,
        headers: { "content-type": "text/plain" },
      });
    });
    const tooLargeRes = await handleEdgeRequest(
      new Request("https://www.polynet.ai/api/source-url-fetch", {
        method: "POST",
        headers: { authorization: `Bearer ${TEST_FETCHER_SECRET}` },
        body: JSON.stringify({ url: "https://docs.example.org/huge.txt", max_bytes: 128 }),
      }),
      env,
    );
    expect(tooLargeRes.status).toBe(413);
    expect(((await tooLargeRes.json()) as { error_code: string }).error_code).toBe(
      "community_source_url_too_large",
    );
  });

  test("vercel.json routing & anti-framing security headers parity", async () => {
    const env = makeEnv();

    // OAuth authorize & Stripe Connect callback get strict frame-ancestors 'none' / DENY / no-referrer
    for (const path of [
      "/oauth/authorize",
      "/m/oauth/authorize/",
      "/stripe/connect/callback",
      "/m/stripe/connect/callback/",
    ]) {
      const res = await handleEdgeRequest(new Request(`https://www.polynet.ai${path}`), env);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-security-policy")).toBe("frame-ancestors 'none'");
      expect(res.headers.get("x-frame-options")).toBe("DENY");
      expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    }

    // Pretty static pages /(?:m/)?(ai|privacy|terms)/?
    const privacyRes = await handleEdgeRequest(new Request("https://www.polynet.ai/m/privacy/"), env);
    expect(privacyRes.status).toBe(200);
    expect(await privacyRes.text()).toContain("<h1>Privacy</h1>");
    expect(privacyRes.headers.get("content-security-policy")).toBe("frame-ancestors 'self'");
    expect(privacyRes.headers.get("x-frame-options")).toBe("SAMEORIGIN");

    // /.well-known/openai-apps-challenge gets text/plain; charset=utf-8
    const challengeRes = await handleEdgeRequest(
      new Request("https://www.polynet.ai/.well-known/openai-apps-challenge"),
      env,
    );
    expect(challengeRes.status).toBe(200);
    expect(challengeRes.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(await challengeRes.text()).toBe("openai-verification-token");

    // Missing dotted path -> 404; extensionless SPA route -> /index.html
    const missingAssetRes = await handleEdgeRequest(
      new Request("https://www.polynet.ai/assets/does-not-exist.js"),
      env,
    );
    expect(missingAssetRes.status).toBe(404);

    const spaRouteRes = await handleEdgeRequest(
      new Request("https://www.polynet.ai/c/builders/chat"),
      env,
    );
    expect(spaRouteRes.status).toBe(200);
    expect(await spaRouteRes.text()).toContain('<div id="root"></div>');

    // HSTS matches what Vercel sends today, on every Worker response including 404s
    for (const res of [privacyRes, challengeRes, missingAssetRes, spaRouteRes]) {
      expect(res.headers.get("strict-transport-security")).toBe("max-age=63072000");
    }
  });
});
