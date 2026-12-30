import type { Id } from "./_generated/dataModel";
import { communityIsActive } from "../shared/communityLifecycle";
import type { QueryCtx } from "./_generated/server";
import { approvedCheckout } from "./communityCheckoutApproval";
import { type CommunityLike, type PublicPlanSummaryLike, mapActivePlanSummaries, resolveCommunityEntryPolicy } from "./communityCore";
import { canTakeCommunityPayments, listCurrentCommunitySellablePlans } from "./communityPublic";
import { deriveCommunityFunnelAction, type CommunityFunnelAction } from "../shared/communityJoinPolicy";
import { buildCommunityFunnelPrimaryActionView } from "../shared/communityFunnelUi";
import { formatPlanPrice } from "../shared/accountCommerce";
import { readCanonicalPublicAppOrigin } from "./publicAppUrl";

// A named plan's key, as checkout and plan change accept it.
export const PLAN_KEY_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/;

// Only listed pods belong in join and plan-change previews, at most four. Pass maxNameLength
// to cut each name; leave it out to keep names whole.
export async function planPodNames(ctx: QueryCtx, communityId: Id<"communities">, channelIds: Id<"communityChannels">[] | undefined, maxNameLength?: number): Promise<string[]> {
  const names: string[] = [];
  for (const channelId of channelIds ?? []) {
    const room = await ctx.db.get(channelId);
    if (room && room.communityId === communityId && room.status === "active" && room.accessMode === "restricted") {
      const pod = await ctx.db.query("communityPods")
        .withIndex("by_community_channel", q => q.eq("communityId", communityId).eq("channelId", channelId)).first();
      if (!pod || pod.visibility === "hidden") continue;
      const name = String(room.name ?? "");
      if (name) names.push(name.slice(0, maxNameLength));
      if (names.length === 4) break;
    }
  }
  return names;
}

// Named tiers share one monthly price per key. Keep historical and external
// rights out of the public offer list.
async function tierPlans(ctx: QueryCtx, communityId: Id<"communities">, includePods: boolean) {
  const tiers = (await ctx.db.query("communityTiers").withIndex("by_community_key", q => q.eq("communityId", communityId)).collect())
    .filter(tier => !tier.archivedAt && !tier.externalAppId && !tier.externalSourceId).sort((a, b) => a.rank - b.rank);
  const prices = (await ctx.db.query("communityPricePoints")
    .withIndex("by_community_current", q => q.eq("communityId", communityId).eq("isCurrent", true)).collect())
    .filter(row => !row.archivedAt && row.tierKey && row.billingPeriod === "monthly");
  const out: Array<{ key: string | null; title: string; summary: PublicPlanSummaryLike; includes: string[] }> = [];
  for (const tier of tiers) {
    if (tier.key === "member") continue;
    const price = prices.filter(row => row.tierKey === tier.key).sort((a, b) => b.updatedAt - a.updatedAt)[0];
    if (!price || !PLAN_KEY_PATTERN.test(tier.key)) continue;
    out.push({ key: tier.key, title: tier.name, summary: mapActivePlanSummaries([price])[0]!, includes: includePods ? await planPodNames(ctx, communityId, tier.podChannelIds, 60) : [] });
  }
  return out;
}

// Checkout takes the latest base price per period. Show monthly first.
function plansByPeriod(plans: PublicPlanSummaryLike[]): PublicPlanSummaryLike[] {
  const latest = new Map<string, PublicPlanSummaryLike>();
  for (const plan of plans) latest.set(plan.billing_period, plan);
  return ["monthly", "annual"].flatMap((period) => (latest.has(period) ? [latest.get(period)!] : []));
}

// The join page can also show upgrades to an approved member. Public discovery
// always calls this as a visitor and never gets a buyer-specific approval.
export async function communityOffers(
  ctx: QueryCtx, community: CommunityLike, gate: CommunityFunnelAction,
  landing?: { viewer: { state: string } | null; userId: Id<"users"> | null },
) {
  // A plan is on sale only while the owner's Stripe account can take the payment;
  // otherwise the join card says checkout is unavailable instead of failing on click.
  const { viewer, userId } = landing ?? {};
  const canTakePayments = communityIsActive(community) && await canTakeCommunityPayments(ctx, community);
  const selling = gate === "checkout" && canTakePayments;
  const plans = selling ? plansByPeriod(await listCurrentCommunitySellablePlans(ctx, community._id)) : [];
  // The base membership's own name and pods (Manage → Plans), and every other plan on sale.
  const baseTier = selling ? await ctx.db.query("communityTiers")
    .withIndex("by_community_key", q => q.eq("communityId", community._id).eq("key", "member")).first() : null;
  const baseIncludes = landing && baseTier ? await planPodNames(ctx, community._id, baseTier.podChannelIds, 60) : [];
  // Named paid tiers are sellable on paid communities (alongside the base price),
  // on open/free communities (direct plan links & free-member upgrades — never
  // for removed/denied users who require manager reapproval), and for
  // already-approved members of approval-gated communities.
  const exposeTierPlans =
    canTakePayments &&
    ((selling && plans.length > 0) ||
      (gate === "join" && viewer?.state !== "denied" && viewer?.state !== "blocked") ||
      (gate === "request_access" && viewer?.state === "member"));
  const privateDoor = community.exclusiveCheckout;
  const approval = privateDoor && exposeTierPlans && userId
    ? await approvedCheckout(ctx, community, userId, true) : null;
  const tiers = exposeTierPlans && (!privateDoor || approval)
    ? (await tierPlans(ctx, community._id, Boolean(landing))).filter(t => !privateDoor || t.key === privateDoor.tierKey) : [];

  return {
    primary: privateDoor ? tiers[0]?.summary ?? null : plans[0] ?? null,
    resume: Boolean(approval?.sessionId),
    plans: [
      ...(privateDoor ? [] : plans).map((plan) => ({ plan, key: null as string | null, title: baseTier?.name ?? plan.name, includes: baseIncludes })),
      ...tiers.map((tier) => ({ plan: tier.summary, key: tier.key, title: tier.title, includes: tier.includes })),
    ].flatMap(({ plan, key, title, includes }) => {
      const view = buildCommunityFunnelPrimaryActionView({ mode: "checkout", plan });
      const price = formatPlanPrice({ ...plan, billing_period: null });
      return view.hasValidPaidPlan ? [{ billing_period: plan.billing_period, name: plan.name, label: view.label, price, plan: key, title, includes }] : [];
    }),
  };
}

export function publicAppOrigin() {
  try { return readCanonicalPublicAppOrigin(); } catch { return "https://www.polynet.ai"; }
}

// Plan inventory can include historical prices, private tiers and externally
// billed rights. Only public, currently sellable offers get a native link.
export async function publicAdmission(ctx: QueryCtx, community: CommunityLike) {
  const gate = deriveCommunityFunnelAction({ entry_policy: resolveCommunityEntryPolicy(community) });
  const join_url = publicAppOrigin() + "/c/" + encodeURIComponent(community.slug);
  const offers = await communityOffers(ctx, community, gate);
  const plans = offers.plans.map(({ name, title, price, billing_period, label, plan }) => {
    const key = plan ?? "member";
    const query = new URLSearchParams({ plan: key, period: billing_period });
    return { key, title, name, price, billing_period, label, checkout_url: join_url + "?" + query };
  });
  return {
    entry: gate === "join" ? "open" : gate === "checkout" ? "paid" : "approval",
    selling: plans.length > 0,
    plans,
    join_url,
  };
}
