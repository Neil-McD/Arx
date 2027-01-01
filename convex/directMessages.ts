import { internalMutation, internalQuery, mutation, query } from "./_generated/server";
import { discardUnsentDirectMessageAttachment, attachDirectMessageAttachments, directMessageAttachmentEntries, parseDirectMessageAttachmentIds, readDirectMessageAttachments, requireSendableDirectMessageAttachments } from "./directMessageAttachmentCore";
import { internal } from "./_generated/api";
import { v } from "convex/values";
import { AI_DUPLICATE_MIN_CHARS, AI_DUPLICATE_WINDOW_MS, aiPostFingerprint } from "../shared/aiPostingRules";
import {
  communityMembershipRowIsActive,
  normalizeIdValue,
  requireCommunityChatAccess,
  resolvePublicUserId,
  toIsoString,
  type CommunityLike,
  type CommunityMembershipLike,
} from "./communityCore";
import { resolveUserIdForAuthenticatedRequest } from "./authActor";
import { resolveViewerDirectMessageRelationship } from "./profileRelationshipCore";
import { resolveUserProfileDisplayProjectionForUser } from "./userProfileProjection";
import { getUniqueUserByNormalizedHandle } from "./profileCore";
import { stripChatInlineMarkdown } from "../shared/chatInlineMarkdown";
import {
  DIRECT_MESSAGE_TYPING_PRESENCE_SCAN_LIMIT,
  DIRECT_MESSAGE_TYPING_PRESENCE_VISIBLE_LIMIT,
  TYPING_PRESENCE_LEASE_DURATION_MS,
} from "../shared/typingPresenceContract";
import { nextDirectMessageReadSeq } from "./directMessageReadCore";
import { SITE_DM_PAGE_SIZE, siteDirectConversation, siteDirectMessage } from "../shared/directMessageSiteShape";

type UserRow = {
  _id: any;
  authSubject?: string;
  displayName?: string;
  handle?: string;
  normalizedHandle?: string;
  avatarUrl?: string;
};

export type DirectMessageConversationLike = {
  _id: any;
  kind: "direct";
  canonicalKey: string;
  createdByUserId: any;
  createdFromCommunityId: any;
  lastSeq: number;
  lastMessageAt?: number;
  createdAt: number;
  updatedAt: number;
};

type DirectMessageParticipantLike = {
  _id: any;
  conversationId: any;
  participantType: "user" | "agent";
  userId?: any;
  agentKind?: string;
  status: "active" | "left";
  lastReadSeq: number;
  lastActivityAt?: number;
  mutedAt?: number;
  createdAt: number;
  updatedAt: number;
};

export type DirectMessageLike = {
  _id: any;
  conversationId: any;
  seq: number;
  senderType: "user" | "agent" | "system";
  senderUserId?: any;
  senderAgentParticipantId?: any;
  clientMessageId?: string;
  contentJson: unknown;
  viaAi?: boolean;
  createdAt: number;
  updatedAt: number;
};

type DirectMessageTypingPresenceLike = {
  _id: any;
  conversationId: any;
  userId: any;
  displayUntil: number;
  createdAt: number;
  updatedAt: number;
};

export const MAX_DM_TEXT_CHARS = 4000;
const MAX_DM_PREVIEW_CHARS = 120;
const MAX_DM_MESSAGE_ROWS = 200;
const MAX_DM_GLOBAL_SOURCE_COMMUNITIES = 12;
const MAX_DM_GLOBAL_OWNED_COMMUNITY_ROWS = 12;
const MAX_DM_GLOBAL_SOURCE_MEMBERSHIP_ROWS = 48;
const MAX_DM_GLOBAL_RECIPIENT_MEMBERSHIP_ROWS = 150;
const MAX_DM_GLOBAL_RECIPIENT_CANDIDATE_ROWS = 150;
const MAX_DM_NETWORK_PEOPLE_ROWS = 30;
const MAX_DM_NETWORK_PRESENCE_ROWS_PER_COMMUNITY = 40;
const MAX_DM_NETWORK_EXCLUDE_USER_IDS = 200;
const MAX_DM_PEER_PRESENCE_TARGETS = 50;
const MAX_DM_PEER_PRESENCE_ROWS_PER_USER = 8;
const MAX_DM_CLIENT_MESSAGE_ID_CHARS = 64;
const MAX_DM_BLOCK_SCAN_ROWS = 200;
const DM_EMAIL_NOTIFY_DELAY_MS = 2 * 60 * 1000;
const DM_MESSAGE_RATE_LIMIT = 25;
const DM_MESSAGE_RATE_WINDOW_MS = 60 * 1000;
const DM_NEW_CONVERSATION_RATE_LIMIT = 15;
const DM_NEW_CONVERSATION_RATE_WINDOW_MS = 60 * 60 * 1000;
const DIRECT_CONVERSATION_KIND = "direct" as const;

type CommunityPresenceLike = {
  userId: any;
  lastSeenAt?: number | null;
};

type DirectMessageBlockLike = {
  _id: any;
  blockerUserId: any;
  blockedUserId: any;
};

type DirectMessageRateCounterLike = {
  _id: any;
  userId: any;
  kind: "message" | "conversation";
  windowStartMs: number;
  count: number;
};

export function normalizePublicUserId(raw: unknown): string {
  return String(raw ?? "").trim();
}

function normalizeDirectMessageText(raw: unknown): string {
  const text = String(raw ?? "").trim();
  return text.slice(0, MAX_DM_TEXT_CHARS);
}

// A message's files are read from their own rows (dmAttachments), never from
// what the stored JSON says: a row exists only for a file the sender uploaded
// through the server and this message claimed. Files from before Nov 5 have no
// row and are never served.
async function mapDirectMessageContentJsonForRead(ctx: any, messageId: any, contentJson: unknown): Promise<unknown> {
  if (!contentJson || typeof contentJson !== "object" || Array.isArray(contentJson)) return contentJson;
  const record = contentJson as Record<string, unknown>;
  if (!("attachments" in record)) return contentJson;
  const stored = Array.isArray(record.attachments) ? record.attachments.length : 0;
  return { ...record, attachments: stored > 0 ? await readDirectMessageAttachments(ctx, messageId) : [] };
}

function readDirectMessageTextPreview(contentJson: unknown): string | null {
  const rawText =
    typeof contentJson === "string"
      ? contentJson
      : contentJson && typeof contentJson === "object" && !Array.isArray(contentJson)
        ? (contentJson as Record<string, unknown>).text
        : null;
  const normalized = stripChatInlineMarkdown(rawText).replace(/\s+/g, " ").trim();
  // A message that is only files still says something in the inbox.
  if (!normalized && contentJson && typeof contentJson === "object" && !Array.isArray(contentJson)) {
    const files = (contentJson as Record<string, unknown>).attachments;
    if (Array.isArray(files) && files.length > 0) return files.length === 1 ? "Sent a file" : `Sent ${files.length} files`;
  }
  if (!normalized) return null;
  if (normalized.length <= MAX_DM_PREVIEW_CHARS) return normalized;
  return `${normalized.slice(0, MAX_DM_PREVIEW_CHARS - 3).trimEnd()}...`;
}

function buildDirectConversationCanonicalKey(leftUserId: any, rightUserId: any): string {
  const [left, right] = [normalizeIdValue(leftUserId), normalizeIdValue(rightUserId)].sort();
  if (!left || !right) throw new Error("dm_participant_required");
  return `dm:direct:v1:${left}:${right}`;
}

async function findDirectMessageBlockRow(
  ctx: any,
  blockerUserId: any,
  blockedUserId: any,
): Promise<DirectMessageBlockLike | null> {
  return (await ctx.db
    .query("dmBlocks" as any)
    .withIndex("by_blocker_blocked", (q: any) =>
      q.eq("blockerUserId", blockerUserId).eq("blockedUserId", blockedUserId),
    )
    .first()) as DirectMessageBlockLike | null;
}

async function directMessageBlockExistsBetween(
  ctx: any,
  leftUserId: any,
  rightUserId: any,
): Promise<boolean> {
  const [leftBlocksRight, rightBlocksLeft] = await Promise.all([
    findDirectMessageBlockRow(ctx, leftUserId, rightUserId),
    findDirectMessageBlockRow(ctx, rightUserId, leftUserId),
  ]);
  return Boolean(leftBlocksRight || rightBlocksLeft);
}

async function listDirectMessageBlockedUserKeysForViewer(
  ctx: any,
  viewerUserId: any,
): Promise<Set<string>> {
  const [blockedByViewer, blockingViewer] = await Promise.all([
    ctx.db
      .query("dmBlocks" as any)
      .withIndex("by_blocker_blocked", (q: any) => q.eq("blockerUserId", viewerUserId))
      .take(MAX_DM_BLOCK_SCAN_ROWS) as Promise<DirectMessageBlockLike[]>,
    ctx.db
      .query("dmBlocks" as any)
      .withIndex("by_blocked_blocker", (q: any) => q.eq("blockedUserId", viewerUserId))
      .take(MAX_DM_BLOCK_SCAN_ROWS) as Promise<DirectMessageBlockLike[]>,
  ]);
  const keys = new Set<string>();
  for (const row of blockedByViewer) {
    const key = normalizeIdValue(row.blockedUserId);
    if (key) keys.add(key);
  }
  for (const row of blockingViewer) {
    const key = normalizeIdValue(row.blockerUserId);
    if (key) keys.add(key);
  }
  return keys;
}

// Callers that answer over HTTP can say when to try again.
export class DirectMessageRateLimitError extends Error {
  constructor(readonly retryAfterMs: number, readonly kind: "conversation" | "message") { super("dm_rate_limited"); }
}

