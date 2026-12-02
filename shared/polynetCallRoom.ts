// Pure helpers for vertically integrated Polynet Call Rooms
// (Cloudflare RealtimeKit + automatic Call Memory). Kept free of database
// imports so every security, timing, and transcript rule is unit-tested.

export type CallRoomProvider = "external" | "polynet";
export type CallMemoryVisibility = "members" | "hosts_only";
export type CallRoomPlanTier = "free" | "guide" | "chief_of_staff";
export type CallRoomStatus =
  | "idle"
  | "live"
  | "ended"
  | "transcribing"
  | "completed"
  | "failed";

export type CallRoomPlanLimits = {
  tier: CallRoomPlanTier;
  allowed: boolean;
  maxParticipants: number;
  monthlyParticipantMinutes: number;
  autoTranscribe: boolean;
  autoRecord: boolean;
};

export const CALL_ROOM_GUIDE_MAX_PARTICIPANTS = 25;
export const CALL_ROOM_GUIDE_MONTHLY_PARTICIPANT_MINUTES = 5_000;
export const CALL_ROOM_CHIEF_MAX_PARTICIPANTS = 100;
export const CALL_ROOM_CHIEF_MONTHLY_PARTICIPANT_MINUTES = 25_000;

export const CALL_ROOM_MEMBER_JOIN_EARLY_MS = 15 * 60 * 1000;
export const CALL_ROOM_MEMBER_JOIN_LATE_GRACE_MS = 60 * 60 * 1000;

// Cloudflare RealtimeKit post-meeting Whisper Large v3 Turbo rate:
// 46.63 neurons/audio-minute @ $0.011/1,000 neurons (~$0.000513/min),
// plus video participant-minute rate ($0.002/participant-min).
export const REALTIMEKIT_VIDEO_USD_PER_PARTICIPANT_MIN = 0.002;
export const REALTIMEKIT_WHISPER_USD_PER_AUDIO_MIN = 46.63 * (0.011 / 1000);

export type CloudEventCallRoomStatus = {
  event_id: string;
  occurrence_starts_at: number;
  call_room_provider: CallRoomProvider;
  call_visibility: CallMemoryVisibility;
  status: CallRoomStatus;
  attendee_count: number;
  max_participants: number;
  monthly_minutes_used: number;
  monthly_minutes_limit: number;
  can_join_now: boolean;
  join_blocked_reason:
    | null
    | "not_polynet_room"
    | "plan_required"
    | "not_configured"
    | "too_early"
    | "ended"
    | "room_full"
    | "monthly_limit_reached";
  is_host: boolean;
  auto_transcribe: boolean;
  auto_record: boolean;
  realtimekit_configured: boolean;
};

export type CloudJoinEventCallRoomResult = {
  auth_token: string;
  meeting_id: string;
  title: string;
  is_host: boolean;
  transcribe_on_end: boolean;
  record_on_start: boolean;
  call_visibility: CallMemoryVisibility;
  // The community guide's name, shown on its tile in the room.
  guide_name?: string;
};

export function normalizeCallRoomProvider(raw: unknown): CallRoomProvider {
  return String(raw ?? "").trim().toLowerCase() === "polynet" ? "polynet" : "external";
}

export function normalizeCallVisibility(raw: unknown): CallMemoryVisibility {
  return String(raw ?? "").trim().toLowerCase() === "hosts_only" ? "hosts_only" : "members";
}

