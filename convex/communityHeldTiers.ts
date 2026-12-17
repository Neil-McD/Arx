// The plans a member holds now (one door, docs/specs/builder-modalities-v0.md):
// the one their Polynet price sells, while it still lets them in, and each one
// the community's app reports selling them. Read by the grants a connected app
// sees (communityTiers.resolveMemberGrants) and by the pods plans include
// (communityPlanPods.ts), so the two can't disagree.
import { communityMembershipRowIsActive, communitySubscriptionStatusGrantsAccess, getUniqueCommunityMembershipByPair, resolveCommunityLens } from "./communityCore";

export const BASE_TIER_KEY = "member";
// Auto-renewing Stripe subscriptions can receive invoice.paid / subscription.updated
// webhooks minutes to hours after currentPeriodEndAt. Keep source="polynet" access
// continuous through that grace window while ending canceled subscriptions strictly
// at currentPeriodEndAt.
export const POLYNET_RENEWAL_WEBHOOK_GRACE_MS = 48 * 60 * 60 * 1000;

export type HeldTier = { key: string; name: string; rank: number; grants: string[]; podChannelIds: any[] };

/** Null when they are not in now (no active membership, not entitled, blocked, archived community). */
export async function heldTiers(ctx: any, communityId: any, userId: any, source?: "polynet"): Promise<{
  membership: any; tiers: HeldTier[]; subscription?: { periodEnd: number; cancelAtPeriodEnd: boolean; accessUntil: number };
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
  const active = subscriptions.filter((row: any) => communitySubscriptionStatusGrantsAccess(row.status));
  const polynetPays = membership.accessSource !== "paid_subscription" || active.length > 0;
  // An app checking its *other* sales channel must never get back the grant it
  // reported itself. Require the native price, payer and subscription to agree.
  let subscription: { periodEnd: number; cancelAtPeriodEnd: boolean; accessUntil: number } | undefined;
  if (source === "polynet") {
    const row = active.length === 1 ? active[0] : null;
    const cancelAtPeriodEnd = Boolean(row?.cancelAtPeriodEnd || row?.status === "cancel_at_period_end");
    const effectiveEndAt =
      typeof row?.currentPeriodEndAt === "number"
        ? cancelAtPeriodEnd
          ? row.currentPeriodEndAt
          : row.currentPeriodEndAt + POLYNET_RENEWAL_WEBHOOK_GRACE_MS
        : 0;
    if (!row || row.source !== "stripe" || !row.providerSubscriptionId || !row.providerAccountId ||
        row.communityId !== communityId || row.userId !== userId || row.pricePointId !== membership.pricePointId ||
        row.providerCanceled || row.riskAccessState === "revoked" || !(effectiveEndAt > Date.now())) return null;
    subscription = { periodEnd: row.currentPeriodEndAt, cancelAtPeriodEnd, accessUntil: effectiveEndAt };
  }
  if (membership.accessSource !== "app_grant" && polynetPays) {
    const price = membership.pricePointId ? await ctx.db.get(membership.pricePointId) as any : null;
    if (subscription && (!price || price.communityId !== communityId)) return null;
    tierKeys.add(price?.tierKey ?? BASE_TIER_KEY);
  }
  const appSales = subscription ? [] : (await ctx.db.query("communityAppGrants")
    .withIndex("by_community_user", (q: any) => q.eq("communityId", communityId).eq("userId", userId)).take(20)).filter((row: any) => row.active);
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