// Check both allowances before spending either one. The Mac returns a
// structured refusal from the transaction, so a caught error does not roll
// back a counter already advanced for a message that never went out.
async function enforceDirectMessageRateLimit(args: {
  ctx: any;
  userId: any;
  kind: "message" | "conversation" | "first";
}): Promise<void> {
  const now = Date.now();
  const kinds: ("message" | "conversation")[] = args.kind === "first" ? ["message", "conversation"] : [args.kind];
  const changes = [];
  for (const kind of kinds) {
    const limit = kind === "message" ? DM_MESSAGE_RATE_LIMIT : DM_NEW_CONVERSATION_RATE_LIMIT;
    const windowMs = kind === "message" ? DM_MESSAGE_RATE_WINDOW_MS : DM_NEW_CONVERSATION_RATE_WINDOW_MS;
    const counter = (await args.ctx.db.query("dmRateCounters")
      .withIndex("by_user_kind", (q: any) => q.eq("userId", args.userId).eq("kind", kind))
      .first()) as DirectMessageRateCounterLike | null;
    const start = Math.max(0, Math.floor(counter?.windowStartMs ?? 0));
    const current = counter && now - start < windowMs;
    const count = current ? Math.max(0, Math.floor(counter.count ?? 0)) : 0;
    if (count >= limit) throw new DirectMessageRateLimitError(start + windowMs - now, kind);
    changes.push({ kind, counter, data: { count: count + 1, windowStartMs: current ? start : now, updatedAt: now } });
  }
  for (const { counter, kind, data } of changes) {
    if (counter) await args.ctx.db.patch(counter._id, data);
    else await args.ctx.db.insert("dmRateCounters", { userId: args.userId, kind, ...data });
  }
}

export async function requireDirectMessageRelationshipAccess(args: {
  ctx: any;
  viewerUserId: any;
  targetUserId: any;
  preferredCommunityId?: any | null;
  requiredCommunityId?: any | null;
}): Promise<string> {
  // DM write access is defined by authenticated relationship, entitlement,
  // block, participant, and rate/payload checks. Public-profile completeness
  // is presentation state and must not become an authorization boundary.
  // Blocks fail with the same error as a missing mutual community so a block
  // is never revealed to the blocked side.
  if (await directMessageBlockExistsBetween(args.ctx, args.viewerUserId, args.targetUserId)) {
    throw new Error("dm_conversation_access_required");
  }
  const relationship = await resolveViewerDirectMessageRelationship({
    ctx: args.ctx,
    viewerUserId: args.viewerUserId,
    targetUserId: args.targetUserId,
    preferredCommunityId: args.preferredCommunityId ?? null,
  });
  const messageContextCommunityId = String(relationship.message_context_community_id ?? "").trim();
  if (!relationship.can_message || !messageContextCommunityId) {
    throw new Error("dm_conversation_access_required");
  }
  const requiredCommunityId = String(args.requiredCommunityId ?? "").trim();
  if (requiredCommunityId && messageContextCommunityId !== requiredCommunityId) {
    throw new Error("dm_conversation_access_required");
  }
  return messageContextCommunityId;
}

// Whether one person may write to another as members of this community, by the
// same rule a send applies. A block answers like any other lack of access.
export async function canDirectMessageInCommunity(ctx: any, viewerUserId: any, targetUserId: any, communityId: any): Promise<boolean> {
  if (normalizeIdValue(viewerUserId) === normalizeIdValue(targetUserId)) return false;
  try {
    await requireDirectMessageRelationshipAccess({
      ctx, viewerUserId, targetUserId, preferredCommunityId: communityId, requiredCommunityId: communityId,
    });
    return true;
  } catch (error) {
    if (error instanceof Error && error.message === "dm_conversation_access_required") return false;
    throw error;
  }
}

function normalizeRecipientSearch(raw: unknown): string {
  return String(raw ?? "")
    .trim()
    .replace(/^@+/, "")
    .toLowerCase()
    .slice(0, 80);
}

export async function findUserByPublicId(ctx: any, publicUserId: string): Promise<UserRow | null> {
  const normalized = normalizePublicUserId(publicUserId);
  if (!normalized) return null;
  return (await ctx.db
    .query("users")
    .withIndex("by_authSubject", (q: any) => q.eq("authSubject", normalized))
    .first()) as UserRow | null;
}

async function findUserByNormalizedHandle(ctx: any, normalizedHandle: string): Promise<UserRow | null> {
  const normalized = normalizeRecipientSearch(normalizedHandle);
  if (!normalized) return null;
  return await getUniqueUserByNormalizedHandle<UserRow>(ctx, normalized);
}

export async function findDirectConversationByUsers(
  ctx: any,
  leftUserId: any,
  rightUserId: any,
): Promise<DirectMessageConversationLike | null> {
  const canonicalKey = buildDirectConversationCanonicalKey(leftUserId, rightUserId);
  return (await ctx.db
    .query("dmConversations" as any)
    .withIndex("by_canonicalKey", (q: any) => q.eq("canonicalKey", canonicalKey))
    .first()) as DirectMessageConversationLike | null;
}

async function listConversationParticipants(
  ctx: any,
  conversationId: any,
): Promise<DirectMessageParticipantLike[]> {
  return (await ctx.db
    .query("dmParticipants" as any)
    .withIndex("by_conversation_user", (q: any) => q.eq("conversationId", conversationId))
    .collect()) as DirectMessageParticipantLike[];
}

async function ensureUserParticipant(args: {
  ctx: any;
  conversationId: any;
  userId: any;
  nowMs: number;
  touchActivity: boolean;
  fallbackActivityAt?: number;
}): Promise<void> {
  const existing = (await args.ctx.db
    .query("dmParticipants" as any)
    .withIndex("by_conversation_user", (q: any) =>
      q.eq("conversationId", args.conversationId).eq("userId", args.userId),
    )
    .first()) as DirectMessageParticipantLike | null;
  if (existing) {
    const patch: Record<string, unknown> = {};
    if (existing.status !== "active") {
      patch.status = "active";
    }
    if (args.touchActivity) {
      patch.lastActivityAt = args.nowMs;
    } else if (
      typeof existing.lastActivityAt !== "number" &&
      typeof args.fallbackActivityAt === "number" &&
      Number.isFinite(args.fallbackActivityAt)
    ) {
      patch.lastActivityAt = args.fallbackActivityAt;
    }
    if (Object.keys(patch).length > 0) {
      patch.updatedAt = args.nowMs;
      await args.ctx.db.patch(existing._id, patch);
    }
    return;
  }
  const initialActivityAt =
    args.touchActivity ||
    typeof args.fallbackActivityAt !== "number" ||
    !Number.isFinite(args.fallbackActivityAt)
      ? args.nowMs
      : args.fallbackActivityAt;
  await args.ctx.db.insert("dmParticipants" as any, {
    conversationId: args.conversationId,
    participantType: "user",
    userId: args.userId,
    status: "active",
    lastReadSeq: 0,
    lastActivityAt: initialActivityAt,
    createdAt: args.nowMs,
    updatedAt: args.nowMs,
  });
}

async function touchActiveConversationParticipantsActivity(args: {
  ctx: any;
  conversationId: any;
  nowMs: number;
  senderParticipantId?: any;
  senderLastReadSeq?: number;
}): Promise<void> {
  const senderParticipantKey = normalizeIdValue(args.senderParticipantId);
  const senderLastReadSeq = Math.max(0, Math.floor(args.senderLastReadSeq ?? 0));
  const participants = await listConversationParticipants(args.ctx, args.conversationId);
  await Promise.all(
    participants
      .filter((participant) => participant.status === "active")
      .map((participant) => {
        const currentLastReadSeq = Math.max(
          0,
          Math.floor(participant.lastReadSeq ?? 0),
        );
        const isSender =
          Boolean(senderParticipantKey) &&
          normalizeIdValue(participant._id) === senderParticipantKey;
        const nextLastReadSeq = isSender
          ? nextDirectMessageReadSeq(
              currentLastReadSeq,
              senderLastReadSeq,
              senderLastReadSeq,
            )
          : currentLastReadSeq;
        const patch: Record<string, unknown> = {
          lastActivityAt: args.nowMs,
          updatedAt: args.nowMs,
        };
        if (nextLastReadSeq > currentLastReadSeq) {
          patch.lastReadSeq = nextLastReadSeq;
        }
        return args.ctx.db.patch(participant._id, patch);
      }),
  );
}

export async function requireActiveUserParticipant(args: {
  ctx: any;
  conversationId: any;
  userId: any;
}): Promise<{
  conversation: DirectMessageConversationLike;
  participant: DirectMessageParticipantLike;
}> {
  const conversation = (await args.ctx.db.get(args.conversationId)) as DirectMessageConversationLike | null;
  if (!conversation) throw new Error("dm_conversation_not_found");
  const participant = (await args.ctx.db
    .query("dmParticipants" as any)
    .withIndex("by_conversation_user", (q: any) =>
      q.eq("conversationId", args.conversationId).eq("userId", args.userId),
    )
    .first()) as DirectMessageParticipantLike | null;
  if (!participant || participant.status !== "active") throw new Error("dm_participant_required");
  return { conversation, participant };
}

