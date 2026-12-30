import { communityIsActive } from "../shared/communityLifecycle";
import { isPlanOrPodPrice } from "../shared/communityPricing";
import { heldTiers, planOnlySeat, tiersIncludePod } from "./communityHeldTiers";
import { publicAdmission } from "./communityOffers";
import { externalPlanTerms, externalPod, hasUnresolvedJoins, isServerApp, serverApp, setupApp } from "./communityCheckoutApproval";
import { tierHoldersChanged } from "./communityPlanPods";
import { markCommunityMemberViewCountsStale } from "./communityMemberRecords";
import { markCommunityBillingSummaryStale } from "./communityAnalyticsRollups";
// Tiers and grants (one door, docs/specs/builder-modalities-v0.md, slice 1).
// A membership holds one tier at a time; a tier gives grants, the names a
// connected app reads (for Distribution Engineer: de:connect, de:setter,
// de:cris). Apps never read prices. The base membership is the tier
// "member": its price is the one Settings edits; it gets a communityTiers row
// only once the builder names it or gives it grants. Each named native tier's price
// is a communityPricePoints row carrying the tier's key, so a new amount is a
// new price and members keep the one they joined at.
//
// Grants are worked out when asked, from the membership's own price and its
// pods, never stored apart, so they can't drift from billing.
import { v, type ObjectType } from "convex/values";
import type { Id } from "./_generated/dataModel";
import type { MutationCtx, QueryCtx } from "./_generated/server";
import { internalQuery, mutation, query } from "./_generated/server";
import { resolveUserIdForAuthenticatedRequest } from "./authActor";
import { type CommunityLike, activeAttachedAppGrants, communityMembershipRowIsActive, requireCommunityManager, resolveCommunityEntryPolicy } from "./communityCore";
import { BASE_TIER_KEY } from "./communityHeldTiers";
import { whopEnvironment } from "./externalOffers";

export { BASE_TIER_KEY };
const TIERS_MAX = 10;
const GRANTS_MAX = 10;
const PODS_MAX = 10;
const NAME_MAX = 40;
// Grants the community gives itself: every member holds "community", and a
// pod's members "pod:<slug>". Builders name the rest.
const GRANT_PATTERN = /^[a-z0-9][a-z0-9:_.-]{0,39}$/;

export function normalizeTierGrants(raw: string[]): string[] {
  const grants: string[] = [];
  for (const value of raw) {
    const grant = String(value ?? "").trim().toLowerCase();
    if (!grant) continue;
    if (!GRANT_PATTERN.test(grant) || grant === "community" || grant.startsWith("pod:")) throw new Error("community_tier_grant_invalid");
    if (!grants.includes(grant)) grants.push(grant);
  }
  if (grants.length > GRANTS_MAX) throw new Error("community_tier_grant_invalid");
  return grants;
}

// A plan's pods: live pods of this community, each once.
async function normalizePlanPods(ctx: any, communityId: any, raw: any[]): Promise<any[]> {
  const ids: any[] = [];
  for (const channelId of raw) {
    if (ids.some((id) => String(id) === String(channelId))) continue;
    const room = await ctx.db.get(channelId) as any;
    const pod = room ? await ctx.db.query("communityPods")
      .withIndex("by_community_channel", (q: any) => q.eq("communityId", communityId).eq("channelId", channelId)).first() : null;
    if (!pod || String(room.communityId) !== String(communityId) || room.status !== "active" || room.accessMode !== "restricted") {
      throw new Error("community_tier_pod_invalid");
    }
    ids.push(channelId);
  }
  if (ids.length > PODS_MAX) throw new Error("community_tier_pod_invalid");
  return ids;
}

function tierKeyFor(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32) || "tier";
}

// Every tier the community has had, stopped ones too: keys stay unique for
// good, and a plan is never dropped from the list. A community has few, so
// all are read (the live limit is TIERS_MAX).
async function tierRows(ctx: any, communityId: any) {
  return await ctx.db.query("communityTiers")
    .withIndex("by_community_key", (q: any) => q.eq("communityId", communityId)).collect();
}

async function currentTierPrice(ctx: any, communityId: any, tierKey: string) {
  const rows = await ctx.db.query("communityPricePoints")
    .withIndex("by_community_billingPeriod", (q: any) => q.eq("communityId", communityId).eq("billingPeriod", "monthly")).collect();
  return rows
    .filter((row: any) => row.isCurrent && !row.archivedAt && (tierKey === BASE_TIER_KEY ? !row.tierKey : row.tierKey === tierKey))
    .sort((a: any, b: any) => b.updatedAt - a.updatedAt)[0] ?? null;
}

