import { getRequestOrigin } from "./cookies";
import { readEnv, type EdgeEnv } from "./env";

function trimTrailingSlashes(value: string): string {
  return String(value ?? "").replace(/\/+$/, "");
}

function deriveConvexSiteUrlFromCloud(url: string): string | null {
  try {
    const parsed = new URL(url);
    if (!parsed.hostname.endsWith(".convex.cloud")) return null;
    parsed.hostname = parsed.hostname.replace(/\.convex\.cloud$/, ".convex.site");
    return trimTrailingSlashes(parsed.toString());
  } catch {
    return null;
  }
}

export function readConvexRuntimeUrl(env: EdgeEnv): string {
  const explicitSiteUrl =
    readEnv(env, "VITE_CONVEX_SITE_URL") ||
    readEnv(env, "VITE_PUBLIC_CONVEX_SITE_URL") ||
    readEnv(env, "PUBLIC_CONVEX_SITE_URL");
  if (explicitSiteUrl) return trimTrailingSlashes(explicitSiteUrl);
  const cloudUrl =
    readEnv(env, "VITE_CONVEX_URL") ||
    readEnv(env, "VITE_PUBLIC_CONVEX_URL") ||
    readEnv(env, "PUBLIC_CONVEX_URL");
  if (!cloudUrl) return "";
  return deriveConvexSiteUrlFromCloud(cloudUrl) ?? trimTrailingSlashes(cloudUrl);
}

export function readConvexCloudUrl(env: EdgeEnv): string {
  const cloudUrl =
    readEnv(env, "VITE_CONVEX_URL") ||
    readEnv(env, "VITE_PUBLIC_CONVEX_URL") ||
    readEnv(env, "PUBLIC_CONVEX_URL");
  return trimTrailingSlashes(cloudUrl);
}

export function readConvexPublicKey(env: EdgeEnv): string {
  return readEnv(env, "VITE_CONVEX_PUBLIC_KEY") || "";
}

function readBridgeSecret(env: EdgeEnv): string {
  return readEnv(env, "ARX_AUTH_BRIDGE_SECRET");
}

function buildRuntimeUrl(routePath: string, env: EdgeEnv): string {
  const base = readConvexRuntimeUrl(env);
  if (!base) return "";
  const path = String(routePath ?? "").startsWith("/") ? String(routePath) : `/${routePath}`;
  return `${base}${path}`;
}

function buildHeaders(
  env: EdgeEnv,
  params: { includeJsonContentType?: boolean; accessToken?: string } = {},
): Headers {
  const headers = new Headers();
  if (params.includeJsonContentType !== false) {
    headers.set("Content-Type", "application/json");
  }
  const apiKey = readConvexPublicKey(env);
  if (apiKey) headers.set("apikey", apiKey);
  const accessToken = String(params.accessToken ?? "").trim();
  if (accessToken) headers.set("Authorization", `Bearer ${accessToken}`);
  return headers;
}

function buildBridgeHeaders(
  env: EdgeEnv,
  params: { includeJsonContentType?: boolean; accessToken?: string } = {},
): Headers {
  const bridgeSecret = readBridgeSecret(env);
  if (!bridgeSecret) throw new Error("Missing ARX_AUTH_BRIDGE_SECRET.");
  const headers = buildHeaders(env, params);
  headers.set("X-Arx-Auth-Bridge-Secret", bridgeSecret);
  return headers;
}

export async function readResponseError(response: Response): Promise<string> {
  try {
    const json = (await response.clone().json()) as Record<string, unknown>;
    if (typeof json?.message === "string" && json.message.trim()) return json.message.trim();
    if (typeof json?.error === "string" && json.error.trim()) return json.error.trim();
  } catch {
    // ignore
  }
  try {
    const text = await response.clone().text();
    if (text.trim()) return text.trim();
  } catch {
    // ignore
  }
  return `Request failed (${response.status})`;
}

export async function callRuntimeAuthJson(
  routePath: string,
  payload: unknown,
  env: EdgeEnv,
): Promise<Response> {
  const url = buildRuntimeUrl(routePath, env);
  if (!url) throw new Error("Missing Convex runtime URL.");
  return await fetch(url, {
    method: "POST",
    headers: buildBridgeHeaders(env),
    body: JSON.stringify(payload ?? {}),
  });
}

export async function callAuthBridgeJson(
  routePath: string,
  params: {
    accessToken?: string;
    payload?: unknown;
    signal?: AbortSignal;
  },
  env: EdgeEnv,
): Promise<Response> {
  const url = buildRuntimeUrl(routePath, env);
  if (!url) throw new Error("Missing Convex runtime URL.");
  const headers = buildBridgeHeaders(env, {
    accessToken: params.accessToken ?? "",
  });
  return await fetch(url, {
    method: "POST",
    headers,
    ...(params.signal ? { signal: params.signal } : null),
    body: JSON.stringify(params.payload ?? {}),
  });
}

export function isCrossSiteFetchRequest(
  request: Request,
  options: { rejectNavigate?: boolean } = {},
): boolean {
  const fetchSite = (request.headers.get("sec-fetch-site") ?? "").trim().toLowerCase();
  if (fetchSite === "cross-site") return true;
  if (options.rejectNavigate === true) {
    const fetchMode = (request.headers.get("sec-fetch-mode") ?? "").trim().toLowerCase();
    if (fetchMode === "navigate") return true;
  }
  return false;
}

export function isSameOriginPost(
  request: Request,
  options: { rejectNavigate?: boolean } = {},
): boolean {
  if (isCrossSiteFetchRequest(request, options)) return false;
  const origin = (request.headers.get("origin") ?? "").trim();
  if (!origin) return true;
  return origin === getRequestOrigin(request);
}
