export type ConnectedAppMemberScope = "member:read" | "member:write" | "guide:chat";
export const LIVE_CONNECTED_APP_MEMBER_SCOPES = ["member:read", "member:write", "guide:chat"] as const satisfies readonly ConnectedAppMemberScope[];

export const DESKTOP_ORIGIN = "http://127.0.0.1:47615";
export const DESKTOP_CALLBACK = DESKTOP_ORIGIN + "/connected";
export const DESKTOP_POSTING_SCOPE = "member:read member:write";

function exactly(params: URLSearchParams, name: string, value: string) {
  const values = params.getAll(name);
  return values.length === 1 && values[0] === value;
}

// Other OAuth clients may already send access_type. Preserve their existing
// sign-in flows. The server still checks registration and requested scopes.
export function requestsDesktopRenewal(params: URLSearchParams): boolean {
  return exactly(params, "redirect_uri", DESKTOP_CALLBACK) && exactly(params, "access_type", "offline");
}

function desktopConsent(params: URLSearchParams) {
  return requestsDesktopRenewal(params) && exactly(params, "prompt", "consent") &&
    (params.has("desktop_posting")
      ? exactly(params, "desktop_posting", "1") && exactly(params, "scope", DESKTOP_POSTING_SCOPE)
      : exactly(params, "scope", "member:read"));
}

export function requestsDesktopPosting(params: URLSearchParams): boolean {
  return params.has("desktop_posting") && desktopConsent(params);
}

// Neither extra choice adds a scope. Both need the same exact callback,
// consent prompt and valid posting or read-only request.
export function requestsDesktopReadSync(params: URLSearchParams): boolean {
  return exactly(params, "desktop_read_sync", "1") && desktopConsent(params);
}

export function requestsDesktopMembers(params: URLSearchParams): boolean {
  return exactly(params, "desktop_members", "1") && desktopConsent(params) &&
    (!params.has("desktop_read_sync") || exactly(params, "desktop_read_sync", "1"));
}

// Only an omitted scope is identity-only. Never silently discard a permission.
export function parseConnectedAppScopes(scope?: string): ConnectedAppMemberScope[] | null {
  if (scope === undefined) return [];
  const scopes = scope.split(" ");
  const live: readonly string[] = LIVE_CONNECTED_APP_MEMBER_SCOPES;
  if (!scopes.includes("member:read") || scopes.some((value) => !live.includes(value))) return null;
  return [...new Set(scopes)] as ConnectedAppMemberScope[];
}
