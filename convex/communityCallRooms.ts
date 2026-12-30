// Built-in Polynet Call Rooms (Cloudflare RealtimeKit):
// - Lazily creates one RealtimeKit meeting per (eventId, occurrenceStartsAt) on
//   first Join so every recurring Friday call maps 1:1 to a Cloudflare meeting ID.
// - Enforces community/pod authorization, plan tiers (Guide 25 / Chief of Staff 100),
//   monthly participant-minute pools, and join windows.
// - Receives post-call Cloudflare webhooks -> speaker-labeled transcript ->
//   existing Call Memory pipeline (processCallMemoryInternal).
import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import {
  action,
  type ActionCtx,
  type QueryCtx,
  internalAction,
  internalMutation,
  internalQuery,
  query,
} from "./_generated/server";
import { resolveUserIdForAuthenticatedRequest } from "./authActor";
import { resolveConnectedMemberSession, type ConnectedMemberActor } from "./connectedAppMemberAccess";
import { sha256Hex } from "./communityCheckoutBuyer";
import { communityAgentIsOn } from "./communityApps";
import { requireCommunityChatAccess, requireCommunityManager } from "./communityCore";
import { eventViewer, isPodEvent, requirePodEventManager } from "./communityEventAudience";
import {
  callMemoryForOccurrence,
  communityScopeKey,
  insertCallMemory,
  podScopeKey,
  type ScopeKey,
} from "./communityNotesStore";
import { resolveCommunityInferenceFundingAdmission } from "./founderInferenceCore";
import { recordProviderCostEntry } from "./providerCostCore";
import { CALL_TRANSCRIPT_MIN_CHARS, normalizeCallTranscript } from "../shared/communityCallMemory";
import { DEFAULT_COMMUNITY_EVENT_DURATION_MS } from "../shared/communityEventLifecycle";
import {
  getCommunityEventOccurrenceStartsInRange,
  normalizeCommunityEventRecurrenceFrequency,
  normalizeCommunityEventRecurrenceInterval,
} from "../shared/communityEventTime";
import { communityIsActive } from "../shared/communityLifecycle";
import { founderPlanTierHasProactiveAgent } from "../shared/founderPlan";
import {
  estimateRealtimeKitCallCostUsd,
  evaluateCallRoomJoinWindow,
  formatRealtimeKitTranscript,
  isAllowedRealtimeKitChatDownloadUrl,
  isAllowedRealtimeKitDownloadUrl,
  normalizeCallRoomProvider,
  normalizeCallVisibility,
  resolveCallRoomPlanLimits,
  type CallMemoryVisibility,
  type CallRoomPlanLimits,
  type CallRoomPlanTier,
  type CallRoomStatus,
  type CloudEventCallRoomStatus,
  type CloudJoinEventCallRoomResult,
} from "../shared/polynetCallRoom";
import {
  CALL_CHAT_MAX_MESSAGES,
  parseRealtimeKitChatExport,
  type CallChatMessage,
} from "../shared/callChat";
import {
  buildCallRecordingR2Location,
  resolveCallRecordingR2Key,
  signR2PresignedGetUrl,
} from "../shared/r2Presign";

const internalRefs = internal as any;
const CLOUDFLARE_API_BASE = "https://api.cloudflare.com/client/v4";
// After a call ends, look for the chat even if the chatSynced webhook never comes.
const CALL_CHAT_FALLBACK_DELAY_MS = 5 * 60 * 1000;
const REALTIMEKIT_RECORDING_EXPORT_USD_PER_MIN = 0.01;
const MIN_EVENT_DURATION_MS = 5 * 60 * 1000;
const MAX_EVENT_DURATION_MS = 12 * 60 * 60 * 1000;
const ROOM_MONTHLY_SCAN_LIMIT = 500;

function readRealtimeKitEnv(): {
  accountId: string;
  appId: string;
  apiToken: string;
} | null {
  const accountId = String(process.env.CLOUDFLARE_ACCOUNT_ID ?? "").trim();
  const appId = String(process.env.CLOUDFLARE_REALTIMEKIT_APP_ID ?? "").trim();
  const apiToken = String(process.env.CLOUDFLARE_REALTIMEKIT_API_TOKEN ?? "").trim();
  if (!accountId || !appId || !apiToken) return null;
  return { accountId, appId, apiToken };
}

function readR2RecordingEnv(): {
  accountId: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
} | null {
  const accountId = String(
    process.env.CLOUDFLARE_R2_ACCOUNT_ID ?? process.env.CLOUDFLARE_ACCOUNT_ID ?? "",
  ).trim();
  const bucket = String(process.env.CLOUDFLARE_R2_BUCKET ?? "").trim();
  const accessKeyId = String(process.env.CLOUDFLARE_R2_ACCESS_KEY_ID ?? "").trim();
  const secretAccessKey = String(process.env.CLOUDFLARE_R2_SECRET_ACCESS_KEY ?? "").trim();
  if (!accountId || !bucket || !accessKeyId || !secretAccessKey) return null;
  return { accountId, bucket, accessKeyId, secretAccessKey };
}

function scopeForEvent(event: { communityId: unknown; podChannelId?: unknown }): ScopeKey {
  return isPodEvent(event) ? podScopeKey(event.podChannelId) : communityScopeKey(event.communityId);
}

function occurrenceEndsAtMs(event: { startsAt: number; endsAt?: number }, occurrenceStartsAt: number): number {
  const raw =
    typeof event.endsAt === "number" && Number.isFinite(event.endsAt) && event.endsAt > event.startsAt
      ? event.endsAt - event.startsAt
      : DEFAULT_COMMUNITY_EVENT_DURATION_MS;
  const durationMs = Math.max(MIN_EVENT_DURATION_MS, Math.min(MAX_EVENT_DURATION_MS, raw));
  return occurrenceStartsAt + durationMs;
}

function isOccurrenceCancelled(event: any, occurrenceStartsAt: number): boolean {
  if (!event || event.status !== "live") return true;
  if (!Array.isArray(event.cancelledOccurrences)) return false;
  return event.cancelledOccurrences.some(
    (entry: any) => Number(entry?.startsAt) === occurrenceStartsAt,
  );
}

function validateEventOccurrence(event: any, occurrenceStartsAt: number): boolean {
  if (!Number.isSafeInteger(occurrenceStartsAt) || occurrenceStartsAt <= 0) return false;
  const starts = getCommunityEventOccurrenceStartsInRange({
    startsAt: Number(event.startsAt),
    rangeStart: occurrenceStartsAt,
    rangeEnd: occurrenceStartsAt,
    frequency: normalizeCommunityEventRecurrenceFrequency(event.recurrenceFrequency),
    interval: normalizeCommunityEventRecurrenceInterval(event.recurrenceInterval),
    recurrenceUntil: typeof event.recurrenceUntil === "number" ? event.recurrenceUntil : null,
    timeZone: String(event.timezone ?? "UTC"),
    limit: 1,
  });
  return starts.includes(occurrenceStartsAt);
}

async function resolveCommunityCallRoomTier(
  ctx: any,
  communityId: any,
  nowMs: number,
): Promise<CallRoomPlanTier> {
  const admission = await resolveCommunityInferenceFundingAdmission(ctx, communityId, nowMs);
  if (!admission.ok) return "free";
  return founderPlanTierHasProactiveAgent(admission.planTier) ? "chief_of_staff" : "guide";
}

