// Service Binding proxy from polynet-web to polynet-agent (CommunityAgentDO)
// (docs/specs/cloudflare-pi-harness-v1.md, Slice 3).
//
// Enforces same-origin CSRF/CSWSH checks, verifies authenticated actor session
// (Bearer JWT or sealed __Secure-arx-auth-session cookie), derives communityId
// strictly from canonical community-conversation thread keys, and injects
// X-Arx-Auth-Bridge-Secret before calling env.AGENT_WORKER.fetch(...).
import { isSameOriginPost } from "./bridge";
import { getRequestOrigin, readSealedAuthSession } from "./cookies";
import { readEnv, type EdgeEnv } from "./env";

const CANONICAL_CONVERSATION_THREAD_KEY_RE =
  /^community-conversation:([^:\s/]+):episode:([1-9][0-9]*)$/;

const ALLOWED_POST_PATHS = new Set([
  "/api/agent/turn",
  "/api/agent/stop",
  "/api/agent/steer",
  "/api/agent/resume",
]);
const ALLOWED_GET_PATHS = new Set(["/api/agent/status", "/api/agent/ws"]);

function jsonResponse(status: number, payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

function extractBearerJwt(request: Request): string | null {
  const raw = String(request.headers.get("authorization") ?? "").trim();
  const match = /^Bearer\s+(.+)$/i.exec(raw);
  const token = match?.[1]?.trim() ?? "";
  return token.length > 0 ? token : null;
}

export function parseCanonicalCommunityThreadKey(
  threadKey: string | null | undefined,
): { communityId: string; threadKey: string } | null {
  const trimmed = String(threadKey ?? "").trim();
  if (!trimmed || trimmed.length > 256 || trimmed.includes("..")) return null;
  const match = CANONICAL_CONVERSATION_THREAD_KEY_RE.exec(trimmed);
  if (!match) return null;
  const communityId = match[1];
  if (!communityId || communityId.length > 128) return null;
  return { communityId, threadKey: trimmed };
}

function isSameOriginWebSocketOrGet(request: Request, isWebSocket: boolean): boolean {
  const origin = String(request.headers.get("origin") ?? "").trim();
  const expectedOrigin = getRequestOrigin(request);
  if (isWebSocket) {
    // WebSocket upgrades MUST come from a verified same-origin Origin header (CSWSH defense).
    return origin.length > 0 && origin === expectedOrigin;
  }
  if (!origin) return true;
  return origin === expectedOrigin;
}

export async function handleAgentProxyRequest(
  request: Request,
  env: EdgeEnv,
): Promise<Response> {
  const url = new URL(request.url);
  const { pathname } = url;

  const isPost = request.method === "POST" && ALLOWED_POST_PATHS.has(pathname);
  const isGet = request.method === "GET" && ALLOWED_GET_PATHS.has(pathname);
  if (!isPost && !isGet) {
    return jsonResponse(405, {
      ok: false,
      code: "method_not_allowed",
      message: "Method or agent endpoint not allowed.",
    });
  }

  if (!env.AGENT_WORKER) {
    return jsonResponse(503, {
      ok: false,
      code: "agent_worker_unavailable",
      message: "Cloudflare agent worker binding is not available on this origin.",
    });
  }

  const bridgeSecret = readEnv(env, "ARX_AUTH_BRIDGE_SECRET");
  if (!bridgeSecret) {
    return jsonResponse(503, {
      ok: false,
      code: "auth_bridge_not_configured",
      message: "Auth bridge secret is not configured.",
    });
  }

  const isWebSocket = pathname === "/api/agent/ws";
  if (isPost) {
    if (!isSameOriginPost(request, { rejectNavigate: true })) {
      return jsonResponse(403, {
        ok: false,
        code: "csrf_origin_mismatch",
        message: "Cross-origin agent requests are not allowed.",
      });
    }
  } else if (!isSameOriginWebSocketOrGet(request, isWebSocket)) {
    return jsonResponse(403, {
      ok: false,
      code: "csrf_origin_mismatch",
      message: "Cross-origin agent requests are not allowed.",
    });
  }

  // Authenticate actor via Bearer JWT or sealed __Secure-arx-auth-session cookie.
  // Forward edge-verified x-polynet-actor-id ONLY when the actor JWT came from
  // (or matches) the AES-256-GCM sealed session cookie so refreshes/tabs stay
  // authorized across JWT rotations without trusting unverified JWT claims.
  let actorJwt = extractBearerJwt(request);
  let verifiedActorId: string | null = null;
  const sealed = await readSealedAuthSession(request, env);
  if (sealed.status === "ok" && sealed.session.at.trim()) {
    const sealedToken = sealed.session.at.trim();
    const sealedUserId = String(sealed.session.u?.id ?? "").trim();
    if (!actorJwt) {
      actorJwt = sealedToken;
      if (sealedUserId) verifiedActorId = sealedUserId;
    } else if (actorJwt === sealedToken && sealedUserId) {
      verifiedActorId = sealedUserId;
    }
  }
  if (!actorJwt) {
    return jsonResponse(401, {
      ok: false,
      code: "auth_session_required",
      message: "Authenticated session is required.",
    });
  }

  // Derive communityId and threadKey strictly from canonical community-conversation thread keys.
  let rawBodyText: string | null = null;
  let parsedScope: { communityId: string; threadKey: string } | null = null;
  let claimedCommunityId: string | null = null;

  if (isPost) {
    try {
      rawBodyText = await request.text();
    } catch {
      return jsonResponse(400, {
        ok: false,
        code: "invalid_request",
        message: "Failed to read request body.",
      });
    }
    let body: Record<string, unknown> | null = null;
    try {
      const parsed: unknown = rawBodyText ? JSON.parse(rawBodyText) : null;
      body = parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      body = null;
    }
    if (!body) {
      return jsonResponse(400, {
        ok: false,
        code: "invalid_request",
        message: "Valid JSON payload is required.",
      });
    }
    parsedScope = parseCanonicalCommunityThreadKey(
      typeof body.thread_id === "string"
        ? body.thread_id
        : typeof body.thread_key === "string"
          ? body.thread_key
          : null,
    );
    if (typeof body.community_id === "string" && body.community_id.trim()) {
      claimedCommunityId = body.community_id.trim();
    }
  } else {
    parsedScope = parseCanonicalCommunityThreadKey(
      url.searchParams.get("threadKey") ?? url.searchParams.get("thread_id"),
    );
    const queryCommunityId = (
      url.searchParams.get("communityId") ??
      url.searchParams.get("community_id") ??
      ""
    ).trim();
    if (queryCommunityId) {
      claimedCommunityId = queryCommunityId;
    }
  }

  if (!parsedScope) {
    return jsonResponse(400, {
      ok: false,
      code: "agent_do_thread_key_invalid",
      message: "Canonical community-conversation thread key is required.",
    });
  }
  if (claimedCommunityId && claimedCommunityId !== parsedScope.communityId) {
    return jsonResponse(400, {
      ok: false,
      code: "community_id_mismatch",
      message: "community_id does not match canonical community-conversation thread key.",
    });
  }

  // Build authoritative forwarded headers (never trusting caller-supplied bridge or scope headers).
  const forwardedHeaders = new Headers();
  const contentType = request.headers.get("content-type");
  if (contentType) forwardedHeaders.set("content-type", contentType);
  const accept = request.headers.get("accept");
  if (accept) forwardedHeaders.set("accept", accept);
  const requestId = request.headers.get("x-arx-request-id");
  if (requestId) forwardedHeaders.set("x-arx-request-id", requestId);

  if (isWebSocket) {
    for (const wsHeader of [
      "upgrade",
      "connection",
      "sec-websocket-key",
      "sec-websocket-version",
      "sec-websocket-protocol",
      "sec-websocket-extensions",
    ]) {
      const val = request.headers.get(wsHeader);
      if (val) forwardedHeaders.set(wsHeader, val);
    }
  }

  forwardedHeaders.set("x-arx-auth-bridge-secret", bridgeSecret);
  forwardedHeaders.set("authorization", `Bearer ${actorJwt}`);
  forwardedHeaders.set("x-polynet-community-id", parsedScope.communityId);
  forwardedHeaders.set("x-polynet-thread-key", parsedScope.threadKey);
  if (verifiedActorId) {
    forwardedHeaders.set("x-polynet-actor-id", verifiedActorId);
  }

  const upstreamUrl = new URL(pathname, "https://polynet-agent.internal");
  const upstreamRequest = new Request(upstreamUrl.toString(), {
    method: request.method,
    headers: forwardedHeaders,
    ...(isPost ? { body: rawBodyText } : null),
  });

  return await env.AGENT_WORKER.fetch(upstreamRequest);
}

// Convex only. Never use the browser session or forward arbitrary headers.
export async function dispatchMemberGuide(request: Request, env: EdgeEnv): Promise<Response> {
  const expected = readEnv(env, "ARX_AUTH_BRIDGE_SECRET");
  const provided = request.headers.get("x-arx-auth-bridge-secret") ?? "";
  const ticket = request.headers.get("x-polynet-guide-ticket");
  let diff = expected.length ^ provided.length;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ provided.charCodeAt(i);
  if (request.method !== "POST" || !expected || diff || !ticket || request.headers.has("cookie") ||
      request.headers.has("authorization") || request.headers.has("x-polynet-member-token")) {
    return jsonResponse(401, { ok: false, code: "guide_credential_invalid" });
  }
  if (!env.AGENT_WORKER) return jsonResponse(503, { ok: false, code: "guide_unavailable" });
  return env.AGENT_WORKER.fetch(new Request("https://polynet-agent.internal/api/internal/guide/dispatch", {
    method: "POST", headers: { "content-type": "application/json", "x-arx-auth-bridge-secret": expected,
      "x-polynet-guide-ticket": ticket }, body: await request.text(),
  }));
}
