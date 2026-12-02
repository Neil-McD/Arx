import { internal } from "./_generated/api";
import { verifyRealtimeKitWebhookSignature } from "../shared/polynetCallRoom";

type HttpRouteMethod = "GET" | "POST" | "DELETE" | "OPTIONS" | "PUT" | "PATCH";

type HttpRouterLike = {
  route: (config: {
    path: string;
    method: HttpRouteMethod;
    handler: any;
  }) => void;
};

type HttpActionLike = (handler: (ctx: any, req: Request) => Promise<Response>) => any;

type RegisterCallWebhookRoutesArgs = {
  http: HttpRouterLike;
  httpAction: HttpActionLike;
  jsonResponse: (req: Request, status: number, payload: unknown) => Response;
  optionsResponse: (req: Request) => Response;
};

const REALTIMEKIT_WEBHOOK_KEY_URL = "https://api.realtime.cloudflare.com/.well-known/webhooks.json";
const KEY_CACHE_TTL_MS = 6 * 60 * 60 * 1000;

let cachedPublicKeys: { keys: string[]; fetchedAt: number } | null = null;

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function readString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export function extractPemKeysFromWellKnown(payload: unknown): string[] {
  const keys: string[] = [];
  const pushIfPem = (candidate: unknown) => {
    const text = readString(candidate);
    if (
      (text.includes("BEGIN PUBLIC KEY") || text.includes("BEGIN RSA PUBLIC KEY")) &&
      !keys.includes(text)
    ) {
      keys.push(text);
    }
  };
  const inspectRecord = (obj: Record<string, unknown>) => {
    pushIfPem(obj.publicKey);
    pushIfPem(obj.public_key);
    pushIfPem(obj.key);
    pushIfPem(obj.pem);
    if (Array.isArray(obj.keys)) {
      for (const item of obj.keys) {
        if (typeof item === "string") {
          pushIfPem(item);
        } else {
          const rec = asRecord(item);
          pushIfPem(rec.publicKey ?? rec.public_key ?? rec.key ?? rec.pem);
        }
      }
    }
  };
  if (typeof payload === "string") {
    pushIfPem(payload);
    return keys;
  }
  const obj = asRecord(payload);
  inspectRecord(obj);
  if (obj.data && typeof obj.data === "object") {
    inspectRecord(asRecord(obj.data));
  }
  if (obj.result && typeof obj.result === "object") {
    inspectRecord(asRecord(obj.result));
  }
  return keys;
}

async function resolveRealtimeKitPublicKeys(forceRefresh = false): Promise<string[]> {
  const pinned = readString(process.env.CLOUDFLARE_REALTIMEKIT_WEBHOOK_PUBLIC_KEY);
  if (pinned) {
    return [pinned.replace(/\\n/g, "\n")];
  }
  const now = Date.now();
  if (!forceRefresh && cachedPublicKeys && now - cachedPublicKeys.fetchedAt < KEY_CACHE_TTL_MS) {
    return cachedPublicKeys.keys;
  }
  try {
    const res = await fetch(REALTIMEKIT_WEBHOOK_KEY_URL, { method: "GET" });
    if (!res.ok) return cachedPublicKeys?.keys ?? [];
    const text = await res.text();
    let parsed: unknown = text;
    try {
      parsed = JSON.parse(text);
    } catch {
      // May be raw PEM text
    }
    const keys = extractPemKeysFromWellKnown(parsed);
    if (keys.length > 0) {
      cachedPublicKeys = { keys, fetchedAt: now };
      return keys;
    }
  } catch {
    // Fall back to stale cache if present
  }
  return cachedPublicKeys?.keys ?? [];
}

async function verifySignatureAgainstKeys(rawBody: string, signature: string): Promise<boolean> {
  let keys = await resolveRealtimeKitPublicKeys(false);
  for (const pem of keys) {
    if (await verifyRealtimeKitWebhookSignature({ rawBody, signatureBase64: signature, publicKeyPem: pem })) {
      return true;
    }
  }
  // Key rotation fallback: refresh once if not pinned via env.
  if (!readString(process.env.CLOUDFLARE_REALTIMEKIT_WEBHOOK_PUBLIC_KEY)) {
    keys = await resolveRealtimeKitPublicKeys(true);
    for (const pem of keys) {
      if (await verifyRealtimeKitWebhookSignature({ rawBody, signatureBase64: signature, publicKeyPem: pem })) {
        return true;
      }
    }
  }
  return false;
}