async function canHostEventCall(ctx: any, event: any, userId: any): Promise<boolean> {
  if (isPodEvent(event)) {
    return await requirePodEventManager(ctx, event.communityId, event.podChannelId, userId)
      .then(() => true)
      .catch(() => false);
  }
  return await requireCommunityManager({ ctx, communityId: event.communityId, userId })
    .then(() => true)
    .catch(() => false);
}

function utcMonthStartMs(nowMs: number): number {
  const d = new Date(nowMs);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1, 0, 0, 0, 0);
}

async function readMonthlyParticipantMinutesUsed(
  ctx: any,
  communityId: any,
  nowMs: number,
): Promise<number> {
  const monthStart = utcMonthStartMs(nowMs);
  const rows: any[] = await ctx.db
    .query("communityCallRooms")
    .withIndex("by_community_startedAt", (q: any) =>
      q.eq("communityId", communityId).gte("startedAt", monthStart),
    )
    .take(ROOM_MONTHLY_SCAN_LIMIT);
  let total = 0;
  for (const row of rows) {
    if (typeof row.estimatedParticipantMinutes === "number" && row.estimatedParticipantMinutes > 0) {
      total += row.estimatedParticipantMinutes;
    } else if (row.status === "live") {
      // Conservative in-flight estimate while a room is open
      const elapsedMinutes = Math.max(1, Math.ceil((nowMs - Number(row.startedAt ?? nowMs)) / 60_000));
      const count = Array.isArray(row.attendedUserIds) ? Math.max(1, row.attendedUserIds.length) : 1;
      total += elapsedMinutes * count;
    }
  }
  return total;
}

function pickUserDisplayName(user: any): string {
  const candidate = String(
    user?.displayName ?? user?.name ?? user?.username ?? user?.handle ?? "Member",
  )
    .replace(/\s+/g, " ")
    .trim();
  return (candidate || "Member").slice(0, 80);
}

function pickUserAvatarUrl(user: any): string | null {
  const raw = String(user?.avatarUrl ?? user?.imageUrl ?? "").trim();
  if (!raw || raw.length > 1_000) return null;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "https:" ? parsed.toString() : null;
  } catch {
    return null;
  }
}

function parseIsoMsSafe(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) return Math.floor(raw);
  if (typeof raw !== "string" || !raw.trim()) return null;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : null;
}

async function computeRoomStatusForViewer(params: {
  ctx: any;
  communityId: any;
  eventIdRaw: string;
  delegated?: "community_app";
  occurrenceStartsAt: number;
  userId: any;
  nowMs: number;
}): Promise<{
  status: CloudEventCallRoomStatus;
  event: any;
  room: any | null;
  limits: CallRoomPlanLimits;
  isHost: boolean;
  agentOn: boolean;
  userDisplayName: string;
  userAvatarUrl: string | null;
  alreadyAttended: boolean;
}> {
  const { ctx, communityId, eventIdRaw, occurrenceStartsAt, userId, nowMs } = params;
  await requireCommunityChatAccess({ ctx, communityId, userId });

  const eventId = ctx.db.normalizeId("communityEvents", eventIdRaw);
  const event: any = eventId ? await ctx.db.get(eventId) : null;
  if (
    !event ||
    String(event.communityId) !== String(communityId) ||
    !(await eventViewer(ctx, communityId, userId, undefined, params.delegated)(event)) ||
    !validateEventOccurrence(event, occurrenceStartsAt) ||
    isOccurrenceCancelled(event, occurrenceStartsAt)
  ) {
    throw new Error("community_event_not_found");
  }

  const community: any = await ctx.db.get(communityId);
  if (!community || !communityIsActive(community)) {
    throw new Error("community_not_found");
  }

  const [tier, isHost, agentOn, room, monthlyUsed, userDoc] = await Promise.all([
    resolveCommunityCallRoomTier(ctx, communityId, nowMs),
    params.delegated ? false : canHostEventCall(ctx, event, userId),
    communityAgentIsOn(ctx, communityId),
    ctx.db
      .query("communityCallRooms")
      .withIndex("by_event_occurrence", (q: any) =>
        q.eq("eventId", event._id).eq("occurrenceStartsAt", occurrenceStartsAt),
      )
      .first(),
    readMonthlyParticipantMinutesUsed(ctx, communityId, nowMs),
    ctx.db.get(userId),
  ]);

  const limits = resolveCallRoomPlanLimits(tier);
  const provider = normalizeCallRoomProvider(event.callRoomProvider);
  const callVisibility = normalizeCallVisibility(event.callVisibility);
  const configured = Boolean(readRealtimeKitEnv());
  const roomStatus: CallRoomStatus = room ? (room.status as CallRoomStatus) : "idle";
  const attendedIds: string[] = Array.isArray(room?.attendedUserIds)
    ? room.attendedUserIds.map(String)
    : [];
  const alreadyAttended = attendedIds.includes(String(userId));
  const attendeeCount = attendedIds.length;
  const endsAtMs = occurrenceEndsAtMs(event, occurrenceStartsAt);

  let joinBlockedReason: CloudEventCallRoomStatus["join_blocked_reason"] = null;
  if (provider !== "polynet") {
    joinBlockedReason = "not_polynet_room";
  } else if (!limits.allowed) {
    joinBlockedReason = "plan_required";
  } else if (!configured) {
    joinBlockedReason = "not_configured";
  } else {
    const windowResult = evaluateCallRoomJoinWindow({
      nowMs,
      startsAtMs: occurrenceStartsAt,
      endsAtMs,
      isHost,
      roomStatus,
    });
    if (!windowResult.ok) {
      joinBlockedReason = windowResult.reason;
    } else if (!alreadyAttended && attendeeCount >= limits.maxParticipants) {
      joinBlockedReason = "room_full";
    } else if (
      !alreadyAttended &&
      roomStatus !== "live" &&
      monthlyUsed >= limits.monthlyParticipantMinutes
    ) {
      joinBlockedReason = "monthly_limit_reached";
    }
  }

  return {
    status: {
      event_id: String(event._id),
      occurrence_starts_at: occurrenceStartsAt,
      call_room_provider: provider,
      call_visibility: callVisibility,
      status: roomStatus,
      attendee_count: attendeeCount,
      max_participants: limits.maxParticipants,
      monthly_minutes_used: monthlyUsed,
      monthly_minutes_limit: limits.monthlyParticipantMinutes,
      can_join_now: joinBlockedReason === null,
      join_blocked_reason: joinBlockedReason,
      is_host: isHost,
      // A private call with recording switched off must not send the conversation for transcription.
      auto_transcribe: Boolean(limits.autoTranscribe && agentOn && !(isPodEvent(event) && event.callRecordingEnabled === false)),
      auto_record: Boolean(limits.autoRecord && event.callRecordingEnabled !== false),
      realtimekit_configured: configured,
    },
    event,
    room,
    limits,
    isHost,
    agentOn,
    userDisplayName: pickUserDisplayName(userDoc),
    userAvatarUrl: pickUserAvatarUrl(userDoc),
    alreadyAttended,
  };
}

export const getEventCallRoomStatus = query({
  args: {
    userId: v.optional(v.id("users")),
    authSubject: v.optional(v.string()),
    communityId: v.id("communities"),
    eventId: v.string(),
    occurrenceStartsAt: v.number(),
  },
  handler: async (ctx, args): Promise<CloudEventCallRoomStatus> => {
    const userId = await resolveUserIdForAuthenticatedRequest({
      ctx,
      userId: args.userId,
      authSubject: args.authSubject ?? null,
    });
    const resolved = await computeRoomStatusForViewer({
      ctx,
      communityId: args.communityId,
      eventIdRaw: args.eventId,
      occurrenceStartsAt: args.occurrenceStartsAt,
      userId,
      nowMs: Date.now(),
    });
    return resolved.status;
  },
});

