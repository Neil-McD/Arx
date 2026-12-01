// @vitest-environment node
import { describe, expect, test } from "vitest";
import { handleEdgeRequest } from "../workers/polynet-edge/src/index";
import { appendSealedAuthSessionCookie } from "../workers/polynet-edge/src/cookies";
import type { EdgeEnv } from "../workers/polynet-edge/src/env";
import {
  cancelCloudRuntimeTurn,
  invokeCloudRuntimeTurn,
  shouldUseCloudflareAgentHarness,
} from "../shared/cloudRuntimeTransport";

const TEST_BRIDGE_SECRET = "edge-bridge-secret-64-chars-0123456789abcdef0123456789abcdef0123";
const CANONICAL_THREAD_KEY = "community-conversation:comm_abc:episode:1";

function makeEnv(
  onAgentFetch?: (req: Request) => Promise<Response>,
  overrides: Partial<EdgeEnv> = {},
): EdgeEnv {
  return {
    ARX_AUTH_BRIDGE_SECRET: TEST_BRIDGE_SECRET,
    ...(onAgentFetch
      ? {
          AGENT_WORKER: {
            fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
              const req = input instanceof Request ? input : new Request(input, init);
              return await onAgentFetch(req);
            },
          },
        }
      : {}),
    ...overrides,
  };
}

