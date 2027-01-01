// Edge front door for Connected Apps (`/apps/v1/*`) on `polynet-web`
// (Phase 1 Slice 1.2):
// - Enforces an exact route allowlist (never proxies arbitrary Convex paths).
// - Applies Cloudflare Workers Rate Limiting before/after auth (never keyed on
//   unverified Origin).
// - Injects `x-arx-auth-bridge-secret` attestation so Convex runs GET reads as
//   pure queries with zero write contention.
// - Serves `GET /apps/v1/member/guide/turns/:id/events` via SSE straight from
//   `CommunityAgentDO` after one live Convex authorization query.
import { readConvexPublicKey, readConvexRuntimeUrl } from "./bridge";
import { readEnv, type EdgeEnv, type RateLimitBinding } from "./env";

const SAFE_SEGMENT = "[A-Za-z0-9_-]{1,128}";
const GUIDE_TURN_EVENTS_RE = new RegExp(`^/apps/v1/member/guide/turns/(${SAFE_SEGMENT})/events$`);

// Files on posts and replies in PolyNet for Mac: bytes each way, and the only
// routes with their own request headers.
const ATTACHMENT_RE = new RegExp(`^/apps/v1/member/attachments(?:/${SAFE_SEGMENT})?$`);
const ATTACHMENT_REQUEST_HEADERS = ["x-polynet-posting-id", "x-polynet-channel-id", "x-polynet-root-id", "x-polynet-file-name"];

