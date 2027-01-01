import { dispatchMemberGuide, handleAgentProxyRequest } from "./agentProxy";
import { handleConnectedAppsEdgeRequest } from "./connectedAppsProxy";
import { handleMacInboxEdgeRequest, isMacInboxPath } from "./macInboxProxy";
import {
  handleAuthLogout,
  handleAuthRefresh,
  handleAuthSession,
  handleGoogleAuthCallback,
  handleGoogleAuthStart,
} from "./authRoutes";
import { handleCommunityCheckout } from "./communityCheckout";
import { handleCommunityPage } from "./communityPage";
import type { EdgeEnv } from "./env";
import { proxyConvexRuntimeRequest } from "./mcpProxy";
import { handleSourceUrlFetch } from "./sourceUrlFetch";

const STRICT_NO_FRAME_ROUTE_RE =
  /^\/(?:m\/)?(?:oauth\/authorize|stripe\/connect\/callback)\/?$/;
const COMMUNITY_PAGE_ROUTE_RE = /^\/c\/([A-Za-z0-9-]+)\/?$/;
const PRETTY_HTML_PAGE_ROUTE_RE = /^\/(?:m\/)?(ai|privacy|terms)\/?$/;
const DOCS_ROUTE_RE = /^\/docs(?:\/(.*))?$/;
const SAFE_DOC_SLUG_RE = /^[a-z0-9]+(?:[-a-z0-9]*[a-z0-9])?(?:\/[a-z0-9]+(?:[-a-z0-9]*[a-z0-9])?)*$/;
const DOTTED_PATH_RE = /^\/.*\..*$/;
// Vercel sends this on every response by itself; keep it identical after cutover.
const STRICT_TRANSPORT_SECURITY = "max-age=63072000";

function acceptQuality(acceptHeader: string, targetType: string): number | null {
  let matched: number | null = null;
  for (const rawPart of acceptHeader.split(",")) {
    const [mediaRaw, ...params] = rawPart.trim().toLowerCase().split(";");
    const media = mediaRaw?.trim();
    if (media !== targetType) continue;
    let q = 1;
    for (const param of params) {
      const [k, v] = param.trim().split("=");
      if (k?.trim() === "q" && v !== undefined) {
        const parsed = Number(v.trim());
        q = Number.isFinite(parsed) ? Math.max(0, Math.min(1, parsed)) : 0;
      }
    }
    matched = matched === null ? q : Math.max(matched, q);
  }
  return matched;
}

function wantsMarkdown(request: Request, url: URL): boolean {
  if (url.searchParams.get("format") === "md") return true;
  const accept = request.headers.get("accept") ?? "";
  if (!accept.trim()) return false;
  const mdQ = acceptQuality(accept, "text/markdown");
  const htmlQ = acceptQuality(accept, "text/html");
  const plainQ = acceptQuality(accept, "text/plain");
  if (mdQ !== null) {
    if (mdQ <= 0) return false;
    return htmlQ === null || mdQ >= htmlQ;
  }
  return plainQ !== null && plainQ > 0 && (htmlQ === null || htmlQ <= 0);
}

