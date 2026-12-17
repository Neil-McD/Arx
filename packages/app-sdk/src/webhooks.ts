// Standard Webhooks (v1) verification for PolyNet connected-app webhooks.
// Zero dependencies: uses Web Crypto HMAC-SHA256 so it works identically across
// Node 22+, Cloudflare Workers, Vercel Edge, Deno, and Bun.

const encoder = new TextEncoder();

export type PolynetWebhookEvent = {
  type: string;
  data?: Record<string, unknown>;
  occurred_at?: string;
  [key: string]: unknown;
};

export type VerifyPolynetWebhookInput = {
  rawBody: string;
  headers: Headers | Record<string, string | undefined>;
  signingSecret: string;
  /** Maximum allowed timestamp skew in seconds (default 300 = 5 minutes). */
  toleranceSeconds?: number;
  /** Override current timestamp in ms for deterministic unit tests. */
  nowMs?: number;
};

export type VerifyPolynetWebhookResult =
  | {
      ok: true;
      id: string;
      timestamp: number;
      event: PolynetWebhookEvent;
    }
  | {
      ok: false;
      status: 400 | 401;
      error:
        | "invalid_signing_secret"
        | "missing_headers"
        | "invalid_timestamp"
        | "timestamp_out_of_range"
        | "invalid_signature"
        | "invalid_json";
    };

function readHeader(
  headers: Headers | Record<string, string | undefined>,
  name: string,
): string {
  if (typeof Headers !== "undefined" && headers instanceof Headers) {
    return (headers.get(name) ?? "").trim();
  }
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers as Record<string, string | undefined>)) {
    if (key.toLowerCase() === target && typeof value === "string") {
      return value.trim();
    }
  }
  return "";
}

function decodeBase64(value: string): Uint8Array | null {
  const clean = value.trim();
  if (!clean || !/^[A-Za-z0-9+/]+={0,2}$/.test(clean) || clean.length % 4 !== 0) {
    return null;
  }
  try {
    const binary = atob(clean);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

function encodeBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary);
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export async function verifyPolynetWebhook(
  input: VerifyPolynetWebhookInput,
): Promise<VerifyPolynetWebhookResult> {
  const secretRaw = String(input.signingSecret ?? "").trim();
  const keyBytes = decodeBase64(secretRaw.replace(/^whsec_/, ""));
  if (!keyBytes || keyBytes.length === 0) {
    return { ok: false, status: 401, error: "invalid_signing_secret" };
  }

  const id = readHeader(input.headers, "webhook-id");
  const timestampRaw = readHeader(input.headers, "webhook-timestamp");
  const signatureHeader = readHeader(input.headers, "webhook-signature");
  if (!id || !timestampRaw || !signatureHeader) {
    return { ok: false, status: 400, error: "missing_headers" };
  }

  if (!/^\d{1,12}$/.test(timestampRaw)) {
    return { ok: false, status: 400, error: "invalid_timestamp" };
  }
  const timestamp = Number(timestampRaw);
  if (!Number.isSafeInteger(timestamp)) {
    return { ok: false, status: 400, error: "invalid_timestamp" };
  }
  const toleranceSeconds =
    typeof input.toleranceSeconds === "number" && input.toleranceSeconds >= 0
      ? input.toleranceSeconds
      : 300;
  const nowSeconds = Math.floor((input.nowMs ?? Date.now()) / 1000);
  if (Math.abs(nowSeconds - timestamp) > toleranceSeconds) {
    return { ok: false, status: 401, error: "timestamp_out_of_range" };
  }

  const key = await crypto.subtle.importKey(
    "raw",
    keyBytes as BufferSource,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signedPayload = encoder.encode(`${id}.${timestampRaw}.${input.rawBody}`);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, signedPayload));
  const expected = `v1,${encodeBase64(mac)}`;

  const candidates = signatureHeader
    .split(/\s+/)
    .map((part) => part.trim())
    .filter(Boolean);
  let matched = false;
  for (const candidate of candidates) {
    if (constantTimeEqual(candidate, expected)) {
      matched = true;
    }
  }
  if (!matched) {
    return { ok: false, status: 401, error: "invalid_signature" };
  }

  let event: unknown;
  try {
    event = JSON.parse(input.rawBody);
  } catch {
    return { ok: false, status: 400, error: "invalid_json" };
  }
  if (!event || typeof event !== "object" || Array.isArray(event) || typeof (event as any).type !== "string") {
    return { ok: false, status: 400, error: "invalid_json" };
  }

  return {
    ok: true,
    id,
    timestamp,
    event: event as PolynetWebhookEvent,
  };
}
