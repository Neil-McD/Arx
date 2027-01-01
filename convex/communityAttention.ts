import { communityWideEvents } from "./communityEventAudience";
import { v } from "convex/values";
import { paginationOptsValidator } from "convex/server";
import { resolveMentionRecipientSource } from "./communityNotificationAccess";
import type { Id } from "./_generated/dataModel";
import { internalMutation, internalQuery, mutation, query, type QueryCtx } from "./_generated/server";
import {
  communityInteractionEvidenceSourceIsReadable,
  resolveCommunityInteractionEvidenceSource,
} from "./communityInteractionEvidenceCore";
import {
  type CommunityMemberSettingsLike,
  type CommunityResourceModuleLike,
  type CommunityResourceLike,
  communityResourceIsLiveModulePage,
  communityResourceModuleIsLive,
  normalizeIdValue,
  requireCommunityChatAccess,
  resolveUserIdForAuthenticatedRequest,
} from "./communityCore";
import {
  advanceCommunityChatReadCursor,
  normalizeCommunityReadPosition,
  readCommunityChannelReadState,
} from "./communityReadCursorCore";
import { readCachedUserDisplayName } from "./profileCore";
import { homeTagLines, type HomeTag } from "../shared/communityHomeTags";
import {
  type CommunityChannelLike,
  interactionBelongsToChannel,
  interactionIsChannelAddressable,
  listChannelReadableRows,
  listAuthorizedCommunityChannels,
  listAuthorizedCommunityChannelPage,
  listSharedCommunityChannels,
  resolveAuthorizedCommunityChannel,
  resolveRequestedCommunityChannel,
} from "./communityChannelCore";
import {
  getCommunityChannelCapabilities,
  resolveCommunityChannelActor,
  type ChannelActor,
} from "./communityChannelAccess";
import { isInPod, podRecord } from "./communityPods";
import { MAX_PRIVATE_COMMUNITY_CHANNELS } from "../shared/communityChannelCapacity";
import { canManageCommunityResources } from "./communityResourceShared";

type CommunityAttentionSurface = "chat" | "resources" | "events" | "mentions";

type CommunityAttentionRow = {
  community_id: string;
  chat: boolean;
  resources: boolean;
  events: boolean;
  // Someone tagged this user and they have not seen it yet. Rides the chat
  // surface visually (accent dot) but has its own marker so a mention ping is
  // distinguishable from ordinary chatter.
  mentions: boolean;
  chat_last_seen_at: number | null;
  channels: CommunityChannelAttentionRow[];
};

type CommunityChannelAttentionRow = {
  channel_id: string | null;
  channel_slug: string;
  chat: boolean;
  mentions: boolean;
  chat_last_seen_at: number | null;
  latest_activity_at: number | null;
};

type CommunityInteractionRootLike = {
  _id: any;
  communityId: any;
  channelId?: any;
  actorType?: string;
  actorUserId?: any;
  status: "live" | "hidden" | "deleted";
  visibilityScope: "private" | "admin" | "community" | "public";
  lastReplyAt?: number;
  createdAt: number;
};

type CommunityInteractionReplyLike = {
  rootId: any;
  _id: any;
  communityId: any;
  channelId?: any;
  actorType?: string;
  actorUserId?: any;
  status: "live" | "hidden" | "deleted";
  visibilityScope: "private" | "admin" | "community" | "public";
  createdAt: number;
};

type CommunityEventLike = {
  _id: any;
  communityId: any;
  status: "live" | "cancelled";
  updatedAt: number;
};

const MAX_COMMUNITY_ATTENTION_RECENT_RESOURCES = 50;
const MAX_COMMUNITY_ATTENTION_RECENT_PUBLISHED_COURSES = 5;
const MAX_COMMUNITY_ATTENTION_LESSONS_PER_PUBLISHED_COURSE = 20;

function normalizePositiveMarker(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null;
  return Math.floor(value);
}

async function getCommunityMemberSettingsRow(
  ctx: any,
  communityId: any,
  userId: any,
): Promise<CommunityMemberSettingsLike | null> {
  return (await ctx.db
    .query("communityMemberSettings" as any)
    .withIndex("by_community_user", (q: any) =>
      q.eq("communityId", communityId).eq("userId", userId),
    )
    .first()) as CommunityMemberSettingsLike | null;
}

async function getLatestCommunityChannelChatActivityAt(
  ctx: any,
  communityId: any,
  channel: CommunityChannelLike,
  actor?: ChannelActor,
): Promise<number | null> {
  const [roots, replies] =
    await Promise.all([
      listChannelReadableRows<CommunityInteractionRootLike>({
        ctx,
        actor,
        tableName: "communityInteractionRoots",
        communityId,
        channel,
        limit: 1,
      }),
      listChannelReadableRows<CommunityInteractionReplyLike>({
        ctx,
        actor,
        tableName: "communityInteractionReplies",
        communityId,
        channel,
        limit: 1,
      }),
    ]);
  const latestRoot = roots[0] ?? null;
  const latestReply = replies[0] ?? null;
  const markers = [
    normalizePositiveMarker(latestRoot?.createdAt),
    normalizePositiveMarker(latestRoot?.lastReplyAt),
    normalizePositiveMarker(latestReply?.createdAt),
  ].filter((value): value is number => value !== null);
  return markers.length > 0 ? Math.max(...markers) : null;
}

// How far back a room's dot looks past the viewer's own messages for someone
// else's. Someone who has just posted this many times in a row was in the room.
const OTHERS_ACTIVITY_SCAN_LIMIT = 10;