export const prepareJoinEventCallRoomInternal = internalQuery({
  args: {
    userId: v.optional(v.id("users")),
    authSubject: v.optional(v.string()),
    communityId: v.id("communities"),
    eventId: v.string(),
    occurrenceStartsAt: v.number(),
    nowMs: v.number(),
  },
  handler: async (ctx, args) => {
    const userId = await resolveUserIdForAuthenticatedRequest({
      ctx,
      userId: args.userId,
      authSubject: args.authSubject ?? null,
    });
    const resolved = await computeRoomStatusForViewer({
      ctx, communityId: args.communityId, eventIdRaw: args.eventId,
      occurrenceStartsAt: args.occurrenceStartsAt, userId, nowMs: args.nowMs,
    });
    return prepareRoomJoin(ctx, userId, args.communityId, args.occurrenceStartsAt, resolved);
  },
});

async function prepareRoomJoin(
  ctx: QueryCtx, userId: Id<"users">, communityId: Id<"communities">,
  occurrenceStartsAt: number, resolved: Awaited<ReturnType<typeof computeRoomStatusForViewer>>,
) {
  if (!resolved.status.can_join_now) {
    throw new Error(`call_room_${resolved.status.join_blocked_reason ?? "unavailable"}`);
  }
  const community = await ctx.db.get(communityId);
  const agentConfig = await ctx.db
    .query("communityAgentConfigs")
    .withIndex("by_community_updatedAt", q => q.eq("communityId", communityId))
    .order("desc")
    .first();
  return {
    userId,
    // Words the transcriber should hear right: the product, the community, the guide.
    transcriptKeywords: callTranscriptKeywords([community?.name, agentConfig?.agentDisplayName]),
    // The host's name for the guide; never the community's name ("test is listening").
    guideName: String(agentConfig?.agentDisplayName ?? "").replace(/\s+/g, " ").trim().slice(0, 80) || "Guide",
    communityId,
    eventId: resolved.event._id,
    podChannelId: resolved.event.podChannelId ?? undefined,
    scopeKey: scopeForEvent(resolved.event),
    occurrenceStartsAt,
    title: String(resolved.event.title ?? "Community call").slice(0, 140),
    isHost: resolved.isHost,
    transcribeOnEnd: resolved.status.auto_transcribe,
    recordOnStart: Boolean(resolved.status.auto_record && readR2RecordingEnv()),
    callVisibility: resolved.status.call_visibility,
    existingMeetingId: resolved.room?.providerMeetingId
      ? String(resolved.room.providerMeetingId)
      : null,
    existingRoomId: resolved.room?._id ?? null,
    userDisplayName: resolved.userDisplayName,
    userAvatarUrl: resolved.userAvatarUrl,
    maxParticipants: resolved.limits.maxParticipants,
  };
}

export function connectedMemberRoom(
  ctx: QueryCtx, actor: ConnectedMemberActor, eventIdRaw: string, occurrenceStartsAt: number,
) {
  return computeRoomStatusForViewer({
    ctx, communityId: actor.communityId, userId: actor.userId, eventIdRaw, occurrenceStartsAt,
    nowMs: Date.now(), delegated: actor.principalKind,
  });
}

// Read, authorize and consume in one transaction. A concurrent redeemer
// must retry against the redeemed row before it can reach RealtimeKit.
export const consumeConnectedAppCallHandoffInternal = internalMutation({
  args: { communitySlug: v.string(), tokenHash: v.string() },
  handler: async (ctx, args) => {
    const userId = await resolveUserIdForAuthenticatedRequest({ ctx });
    const now = Date.now();
    const handoff = await ctx.db.query("connectedAppCallHandoffs")
      .withIndex("by_tokenHash", q => q.eq("tokenHash", args.tokenHash)).unique();
    if (!handoff || handoff.userId !== userId || handoff.redeemedAt != null ||
        now >= handoff.expiresAt || now >= handoff.createdAt + 60_000) {
      throw new Error("call_handoff_invalid");
    }
    const [app, session] = await Promise.all([
      ctx.db.query("connectedApps").withIndex("by_appId", q => q.eq("appId", handoff.appId)).unique(),
      ctx.db.get(handoff.sessionId),
    ]);
    const auth = await resolveConnectedMemberSession(ctx, app, session, ["member:read", "member:write"]);
    if (auth.error || auth.actor.userId !== userId || auth.actor.communityId !== handoff.communityId ||
        auth.community.slug !== args.communitySlug) throw new Error("call_handoff_invalid");
    const resolved = await connectedMemberRoom(ctx, auth.actor, handoff.eventId, handoff.occurrenceStartsAtMs);
    const prep = await prepareRoomJoin(ctx, userId, handoff.communityId, handoff.occurrenceStartsAtMs, resolved);
    await ctx.db.patch(handoff._id, { redeemedAt: now });
    return prep;
  },
});

export const purgeExpiredConnectedAppCallHandoffsInternal = internalMutation({
  args: {},
  handler: async ctx => {
    const now = Date.now();
    const expired = await ctx.db.query("connectedAppCallHandoffs")
      .withIndex("by_expiresAt", q => q.lte("expiresAt", now)).take(500);
    for (const row of expired) await ctx.db.delete(row._id);
    return expired.length;
  },
});

export const ensureCallRoomRecordInternal = internalMutation({
  args: {
    communityId: v.id("communities"),
    scopeKey: v.string(),
    eventId: v.id("communityEvents"),
    occurrenceStartsAt: v.number(),
    podChannelId: v.optional(v.id("communityChannels")),
    providerMeetingId: v.string(),
    transcribeOnEnd: v.boolean(),
    recordOnStart: v.boolean(),
    userId: v.id("users"),
    maxParticipants: v.number(),
    nowMs: v.number(),
  },
  handler: async (ctx, args): Promise<{ roomId: any; providerMeetingId: string }> => {
    const existing: any = await ctx.db
      .query("communityCallRooms")
      .withIndex("by_event_occurrence", (q: any) =>
        q.eq("eventId", args.eventId).eq("occurrenceStartsAt", args.occurrenceStartsAt),
      )
      .first();

    if (existing) {
      const prevIds: any[] = Array.isArray(existing.attendedUserIds) ? existing.attendedUserIds : [];
      const alreadyIn = prevIds.some((id: any) => String(id) === String(args.userId));
      if (!alreadyIn && prevIds.length >= args.maxParticipants) {
        throw new Error("call_room_room_full");
      }
      const nextAttended = alreadyIn ? prevIds : [...prevIds, args.userId];
      await ctx.db.patch(existing._id, {
        status: existing.status === "completed" ? "completed" : "live",
        attendedUserIds: nextAttended,
        updatedAt: args.nowMs,
      });
      return {
        roomId: existing._id,
        providerMeetingId: String(existing.providerMeetingId),
      };
    }

    const roomId = await ctx.db.insert("communityCallRooms", {
      communityId: args.communityId,
      scopeKey: args.scopeKey,
      eventId: args.eventId,
      occurrenceStartsAt: args.occurrenceStartsAt,
      ...(args.podChannelId ? { podChannelId: args.podChannelId } : {}),
      provider: "cloudflare_realtimekit",
      providerMeetingId: args.providerMeetingId,
      status: "live",
      transcribeOnEnd: args.transcribeOnEnd,
      recordOnStart: args.recordOnStart,
      createdByUserId: args.userId,
      attendedUserIds: [args.userId],
      startedAt: args.nowMs,
      createdAt: args.nowMs,
      updatedAt: args.nowMs,
    });
    return { roomId, providerMeetingId: args.providerMeetingId };
  },
});