export function resolveCallRoomPlanLimits(tier: CallRoomPlanTier): CallRoomPlanLimits {
  if (tier === "chief_of_staff") {
    return {
      tier: "chief_of_staff",
      allowed: true,
      maxParticipants: CALL_ROOM_CHIEF_MAX_PARTICIPANTS,
      monthlyParticipantMinutes: CALL_ROOM_CHIEF_MONTHLY_PARTICIPANT_MINUTES,
      autoTranscribe: true,
      autoRecord: true,
    };
  }
  if (tier === "guide") {
    return {
      tier: "guide",
      allowed: true,
      maxParticipants: CALL_ROOM_GUIDE_MAX_PARTICIPANTS,
      monthlyParticipantMinutes: CALL_ROOM_GUIDE_MONTHLY_PARTICIPANT_MINUTES,
      // Guide keeps the call (video replay in Knowledge → Calls); Chief of
      // Staff also understands it (transcript, recap, learned notes).
      autoTranscribe: false,
      autoRecord: true,
    };
  }
  return {
    tier: "free",
    allowed: false,
    maxParticipants: 0,
    monthlyParticipantMinutes: 0,
    autoTranscribe: false,
    autoRecord: false,
  };
}

export function evaluateCallRoomJoinWindow(params: {
  nowMs: number;
  startsAtMs: number;
  endsAtMs: number;
  isHost: boolean;
  roomStatus: CallRoomStatus;
}): { ok: true } | { ok: false; reason: "too_early" | "ended" } {
  if (params.roomStatus === "live") {
    return { ok: true };
  }
  if (params.isHost) {
    // Hosts can open/test a scheduled room anytime before it is finalized,
    // and can re-open an ended occurrence within 24 hours if a call ran long.
    if (params.nowMs > params.endsAtMs + 24 * 60 * 60 * 1000) {
      return { ok: false, reason: "ended" };
    }
    return { ok: true };
  }
  if (params.nowMs < params.startsAtMs - CALL_ROOM_MEMBER_JOIN_EARLY_MS) {
    return { ok: false, reason: "too_early" };
  }
  if (params.nowMs > params.endsAtMs + CALL_ROOM_MEMBER_JOIN_LATE_GRACE_MS) {
    return { ok: false, reason: "ended" };
  }
  return { ok: true };
}

export function estimateRealtimeKitCallCostUsd(params: {
  durationSeconds: number;
  participantCount: number;
  transcribed: boolean;
}): { participantMinutes: number; totalUsd: number } {
  const durationMinutes = Math.max(0, params.durationSeconds) / 60;
  const participants = Math.max(1, Math.floor(params.participantCount || 1));
  const participantMinutes = Math.ceil(durationMinutes) * participants;
  const videoUsd = durationMinutes * participants * REALTIMEKIT_VIDEO_USD_PER_PARTICIPANT_MIN;
  const whisperUsd = params.transcribed
    ? durationMinutes * REALTIMEKIT_WHISPER_USD_PER_AUDIO_MIN
    : 0;
  return {
    participantMinutes,
    totalUsd: Math.round((videoUsd + whisperUsd) * 100_000) / 100_000,
  };
}

const ALLOWED_DOWNLOAD_HOST_SUFFIXES = [
  ".r2.dev",
  ".r2.cloudflarestorage.com",
  ".cloudflare.com",
  ".realtime.cloudflare.com",
  ".dyte.io",
  ".dyte.in",
];

// RealtimeKit serves the chat dump from AWS S3 (a presigned URL), so chat
// downloads also accept *.amazonaws.com. Never send credentials to it.
export function isAllowedRealtimeKitChatDownloadUrl(rawUrl: string): boolean {
  if (isAllowedRealtimeKitDownloadUrl(rawUrl)) return true;
  const text = String(rawUrl ?? "").trim();
  if (!text || text.length > 4_000) return false;
  try {
    const parsed = new URL(text);
    if (parsed.protocol !== "https:" || parsed.username || parsed.password) return false;
    return parsed.hostname.toLowerCase().endsWith(".amazonaws.com");
  } catch {
    return false;
  }
}

export function isAllowedRealtimeKitDownloadUrl(rawUrl: string): boolean {
  const text = String(rawUrl ?? "").trim();
  if (!text || text.length > 4_000) return false;
  try {
    const parsed = new URL(text);
    if (parsed.protocol !== "https:") return false;
    if (parsed.username || parsed.password) return false;
    const host = parsed.hostname.toLowerCase();
    if (host === "localhost" || host === "127.0.0.1" || host === "::1") return false;
    return ALLOWED_DOWNLOAD_HOST_SUFFIXES.some(
      (suffix) => host === suffix.slice(1) || host.endsWith(suffix),
    );
  } catch {
    return false;
  }
}

