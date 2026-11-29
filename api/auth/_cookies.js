import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto";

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
const SEALED_SESSION_AAD = Buffer.from("polynet:auth_session:v2", "utf8");
const SEALED_SESSION_HKDF_SALT = Buffer.from("polynet-auth-session-v2", "utf8");
const SEALED_SESSION_HKDF_INFO = Buffer.from("aes-256-gcm-key", "utf8");
const AUTH_FLOW_HKDF_SALT = Buffer.from("polynet-auth-flow-v2", "utf8");
const AUTH_FLOW_HKDF_INFO = Buffer.from("hmac-sha256-key", "utf8");
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;

let cachedKeySecret = "";
let cachedSealKey = null;
let cachedFlowHmacKey = null;

function readEnv(name) {
  return String(process.env?.[name] ?? "").trim();
}

function readForwardedProto(req) {
  const raw = String(req.headers["x-forwarded-proto"] ?? "");
  return raw.split(",")[0].trim().toLowerCase();
}

function normalizeHost(host) {
  return String(host ?? "").trim().toLowerCase().replace(/:\d+$/, "");
}

function shouldUseSecureCookies(req) {
  const proto = readForwardedProto(req);
  if (proto === "https") return true;
  const host = normalizeHost(req.headers.host);
  return host !== "localhost" && host !== "127.0.0.1";
}

function resolveCookieName(req, kind) {
  const secure = shouldUseSecureCookies(req);
  if (kind === "session") {
    return secure ? AUTH_SESSION_COOKIE_NAME_SECURE : AUTH_SESSION_COOKIE_NAME_LOCAL;
  }
  return secure ? AUTH_FLOW_COOKIE_NAME_SECURE : AUTH_FLOW_COOKIE_NAME_LOCAL;
}

function resolveCookieDomain(req) {
  const configured = readEnv("ARX_AUTH_SESSION_COOKIE_DOMAIN").replace(/^\./, "");
  if (!configured) return null;
  const host = normalizeHost(req.headers.host);
  if (!host || host === "localhost" || host === "127.0.0.1") return null;
  return host === configured || host.endsWith(`.${configured}`) ? configured : null;
}

function resolveSessionMaxAgeSeconds() {
  const raw = readEnv("ARX_AUTH_SESSION_COOKIE_MAX_AGE_SECONDS");
  if (!raw) return DEFAULT_SESSION_COOKIE_MAX_AGE_SECONDS;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0
    ? Math.floor(parsed)
    : DEFAULT_SESSION_COOKIE_MAX_AGE_SECONDS;
}