export const joinEventCallRoom = action({
  args: {
    userId: v.optional(v.id("users")),
    authSubject: v.optional(v.string()),
    communityId: v.id("communities"),
    eventId: v.string(),
    occurrenceStartsAt: v.number(),
  },
  handler: async (ctx, args): Promise<CloudJoinEventCallRoomResult> => {
    const env = readRealtimeKitEnv();
    if (!env) {
      throw new Error("call_room_not_configured");
    }
    const nowMs = Date.now();
    const prep = await ctx.runQuery(
      internalRefs.communityCallRooms.prepareJoinEventCallRoomInternal,
      {
        userId: args.userId,
        authSubject: args.authSubject,
        communityId: args.communityId,
        eventId: args.eventId,
        occurrenceStartsAt: args.occurrenceStartsAt,
        nowMs,
      },
    );

    return provisionCallParticipant(ctx, env, prep);
  },
});

export const redeemConnectedAppCallHandoff = action({
  args: { communitySlug: v.string(), handoffToken: v.string() },
  handler: async (ctx, args) => {
    if (!await ctx.auth.getUserIdentity() || !/^pch_[a-f0-9]{64}$/.test(args.handoffToken)) {
      throw new Error("call_handoff_invalid");
    }
    const env = readRealtimeKitEnv();
    if (!env) throw new Error("call_room_not_configured");
    const prep: Awaited<ReturnType<typeof prepareRoomJoin>> = await ctx.runMutation(
      internalRefs.communityCallRooms.consumeConnectedAppCallHandoffInternal,
      { communitySlug: args.communitySlug, tokenHash: await sha256Hex(args.handoffToken) },
    );
    const joined = await provisionCallParticipant(ctx, env, { ...prep, isHost: false });
    return {
      ...joined, community_id: String(prep.communityId), event_id: String(prep.eventId),
      occurrence_starts_at_ms: prep.occurrenceStartsAt, is_host: false as const,
    };
  },
});

async function provisionCallParticipant(
  ctx: ActionCtx, env: NonNullable<ReturnType<typeof readRealtimeKitEnv>>,
  prep: Awaited<ReturnType<typeof prepareRoomJoin>>,
) {
  const baseUrl = `${CLOUDFLARE_API_BASE}/accounts/${encodeURIComponent(env.accountId)}/realtime/kit/${encodeURIComponent(env.appId)}`;
  const authHeaders = {
    Authorization: `Bearer ${env.apiToken}`,
    "Content-Type": "application/json",
  };

  let meetingId: string = prep.existingMeetingId ?? "";
  if (!meetingId) {
    const createRes = await fetch(`${baseUrl}/meetings`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        title: prep.title,
        transcribe_on_end: Boolean(prep.transcribeOnEnd),
        summarize_on_end: false,
        ...(prep.transcribeOnEnd
          ? {
              ai_config: {
                transcription: {
                  language: "en",
                  ...(prep.transcriptKeywords?.length ? { keywords: prep.transcriptKeywords } : {}),
                },
              },
            }
          : {}),
      }),
    });
    if (!createRes.ok) {
      const text = await createRes.text().catch(() => "");
      console.error("realtimekit_create_meeting_failed", {
        status: createRes.status,
        body: text.slice(0, 300),
      });
      throw new Error("call_room_provider_create_failed");
    }
    const createJson: any = await createRes.json();
    meetingId = String(createJson?.data?.id ?? createJson?.result?.id ?? createJson?.id ?? "").trim();
    if (!meetingId) {
      throw new Error("call_room_provider_create_failed");
    }
  }

  // Dedupe concurrent first-join races: always use the winning room's providerMeetingId.
  // Recording is started asynchronously once Cloudflare fires `meeting.started`
  // (after a participant's WebRTC session is actually active in the room).
  const ensured = await ctx.runMutation(
    internalRefs.communityCallRooms.ensureCallRoomRecordInternal,
    {
      communityId: prep.communityId,
      scopeKey: prep.scopeKey,
      eventId: prep.eventId,
      occurrenceStartsAt: prep.occurrenceStartsAt,
      podChannelId: prep.podChannelId,
      providerMeetingId: meetingId,
      transcribeOnEnd: prep.transcribeOnEnd,
      recordOnStart: prep.recordOnStart,
      userId: prep.userId,
      maxParticipants: prep.maxParticipants,
      nowMs: Date.now(),
    },
  );
  meetingId = ensured.providerMeetingId;

  const participantBody: Record<string, unknown> = {
    name: prep.userDisplayName,
    preset_name: prep.isHost ? "group_call_host" : "group_call_participant",
    custom_participant_id: String(prep.userId),
  };
  if (prep.userAvatarUrl) {
    participantBody.picture = prep.userAvatarUrl;
  }

  const joinRes = await fetch(
    `${baseUrl}/meetings/${encodeURIComponent(meetingId)}/participants`,
    {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify(participantBody),
    },
  );
  if (!joinRes.ok) {
    const text = await joinRes.text().catch(() => "");
    console.error("realtimekit_add_participant_failed", {
      status: joinRes.status,
      body: text.slice(0, 300),
    });
    throw new Error("call_room_provider_join_failed");
  }
  const joinJson: any = await joinRes.json();
  const authToken = String(
    joinJson?.data?.token ??
      joinJson?.data?.authToken ??
      joinJson?.result?.token ??
      joinJson?.token ??
      "",
  ).trim();
  if (!authToken) {
    throw new Error("call_room_provider_join_failed");
  }

  return {
    auth_token: authToken,
    meeting_id: meetingId,
    title: prep.title,
    is_host: prep.isHost,
    transcribe_on_end: prep.transcribeOnEnd,
    record_on_start: prep.recordOnStart,
    call_visibility: prep.callVisibility,
    guide_name: String(prep.guideName ?? "").slice(0, 80) || "Guide",
  };
}