// A room's newest activity, and its newest activity by someone other than the
// viewer: your own message never lights your own dot.
export async function getCommunityChannelActivityMarkers(
  ctx: any,
  communityId: any,
  channel: CommunityChannelLike,
  actor: ChannelActor,
  viewerUserId: any,
): Promise<{ latestAt: number | null; latestFromOthersAt: number | null }> {
  const [roots, candidates] = await Promise.all([
    listChannelReadableRows<CommunityInteractionRootLike>({
      ctx, actor, tableName: "communityInteractionRoots", communityId, channel, limit: OTHERS_ACTIVITY_SCAN_LIMIT,
    }),
    listChannelReadableRows<CommunityInteractionReplyLike>({
      ctx, actor, tableName: "communityInteractionReplies", communityId, channel, limit: OTHERS_ACTIVITY_SCAN_LIMIT,
    }),
  ]);
  // A live reply may outlive a hidden or moved root. A delegated read must
  // not expose that activity or use a stale root.lastReplyAt as a watermark.
  const replies = actor.kind === "community_app"
    ? (await Promise.all(candidates.map(async reply => {
        const root = await ctx.db.get(reply.rootId);
        return root && root.status === "live" && root.communityId === communityId &&
          interactionIsChannelAddressable(root) && interactionBelongsToChannel(root, channel) ? reply : null;
      }))).filter((row): row is CommunityInteractionReplyLike => row !== null)
    : candidates;
  const viewerKey = normalizeIdValue(viewerUserId);
  const own = (row: { actorType?: string; actorUserId?: any }) =>
    row.actorType === "human" && Boolean(viewerKey) && normalizeIdValue(row.actorUserId) === viewerKey;
  const newest = (values: Array<number | null>) => {
    const markers = values.filter((value): value is number => value !== null);
    return markers.length > 0 ? Math.max(...markers) : null;
  };
  return {
    latestAt: newest([
      normalizePositiveMarker(roots[0]?.createdAt),
      actor.kind === "community_app" ? null : normalizePositiveMarker(roots[0]?.lastReplyAt),
      normalizePositiveMarker(replies[0]?.createdAt),
    ]),
    // Replies are read from the room itself, so a root's lastReplyAt (which
    // may be the viewer's own reply) is not needed here.
    latestFromOthersAt: newest([
      normalizePositiveMarker(roots.find((row) => !own(row))?.createdAt),
      normalizePositiveMarker(replies.find((row) => !own(row))?.createdAt),
    ]),
  };
}

// A pod's plain activity is for the people in it. Builders and admins can
// open every pod, but its quiet dot is only for the pods they are in (a tag
// still reaches them anywhere they can read).
async function viewerGetsRoomChatDot(
  ctx: any,
  communityId: any,
  channel: CommunityChannelLike,
  actor: ChannelActor,
  userId: any,
): Promise<boolean> {
  if (channel.accessMode !== "restricted" || !actor.isManager) return true;
  // The viewer's own grant, read directly: the pod's member list is capped,
  // so in a large pod theirs could fall outside it.
  const own = (await ctx.db.query("communityChannelParticipants")
    .withIndex("by_channel_principal", (q: any) => q.eq("channelId", channel._id).eq("principalKey", actor.principalKey)).collect())
    .filter((row: any) => row.status === "active");
  return isInPod(own, await podRecord(ctx, communityId, channel._id), actor, userId);
}

async function getLatestCommunityChatActivityAt(
  ctx: any,
  communityId: any,
): Promise<number | null> {
  const generalChannel = await resolveRequestedCommunityChannel({
    ctx,
    communityId,
  });
  return await getLatestCommunityChannelChatActivityAt(
    ctx,
    communityId,
    generalChannel,
  );
}

// Knowledge's newest moment: when the newest lesson a member can see became
// visible to members. That is the later of the lesson's creation and its
// course's publishing, so a course written as a draft and published today is
// new today, and editing a lesson's words (or renaming or reordering a
// course) is not news. Reads stay bounded: the newest lessons by creation,
// and the few most recently published courses by their own index.
async function getLatestCommunityKnowledgeVisibleAt(
  ctx: any,
  communityId: any,
  afterMs = 0,
): Promise<number | null> {
  const lowerBound = normalizePositiveMarker(afterMs) ?? 0;
  const recentRows = (await ctx.db
    .query("communityResources" as any)
    .withIndex("by_community_createdAt", (q: any) =>
      lowerBound > 0
        ? q.eq("communityId", communityId).gt("createdAt", lowerBound)
        : q.eq("communityId", communityId),
    )
    .order("desc")
    .take(MAX_COMMUNITY_ATTENTION_RECENT_RESOURCES)) as CommunityResourceLike[];
  const referencedModuleIds = Array.from(
    new Map(
      recentRows.flatMap((row) => {
        const moduleId = normalizeIdValue(row.moduleId);
        return moduleId ? [[moduleId, row.moduleId] as const] : [];
      }),
    ).values(),
  );
  const modules = (await Promise.all(
    referencedModuleIds.map(async (moduleId) =>
      await ctx.db.get(moduleId as any) as CommunityResourceModuleLike | null,
    ),
  )).filter(
    (module): module is CommunityResourceModuleLike =>
      module !== null && normalizeIdValue(module.communityId) === normalizeIdValue(communityId),
  );
  const liveModules = new Map(
    modules
      .filter(communityResourceModuleIsLive)
      .map((module) => [String(module._id), module] as const),
  );
  const liveModuleIds = new Set(liveModules.keys());
  let latest = lowerBound;
  for (const row of recentRows) {
    if (!communityResourceIsLiveModulePage(row, liveModuleIds)) continue;
    const publishedAt = normalizePositiveMarker(liveModules.get(String(row.moduleId))?.publishedAt) ?? 0;
    latest = Math.max(latest, normalizePositiveMarker(row.createdAt) ?? 0, publishedAt);
  }
  // A course published after its lessons were written: its lessons may be
  // older than the window above, so the newest published courses are read
  // directly. One counts only when it has a lesson a member can see.
  const recentlyPublished = (await ctx.db
    .query("communityResourceModules" as any)
    .withIndex("by_community_publishedAt", (q: any) =>
      lowerBound > 0
        ? q.eq("communityId", communityId).gt("publishedAt", lowerBound)
        : q.eq("communityId", communityId),
    )
    .order("desc")
    .take(MAX_COMMUNITY_ATTENTION_RECENT_PUBLISHED_COURSES)) as CommunityResourceModuleLike[];
  for (const module of recentlyPublished) {
    const publishedAt = normalizePositiveMarker(module.publishedAt);
    if (publishedAt === null || publishedAt <= latest || !communityResourceModuleIsLive(module)) continue;
    const lessons = (await ctx.db
      .query("communityResources" as any)
      .withIndex("by_community_module", (q: any) => q.eq("communityId", communityId).eq("moduleId", module._id))
      .take(MAX_COMMUNITY_ATTENTION_LESSONS_PER_PUBLISHED_COURSE)) as CommunityResourceLike[];
    const thisCourse = new Set([String(module._id)]);
    if (lessons.some((row) => communityResourceIsLiveModulePage(row, thisCourse))) latest = publishedAt;
  }
  return latest > lowerBound ? latest : null;
}