const EXACT_ROUTES: Array<{ methods: ReadonlySet<string>; pattern: RegExp }> = [
  { methods: new Set(["GET", "OPTIONS"]), pattern: /^\/apps\/v1\/public\/config$/ },
  { methods: new Set(["POST", "OPTIONS"]), pattern: /^\/apps\/v1\/oauth\/token$/ },
  { methods: new Set(["POST", "OPTIONS"]), pattern: /^\/apps\/v1\/oauth\/revoke$/ },
  { methods: new Set(["GET", "POST"]), pattern: /^\/apps\/v1\/access$/ },
  { methods: new Set(["GET"]), pattern: /^\/apps\/v1\/connection$/ },
  { methods: new Set(["GET"]), pattern: /^\/apps\/v1\/doctor$/ },
  { methods: new Set(["POST"]), pattern: /^\/apps\/v1\/doctor\/test-event$/ },
  { methods: new Set(["POST"]), pattern: /^\/apps\/v1\/sales$/ },
  { methods: new Set(["POST"]), pattern: /^\/apps\/v1\/checkout$/ },
  { methods: new Set(["POST"]), pattern: /^\/apps\/v1\/milestones$/ },
  { methods: new Set(["GET", "OPTIONS"]), pattern: /^\/apps\/v1\/member\/me$/ },
  { methods: new Set(["GET", "OPTIONS"]), pattern: /^\/apps\/v1\/member\/changes$/ },
  { methods: new Set(["GET", "OPTIONS"]), pattern: /^\/apps\/v1\/member\/characters$/ },
  { methods: new Set(["GET", "OPTIONS"]), pattern: /^\/apps\/v1\/member\/members$/ },
  { methods: new Set(["GET", "OPTIONS"]), pattern: new RegExp(`^/apps/v1/member/members/${SAFE_SEGMENT}$`) },
  { methods: new Set(["GET", "OPTIONS"]), pattern: /^\/apps\/v1\/member\/channels$/ },
  { methods: new Set(["GET", "POST", "OPTIONS"]), pattern: new RegExp(`^/apps/v1/member/channels/${SAFE_SEGMENT}/threads$`) },
  { methods: new Set(["POST", "OPTIONS"]), pattern: new RegExp(`^/apps/v1/member/channels/${SAFE_SEGMENT}/mark_read$`) },
  { methods: new Set(["GET", "OPTIONS"]), pattern: new RegExp(`^/apps/v1/member/threads/${SAFE_SEGMENT}$`) },
  { methods: new Set(["GET", "POST", "OPTIONS"]), pattern: new RegExp(`^/apps/v1/member/threads/${SAFE_SEGMENT}/replies$`) },
  { methods: new Set(["POST", "OPTIONS"]), pattern: /^\/apps\/v1\/member\/reactions$/ },
  { methods: new Set(["POST", "OPTIONS"]), pattern: /^\/apps\/v1\/member\/edits$/ },
  { methods: new Set(["POST", "OPTIONS"]), pattern: /^\/apps\/v1\/member\/attachments$/ },
  { methods: new Set(["GET", "OPTIONS"]), pattern: new RegExp(`^/apps/v1/member/attachments/${SAFE_SEGMENT}$`) },
  { methods: new Set(["GET", "OPTIONS"]), pattern: /^\/apps\/v1\/member\/courses$/ },
  { methods: new Set(["GET", "OPTIONS"]), pattern: new RegExp(`^/apps/v1/member/courses/${SAFE_SEGMENT}$`) },
  { methods: new Set(["GET", "OPTIONS"]), pattern: new RegExp(`^/apps/v1/member/courses/${SAFE_SEGMENT}/lessons$`) },
  { methods: new Set(["GET", "OPTIONS"]), pattern: new RegExp(`^/apps/v1/member/courses/${SAFE_SEGMENT}/progress$`) },
  { methods: new Set(["GET", "OPTIONS"]), pattern: new RegExp(`^/apps/v1/member/lessons/${SAFE_SEGMENT}$`) },
  { methods: new Set(["POST", "OPTIONS"]), pattern: new RegExp(`^/apps/v1/member/lessons/${SAFE_SEGMENT}/progress$`) },
  { methods: new Set(["GET", "OPTIONS"]), pattern: /^\/apps\/v1\/member\/pods$/ },
  { methods: new Set(["GET", "OPTIONS"]), pattern: new RegExp(`^/apps/v1/member/pods/${SAFE_SEGMENT}$`) },
  { methods: new Set(["POST", "OPTIONS"]), pattern: new RegExp(`^/apps/v1/member/pods/${SAFE_SEGMENT}/request_join$`) },
  { methods: new Set(["GET", "OPTIONS"]), pattern: /^\/apps\/v1\/member\/events$/ },
  { methods: new Set(["GET", "OPTIONS"]), pattern: new RegExp(`^/apps/v1/member/events/${SAFE_SEGMENT}$`) },
  { methods: new Set(["GET", "OPTIONS"]), pattern: new RegExp(`^/apps/v1/member/events/${SAFE_SEGMENT}/call_room$`) },
  { methods: new Set(["POST", "OPTIONS"]), pattern: new RegExp(`^/apps/v1/member/events/${SAFE_SEGMENT}/call_room_join$`) },
  { methods: new Set(["GET", "OPTIONS"]), pattern: /^\/apps\/v1\/member\/guide\/thread$/ },
  { methods: new Set(["POST", "OPTIONS"]), pattern: /^\/apps\/v1\/member\/guide\/turns$/ },
  { methods: new Set(["GET", "OPTIONS"]), pattern: new RegExp(`^/apps/v1/member/guide/turns/${SAFE_SEGMENT}$`) },
  { methods: new Set(["GET", "OPTIONS"]), pattern: GUIDE_TURN_EVENTS_RE },
  { methods: new Set(["GET", "OPTIONS"]), pattern: /^\/apps\/v1\/member\/guide\/approvals$/ },
  { methods: new Set(["POST", "OPTIONS"]), pattern: new RegExp(`^/apps/v1/member/guide/approvals/${SAFE_SEGMENT}/answer$`) },
];

const FORWARDED_REQUEST_HEADERS = new Set([
  "accept",
  "authorization",
  "content-type",
  "idempotency-key",
  "last-event-id",
  "origin",
  "x-polynet-member-token",
]);

