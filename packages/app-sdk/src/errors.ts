import type { PolynetErrorPayload } from "./contracts.ts";

const SECRET_PATTERNS = [
  /psk_[a-f0-9]{16,}/gi,
  /pmem_[a-f0-9]{16,}/gi,
  /pcode_[a-f0-9]{16,}/gi,
  /whsec_[A-Za-z0-9+/=_-]{12,}/gi,
];

export function redactPolynetSecrets(text: string): string {
  let out = String(text ?? "");
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, "[REDACTED]");
  }
  return out;
}

export class PolynetError extends Error {
  readonly status: number;
  readonly code: string;
  readonly requestId: string | null;
  readonly retryAfterMs: number | null;
  readonly admissionUrl: string | null;
  readonly blockedReason: string | null;

  constructor(params: {
    status: number;
    code: string;
    message: string;
    requestId?: string | null;
    retryAfterMs?: number | null;
    admissionUrl?: string | null;
    blockedReason?: string | null;
  }) {
    super(redactPolynetSecrets(params.message));
    this.name = "PolynetError";
    this.status = params.status;
    this.code = params.code;
    this.requestId = params.requestId ?? null;
    this.retryAfterMs =
      typeof params.retryAfterMs === "number" && Number.isFinite(params.retryAfterMs)
        ? Math.max(0, Math.floor(params.retryAfterMs))
        : null;
    this.admissionUrl =
      typeof params.admissionUrl === "string" && params.admissionUrl.trim()
        ? params.admissionUrl.trim()
        : null;
    this.blockedReason =
      typeof params.blockedReason === "string" && params.blockedReason.trim()
        ? params.blockedReason.trim()
        : null;
  }
}

export async function parsePolynetError(response: Response): Promise<PolynetError> {
  const retryAfterHeader = response.headers.get("retry-after");
  const headerRetryMs =
    retryAfterHeader && /^\d+$/.test(retryAfterHeader.trim())
      ? Number(retryAfterHeader.trim()) * 1000
      : null;

  let payload: PolynetErrorPayload | null = null;
  try {
    payload = (await response.json()) as PolynetErrorPayload;
  } catch {
    payload = null;
  }

  if (payload?.error && typeof payload.error === "object") {
    const code = String(payload.error.code ?? `http_${response.status}`).trim() || `http_${response.status}`;
    const message =
      String(payload.error.message ?? `PolyNet request failed with status ${response.status}.`).trim();
    return new PolynetError({
      status: response.status,
      code,
      message,
      requestId: typeof payload.error.request_id === "string" ? payload.error.request_id : null,
      retryAfterMs:
        typeof payload.error.retry_after_ms === "number"
          ? payload.error.retry_after_ms
          : headerRetryMs,
      admissionUrl:
        typeof payload.error.admission_url === "string" ? payload.error.admission_url : null,
      blockedReason:
        typeof payload.error.blocked_reason === "string" ? payload.error.blocked_reason : null,
    });
  }

  if (typeof payload?.error === "string" && payload.error.trim()) {
    return new PolynetError({
      status: response.status,
      code: payload.error.trim(),
      message: `PolyNet request failed (${payload.error.trim()}).`,
      retryAfterMs: headerRetryMs,
    });
  }

  return new PolynetError({
    status: response.status,
    code: `http_${response.status}`,
    message: `PolyNet request failed with status ${response.status}.`,
    retryAfterMs: headerRetryMs,
  });
}