async function getLatestCommunityEventsUpdatedAt(
  ctx: any,
  communityId: any,
  afterMs = 0,
): Promise<number | null> {
  const lowerBound = normalizePositiveMarker(afterMs) ?? 0;
  const latest = (await ctx.db
    .query("communityEvents" as any)
    .withIndex("by_community_status_updatedAt", (q: any) =>
      lowerBound > 0
        ? q.eq("communityId", communityId).eq("status", "live").gt("updatedAt", lowerBound)
        : q.eq("communityId", communityId).eq("status", "live"),
    )
    .order("desc")
    .take(20)) as CommunityEventLike[];
  // A pod's call changing isn't news for the whole community.
  const updatedAt = communityWideEvents(latest)[0]?.updatedAt;
  return typeof updatedAt === "number" && Number.isFinite(updatedAt) && updatedAt > 0
    ? Math.floor(updatedAt)
    : null;
}

const MENTION_SOURCE_SCAN_LIMIT = 5;

async function latestReadableMentionAt(ctx: any, userId: any, mentions: Array<Record<string, any>>): Promise<number> {
  for (const mention of mentions) {
    if (await resolveMentionRecipientSource({ ctx, mention, userId })) return mention.createdAt;
  }
  return 0;
}

async function getLatestCommunityMentionOfUserCreatedAt(
  ctx: any,
  communityId: any,
  userId: any,
): Promise<number | null> {
  let latestCreatedAt: number | null = null;
  for (const notifyState of ["pending", "sent", "read"] as const) {
    const latest = (await ctx.db
      .query("communityInteractionMentions" as any)
      .withIndex("by_mentionedUser_community_notifyState_createdAt", (q: any) =>
        q.eq("mentionedUserId", userId).eq("communityId", communityId).eq("notifyState", notifyState),
      )
      .order("desc")
      .take(MENTION_SOURCE_SCAN_LIMIT)) as Array<Record<string, any>>;
    const createdAt = await latestReadableMentionAt(ctx, userId, latest);
    if (typeof createdAt === "number" && Number.isFinite(createdAt) && createdAt > 0) {
      latestCreatedAt = Math.max(latestCreatedAt ?? 0, Math.floor(createdAt));
    }
  }
  return latestCreatedAt;
}

function communityAttentionChannelKey(channel: CommunityChannelLike): string {
  return normalizeIdValue(channel._id) || "general";
}

async function getLatestCommunityMentionsByChannel(args: {
  ctx: any;
  communityId: any;
  userId: any;
  channels: CommunityChannelLike[];
}): Promise<Map<string, number>> {
  const latestByChannel = new Map<string, number>();
  for (const channel of args.channels) {
    const channelIds = Array.from(
      new Set(
        channel.systemRole === "general"
          ? [channel._id, undefined]
          : [channel._id],
      ),
    );
    const batches = await Promise.all(
      channelIds.flatMap((channelId) =>
        (["pending", "sent", "read"] as const).map(
          async (notifyState) =>
            (await args.ctx.db
              .query("communityInteractionMentions" as any)
              .withIndex(
                "by_mentionedUser_community_channel_notifyState_createdAt",
                (q: any) =>
                  q
                    .eq("mentionedUserId", args.userId)
                    .eq("communityId", args.communityId)
                    .eq("channelId", channelId)
                    .eq("notifyState", notifyState),
              )
              .order("desc")
              .take(MENTION_SOURCE_SCAN_LIMIT)) as Array<Record<string, any>>,
        ),
      ),
    );
    const latestCreatedAt = Math.max(
      0,
      ...await Promise.all(batches.map(mentions => latestReadableMentionAt(args.ctx, args.userId, mentions))),
    );
    if (latestCreatedAt > 0) {
      latestByChannel.set(
        communityAttentionChannelKey(channel),
        latestCreatedAt,
      );
    }
  }
  return latestByChannel;
}

