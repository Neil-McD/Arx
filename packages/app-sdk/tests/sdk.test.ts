import { describe, expect, test, vi } from "vitest";
import {
  createPkcePair,
  createPolynetApp,
  PolynetError,
  redactPolynetSecrets,
} from "../src/index.js";
import { createPolynetWorkerAuth, sanitizeReturnPath } from "../src/worker.js";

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

  test("returns typed PolynetError immediately when Retry-After exceeds 2s instead of clamping", async () => {
    let calls = 0;
    const fetchMock = vi.fn(async () => {
      calls += 1;
      return new Response(
        JSON.stringify({
          error: { code: "rate_limited", message: "Slow down", retry_after_ms: 42_000 },
        }),
        {
          status: 429,
          headers: { "content-type": "application/json", "retry-after": "42" },
        },
      );
    });

    const app = createPolynetApp({
      appId: TEST_APP_ID,
      appSecret: TEST_APP_SECRET,
      apiOrigin: "https://api.polynet.test",
      fetch: fetchMock as unknown as typeof fetch,
    });

    await expect(app.member(TEST_MEMBER_TOKEN).me()).rejects.toMatchObject({
      status: 429,
      code: "rate_limited",
      retryAfterMs: 42_000,
    });
    expect(calls).toBe(1);
  });

  test("Slice 1B member methods cover all 14 channel, thread, reaction, course, and lesson endpoints with Idempotency-Key", async () => {
    const seen: Array<{ method: string; url: string; idempotencyKey: string | null; body: unknown }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      expect(headers.get("authorization")).toBe(`Bearer ${TEST_APP_SECRET}`);
      expect(headers.get("x-polynet-member-token")).toBe(TEST_MEMBER_TOKEN);
      const url = String(input);
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      seen.push({
        method,
        url: url.replace("https://api.polynet.test", ""),
        idempotencyKey: headers.get("idempotency-key"),
        body,
      });
      return new Response(JSON.stringify({ ok: true, items: [], next_cursor: null, has_more: false }), {
        status: method === "POST" ? 201 : 200,
        headers: { "content-type": "application/json" },
      });
    });

    const app = createPolynetApp({
      appId: TEST_APP_ID,
      appSecret: TEST_APP_SECRET,
      apiOrigin: "https://api.polynet.test",
      fetch: fetchMock as unknown as typeof fetch,
    });
    const member = app.member(TEST_MEMBER_TOKEN);

    await member.channels.list({ section: "shared", limit: 10 });
    await member.threads.list("general", { cursor: "cur_1", limit: 20 });
    await member.threads.create("general", { text: "Hello world" }, { idempotencyKey: "k-thread-1" });
    await member.threads.get("thr_1");
    await member.threads.replies("thr_1", { limit: 15 });
    await member.threads.reply("thr_1", { text: "Nice!" }, { idempotencyKey: "k-reply-1" });
    await member.reactions.set(
      { target_type: "root", target_id: "thr_1", emoji: "🔥", on: true },
      { idempotencyKey: "k-react-1" },
    );
    await member.channels.markRead("general", { through_at_ms: 12345 }, { idempotencyKey: "k-read-1" });
    await member.courses.list({ limit: 10 });
    await member.courses.get("crs_1");
    await member.courses.lessons("crs_1", { limit: 25 });
    await member.lessons.get("les_1");
    await member.courses.progress("crs_1");
    await member.lessons.setDone("les_1", { done: true }, { idempotencyKey: "k-prog-1" });

    expect(seen.map((s) => `${s.method} ${s.url}`)).toEqual([
      "GET /apps/v1/member/channels?section=shared&limit=10",
      "GET /apps/v1/member/channels/general/threads?cursor=cur_1&limit=20",
      "POST /apps/v1/member/channels/general/threads",
      "GET /apps/v1/member/threads/thr_1",
      "GET /apps/v1/member/threads/thr_1/replies?limit=15",
      "POST /apps/v1/member/threads/thr_1/replies",
      "POST /apps/v1/member/reactions",
      "POST /apps/v1/member/channels/general/mark_read",
      "GET /apps/v1/member/courses?limit=10",
      "GET /apps/v1/member/courses/crs_1",
      "GET /apps/v1/member/courses/crs_1/lessons?limit=25",
      "GET /apps/v1/member/lessons/les_1",
      "GET /apps/v1/member/courses/crs_1/progress",
      "POST /apps/v1/member/lessons/les_1/progress",
    ]);

    expect(seen.filter((s) => s.method === "POST").map((s) => s.idempotencyKey)).toEqual([
      "k-thread-1",
      "k-reply-1",
      "k-react-1",
      "k-read-1",
      "k-prog-1",
    ]);

    await expect(
      member.threads.create("general", { text: "Missing key" }, { idempotencyKey: "" }),
    ).rejects.toMatchObject({ code: "invalid_idempotency_key" });
  });

  test("Slice 1C member methods cover all 7 pods, events, and call room handoff endpoints", async () => {
    const seen: Array<{ method: string; url: string; idempotencyKey: string | null; body: unknown }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      const url = String(input);
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      seen.push({
        method,
        url: url.replace("https://api.polynet.test", ""),
        idempotencyKey: headers.get("idempotency-key"),
        body,
      });
      return new Response(JSON.stringify({ ok: true, items: [], next_cursor: null, has_more: false }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    const app = createPolynetApp({
      appId: TEST_APP_ID,
      appSecret: TEST_APP_SECRET,
      apiOrigin: "https://api.polynet.test",
      fetch: fetchMock as unknown as typeof fetch,
    });
    const member = app.member(TEST_MEMBER_TOKEN);

    await member.pods.list({ limit: 10 });
    await member.pods.get("builders");
    await member.pods.requestJoin("builders", { idempotencyKey: "k-pod-1" });
    await member.events.list({ from: "2026-12-12T00:00:00Z", to: "2027-01-10T00:00:00Z", limit: 15 });
    await member.events.get("evt_1", { occurrenceStartsAt: "2026-12-15T18:00:00Z" });
    await member.events.callRoom("evt_1", { occurrenceStartsAt: "2026-12-15T18:00:00Z" });
    await member.events.joinCallRoom(
      "evt_1",
      { occurrence_starts_at: "2026-12-15T18:00:00Z" },
      { idempotencyKey: "k-call-1" },
    );

    expect(seen.map((s) => `${s.method} ${s.url}`)).toEqual([
      "GET /apps/v1/member/pods?limit=10",
      "GET /apps/v1/member/pods/builders",
      "POST /apps/v1/member/pods/builders/request_join",
      "GET /apps/v1/member/events?from=2026-12-12T00%3A00%3A00Z&to=2027-01-10T00%3A00%3A00Z&limit=15",
      "GET /apps/v1/member/events/evt_1?occurrence_starts_at=2026-12-15T18%3A00%3A00Z",
      "GET /apps/v1/member/events/evt_1/call_room?occurrence_starts_at=2026-12-15T18%3A00%3A00Z",
      "POST /apps/v1/member/events/evt_1/call_room_join",
    ]);
    expect(seen.filter((s) => s.method === "POST").map((s) => s.idempotencyKey)).toEqual([
      "k-pod-1",
      "k-call-1",
    ]);
  });

  test("Slice 1D guide methods cover all 5 endpoints plus waitForTurn progressive polling", async () => {
    const seen: Array<{ method: string; url: string; idempotencyKey: string | null }> = [];
    let pollCount = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      const url = String(input);
      const method = init?.method ?? "GET";
      seen.push({
        method,
        url: url.replace("https://api.polynet.test", ""),
        idempotencyKey: headers.get("idempotency-key"),
      });
      if (url.endsWith("/apps/v1/member/guide/turns/turn_1")) {
        pollCount += 1;
        return new Response(
          JSON.stringify({
            id: "turn_1",
            status: pollCount === 1 ? "running" : "completed",
            message:
              pollCount === 1
                ? null
                : { id: "msg_2", role: "assistant", text: "Welcome to Eon City.", created_at: "2026-12-12T19:00:00Z" },
            approval_id: null,
            error: null,
            poll_after_ms: pollCount === 1 ? 10 : null,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          id: "turn_1",
          status: "queued",
          items: [],
          next_cursor: null,
          has_more: false,
          active_turn_id: null,
        }),
        { status: method === "POST" ? 202 : 200, headers: { "content-type": "application/json" } },
      );
    });

    const app = createPolynetApp({
      appId: TEST_APP_ID,
      appSecret: TEST_APP_SECRET,
      apiOrigin: "https://api.polynet.test",
      fetch: fetchMock as unknown as typeof fetch,
    });
    const member = app.member(TEST_MEMBER_TOKEN);

    await member.guide.thread({ limit: 20 });
    await member.guide.sendTurn(
      { text: "Hello Eon", surface_context: { location: "promenade" } },
      { idempotencyKey: "k-turn-1" },
    );
    const done = await member.guide.waitForTurn("turn_1", { pollIntervalsMs: [10], timeoutMs: 2_000 });
    expect(done.status).toBe("completed");
    expect(done.message?.text).toBe("Welcome to Eon City.");
    await member.guide.approvals({ limit: 10 });
    await member.guide.answerApproval("apr_1", { answer: "yes" }, { idempotencyKey: "k-apr-1" });

    expect(seen.map((s) => `${s.method} ${s.url}`)).toEqual([
      "GET /apps/v1/member/guide/thread?limit=20",
      "POST /apps/v1/member/guide/turns",
      "GET /apps/v1/member/guide/turns/turn_1",
      "GET /apps/v1/member/guide/turns/turn_1",
      "GET /apps/v1/member/guide/approvals?limit=10",
      "POST /apps/v1/member/guide/approvals/apr_1/answer",
    ]);
    expect(seen.filter((s) => s.method === "POST").map((s) => s.idempotencyKey)).toEqual([
      "k-turn-1",
      "k-apr-1",
    ]);
  });

  test("parsePolynetError preserves admissionUrl and blockedReason on structured 409 errors", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/pods/founders/request_join")) {
        return Response.json(
          {
            error: {
              code: "pod_payment_required",
              message: "Join this paid pod on Polynet.",
              request_id: "req_pod_1",
              admission_url: "https://www.polynet.ai/c/eon-city",
            },
          },
          { status: 409 },
        );
      }
      return Response.json(
        {
          error: {
            code: "call_room_unavailable",
            message: "This room cannot be joined now.",
            request_id: "req_room_1",
            blocked_reason: "too_early",
          },
        },
        { status: 409 },
      );
    });

    const app = createPolynetApp({
      appId: TEST_APP_ID,
      appSecret: TEST_APP_SECRET,
      apiOrigin: "https://api.polynet.test",
      fetch: fetchMock as unknown as typeof fetch,
    });
    const member = app.member(TEST_MEMBER_TOKEN);

    await expect(member.pods.requestJoin("founders", { idempotencyKey: "k-pod-1" })).rejects.toMatchObject({
      name: "PolynetError",
      status: 409,
      code: "pod_payment_required",
      admissionUrl: "https://www.polynet.ai/c/eon-city",
      blockedReason: null,
    });

    await expect(
      member.events.joinCallRoom(
        "ev_1",
        { occurrence_starts_at: "2026-12-18T17:00:00Z" },
        { idempotencyKey: "k-room-1" },
      ),
    ).rejects.toMatchObject({
      name: "PolynetError",
      status: 409,
      code: "call_room_unavailable",
      admissionUrl: null,
      blockedReason: "too_early",
    });
  });
});
