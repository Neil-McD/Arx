// Personal billing for memberships and paid pods. No founder plan, customer ID,
// provider account, session URL or return URL can be supplied by the browser.
import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { action, internalQuery, query, type QueryCtx } from "./_generated/server";
import { resolveUserIdForAuthenticatedRequest } from "./authActor";
import { normalizeStripeCommunitySubscriptionStatus, readStripeSubscriptionCycle } from "./billingCore";
import { communityMembershipRowIsActive, getUniqueCommunityMembershipByPair, resolveCommunityLens } from "./communityCore";
import { podPaymentReachable, syncPodPaymentFromStripeSubscription } from "./communityPodPayments";
import { MEMBER_BILLING_PATH, type MemberSubscription } from "../shared/memberBilling";
import { readCanonicalPublicAppOrigin } from "./publicAppUrl";
import { getStripeClient } from "./stripeCore";

type Payment = Doc<"communitySubscriptions"> | Doc<"communityPodPayments">;
type Target = {
  payment: Payment;
  account: string;
  subscription: string;
  customer: string;
};

// Guest checkout may have a verified subscription customer without a saved
// profile. A conflicting profile must never authorize an action.
async function customerMatches(ctx: QueryCtx, userId: Id<"users">, account: string, customer: string) {
  const owner = await ctx.db.query("communityStripeCustomers").withIndex("by_account_customer",
    q => q.eq("providerAccountId", account).eq("providerCustomerId", customer)).unique();
  return !owner || owner.userId === userId;
}

export async function describeMemberSubscription(ctx: QueryCtx, payment: Payment, userId: Id<"users">): Promise<MemberSubscription | null> {
  const { communityId } = payment;
  if (payment.userId !== userId || !payment.providerSubscriptionId) return null;
  // A refund or dispute can end paid access while Stripe still renews the
  // membership. Let this payer stop renewal without opening a payment portal.
  const held = !("channelId" in payment) && payment.status === "ended"
    && payment.riskAccessState === "revoked" && !payment.providerCanceled;
  const status = held ? "payment_hold" : payment.status;
  if (status !== "active" && status !== "past_due" && status !== "cancel_at_period_end" && status !== "payment_hold") return null;
  // An expired payment must still be recoverable from personal Billing.
  // Use view (live community, unblocked) plus ownership, never grant chat here.
  const [community, membership] = await Promise.all([
    ctx.db.get(communityId), getUniqueCommunityMembershipByPair({ ctx, communityId, userId }),
  ]);
  if (!community || !membership || (!communityMembershipRowIsActive(membership) && !(held && membership.state === "payment_hold"))) return null;
  const lens = await resolveCommunityLens({ ctx, community, membership, userId });
  if (!lens.can.view) return null;
  const common = {
    id: payment._id, communityId, updatedAt: payment.updatedAt, status,
    periodEnd: payment.currentPeriodEndAt ?? null,
  } as const;
  if ("channelId" in payment) {
    if (!payment.grantedAt || payment.refundDue || payment.cancelDue || !(await podPaymentReachable(ctx, payment))) return null;
    const pod = await ctx.db.get(payment.channelId);
    if (!pod || pod.communityId !== communityId || pod.accessMode !== "restricted") return null;
    return {
      ...common, channelId: payment.channelId, title: pod.name + " · " + community.name,
      amount: payment.amountBaseUnits, currency: payment.currency, decimals: 2, period: "monthly",
      cancellation: status === "cancel_at_period_end" || payment.cancelAtPeriodEnd ? "confirmed" : null,
    };
  }
  if (payment.source !== "stripe" || (!held && payment.riskAccessState === "revoked") || payment.providerCanceled) return null;
  if (membership._id !== payment.membershipId) return null;
  const price = await ctx.db.get(payment.pricePointId);
  if (!price || price.communityId !== communityId || (price.billingPeriod !== "monthly" && price.billingPeriod !== "annual")) return null;
  if (held) {
    const { providerAccountId: account, providerCustomerId: customer } = payment;
    if (!account || !customer || price.providerAccountId !== account || !(await customerMatches(ctx, userId, account, customer))) return null;
  }
  return {
    ...common, title: community.name, channelId: null,
    amount: price.amountBaseUnits, currency: price.currency, decimals: price.currencyDecimals, period: price.billingPeriod,
    cancellation: payment.cancelRequestState ?? (payment.cancelRequestedAt ? "pending"
      : payment.cancelAtPeriodEnd || status === "cancel_at_period_end" ? "confirmed" : null),
  };
}

export const listMySubscriptions = query({
  args: { authSubject: v.optional(v.string()), communityId: v.optional(v.id("communities")) },
  handler: async (ctx, args): Promise<MemberSubscription[]> => {
    const userId = await resolveUserIdForAuthenticatedRequest({ ctx, authSubject: args.authSubject });
    // A community's settings show only the membership. Personal Billing also
    // includes each separate pod invoice, including those from old email links.
    const subscriptions = args.communityId
      ? await ctx.db.query("communitySubscriptions").withIndex("by_community_user", q =>
          q.eq("communityId", args.communityId!).eq("userId", userId)).collect()
      : await ctx.db.query("communitySubscriptions").withIndex("by_user", q => q.eq("userId", userId)).collect();
    const pods = args.communityId ? [] : await ctx.db.query("communityPodPayments")
      .withIndex("by_user", q => q.eq("userId", userId)).collect();
    const items = await Promise.all([...subscriptions, ...pods].map(row => describeMemberSubscription(ctx, row, userId)));
    return items.filter((row): row is MemberSubscription => row !== null)
      .sort((a, b) => Number(b.status === "past_due") - Number(a.status === "past_due") || a.title.localeCompare(b.title));
  },
});