const PREFLIGHT_REQUEST_HEADERS = new Set([
  "access-control-request-headers",
  "access-control-request-method",
]);

const STRIPPED_RESPONSE_HEADERS = new Set([
  "connection",
  "content-encoding",
  "content-length",
  "keep-alive",
  "transfer-encoding",
  "x-arx-auth-bridge-secret",
  "x-polynet-app-id",
]);

export function matchConnectedAppRoute(
  method: string,
  pathname: string,
): "allowed" | "method_not_allowed" | "not_found" {
  const upper = method.toUpperCase();
  let matchedPath = false;
  for (const route of EXACT_ROUTES) {
    if (!route.pattern.test(pathname)) continue;
    matchedPath = true;
    if (route.methods.has(upper)) return "allowed";
  }
  return matchedPath ? "method_not_allowed" : "not_found";
}

function jsonError(
  status: number,
  code: string,
  message: string,
  extraHeaders?: Record<string, string>,
  extraFields?: Record<string, unknown>,
): Response {
  return new Response(
    JSON.stringify({
      error: {
        code,
        message,
        request_id: `req_${crypto.randomUUID()}`,
        ...(extraFields ?? {}),
      },
    }),
    {
      status,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        ...(extraHeaders ?? {}),
      },
    },
  );
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

function extractMemberToken(request: Request): string | null {
  const headerToken = (request.headers.get("x-polynet-member-token") ?? "").trim();
  if (/^pmem_[a-f0-9]{64}$/.test(headerToken)) return headerToken;
  const auth = (request.headers.get("authorization") ?? "").trim();
  const match = /^Bearer\s+(pmem_[a-f0-9]{64})$/i.exec(auth);
  return match ? match[1] : null;
}

export async function checkRateLimit(
  limiter: RateLimitBinding | undefined,
  key: string,
): Promise<boolean> {
  if (!limiter) return true;
  try {
    const result = await limiter.limit({ key });
    return result.success;
  } catch {
    // Fail open only if the Cloudflare edge rate-limit runtime throws transiently;
    // write budgets remain strictly enforced inside Convex transactions.
    return true;
  }
}

function buildUpstreamHeaders(
  request: Request,
  env: EdgeEnv,
  bridgeSecret: string,
  extra?: Record<string, string>,
): Headers {
  const headers = new Headers();
  const isOptions = request.method.toUpperCase() === "OPTIONS";
  request.headers.forEach((value, rawName) => {
    const name = rawName.toLowerCase();
    if (!value) return;
    if (FORWARDED_REQUEST_HEADERS.has(name) || (isOptions && PREFLIGHT_REQUEST_HEADERS.has(name))) {
      headers.set(name, value);
    }
  });
  const apiKey = readConvexPublicKey(env);
  if (apiKey && !headers.has("apikey")) headers.set("apikey", apiKey);
  if (bridgeSecret) headers.set("x-arx-auth-bridge-secret", bridgeSecret);
  if (extra) {
    for (const [k, v] of Object.entries(extra)) headers.set(k, v);
  }
  return headers;
}

function sanitizeResponseHeaders(upstream: Response): Headers {
  const headers = new Headers();
  upstream.headers.forEach((value, rawName) => {
    if (STRIPPED_RESPONSE_HEADERS.has(rawName.toLowerCase())) return;
    headers.append(rawName, value);
  });
  return headers;
}

function corsHeadersFrom(upstream: Response): Record<string, string> {
  const out: Record<string, string> = {};
  const allowOrigin = upstream.headers.get("access-control-allow-origin");
  if (allowOrigin) {
    out["Access-Control-Allow-Origin"] = allowOrigin;
    out["Vary"] = "Origin";
  }
  return out;
}

