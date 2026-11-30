import { timingSafeStringEquals } from "./cookies";
import { readEnv, type EdgeEnv } from "./env";

const USER_AGENT = "Polynet Community Source Ingestion/1.0";
// Cloudflare Workers disallow outbound fetch() to raw IP literals (e.g. 1.1.1.1);
// use Cloudflare's hostname-based DoH endpoint.
const DOH_ENDPOINT = "https://cloudflare-dns.com/dns-query";
const MAX_REQUEST_BODY_BYTES = 24_000;
const DEFAULT_MAX_BYTES = 2_500_000;
const DEFAULT_MAX_CHARS = 50_000;
const DEFAULT_TIMEOUT_MS = 8_000;
const DEFAULT_MAX_REDIRECTS = 3;
const HARD_MAX_BYTES = 2_500_000;
const HARD_MAX_CHARS = 50_000;
const HARD_TIMEOUT_MS = 8_000;
const HARD_MAX_REDIRECTS = 3;
const DENIED_HOSTNAMES = new Set(["localhost", "metadata.google.internal"]);
const DENIED_HOSTNAME_SUFFIXES = [
  ".localhost",
  ".local",
  ".internal",
  ".home",
  ".lan",
  ".corp",
  ".arpa",
  ".test",
  ".invalid",
  ".example",
];

const decoder = new TextDecoder();

class SourceFetchError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, status = 400, message = code) {
    super(message);
    this.name = "SourceFetchError";
    this.code = code;
    this.status = status;
  }
}

function jsonResponse(status: number, payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

function requireBearerSecret(request: Request, env: EdgeEnv): void {
  const secret = readEnv(env, "ARX_SOURCE_URL_FETCHER_SECRET");
  if (!secret) {
    throw new SourceFetchError(
      "source_url_fetcher_secret_not_configured",
      503,
      "Source URL fetcher secret is not configured.",
    );
  }
  const authorization = (request.headers.get("authorization") ?? "").trim();
  const prefix = "Bearer ";
  if (!authorization.startsWith(prefix)) {
    throw new SourceFetchError("source_url_fetcher_unauthorized", 401, "Missing bearer token.");
  }
  const token = authorization.slice(prefix.length).trim();
  if (!token || !timingSafeStringEquals(token, secret)) {
    throw new SourceFetchError("source_url_fetcher_unauthorized", 401, "Invalid bearer token.");
  }
}

async function readJsonBody(request: Request): Promise<Record<string, unknown>> {
  const contentLengthHeader = request.headers.get("content-length");
  if (contentLengthHeader !== null) {
    const contentLength = Number(contentLengthHeader);
    if (Number.isFinite(contentLength) && contentLength > MAX_REQUEST_BODY_BYTES) {
      throw new SourceFetchError(
        "source_url_fetcher_request_too_large",
        413,
        "Request body is too large.",
      );
    }
  }
  const bytes = await readBoundedBytes(
    request.body,
    MAX_REQUEST_BODY_BYTES,
    () =>
      new SourceFetchError(
        "source_url_fetcher_request_too_large",
        413,
        "Request body is too large.",
      ),
  );
  const raw = decoder.decode(bytes);
  try {
    const parsed: unknown = JSON.parse(raw || "{}");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("bad_body");
    }
    return parsed as Record<string, unknown>;
  } catch {
    throw new SourceFetchError("source_url_fetcher_invalid_json", 400, "Request body must be JSON.");
  }
}

async function readBoundedBytes(
  stream: ReadableStream<Uint8Array> | null,
  maxBytes: number,
  onTooLarge: () => Error,
): Promise<Uint8Array> {
  if (!stream) return new Uint8Array(0);
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw onTooLarge();
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function readString(value: unknown, maxLength: number): string {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  return trimmed.length <= maxLength ? trimmed : trimmed.slice(0, maxLength);
}

function readPositiveInt(value: unknown, fallback: number, max: number): number {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return fallback;
  return Math.max(1, Math.min(Math.floor(numeric), max));
}

function normalizeHostname(rawHostname: string): string {
  let hostname = String(rawHostname ?? "").trim().toLowerCase();
  if (hostname.startsWith("[") && hostname.endsWith("]")) hostname = hostname.slice(1, -1);
  hostname = hostname.replace(/\.+$/, "");
  return hostname;
}

function ipv4ToNumber(value: string): number | null {
  const parts = value.split(".");
  if (parts.length !== 4) return null;
  let result = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    if (part.length > 1 && part.startsWith("0")) return null;
    const num = Number(part);
    if (!Number.isInteger(num) || num < 0 || num > 255) return null;
    result = ((result << 8) + num) >>> 0;
  }
  return result;
}

