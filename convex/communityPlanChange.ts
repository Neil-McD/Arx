// Changing plan (docs/specs/pods-v0.md "Plans include pods"; slice 3): a member
// who pays Polynet for their plan moves to another plan on sale, monthly. The
// founder's Stripe subscription moves to the new plan's price; Stripe's notice
// then records it (communityCommerce.syncCommunitySubscriptionLifecycleInternal:
// the price Stripe bills is theirs), and the plan's pods and grants follow
// (communityPlanPods.memberAccessChanged). Nothing changes here before Stripe says so.
//
// Up: charged the difference now, and only moved once that payment goes through
// (Stripe's pending_if_incomplete). Down: moved now, the unused part credited.
import { v } from "convex/values";
import { action, internalQuery, query } from "./_generated/server";
import { internal } from "./_generated/api";
import { resolveUserIdForAuthenticatedRequest } from "./authActor";
import {
  communityMembershipRowIsActive, hasActiveAppGrant,
  communitySubscriptionStatusGrantsAccess,
  getUniqueCommunityMembershipByPair,
  resolveCommunityEntryPolicy,
} from "./communityCore";
import { communityIsActive } from "../shared/communityLifecycle";
import { getStripeClient } from "./stripeCore";
import { ensureCommunityProviderPrice } from "./communityCommerce";
import { PLAN_KEY_PATTERN as PLAN_KEY, planPodNames as podNames } from "./communityTiers";
import { canReceiveCommunityRevenue } from "./stripeConnectAccountCore";
import { communitySubscriptionBlocksCheckout, communitySubscriptionIsCurrent } from "./communitySubscriptionLifecycle";

const BASE = "member";

type Plan = { key: string | null; name: string; price: any; includes: string[] };

// The plans on sale, monthly: the base membership, then every live named plan, in order.
async function plansOnSale(ctx: any, communityId: any): Promise<Plan[]> {
  // Changing a subscription must not bypass a connected app's admission.
  const community = await ctx.db.get(communityId);
  if (community?.exclusiveCheckout || community?.paidJoinsClosed) return [];
  const prices = (await ctx.db.query("communityPricePoints")
    .withIndex("by_community_current", (q: any) => q.eq("communityId", communityId).eq("isCurrent", true)).collect())
    .filter((row: any) => !row.archivedAt && row.billingPeriod === "monthly")
    .sort((a: any, b: any) => b.updatedAt - a.updatedAt);
  const tiers = (await ctx.db.query("communityTiers").withIndex("by_community_key", (q: any) => q.eq("communityId", communityId)).collect())
    .filter((tier: any) => !tier.archivedAt && !tier.externalAppId && !tier.externalSourceId).sort((a: any, b: any) => a.rank - b.rank);
  const plans: Plan[] = [];
  const basePrice = prices.find((row: any) => !row.tierKey);
  const baseTier = tiers.find((tier: any) => tier.key === BASE);
  if (basePrice) plans.push({ key: null, name: baseTier?.name ?? "Membership", price: basePrice, includes: await podNames(ctx, communityId, baseTier?.podChannelIds) });
  for (const tier of tiers) {
    if (tier.key === BASE || !PLAN_KEY.test(tier.key)) continue;
    const price = prices.find((row: any) => row.tierKey === tier.key);
    if (price) plans.push({ key: tier.key, name: tier.name, price, includes: await podNames(ctx, communityId, tier.podChannelIds) });
  }
  return plans;
}

// What a member pays Polynet now, if they can change it: an active (not leaving)
// Stripe subscription on a monthly price.
async function payingNow(ctx: any, communityId: any, userId: any) {
  const membership = await getUniqueCommunityMembershipByPair({ ctx, communityId, userId });
  if (!membership || !communityMembershipRowIsActive(membership)) return { membership: null, subscription: null, price: null, reason: "not_member" as const };
  if (membership.accessSource !== "paid_subscription") return { membership, subscription: null, price: null, reason: "not_paying_polynet" as const };
  const subscription = (await ctx.db.query("communitySubscriptions").withIndex("by_membership", (q: any) => q.eq("membershipId", membership._id)).collect())
    .find((row: any) => communitySubscriptionStatusGrantsAccess(row.status) && row.source === "stripe" && row.providerSubscriptionId && row.providerAccountId) ?? null;
  if (!subscription) return { membership, subscription: null, price: null, reason: "not_changeable_now" as const };
  const price = await ctx.db.get(subscription.pricePointId) as any;
  if (!price || price.billingPeriod !== "monthly" || subscription.status !== "active" || subscription.cancelAtPeriodEnd
    || !communitySubscriptionIsCurrent(subscription, Date.now())) return { membership, subscription, price, reason: "not_changeable_now" as const };
  return { membership, subscription, price, reason: null };
}

const view = (plan: Plan) => ({
  key: plan.key, name: plan.name, includes: plan.includes,
  amount_base_units: plan.price.amountBaseUnits, currency: plan.price.currency, currency_decimals: plan.price.currencyDecimals ?? 2,
});