function corsHeadersForRateLimit(request: Request): Record<string, string> {
  const rawOrigin = (request.headers.get("origin") ?? "").trim();
  if (!rawOrigin) return {};
  try {
    const parsed = new URL(rawOrigin);
    if ((parsed.protocol === "https:" || parsed.protocol === "http:") && parsed.origin === rawOrigin) {
      return {
        "Access-Control-Allow-Origin": rawOrigin,
        "Access-Control-Expose-Headers": "Retry-After",
        Vary: "Origin",
      };
    }
  } catch {
    // Ignore malformed Origin headers.
  }
  return {};
}

function rateLimitedResponse(corsHeaders?: Record<string, string>): Response {
  return jsonError(
    429,
    "rate_limited",
    "Try again shortly.",
    { "Retry-After": "60", ...(corsHeaders ?? {}) },
    { retry_after_ms: 60_000 },
  );
}

type StreamScope = {
  appId: string;
  userId: string;
  communityId: string;
  threadId: string;
  runId: string;
  turnId: string;
};

async function handleGuideTurnEventsSse(
  request: Request,
  turnId: string,
  env: EdgeEnv,
  convexBase: string,
  bridgeSecret: string,
): Promise<Response> {
  if (request.method.toUpperCase() === "OPTIONS") {
    const preflightUrl = `${convexBase}/apps/v1/member/guide/turns/${encodeURIComponent(turnId)}`;
    const preflight = await fetch(preflightUrl, {
      method: "OPTIONS",
      headers: buildUpstreamHeaders(request, env, bridgeSecret),
      redirect: "manual",
    });
    return new Response(null, {
      status: preflight.status,
      headers: sanitizeResponseHeaders(preflight),
    });
  }

  if (!bridgeSecret || !env.AGENT_WORKER) {
    return jsonError(503, "guide_unavailable", "The Guide is unavailable.");
  }

  // 1. Live authority & exact-origin check via pure Convex query.
  const authUrl = `${convexBase}/apps/v1/member/guide/turns/${encodeURIComponent(turnId)}`;
  const authRes = await fetch(authUrl, {
    method: "GET",
    headers: buildUpstreamHeaders(request, env, bridgeSecret, {
      "x-polynet-include-stream-scope": "1",
    }),
    redirect: "manual",
  });

  const cors = corsHeadersFrom(authRes);
  if (!authRes.ok) {
    return new Response(authRes.body, {
      status: authRes.status,
      headers: sanitizeResponseHeaders(authRes),
    });
  }

  const payload = (await authRes.json().catch(() => null)) as
    | {
        id?: string;
        status?: string;
        approval_id?: string | null;
        error?: { code?: string; message?: string } | null;
        _stream_scope?: StreamScope;
      }
    | null;

  if (!payload) {
    return jsonError(503, "guide_unavailable", "The Guide is unavailable.", cors);
  }

  const sseHeaders = {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Accel-Buffering": "no",
    ...cors,
  };

  // 2. If turn is already settled or parked, emit one terminal SSE frame without waking the DO.
  if (payload.status === "completed" || payload.status === "cancelled") {
    return new Response(
      `event: done\ndata: ${JSON.stringify({ turn_id: payload.id ?? turnId })}\n\n`,
      { status: 200, headers: sseHeaders },
    );
  }
  if (payload.status === "waiting_for_approval") {
    return new Response(
      `event: approval_required\ndata: ${JSON.stringify({
        turn_id: payload.id ?? turnId,
        approval_id: payload.approval_id ?? null,
      })}\n\n`,
      { status: 200, headers: sseHeaders },
    );
  }
  if (payload.status === "failed") {
    return new Response(
      `event: error\ndata: ${JSON.stringify({
        turn_id: payload.id ?? turnId,
        code: payload.error?.code ?? "guide_unavailable",
        message: payload.error?.message ?? "The Guide could not finish this turn.",
      })}\n\n`,
      { status: 200, headers: sseHeaders },
    );
  }

  const scope = payload._stream_scope;
  if (!scope) {
    return jsonError(503, "guide_unavailable", "The Guide stream is unavailable.", cors);
  }

  // 3. Stream directly from CommunityAgentDO over the internal Service Binding.
  const doHeaders = new Headers({
    "x-arx-auth-bridge-secret": bridgeSecret,
    "x-polynet-app-id": scope.appId,
    "x-polynet-user-id": scope.userId,
    "x-polynet-community-id": scope.communityId,
    "x-polynet-thread-id": scope.threadId,
    "x-polynet-run-id": scope.runId,
    "x-polynet-turn-id": scope.turnId,
  });
  const lastEventId = request.headers.get("last-event-id");
  if (lastEventId) doHeaders.set("last-event-id", lastEventId);

  const upstream = await env.AGENT_WORKER.fetch(
    new Request("https://polynet-agent.internal/api/internal/guide/events", {
      method: "GET",
      headers: doHeaders,
    }),
  );

  if (!upstream.ok) {
    return jsonError(
      upstream.status >= 500 ? 503 : upstream.status,
      "guide_unavailable",
      "The Guide stream is unavailable.",
      cors,
    );
  }

  return new Response(upstream.body, {
    status: 200,
    headers: sseHeaders,
  });
}

