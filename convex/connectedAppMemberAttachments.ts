// Files on posts and replies in PolyNet for Mac. Every step starts again from
// the Mac's own credentials and the member's current access to the room. Only
// httpMemberAttachments calls these, and only it sees a storage URL.
import { ConvexError, v } from "convex/values";
import type { Doc } from "./_generated/dataModel";
import { internalMutation, internalQuery, type QueryCtx } from "./_generated/server";
import { takeAccessBudgets } from "./accessBudgets";
import { storedAttachmentSource } from "./communityAttachmentDownloads";
import { attachmentName, finishAttachmentUpload, reserveAttachmentUpload, uploadedFileArgs } from "./communityAttachmentUploads";
import { getCommunityChannelCapabilities, resolveCommunityChannelActor } from "./communityChannelAccess";
import { resolveAuthorizedCommunityChannel } from "./communityChannelCore";
import { desktopUploadKey, interactionFile, isStoredInChannel } from "./communityInteractionAttachmentBridge";
import { memberCredentialArgs, resolveConnectedMemberActor, type Credentials } from "./connectedAppMemberAccess";
import { readMemberReply, readMemberThread } from "./connectedAppMemberContent";

// An upload still running this long after it began can only have been lost.
const UPLOAD_ABANDONED_MS = 10 * 60_000;

function notFound(): never { throw new ConvexError("resource_not_found"); }

async function mediaActor(ctx: QueryCtx, credentials: Credentials, postingId?: string) {
  const auth = await resolveConnectedMemberActor(ctx, credentials,
    postingId === undefined ? ["member:read"] : ["member:read", "member:write"]);
  if (auth.error) return auth;
  if (!auth.desktopMedia || (postingId !== undefined && !auth.desktopPostingId)) return { error: "insufficient_scope" } as const;
  if (postingId !== undefined && postingId !== auth.desktopPostingId) return { error: "posting_approval_changed" } as const;
  const { communityId, userId, principalKind: kind } = auth.actor;
  return { error: undefined, communityId, userId, actor: await resolveCommunityChannelActor({ ctx, communityId, userId, kind }) };
}
type MediaActor = Extract<Awaited<ReturnType<typeof mediaActor>>, { actor: unknown }>;

// The room, and the post when it is a reply, that this member could write in now.
async function destination(ctx: QueryCtx, { communityId, actor }: MediaActor, rawChannelId: string, rawRootId?: string) {
  const channelId = ctx.db.normalizeId("communityChannels", rawChannelId) ?? notFound();
  const parent = rawRootId === undefined ? null : await readMemberThread(ctx, communityId, actor, rawRootId);
  const channel = parent?.channel ??
    await resolveAuthorizedCommunityChannel({ ctx, communityId, actor, channelId, capability: "canRead" }).catch(notFound);
  if (channel._id !== channelId) return notFound();
  const can = await getCommunityChannelCapabilities({ ctx, channel, actor });
  if (parent ? !can.canReply || parent.root.lockedAt !== undefined : !can.canPost) throw new ConvexError("participation_denied");
  return { channelId, uploadRootId: parent?.root._id };
}

export const prepareInternal = internalMutation({
  args: {
    ...memberCredentialArgs, postingId: v.string(), channelId: v.string(), rootId: v.optional(v.string()),
    key: v.string(), name: v.string(), mime: v.string(), size: v.optional(v.number()),
  },
  handler: async (ctx, { postingId, channelId, rootId, key, name, mime, size, ...credentials }) => {
    const auth = await mediaActor(ctx, credentials, postingId);
    if (auth.error) return auth;
    const { userId: ownerId, communityId, actor } = auth;
    const to = await destination(ctx, auth, channelId, rootId);
    const messageKey = desktopUploadKey(postingId, key);
    const now = Date.now();
    const prior = (await ctx.db.query("communityInteractionAttachments").withIndex("by_uploader_key",
      q => q.eq("createdByUserId", ownerId).eq("uploadMessageKey", messageKey)).order("desc").take(20))
      .find(row => row.status === "uploaded" || (row.status === "pending" && (row.uploadExpiresAt ?? 0) > now &&
        (row.storageId || row.createdAt > now - UPLOAD_ABANDONED_MS)));
    if (prior) {
      if (prior.communityId !== communityId || prior.channelId !== to.channelId || prior.uploadRootId !== to.uploadRootId || prior.name !== attachmentName(name) ||
          prior.mimeType !== mime || (prior.storageId && size !== undefined && size !== prior.sizeBytes)) {
        return { error: "idempotency_key_conflict" } as const;
      }
      return prior.storageId ? { attachment: interactionFile(prior) } : { error: "operation_in_progress" } as const;
    }
    const budget = await takeAccessBudgets(ctx, { userId: ownerId, takes: [{ budget: "light", scope: "" }] });
    if (!budget.ok) return { error: "rate_limited", retryAfterMs: budget.retryAfterMs } as const;
    try {
      return { ownerId, ...await reserveAttachmentUpload(ctx, { ...to, ownerId, communityId, messageKey, name, mime, actor }) };
    } catch (error) {
      if (error instanceof Error && error.message === "community_attachment_pending_limit") return { error: "rate_limited" } as const;
      throw error;
    }
  },
});

// The sign-in or the room can change while the bytes arrive.
export const finishInternal = internalMutation({
  args: { ...memberCredentialArgs, postingId: v.string(), ...uploadedFileArgs },
  handler: async (ctx, { postingId, attachmentId, storageId, width, height, ...credentials }) => {
    const auth = await mediaActor(ctx, credentials, postingId);
    if (auth.error) return auth;
    const row = await ctx.db.get(attachmentId);
    if (!row?.channelId || !row.uploadMessageKey?.startsWith(desktopUploadKey(postingId))) return notFound();
    await destination(ctx, auth, row.channelId, row.uploadRootId);
    await finishAttachmentUpload(ctx, { ownerId: auth.userId, attachmentId, storageId, width, height, actor: auth.actor });
    return { attachment: interactionFile((await ctx.db.get(attachmentId)) as Doc<"communityInteractionAttachments">) };
  },
});

export const resolveDownloadInternal = internalQuery({
  args: { ...memberCredentialArgs, attachmentId: v.string() },
  handler: async (ctx, { attachmentId, ...credentials }) => {
    const auth = await mediaActor(ctx, credentials);
    if (auth.error) return auth;
    const id = ctx.db.normalizeId("communityInteractionAttachments", attachmentId);
    const row = id && await ctx.db.get(id);
    if (!row || row.communityId !== auth.communityId || Boolean(row.rootId) === Boolean(row.replyId)) return notFound();
    const { channel } = row.rootId
      ? await readMemberThread(ctx, auth.communityId, auth.actor, row.rootId)
      : await readMemberReply(ctx, auth.communityId, auth.actor, row.replyId!);
    if (!isStoredInChannel(row, channel._id)) return notFound();
    return { source: await storedAttachmentSource(ctx, row) ?? notFound() };
  },
});