export function isLiteralIpv4(value: string): boolean {
  return ipv4ToNumber(value) !== null;
}

function isIpv4InRange(value: string, base: string, prefixLength: number): boolean {
  const addressNumber = ipv4ToNumber(value);
  const baseNumber = ipv4ToNumber(base);
  if (addressNumber === null || baseNumber === null) return false;
  const mask = prefixLength === 0 ? 0 : (0xffffffff << (32 - prefixLength)) >>> 0;
  return (addressNumber & mask) === (baseNumber & mask);
}

export function isPrivateOrReservedIpv4(value: string): boolean {
  return (
    isIpv4InRange(value, "0.0.0.0", 8) ||
    isIpv4InRange(value, "10.0.0.0", 8) ||
    isIpv4InRange(value, "100.64.0.0", 10) ||
    isIpv4InRange(value, "127.0.0.0", 8) ||
    isIpv4InRange(value, "169.254.0.0", 16) ||
    isIpv4InRange(value, "172.16.0.0", 12) ||
    isIpv4InRange(value, "192.0.0.0", 24) ||
    isIpv4InRange(value, "192.0.2.0", 24) ||
    isIpv4InRange(value, "192.168.0.0", 16) ||
    isIpv4InRange(value, "198.18.0.0", 15) ||
    isIpv4InRange(value, "198.51.100.0", 24) ||
    isIpv4InRange(value, "203.0.113.0", 24) ||
    isIpv4InRange(value, "224.0.0.0", 4) ||
    isIpv4InRange(value, "240.0.0.0", 4) ||
    value === "255.255.255.255"
  );
}

