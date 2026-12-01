// @vitest-environment node
import { describe, expect, test } from "vitest";
import { handleEdgeRequest } from "../workers/polynet-edge/src/index";
import { appendSealedAuthSessionCookie } from "../workers/polynet-edge/src/cookies";
import type { EdgeEnv } from "../workers/polynet-edge/src/env";
import {
  buildCloudflareAgentWsUrl,
  cancelCloudRuntimeTurn,
  invokeCloudRuntimeTurn,
  isCloudflareAgentTurnActive,
  markCloudflareAgentTurnActive,
  openCloudflareAgentWebSocket,
  resumeCloudRuntimeTurn,
  shouldUseCloudflareAgentHarness,
  steerCloudRuntimeTurn,
  type CloudflareAgentStreamEvent,
  type CloudflareAgentWsLike,
} from "../shared/cloudRuntimeTransport";
import { applyCloudflareWsEventToStreamingState } from "../shared/cloudflareAgentEventAdapter";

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
    expect(capturedReq?.headers.get("x-polynet-actor-id")).toBe("u1");
    expect(capturedReq?.headers.get("upgrade")).toBe("websocket");

    // Spoofed x-polynet-actor-id is stripped, and mismatched Bearer+cookie does NOT inherit cookie actorId
    capturedReq = null;
    const mismatchRes = await handleEdgeRequest(
      new Request("https://www.polynet.ai/api/agent/turn", {
        method: "POST",
        headers: {
          origin: "https://www.polynet.ai",
          "sec-fetch-site": "same-origin",
          authorization: "Bearer different_user_jwt",
          cookie: cookiePair,
          "x-polynet-actor-id": "spoofed_actor_999",
          "content-type": "application/json",
        },
        body: JSON.stringify({ thread_id: CANONICAL_THREAD_KEY }),
      }),
      env,
    );
    expect(mismatchRes.status).toBe(200);
    expect(capturedReq?.headers.get("authorization")).toBe("Bearer different_user_jwt");
    expect(capturedReq?.headers.get("x-polynet-actor-id")).toBeNull();
  });
});

