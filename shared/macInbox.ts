// The native Inbox in PolyNet for Mac: one first-party client with its own
// account grant. It is not a connected app. It has no community, scopes or
// registration, and the general Sign in with Polynet flow never accepts it.
import { DESKTOP_CALLBACK } from "./connectedAppMemberScopes";

export const MAC_INBOX_CLIENT_ID = "polynet-mac-inbox";
export const MAC_INBOX_PREFIX = "/apps/v1/inbox/";
// 4,000 UTF-16 units, every one of them escaped as \uXXXX, with room to spare.
export const MAC_INBOX_MAX_BODY_CHARS = 32_000;
export const MAC_INBOX_ACCESS_SECONDS = 4 * 60 * 60;
export const MAC_INBOX_REMEMBER_SECONDS = 30 * 24 * 60 * 60;

// Opaque IDs the Mac stores or sends back.
export const MAC_INBOX_ID = /^[A-Za-z0-9_-]{1,128}$/;
export const MAC_INBOX_CHALLENGE = /^[A-Za-z0-9_-]{43}$/;

const FIXED = {
  response_type: "code",
  client_id: MAC_INBOX_CLIENT_ID,
  redirect_uri: DESKTOP_CALLBACK,
  code_challenge_method: "S256",
  scope: "inbox",
  access_type: "offline",
  prompt: "consent",
} as const;

export function isMacInboxAuthorize(search: string): boolean {
  return new URLSearchParams(search).getAll("client_id").includes(MAC_INBOX_CLIENT_ID);
}

// The whole request is fixed except for the challenge, the state and `start=1`,
// which asks to send first messages too. Anything else missing, repeated,
// changed or added makes it invalid.
export function parseMacInboxAuthorize(search: string): { codeChallenge: string; state: string; start?: true } | null {
  const params = new URLSearchParams(search);
  // Polynet's own login adds these when it returns here without a session.
  params.delete("error");
  params.delete("error_description");
  const codeChallenge = params.get("code_challenge") ?? "";
  const state = params.get("state") ?? "";
  const start = params.has("start");
  const names = [...Object.keys(FIXED), "code_challenge", "state", ...(start ? ["start"] : [])];
  if (Array.from(params.keys()).length !== names.length || names.some(name => params.getAll(name).length !== 1) ||
      Object.entries(FIXED).some(([name, value]) => params.get(name) !== value) ||
      (start && params.get("start") !== "1") || !MAC_INBOX_CHALLENGE.test(codeChallenge) || !/^[A-Za-z0-9_-]{32}$/.test(state)) return null;
  return { codeChallenge, state, ...(start ? { start } : {}) };
}
