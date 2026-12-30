// One offer per plan. The provider owns the money. Webhooks only request a
// new read. A complete scan is required before retiring missing purchases.
import { v } from "convex/values";
import { Webhook } from "standardwebhooks";
import { communityIsActive } from "../shared/communityLifecycle";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { action, httpAction, internalAction, internalMutation, internalQuery, mutation, type MutationCtx, type QueryCtx } from "./_generated/server";
import { resolveUserIdForAuthenticatedRequest } from "./authActor";
import { applyAppGrants } from "./communityAppSales";
import { verifiedUserIdForEmail } from "./communityCheckoutBuyer";
import { resolveCommunityEntryPolicy } from "./communityCore";
import { saveTier } from "./communityTiers";
import { readOfferPage, verifyOffer, whopEnvironment, type Page, type Offer } from "./externalOffers";
import { decryptStoredSecret, encryptSecret } from "./secretCrypto";
import { getStripeClient, readStripeExpectsLiveMode } from "./stripeCore";

type Source = Doc<"communityBillingSources">;
const ownerArgs = { communityId: v.id("communities"), authSubject: v.optional(v.string()) };
const offerArgs = { provider: v.union(v.literal("stripe"), v.literal("whop")), offer: v.string() };
const planArgs = { name: v.string(), grants: v.array(v.string()), podChannelIds: v.array(v.id("communityChannels")) };
const sourceArgs = { id: v.id("communityBillingSources"), revision: v.number() };
const unavailable = "external_source_unavailable";
const minute = 60_000;

// Keep the deployment binding with the encrypted key, including on rotation.
// Restoring a database in another environment must not send its credentials.
async function credentials(source: Source) {
  const saved = JSON.parse(await decryptStoredSecret(source));
  if (source.provider === "whop" && (!saved.whopEnvironment || saved.whopEnvironment !== whopEnvironment())) {
    throw new Error(unavailable);
  }
  return saved;
}

async function owner(ctx: QueryCtx, args: { communityId: Id<"communities">; authSubject?: string }) {
  const user = await resolveUserIdForAuthenticatedRequest({ ctx, authSubject: args.authSubject ?? null });
  const community = await ctx.db.get(args.communityId);
  if (!community || !communityIsActive(community) || community.ownerId !== user) throw new Error(unavailable);
  return user;
}

async function bound(ctx: QueryCtx, source: Source) {
  const community = await ctx.db.get(source.communityId);
  const tier = await ctx.db.query("communityTiers").withIndex("by_community_key",
    q => q.eq("communityId", source.communityId).eq("key", source.tierKey)).unique();
  return community && communityIsActive(community) && community.ownerId === source.ownerId &&
    community.paidJoinsClosed && !community.exclusiveCheckout &&
    resolveCommunityEntryPolicy(community) !== "approval" && tier && !tier.archivedAt && tier.externalSourceId === source._id ? tier : null;
}

export const checkOwner = internalQuery({
  args: ownerArgs,
  handler: owner,
});

export const connect = action({
  args: { ...ownerArgs, ...offerArgs, ...planArgs, key: v.string(), webhook: v.optional(v.string()),
    replace: v.optional(v.id("communityBillingSources")), closePaidJoins: v.literal(true) },
  handler: async (ctx, args): Promise<void> => {
    const { key, webhook, replace, communityId, authSubject, name, grants, podChannelIds } = args;
    await ctx.runQuery(internal.externalBilling.checkOwner, { communityId, authSubject });
    let offer: Offer;
    try {
      if (webhook !== undefined && (webhook.length < 16 || webhook.length > 512 || /\s/.test(webhook) ||
        !webhook.startsWith(args.provider === "stripe" ? "whsec_" : "ws_"))) throw new Error();
      offer = await verifyOffer(args.provider, args.offer.trim(), key);
      await readOfferPage(offer, key);
    } catch { throw new Error("external_offer_unverified"); }
    const encrypted = await encryptSecret(JSON.stringify({
      key, webhook, ...(offer.provider === "whop" && { whopEnvironment: whopEnvironment() }),
    }));
    await ctx.runMutation(internal.externalBilling.install, {
      ...offer, ...encrypted, hasWebhook: Boolean(webhook), replace, communityId, authSubject, name, grants, podChannelIds,
    });
  },
});

