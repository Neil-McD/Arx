import { bootstrapConvexAuthenticatedClient } from "./convexAuthenticatedClient";
import type { CloudCallRecord } from "./communityCallMemory";
import type {
  CloudEventCallRoomStatus,
  CloudJoinEventCallRoomResult,
} from "./polynetCallRoom";

export type CloudCallRecordingPlaybackUrl = {
  playback_url: string;
  expires_at: number;
  duration_seconds: number | null;
};

export async function getCloudEventCallRoomStatus<SessionT>(params: {
  session: SessionT;
  communityId: string;
  eventId: string;
  occurrenceStartsAt: number;
}): Promise<CloudEventCallRoomStatus> {
  const { client, authSubject } = await bootstrapConvexAuthenticatedClient(params.session);
  return (await client.query("communityCallRooms:getEventCallRoomStatus" as any, {
    authSubject,
    communityId: params.communityId,
    eventId: params.eventId,
    occurrenceStartsAt: params.occurrenceStartsAt,
  })) as CloudEventCallRoomStatus;
}

export async function joinCloudEventCallRoom<SessionT>(params: {
  session: SessionT;
  communityId: string;
  eventId: string;
  occurrenceStartsAt: number;
}): Promise<CloudJoinEventCallRoomResult> {
  const { client, authSubject } = await bootstrapConvexAuthenticatedClient(params.session);
  return (await client.action("communityCallRooms:joinEventCallRoom" as any, {
    authSubject,
    communityId: params.communityId,
    eventId: params.eventId,
    occurrenceStartsAt: params.occurrenceStartsAt,
  })) as CloudJoinEventCallRoomResult;
}

export type CloudConnectedAppCallHandoffResult = CloudJoinEventCallRoomResult & {
  community_id: string;
  event_id: string;
  occurrence_starts_at_ms: number;
  is_host: false;
};

export async function redeemCloudConnectedAppCallHandoff<SessionT>(params: {
  session: SessionT;
  communitySlug: string;
  handoffToken: string;
}): Promise<CloudConnectedAppCallHandoffResult> {
  const { client } = await bootstrapConvexAuthenticatedClient(params.session);
  return (await client.action("communityCallRooms:redeemConnectedAppCallHandoff" as any, {
    communitySlug: params.communitySlug,
    handoffToken: params.handoffToken,
  })) as CloudConnectedAppCallHandoffResult;
}

export async function getCloudCallRecord<SessionT>(params: {
  session: SessionT;
  communityId: string;
  callMemoryId: string;
}): Promise<CloudCallRecord> {
  const { client, authSubject } = await bootstrapConvexAuthenticatedClient(params.session);
  return (await client.query("communityCallMemory:getCallRecord" as any, {
    authSubject,
    communityId: params.communityId,
    callMemoryId: params.callMemoryId,
  })) as CloudCallRecord;
}

export async function getCloudCallRecordingPlaybackUrl<SessionT>(params: {
  session: SessionT;
  communityId: string;
  callMemoryId: string;
}): Promise<CloudCallRecordingPlaybackUrl> {
  const { client, authSubject } = await bootstrapConvexAuthenticatedClient(params.session);
  return (await client.action("communityCallRooms:getCallRecordingPlaybackUrl" as any, {
    authSubject,
    communityId: params.communityId,
    callMemoryId: params.callMemoryId,
  })) as CloudCallRecordingPlaybackUrl;
}
