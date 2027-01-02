import { readSignInMethod, type SignInMethod } from "../../../shared/signInMethod";
import { readEnv, type EdgeEnv } from "./env";

const AUTH_SESSION_COOKIE_NAME_SECURE = "__Secure-arx-auth-session";
const AUTH_SESSION_COOKIE_NAME_LOCAL = "arx-auth-session";
const AUTH_FLOW_COOKIE_NAME_SECURE = "__Secure-arx-auth-flow";
const AUTH_FLOW_COOKIE_NAME_LOCAL = "arx-auth-flow";
const AUTH_FLOW_TTL_MS = 20 * 60 * 1000;
const DEFAULT_SESSION_COOKIE_MAX_AGE_SECONDS = 30 * 24 * 60 * 60;
const SESSION_IDLE_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;
const SESSION_ABSOLUTE_LIFETIME_MS = 90 * 24 * 60 * 60 * 1000;
const MAX_COOKIE_PAIR_BYTES = 3_900;
const MAX_COOKIE_EMAIL_CHARS = 254;
const MAX_COOKIE_DISPLAY_NAME_CHARS = 120;
const DEFAULT_POST_SIGN_IN_PATH = "/";
const SEALED_SESSION_VERSION = 2;
const SEALED_SESSION_PREFIX = "v2.";
const AES_GCM_IV_BYTES = 12;
const AES_GCM_TAG_BYTES = 16;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const SEALED_SESSION_AAD = encoder.encode("polynet:auth_session:v2");
const SEALED_SESSION_HKDF_SALT = encoder.encode("polynet-auth-session-v2");
const SEALED_SESSION_HKDF_INFO = encoder.encode("aes-256-gcm-key");
const AUTH_FLOW_HKDF_SALT = encoder.encode("polynet-auth-flow-v2");
const AUTH_FLOW_HKDF_INFO = encoder.encode("hmac-sha256-key");

export interface CompactUser {
  id: string;
  email?: string;
  displayName?: string;
}

export interface SealedAuthSession {
  v: 2;
  at: string;
  rt: string;
  exp: number;
  u: CompactUser;
  ca: number;
  lu: number;
}

export type UnsealSessionResult =
  | { status: "missing" }
  | { status: "misconfigured" }
  | { status: "legacy_or_invalid" }
  | { status: "expired"; reason: "absolute_expired" | "idle_expired"; session: SealedAuthSession }
  | { status: "ok"; session: SealedAuthSession };

export interface PendingAuthFlow {
  attempt?: string;
  method?: SignInMethod;
  state: string;
  codeVerifier: string;
  redirectTo: string;
  returnTo: string;
  createdAtMs: number;
}

interface DerivedKeys {
  sealKey: CryptoKey;
  flowHmacKey: CryptoKey;
}

let cachedKeySecret = "";
let cachedKeysPromise: Promise<DerivedKeys> | null = null;

function readForwardedProto(request: Request): string {
  const raw = request.headers.get("x-forwarded-proto") ?? "";
  const first = raw.split(",")[0]?.trim().toLowerCase() ?? "";
  if (first) return first;
  try {
    return new URL(request.url).protocol.replace(/:$/, "").toLowerCase();
  } catch {
    return "";
  }
}

function readRequestHost(request: Request): string {
  const headerHost = (request.headers.get("host") ?? "").trim();
  if (headerHost) return headerHost;
  try {
    return new URL(request.url).host;
  } catch {
    return "";
  }
}

function normalizeHost(host: string): string {
  return String(host ?? "").trim().toLowerCase().replace(/:\d+$/, "");
}

function shouldUseSecureCookies(request: Request): boolean {
  const proto = readForwardedProto(request);
  if (proto === "https") return true;
  const host = normalizeHost(readRequestHost(request));
  return host !== "localhost" && host !== "127.0.0.1";
}