async function schedule(ctx: MutationCtx, id: Source["_id"], revision: number) {
  await ctx.scheduler.runAfter(0, internal.externalBilling.sync, { id, revision });
}

export const install = internalMutation({
  args: { ...ownerArgs, ...offerArgs, ...planArgs, seller: v.string(), replace: v.optional(v.id("communityBillingSources")),
    encryptedSecretHex: v.string(), secretIvHex: v.string(), secretVersion: v.number(), hasWebhook: v.boolean() },
  handler: async (ctx, args) => {
    const ownerId = await owner(ctx, args);
    const { communityId, authSubject, provider, offer, seller, name, grants, podChannelIds,
      encryptedSecretHex, secretIvHex, secretVersion, hasWebhook } = args;
    const prior = await ctx.db.query("communityBillingSources").withIndex("by_offer",
      q => q.eq("communityId", communityId).eq("provider", provider).eq("offer", offer))
      .filter(q => q.or(q.eq(q.field("disconnectedAt"), undefined), q.eq(q.field("sweeping"), true))).unique();
    if (provider === "stripe" && await ctx.db.query("communityPricePoints").withIndex("by_provider_price",
      q => q.eq("providerPriceId", offer)).first()) throw new Error("external_offer_in_use");
    const revision = (prior?.revision ?? 0) + 1;
    const credentials = { encryptedSecretHex, secretIvHex, secretVersion, hasWebhook, revision, nextAt: Date.now() + 3 * minute };
    if (args.replace) {
      if (!prior || prior._id !== args.replace || prior.disconnectedAt || prior.seller !== seller ||
          !await bound(ctx, prior)) throw new Error(unavailable);
      await ctx.db.patch(prior._id, { ...credentials, cursor: undefined, scanRevision: undefined, sweeping: undefined });
      return schedule(ctx, prior._id, revision);
    }
    if (prior) throw new Error("external_offer_in_use");
    const id = await ctx.db.insert("communityBillingSources", { ...credentials, communityId, ownerId, provider, offer, seller, tierKey: "" });
    const plan = await saveTier(ctx, { communityId, authSubject, name, grants, podChannelIds, closePaidJoins: true }, id);
    await ctx.db.patch(id, { tierKey: plan.key });
    await schedule(ctx, id, revision);
  },
});

async function wake(ctx: MutationCtx, source: Source, hook = false) {
  const now = Date.now();
  if (source.disconnectedAt) return;
  if (hook && source.lastHookAt && now - source.lastHookAt < 15_000) {
    await ctx.db.patch(source._id, { nextAt: Math.min(source.nextAt, now + minute), refreshAgain: true });
    return;
  }
  const event = hook ? { lastHookAt: now } : {};
  if (source.scanRevision !== undefined && source.nextAt > now) {
    await ctx.db.patch(source._id, { ...event, refreshAgain: true });
    return;
  }
  const revision = source.revision + 1;
  await ctx.db.patch(source._id, { ...event, revision, nextAt: now + 3 * minute });
  await schedule(ctx, source._id, revision);
}

