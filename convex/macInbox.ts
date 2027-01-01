// The native Inbox in PolyNet for Mac. A person approves their own account
// for one Mac, in their browser. That approval is independent of every
// community and connected app: no community credential reaches these
// functions, and no manager can see or end a grant.
//
// Reading, marking read and sending are Studio's own helpers
// (directMessages.ts), run for the person the grant names. Contract:
// docs/specs/mac-inbox-api-v1.md.
import { v } from "convex/values";
import {
  MAC_INBOX_ACCESS_SECONDS, MAC_INBOX_CHALLENGE, MAC_INBOX_CLIENT_ID, MAC_INBOX_ID, MAC_INBOX_REMEMBER_SECONDS,
} from "../shared/macInbox";
import type { Doc, Id } from "./_generated/dataModel";
import type { MutationCtx, QueryCtx } from "./_generated/server";
import { internalMutation, internalQuery, mutation, query } from "./_generated/server";
import { takeAccessBudgets } from "./accessBudgets";
import { loadAccountSetupStatusForUserId } from "./accountSetupCore";
import { resolveUserIdForAuthenticatedRequest } from "./authActor";
import { sha256Hex } from "./communityCheckoutBuyer";
import { pairwiseMemberId } from "./connectedAppMemberAccess";
import { ownDirectorySession, resolveDirectoryContact } from "./connectedAppMemberDirectory";
import { isValidPkceVerifier, pkceS256Challenge } from "./connectedApps";
import {
  DirectMessageRateLimitError, MAX_DM_TEXT_CHARS, canDirectMessageInCommunity, directConversationSummary,
  findDirectConversationByUsers, findExistingDirectMessageByClientMessageId, markDirectConversationReadForUser,
  readDirectMessageRowsForUser, requireActiveUserParticipant, requireDirectConversationSendAccess, sendDirectMessageForUser,
  sendDirectMessageToTargetForUser,
  type DirectMessageConversationLike, type DirectMessageLike,
} from "./directMessages";
import { resolveUserProfileDisplayProjection } from "./userProfileProjection";

const CODE_TTL_MS = 5 * 60_000;
const CODE_RATE_WINDOW_MS = 60_000;
const CODE_RATE_MAX = 20;
// At most one renewal in the last hour of each four-hour token.
const RENEW_AFTER_MS = (MAC_INBOX_ACCESS_SECONDS - 3600) * 1000;

const randomHex = () => Array.from(crypto.getRandomValues(new Uint8Array(32)),
  byte => byte.toString(16).padStart(2, "0")).join("");

// ---- The person's approval, in their browser

async function accountStatus(ctx: QueryCtx, userId: Id<"users">) {
  const user = await ctx.db.get(userId);
  if (!user) return { user: null, emailVerified: false, setupComplete: false };
  return {
    user,
    emailVerified: Boolean(user.email?.trim() && user.emailVerifiedAt),
    setupComplete: (await loadAccountSetupStatusForUserId(ctx, userId)).completed,
  };
}

async function accountAllowed(ctx: QueryCtx, userId: Id<"users">) {
  const { emailVerified, setupComplete } = await accountStatus(ctx, userId);
  return emailVerified && setupComplete;
}

export const getMacInboxConsent = query({
  args: { authSubject: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const userId: Id<"users"> = await resolveUserIdForAuthenticatedRequest({ ctx, authSubject: args.authSubject ?? null });
    const [{ user, emailVerified, setupComplete }, profile] = await Promise.all([
      accountStatus(ctx, userId), resolveUserProfileDisplayProjection(ctx, userId),
    ]);
    return {
      name: profile.display_name ?? null,
      email: user?.email?.trim() || null,
      email_verified: emailVerified,
      setup_required: !setupComplete,
    };
  },
});