function resolveCookieName(request: Request, kind: "session" | "flow"): string {
  const secure = shouldUseSecureCookies(request);
  if (kind === "session") {
    return secure ? AUTH_SESSION_COOKIE_NAME_SECURE : AUTH_SESSION_COOKIE_NAME_LOCAL;
  }
  return secure ? AUTH_FLOW_COOKIE_NAME_SECURE : AUTH_FLOW_COOKIE_NAME_LOCAL;
}

function resolveCookieDomain(request: Request, env: EdgeEnv): string | null {
  const configured = readEnv(env, "ARX_AUTH_SESSION_COOKIE_DOMAIN").replace(/^\./, "");
  if (!configured) return null;
  const host = normalizeHost(readRequestHost(request));
  if (!host || host === "localhost" || host === "127.0.0.1") return null;
  return host === configured || host.endsWith(`.${configured}`) ? configured : null;
}

function resolveSessionMaxAgeSeconds(env: EdgeEnv): number {
  const raw = readEnv(env, "ARX_AUTH_SESSION_COOKIE_MAX_AGE_SECONDS");
  if (!raw) return DEFAULT_SESSION_COOKIE_MAX_AGE_SECONDS;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0
    ? Math.floor(parsed)
    : DEFAULT_SESSION_COOKIE_MAX_AGE_SECONDS;
}

function serializeCookie(
  name: string,
  value: string,
  options: {
    path?: string;
    maxAge?: number;
    httpOnly?: boolean;
    secure?: boolean;
    sameSite?: "Lax" | "Strict" | "None";
    domain?: string;
  } = {},
): string {
  const parts = [`${name}=${value}`];
  parts.push(`Path=${options.path ?? "/"}`);
  if (typeof options.maxAge === "number" && Number.isFinite(options.maxAge)) {
    parts.push(`Max-Age=${Math.max(0, Math.floor(options.maxAge))}`);
  }
  if (options.httpOnly !== false) parts.push("HttpOnly");
  if (options.secure) parts.push("Secure");
  if (options.sameSite) parts.push(`SameSite=${options.sameSite}`);
  if (options.domain) parts.push(`Domain=${options.domain}`);
  return parts.join("; ");
}

function getCookie(request: Request, name: string): string | null {
  const raw = request.headers.get("cookie") ?? "";
  if (!raw) return null;
  for (const entry of raw.split(/;\s*/)) {
    const idx = entry.indexOf("=");
    if (idx === -1) continue;
    const cookieName = entry.slice(0, idx);
    if (cookieName === name) {
      const value = entry.slice(idx + 1);
      return value || null;
    }
  }
  return null;
}

export function encodeBase64Url(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function decodeBase64UrlStrict(value: string): Uint8Array<ArrayBuffer> | null {
  const raw = String(value ?? "").trim();
  if (!raw || !BASE64URL_RE.test(raw)) return null;
  const normalized = raw.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized.padEnd(normalized.length + ((4 - (normalized.length % 4)) % 4), "=");
  try {
    const binary = atob(padded);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      out[i] = binary.charCodeAt(i);
    }
    return out;
  } catch {
    return null;
  }
}

export function constantTimeBytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  }
  return diff === 0;
}

export function timingSafeStringEquals(left: unknown, right: unknown): boolean {
  const a = encoder.encode(String(left ?? ""));
  const b = encoder.encode(String(right ?? ""));
  if (a.length !== b.length || a.length === 0) return false;
  return constantTimeBytesEqual(a, b);
}

async function deriveKeysFromSecret(secret: string): Promise<DerivedKeys> {
  const ikmKey = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    "HKDF",
    false,
    ["deriveBits"],
  );
  const [sealBits, flowBits] = await Promise.all([
    crypto.subtle.deriveBits(
      {
        name: "HKDF",
        hash: "SHA-256",
        salt: SEALED_SESSION_HKDF_SALT,
        info: SEALED_SESSION_HKDF_INFO,
      },
      ikmKey,
      256,
    ),
    crypto.subtle.deriveBits(
      {
        name: "HKDF",
        hash: "SHA-256",
        salt: AUTH_FLOW_HKDF_SALT,
        info: AUTH_FLOW_HKDF_INFO,
      },
      ikmKey,
      256,
    ),
  ]);
  const [sealKey, flowHmacKey] = await Promise.all([
    crypto.subtle.importKey("raw", sealBits, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]),
    crypto.subtle.importKey(
      "raw",
      flowBits,
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign", "verify"],
    ),
  ]);
  return { sealKey, flowHmacKey };
}

