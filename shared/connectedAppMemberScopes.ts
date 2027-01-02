export type ConnectedAppMemberScope = "member:read" | "member:write" | "guide:chat";
export const LIVE_CONNECTED_APP_MEMBER_SCOPES = ["member:read", "member:write", "guide:chat"] as const satisfies readonly ConnectedAppMemberScope[];

export const DESKTOP_ORIGIN = "http://127.0.0.1:47615";
export const DESKTOP_CALLBACK = DESKTOP_ORIGIN + "/connected";
export const DESKTOP_GUIDE_SCOPE = "member:read guide:chat";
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

// Each choice beside reading and posting. None adds a scope. All need the same
// exact callback, consent prompt and valid posting or read-only request, and
// one malformed choice refuses the whole request.
const choices = ["desktop_read_sync", "desktop_members", "desktop_media"];

function desktopConsent(params: URLSearchParams) {
  return requestsDesktopRenewal(params) && exactly(params, "prompt", "consent") &&
    choices.every(name => !params.has(name) || exactly(params, name, "1")) &&
    (params.has("desktop_posting")
      ? exactly(params, "desktop_posting", "1") && exactly(params, "scope", DESKTOP_POSTING_SCOPE)
      : exactly(params, "scope", "member:read"));
}

// Any Mac choice outside a request the Mac itself would make.
export function invalidDesktopChoice(params: URLSearchParams): boolean {
  if (params.has("desktop_guide")) {
    return !exactly(params, "desktop_guide", "1") || !exactly(params, "prompt", "consent") ||
      !exactly(params, "redirect_uri", DESKTOP_CALLBACK) || !exactly(params, "scope", DESKTOP_GUIDE_SCOPE) ||
      ["access_type", "desktop_posting", ...choices].some(name => params.has(name));
  }
  return ["desktop_posting", ...choices].some(name => params.has(name)) && !desktopConsent(params);
}

// Only an omitted scope is identity-only. Never silently discard a permission.
export function parseConnectedAppScopes(scope?: string): ConnectedAppMemberScope[] | null {
  if (scope === undefined) return [];
  const scopes = scope.split(" ");
  const live: readonly string[] = LIVE_CONNECTED_APP_MEMBER_SCOPES;
  if (!scopes.includes("member:read") || scopes.some((value) => !live.includes(value))) return null;
  return [...new Set(scopes)] as ConnectedAppMemberScope[];
}