type RawTranscriptSegment = {
  speaker: string;
  text: string;
  timestamp: number;
};

function parseSegmentObject(item: unknown, fallbackIndex: number): RawTranscriptSegment | null {
  if (!item || typeof item !== "object" || Array.isArray(item)) return null;
  const record = item as Record<string, unknown>;
  if (record.isPartialTranscript === true || record.is_partial === true) return null;

  const text = String(
    record.sentence ??
      record.transcript ??
      record.text ??
      record.utterance ??
      record.content ??
      "",
  )
    .replace(/\s+/g, " ")
    .trim();
  if (!text) return null;

  const participant =
    record.participant && typeof record.participant === "object"
      ? (record.participant as Record<string, unknown>)
      : null;
  const peerData =
    record.peerData && typeof record.peerData === "object"
      ? (record.peerData as Record<string, unknown>)
      : null;
  const speaker = String(
    record.name ??
      record.speaker ??
      record.speaker_name ??
      record.participant_name ??
      peerData?.displayName ??
      peerData?.name ??
      participant?.displayName ??
      participant?.name ??
      "Participant",
  )
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);

  const rawTs = Number(record.timestamp ?? record.start_time ?? record.startTime ?? fallbackIndex);
  const timestamp = Number.isFinite(rawTs) ? rawTs : fallbackIndex;

  return {
    speaker: speaker || "Participant",
    text,
    timestamp,
  };
}

