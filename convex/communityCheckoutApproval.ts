import { v, type Infer } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import { type MutationCtx, action, internalAction, internalMutation, internalQuery, type QueryCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import { communityIsActive } from "../shared/communityLifecycle";
import { sha256Hex, verifiedUserIdForEmail } from "./communityCheckoutBuyer";
import { communitySubscriptionBlocksCheckout } from "./communitySubscriptionLifecycle";
import { getActiveCommunityBlock, getUniqueCommunityMembershipByPair, hasActiveAppGrant, resolveCommunityEntryPolicy, type CommunityLike } from "./communityCore";
import { getStripeClient, readStripeExpectsLiveMode } from "./stripeCore";

// Only a community whose owner explicitly selected an exclusive checkout app
// uses this path. An approval can be issued before signup. Only the uniquely
// verified owner of that address can consume it, once, at the agreed price.
type Community = Doc<"communities">;
type User = Id<"users">;
const receiptFields = { sessionId: v.string(), account: v.string(), providerId: v.string() };
type Receipt = { sessionId: string; providerId: string; account: string };
const priorReceiptValidator = v.union(v.object(receiptFields), v.object({
  sessionId: v.string(), providerId: v.string(), account: v.null(), communityId: v.id("communities"),
  pricePointId: v.id("communityPricePoints"), price: v.string(), owner: v.id("users"), period: v.string(),
}));
type PriorReceipt = Infer<typeof priorReceiptValidator>;

// The approval API never returns the Stripe URL. Only the authenticated
// native buyer can resume an open session after passing the join checks.
export async function inspectCheckout(receipt: PriorReceipt) {
  const sessions = getStripeClient().checkout.sessions;
  const session = receipt.account === null ? await sessions.retrieve(receipt.providerId)
    : await sessions.retrieve(receipt.providerId, {}, { stripeAccount: receipt.account });
  if (session.id !== receipt.providerId || session.mode !== "subscription" || session.livemode !== readStripeExpectsLiveMode() ||
      session.client_reference_id !== receipt.sessionId ||
      session.metadata?.local_session_id !== receipt.sessionId || session.subscription ||
      session.payment_status !== "unpaid") return null;
  if (receipt.account === null && (session.metadata.community_id !== receipt.communityId ||
      session.metadata.community_price_point_id !== receipt.pricePointId ||
      session.metadata.billing_period !== receipt.period)) return null;
  if (session.status === "expired") return { status: "expired" as const };
  if (session.status === "open" && session.url && new URL(session.url).origin === "https://checkout.stripe.com")
    return { status: "open" as const, url: session.url };
  return null;
}

// Older checkouts can still be pending locally after Stripe closed them.
// Review is read-only. Only the owner starting a private plan can reconcile
// an exact match, without canceling or modifying anything at Stripe.
const ownerFields = { communityId: v.id("communities"), ownerId: v.id("users") };
async function requireOwner(ctx: QueryCtx, args: { communityId: Id<"communities">; ownerId: User }) {
  const community = await ctx.db.get(args.communityId);
  if (!community || !communityIsActive(community) || community.ownerId !== args.ownerId ||
      community.exclusiveCheckout || resolveCommunityEntryPolicy(community) === "approval")
    throw new Error("community_checkout_app_unavailable");
}

function unresolvedJoin(row: Doc<"checkoutSessions">) {
  return row.mode === "community_join" && row.status === "pending" && !row.communityHold && row.membershipGrantedAt === undefined &&
    !row.providerSubscriptionId && !row.communitySubscriptionStatus;
}

function unpaidReceipt(row: Doc<"checkoutSessions">): Receipt | null {
  if (!unresolvedJoin(row) || !row.providerAccountId || !row.providerCheckoutSessionId) return null;
  return { sessionId: row.sessionId, providerId: row.providerCheckoutSessionId, account: row.providerAccountId };
}

// Prior to the August 2026 Connect cutover, Stripe hosted destination-charge
// sessions on the platform. Only these historical joins can use a platform
// lookup, never a modern session missing its account or a failed Connect read.
async function priorReceipt(ctx: QueryCtx, row: Doc<"checkoutSessions">): Promise<PriorReceipt | null> {
  if (row.providerAccountId !== undefined) return unpaidReceipt(row);
  if (!unresolvedJoin(row) || row.provider !== "stripe" || row.createdAt >= Date.UTC(2026, 7, 1) ||
      !row.ownerUserId || !row.communityId || !row.providerCheckoutSessionId || !row.pricePointId ||
      !row.providerPriceId || !row.billingPeriod) return null;
  const price = await ctx.db.get(row.pricePointId);
  if (!price || price.communityId !== row.communityId || price.providerAccountId !== undefined ||
      price.providerPriceId !== row.providerPriceId || price.billingPeriod !== row.billingPeriod ||
      price.currency !== row.currency || price.amountBaseUnits !== row.amountBaseUnits) return null;
  return { sessionId: row.sessionId, providerId: row.providerCheckoutSessionId, account: null, communityId: row.communityId,
    pricePointId: price._id, price: row.providerPriceId, owner: row.ownerUserId, period: row.billingPeriod };
}

export const priorSessions = internalQuery({
  args: ownerFields,
  handler: async (ctx, args) => {
    await requireOwner(ctx, args);
    const pending = await ctx.db.query("checkoutSessions").withIndex("by_community_status",
      q => q.eq("communityId", args.communityId).eq("status", "pending")).filter(q => q.eq(q.field("mode"), "community_join")).take(11);
    return Promise.all(pending.map(row => priorReceipt(ctx, row)));
  },
});

export const reviewPrior = internalAction({
  args: ownerFields,
  handler: async (ctx, args): Promise<{ checked: number; expired: PriorReceipt[]; open: number; unresolved: number }> => {
    const rows: (PriorReceipt | null)[] = await ctx.runQuery(internal.communityCheckoutApproval.priorSessions, args);
    const expired: PriorReceipt[] = [];
    let open = 0;
    for (const row of rows.slice(0, 10)) {
      if (!row) continue;
      const check = await inspectCheckout(row).catch(() => null);
      if (check?.status === "expired") expired.push(row);
      else if (check?.status === "open") open++;
    }
    return { checked: Math.min(rows.length, 10), expired, open, unresolved: rows.length - expired.length - open };
  },
});

export const reconcileVerified = internalMutation({
  args: { ...ownerFields, externalAppId: v.optional(v.string()), providerSetup: v.optional(v.boolean()), expired: v.array(priorReceiptValidator) },
  handler: async (ctx, args) => {
    await requireOwner(ctx, args);
    const community = await ctx.db.get(args.communityId);
    if (!community || (!args.providerSetup && !(args.externalAppId ? await serverApp(ctx, community, args.externalAppId) : await setupApp(ctx, community))))
      throw new Error("community_checkout_app_unavailable");
    for (const proof of args.expired) {
      const row = await ctx.db.query("checkoutSessions").withIndex("by_sessionId", q => q.eq("sessionId", proof.sessionId)).unique();
      if (!row || row.communityId !== args.communityId) continue;
      const current = await priorReceipt(ctx, row);
      if (!current || current.account !== proof.account || current.providerId !== proof.providerId) continue;
      if (proof.account === null && (current.account !== null || current.owner !== proof.owner ||
          current.communityId !== proof.communityId || current.period !== proof.period ||
          current.pricePointId !== proof.pricePointId || current.price !== proof.price)) continue;
      await ctx.db.patch(row._id, { status: "expired", updatedAt: Date.now() });
    }
  },
});

export const reconcilePrior = action({
  args: { communityId: v.id("communities"), authSubject: v.optional(v.string()), externalAppId: v.optional(v.string()), providerSetup: v.optional(v.boolean()) },
  handler: async (ctx, { communityId, authSubject, externalAppId, providerSetup }): Promise<void> => {
    const actor = await ctx.runQuery(internal.authActor.resolveAuthenticatedActorInternal, { authSubject });
    const args = { communityId, ownerId: actor.dbUserId };
    const review = await ctx.runAction(internal.communityCheckoutApproval.reviewPrior, args);
    if (review.expired.length)
      await ctx.runMutation(internal.communityCheckoutApproval.reconcileVerified, { ...args, externalAppId, providerSetup, expired: review.expired });
  },
});

// Deployment opt-in is only for initial setup. Removing the switch later
// must never reopen the old door or interrupt the existing purchase checks.
export async function setupApp(ctx: QueryCtx, community: CommunityLike) {
  const appId = process.env.PRIVATE_CHECKOUT_APP_ID?.trim();
  if (!appId || community.exclusiveCheckout || community.paidJoinsClosed || community.mixedCheckout) return null;
  return appFor(ctx, community, appId);
}

async function appFor(ctx: QueryCtx, community: CommunityLike, appId = community.exclusiveCheckout?.appId) {
  if (!appId || community.paidJoinsClosed || !communityIsActive(community) || resolveCommunityEntryPolicy(community) !== "paid_subscription") return null;
  const app = await ctx.db.query("connectedApps").withIndex("by_appId", q => q.eq("appId", appId)).unique();
  if (!app || app.revokedAt !== undefined || app.communityId !== community._id ||
      app.clientKind === "public" || !app.secretHash || !app.appUrl || !app.webhookUrl || !app.signingSecret) return null;
  return app;
}

async function privatePlan(ctx: QueryCtx, community: Community) {
  const gate = community.exclusiveCheckout;
  if (!gate) return null;
  const plan = await ctx.db.query("communityTiers").withIndex("by_community_key",
    q => q.eq("communityId", community._id).eq("key", gate.tierKey)).unique();
  if (!plan || plan.archivedAt || !plan.grants.length || !plan.podChannelIds?.length) return null;
  for (const channelId of plan.podChannelIds) {
    const room = await ctx.db.get(channelId);
    if (!room || room.communityId !== community._id || room.accessMode !== "restricted" || room.status !== "active" ||
        !(await ctx.db.query("communityPods").withIndex("by_community_channel",
          q => q.eq("communityId", community._id).eq("channelId", channelId)).first())) return null;
  }
  return plan;
}

async function approvalFor(ctx: QueryCtx, communityId: Id<"communities">, email: string) {
  const buyerHash = await sha256Hex(communityId + ":" + email);
  const existing = await ctx.db.query("communityCheckoutApprovals").withIndex("by_buyer",
    q => q.eq("communityId", communityId).eq("buyerHash", buyerHash)).unique();
  return { buyerHash, existing };
}

async function billingHeld(ctx: QueryCtx, communityId: Id<"communities">, userId: User) {
  const subscriptions = await ctx.db.query("communitySubscriptions").withIndex("by_community_user",
    q => q.eq("communityId", communityId).eq("userId", userId)).collect();
  return subscriptions.some(communitySubscriptionBlocksCheckout) || await hasActiveAppGrant(ctx, communityId, userId);
}

// An email change cannot turn a pending session for this signed-in account
// into a second checkout. A paid guest purchase is held at opt-in too.
async function otherPending(ctx: QueryCtx, community: Community, userId: User, sessionId?: string) {
  return ctx.db.query("checkoutSessions").withIndex("by_owner_status",
    q => q.eq("ownerUserId", userId).eq("status", "pending"))
    .filter(q => q.and(q.eq(q.field("communityId"), community._id), q.neq(q.field("sessionId"), sessionId))).first();
}

async function pendingReceipt(ctx: QueryCtx, community: Community, approval: Doc<"communityCheckoutApprovals">, userId: User) {
  if (!approval.sessionId) return null;
  const row = await ctx.db.query("checkoutSessions").withIndex("by_sessionId", q => q.eq("sessionId", approval.sessionId!)).unique();
  if (!row || row.communityId !== community._id || row.ownerUserId !== userId || row.pricePointId !== approval.pricePointId) return null;
  return unpaidReceipt(row);
}

// External plans use the connected server's credential. They need neither
// Stripe onboarding nor the native approval setup variable.
export function isServerApp(app: Doc<"connectedApps">) {
  return app.clientKind !== "public" && app.revokedAt === undefined && Boolean(app.secretHash);
}

export async function serverApp(ctx: QueryCtx, community: CommunityLike, appId: string) {
  if (!communityIsActive(community) || community.exclusiveCheckout || community.pendingLaunchMonthlyCents != null ||
      resolveCommunityEntryPolicy(community) === "approval") return null;
  const app = await ctx.db.query("connectedApps").withIndex("by_appId", q => q.eq("appId", appId)).unique();
  return app && app.communityId === community._id && isServerApp(app) ? app : null;
}

export async function externalPod(ctx: QueryCtx, communityId: Community["_id"], channels?: Id<"communityChannels">[]) {
  if (channels?.length !== 1) return null;
  const room = await ctx.db.get(channels[0]);
  if (!room || room.communityId !== communityId || room.status !== "active" || room.accessMode !== "restricted") return null;
  const pod = await ctx.db.query("communityPods").withIndex("by_community_channel",
    q => q.eq("communityId", communityId).eq("channelId", room._id)).unique();
  return pod && pod.visibility === "hidden" && pod.priceAmountBaseUnits === undefined ? room : null;
}

export async function hasUnresolvedJoins(ctx: QueryCtx, id: Community["_id"]) {
  const pending = await ctx.db.query("checkoutSessions").withIndex("by_join_settlement",
    q => q.eq("communityId", id).eq("mode", "community_join").eq("status", "pending")).first();
  if (pending) return true;
  return Boolean(await ctx.db.query("checkoutSessions").withIndex("by_join_settlement",
    q => q.eq("communityId", id).eq("mode", "community_join").eq("status", "complete").eq("membershipGrantedAt", undefined))
    .filter(q => q.neq(q.field("communityHold"), "refunded")).first());
}

// An incomplete import cannot prove the buyer doesn't already own a seat.
export async function mixedCheckPending(ctx: QueryCtx, communityId: Community["_id"], userId?: User) {
  const unready = await ctx.db.query("communityBillingSources").withIndex("by_offer", q => q.eq("communityId", communityId))
    .filter(q => q.and(q.eq(q.field("disconnectedAt"), undefined),
      q.or(q.eq(q.field("lastSuccessAt"), undefined), q.neq(q.field("lastErrorAt"), undefined)))).first();
  if (unready) return true;
  if (!userId) return false;
  return Boolean(await ctx.db.query("checkoutSessions").withIndex("by_owner_status",
    q => q.eq("ownerUserId", userId).eq("status", "complete"))
    .filter(q => q.and(q.eq(q.field("communityId"), communityId), q.eq(q.field("mode"), "community_join"),
      q.eq(q.field("membershipGrantedAt"), undefined), q.neq(q.field("communityHold"), "refunded"))).first());
}

// Mixed communities can have a legitimate open Connect checkout. Only its
// verified purchaser can resume it, and only for exactly the same price.
async function mixedPending(ctx: MutationCtx, community: Community, userId: User, expired?: Receipt) {
  const row = await otherPending(ctx, community, userId);
  if (!row) return null;
  const receipt = unpaidReceipt(row);
  if (!receipt) return "pending" as const;
  if (!expired) return { receipt, pricePointId: row.pricePointId };
  if (receipt.sessionId !== expired.sessionId || receipt.account !== expired.account ||
      receipt.providerId !== expired.providerId) return "pending" as const;
  await ctx.db.patch(row._id, { status: "expired", updatedAt: Date.now() });
  return await otherPending(ctx, community, userId) ? "pending" as const : null;
}

export const mixedSession = internalMutation({
  args: { communityId: v.id("communities"), userId: v.id("users"), pricePointId: v.id("communityPricePoints"),
    expired: v.optional(v.object(receiptFields)) },
  handler: async (ctx, args) => {
    const community = await ctx.db.get(args.communityId);
    if (!community?.mixedCheckout) throw new Error("community_checkout_unavailable");
    const pending = await mixedPending(ctx, community, args.userId, args.expired);
    if (pending === "pending") throw new Error("community_checkout_unavailable");
    return pending && { ...pending.receipt, samePlan: pending.pricePointId === args.pricePointId };
  },
});

const externalTerms = v.object({ tier: v.string(), grants: v.array(v.string()), pod: v.string() });

async function checkExternal(ctx: MutationCtx, community: Community, args: {
  appId: string; secretHash: string; email: string; external?: Infer<typeof externalTerms>; allowNative?: boolean; expired?: Receipt;
}) {
  // Existing app clients (including Builder) never consented to concurrent native sales.
  if (!community.paidJoinsClosed && !(community.mixedCheckout && (!args.external || args.allowNative))) return "unavailable";
  const app = await serverApp(ctx, community, args.appId);
  if (!app || app.secretHash !== args.secretHash) return "unavailable";
  const terms = args.external;
  const plans = await ctx.db.query("communityTiers").withIndex("by_community_key",
    q => q.eq("communityId", community._id)).collect();
  const plan = plans.find(p => p.externalAppId === args.appId && !p.archivedAt && (!terms || p.key === terms.tier));
  if (!plan) return "unavailable";
  if (terms) {
    const pod = await externalPod(ctx, community._id, plan.podChannelIds);
    if (!pod || pod.slug !== terms.pod || !plan.grants.length ||
        JSON.stringify([...terms.grants].sort()) !== JSON.stringify([...plan.grants].sort())) return "unavailable";
    const price = await ctx.db.query("communityPricePoints").withIndex("by_community_current",
      q => q.eq("communityId", community._id).eq("isCurrent", true)).filter(q => q.eq(q.field("tierKey"), plan.key)).first();
    if (price) return "unavailable";
  }
  if (community.paidJoinsClosed && await hasUnresolvedJoins(ctx, community._id)) return "pending";
  const users = await ctx.db.query("users").withIndex("by_normalizedEmail", q => q.eq("normalizedEmail", args.email)).take(2);
  if (users.length && (users.length !== 1 || typeof users[0].emailVerifiedAt !== "number")) return "unavailable";
  // An unattached purchase, or a purchase bound before a change of email,
  // also prevents selling twice. Never identify the buyer to the caller.
  if (await ctx.db.query("communityAppGrants").withIndex("by_email", q => q.eq("email", args.email))
      .filter(q => q.and(q.eq(q.field("communityId"), community._id), q.eq(q.field("active"), true))).first()) return "held";
  const userId = users[0]?._id;
  if (community.mixedCheckout && await mixedCheckPending(ctx, community._id, userId)) return "pending";
  if (userId) {
    if (community.mixedCheckout) {
      const pending = await mixedPending(ctx, community, userId, args.expired);
      if (pending) return pending === "pending" ? pending : pending.receipt;
    }
    const pair = { ctx, communityId: community._id, userId };
    const membership = await getUniqueCommunityMembershipByPair(pair);
    if (userId === community.ownerId || (membership && !["active", "lapsed"].includes(membership.state)) ||
        await getActiveCommunityBlock(pair) || await billingHeld(ctx, community._id, userId)) return "held";
  }
  return "clear";
}

// Called by the authenticated app both before it sells directly and when it
// hands a verified new buyer to Polynet. Never expose accounts or provider ids.
export const check = internalMutation({
  args: {
    communityId: v.id("communities"), appId: v.string(), secretHash: v.string(), email: v.string(),
    external: v.optional(externalTerms), allowNative: v.optional(v.boolean()),
    expired: v.optional(v.object(receiptFields)),
    approve: v.optional(v.object({
      tier: v.string(), amount: v.number(), currency: v.string(), grants: v.array(v.string()), before: v.number(),
    })),
  },
  handler: async (ctx, args) => {
    const now = Date.now();
    const community = await ctx.db.get(args.communityId);
    if (args.external || community?.paidJoinsClosed || community?.mixedCheckout) {
      if (!community || args.approve || (args.expired && !community.mixedCheckout)) return "unavailable";
      return checkExternal(ctx, community, args);
    }
    const app = community && await appFor(ctx, community);
    if (!community || !app || app.appId !== args.appId || app.secretHash !== args.secretHash) return "unavailable";
    const users = await ctx.db.query("users").withIndex("by_normalizedEmail", q => q.eq("normalizedEmail", args.email)).take(2);
    if (users.length && (users.length !== 1 || typeof users[0].emailVerifiedAt !== "number")) return "unavailable";
    const userId = users[0]?._id;
    if (userId && (userId === community.ownerId || await billingHeld(ctx, community._id, userId))) return "held";
    const { buyerHash, existing } = await approvalFor(ctx, community._id, args.email);
    if (userId && await otherPending(ctx, community, userId, existing?.sessionId)) return "pending";
    if (existing?.sessionId) {
      const session = await ctx.db.query("checkoutSessions").withIndex("by_sessionId", q => q.eq("sessionId", existing.sessionId!)).unique();
      // A clock alone cannot prove a Stripe session is no longer payable.
      if (!session || session.communityId !== community._id || !userId || session.ownerUserId !== userId ||
          (session.status === "complete" && !session.providerSubscriptionId))
        return "pending";
      if (session.status === "pending") {
        const receipt = await pendingReceipt(ctx, community, existing, userId);
        if (!receipt) return "pending";
        if (!args.expired) return receipt;
        if (receipt.sessionId !== args.expired.sessionId || receipt.providerId !== args.expired.providerId ||
            receipt.account !== args.expired.account) return "pending";
        await ctx.db.patch(session._id, { status: "expired", updatedAt: now });
      }
      if (session.status === "complete") {
        const settled = await ctx.db.query("communitySubscriptions").withIndex("by_providerSubscriptionId",
          q => q.eq("providerSubscriptionId", session.providerSubscriptionId)).collect();
        if (!settled.some(row => row.communityId === community._id && row.userId === userId &&
          row.providerAccountId === session.providerAccountId && (row.providerCanceled || row.cancelRequestState === "confirmed")))
          return "pending";
      }
    }
    const req = args.approve;
    if (!req) return existing && !existing.sessionId && existing.expiresAt > now ? "pending" : "clear";
    if (req.before <= now || req.before > now + 120_000 || req.tier !== community.exclusiveCheckout?.tierKey) return "unavailable";
    const plan = await privatePlan(ctx, community);
    const prices = (await ctx.db.query("communityPricePoints").withIndex("by_community_current",
      q => q.eq("communityId", community._id).eq("isCurrent", true)).collect())
      .filter(p => p.tierKey === req.tier && p.billingPeriod === "monthly" && !p.archivedAt);
    if (!plan || prices.length !== 1 || prices[0].currency !== req.currency ||
        prices[0].amountBaseUnits !== req.amount || prices[0].currencyDecimals !== 2 ||
        JSON.stringify([...plan.grants].sort()) !== JSON.stringify([...req.grants].sort())) return "unavailable";
    const approval = { communityId: args.communityId, buyerHash, appId: app.appId, pricePointId: prices[0]._id, expiresAt: now + 15 * 60_000 };
    if (existing) await ctx.db.replace(existing._id, approval);
    else await ctx.db.insert("communityCheckoutApprovals", approval);
    return "approved";
  },
});

export async function approvedCheckout(ctx: QueryCtx, community: Community, userId?: User | null, resume = false) {
  if (!userId || !community.exclusiveCheckout) return null;
  const buyer = await ctx.db.get(userId);
  const email = buyer?.normalizedEmail;
  if (!email || await verifiedUserIdForEmail(ctx, email) !== userId) return null;
  const { existing } = await approvalFor(ctx, community._id, email);
  if (!existing || (existing.sessionId ? !resume || !await pendingReceipt(ctx, community, existing, userId) : existing.expiresAt <= Date.now()) ||
      await otherPending(ctx, community, userId, existing.sessionId) ||
      existing.appId !== community.exclusiveCheckout.appId || !await appFor(ctx, community) ||
      await billingHeld(ctx, community._id, userId) || !await privatePlan(ctx, community)) return null;
  const price = await ctx.db.get(existing.pricePointId);
  if (!price?.isCurrent || price.archivedAt || price.communityId !== community._id ||
      price.tierKey !== community.exclusiveCheckout.tierKey || price.billingPeriod !== "monthly") return null;
  return existing;
}

// Early denial avoids even creating a Stripe customer. The authoritative
// check and one-time consumption share the checkout insertion transaction.
export const permitted = internalQuery({
  args: { communityId: v.id("communities"), userId: v.id("users"), pricePointId: v.id("communityPricePoints") },
  handler: async (ctx, args) => {
    const community = await ctx.db.get(args.communityId);
    const approval = community && await approvedCheckout(ctx, community, args.userId, true);
    if (!community || !approval || approval.pricePointId !== args.pricePointId) return null;
    return approval.sessionId ? await pendingReceipt(ctx, community, approval, args.userId) : "new" as const;
  },
});