/** The plans on sale that include a pod (monthly price each): how to get into it by plan. */
export async function plansIncludingPod(ctx: any, communityId: any, channelId: any) {
  const tiers = (await ctx.db.query("communityTiers").withIndex("by_community_key", (q: any) => q.eq("communityId", communityId)).collect())
    .filter((tier: any) => !tier.archivedAt && (tier.podChannelIds ?? []).some((id: any) => String(id) === String(channelId)));
  if (!tiers.length) return [];
  const plans = await plansOnSale(ctx, communityId);
  return plans
    .filter((plan) => tiers.some((tier: any) => (tier.key === BASE ? plan.key === null : tier.key === plan.key)))
    .map((plan) => ({ key: plan.key, name: plan.name, amount_base_units: plan.price.amountBaseUnits, currency: plan.price.currency, currency_decimals: plan.price.currencyDecimals ?? 2 }));
}

/** One-shot map of channelId -> plan names that include that pod (avoids per-pod N+1 tier/price scans). */
export async function buildPlanNamesByPodMap(ctx: any, communityId: any): Promise<Map<string, string[]>> {
  const result = new Map<string, string[]>();
  if ((await ctx.db.get(communityId))?.paidJoinsClosed) return result;
  const [prices, tiers] = await Promise.all([
    ctx.db.query("communityPricePoints")
      .withIndex("by_community_current", (q: any) => q.eq("communityId", communityId).eq("isCurrent", true)).collect(),
    ctx.db.query("communityTiers")
      .withIndex("by_community_key", (q: any) => q.eq("communityId", communityId)).collect(),
  ]);
  const monthlyPrices = prices
    .filter((row: any) => !row.archivedAt && row.billingPeriod === "monthly")
    .sort((a: any, b: any) => b.updatedAt - a.updatedAt);
  const activeTiers = tiers
    .filter((tier: any) => !tier.archivedAt && !tier.externalAppId && !tier.externalSourceId)
    .sort((a: any, b: any) => a.rank - b.rank);
  const basePrice = monthlyPrices.find((row: any) => !row.tierKey);
  for (const tier of activeTiers) {
    const isBase = tier.key === BASE;
    const hasSalePrice = isBase
      ? Boolean(basePrice)
      : PLAN_KEY.test(tier.key) && monthlyPrices.some((row: any) => row.tierKey === tier.key);
    if (!hasSalePrice) continue;
    const planName = isBase ? (tier.name || "Membership") : tier.name;
    for (const channelId of tier.podChannelIds ?? []) {
      const key = String(channelId);
      const list = result.get(key) ?? [];
      if (!list.includes(planName)) list.push(planName);
      result.set(key, list);
    }
  }
  return result;
}

/** Whether this member can change their plan here (they pay Polynet monthly for it). */
export async function canChangePlanHere(ctx: any, communityId: any, userId: any): Promise<boolean> {
  return !(await ctx.db.get(communityId))?.paidJoinsClosed && (await payingNow(ctx, communityId, userId)).reason === null;
}

/** Whether an active free/approved member can upgrade to a paid tier via Polynet checkout here. */
export async function canUpgradePlanHere(ctx: any, communityId: any, userId: any): Promise<boolean> {
  const community = (await ctx.db.get(communityId)) as any;
  if (!community || community.paidJoinsClosed || !communityIsActive(community)) return false;
  if (String(community.ownerId ?? "") === String(userId)) return false;
  const membership = await getUniqueCommunityMembershipByPair({ ctx, communityId, userId });
  if (!membership || !communityMembershipRowIsActive(membership)) return false;
  // Already paying Polynet (use plan switch) or bought outside in founder's app (manage there).
  if (membership.accessSource === "paid_subscription" || membership.accessSource === "app_grant") {
    return false;
  }
  if (community.mixedCheckout && await hasActiveAppGrant(ctx, communityId, userId)) return false;
  // Comped/grandfathered members on a paid-door community keep their durable base
  // access rather than overwriting it with a self-serve Stripe subscription.
  if (resolveCommunityEntryPolicy(community) === "paid_subscription") {
    return false;
  }
  const subscriptions = await ctx.db
    .query("communitySubscriptions")
    .withIndex("by_community_user", (q: any) => q.eq("communityId", communityId).eq("userId", userId))
    .collect();
  if (subscriptions.some((row: any) => row.source === "stripe" && communitySubscriptionBlocksCheckout(row))) {
    return false;
  }
  const connectAccount = await ctx.db
    .query("userStripeConnectAccounts")
    .withIndex("by_user", (q: any) => q.eq("userId", community.ownerId))
    .first();
  return canReceiveCommunityRevenue(connectAccount);
}

