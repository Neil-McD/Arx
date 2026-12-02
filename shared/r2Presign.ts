// Pure Web Crypto AWS SigV4 presigned GET URL generator for private Cloudflare
// R2 objects (call recordings). Zero external dependencies; works identically
// in Convex V8 runtime and Node/Vitest.

export type R2RecordingLocation = {
  path: string;
  fileName: string;
  objectKey: string;
};

function sanitizeSegment(raw: string): string {
  return String(raw ?? "")
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 120);
}

export function buildCallRecordingR2Location(params: {
  communityId: string;
  eventId: string;
  occurrenceStartsAt: number;
}): R2RecordingLocation {
  const community = sanitizeSegment(params.communityId) || "community";
  const event = sanitizeSegment(params.eventId) || "event";
  const occ = Math.max(0, Math.floor(Number(params.occurrenceStartsAt) || 0));
  const path = `call-recordings/${community}/${event}/`;
  const fileName = `${occ}.mp4`;
  return {
    path,
    fileName,
    objectKey: `${path}${fileName}`,
  };
}

export function resolveCallRecordingR2Key(params: {
  path?: string | null;
  fileName?: string | null;
  fallbackPath?: string | null;
  fallbackKey: string;
}): string {
  const cleanPath = String(params.path ?? "")
    .trim()
    .replace(/^\/+/, "");
  const cleanFallbackPath = String(params.fallbackPath ?? "")
    .trim()
    .replace(/^\/+/, "");
  const cleanFile = String(params.fileName ?? "")
    .trim()
    .replace(/^\/+/, "");
  if (cleanFile) {
    // If fileName already includes a directory prefix, keep it as-is.
    if (cleanFile.includes("/")) {
      return cleanFile;
    }
    // Cloudflare omits storage_config (including path) from recording.statusUpdate
    // webhooks for security, so fall back to the deterministic upload prefix.
    const effectivePath = cleanPath || cleanFallbackPath;
    if (!effectivePath) return cleanFile;
    const normalizedPrefix = effectivePath.endsWith("/") ? effectivePath : `${effectivePath}/`;
    return cleanFile.startsWith(normalizedPrefix) ? cleanFile : `${normalizedPrefix}${cleanFile}`;
  }
  return params.fallbackKey.replace(/^\/+/, "");
}

function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function encodeR2ObjectKey(key: string): string {
  return key
    .replace(/^\/+/, "")
    .split("/")
    .map((segment) => encodeRfc3986(segment))
    .join("/");
}

function toHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i]!.toString(16).padStart(2, "0");
  }
  return out;
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  );
  return toHex(new Uint8Array(digest));
}

async function hmacSha256(keyBytes: Uint8Array, message: string): Promise<Uint8Array> {
  const key = await globalThis.crypto.subtle.importKey(
    "raw",
    keyBytes.buffer.slice(keyBytes.byteOffset, keyBytes.byteOffset + keyBytes.byteLength) as ArrayBuffer,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await globalThis.crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(message),
  );
  return new Uint8Array(sig);
}

function formatAmzDate(date: Date): { amzDate: string; dateStamp: string } {
  const yyyy = String(date.getUTCFullYear()).padStart(4, "0");
  const mm = String(date.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(date.getUTCDate()).padStart(2, "0");
  const hh = String(date.getUTCHours()).padStart(2, "0");
  const min = String(date.getUTCMinutes()).padStart(2, "0");
  const ss = String(date.getUTCSeconds()).padStart(2, "0");
  const dateStamp = `${yyyy}${mm}${dd}`;
  return { dateStamp, amzDate: `${dateStamp}T${hh}${min}${ss}Z` };
}

export async function signR2PresignedGetUrl(params: {
  accountId: string;
  bucket: string;
  key: string;
  accessKeyId: string;
  secretAccessKey: string;
  expiresSeconds?: number;
  nowDate?: Date;
  region?: string;
}): Promise<{ url: string; expiresAtMs: number }> {
  const accountId = String(params.accountId ?? "").trim();
  const bucket = String(params.bucket ?? "").trim();
  const key = String(params.key ?? "").trim().replace(/^\/+/, "");
  const accessKeyId = String(params.accessKeyId ?? "").trim();
  const secretAccessKey = String(params.secretAccessKey ?? "").trim();
  if (!accountId || !bucket || !key || !accessKeyId || !secretAccessKey) {
    throw new Error("r2_presign_invalid_params");
  }
  if (key.includes("..")) {
    throw new Error("r2_presign_invalid_key");
  }

  const expiresSeconds = Math.max(
    60,
    Math.min(3600, Math.floor(params.expiresSeconds ?? 900)),
  );
  const region = String(params.region ?? "auto").trim() || "auto";
  const nowDate = params.nowDate ?? new Date();
  const { amzDate, dateStamp } = formatAmzDate(nowDate);
  const host = `${accountId}.r2.cloudflarestorage.com`;
  const canonicalUri = `/${encodeRfc3986(bucket)}/${encodeR2ObjectKey(key)}`;
  const credentialScope = `${dateStamp}/${region}/s3/aws4_request`;

  const queryParams: Array<[string, string]> = [
    ["X-Amz-Algorithm", "AWS4-HMAC-SHA256"],
    ["X-Amz-Credential", `${accessKeyId}/${credentialScope}`],
    ["X-Amz-Date", amzDate],
    ["X-Amz-Expires", String(expiresSeconds)],
    ["X-Amz-SignedHeaders", "host"],
  ];
  queryParams.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

  const canonicalQueryString = queryParams
    .map(([k, v]) => `${encodeRfc3986(k)}=${encodeRfc3986(v)}`)
    .join("&");

  const canonicalRequest = [
    "GET",
    canonicalUri,
    canonicalQueryString,
    `host:${host}\n`,
    "host",
    "UNSIGNED-PAYLOAD",
  ].join("\n");

  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    await sha256Hex(canonicalRequest),
  ].join("\n");

  const kDate = await hmacSha256(
    new TextEncoder().encode(`AWS4${secretAccessKey}`),
    dateStamp,
  );
  const kRegion = await hmacSha256(kDate, region);
  const kService = await hmacSha256(kRegion, "s3");
  const kSigning = await hmacSha256(kService, "aws4_request");
  const signature = toHex(await hmacSha256(kSigning, stringToSign));

  const url = `https://${host}${canonicalUri}?${canonicalQueryString}&X-Amz-Signature=${signature}`;
  return {
    url,
    expiresAtMs: nowDate.getTime() + expiresSeconds * 1000,
  };
}