export const recordRealtimeKitWebhookEventInternal = internalMutation({
  args: {
    eventType: v.string(),
    webhookUuid: v.optional(v.string()),
    meetingId: v.string(),
    sessionId: v.optional(v.string()),
    startedAtIso: v.optional(v.string()),
    endedAtIso: v.optional(v.string()),
    transcriptDownloadUrl: v.optional(v.string()),
    chatDownloadUrl: v.optional(v.string()),
    recordingId: v.optional(v.string()),
    recordingStatus: v.optional(v.string()),
    recordingDurationSeconds: v.optional(v.number()),
    recordingPath: v.optional(v.string()),
    recordingFileName: v.optional(v.string()),
    nowMs: v.number(),
  },
  handler: async (ctx, args) => {
    const room: any = await ctx.db
      .query("communityCallRooms")
      .withIndex("by_providerMeetingId", (q: any) => q.eq("providerMeetingId", args.meetingId))
      .first();
    if (!room) {
      return { ok: true, matched: false };
    }
    if (args.webhookUuid && room.lastWebhookUuid === args.webhookUuid) {
      return { ok: true, matched: true, duplicate: true };
    }

    const startedMs = parseIsoMsSafe(args.startedAtIso) ?? Number(room.startedAt ?? args.nowMs);
    const endedMs = parseIsoMsSafe(args.endedAtIso) ?? args.nowMs;
    const durationSeconds = Math.max(0, Math.round((endedMs - startedMs) / 1000));
    const attendeeCount = Array.isArray(room.attendedUserIds)
      ? Math.max(1, room.attendedUserIds.length)
      : 1;

    if (args.eventType === "meeting.started") {
      await ctx.db.patch(room._id, {
        status: "live",
        ...(args.sessionId ? { latestSessionId: args.sessionId } : {}),
        ...(args.webhookUuid ? { lastWebhookUuid: args.webhookUuid } : {}),
        updatedAt: args.nowMs,
      });

      if (room.recordOnStart) {
        await ctx.scheduler.runAfter(
          0,
          internalRefs.communityCallRooms.startRealtimeKitRecordingInternal,
          {
            roomId: room._id,
            meetingId: args.meetingId,
          },
        );
      }

      return { ok: true, matched: true, startedRecording: Boolean(room.recordOnStart) };
    }

    if (args.eventType === "meeting.ended") {
      const cost = estimateRealtimeKitCallCostUsd({
        durationSeconds,
        participantCount: attendeeCount,
        transcribed: Boolean(room.transcribeOnEnd),
      });
      const nextStatus =
        room.status === "completed"
          ? "completed"
          : room.transcribeOnEnd
            ? "transcribing"
            : "ended";

      await ctx.db.patch(room._id, {
        status: nextStatus,
        ...(args.sessionId ? { latestSessionId: args.sessionId } : {}),
        endedAt: endedMs,
        durationSeconds,
        estimatedParticipantMinutes: cost.participantMinutes,
        ...(args.webhookUuid ? { lastWebhookUuid: args.webhookUuid } : {}),
        updatedAt: args.nowMs,
      });

      if (durationSeconds > 0) {
        const sessionKey = args.sessionId || `${args.meetingId}:${endedMs}`;
        await recordProviderCostEntry(ctx, {
          costKey: `realtimekit_call:${sessionKey}`,
          communityId: room.communityId,
          userId: room.createdByUserId,
          category: "voice",
          component: "call_room_realtimekit",
          provider: "cloudflare_realtimekit",
          resourceId: args.meetingId,
          periodStart: startedMs,
          periodEnd: endedMs,
          quantityKind: "participant_minutes",
          quantity: cost.participantMinutes,
          rawVendorCostUsd: cost.totalUsd,
          evidence: "estimated",
          billingDisposition: "platform_absorbed",
          metadata: {
            event_id: String(room.eventId),
            occurrence_starts_at: room.occurrenceStartsAt,
            duration_seconds: durationSeconds,
            participant_count: attendeeCount,
            transcribed: Boolean(room.transcribeOnEnd),
          },
          nowMs: args.nowMs,
        });
      }

      const chatSessionId = args.sessionId ?? room.latestSessionId;
      if (chatSessionId) {
        await ctx.scheduler.runAfter(
          CALL_CHAT_FALLBACK_DELAY_MS,
          internalRefs.communityCallRooms.ingestRealtimeKitChatInternal,
          { roomId: room._id, sessionId: chatSessionId },
        );
      }

      return { ok: true, matched: true, status: nextStatus };
    }

    if (args.eventType === "meeting.chatSynced") {
      await ctx.db.patch(room._id, {
        ...(args.sessionId ? { latestSessionId: args.sessionId } : {}),
        ...(args.webhookUuid ? { lastWebhookUuid: args.webhookUuid } : {}),
        updatedAt: args.nowMs,
      });
      await ctx.scheduler.runAfter(0, internalRefs.communityCallRooms.ingestRealtimeKitChatInternal, {
        roomId: room._id,
        ...(args.sessionId ?? room.latestSessionId
          ? { sessionId: args.sessionId ?? room.latestSessionId }
          : {}),
        ...(args.chatDownloadUrl ? { chatDownloadUrl: args.chatDownloadUrl } : {}),
      });
      return { ok: true, matched: true, scheduledChat: true };
    }

    if (args.eventType === "meeting.transcript") {
      if (room.status === "completed" && room.callMemoryId) {
        return { ok: true, matched: true, alreadyCompleted: true };
      }
      await ctx.db.patch(room._id, {
        status: "transcribing",
        ...(args.sessionId ? { latestSessionId: args.sessionId } : {}),
        ...(args.webhookUuid ? { lastWebhookUuid: args.webhookUuid } : {}),
        updatedAt: args.nowMs,
      });

      if (room.transcribeOnEnd) {
        await ctx.scheduler.runAfter(
          0,
          internalRefs.communityCallRooms.ingestRealtimeKitTranscriptInternal,
          {
            roomId: room._id,
            meetingId: args.meetingId,
            sessionId: args.sessionId ?? room.latestSessionId ?? undefined,
            transcriptDownloadUrl: args.transcriptDownloadUrl ?? undefined,
            nowMs: args.nowMs,
          },
        );
      }

      return { ok: true, matched: true, scheduledIngest: Boolean(room.transcribeOnEnd) };
    }

    if (args.eventType === "recording.statusUpdate") {
      const normalizedRecStatus = String(args.recordingStatus ?? "").trim().toUpperCase();
      const scope = String(room.scopeKey) as ScopeKey;
      const existingMemory = await callMemoryForOccurrence(
        ctx,
        scope,
        room.eventId,
        Number(room.occurrenceStartsAt),
      );
      const event: any = await ctx.db.get(room.eventId);

      if (normalizedRecStatus === "UPLOADED") {
        const fallback = buildCallRecordingR2Location({
          communityId: String(room.communityId),
          eventId: String(room.eventId),
          occurrenceStartsAt: Number(room.occurrenceStartsAt),
        });
        const storageKey = resolveCallRecordingR2Key({
          path: args.recordingPath,
          fileName: args.recordingFileName,
          fallbackPath: fallback.path,
          fallbackKey: fallback.objectKey,
        });
        const recDuration =
          typeof args.recordingDurationSeconds === "number" &&
          Number.isFinite(args.recordingDurationSeconds) &&
          args.recordingDurationSeconds > 0
            ? Math.round(args.recordingDurationSeconds)
            : typeof room.durationSeconds === "number" && room.durationSeconds > 0
              ? room.durationSeconds
              : undefined;

        let callMemoryId: any = existingMemory?._id ?? null;
        if (existingMemory) {
          await ctx.db.patch(existingMemory._id, {
            recordingStorageKey: storageKey,
            ...(recDuration ? { recordingDurationSeconds: recDuration } : {}),
            recordingStatus: "ready",
            updatedAt: args.nowMs,
          });
        } else {
          const visibility: CallMemoryVisibility = normalizeCallVisibility(event?.callVisibility);
          callMemoryId = await insertCallMemory(ctx, scope, {
            communityId: room.communityId,
            eventId: room.eventId,
            occurrenceStartsAt: Number(room.occurrenceStartsAt),
            ...(room.podChannelId ? { podChannelId: room.podChannelId } : {}),
            title: String(event?.title ?? "Community call"),
            visibility,
            recordingStorageKey: storageKey,
            ...(recDuration ? { recordingDurationSeconds: recDuration } : {}),
            recordingStatus: "ready",
            consentConfirmedAt: Number(room.startedAt ?? args.nowMs),
            consentConfirmedByUserId: room.createdByUserId,
            transcriptText: "",
            summaryMd: "",
            takeaways: [],
            decisions: [],
            actionItems: [],
            openQuestions: [],
            status: room.transcribeOnEnd ? "processing" : "ready",
            createdByUserId: room.createdByUserId,
            updatedByUserId: room.createdByUserId,
            createdAt: args.nowMs,
            updatedAt: args.nowMs,
          });
        }

        await ctx.db.patch(room._id, {
          ...(callMemoryId ? { callMemoryId } : {}),
          ...(args.webhookUuid ? { lastWebhookUuid: args.webhookUuid } : {}),
          updatedAt: args.nowMs,
        });

        if (recDuration && recDuration > 0) {
          const exportCostUsd =
            Math.round((recDuration / 60) * REALTIMEKIT_RECORDING_EXPORT_USD_PER_MIN * 100_000) /
            100_000;
          await recordProviderCostEntry(ctx, {
            costKey: `realtimekit_recording:${args.recordingId || `${args.meetingId}:${args.nowMs}`}`,
            communityId: room.communityId,
            userId: room.createdByUserId,
            category: "voice",
            component: "call_room_realtimekit",
            provider: "cloudflare_realtimekit",
            resourceId: args.recordingId ?? args.meetingId,
            periodStart: Number(room.startedAt ?? args.nowMs),
            periodEnd: args.nowMs,
            quantityKind: "recording_seconds",
            quantity: recDuration,
            rawVendorCostUsd: exportCostUsd,
            evidence: "estimated",
            billingDisposition: "platform_absorbed",
            metadata: {
              kind: "recording_export",
              event_id: String(room.eventId),
              occurrence_starts_at: room.occurrenceStartsAt,
              storage_key: storageKey,
            },
            nowMs: args.nowMs,
          });
        }

        return { ok: true, matched: true, recordingReady: true, callMemoryId };
      }

      if (normalizedRecStatus === "ERRORED" || normalizedRecStatus === "FAILED") {
        if (existingMemory) {
          await ctx.db.patch(existingMemory._id, {
            recordingStatus: "failed",
            updatedAt: args.nowMs,
          });
        }
        return { ok: true, matched: true, recordingFailed: true };
      }

      return { ok: true, matched: true, recordingStatus: normalizedRecStatus || "unknown" };
    }

    return { ok: true, matched: true, ignored: true };
  },
});