export const approveMacInbox = mutation({
  args: { authSubject: v.optional(v.string()), codeChallenge: v.string(), remember: v.boolean(), start: v.optional(v.boolean()) },
  handler: async (ctx, args) => {
    const userId: Id<"users"> = await resolveUserIdForAuthenticatedRequest({ ctx, authSubject: args.authSubject ?? null });
    if (!MAC_INBOX_CHALLENGE.test(args.codeChallenge)) throw new Error("mac_inbox_invalid_pkce");
    const { emailVerified, setupComplete } = await accountStatus(ctx, userId);
    if (!emailVerified) throw new Error("mac_inbox_verified_email_required");
    if (!setupComplete) throw new Error("mac_inbox_account_setup_required");
    const now = Date.now();
    const recent = await ctx.db.query("macInboxAuthCodes")
      .withIndex("by_user_createdAt", q => q.eq("userId", userId).gte("createdAt", now - CODE_RATE_WINDOW_MS)).take(CODE_RATE_MAX);
    if (recent.length >= CODE_RATE_MAX) throw new Error("mac_inbox_rate_limited");
    const code = "pinc_" + randomHex();
    await ctx.db.insert("macInboxAuthCodes", {
      codeHash: await sha256Hex(code), userId, codeChallenge: args.codeChallenge, renewable: args.remember,
      ...(args.start ? { canStart: true as const } : {}),
      expiresAt: now + CODE_TTL_MS, createdAt: now,
    });
    return { code };
  },
});

// A person's own Macs, in Settings. Nothing here is a credential.
export const listMyMacInboxSignIns = query({
  args: { authSubject: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const userId: Id<"users"> = await resolveUserIdForAuthenticatedRequest({ ctx, authSubject: args.authSubject ?? null });
    const rows = await ctx.db.query("macInboxGrants")
      .withIndex("by_user_active", q => q.eq("userId", userId).eq("revokedAt", undefined).gt("expiresAt", Date.now()))
      .order("desc").take(100);
    return rows.map(row => ({ id: row._id, createdAt: row.createdAt, expiresAt: row.expiresAt, ...(row.canStart ? { start: true } : {}) }));
  },
});

export const revokeMyMacInboxSignIn = mutation({
  args: { authSubject: v.optional(v.string()), grantId: v.id("macInboxGrants") },
  handler: async (ctx, args) => {
    const userId: Id<"users"> = await resolveUserIdForAuthenticatedRequest({ ctx, authSubject: args.authSubject ?? null });
    const grant = await ctx.db.get(args.grantId);
    if (grant && grant.userId === userId) await endGrant(ctx, grant, "user_revoked");
    return null;
  },
});

// ---- Credentials. The HTTP handler makes them; only their hashes come here.

async function endGrant(ctx: MutationCtx, grant: Doc<"macInboxGrants">, reason: NonNullable<Doc<"macInboxGrants">["revokedReason"]>) {
  if (grant.revokedAt === undefined) await ctx.db.patch(grant._id, { revokedAt: Date.now(), revokedReason: reason });
}

const findToken = (ctx: QueryCtx, tokenHash: string) =>
  ctx.db.query("macInboxTokens").withIndex("by_tokenHash", q => q.eq("tokenHash", tokenHash)).unique();

async function issue(ctx: MutationCtx, grant: Doc<"macInboxGrants">, accessHash: string, refreshHash: string, now: number) {
  const row = { grantId: grant._id, issuedAt: now, grantExpiresAt: grant.expiresAt };
  await ctx.db.insert("macInboxTokens", { ...row, kind: "access", tokenHash: accessHash });
  if (grant.renewable) await ctx.db.insert("macInboxTokens", { ...row, kind: "refresh", tokenHash: refreshHash });
  const remaining = Math.floor((grant.expiresAt - now) / 1000);
  const profile = await resolveUserProfileDisplayProjection(ctx, grant.userId);
  return {
    expires_in: Math.min(MAC_INBOX_ACCESS_SECONDS, remaining),
    user: { id: await pairwiseMemberId(MAC_INBOX_CLIENT_ID, grant.userId), name: personName(profile.display_name) },
    approval_id: grant.approvalId,
    ...(grant.canStart ? { can_start: true } : {}),
    ...(grant.renewable ? { refresh_expires_in: remaining } : {}),
  };
}