async function getCommunityAttentionRow(
  ctx: any,
  communityId: any,
  userId: any,
  selectedChannels?: CommunityChannelLike[],
): Promise<CommunityAttentionRow> {
  const settingsRow = await getCommunityMemberSettingsRow(ctx, communityId, userId);
  const actor = await resolveCommunityChannelActor({ ctx, communityId, userId });
  const channels = selectedChannels ?? await listAuthorizedCommunityChannels({ ctx, communityId, actor });
  // Anyone who can edit courses never gets the Knowledge dot: what is new
  // there is their own (or their co-hosts') work, and they see drafts anyway.
  const editsCourses = await canManageCommunityResources({ ctx, communityId, userId });
  const resourcesLastSeenAt = Math.max(0, Math.floor(settingsRow?.resourcesLastSeenAt ?? 0));
  const eventsLastSeenAt = Math.max(0, Math.floor(settingsRow?.eventsLastSeenAt ?? 0));
  const [
    channelAttentionInputs,
    latestMentionsByChannel,
    latestKnowledgeVisibleAt,
    latestEventsUpdatedAt,
  ] = await Promise.all([
    Promise.all(
      channels.map(async (channel) => ({
        channel,
        readState: await readCommunityChannelReadState(
          ctx,
          communityId,
          userId,
          channel,
        ),
        activity: await getCommunityChannelActivityMarkers(
          ctx,
          communityId,
          channel,
          actor,
          userId,
        ),
        chatDot: await viewerGetsRoomChatDot(ctx, communityId, channel, actor, userId),
      })),
    ),
    getLatestCommunityMentionsByChannel({
      ctx,
      communityId,
      userId,
      channels,
    }),
    editsCourses ? null : getLatestCommunityKnowledgeVisibleAt(ctx, communityId, resourcesLastSeenAt),
    getLatestCommunityEventsUpdatedAt(ctx, communityId, eventsLastSeenAt),
  ]);
  const channelRows: CommunityChannelAttentionRow[] = channelAttentionInputs.map(
    ({ channel, readState, activity, chatDot }) => {
      const latestMentionAt = latestMentionsByChannel.get(
        communityAttentionChannelKey(channel),
      );
      const latestActivityAt = activity.latestAt;
      return {
        channel_id: normalizeIdValue(channel._id) || null,
        channel_slug: channel.slug,
        chat:
          chatDot &&
          typeof activity.latestFromOthersAt === "number" &&
          activity.latestFromOthersAt > readState.chatSeenThroughAt,
        mentions:
          typeof latestMentionAt === "number" &&
          latestMentionAt > readState.mentionSeenThroughAt,
        chat_last_seen_at:
          readState.chatSeenThroughAt > 0
            ? readState.chatSeenThroughAt
            : null,
        latest_activity_at: latestActivityAt,
      };
    },
  );
  const generalRow = channelRows.find(
    (row) => row.channel_slug === "general",
  );
  return {
    community_id: String(communityId),
    chat: channelRows.some((row) => row.chat),
    resources:
      typeof latestKnowledgeVisibleAt === "number" &&
      latestKnowledgeVisibleAt > Math.max(0, Math.floor(settingsRow?.resourcesLastSeenAt ?? 0)),
    events:
      typeof latestEventsUpdatedAt === "number" &&
      latestEventsUpdatedAt > Math.max(0, Math.floor(settingsRow?.eventsLastSeenAt ?? 0)),
    mentions: channelRows.some((row) => row.mentions),
    // Rolling clients still render one General divider. The channel array is
    // the canonical projection for the forthcoming channel navigation.
    chat_last_seen_at: generalRow?.chat_last_seen_at ?? null,
    channels: channelRows,
  };
}

async function upsertCommunitySurfaceSeen(args: {
  ctx: any;
  communityId: any;
  userId: any;
  surface: CommunityAttentionSurface;
  nowMs: number;
  seenAtMs?: number | null;
}): Promise<void> {
  const { ctx, communityId, userId, surface, nowMs } = args;

  if (surface === "chat") {
    const latestChatActivityAt = await getLatestCommunityChatActivityAt(ctx, communityId);
    if (latestChatActivityAt === null) return;
    await advanceCommunityChatReadCursor({
      ctx,
      communityId,
      userId,
      requestedThroughAt: args.seenAtMs ?? latestChatActivityAt,
      latestReadableAt: latestChatActivityAt,
      // Chat acknowledgement metadata is server-authored even when this
      // rolling-compatibility adapter receives a client-authored nowMs.
      nowMs: Date.now(),
    });
    return;
  }

  const existing = await getCommunityMemberSettingsRow(ctx, communityId, userId);

  if (surface === "mentions") {
    const latestMentionCreatedAt = await getLatestCommunityMentionOfUserCreatedAt(ctx, communityId, userId);
    if (latestMentionCreatedAt === null) return;
    if ((existing?.mentionsLastSeenAt ?? 0) >= latestMentionCreatedAt) return;
    if (existing) {
      await ctx.db.patch(existing._id as any, {
        mentionsLastSeenAt: latestMentionCreatedAt,
        updatedAt: nowMs,
      });
      return;
    }
    await ctx.db.insert("communityMemberSettings" as any, {
      communityId,
      userId,
      muted: false,
      mentionsLastSeenAt: latestMentionCreatedAt,
      createdAt: nowMs,
      updatedAt: nowMs,
    });
    return;
  }

  if (surface === "resources") {
    const latestKnowledgeVisibleAt = await getLatestCommunityKnowledgeVisibleAt(ctx, communityId);
    if (latestKnowledgeVisibleAt === null) return;
    if ((existing?.resourcesLastSeenAt ?? 0) >= latestKnowledgeVisibleAt) return;
    if (existing) {
      await ctx.db.patch(existing._id as any, {
        resourcesLastSeenAt: latestKnowledgeVisibleAt,
        updatedAt: nowMs,
      });
      return;
    }
    await ctx.db.insert("communityMemberSettings" as any, {
      communityId,
      userId,
      muted: false,
      resourcesLastSeenAt: latestKnowledgeVisibleAt,
      createdAt: nowMs,
      updatedAt: nowMs,
    });
    return;
  }

  const latestEventsUpdatedAt = await getLatestCommunityEventsUpdatedAt(ctx, communityId);
  if (latestEventsUpdatedAt === null) return;
  const requestedEventsSeenAt = normalizePositiveMarker(args.seenAtMs);
  if (requestedEventsSeenAt === null) return;
  const nextEventsLastSeenAt = Math.min(latestEventsUpdatedAt, requestedEventsSeenAt);
  if ((existing?.eventsLastSeenAt ?? 0) >= nextEventsLastSeenAt) return;
  if (existing) {
    await ctx.db.patch(existing._id as any, {
      eventsLastSeenAt: nextEventsLastSeenAt,
      updatedAt: nowMs,
    });
    return;
  }
  await ctx.db.insert("communityMemberSettings" as any, {
    communityId,
    userId,
    muted: false,
    eventsLastSeenAt: nextEventsLastSeenAt,
    createdAt: nowMs,
    updatedAt: nowMs,
  });
}