async function manager(ctx: any, args: { authSubject?: string; communityId: any }) {
  const userId = await resolveUserIdForAuthenticatedRequest({ ctx, authSubject: args.authSubject ?? null });
  const { community } = await requireCommunityManager({ ctx, communityId: args.communityId, userId });
  return { userId, community };
}

async function readCommunityTiers(ctx: any, communityId: any, owner = false) {
  const rows = await tierRows(ctx, communityId);
  const base = rows.find((row: any) => row.key === BASE_TIER_KEY);
  const memberships = await ctx.db.query("communityMemberships")
    .withIndex("by_community", (q: any) => q.eq("communityId", communityId)).take(5000);
  const priceTier = new Map<string, string>();
  const counts = new Map<string, number>();
  // Count an app-only buyer under their app plan, never as a native
  // subscriber. A person can hold independent plans at the same time.
  const externalKeys = new Map<string, Set<string>>();
  if (rows.some((row: any) => row.externalAppId || row.externalSourceId)) {
    for (const sale of await activeAttachedAppGrants(ctx, communityId).take(5000)) {
      const id = String(sale.userId);
      const keys = externalKeys.get(id) ?? new Set<string>();
      keys.add(sale.tierKey);
      externalKeys.set(id, keys);
    }
  }
  for (const membership of memberships) {
    if (!communityMembershipRowIsActive(membership)) continue;
    const keys = externalKeys.get(String(membership.userId)) ?? new Set<string>();
    for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1);
    if (membership.accessSource === "app_grant" && keys.size) continue;
    let key = BASE_TIER_KEY;
    if (membership.pricePointId) {
      const id = String(membership.pricePointId);
      if (!priceTier.has(id)) priceTier.set(id, ((await ctx.db.get(membership.pricePointId)) as any)?.tierKey ?? BASE_TIER_KEY);
      key = priceTier.get(id)!;
    }
    if (!keys.has(key)) counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const tiers = [];
  const all = [
    { key: BASE_TIER_KEY, name: base?.name ?? "Membership", rank: 0, grants: base?.grants ?? [], podChannelIds: base?.podChannelIds ?? [], archivedAt: undefined },
    ...rows.filter((row: any) => row.key !== BASE_TIER_KEY).sort((a: any, b: any) => a.rank - b.rank),
  ];
  for (const tier of all) {
    const price = await currentTierPrice(ctx, communityId, tier.key);
    const source = tier.externalSourceId && await ctx.db.get(tier.externalSourceId);
    tiers.push({
      key: tier.key, name: tier.name, rank: tier.rank, grants: tier.grants,
      ...(tier.externalAppId && { external_app_id: tier.externalAppId }),
      ...(tier.externalSourceId && { external_source: true }),
      ...(source && source.communityId === communityId && source.tierKey === tier.key && {
        sync: { id: source._id, provider: source.provider, offer: source.offer, last_success: source.lastSuccessAt ?? null,
          failed: Boolean(source.lastErrorAt), webhook: source.hasWebhook, disconnected: Boolean(source.disconnectedAt),
          url: owner && process.env.CONVEX_SITE_URL ? process.env.CONVEX_SITE_URL + "/billing/external/" + source._id : null },
      }),
      pod_channel_ids: (tier.podChannelIds ?? []).map(String),
      base: tier.key === BASE_TIER_KEY, archived: Boolean(tier.archivedAt),
      monthly_amount_base_units: price ? price.amountBaseUnits : null,
      currency: price ? price.currency : "usd",
      members: counts.get(tier.key) ?? 0,
    });
  }
  return { tiers };
}

// The first external plan closes native membership sales. Additional plans
// must use the same provider or reporting app. Read the bindings in the
// same transaction as the save so concurrent setup cannot select both.
async function checkoutBinding(ctx: QueryCtx, communityId: Id<"communities">, exclude?: Id<"communityBillingSources">) {
  const app = await ctx.db.query("communityTiers").withIndex("by_community_key", q => q.eq("communityId", communityId))
    .filter(q => q.and(q.neq(q.field("externalAppId"), undefined), q.eq(q.field("archivedAt"), undefined))).first();
  const source = await ctx.db.query("communityBillingSources").withIndex("by_offer", q => q.eq("communityId", communityId))
    .filter(q => q.and(q.neq(q.field("_id"), exclude),
      q.or(q.eq(q.field("disconnectedAt"), undefined), q.eq(q.field("sweeping"), true)))).first();
  return { appId: app?.externalAppId, provider: source?.provider };
}