export const exchangeMacInboxCodeInternal = internalMutation({
  args: { codeHash: v.string(), codeVerifier: v.string(), accessHash: v.string(), refreshHash: v.string() },
  handler: async (ctx, args) => {
    const invalid = { error: "invalid_grant" } as const;
    const code = await ctx.db.query("macInboxAuthCodes").withIndex("by_codeHash", q => q.eq("codeHash", args.codeHash)).unique();
    const now = Date.now();
    if (!code || code.usedAt !== undefined || code.expiresAt <= now || !isValidPkceVerifier(args.codeVerifier) ||
        await pkceS256Challenge(args.codeVerifier) !== code.codeChallenge) return invalid;
    await ctx.db.patch(code._id, { usedAt: now });
    if (!await accountAllowed(ctx, code.userId)) return invalid;
    const grantId = await ctx.db.insert("macInboxGrants", {
      userId: code.userId, approvalId: crypto.randomUUID(), renewable: code.renewable, accessIssuedAt: now, createdAt: now,
      expiresAt: now + (code.renewable ? MAC_INBOX_REMEMBER_SECONDS : MAC_INBOX_ACCESS_SECONDS) * 1000,
      ...(code.canStart ? { canStart: code.canStart } : {}),
    });
    return await issue(ctx, (await ctx.db.get(grantId))!, args.accessHash, args.refreshHash, now);
  },
});

export const rotateMacInboxInternal = internalMutation({
  args: { previousHash: v.string(), accessHash: v.string(), refreshHash: v.string() },
  handler: async (ctx, args) => {
    const invalid = { error: "invalid_grant" } as const;
    const token = await findToken(ctx, args.previousHash);
    const grant = token?.kind === "refresh" ? await ctx.db.get(token.grantId) : null;
    const now = Date.now();
    if (!token || !grant || grant.revokedAt !== undefined || grant.expiresAt <= now) return invalid;
    // Two holders of a single-use credential cannot be told apart.
    if (token.usedAt !== undefined) {
      await endGrant(ctx, grant, "refresh_reused");
      return invalid;
    }
    if (!await accountAllowed(ctx, grant.userId)) {
      await endGrant(ctx, grant, "account_unavailable");
      return invalid;
    }
    const earliest = grant.accessIssuedAt + RENEW_AFTER_MS;
    if (now < earliest) return { error: "too_early", retryAfterMs: earliest - now } as const;
    await ctx.db.patch(token._id, { usedAt: now });
    await ctx.db.patch(grant._id, { accessIssuedAt: now });
    return await issue(ctx, grant, args.accessHash, args.refreshHash, now);
  },
});

// Either credential, current or spent, ends its own sign-in. An unknown one
// gets the same answer.
export const revokeMacInboxTokenInternal = internalMutation({
  args: { tokenHash: v.string() },
  handler: async (ctx, args) => {
    const token = await findToken(ctx, args.tokenHash);
    const grant = token ? await ctx.db.get(token.grantId) : null;
    if (grant) await endGrant(ctx, grant, "signed_out");
    return null;
  },
});

export const purgeEndedMacInboxInternal = internalMutation({
  args: {},
  handler: async (ctx) => {
    const now = Date.now();
    const ended = [
      ...await ctx.db.query("macInboxAuthCodes").withIndex("by_expiresAt", q => q.lte("expiresAt", now)).take(500),
      ...await ctx.db.query("macInboxTokens").withIndex("by_grantExpiresAt", q => q.lte("grantExpiresAt", now)).take(500),
      ...await ctx.db.query("macInboxGrants").withIndex("by_expiresAt", q => q.lte("expiresAt", now)).take(500),
    ];
    for (const row of ended) await ctx.db.delete(row._id);
    return ended.length;
  },
});

// Every request starts here: the token, its grant, then the account as it is now.
async function resolveViewer(ctx: QueryCtx, tokenHash: string) {
  const token = await findToken(ctx, tokenHash);
  if (token?.kind !== "access") return { error: "invalid_token" } as const;
  const grant = await ctx.db.get(token.grantId);
  const now = Date.now();
  if (!grant || grant.revokedAt !== undefined || grant.expiresAt <= now) return { error: "revoked" } as const;
  // Only a renewable grant outlives its access token.
  if (token.issuedAt !== grant.accessIssuedAt || token.issuedAt + MAC_INBOX_ACCESS_SECONDS * 1000 <= now) {
    return { error: "expired" } as const;
  }
  if (!await accountAllowed(ctx, grant.userId)) return { error: "account_unavailable" } as const;
  return { userId: grant.userId, approvalId: grant.approvalId, canStart: grant.canStart === true };
}

// ---- Messages