function parseCsvLine(line: string): string[] {
  const fields: string[] = [];
  let current = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (inQuotes) {
      if (ch === '"' && line[i + 1] === '"') {
        current += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        current += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      fields.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  fields.push(current);
  return fields;
}

// Parses Cloudflare RealtimeKit's 6-column CSV transcript format:
// "timestamp","peerId","userId","customParticipantId","displayName","sentence"
function tryParseRealtimeKitCsv(trimmed: string): RawTranscriptSegment[] | null {
  const lines = trimmed.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length === 0) return null;
  const parsed: RawTranscriptSegment[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const cols = parseCsvLine(lines[i]!);
    if (cols.length < 6) return null;
    const ts = Number(cols[0]);
    if (!Number.isFinite(ts) || ts <= 0) {
      // Allow an optional header row on line 0
      if (i === 0) continue;
      return null;
    }
    const speaker = String(cols[4] ?? "").replace(/\s+/g, " ").trim().slice(0, 80) || "Participant";
    const text = cols.slice(5).join(",").replace(/\s+/g, " ").trim();
    if (!text) continue;
    parsed.push({ speaker, text, timestamp: ts });
  }
  return parsed.length > 0 ? parsed : null;
}

// Parses Cloudflare RealtimeKit transcript JSON (array, { transcript: [...] },
// or NDJSON lines) into clean "Speaker: utterance" lines, merging consecutive
// turns by the same speaker. Falls back to raw text (e.g. WebVTT / plain text).
export function formatRealtimeKitTranscript(rawBody: string): string {
  const trimmed = String(rawBody ?? "").replace(/^\uFEFF/, "").trim();
  if (!trimmed) return "";

  const segments: RawTranscriptSegment[] = [];

  const tryParseJson = (input: string): unknown | null => {
    try {
      return JSON.parse(input);
    } catch {
      return null;
    }
  };

  const parsed = tryParseJson(trimmed);
  if (Array.isArray(parsed)) {
    parsed.forEach((item, index) => {
      const seg = parseSegmentObject(item, index);
      if (seg) segments.push(seg);
    });
  } else if (parsed && typeof parsed === "object") {
    const record = parsed as Record<string, unknown>;
    const list =
      (Array.isArray(record.transcript) && record.transcript) ||
      (Array.isArray(record.segments) && record.segments) ||
      (Array.isArray(record.utterances) && record.utterances) ||
      (Array.isArray(record.data) && record.data) ||
      (Array.isArray(record.results) && record.results) ||
      null;
    if (list) {
      list.forEach((item, index) => {
        const seg = parseSegmentObject(item, index);
        if (seg) segments.push(seg);
      });
    } else if (typeof record.transcript === "string") {
      return record.transcript.trim();
    } else {
      const single = parseSegmentObject(record, 0);
      if (single) segments.push(single);
    }
  } else {
    // Try NDJSON (one JSON object per line)
    const lines = trimmed.split(/\r?\n/);
    let parsedLines = 0;
    lines.forEach((line, index) => {
      const candidate = line.trim();
      if (!candidate.startsWith("{")) return;
      const obj = tryParseJson(candidate);
      const seg = parseSegmentObject(obj, index);
      if (seg) {
        parsedLines += 1;
        segments.push(seg);
      }
    });
    if (parsedLines === 0) {
      const csvSegments = tryParseRealtimeKitCsv(trimmed);
      if (csvSegments) {
        segments.push(...csvSegments);
      } else {
        return trimmed;
      }
    }
  }

  if (segments.length === 0) return "";

  segments.sort((a, b) => a.timestamp - b.timestamp);

  const merged: Array<{ speaker: string; parts: string[] }> = [];
  for (const seg of segments) {
    const prev = merged[merged.length - 1];
    if (prev && prev.speaker.toLowerCase() === seg.speaker.toLowerCase()) {
      prev.parts.push(seg.text);
    } else {
      merged.push({ speaker: seg.speaker, parts: [seg.text] });
    }
  }

  return merged.map((entry) => `${entry.speaker}: ${entry.parts.join(" ")}`).join("\n");
}

function base64ToBytes(raw: string): Uint8Array | null {
  const cleaned = String(raw ?? "").replace(/\s+/g, "");
  if (!cleaned) return null;
  try {
    if (typeof atob === "function") {
      const binary = atob(cleaned);
      const out = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) {
        out[i] = binary.charCodeAt(i);
      }
      return out;
    }
    // Node fallback if atob unavailable
    const buf = (globalThis as any).Buffer?.from(cleaned, "base64");
    return buf ? new Uint8Array(buf) : null;
  } catch {
    return null;
  }
}

function pemToSpkiBytes(pem: string): Uint8Array | null {
  const body = String(pem ?? "")
    .replace(/-----BEGIN [A-Z0-9 ]+-----/g, "")
    .replace(/-----END [A-Z0-9 ]+-----/g, "")
    .replace(/\s+/g, "");
  return base64ToBytes(body);
}

// Verifies Cloudflare RealtimeKit's RSA-SHA256 `rtk-signature` webhook header
// using Web Crypto (works identically in Convex V8 runtime and Node/Vitest).
export async function verifyRealtimeKitWebhookSignature(params: {
  rawBody: string;
  signatureBase64: string;
  publicKeyPem: string;
}): Promise<boolean> {
  const signatureBytes = base64ToBytes(params.signatureBase64);
  const keyBytes = pemToSpkiBytes(params.publicKeyPem);
  if (!signatureBytes || !keyBytes || !params.rawBody) return false;
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return false;

  try {
    const key = await subtle.importKey(
      "spki",
      keyBytes.buffer.slice(keyBytes.byteOffset, keyBytes.byteOffset + keyBytes.byteLength) as ArrayBuffer,
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"],
    );
    const data = new TextEncoder().encode(params.rawBody);
    return await subtle.verify(
      "RSASSA-PKCS1-v1_5",
      key,
      signatureBytes.buffer.slice(
        signatureBytes.byteOffset,
        signatureBytes.byteOffset + signatureBytes.byteLength,
      ) as ArrayBuffer,
      data,
    );
  } catch {
    return false;
  }
}
