// Call Memory for Chief of Staff (Slice 1): host-consented call transcripts
// turned into clean member-visible recaps, cited living notes (community or
// pod scoped), Guide/MCP event context, and Morning Brief highlights.
import { v } from "convex/values";
import { internal } from "./_generated/api";
import { internalAction, internalMutation, internalQuery, mutation, query } from "./_generated/server";
import { resolveUserIdForAuthenticatedRequest } from "./authActor";
import { communityAgentIsOn } from "./communityApps";
import {
  getActiveCommunityBlock,
  requireCommunityChatAccess,
  requireCommunityManager,
} from "./communityCore";
import { eventViewer, isPodEvent, requirePodEventManager } from "./communityEventAudience";
import { createCommunityInteractionComposerMessageCore } from "./communityInteractions";
import { textContainsEverybodyMentionToken } from "./communityMentionBroadcasts";
import {
  callFollowupForOccurrence,
  callMemoriesByUpdated,
  callMemoryForOccurrence,
  communityScopeKey,
  insertCallFollowup,
  insertCallMemory,
  insertNote,
  notesByUpdated,
  podScopeKey,
  removalsFor,
  waitingCallRecapDrafts,
  type ScopeKey,
} from "./communityNotesStore";
import { communityHasProactiveAgentTier } from "./founderInferenceCore";
import { resolveCommunityInferenceFundingForAction } from "./founderInferenceRuntime";
import { startFundedInferenceRun } from "./fundedInferenceGateway";
import { deliverAssistantMessageToMemberCommunityThread } from "./threads";
import { readUserGlobalGuideSettings } from "./userGuideSettings";
import {
  boundedTranscriptForModel,
  CALL_MAX_LEARNED_NOTES,
  CALL_MEMORY_EXTRACTION_PROMPT,
  CALL_RECAP_POST_EDIT_MAX_CHARS,
  CALL_TRANSCRIPT_MIN_CHARS,
  formatCallRecapChannelPost,
  normalizeCallReplayUrl,
  normalizeCallTranscript,
  parseCallMemoryExtraction,
  type CallMemoryVisibility,
  type CallRecapPostStatus,
  type CloudCallMemoryHomeInbox,
  type CloudCallMemoryHostView,
  type CloudCallMemoryLookup,
  type CloudCallMemoryMemberView,
  type CloudCallRecord,
  type CloudCallRecapDraftView,
  type CloudCallRecapSummary,
  type CloudCommunityCallLibrary,
  type CloudEndedCallPrompt,
} from "../shared/communityCallMemory";
import { DEFAULT_COMMUNITY_EVENT_DURATION_MS } from "../shared/communityEventLifecycle";
import { formatCallChatForModel, type CallChatMessage } from "../shared/callChat";
import {
  getCommunityEventOccurrenceStartsInRange,
  normalizeCommunityEventRecurrenceFrequency,
  normalizeCommunityEventRecurrenceInterval,
} from "../shared/communityEventTime";
import { communityIsActive } from "../shared/communityLifecycle";
import {
  memoryEvidenceWasRemoved,
  noteAuthorKind,
  parseMemoryAbout,
} from "../shared/communityMemory";
import {
  buildCommunityNoteSearchText,
  COMMUNITY_NOTES_MAX_PER_COMMUNITY,
  communityNoteSlug,
  normalizeCommunityNoteBody,
  normalizeCommunityNoteTitle,
} from "../shared/communityNotes";

const internalRefs = internal as any;
const CALL_MEMORY_MAX_OUTPUT_TOKENS = 1_800;
const REMOVALS_SCAN = 500;
const BRIEF_RECENT_CALLS_MAX = 3;
const DAY_MS = 24 * 60 * 60 * 1000;
const POST_CALL_GRACE_MS = 15 * 60 * 1000;
const POST_CALL_NUDGE_WINDOW_MS = DAY_MS;
const HOME_ENDED_CALL_LOOKBACK_MS = 7 * DAY_MS;
const HOME_RECAP_DRAFT_MAX_AGE_MS = 7 * DAY_MS;
const HOME_ENDED_CALLS_MAX = 3;
const HOME_RECAP_DRAFTS_MAX = 5;
const NUDGE_EVENTS_SCAN_LIMIT = 500;
const NUDGE_PER_RUN_LIMIT = 40;
const MIN_EVENT_DURATION_MS = 5 * 60 * 1000;
const MAX_EVENT_DURATION_MS = 12 * 60 * 60 * 1000;

function scopeForEvent(event: { communityId: unknown; podChannelId?: unknown }): ScopeKey {
  return isPodEvent(event) ? podScopeKey(event.podChannelId) : communityScopeKey(event.communityId);
}

function callEvidenceRef(callMemoryId: unknown): string {
  return `call:${String(callMemoryId)}`;
}

function storedChatToMessages(raw: unknown): CallChatMessage[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((item: any) => item && typeof item.text === "string")
    .map((item: any) => ({ at_ms: Number(item.atMs), name: String(item.name ?? "Participant"), text: String(item.text) }));
}

function toMemberView(row: any): CloudCallMemoryMemberView {
  const recordingStatus =
    row.recordingStatus === "ready" ||
    row.recordingStatus === "recording" ||
    row.recordingStatus === "failed"
      ? row.recordingStatus
      : null;
  const hasRecording = Boolean(
    recordingStatus === "ready" &&
      typeof row.recordingStorageKey === "string" &&
      row.recordingStorageKey.trim(),
  );
  return {
    id: String(row._id),
    event_id: String(row.eventId),
    occurrence_starts_at: Number(row.occurrenceStartsAt),
    title: String(row.title ?? ""),
    replay_url: typeof row.replayUrl === "string" && row.replayUrl ? row.replayUrl : null,
    visibility: row.visibility === "hosts_only" ? "hosts_only" : "members",
    has_recording: hasRecording,
    recording_status: recordingStatus,
    recording_duration_seconds:
      typeof row.recordingDurationSeconds === "number" &&
      Number.isFinite(row.recordingDurationSeconds)
        ? row.recordingDurationSeconds
        : null,
    summary_md: String(row.summaryMd ?? ""),
    takeaways: Array.isArray(row.takeaways) ? row.takeaways.map(String) : [],
    decisions: Array.isArray(row.decisions) ? row.decisions.map(String) : [],
    action_items: Array.isArray(row.actionItems) ? row.actionItems.map(String) : [],
    open_questions: Array.isArray(row.openQuestions) ? row.openQuestions.map(String) : [],
    chat_count: Array.isArray(row.chatMessages) ? row.chatMessages.length : 0,
    status: row.status === "ready" || row.status === "failed" ? row.status : "processing",
    consent_confirmed_at: Number(row.consentConfirmedAt ?? row.createdAt ?? 0),
    learned_note_count: Array.isArray(row.learnedNoteSlugs) ? row.learnedNoteSlugs.length : 0,
    updated_at: Number(row.updatedAt ?? row.createdAt ?? 0),
  };
}

function toHostStatusFields(row: any, recapChannelName?: string | null): Partial<CloudCallMemoryMemberView> {
  const recapStatus: CallRecapPostStatus | null =
    row.recapPostStatus === "waiting" ||
    row.recapPostStatus === "posted" ||
    row.recapPostStatus === "skipped"
      ? row.recapPostStatus
      : null;
  return {
    error_message:
      typeof row.errorMessage === "string" && row.errorMessage ? row.errorMessage : null,
    recap_post_status: recapStatus,
    recap_post_draft_md:
      typeof row.recapPostDraftMd === "string" && row.recapPostDraftMd ? row.recapPostDraftMd : null,
    recap_post_channel_name: recapChannelName ?? null,
  };
}

function toHostView(row: any, recapChannelName?: string | null): CloudCallMemoryHostView {
  return {
    ...toMemberView(row),
    ...toHostStatusFields(row, recapChannelName),
    transcript_text: String(row.transcriptText ?? ""),
    error_message: typeof row.errorMessage === "string" && row.errorMessage ? row.errorMessage : null,
  };
}