export const readCallRoomForIngestInternal = internalQuery({
  args: {
    roomId: v.id("communityCallRooms"),
  },
  handler: async (ctx, args) => {
    const room: any = await ctx.db.get(args.roomId);
    if (!room) return null;
    const event: any = await ctx.db.get(room.eventId);
    if (!event) return null;
    return {
      roomId: room._id,
      communityId: room.communityId,
      scopeKey: String(room.scopeKey) as ScopeKey,
      eventId: room.eventId,
      occurrenceStartsAt: Number(room.occurrenceStartsAt),
      podChannelId: room.podChannelId ?? undefined,
      title: String(event.title ?? "Community call"),
      callVisibility: normalizeCallVisibility(event.callVisibility),
      createdByUserId: room.createdByUserId,
      startedAt: Number(room.startedAt),
      status: String(room.status),
      callMemoryId: room.callMemoryId ?? null,
    };
  },
});

export const commitRealtimeKitCallMemoryInternal = internalMutation({
  args: {
    roomId: v.id("communityCallRooms"),
    transcriptText: v.optional(v.string()),
    failureMessage: v.optional(v.string()),
    nowMs: v.number(),
  },
  handler: async (ctx, args) => {
    const room: any = await ctx.db.get(args.roomId);
    if (!room) return { ok: false };

    if (args.failureMessage) {
      await ctx.db.patch(room._id, {
        status: "failed",
        failureMessage: args.failureMessage.slice(0, 300),
        updatedAt: args.nowMs,
      });
      return { ok: false, failed: true };
    }

    const cleanedTranscript = normalizeCallTranscript(args.transcriptText ?? "");
    if (cleanedTranscript.length < CALL_TRANSCRIPT_MIN_CHARS) {
      // Short/silent room (e.g., someone joined and left immediately): complete cleanly.
      await ctx.db.patch(room._id, {
        status: "completed",
        failureMessage: undefined,
        updatedAt: args.nowMs,
      });
      return { ok: true, skippedTooShort: true };
    }

    const event: any = await ctx.db.get(room.eventId);
    if (!event) {
      await ctx.db.patch(room._id, {
        status: "failed",
        failureMessage: "Event not found for call room.",
        updatedAt: args.nowMs,
      });
      return { ok: false };
    }

    const scope = String(room.scopeKey) as ScopeKey;
    const visibility: CallMemoryVisibility = normalizeCallVisibility(event.callVisibility);
    const existing = await callMemoryForOccurrence(
      ctx,
      scope,
      room.eventId,
      Number(room.occurrenceStartsAt),
    );

    let callMemoryId: any;
    if (existing) {
      await ctx.db.patch(existing._id, {
        title: String(event.title ?? existing.title ?? "Community call"),
        visibility,
        consentConfirmedAt: Number(room.startedAt ?? args.nowMs),
        consentConfirmedByUserId: room.createdByUserId,
        transcriptText: cleanedTranscript,
        status: "processing",
        errorMessage: undefined,
        updatedByUserId: room.createdByUserId,
        updatedAt: args.nowMs,
      });
      callMemoryId = existing._id;
    } else {
      callMemoryId = await insertCallMemory(ctx, scope, {
        communityId: room.communityId,
        eventId: room.eventId,
        occurrenceStartsAt: Number(room.occurrenceStartsAt),
        ...(room.podChannelId ? { podChannelId: room.podChannelId } : {}),
        title: String(event.title ?? "Community call"),
        visibility,
        consentConfirmedAt: Number(room.startedAt ?? args.nowMs),
        consentConfirmedByUserId: room.createdByUserId,
        transcriptText: cleanedTranscript,
        summaryMd: "",
        takeaways: [],
        decisions: [],
        actionItems: [],
        openQuestions: [],
        status: "processing",
        createdByUserId: room.createdByUserId,
        updatedByUserId: room.createdByUserId,
        createdAt: args.nowMs,
        updatedAt: args.nowMs,
      });
    }

    await ctx.db.patch(room._id, {
      status: "completed",
      callMemoryId,
      failureMessage: undefined,
      updatedAt: args.nowMs,
    });

    await ctx.scheduler.runAfter(0, internalRefs.communityCallMemory.processCallMemoryInternal, {
      callMemoryId,
      expectedUpdatedAt: args.nowMs,
    });

    return { ok: true, callMemoryId };
  },
});