describe("Cloudflare Edge /api/agent/* Service Binding proxy (Slice 3)", () => {
  test("fails closed with 503 when AGENT_WORKER binding is absent", async () => {
    const res = await handleEdgeRequest(
      new Request("https://www.polynet.ai/api/agent/turn", {
        method: "POST",
        headers: {
          origin: "https://www.polynet.ai",
          "sec-fetch-site": "same-origin",
          authorization: "Bearer member_jwt",
          "content-type": "application/json",
        },
        body: JSON.stringify({ thread_id: CANONICAL_THREAD_KEY }),
      }),
      makeEnv(undefined),
    );
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ ok: false, code: "agent_worker_unavailable" });
  });

  test("blocks cross-origin POST and cross-origin WebSocket upgrades (CSRF / CSWSH)", async () => {
    let forwarded = false;
    const env = makeEnv(async () => {
      forwarded = true;
      return new Response("ok");
    });

    const crossPost = await handleEdgeRequest(
      new Request("https://www.polynet.ai/api/agent/turn", {
        method: "POST",
        headers: {
          origin: "https://evil.example",
          "sec-fetch-site": "cross-site",
          authorization: "Bearer member_jwt",
          "content-type": "application/json",
        },
        body: JSON.stringify({ thread_id: CANONICAL_THREAD_KEY }),
      }),
      env,
    );
    expect(crossPost.status).toBe(403);
    expect(await crossPost.json()).toMatchObject({ code: "csrf_origin_mismatch" });

    const crossWs = await handleEdgeRequest(
      new Request(`https://www.polynet.ai/api/agent/ws?threadKey=${encodeURIComponent(CANONICAL_THREAD_KEY)}`, {
        method: "GET",
        headers: {
          origin: "https://evil.example",
          upgrade: "websocket",
          authorization: "Bearer member_jwt",
        },
      }),
      env,
    );
    expect(crossWs.status).toBe(403);
    expect(forwarded).toBe(false);
  });

  test("rejects unauthenticated requests (401) and non-canonical legacy thread keys (400)", async () => {
    const env = makeEnv(async () => new Response("ok"));

    const noAuth = await handleEdgeRequest(
      new Request("https://www.polynet.ai/api/agent/turn", {
        method: "POST",
        headers: {
          origin: "https://www.polynet.ai",
          "sec-fetch-site": "same-origin",
          "content-type": "application/json",
        },
        body: JSON.stringify({ thread_id: CANONICAL_THREAD_KEY }),
      }),
      env,
    );
    expect(noAuth.status).toBe(401);
    expect(await noAuth.json()).toMatchObject({ code: "auth_session_required" });

    const legacyThread = await handleEdgeRequest(
      new Request("https://www.polynet.ai/api/agent/turn", {
        method: "POST",
        headers: {
          origin: "https://www.polynet.ai",
          "sec-fetch-site": "same-origin",
          authorization: "Bearer member_jwt",
          "content-type": "application/json",
        },
        body: JSON.stringify({ thread_id: "member-agent:comm_abc" }),
      }),
      env,
    );
    expect(legacyThread.status).toBe(400);
    expect(await legacyThread.json()).toMatchObject({ code: "agent_do_thread_key_invalid" });

    const mismatchedCommunity = await handleEdgeRequest(
      new Request("https://www.polynet.ai/api/agent/turn", {
        method: "POST",
        headers: {
          origin: "https://www.polynet.ai",
          "sec-fetch-site": "same-origin",
          authorization: "Bearer member_jwt",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          thread_id: CANONICAL_THREAD_KEY,
          community_id: "other_comm_999",
        }),
      }),
      env,
    );
    expect(mismatchedCommunity.status).toBe(400);
    expect(await mismatchedCommunity.json()).toMatchObject({ code: "community_id_mismatch" });
  });

  test("strips spoofed bridge/scope headers, derives communityId from thread_id, and forwards Bearer POST to AGENT_WORKER", async () => {
    let capturedReq: Request | null = null;
    let capturedBody = "";
    const env = makeEnv(async (req) => {
      capturedReq = req;
      capturedBody = await req.text();
      return new Response("event: start\ndata: {}\n\n", {
        status: 200,
        headers: { "content-type": "text/event-stream; charset=utf-8" },
      });
    });

    const res = await handleEdgeRequest(
      new Request("https://www.polynet.ai/api/agent/turn", {
        method: "POST",
        headers: {
          origin: "https://www.polynet.ai",
          "sec-fetch-site": "same-origin",
          authorization: "Bearer real_member_jwt",
          "content-type": "application/json",
          "x-arx-auth-bridge-secret": "spoofed_secret",
          "x-polynet-community-id": "spoofed_comm",
          "x-polynet-thread-key": "spoofed_thread",
        },
        body: JSON.stringify({
          thread_id: CANONICAL_THREAD_KEY,
          invocation_surface: "member_agent_dock",
          message: { text: "Hello" },
        }),
      }),
      env,
    );

    expect(res.status).toBe(200);
    expect(capturedReq).not.toBeNull();
    expect(capturedReq!.headers.get("x-arx-auth-bridge-secret")).toBe(TEST_BRIDGE_SECRET);
    expect(capturedReq!.headers.get("authorization")).toBe("Bearer real_member_jwt");
    expect(capturedReq!.headers.get("x-polynet-community-id")).toBe("comm_abc");
    expect(capturedReq!.headers.get("x-polynet-thread-key")).toBe(CANONICAL_THREAD_KEY);
    expect(JSON.parse(capturedBody)).toMatchObject({ thread_id: CANONICAL_THREAD_KEY });
  });

  test("authenticates same-origin WebSocket upgrade via sealed __Secure-arx-auth-session cookie", async () => {
    let capturedReq: Request | null = null;
    const env = makeEnv(async (req) => {
      capturedReq = req;
      return new Response(null, { status: 200, headers: { "x-ws-forwarded": "1" } });
    });

    const cookieHeaders = new Headers();
    const seedReq = new Request("https://www.polynet.ai/api/auth/session");
    await appendSealedAuthSessionCookie(
      cookieHeaders,
      seedReq,
      {
        v: 2,
        at: "sealed_workos_jwt_123",
        rt: "refresh_tok_123",
        exp: Math.floor(Date.now() / 1000) + 3600,
        u: { id: "u1", e: "member@polynet.ai", n: "Member" },
        ca: Date.now(),
        lu: Date.now(),
      },
      env,
    );
    const setCookie = cookieHeaders.get("set-cookie") ?? "";
    const cookiePair = setCookie.split(";")[0];

    const res = await handleEdgeRequest(
      new Request(
        `https://www.polynet.ai/api/agent/ws?threadKey=${encodeURIComponent(CANONICAL_THREAD_KEY)}`,
        {
          method: "GET",
          headers: {
            origin: "https://www.polynet.ai",
            upgrade: "websocket",
            connection: "Upgrade",
            "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
            "sec-websocket-version": "13",
            cookie: cookiePair,
          },
        },
      ),
      env,
    );

    expect(res.status).toBe(200);
    expect(capturedReq?.headers.get("authorization")).toBe("Bearer sealed_workos_jwt_123");
    expect(capturedReq?.headers.get("x-arx-auth-bridge-secret")).toBe(TEST_BRIDGE_SECRET);
    expect(capturedReq?.headers.get("x-polynet-community-id")).toBe("comm_abc");
    expect(capturedReq?.headers.get("upgrade")).toBe("websocket");
  });
});