// The builder's view: every tier, its current monthly price and grants, and
// how many members hold it.
export const listCommunityTiers = query({
  args: { authSubject: v.optional(v.string()), communityId: v.id("communities") },
  handler: async (ctx, args) => {
    const { community, userId } = await manager(ctx, args);
    const app = community.ownerId === userId ? await setupApp(ctx, community) : null;
    const binding = await checkoutBinding(ctx, args.communityId);
    const servers = community.ownerId === userId && !community.exclusiveCheckout && !binding.provider &&
      (community.entryPolicy === "paid_subscription" || community.entryPolicy === "open")
      ? (await ctx.db.query("connectedApps").withIndex("by_community_active",
        q => q.eq("communityId", args.communityId).eq("revokedAt", undefined)).collect()).filter(a => isServerApp(a) && (!binding.appId || binding.appId === a.appId)) : [];
    return {
      ...await readCommunityTiers(ctx, args.communityId, community.ownerId === userId),
      ...(community.ownerId === userId && !community.exclusiveCheckout && !binding.appId &&
        community.pendingLaunchMonthlyCents == null && resolveCommunityEntryPolicy(community) !== "approval" && { can_sync: true }),
      ...(community.ownerId === userId && { can_manage_sources: true, whop_environment: whopEnvironment() }),
      ...(binding.provider && { sync_provider: binding.provider }),
      ...(binding.appId && { checkout_app_id: binding.appId }),
      ...(servers.length > 0 && { external_apps: servers.map(a => ({ id: a.appId, name: a.name })) }),
      ...(community.paidJoinsClosed && { paid_joins_closed: true }),
      ...(app && { private_checkout_app: { id: app.appId, name: app.name } }),
      ...(community.exclusiveCheckout && { private_plan: community.exclusiveCheckout.tierKey }),
    };
  },
});

export async function listEffectiveCommunityPlans(ctx: any, communityId: any, options?: { includeArchived?: boolean }) {
  const rows = await tierRows(ctx, communityId);
  const base = rows.find((row: any) => row.key === BASE_TIER_KEY);
  const all = [
    { key: BASE_TIER_KEY, name: base?.name ?? "Membership", rank: 0, grants: base?.grants ?? [], podChannelIds: base?.podChannelIds ?? [], archivedAt: undefined },
    ...rows
      .filter((row: any) => row.key !== BASE_TIER_KEY && (options?.includeArchived || !row.archivedAt))
      .sort((a: any, b: any) => a.rank - b.rank),
  ];
  const plans = [];
  for (const tier of all) {
    const price = await currentTierPrice(ctx, communityId, tier.key);
    const extraGrants = Array.isArray(tier.grants) ? tier.grants : [];
    plans.push({
      key: tier.key,
      name: tier.name,
      rank: tier.rank,
      grants: ["community", ...extraGrants],
      pod_channel_ids: (tier.podChannelIds ?? []).map(String),
      base: tier.key === BASE_TIER_KEY,
      archived: Boolean(tier.archivedAt),
      monthly_amount_base_units: price ? price.amountBaseUnits : null,
      currency: price ? price.currency : "usd",
    });
  }
  return plans;
}

