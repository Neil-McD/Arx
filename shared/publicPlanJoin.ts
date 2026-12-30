import { DESKTOP_CALLBACK, parseConnectedAppScopes } from "./connectedAppMemberScopes";
import { OAUTH_JOIN_RETURN_STORAGE_KEY, sanitizeOAuthAuthorizeReturnPath } from "./webAppRouteState";

// app.join carries the public part of an OAuth request in a fragment. Only
// return to our own consent screen. The app's verifier never leaves its tab.
const JOIN_PREFIX = "#polynet-join?";
const fields = ["response_type", "client_id", "redirect_uri", "code_challenge", "code_challenge_method", "state", "scope"];

export function planAuthorizationPath(hash: string, appId: string | null, callbacks: readonly string[] | undefined) {
  if (!appId || !hash.startsWith(JOIN_PREFIX) || hash.length > 3000 || !callbacks?.length) return null;
  const params = new URLSearchParams(hash.slice(JOIN_PREFIX.length));
  if (Array.from(params.keys()).some(key => !fields.includes(key)) ||
      fields.some(key => params.getAll(key).length !== 1) ||
      params.get("client_id") !== appId || params.get("redirect_uri") === DESKTOP_CALLBACK ||
      !callbacks.includes(params.get("redirect_uri")!) ||
      params.get("code_challenge_method") !== "S256" ||
      !/^[A-Za-z0-9_-]{43}$/.test(params.get("code_challenge")!) ||
      !/^[A-Za-z0-9_-]{43}$/.test(params.get("state")!) ||
      !parseConnectedAppScopes(params.get("scope")!)) return null;
  return sanitizeOAuthAuthorizeReturnPath("/oauth/authorize?" + params, appId);
}

export function pendingAuthorization(appId: string | null, slug: string, callbacks?: readonly string[]) {
  if (!appId) return null;
  try {
    const raw = window.sessionStorage.getItem(OAUTH_JOIN_RETURN_STORAGE_KEY);
    if (!raw) return null;
    const saved = JSON.parse(raw);
    const age = Date.now() - saved.savedAt;
    if (saved.appId !== appId || (saved.slug && saved.slug !== slug) || !Number.isFinite(saved.savedAt) ||
        !Number.isFinite(age) || age < 0 || age > 30 * 60_000) return null;
    const path = sanitizeOAuthAuthorizeReturnPath(saved.path, appId);
    // A callback may have been removed while the buyer was away at Stripe.
    return path && saved.fromOffer
      ? planAuthorizationPath(JOIN_PREFIX + path.slice("/oauth/authorize?".length), appId, callbacks)
      : path;
  } catch {
    return null;
  }
}

export function rememberAuthorization(appId: string, slug: string, path: string, fromOffer = false) {
  try {
    const raw = JSON.stringify({ appId, slug, path, fromOffer, savedAt: Date.now() });
    window.sessionStorage.setItem(OAUTH_JOIN_RETURN_STORAGE_KEY, raw);
    return window.sessionStorage.getItem(OAUTH_JOIN_RETURN_STORAGE_KEY) === raw;
  } catch {
    return false;
  }
}

export function isPlanJoin(hash: string) {
  return hash.startsWith(JOIN_PREFIX);
}

// Cancel is a voluntary return, never an authorization. Revalidate even a
// stored sign-in-first request against this public app's current callbacks.
export function canceledPlanReturn(path: string | null, appId: string | null, callbacks?: readonly string[]) {
  const prefix = "/oauth/authorize?";
  if (!path?.startsWith(prefix)) return null;
  const params = new URLSearchParams(path.slice(prefix.length));
  // Sign-in first stores the whole authorize URL. Attribution belongs to
  // PolyNet, never to the consent request or the cancellation callback.
  for (const tag of ["utm_source", "utm_medium", "utm_campaign", "utm_content", "de_aid", "de_cid"]) {
    params.delete(tag);
  }
  if (!planAuthorizationPath(JOIN_PREFIX + params, appId, callbacks)) return null;
  const target = new URL(params.get("redirect_uri")!);
  target.searchParams.set("error", "access_denied");
  target.searchParams.set("state", params.get("state")!);
  return target.href;
}