export const manage = mutation({
  args: { ...ownerArgs, id: sourceArgs.id, operation: v.union(v.literal("refresh"), v.literal("disconnect")) },
  handler: async (ctx, args) => {
    await owner(ctx, args);
    const source = await ctx.db.get(args.id);
    if (!source || source.communityId !== args.communityId || source.disconnectedAt) throw new Error(unavailable);
    if (args.operation === "refresh") {
      if (!await bound(ctx, source)) throw new Error(unavailable);
      return wake(ctx, source);
    }
    const now = Date.now();
    const tier = await ctx.db.query("communityTiers").withIndex("by_community_key",
      q => q.eq("communityId", source.communityId).eq("key", source.tierKey)).unique();
    if (tier?.externalSourceId !== args.id) throw new Error(unavailable);
    await ctx.db.patch(tier._id, { archivedAt: now, updatedAt: now });
    const revision = source.revision + 1;
    await ctx.db.patch(args.id, { revision, encryptedSecretHex: "", secretIvHex: "", hasWebhook: false,
      disconnectedAt: now, sweeping: true, nextAt: now + 3 * minute, cursor: undefined });
    await schedule(ctx, args.id, revision);
  },
});

// A scheduled job can be lost or time out. The due index also serves as a
// lease. Advancing the revision invalidates every outstanding page response.
export const due = internalMutation({
  args: {},
  handler: async ctx => {
    const now = Date.now();
    const rows = await ctx.db.query("communityBillingSources").withIndex("by_due", q => q.lte("nextAt", now)).take(25);
    for (const row of rows) {
      const revision = row.revision + 1;
      await ctx.db.patch(row._id, { revision, nextAt: now + 3 * minute });
      await schedule(ctx, row._id, revision);
    }
  },
});

export const readSource = internalQuery({
  args: { id: v.string() },
  handler: async (ctx, args) => {
    const id = ctx.db.normalizeId("communityBillingSources", args.id);
    const source = id && await ctx.db.get(id);
    return source && (source.disconnectedAt || await bound(ctx, source)) ? source : null;
  },
});

export const sync = internalAction({
  args: sourceArgs,
  handler: async (ctx, args): Promise<void> => {
    const source: Source | null = await ctx.runQuery(internal.externalBilling.readSource, { id: args.id });
    if (!source || source.revision !== args.revision) return;
    try {
      let page: Page | undefined;
      // A continued sweep can revoke access without fetching another page.
      // An explicit disconnect erases its key and still needs to finish cleanup.
      if (source.sweeping && !source.disconnectedAt && source.provider === "whop") await credentials(source);
      if (!source.sweeping) {
        const { key } = await credentials(source);
        const offer = await verifyOffer(source.provider, source.offer, key);
        if (offer.seller !== source.seller) throw new Error(unavailable);
        page = await readOfferPage(offer, key, source.cursor);
      }
      await ctx.runMutation(internal.externalBilling.applyPage, { ...args, page });
    } catch {
      await ctx.runMutation(internal.externalBilling.failed, args);
    }
  },
});

export const failed = internalMutation({
  args: sourceArgs,
  handler: async (ctx, args) => {
    const source = await ctx.db.get(args.id);
    if (source?.revision !== args.revision) return;
    const now = Date.now();
    await ctx.db.patch(args.id, { lastErrorAt: now, nextAt: now + 5 * minute,
      revision: args.revision + 1, cursor: undefined, scanRevision: undefined, sweeping: source.disconnectedAt ? true : undefined });
  },
});