// Managers and server apps can distinguish an inventory of existing rights
// from the offers a stranger can buy. A checkout link is never a grant.
export async function describeCheckout(ctx: QueryCtx, community: CommunityLike, callerAppId?: string) {
  const admission = await publicAdmission(ctx, community);
  const closed = Boolean(community.paidJoinsClosed);
  const base = { ...admission, paid_joins_closed: closed };
  if (!communityIsActive(community)) return { ...base, status: "paused", provider: null };
  if (!closed) {
    const privatePlan = community.exclusiveCheckout;
    const status = privatePlan ? "app_approval" : admission.selling ? "native"
      : admission.entry === "paid" || community.pendingLaunchMonthlyCents != null ? "paused" : "none";
    return { ...base, provider: status === "none" ? null : "stripe_connect", status,
      ...(privatePlan && (!callerAppId || callerAppId === privatePlan.appId) &&
        { app_id: privatePlan.appId, approval_plan: privatePlan.tierKey }) };
  }

  // One binding per community. Disconnected imports can still be draining.
  // They must never generate a link or accidentally re-enable native sales.
  const binding = await checkoutBinding(ctx, community._id);
  const tiers = await ctx.db.query("communityTiers").withIndex("by_community_key",
    q => q.eq("communityId", community._id)).filter(q => q.eq(q.field("archivedAt"), undefined)).collect();
  if (binding.appId && !binding.provider) {
    const app = await serverApp(ctx, community, binding.appId);
    const visible = !callerAppId || callerAppId === binding.appId;
    const pending = await hasUnresolvedJoins(ctx, community._id);
    const external_plans = await Promise.all(tiers.filter(t => t.externalAppId === binding.appId).map(async plan => {
      const external = app && await externalPlanTerms(ctx, plan);
      return { key: plan.key, status: !external ? "unavailable" : pending ? "pending" : "check_required",
        ...(visible && external && { external }) };
    }));
    return { ...base, status: "external", provider: "external_stripe", sync: "connected_app",
      ...(visible && { app_id: binding.appId }), external_plans };
  }
  if (binding.provider && !binding.appId && !community.exclusiveCheckout && admission.entry !== "approval") {
    const whop = binding.provider === "whop";
    const environment = whop ? whopEnvironment() : null;
    const external_plans = [];
    for (const plan of tiers) {
      if (!plan.externalSourceId) continue;
      const source = await ctx.db.get(plan.externalSourceId);
      if (!source || source.communityId !== community._id || source.tierKey !== plan.key ||
          source.provider !== binding.provider || source.disconnectedAt) continue;
      external_plans.push({ key: plan.key,
        status: source.ownerId !== community.ownerId || (whop && !environment) || source.lastErrorAt !== undefined
          ? "unavailable" : source.lastSuccessAt !== undefined ? "synced" : "pending",
        last_success_ms: source.lastSuccessAt ?? null });
    }
    if (external_plans.length) return { ...base, status: "external",
      provider: whop ? "whop" : "external_stripe", sync: "provider",
      ...(whop && { whop_environment: environment }), external_plans };
  }
  return { ...base, status: "paused", provider: null };
}

export const listCommunityTiersForTrustedManagerInternal = internalQuery({
  args: { userId: v.id("users"), communityId: v.id("communities") },
  handler: async (ctx, args) => {
    const { community } = await requireCommunityManager({ ctx, communityId: args.communityId, userId: args.userId });
    const [plans, raw, checkout] = await Promise.all([
      listEffectiveCommunityPlans(ctx, args.communityId, { includeArchived: true }),
      readCommunityTiers(ctx, args.communityId),
      describeCheckout(ctx, community),
    ]);
    const countsByKey = new Map(raw.tiers.map((tier: any) => [tier.key, tier.members]));
    return {
      checkout,
      tiers: plans.map((plan) => ({
        ...plan,
        members: countsByKey.get(plan.key) ?? 0,
      })),
    };
  },
});

// Add a tier, or change one (key): its name, grants, and (not the base
// membership's, which Settings sets) its monthly price.
const tierArgs = {
    authSubject: v.optional(v.string()),
    communityId: v.id("communities"),
    key: v.optional(v.string()),
    name: v.string(),
    grants: v.array(v.string()),
    monthlyAmountBaseUnits: v.optional(v.number()),
    // Owner opt-in when creating a private plan. All new joins then require
    // this confidential app's checkout approval for the verified buyer.
    exclusiveCheckoutAppId: v.optional(v.string()),
    externalAppId: v.optional(v.string()),
    closePaidJoins: v.optional(v.boolean()),
    // The pods this plan includes (missing: unchanged).
    podChannelIds: v.optional(v.array(v.id("communityChannels"))),
};

export const saveCommunityTier = mutation({
  args: tierArgs,
  handler: (ctx, args) => saveTier(ctx, args),
});

