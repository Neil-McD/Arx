import { resolveConvexRuntimeToken, type AuthSessionLike } from "./authSession";
import { bootstrapConvexAuthenticatedClient } from "./convexAuthenticatedClient";
import { readConvexRuntimeUrl } from "./convexRuntime";
import {
  CALL_AUDIO_MAX_BYTES,
  type CallMemoryVisibility,
  type CloudCallMemoryHomeInbox,
  type CloudCallMemoryHostView,
  type CloudCallMemoryLookup,
  type CloudCommunityCallLibrary,
} from "./communityCallMemory";

const VOICE_TRANSCRIBE_PATH = "/runtime/voice_transcribe";

export async function getCloudEventCallMemory<SessionT>(params: {
  session: SessionT;
  communityId: string;
  eventId: string;
  occurrenceStartsAt: number;
  includeHostTranscript?: boolean;
}): Promise<CloudCallMemoryLookup> {
  const { client, authSubject } = await bootstrapConvexAuthenticatedClient(params.session);
  const payload = await client.query("communityCallMemory:getEventCallMemory" as any, {
    authSubject,
    communityId: params.communityId,
    eventId: params.eventId,
    occurrenceStartsAt: params.occurrenceStartsAt,
    ...(params.includeHostTranscript ? { includeHostTranscript: true } : {}),
  });
  return payload as CloudCallMemoryLookup;
}

export async function saveCloudEventCallMemory<SessionT>(params: {
  session: SessionT;
  communityId: string;
  eventId: string;
  occurrenceStartsAt: number;
  transcriptText: string;
  replayUrl?: string | null;
  consentConfirmed: boolean;
}): Promise<CloudCallMemoryHostView> {
  const { client, authSubject } = await bootstrapConvexAuthenticatedClient(params.session);
  const payload = await client.mutation("communityCallMemory:saveEventCallMemory" as any, {
    authSubject,
    communityId: params.communityId,
    eventId: params.eventId,
    occurrenceStartsAt: params.occurrenceStartsAt,
    transcriptText: params.transcriptText,
    replayUrl: params.replayUrl ?? null,
    consentConfirmed: params.consentConfirmed,
  });
  return payload as CloudCallMemoryHostView;
}

export async function deleteCloudEventCallMemory<SessionT>(params: {
  session: SessionT;
  communityId: string;
  eventId: string;
  occurrenceStartsAt: number;
}): Promise<{ deleted: boolean; removedNotes: number }> {
  const { client, authSubject } = await bootstrapConvexAuthenticatedClient(params.session);
  const payload = await client.mutation("communityCallMemory:deleteEventCallMemory" as any, {
    authSubject,
    communityId: params.communityId,
    eventId: params.eventId,
    occurrenceStartsAt: params.occurrenceStartsAt,
  });
  return payload as { deleted: boolean; removedNotes: number };
}

export async function listCloudCallMemoryHomeInbox<SessionT>(params: {
  session: SessionT;
  communityId: string;
}): Promise<CloudCallMemoryHomeInbox> {
  const { client, authSubject } = await bootstrapConvexAuthenticatedClient(params.session);
  const payload = await client.query("communityCallMemory:listCallMemoryHomeInbox" as any, {
    authSubject,
    communityId: params.communityId,
  });
  return payload as CloudCallMemoryHomeInbox;
}

export async function listCloudCommunityCallLibrary<SessionT>(params: {
  session: SessionT;
  communityId: string;
  podChannelId?: string | null;
  limit?: number;
}): Promise<CloudCommunityCallLibrary> {
  const { client, authSubject } = await bootstrapConvexAuthenticatedClient(params.session);
  const payload = await client.query("communityCallMemory:listCommunityCallLibrary" as any, {
    authSubject,
    communityId: params.communityId,
    ...(params.podChannelId ? { podChannelId: params.podChannelId } : {}),
    ...(typeof params.limit === "number" ? { limit: params.limit } : {}),
  });
  return payload as CloudCommunityCallLibrary;
}

