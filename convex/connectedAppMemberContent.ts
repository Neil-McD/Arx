import { ConvexError } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import type { MutationCtx, QueryCtx } from "./_generated/server";
import { sha256Hex } from "./communityCheckoutBuyer";
import { takeAccessBudgets } from "./accessBudgets";
import { findReceipt, receiptScope } from "./polynetCanonicalReceipts";
import { pairwiseMemberId, resolveConnectedMemberActor, type Credentials } from "./connectedAppMemberAccess";
import { addsUnsafeText, parseMemberRequest, type MemberRead, type MemberWrite } from "./connectedAppMemberRequest";
import { issueCallHandoff, memberEvents, memberPods, memberPodsRead, memberRoomStatus } from "./connectedAppMemberCommunity";
import { memberDirectory } from "./connectedAppMemberDirectory";
import { memberPage } from "./connectedAppMemberPages";
import { memberLearning, memberLearningRead, safeMemberUrl } from "./connectedAppMemberLearning";
import { readMemberChanges } from "./communityChanges";
import { listActiveCharactersForMember } from "./communityCharacters";
import { getCommunityChannelCapabilities, resolveCommunityChannelActor } from "./communityChannelAccess";
import {
  type CommunityChannelLike, interactionBelongsToChannel, listAuthorizedCommunityChannelPage,
  listChannelRootWindow, resolveAuthorizedCommunityChannel,
} from "./communityChannelCore";
import { acknowledgeCommunityChatReadForUser, getCommunityChannelActivityMarkers, listUnseenRoomTags } from "./communityAttention";
import { readCommunityChannelReadState } from "./communityReadCursorCore";
import {
  createCommunityInteractionComposerMessageCore, editCommunityInteractionMessageCore, listChannelReplyWindow, loadViewerReactionMapForTargets,
  setCommunityInteractionReactionCore,
} from "./communityInteractions";
import {
  interactionVisibilityIsCommunityReadable, listContentBlocksForReply, listContentBlocksForRoot, mapReactionSummary,
} from "./communityInteractionBundlesCore";
import { desktopUploadKey, interactionFile, isStoredInChannel, resolveInteractionAttachmentClaims } from "./communityInteractionAttachmentBridge";
import { resolveUserProfileDisplayProjection } from "./userProfileProjection";
import { COMMUNITY_ATTACHMENT_MAX_COUNT } from "../shared/communityAttachmentPolicy";
import { readCanonicalCommunityAgentContext } from "./communityAgentContext";
import { truncateText } from "./communityText";

type Root = Doc<"communityInteractionRoots">;
type Reply = Doc<"communityInteractionReplies">;
type Input = Credentials & { handoffHash?: string } & Parameters<typeof parseMemberRequest>[0];