export async function acknowledgeCommunityChatReadForUser(args: {
  actor?: ChannelActor;
  ctx: any;
  communityId: any;
  channelId?: any | null;
  userId: any;
  requestedThroughAt?: number | null;
}): Promise<{ ok: true; advanced: boolean; seenThroughAt: number }> {
  const actor = args.actor ?? await resolveCommunityChannelActor(args);
  const channel = await resolveAuthorizedCommunityChannel({
    ctx: args.ctx,
    actor, capability: "canRead",
    communityId: args.communityId,
    channelId: args.channelId,
    ensureGeneralForWrite: true,
  });
  const latestReadableAt = actor.kind === "community_app"
    ? (await getCommunityChannelActivityMarkers(args.ctx, args.communityId, channel, actor, args.userId)).latestAt
    : await getLatestCommunityChannelChatActivityAt(args.ctx, args.communityId, channel, actor);
  const result = await advanceCommunityChatReadCursor({
    actor,
    ctx: args.ctx,
    communityId: args.communityId,
    channelId: channel._id,
    userId: args.userId,
    requestedThroughAt: Math.min(Date.now(), args.requestedThroughAt ?? latestReadableAt ?? 0),
    latestReadableAt,
  });
  return {
    ok: true,
    advanced: result.advanced,
    seenThroughAt: result.seenThroughAt,
  };
}

export const listMyCommunityAttentionPage = query({
  args: { authSubject: v.optional(v.string()), communityId: v.id("communities"),
    section: v.union(v.literal("shared"), v.literal("private")), paginationOpts: paginationOptsValidator },
  handler: async (ctx, args) => {
    const userId = await resolveUserIdForAuthenticatedRequest({ ctx, authSubject: args.authSubject ?? null });
    const actor = await resolveCommunityChannelActor({ ctx, communityId: args.communityId, userId });
    // Attention has several indexed reads per room, so use smaller pages than
    // a plain directory listing. No read cursor is mutated by this query.
    const result = await listAuthorizedCommunityChannelPage({ ctx, communityId: args.communityId, actor,
      section: args.section, paginationOpts: { ...args.paginationOpts, numItems: Math.min(10, args.paginationOpts.numItems) } });
    const attention = await getCommunityAttentionRow(ctx, args.communityId, userId, result.page);
    return { ...result, page: attention.channels, attention };
  },
});

const MAX_COMMUNITY_RAIL_ATTENTION_BATCH = 25;

type CommunityRailAttentionRow = {
  community_id: string;
  chat: boolean;
  resources: boolean;
  events: boolean;
  mentions: boolean;
};

async function hasUnreadCommunityMention(
  ctx: any,
  communityId: any,
  userId: any,
): Promise<boolean> {
  const rows = (
    await Promise.all(
      (["pending", "sent", "read"] as const).map(async (notifyState) =>
        (await ctx.db
          .query("communityInteractionMentions" as any)
          .withIndex("by_mentionedUser_community_notifyState_createdAt", (q: any) =>
            q.eq("mentionedUserId", userId).eq("communityId", communityId).eq("notifyState", notifyState),
          )
          .order("desc")
          .take(HOME_TAGS_SCAN_LIMIT)) as Array<Record<string, any>>,
      ),
    )
  )
    .flat()
    .sort((a, b) => Number(b.createdAt) - Number(a.createdAt))
    .slice(0, HOME_TAGS_SCAN_LIMIT);
  if (rows.length === 0) return false;
  const positions = new Map<string, number>();
  const positionOf = async (channel: CommunityChannelLike) => {
    const key = communityAttentionChannelKey(channel);
    if (!positions.has(key)) {
      positions.set(
        key,
        (await readCommunityChannelReadState(ctx, communityId, userId, channel)).mentionSeenThroughAt,
      );
    }
    return positions.get(key)!;
  };
  for (const mention of rows) {
    if (mention.notifyState === "suppressed") continue;
    const createdAt = normalizeCommunityReadPosition(mention.createdAt);
    if (createdAt <= 0) continue;
    if (mention.channelId) {
      const known = positions.get(normalizeIdValue(mention.channelId));
      if (known !== undefined && createdAt <= known) continue;
    }
    const resolved = await resolveMentionRecipientSource({ ctx, mention, userId });
    if (!resolved) continue;
    if (createdAt > (await positionOf(resolved.channel as CommunityChannelLike))) {
      return true;
    }
  }
  return false;
}