async function deriveKeys(env: EdgeEnv): Promise<DerivedKeys | null> {
  const secret = readEnv(env, "ARX_AUTH_BRIDGE_SECRET");
  if (!secret) return null;
  if (cachedKeysPromise && cachedKeySecret === secret) {
    return await cachedKeysPromise;
  }
  cachedKeySecret = secret;
  cachedKeysPromise = deriveKeysFromSecret(secret);
  try {
    return await cachedKeysPromise;
  } catch (error) {
    cachedKeySecret = "";
    cachedKeysPromise = null;
    throw error;
  }
}

async function requireDerivedKeys(env: EdgeEnv): Promise<DerivedKeys> {
  const keys = await deriveKeys(env);
  if (!keys) throw new Error("Missing ARX_AUTH_BRIDGE_SECRET.");
  return keys;
}

async function signValue(rawPayload: string, env: EdgeEnv): Promise<string> {
  const { flowHmacKey } = await requireDerivedKeys(env);
  const payloadBytes = encoder.encode(rawPayload);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", flowHmacKey, payloadBytes));
  return `${encodeBase64Url(payloadBytes)}.${encodeBase64Url(sig)}`;
}

async function verifySignedValue(rawToken: string, env: EdgeEnv): Promise<Record<string, unknown> | null> {
  const { flowHmacKey } = await requireDerivedKeys(env);
  const token = String(rawToken ?? "").trim();
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const payloadBytes = decodeBase64UrlStrict(parts[0] ?? "");
  const signatureBytes = decodeBase64UrlStrict(parts[1] ?? "");
  if (!payloadBytes || !signatureBytes) return null;
  const expected = new Uint8Array(await crypto.subtle.sign("HMAC", flowHmacKey, payloadBytes));
  if (!constantTimeBytesEqual(signatureBytes, expected)) return null;
  try {
    const parsed: unknown = JSON.parse(decoder.decode(payloadBytes));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function decodeJwtPayloadUnsafe(token: unknown): Record<string, unknown> | null {
  const raw = String(token ?? "").trim();
  if (!raw) return null;
  const parts = raw.split(".");
  if (parts.length < 2) return null;
  const decoded = decodeBase64UrlStrict(parts[1] ?? "");
  if (!decoded) return null;
  try {
    const parsed: unknown = JSON.parse(decoder.decode(decoded));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function extractJwtSessionId(accessToken: unknown): string | null {
  const claims = decodeJwtPayloadUnsafe(accessToken);
  const sid = typeof claims?.sid === "string" ? claims.sid.trim() : "";
  return sid || null;
}

function readTrimmedString(value: unknown, maxLen = 0): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return maxLen > 0 && trimmed.length > maxLen ? trimmed.slice(0, maxLen) : trimmed;
}

function readEpochSeconds(value: unknown): number | null {
  const numeric = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return null;
  return numeric > 1e12 ? Math.floor(numeric / 1000) : Math.floor(numeric);
}

function extractCompactUser(
  payload: Record<string, unknown>,
  accessToken: string,
  fallbackUser: CompactUser | null = null,
): CompactUser | null {
  const rawUser =
    payload.user && typeof payload.user === "object" && !Array.isArray(payload.user)
      ? (payload.user as Record<string, unknown>)
      : null;
  const claims = decodeJwtPayloadUnsafe(accessToken);
  const jwtSub = readTrimmedString(claims?.sub);
  const rawUserId =
    readTrimmedString(rawUser?.id) ??
    readTrimmedString(rawUser?.user_id) ??
    readTrimmedString(rawUser?.sub);
  // Fail closed if upstream user record disagrees with the JWT subject claim.
  if (jwtSub && rawUserId && jwtSub !== rawUserId) return null;
  const id = jwtSub ?? rawUserId ?? readTrimmedString(fallbackUser?.id);
  if (!id) return null;
  const email =
    readTrimmedString(rawUser?.email, MAX_COOKIE_EMAIL_CHARS) ??
    readTrimmedString(claims?.email, MAX_COOKIE_EMAIL_CHARS) ??
    readTrimmedString(fallbackUser?.email, MAX_COOKIE_EMAIL_CHARS) ??
    undefined;
  const firstName = readTrimmedString(rawUser?.first_name ?? rawUser?.firstName);
  const lastName = readTrimmedString(rawUser?.last_name ?? rawUser?.lastName);
  const combinedName = [firstName, lastName].filter(Boolean).join(" ").trim() || null;
  const displayName =
    readTrimmedString(
      rawUser?.display_name ?? rawUser?.displayName ?? rawUser?.name,
      MAX_COOKIE_DISPLAY_NAME_CHARS,
    ) ??
    readTrimmedString(combinedName, MAX_COOKIE_DISPLAY_NAME_CHARS) ??
    readTrimmedString(claims?.name, MAX_COOKIE_DISPLAY_NAME_CHARS) ??
    readTrimmedString(fallbackUser?.displayName, MAX_COOKIE_DISPLAY_NAME_CHARS) ??
    undefined;
  return {
    id,
    ...(email ? { email } : null),
    ...(displayName ? { displayName } : null),
  };
}

export function extractSealedSessionFromProviderPayload(
  payload: unknown,
  options: { nowMs?: number; fallback?: SealedAuthSession | null } = {},
): SealedAuthSession | null {
  const nowMs = typeof options.nowMs === "number" ? options.nowMs : Date.now();
  const nowSec = Math.floor(nowMs / 1000);
  const fallback = options.fallback ?? null;
  const obj =
    payload && typeof payload === "object" && !Array.isArray(payload)
      ? (payload as Record<string, unknown>)
      : null;
  const record =
    obj && obj.session && typeof obj.session === "object" && !Array.isArray(obj.session)
      ? (obj.session as Record<string, unknown>)
      : obj;
  if (!record) return null;

  const accessToken = readTrimmedString(record.access_token ?? record.accessToken);
  if (!accessToken) return null;
  const refreshToken =
    readTrimmedString(record.refresh_token ?? record.refreshToken) ??
    readTrimmedString(fallback?.rt);
  if (!refreshToken) return null;

  const claims = decodeJwtPayloadUnsafe(accessToken);
  const jwtExp = readEpochSeconds(claims?.exp);
  const expiresInRaw = readEpochSeconds(record.expires_in ?? record.expiresIn);
  const directExp = readEpochSeconds(record.expires_at ?? record.expiresAt);
  const exp =
    jwtExp ??
    (expiresInRaw && expiresInRaw <= 30 * 24 * 60 * 60 ? nowSec + Math.max(1, expiresInRaw) : null) ??
    directExp ??
    nowSec + 300;

  const user = extractCompactUser(record, accessToken, fallback?.u ?? null);
  if (!user) return null;

  const createdAtMs =
    typeof fallback?.ca === "number" && Number.isFinite(fallback.ca) && fallback.ca > 0
      ? fallback.ca
      : nowMs;

  return {
    v: SEALED_SESSION_VERSION,
    at: accessToken,
    rt: refreshToken,
    exp,
    u: user,
    ca: createdAtMs,
    lu: nowMs,
  };
}

export function toClientSessionPayload(sealed: SealedAuthSession, nowMs = Date.now()) {
  const nowSec = Math.floor(nowMs / 1000);
  return {
    access_token: sealed.at,
    expires_at: sealed.exp,
    expires_in: Math.max(1, sealed.exp - nowSec),
    user: sealed.u,
  };
}

export async function sealAuthSession(session: SealedAuthSession, env: EdgeEnv): Promise<string> {
  const { sealKey } = await requireDerivedKeys(env);
  const iv = crypto.getRandomValues(new Uint8Array(AES_GCM_IV_BYTES));
  const plaintext = encoder.encode(JSON.stringify(session));
  const encrypted = new Uint8Array(
    await crypto.subtle.encrypt(
      {
        name: "AES-GCM",
        iv,
        additionalData: SEALED_SESSION_AAD,
        tagLength: AES_GCM_TAG_BYTES * 8,
      },
      sealKey,
      plaintext,
    ),
  );
  const ciphertext = encrypted.subarray(0, encrypted.byteLength - AES_GCM_TAG_BYTES);
  const tag = encrypted.subarray(encrypted.byteLength - AES_GCM_TAG_BYTES);
  return `${SEALED_SESSION_PREFIX}${encodeBase64Url(iv)}.${encodeBase64Url(tag)}.${encodeBase64Url(ciphertext)}`;
}

export async function unsealAuthSession(
  rawToken: unknown,
  env: EdgeEnv,
  nowMs = Date.now(),
): Promise<UnsealSessionResult> {
  const token = String(rawToken ?? "").trim();
  if (!token) return { status: "missing" };
  if (!token.startsWith(SEALED_SESSION_PREFIX)) {
    return { status: "legacy_or_invalid" };
  }
  const keys = await deriveKeys(env);
  if (!keys) return { status: "misconfigured" };

  const parts = token.slice(SEALED_SESSION_PREFIX.length).split(".");
  if (parts.length !== 3) return { status: "legacy_or_invalid" };
  try {
    const iv = decodeBase64UrlStrict(parts[0] ?? "");
    const tag = decodeBase64UrlStrict(parts[1] ?? "");
    const ciphertext = decodeBase64UrlStrict(parts[2] ?? "");
    if (
      !iv ||
      !tag ||
      !ciphertext ||
      iv.length !== AES_GCM_IV_BYTES ||
      tag.length !== AES_GCM_TAG_BYTES ||
      ciphertext.length === 0
    ) {
      return { status: "legacy_or_invalid" };
    }
    const combined = new Uint8Array(ciphertext.length + tag.length);
    combined.set(ciphertext, 0);
    combined.set(tag, ciphertext.length);

    const plaintextBuffer = await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv,
        additionalData: SEALED_SESSION_AAD,
        tagLength: AES_GCM_TAG_BYTES * 8,
      },
      keys.sealKey,
      combined,
    );
    const parsed: unknown = JSON.parse(decoder.decode(new Uint8Array(plaintextBuffer)));
    const record =
      parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    const user =
      record?.u && typeof record.u === "object" && !Array.isArray(record.u)
        ? (record.u as Record<string, unknown>)
        : null;
    if (
      !record ||
      record.v !== SEALED_SESSION_VERSION ||
      typeof record.at !== "string" ||
      !record.at ||
      typeof record.rt !== "string" ||
      !record.rt ||
      typeof record.exp !== "number" ||
      !Number.isFinite(record.exp) ||
      !user ||
      typeof user.id !== "string" ||
      !user.id ||
      typeof record.ca !== "number" ||
      typeof record.lu !== "number"
    ) {
      return { status: "legacy_or_invalid" };
    }
    const session = record as unknown as SealedAuthSession;
    if (nowMs - session.ca > SESSION_ABSOLUTE_LIFETIME_MS) {
      return { status: "expired", reason: "absolute_expired", session };
    }
    if (nowMs - session.lu > SESSION_IDLE_LIFETIME_MS) {
      return { status: "expired", reason: "idle_expired", session };
    }
    return { status: "ok", session };
  } catch {
    return { status: "legacy_or_invalid" };
  }
}

export function getRequestOrigin(request: Request): string {
  const proto = readForwardedProto(request) || "https";
  const host = readRequestHost(request);
  return host ? `${proto}://${host}` : "";
}

export function normalizeReturnToPath(raw: unknown): string {
  const value = String(raw ?? "").trim();
  if (!value) return DEFAULT_POST_SIGN_IN_PATH;
  if (value.startsWith("//") || /[\\\u0000-\u001f\u007f]/.test(value)) return DEFAULT_POST_SIGN_IN_PATH;
  if (value.startsWith("/")) return value;
  if (value.startsWith("#")) return `${DEFAULT_POST_SIGN_IN_PATH}${value}`;
  return DEFAULT_POST_SIGN_IN_PATH;
}

export function buildRedirectUrl(
  request: Request,
  returnTo: unknown,
  params: Record<string, string | number | null | undefined> = {},
): string {
  const origin = getRequestOrigin(request) || "http://localhost";
  let url = new URL(normalizeReturnToPath(returnTo), origin);
  if (url.origin !== new URL(origin).origin) url = new URL(DEFAULT_POST_SIGN_IN_PATH, origin);
  for (const [key, value] of Object.entries(params)) {
    if (value === null || value === undefined || value === "") continue;
    url.searchParams.set(key, String(value));
  }
  return url.toString();
}

export async function appendSealedAuthSessionCookie(
  headers: Headers,
  request: Request,
  session: SealedAuthSession,
  env: EdgeEnv,
): Promise<void> {
  const name = resolveCookieName(request, "session");
  const domain = resolveCookieDomain(request, env);
  const maxAge = resolveSessionMaxAgeSeconds(env);
  let sealed = await sealAuthSession(session, env);
  if (encoder.encode(`${name}=${sealed}`).byteLength > MAX_COOKIE_PAIR_BYTES) {
    const minimal: SealedAuthSession = { ...session, u: { id: session.u.id } };
    sealed = await sealAuthSession(minimal, env);
    if (encoder.encode(`${name}=${sealed}`).byteLength > MAX_COOKIE_PAIR_BYTES) {
      throw new Error("cookie_size_exceeded");
    }
  }
  headers.append(
    "Set-Cookie",
    serializeCookie(name, sealed, {
      maxAge,
      httpOnly: true,
      secure: shouldUseSecureCookies(request),
      sameSite: "Lax",
      ...(domain ? { domain } : null),
    }),
  );
}

export function appendClearAuthSessionCookie(
  headers: Headers,
  request: Request,
  env: EdgeEnv,
): void {
  const name = resolveCookieName(request, "session");
  const domain = resolveCookieDomain(request, env);
  headers.append(
    "Set-Cookie",
    serializeCookie(name, "", {
      maxAge: 0,
      httpOnly: true,
      secure: shouldUseSecureCookies(request),
      sameSite: "Lax",
      ...(domain ? { domain } : null),
    }),
  );
}

export async function readSealedAuthSession(
  request: Request,
  env: EdgeEnv,
  nowMs = Date.now(),
): Promise<UnsealSessionResult> {
  const name = resolveCookieName(request, "session");
  const raw = getCookie(request, name);
  if (!raw) return { status: "missing" };
  let decoded = raw;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return { status: "legacy_or_invalid" };
  }
  return await unsealAuthSession(decoded, env, nowMs);
}

