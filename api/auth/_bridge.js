function readEnv(name) {
  return String(process.env?.[name] ?? "").trim();
}

function trimTrailingSlashes(value) {
  return String(value ?? "").replace(/\/+$/, "");
}

function deriveConvexSiteUrlFromCloud(url) {
  try {
    const parsed = new URL(url);
    if (!parsed.hostname.endsWith(".convex.cloud")) return null;
    parsed.hostname = parsed.hostname.replace(/\.convex\.cloud$/, ".convex.site");
    return trimTrailingSlashes(parsed.toString());
  } catch {
    return null;
  }
}

export function readConvexRuntimeUrl() {
  const explicitSiteUrl =
    readEnv("VITE_CONVEX_SITE_URL") ||
    readEnv("VITE_PUBLIC_CONVEX_SITE_URL") ||
    readEnv("PUBLIC_CONVEX_SITE_URL");
  if (explicitSiteUrl) return trimTrailingSlashes(explicitSiteUrl);
  const cloudUrl =
    readEnv("VITE_CONVEX_URL") ||
    readEnv("VITE_PUBLIC_CONVEX_URL") ||
    readEnv("PUBLIC_CONVEX_URL");
  if (!cloudUrl) return "";
  return deriveConvexSiteUrlFromCloud(cloudUrl) ?? trimTrailingSlashes(cloudUrl);
}

function readConvexPublicKey() {
  return readEnv("VITE_CONVEX_PUBLIC_KEY") || "";
}

function readBridgeSecret() {
  return readEnv("ARX_AUTH_BRIDGE_SECRET");
}

function buildRuntimeUrl(routePath) {
  const base = readConvexRuntimeUrl();
  if (!base) return "";
  const path = String(routePath ?? "").startsWith("/") ? String(routePath) : `/${routePath}`;
  return `${base}${path}`;
}

function buildHeaders(params = {}) {
  const headers = new Headers();
  if (params.includeJsonContentType !== false) {
    headers.set("Content-Type", "application/json");
  }
  const apiKey = readConvexPublicKey();
  if (apiKey) headers.set("apikey", apiKey);
  const accessToken = String(params.accessToken ?? "").trim();
  if (accessToken) headers.set("Authorization", `Bearer ${accessToken}`);
  return headers;
}

function buildBridgeHeaders(params = {}) {
  const bridgeSecret = readBridgeSecret();
  if (!bridgeSecret) throw new Error("Missing ARX_AUTH_BRIDGE_SECRET.");
  const headers = buildHeaders(params);
  headers.set("X-Arx-Auth-Bridge-Secret", bridgeSecret);
  return headers;
}

export async function readResponseError(response) {
  try {
    const json = await response.clone().json();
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

export async function callRuntimeAuthJson(routePath, payload) {
  const url = buildRuntimeUrl(routePath);
  if (!url) throw new Error("Missing Convex runtime URL.");
  return await fetch(url, {
    method: "POST",
    headers: buildBridgeHeaders(),
    body: JSON.stringify(payload ?? {}),
  });
}

export async function callAuthBridgeJson(routePath, params = {}) {
  const url = buildRuntimeUrl(routePath);
  if (!url) throw new Error("Missing Convex runtime URL.");
  const headers = buildBridgeHeaders({
    accessToken: params.accessToken ?? "",
  });
  return await fetch(url, {
    method: "POST",
    headers,
    ...(params.signal ? { signal: params.signal } : null),
    body: JSON.stringify(params.payload ?? {}),
  });
}

export function getRequestOrigin(req) {
  const proto = String(req.headers["x-forwarded-proto"] ?? "").split(",")[0].trim() || "https";
  const host = String(req.headers.host ?? "").trim();
  if (!host) return "";
  return `${proto}://${host}`;
}

export function isCrossSiteFetchRequest(req, options = {}) {
  const fetchSite = String(req.headers["sec-fetch-site"] ?? "").trim().toLowerCase();
  if (fetchSite === "cross-site") return true;
  if (options.rejectNavigate === true) {
    const fetchMode = String(req.headers["sec-fetch-mode"] ?? "").trim().toLowerCase();
    if (fetchMode === "navigate") return true;
  }
  return false;
}

export function isSameOriginPost(req, options = {}) {
  if (isCrossSiteFetchRequest(req, options)) return false;
  const origin = String(req.headers.origin ?? "").trim();
  if (!origin) return true;
  return origin === getRequestOrigin(req);
}