// The Mac is never sent an email address or an account ID in place of a name.
function personName(raw: unknown): string {
  const name = typeof raw === "string" ? raw.trim() : "";
  return name && !name.includes("@") ? name : "Member";
}

function macMessage(row: DirectMessageLike, viewerUserId: Id<"users">) {
  const content = row.contentJson as { text?: unknown; attachments?: unknown } | string | null;
  const text = typeof content === "string" ? content : typeof content?.text === "string" ? content.text : "";
  const mine = row.senderUserId === viewerUserId;
  return {
    id: String(row._id), seq: row.seq, mine, text, at_ms: Math.floor(row.createdAt), via_ai: row.viaAi === true,
    has_files: typeof content === "object" && Array.isArray(content?.attachments) && content.attachments.length > 0,
    ...(mine && row.clientMessageId && MAC_INBOX_ID.test(row.clientMessageId) ? { client_message_id: row.clientMessageId } : {}),
  };
}

// Someone else's conversation, one they left and one that never existed all
// look the same.
async function activeConversation(ctx: QueryCtx, userId: Id<"users">, rawId: string) {
  const conversationId = ctx.db.normalizeId("dmConversations", rawId);
  if (!conversationId) return null;
  try {
    const { conversation } = await requireActiveUserParticipant({ ctx, conversationId, userId });
    return conversation.kind === "direct" ? conversation : null;
  } catch (error) {
    const code = error instanceof Error ? error.message : "";
    if (code === "dm_conversation_not_found" || code === "dm_participant_required") return null;
    throw error;
  }
}

export const listMacInboxConversationsInternal = internalQuery({
  args: { tokenHash: v.string(), limit: v.number(), cursor: v.union(v.string(), v.null()) },
  handler: async (ctx, args) => {
    const viewer = await resolveViewer(ctx, args.tokenHash);
    if (viewer.error !== undefined) return viewer;
    const page = await ctx.db.query("dmParticipants")
      .withIndex("by_user_status_lastActivityAt", q => q.eq("userId", viewer.userId).eq("status", "active"))
      .order("desc").paginate({ cursor: args.cursor, numItems: args.limit })
      .catch(error => { if (args.cursor === null) throw error; return null; });
    if (!page) return { error: "invalid_cursor" } as const;
    const items = await Promise.all(page.page.map(async participant => {
      const conversation = await ctx.db.get(participant.conversationId) as DirectMessageConversationLike | null;
      if (conversation?.kind !== "direct") return [];
      const { state, peerParticipant, participants, mine, preview } =
        await directConversationSummary(ctx, conversation, viewer.userId);
      const peer = peerParticipant ?? participants.find(p => p.participantType === "user" && p.userId !== viewer.userId);
      const profile = peer?.userId ? await resolveUserProfileDisplayProjection(ctx, peer.userId) : null;
      return [{
        id: String(conversation._id), name: personName(profile?.display_name), last_seq: state.last_seq,
        read_seq: state.viewer_last_read_seq, muted: state.viewer_muted, blocked: state.viewer_has_blocked_peer,
        last_at_ms: Math.floor(conversation.lastMessageAt ?? 0), preview: preview ?? "", mine,
      }];
    }));
    return { data: { items: items.flat(), next_cursor: page.isDone ? null : page.continueCursor } };
  },
});

export const listMacInboxMessagesInternal = internalQuery({
  args: {
    tokenHash: v.string(), conversationId: v.string(), limit: v.number(),
    beforeSeq: v.optional(v.number()), afterSeq: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const viewer = await resolveViewer(ctx, args.tokenHash);
    if (viewer.error !== undefined) return viewer;
    const conversation = await activeConversation(ctx, viewer.userId, args.conversationId);
    if (!conversation) return { error: "conversation_not_found" } as const;
    const { beforeSeq, afterSeq, limit } = args;
    const rows = await readDirectMessageRowsForUser(ctx, viewer.userId, {
      conversationId: conversation._id, beforeSeq, afterSeq, limit: limit + 1,
    });
    const more = rows.length > limit;
    // The extra row is the one furthest in the direction being read.
    const page = afterSeq !== undefined ? rows.slice(0, limit) : rows.slice(-limit);
    return { data: { items: page.map(row => macMessage(row, viewer.userId)), more } };
  },
});