export function registerCallWebhookRoutes(args: RegisterCallWebhookRoutesArgs): void {
  const { http, httpAction, jsonResponse, optionsResponse } = args;
  const path = "/runtime/call_webhooks/cloudflare";

  http.route({
    path,
    method: "OPTIONS",
    handler: httpAction(async (_ctx, req) => optionsResponse(req)),
  });

  http.route({
    path,
    method: "POST",
    handler: httpAction(async (ctx, req) => {
      const rawBody = await req.text();
      const signature = readString(req.headers.get("rtk-signature"));
      const webhookUuid = readString(req.headers.get("rtk-uuid"));

      if (!rawBody || !signature) {
        return jsonResponse(req, 400, {
          ok: false,
          code: "call_webhook_invalid_request",
          error: "call_webhook_invalid_request",
          message: "Webhook body and rtk-signature header are required.",
        });
      }

      const verified = await verifySignatureAgainstKeys(rawBody, signature);
      if (!verified) {
        return jsonResponse(req, 401, {
          ok: false,
          code: "call_webhook_unauthorized",
          error: "call_webhook_unauthorized",
          message: "Invalid RealtimeKit webhook signature.",
        });
      }

      let payload: Record<string, unknown>;
      try {
        payload = asRecord(JSON.parse(rawBody));
      } catch {
        return jsonResponse(req, 400, {
          ok: false,
          code: "call_webhook_invalid_json",
          error: "call_webhook_invalid_json",
          message: "Invalid JSON payload.",
        });
      }

      const eventType = readString(payload.event ?? payload.type);
      const meeting = asRecord(payload.meeting);
      const data = asRecord(payload.data);
      const recording = asRecord(payload.recording);
      const recSource = Object.keys(data).length > 0 ? data : recording;
      const meetingId = readString(
        meeting.id ??
          recSource.meeting_id ??
          recSource.meetingId ??
          payload.meetingId ??
          payload.meeting_id,
      );
      if (!eventType || !meetingId) {
        return jsonResponse(req, 200, { ok: true, ignored: true });
      }

      const sessionId = readString(
        meeting.sessionId ?? meeting.session_id ?? recSource.session_id ?? payload.sessionId,
      );
      const startedAtIso = readString(meeting.startedAt ?? meeting.started_at);
      const endedAtIso = readString(meeting.endedAt ?? meeting.ended_at);
      const transcriptDownloadUrl = readString(
        payload.transcriptDownloadUrl ??
          payload.transcript_download_url ??
          asRecord(payload.transcript).downloadUrl,
      );
      const chatDownloadUrl = readString(payload.chatDownloadUrl ?? payload.chat_download_url);
      const recordingId = readString(recSource.id ?? recSource.recording_id);
      const recordingStatus = readString(recSource.status);
      const rawRecDuration = Number(recSource.duration ?? recSource.duration_seconds);
      const recordingDurationSeconds =
        Number.isFinite(rawRecDuration) && rawRecDuration > 0 ? Math.round(rawRecDuration) : undefined;
      const storageConfig = asRecord(recSource.storage_config ?? recSource.storageConfig);
      const recordingPath = readString(storageConfig.path);
      const recordingFileName = readString(
        recSource.output_file_name ?? recSource.outputFileName ?? recSource.file_name,
      );

      const result = await ctx.runMutation(
        (internal as any).communityCallRooms.recordRealtimeKitWebhookEventInternal,
        {
          eventType,
          ...(webhookUuid ? { webhookUuid } : {}),
          meetingId,
          ...(sessionId ? { sessionId } : {}),
          ...(startedAtIso ? { startedAtIso } : {}),
          ...(endedAtIso ? { endedAtIso } : {}),
          ...(transcriptDownloadUrl ? { transcriptDownloadUrl } : {}),
          ...(chatDownloadUrl ? { chatDownloadUrl } : {}),
          ...(recordingId ? { recordingId } : {}),
          ...(recordingStatus ? { recordingStatus } : {}),
          ...(recordingDurationSeconds !== undefined ? { recordingDurationSeconds } : {}),
          ...(recordingPath ? { recordingPath } : {}),
          ...(recordingFileName ? { recordingFileName } : {}),
          nowMs: Date.now(),
        },
      );

      return jsonResponse(req, 200, {
        ok: true,
        event: eventType,
        ...asRecord(result),
      });
    }),
  });
}