describe("Studio flag-gated Cloudflare Pi harness transport (Slice 3)", () => {
  const canonicalPayload = {
    thread_id: CANONICAL_THREAD_KEY,
    invocation_surface: "member_agent_dock",
    surface_context: { kind: "community", community_slug: "builders" },
    idempotency_key: "run_1",
  };

  test("defaults ON on Cloudflare origins, OFF on local/Vercel previews, and honors kill switches & allowlists", async () => {
    // Production and Cloudflare staging origins default ON
    expect(
      shouldUseCloudflareAgentHarness(canonicalPayload, { hostname: "www.polynet.ai" }),
    ).toBe(true);
    expect(
      shouldUseCloudflareAgentHarness(canonicalPayload, {
        hostname: "polynet-web-staging.polynet-ai.workers.dev",
      }),
    ).toBe(true);
    // Local Vite dev and Vercel preview hosts default OFF unless explicitly opted in
    expect(
      shouldUseCloudflareAgentHarness(canonicalPayload, { hostname: "localhost" }),
    ).toBe(false);
    expect(
      shouldUseCloudflareAgentHarness(canonicalPayload, {
        hostname: "polynet-staging-abc.vercel.app",
      }),
    ).toBe(false);
    expect(
      shouldUseCloudflareAgentHarness(canonicalPayload, {
        hostname: "localhost",
        search: "?cf_agent=1",
      }),
    ).toBe(true);
    // Env allowlist and authoritative global kill switch ("off" overrides browser opt-ins)
    expect(
      shouldUseCloudflareAgentHarness(canonicalPayload, {
        hostname: "www.polynet.ai",
        envAllowlist: "off",
        localStorageValue: "1",
        search: "?cf_agent=1",
      }),
    ).toBe(false);
    expect(
      shouldUseCloudflareAgentHarness(canonicalPayload, {
        hostname: "www.polynet.ai",
        envAllowlist: "other-community",
      }),
    ).toBe(false);
    expect(
      shouldUseCloudflareAgentHarness(canonicalPayload, {
        hostname: "www.polynet.ai",
        envAllowlist: "builders",
      }),
    ).toBe(true);
    // Explicit ?cf_agent=0 and localStorage="0" override default-ON and allowlist
    expect(
      shouldUseCloudflareAgentHarness(canonicalPayload, {
        hostname: "www.polynet.ai",
        envAllowlist: "*",
        localStorageValue: "1",
        search: "?cf_agent=0",
      }),
    ).toBe(false);
    expect(
      shouldUseCloudflareAgentHarness(canonicalPayload, {
        hostname: "www.polynet.ai",
        localStorageValue: "0",
      }),
    ).toBe(false);
    // Legacy or non-member_agent_dock turns NEVER route to Cloudflare DO
    expect(
      shouldUseCloudflareAgentHarness(
        { ...canonicalPayload, thread_id: "member-agent:comm_abc" },
        { hostname: "www.polynet.ai", localStorageValue: "1" },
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

describe("Slice 3B: Mid-turn Steer + Hibernating WebSocket live sync", () => {
  test("steerCloudRuntimeTurn handles 200 steered, 409 no_active_run, and 503 unavailable", async () => {
    markCloudflareAgentTurnActive(CANONICAL_THREAD_KEY, true);
    let nextResponse = new Response(JSON.stringify({ ok: true, run_id: "run_9" }), { status: 200 });
    const capturedBodies: string[] = [];
    const transport = {
      baseUrl: "https://wry-hawk-715.convex.site",
      fetchAuth: async (input: string, init: RequestInit) => {
        expect(input).toBe("/api/agent/steer");
        capturedBodies.push(String(init.body ?? ""));
        return nextResponse;
      },
    };

    const ok = await steerCloudRuntimeTurn({
      transport,
      session: {},
      threadId: CANONICAL_THREAD_KEY,
      text: "Focus on billing instead",
      operationId: "op_steer_1",
    });
    expect(ok).toEqual({ status: "steered", httpStatus: 200, runId: "run_9" });
    expect(JSON.parse(capturedBodies[0]!)).toEqual({
      thread_id: CANONICAL_THREAD_KEY,
      text: "Focus on billing instead",
      operation_id: "op_steer_1",
    });
    expect(isCloudflareAgentTurnActive(CANONICAL_THREAD_KEY)).toBe(true);

    // 409 no_active_run clears the active CF turn marker so Studio falls through to normal send.
    nextResponse = new Response(JSON.stringify({ ok: false, code: "no_active_run" }), { status: 409 });
    const finished = await steerCloudRuntimeTurn({
      transport,
      session: {},
      threadId: CANONICAL_THREAD_KEY,
      text: "Follow-up",
    });
    expect(finished).toEqual({ status: "no_active_run", httpStatus: 409 });
    expect(isCloudflareAgentTurnActive(CANONICAL_THREAD_KEY)).toBe(false);

    // 503 unavailable reports cleanly without throwing.
    nextResponse = new Response(JSON.stringify({ ok: false }), { status: 503 });
    const unavailable = await steerCloudRuntimeTurn({
      transport,
      session: {},
      threadId: CANONICAL_THREAD_KEY,
      text: "Retry",
    });
    expect(unavailable).toEqual({ status: "unavailable", httpStatus: 503 });
  });

  test("openCloudflareAgentWebSocket builds wss URL, parses AgentStreamEvent frames, and sends commands only when open", () => {
    expect(
      buildCloudflareAgentWsUrl(CANONICAL_THREAD_KEY, { protocol: "https:", host: "www.polynet.ai" }),
    ).toBe(
      `wss://www.polynet.ai/api/agent/ws?threadKey=${encodeURIComponent(CANONICAL_THREAD_KEY)}`,
    );
    expect(
      buildCloudflareAgentWsUrl("member-agent:legacy", { protocol: "https:", host: "www.polynet.ai" }),
    ).toBeNull();

    const sent: string[] = [];
    let latestSocket: FakeWs | null = null;
    class FakeWs implements CloudflareAgentWsLike {
      readyState = 0;
      onopen: ((event: unknown) => void) | null = null;
      onmessage: ((event: { data: unknown }) => void) | null = null;
      onclose: ((event: { code?: number; reason?: string }) => void) | null = null;
      onerror: ((event: unknown) => void) | null = null;
      closed = false;
      constructor(public readonly url: string) {
        latestSocket = this;
      }
      send(data: string) {
        sent.push(data);
      }
      close() {
        this.closed = true;
        this.readyState = 3;
      }
    }

    const received: CloudflareAgentStreamEvent[] = [];
    const handle = openCloudflareAgentWebSocket({
      threadKey: CANONICAL_THREAD_KEY,
      locationOverride: { protocol: "https:", host: "www.polynet.ai" },
      WebSocketCtor: FakeWs,
      onEvent: (ev) => received.push(ev),
    });
    expect(handle).not.toBeNull();

    // Not open yet: ping/steer are no-ops
    handle!.sendPing();
    expect(sent).toHaveLength(0);

    // Open socket and send ping
    latestSocket!.readyState = 1;
    latestSocket!.onopen?.({});
    handle!.sendPing();
    expect(sent.map((s) => JSON.parse(s))).toEqual([{ type: "ping" }]);

    // Malformed frame is ignored; valid status & delta frames are delivered
    latestSocket!.onmessage?.({ data: "not json" });
    latestSocket!.onmessage?.({
      data: JSON.stringify({
        event: "status",
        data: { active: true, run_id: "run_ws_1", full_content: "Partial", tools: [] },
      }),
    });
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({ event: "status", data: { active: true, run_id: "run_ws_1" } });

    // Closing suppresses subsequent callbacks
    handle!.close();
    latestSocket!.onmessage?.({
      data: JSON.stringify({
        event: "delta",
        data: { run_id: "run_ws_1", delta: " more", full_content: "Partial more" },
      }),
    });
    expect(received).toHaveLength(1);
  });

  test("applyCloudflareWsEventToStreamingState hydrates refresh snapshot, translates tool events, and reloads on done", () => {
    // 1. Page reload receives status { active: true } with partial text and 1 running tool
    const step1 = applyCloudflareWsEventToStreamingState({
      current: null,
      nowIso: "2026-12-01T00:00:00.000Z",
      event: {
        event: "status",
        data: {
          active: true,
          run_id: "run_live_1",
          full_content: "Checking members…",
          tools: [{ call_id: "call_1", tool_name: "polynet_read", status: "running" }],
        },
      },
    });
    expect(step1.cfTurnActive).toBe(true);
    expect(step1.shouldReloadMessages).toBe(false);
    expect(step1.nextState?.streamTransport).toBe("ws");
    expect(step1.nextState?.content).toBe("Checking members…");
    expect(step1.nextState?.runtimeEvents?.map((e) => e.event_type)).toEqual([
      "run_started",
      "tool_call_started",
    ]);

    // 2. Live tool_finish + delta stream cleanly on top of hydrated state
    const step2 = applyCloudflareWsEventToStreamingState({
      current: step1.nextState,
      nowIso: "2026-12-01T00:00:01.000Z",
      event: {
        event: "tool_finish",
        data: {
          run_id: "run_live_1",
          call_id: "call_1",
          tool_name: "polynet_read",
          status: "ok",
        },
      },
    });
    expect(step2.nextState?.runtimeEvents?.map((e) => e.event_type)).toEqual([
      "run_started",
      "tool_call_started",
      "tool_call_finished",
    ]);

    const step3 = applyCloudflareWsEventToStreamingState({
      current: step2.nextState,
      event: {
        event: "delta",
        data: {
          run_id: "run_live_1",
          delta: " 12 active.",
          full_content: "Checking members… 12 active.",
        },
      },
    });
    expect(step3.nextState?.content).toBe("Checking members… 12 active.");

    // 3. Turn completes -> clears streaming state & signals canonical Convex message reload
    const step4 = applyCloudflareWsEventToStreamingState({
      current: step3.nextState,
      event: {
        event: "done",
        data: {
          run_id: "run_live_1",
          content: "Checking members… 12 active.",
          full_content: "Checking members… 12 active.",
          status: "ok",
        },
      },
    });
    expect(step4.nextState).toBeNull();
    expect(step4.shouldReloadMessages).toBe(true);
    expect(step4.cfTurnActive).toBe(false);

    // 4. Idle status { active: false } on initial connect does NOT trigger a redundant reload,
    //    but on a resync (reconnect / visibilitychange ping) it DOES reload canonical messages.
    const idleInitial = applyCloudflareWsEventToStreamingState({
      current: null,
      isResync: false,
      event: {
        event: "status",
        data: { active: false, run_id: null, full_content: "", tools: [] },
      },
    });
    expect(idleInitial.nextState).toBeNull();
    expect(idleInitial.shouldReloadMessages).toBe(false);
    expect(idleInitial.cfTurnActive).toBe(false);

    const idleResync = applyCloudflareWsEventToStreamingState({
      current: null,
      isResync: true,
      event: {
        event: "status",
        data: { active: false, run_id: null, full_content: "", tools: [] },
      },
    });
    expect(idleResync.nextState).toBeNull();
    expect(idleResync.shouldReloadMessages).toBe(true);
    expect(idleResync.cfTurnActive).toBe(false);

    // 5. Parked event clears streaming state cleanly without reloading or raising an error
    const parked = applyCloudflareWsEventToStreamingState({
      current: step3.nextState,
      event: {
        event: "parked",
        data: { run_id: "run_live_1", question_id: "q_approve_1", question: "Post this?" },
      },
    });
    expect(parked.nextState).toBeNull();
    expect(parked.shouldReloadMessages).toBe(false);
    expect(parked.cfTurnActive).toBe(false);
  });

  test("Slice 4A-2: edge proxy forwards POST /api/agent/resume with same-origin + double auth and resumeCloudRuntimeTurn calls it cleanly", async () => {
    let forwardedUrl = "";
    let forwardedHeaders: Headers | null = null;
    let forwardedBody = "";
    const env = makeEnv(async (req) => {
      forwardedUrl = req.url;
      forwardedHeaders = req.headers;
      forwardedBody = await req.text();
      return new Response(JSON.stringify({ ok: true, resumed: true, run_id: "run_p1", question_id: "q_1" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    // Cross-origin POST /api/agent/resume fails closed with 403
    const crossOrigin = await handleEdgeRequest(
      new Request("https://www.polynet.ai/api/agent/resume", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "https://evil.example",
          authorization: "Bearer actor_jwt_1",
        },
        body: JSON.stringify({ thread_id: CANONICAL_THREAD_KEY, question_id: "q_1" }),
      }),
      env,
    );
    expect(crossOrigin.status).toBe(403);

    // Same-origin POST /api/agent/resume forwards bridge secret, actor JWT, and derived scope
    const sameOrigin = await handleEdgeRequest(
      new Request("https://www.polynet.ai/api/agent/resume", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "https://www.polynet.ai",
          authorization: "Bearer actor_jwt_1",
        },
        body: JSON.stringify({ thread_id: CANONICAL_THREAD_KEY, question_id: "q_1" }),
      }),
      env,
    );
    expect(sameOrigin.status).toBe(200);
    expect(forwardedUrl).toBe("https://polynet-agent.internal/api/agent/resume");
    expect(forwardedHeaders?.get("x-arx-auth-bridge-secret")).toBe(TEST_BRIDGE_SECRET);
    expect(forwardedHeaders?.get("x-polynet-community-id")).toBe("comm_abc");
    expect(forwardedHeaders?.get("x-polynet-thread-key")).toBe(CANONICAL_THREAD_KEY);
    expect(JSON.parse(forwardedBody)).toEqual({ thread_id: CANONICAL_THREAD_KEY, question_id: "q_1" });

    // Client helper resumeCloudRuntimeTurn sends POST /api/agent/resume and marks CF turn active when resumed
    markCloudflareAgentTurnActive(CANONICAL_THREAD_KEY, false);
    const resumed = await resumeCloudRuntimeTurn({
      fetchAuth: async (input, init) => {
        expect(input).toBe("/api/agent/resume");
        expect(JSON.parse(String(init.body))).toEqual({
          thread_id: CANONICAL_THREAD_KEY,
          question_id: "q_1",
        });
        return new Response(JSON.stringify({ ok: true, resumed: true }), { status: 200 });
      },
      session: {},
      threadId: CANONICAL_THREAD_KEY,
      questionId: "q_1",
    });
    expect(resumed).toEqual({ resumed: true, httpStatus: 200 });
    expect(isCloudflareAgentTurnActive(CANONICAL_THREAD_KEY)).toBe(true);
    markCloudflareAgentTurnActive(CANONICAL_THREAD_KEY, false);
  });
});