export const ingestRealtimeKitTranscriptInternal = internalAction({
  args: {
    roomId: v.id("communityCallRooms"),
    meetingId: v.string(),
    sessionId: v.optional(v.string()),
    transcriptDownloadUrl: v.optional(v.string()),
    nowMs: v.number(),
  },
  handler: async (ctx, args) => {
    const job = await ctx.runQuery(
      internalRefs.communityCallRooms.readCallRoomForIngestInternal,
      { roomId: args.roomId },
    );
    if (!job || (job.status === "completed" && job.callMemoryId)) {
      return { ok: true, skipped: true };
    }

    let rawTranscriptBody = "";
    const downloadUrl = String(args.transcriptDownloadUrl ?? "").trim();

    try {
      if (downloadUrl) {
        if (!isAllowedRealtimeKitDownloadUrl(downloadUrl)) {
          throw new Error("untrusted_transcript_download_url");
        }
        // Presigned R2 URL: never forward Cloudflare API Bearer token.
        const res = await fetch(downloadUrl, { method: "GET" });
        if (!res.ok) {
          throw new Error(`transcript_download_http_${res.status}`);
        }
        rawTranscriptBody = await res.text();
      } else if (args.sessionId) {
        const env = readRealtimeKitEnv();
        if (!env) throw new Error("realtimekit_not_configured");
        const url = `${CLOUDFLARE_API_BASE}/accounts/${encodeURIComponent(env.accountId)}/realtime/kit/${encodeURIComponent(env.appId)}/sessions/${encodeURIComponent(args.sessionId)}/transcript?format=JSON`;
        const res = await fetch(url, {
          method: "GET",
          headers: { Authorization: `Bearer ${env.apiToken}` },
        });
        if (!res.ok) {
          throw new Error(`transcript_api_http_${res.status}`);
        }
        const apiBody = await res.text();
        // Cloudflare RealtimeKit's /sessions/{id}/transcript endpoint returns a JSON
        // wrapper with a presigned R2 `data.transcript_download_url`. Follow it cleanly.
        let nestedDownloadUrl = "";
        try {
          const parsedApi: any = JSON.parse(apiBody);
          nestedDownloadUrl = String(
            parsedApi?.data?.transcript_download_url ??
              parsedApi?.data?.transcriptDownloadUrl ??
              parsedApi?.transcript_download_url ??
              parsedApi?.transcriptDownloadUrl ??
              "",
          ).trim();
        } catch {
          nestedDownloadUrl = "";
        }
        if (nestedDownloadUrl) {
          if (!isAllowedRealtimeKitDownloadUrl(nestedDownloadUrl)) {
            throw new Error("untrusted_transcript_download_url");
          }
          const dlRes = await fetch(nestedDownloadUrl, { method: "GET" });
          if (!dlRes.ok) {
            throw new Error(`transcript_download_http_${dlRes.status}`);
          }
          rawTranscriptBody = await dlRes.text();
        } else {
          rawTranscriptBody = apiBody;
        }
      } else {
        throw new Error("missing_transcript_source");
      }
    } catch (error) {
      const message =
        error instanceof Error ? error.message.slice(0, 200) : "transcript_fetch_failed";
      await ctx.runMutation(
        internalRefs.communityCallRooms.commitRealtimeKitCallMemoryInternal,
        {
          roomId: args.roomId,
          failureMessage: `Couldn't fetch call transcript (${message}). You can still paste or upload it manually.`,
          nowMs: Date.now(),
        },
      );
      return { ok: false, error: message };
    }

    const formatted = formatRealtimeKitTranscript(rawTranscriptBody);
    // Read the chat first so the recap sees it too (best effort).
    if (args.sessionId) {
      try {
        const chatState = await ctx.runQuery(
          internalRefs.communityCallRooms.readCallChatStateInternal,
          { roomId: args.roomId },
        );
        if (chatState && !chatState.imported) {
          const messages = await fetchRealtimeKitChat({ sessionId: args.sessionId });
          await ctx.runMutation(internalRefs.communityCallRooms.storeRealtimeKitCallChatInternal, {
            roomId: args.roomId,
            messages: toStoredChat(messages),
            nowMs: Date.now(),
          });
        }
      } catch {
        // The chat can still arrive later via the chatSynced webhook.
      }
    }
    return await ctx.runMutation(
      internalRefs.communityCallRooms.commitRealtimeKitCallMemoryInternal,
      {
        roomId: args.roomId,
        transcriptText: formatted,
        nowMs: Date.now(),
      },
    );
  },
});

// "Polynet" first (it was heard as "Pollinut"), then names from the community.
export function callTranscriptKeywords(names: unknown[]): string[] {
  const out: string[] = ["Polynet"];
  for (const raw of names) {
    const name = String(raw ?? "").replace(/\s+/g, " ").trim().slice(0, 60);
    if (name && !out.some((word) => word.toLowerCase() === name.toLowerCase())) out.push(name);
  }
  return out.slice(0, 10);
}

function toStoredChat(messages: CallChatMessage[]) {
  return messages
    .slice(0, CALL_CHAT_MAX_MESSAGES)
    .map((message) => ({ atMs: message.at_ms, name: message.name, text: message.text }));
}

// Downloads a session's chat dump. The download URL is presigned: never send
// the Cloudflare API token to it.
async function fetchRealtimeKitChat(params: {
  sessionId?: string;
  chatDownloadUrl?: string;
}): Promise<CallChatMessage[]> {
  let downloadUrl = String(params.chatDownloadUrl ?? "").trim();
  if (!downloadUrl) {
    if (!params.sessionId) throw new Error("missing_chat_source");
    const env = readRealtimeKitEnv();
    if (!env) throw new Error("realtimekit_not_configured");
    const url = `${CLOUDFLARE_API_BASE}/accounts/${encodeURIComponent(env.accountId)}/realtime/kit/${encodeURIComponent(env.appId)}/sessions/${encodeURIComponent(params.sessionId)}/chat`;
    const res = await fetch(url, {
      method: "GET",
      headers: { Authorization: `Bearer ${env.apiToken}` },
    });
    if (res.status === 404) return [];
    if (!res.ok) throw new Error(`chat_api_http_${res.status}`);
    const body: any = await res.json().catch(() => null);
    downloadUrl = String(
      body?.data?.chat_download_url ?? body?.data?.chatDownloadUrl ?? body?.chat_download_url ?? "",
    ).trim();
    if (!downloadUrl) return [];
  }
  if (!isAllowedRealtimeKitChatDownloadUrl(downloadUrl)) {
    throw new Error("untrusted_chat_download_url");
  }
  const dl = await fetch(downloadUrl, { method: "GET" });
  if (!dl.ok) throw new Error(`chat_download_http_${dl.status}`);
  return parseRealtimeKitChatExport(await dl.text());
}

export const readCallChatStateInternal = internalQuery({
  args: { roomId: v.id("communityCallRooms") },
  handler: async (ctx, args) => {
    const room: any = await ctx.db.get(args.roomId);
    if (!room) return null;
    const memory: any = await callMemoryForOccurrence(
      ctx,
      String(room.scopeKey) as ScopeKey,
      room.eventId,
      Number(room.occurrenceStartsAt),
    );
    return { imported: typeof memory?.chatImportedAt === "number" };
  },
});

export const ingestRealtimeKitChatInternal = internalAction({
  args: {
    roomId: v.id("communityCallRooms"),
    sessionId: v.optional(v.string()),
    chatDownloadUrl: v.optional(v.string()),
  },
  handler: async (ctx, args): Promise<{ ok: boolean; skipped?: boolean; stored?: number; error?: string }> => {
    const state = await ctx.runQuery(internalRefs.communityCallRooms.readCallChatStateInternal, {
      roomId: args.roomId,
    });
    if (!state) return { ok: false, error: "room_not_found" };
    if (state.imported) return { ok: true, skipped: true };
    let messages: CallChatMessage[];
    try {
      messages = await fetchRealtimeKitChat(args);
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message.slice(0, 200) : "chat_fetch_failed" };
    }
    const stored = await ctx.runMutation(
      internalRefs.communityCallRooms.storeRealtimeKitCallChatInternal,
      { roomId: args.roomId, messages: toStoredChat(messages), nowMs: Date.now() },
    );
    return { ok: true, stored: stored.stored };
  },
});