export async function setCloudCallMemoryVisibility<SessionT>(params: {
  session: SessionT;
  communityId: string;
  callMemoryId: string;
  visibility: CallMemoryVisibility;
}): Promise<{ ok: true; visibility: CallMemoryVisibility; removedNotes: number }> {
  const { client, authSubject } = await bootstrapConvexAuthenticatedClient(params.session);
  const payload = await client.mutation("communityCallMemory:setCallMemoryVisibility" as any, {
    authSubject,
    communityId: params.communityId,
    callMemoryId: params.callMemoryId,
    visibility: params.visibility,
  });
  return payload as { ok: true; visibility: CallMemoryVisibility; removedNotes: number };
}

export async function postCloudEventCallRecap<SessionT>(params: {
  session: SessionT;
  communityId: string;
  eventId: string;
  occurrenceStartsAt: number;
  text?: string;
}): Promise<{ ok: true; alreadyPosted: boolean; rootId: string | null; channelName: string }> {
  const { client, authSubject } = await bootstrapConvexAuthenticatedClient(params.session);
  const payload = await client.mutation("communityCallMemory:postEventCallRecap" as any, {
    authSubject,
    communityId: params.communityId,
    eventId: params.eventId,
    occurrenceStartsAt: params.occurrenceStartsAt,
    ...(params.text !== undefined ? { text: params.text } : {}),
  });
  return payload as { ok: true; alreadyPosted: boolean; rootId: string | null; channelName: string };
}

export async function skipCloudEventCallRecap<SessionT>(params: {
  session: SessionT;
  communityId: string;
  eventId: string;
  occurrenceStartsAt: number;
}): Promise<{ ok: true }> {
  const { client, authSubject } = await bootstrapConvexAuthenticatedClient(params.session);
  const payload = await client.mutation("communityCallMemory:skipEventCallRecap" as any, {
    authSubject,
    communityId: params.communityId,
    eventId: params.eventId,
    occurrenceStartsAt: params.occurrenceStartsAt,
  });
  return payload as { ok: true };
}

export async function dismissCloudEndedCallPrompt<SessionT>(params: {
  session: SessionT;
  communityId: string;
  eventId: string;
  occurrenceStartsAt: number;
}): Promise<{ ok: true }> {
  const { client, authSubject } = await bootstrapConvexAuthenticatedClient(params.session);
  const payload = await client.mutation("communityCallMemory:dismissEndedCallPrompt" as any, {
    authSubject,
    communityId: params.communityId,
    eventId: params.eventId,
    occurrenceStartsAt: params.occurrenceStartsAt,
  });
  return payload as { ok: true };
}

function bytesToBase64(bytes: Uint8Array): string {
  const chunks: string[] = [];
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    chunks.push(String.fromCharCode(...bytes.subarray(i, i + step)));
  }
  return btoa(chunks.join(""));
}

// Transcribes an uploaded short call audio recording using Polynet's existing
// authenticated voice transcription route so hosts can review the text before
// saving it as Call Memory.
export async function transcribeCloudCallAudio<SessionT>(params: {
  session: SessionT;
  file: File;
}): Promise<string> {
  if (params.file.size > CALL_AUDIO_MAX_BYTES) {
    throw new Error("audio_too_large");
  }
  await bootstrapConvexAuthenticatedClient(params.session);
  const token = resolveConvexRuntimeToken(params.session as AuthSessionLike);
  const baseUrl = String(readConvexRuntimeUrl() ?? "").replace(/\/+$/, "");
  if (!token || !baseUrl) throw new Error("voice_transcribe_unavailable");

  const buffer = await params.file.arrayBuffer();
  const base64 = bytesToBase64(new Uint8Array(buffer));
  const mimeType = params.file.type || "audio/mpeg";

  const response = await fetch(`${baseUrl}${VOICE_TRANSCRIBE_PATH}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      audio_base64: base64,
      mime_type: mimeType,
      surface: "community",
    }),
  });
  const payload = await response.json().catch(() => null);
  if (!response.ok || !payload?.ok) {
    throw new Error(String(payload?.code ?? payload?.error ?? "voice_transcribe_failed"));
  }
  return String(payload.text ?? "").trim();
}
