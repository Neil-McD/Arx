export interface AssetsFetcher {
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
}

export interface RateLimitBinding {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

export interface EdgeEnv {
  ASSETS?: AssetsFetcher;
  AGENT_WORKER?: AssetsFetcher;
  CONNECTED_APP_IP_LIMITER?: RateLimitBinding;
  CONNECTED_APP_TOKEN_LIMITER?: RateLimitBinding;
  CONNECTED_APP_APP_LIMITER?: RateLimitBinding;
  CLOUDFLARE_ENV?: string;
  VITE_CONVEX_URL?: string;
  VITE_PUBLIC_CONVEX_URL?: string;
  PUBLIC_CONVEX_URL?: string;
  VITE_CONVEX_SITE_URL?: string;
  VITE_PUBLIC_CONVEX_SITE_URL?: string;
  PUBLIC_CONVEX_SITE_URL?: string;
  VITE_CONVEX_PUBLIC_KEY?: string;
  ARX_AUTH_BRIDGE_SECRET?: string;
  ARX_AUTH_SESSION_COOKIE_DOMAIN?: string;
  ARX_AUTH_SESSION_COOKIE_MAX_AGE_SECONDS?: string;
  ARX_MCP_PROXY_TIMEOUT_MS?: string;
  ARX_SOURCE_URL_FETCHER_SECRET?: string;
}

export function readEnv(env: EdgeEnv, key: keyof EdgeEnv): string {
  const value = env[key];
  return typeof value === "string" ? value.trim() : "";
}
