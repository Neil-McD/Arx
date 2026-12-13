export type ConnectedAppMemberScope = "member:read" | "member:write" | "guide:chat";
export const LIVE_CONNECTED_APP_MEMBER_SCOPES = ["member:read", "member:write", "guide:chat"] as const satisfies readonly ConnectedAppMemberScope[];

// Only an omitted scope is identity-only. Never silently discard a permission.
export function parseConnectedAppScopes(scope?: string): ConnectedAppMemberScope[] | null {
  if (scope === undefined) return [];
  const scopes = scope.split(" ");
  const live: readonly string[] = LIVE_CONNECTED_APP_MEMBER_SCOPES;
  if (!scopes.includes("member:read") || scopes.some((value) => !live.includes(value))) return null;
  return [...new Set(scopes)] as ConnectedAppMemberScope[];
}
