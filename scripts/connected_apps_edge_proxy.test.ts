import { afterEach, describe, expect, test, vi } from "vitest";
import { handleEdgeRequest } from "../workers/polynet-edge/src/index";
import { matchConnectedAppRoute } from "../workers/polynet-edge/src/connectedAppsProxy";
import type { EdgeEnv, RateLimitBinding } from "../workers/polynet-edge/src/env";

const TEST_BRIDGE_SECRET = "edge-bridge-secret-xyz";
const TEST_MEMBER_TOKEN = `pmem_${"a".repeat(64)}`;
const TEST_ORIGIN = "https://eoncity.io";

function makeLimiter(allow = true): { binding: RateLimitBinding; keys: string[] } {
  const keys: string[] = [];
  return {
    keys,
    binding: {
      async limit({ key }) {
        keys.push(key);
        return { success: allow };
      },
    },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("polynet-edge /apps/v1/* front door & Guide SSE", () => {
  test("exact route matcher allows canonical connected-app routes and rejects unknown paths/methods", () => {
    expect(matchConnectedAppRoute("GET", "/apps/v1/public/config")).toBe("allowed");
    expect(matchConnectedAppRoute("GET", "/apps/v1/member/me")).toBe("allowed");
    expect(matchConnectedAppRoute("GET", "/apps/v1/member/changes")).toBe("allowed");
    expect(matchConnectedAppRoute("OPTIONS", "/apps/v1/member/changes")).toBe("allowed");
    expect(matchConnectedAppRoute("GET", "/apps/v1/member/characters")).toBe("allowed");
    expect(matchConnectedAppRoute("OPTIONS", "/apps/v1/member/characters")).toBe("allowed");
    expect(matchConnectedAppRoute("POST", "/apps/v1/member/characters")).toBe("method_not_allowed");
    for (const path of ["/apps/v1/member/members", "/apps/v1/member/members/owner"]) {
      expect(matchConnectedAppRoute("GET", path)).toBe("allowed");
      expect(matchConnectedAppRoute("OPTIONS", path)).toBe("allowed");
      expect(matchConnectedAppRoute("POST", path)).toBe("method_not_allowed");
    }
    expect(matchConnectedAppRoute("GET", "/apps/v1/member/members/owner/facts")).toBe("not_found");
    for (const [method, path] of [["POST", "edits"], ["POST", "attachments"], ["GET", "attachments/file_1"]]) {
      expect(matchConnectedAppRoute(method, "/apps/v1/member/" + path)).toBe("allowed");
      expect(matchConnectedAppRoute("OPTIONS", "/apps/v1/member/" + path)).toBe("allowed");
      expect(matchConnectedAppRoute(method === "GET" ? "POST" : "GET", "/apps/v1/member/" + path)).toBe("method_not_allowed");
    }
    for (const path of ["attachments/", "attachments/a/b", "attachments/a%2Fb", "edits/1"]) {
      expect(matchConnectedAppRoute("GET", "/apps/v1/member/" + path)).toBe("not_found");
    }
    expect(matchConnectedAppRoute("GET", "/apps/v1/member/guide/turns/gt_123/events")).toBe("allowed");
    expect(matchConnectedAppRoute("OPTIONS", "/apps/v1/member/guide/turns/gt_123/events")).toBe("allowed");
    expect(matchConnectedAppRoute("DELETE", "/apps/v1/member/me")).toBe("method_not_allowed");
    expect(matchConnectedAppRoute("GET", "/apps/v1/internal/secret")).toBe("not_found");
    expect(matchConnectedAppRoute("GET", "/apps/v1/connection")).toBe("allowed");
    expect(matchConnectedAppRoute("POST", "/apps/v1/connection")).toBe("method_not_allowed");
    expect(matchConnectedAppRoute("GET", "/apps/v1/doctor")).toBe("allowed");
    expect(matchConnectedAppRoute("POST", "/apps/v1/doctor")).toBe("method_not_allowed");
    expect(matchConnectedAppRoute("POST", "/apps/v1/doctor/test-event")).toBe("allowed");
    expect(matchConnectedAppRoute("GET", "/apps/v1/doctor/test-event")).toBe("method_not_allowed");
    expect(matchConnectedAppRoute("GET", "/apps/v1/connection/other")).toBe("not_found");
    expect(matchConnectedAppRoute("GET", "/apps/v1/member/guide/turns/../../etc/events")).toBe("not_found");
  });

  test("proxies attested GETs, strips internal headers, and enforces pre-Convex IP and token-hash limits with CORS on 429", async () => {
    const ipLimiter = makeLimiter(true);
    const tokenLimiter = makeLimiter(true);
    const seenUpstream: Array<{ url: string; headers: Headers }> = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        seenUpstream.push({ url: String(input), headers });
        return new Response(JSON.stringify({ community: { slug: "eon-city" } }), {
          status: 200,
          headers: {
            "content-type": "application/json",
            "access-control-allow-origin": TEST_ORIGIN,
            vary: "Origin",
            "x-polynet-app-id": "app_eon_1",
          },
        });
      }),
    );

    const env: EdgeEnv = {
      VITE_CONVEX_SITE_URL: "https://wry-hawk-715.convex.site",
      ARX_AUTH_BRIDGE_SECRET: TEST_BRIDGE_SECRET,
      CONNECTED_APP_IP_LIMITER: ipLimiter.binding,
      CONNECTED_APP_TOKEN_LIMITER: tokenLimiter.binding,
    };

    const res = await handleEdgeRequest(
      new Request("https://www.polynet.ai/apps/v1/member/me", {
        method: "GET",
        headers: {
          origin: TEST_ORIGIN,
          authorization: `Bearer ${TEST_MEMBER_TOKEN}`,
          "cf-connecting-ip": "203.0.113.10",
          // Caller attempting to spoof bridge secret must be overwritten.
          "x-arx-auth-bridge-secret": "spoofed",
        },
      }),
      env,
    );

    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBe(TEST_ORIGIN);
    expect(res.headers.has("x-polynet-app-id")).toBe(false);
    expect(res.headers.get("strict-transport-security")).toBe("max-age=63072000");
    expect(seenUpstream).toHaveLength(1);
    expect(seenUpstream[0].url).toBe("https://wry-hawk-715.convex.site/apps/v1/member/me");
    expect(seenUpstream[0].headers.get("x-arx-auth-bridge-secret")).toBe(TEST_BRIDGE_SECRET);

    // Rate limiters keyed by IP and sha256(token) (never raw token or Origin).
    expect(ipLimiter.keys).toEqual(["ip:203.0.113.10"]);
    expect(tokenLimiter.keys).toHaveLength(1);
    expect(tokenLimiter.keys[0]).toMatch(/^tok:[a-f0-9]{64}$/);
    expect(tokenLimiter.keys[0]).not.toContain(TEST_MEMBER_TOKEN);

    // Blocked IP returns 429 with safe CORS headers and Retry-After without touching Convex.
    const blockedIpRes = await handleEdgeRequest(
      new Request("https://www.polynet.ai/apps/v1/member/me", {
        method: "GET",
        headers: { origin: TEST_ORIGIN, "cf-connecting-ip": "203.0.113.99" },
      }),
      { ...env, CONNECTED_APP_IP_LIMITER: makeLimiter(false).binding },
    );
    expect(blockedIpRes.status).toBe(429);
    expect(blockedIpRes.headers.get("access-control-allow-origin")).toBe(TEST_ORIGIN);
    expect(blockedIpRes.headers.get("access-control-expose-headers")).toBe("Retry-After");
    expect(blockedIpRes.headers.get("retry-after")).toBe("60");
    expect(seenUpstream).toHaveLength(1);

    // Blocked token returns 429 with CORS headers without touching Convex.
    const blockedTokenRes = await handleEdgeRequest(
      new Request("https://www.polynet.ai/apps/v1/member/me", {
        method: "GET",
        headers: { origin: TEST_ORIGIN, authorization: `Bearer ${TEST_MEMBER_TOKEN}` },
      }),
      { ...env, CONNECTED_APP_TOKEN_LIMITER: makeLimiter(false).binding },
    );
    expect(blockedTokenRes.status).toBe(429);
    expect(blockedTokenRes.headers.get("access-control-allow-origin")).toBe(TEST_ORIGIN);
    expect(seenUpstream).toHaveLength(1);
  });

  test("files pass through as bytes with their own headers, and never by redirect", async () => {
    const upstream = vi.fn(async (_url: string, init: RequestInit) => new Response(init.method === "POST" ? "{}" : new Uint8Array([0, 255, 1]), { headers: {
      "content-type": "application/octet-stream", "cache-control": "private, no-store", "x-content-type-options": "nosniff" } }));
    vi.stubGlobal("fetch", upstream);
    const env: EdgeEnv = { VITE_CONVEX_SITE_URL: "https://synthetic.convex.site", ARX_AUTH_BRIDGE_SECRET: TEST_BRIDGE_SECRET };
    const named = { "x-polynet-posting-id": "posting", "x-polynet-channel-id": "room", "x-polynet-root-id": "root", "x-polynet-file-name": "a%20b.png" };
    const ask = (method: string, path: string, body?: BodyInit) => handleEdgeRequest(new Request("https://www.polynet.ai/apps/v1/member/" + path, {
      method, headers: { origin: TEST_ORIGIN, authorization: `Bearer ${TEST_MEMBER_TOKEN}`, cookie: "session=private", ...named }, ...(body ? { body } : {}) }), env);
    expect((await ask("POST", "attachments", new Uint8Array([1, 2, 3]))).status).toBe(200);
    const [url, sent] = upstream.mock.lastCall!;
    expect(url).toBe("https://synthetic.convex.site/apps/v1/member/attachments");
    // Streamed on, not read into the worker.
    expect(sent.body).toBeInstanceOf(ReadableStream);
    const headers = sent.headers as Headers;
    for (const [name, value] of Object.entries(named)) expect(headers.get(name)).toBe(value);
    expect(headers.has("cookie")).toBe(false);
    await ask("POST", "reactions", "{}");
    for (const name of Object.keys(named)) expect((upstream.mock.lastCall![1].headers as Headers).has(name), name).toBe(false);

    const file = await ask("GET", "attachments/file_1");
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(new Uint8Array([0, 255, 1]));
    expect(Object.fromEntries(file.headers)).toMatchObject({ "cache-control": "private, no-store", "x-content-type-options": "nosniff" });
    upstream.mockImplementation(async () => new Response(null, { status: 302, headers: { location: "https://storage.example/signed" } }));
    const moved = await ask("GET", "attachments/file_1");
    expect([moved.status, moved.headers.get("location"), moved.headers.get("cache-control")]).toEqual([503, null, "private, no-store"]);
    expect(await moved.json()).toMatchObject({ error: { code: "service_unavailable" } });
  });

  test("Guide SSE route authorizes via Convex query, streams live DO SSE with Last-Event-ID, and shortcuts settled turns", async () => {
    const doCalls: Request[] = [];
    const agentWorker = {
      fetch: vi.fn(async (input: RequestInfo | URL) => {
        const req = input instanceof Request ? input : new Request(String(input));
        doCalls.push(req);
        return new Response(
          `id: 2\nevent: delta\ndata: {"turn_id":"gt_1","delta":"Hi"}\n\nid: 3\nevent: done\ndata: {"turn_id":"gt_1"}\n\n`,
          { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8" } },
        );
      }),
    };

    let turnStatus = "running";
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        expect(String(input)).toBe("https://wry-hawk-715.convex.site/apps/v1/member/guide/turns/gt_1");
        expect(headers.get("x-arx-auth-bridge-secret")).toBe(TEST_BRIDGE_SECRET);
        expect(headers.get("x-polynet-include-stream-scope")).toBe("1");
        return Response.json(
          {
            id: "gt_1",
            status: turnStatus,
            message: null,
            approval_id: null,
            error: null,
            poll_after_ms: turnStatus === "running" ? 3000 : null,
            _stream_scope: {
              appId: "app_eon_1",
              userId: "user_1",
              communityId: "comm_1",
              threadId: "thread_1",
              runId: "ag_1",
              turnId: "gt_1",
            },
          },
          {
            status: 200,
            headers: {
              "access-control-allow-origin": TEST_ORIGIN,
              vary: "Origin",
              "x-polynet-app-id": "app_eon_1",
            },
          },
        );
      }),
    );

    const env: EdgeEnv = {
      VITE_CONVEX_SITE_URL: "https://wry-hawk-715.convex.site",
      ARX_AUTH_BRIDGE_SECRET: TEST_BRIDGE_SECRET,
      AGENT_WORKER: agentWorker,
    };

    // Active turn streams straight from AGENT_WORKER with Last-Event-ID and zero member credentials forwarded.
    const liveRes = await handleEdgeRequest(
      new Request("https://www.polynet.ai/apps/v1/member/guide/turns/gt_1/events", {
        method: "GET",
        headers: {
          origin: TEST_ORIGIN,
          authorization: `Bearer ${TEST_MEMBER_TOKEN}`,
          "last-event-id": "1",
        },
      }),
      env,
    );
    expect(liveRes.status).toBe(200);
    expect(liveRes.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");
    expect(liveRes.headers.get("access-control-allow-origin")).toBe(TEST_ORIGIN);
    expect(await liveRes.text()).toContain(`event: delta\ndata: {"turn_id":"gt_1","delta":"Hi"}`);
    expect(doCalls).toHaveLength(1);
    expect(doCalls[0].headers.get("last-event-id")).toBe("1");
    expect(doCalls[0].headers.get("x-polynet-run-id")).toBe("ag_1");
    expect(doCalls[0].headers.has("authorization")).toBe(false);
    expect(doCalls[0].headers.has("x-polynet-member-token")).toBe(false);

    // Already-completed turn emits one terminal frame without waking AGENT_WORKER.
    turnStatus = "completed";
    const doneRes = await handleEdgeRequest(
      new Request("https://www.polynet.ai/apps/v1/member/guide/turns/gt_1/events", {
        method: "GET",
        headers: { origin: TEST_ORIGIN, authorization: `Bearer ${TEST_MEMBER_TOKEN}` },
      }),
      env,
    );
    expect(doneRes.status).toBe(200);
    expect(doneRes.headers.get("access-control-allow-origin")).toBe(TEST_ORIGIN);
    expect(await doneRes.text()).toBe(`event: done\ndata: {"turn_id":"gt_1"}\n\n`);
    expect(doCalls).toHaveLength(1);
  });
});
