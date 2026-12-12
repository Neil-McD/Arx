import type { MemberScope } from "./contracts.ts";
import type { MemberClient, PolynetApp } from "./client.ts";
import { PolynetError } from "./errors.ts";
import { createPkcePair, isMemberGrant, randomBase64Url } from "./oauth.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const HKDF_SALT = encoder.encode("polynet-app-sdk-worker-v1");
const HKDF_INFO = encoder.encode("aes-256-gcm-cookie-key");
const SESSION_AAD = encoder.encode("polynet:app_sdk:session:v1");
const FLOW_AAD = encoder.encode("polynet:app_sdk:oauth_flow:v1");
const COOKIE_PREFIX_VERSION = "v1.";
const AES_GCM_IV_BYTES = 12;
const DEFAULT_FLOW_TTL_SECONDS = 10 * 60;
const DEFAULT_MAX_SESSION_SECONDS = 8 * 60 * 60;

export type BrowserSession = {
  csrfToken: string;
  expiresAtMs: number;
};

type SealedSessionPayload = {
  t: string; // pmem_...
  c: string; // csrf token
  exp: number; // unix ms
};

type SealedFlowPayload = {
  s: string; // oauth state
  v: string; // pkce verifier
  r: string; // validated return_to path
  exp: number; // unix ms
};

export type WorkerAuthConfig = {
  app: PolynetApp;
  /** Exact canonical public origin of your app (e.g. "https://eoncity.io" or "http://127.0.0.1:8098"). */
  origin: string;
  /** Callback path on your origin (e.g. "/api/auth/callback"). */
  callbackPath: string;
  /** High-entropy server secret (>= 32 chars) used to encrypt HttpOnly session cookies. */
  sessionSecret: string;
  /** Delegated PolyNet scopes to request (defaults to ["member:read"]). */
  scopes?: readonly MemberScope[];
  /** Default path to redirect to after sign-in (defaults to "/"). */
  defaultReturnPath?: string;
  /** Cookie prefix (defaults to "polynet_member"). */
  cookiePrefix?: string;
  /** Maximum session lifetime in seconds (capped at 28800 = 8h). */
  maxSessionSeconds?: number;
};

export interface WorkerAuth {
  login(request: Request, options?: { returnTo?: string }): Promise<Response>;
  callback(request: Request): Promise<Response>;
  logout(request: Request): Promise<Response>;
  session(request: Request): Promise<BrowserSession | null>;
  requireMember(request: Request): Promise<{ member: MemberClient; session: BrowserSession }>;
  requireCsrf(request: Request): Promise<BrowserSession>;
  clearSessionCookieHeader(): string;
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(value: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) return null;
  const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (value.length % 4)) % 4);
  try {
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export function sanitizeReturnPath(raw: string | null | undefined, fallback = "/"): string {
  const value = String(raw ?? "").trim();
  if (!value || value.length > 512) return fallback;
  if (!value.startsWith("/") || value.startsWith("//") || value.includes("\\")) return fallback;
  if (/[\u0000-\u001f\u007f]/.test(value)) return fallback;
  try {
    const resolved = new URL(value, "https://return.invalid");
    if (resolved.origin !== "https://return.invalid") return fallback;
    return `${resolved.pathname}${resolved.search}${resolved.hash}`;
  } catch {
    return fallback;
  }
}

function parseCookies(headerValue: string | null): Map<string, string> {
  const map = new Map<string, string>();
  if (!headerValue) return map;
  for (const part of headerValue.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key && !map.has(key)) {
      map.set(key, val);
    }
  }
  return map;
}

async function deriveAesKey(secret: string): Promise<CryptoKey> {
  const keyMaterial = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    "HKDF",
    false,
    ["deriveKey"],
  );
  return await crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: HKDF_SALT,
      info: HKDF_INFO,
    },
    keyMaterial,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

async function sealJson(key: CryptoKey, aad: Uint8Array, payload: unknown): Promise<string> {
  const iv = new Uint8Array(AES_GCM_IV_BYTES);
  crypto.getRandomValues(iv);
  const plaintext = encoder.encode(JSON.stringify(payload));
  const encrypted = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: aad as BufferSource },
      key,
      plaintext,
    ),
  );
  return `${COOKIE_PREFIX_VERSION}${toBase64Url(iv)}.${toBase64Url(encrypted)}`;
}

async function unsealJson<T>(key: CryptoKey, aad: Uint8Array, raw: string | undefined): Promise<T | null> {
  if (!raw || !raw.startsWith(COOKIE_PREFIX_VERSION)) return null;
  const body = raw.slice(COOKIE_PREFIX_VERSION.length);
  const dot = body.indexOf(".");
  if (dot <= 0) return null;
  const iv = fromBase64Url(body.slice(0, dot));
  const ct = fromBase64Url(body.slice(dot + 1));
  if (!iv || iv.length !== AES_GCM_IV_BYTES || !ct || ct.length < 16) return null;
  try {
    const decrypted = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: iv as BufferSource, additionalData: aad as BufferSource },
      key,
      ct as BufferSource,
    );
    return JSON.parse(decoder.decode(decrypted)) as T;
  } catch {
    return null;
  }
}