// Each tab gets its own signed flow. A shared cookie (including a shared
// list of flows) loses updates when two start responses arrive together.
const FLOW_PATH = "/api/auth";
const MAX_PENDING_FLOWS = 4;
const FLOW_STATE = /^[A-Za-z0-9_-]{1,64}$/;

function pendingFlowNames(request: Request): string[] {
  const prefix = resolveCookieName(request, "flow") + ".";
  return (request.headers.get("cookie") ?? "").split(/;\s*/)
    .map(pair => pair.split("=", 1)[0]!)
    .filter(name => name.startsWith(prefix) && FLOW_STATE.test(name.slice(prefix.length)));
}

function clearFlow(headers: Headers, request: Request, env: EdgeEnv, name: string): void {
  const domain = resolveCookieDomain(request, env);
  headers.append("Set-Cookie", serializeCookie(name, "", {
    path: name === resolveCookieName(request, "flow") ? "/" : FLOW_PATH,
    maxAge: 0, httpOnly: true, secure: shouldUseSecureCookies(request), sameSite: "Lax",
    ...(domain ? { domain } : null),
  }));
}

export async function appendAuthFlowCookie(
  headers: Headers,
  request: Request,
  payload: Partial<PendingAuthFlow>,
  env: EdgeEnv,
): Promise<void> {
  const state = String(payload.state ?? "").trim();
  if (!FLOW_STATE.test(state)) throw new Error("invalid_auth_flow_state");
  const name = resolveCookieName(request, "flow") + "." + state;
  const domain = resolveCookieDomain(request, env);
  const signed = await signValue(
    JSON.stringify({
      attempt: payload.attempt,
      method: payload.method,
      state,
      codeVerifier: String(payload.codeVerifier ?? "").trim(),
      redirectTo: String(payload.redirectTo ?? "").trim(),
      returnTo: normalizeReturnToPath(payload.returnTo),
      createdAtMs: typeof payload.createdAtMs === "number" ? payload.createdAtMs : Date.now(),
    }),
    env,
  );
  // Same-path cookies arrive oldest first in mainstream browsers. Retire
  // abandoned attempts on the next start, never on an unrelated callback.
  const previous = pendingFlowNames(request);
  for (const stale of previous.slice(0, Math.max(0, previous.length + 1 - MAX_PENDING_FLOWS))) {
    clearFlow(headers, request, env, stale);
  }
  headers.append(
    "Set-Cookie",
    serializeCookie(name, encodeURIComponent(signed), {
      path: FLOW_PATH,
      maxAge: Math.ceil(AUTH_FLOW_TTL_MS / 1000),
      httpOnly: true,
      secure: shouldUseSecureCookies(request),
      sameSite: "Lax",
      ...(domain ? { domain } : null),
    }),
  );
}