/** A member's own plan in this community, and the others they could move to. */
export const getMyCommunityPlan = query({
  args: { authSubject: v.optional(v.string()), communityId: v.id("communities") },
  handler: async (ctx, args) => {
    const userId = await resolveUserIdForAuthenticatedRequest({ ctx, authSubject: args.authSubject ?? null });
    const now = await payingNow(ctx, args.communityId, userId);
    if (!now.membership) {
      return {
        member: false,
        can_change: false,
        can_upgrade: false,
        community_slug: null as string | null,
        reason: now.reason,
        current: null,
        plans: [],
      };
    }
    const community = (await ctx.db.get(args.communityId)) as any;
    const plans = now.price && now.price.billingPeriod !== "monthly" ? [] : await plansOnSale(ctx, args.communityId);
    const heldKey = now.price ? (now.price.tierKey ?? null) : null;
    const current = now.price ? (plans.find((plan) => plan.key === heldKey) ?? null) : null;
    const canUpgrade =
      now.reason === "not_paying_polynet" &&
      plans.some((plan) => plan.key !== null) &&
      (await canUpgradePlanHere(ctx, args.communityId, userId));
    const displayReason =
      now.reason === "not_paying_polynet" && now.membership.accessSource !== "app_grant"
        ? "free_member"
        : now.reason;
    return {
      member: true,
      can_change: now.reason === null && plans.length > 1,
      can_upgrade: canUpgrade,
      community_slug: typeof community?.slug === "string" ? community.slug : null,
      reason: displayReason,
      current: current ? { key: current.key, name: current.name, includes: current.includes } : null,
      plans: plans.map((plan) => ({ ...view(plan), current: Boolean(now.price) && plan.key === heldKey })),
    };
  },
});

/** The move asked for, checked: what to charge and on which Stripe account. */
export const planChangeTargetInternal = internalQuery({
  args: { userId: v.id("users"), communityId: v.id("communities"), plan: v.union(v.string(), v.null()) },
  handler: async (ctx, args) => {
    const now = await payingNow(ctx, args.communityId, args.userId);
    if (now.reason || !now.subscription || !now.price) throw new Error(now.reason === "not_member" ? "community_membership_required" : "plan_change_unavailable");
    const plans = await plansOnSale(ctx, args.communityId);
    const target = plans.find((plan) => plan.key === args.plan);
    if (!target) throw new Error("plan_unavailable");
    if ((now.price.tierKey ?? null) === target.key) throw new Error("already_on_plan");
    const account = String(now.subscription.providerAccountId);
    if (target.price.providerAccountId && String(target.price.providerAccountId) !== account) throw new Error("plan_change_unavailable");
    const community = await ctx.db.get(args.communityId) as any;
    // An archived community (its billing being wound down) takes no plan changes.
    if (!community || !communityIsActive(community)) throw new Error("community_unavailable");
    return {
      providerAccountId: account,
      providerSubscriptionId: String(now.subscription.providerSubscriptionId),
      targetAmount: target.price.amountBaseUnits,
      recordedAmount: now.price.amountBaseUnits,
      price: {
        pricePointId: target.price._id, providerAccountId: account, providerPriceId: target.price.providerPriceId ?? null,
        communityId: args.communityId, communitySlug: String(community?.slug ?? ""), communityName: String(community?.name ?? ""),
        tierName: target.key || target.name !== "Membership" ? target.name : null, oneLiner: community?.oneLiner ?? null,
        billingPeriod: "monthly", currency: target.price.currency, amountBaseUnits: target.price.amountBaseUnits,
      },
    };
  },
});

/** Move my plan. Stripe's notice records it; until then the plan shown is the old one. */
export const changeMyCommunityPlan = action({
  args: { authSubject: v.optional(v.string()), communityId: v.id("communities"), plan: v.union(v.string(), v.null()) },
  handler: async (ctx, args): Promise<{ status: "changing" | "payment_problem" }> => {
    const actor = await ctx.runQuery(internal.authActor.resolveAuthenticatedActorInternal as any, { authSubject: args.authSubject }) as { dbUserId?: any } | null;
    if (!actor?.dbUserId) throw new Error("auth_subject_required");
    if (args.plan !== null && !PLAN_KEY.test(args.plan)) throw new Error("plan_unavailable");
    const target = await ctx.runQuery(internal.communityPlanChange.planChangeTargetInternal, { userId: actor.dbUserId, communityId: args.communityId, plan: args.plan }) as any;
    const priceId = await ensureCommunityProviderPrice(ctx, target.price, Date.now());
    const stripe = getStripeClient();
    const options = { stripeAccount: target.providerAccountId };
    const subscription = await stripe.subscriptions.retrieve(target.providerSubscriptionId, {}, options);
    const item = subscription.items?.data?.[0];
    if (!item?.id) throw new Error("plan_change_unavailable");
    if (item.price?.id === priceId) return { status: "changing" };
    // Up or down from what Stripe bills now (a previous switch may not be recorded here yet).
    const billedNow = typeof item.price?.unit_amount === "number" ? item.price.unit_amount : target.recordedAmount;
    const up = target.targetAmount > billedNow;
    // Stripe's client makes its own key for retries of this one request.
    const updated = await stripe.subscriptions.update(target.providerSubscriptionId, {
      items: [{ id: item.id, price: priceId }],
      proration_behavior: up ? "always_invoice" : "create_prorations",
      payment_behavior: "pending_if_incomplete",
    }, options);
    // An upgrade whose payment didn't go through stays pending: still on the old plan.
    return { status: (updated as any).pending_update ? "payment_problem" : "changing" };
  },
});