async function listSharedChannelsForRailAttention(
  ctx: any,
  communityId: any,
  actor: ChannelActor,
): Promise<CommunityChannelLike[]> {
  let shared: CommunityChannelLike[];
  try {
    shared = await listSharedCommunityChannels({ ctx, communityId });
  } catch (error) {
    if (error instanceof Error && error.message === "community_general_channel_missing") {
      shared = [await resolveRequestedCommunityChannel({ ctx, communityId })];
    } else {
      throw error;
    }
  }
  const readable = await Promise.all(
    shared.map(async (channel) =>
      (await getCommunityChannelCapabilities({ ctx, channel, actor })).canRead ? channel : null,
    ),
  );
  return readable.filter((channel): channel is CommunityChannelLike => channel !== null);
}

async function listReadableActiveRestrictedChannelsForRailAttention(
  ctx: any,
  communityId: any,
  actor: ChannelActor,
): Promise<CommunityChannelLike[]> {
  // Capacity bounds active restricted rooms (<= MAX_PRIVATE_COMMUNITY_CHANNELS),
  // not historical participant grants on archived rooms. Reading active rooms
  // directly avoids archived-grant starvation while staying strictly bounded.
  const activeRestricted = (await ctx.db
    .query("communityChannels" as any)
    .withIndex("by_community_access_status_position", (q: any) =>
      q.eq("communityId", communityId).eq("accessMode", "restricted").eq("status", "active"),
    )
    .take(MAX_PRIVATE_COMMUNITY_CHANNELS)) as CommunityChannelLike[];
  if (activeRestricted.length === 0) return [];
  const readable = await Promise.all(
    activeRestricted.map(async (channel) =>
      (await getCommunityChannelCapabilities({ ctx, channel, actor })).canRead ? channel : null,
    ),
  );
  return readable.filter((channel): channel is CommunityChannelLike => channel !== null);
}

async function channelHasUnreadRailSignal(args: {
  ctx: any;
  communityId: any;
  channel: CommunityChannelLike;
  actor: ChannelActor;
  userId: any;
  checkChatDot: boolean;
}): Promise<{ chat: boolean; mentions: boolean }> {
  const [readState, latestMentionsByChannel, activity] = await Promise.all([
    readCommunityChannelReadState(args.ctx, args.communityId, args.userId, args.channel),
    getLatestCommunityMentionsByChannel({
      ctx: args.ctx,
      communityId: args.communityId,
      userId: args.userId,
      channels: [args.channel],
    }),
    args.checkChatDot
      ? getCommunityChannelActivityMarkers(
          args.ctx,
          args.communityId,
          args.channel,
          args.actor,
          args.userId,
        )
      : Promise.resolve(null),
  ]);
  const latestMentionAt = latestMentionsByChannel.get(communityAttentionChannelKey(args.channel));
  const mentions =
    typeof latestMentionAt === "number" && latestMentionAt > readState.mentionSeenThroughAt;
  const chat =
    Boolean(activity) &&
    typeof activity?.latestFromOthersAt === "number" &&
    activity.latestFromOthersAt > readState.chatSeenThroughAt;
  return { chat, mentions };
}

async function getCommunityRailAttentionSummary(
  ctx: any,
  communityId: any,
  userId: any,
): Promise<CommunityRailAttentionRow | null> {
  let actor: ChannelActor;
  try {
    actor = await resolveCommunityChannelActor({ ctx, communityId, userId });
  } catch {
    // Fail closed: unauthorized or revoked communities are omitted cleanly
    // instead of breaking rail indicators for the rest of the sidebar.
    return null;
  }
  const communityIdStr = String(communityId);
  const [settingsRow, editsCourses] = await Promise.all([
    getCommunityMemberSettingsRow(ctx, communityId, userId),
    canManageCommunityResources({ ctx, communityId, userId }),
  ]);
  const eventsLastSeenAt = Math.max(0, Math.floor(settingsRow?.eventsLastSeenAt ?? 0));
  const latestEventsUpdatedAt = await getLatestCommunityEventsUpdatedAt(
    ctx,
    communityId,
    eventsLastSeenAt,
  );
  const events =
    typeof latestEventsUpdatedAt === "number" &&
    latestEventsUpdatedAt > eventsLastSeenAt;
  if (events) {
    return { community_id: communityIdStr, chat: false, resources: false, events: true, mentions: false };
  }
  const resourcesLastSeenAt = Math.max(0, Math.floor(settingsRow?.resourcesLastSeenAt ?? 0));
  const latestKnowledgeVisibleAt = editsCourses
    ? null
    : await getLatestCommunityKnowledgeVisibleAt(ctx, communityId, resourcesLastSeenAt);
  const resources =
    typeof latestKnowledgeVisibleAt === "number" &&
    latestKnowledgeVisibleAt > resourcesLastSeenAt;
  if (resources) {
    return { community_id: communityIdStr, chat: false, resources: true, events: false, mentions: false };
  }
  if (await hasUnreadCommunityMention(ctx, communityId, userId)) {
    return { community_id: communityIdStr, chat: false, resources: false, events: false, mentions: true };
  }
  const sharedChannels = await listSharedChannelsForRailAttention(ctx, communityId, actor);
  for (const channel of sharedChannels) {
    const signal = await channelHasUnreadRailSignal({
      ctx,
      communityId,
      channel,
      actor,
      userId,
      checkChatDot: true,
    });
    if (signal.chat || signal.mentions) {
      return {
        community_id: communityIdStr,
        chat: signal.chat,
        resources: false,
        events: false,
        mentions: signal.mentions,
      };
    }
  }
  const restrictedChannels = await listReadableActiveRestrictedChannelsForRailAttention(
    ctx,
    communityId,
    actor,
  );
  for (const channel of restrictedChannels) {
    const checkChatDot = await viewerGetsRoomChatDot(ctx, communityId, channel, actor, userId);
    const signal = await channelHasUnreadRailSignal({
      ctx,
      communityId,
      channel,
      actor,
      userId,
      checkChatDot,
    });
    if (signal.chat || signal.mentions) {
      return {
        community_id: communityIdStr,
        chat: signal.chat,
        resources: false,
        events: false,
        mentions: signal.mentions,
      };
    }
  }
  return { community_id: communityIdStr, chat: false, resources: false, events: false, mentions: false };
}