function preview(text: string) {
  return truncateText(text.replace(/<[^>]*>/g, " ").replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^\s*(?:#{1,6}|>|[-+*])\s+/gm, "").replace(/[*_`~]/g, ""), 200);
}

function writeBudgets(request: MemberWrite, communitySlug: string) {
  switch (request.route) {
    case "post": return [{ budget: "post", scope: "" }, { budget: "post_channel", scope: communitySlug + "/" + request.target }];
    case "reply":
    case "edit": return [{ budget: "post", scope: "" }];
    case "mark": return [{ budget: "app_ack", scope: "" }];
    default: return [{ budget: "light", scope: "" }];
  }
}

// What a Mac may know of a message's files: a name and an ID to ask for, never
// a storage handle or URL. An old file kept elsewhere still counts as present.
async function listInteractionFiles(ctx: QueryCtx, row: Root | Reply, channelId: Id<"communityChannels">) {
  const rows = (await ("rootId" in row
    ? ctx.db.query("communityInteractionAttachments").withIndex("by_reply", q => q.eq("replyId", row._id))
    : ctx.db.query("communityInteractionAttachments").withIndex("by_root", q => q.eq("rootId", row._id))
  ).take(COMMUNITY_ATTACHMENT_MAX_COUNT)).filter(file =>
    file.status === "uploaded" && file.communityId === row.communityId &&
    (!file.channelId || file.channelId === channelId) && ("rootId" in row ? !file.rootId : !file.replyId));
  return { present: rows.length > 0, items: rows.filter(file => isStoredInChannel(file, channelId)).map(interactionFile) };
}

function notFound(): never { throw new ConvexError("resource_not_found"); }

export async function readMemberThread(ctx: QueryCtx, communityId: Doc<"communities">["_id"],
  actor: Awaited<ReturnType<typeof resolveCommunityChannelActor>>, raw: string) {
  const id = ctx.db.normalizeId("communityInteractionRoots", raw);
  const root = id && await ctx.db.get(id);
  if (!root || root.communityId !== communityId || root.status !== "live" ||
      !interactionVisibilityIsCommunityReadable(root.visibilityScope)) return notFound();
  const channel = await resolveAuthorizedCommunityChannel({ ctx, communityId, actor, channelId: root.channelId,
    capability: "canRead" }).catch(notFound);
  if (!interactionBelongsToChannel(root, channel)) return notFound();
  return { root, channel };
}

export async function readMemberReply(ctx: QueryCtx, communityId: Doc<"communities">["_id"],
  actor: Awaited<ReturnType<typeof resolveCommunityChannelActor>>, raw: string) {
  const id = ctx.db.normalizeId("communityInteractionReplies", raw);
  const row = id && await ctx.db.get(id);
  if (!row || row.communityId !== communityId || row.status !== "live" ||
      !interactionVisibilityIsCommunityReadable(row.visibilityScope)) return notFound();
  const { channel } = await readMemberThread(ctx, communityId, actor, row.rootId);
  if (!interactionBelongsToChannel(row, channel)) return notFound();
  return { row, channel };
}

// The member directory belongs only to a Mac sign-in that disclosed it.
const beyondDirectoryApproval = (auth: ResolvedMemberAuth, request: { route: string }) =>
  (request.route === "members" || request.route === "member") && !(auth.desktop && auth.desktopMembers);

type ResolvedMemberAuth = Extract<Awaited<ReturnType<typeof resolveConnectedMemberActor>>, { actor: unknown }>;

async function makeMemberContentReader(ctx: QueryCtx, auth: ResolvedMemberAuth) {
  const { actor } = auth;
  const { communityId, userId, appId } = actor;
  const channelActor = await resolveCommunityChannelActor({ ctx, communityId, userId, kind: actor.principalKind });
  const access = { ctx, communityId, actor: channelActor };
  const writable = actor.scopes.includes("member:write");
  const capabilities = (channel: CommunityChannelLike) => getCommunityChannelCapabilities({ ...access, channel });
  async function channelFor(selector: { channelSlug?: string; channelId?: string }) {
    try {
      return await resolveAuthorizedCommunityChannel({ ...access, ...selector, capability: "canRead" });
    } catch { return notFound(); }
  }
  const thread = (raw: string) => readMemberThread(ctx, communityId, channelActor, raw);
  const reply = (raw: string) => readMemberReply(ctx, communityId, channelActor, raw);
  async function author(row: Root | Reply) {
    if (row.actorType === "community_agent") {
      const guide = await readCanonicalCommunityAgentContext(ctx, communityId);
      return { id: "guide", name: guide?.agentDisplayName ?? "Guide", avatar_url: null, kind: "guide", is_self: false };
    }
    if (row.actorType !== "human" || !row.actorUserId) {
      return { id: "system", name: "Polynet", avatar_url: null, kind: "system", is_self: false };
    }
    const profile = await resolveUserProfileDisplayProjection(ctx, row.actorUserId);
    const name = profile.display_name;
    return {
      id: await pairwiseMemberId(appId, row.actorUserId), name: name && name !== row.actorUserId && !name.includes("@") ? name : "Member",
      avatar_url: safeMemberUrl(profile.avatar_url), kind: "member", is_self: row.actorUserId === userId,
    };
  }
  async function reactions(type: "root" | "reply", id: string, summary: Root["reactionSummary"]) {
    if (!summary.length) return [];
    // A member can have at most one row per emoji in the summary.
    const mine = (await loadViewerReactionMapForTargets(ctx, userId, type, [id], summary.length)).get(id) ?? [];
    return mapReactionSummary(summary).map(item => ({ ...item, reacted: mine.includes(item.emoji) }));
  }
  async function message(row: Root | Reply, channel: CommunityChannelLike) {
    const isReply = "rootId" in row;
    const [by, blocks, summary, files] = await Promise.all([
      author(row), isReply ? listContentBlocksForReply(ctx, row._id) : listContentBlocksForRoot(ctx, row._id),
      reactions(isReply ? "reply" : "root", row._id, row.reactionSummary),
      // Only the registered Mac client has these fields. Others keep their shape.
      auth.desktop ? listInteractionFiles(ctx, row, channel._id) : null,
    ]);
    const text = blocks.filter(block => block.communityId === communityId && block.blockType === "markdown_text" &&
      (isReply ? !block.rootId : !block.replyId)).map(block => block.text).join("\n").trim() || (files?.present ? "" : row.contentSummary);
    return { id: row._id, author: by, text, created_at_ms: row.createdAt, updated_at_ms: row.updatedAt ?? null,
      via_ai: row.viaAi === true, reactions: summary,
      ...(files ? { edited_at_ms: row.editedAt ?? null, has_files: files.present } : {}),
      ...(files && auth.desktopMedia ? { attachments: files.items } : {}) };
  }
  async function threadDto(root: Root, channel: CommunityChannelLike) {
    const base = await message(root, channel);
    const locked = root.lockedAt !== undefined;
    const summary = base.text || (auth.desktop && !auth.desktopMedia ? "Shared attachment" : root.contentSummary);
    return { ...base, channel_id: channel._id, channel_slug: channel.slug, preview: preview(summary),
      reply_count: root.replyCount, can_reply: writable && !locked && (await capabilities(channel)).canReply, locked };
  }
  const replyDto = async (row: Reply, channel: CommunityChannelLike) => ({ ...await message(row, channel), thread_id: row.rootId });

  async function read(request: MemberRead, secret: string) {
    const { route, target, limit, section } = request;
    // A directory cursor is signed for the current owner, who is listed first.
    const pagination = await memberPage(actor, route === "members" ? { ...request, target: auth.community.ownerId } : request, secret);
    if (route === "members") return await memberDirectory(ctx, actor, auth.community).page(pagination);
    if (route === "member") return await memberDirectory(ctx, actor, auth.community).profile(target);
    if (route === "changes") return await readMemberChanges(ctx, actor, channelActor, pagination);
    if (route === "characters") {
      const items = await listActiveCharactersForMember(ctx, communityId);
      // A bounded directory, including for the Guide tool which requests limit=10.
      return await pagination.page(items, null);
    }
    const window = { ...access, after: pagination.after, limit: limit + 1 };
    if (route === "pods" || route === "pod") {
      const pods = memberPodsRead(ctx, actor, channelActor);
      return route === "pods" ? await pods.list(pagination) : (await pods.bySlug(target)).pod;
    }
    if (route === "events" || route === "event") return await memberEvents(ctx, actor, request, pagination);
    if (route === "room") return await memberRoomStatus(ctx, actor, target, request.occurrence!);
    if (route === "channels") {
      const result = await listAuthorizedCommunityChannelPage({
        ...access, section, paginationOpts: { numItems: limit, cursor: pagination.position },
      });
      const livePinnedRootId = async (channel: CommunityChannelLike): Promise<string | null> => {
        if (!channel.pinnedRootId) return null;
        const row = await ctx.db.get(channel.pinnedRootId as Id<"communityInteractionRoots">);
        if (!row || row.communityId !== communityId || row.status !== "live" ||
            !interactionVisibilityIsCommunityReadable(row.visibilityScope) ||
            !interactionBelongsToChannel(row, channel)) return null;
        return row._id;
      };
      const items = await Promise.all(result.page.map(async channel => {
        const [caps, state, activity, pinnedRootId] = await Promise.all([
          capabilities(channel), readCommunityChannelReadState(ctx, communityId, userId, channel),
          getCommunityChannelActivityMarkers(ctx, communityId, channel, channelActor, userId),
          livePinnedRootId(channel),
        ]);
        const mentions = auth.desktop
          ? await listUnseenRoomTags(ctx, communityId, userId, channel, state.mentionSeenThroughAt) : null;
        return { id: channel._id, slug: channel.slug, name: channel.name, description: channel.description ?? null,
          section, pod_slug: section === "private" ? channel.slug : null, can_post: writable && caps.canPost,
          ...(auth.desktopPostingId ? { can_reply: caps.canReply } : {}),
          pinned_root_id: pinnedRootId, unread: (activity.latestFromOthersAt ?? 0) > state.chatSeenThroughAt,
          latest_activity_at_ms: activity.latestAt,
          ...(mentions ? { attention: { seen_through_at_ms: state.chatSeenThroughAt,
            latest_from_others_at_ms: activity.latestFromOthersAt, mentions } } : {}) };
      }));
      return await pagination.page(items, result.isDone ? null : result.continueCursor);
    }
    if (route === "threads") {
      const channel = await channelFor({ channelSlug: target });
      const roots = await listChannelRootWindow({ ...window, channel });
      return await pagination.messages(roots, row => threadDto(row, channel));
    }
    if (route === "thread" || route === "replies") {
      const { root, channel } = await thread(target);
      if (route === "thread") return await threadDto(root, channel);
      const replies = await listChannelReplyWindow({ ...window, root, channel });
      return await pagination.messages(replies, row => replyDto(row, channel));
    }
    return await (await memberLearningRead(ctx, actor)).read(request, pagination);
  }

  return { channelActor, access, writable, capabilities, channelFor, thread, reply, reactions, threadDto, replyDto, read };
}

// Pure query read path used by edge-attested GET requests (zero Convex writes).
export async function connectedMemberContentRead(
  ctx: QueryCtx,
  input: Credentials & { path: string; search: string },
) {
  const auth = await resolveConnectedMemberActor(ctx, input, ["member:read"]);
  if (auth.error) return auth;
  const request = parseMemberRequest({ method: "GET", path: input.path, search: input.search, body: "", key: "" });
  if (!request || !("cursor" in request)) return { error: "invalid_request" } as const;
  if (beyondDirectoryApproval(auth, request)) return { error: "insufficient_scope" } as const;
  if (!auth.app.memberCursorKey) {
    return { needsCursorKey: true as const, appDocId: auth.app._id };
  }
  const reader = await makeMemberContentReader(ctx, auth);
  return { data: await reader.read(request, auth.app.memberCursorKey), appId: auth.actor.appId };
}

function unavailableFile(): never { throw new ConvexError("attachment_unavailable"); }

// Files wait, unsent, for the one message that names them. The shared claim
// then checks who uploaded each, under which approval, and for which thread.
function claimable(ctx: MutationCtx, channelId: string, ids: string[]) {
  return Promise.all(ids.map(async raw => {
    const attachmentId = ctx.db.normalizeId("communityInteractionAttachments", raw);
    const row = attachmentId && await ctx.db.get(attachmentId);
    return row?.status === "pending" && row.channelId === channelId ? { attachmentId } : unavailableFile();
  }));
}

// One transaction for current authority, receipt lookup, all budget debits,
// canonical domain effects and the completed response. Throwing rolls back
// *all* changes, including budgets, on a failed domain operation.
export async function connectedMemberContent(ctx: MutationCtx, input: Input) {
  const auth = await resolveConnectedMemberActor(ctx, input, input.method === "GET"
    ? ["member:read"] : ["member:read", "member:write"], /^channels\/[^/]+\/mark_read$/.test(input.path));
  if (auth.error) return auth;
  const request = parseMemberRequest(input);
  if (!request) return { error: "invalid_request" };
  return executeMemberContent(ctx, auth, request, input);
}

// Delegated Guide reads use these same projections, channel gates and budgets.
export async function executeMemberContent(ctx: MutationCtx,
  auth: ResolvedMemberAuth,
  request: NonNullable<ReturnType<typeof parseMemberRequest>>, input: Pick<Input, "key" | "handoffHash">) {
  const { actor, community, app } = auth;
  const { communityId, userId, appId } = actor;
  const read = "cursor" in request;
  if (beyondDirectoryApproval(auth, request)) return { error: "insufficient_scope" };
  // These approvals are narrower than a normal member:write grant. Both the
  // channel and the original approval are part of the receipt fingerprint.
  const revising = request.route === "edit" || request.route === "reaction";
  const posting = revising || request.route === "post" || request.route === "reply" ? request.desktop : undefined;
  const readSync = request.route === "mark" ? request.desktop : undefined;
  const desktop = posting ?? readSync;
  if (!read && (auth.desktopPostingId || auth.desktopReadSyncId) && !desktop) return { error: "insufficient_scope" };
  if (posting && !auth.desktopPostingId) return { error: "invalid_request" };
  // Files, reactions and edits were disclosed only by an approval that says so.
  if (posting && !auth.desktopMedia && (revising || ("attachments" in request && request.attachments))) return { error: "insufficient_scope" };
  // The post is there to read again, so neither of these is ever recovered
  // under a sign-in other than the one it was made in.
  if (revising && posting && posting.postingId !== auth.desktopPostingId) return { error: "posting_approval_changed" };
  if (readSync && !auth.desktopReadSyncId) return { error: auth.desktop ? "insufficient_scope" : "invalid_request" };
  // Unlike a delivered message, an old read position is never worth
  // recovering. Another sign-in cannot use this one, even as a replay.
  if (readSync && readSync.readSyncId !== auth.desktopReadSyncId) return { error: "read_sync_approval_changed" };
  const scope = read ? null : await receiptScope({
    connectedAppId: appId, communityId, userId, principalKind: actor.principalKind,
    toolName: "polynet_write" as const, idempotencyKey: input.key,
    requestFingerprint: await sha256Hex(JSON.stringify(request)),
  });
  const receipt = scope && await findReceipt(ctx, scope);
  if (receipt && receipt.requestFingerprint !== scope?.requestFingerprint) return { error: "idempotency_key_conflict" };
  if (receipt && (receipt.status !== "completed" || !receipt.result?.data)) return { error: "operation_in_progress" };
  const replay = receipt?.result;
  if (!replay) {
    // A different sign-in can only recover a confirmed delivery. Never
    // create a queued message after revocation, sign-out or re-entry.
    if (posting && posting.postingId !== auth.desktopPostingId) return { error: "posting_approval_changed" };
    const budget = await takeAccessBudgets(ctx, {
      userId, connectedAppId: appId,
      takes: read ? [{ budget: "read", scope: "" }] : writeBudgets(request, community.slug),
    });
    if (!budget.ok) return { error: "rate_limited", retryAfterMs: budget.retryAfterMs };
  }
  const reader = await makeMemberContentReader(ctx, auth);
  const { channelActor, access, capabilities, channelFor, thread, reply, reactions, threadDto, replyDto } = reader;

  if (read) {
    // A server-only signing key distinct from the credentials and webhook key known to the app.
    const secret = app.memberCursorKey ?? crypto.randomUUID();
    if (!app.memberCursorKey) await ctx.db.patch(app._id, { memberCursorKey: secret });
    return { data: await reader.read(request, secret), appId };
  }

  if (!scope) throw new Error("missing_member_receipt_scope");
  const { route, target } = request;
  const status = route === "post" || route === "reply" ? 201 : 200;
  const complete = async (data: unknown, channelId?: string) => {
    if (!replay) {
      const now = Date.now();
      await ctx.db.insert("polynetCanonicalOperationReceipts", {
        ...scope, status: "completed", attemptCount: 1, createdAt: now, updatedAt: now,
        result: { data, ...(channelId ? { channelId } : {}) },
      });
    }
    return { status, data };
  };
  if (route === "request_join") {
    const result = await memberPods(ctx, actor, channelActor).join(target, community.slug, replay);
    return result.error ? result : complete(result.data, result.channelId);
  }
  if (route === "call_room_join") {
    const result = await issueCallHandoff(ctx, actor, community.slug, target, request.occurrence,
      scope.idempotencyKey, input.handoffHash);
    return result.error ? result : complete(result.data);
  }
  if (route === "done") {
    const learning = await memberLearning(ctx, actor);
    return complete(await learning.setDone(target, request.done, replay?.data));
  }
  // A post or a reply the member can still read, in the room the Mac meant.
  const targeted = async (type: "root" | "reply") => {
    const found = type === "root" ? await thread(target) : await reply(target);
    const row: Root | Reply = "root" in found ? found.root : found.row;
    const { channel } = found;
    if ((desktop && desktop.channelId !== channel._id) || (replay && replay.channelId !== channel._id)) return notFound();
    return { row, channel, dto: () => "rootId" in row ? replyDto(row, channel) : threadDto(row, channel) };
  };
  if (route === "edit") {
    const { type, text, expected } = request;
    const { row, channel, dto } = await targeted(type);
    if (row.actorType !== "human" || row.actorUserId !== userId) throw new ConvexError("participation_denied");
    const current = await dto();
    if (replay) return complete(current);
    if ((row.editedAt ?? null) !== expected) return { error: "edit_conflict" };
    if (addsUnsafeText(text, current.text)) return { error: "invalid_request" };
    await editCommunityInteractionMessageCore(ctx, { targetType: type, targetId: target, text }, userId, channelActor);
    return complete(await (await targeted(type)).dto(), channel._id);
  }
  if (route === "reaction") {
    const { type, emoji, on } = request;
    const { row, channel } = await targeted(type);
    if (replay) {
      return complete(desktop ? { ...replay.data, reactions: await reactions(type, target, row.reactionSummary) } : replay.data);
    }
    const result = await setCommunityInteractionReactionCore(ctx, {
      targetType: type, targetId: target, emoji, on,
    }, userId, channelActor);
    return complete({ target_type: type, target_id: target,
      reactions: await reactions(type, target, result.reaction_summary) }, channel._id);
  }
  const parent = route === "reply" ? await thread(target) : null;
  const channel = parent?.channel ?? await channelFor({ channelSlug: target });
  if (desktop && desktop.channelId !== channel._id) return notFound();
  if (replay && replay.channelId !== channel._id) return notFound();
  if (route === "mark") {
    if (replay) return complete(replay.data);
    const result = await acknowledgeCommunityChatReadForUser({
      ...access, channelId: channel._id, userId, requestedThroughAt: request.through,
    });
    return complete({ advanced: result.advanced, seen_through_at_ms: result.seenThroughAt }, channel._id);
  }
  const caps = await capabilities(channel);
  if (parent ? !caps.canReply || parent.root.lockedAt !== undefined : !caps.canPost) {
    throw new ConvexError("participation_denied");
  }
  if (replay) {
    if (parent) {
      const current = await reply(replay.data.id);
      if (current.row.rootId !== parent.root._id || current.row.actorUserId !== userId) return notFound();
      if (desktop) return complete(await replyDto(current.row, channel));
    } else {
      const current = await thread(replay.data.id);
      if (current.channel._id !== channel._id || current.root.actorUserId !== userId) return notFound();
      if (desktop) return complete(await threadDto(current.root, channel));
    }
    return complete(replay.data);
  }
  const files = posting && request.attachments ? {
    stagedKey: desktopUploadKey(posting.postingId),
    attachments: await claimable(ctx, channel._id, request.attachments),
  } : {};
  const message = { communityId, channelId: channel._id, rootId: parent?.root._id, idempotencyKey: scope.idempotencyKey, ...files };
  if (files.attachments) {
    await resolveInteractionAttachmentClaims({ ctx, ...message, attachments: files.attachments, actorUserId: userId,
      messageKey: message.idempotencyKey }).catch(unavailableFile);
  }
  const result = await createCommunityInteractionComposerMessageCore(ctx, {
    ...message, text: request.text,
  }, userId, false, "in_app_only", channelActor);
  if (parent) {
    const current = await reply(result.interaction.reply_id!);
    return complete(await replyDto(current.row, channel), channel._id);
  }
  const current = await thread(result.interaction.root_id);
  return complete(await threadDto(current.root, channel), channel._id);
}