export function appendClearAuthFlowCookie(
  headers: Headers,
  request: Request,
  env: EdgeEnv,
  state: string,
): void {
  const base = resolveCookieName(request, "flow");
  const name = base + "." + state;
  if (FLOW_STATE.test(state) && getCookie(request, name)) clearFlow(headers, request, env, name);
  else if (getCookie(request, base)) clearFlow(headers, request, env, base);
}

export function appendClearAllAuthFlows(headers: Headers, request: Request, env: EdgeEnv): void {
  clearFlow(headers, request, env, resolveCookieName(request, "flow"));
  for (const name of pendingFlowNames(request)) clearFlow(headers, request, env, name);
}

export async function readVerifiedAuthFlow(
  request: Request,
  env: EdgeEnv,
  nowMs = Date.now(),
): Promise<PendingAuthFlow | null> {
  const base = resolveCookieName(request, "flow");
  const requested = new URL(request.url).searchParams.get("state") ?? "";
  // Accept an in-flight legacy sign-in during rollout. The callback must
  // still match the signed state before using its destination or verifier.
  const rawValue = (FLOW_STATE.test(requested) ? getCookie(request, base + "." + requested) : null)
    ?? getCookie(request, base);
  if (!rawValue) return null;
  let decoded = rawValue;
  try {
    decoded = decodeURIComponent(rawValue);
  } catch {
    return null;
  }
  const parsed = await verifySignedValue(decoded, env);
  if (!parsed) return null;
  const createdAtMs = Number(parsed.createdAtMs ?? 0);
  if (!Number.isFinite(createdAtMs) || createdAtMs <= 0) return null;
  if (nowMs - createdAtMs > AUTH_FLOW_TTL_MS) return null;
  const state = String(parsed.state ?? "").trim();
  const codeVerifier = String(parsed.codeVerifier ?? "").trim();
  const redirectTo = String(parsed.redirectTo ?? "").trim();
  if (!state || !codeVerifier || !redirectTo || !timingSafeStringEquals(requested, state)) return null;
  return {
    attempt: typeof parsed.attempt === "string" ? parsed.attempt : undefined,
    method: readSignInMethod(parsed.method),
    state,
    codeVerifier,
    redirectTo,
    returnTo: normalizeReturnToPath(parsed.returnTo),
    createdAtMs,
  };
}