export async function handleConnectedAppsEdgeRequest(
  request: Request,
  env: EdgeEnv,
): Promise<Response> {
  const url = new URL(request.url);
  const method = request.method.toUpperCase();
  const routeCheck = matchConnectedAppRoute(method, url.pathname);
  if (routeCheck === "not_found") {
    return jsonError(404, "resource_not_found", "Resource not found.");
  }
  if (routeCheck === "method_not_allowed") {
    return jsonError(405, "method_not_allowed", "Method not allowed.");
  }

  const convexBase = readConvexRuntimeUrl(env);
  if (!convexBase) {
    return jsonError(503, "service_unavailable", "The service is temporarily unavailable.");
  }
  const bridgeSecret = readEnv(env, "ARX_AUTH_BRIDGE_SECRET");

  // Pre-Convex edge rate limiting (never keyed on unverified Origin).
  // Attach safe CORS headers on 429 so browsers can read Retry-After and JSON error details.
  if (method !== "OPTIONS") {
    const rateLimitCors = corsHeadersForRateLimit(request);
    const ip = (request.headers.get("cf-connecting-ip") ?? "").trim() || "unknown";
    if (!(await checkRateLimit(env.CONNECTED_APP_IP_LIMITER, `ip:${ip}`))) {
      return rateLimitedResponse(rateLimitCors);
    }
    const memberToken = extractMemberToken(request);
    if (memberToken) {
      const tokenHash = await sha256Hex(memberToken);
      if (!(await checkRateLimit(env.CONNECTED_APP_TOKEN_LIMITER, `tok:${tokenHash}`))) {
        return rateLimitedResponse(rateLimitCors);
      }
    }
  }

  const sseMatch = GUIDE_TURN_EVENTS_RE.exec(url.pathname);
  if (sseMatch?.[1]) {
    return handleGuideTurnEventsSse(request, sseMatch[1], env, convexBase, bridgeSecret);
  }

  const targetUrl = `${convexBase}${url.pathname}${url.search}`;
  const hasBody = method !== "GET" && method !== "HEAD" && method !== "OPTIONS";
  const headers = buildUpstreamHeaders(request, env, bridgeSecret);
  const attachment = ATTACHMENT_RE.test(url.pathname);
  for (const name of attachment ? ATTACHMENT_REQUEST_HEADERS : []) {
    const value = request.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  const upstream = await fetch(targetUrl, {
    method,
    headers,
    ...(hasBody ? { body: request.body } : {}),
    redirect: "manual",
  });
  // A file never leaves by way of another address.
  if (attachment && upstream.status >= 300 && upstream.status < 400) {
    return jsonError(503, "service_unavailable", "The service is temporarily unavailable.", { "Cache-Control": "private, no-store" });
  }

  return new Response(upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: sanitizeResponseHeaders(upstream),
  });
}