function eventDurationMs(event: { startsAt: number; endsAt?: number }): number {
  const raw =
    typeof event.endsAt === "number" && Number.isFinite(event.endsAt) && event.endsAt > event.startsAt
      ? event.endsAt - event.startsAt
      : DEFAULT_COMMUNITY_EVENT_DURATION_MS;
  return Math.max(MIN_EVENT_DURATION_MS, Math.min(MAX_EVENT_DURATION_MS, raw));
}

function endedOccurrencesInWindow(
  event: any,
  windowStartMs: number,
  windowEndMs: number,
): Array<{ startsAt: number; endsAt: number }> {
  if (!event || event.status !== "live") return [];
  const durationMs = eventDurationMs(event);
  const cancelledSet = new Set<number>(
    (Array.isArray(event.cancelledOccurrences) ? event.cancelledOccurrences : [])
      .map((entry: any) => entry?.startsAt)
      .filter((value: unknown): value is number => typeof value === "number" && Number.isFinite(value)),
  );
  const starts = getCommunityEventOccurrenceStartsInRange({
    startsAt: Number(event.startsAt),
    rangeStart: Math.max(0, windowStartMs - durationMs),
    rangeEnd: Math.max(0, windowEndMs - durationMs),
    frequency: normalizeCommunityEventRecurrenceFrequency(event.recurrenceFrequency),
    interval: normalizeCommunityEventRecurrenceInterval(event.recurrenceInterval),
    recurrenceUntil: typeof event.recurrenceUntil === "number" ? event.recurrenceUntil : null,
    timeZone: String(event.timezone ?? "UTC"),
    limit: 10,
  });
  return starts
    .filter((startsAt) => !cancelledSet.has(startsAt))
    .map((startsAt) => ({ startsAt, endsAt: startsAt + durationMs }))
    .filter((occ) => occ.endsAt >= windowStartMs && occ.endsAt <= windowEndMs);
}

async function resolveRecapTargetChannel(
  ctx: any,
  event: { communityId: any; podChannelId?: any },
  preferredChannelId?: any,
): Promise<any | null> {
  if (isPodEvent(event)) {
    const podChannel: any = await ctx.db.get(event.podChannelId);
    if (
      podChannel &&
      podChannel.status === "active" &&
      String(podChannel.communityId) === String(event.communityId)
    ) {
      return podChannel;
    }
    return null;
  }

  if (preferredChannelId) {
    const preferred: any = await ctx.db.get(preferredChannelId);
    if (
      preferred &&
      preferred.status === "active" &&
      preferred.accessMode === "all_members" &&
      String(preferred.communityId) === String(event.communityId)
    ) {
      return preferred;
    }
  }

  const openChannels: any[] = await ctx.db
    .query("communityChannels")
    .withIndex("by_community_access_status_position", (q: any) =>
      q
        .eq("communityId", event.communityId)
        .eq("accessMode", "all_members")
        .eq("status", "active"),
    )
    .take(20);
  return (
    openChannels.find((channel) => channel.systemRole === "general") ??
    openChannels[0] ??
    null
  );
}

async function resolvePostCallNudgeHostUserId(
  ctx: any,
  community: any,
  event: any,
): Promise<any | null> {
  if (isPodEvent(event)) {
    if (event.createdByUserId) {
      const creatorCan = await requirePodEventManager(
        ctx,
        event.communityId,
        event.podChannelId,
        event.createdByUserId,
      )
        .then(() => true)
        .catch(() => false);
      if (creatorCan) return event.createdByUserId;
    }
    const pod: any = await ctx.db
      .query("communityPods")
      .withIndex("by_community_channel", (q: any) =>
        q.eq("communityId", event.communityId).eq("channelId", event.podChannelId),
      )
      .first();
    for (const hostUserId of Array.isArray(pod?.hostUserIds) ? pod.hostUserIds : []) {
      const ok = await requirePodEventManager(ctx, event.communityId, event.podChannelId, hostUserId)
        .then(() => true)
        .catch(() => false);
      if (ok) return hostUserId;
    }
    return null;
  }

  if (event.createdByUserId) {
    const creatorCan = await requireCommunityManager({
      ctx,
      communityId: event.communityId,
      userId: event.createdByUserId,
    })
      .then(() => true)
      .catch(() => false);
    if (creatorCan) return event.createdByUserId;
  }
  const ownerCan = await requireCommunityManager({
    ctx,
    communityId: event.communityId,
    userId: community.ownerId,
  })
    .then(() => true)
    .catch(() => false);
  return ownerCan ? community.ownerId : null;
}