// Single shared sidebar rail attention query for non-active communities.
// Replaces 2+ per-community paginated watches with one bounded multi-community
// read that short-circuits as soon as any unread signal is detected.
export const listMyCommunityRailAttention = query({
  args: {
    authSubject: v.optional(v.string()),
    communityIds: v.array(v.id("communities")),
  },
  handler: async (ctx, args): Promise<CommunityRailAttentionRow[]> => {
    const userId = await resolveUserIdForAuthenticatedRequest({
      ctx,
      authSubject: args.authSubject ?? null,
    });
    const uniqueCommunityIds: Array<typeof args.communityIds[number]> = [];
    const seen = new Set<string>();
    for (const communityId of args.communityIds) {
      const key = normalizeIdValue(communityId);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      uniqueCommunityIds.push(communityId);
      if (uniqueCommunityIds.length >= MAX_COMMUNITY_RAIL_ATTENTION_BATCH) break;
    }
    if (uniqueCommunityIds.length === 0) return [];
    const rows = await Promise.all(
      uniqueCommunityIds.map((communityId) =>
        getCommunityRailAttentionSummary(ctx, communityId, userId),
      ),
    );
    return rows.filter((row): row is CommunityRailAttentionRow => row !== null);
  },
});

// How many of the newest tags of you Home looks through. Tags are indexed by
// who was tagged, so this never reads the community's posts.
const HOME_TAGS_SCAN_LIMIT = 40;

// How many unseen tags of you one room reports to the Mac.
const ROOM_TAGS_MAX = 10;

// The same tags Home counts (by name, @everybody, and replies to you), for one
// room the caller has already authorized for this actor. Newer than the shared
// read position only. Each source is checked against this room itself, so a
// delegated app never inherits an owner's wider view and a hidden, removed or
// moved post says nothing. Identifiers and flags only, never words or names.
export async function listUnseenRoomTags(
  ctx: QueryCtx, communityId: Id<"communities">, userId: Id<"users">, channel: CommunityChannelLike, seenThroughAt: number,
) {
  // General also holds rows written before channels existed.
  const channelIds = channel.systemRole === "general" && channel._id ? [channel._id, undefined] : [channel._id];
  const rows = (await Promise.all(channelIds.flatMap(channelId =>
    (["pending", "sent", "read"] as const).map(notifyState => ctx.db.query("communityInteractionMentions")
      .withIndex("by_mentionedUser_community_channel_notifyState_createdAt", q =>
        q.eq("mentionedUserId", userId).eq("communityId", communityId).eq("channelId", channelId)
          .eq("notifyState", notifyState).gt("createdAt", seenThroughAt))
      .order("desc").take(MENTION_SOURCE_SCAN_LIMIT))))).flat()
    .sort((a, b) => b.createdAt - a.createdAt || a._id.localeCompare(b._id));
  const tags = [];
  for (const mention of rows) {
    if (tags.length >= ROOM_TAGS_MAX) break;
    if (mention.mentionKind !== "user" || !(mention.replyId ?? mention.rootId)) continue;
    const source = await resolveCommunityInteractionEvidenceSource({
      ctx, communityId, objectType: mention.replyId ? "reply" : "root", objectId: mention.replyId ?? mention.rootId,
    });
    if (!source || !communityInteractionEvidenceSourceIsReadable(source) ||
        (mention.rootId && mention.rootId !== source.root._id) ||
        !interactionBelongsToChannel(source.root, channel) || !interactionBelongsToChannel(source.row, channel) ||
        normalizeIdValue(source.row.actorUserId) === normalizeIdValue(userId)) continue;
    tags.push({
      id: String(mention._id), root_id: String(source.root._id),
      reply_id: mention.replyId ? String(mention.replyId) : null, created_at_ms: mention.createdAt,
      everybody: Boolean(mention.sourceBroadcastId), reply: Boolean(mention.replyNotification),
    });
  }
  return tags;
}