describe("Studio flag-gated Cloudflare Pi harness transport (Slice 3)", () => {
  const canonicalPayload = {
    thread_id: CANONICAL_THREAD_KEY,
    invocation_surface: "member_agent_dock",
    surface_context: { kind: "community", community_slug: "builders" },
    idempotency_key: "run_1",
  };

  test("defaults OFF and routes to Convex /runtime/runtime_turn unless explicitly opted in", async () => {
    expect(shouldUseCloudflareAgentHarness(canonicalPayload, {})).toBe(false);
    expect(
      shouldUseCloudflareAgentHarness(canonicalPayload, { envAllowlist: "other-community" }),
    ).toBe(false);
    expect(
      shouldUseCloudflareAgentHarness(canonicalPayload, { envAllowlist: "builders" }),
    ).toBe(true);
    expect(
      shouldUseCloudflareAgentHarness(canonicalPayload, { localStorageValue: "1" }),
    ).toBe(true);
    expect(
      shouldUseCloudflareAgentHarness(canonicalPayload, { search: "?cf_agent=1" }),
    ).toBe(true);
    // Explicit ?cf_agent=0 overrides allowlist & localStorage
    expect(
      shouldUseCloudflareAgentHarness(canonicalPayload, {
        envAllowlist: "*",
        localStorageValue: "1",
        search: "?cf_agent=0",
      }),
    ).toBe(false);
    // Legacy or non-member_agent_dock turns NEVER opt in
    expect(
      shouldUseCloudflareAgentHarness(
        { ...canonicalPayload, thread_id: "member-agent:comm_abc" },
        { localStorageValue: "1" },
      ),
    ).toBe(false);
  });

  test("routes opted-in turns to /api/agent/turn, falls back on 503/404, and sends dual cancel on stop", async () => {
    const urls: string[] = [];
    let failCfOnce = true;
    const transport = {
      baseUrl: "https://wry-hawk-715.convex.site",
      fetchAuth: async (input: string) => {
        urls.push(input);
        if (input === "/api/agent/turn" && failCfOnce) {
          failCfOnce = false;
          return new Response(JSON.stringify({ ok: false, code: "agent_worker_unavailable" }), {
            status: 503,
          });
        }
        return new Response("ok", { status: 200 });
      },
    };

    // 1. Pre-stream 503 falls back cleanly to Convex /runtime/runtime_turn
    const fallbackRes = await invokeCloudRuntimeTurn({
      transport,
      session: {},
      payload: canonicalPayload,
      cfAgentOptInEnv: { localStorageValue: "1" },
    });
    expect(fallbackRes.status).toBe(200);
    expect(urls).toEqual([
      "/api/agent/turn",
      "https://wry-hawk-715.convex.site/runtime/runtime_turn",
    ]);

    // 2. When /api/agent/turn succeeds, cancelCloudRuntimeTurn calls BOTH /api/agent/stop AND /runtime/runtime_cancel
    urls.length = 0;
    const cfRes = await invokeCloudRuntimeTurn({
      transport,
      session: {},
      payload: canonicalPayload,
      cfAgentOptInEnv: { localStorageValue: "1" },
    });
    expect(cfRes.status).toBe(200);
    expect(urls).toEqual(["/api/agent/turn"]);

    urls.length = 0;
    await cancelCloudRuntimeTurn({
      transport,
      session: {},
      threadId: CANONICAL_THREAD_KEY,
      runId: "run_1",
    });
    expect(urls).toContain("/api/agent/stop");
    expect(urls).toContain("https://wry-hawk-715.convex.site/runtime/runtime_cancel");
  });

  test("tracks Cloudflare turns before admission resolves and does not let a stalled /api/agent/stop block cancel", async () => {
    const urls: string[] = [];
    let releaseTurn!: (res: Response) => void;
    let stopSignal: AbortSignal | null | undefined = null;

    const transport = {
      baseUrl: "https://wry-hawk-715.convex.site",
      fetchAuth: async (input: string, init: RequestInit) => {
        urls.push(input);
        if (input === "/api/agent/turn") {
          return await new Promise<Response>((resolve) => {
            releaseTurn = resolve;
          });
        }
        if (input === "/api/agent/stop") {
          stopSignal = init.signal;
          // Simulate a stalled Cloudflare stop endpoint that never resolves on its own.
          return await new Promise<Response>(() => {});
        }
        return new Response("cancelled", { status: 200 });
      },
    };

    const pendingTurn = invokeCloudRuntimeTurn({
      transport,
      session: {},
      payload: canonicalPayload,
      cfAgentOptInEnv: { localStorageValue: "1" },
    });

    // Press Stop while /api/agent/turn is still awaiting admission.
    const cancelRes = await cancelCloudRuntimeTurn({
      transport,
      session: {},
      threadId: CANONICAL_THREAD_KEY,
      runId: "run_early_stop",
    });
    expect(cancelRes.status).toBe(200);
    expect(urls).toEqual([
      "/api/agent/turn",
      "/api/agent/stop",
      "https://wry-hawk-715.convex.site/runtime/runtime_cancel",
    ]);
    expect(stopSignal).toBeInstanceOf(AbortSignal);

    releaseTurn(new Response("done", { status: 200 }));
    await pendingTurn;
  });
});