function withSecurityHeaders(
  response: Response,
  pathname: string,
  extraHeaders?: Record<string, string>,
): Response {
  const headers = new Headers(response.headers);
  headers.set("Strict-Transport-Security", STRICT_TRANSPORT_SECURITY);
  if (STRICT_NO_FRAME_ROUTE_RE.test(pathname)) {
    headers.set("Content-Security-Policy", "frame-ancestors 'none'");
    headers.set("X-Frame-Options", "DENY");
    headers.set("Referrer-Policy", "no-referrer");
  } else {
    if (!headers.has("Content-Security-Policy")) {
      headers.set("Content-Security-Policy", "frame-ancestors 'self'");
    }
    if (!headers.has("X-Frame-Options")) {
      headers.set("X-Frame-Options", "SAMEORIGIN");
    }
  }
  if (extraHeaders) {
    for (const [key, value] of Object.entries(extraHeaders)) {
      headers.set(key, value);
    }
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

async function fetchAsset(
  request: Request,
  env: EdgeEnv,
  overridePath?: string,
): Promise<Response | null> {
  if (!env.ASSETS) return null;
  if (!overridePath) {
    return await env.ASSETS.fetch(request);
  }
  const assetUrl = new URL(overridePath, request.url);
  return await env.ASSETS.fetch(
    new Request(assetUrl.toString(), {
      method: request.method === "HEAD" ? "HEAD" : "GET",
      headers: request.headers,
    }),
  );
}

export async function handleEdgeRequest(request: Request, env: EdgeEnv): Promise<Response> {
  const url = new URL(request.url);
  const { pathname } = url;

  if (pathname === "/api/internal/guide/dispatch") return dispatchMemberGuide(request, env);

  // Connected Apps API front door (`/apps/v1/*`): exact-route proxy, edge rate limiting,
  // pure-query GET attestation, and direct CommunityAgentDO SSE streaming.
  if (pathname.startsWith("/apps/v1/")) {
    // The Mac Inbox is a person's own account access, not a connected app.
    const response = isMacInboxPath(pathname)
      ? await handleMacInboxEdgeRequest(request, env)
      : await handleConnectedAppsEdgeRequest(request, env);
    const headers = new Headers(response.headers);
    headers.set("Strict-Transport-Security", STRICT_TRANSPORT_SECURITY);
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }

  // 0. Canonical apex redirect: polynet.ai -> https://www.polynet.ai (preserves path & query).
  if (url.hostname.toLowerCase() === "polynet.ai") {
    const dest = new URL("https://www.polynet.ai");
    dest.pathname = url.pathname;
    dest.search = url.search;
    return new Response(null, {
      status: 308,
      headers: {
        Location: dest.toString(),
        "Strict-Transport-Security": STRICT_TRANSPORT_SECURITY,
        "Cache-Control": "public, max-age=3600",
      },
    });
  }

  // 1. Auth API routes
  if (pathname === "/api/auth/google/start") {
    return withSecurityHeaders(await handleGoogleAuthStart(request, env), pathname);
  }
  if (pathname === "/api/auth/google/callback") {
    return withSecurityHeaders(await handleGoogleAuthCallback(request, env), pathname);
  }
  if (pathname === "/api/auth/session") {
    return withSecurityHeaders(await handleAuthSession(request, env), pathname);
  }
  if (pathname === "/api/auth/refresh") {
    return withSecurityHeaders(await handleAuthRefresh(request, env), pathname);
  }
  if (pathname === "/api/auth/logout") {
    return withSecurityHeaders(await handleAuthLogout(request, env), pathname);
  }

  // 2. Community checkout, source URL fetch, & Cloudflare Pi agent worker routes
  if (pathname === "/api/community-checkout") {
    return withSecurityHeaders(await handleCommunityCheckout(request, env), pathname);
  }
  if (pathname === "/api/source-url-fetch") {
    return withSecurityHeaders(await handleSourceUrlFetch(request, env), pathname);
  }
  if (pathname.startsWith("/api/agent/")) {
    const response = await handleAgentProxyRequest(request, env);
    // Preserve WebSocket upgrade responses (status 101) untouched so Cloudflare
    // does not drop the attached WebSocket handle.
    if (response.status === 101) {
      return response;
    }
    return withSecurityHeaders(response, pathname);
  }

  // 3. Official Polynet MCP + OAuth discovery proxy routes
  if (pathname === "/runtime/mcp" || pathname === "/api/mcp/runtime") {
    return withSecurityHeaders(
      await proxyConvexRuntimeRequest(request, "/runtime/mcp", env),
      pathname,
    );
  }
  if (
    pathname === "/.well-known/oauth-protected-resource" ||
    pathname === "/.well-known/oauth-protected-resource/runtime/mcp" ||
    pathname === "/api/mcp/oauth-protected-resource"
  ) {
    return withSecurityHeaders(
      await proxyConvexRuntimeRequest(request, "/.well-known/oauth-protected-resource", env),
      pathname,
    );
  }
  if (
    pathname === "/.well-known/oauth-authorization-server" ||
    pathname === "/api/mcp/oauth-authorization-server"
  ) {
    return withSecurityHeaders(
      await proxyConvexRuntimeRequest(request, "/.well-known/oauth-authorization-server", env),
      pathname,
    );
  }

  // 4. Community landing page dynamic OpenGraph HTML rewriting
  const communityMatch = pathname.match(COMMUNITY_PAGE_ROUTE_RE);
  if (communityMatch?.[1]) {
    return withSecurityHeaders(
      await handleCommunityPage(request, communityMatch[1], env),
      pathname,
    );
  }
  if (pathname === "/api/community-page") {
    return withSecurityHeaders(
      await handleCommunityPage(request, url.searchParams.get("slug") ?? "", env),
      pathname,
    );
  }

  // 5. OpenAI apps challenge & LLM discovery text files with explicit text/plain Content-Type
  if (
    pathname === "/.well-known/openai-apps-challenge" ||
    pathname === "/llms.txt" ||
    pathname === "/llms-full.txt"
  ) {
    const asset = await fetchAsset(request, env);
    if (asset && asset.status !== 404) {
      return withSecurityHeaders(asset, pathname, {
        "Content-Type": "text/plain; charset=utf-8",
        ...(pathname.startsWith("/llms") ? { "Cache-Control": "public, max-age=300" } : {}),
      });
    }
    return withSecurityHeaders(new Response("Not found.", { status: 404 }), pathname);
  }

  // 5.5. Product docs raw Markdown & content negotiation (/docs, /docs/<slug>, /docs/<slug>.md)
  const docsMatch = pathname.match(DOCS_ROUTE_RE);
  if (docsMatch) {
    const rawTail = (docsMatch[1] ?? "").replace(/\/+$/, "");
    const isExplicitMd = rawTail.endsWith(".md");
    const slug = (isExplicitMd ? rawTail.slice(0, -3) : rawTail) || "index";
    if (!SAFE_DOC_SLUG_RE.test(slug)) {
      return withSecurityHeaders(
        new Response("Not found.", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8" } }),
        pathname,
      );
    }
    const mdAsset = await fetchAsset(request, env, `/docs/${slug}.md`);
    if (!mdAsset || mdAsset.status === 404) {
      return withSecurityHeaders(
        new Response("Not found.", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8" } }),
        pathname,
      );
    }
    if (isExplicitMd || wantsMarkdown(request, url)) {
      return withSecurityHeaders(mdAsset, pathname, {
        "Content-Type": "text/markdown; charset=utf-8",
        "Cache-Control": "public, max-age=300",
        ...(isExplicitMd ? {} : { Vary: "Accept" }),
      });
    }
    const spaResponse = await fetchAsset(request, env, "/index.html");
    if (spaResponse && spaResponse.status !== 404) {
      return withSecurityHeaders(spaResponse, pathname, { Vary: "Accept" });
    }
    return withSecurityHeaders(new Response("Not found.", { status: 404 }), pathname);
  }

  // 6. Pretty static HTML pages (/(?:m/)?(ai|privacy|terms)/? -> /$1.html)
  const prettyPageMatch = pathname.match(PRETTY_HTML_PAGE_ROUTE_RE);
  if (prettyPageMatch?.[1]) {
    const asset = await fetchAsset(request, env, `/${prettyPageMatch[1]}.html`);
    if (asset && asset.status !== 404) {
      return withSecurityHeaders(asset, pathname);
    }
  }

  // 7. Static assets fallback (equivalent to { "handle": "filesystem" })
  const directAsset = await fetchAsset(request, env);
  if (directAsset && directAsset.status !== 404) {
    return withSecurityHeaders(directAsset, pathname);
  }

  // 8. Missing dotted asset paths return 404 (equivalent to { "src": "/(.*\\..*)", "status": 404 })
  if (DOTTED_PATH_RE.test(pathname)) {
    return withSecurityHeaders(new Response("Not found.", { status: 404 }), pathname);
  }

  // 9. SPA fallback to /index.html (including OAuth authorize & Stripe Connect callback with strict headers)
  const spaResponse = await fetchAsset(request, env, "/index.html");
  if (spaResponse && spaResponse.status !== 404) {
    return withSecurityHeaders(spaResponse, pathname);
  }
  return withSecurityHeaders(new Response("Not found.", { status: 404 }), pathname);
}

export default {
  async fetch(request: Request, env: EdgeEnv): Promise<Response> {
    return await handleEdgeRequest(request, env);
  },
};