export const applyPage = internalMutation({
  args: { ...sourceArgs, page: v.optional(v.object({
    purchases: v.array(v.object({ id: v.string(), buyer: v.string(), email: v.string() })), next: v.optional(v.string()),
  })) },
  handler: async (ctx, { id, revision, page }) => {
    const source = await ctx.db.get(id);
    if (!source || source.revision !== revision || Boolean(source.sweeping) === Boolean(page) ||
      (!source.disconnectedAt && !await bound(ctx, source))) return;
    const appId = "sync:" + id;
    const { communityId, tierKey } = source;
    const now = Date.now();
    const changed = new Set<Id<"users">>();
    // The first page's revision identifies this entire scan, even on retries
    // within the same millisecond or after replacing credentials mid-page.
    const scanRevision = source.scanRevision ?? revision;
    for (const purchase of page?.purchases ?? []) {
      const prior = await ctx.db.query("communityAppGrants").withIndex("by_purchase",
        q => q.eq("appId", appId).eq("externalRef", purchase.id)).unique();
      if (prior && (prior.sourceBuyer !== purchase.buyer || (!prior.userId && prior.email !== purchase.email))) continue;
      const email = prior?.email ?? purchase.email;
      const userId = prior?.userId ?? await verifiedUserIdForEmail(ctx, email);
      const fields = { sourceSeenRevision: scanRevision, active: true, ...(userId && { userId }), updatedAt: now, endedAt: undefined };
      if (prior) await ctx.db.patch(prior._id, fields);
      else await ctx.db.insert("communityAppGrants", { ...fields, appId, communityId, email, tierKey,
        externalRef: purchase.id, sourceBuyer: purchase.buyer, createdAt: now });
      if (userId && (!prior?.active || !prior.userId)) changed.add(userId);
    }
    let sweeping = false;
    if (!page?.next) {
      const absent = await ctx.db.query("communityAppGrants").withIndex("by_source_seen", q => {
        const active = q.eq("appId", appId).eq("active", true);
        return source.disconnectedAt ? active : active.lt("sourceSeenRevision", scanRevision);
      }).take(10);
      for (const row of absent) {
        await ctx.db.patch(row._id, { active: false, endedAt: now, updatedAt: now });
        if (row.userId) changed.add(row.userId);
      }
      sweeping = absent.length === 10;
    }
    for (const userId of changed) await applyAppGrants(ctx, communityId, userId, now);
    const continuing = Boolean(page?.next || sweeping);
    const repeat = !source.disconnectedAt && source.refreshAgain;
    await ctx.db.patch(id, {
      revision: revision + 1, cursor: page?.next, sweeping, scanRevision: continuing ? scanRevision : undefined,
      nextAt: continuing || repeat ? now + 3 * minute : source.disconnectedAt ? Number.MAX_SAFE_INTEGER : now + 30 * minute,
      ...(!continuing && { lastSuccessAt: now, lastErrorAt: undefined, refreshAgain: undefined }),
    });
    if (continuing || repeat) await schedule(ctx, id, revision + 1);
  },
});

export const verifiedHook = internalMutation({
  args: sourceArgs,
  handler: async (ctx, { id, revision }) => {
    const source = await ctx.db.get(id);
    if (source?.revision === revision && source.hasWebhook) await wake(ctx, source, true);
  },
});

export const externalWebhook = httpAction(async (ctx, request) => {
  const id = new URL(request.url).pathname.slice("/billing/external/".length);
  const source: Source | null = await ctx.runQuery(internal.externalBilling.readSource, { id });
  if (!source?.hasWebhook || source.disconnectedAt) return new Response(null, { status: 404 });
  try {
    const raw = await request.text();
    if (raw.length > 1_000_000) throw new Error();
    const { webhook } = await credentials(source);
    const header = (key: string) => request.headers.get(key) ?? "";
    if (source.provider === "stripe") {
      const event = await getStripeClient().webhooks.constructEventAsync(raw, header("stripe-signature"), webhook);
      if (event.account || event.livemode !== readStripeExpectsLiveMode()) throw new Error();
    } else {
      const event = new Webhook(webhook, { format: "raw" }).verify(raw, {
        "webhook-id": header("webhook-id"), "webhook-timestamp": header("webhook-timestamp"),
        "webhook-signature": header("webhook-signature"),
      }) as { account_id: string; api_version: string; id: string };
      if (event.account_id !== source.seller || event.api_version !== "v1" || event.id !== header("webhook-id")) throw new Error();
    }
  } catch { return new Response(null, { status: 400 }); }
  await ctx.runMutation(internal.externalBilling.verifiedHook, { id: source._id, revision: source.revision });
  return new Response(null, { status: 204 });
});
