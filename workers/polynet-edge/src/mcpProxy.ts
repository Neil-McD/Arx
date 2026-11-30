import { readConvexPublicKey, readConvexRuntimeUrl } from "./bridge";
import { readEnv, type EdgeEnv } from "./env";

const FORWARDED_REQUEST_HEADERS = new Set([
  "accept",
  "authorization",
  "content-type",
  "last-event-id",
  "mcp-protocol-version",
  "mcp-session-id",
  "origin",
]);

const CORS_PREFLIGHT_REQUEST_HEADERS = new Set([
  "access-control-request-headers",
  "access-control-request-method",
]);

const SKIPPED_RESPONSE_HEADERS = new Set([
  "connection",
  "content-encoding",
  "content-length",
  "keep-alive",
  "transfer-encoding",
]);

function shouldForwardRequestHeader(method: string, name: string): boolean {
  if (FORWARDED_REQUEST_HEADERS.has(name)) return true;
  return method.toUpperCase() === "OPTIONS" && CORS_PREFLIGHT_REQUEST_HEADERS.has(name);
}

function connectionHeaderTokens(headers: Headers): Set<string> {
  return new Set(
    (headers.get("connection") ?? "")
      .split(",")
      .map((value) => value.trim().toLowerCase())
      .filter(Boolean),
  );
}

export function buildProxyHeaders(
  request: Request,
  env: EdgeEnv,
  requestId = crypto.randomUUID(),
): Headers {
  const headers = new Headers();
  const connectionTokens = connectionHeaderTokens(request.headers);
  request.headers.forEach((rawValue, rawName) => {
    const name = rawName.toLowerCase();
    if (!shouldForwardRequestHeader(request.method, name) || connectionTokens.has(name)) return;
    if (!rawValue) return;
    headers.set(name, rawValue);
  });
  const apiKey = readConvexPublicKey(env);
  if (apiKey && !headers.has("apikey")) headers.set("apikey", apiKey);

  const url = new URL(request.url);
  const forwardedHost = (request.headers.get("host") || url.host || "").trim();
  if (forwardedHost) headers.set("x-forwarded-host", forwardedHost);
  const forwardedProto =
    (request.headers.get("x-forwarded-proto") ?? "").split(",")[0]?.trim() ||
    url.protocol.replace(/:$/, "") ||
    "https";
  headers.set("x-forwarded-proto", forwardedProto);
  headers.set("x-arx-request-id", requestId);
  return headers;
}

function readTimeoutMs(env: EdgeEnv): number {
  const parsed = Number(readEnv(env, "ARX_MCP_PROXY_TIMEOUT_MS"));
  if (!Number.isFinite(parsed) || parsed <= 0) return 30_000;
  return Math.max(1_000, Math.min(Math.floor(parsed), 120_000));
}

function errorCauseCode(error: unknown): string | null {
  const cause =
    error && typeof error === "object" ? (error as { cause?: unknown }).cause : null;
  if (!cause || typeof cause !== "object") return null;
  const code = (cause as { code?: unknown }).code;
  return typeof code === "string" ? code : null;
}

function jsonErrorResponse(status: number, payload: unknown, requestId: string): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "x-arx-request-id": requestId,
    },
  });
}

export async function proxyConvexRuntimeRequest(
  request: Request,
  targetPath: string,
  env: EdgeEnv,
): Promise<Response> {
  const requestId = crypto.randomUUID();
  const startedAt = Date.now();
  const base = readConvexRuntimeUrl(env);
  if (!base) {
    return jsonErrorResponse(
      503,
      {
        error: "convex_runtime_url_missing",
        error_description: "VITE_CONVEX_SITE_URL or VITE_CONVEX_URL is required to proxy MCP routes.",
        request_id: requestId,
      },
      requestId,
    );
  }

  const path = String(targetPath ?? "").startsWith("/") ? String(targetPath) : `/${targetPath}`;
  const targetUrl = `${base}${path}`;
  const timeoutMs = readTimeoutMs(env);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const method = request.method.toUpperCase();
    const body =
      method === "GET" || method === "HEAD" ? undefined : await request.arrayBuffer();
    const upstream = await fetch(targetUrl, {
      method,
      headers: buildProxyHeaders(request, env, requestId),
      body: body && body.byteLength > 0 ? body : undefined,
      redirect: "manual",
      signal: controller.signal,
    });
    const responseHeaders = new Headers();
    upstream.headers.forEach((value, name) => {
      if (!SKIPPED_RESPONSE_HEADERS.has(name.toLowerCase())) {
        responseHeaders.append(name, value);
      }
    });
    responseHeaders.set("x-arx-request-id", requestId);
    const responseBuffer = await upstream.arrayBuffer();
    return new Response(responseBuffer.byteLength === 0 ? null : responseBuffer, {
      status: upstream.status,
      headers: responseHeaders,
    });
  } catch (error) {
    const timedOut = error instanceof Error && error.name === "AbortError";
    console.error(
      JSON.stringify({
        event: "mcp_runtime_proxy_failed",
        requestId,
        method: request.method,
        targetPath: path,
        elapsedMs: Date.now() - startedAt,
        errorName: error instanceof Error ? error.name : "Error",
        causeCode: errorCauseCode(error),
        timedOut,
        inboundTransport: {
          transferEncoding: request.headers.has("transfer-encoding"),
          expect: request.headers.has("expect"),
        },
      }),
    );
    return jsonErrorResponse(
      502,
      {
        error: "mcp_runtime_proxy_failed",
        error_description: timedOut
          ? `MCP runtime proxy timed out after ${timeoutMs}ms.`
          : "MCP runtime proxy request failed.",
        request_id: requestId,
      },
      requestId,
    );
  } finally {
    clearTimeout(timeout);
  }
}
