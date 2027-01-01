// Edge front door for the native Mac Inbox (`/apps/v1/inbox/*`; Convex owns
// it in httpMacInbox.ts). Separate from the connected-app proxy: its own exact
// routes, no CORS or preflight, no redirects, and errors that are a code alone.
// Convex refuses anything that did not come through here.
import { MAC_INBOX_MAX_BODY_CHARS } from "../../../shared/macInbox";
import { readConvexPublicKey, readConvexRuntimeUrl } from "./bridge";
import { checkRateLimit, sha256Hex } from "./connectedAppsProxy";
import { readEnv, type EdgeEnv } from "./env";

const ID = "[A-Za-z0-9_-]{1,128}";
const ROUTES: Array<[method: string, path: RegExp]> = [
  ["POST", /^\/apps\/v1\/inbox\/(?:token|revoke|match|contact|start)$/],
  ["GET", /^\/apps\/v1\/inbox\/conversations$/],
  ["GET", new RegExp(`^/apps/v1/inbox/conversations/${ID}/messages$`)],
  ["POST", new RegExp(`^/apps/v1/inbox/conversations/${ID}/(?:read|reply)$`)],
];

export const isMacInboxPath = (pathname: string) => pathname === "/apps/v1/inbox" || pathname.startsWith("/apps/v1/inbox/");

function refuse(status: number, code: string, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ error: { code } }), {
    status, headers: { "Content-Type": "application/json", "Cache-Control": "private, no-store", ...headers },
  });
}

// Native replies can arrive without Content-Length. Bound the stream before
// turning it into a string or forwarding it to Convex.
async function boundedBody(request: Request): Promise<string | null> {
  if (!request.body) return "";
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let body = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      body += decoder.decode(value, { stream: !done });
      if (body.length > MAC_INBOX_MAX_BODY_CHARS) {
        await reader.cancel().catch(() => {});
        return null;
      }
      if (done) return body;
    }
  } finally {
    reader.releaseLock();
  }
}

export async function handleMacInboxEdgeRequest(request: Request, env: EdgeEnv): Promise<Response> {
  const url = new URL(request.url);
  const matches = ROUTES.filter(([, path]) => path.test(url.pathname));
  if (!matches.length) return refuse(404, "not_found");
  if (!matches.some(([method]) => method === request.method)) return refuse(405, "method_not_allowed");

  const ip = (request.headers.get("cf-connecting-ip") ?? "").trim() || "unknown";
  const bearer = /^Bearer (pinb_[a-f0-9]{64})$/i.exec(request.headers.get("authorization") ?? "")?.[1];
  if (!(await checkRateLimit(env.CONNECTED_APP_IP_LIMITER, `ip:${ip}`)) ||
      (bearer && !(await checkRateLimit(env.CONNECTED_APP_TOKEN_LIMITER, `inbox:${await sha256Hex(bearer)}`)))) {
    return refuse(429, "rate_limited", { "Retry-After": "60" });
  }

  const convexBase = readConvexRuntimeUrl(env);
  const bridgeSecret = readEnv(env, "ARX_AUTH_BRIDGE_SECRET");
  if (!convexBase || !bridgeSecret) return refuse(503, "service_unavailable");
  const headers = new Headers({ "x-arx-auth-bridge-secret": bridgeSecret });
  for (const name of ["authorization", "content-type", "idempotency-key", "origin"]) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  const apiKey = readConvexPublicKey(env);
  if (apiKey) headers.set("apikey", apiKey);
  try {
    const body = request.method === "POST" ? await boundedBody(request) : undefined;
    if (body === null) return refuse(400, "invalid_request");
    const upstream = await fetch(`${convexBase}${url.pathname}${url.search}`, {
      method: request.method, headers, redirect: "manual",
      body,
    });
    // Only this API's own JSON passes: never a redirect or a platform error page.
    if ((upstream.status >= 300 && upstream.status < 400) ||
        !upstream.headers.get("content-type")?.startsWith("application/json")) return refuse(503, "service_unavailable");
    const retryAfter = upstream.headers.get("retry-after");
    return new Response(upstream.body, {
      status: upstream.status,
      headers: {
        "Content-Type": "application/json", "Cache-Control": "private, no-store",
        ...(retryAfter ? { "Retry-After": retryAfter } : {}),
      },
    });
  } catch {
    return refuse(503, "service_unavailable");
  }
}