// Keeps the chat with the call. Never bumps the call memory's updatedAt: a recap
// job in flight checks it and would otherwise throw its work away.
export const storeRealtimeKitCallChatInternal = internalMutation({
  args: {
    roomId: v.id("communityCallRooms"),
    messages: v.array(v.object({ atMs: v.number(), name: v.string(), text: v.string() })),
    nowMs: v.number(),
  },
  handler: async (ctx, args): Promise<{ stored: number; skipped?: boolean }> => {
    const room: any = await ctx.db.get(args.roomId);
    if (!room) return { stored: 0, skipped: true };
    const scope = String(room.scopeKey) as ScopeKey;
    const memory: any = await callMemoryForOccurrence(
      ctx,
      scope,
      room.eventId,
      Number(room.occurrenceStartsAt),
    );
    if (typeof memory?.chatImportedAt === "number") return { stored: 0, skipped: true };
    const chatMessages = args.messages.slice(0, CALL_CHAT_MAX_MESSAGES);
    if (memory) {
      await ctx.db.patch(memory._id, { chatMessages, chatImportedAt: args.nowMs });
      return { stored: chatMessages.length };
    }
    if (chatMessages.length === 0) return { stored: 0 };
    const event: any = await ctx.db.get(room.eventId);
    const callMemoryId = await insertCallMemory(ctx, scope, {
      communityId: room.communityId,
      eventId: room.eventId,
      occurrenceStartsAt: Number(room.occurrenceStartsAt),
      ...(room.podChannelId ? { podChannelId: room.podChannelId } : {}),
      title: String(event?.title ?? "Community call"),
      visibility: normalizeCallVisibility(event?.callVisibility),
      chatMessages,
      chatImportedAt: args.nowMs,
      consentConfirmedAt: Number(room.startedAt ?? args.nowMs),
      consentConfirmedByUserId: room.createdByUserId,
      transcriptText: "",
      summaryMd: "",
      takeaways: [],
      decisions: [],
      actionItems: [],
      openQuestions: [],
      status: room.transcribeOnEnd ? "processing" : "ready",
      createdByUserId: room.createdByUserId,
      updatedByUserId: room.createdByUserId,
      createdAt: args.nowMs,
      updatedAt: args.nowMs,
    });
    await ctx.db.patch(room._id, { callMemoryId, updatedAt: args.nowMs });
    return { stored: chatMessages.length };
  },
});

export const startRealtimeKitRecordingInternal = internalAction({
  args: {
    roomId: v.id("communityCallRooms"),
    meetingId: v.string(),
  },
  handler: async (ctx, args): Promise<{ ok: boolean; reason?: string }> => {
    const env = readRealtimeKitEnv();
    const r2Env = readR2RecordingEnv();
    if (!env || !r2Env) {
      return { ok: false, reason: "not_configured" };
    }
    const job = await ctx.runQuery(
      internalRefs.communityCallRooms.readCallRoomForIngestInternal,
      { roomId: args.roomId },
    );
    if (!job) {
      return { ok: false, reason: "room_not_found" };
    }

    const r2Location = buildCallRecordingR2Location({
      communityId: String(job.communityId),
      eventId: String(job.eventId),
      occurrenceStartsAt: job.occurrenceStartsAt,
    });
    const baseUrl = `${CLOUDFLARE_API_BASE}/accounts/${encodeURIComponent(env.accountId)}/realtime/kit/${encodeURIComponent(env.appId)}`;
    const res = await fetch(`${baseUrl}/recordings`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.apiToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        meeting_id: args.meetingId,
        file_name_prefix: String(job.occurrenceStartsAt),
        storage_config: {
          type: "cloudflare",
          account_id: r2Env.accountId,
          bucket: r2Env.bucket,
          region: "auto",
          path: r2Location.path,
          access_key: r2Env.accessKeyId,
          secret: r2Env.secretAccessKey,
        },
      }),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      console.warn("realtimekit_start_recording_failed", {
        status: res.status,
        meeting_id: args.meetingId,
        body: text.slice(0, 240),
      });
      return { ok: false, reason: `http_${res.status}` };
    }
    return { ok: true };
  },
});

export const authorizeCallRecordingPlaybackInternal = internalQuery({
  args: {
    userId: v.optional(v.id("users")),
    authSubject: v.optional(v.string()),
    communityId: v.id("communities"),
    callMemoryId: v.string(),
  },
  handler: async (ctx, args) => {
    const userId = await resolveUserIdForAuthenticatedRequest({
      ctx,
      userId: args.userId,
      authSubject: args.authSubject ?? null,
    });
    await requireCommunityChatAccess({ ctx, communityId: args.communityId, userId });

    const normalizedId = ctx.db.normalizeId("communityCallMemories", args.callMemoryId);
    const memory: any = normalizedId ? await ctx.db.get(normalizedId) : null;
    if (!memory || String(memory.communityId) !== String(args.communityId)) {
      throw new Error("call_recording_not_found");
    }

    const event: any = await ctx.db.get(memory.eventId);
    const audienceTarget = event ?? {
      communityId: memory.communityId,
      podChannelId: memory.podChannelId,
    };
    if (!(await eventViewer(ctx, args.communityId, userId)(audienceTarget))) {
      throw new Error("call_recording_not_found");
    }

    const isHost = await canHostEventCall(ctx, audienceTarget, userId);
    if (memory.visibility === "hosts_only" && !isHost) {
      throw new Error("call_recording_not_found");
    }

    const rawStorageKey =
      typeof memory.recordingStorageKey === "string" && memory.recordingStorageKey.trim()
        ? memory.recordingStorageKey.trim()
        : null;
    if (!rawStorageKey || memory.recordingStatus !== "ready") {
      throw new Error("call_recording_unavailable");
    }
    const fallbackLoc = buildCallRecordingR2Location({
      communityId: String(memory.communityId),
      eventId: String(memory.eventId),
      occurrenceStartsAt: Number(memory.occurrenceStartsAt),
    });
    const storageKey = resolveCallRecordingR2Key({
      fileName: rawStorageKey,
      fallbackPath: fallbackLoc.path,
      fallbackKey: fallbackLoc.objectKey,
    });

    return {
      storageKey,
      durationSeconds:
        typeof memory.recordingDurationSeconds === "number" &&
        Number.isFinite(memory.recordingDurationSeconds)
          ? memory.recordingDurationSeconds
          : null,
    };
  },
});

export const getCallRecordingPlaybackUrl = action({
  args: {
    userId: v.optional(v.id("users")),
    authSubject: v.optional(v.string()),
    communityId: v.id("communities"),
    callMemoryId: v.string(),
  },
  handler: async (
    ctx,
    args,
  ): Promise<{ playback_url: string; expires_at: number; duration_seconds: number | null }> => {
    const r2Env = readR2RecordingEnv();
    if (!r2Env) {
      throw new Error("call_recording_storage_not_configured");
    }
    const authz = await ctx.runQuery(
      internalRefs.communityCallRooms.authorizeCallRecordingPlaybackInternal,
      args,
    );
    const signed = await signR2PresignedGetUrl({
      accountId: r2Env.accountId,
      bucket: r2Env.bucket,
      key: authz.storageKey,
      accessKeyId: r2Env.accessKeyId,
      secretAccessKey: r2Env.secretAccessKey,
      expiresSeconds: 900,
    });
    return {
      playback_url: signed.url,
      expires_at: signed.expiresAtMs,
      duration_seconds: authz.durationSeconds,
    };
  },
});
