import { bootstrapConvexAuthenticatedClient } from "./convexAuthenticatedClient";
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