// Whether a community sign-in saved on this Mac is the same person. It reads
// the identity recorded when that sign-in was made and grants nothing.
export const matchMacInboxIdentityInternal = internalQuery({
  args: { tokenHash: v.string(), clientId: v.string(), pairwiseUserId: v.string() },
  handler: async (ctx, args) => {
    const viewer = await resolveViewer(ctx, args.tokenHash);
    if (viewer.error !== undefined) return viewer;
    const identity = await ctx.db.query("connectedAppUserIdentities")
      .withIndex("by_app_pairwiseUserId", q => q.eq("appId", args.clientId).eq("pairwiseUserId", args.pairwiseUserId)).unique();
    return { data: { matches: identity?.userId === viewer.userId } };
  },
});

export const markMacInboxReadInternal = internalMutation({
  args: { tokenHash: v.string(), conversationId: v.string(), throughSeq: v.number() },
  handler: async (ctx, args) => {
    const viewer = await resolveViewer(ctx, args.tokenHash);
    if (viewer.error !== undefined) return viewer;
    const conversation = await activeConversation(ctx, viewer.userId, args.conversationId);
    if (!conversation) return { error: "conversation_not_found" } as const;
    const budget = await takeAccessBudgets(ctx, { userId: viewer.userId, takes: [{ budget: "app_ack", scope: "" }] });
    if (!budget.ok) return { error: "rate_limited", retryAfterMs: budget.retryAfterMs } as const;
    const row = await markDirectConversationReadForUser(ctx, viewer.userId,
      { conversationId: conversation._id, throughSeq: args.throughSeq });
    return { data: { read_seq: row.viewer_last_read_seq } };
  },
});

// Too long is refused, never cut.
function messageText(raw: string) {
  if (raw.length > MAX_DM_TEXT_CHARS) return { error: "message_too_long" } as const;
  return raw.trim() || { error: "invalid_request" } as const;
}

// One ID from the Mac is one message, whichever conversation it landed in.
const findSent = (ctx: QueryCtx, senderUserId: Id<"users">, clientMessageId: string) =>
  ctx.db.query("dmMessages").withIndex("by_sender_clientMessageId",
    q => q.eq("senderUserId", senderUserId).eq("clientMessageId", clientMessageId)).first();

// Studio's own refusals, as this API says them.
function sendRefusal<Denied extends string>(error: unknown, denied: Denied) {
  if (error instanceof DirectMessageRateLimitError) {
    return { error: "rate_limited", retryAfterMs: Math.max(1000, error.retryAfterMs),
      ...(error.kind === "conversation" ? { scope: "new_conversations" as const } : {}) } as const;
  }
  return error instanceof Error && error.message === "dm_conversation_access_required" ? { error: denied } : null;
}

export const replyFromMacInboxInternal = internalMutation({
  args: {
    tokenHash: v.string(), conversationId: v.string(), text: v.string(), approvalId: v.string(), clientMessageId: v.string(),
  },
  handler: async (ctx, args) => {
    const viewer = await resolveViewer(ctx, args.tokenHash);
    if (viewer.error !== undefined) return viewer;
    const conversation = await activeConversation(ctx, viewer.userId, args.conversationId);
    if (!conversation) return { error: "conversation_not_found" } as const;
    const text = messageText(args.text);
    if (typeof text !== "string") return text;

    // A reply that already landed is returned as it is, whatever has changed
    // since: a new approval, a block, or the end of the last shared community.
    const receipt = { ctx, conversationId: conversation._id, senderUserId: viewer.userId, clientMessageId: args.clientMessageId };
    const sent = await findSent(ctx, viewer.userId, args.clientMessageId);
    if (sent) {
      const message = macMessage(sent, viewer.userId);
      if (sent.conversationId !== conversation._id || message.text !== text || message.has_files || message.via_ai) {
        return { error: "idempotency_key_conflict" } as const;
      }
      return { data: { message } };
    }
    // Words queued under an earlier approval need the person again.
    if (args.approvalId !== viewer.approvalId) return { error: "approval_changed" } as const;
    try {
      await sendDirectMessageForUser(ctx, viewer.userId, { conversationId: conversation._id, text, clientMessageId: args.clientMessageId });
    } catch (error) {
      // Both are refused before anything is written.
      const refusal = sendRefusal(error, "send_denied");
      if (!refusal) throw error;
      return refusal;
    }
    const message = await findExistingDirectMessageByClientMessageId(receipt);
    if (!message) throw new Error("dm_message_create_failed");
    return { data: { message: macMessage(message, viewer.userId) } };
  },
});

