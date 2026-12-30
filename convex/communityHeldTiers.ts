// The plans a member holds now (one door, docs/specs/builder-modalities-v0.md):
// the one their Polynet price sells, while it still lets them in, and each one
// the community's app reports selling them. Read by the grants a connected app
// sees (communityTiers.resolveMemberGrants) and by the pods plans include
// (communityPlanPods.ts), so the two can't disagree.
import { activeAppGrantsForMember, communityMembershipRowIsActive, getUniqueCommunityMembershipByPair, resolveCommunityLens } from "./communityCore";
import { communitySubscriptionIsCurrent, stripeAccessUntil } from "./communitySubscriptionLifecycle";
export { POLYNET_RENEWAL_WEBHOOK_GRACE_MS } from "./communitySubscriptionLifecycle";

export const BASE_TIER_KEY = "member";

export type HeldTier = { key: string; name: string; rank: number; grants: string[]; podChannelIds: any[] };

// Only seats backed solely by a plan depend on its live pod list. Older
// seats without recorded reasons, host seats and pod purchases stand alone.
export function planOnlySeat(seat: { reasons?: string[] }): boolean {
  return Array.isArray(seat.reasons) && seat.reasons.length > 0 && seat.reasons.every(reason => reason === "plan");
}

export function tiersIncludePod(tiers: HeldTier[], channelId: string): boolean {
  return tiers.some(tier => tier.podChannelIds.includes(channelId));
}

type PaidSubscription = {
  periodEnd: number; cancelAtPeriodEnd: boolean; accessUntil: number;
  // Internal only. The confidential app gets an app-scoped reference, never provider identifiers.
  monthlyWindow?: { start: number; account: string; subscription: string };
};

/** Null when they are not in now (no active membership, not entitled, blocked, archived community). */
export async function heldTiers(ctx: any, communityId: any, userId: any, source?: "polynet"): Promise<{
  membership: any; tiers: HeldTier[]; subscription?: PaidSubscription;
} | null> {
  const membership = await getUniqueCommunityMembershipByPair({ ctx, communityId, userId });
  if (!membership || !communityMembershipRowIsActive(membership)) return null;
  // Allowed exactly when Polynet itself lets them in: the one community lens.
  const community = await ctx.db.get(communityId);
  if (!community || !(await resolveCommunityLens({ ctx, community, membership, userId })).entitled) return null;
  const tierKeys = new Set<string>();
  const subscriptions = membership.accessSource === "paid_subscription"
    ? await ctx.db.query("communitySubscriptions").withIndex("by_membership", (q: any) => q.eq("membershipId", membership._id)).collect()
    : [];
  const now = Date.now();
  const active = subscriptions.filter((row: any) => communitySubscriptionIsCurrent(row, now));
  const polynetPays = membership.accessSource !== "paid_subscription" || active.length > 0;
  // An app checking its *other* sales channel must never get back the grant it
  // reported itself. Require the native price, payer and subscription to agree.
  let subscription: PaidSubscription | undefined;
  if (source === "polynet") {
    const row = active.length === 1 ? active[0] : null;
    const cancelAtPeriodEnd = Boolean(row?.cancelAtPeriodEnd || row?.status === "cancel_at_period_end");
    if (!row || row.source !== "stripe" || !row.providerSubscriptionId || !row.providerAccountId ||
        row.communityId !== communityId || row.userId !== userId || row.pricePointId !== membership.pricePointId) return null;
    subscription = { periodEnd: row.currentPeriodEndAt, cancelAtPeriodEnd, accessUntil: stripeAccessUntil(row) };
  }
  if (membership.accessSource !== "app_grant" && polynetPays) {
    const price = membership.pricePointId ? await ctx.db.get(membership.pricePointId) as any : null;
    if (subscription && (!price || price.communityId !== communityId)) return null;
    if (subscription && price.billingPeriod === "monthly") {
      const row = active[0];
      // The lifecycle writer retains the last funded window on a failed renewal.
      // Access may outlive that window. Never extend metered funding to accessUntil.
      const start = row.currentPeriodStartAt;
      if (Number.isSafeInteger(start) && start > 0 && start <= now && start < subscription.periodEnd &&
          subscription.periodEnd - start <= 32 * 86_400_000 && price.providerAccountId === row.providerAccountId) {
        subscription.monthlyWindow = { start, account: row.providerAccountId, subscription: row.providerSubscriptionId };
      }
    }
    tierKeys.add(price?.tierKey ?? BASE_TIER_KEY);
  }
  const appSales = subscription ? [] : await activeAppGrantsForMember(ctx, communityId, userId).collect();
  for (const sale of appSales) tierKeys.add(sale.tierKey ?? BASE_TIER_KEY);
  if (!tierKeys.size) tierKeys.add(BASE_TIER_KEY);
  const tiers: HeldTier[] = [];
  for (const key of tierKeys) {
    const row = await ctx.db.query("communityTiers").withIndex("by_community_key", (q: any) => q.eq("communityId", communityId).eq("key", key)).first();
    tiers.push({
      key, name: row?.name ?? (key === BASE_TIER_KEY ? "Membership" : key), rank: key === BASE_TIER_KEY ? 0 : row?.rank ?? 0,
      grants: row?.grants ?? [], podChannelIds: row?.podChannelIds ?? [],
    });
  }
  return { membership, tiers, ...(subscription ? { subscription } : {}) };
}

/** Whether an active non-app-grant membership currently holds the given plan key. */
export async function membershipHoldsTierKey(
  ctx: any,
  membership: any,
  key: string,
  priceTierCache: Map<string, string>,
): Promise<boolean> {
  if (!communityMembershipRowIsActive(membership) || membership.accessSource === "app_grant") {
    return false;
  }
  let held = BASE_TIER_KEY;
  if (membership.pricePointId) {
    const id = String(membership.pricePointId);
    if (!priceTierCache.has(id)) {
      priceTierCache.set(id, ((await ctx.db.get(membership.pricePointId)) as any)?.tierKey ?? BASE_TIER_KEY);
    }
    held = priceTierCache.get(id)!;
  }
  return held === key;
}