function parseIpv6Bytes(rawValue: string): Uint8Array | null {
  let value = rawValue.trim().toLowerCase();
  if (value.startsWith("[") && value.endsWith("]")) value = value.slice(1, -1);
  const zoneIndex = value.indexOf("%");
  if (zoneIndex !== -1) value = value.slice(0, zoneIndex);
  if (!value || !value.includes(":")) return null;

  // Handle embedded trailing IPv4 (e.g., ::ffff:127.0.0.1)
  const lastColon = value.lastIndexOf(":");
  const tail = value.slice(lastColon + 1);
  if (tail.includes(".")) {
    const v4 = ipv4ToNumber(tail);
    if (v4 === null) return null;
    const hi = ((v4 >>> 16) & 0xffff).toString(16);
    const lo = (v4 & 0xffff).toString(16);
    value = `${value.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const doubleColonParts = value.split("::");
  if (doubleColonParts.length > 2) return null;

  const parseGroups = (part: string): number[] | null => {
    if (!part) return [];
    const tokens = part.split(":");
    const groups: number[] = [];
    for (const token of tokens) {
      if (!/^[0-9a-f]{1,4}$/.test(token)) return null;
      groups.push(Number.parseInt(token, 16));
    }
    return groups;
  };

  let groups: number[];
  if (doubleColonParts.length === 2) {
    const left = parseGroups(doubleColonParts[0] ?? "");
    const right = parseGroups(doubleColonParts[1] ?? "");
    if (!left || !right) return null;
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    groups = [...left, ...new Array<number>(missing).fill(0), ...right];
  } else {
    const parsed = parseGroups(doubleColonParts[0] ?? "");
    if (!parsed || parsed.length !== 8) return null;
    groups = parsed;
  }

  const bytes = new Uint8Array(16);
  for (let i = 0; i < 8; i += 1) {
    const g = groups[i] ?? 0;
    bytes[i * 2] = (g >>> 8) & 0xff;
    bytes[i * 2 + 1] = g & 0xff;
  }
  return bytes;
}

export function isLiteralIpv6(value: string): boolean {
  return parseIpv6Bytes(value) !== null;
}

export function isPrivateOrReservedIpv6(value: string): boolean {
  const b = parseIpv6Bytes(value);
  if (!b) return true;

  const allZeroPrefix12 = b.subarray(0, 12).every((x) => x === 0);
  // :: and ::1 and deprecated IPv4-compatible ::/96
  if (allZeroPrefix12) return true;

  // IPv4-mapped ::ffff:0:0/96
  const isIpv4Mapped =
    b.subarray(0, 10).every((x) => x === 0) && b[10] === 0xff && b[11] === 0xff;
  if (isIpv4Mapped) {
    return isPrivateOrReservedIpv4(`${b[12]}.${b[13]}.${b[14]}.${b[15]}`);
  }

  // NAT64 well-known prefix 64:ff9b::/96
  const isNat64 =
    b[0] === 0x00 &&
    b[1] === 0x64 &&
    b[2] === 0xff &&
    b[3] === 0x9b &&
    b.subarray(4, 12).every((x) => x === 0);
  if (isNat64) {
    return isPrivateOrReservedIpv4(`${b[12]}.${b[13]}.${b[14]}.${b[15]}`);
  }

  // ULA fc00::/7
  if (((b[0] ?? 0) & 0xfe) === 0xfc) return true;
  // Link-local fe80::/10
  if (b[0] === 0xfe && ((b[1] ?? 0) & 0xc0) === 0x80) return true;
  // Deprecated site-local fec0::/10
  if (b[0] === 0xfe && ((b[1] ?? 0) & 0xc0) === 0xc0) return true;
  // Multicast ff00::/8
  if (b[0] === 0xff) return true;
  // Documentation 2001:db8::/32
  if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0x0d && b[3] === 0xb8) return true;
  // Discard-only 100::/64
  if (b[0] === 0x01 && b.subarray(1, 8).every((x) => x === 0)) return true;

  return false;
}

export function isPrivateOrReservedIp(address: string): boolean {
  if (isLiteralIpv4(address)) return isPrivateOrReservedIpv4(address);
  if (isLiteralIpv6(address)) return isPrivateOrReservedIpv6(address);
  return true;
}

function hasEmbeddedPrivateIpv4(hostname: string): boolean {
  const matches = hostname.match(/\d{1,3}(?:\.\d{1,3}){3}/g) ?? [];
  return matches.some((candidate) => isLiteralIpv4(candidate) && isPrivateOrReservedIpv4(candidate));
}

export function requireSafeSourceUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(String(rawUrl ?? ""));
  } catch {
    throw new SourceFetchError("community_source_url_invalid", 400, "Source URL is invalid.");
  }
  if (parsed.protocol !== "https:") {
    throw new SourceFetchError(
      "community_source_url_https_required",
      400,
      "Source URL must use HTTPS.",
    );
  }
  if (parsed.username || parsed.password) {
    throw new SourceFetchError(
      "community_source_url_credentials_not_supported",
      400,
      "Source URL credentials are not supported.",
    );
  }
  if (parsed.hash) parsed.hash = "";
  if (parsed.port && parsed.port !== "443") {
    throw new SourceFetchError(
      "community_source_url_port_not_supported",
      400,
      "Source URL custom ports are not supported.",
    );
  }
  const hostname = normalizeHostname(parsed.hostname);
  if (!hostname) {
    throw new SourceFetchError("community_source_url_invalid", 400, "Source URL host is missing.");
  }
  if (
    DENIED_HOSTNAMES.has(hostname) ||
    DENIED_HOSTNAME_SUFFIXES.some((suffix) => hostname.endsWith(suffix)) ||
    isLiteralIpv4(hostname) ||
    isLiteralIpv6(hostname) ||
    hasEmbeddedPrivateIpv4(hostname)
  ) {
    throw new SourceFetchError(
      "community_source_url_hostname_denied",
      403,
      "Source URL host is denied.",
    );
  }
  parsed.hostname = hostname;
  return parsed;
}

interface DohAnswer {
  type?: number;
  data?: string;
}

interface DohJsonResponse {
  Status?: number;
  Answer?: DohAnswer[];
}

async function queryDohRecord(
  hostname: string,
  recordType: "A" | "AAAA",
  signal: AbortSignal,
): Promise<{ ok: boolean; addresses: string[] }> {
  const url = `${DOH_ENDPOINT}?name=${encodeURIComponent(hostname)}&type=${recordType}`;
  try {
    const response = await fetch(url, {
      method: "GET",
      headers: {
        Accept: "application/dns-json",
      },
      signal,
    });
    if (!response.ok) return { ok: false, addresses: [] };
    const payload = (await response.json()) as DohJsonResponse;
    if (typeof payload.Status === "number" && payload.Status !== 0) {
      return { ok: false, addresses: [] };
    }
    const expectedType = recordType === "A" ? 1 : 28;
    const addresses = (payload.Answer ?? [])
      .filter((entry) => entry?.type === expectedType && typeof entry?.data === "string")
      .map((entry) => String(entry.data).trim())
      .filter(Boolean);
    return { ok: true, addresses };
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") {
      throw new SourceFetchError("community_source_url_timeout", 504, "Source URL request timed out.");
    }
    return { ok: false, addresses: [] };
  }
}

async function assertHostnameResolvesPublicOnly(
  hostname: string,
  signal: AbortSignal,
): Promise<void> {
  const [aResult, aaaaResult] = await Promise.all([
    queryDohRecord(hostname, "A", signal),
    queryDohRecord(hostname, "AAAA", signal),
  ]);
  if (!aResult.ok && !aaaaResult.ok) {
    throw new SourceFetchError(
      "community_source_url_dns_lookup_failed",
      502,
      "Source URL DNS lookup failed.",
    );
  }
  const allAddresses = [...aResult.addresses, ...aaaaResult.addresses];
  if (allAddresses.length === 0) {
    throw new SourceFetchError(
      "community_source_url_dns_lookup_failed",
      502,
      "Source URL DNS lookup returned no addresses.",
    );
  }
  if (allAddresses.some((address) => isPrivateOrReservedIp(address))) {
    throw new SourceFetchError(
      "community_source_url_private_address_denied",
      403,
      "Source URL resolved to a denied address.",
    );
  }
}

function isPdfUrl(url: URL): boolean {
  return url.pathname.toLowerCase().endsWith(".pdf");
}

function normalizeContentType(value: string | null): string {
  return String(value ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
}

function isReadableContentType(contentType: string): boolean {
  if (!contentType) return true;
  return (
    contentType.startsWith("text/") ||
    contentType.includes("application/json") ||
    contentType.includes("application/xml") ||
    contentType.includes("xml")
  );
}

interface FetchSourceOptions {
  maxBytes: number;
  maxChars: number;
  timeoutMs: number;
  maxRedirects: number;
  accept: string;
}

type RequestOnceResult =
  | { redirectUrl: string }
  | { redirectUrl?: undefined; finalUrl: string; contentType: string; rawText: string };

async function requestOnce(
  parsedUrl: URL,
  options: FetchSourceOptions,
): Promise<RequestOnceResult> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs);
  try {
    await assertHostnameResolvesPublicOnly(parsedUrl.hostname, controller.signal);

    let response: Response;
    try {
      response = await fetch(parsedUrl.toString(), {
        method: "GET",
        redirect: "manual",
        headers: {
          "User-Agent": USER_AGENT,
          Accept: options.accept,
          "Accept-Encoding": "identity",
        },
        signal: controller.signal,
      });
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") {
        throw new SourceFetchError(
          "community_source_url_timeout",
          504,
          "Source URL request timed out.",
        );
      }
      throw new SourceFetchError(
        "community_source_url_fetch_failed_0",
        502,
        "Source URL fetch failed.",
      );
    }

    const status = response.status;
    const location = response.headers.get("location");
    if (status >= 300 && status < 400 && location) {
      await response.body?.cancel().catch(() => undefined);
      return { redirectUrl: location };
    }

    if (status < 200 || status >= 300) {
      await response.body?.cancel().catch(() => undefined);
      throw new SourceFetchError(
        `community_source_url_fetch_failed_${status || 0}`,
        502,
        "Source URL fetch failed.",
      );
    }

    const contentType = normalizeContentType(response.headers.get("content-type"));
    if (contentType.includes("application/pdf") || isPdfUrl(parsedUrl)) {
      await response.body?.cancel().catch(() => undefined);
      throw new SourceFetchError(
        "community_source_pdf_ingestion_not_supported",
        415,
        "PDF source ingestion is not supported.",
      );
    }
    if (!isReadableContentType(contentType)) {
      await response.body?.cancel().catch(() => undefined);
      throw new SourceFetchError(
        "community_source_url_content_type_not_supported",
        415,
        "Source URL content type is not supported.",
      );
    }

    const contentLengthHeader = response.headers.get("content-length");
    if (contentLengthHeader !== null) {
      const contentLength = Number(contentLengthHeader);
      if (Number.isFinite(contentLength) && contentLength > options.maxBytes) {
        await response.body?.cancel().catch(() => undefined);
        throw new SourceFetchError(
          "community_source_url_too_large",
          413,
          "Source URL response is too large.",
        );
      }
    }

    let bytes: Uint8Array;
    try {
      bytes = await readBoundedBytes(
        response.body,
        options.maxBytes,
        () =>
          new SourceFetchError(
            "community_source_url_too_large",
            413,
            "Source URL response is too large.",
          ),
      );
    } catch (error) {
      if (error instanceof SourceFetchError) throw error;
      if (error instanceof Error && error.name === "AbortError") {
        throw new SourceFetchError(
          "community_source_url_timeout",
          504,
          "Source URL request timed out.",
        );
      }
      throw new SourceFetchError(
        "community_source_url_fetch_failed_0",
        502,
        "Source URL fetch failed.",
      );
    }

    return {
      finalUrl: parsedUrl.toString(),
      contentType: contentType || "text/plain",
      rawText: decoder.decode(bytes),
    };
  } finally {
    clearTimeout(timeout);
  }
}

async function fetchSourceUrl(
  rawUrl: string,
  options: FetchSourceOptions,
): Promise<{ finalUrl: string; contentType: string; rawText: string }> {
  let currentUrl = requireSafeSourceUrl(rawUrl);
  for (let redirectCount = 0; redirectCount <= options.maxRedirects; redirectCount += 1) {
    const result = await requestOnce(currentUrl, options);
    if ("finalUrl" in result) return result;
    if (redirectCount >= options.maxRedirects) {
      throw new SourceFetchError(
        "community_source_url_too_many_redirects",
        400,
        "Source URL redirected too many times.",
      );
    }
    const nextUrl = new URL(result.redirectUrl, currentUrl);
    currentUrl = requireSafeSourceUrl(nextUrl.toString());
  }
  throw new SourceFetchError(
    "community_source_url_too_many_redirects",
    400,
    "Source URL redirected too many times.",
  );
}

function decodeBasicHtmlEntities(raw: string): string {
  const named: Record<string, string> = {
    amp: "&",
    gt: ">",
    lt: "<",
    quot: '"',
    apos: "'",
    nbsp: " ",
  };
  return String(raw).replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (_match, entity: string) => {
    const lower = String(entity).toLowerCase();
    if (lower.startsWith("#x")) {
      const value = Number.parseInt(lower.slice(2), 16);
      return Number.isFinite(value) &&
        value >= 0 &&
        value <= 0x10ffff &&
        !(value >= 0xd800 && value <= 0xdfff)
        ? String.fromCodePoint(value)
        : " ";
    }
    if (lower.startsWith("#")) {
      const value = Number.parseInt(lower.slice(1), 10);
      return Number.isFinite(value) &&
        value >= 0 &&
        value <= 0x10ffff &&
        !(value >= 0xd800 && value <= 0xdfff)
        ? String.fromCodePoint(value)
        : " ";
    }
    return named[lower] ?? " ";
  });
}

function normalizeExtractedText(raw: string, maxChars: number): string {
  const value = String(raw ?? "")
    .replace(/\r/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
    .filter(Boolean)
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (value.length <= maxChars) return value;
  return `${value.slice(0, Math.max(0, maxChars - 3)).trimEnd()}...`;
}

function extractTitleFromHtml(html: string): string | null {
  const match = String(html).match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = decodeBasicHtmlEntities(String(match?.[1] ?? "").replace(/<[^>]+>/g, " "));
  return title.replace(/\s+/g, " ").trim() || null;
}

function extractMetaContent(html: string, keys: string[]): string | null {
  const metas = String(html).match(/<meta\b[^>]*>/gi) ?? [];
  for (const tag of metas) {
    const propMatch = tag.match(/\b(?:property|name)\s*=\s*["']([^"']+)["']/i);
    const prop = propMatch?.[1] ? propMatch[1].toLowerCase() : "";
    if (!prop || !keys.includes(prop)) continue;
    const contentMatch = tag.match(/\bcontent\s*=\s*["']([\s\S]*?)["']/i);
    const content = contentMatch?.[1]
      ? decodeBasicHtmlEntities(contentMatch[1]).replace(/\s+/g, " ").trim()
      : "";
    if (content) return content;
  }
  return null;
}

function extractOpenGraph(html: string, finalUrl: string) {
  const ogTitle = extractMetaContent(html, ["og:title", "twitter:title"]) || extractTitleFromHtml(html);
  const ogDescription = extractMetaContent(html, [
    "og:description",
    "twitter:description",
    "description",
  ]);
  let ogImage = extractMetaContent(html, [
    "og:image",
    "og:image:url",
    "og:image:secure_url",
    "twitter:image",
    "twitter:image:src",
  ]);
  const ogImageAlt = extractMetaContent(html, ["og:image:alt", "twitter:image:alt"]);
  if (ogImage) {
    try {
      ogImage = new URL(ogImage, finalUrl).toString();
    } catch {
      ogImage = null;
    }
  }
  return {
    og_title: ogTitle,
    og_description: ogDescription,
    og_image: ogImage,
    og_image_alt: ogImageAlt,
  };
}

function extractReadableTextFromHtml(html: string, maxChars: number) {
  const title = extractTitleFromHtml(html);
  const withoutScripts = String(html)
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<svg[\s\S]*?<\/svg>/gi, " ")
    .replace(/<head[\s\S]*?<\/head>/gi, " ");
  const blockSeparated = withoutScripts
    .replace(
      /<\/(?:p|div|section|article|header|footer|main|aside|li|ul|ol|h[1-6]|tr|table|blockquote)>/gi,
      "\n",
    )
    .replace(/<br\s*\/?>/gi, "\n");
  const text = normalizeExtractedText(
    decodeBasicHtmlEntities(blockSeparated.replace(/<[^>]+>/g, " ")),
    maxChars,
  );
  return {
    title,
    text: normalizeExtractedText([title, text].filter(Boolean).join("\n\n"), maxChars),
  };
}

function extractReadableText(raw: string, contentType: string, maxChars: number) {
  const lowerContentType = normalizeContentType(contentType);
  if (
    lowerContentType.includes("text/html") ||
    /<html[\s>]/i.test(raw) ||
    /<body[\s>]/i.test(raw)
  ) {
    return extractReadableTextFromHtml(raw, maxChars);
  }
  if (lowerContentType.includes("application/json")) {
    try {
      return {
        title: null,
        text: normalizeExtractedText(JSON.stringify(JSON.parse(raw), null, 2), maxChars),
      };
    } catch {
      return { title: null, text: normalizeExtractedText(raw, maxChars) };
    }
  }
  return { title: null, text: normalizeExtractedText(raw, maxChars) };
}

export async function handleSourceUrlFetch(request: Request, env: EdgeEnv): Promise<Response> {
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204 });
  }
  if (request.method !== "POST") {
    return jsonResponse(405, {
      ok: false,
      error_code: "method_not_allowed",
      error_message: "Method not allowed.",
    });
  }

  try {
    requireBearerSecret(request, env);
    const payload = await readJsonBody(request);
    const url = readString(payload.url, 2_000);
    if (!url) {
      throw new SourceFetchError("community_source_url_required", 400, "Source URL is required.");
    }
    const options: FetchSourceOptions = {
      maxBytes: readPositiveInt(payload.max_bytes, DEFAULT_MAX_BYTES, HARD_MAX_BYTES),
      maxChars: readPositiveInt(payload.max_chars, DEFAULT_MAX_CHARS, HARD_MAX_CHARS),
      timeoutMs: readPositiveInt(payload.timeout_ms, DEFAULT_TIMEOUT_MS, HARD_TIMEOUT_MS),
      maxRedirects: readPositiveInt(payload.max_redirects, DEFAULT_MAX_REDIRECTS, HARD_MAX_REDIRECTS),
      accept:
        readString(payload.accept, 500) ||
        "text/html,text/plain,text/markdown,application/json,application/xml,text/xml,*/*;q=0.5",
    };
    const fetched = await fetchSourceUrl(url, options);
    const extracted = extractReadableText(fetched.rawText, fetched.contentType, options.maxChars);
    if (!extracted.text) {
      throw new SourceFetchError(
        "community_source_url_no_readable_content",
        422,
        "Source URL did not contain readable text.",
      );
    }
    const isHtml =
      normalizeContentType(fetched.contentType).includes("text/html") ||
      /<html[\s>]/i.test(fetched.rawText) ||
      /<head[\s>]/i.test(fetched.rawText);
    const openGraph = isHtml
      ? extractOpenGraph(fetched.rawText, fetched.finalUrl)
      : { og_title: null, og_description: null, og_image: null, og_image_alt: null };
    return jsonResponse(200, {
      ok: true,
      final_url: fetched.finalUrl,
      content_type: fetched.contentType,
      title: extracted.title,
      text: extracted.text,
      ...openGraph,
    });
  } catch (error) {
    const isKnown = error instanceof SourceFetchError;
    return jsonResponse(isKnown ? error.status : 500, {
      ok: false,
      error_code: isKnown ? error.code : "source_url_fetcher_unavailable",
      error_message: isKnown ? error.message : "Source URL fetcher failed.",
    });
  }
}