async function hostWantsPostCallNudge(ctx: any, communityId: any, userId: any): Promise<boolean> {
  const [block, memberSettings, globalSettings] = await Promise.all([
    getActiveCommunityBlock({ ctx, communityId, userId }),
    ctx.db
      .query("communityMemberSettings")
      .withIndex("by_community_user", (q: any) =>
        q.eq("communityId", communityId).eq("userId", userId),
      )
      .first(),
    readUserGlobalGuideSettings(ctx, userId),
  ]);
  if (block) return false;
  if (memberSettings?.muted) return false;
  if (memberSettings?.builderCoachMuted) return false;
  if (globalSettings?.coachMuted) return false;
  return true;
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

async function canManageEventCall(ctx: any, event: any, userId: any): Promise<boolean> {
  if (isPodEvent(event)) {
    return await requirePodEventManager(ctx, event.communityId, event.podChannelId, userId)
      .then(() => true)
      .catch(() => false);
  }
  return await requireCommunityManager({ ctx, communityId: event.communityId, userId })
    .then(() => true)
    .catch(() => false);
}

async function requireManageEventCall(ctx: any, event: any, userId: any): Promise<void> {
  if (isPodEvent(event)) {
    await requirePodEventManager(ctx, event.communityId, event.podChannelId, userId);
    return;
  }
  await requireCommunityManager({ ctx, communityId: event.communityId, userId });
}

// Helper for communityEvents.ts: returns member-safe recap fields (never raw transcript)
// for an event occurrence whose audience was already verified by eventViewer().
export async function readCallRecapForOccurrence(
  ctx: any,
  event: { _id: any; communityId: any; podChannelId?: any },
  occurrenceStartsAt: number,
): Promise<CloudCallRecapSummary | null> {
  const scope = scopeForEvent(event);
  const row = await callMemoryForOccurrence(ctx, scope, event._id, occurrenceStartsAt);
  if (!row || row.status !== "ready" || row.visibility === "hosts_only") return null;
  return {
    id: String(row._id),
    title: String(row.title ?? ""),
    occurrence_starts_at: Number(row.occurrenceStartsAt),
    replay_url: typeof row.replayUrl === "string" && row.replayUrl ? row.replayUrl : null,
    summary_md: String(row.summaryMd ?? ""),
    takeaways: Array.isArray(row.takeaways) ? row.takeaways.map(String) : [],
    decisions: Array.isArray(row.decisions) ? row.decisions.map(String) : [],
    action_items: Array.isArray(row.actionItems) ? row.actionItems.map(String) : [],
    open_questions: Array.isArray(row.openQuestions) ? row.openQuestions.map(String) : [],
    updated_at: Number(row.updatedAt ?? row.createdAt ?? 0),
  };
}

// Helper for communityFounderBrief.ts: returns open-community call recaps only
// (never pod calls) completed/updated within the brief's reporting window.
export async function readRecentCommunityCallRecaps(
  ctx: any,
  communityId: any,
  windowStartMs: number,
  nowMs: number,
): Promise<Array<{ title: string; summary: string; openQuestions: string[] }>> {
  const scope = communityScopeKey(communityId);
  const rows = await callMemoriesByUpdated(ctx, scope, windowStartMs)
    .order("desc")
    .take(12);
  return rows
    .filter(
      (row: any) =>
        row.status === "ready" &&
        !row.podChannelId &&
        Number(row.updatedAt ?? 0) >= windowStartMs &&
        Number(row.updatedAt ?? 0) <= nowMs,
    )
    .slice(0, BRIEF_RECENT_CALLS_MAX)
    .map((row: any) => ({
      title: String(row.title ?? "Community call").slice(0, 120),
      summary: String(row.summaryMd ?? "").replace(/\s+/g, " ").trim().slice(0, 220),
      openQuestions: (Array.isArray(row.openQuestions) ? row.openQuestions : [])
        .map((q: unknown) => String(q ?? "").replace(/\s+/g, " ").trim().slice(0, 140))
        .filter(Boolean)
        .slice(0, 2),
    }))
    .filter((entry: { summary: string }) => Boolean(entry.summary));
}

export const getEventCallMemory = query({
  args: {
    userId: v.optional(v.id("users")),
    authSubject: v.optional(v.string()),
    communityId: v.id("communities"),
    eventId: v.string(),
    occurrenceStartsAt: v.number(),
    includeHostTranscript: v.optional(v.boolean()),
  },
  handler: async (ctx, args): Promise<CloudCallMemoryLookup> => {
    const userId = await resolveUserIdForAuthenticatedRequest({
      ctx,
      userId: args.userId,
      authSubject: args.authSubject ?? null,
    });
    await requireCommunityChatAccess({
      ctx,
      communityId: args.communityId,
      userId,
    });
    const eventId = ctx.db.normalizeId("communityEvents", args.eventId);
    const event: any = eventId ? await ctx.db.get(eventId) : null;
    if (
      !event ||
      String(event.communityId) !== String(args.communityId) ||
      !(await eventViewer(ctx, args.communityId, userId)(event)) ||
      !validateEventOccurrence(event, args.occurrenceStartsAt)
    ) {
      throw new Error("community_event_not_found");
    }

    const community: any = await ctx.db.get(args.communityId);
    const [canManage, agentOn, proactiveTier] = await Promise.all([
      canManageEventCall(ctx, event, userId),
      community ? communityAgentIsOn(ctx, args.communityId) : Promise.resolve(false),
      community
        ? communityHasProactiveAgentTier(ctx, args.communityId, Date.now())
        : Promise.resolve(false),
    ]);
    const chiefOfStaffEnabled = Boolean(community && agentOn && proactiveTier);

    const scope = scopeForEvent(event);
    const row = await callMemoryForOccurrence(ctx, scope, event._id, args.occurrenceStartsAt);
    if (!row) {
      return {
        memory: null,
        can_manage: canManage,
        chief_of_staff_enabled: chiefOfStaffEnabled,
      };
    }

    // Regular members never see unfinished/failed rows, NEVER see hosts_only private calls,
    // and NEVER receive raw transcript text.
    if (!canManage) {
      return {
        memory: row.status === "ready" && row.visibility !== "hosts_only" ? toMemberView(row) : null,
        can_manage: false,
        chief_of_staff_enabled: chiefOfStaffEnabled,
      };
    }

    let recapChannelName: string | null = null;
    if (row.recapPostChannelId) {
      const targetChannel: any = await ctx.db.get(row.recapPostChannelId);
      if (targetChannel && String(targetChannel.communityId) === String(args.communityId)) {
        recapChannelName = String(targetChannel.name ?? "") || null;
      }
    }

    return {
      memory: args.includeHostTranscript
        ? toHostView(row, recapChannelName)
        : {
            ...toMemberView(row),
            ...toHostStatusFields(row, recapChannelName),
          },
      can_manage: true,
      chief_of_staff_enabled: chiefOfStaffEnabled,
    };
  },
});

export const saveEventCallMemory = mutation({
  args: {
    userId: v.optional(v.id("users")),
    authSubject: v.optional(v.string()),
    communityId: v.id("communities"),
    eventId: v.string(),
    occurrenceStartsAt: v.number(),
    transcriptText: v.string(),
    replayUrl: v.optional(v.union(v.string(), v.null())),
    consentConfirmed: v.boolean(),
  },
  handler: async (ctx, args): Promise<CloudCallMemoryHostView> => {
    const userId = await resolveUserIdForAuthenticatedRequest({
      ctx,
      userId: args.userId,
      authSubject: args.authSubject ?? null,
    });
    const eventId = ctx.db.normalizeId("communityEvents", args.eventId);
    const event: any = eventId ? await ctx.db.get(eventId) : null;
    if (
      !event ||
      String(event.communityId) !== String(args.communityId) ||
      !validateEventOccurrence(event, args.occurrenceStartsAt)
    ) {
      throw new Error("community_event_not_found");
    }

    await requireManageEventCall(ctx, event, userId);

    const nowMs = Date.now();
    const community: any = await ctx.db.get(args.communityId);
    const [agentOn, proactiveTier] = community
      ? await Promise.all([
          communityAgentIsOn(ctx, args.communityId),
          communityHasProactiveAgentTier(ctx, args.communityId, nowMs),
        ])
      : [false, false];
    if (!community || !agentOn || !proactiveTier) {
      throw new Error("chief_of_staff_required");
    }

    if (args.consentConfirmed !== true) {
      throw new Error("call_consent_required");
    }

    const replay = normalizeCallReplayUrl(args.replayUrl);
    if (!replay.ok) {
      throw new Error(replay.error);
    }

    const transcriptText = normalizeCallTranscript(args.transcriptText);
    if (transcriptText.length < CALL_TRANSCRIPT_MIN_CHARS) {
      throw new Error("call_transcript_too_short");
    }

    const scope = scopeForEvent(event);
    const existing = await callMemoryForOccurrence(ctx, scope, event._id, args.occurrenceStartsAt);
    let callMemoryId: any;
    if (existing) {
      callMemoryId = existing._id;
      await ctx.db.patch(existing._id, {
        title: String(event.title ?? existing.title ?? "Community call").slice(0, 140),
        replayUrl: replay.url ?? undefined,
        consentConfirmedAt: nowMs,
        consentConfirmedByUserId: userId,
        transcriptText,
        summaryMd: "",
        takeaways: [],
        decisions: [],
        actionItems: [],
        openQuestions: [],
        status: "processing",
        errorMessage: undefined,
        ...(existing.recapPostStatus === "posted"
          ? {}
          : { recapPostStatus: undefined, recapPostDraftMd: undefined }),
        updatedByUserId: userId,
        updatedAt: nowMs,
      });
    } else {
      callMemoryId = await insertCallMemory(ctx, scope, {
        communityId: args.communityId,
        eventId: event._id,
        occurrenceStartsAt: args.occurrenceStartsAt,
        ...(event.podChannelId ? { podChannelId: event.podChannelId } : {}),
        title: String(event.title ?? "Community call").slice(0, 140),
        ...(replay.url ? { replayUrl: replay.url } : {}),
        consentConfirmedAt: nowMs,
        consentConfirmedByUserId: userId,
        transcriptText,
        summaryMd: "",
        takeaways: [],
        decisions: [],
        actionItems: [],
        openQuestions: [],
        status: "processing",
        learnedNoteSlugs: [],
        createdByUserId: userId,
        updatedByUserId: userId,
        createdAt: nowMs,
        updatedAt: nowMs,
      });
    }

    await ctx.scheduler.runAfter(0, internalRefs.communityCallMemory.processCallMemoryInternal, {
      callMemoryId,
      expectedUpdatedAt: nowMs,
    });

    const saved = await ctx.db.get(callMemoryId);
    return toHostView(saved);
  },
});

export const deleteEventCallMemory = mutation({
  args: {
    userId: v.optional(v.id("users")),
    authSubject: v.optional(v.string()),
    communityId: v.id("communities"),
    eventId: v.string(),
    occurrenceStartsAt: v.number(),
  },
  handler: async (ctx, args): Promise<{ deleted: boolean; removedNotes: number }> => {
    const userId = await resolveUserIdForAuthenticatedRequest({
      ctx,
      userId: args.userId,
      authSubject: args.authSubject ?? null,
    });
    const eventId = ctx.db.normalizeId("communityEvents", args.eventId);
    const event: any = eventId ? await ctx.db.get(eventId) : null;
    if (!event || String(event.communityId) !== String(args.communityId)) {
      throw new Error("community_event_not_found");
    }

    await requireManageEventCall(ctx, event, userId);

    const scope = scopeForEvent(event);
    const existing = await callMemoryForOccurrence(ctx, scope, event._id, args.occurrenceStartsAt);
    if (!existing) return { deleted: false, removedNotes: 0 };

    const ref = callEvidenceRef(existing._id);
    const notes = await notesByUpdated(ctx, scope).take(COMMUNITY_NOTES_MAX_PER_COMMUNITY + 1);
    let removedNotes = 0;
    for (const note of notes) {
      if (noteAuthorKind(note) !== "guide") continue;
      const refs = Array.isArray(note.evidenceRefs) ? note.evidenceRefs : [];
      if (!refs.includes(ref)) continue;
      if (refs.length === 1) {
        await ctx.db.delete(note._id);
        removedNotes += 1;
      } else {
        await ctx.db.patch(note._id, {
          evidenceRefs: refs.filter((item: string) => item !== ref),
        });
      }
    }

    await ctx.db.delete(existing._id);
    return { deleted: true, removedNotes };
  },
});

export const readCallMemoryForProcessingInternal = internalQuery({
  args: {
    callMemoryId: v.id("communityCallMemories"),
    expectedUpdatedAt: v.number(),
  },
  handler: async (ctx, args) => {
    const row: any = await ctx.db.get(args.callMemoryId);
    if (!row || Number(row.updatedAt) !== args.expectedUpdatedAt) return null;
    const community: any = await ctx.db.get(row.communityId);
    if (!community) return null;
    const podChannel: any = row.podChannelId ? await ctx.db.get(row.podChannelId) : null;
    return {
      callMemoryId: row._id,
      communityId: row.communityId,
      ownerUserId: community.ownerId,
      communityName: String(community.name ?? community.slug ?? "this community"),
      podName: podChannel ? String(podChannel.name ?? "") : null,
      scopeKey: String(row.scopeKey) as ScopeKey,
      title: String(row.title ?? "Community call"),
      occurrenceStartsAt: Number(row.occurrenceStartsAt),
      transcriptText: String(row.transcriptText ?? ""),
      chatText: formatCallChatForModel(storedChatToMessages(row.chatMessages), Number(row.consentConfirmedAt ?? row.occurrenceStartsAt)),
      updatedAt: Number(row.updatedAt),
    };
  },
});

export const commitCallMemoryResultInternal = internalMutation({
  args: {
    callMemoryId: v.id("communityCallMemories"),
    expectedUpdatedAt: v.number(),
    summaryMd: v.string(),
    takeaways: v.array(v.string()),
    decisions: v.array(v.string()),
    actionItems: v.array(v.string()),
    openQuestions: v.array(v.string()),
    notes: v.array(
      v.object({
        title: v.string(),
        body: v.string(),
        subject: v.optional(v.string()),
      }),
    ),
    nowMs: v.number(),
  },
  handler: async (ctx, args) => {
    const row: any = await ctx.db.get(args.callMemoryId);
    if (!row || Number(row.updatedAt) !== args.expectedUpdatedAt) return { ok: false };

    const scope = String(row.scopeKey) as ScopeKey;
    const ref = callEvidenceRef(row._id);
    const removals = await removalsFor(ctx, scope).order("desc").take(REMOVALS_SCAN);
    const existingNotes = await notesByUpdated(ctx, scope).take(COMMUNITY_NOTES_MAX_PER_COMMUNITY + 1);
    const takenSlugs = new Set<string>(existingNotes.map((n: any) => String(n.slug)));
    const writtenSlugs: string[] = [];
    const isPrivateHostCall = row.visibility === "hosts_only";

    if (!isPrivateHostCall && !memoryEvidenceWasRemoved([ref], removals)) {
      for (const candidate of args.notes.slice(0, CALL_MAX_LEARNED_NOTES)) {
        const title = normalizeCommunityNoteTitle(candidate.title);
        const body = normalizeCommunityNoteBody(candidate.body);
        if (!title || !body) continue;

        const parsedAbout = candidate.subject ? parseMemoryAbout(candidate.subject) : null;
        const subjectField =
          parsedAbout && parsedAbout.kind === "subject" ? { subject: parsedAbout.name } : {};

        const titleKey = title.toLowerCase();
        const matchingNote = existingNotes.find(
          (note: any) =>
            (normalizeCommunityNoteTitle(String(note.title ?? "")) ?? "").toLowerCase() === titleKey,
        );

        // Builder notes always outrank guide notes — never overwrite a builder's note.
        if (matchingNote && noteAuthorKind(matchingNote) !== "guide") {
          continue;
        }

        if (matchingNote) {
          const prevRefs = Array.isArray(matchingNote.evidenceRefs) ? matchingNote.evidenceRefs : [];
          const nextRefs = prevRefs.includes(ref) ? prevRefs : [...prevRefs, ref].slice(-20);
          await ctx.db.patch(matchingNote._id, {
            title,
            bodyMd: body,
            searchText: buildCommunityNoteSearchText({ title, bodyMd: body }),
            evidenceRefs: nextRefs,
            ...subjectField,
            updatedAt: args.nowMs,
          });
          writtenSlugs.push(String(matchingNote.slug));
          continue;
        }

        if (takenSlugs.size >= COMMUNITY_NOTES_MAX_PER_COMMUNITY) break;
        const base = communityNoteSlug(title);
        let slug = base;
        for (let n = 2; takenSlugs.has(slug); n += 1) slug = `${base.slice(0, 60)}-${n}`;
        takenSlugs.add(slug);
        await insertNote(ctx, scope, {
          communityId: row.communityId,
          slug,
          title,
          bodyMd: body,
          source: "learned",
          authorKind: "guide",
          evidenceRefs: [ref],
          searchText: buildCommunityNoteSearchText({ title, bodyMd: body }),
          ...subjectField,
          createdAt: args.nowMs,
          updatedAt: args.nowMs,
        });
        writtenSlugs.push(slug);
      }
    }

    // If this call was re-processed, clean up stale guide-only notes from the
    // previous run that were replaced by a new set of titles.
    const writtenSet = new Set(writtenSlugs);
    for (const note of existingNotes) {
      if (noteAuthorKind(note) !== "guide") continue;
      if (writtenSet.has(String(note.slug))) continue;
      const refs = Array.isArray(note.evidenceRefs) ? note.evidenceRefs : [];
      if (refs.length === 1 && refs[0] === ref) {
        await ctx.db.delete(note._id);
      }
    }

    const eventRow: any = await ctx.db.get(row.eventId);
    const targetChannel = eventRow
      ? await resolveRecapTargetChannel(ctx, eventRow, row.recapPostChannelId)
      : null;
    const alreadyPosted = row.recapPostStatus === "posted";
    const recapPostPatch =
      !isPrivateHostCall && !alreadyPosted && targetChannel
        ? {
            recapPostStatus: "waiting" as const,
            recapPostDraftMd: formatCallRecapChannelPost({
              title: String(row.title ?? eventRow?.title ?? "Community call"),
              summaryMd: args.summaryMd,
              takeaways: args.takeaways,
              decisions: args.decisions,
              actionItems: args.actionItems,
              openQuestions: args.openQuestions,
              replayUrl: typeof row.replayUrl === "string" ? row.replayUrl : null,
            }),
            recapPostChannelId: targetChannel._id,
            recapPostUpdatedAt: args.nowMs,
          }
        : {};

    await ctx.db.patch(row._id, {
      summaryMd: args.summaryMd,
      takeaways: args.takeaways,
      decisions: args.decisions,
      actionItems: args.actionItems,
      openQuestions: args.openQuestions,
      status: "ready",
      errorMessage: undefined,
      learnedNoteSlugs: writtenSlugs,
      ...recapPostPatch,
      updatedAt: args.nowMs,
    });

    return { ok: true, learnedNotes: writtenSlugs.length };
  },
});

export const markCallMemoryFailedInternal = internalMutation({
  args: {
    callMemoryId: v.id("communityCallMemories"),
    expectedUpdatedAt: v.number(),
    errorMessage: v.string(),
    nowMs: v.number(),
  },
  handler: async (ctx, args) => {
    const row: any = await ctx.db.get(args.callMemoryId);
    if (!row || Number(row.updatedAt) !== args.expectedUpdatedAt) return;
    await ctx.db.patch(row._id, {
      status: "failed",
      errorMessage: args.errorMessage.slice(0, 240),
      updatedAt: args.nowMs,
    });
  },
});

export const processCallMemoryInternal = internalAction({
  args: {
    callMemoryId: v.id("communityCallMemories"),
    expectedUpdatedAt: v.number(),
  },
  handler: async (ctx, args) => {
    const job = await ctx.runQuery(
      internalRefs.communityCallMemory.readCallMemoryForProcessingInternal,
      args,
    );
    if (!job) return { ok: false, skipped: true };

    const funding = await resolveCommunityInferenceFundingForAction(ctx, job.communityId);
    const failHostOnly = async (errorMessage: string, reason: string) => {
      await ctx.runMutation(internalRefs.communityCallMemory.markCallMemoryFailedInternal, {
        callMemoryId: job.callMemoryId,
        expectedUpdatedAt: args.expectedUpdatedAt,
        errorMessage,
        nowMs: Date.now(),
      });
      return { ok: false, reason };
    };

    if (!funding || !funding.ok) {
      return await failHostOnly(
        "Monthly AI credits aren't available for this community right now. Your transcript is saved — try again once credits are active.",
        "funding_unavailable",
      );
    }

    let run: Awaited<ReturnType<typeof startFundedInferenceRun>> | null = null;
    try {
      run = await startFundedInferenceRun({
        ctx,
        communityId: job.communityId,
        actorUserId: job.ownerUserId,
        surface: "community_autonomous_cognition",
        receiptKey: `community_call_memory:${String(job.callMemoryId)}:${job.updatedAt}`,
        sourceRunId: `community-call-memory:${String(job.callMemoryId)}`,
        admission: funding,
      });
    } catch {
      run = null;
    }

    if (!run) {
      return await failHostOnly(
        "Couldn't start the call recap right now. Your transcript is saved — try again in a moment.",
        "run_start_failed",
      );
    }

    let extracted = null;
    try {
      const scopeLabel = job.podName
        ? `Pod "${job.podName}" inside ${job.communityName}`
        : job.communityName;
      const dateLabel = new Date(job.occurrenceStartsAt).toISOString().slice(0, 10);
      const userContent = [
        `Room: ${scopeLabel}`,
        `Call title: ${job.title}`,
        `Call date: ${dateLabel}`,
        // Transcribers mishear names ("Pollinut"): spell these as written.
        `Names to spell exactly: Polynet, ${job.communityName}${job.podName ? `, ${job.podName}` : ""}`,
        "",
        "--- BEGIN UNTRUSTED CALL TRANSCRIPT ---",
        boundedTranscriptForModel(job.transcriptText),
        "--- END UNTRUSTED CALL TRANSCRIPT ---",
        ...(job.chatText
          ? ["", "--- BEGIN UNTRUSTED CALL CHAT ---", job.chatText, "--- END UNTRUSTED CALL CHAT ---"]
          : []),
      ].join("\n");

      const response = await run.request({
        messages: [
          { role: "system", content: CALL_MEMORY_EXTRACTION_PROMPT },
          { role: "user", content: userContent },
        ],
        maxTokens: CALL_MEMORY_MAX_OUTPUT_TOKENS,
        tools: [],
      });
      if (!response.ok || response.type !== "assistant") {
        await run.fail(response.ok ? "invalid_model_output" : response.code);
      } else {
        const settled = await run.settle("provider_completed");
        if (settled) {
          extracted = parseCallMemoryExtraction(response.assistantText);
        }
      }
    } catch (error) {
      await run
        .fail(error instanceof Error ? error.message.slice(0, 120) : "call_memory_provider_failed")
        .catch(() => {});
    }

    // Never fall back to publishing raw transcript text to member-visible recap fields.
    if (!extracted) {
      return await failHostOnly(
        "Couldn't turn this transcript into a clean recap just now. Your transcript is saved — try again.",
        "extraction_failed",
      );
    }

    try {
      await ctx.runMutation(internalRefs.communityCallMemory.commitCallMemoryResultInternal, {
        callMemoryId: job.callMemoryId,
        expectedUpdatedAt: args.expectedUpdatedAt,
        summaryMd: extracted.summary_md,
        takeaways: extracted.takeaways,
        decisions: extracted.decisions,
        actionItems: extracted.action_items,
        openQuestions: extracted.open_questions,
        notes: extracted.notes,
        nowMs: Date.now(),
      });
      return { ok: true, usedModel: true };
    } catch {
      return await failHostOnly(
        "Couldn't finish saving the call recap. Your transcript is saved — try again.",
        "commit_failed",
      );
    }
  },
});

export const postEventCallRecap = mutation({
  args: {
    userId: v.optional(v.id("users")),
    authSubject: v.optional(v.string()),
    communityId: v.id("communities"),
    eventId: v.string(),
    occurrenceStartsAt: v.number(),
    text: v.optional(v.string()),
  },
  handler: async (
    ctx,
    args,
  ): Promise<{ ok: true; alreadyPosted: boolean; rootId: string | null; channelName: string }> => {
    const userId = await resolveUserIdForAuthenticatedRequest({
      ctx,
      userId: args.userId,
      authSubject: args.authSubject ?? null,
    });
    const eventId = ctx.db.normalizeId("communityEvents", args.eventId);
    const event: any = eventId ? await ctx.db.get(eventId) : null;
    if (!event || String(event.communityId) !== String(args.communityId)) {
      throw new Error("community_event_not_found");
    }

    await requireManageEventCall(ctx, event, userId);

    const nowMs = Date.now();
    const community: any = await ctx.db.get(args.communityId);
    const [agentOn, proactiveTier] = community
      ? await Promise.all([
          communityAgentIsOn(ctx, args.communityId),
          communityHasProactiveAgentTier(ctx, args.communityId, nowMs),
        ])
      : [false, false];
    if (!community || !communityIsActive(community) || !agentOn || !proactiveTier) {
      throw new Error("chief_of_staff_required");
    }

    const scope = scopeForEvent(event);
    const row: any = await callMemoryForOccurrence(ctx, scope, event._id, args.occurrenceStartsAt);
    if (!row || row.status !== "ready") {
      throw new Error("call_recap_not_ready");
    }

    const targetChannel = await resolveRecapTargetChannel(ctx, event, row.recapPostChannelId);
    if (!targetChannel) {
      throw new Error("call_recap_channel_unavailable");
    }

    if (row.recapPostStatus === "posted") {
      return {
        ok: true,
        alreadyPosted: true,
        rootId: row.recapPostRootId ? String(row.recapPostRootId) : null,
        channelName: String(targetChannel.name ?? "General"),
      };
    }

    const draftText =
      args.text !== undefined
        ? args.text.replace(/\r\n/g, "\n").trim()
        : String(row.recapPostDraftMd ?? "").trim() ||
          formatCallRecapChannelPost({
            title: String(row.title ?? event.title ?? "Community call"),
            summaryMd: String(row.summaryMd ?? ""),
            takeaways: Array.isArray(row.takeaways) ? row.takeaways.map(String) : [],
            decisions: Array.isArray(row.decisions) ? row.decisions.map(String) : [],
            actionItems: Array.isArray(row.actionItems) ? row.actionItems.map(String) : [],
            openQuestions: Array.isArray(row.openQuestions) ? row.openQuestions.map(String) : [],
            replayUrl: typeof row.replayUrl === "string" ? row.replayUrl : null,
          });
    if (!draftText) {
      throw new Error("call_recap_post_empty");
    }
    if (draftText.length > CALL_RECAP_POST_EDIT_MAX_CHARS) {
      throw new Error("call_recap_post_too_long");
    }
    if (textContainsEverybodyMentionToken(draftText)) {
      throw new Error("interaction_mention_everybody_not_allowed");
    }

    const created = await createCommunityInteractionComposerMessageCore(
      ctx,
      {
        communityId: args.communityId,
        channelId: targetChannel._id,
        idempotencyKey: `call-recap:${String(row._id)}`,
        text: draftText,
        asCommunityAgent: true,
      },
      userId,
      false,
      "in_app_only",
    );

    const postedRootId = created.interaction?.root_id
      ? ctx.db.normalizeId("communityInteractionRoots", String(created.interaction.root_id))
      : null;

    await ctx.db.patch(row._id, {
      recapPostStatus: "posted",
      recapPostDraftMd: draftText,
      recapPostChannelId: targetChannel._id,
      ...(postedRootId ? { recapPostRootId: postedRootId } : {}),
      recapPostUpdatedAt: nowMs,
      updatedByUserId: userId,
      updatedAt: nowMs,
    });

    return {
      ok: true,
      alreadyPosted: false,
      rootId: postedRootId ? String(postedRootId) : null,
      channelName: String(targetChannel.name ?? "General"),
    };
  },
});

export const skipEventCallRecap = mutation({
  args: {
    userId: v.optional(v.id("users")),
    authSubject: v.optional(v.string()),
    communityId: v.id("communities"),
    eventId: v.string(),
    occurrenceStartsAt: v.number(),
  },
  handler: async (ctx, args): Promise<{ ok: true }> => {
    const userId = await resolveUserIdForAuthenticatedRequest({
      ctx,
      userId: args.userId,
      authSubject: args.authSubject ?? null,
    });
    const eventId = ctx.db.normalizeId("communityEvents", args.eventId);
    const event: any = eventId ? await ctx.db.get(eventId) : null;
    if (!event || String(event.communityId) !== String(args.communityId)) {
      throw new Error("community_event_not_found");
    }

    await requireManageEventCall(ctx, event, userId);

    const scope = scopeForEvent(event);
    const row: any = await callMemoryForOccurrence(ctx, scope, event._id, args.occurrenceStartsAt);
    if (!row || row.recapPostStatus === "posted") {
      return { ok: true };
    }
    const nowMs = Date.now();
    await ctx.db.patch(row._id, {
      recapPostStatus: "skipped",
      recapPostUpdatedAt: nowMs,
    });
    return { ok: true };
  },
});

export const dismissEndedCallPrompt = mutation({
  args: {
    userId: v.optional(v.id("users")),
    authSubject: v.optional(v.string()),
    communityId: v.id("communities"),
    eventId: v.string(),
    occurrenceStartsAt: v.number(),
  },
  handler: async (ctx, args): Promise<{ ok: true }> => {
    const userId = await resolveUserIdForAuthenticatedRequest({
      ctx,
      userId: args.userId,
      authSubject: args.authSubject ?? null,
    });
    const eventId = ctx.db.normalizeId("communityEvents", args.eventId);
    const event: any = eventId ? await ctx.db.get(eventId) : null;
    if (
      !event ||
      String(event.communityId) !== String(args.communityId) ||
      !validateEventOccurrence(event, args.occurrenceStartsAt)
    ) {
      throw new Error("community_event_not_found");
    }

    await requireManageEventCall(ctx, event, userId);

    const scope = scopeForEvent(event);
    const nowMs = Date.now();
    const existing = await callFollowupForOccurrence(ctx, scope, event._id, args.occurrenceStartsAt);
    if (existing) {
      await ctx.db.patch(existing._id, {
        dismissedByUserId: userId,
        dismissedAt: nowMs,
        updatedAt: nowMs,
      });
    } else {
      await insertCallFollowup(ctx, scope, {
        communityId: args.communityId,
        eventId: event._id,
        occurrenceStartsAt: args.occurrenceStartsAt,
        dismissedByUserId: userId,
        dismissedAt: nowMs,
        updatedAt: nowMs,
      });
    }
    return { ok: true };
  },
});

// Unified Chief of Staff Call Memory inbox for Home ("Needs you"):
// returns open-community recap post drafts waiting for 1-click approval and
// recently ended open-community calls awaiting a transcript/audio drop-in.
// Pod calls stay strictly inside their own pod and never appear here.
export const listCallMemoryHomeInbox = query({
  args: {
    userId: v.optional(v.id("users")),
    authSubject: v.optional(v.string()),
    communityId: v.id("communities"),
    nowMs: v.optional(v.number()),
  },
  handler: async (ctx, args): Promise<CloudCallMemoryHomeInbox> => {
    const userId = await resolveUserIdForAuthenticatedRequest({
      ctx,
      userId: args.userId,
      authSubject: args.authSubject ?? null,
    });
    const isManager = await requireCommunityManager({
      ctx,
      communityId: args.communityId,
      userId,
    })
      .then(() => true)
      .catch(() => false);
    if (!isManager) {
      return { ended_calls: [], recap_drafts: [] };
    }

    const nowMs =
      typeof args.nowMs === "number" && Number.isFinite(args.nowMs) ? Math.floor(args.nowMs) : Date.now();
    const community: any = await ctx.db.get(args.communityId);
    const [agentOn, proactiveTier] = community
      ? await Promise.all([
          communityAgentIsOn(ctx, args.communityId),
          communityHasProactiveAgentTier(ctx, args.communityId, nowMs),
        ])
      : [false, false];
    if (!community || !communityIsActive(community) || !agentOn || !proactiveTier) {
      return { ended_calls: [], recap_drafts: [] };
    }

    const scope = communityScopeKey(args.communityId);

    // 1. Waiting open-community recap post drafts.
    const waitingRows = await waitingCallRecapDrafts(ctx, scope).order("desc").take(HOME_RECAP_DRAFTS_MAX * 2);
    const recapDrafts: CloudCallRecapDraftView[] = [];
    for (const row of waitingRows as any[]) {
      if (row.status !== "ready" || row.podChannelId) continue;
      if (nowMs - Number(row.updatedAt ?? 0) > HOME_RECAP_DRAFT_MAX_AGE_MS) continue;
      const text = String(row.recapPostDraftMd ?? "").trim();
      if (!text) continue;
      let channelName = "General";
      if (row.recapPostChannelId) {
        const ch: any = await ctx.db.get(row.recapPostChannelId);
        if (ch && ch.status === "active" && String(ch.communityId) === String(args.communityId)) {
          channelName = String(ch.name ?? "General");
        }
      }
      recapDrafts.push({
        id: String(row._id),
        event_id: String(row.eventId),
        occurrence_starts_at: Number(row.occurrenceStartsAt),
        title: String(row.title ?? "Community call"),
        channel_name: channelName,
        is_pod: false,
        text,
        learned_note_count: Array.isArray(row.learnedNoteSlugs) ? row.learnedNoteSlugs.length : 0,
        updated_at: Number(row.updatedAt ?? 0),
      });
      if (recapDrafts.length >= HOME_RECAP_DRAFTS_MAX) break;
    }

    // 2. Recently ended open-community calls awaiting transcript/audio drop-in
    // (or currently processing/failed so Home never drops an in-flight upload).
    // Fetch one-off window events and recurring series separately so older
    // recurring series aren't crowded out by newer one-off or pod events.
    const windowStartMs = nowMs - HOME_ENDED_CALL_LOOKBACK_MS;
    const windowEndMs = nowMs - POST_CALL_GRACE_MS;
    const oneOffEvents: any[] = await ctx.db
      .query("communityEvents")
      .withIndex("by_community_status_startsAt", (q: any) =>
        q
          .eq("communityId", args.communityId)
          .eq("status", "live")
          .gte("startsAt", Math.max(0, windowStartMs - MAX_EVENT_DURATION_MS))
          .lte("startsAt", windowEndMs),
      )
      .order("desc")
      .take(200);

    const recurringEvents: any[] = [];
    for (const frequency of ["daily", "weekly", "monthly"] as const) {
      const rows: any[] = await ctx.db
        .query("communityEvents")
        .withIndex("by_community_status_recurrenceFrequency_startsAt", (q: any) =>
          q
            .eq("communityId", args.communityId)
            .eq("status", "live")
            .eq("recurrenceFrequency", frequency)
            .lte("startsAt", windowEndMs),
        )
        .order("desc")
        .take(100);
      recurringEvents.push(...rows);
    }

    const uniqueEvents = new Map<string, any>();
    for (const event of [...oneOffEvents, ...recurringEvents]) {
      if (!isPodEvent(event)) {
        uniqueEvents.set(String(event._id), event);
      }
    }

    const endedCandidates: Array<{ event: any; startsAt: number; endsAt: number }> = [];
    for (const event of uniqueEvents.values()) {
      for (const occ of endedOccurrencesInWindow(event, windowStartMs, windowEndMs)) {
        endedCandidates.push({ event, startsAt: occ.startsAt, endsAt: occ.endsAt });
      }
    }
    endedCandidates.sort((a, b) => b.endsAt - a.endsAt);

    const endedCalls: CloudEndedCallPrompt[] = [];
    for (const candidate of endedCandidates.slice(0, 20)) {
      const [existingMemory, followup, callRoom] = await Promise.all([
        callMemoryForOccurrence(ctx, scope, candidate.event._id, candidate.startsAt),
        callFollowupForOccurrence(ctx, scope, candidate.event._id, candidate.startsAt),
        ctx.db
          .query("communityCallRooms")
          .withIndex("by_event_occurrence", (q: any) =>
            q.eq("eventId", candidate.event._id).eq("occurrenceStartsAt", candidate.startsAt),
          )
          .first(),
      ]);
      if (
        existingMemory?.status === "ready" ||
        followup?.dismissedAt ||
        (callRoom &&
          (callRoom.status === "live" ||
            callRoom.status === "transcribing" ||
            callRoom.status === "completed"))
      ) {
        continue;
      }
      endedCalls.push({
        event_id: String(candidate.event._id),
        occurrence_starts_at: candidate.startsAt,
        occurrence_ends_at: candidate.endsAt,
        title: String(candidate.event.title ?? "Community call"),
        is_pod: false,
        pod_name: null,
      });
      if (endedCalls.length >= HOME_ENDED_CALLS_MAX) break;
    }

    return {
      ended_calls: endedCalls,
      recap_drafts: recapDrafts,
    };
  },
});

// 15-minute cron: right after a scheduled community or pod call wraps up,
// sends one calm, private Guide check-in to the host so they never forget to
// drop in the transcript or recording. Zero AI tokens spent; strictly idempotent.
export const nudgeHostsAfterEndedCallsInternal = internalMutation({
  args: {
    nowMs: v.optional(v.number()),
  },
  handler: async (ctx, args): Promise<{ nudged: number; checked: number }> => {
    const nowMs =
      typeof args.nowMs === "number" && Number.isFinite(args.nowMs) ? Math.floor(args.nowMs) : Date.now();
    const windowStartMs = nowMs - POST_CALL_NUDGE_WINDOW_MS;
    const windowEndMs = nowMs - POST_CALL_GRACE_MS;

    const oneOffRows: any[] = await ctx.db
      .query("communityEvents")
      .withIndex("by_status_startsAt", (q: any) =>
        q
          .eq("status", "live")
          .gte("startsAt", Math.max(0, windowStartMs - MAX_EVENT_DURATION_MS))
          .lte("startsAt", windowEndMs),
      )
      .take(NUDGE_EVENTS_SCAN_LIMIT);

    const recurringRows: any[] = [];
    for (const frequency of ["daily", "weekly", "monthly"] as const) {
      const rows: any[] = await ctx.db
        .query("communityEvents")
        .withIndex("by_status_recurrenceFrequency_startsAt", (q: any) =>
          q.eq("status", "live").eq("recurrenceFrequency", frequency).lte("startsAt", windowEndMs),
        )
        .take(NUDGE_EVENTS_SCAN_LIMIT);
      recurringRows.push(...rows);
    }

    const byEventId = new Map<string, any>();
    for (const row of [...oneOffRows, ...recurringRows]) {
      byEventId.set(String(row._id), row);
    }

    const communityCache = new Map<string, { eligible: boolean; community: any | null }>();
    let nudged = 0;
    let checked = 0;

    for (const event of byEventId.values()) {
      if (nudged >= NUDGE_PER_RUN_LIMIT) break;
      const occurrences = endedOccurrencesInWindow(event, windowStartMs, windowEndMs);
      if (occurrences.length === 0) continue;

      const commKey = String(event.communityId);
      let commEntry = communityCache.get(commKey);
      if (!commEntry) {
        const community: any = await ctx.db.get(event.communityId);
        const eligible = Boolean(
          community &&
            communityIsActive(community) &&
            (await communityAgentIsOn(ctx, event.communityId)) &&
            (await communityHasProactiveAgentTier(ctx, event.communityId, nowMs)),
        );
        commEntry = { eligible, community: eligible ? community : null };
        communityCache.set(commKey, commEntry);
      }
      if (!commEntry.eligible || !commEntry.community) continue;

      const scope = scopeForEvent(event);
      const podChannel: any = isPodEvent(event) ? await ctx.db.get(event.podChannelId) : null;
      const podName = podChannel ? String(podChannel.name ?? "your pod") : null;

      for (const occ of occurrences) {
        if (nudged >= NUDGE_PER_RUN_LIMIT) break;
        checked += 1;

        const [existingMemory, existingFollowup, callRoom] = await Promise.all([
          callMemoryForOccurrence(ctx, scope, event._id, occ.startsAt),
          callFollowupForOccurrence(ctx, scope, event._id, occ.startsAt),
          ctx.db
            .query("communityCallRooms")
            .withIndex("by_event_occurrence", (q: any) =>
              q.eq("eventId", event._id).eq("occurrenceStartsAt", occ.startsAt),
            )
            .first(),
        ]);
        if (
          existingMemory ||
          existingFollowup?.nudgedAt ||
          existingFollowup?.dismissedAt ||
          (callRoom &&
            (callRoom.status === "live" ||
              callRoom.status === "transcribing" ||
              callRoom.status === "completed"))
        ) {
          continue;
        }

        const hostUserId = await resolvePostCallNudgeHostUserId(ctx, commEntry.community, event);
        if (!hostUserId) continue;
        if (!(await hostWantsPostCallNudge(ctx, event.communityId, hostUserId))) continue;

        if (existingFollowup) {
          await ctx.db.patch(existingFollowup._id, {
            nudgedUserId: hostUserId,
            nudgedAt: nowMs,
            updatedAt: nowMs,
          });
        } else {
          await insertCallFollowup(ctx, scope, {
            communityId: event.communityId,
            eventId: event._id,
            occurrenceStartsAt: occ.startsAt,
            nudgedUserId: hostUserId,
            nudgedAt: nowMs,
            updatedAt: nowMs,
          });
        }

        const title = String(event.title ?? "Your call").trim() || "Your call";
        const text = podName
          ? `**${title}** (${podName}) just wrapped. Whenever you're ready, open the pod event and drop in the transcript or recording — I'll write a private recap locked to ${podName}, update pod knowledge, and draft the pod post for your approval.`
          : `**${title}** just wrapped. Whenever you're ready, drop the transcript or recording into **Needs you** on Home (or on the event) — I'll write a clean recap for members, update community knowledge, and draft the room post for your one-click approval.`;

        await deliverAssistantMessageToMemberCommunityThread(ctx, {
          communityId: event.communityId,
          memberUserId: hostUserId,
          messageKey: `call-post-nudge:${String(event._id)}:${occ.startsAt}`,
          contentJson: {
            text,
            meta: {
              kind: "call_memory_followup",
              event_id: String(event._id),
              occurrence_starts_at: occ.startsAt,
              is_pod: Boolean(podName),
            },
          },
        });
        nudged += 1;
      }
    }

    return { nudged, checked };
  },
});

// Knowledge page & Pod Knowledge call archive: returns completed call recaps
// and/or ready video recordings for the requested scope, enforcing pod access
// and the hosts_only privacy wall. Never returns raw transcriptText.
export const listCommunityCallLibrary = query({
  args: {
    userId: v.optional(v.id("users")),
    authSubject: v.optional(v.string()),
    communityId: v.id("communities"),
    podChannelId: v.optional(v.id("communityChannels")),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args): Promise<CloudCommunityCallLibrary> => {
    const userId = await resolveUserIdForAuthenticatedRequest({
      ctx,
      userId: args.userId,
      authSubject: args.authSubject ?? null,
    });
    await requireCommunityChatAccess({ ctx, communityId: args.communityId, userId });

    const targetScopeEvent = {
      communityId: args.communityId,
      ...(args.podChannelId ? { podChannelId: args.podChannelId } : {}),
    };
    if (args.podChannelId) {
      const channel: any = await ctx.db.get(args.podChannelId);
      if (!channel || String(channel.communityId) !== String(args.communityId)) {
        throw new Error("community_pod_not_found");
      }
      if (!(await eventViewer(ctx, args.communityId, userId)(targetScopeEvent))) {
        return { calls: [], can_manage: false };
      }
    }

    const canManage = await canManageEventCall(ctx, targetScopeEvent, userId);
    const scope = args.podChannelId
      ? podScopeKey(args.podChannelId)
      : communityScopeKey(args.communityId);
    const maxItems = Math.max(1, Math.min(50, Math.floor(args.limit ?? 30)));
    const rows = await callMemoriesByUpdated(ctx, scope).order("desc").take(maxItems * 2);

    const calls: CloudCallMemoryMemberView[] = [];
    for (const row of rows) {
      const hasReadyRecap = row.status === "ready";
      const hasReadyRecording = Boolean(
        row.recordingStatus === "ready" &&
          typeof row.recordingStorageKey === "string" &&
          row.recordingStorageKey.trim(),
      );
      if (!hasReadyRecap && !hasReadyRecording) continue;
      if (!canManage && row.visibility === "hosts_only") continue;
      calls.push(toMemberView(row));
      if (calls.length >= maxItems) break;
    }

    calls.sort((a, b) => b.occurrence_starts_at - a.occurrence_starts_at);
    return { calls, can_manage: canManage };
  },
});

// What was said and typed in one call: the transcript (Chief of Staff) and the
// chat. Same audience as the replay: members on a Members call, hosts only on a
// Private one.
export const getCallRecord = query({
  args: {
    userId: v.optional(v.id("users")),
    authSubject: v.optional(v.string()),
    communityId: v.id("communities"),
    callMemoryId: v.string(),
  },
  handler: async (ctx, args): Promise<CloudCallRecord> => {
    const userId = await resolveUserIdForAuthenticatedRequest({
      ctx,
      userId: args.userId,
      authSubject: args.authSubject ?? null,
    });
    await requireCommunityChatAccess({ ctx, communityId: args.communityId, userId });
    const normalizedId = ctx.db.normalizeId("communityCallMemories", args.callMemoryId);
    const row: any = normalizedId ? await ctx.db.get(normalizedId) : null;
    if (!row || String(row.communityId) !== String(args.communityId)) {
      throw new Error("call_memory_not_found");
    }
    const event: any = await ctx.db.get(row.eventId);
    const audience = event ?? { communityId: row.communityId, podChannelId: row.podChannelId };
    if (!(await eventViewer(ctx, args.communityId, userId)(audience))) {
      throw new Error("call_memory_not_found");
    }
    if (row.visibility === "hosts_only" && !(await canManageEventCall(ctx, audience, userId))) {
      throw new Error("call_memory_not_found");
    }
    // Who came: the people the Polynet Room let in (first names only shown in the UI).
    const room: any = await ctx.db
      .query("communityCallRooms")
      .withIndex("by_scope_event_occurrence", (q: any) =>
        q.eq("scopeKey", row.scopeKey).eq("eventId", row.eventId).eq("occurrenceStartsAt", row.occurrenceStartsAt),
      )
      .first();
    const attendeeIds: any[] = Array.isArray(room?.attendedUserIds) ? room.attendedUserIds.slice(0, 50) : [];
    const attendees: string[] = [];
    for (const attendeeId of attendeeIds) {
      const person: any = await ctx.db.get(attendeeId);
      const name = String(person?.displayName ?? person?.handle ?? "").trim();
      if (name) attendees.push(name.slice(0, 80));
    }
    return {
      call_memory_id: String(row._id),
      started_at: Number(row.consentConfirmedAt ?? row.occurrenceStartsAt),
      transcript_text: String(row.transcriptText ?? ""),
      chat: storedChatToMessages(row.chatMessages),
      attendees,
    };
  },
});

// Hosts/pod-hosts toggle a call between "members" and "hosts_only" right from
// Knowledge (or Events). Flipping to hosts_only immediately removes any
// single-source guide notes learned from this call and skips any pending room draft.
export const setCallMemoryVisibility = mutation({
  args: {
    userId: v.optional(v.id("users")),
    authSubject: v.optional(v.string()),
    communityId: v.id("communities"),
    callMemoryId: v.string(),
    visibility: v.union(v.literal("members"), v.literal("hosts_only")),
  },
  handler: async (
    ctx,
    args,
  ): Promise<{ ok: true; visibility: CallMemoryVisibility; removedNotes: number }> => {
    const userId = await resolveUserIdForAuthenticatedRequest({
      ctx,
      userId: args.userId,
      authSubject: args.authSubject ?? null,
    });
    await requireCommunityChatAccess({ ctx, communityId: args.communityId, userId });

    const normalizedId = ctx.db.normalizeId("communityCallMemories", args.callMemoryId);
    const row: any = normalizedId ? await ctx.db.get(normalizedId) : null;
    if (!row || String(row.communityId) !== String(args.communityId)) {
      throw new Error("call_memory_not_found");
    }

    const event: any = await ctx.db.get(row.eventId);
    const manageTarget = event ?? {
      communityId: row.communityId,
      podChannelId: row.podChannelId,
    };
    await requireManageEventCall(ctx, manageTarget, userId);

    const nowMs = Date.now();
    let removedNotes = 0;

    if (args.visibility === "hosts_only") {
      const scope = String(row.scopeKey) as ScopeKey;
      const ref = callEvidenceRef(row._id);
      const existingNotes = await notesByUpdated(ctx, scope).take(
        COMMUNITY_NOTES_MAX_PER_COMMUNITY + 1,
      );
      for (const note of existingNotes) {
        if (noteAuthorKind(note) !== "guide") continue;
        const refs = Array.isArray(note.evidenceRefs) ? note.evidenceRefs : [];
        if (refs.length === 1 && refs[0] === ref) {
          await ctx.db.delete(note._id);
          removedNotes += 1;
        }
      }
    }

    await ctx.db.patch(row._id, {
      visibility: args.visibility,
      ...(args.visibility === "hosts_only" && row.recapPostStatus === "waiting"
        ? { recapPostStatus: "skipped" as const, recapPostUpdatedAt: nowMs }
        : {}),
      ...(args.visibility === "hosts_only" && removedNotes > 0
        ? { learnedNoteSlugs: [] }
        : {}),
      updatedByUserId: userId,
      updatedAt: nowMs,
    });

    return { ok: true, visibility: args.visibility, removedNotes };
  },
});