export async function requireDirectConversationSendAccess(args: {
  ctx: any;
  conversation: DirectMessageConversationLike;
  viewerUserId: any;
}): Promise<void> {
  if (args.conversation.kind !== DIRECT_CONVERSATION_KIND) {
    throw new Error("dm_conversation_access_required");
  }

  const viewerUserKey = normalizeIdValue(args.viewerUserId);
  const activeUserParticipants = (await listConversationParticipants(args.ctx, args.conversation._id))
    .filter(
      (participant) =>
        participant.status === "active" &&
        participant.participantType === "user" &&
        normalizeIdValue(participant.userId),
    );
  const viewerParticipant = activeUserParticipants.find(
    (participant) => normalizeIdValue(participant.userId) === viewerUserKey,
  );
  const peerParticipants = activeUserParticipants.filter(
    (participant) => normalizeIdValue(participant.userId) !== viewerUserKey,
  );

  if (!viewerParticipant || peerParticipants.length !== 1) {
    throw new Error("dm_conversation_access_required");
  }

  const peerUserId = peerParticipants[0]?.userId;
  if (!peerUserId) {
    throw new Error("dm_conversation_access_required");
  }
  await requireDirectMessageRelationshipAccess({
    ctx: args.ctx,
    viewerUserId: args.viewerUserId,
    targetUserId: peerUserId,
    preferredCommunityId: args.conversation.createdFromCommunityId,
  });
}

function publicUserIdFromRow(user: UserRow | null, fallbackId: unknown): string | null {
  const normalizedFallback = normalizeIdValue(fallbackId);
  if (!normalizedFallback) return null;
  return String(user?.authSubject ?? "").trim() || normalizedFallback;
}

async function mapDirectParticipant(ctx: any, row: DirectMessageParticipantLike) {
  if (row.participantType === "agent") {
    return {
      id: String(row._id),
      participant_type: "agent" as const,
      user_id: null,
      handle: null,
      display_name: row.agentKind ?? "AI agent",
      avatar_url: null,
      avatar_focus_x: 0.5,
      avatar_focus_y: 0.5,
      avatar_zoom: 1,
      status: row.status,
      last_read_seq: Math.max(0, Math.floor(row.lastReadSeq ?? 0)),
    };
  }
  const user = row.userId ? ((await ctx.db.get(row.userId)) as UserRow | null) : null;
  const profile = user
    ? await resolveUserProfileDisplayProjectionForUser(ctx, user)
    : {
        display_name: null,
        avatar_url: null,
        avatar_focus_x: 0.5,
        avatar_focus_y: 0.5,
        avatar_zoom: 1,
      };
  return {
    id: String(row._id),
    participant_type: "user" as const,
    user_id: row.userId ? publicUserIdFromRow(user, row.userId) : null,
    // A conversation's people know each other's public handle (their profile shows it).
    handle: String(user?.normalizedHandle ?? user?.handle ?? "").trim().replace(/^@+/, "") || null,
    display_name: profile.display_name ?? user?.displayName ?? null,
    avatar_url: profile.avatar_url ?? null,
    avatar_focus_x: profile.avatar_focus_x ?? 0.5,
    avatar_focus_y: profile.avatar_focus_y ?? 0.5,
    avatar_zoom: profile.avatar_zoom ?? 1,
    status: row.status,
    last_read_seq: Math.max(0, Math.floor(row.lastReadSeq ?? 0)),
  };
}

// Both clients use the same viewer, block, mute, read and preview rules.
// A Mac refresh does not need the community or the viewer's full profile.
export async function directConversationSummary(
  ctx: any,
  row: DirectMessageConversationLike,
  viewerUserId?: any | null,
) {
  const participants = await listConversationParticipants(ctx, row._id);
  const lastSeq = Math.max(0, Math.floor(row.lastSeq ?? 0));
  const lastMessage =
    lastSeq > 0
      ? ((await ctx.db
          .query("dmMessages" as any)
          .withIndex("by_conversation_seq", (q: any) =>
            q.eq("conversationId", row._id).eq("seq", lastSeq),
          )
          .first()) as DirectMessageLike | null)
      : null;
  const viewerUserKey = normalizeIdValue(viewerUserId);
  const viewerParticipant = viewerUserKey
    ? participants.find(
        (participant) =>
          participant.status === "active" &&
          normalizeIdValue(participant.userId) === viewerUserKey,
      ) ?? null
    : null;
  const viewerLastReadSeq = Math.max(0, Math.floor(viewerParticipant?.lastReadSeq ?? 0));
  const unreadCount = viewerParticipant ? Math.max(0, lastSeq - viewerLastReadSeq) : 0;
  const peerParticipant = viewerUserKey
    ? participants.find(
        (participant) =>
          participant.status === "active" &&
          participant.participantType === "user" &&
          normalizeIdValue(participant.userId) &&
          normalizeIdValue(participant.userId) !== viewerUserKey,
      ) ?? null
    : null;
  const viewerHasBlockedPeer =
    viewerUserKey && peerParticipant?.userId
      ? Boolean(await findDirectMessageBlockRow(ctx, viewerUserId, peerParticipant.userId))
      : false;
  const mine = Boolean(viewerUserKey) && Boolean(lastMessage?.senderUserId) &&
    normalizeIdValue(lastMessage?.senderUserId) === viewerUserKey;
  const preview = lastMessage ? readDirectMessageTextPreview(lastMessage.contentJson) : null;
  return {
    participants, peerParticipant, mine, preview,
    state: {
      last_seq: lastSeq,
      viewer_last_read_seq: viewerLastReadSeq,
      unread_count: unreadCount,
      has_unread: unreadCount > 0,
      viewer_muted: Boolean(viewerParticipant?.mutedAt),
      viewer_has_blocked_peer: viewerHasBlockedPeer,
    },
  };
}

async function mapDirectConversation(
  ctx: any,
  row: DirectMessageConversationLike,
  opts?: { viewerUserId?: any | null },
) {
  const [community, { participants, state, mine, preview }] = await Promise.all([
    ctx.db.get(row.createdFromCommunityId) as Promise<CommunityLike | null>,
    directConversationSummary(ctx, row, opts?.viewerUserId),
  ]);
  return {
    id: String(row._id),
    kind: row.kind,
    created_from_community: community
      ? {
          id: String(community._id),
          slug: community.slug,
          name: community.name,
        }
      : null,
    ...state,
    last_message_from_viewer: mine,
    last_message_preview: preview ? (mine ? `You: ${preview}` : preview) : null,
    last_message_at:
      typeof row.lastMessageAt === "number" && Number.isFinite(row.lastMessageAt)
        ? toIsoString(row.lastMessageAt)
        : null,
    created_at: toIsoString(row.createdAt),
    updated_at: toIsoString(row.updatedAt),
    participants: await Promise.all(participants.map((participant) => mapDirectParticipant(ctx, participant))),
  };
}

async function mapDirectMessage(
  ctx: any,
  row: DirectMessageLike,
  userIdCache?: Map<string, string | null>,
) {
  return {
    id: String(row._id),
    conversation_id: String(row.conversationId),
    seq: Math.max(0, Math.floor(row.seq)),
    sender_type: row.senderType,
    sender_user_id: row.senderUserId ? await resolvePublicUserId(ctx, row.senderUserId, userIdCache) : null,
    client_message_id: normalizeClientMessageId(row.clientMessageId),
    content_json: await mapDirectMessageContentJsonForRead(ctx, row._id, row.contentJson),
    via_ai: row.viaAi === true,
    created_at: toIsoString(row.createdAt),
    updated_at: toIsoString(row.updatedAt),
  };
}

async function mapDirectTypingPresence(ctx: any, row: DirectMessageTypingPresenceLike) {
  const user = row.userId ? ((await ctx.db.get(row.userId)) as UserRow | null) : null;
  const publicUserId = row.userId ? publicUserIdFromRow(user, row.userId) : null;
  const profile = user
    ? await resolveUserProfileDisplayProjectionForUser(ctx, user)
    : {
        display_name: null,
        avatar_url: null,
        avatar_focus_x: 0.5,
        avatar_focus_y: 0.5,
        avatar_zoom: 1,
      };
  return {
    user_id: publicUserId ?? normalizeIdValue(row.userId),
    display_name: profile.display_name ?? user?.displayName ?? null,
    avatar_url: profile.avatar_url ?? null,
    avatar_focus_x: profile.avatar_focus_x ?? 0.5,
    avatar_focus_y: profile.avatar_focus_y ?? 0.5,
    avatar_zoom: profile.avatar_zoom ?? 1,
    display_until_ms: row.displayUntil,
    updated_at: toIsoString(row.updatedAt),
  };
}

async function directTypingCandidateRemainsAuthorized(args: {
  ctx: any;
  conversation: DirectMessageConversationLike;
  userId: any;
}): Promise<boolean> {
  try {
    await requireDirectConversationSendAccess({
      ctx: args.ctx,
      conversation: args.conversation,
      viewerUserId: args.userId,
    });
    return true;
  } catch {
    return false;
  }
}