// Only the server-side provider connection action can supply a validated source.
export async function saveTier(ctx: MutationCtx, args: ObjectType<typeof tierArgs>, source?: Id<"communityBillingSources">) {
    const { community, userId } = await manager(ctx, args);
    const podChannelIds = args.podChannelIds === undefined ? undefined : await normalizePlanPods(ctx, args.communityId, args.podChannelIds);
    const name = args.name.replace(/\s+/g, " ").trim().slice(0, NAME_MAX);
    if (!name) throw new Error("community_tier_name_required");
    const grants = normalizeTierGrants(args.grants);
    const nowMs = Date.now();
    const rows = await tierRows(ctx, args.communityId);
    let key = args.key ?? null;
    let row = key ? rows.find((tier: any) => tier.key === key) ?? null : null;
    if (key && key !== BASE_TIER_KEY && !row) throw new Error("community_tier_not_found");
    if (!key) {
      if (rows.filter((tier: any) => tier.key !== BASE_TIER_KEY && !tier.archivedAt).length >= TIERS_MAX) throw new Error("community_tiers_full");
      const base = tierKeyFor(name);
      const taken = new Set([BASE_TIER_KEY, ...rows.map((tier: any) => tier.key)]);
      key = base;
      for (let n = 2; taken.has(key); n++) key = `${base.slice(0, 28)}-${n}`;
    }
    const grantsChanged = JSON.stringify(row?.grants ?? []) !== JSON.stringify(grants);
    const podsChanged = podChannelIds !== undefined &&
      JSON.stringify((row?.podChannelIds ?? []).map(String).sort()) !== JSON.stringify(podChannelIds.map(String).sort());
    // Never convert or reassign a plan with an existing billing history.
    if (row?.externalAppId || row?.externalSourceId) throw new Error("community_existing_plan_terms");
    if (args.externalAppId !== undefined || source) {
      const binding = await checkoutBinding(ctx, args.communityId, source);
      if (args.key !== undefined || key !== tierKeyFor(name) || community.ownerId !== userId ||
          args.exclusiveCheckoutAppId !== undefined || args.monthlyAmountBaseUnits !== undefined ||
          !args.closePaidJoins || community.exclusiveCheckout ||
          community.pendingLaunchMonthlyCents != null || resolveCommunityEntryPolicy(community) === "approval")
        throw new Error("community_checkout_app_unavailable");
      if (source) {
        const incoming = await ctx.db.get(source);
        if (!incoming || incoming.communityId !== args.communityId || binding.appId ||
            (binding.provider && binding.provider !== incoming.provider) || args.externalAppId !== undefined)
          throw new Error("community_checkout_app_unavailable");
      } else if (!args.externalAppId || binding.provider || (binding.appId && binding.appId !== args.externalAppId) ||
          !grants.length || !await serverApp(ctx, community, args.externalAppId) ||
          !await externalPod(ctx, args.communityId, podChannelIds)) throw new Error("community_checkout_app_unavailable");
      if (await hasUnresolvedJoins(ctx, args.communityId)) throw new Error("community_checkout_pending");
      await ctx.db.patch(args.communityId, { paidJoinsClosed: true });
    } else if (args.closePaidJoins || (community.paidJoinsClosed && !row && key !== BASE_TIER_KEY)) {
      throw new Error("community_checkout_app_unavailable");
    }
    if (args.exclusiveCheckoutAppId !== undefined) {
      const app = await setupApp(ctx, community);
      if (row || key === BASE_TIER_KEY || key !== tierKeyFor(name) || community.ownerId !== userId ||
          !args.monthlyAmountBaseUnits || !grants.length || !podChannelIds?.length ||
          !app || app.appId !== args.exclusiveCheckoutAppId ||
          !(await currentTierPrice(ctx, args.communityId, BASE_TIER_KEY))) throw new Error("community_checkout_app_unavailable");
      // A live guest session from the old door might still be payable.
      const pending = await ctx.db.query("checkoutSessions").withIndex("by_community_status",
        q => q.eq("communityId", args.communityId).eq("status", "pending")).filter(q => q.eq(q.field("mode"), "community_join")).first();
      const unclaimed = await ctx.db.query("checkoutSessions").withIndex("by_community_status",
        q => q.eq("communityId", args.communityId).eq("status", "complete"))
        .filter(q => q.and(q.eq(q.field("mode"), "community_join"), q.eq(q.field("ownerUserId"), undefined))).first();
      if (pending || unclaimed) throw new Error("community_checkout_pending");
      await ctx.db.patch(args.communityId, { exclusiveCheckout: { appId: app.appId, tierKey: key } });
    }
    if (community.exclusiveCheckout?.tierKey === key && (grantsChanged || podsChanged))
      throw new Error("community_existing_plan_terms");
    if (row) await ctx.db.patch(row._id, { name, grants, ...(podChannelIds !== undefined ? { podChannelIds } : {}), updatedAt: nowMs });
    else {
      const rank = key === BASE_TIER_KEY ? 0 : Math.max(0, ...rows.map((tier: any) => tier.rank)) + 1;
      await ctx.db.insert("communityTiers", {
        communityId: args.communityId, key, name, rank, grants,
        ...(args.externalAppId && { externalAppId: args.externalAppId }),
        ...(source && { externalSourceId: source }),
        ...(podChannelIds?.length ? { podChannelIds } : {}), createdAt: nowMs, updatedAt: nowMs,
      });
    }
    // A tier's monthly price. The base membership's is Settings' to change.
    if (key !== BASE_TIER_KEY && !args.externalAppId && !source) {
      const amount = args.monthlyAmountBaseUnits;
      if (!isPlanOrPodPrice(amount)) throw new Error("community_tier_price_invalid");
      const current = await currentTierPrice(ctx, args.communityId, key);
      if (current && current.amountBaseUnits === amount) {
        await ctx.db.patch(current._id, { name, updatedAt: nowMs });
      } else {
        // A new amount is a new price for new joins; members keep theirs.
        if (current) await ctx.db.patch(current._id, { isCurrent: false, archivedAt: nowMs, updatedAt: nowMs });
        const base = await currentTierPrice(ctx, args.communityId, BASE_TIER_KEY);
        await ctx.db.insert("communityPricePoints", {
          communityId: args.communityId, billingPeriod: "monthly", name, amountBaseUnits: amount,
          currency: base?.currency ?? "usd", currencyDecimals: base?.currencyDecimals ?? 2,
          isCurrent: true, tierKey: key, createdAt: nowMs, updatedAt: nowMs,
        } as any);
      }
      await markCommunityMemberViewCountsStale(ctx, args.communityId, nowMs);
    }
    void community;
    // Grants or pods changed: everyone holding this plan gets its pods as they are now,
    // and access.changed so connected apps re-read what they have.
    if (grantsChanged || podsChanged) await tierHoldersChanged(ctx, args.communityId, key);
    await markCommunityBillingSummaryStale(ctx, args.communityId, nowMs);
    return { key };
}