function formatCookie(params: {
  name: string;
  value: string;
  maxAgeSeconds: number;
  secure: boolean;
}): string {
  const attrs = [
    `${params.name}=${params.value}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${Math.max(0, Math.floor(params.maxAgeSeconds))}`,
  ];
  if (params.secure) attrs.push("Secure");
  return attrs.join("; ");
}

function noStoreJson(status: number, body: unknown, setCookies: string[] = []): Response {
  const headers = new Headers({
    "content-type": "application/json; charset=utf-8",
    "cache-control": "private, no-store",
  });
  for (const cookie of setCookies) {
    headers.append("set-cookie", cookie);
  }
  return new Response(JSON.stringify(body), { status, headers });
}

export function createPolynetWorkerAuth(config: WorkerAuthConfig): WorkerAuth {
  const canonicalOrigin = new URL(config.origin).origin;
  const parsedOrigin = new URL(canonicalOrigin);
  const isHttps = parsedOrigin.protocol === "https:";
  const isLocalHttp =
    parsedOrigin.protocol === "http:" &&
    (parsedOrigin.hostname === "localhost" || parsedOrigin.hostname === "127.0.0.1");
  if (!isHttps && !isLocalHttp) {
    throw new PolynetError({
      status: 400,
      code: "invalid_config",
      message: "origin must be https:// (or http://localhost / http://127.0.0.1 for local dev).",
    });
  }
  const secret = String(config.sessionSecret ?? "");
  if (secret.length < 32) {
    throw new PolynetError({
      status: 400,
      code: "invalid_config",
      message: "sessionSecret must be at least 32 characters.",
    });
  }
  const callbackPath = config.callbackPath.startsWith("/")
    ? config.callbackPath
    : `/${config.callbackPath}`;
  const redirectUri = `${canonicalOrigin}${callbackPath}`;
  const defaultReturnPath = sanitizeReturnPath(config.defaultReturnPath ?? "/", "/");
  const scopes: readonly MemberScope[] =
    config.scopes && config.scopes.length > 0 ? config.scopes : ["member:read"];
  const prefix = String(config.cookiePrefix ?? "polynet_member")
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, "") || "polynet_member";
  const sessionCookieName = isHttps ? `__Host-${prefix}_session` : `${prefix}_session`;
  const flowCookieName = isHttps ? `__Host-${prefix}_flow` : `${prefix}_flow`;
  const maxSessionSeconds = Math.min(
    DEFAULT_MAX_SESSION_SECONDS,
    Math.max(60, Math.floor(config.maxSessionSeconds ?? DEFAULT_MAX_SESSION_SECONDS)),
  );

  let keyPromise: Promise<CryptoKey> | null = null;
  const getKey = () => {
    if (!keyPromise) keyPromise = deriveAesKey(secret);
    return keyPromise;
  };

  const clearSessionCookieHeader = () =>
    formatCookie({ name: sessionCookieName, value: "", maxAgeSeconds: 0, secure: isHttps });
  const clearFlowCookieHeader = () =>
    formatCookie({ name: flowCookieName, value: "", maxAgeSeconds: 0, secure: isHttps });

  async function readSealedSession(request: Request): Promise<SealedSessionPayload | null> {
    const cookies = parseCookies(request.headers.get("cookie"));
    const payload = await unsealJson<SealedSessionPayload>(
      await getKey(),
      SESSION_AAD,
      cookies.get(sessionCookieName),
    );
    if (!payload) return null;
    if (
      typeof payload.t !== "string" ||
      !/^pmem_[a-f0-9]{64}$/.test(payload.t) ||
      typeof payload.c !== "string" ||
      payload.c.length < 16 ||
      typeof payload.exp !== "number" ||
      payload.exp <= Date.now()
    ) {
      return null;
    }
    return payload;
  }

  function assertSameOrigin(request: Request): void {
    const originHeader = request.headers.get("origin");
    if (!originHeader || originHeader.trim() !== canonicalOrigin) {
      throw new PolynetError({
        status: 403,
        code: "invalid_origin",
        message: "Cross-origin write request rejected.",
      });
    }
  }

  async function requireCsrf(request: Request): Promise<BrowserSession> {
    assertSameOrigin(request);
    const sealed = await readSealedSession(request);
    if (!sealed) {
      throw new PolynetError({
        status: 401,
        code: "member_session_required",
        message: "Sign in required.",
      });
    }
    const headerToken = String(request.headers.get("x-csrf-token") ?? "").trim();
    if (!headerToken || !constantTimeEqual(headerToken, sealed.c)) {
      throw new PolynetError({
        status: 403,
        code: "invalid_csrf_token",
        message: "Invalid CSRF token.",
      });
    }
    return { csrfToken: sealed.c, expiresAtMs: sealed.exp };
  }

  return {
    clearSessionCookieHeader,

    async login(request, options) {
      const url = new URL(request.url);
      const returnTo = sanitizeReturnPath(
        options?.returnTo ?? url.searchParams.get("return_to"),
        defaultReturnPath,
      );
      const state = randomBase64Url(32);
      const { codeVerifier, codeChallenge } = await createPkcePair();
      const flowPayload: SealedFlowPayload = {
        s: state,
        v: codeVerifier,
        r: returnTo,
        exp: Date.now() + DEFAULT_FLOW_TTL_SECONDS * 1000,
      };
      const sealedFlow = await sealJson(await getKey(), FLOW_AAD, flowPayload);
      const authorizeUrl = config.app.oauth.authorize({
        redirectUri,
        state,
        codeChallenge,
        scopes,
      });
      const headers = new Headers({
        location: authorizeUrl.toString(),
        "cache-control": "private, no-store",
      });
      headers.append(
        "set-cookie",
        formatCookie({
          name: flowCookieName,
          value: sealedFlow,
          maxAgeSeconds: DEFAULT_FLOW_TTL_SECONDS,
          secure: isHttps,
        }),
      );
      return new Response(null, { status: 302, headers });
    },

    async callback(request) {
      const url = new URL(request.url);
      const oauthError = url.searchParams.get("error");
      if (oauthError) {
        const headers = new Headers({
          location: `${defaultReturnPath}${defaultReturnPath.includes("?") ? "&" : "?"}auth_error=${encodeURIComponent(oauthError.slice(0, 64))}`,
          "cache-control": "private, no-store",
        });
        headers.append("set-cookie", clearFlowCookieHeader());
        return new Response(null, { status: 302, headers });
      }

      const code = String(url.searchParams.get("code") ?? "").trim();
      const state = String(url.searchParams.get("state") ?? "").trim();
      if (!code || !state) {
        return noStoreJson(
          400,
          { error: { code: "invalid_callback", message: "Missing OAuth code or state." } },
          [clearFlowCookieHeader()],
        );
      }

      const cookies = parseCookies(request.headers.get("cookie"));
      const flow = await unsealJson<SealedFlowPayload>(
        await getKey(),
        FLOW_AAD,
        cookies.get(flowCookieName),
      );
      if (
        !flow ||
        typeof flow.s !== "string" ||
        typeof flow.v !== "string" ||
        typeof flow.exp !== "number" ||
        flow.exp <= Date.now() ||
        !constantTimeEqual(flow.s, state)
      ) {
        return noStoreJson(
          400,
          { error: { code: "invalid_oauth_state", message: "OAuth sign-in state is invalid or expired." } },
          [clearFlowCookieHeader()],
        );
      }

      const grant = await config.app.oauth.exchange({
        code,
        redirectUri,
        codeVerifier: flow.v,
      });
      if (!isMemberGrant(grant)) {
        return noStoreJson(
          403,
          { error: { code: "member_token_missing", message: "Delegated member session was not granted." } },
          [clearFlowCookieHeader()],
        );
      }

      const ttlSeconds = Math.min(
        maxSessionSeconds,
        Math.max(60, Math.floor(Number(grant.expires_in) || maxSessionSeconds)),
      );
      const sessionPayload: SealedSessionPayload = {
        t: grant.member_token,
        c: randomBase64Url(24),
        exp: Date.now() + ttlSeconds * 1000,
      };
      const sealedSession = await sealJson(await getKey(), SESSION_AAD, sessionPayload);
      const safeReturnTo = sanitizeReturnPath(flow.r, defaultReturnPath);

      const headers = new Headers({
        location: safeReturnTo,
        "cache-control": "private, no-store",
      });
      headers.append("set-cookie", clearFlowCookieHeader());
      headers.append(
        "set-cookie",
        formatCookie({
          name: sessionCookieName,
          value: sealedSession,
          maxAgeSeconds: ttlSeconds,
          secure: isHttps,
        }),
      );
      return new Response(null, { status: 302, headers });
    },

    async session(request) {
      const sealed = await readSealedSession(request);
      if (!sealed) return null;
      return { csrfToken: sealed.c, expiresAtMs: sealed.exp };
    },

    async requireMember(request) {
      const sealed = await readSealedSession(request);
      if (!sealed) {
        throw new PolynetError({
          status: 401,
          code: "member_session_required",
          message: "Sign in required.",
        });
      }
      return {
        member: config.app.member(sealed.t),
        session: { csrfToken: sealed.c, expiresAtMs: sealed.exp },
      };
    },

    requireCsrf,

    async logout(request) {
      assertSameOrigin(request);
      const sealed = await readSealedSession(request);
      if (sealed) {
        const headerToken = String(request.headers.get("x-csrf-token") ?? "").trim();
        if (!headerToken || !constantTimeEqual(headerToken, sealed.c)) {
          return noStoreJson(403, {
            error: { code: "invalid_csrf_token", message: "Invalid CSRF token." },
          });
        }
        try {
          await config.app.oauth.revoke(sealed.t);
        } catch {
          // Always clear local browser session even if remote revocation is transiently unreachable.
        }
      }
      return noStoreJson(200, { ok: true }, [clearSessionCookieHeader(), clearFlowCookieHeader()]);
    },
  };
}
