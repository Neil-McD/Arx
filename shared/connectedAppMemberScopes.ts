export type ConnectedAppMemberScope = "member:read" | "member:write" | "guide:chat";
export const LIVE_CONNECTED_APP_MEMBER_SCOPES = ["member:read", "member:write", "guide:chat"] as const satisfies readonly ConnectedAppMemberScope[];

export const DESKTOP_ORIGIN = "http://127.0.0.1:47615";
export const DESKTOP_CALLBACK = DESKTOP_ORIGIN + "/connected";

// Other OAuth clients may already send access_type. Preserve their existing
// sign-in flows. The server still checks registration and read-only scope.
export function requestsDesktopRenewal(params: URLSearchParams): boolean {
  return params.get("redirect_uri") === DESKTOP_CALLBACK && params.getAll("redirect_uri").length === 1 &&
    params.get("access_type") === "offline" && params.getAll("access_type").length === 1;
}

// Only an omitted scope is identity-only. Never silently discard a permission.
export function parseConnectedAppScopes(scope?: string): ConnectedAppMemberScope[] | null {
  if (scope === undefined) return [];
  const scopes = scope.split(" ");
  const live: readonly string[] = LIVE_CONNECTED_APP_MEMBER_SCOPES;
  if (!scopes.includes("member:read") || scopes.some((value) => !live.includes(value))) return null;
  return [...new Set(scopes)] as ConnectedAppMemberScope[];
}