function serializeCookie(name, value, options = {}) {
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

function appendSetCookie(res, value) {
  const existing = res.getHeader("Set-Cookie");
  if (!existing) {
    res.setHeader("Set-Cookie", value);
    return;
  }
  if (Array.isArray(existing)) {
    res.setHeader("Set-Cookie", [...existing, value]);
    return;
  }
  res.setHeader("Set-Cookie", [existing, value]);
}

function getCookie(req, name) {
  const raw = String(req.headers.cookie ?? "");
  if (!raw) return null;
  for (const entry of raw.split(/;\s*/)) {
    const [cookieName, ...rest] = entry.split("=");
    if (cookieName === name) return rest.join("=") || null;
  }
  return null;
}

function encodeBase64Url(value) {
  return Buffer.from(value)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function decodeBase64UrlStrict(value) {
  const raw = String(value ?? "").trim();
  if (!raw || !BASE64URL_RE.test(raw)) return null;
  const normalized = raw.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized.padEnd(normalized.length + ((4 - (normalized.length % 4)) % 4), "=");
  return Buffer.from(padded, "base64");
}

function deriveKeys() {
  const secret = readEnv("ARX_AUTH_BRIDGE_SECRET");
  if (!secret) return null;
  if (cachedSealKey && cachedFlowHmacKey && cachedKeySecret === secret) {
    return { sealKey: cachedSealKey, flowHmacKey: cachedFlowHmacKey };
  }
  const ikm = Buffer.from(secret, "utf8");
  const sealKey = Buffer.from(
    hkdfSync("sha256", ikm, SEALED_SESSION_HKDF_SALT, SEALED_SESSION_HKDF_INFO, 32),
  );
  const flowHmacKey = Buffer.from(
    hkdfSync("sha256", ikm, AUTH_FLOW_HKDF_SALT, AUTH_FLOW_HKDF_INFO, 32),
  );
  cachedKeySecret = secret;
  cachedSealKey = sealKey;
  cachedFlowHmacKey = flowHmacKey;
  return { sealKey, flowHmacKey };
}

function requireDerivedKeys() {
  const keys = deriveKeys();
  if (!keys) throw new Error("Missing ARX_AUTH_BRIDGE_SECRET.");
  return keys;
}

export function timingSafeStringEquals(left, right) {
  const a = Buffer.from(String(left ?? ""), "utf8");
  const b = Buffer.from(String(right ?? ""), "utf8");
  if (a.length !== b.length || a.length === 0) return false;
  return timingSafeEqual(a, b);
}

function signValue(rawPayload) {
  const { flowHmacKey } = requireDerivedKeys();
  const payloadBuffer = Buffer.from(rawPayload, "utf8");
  const signature = createHmac("sha256", flowHmacKey).update(payloadBuffer).digest();
  return `${encodeBase64Url(payloadBuffer)}.${encodeBase64Url(signature)}`;
}

function verifySignedValue(rawToken) {
  const { flowHmacKey } = requireDerivedKeys();
  const token = String(rawToken ?? "").trim();
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const payloadBuffer = decodeBase64UrlStrict(parts[0]);
  const signatureBuffer = decodeBase64UrlStrict(parts[1]);
  if (!payloadBuffer || !signatureBuffer) return null;
  const expected = createHmac("sha256", flowHmacKey).update(payloadBuffer).digest();
  if (signatureBuffer.length !== expected.length) return null;
  if (!timingSafeEqual(signatureBuffer, expected)) return null;
  try {
    return JSON.parse(payloadBuffer.toString("utf8"));
  } catch {
    return null;
  }
}

export function decodeJwtPayloadUnsafe(token) {
  const raw = String(token ?? "").trim();
  if (!raw) return null;
  const parts = raw.split(".");
  if (parts.length < 2) return null;
  const decoded = decodeBase64UrlStrict(parts[1]);
  if (!decoded) return null;
  try {
    const parsed = JSON.parse(decoded.toString("utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function extractJwtSessionId(accessToken) {
  const claims = decodeJwtPayloadUnsafe(accessToken);
  const sid = typeof claims?.sid === "string" ? claims.sid.trim() : "";
  return sid || null;
}

function readTrimmedString(value, maxLen = 0) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return maxLen > 0 && trimmed.length > maxLen ? trimmed.slice(0, maxLen) : trimmed;
}

function readEpochSeconds(value) {
  const numeric = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return null;
  return numeric > 1e12 ? Math.floor(numeric / 1000) : Math.floor(numeric);
}

function extractCompactUser(payload, accessToken, fallbackUser = null) {
  const rawUser = payload?.user && typeof payload.user === "object" ? payload.user : null;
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

export function extractSealedSessionFromProviderPayload(payload, options = {}) {
  const nowMs = typeof options.nowMs === "number" ? options.nowMs : Date.now();
  const nowSec = Math.floor(nowMs / 1000);
  const fallback = options.fallback ?? null;
  const record =
    payload && typeof payload === "object" && !Array.isArray(payload)
      ? payload.session && typeof payload.session === "object"
        ? payload.session
        : payload
      : null;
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

export function toClientSessionPayload(sealed, nowMs = Date.now()) {
  const nowSec = Math.floor(nowMs / 1000);
  return {
    access_token: sealed.at,
    expires_at: sealed.exp,
    expires_in: Math.max(1, sealed.exp - nowSec),
    user: sealed.u,
  };
}

export function sealAuthSession(session) {
  const { sealKey } = requireDerivedKeys();
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", sealKey, iv);
  cipher.setAAD(SEALED_SESSION_AAD);
  const plaintext = Buffer.from(JSON.stringify(session), "utf8");
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${SEALED_SESSION_PREFIX}${encodeBase64Url(iv)}.${encodeBase64Url(tag)}.${encodeBase64Url(ciphertext)}`;
}

export function unsealAuthSession(rawToken, nowMs = Date.now()) {
  const token = String(rawToken ?? "").trim();
  if (!token) return { status: "missing" };
  if (!token.startsWith(SEALED_SESSION_PREFIX)) {
    return { status: "legacy_or_invalid", rawValue: token };
  }
  // Check secret availability OUTSIDE decryption catch so missing secret never
  // looks like an invalid user cookie or wipes valid sessions.
  const keys = deriveKeys();
  if (!keys) return { status: "misconfigured" };

  const parts = token.slice(SEALED_SESSION_PREFIX.length).split(".");
  if (parts.length !== 3) return { status: "legacy_or_invalid" };
  try {
    const iv = decodeBase64UrlStrict(parts[0]);
    const tag = decodeBase64UrlStrict(parts[1]);
    const ciphertext = decodeBase64UrlStrict(parts[2]);
    if (!iv || !tag || !ciphertext || iv.length !== 12 || tag.length !== 16 || ciphertext.length === 0) {
      return { status: "legacy_or_invalid" };
    }
    const decipher = createDecipheriv("aes-256-gcm", keys.sealKey, iv);
    decipher.setAAD(SEALED_SESSION_AAD);
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
    const parsed = JSON.parse(plaintext);
    if (
      !parsed ||
      typeof parsed !== "object" ||
      parsed.v !== SEALED_SESSION_VERSION ||
      typeof parsed.at !== "string" ||
      !parsed.at ||
      typeof parsed.rt !== "string" ||
      !parsed.rt ||
      typeof parsed.exp !== "number" ||
      !Number.isFinite(parsed.exp) ||
      !parsed.u ||
      typeof parsed.u.id !== "string" ||
      !parsed.u.id ||
      typeof parsed.ca !== "number" ||
      typeof parsed.lu !== "number"
    ) {
      return { status: "legacy_or_invalid" };
    }
    if (nowMs - parsed.ca > SESSION_ABSOLUTE_LIFETIME_MS) {
      return { status: "expired", reason: "absolute_expired", session: parsed };
    }
    if (nowMs - parsed.lu > SESSION_IDLE_LIFETIME_MS) {
      return { status: "expired", reason: "idle_expired", session: parsed };
    }
    return { status: "ok", session: parsed };
  } catch {
    return { status: "legacy_or_invalid" };
  }
}

export function getRequestOrigin(req) {
  const proto = readForwardedProto(req) || "https";
  const host = String(req.headers.host ?? "").trim();
  return host ? `${proto}://${host}` : "";
}

// A path on this site only. Browsers read "/\\host" and tabs or newlines inside a
// URL as "//host", so backslashes and control characters are refused too.
export function normalizeReturnToPath(raw) {
  const value = String(raw ?? "").trim();
  if (!value) return DEFAULT_POST_SIGN_IN_PATH;
  if (value.startsWith("//") || /[\\\u0000-\u001f\u007f]/.test(value)) return DEFAULT_POST_SIGN_IN_PATH;
  if (value.startsWith("/")) return value;
  if (value.startsWith("#")) return `${DEFAULT_POST_SIGN_IN_PATH}${value}`;
  return DEFAULT_POST_SIGN_IN_PATH;
}

export function buildRedirectUrl(req, returnTo, params = {}) {
  const origin = getRequestOrigin(req) || "http://localhost";
  let url = new URL(normalizeReturnToPath(returnTo), origin);
  // Belt and braces: never redirect off this site.
  if (url.origin !== new URL(origin).origin) url = new URL(DEFAULT_POST_SIGN_IN_PATH, origin);
  for (const [key, value] of Object.entries(params)) {
    if (value === null || value === undefined || value === "") continue;
    url.searchParams.set(key, String(value));
  }
  return url.toString();
}

export function setSealedAuthSessionCookie(res, req, session) {
  const name = resolveCookieName(req, "session");
  const domain = resolveCookieDomain(req);
  const maxAge = resolveSessionMaxAgeSeconds();
  let sealed = sealAuthSession(session);
  if (Buffer.byteLength(`${name}=${sealed}`, "utf8") > MAX_COOKIE_PAIR_BYTES) {
    // Retry once without optional displayName/email so oversized profile strings
    // never push the cookie over browser 4KB limits.
    const minimal = { ...session, u: { id: session.u.id } };
    sealed = sealAuthSession(minimal);
    if (Buffer.byteLength(`${name}=${sealed}`, "utf8") > MAX_COOKIE_PAIR_BYTES) {
      throw new Error("cookie_size_exceeded");
    }
  }
  appendSetCookie(
    res,
    serializeCookie(name, sealed, {
      maxAge,
      httpOnly: true,
      secure: shouldUseSecureCookies(req),
      sameSite: "Lax",
      ...(domain ? { domain } : null),
    }),
  );
}

export function clearAuthSessionCookie(res, req) {
  const name = resolveCookieName(req, "session");
  const domain = resolveCookieDomain(req);
  appendSetCookie(
    res,
    serializeCookie(name, "", {
      maxAge: 0,
      httpOnly: true,
      secure: shouldUseSecureCookies(req),
      sameSite: "Lax",
      ...(domain ? { domain } : null),
    }),
  );
}

export function readSealedAuthSession(req, nowMs = Date.now()) {
  const name = resolveCookieName(req, "session");
  const raw = getCookie(req, name);
  if (!raw) return { status: "missing" };
  let decoded = raw;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return { status: "legacy_or_invalid" };
  }
  return unsealAuthSession(decoded, nowMs);
}

export function setAuthFlowCookie(res, req, payload) {
  const name = resolveCookieName(req, "flow");
  const domain = resolveCookieDomain(req);
  const signed = signValue(
    JSON.stringify({
      state: String(payload.state ?? "").trim(),
      codeVerifier: String(payload.codeVerifier ?? "").trim(),
      redirectTo: String(payload.redirectTo ?? "").trim(),
      returnTo: normalizeReturnToPath(payload.returnTo),
      createdAtMs: typeof payload.createdAtMs === "number" ? payload.createdAtMs : Date.now(),
    }),
  );
  appendSetCookie(
    res,
    serializeCookie(name, encodeURIComponent(signed), {
      maxAge: Math.ceil(AUTH_FLOW_TTL_MS / 1000),
      httpOnly: true,
      secure: shouldUseSecureCookies(req),
      sameSite: "Lax",
      ...(domain ? { domain } : null),
    }),
  );
}

export function clearAuthFlowCookie(res, req) {
  const name = resolveCookieName(req, "flow");
  const domain = resolveCookieDomain(req);
  appendSetCookie(
    res,
    serializeCookie(name, "", {
      maxAge: 0,
      httpOnly: true,
      secure: shouldUseSecureCookies(req),
      sameSite: "Lax",
      ...(domain ? { domain } : null),
    }),
  );
}

export function readVerifiedAuthFlow(req) {
  const name = resolveCookieName(req, "flow");
  const rawValue = getCookie(req, name);
  if (!rawValue) return null;
  let decoded = rawValue;
  try {
    decoded = decodeURIComponent(rawValue);
  } catch {
    return null;
  }
  const parsed = verifySignedValue(decoded);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const createdAtMs = Number(parsed.createdAtMs ?? 0);
  if (!Number.isFinite(createdAtMs) || createdAtMs <= 0) return null;
  if (Date.now() - createdAtMs > AUTH_FLOW_TTL_MS) return null;
  const state = String(parsed.state ?? "").trim();
  const codeVerifier = String(parsed.codeVerifier ?? "").trim();
  const redirectTo = String(parsed.redirectTo ?? "").trim();
  if (!state || !codeVerifier || !redirectTo) return null;
  return {
    state,
    codeVerifier,
    redirectTo,
    returnTo: normalizeReturnToPath(parsed.returnTo),
    createdAtMs,
  };
}