// Home's tag lines (shared/communityHomeTags.ts): every tag of this person in
// this community they haven't seen, by the dots' own rule. A tag counts only
// while its post is up and its room is one they can still read
// (resolveMentionRecipientSource), and stays until their read position in
// that room passes it. Read live, so a line comes and goes with the dot.
export const listMyHomeTags = query({
  args: { authSubject: v.optional(v.string()), communityId: v.id("communities") },
  handler: async (ctx, args) => {
    const userId = await resolveUserIdForAuthenticatedRequest({ ctx, authSubject: args.authSubject ?? null });
    await requireCommunityChatAccess({ ctx, communityId: args.communityId, userId });
    // Suppressed tags are left out by the index itself, as the dots' are.
    const rows = (await Promise.all((["pending", "sent", "read"] as const).map(async (notifyState) =>
      (await ctx.db
        .query("communityInteractionMentions" as any)
        .withIndex("by_mentionedUser_community_notifyState_createdAt", (q: any) =>
          q.eq("mentionedUserId", userId).eq("communityId", args.communityId).eq("notifyState", notifyState))
        .order("desc")
        .take(HOME_TAGS_SCAN_LIMIT)) as Array<Record<string, any>>)))
      .flat()
      .sort((a, b) => Number(b.createdAt) - Number(a.createdAt))
      .slice(0, HOME_TAGS_SCAN_LIMIT);
    // A room's read position, by the room the tag names: most tags are already
    // seen, and this skips them before their post is looked up.
    const positions = new Map<string, number>();
    const positionOf = async (channel: CommunityChannelLike) => {
      const key = normalizeIdValue(channel._id) || "general";
      if (!positions.has(key)) {
        positions.set(key, (await readCommunityChannelReadState(ctx, args.communityId, userId, channel)).mentionSeenThroughAt);
      }
      return positions.get(key)!;
    };
    const names = new Map<string, string>();
    const nameOf = (authorId: any) => readCachedUserDisplayName(ctx, authorId, names, "Someone");
    const viewerKey = normalizeIdValue(userId);
    const tags: HomeTag[] = [];
    for (const mention of rows) {
      if (mention.mentionKind !== "user" || mention.notifyState === "suppressed") continue;
      const createdAt = normalizeCommunityReadPosition(mention.createdAt);
      if (mention.channelId) {
        const known = positions.get(normalizeIdValue(mention.channelId));
        if (known !== undefined && createdAt <= known) continue;
      }
      const resolved = await resolveMentionRecipientSource({ ctx, mention, userId });
      if (!resolved) continue;
      const { channel, source } = resolved as { channel: CommunityChannelLike & { name?: string }; source: any };
      if (createdAt <= await positionOf(channel)) continue;
      // Your own message never tags you.
      if (normalizeIdValue(source.row.actorUserId) === viewerKey) continue;
      tags.push({
        id: normalizeIdValue(mention._id),
        author: source.row.actorUserId ? await nameOf(source.row.actorUserId) : "The guide",
        everybody: Boolean(mention.sourceBroadcastId),
        reply: Boolean(mention.replyNotification),
        room: String(channel.name ?? channel.slug ?? "General"),
        isPod: channel.accessMode === "restricted",
        channelSlug: String(channel.slug ?? "general"),
        rootId: normalizeIdValue(source.root._id),
        text: String(source.row.contentSummary || source.row.title || ""),
        createdAt,
      });
    }
    return homeTagLines(tags);
  },
});

export const markCommunitySurfaceSeen = mutation({
  args: {
    userId: v.optional(v.id("users")),
    authSubject: v.optional(v.string()),
    communityId: v.id("communities"),
    surface: v.union(v.literal("chat"), v.literal("resources"), v.literal("events"), v.literal("mentions")),
    seenAtMs: v.optional(v.number()),
    nowMs: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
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
    await upsertCommunitySurfaceSeen({
      ctx,
      communityId: args.communityId,
      userId,
      surface: args.surface,
      seenAtMs: args.seenAtMs ?? null,
      nowMs: args.nowMs ?? Date.now(),
    });
    return { ok: true };
  },
});

// Canonical chat acknowledgement: the client supplies the newest server-issued
// position it actually rendered while caught up. Access is re-authorized and
// the position is clamped to the current readable head before it can advance.
export const acknowledgeCommunityChatRead = mutation({
  args: {
    userId: v.optional(v.id("users")),
    authSubject: v.optional(v.string()),
    communityId: v.id("communities"),
    channelId: v.optional(v.id("communityChannels")),
    throughAtMs: v.number(),
  },
  handler: async (ctx, args) => {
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
    return await acknowledgeCommunityChatReadForUser({
      ctx,
      communityId: args.communityId,
      channelId: args.channelId,
      userId,
      requestedThroughAt: args.throughAtMs,
    });
  },
});

// Community sites: the trusted member's attention for the channels on one
// listing page (by slug), read only. Rows match a listing by channel id, or by
// slug for a General that has no stored row yet.
export const listCommunityChannelAttentionForUserInternal = internalQuery({
  args: { userId: v.id("users"), communityId: v.id("communities"), channelSlugs: v.array(v.string()) },
  handler: async (ctx, args) => {
    await requireCommunityChatAccess({ ctx, communityId: args.communityId, userId: args.userId });
    const actor = await resolveCommunityChannelActor({ ctx, communityId: args.communityId, userId: args.userId });
    const channels: CommunityChannelLike[] = [];
    for (const channelSlug of new Set(args.channelSlugs.slice(0, 100))) {
      try {
        channels.push(await resolveAuthorizedCommunityChannel({ ctx, communityId: args.communityId, channelSlug, actor, capability: "canRead" }));
      } catch {
        // A channel the member can no longer read simply has no attention.
      }
    }
    return (await getCommunityAttentionRow(ctx, args.communityId, args.userId, channels)).channels;
  },
});

// Community sites: mark one channel (by slug) read for the trusted member,
// through the same clamped acknowledgement Studio uses.
export const markCommunityChannelReadForUserInternal = internalMutation({
  args: { userId: v.id("users"), communityId: v.id("communities"), channelSlug: v.string(), throughAtMs: v.optional(v.number()) },
  handler: async (ctx, args) => {
    await requireCommunityChatAccess({ ctx, communityId: args.communityId, userId: args.userId });
    const actor = await resolveCommunityChannelActor({ ctx, communityId: args.communityId, userId: args.userId });
    const channel = await resolveAuthorizedCommunityChannel({ ctx, communityId: args.communityId,
      channelSlug: args.channelSlug, actor, capability: "canRead" });
    return await acknowledgeCommunityChatReadForUser({ ctx, communityId: args.communityId,
      channelId: channel._id ?? null, userId: args.userId, requestedThroughAt: args.throughAtMs ?? null });
  },
});
