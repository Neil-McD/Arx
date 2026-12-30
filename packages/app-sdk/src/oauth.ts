import type { IdentityGrant, MemberGrant, MemberScope } from "./contracts.js";
import { parsePolynetError, PolynetError } from "./errors.js";

export function sanitizeReturnPath(raw: string | null | undefined, fallback = "/"): string {
  const value = String(raw ?? "").trim();
  if (!value || value.length > 512) return fallback;
  if (!value.startsWith("/") || value.startsWith("//") || value.includes("\\")) return fallback;
  if (/[\u0000-\u001f\u007f]/.test(value)) return fallback;
  try {
    const resolved = new URL(value, "https://return.invalid");
    if (resolved.origin !== "https://return.invalid" || resolved.pathname.startsWith("//")) return fallback;
    return `${resolved.pathname}${resolved.search}${resolved.hash}`;
  } catch {
    return fallback;
  }
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function randomBase64Url(byteLength = 32): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return toBase64Url(bytes);
}

export async function createPkcePair(): Promise<{
  codeVerifier: string;
  codeChallenge: string;
}> {
  const codeVerifier = randomBase64Url(32);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(codeVerifier));
  const codeChallenge = toBase64Url(new Uint8Array(digest));
  return { codeVerifier, codeChallenge };
}

export function isMemberGrant(grant: IdentityGrant | MemberGrant): grant is MemberGrant {
  return (
    typeof (grant as MemberGrant).member_token === "string" &&
    (grant as MemberGrant).member_token.startsWith("pmem_")
  );
}

export type AuthorizeUrlInput = {
  appId: string;
  webOrigin: string;
  redirectUri: string;
  state: string;
  codeChallenge: string;
  scopes?: readonly MemberScope[];
};

export function buildAuthorizeUrl(input: AuthorizeUrlInput): URL {
  const base = input.webOrigin.replace(/\/+$/, "");
  const url = new URL(`${base}/oauth/authorize`);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", input.appId);
  url.searchParams.set("redirect_uri", input.redirectUri);
  url.searchParams.set("code_challenge", input.codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("state", input.state);
  if (input.scopes && input.scopes.length > 0) {
    url.searchParams.set("scope", input.scopes.join(" "));
  }
  return url;
}

export async function exchangeAuthorizationCode(params: {
  apiOrigin: string;
  appSecret: string;
  fetchImpl: typeof fetch;
  code: string;
  redirectUri: string;
  codeVerifier: string;
  signal?: AbortSignal;
}): Promise<IdentityGrant | MemberGrant> {
  const response = await params.fetchImpl(`${params.apiOrigin}/apps/v1/oauth/token`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${params.appSecret}`,
      "content-type": "application/json",
      accept: "application/json",
    },
    body: JSON.stringify({
      grant_type: "authorization_code",
      code: params.code,
      redirect_uri: params.redirectUri,
      code_verifier: params.codeVerifier,
    }),
    ...(params.signal ? { signal: params.signal } : {}),
  });
  if (!response.ok) {
    throw await parsePolynetError(response);
  }
  return (await response.json()) as IdentityGrant | MemberGrant;
}

export async function revokeMemberToken(params: {
  apiOrigin: string;
  appSecret: string;
  fetchImpl: typeof fetch;
  memberToken: string;
  signal?: AbortSignal;
}): Promise<void> {
  const token = String(params.memberToken ?? "").trim();
  if (!token) {
    throw new PolynetError({
      status: 400,
      code: "member_token_required",
      message: "A member token is required for revocation.",
    });
  }
  const response = await params.fetchImpl(`${params.apiOrigin}/apps/v1/oauth/revoke`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${params.appSecret}`,
      "content-type": "application/json",
      accept: "application/json",
    },
    body: JSON.stringify({ token }),
    ...(params.signal ? { signal: params.signal } : {}),
  });
  if (!response.ok) {
    throw await parsePolynetError(response);
  }
}
