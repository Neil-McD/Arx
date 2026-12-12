import { describe, expect, test, vi } from "vitest";
import {
  createPkcePair,
  createPolynetApp,
  PolynetError,
  redactPolynetSecrets,
} from "../src/index.ts";
import { createPolynetWorkerAuth, sanitizeReturnPath } from "../src/worker.ts";

const TEST_APP_ID = "app_test123";
const TEST_APP_SECRET = `psk_${"a".repeat(48)}`;
const TEST_MEMBER_TOKEN = `pmem_${"b".repeat(64)}`;
const TEST_SESSION_SECRET = "s".repeat(40);

function extractCookies(response: Response): string {
  const raw = response.headers.getSetCookie?.() ?? [];
  return raw
    .map((line) => line.split(";")[0]?.trim() ?? "")
    .filter(Boolean)
    .join("; ");
}

describe("@polynet/app-sdk", () => {
  test("creates valid S256 PKCE pairs and builds authorize URLs with scopes", async () => {
    const { codeVerifier, codeChallenge } = await createPkcePair();
    expect(codeVerifier.length).toBeGreaterThanOrEqual(43);
    expect(codeChallenge.length).toBe(43);

    const app = createPolynetApp({
      appId: TEST_APP_ID,
      appSecret: TEST_APP_SECRET,
      apiOrigin: "https://api.polynet.test",
      webOrigin: "https://www.polynet.test",
    });

    const url = app.oauth.authorize({
      redirectUri: "https://eoncity.io/api/auth/callback",
      state: "state_xyz",
      codeChallenge,
      scopes: ["member:read"],
    });
    expect(url.origin).toBe("https://www.polynet.test");
    expect(url.pathname).toBe("/oauth/authorize");
    expect(url.searchParams.get("client_id")).toBe(TEST_APP_ID);
    expect(url.searchParams.get("scope")).toBe("member:read");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
  });

  test("member().me() sends dual credentials, retries transient 503, and redacts secrets on error", async () => {
    let calls = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls += 1;
      const headers = new Headers(init?.headers);
      expect(String(input)).toBe("https://api.polynet.test/apps/v1/member/me");
      expect(headers.get("authorization")).toBe(`Bearer ${TEST_APP_SECRET}`);
      expect(headers.get("x-polynet-member-token")).toBe(TEST_MEMBER_TOKEN);
      if (calls === 1) {
        return new Response(JSON.stringify({ error: { code: "service_unavailable", message: "try again" } }), {
          status: 503,
          headers: { "content-type": "application/json", "retry-after": "0" },
        });
      }
      return new Response(
        JSON.stringify({
          user: { id: "pusr_abc", name: "Alex", avatar_url: null },
          community: { slug: "eon-city", name: "Eon City" },
          access: { allowed: true, tier: { key: "member", name: "Membership" }, grants: ["community"] },
          scopes: ["member:read"],
          guide: { available: true, name: "Eon" },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const app = createPolynetApp({
      appId: TEST_APP_ID,
      appSecret: TEST_APP_SECRET,
      apiOrigin: "https://api.polynet.test",
      fetch: fetchMock as unknown as typeof fetch,
    });

    const me = await app.member(TEST_MEMBER_TOKEN).me();
    expect(calls).toBe(2);
    expect(me.community.slug).toBe("eon-city");
    expect(me.scopes).toEqual(["member:read"]);

    expect(
      redactPolynetSecrets(`bad ${TEST_APP_SECRET} and ${TEST_MEMBER_TOKEN}`),
    ).toBe("bad [REDACTED] and [REDACTED]");
  });

  test("worker auth executes full stateless sealed-cookie login, callback, session, CSRF, and logout revocation", async () => {
    const revokedTokens: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      if (url.endsWith("/apps/v1/oauth/token")) {
        expect(body.grant_type).toBe("authorization_code");
        expect(body.code).toBe(`pcode_${"c".repeat(48)}`);
        expect(typeof body.code_verifier).toBe("string");
        return new Response(
          JSON.stringify({
            user: {
              id: "pusr_123",
              email: "alex@example.com",
              email_verified: true,
              name: "Alex",
              avatar_url: null,
            },
            access: { allowed: true, tier: null, grants: ["community"] },
            member_token: TEST_MEMBER_TOKEN,
            token_type: "PolynetMember",
            expires_in: 28800,
            scope: "member:read",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.endsWith("/apps/v1/oauth/revoke")) {
        revokedTokens.push(String(body.token ?? ""));
        return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });

    const app = createPolynetApp({
      appId: TEST_APP_ID,
      appSecret: TEST_APP_SECRET,
      apiOrigin: "https://api.polynet.test",
      webOrigin: "https://www.polynet.test",
      fetch: fetchMock as unknown as typeof fetch,
    });

    const auth = createPolynetWorkerAuth({
      app,
      origin: "https://eoncity.io",
      callbackPath: "/api/auth/callback",
      sessionSecret: TEST_SESSION_SECRET,
      scopes: ["member:read"],
    });

    // 1. Login redirects to PolyNet authorize with __Host- flow cookie and sanitizes open redirects
    const loginRes = await auth.login(
      new Request("https://eoncity.io/api/auth/login?return_to=https://evil.example/steal"),
    );
    expect(loginRes.status).toBe(302);
    const authorizeLocation = new URL(loginRes.headers.get("location")!);
    const state = authorizeLocation.searchParams.get("state")!;
    const flowCookies = extractCookies(loginRes);
    expect(flowCookies).toContain("__Host-polynet_member_flow=v1.");

    // 2. Tampered state fails closed
    const badStateRes = await auth.callback(
      new Request(`https://eoncity.io/api/auth/callback?code=pcode_${"c".repeat(48)}&state=wrong`, {
        headers: { cookie: flowCookies },
      }),
    );
    expect(badStateRes.status).toBe(400);

    // 3. Valid callback exchanges code, sets __Host- session cookie, clears flow cookie, redirects safely to "/"
    const cbRes = await auth.callback(
      new Request(`https://eoncity.io/api/auth/callback?code=pcode_${"c".repeat(48)}&state=${encodeURIComponent(state)}`, {
        headers: { cookie: flowCookies },
      }),
    );
    expect(cbRes.status).toBe(302);
    expect(cbRes.headers.get("location")).toBe("/");
    const sessionCookies = extractCookies(cbRes);
    expect(sessionCookies).toContain("__Host-polynet_member_session=v1.");

    // 4. Session resolves cleanly, and tampered cookie returns null
    const authedReq = new Request("https://eoncity.io/api/auth/session", {
      headers: { cookie: sessionCookies },
    });
    const activeSession = await auth.session(authedReq);
    expect(activeSession).not.toBeNull();
    expect(activeSession!.csrfToken.length).toBeGreaterThanOrEqual(24);

    const tamperedReq = new Request("https://eoncity.io/api/auth/session", {
      headers: { cookie: `${sessionCookies}tamper` },
    });
    expect(await auth.session(tamperedReq)).toBeNull();

    // 5. CSRF + exact origin enforced on write/logout
    await expect(
      auth.requireCsrf(
        new Request("https://eoncity.io/api/member/test", {
          method: "POST",
          headers: {
            origin: "https://evil.example",
            cookie: sessionCookies,
            "x-csrf-token": activeSession!.csrfToken,
          },
        }),
      ),
    ).rejects.toBeInstanceOf(PolynetError);

    const logoutRes = await auth.logout(
      new Request("https://eoncity.io/api/auth/logout", {
        method: "POST",
        headers: {
          origin: "https://eoncity.io",
          cookie: sessionCookies,
          "x-csrf-token": activeSession!.csrfToken,
        },
      }),
    );
    expect(logoutRes.status).toBe(200);
    expect(revokedTokens).toEqual([TEST_MEMBER_TOKEN]);
  });

  test("sanitizeReturnPath rejects protocol-relative, backslash, and external URLs", () => {
    expect(sanitizeReturnPath("/explore#passport")).toBe("/explore#passport");
    expect(sanitizeReturnPath("//evil.example")).toBe("/");
    expect(sanitizeReturnPath("/\\evil.example")).toBe("/");
    expect(sanitizeReturnPath("https://evil.example")).toBe("/");
  });
});