const selection = {
  authSubject: v.optional(v.string()),
  id: v.union(v.id("communitySubscriptions"), v.id("communityPodPayments")),
  updatedAt: v.number(),
};

export const billingTargetInternal = internalQuery({
  args: selection,
  handler: async (ctx, args): Promise<Target> => {
    const userId = await resolveUserIdForAuthenticatedRequest({ ctx, authSubject: args.authSubject });
    const payment = await ctx.db.get(args.id);
    if (!payment || payment.updatedAt !== args.updatedAt || payment.status === "ended"
      || !(await describeMemberSubscription(ctx, payment, userId))) {
      throw new Error("member_billing_changed");
    }
    const { providerSubscriptionId: subscription, providerAccountId: account, providerCustomerId: customer } = payment;
    if (!subscription || !account || !customer) throw new Error("member_billing_unavailable");
    if (!(await customerMatches(ctx, userId, account, customer))) throw new Error("member_billing_unavailable");
    return { payment, subscription, account, customer };
  },
});

function stripeLink(raw: string | null | undefined, host: string): string {
  if (!raw || new URL(raw).origin !== "https://" + host) throw new Error("member_billing_unavailable");
  return raw;
}

export const openMyBilling = action({
  args: { ...selection, mode: v.union(v.literal("payment"), v.literal("refresh")) },
  handler: async (ctx, { mode, ...selected }): Promise<{ url: string | null }> => {
    const resolve = (): Promise<Target> => ctx.runQuery(internal.communityMemberBilling.billingTargetInternal, selected);
    const { payment, subscription, account, customer } = await resolve();
    const stripe = getStripeClient();
    const options = { stripeAccount: account };
    const live = await stripe.subscriptions.retrieve(subscription, { expand: ["latest_invoice"] }, options);
    if (live.id !== subscription || live.customer !== customer) throw new Error("member_billing_unavailable");
    const recheck = async () => {
      const checked = await resolve();
      if (checked.account !== account || checked.subscription !== subscription || checked.customer !== customer) {
        throw new Error("member_billing_changed");
      }
    };
    await recheck();

    if (mode === "refresh") {
      // A direct Stripe read is provider evidence. A browser return is not.
      const { cycleStartedAt, cycleEndsAt } = readStripeSubscriptionCycle(live);
      const status = normalizeStripeCommunitySubscriptionStatus({
        subscriptionStatus: live.status, cancelAtPeriodEnd: live.cancel_at_period_end,
      });
      const priceId = live.items?.data[0]?.price?.id;
      if (status !== "ended" && status !== "canceled" && (!cycleEndsAt || !priceId
        || live.items.data.length !== 1 || ("channelId" in payment && payment.providerPriceId !== priceId))) {
        throw new Error("member_billing_unavailable");
      }
      if ("channelId" in payment) {
        const result = await syncPodPaymentFromStripeSubscription(ctx, {
          paymentId: payment._id, providerAccountId: account, subscription: live,
          providerEventAt: null, expectedUpdatedAt: payment.updatedAt,
        });
        if (result.ignored) throw new Error("member_billing_changed");
      } else {
        const result = await ctx.runMutation(internal.communityCommerce.syncCommunitySubscriptionLifecycleInternal, {
          communityId: payment.communityId, userId: payment.userId, pricePointId: payment.pricePointId,
          expectedSnapshot: { id: payment._id, updatedAt: payment.updatedAt },
          source: "stripe", providerAccountId: account, providerCustomerId: customer,
          providerSubscriptionId: subscription, providerPriceId: priceId,
          status, cancelAtPeriodEnd: live.cancel_at_period_end,
          currentPeriodStartIso: cycleStartedAt ? new Date(cycleStartedAt).toISOString() : null,
          currentPeriodEndIso: cycleEndsAt ? new Date(cycleEndsAt).toISOString() : null,
        });
        if (result.ignored) throw new Error("member_billing_changed");
      }
      return { url: null };
    }

    // Pay the original invoice, including a failed upgrade. Never create a
    // second subscription or silently start a charge from this action.
    if (live.status !== "active" && live.status !== "trialing" && live.status !== "past_due") {
      throw new Error("member_billing_changed");
    }
    const invoice = live.latest_invoice;
    if (invoice && typeof invoice !== "string" && invoice.status === "open" && invoice.amount_remaining > 0) {
      const linked = invoice.parent?.subscription_details?.subscription;
      if (invoice.customer !== customer || linked !== subscription) throw new Error("member_billing_unavailable");
      return { url: stripeLink(invoice.hosted_invoice_url, "invoice.stripe.com") };
    }
    if (live.status === "past_due") throw new Error("member_billing_unavailable");
    const return_url = readCanonicalPublicAppOrigin() + MEMBER_BILLING_PATH;
    const portal = await stripe.billingPortal.sessions.create({
      customer, return_url,
      flow_data: { type: "payment_method_update", after_completion: { type: "redirect", redirect: { return_url } } },
    }, options);
    await recheck();
    return { url: stripeLink(portal.url, "billing.stripe.com") };
  },
});