// Stop selling a tier. Members on it keep it, its grants and their price.
export const archiveCommunityTier = mutation({
  args: { authSubject: v.optional(v.string()), communityId: v.id("communities"), key: v.string() },
  handler: async (ctx, args) => {
    const { community, userId } = await manager(ctx, args);
    if (args.key === BASE_TIER_KEY) throw new Error("community_tier_base_required");
    const row = (await tierRows(ctx, args.communityId)).find((tier: any) => tier.key === args.key);
    if (!row || row.externalSourceId || (row.externalAppId && community.ownerId !== userId)) throw new Error("community_tier_not_found");
    const nowMs = Date.now();
    await ctx.db.patch(row._id, { archivedAt: nowMs, updatedAt: nowMs });
    const current = await currentTierPrice(ctx, args.communityId, args.key);
    if (current) await ctx.db.patch(current._id, { isCurrent: false, archivedAt: nowMs, updatedAt: nowMs });
    return null;
  },
});

// What a person has in a community, as a connected app will read it (slice 2
// serves this): in or not, their tier, and its grants plus "community" and
// "pod:<slug>" for each pod they can enter now.
export async function resolveMemberGrants(ctx: any, communityId: any, userId: any): Promise<{
  allowed: boolean; tier: { key: string; name: string } | null; grants: string[];
}> {
  const current = await heldTiers(ctx, communityId, userId);
  if (!current) return { allowed: false, tier: null, grants: [] };
  const { membership } = current;
  const held = [...current.tiers];
  // The tier shown is the highest held; the grants are all of them.
  held.sort((a, b) => b.rank - a.rank);
  const tier = held[0];
  const grants = ["community"];
  for (const entry of held) for (const grant of entry.grants) if (!grants.includes(grant)) grants.push(grant);
  const sequence = Math.max(0, Math.floor(Number(membership.activationSequence ?? 0)));
  const rooms = await ctx.db.query("communityChannelParticipants")
    .withIndex("by_community_principal_status", (q: any) => q.eq("communityId", communityId).eq("principalKey", `user:${userId}`).eq("status", "active")).take(100);
  for (const grant of rooms) {
    if (String(grant.membershipId) !== String(membership._id) || Number(grant.membershipActivationSequence ?? 0) !== sequence) continue;
    if (planOnlySeat(grant) && !tiersIncludePod(held, grant.channelId)) continue;
    const room = await ctx.db.get(grant.channelId) as any;
    if (room?.accessMode === "restricted" && room.status === "active" && room.slug) grants.push(`pod:${room.slug}`);
  }
  return { allowed: true, tier: { key: tier.key, name: tier.name }, grants };
}