async function mapEligibleDirectMessageRecipient(args: {
  ctx: any;
  community: CommunityLike;
  viewerUserId: any;
  userId: any;
  search: string;
}) {
  const user = (await args.ctx.db.get(args.userId)) as UserRow | null;
  if (!user) return null;
  const profile = await resolveUserProfileDisplayProjectionForUser(args.ctx, user);
  const publicUserId = publicUserIdFromRow(user, args.userId);
  const handle = String(user.normalizedHandle ?? user.handle ?? "").trim().replace(/^@+/, "") || null;
  const searchable = [
    profile.display_name,
    user.displayName,
    handle,
    publicUserId,
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
  if (args.search && !searchable.includes(args.search)) return null;

  try {
    await requireCommunityChatAccess({
      ctx: args.ctx,
      communityId: args.community._id,
      userId: args.userId,
    });
  } catch {
    return null;
  }

  const existingConversation = await findDirectConversationByUsers(
    args.ctx,
    args.viewerUserId,
    args.userId,
  );
  return {
    user_id: publicUserId ?? String(args.userId),
    display_name: profile.display_name ?? user.displayName ?? null,
    handle,
    avatar_url: profile.avatar_url ?? null,
    avatar_focus_x: profile.avatar_focus_x ?? 0.5,
    avatar_focus_y: profile.avatar_focus_y ?? 0.5,
    avatar_zoom: profile.avatar_zoom ?? 1,
    community_id: String(args.community._id),
    community_name: args.community.name,
    existing_conversation_id: existingConversation ? String(existingConversation._id) : null,
  };
}

type EligibleDirectMessageRecipient = NonNullable<
  Awaited<ReturnType<typeof mapEligibleDirectMessageRecipient>>
>;

async function listDirectMessageSourceCommunitiesForViewer(
  ctx: any,
  viewerUserId: any,
): Promise<CommunityLike[]> {
  const ownedCommunities = (await ctx.db
    .query("communities" as any)
    .withIndex("by_owner_createdAt", (q: any) => q.eq("ownerId", viewerUserId))
    .order("desc")
    .take(MAX_DM_GLOBAL_OWNED_COMMUNITY_ROWS)) as CommunityLike[];
  const membershipRows = ((await ctx.db
    .query("communityMemberships" as any)
    .withIndex("by_user_createdAt", (q: any) => q.eq("userId", viewerUserId))
    .order("desc")
    .take(MAX_DM_GLOBAL_SOURCE_MEMBERSHIP_ROWS)) as CommunityMembershipLike[])
    .filter((row) => communityMembershipRowIsActive(row));

  const sourceRows: Array<{
    community: CommunityLike;
    isOwned: boolean;
    sortAt: number;
  }> = [];
  const seenCommunityIds = new Set<string>();
  const addCommunity = (community: CommunityLike | null, isOwned: boolean, sortAt: number) => {
    if (!community) return;
    const communityKey = normalizeIdValue(community._id);
    if (!communityKey || seenCommunityIds.has(communityKey)) return;
    seenCommunityIds.add(communityKey);
    sourceRows.push({ community, isOwned, sortAt });
  };

  for (const community of ownedCommunities) {
    addCommunity(community, true, community.createdAt);
  }
  for (const membership of membershipRows) {
    const community = (await ctx.db.get(membership.communityId)) as CommunityLike | null;
    addCommunity(community, false, membership.createdAt);
  }

  sourceRows.sort((left, right) => {
    if (left.isOwned !== right.isOwned) return left.isOwned ? -1 : 1;
    return right.sortAt - left.sortAt;
  });

  const accessibleCommunities: CommunityLike[] = [];
  for (const row of sourceRows) {
    if (accessibleCommunities.length >= MAX_DM_GLOBAL_SOURCE_COMMUNITIES) break;
    try {
      await requireCommunityChatAccess({
        ctx,
        communityId: row.community._id,
        userId: viewerUserId,
      });
      accessibleCommunities.push(row.community);
    } catch {
      continue;
    }
  }
  return accessibleCommunities;
}

async function listDirectMessageCandidateUserIdsForCommunity(args: {
  ctx: any;
  community: CommunityLike;
  maxUserIds: number;
}): Promise<any[]> {
  const maxUserIds = Math.max(
    1,
    Math.min(MAX_DM_GLOBAL_RECIPIENT_CANDIDATE_ROWS, Math.floor(args.maxUserIds)),
  );
  const userIds: any[] = [];
  const seenUserIds = new Set<string>();
  const addUserId = (userId: any) => {
    if (userIds.length >= maxUserIds) return;
    const userKey = normalizeIdValue(userId);
    if (!userKey || seenUserIds.has(userKey)) return;
    seenUserIds.add(userKey);
    userIds.push(userId);
  };

  addUserId(args.community.ownerId);

  const membershipRows = (await args.ctx.db
    .query("communityMemberships" as any)
    .withIndex("by_community_createdAt", (q: any) => q.eq("communityId", args.community._id))
    .order("desc")
    .take(Math.min(maxUserIds, MAX_DM_GLOBAL_RECIPIENT_MEMBERSHIP_ROWS))) as CommunityMembershipLike[];

  for (const row of membershipRows) {
    if (!communityMembershipRowIsActive(row)) continue;
    addUserId(row.userId);
    if (userIds.length >= maxUserIds) break;
  }

  return userIds;
}

function normalizeClientMessageId(raw: unknown): string | null {
  const normalized = String(raw ?? "").trim().slice(0, MAX_DM_CLIENT_MESSAGE_ID_CHARS);
  return normalized || null;
}

export async function findExistingDirectMessageByClientMessageId(args: {
  ctx: any;
  conversationId: any;
  senderUserId: any;
  clientMessageId?: string | null;
}): Promise<DirectMessageLike | null> {
  const clientMessageId = normalizeClientMessageId(args.clientMessageId);
  if (!clientMessageId) return null;
  const senderKey = normalizeIdValue(args.senderUserId);
  const matches = (await args.ctx.db
    .query("dmMessages" as any)
    .withIndex("by_conversation_clientMessageId", (q: any) =>
      q.eq("conversationId", args.conversationId).eq("clientMessageId", clientMessageId),
    )
    .take(8)) as DirectMessageLike[];
  return (
    matches.find((row) => normalizeIdValue(row.senderUserId) === senderKey) ?? null
  );
}

async function appendDirectMessageFromUser(args: {
  ctx: any;
  conversation: DirectMessageConversationLike;
  senderUserId: any;
  senderParticipantId: any;
  text: string;
  attachments?: unknown;
  // The other person, for files reserved before the conversation existed.
  recipientUserId?: any | null;
  clientMessageId?: string | null;
  // Sent through the sender's own AI: set by the server's own path only.
  viaAi?: boolean;
}): Promise<{ message: DirectMessageLike; deduped: boolean }> {
  const nowMs = Date.now();
  const clientMessageId = normalizeClientMessageId(args.clientMessageId);
  if (clientMessageId) {
    const existing = await findExistingDirectMessageByClientMessageId({
      ctx: args.ctx,
      conversationId: args.conversation._id,
      senderUserId: args.senderUserId,
      clientMessageId,
    });
    if (existing) return { message: existing, deduped: true };
  }
  const seq = Math.max(0, Math.floor(args.conversation.lastSeq ?? 0)) + 1;
  const text = normalizeDirectMessageText(args.text);
  // Files are named by reservation id only; anything else (an older page's
  // storage ids) is refused. Each must be the sender's own finished upload,
  // reserved for this conversation and not sent before.
  const attachmentRows = await requireSendableDirectMessageAttachments(args.ctx, {
    ids: parseDirectMessageAttachmentIds(args.attachments), senderUserId: args.senderUserId,
    conversationId: args.conversation._id, recipientUserId: args.recipientUserId ?? null, nowMs,
  });
  if (!text && attachmentRows.length === 0) throw new Error("dm_message_payload_required");
  const contentJson = attachmentRows.length ? { text, attachments: directMessageAttachmentEntries(attachmentRows) } : { text };
  const messageId = await args.ctx.db.insert("dmMessages" as any, {
    conversationId: args.conversation._id,
    seq,
    senderType: "user",
    senderUserId: args.senderUserId,
    ...(clientMessageId ? { clientMessageId } : null),
    contentJson,
    ...(args.viaAi ? { viaAi: true } : null),
    createdAt: nowMs,
    updatedAt: nowMs,
  });
  await attachDirectMessageAttachments(args.ctx, { rows: attachmentRows, messageId, conversationId: args.conversation._id, nowMs });
  await args.ctx.db.patch(args.conversation._id, {
    lastSeq: seq,
    lastMessageAt: nowMs,
    updatedAt: nowMs,
  });
  await touchActiveConversationParticipantsActivity({
    ctx: args.ctx,
    conversationId: args.conversation._id,
    nowMs,
    senderParticipantId: args.senderParticipantId,
    senderLastReadSeq: seq,
  });
  const message = (await args.ctx.db.get(messageId)) as DirectMessageLike | null;
  if (!message) throw new Error("dm_message_create_failed");
  return { message, deduped: false };
}

async function scheduleDirectMessageEmailNotification(args: {
  ctx: any;
  conversationId: any;
  messageSeq: number;
  recipientUserId: any;
  senderUserId: any;
}): Promise<void> {
  try {
    await args.ctx.scheduler.runAfter(
      DM_EMAIL_NOTIFY_DELAY_MS,
      (internal as any).directMessageEmails.maybeNotifyRecipientInternal,
      {
        conversationId: args.conversationId,
        messageSeq: args.messageSeq,
        recipientUserId: args.recipientUserId,
        senderUserId: args.senderUserId,
      },
    );
  } catch {
    // Email nudges are best-effort; the message itself already landed.
  }
}

export const ensureDirectConversationFromCommunity = mutation({
  args: {
    authSubject: v.optional(v.string()),
    targetUserId: v.string(),
    communityId: v.id("communities"),
  },
  handler: async (ctx, args) => {
    const viewerUserId = await resolveUserIdForAuthenticatedRequest({
      ctx,
      authSubject: args.authSubject ?? null,
    });
    const targetUser = await findUserByPublicId(ctx, args.targetUserId);
    if (!targetUser) throw new Error("dm_target_not_found");
    if (normalizeIdValue(targetUser._id) === normalizeIdValue(viewerUserId)) {
      throw new Error("dm_target_self");
    }

    const nowMs = Date.now();
    const canonicalKey = buildDirectConversationCanonicalKey(viewerUserId, targetUser._id);
    let conversation = await findDirectConversationByUsers(ctx, viewerUserId, targetUser._id);
    const isNewConversation = !conversation;
    await requireDirectMessageRelationshipAccess({
      ctx,
      viewerUserId,
      targetUserId: targetUser._id,
      preferredCommunityId: args.communityId,
      requiredCommunityId: isNewConversation ? args.communityId : null,
    });

    if (isNewConversation) {
      await enforceDirectMessageRateLimit({ ctx, userId: viewerUserId, kind: "conversation" });
      const conversationId = await ctx.db.insert("dmConversations" as any, {
        kind: DIRECT_CONVERSATION_KIND,
        canonicalKey,
        createdByUserId: viewerUserId,
        createdFromCommunityId: args.communityId,
        lastSeq: 0,
        createdAt: nowMs,
        updatedAt: nowMs,
      });
      conversation = (await ctx.db.get(conversationId)) as DirectMessageConversationLike | null;
    } else if (conversation) {
      await ctx.db.patch(conversation._id, { updatedAt: nowMs });
      conversation = (await ctx.db.get(conversation._id)) as DirectMessageConversationLike | null;
    }
    if (!conversation) throw new Error("dm_conversation_create_failed");
    const participantFallbackActivityAt = isNewConversation ? nowMs : conversation.updatedAt;

    await ensureUserParticipant({
      ctx,
      conversationId: conversation._id,
      userId: viewerUserId,
      nowMs,
      touchActivity: isNewConversation,
      fallbackActivityAt: participantFallbackActivityAt,
    });
    await ensureUserParticipant({
      ctx,
      conversationId: conversation._id,
      userId: targetUser._id,
      nowMs,
      touchActivity: isNewConversation,
      fallbackActivityAt: participantFallbackActivityAt,
    });

    return await mapDirectConversation(ctx, conversation, { viewerUserId });
  },
});

export const listNetworkPeopleForViewer = query({
  args: {
    authSubject: v.optional(v.string()),
    search: v.optional(v.string()),
    limit: v.optional(v.number()),
    excludeUserIds: v.optional(v.array(v.string())),
  },
  handler: async (ctx, args) => {
    const viewerUserId = await resolveUserIdForAuthenticatedRequest({
      ctx,
      authSubject: args.authSubject ?? null,
    });
    const safeLimit = Math.max(1, Math.min(MAX_DM_NETWORK_PEOPLE_ROWS, Math.floor(args.limit ?? 20)));
    const search = normalizeRecipientSearch(args.search);
    const excludedPublicUserIds = new Set(
      (args.excludeUserIds ?? [])
        .slice(0, MAX_DM_NETWORK_EXCLUDE_USER_IDS)
        .map((value) => String(value ?? "").trim())
        .filter(Boolean),
    );
    const sourceCommunities = await listDirectMessageSourceCommunitiesForViewer(ctx, viewerUserId);
    const viewerUserKey = normalizeIdValue(viewerUserId);
    const blockedUserKeys = await listDirectMessageBlockedUserKeysForViewer(ctx, viewerUserId);

    type NetworkCandidate = {
      userId: any;
      community: CommunityLike;
      lastSeenAtMs: number | null;
    };
    const candidatesByUser = new Map<string, NetworkCandidate>();
    const addCandidate = (userId: any, community: CommunityLike, lastSeenAtMs: number | null) => {
      const userKey = normalizeIdValue(userId);
      if (!userKey || userKey === viewerUserKey || blockedUserKeys.has(userKey)) return;
      const existing = candidatesByUser.get(userKey);
      if (existing && (existing.lastSeenAtMs ?? 0) >= (lastSeenAtMs ?? 0)) return;
      candidatesByUser.set(userKey, { userId, community, lastSeenAtMs });
    };

    for (const community of sourceCommunities) {
      const presenceRows = (await ctx.db
        .query("communityPresence" as any)
        .withIndex("by_community_lastSeenAt", (q: any) => q.eq("communityId", community._id))
        .order("desc")
        .take(MAX_DM_NETWORK_PRESENCE_ROWS_PER_COMMUNITY)) as CommunityPresenceLike[];
      for (const row of presenceRows) {
        const lastSeenAt = Number(row.lastSeenAt ?? 0);
        addCandidate(
          row.userId,
          community,
          Number.isFinite(lastSeenAt) && lastSeenAt > 0 ? lastSeenAt : null,
        );
      }
      const memberUserIds = await listDirectMessageCandidateUserIdsForCommunity({
        ctx,
        community,
        maxUserIds: MAX_DM_NETWORK_PRESENCE_ROWS_PER_COMMUNITY,
      });
      for (const userId of memberUserIds) {
        const userKey = normalizeIdValue(userId);
        if (!userKey || userKey === viewerUserKey || candidatesByUser.has(userKey)) continue;
        addCandidate(userId, community, null);
      }
    }

    const orderedCandidates = Array.from(candidatesByUser.entries())
      .map(([userKey, candidate]) => ({ ...candidate, userKey }))
      .sort(
        (left, right) =>
          (right.lastSeenAtMs ?? 0) - (left.lastSeenAtMs ?? 0) ||
          left.userKey.localeCompare(right.userKey),
      );

    const seenUserIds = new Set<string>();
    const people: Array<EligibleDirectMessageRecipient & { last_active_at: string | null }> = [];

    if (search) {
      const exactHandleUser = await findUserByNormalizedHandle(ctx, search);
      const exactHandleUserKey = exactHandleUser ? normalizeIdValue(exactHandleUser._id) : "";
      if (
        exactHandleUser &&
        exactHandleUserKey &&
        exactHandleUserKey !== viewerUserKey &&
        !blockedUserKeys.has(exactHandleUserKey)
      ) {
        for (const community of sourceCommunities) {
          const recipient = await mapEligibleDirectMessageRecipient({
            ctx,
            community,
            viewerUserId,
            userId: exactHandleUser._id,
            search,
          });
          if (!recipient) continue;
          const candidate = candidatesByUser.get(exactHandleUserKey) ?? null;
          seenUserIds.add(exactHandleUserKey);
          people.push({
            ...recipient,
            last_active_at: candidate?.lastSeenAtMs ? toIsoString(candidate.lastSeenAtMs) : null,
          });
          break;
        }
      }
    }

    for (const candidate of orderedCandidates) {
      if (people.length >= safeLimit) break;
      const userKey = normalizeIdValue(candidate.userId);
      if (!userKey || seenUserIds.has(userKey)) continue;
      if (excludedPublicUserIds.size > 0) {
        const publicUserId = await resolvePublicUserId(ctx, candidate.userId);
        if (publicUserId && excludedPublicUserIds.has(publicUserId)) {
          seenUserIds.add(userKey);
          continue;
        }
      }
      const recipient = await mapEligibleDirectMessageRecipient({
        ctx,
        community: candidate.community,
        viewerUserId,
        userId: candidate.userId,
        search,
      });
      if (!recipient) continue;
      seenUserIds.add(userKey);
      people.push({
        ...recipient,
        last_active_at: candidate.lastSeenAtMs ? toIsoString(candidate.lastSeenAtMs) : null,
      });
    }

    return {
      people,
      source_community_count: sourceCommunities.length,
      has_more: people.length >= safeLimit,
    };
  },
});

// Studio's DM functions below are thin wrappers: each resolves its signed-in
// user, then runs a helper that takes the viewer as already known. A community
// site's private twin (the ...ForTrustedUserInternal functions at the end)
// runs the very same helpers for the member its private session names, so
// every check, rate limit, block and refusal is Studio's.

export async function listMyDirectConversationsForUser(ctx: any, viewerUserId: any, limit?: number) {
  const safeLimit = Math.max(1, Math.min(50, Math.floor(limit ?? 30)));
  const participants = (await ctx.db
    .query("dmParticipants" as any)
    .withIndex("by_user_status_lastActivityAt", (q: any) =>
      q.eq("userId", viewerUserId).eq("status", "active"),
    )
    .order("desc")
    .take(safeLimit)) as DirectMessageParticipantLike[];
  const loadedConversations = await Promise.all(
    participants.map(async (participant) => {
      const conversation = (await ctx.db.get(participant.conversationId)) as DirectMessageConversationLike | null;
      if (!conversation) return null;
      return {
        conversation,
        sortAt:
          typeof participant.lastActivityAt === "number" && Number.isFinite(participant.lastActivityAt)
            ? participant.lastActivityAt
            : conversation.updatedAt,
      };
    }),
  );
  const conversationRows = loadedConversations.filter(
    (row): row is { conversation: DirectMessageConversationLike; sortAt: number } => row !== null,
  );
  conversationRows.sort((left, right) => right.sortAt - left.sortAt);
  return await Promise.all(
    conversationRows.map((row) =>
      mapDirectConversation(ctx, row.conversation, { viewerUserId }),
    ),
  );
}

export const listMyDirectConversations = query({
  args: {
    authSubject: v.optional(v.string()),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const viewerUserId = await resolveUserIdForAuthenticatedRequest({
      ctx,
      authSubject: args.authSubject ?? null,
    });
    return await listMyDirectConversationsForUser(ctx, viewerUserId, args.limit);
  },
});

// Presence is only revealed for users the viewer shares a DM conversation
// with; people-zone presence flows through the mutual-community-gated
// listNetworkPeopleForViewer instead. Deliberately a point query — subscribing
// would re-run on every peer heartbeat.
export const listDirectMessagePeerPresenceForViewer = query({
  args: {
    authSubject: v.optional(v.string()),
    targetUserIds: v.array(v.string()),
  },
  handler: async (ctx, args) => {
    const viewerUserId = await resolveUserIdForAuthenticatedRequest({
      ctx,
      authSubject: args.authSubject ?? null,
    });
    const targetPublicUserIds = Array.from(
      new Set(args.targetUserIds.map((value) => String(value ?? "").trim()).filter(Boolean)),
    ).slice(0, MAX_DM_PEER_PRESENCE_TARGETS);

    const peers: Array<{ user_id: string; last_active_at: string | null }> = [];
    for (const publicUserId of targetPublicUserIds) {
      const targetUser = await findUserByPublicId(ctx, publicUserId);
      if (!targetUser) continue;
      if (normalizeIdValue(targetUser._id) === normalizeIdValue(viewerUserId)) continue;
      const conversation = await findDirectConversationByUsers(ctx, viewerUserId, targetUser._id);
      if (!conversation) continue;
      const presenceRows = (await ctx.db
        .query("communityPresence" as any)
        .withIndex("by_user", (q: any) => q.eq("userId", targetUser._id))
        .take(MAX_DM_PEER_PRESENCE_ROWS_PER_USER)) as CommunityPresenceLike[];
      let lastSeenAtMs = 0;
      for (const row of presenceRows) {
        const value = Number(row.lastSeenAt ?? 0);
        if (Number.isFinite(value) && value > lastSeenAtMs) lastSeenAtMs = value;
      }
      peers.push({
        user_id: publicUserId,
        last_active_at: lastSeenAtMs > 0 ? toIsoString(lastSeenAtMs) : null,
      });
    }
    return { peers };
  },
});

export async function markDirectConversationReadForUser(
  ctx: any,
  viewerUserId: any,
  args: { conversationId: any; throughSeq?: number },
) {
  const { conversation, participant } = await requireActiveUserParticipant({
    ctx,
    conversationId: args.conversationId,
    userId: viewerUserId,
  });
  const lastSeq = Math.max(0, Math.floor(conversation.lastSeq ?? 0));
  const currentLastReadSeq = Math.max(0, Math.floor(participant.lastReadSeq ?? 0));
  const requestedThroughSeq =
    typeof args.throughSeq === "undefined" ? lastSeq : args.throughSeq;
  const nextLastReadSeq = nextDirectMessageReadSeq(
    currentLastReadSeq,
    requestedThroughSeq,
    lastSeq,
  );
  if (nextLastReadSeq > currentLastReadSeq) {
    await ctx.db.patch(participant._id, {
      lastReadSeq: nextLastReadSeq,
      updatedAt: Date.now(),
    });
  }
  return await mapDirectConversation(ctx, conversation, { viewerUserId });
}

export const markDirectConversationRead = mutation({
  args: {
    authSubject: v.optional(v.string()),
    conversationId: v.id("dmConversations"),
    // Rolling-compatibility: older clients omit the exact rendered sequence and
    // retain the previous mark-current-head behavior during deployment.
    throughSeq: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const viewerUserId = await resolveUserIdForAuthenticatedRequest({
      ctx,
      authSubject: args.authSubject ?? null,
    });
    return await markDirectConversationReadForUser(ctx, viewerUserId, args);
  },
});

async function setDirectConversationMutedForUser(ctx: any, viewerUserId: any, conversationId: any, muted: boolean) {
  const { conversation, participant } = await requireActiveUserParticipant({
    ctx,
    conversationId,
    userId: viewerUserId,
  });
  const nowMs = Date.now();
  await ctx.db.patch(participant._id, {
    mutedAt: muted ? nowMs : undefined,
    updatedAt: nowMs,
  });
  const refreshed = (await ctx.db.get(conversation._id)) as DirectMessageConversationLike | null;
  if (!refreshed) throw new Error("dm_conversation_not_found");
  return await mapDirectConversation(ctx, refreshed, { viewerUserId });
}

export const setDirectConversationMuted = mutation({
  args: {
    authSubject: v.optional(v.string()),
    conversationId: v.id("dmConversations"),
    muted: v.boolean(),
  },
  handler: async (ctx, args) => {
    const viewerUserId = await resolveUserIdForAuthenticatedRequest({
      ctx,
      authSubject: args.authSubject ?? null,
    });
    return await setDirectConversationMutedForUser(ctx, viewerUserId, args.conversationId, args.muted);
  },
});

async function setDirectTypingForUser(ctx: any, viewerUserId: any, conversationId: any) {
  const { conversation } = await requireActiveUserParticipant({
    ctx,
    conversationId,
    userId: viewerUserId,
  });
  await requireDirectConversationSendAccess({
    ctx,
    conversation,
    viewerUserId,
  });

  const nowMs = Date.now();
  const displayUntil = nowMs + TYPING_PRESENCE_LEASE_DURATION_MS;
  const existing = (await ctx.db
    .query("dmTypingPresence" as any)
    .withIndex("by_conversation_user", (q: any) =>
      q.eq("conversationId", conversationId).eq("userId", viewerUserId),
    )
    .unique()) as DirectMessageTypingPresenceLike | null;

  if (existing) {
    await ctx.db.patch(existing._id, {
      displayUntil,
      updatedAt: nowMs,
    });
    return { ok: true, display_until_ms: displayUntil };
  }

  await ctx.db.insert("dmTypingPresence" as any, {
    conversationId,
    userId: viewerUserId,
    displayUntil,
    createdAt: nowMs,
    updatedAt: nowMs,
  });
  return { ok: true, display_until_ms: displayUntil };
}

export const setDirectTyping = mutation({
  args: {
    authSubject: v.optional(v.string()),
    conversationId: v.id("dmConversations"),
  },
  handler: async (ctx, args) => {
    const viewerUserId = await resolveUserIdForAuthenticatedRequest({
      ctx,
      authSubject: args.authSubject ?? null,
    });
    return await setDirectTypingForUser(ctx, viewerUserId, args.conversationId);
  },
});

async function clearDirectTypingForUser(ctx: any, viewerUserId: any, conversationId: any) {
  await requireActiveUserParticipant({
    ctx,
    conversationId,
    userId: viewerUserId,
  });

  const existing = (await ctx.db
    .query("dmTypingPresence" as any)
    .withIndex("by_conversation_user", (q: any) =>
      q.eq("conversationId", conversationId).eq("userId", viewerUserId),
    )
    .unique()) as DirectMessageTypingPresenceLike | null;

  if (existing) {
    await ctx.db.delete(existing._id);
  }
  return { ok: true };
}

export const clearDirectTyping = mutation({
  args: {
    authSubject: v.optional(v.string()),
    conversationId: v.id("dmConversations"),
  },
  handler: async (ctx, args) => {
    const viewerUserId = await resolveUserIdForAuthenticatedRequest({
      ctx,
      authSubject: args.authSubject ?? null,
    });
    return await clearDirectTypingForUser(ctx, viewerUserId, args.conversationId);
  },
});

async function listDirectTypingForUser(ctx: any, viewerUserId: any, conversationId: any) {
  const { conversation } = await requireActiveUserParticipant({
    ctx,
    conversationId,
    userId: viewerUserId,
  });

  const nowMs = Date.now();
  const rows = (await ctx.db
    .query("dmTypingPresence" as any)
    .withIndex("by_conversation_displayUntil", (q: any) =>
      q.eq("conversationId", conversationId).gt("displayUntil", nowMs),
    )
    .order("desc")
    .take(DIRECT_MESSAGE_TYPING_PRESENCE_SCAN_LIMIT)) as DirectMessageTypingPresenceLike[];
  const activeRows = rows.filter(
    (row) => normalizeIdValue(row.userId) !== normalizeIdValue(viewerUserId),
  );
  const authorizationResults = await Promise.all(
    activeRows.map(async (row) => ({
      row,
      authorized: await directTypingCandidateRemainsAuthorized({
        ctx,
        conversation,
        userId: row.userId,
      }),
    })),
  );
  const authorizedRows = authorizationResults
    .filter(({ authorized }) => authorized)
    .map(({ row }) => row);
  const users = await Promise.all(
    authorizedRows
      .slice(0, DIRECT_MESSAGE_TYPING_PRESENCE_VISIBLE_LIMIT)
      .map((row) => mapDirectTypingPresence(ctx, row)),
  );
  return {
    users,
    total_count: authorizedRows.length,
  };
}

export const listDirectTyping = query({
  args: {
    authSubject: v.optional(v.string()),
    conversationId: v.id("dmConversations"),
  },
  handler: async (ctx, args) => {
    const viewerUserId = await resolveUserIdForAuthenticatedRequest({
      ctx,
      authSubject: args.authSubject ?? null,
    });
    return await listDirectTypingForUser(ctx, viewerUserId, args.conversationId);
  },
});

// A page of a conversation's rows, oldest first: the latest, those before a
// sequence, or those after one.
export async function readDirectMessageRowsForUser(
  ctx: any,
  viewerUserId: any,
  args: { conversationId: any; beforeSeq?: number | null; afterSeq?: number | null; limit?: number },
): Promise<DirectMessageLike[]> {
  await requireActiveUserParticipant({
    ctx,
    conversationId: args.conversationId,
    userId: viewerUserId,
  });
  // Active participants can read existing DM history; current relationship is rechecked before each send.
  const safeLimit = Math.max(1, Math.min(MAX_DM_MESSAGE_ROWS, Math.floor(args.limit ?? 100)));
  const beforeSeq =
    typeof args.beforeSeq === "number" && Number.isFinite(args.beforeSeq)
      ? Math.max(0, Math.floor(args.beforeSeq))
      : null;
  if (typeof args.afterSeq === "number") {
    return (await ctx.db
      .query("dmMessages" as any)
      .withIndex("by_conversation_seq", (q: any) =>
        q.eq("conversationId", args.conversationId).gt("seq", args.afterSeq))
      .order("asc")
      .take(safeLimit)) as DirectMessageLike[];
  }
  const rows = (await ctx.db
    .query("dmMessages" as any)
    .withIndex("by_conversation_seq", (q: any) =>
      beforeSeq === null
        ? q.eq("conversationId", args.conversationId)
        : q.eq("conversationId", args.conversationId).lt("seq", beforeSeq),
    )
    .order("desc")
    .take(safeLimit)) as DirectMessageLike[];
  return rows.reverse();
}

async function listDirectMessagesForUser(
  ctx: any,
  viewerUserId: any,
  args: { conversationId: any; beforeSeq?: number | null; limit?: number },
) {
  const rows = await readDirectMessageRowsForUser(ctx, viewerUserId, args);
  const userIdCache = new Map<string, string | null>();
  return await Promise.all(rows.map((row) => mapDirectMessage(ctx, row, userIdCache)));
}

export const listDirectMessages = query({
  args: {
    authSubject: v.optional(v.string()),
    conversationId: v.id("dmConversations"),
    beforeSeq: v.optional(v.union(v.number(), v.null())),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const viewerUserId = await resolveUserIdForAuthenticatedRequest({
      ctx,
      authSubject: args.authSubject ?? null,
    });
    return await listDirectMessagesForUser(ctx, viewerUserId, args);
  },
});

export async function sendDirectMessageForUser(
  ctx: any,
  viewerUserId: any,
  args: { conversationId: any; text: string; attachments?: unknown; clientMessageId?: string | null; viaAi?: boolean },
) {
  const { conversation, participant } = await requireActiveUserParticipant({
    ctx,
    conversationId: args.conversationId,
    userId: viewerUserId,
  });
  await requireDirectConversationSendAccess({
    ctx,
    conversation,
    viewerUserId,
  });
  const existingReplay = await findExistingDirectMessageByClientMessageId({
    ctx,
    conversationId: conversation._id,
    senderUserId: viewerUserId,
    clientMessageId: args.clientMessageId,
  });
  if (existingReplay) {
    return await mapDirectMessage(ctx, existingReplay);
  }
  await enforceDirectMessageRateLimit({ ctx, userId: viewerUserId, kind: "message" });

  const viewerUserKey = normalizeIdValue(viewerUserId);
  const peerParticipant = (await listConversationParticipants(ctx, conversation._id)).find(
    (row) =>
      row.status === "active" &&
      row.participantType === "user" &&
      normalizeIdValue(row.userId) &&
      normalizeIdValue(row.userId) !== viewerUserKey,
  );
  const { message, deduped } = await appendDirectMessageFromUser({
    ctx,
    conversation,
    senderUserId: viewerUserId,
    senderParticipantId: participant._id,
    text: args.text,
    attachments: args.attachments,
    recipientUserId: peerParticipant?.userId ?? null,
    clientMessageId: args.clientMessageId ?? null,
    ...(args.viaAi ? { viaAi: true } : {}),
  });
  if (!deduped && peerParticipant?.userId) {
    await scheduleDirectMessageEmailNotification({
      ctx,
      conversationId: conversation._id,
      messageSeq: message.seq,
      recipientUserId: peerParticipant.userId,
      senderUserId: viewerUserId,
    });
  }
  return await mapDirectMessage(ctx, message);
}

// Taking a file back out of a draft frees its reservation. Only the uploader's
// own unsent file is touched; anything else is a quiet no-op.
export const discardDirectMessageAttachment = mutation({
  args: { authSubject: v.optional(v.string()), attachmentId: v.string() },
  handler: async (ctx, args) => {
    const viewerUserId = await resolveUserIdForAuthenticatedRequest({ ctx, authSubject: args.authSubject ?? null });
    await discardUnsentDirectMessageAttachment(ctx, { ownerId: viewerUserId, attachmentId: args.attachmentId });
    return null;
  },
});

export const sendDirectMessage = mutation({
  args: {
    authSubject: v.optional(v.string()),
    conversationId: v.id("dmConversations"),
    text: v.string(),
    attachments: v.optional(v.array(v.any())),
    clientMessageId: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const viewerUserId = await resolveUserIdForAuthenticatedRequest({
      ctx,
      authSubject: args.authSubject ?? null,
    });
    return await sendDirectMessageForUser(ctx, viewerUserId, args);
  },
});

export async function sendDirectMessageToTargetForUser(
  ctx: any,
  viewerUserId: any,
  targetUser: UserRow,
  args: { communityId?: any | null; text: string; attachments?: unknown; clientMessageId?: string | null },
) {
  const contextCommunityId = await requireDirectMessageRelationshipAccess({
    ctx,
    viewerUserId,
    targetUserId: targetUser._id,
    preferredCommunityId: args.communityId ?? null,
    requiredCommunityId: null,
  });

  const nowMs = Date.now();
  let conversation = await findDirectConversationByUsers(ctx, viewerUserId, targetUser._id);
  if (conversation) {
    const existingReplay = await findExistingDirectMessageByClientMessageId({
      ctx,
      conversationId: conversation._id,
      senderUserId: viewerUserId,
      clientMessageId: args.clientMessageId,
    });
    if (existingReplay) {
      return {
        conversation: await mapDirectConversation(ctx, conversation, { viewerUserId }),
        message: await mapDirectMessage(ctx, existingReplay),
      };
    }
  }
  const isNewConversation = !conversation;
  await enforceDirectMessageRateLimit({ ctx, userId: viewerUserId, kind: isNewConversation ? "first" : "message" });
  if (!conversation) {
    const conversationId = await ctx.db.insert("dmConversations" as any, {
      kind: DIRECT_CONVERSATION_KIND,
      canonicalKey: buildDirectConversationCanonicalKey(viewerUserId, targetUser._id),
      createdByUserId: viewerUserId,
      createdFromCommunityId: contextCommunityId,
      lastSeq: 0,
      createdAt: nowMs,
      updatedAt: nowMs,
    });
    conversation = (await ctx.db.get(conversationId)) as DirectMessageConversationLike | null;
  }
  if (!conversation) throw new Error("dm_conversation_create_failed");

  await ensureUserParticipant({
    ctx,
    conversationId: conversation._id,
    userId: viewerUserId,
    nowMs,
    touchActivity: true,
  });
  await ensureUserParticipant({
    ctx,
    conversationId: conversation._id,
    userId: targetUser._id,
    nowMs,
    touchActivity: isNewConversation,
    fallbackActivityAt: conversation.updatedAt,
  });

  const { participant } = await requireActiveUserParticipant({
    ctx,
    conversationId: conversation._id,
    userId: viewerUserId,
  });
  const { message, deduped } = await appendDirectMessageFromUser({
    ctx,
    conversation,
    senderUserId: viewerUserId,
    senderParticipantId: participant._id,
    text: args.text,
    attachments: args.attachments,
    recipientUserId: targetUser._id,
    clientMessageId: args.clientMessageId ?? null,
  });
  if (!deduped) {
    await scheduleDirectMessageEmailNotification({
      ctx,
      conversationId: conversation._id,
      messageSeq: message.seq,
      recipientUserId: targetUser._id,
      senderUserId: viewerUserId,
    });
  }
  const refreshedConversation = (await ctx.db.get(conversation._id)) as DirectMessageConversationLike | null;
  if (!refreshedConversation) throw new Error("dm_conversation_not_found");
  return {
    conversation: await mapDirectConversation(ctx, refreshedConversation, { viewerUserId }),
    message: await mapDirectMessage(ctx, message),
  };
}

export const sendDirectMessageToUser = mutation({
  args: {
    authSubject: v.optional(v.string()),
    targetUserId: v.string(),
    communityId: v.optional(v.id("communities")),
    text: v.string(),
    attachments: v.optional(v.array(v.any())),
    clientMessageId: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const viewerUserId = await resolveUserIdForAuthenticatedRequest({
      ctx,
      authSubject: args.authSubject ?? null,
    });
    const targetUser = await findUserByPublicId(ctx, args.targetUserId);
    if (!targetUser) throw new Error("dm_target_not_found");
    if (normalizeIdValue(targetUser._id) === normalizeIdValue(viewerUserId)) {
      throw new Error("dm_target_self");
    }
    return await sendDirectMessageToTargetForUser(ctx, viewerUserId, targetUser, args);
  },
});

async function setDirectMessageBlockForUser(ctx: any, viewerUserId: any, targetUser: UserRow, blocked: boolean) {
  const existing = await findDirectMessageBlockRow(ctx, viewerUserId, targetUser._id);
  if (!blocked) {
    if (existing) {
      await ctx.db.delete(existing._id);
    }
    return { ok: true, blocked: false };
  }
  const nowMs = Date.now();
  if (!existing) {
    await ctx.db.insert("dmBlocks" as any, {
      blockerUserId: viewerUserId,
      blockedUserId: targetUser._id,
      createdAt: nowMs,
      updatedAt: nowMs,
    });
  }
  return { ok: true, blocked: true };
}

export const blockDirectMessageUser = mutation({
  args: {
    authSubject: v.optional(v.string()),
    targetUserId: v.string(),
  },
  handler: async (ctx, args) => {
    const viewerUserId = await resolveUserIdForAuthenticatedRequest({
      ctx,
      authSubject: args.authSubject ?? null,
    });
    const targetUser = await findUserByPublicId(ctx, args.targetUserId);
    if (!targetUser) throw new Error("dm_target_not_found");
    if (normalizeIdValue(targetUser._id) === normalizeIdValue(viewerUserId)) {
      throw new Error("dm_target_self");
    }
    return await setDirectMessageBlockForUser(ctx, viewerUserId, targetUser, true);
  },
});

export const unblockDirectMessageUser = mutation({
  args: {
    authSubject: v.optional(v.string()),
    targetUserId: v.string(),
  },
  handler: async (ctx, args) => {
    const viewerUserId = await resolveUserIdForAuthenticatedRequest({
      ctx,
      authSubject: args.authSubject ?? null,
    });
    const targetUser = await findUserByPublicId(ctx, args.targetUserId);
    if (!targetUser) throw new Error("dm_target_not_found");
    return await setDirectMessageBlockForUser(ctx, viewerUserId, targetUser, false);
  },
});

// ---------------------------------------------------------------------------
// Messages on a community site's private twin. The caller (httpCommunityApps)
// has already checked a private session of a member of that community; these
// run Studio's helpers above for that member. The twin addresses a
// conversation by its id and a person by their handle, and gets back only the
// site shapes (shared/directMessageSiteShape.ts): no user ids, no storage ids.

function siteConversationId(ctx: any, raw: string): any {
  const id = ctx.db.normalizeId("dmConversations", String(raw ?? ""));
  if (!id) throw new Error("dm_conversation_not_found");
  return id;
}

async function siteTargetByHandle(ctx: any, viewerUserId: any, handle: string): Promise<UserRow> {
  const target = await findUserByNormalizedHandle(ctx, handle);
  if (!target) throw new Error("dm_target_not_found");
  if (normalizeIdValue(target._id) === normalizeIdValue(viewerUserId)) throw new Error("dm_target_self");
  return target;
}

// A message into a conversation, or (by handle) the first one to a person,
// which Studio's send creates the conversation for, from this community.
export const sendSiteDirectMessageForTrustedUserInternal = internalMutation({
  args: {
    userId: v.id("users"),
    communityId: v.id("communities"),
    conversationId: v.optional(v.string()),
    handle: v.optional(v.string()),
    text: v.string(),
    clientMessageId: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const viewer = await resolvePublicUserId(ctx, args.userId);
    const send = { text: args.text, clientMessageId: args.clientMessageId ?? null };
    if (args.conversationId !== undefined) {
      const conversationId = siteConversationId(ctx, args.conversationId);
      const message = await sendDirectMessageForUser(ctx, args.userId, { conversationId, ...send });
      return { conversation_id: String(conversationId), message: siteDirectMessage(message, viewer) };
    }
    const target = await siteTargetByHandle(ctx, args.userId, String(args.handle ?? ""));
    const sent = await sendDirectMessageToTargetForUser(ctx, args.userId, target, { communityId: args.communityId, ...send });
    return { conversation_id: sent.conversation.id, message: siteDirectMessage(sent.message, viewer) };
  },
});

// ---------------------------------------------------------------------------
// Messages through a person's own AI (the MCP; docs/specs/agent-access-v0.md,
// slice 3). The executor has already established who the person is. Their AI
// reads the conversations they are in and replies in one that exists; it
// never starts one (there is no way here to name a person, only a
// conversation). Blocks, the relationship check and the message limits are
// Studio's own, run by the helpers above. People are named by display name
// and handle, never by an id.

function aiDirectMessage(row: any, viewer: string | null) {
  const message = siteDirectMessage(row, viewer);
  return { seq: message.seq, from_me: message.from_me, text: message.text, via_ai: row?.via_ai === true,
    created_at: message.created_at, attachments: message.attachments.map((file) => ({ name: file.name, kind: file.kind })) };
}

export const listAiDirectConversationsInternal = internalQuery({
  args: { userId: v.id("users") },
  handler: async (ctx, args) => {
    const viewer = await resolvePublicUserId(ctx, args.userId);
    const rows = await listMyDirectConversationsForUser(ctx, args.userId, SITE_DM_PAGE_SIZE);
    return (rows as any[]).map((row) => siteDirectConversation(row, viewer));
  },
});

export const listAiDirectMessagesInternal = internalQuery({
  args: { userId: v.id("users"), conversationId: v.string(), beforeSeq: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const viewer = await resolvePublicUserId(ctx, args.userId);
    const conversationId = ctx.db.normalizeId("dmConversations", args.conversationId);
    if (!conversationId) return null;
    try {
      const rows = await listDirectMessagesForUser(ctx, args.userId, { conversationId, beforeSeq: args.beforeSeq ?? null, limit: SITE_DM_PAGE_SIZE });
      return { messages: (rows as any[]).map((row) => aiDirectMessage(row, viewer)), more: rows.length === SITE_DM_PAGE_SIZE };
    } catch {
      // Not theirs, or gone: the same answer.
      return null;
    }
  },
});

// Who a reply through the guide would go to, for the question the person is
// shown, and whether it would be refused (not their conversation, a block,
// no community in common). The send checks all of it again, and the rate
// limit, which is known only then.
export const describeAiDirectReplyInternal = internalQuery({
  args: { userId: v.id("users"), conversationId: v.string() },
  handler: async (ctx, args): Promise<{ ok: true; name: string } | { ok: false; code: string }> => {
    const conversationId = ctx.db.normalizeId("dmConversations", args.conversationId);
    if (!conversationId) return { ok: false, code: "dm_conversation_not_found" };
    try {
      const { conversation } = await requireActiveUserParticipant({ ctx, conversationId, userId: args.userId });
      await requireDirectConversationSendAccess({ ctx, conversation, viewerUserId: args.userId });
      const peer = (await listConversationParticipants(ctx, conversation._id)).find((row) => row.status === "active" &&
        row.participantType === "user" && normalizeIdValue(row.userId) && normalizeIdValue(row.userId) !== normalizeIdValue(args.userId));
      const user = peer?.userId ? ((await ctx.db.get(peer.userId)) as UserRow | null) : null;
      const profile = user ? await resolveUserProfileDisplayProjectionForUser(ctx, user) : null;
      return { ok: true, name: String(profile?.display_name ?? (user as any)?.handle ?? "them") };
    } catch (error) {
      return { ok: false, code: error instanceof Error ? error.message : "dm_conversation_access_required" };
    }
  },
});

export const sendAiDirectReplyInternal = internalMutation({
  args: { userId: v.id("users"), conversationId: v.string(), text: v.string(), clientMessageId: v.string() },
  handler: async (ctx, args) => {
    const viewer = await resolvePublicUserId(ctx, args.userId);
    const conversationId = ctx.db.normalizeId("dmConversations", args.conversationId);
    if (!conversationId) throw new Error("dm_conversation_not_found");
    // A retry of a message already sent by this sender gets that message back, unchecked.
    const sent = await findExistingDirectMessageByClientMessageId({
      ctx,
      conversationId,
      senderUserId: args.userId,
      clientMessageId: args.clientMessageId,
    });
    if (!sent) await checkAiDirectReply(ctx, { userId: args.userId, conversationId, text: args.text });
    const message = await sendDirectMessageForUser(ctx, args.userId,
      { conversationId, text: args.text, clientMessageId: args.clientMessageId, viaAi: true });
    if (!sent) await rememberAiDirectWords(ctx, { userId: args.userId, conversationId, text: args.text });
    return aiDirectMessage(message, viewer);
  },
});

// How an AI may write in someone's direct messages (Neil, Nov 19: AIs may
// reply, with governance). Beyond the rate limit and the content checks:
// - no pestering: two messages in a row from this person with no answer, and
//   the AI waits for the other person;
// - no copy-paste blasts: the same words to at most three different people in
//   a day (short replies like "thanks!" are not counted).
export const AI_DM_IN_A_ROW_MAX = 2;
export const AI_DM_SAME_WORDS_PEOPLE_MAX = 3;
async function checkAiDirectReply(ctx: any, args: { userId: any; conversationId: any; text: string }) {
  const last = await ctx.db.query("dmMessages").withIndex("by_conversation_seq", (q: any) => q.eq("conversationId", args.conversationId))
    .order("desc").take(AI_DM_IN_A_ROW_MAX);
  if (last.length === AI_DM_IN_A_ROW_MAX && last.every((row: any) => String(row.senderUserId ?? "") === String(args.userId))) {
    throw new Error("dm_ai_wait_for_reply");
  }
  if (String(args.text).trim().length < AI_DUPLICATE_MIN_CHARS) return;
  const fingerprint = aiPostFingerprint(args.text);
  const since = Date.now() - AI_DUPLICATE_WINDOW_MS;
  const rows = await ctx.db.query("aiMessageFingerprints").withIndex("by_user_fingerprint", (q: any) => q.eq("userId", args.userId).eq("fingerprint", fingerprint))
    .order("desc").take(50);
  const others = new Set(rows.filter((row: any) => row.createdAt >= since && String(row.conversationId) !== String(args.conversationId)).map((row: any) => String(row.conversationId)));
  if (others.size >= AI_DM_SAME_WORDS_PEOPLE_MAX) throw new Error("dm_ai_same_words");
}

async function rememberAiDirectWords(ctx: any, args: { userId: any; conversationId: any; text: string }) {
  if (String(args.text).trim().length < AI_DUPLICATE_MIN_CHARS) return;
  await ctx.db.insert("aiMessageFingerprints", { userId: args.userId, conversationId: args.conversationId,
    fingerprint: aiPostFingerprint(args.text), createdAt: Date.now() });
}