// ---- Someone in a community's member directory. Both name them by the
// directory sign-in, membership and app-specific ID the Mac was given
// (connectedAppMemberDirectory.ts); none of these is an account ID.

const contactArgs = { directoryId: v.string(), memberId: v.string(), pairwiseUserId: v.string() };

// The conversation these two already have, if the person could write in it now.
// Opening a profile's Message creates nothing.
export const contactFromMacInboxInternal = internalQuery({
  args: { tokenHash: v.string(), ...contactArgs },
  handler: async (ctx, args) => {
    const viewer = await resolveViewer(ctx, args.tokenHash);
    if (viewer.error !== undefined) return viewer;
    if (!viewer.canStart) return { error: "start_not_allowed" } as const;
    const contact = await resolveDirectoryContact(ctx, viewer.userId, args);
    if (contact.error !== undefined) return contact;
    if (!await canDirectMessageInCommunity(ctx, viewer.userId, contact.targetId, contact.communityId)) {
      return { error: "message_not_allowed" } as const;
    }
    const conversation = await findDirectConversationByUsers(ctx, viewer.userId, contact.targetId);
    const open = conversation && await requireDirectConversationSendAccess({ ctx, conversation, viewerUserId: viewer.userId })
      .then(() => true, error => { if (sendRefusal(error, "message_not_allowed")) return false; throw error; });
    return { data: { conversation_id: open ? String(conversation._id) : null } };
  },
});

// Only this sends, and only it can begin a conversation: the conversation and
// its first message are one transaction.
export const startFromMacInboxInternal = internalMutation({
  args: { tokenHash: v.string(), ...contactArgs, text: v.string(), approvalId: v.string(), clientMessageId: v.string() },
  handler: async (ctx, args) => {
    const viewer = await resolveViewer(ctx, args.tokenHash);
    if (viewer.error !== undefined) return viewer;
    if (!viewer.canStart) return { error: "start_not_allowed" } as const;
    const text = messageText(args.text);
    if (typeof text !== "string") return text;

    // As with a reply, a message that already landed is returned as it is. The
    // sign-in it named may have ended since; it only says which app's ID for
    // the recipient to compare.
    const sent = await findSent(ctx, viewer.userId, args.clientMessageId);
    if (sent) {
      const session = await ownDirectorySession(ctx, viewer.userId, args.directoryId);
      if (!session) return { error: "directory_unavailable" } as const;
      const peer = (await ctx.db.query("dmParticipants")
        .withIndex("by_conversation", q => q.eq("conversationId", sent.conversationId)).collect())
        .find(row => row.userId && row.userId !== viewer.userId);
      const message = macMessage(sent, viewer.userId);
      if (!peer?.userId || await pairwiseMemberId(session.appId, peer.userId) !== args.pairwiseUserId ||
          message.text !== text || message.has_files || message.via_ai) return { error: "idempotency_key_conflict" } as const;
      return { data: { conversation_id: String(sent.conversationId), message } };
    }
    if (args.approvalId !== viewer.approvalId) return { error: "approval_changed" } as const;
    const contact = await resolveDirectoryContact(ctx, viewer.userId, args);
    if (contact.error !== undefined) return contact;
    const { targetId, communityId } = contact;
    const target = await ctx.db.get(targetId);
    if (!target || !await canDirectMessageInCommunity(ctx, viewer.userId, targetId, communityId)) {
      return { error: "message_not_allowed" } as const;
    }
    try {
      await sendDirectMessageToTargetForUser(ctx, viewer.userId, target, { communityId, text, clientMessageId: args.clientMessageId });
    } catch (error) {
      // No conversation or message is written before either refusal.
      const refusal = sendRefusal(error, "message_not_allowed");
      if (!refusal) throw error;
      return refusal;
    }
    const message = await findSent(ctx, viewer.userId, args.clientMessageId);
    if (!message) throw new Error("dm_message_create_failed");
    return { data: { conversation_id: String(message.conversationId), message: macMessage(message, viewer.userId) } };
  },
});
