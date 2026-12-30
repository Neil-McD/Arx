import { communityAtAddress } from "./communityAddresses";
import { approvedCheckout, inspectCheckout, mixedCheckPending } from "./communityCheckoutApproval";
import { memberAccessChanged } from "./communityPlanPods";
import { BASE_TIER_KEY } from "./communityHeldTiers";
import { notifyConnectedAppsMemberOutcome } from "./connectedAppNotify";
import { internal } from "./_generated/api";
import { internalAction, internalMutation, internalQuery } from "./_generated/server";
import { v } from "convex/values";
import {
  getStripeClient,
  requireStripeConnectWebhookConfiguration,
} from "./stripeCore";
import {
  fillCheckoutSuccessUrl,
  type CommunityLike,
  type CommunityPricePointLike,
  newOpaqueToken,
  normalizeBillingPeriod,
  normalizeSessionId,
  normalizeSlug,
  normalizeStripeCommunitySubscriptionStatus,
  resolveCheckoutPricePoint,
} from "./billingCore";
import {
  adjustCommunityActiveMemberCountForMembershipTransition,
  type CommunityMembershipLike,
  communityMembershipRowIsActive,
  communityMembershipState,
  communitySubscriptionStatusGrantsAccess,
  getUniqueCommunityMembershipByPair,
  hasActiveAppGrant,
  normalizeCommunitySubscriptionStatus,
  parseIsoMs,
  requireCommunityChatAccess,
  requireCommunityUserNotBlocked,
  resolveCommunityEntryPolicy,
} from "./communityCore";
import { communityMembershipRequiresManagerReapproval } from "./platformHomeCommunity";
import {
  communityMembershipStateAfterSubscriptionUpdate,
  endedCommunityMembershipFields,
} from "./communityMembershipLifecycle";
import { communitySubscriptionBlocksCheckout, communitySubscriptionStatusFields } from "./communitySubscriptionLifecycle";
import { enqueueCommunityBillingIssueEmailInternal } from "./emailEvents";
import { recordCriticalAuditEventBestEffort } from "./criticalAudit";
import {
  acquisitionAttributionRowPatch,
  distributionAttributionStripeMetadata,
  normalizeCommunityAcquisitionAttribution,
  type CommunityAcquisitionAttribution,
} from "./distributionAttributionCore";
import {
  attachCommunityCheckoutToUser,
  guestCheckoutAllowed,
  settleCommunityCheckout,
  sha256Hex,
  verifiedUserIdForEmail,
} from "./communityCheckoutBuyer";
import { normalizeAuthRelinkEmail } from "../shared/authRelinkPolicy";
import {
  canReceiveCommunityRevenue,
  getStripeConnectDestinationAccountId,
  isStripeConnectCheckoutCapabilityError,
  type StripeConnectRevenueDestinationLike,
} from "./stripeConnectAccountCore";
import { POLYNET_COMMUNITY_PLATFORM_FEE_BPS } from "../shared/founderPlan";
import { schedulePodBillingCheck } from "./communityPodBillingCheck";
import { syncCommunityMemberSearchEntry } from "./communityMemberSearch";
import { markCommunityMemberViewCountsStale } from "./communityMemberRecords";
import { markCommunityBillingSummaryStale } from "./communityAnalyticsRollups";
import { requireCommunityProviderAccountMatch } from "./communityCommerceCore";
import {
  communityIsActive,
  communityLifecycleGenerationMatches,
  normalizeCommunityLifecycle,
} from "../shared/communityLifecycle";
import {
  cancelAndRefundDuplicateSubscription,
  cancelStripeSubscriptionIfActive,
  expireStripeCheckoutSessionIfOpen,
} from "./stripeSubscriptionCancellation";
import { recordCommunityJoinStarted } from "./communityFunnelEvents";

type CommunityCheckoutSessionRow = {
  _id: any;
  sessionId: string;
  mode: string;
  communityId?: any;
  communityLifecycleGeneration?: number;
  billingPeriod?: string;
  pricePointId?: any;
  amountBaseUnits?: number;
  currency?: string;
  currencyDecimals?: number;
  ownerUserId?: any;
  status: "pending" | "complete" | "expired";
  expiresAt: number;
  providerCheckoutSessionId?: string;
  providerAccountId?: string;
  providerCustomerId?: string;
  providerSubscriptionId?: string;
  sourceProviderInvoiceId?: string;
  sourceProviderPaymentIntentId?: string;
  sourceProviderChargeId?: string;
  providerPriceId?: string;
  currentPeriodStartAt?: number;
  currentPeriodEndAt?: number;
  communitySubscriptionStatus?: "active" | "past_due" | "cancel_at_period_end" | "canceled" | "ended";
  cancelAtPeriodEnd?: boolean;
  createdAt: number;
  updatedAt: number;
};

function normalizeStripeObjectId(raw: unknown, code: string): string {
  const value = String(raw ?? "").trim();
  if (!value) throw new Error(code);
  return value;
}

export const getCommunityStripeCustomerInternal = internalQuery({
  args: {
    userId: v.id("users"),
    providerAccountId: v.string(),
  },
  handler: async (ctx, args) => {
    const providerAccountId = normalizeStripeObjectId(
      args.providerAccountId,
      "provider_account_id_required",
    );
    return await ctx.db
      .query("communityStripeCustomers" as any)
      .withIndex("by_user_account", (q: any) =>
        q.eq("userId", args.userId).eq("providerAccountId", providerAccountId),
      )
      .first();
  },
});

export const attachCommunityStripeCustomerInternal = internalMutation({
  args: {
    userId: v.id("users"),
    providerAccountId: v.string(),
    providerCustomerId: v.string(),
    replacesProviderCustomerId: v.optional(v.union(v.string(), v.null())),
    email: v.optional(v.union(v.string(), v.null())),
    nowMs: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const nowMs = args.nowMs ?? Date.now();
    const providerAccountId = normalizeStripeObjectId(
      args.providerAccountId,
      "provider_account_id_required",
    );
    const providerCustomerId = normalizeStripeObjectId(
      args.providerCustomerId,
      "provider_customer_id_required",
    );
    const replacesProviderCustomerId = String(
      args.replacesProviderCustomerId ?? "",
    ).trim();
    const email = String(args.email ?? "").trim().toLowerCase() || undefined;
    const customerOwner = await ctx.db
      .query("communityStripeCustomers" as any)
      .withIndex("by_account_customer", (q: any) =>
        q.eq("providerAccountId", providerAccountId).eq("providerCustomerId", providerCustomerId),
      )
      .first();
    if (customerOwner && String(customerOwner.userId) !== String(args.userId)) {
      throw new Error("community_stripe_customer_owner_conflict");
    }
    const existing = await ctx.db
      .query("communityStripeCustomers" as any)
      .withIndex("by_user_account", (q: any) =>
        q.eq("userId", args.userId).eq("providerAccountId", providerAccountId),
      )
      .first();
    if (existing) {
      if (String(existing.providerCustomerId) !== providerCustomerId) {
        if (String(existing.providerCustomerId) !== replacesProviderCustomerId) {
          throw new Error("community_stripe_customer_identity_conflict");
        }
        await ctx.db.patch(existing._id, {
          providerCustomerId,
          email,
          updatedAt: nowMs,
        });
        return { providerCustomerId, attached: true, replaced: true };
      }
      await ctx.db.patch(existing._id, { email, updatedAt: nowMs });
      return { providerCustomerId, attached: false };
    }
    await ctx.db.insert("communityStripeCustomers" as any, {
      userId: args.userId,
      provider: "stripe",
      providerAccountId,
      providerCustomerId,
      email,
      createdAt: nowMs,
      updatedAt: nowMs,
    });
    return { providerCustomerId, attached: true };
  },
});

export async function ensureCommunityStripeCustomerForUser(args: {
  ctx: any;
  userId: any;
  email?: string | null;
  providerAccountId: string;
  nowMs: number;
}): Promise<string> {
  const providerAccountId = normalizeStripeObjectId(
    args.providerAccountId,
    "provider_account_id_required",
  );
  const existing = await args.ctx.runQuery(
    internal.communityCommerce.getCommunityStripeCustomerInternal as any,
    { userId: args.userId, providerAccountId },
  );
  const existingCustomerId = String(existing?.providerCustomerId ?? "").trim();
  const stripe = getStripeClient();
  if (existingCustomerId) {
    try {
      const customer = await stripe.customers.retrieve(
        existingCustomerId,
        {},
        { stripeAccount: providerAccountId },
      );
      if (!Boolean((customer as { deleted?: boolean }).deleted)) return existingCustomerId;
    } catch (error: any) {
      if (error?.statusCode !== 404 && error?.code !== "resource_missing") throw error;
    }
  }
  const customer = await stripe.customers.create(
    {
      email: String(args.email ?? "").trim().toLowerCase() || undefined,
      metadata: { polynet_user_id: String(args.userId) },
    },
    {
      stripeAccount: providerAccountId,
      idempotencyKey: `community-customer:${providerAccountId}:${String(args.userId)}:${existingCustomerId || "initial"}`,
    },
  );
  const attached = await args.ctx.runMutation(
    internal.communityCommerce.attachCommunityStripeCustomerInternal as any,
    {
      userId: args.userId,
      providerAccountId,
      providerCustomerId: customer.id,
      replacesProviderCustomerId: existingCustomerId || null,
      email: args.email ?? null,
      nowMs: args.nowMs,
    },
  );
  return normalizeStripeObjectId(
    attached?.providerCustomerId,
    "provider_customer_id_required",
  );
}

export const syncCommunitySubscriptionLifecycleInternal = internalMutation({
  args: {
    communityId: v.id("communities"),
    userId: v.id("users"),
    source: v.union(v.literal("stripe"), v.literal("external_sync")),
    status: v.string(),
    pricePointId: v.optional(v.id("communityPricePoints")),
    providerAccountId: v.optional(v.union(v.string(), v.null())),
    providerPriceId: v.optional(v.union(v.string(), v.null())),
    providerSubscriptionId: v.optional(v.union(v.string(), v.null())),
    providerCustomerId: v.optional(v.union(v.string(), v.null())),
    currentPeriodStartIso: v.optional(v.union(v.string(), v.null())),
    currentPeriodEndIso: v.optional(v.union(v.string(), v.null())),
    cancelAtPeriodEnd: v.optional(v.union(v.boolean(), v.null())),
    revokedReason: v.optional(v.string()),
    preserveRiskRevocation: v.optional(v.boolean()),
    providerEventCreatedAt: v.optional(v.number()),
    isRiskRevocation: v.optional(v.boolean()),
    isTerminalCancellation: v.optional(v.boolean()),
    // A member's fresh Stripe read must never overwrite a later notice or a repurchase.
    expectedSnapshot: v.optional(v.object({ id: v.id("communitySubscriptions"), updatedAt: v.number() })),
    allowRiskRestoration: v.optional(v.boolean()),
    nowMs: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const nowMs = args.nowMs ?? Date.now();
    const source = args.source;
    const providerAccountId = String(args.providerAccountId ?? "").trim();
    if (source === "stripe" && !providerAccountId) {
      throw new Error("community_subscription_provider_account_required");
    }
    const normalizedStatus = normalizeCommunitySubscriptionStatus(args.status);
    if (!normalizedStatus) throw new Error("community_subscription_status_invalid");
    let status = normalizedStatus;
    const community = (await ctx.db.get(args.communityId)) as CommunityLike | null;
    if (!community) throw new Error("community_not_found");
    // Archive freezes membership state. Provider webhooks remain valid billing
    // evidence, but they cannot reactivate or revoke the frozen product model.
    // The archive billing worker owns the terminal local subscription write.
    if (!communityIsActive(community)) {
      return {
        ok: true,
        ignored: true,
        reason: "community_archived",
        community_id: String(args.communityId),
        user_id: String(args.userId),
        subscription_status: "ended",
      };
    }
    const membership = (await ctx.db
      .query("communityMemberships")
      .withIndex("by_community_user", (q: any) => q.eq("communityId", args.communityId).eq("userId", args.userId))
      .first()) as CommunityMembershipLike | null;
    if (!membership) throw new Error("community_membership_not_found");

    const currentRows = (await ctx.db
      .query("communitySubscriptions" as any)
      .withIndex("by_membership", (q: any) => q.eq("membershipId", membership._id))
      .collect()) as Array<Record<string, any>>;
    const current =
      currentRows
        .filter((row) =>
          source !== "stripe" ||
          String(row.providerAccountId ?? "").trim() === providerAccountId
        )
        .slice()
        .sort((a, b) => {
          const aMatch =
            String(a.providerSubscriptionId ?? "").trim() &&
            String(a.providerSubscriptionId ?? "").trim() === String(args.providerSubscriptionId ?? "").trim();
          const bMatch =
            String(b.providerSubscriptionId ?? "").trim() &&
            String(b.providerSubscriptionId ?? "").trim() === String(args.providerSubscriptionId ?? "").trim();
          if (aMatch !== bMatch) return aMatch ? -1 : 1;
          return Number(b.updatedAt ?? 0) - Number(a.updatedAt ?? 0);
        })[0] ?? null;
    // Allow follow-up Stripe webhooks (e.g. subscription.deleted or dispute won) even after
    // a free-community or app-grant-backed member dropped back from accessSource="paid_subscription",
    // provided a matching subscription row already exists on this membership.
    if (String(membership.accessSource ?? "").trim().toLowerCase() !== "paid_subscription" && !current) {
      throw new Error("community_membership_not_subscription");
    }
    const currentSource = String(current?.source ?? "")
      .trim()
      .toLowerCase();
    if (
      currentSource &&
      currentSource !== "stripe" &&
      currentSource !== "external_sync"
    ) {
      throw new Error("community_subscription_source_invalid");
    }
    if (currentSource && currentSource !== source) {
      return {
        ok: true,
        ignored: true,
        reason: "community_subscription_source_conflict",
        community_id: String(args.communityId),
        user_id: String(args.userId),
        price_point_id: String(current?.pricePointId ?? membership.pricePointId ?? ""),
        source: currentSource,
        subscription_status: String(current?.status ?? status),
      };
    }
    const currentProviderAccountId = String(current?.providerAccountId ?? "").trim();
    if (
      source === "stripe" &&
      currentProviderAccountId &&
      currentProviderAccountId !== providerAccountId
    ) {
      throw new Error("community_subscription_provider_account_mismatch");
    }
    const previousStatus = String(current?.status ?? "")
      .trim()
      .toLowerCase();

    let pricePointId = args.pricePointId ?? current?.pricePointId ?? membership.pricePointId ?? undefined;
    const providerPriceId = String(args.providerPriceId ?? "").trim();
    // Stripe bills what the subscription is on now: when it moved to another of
    // this community's prices (a member changing plan), that price is theirs.
    if (pricePointId && providerPriceId && source === "stripe") {
      const recorded = await ctx.db.get(pricePointId) as CommunityPricePointLike | null;
      if (recorded && String(recorded.providerPriceId ?? "").trim() !== providerPriceId) {
        const moved = ((await ctx.db.query("communityPricePoints" as any)
          .withIndex("by_community", (q: any) => q.eq("communityId", args.communityId)).collect()) as CommunityPricePointLike[])
          .find((row) => String(row.providerPriceId ?? "").trim() === providerPriceId && String(row.providerAccountId ?? "").trim() === providerAccountId);
        if (moved) pricePointId = moved._id;
      }
    }
    if (!pricePointId && providerPriceId) {
      const pricePoints = (await ctx.db
        .query("communityPricePoints" as any)
        .withIndex("by_community", (q: any) => q.eq("communityId", args.communityId))
        .collect()) as CommunityPricePointLike[];
      const matched = pricePoints.find((row) =>
        String(row.providerPriceId ?? "").trim() === providerPriceId &&
        (
          source !== "stripe" ||
          String(row.providerAccountId ?? "").trim() === providerAccountId
        )
      ) ?? null;
      pricePointId = matched?._id;
    }
    if (!pricePointId) throw new Error("community_subscription_price_point_required");

    const currentPeriodStartAt = parseIsoMs(args.currentPeriodStartIso);
    const currentPeriodEndAt = parseIsoMs(args.currentPeriodEndIso);
    let cancelAtPeriodEnd =
      args.cancelAtPeriodEnd === null
        ? false
        : Boolean(args.cancelAtPeriodEnd ?? current?.cancelAtPeriodEnd);
    // The member left (cancelRequestedAt) but Stripe still says it renews: keep
    // their leave (billing stops at the period's end) and ask Stripe again.
    const cancelRequestedAt = typeof current?.cancelRequestedAt === "number" ? current.cancelRequestedAt : null;
    let reCancel = false;
    // Only for the very subscription they left: a later purchase is a new subscription.
    const incomingId = String(args.providerSubscriptionId ?? "").trim();
    const sameSubscription = Boolean(current?.providerSubscriptionId)
      && (!incomingId || incomingId === String(current?.providerSubscriptionId).trim());

    if (args.expectedSnapshot) {
      if (!incomingId || !sameSubscription || current?._id !== args.expectedSnapshot.id
        || current?.updatedAt !== args.expectedSnapshot.updatedAt || current?.providerCanceled
        || current?.providerCustomerId !== args.providerCustomerId || current?.riskAccessState === "revoked"
        || !communityMembershipRowIsActive(membership) || !communitySubscriptionStatusGrantsAccess(current.status)) {
        throw new Error("member_billing_changed");
      }
      if (communitySubscriptionStatusGrantsAccess(status)) {
        const price = await ctx.db.get(pricePointId) as CommunityPricePointLike | null;
        if (!price || price.communityId !== args.communityId || !providerPriceId
          || price.providerPriceId !== providerPriceId || price.providerAccountId !== providerAccountId) {
          throw new Error("member_billing_unavailable");
        }
      }
    }
    const before = communityMembershipState(membership)!;
    const providerEventCreatedAt =
      typeof args.providerEventCreatedAt === "number" && Number.isFinite(args.providerEventCreatedAt)
        ? Math.floor(args.providerEventCreatedAt)
        : null;
    const revokedReasonNormalized = String(args.revokedReason ?? "").trim().toLowerCase();
    const isRiskRevocation =
      args.isRiskRevocation === true ||
      (status === "ended" && (
        revokedReasonNormalized === "subscription_refunded" ||
        revokedReasonNormalized === "subscription_dispute_opened" ||
        revokedReasonNormalized === "subscription_dispute_lost"
      ));
    const isTerminalCancellation =
      args.isTerminalCancellation === true ||
      String(args.status ?? "").trim().toLowerCase() === "canceled";
    const wasTerminallyCanceled = sameSubscription && Boolean(current?.providerCanceled);
    const hasRiskHold =
      sameSubscription && (current?.riskAccessState === "revoked" || before === "payment_hold");
    const riskChangedAt =
      typeof current?.riskStateChangedAt === "number"
        ? current.riskStateChangedAt
        : typeof current?.lastProviderEventCreatedAt === "number"
          ? current.lastProviderEventCreatedAt
          : 0;
    const riskRestorationAuthorized = Boolean(
      hasRiskHold &&
      providerEventCreatedAt !== null &&
      args.allowRiskRestoration === true &&
      providerEventCreatedAt > riskChangedAt,
    );

    // A routine subscription update is never proof a refund was superseded.
    // Only a strictly newer recorded restoration can beat the old refund.
    if (sameSubscription && isRiskRevocation && revokedReasonNormalized === "subscription_refunded"
      && current?.riskAccessState === "clear" && typeof current.riskStateChangedAt === "number"
      && providerEventCreatedAt !== null && providerEventCreatedAt < current.riskStateChangedAt) {
      return { ok: true, ignored: true, reason: "community_subscription_refund_superseded" };
    }

    // Out-of-order / replayed Stripe webhook guard (mirrors founderBilling.ts):
    // ignore older events for the same subscription, and never let a routine
    // event resurrect a terminally canceled subscription (while still allowing
    // recoverable paused/unpaid subscriptions to resume on newer active events).
    if (
      sameSubscription &&
      providerEventCreatedAt !== null &&
      !isRiskRevocation &&
      !riskRestorationAuthorized
    ) {
      if (
        typeof current?.lastProviderEventCreatedAt === "number" &&
        providerEventCreatedAt < current.lastProviderEventCreatedAt
      ) {
        return {
          ok: true,
          ignored: true,
          reason: "community_subscription_event_stale",
          community_id: String(args.communityId),
          user_id: String(args.userId),
          price_point_id: String(pricePointId),
          source,
          subscription_status: String(current?.status ?? status),
        };
      }
      if (
        previousStatus === "ended" &&
        wasTerminallyCanceled &&
        status !== "ended" &&
        !hasRiskHold
      ) {
        return {
          ok: true,
          ignored: true,
          reason: "community_subscription_already_ended",
          community_id: String(args.communityId),
          user_id: String(args.userId),
          price_point_id: String(pricePointId),
          source,
          subscription_status: "ended",
        };
      }
    }

    // Capture Stripe's answer before applying the local access hold. An
    // ended entitlement alone cannot confirm a request to stop renewal.
    const providerStopping = status === "cancel_at_period_end" || args.cancelAtPeriodEnd === true || isTerminalCancellation;
    const providerRenewing = status === "active" || status === "past_due";
    // Only a newer payment or a won dispute can lift a payment hold.
    const preserveRiskRevocation =
      args.preserveRiskRevocation === true ||
      (hasRiskHold && providerEventCreatedAt !== null && !riskRestorationAuthorized && !isRiskRevocation);
    if (preserveRiskRevocation && hasRiskHold && !isRiskRevocation) {
      status = "ended";
      cancelAtPeriodEnd = false;
    }

    // The stored flag also records local intent. Only Stripe's own answer
    // confirms that renewal has stopped. A partial event preserves the request.
    if (cancelRequestedAt !== null && sameSubscription && providerRenewing && !providerStopping) {
      if (status === "active") status = "cancel_at_period_end";
      cancelAtPeriodEnd = true;
      reCancel = args.cancelAtPeriodEnd === false && Boolean(incomingId);
    }
    const statusFields = communitySubscriptionStatusFields({ status, cancelAtPeriodEnd, current: current as any, nowMs });
    const nextProviderSubscriptionId =
      String(args.providerSubscriptionId ?? "").trim() ||
      String(current?.providerSubscriptionId ?? "").trim() ||
      undefined;
    const nextProviderCustomerId =
      String(args.providerCustomerId ?? "").trim() ||
      String(current?.providerCustomerId ?? "").trim() ||
      undefined;
    const nextLastProviderEventCreatedAt =
      providerEventCreatedAt !== null
        ? Math.max(
          providerEventCreatedAt,
          sameSubscription && typeof current?.lastProviderEventCreatedAt === "number"
            ? current.lastProviderEventCreatedAt
            : 0,
        )
        : sameSubscription
          ? current?.lastProviderEventCreatedAt
          : undefined;
    const nextProviderCanceled = isTerminalCancellation
      ? true
      : !sameSubscription
        ? undefined
        : current?.providerCanceled;
    const nextRiskAccessState = isRiskRevocation
      ? ("revoked" as const)
      : riskRestorationAuthorized || !sameSubscription || (!preserveRiskRevocation && communitySubscriptionStatusGrantsAccess(status))
        ? ("clear" as const)
        : current?.riskAccessState;
    const nextRiskStateChangedAt = isRiskRevocation
      ? Math.max(providerEventCreatedAt ?? nowMs, riskChangedAt)
      : riskRestorationAuthorized
        ? providerEventCreatedAt ?? nowMs
        : !sameSubscription
          ? undefined
          : current?.riskStateChangedAt;

    // Stripe rolls the billing cycle forward before a renewal is collected.
    // An unpaid invoice must not buy the next term or a higher tier. Both
    // webhooks and member-initiated refreshes write through this path.
    const unpaidRenewal = source === "stripe" && sameSubscription && status === "past_due";
    if (unpaidRenewal && current?.pricePointId) pricePointId = current.pricePointId;
    const previousPeriodEndAt = current?.currentPeriodEndAt;
    const previousCancelAtPeriodEnd = Boolean(
      current?.cancelAtPeriodEnd || previousStatus === "cancel_at_period_end",
    );
    const patch = {
      source: currentSource === "stripe" || currentSource === "external_sync" ? current?.source : source,
      pricePointId,
      providerAccountId: providerAccountId || current?.providerAccountId,
      providerSubscriptionId: nextProviderSubscriptionId,
      providerCustomerId: nextProviderCustomerId,
      currentPeriodStartAt: unpaidRenewal ? current?.currentPeriodStartAt : currentPeriodStartAt ?? current?.currentPeriodStartAt,
      currentPeriodEndAt: unpaidRenewal ? previousPeriodEndAt : currentPeriodEndAt ?? previousPeriodEndAt,
      lastProviderEventCreatedAt: nextLastProviderEventCreatedAt,
      providerCanceled: nextProviderCanceled,
      cancelRequestedAt: sameSubscription ? current?.cancelRequestedAt : undefined,
      cancelRequestState: sameSubscription && cancelRequestedAt !== null
        ? providerStopping ? "confirmed" as const : reCancel ? "pending" as const : current?.cancelRequestState
        : undefined,
      riskAccessState: nextRiskAccessState,
      riskStateChangedAt: nextRiskStateChangedAt,
      ...statusFields,
      updatedAt: nowMs,
    };
    const periodEndChanged = patch.currentPeriodEndAt !== previousPeriodEndAt;
    const cancelAtPeriodEndChanged =
      Boolean((patch as { cancelAtPeriodEnd?: boolean }).cancelAtPeriodEnd || status === "cancel_at_period_end") !==
      previousCancelAtPeriodEnd;

    if (reCancel) {
      await ctx.scheduler.runAfter(0, internal.communityAdmin.cancelCommunitySubscriptionsAtPeriodEndInternal, {
        targets: [{ providerSubscriptionId: String(nextProviderSubscriptionId), providerAccountId: providerAccountId || current?.providerAccountId || null }],
      });
    }
    if (current) {
      await ctx.db.patch(current._id, patch);
    } else {
      await ctx.db.insert("communitySubscriptions" as any, {
        communityId: args.communityId,
        userId: args.userId,
        membershipId: membership._id,
        createdAt: nowMs,
        ...patch,
      });
    }

    const grantsAccess = communitySubscriptionStatusGrantsAccess(status);
    const revokedReason = String(args.revokedReason ?? "")
      .trim()
      .slice(0, 160) || `subscription_${status}`;
    const afterPayment = communityMembershipStateAfterSubscriptionUpdate({
      current: before,
      grantsAccess,
      liftsHold: !preserveRiskRevocation,
      reason: revokedReason,
    });
    const entryPolicy = resolveCommunityEntryPolicy(community as any);
    // One door: the Polynet subscription ending doesn't end access when the
    // community itself is free/approval (member drops cleanly back to free base
    // membership) or when an active outside-app sale still grants access.
    const isFreeEntryCommunity = entryPolicy !== "paid_subscription";
    const dropBackToFree = before === "active" && !grantsAccess && isFreeEntryCommunity;
    const keptActiveByAppGrant =
      before === "active" && afterPayment !== "active" && !isFreeEntryCommunity && await hasActiveAppGrant(ctx, args.communityId, args.userId);
    const next = dropBackToFree || keptActiveByAppGrant
      ? "active" as const
      : afterPayment;
    const clearPaidTierBinding = dropBackToFree || keptActiveByAppGrant;
    const restorePaidTierAccessSource =
      !clearPaidTierBinding &&
      grantsAccess &&
      next === "active" &&
      String(membership.accessSource ?? "").trim().toLowerCase() !== "paid_subscription";
    const nextPricePointId = clearPaidTierBinding ? undefined : pricePointId;
    const nextAccessSource = dropBackToFree
      ? (entryPolicy === "approval" ? ("manual_grant" as const) : ("free_grant" as const))
      : keptActiveByAppGrant
        ? ("app_grant" as const)
        : restorePaidTierAccessSource
          ? ("paid_subscription" as const)
          : undefined;
    const reactivated = before !== "active" && next === "active";
    const stateFields = next === before
      ? {}
      : next === "active"
        ? {
            state: "active" as const, revokedAt: undefined, revokedReason: undefined, updatedAt: nowMs,
            connectedAppGeneration: (membership.connectedAppGeneration ?? 0) + 1,
          }
        : endedCommunityMembershipFields({ membership, to: next, reason: revokedReason, nowMs });
    const updatedMembership = {
      ...membership,
      pricePointId: nextPricePointId,
      ...(nextAccessSource ? { accessSource: nextAccessSource } : {}),
      ...stateFields,
      activationSequence: reactivated
        ? Math.max(1, Math.floor(Number(membership.activationSequence ?? 1))) + 1
        : membership.activationSequence,
      activatedAt: reactivated ? nowMs : membership.activatedAt,
      updatedAt: nowMs,
    } as CommunityMembershipLike;
    if (before === "active" && next !== "active") {
      await schedulePodBillingCheck(ctx, { communityId: args.communityId, userId: args.userId });
    }
    const accessChanged =
      before !== next ||
      clearPaidTierBinding ||
      restorePaidTierAccessSource ||
      String(nextPricePointId ?? "") !== String(membership.pricePointId ?? "");
    await ctx.db.patch(membership._id, {
      pricePointId: nextPricePointId,
      ...(nextAccessSource ? { accessSource: nextAccessSource } : {}),
      ...stateFields,
      activationSequence: updatedMembership.activationSequence,
      activatedAt: updatedMembership.activatedAt,
      updatedAt: nowMs,
    });
    await adjustCommunityActiveMemberCountForMembershipTransition({
      ctx,
      communityId: args.communityId,
      before: membership,
      after: updatedMembership,
    });
    if (before !== next) {
      await syncCommunityMemberSearchEntry(ctx, {
        communityId: args.communityId,
        userId: args.userId,
        role: membership.role,
        active: next === "active",
        nowMs,
      });
    }
    await markCommunityMemberViewCountsStale(ctx, args.communityId, nowMs);
    await markCommunityBillingSummaryStale(ctx, args.communityId, nowMs);
    // Recorded: their plan's pods follow, then connected apps hear of it. The
    // subscription's own status, period end, and cancel-at-period-end flag count
    // too so connected apps receive renewal and cancellation updates without polling.
    if (accessChanged || status !== previousStatus || periodEndChanged || cancelAtPeriodEndChanged) {
      await memberAccessChanged(ctx, args.communityId, args.userId);
    }
    if (reactivated) {
      try {
        const nextSequence = Math.max(1, Math.floor(Number(updatedMembership.activationSequence ?? 1)));
        await notifyConnectedAppsMemberOutcome({
          ctx,
          communityId: args.communityId,
          userId: args.userId,
          type: "member.joined",
          dedupeKey: `member.joined:${String(args.userId)}:${nextSequence}`,
          occurredAtMs: nowMs,
          outcome: {
            access_source: nextAccessSource ?? membership.accessSource ?? "paid_subscription",
            reason: "billing_reactivation",
            activation_sequence: nextSequence,
            rejoined: true,
          },
        });
      } catch {
        // Best-effort: never block Stripe subscription lifecycle sync.
      }
    }
    if (before === "active" && next !== "active") {
      try {
        const activationSequence = Math.max(1, Math.floor(Number(membership.activationSequence ?? 1)));
        const joinedAtMs = Number(membership.activatedAt ?? membership.createdAt ?? nowMs);
        await notifyConnectedAppsMemberOutcome({
          ctx,
          communityId: args.communityId,
          userId: args.userId,
          type: "member.churned",
          dedupeKey: `member.churned:${String(args.userId)}:${activationSequence}`,
          occurredAtMs: nowMs,
          outcome: {
            reason: next === "payment_hold" ? "payment_hold" : "subscription_ended",
            detail: revokedReason,
            tenure_days: Math.max(0, Math.floor((nowMs - joinedAtMs) / (24 * 60 * 60_000))),
            activation_sequence: activationSequence,
          },
        });
      } catch {
        // Best-effort: never block Stripe subscription lifecycle sync.
      }
    }
    if (status === "past_due" && previousStatus !== "past_due") {
      const issueMarker = [
        String(args.providerSubscriptionId ?? "").trim() || String(current?.providerSubscriptionId ?? "").trim() || String(membership._id),
        String(currentPeriodEndAt ?? current?.currentPeriodEndAt ?? nowMs),
      ].join(":");
      await enqueueCommunityBillingIssueEmailInternal({
        ctx,
        userId: args.userId,
        communityId: args.communityId,
        issueMarker,
        nowMs,
      });
    }

    return {
      ok: true,
      community_id: String(args.communityId),
      user_id: String(args.userId),
      price_point_id: String(pricePointId),
      source,
      subscription_status: status,
    };
  },
});

export const resolvePublicCommunityCheckoutConfigInternal = internalQuery({
  args: {
    communitySlug: v.string(),
    billingPeriod: v.string(),
    nowMs: v.optional(v.number()),
    // A tier (one door); missing means the base membership.
    tierKey: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const nowMs = args.nowMs ?? Date.now();
    const slug = normalizeSlug(args.communitySlug);
    const billingPeriod = normalizeBillingPeriod(args.billingPeriod);
    const community = (await communityAtAddress(ctx, slug)) as CommunityLike | null;
    if (!community) throw new Error("community_not_found");
    const lifecycle = normalizeCommunityLifecycle(community);
    if (lifecycle.status !== "active") throw new Error("community_archived");
    const entryPolicy = resolveCommunityEntryPolicy(community as any);
    if (community.pendingLaunchMonthlyCents != null) throw new Error("community_launch_pending");
    if (community.paidJoinsClosed) throw new Error("community_checkout_unavailable");
    if (community.exclusiveCheckout && (args.tierKey !== community.exclusiveCheckout.tierKey || billingPeriod !== "monthly"))
      throw new Error("community_checkout_unavailable");
    // Base membership checkout requires a paid community door; named paid tiers
    // may be sold on free/open and approval communities as well (approval still
    // requires existing approved membership before checkout starts).
    if (!args.tierKey && entryPolicy !== "paid_subscription") {
      throw new Error("paid_plan_required");
    }
    // The base price has no tier key, but the builder may have named it.
    // Use the name shown at the door without changing which price is sold.
    const tier = await ctx.db.query("communityTiers").withIndex("by_community_key", (q: any) =>
      q.eq("communityId", community._id).eq("key", args.tierKey || BASE_TIER_KEY)).first();
    if (args.tierKey && (!tier || tier.archivedAt || tier.externalAppId || tier.externalSourceId)) throw new Error("community_tier_not_found");
    const pricePoint = await resolveCheckoutPricePoint({
      ctx,
      community,
      billingPeriod,
      nowMs,
      tierKey: args.tierKey ?? null,
    });
    if (!pricePoint) throw new Error("paid_plan_required");
    const connectAccount = (await ctx.runQuery(
      internal.creatorCommerce.getUserStripeConnectAccountInternal as any,
      {
        userId: community.ownerId,
      },
    )) as StripeConnectRevenueDestinationLike | null;
    const providerAccountId = getStripeConnectDestinationAccountId(connectAccount);
    if (!canReceiveCommunityRevenue(connectAccount) || providerAccountId === null) {
      throw new Error("community_checkout_unavailable");
    }
    return {
      communityId: community._id,
      entryPolicy,
      communityLifecycleGeneration: lifecycle.generation,
      communitySlug: community.slug,
      communityName: community.name,
      ...(community.exclusiveCheckout && { appApprovalRequired: true }),
      ...(community.mixedCheckout && { checkoutSignIn: true }),
      billingPeriod,
      pricePointId: pricePoint._id,
      amountBaseUnits: pricePoint.amountBaseUnits,
      currency: pricePoint.currency,
      currencyDecimals: pricePoint.currencyDecimals,
      providerPriceId:
        String(pricePoint.providerAccountId ?? "").trim() === providerAccountId
          ? String(pricePoint.providerPriceId ?? "").trim() || null
          : null,
      providerAccountId,
      platformFeeBps: POLYNET_COMMUNITY_PLATFORM_FEE_BPS,
      oneLiner: typeof community.oneLiner === "string" ? community.oneLiner : null,
      tierName: tier && !tier.archivedAt ? String(tier.name) : null,
    };
  },
});

export const attachCommunityPricePointProviderPriceInternal = internalMutation({
  args: {
    pricePointId: v.id("communityPricePoints"),
    providerAccountId: v.string(),
    providerPriceId: v.string(),
    nowMs: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const nowMs = args.nowMs ?? Date.now();
    const providerPriceId = String(args.providerPriceId).trim();
    if (!providerPriceId) throw new Error("provider_price_id_required");
    const providerAccountId = normalizeStripeObjectId(
      args.providerAccountId,
      "provider_account_id_required",
    );
    const pricePoint = (await ctx.db.get(args.pricePointId)) as CommunityPricePointLike | null;
    if (!pricePoint) throw new Error("community_price_point_not_found");
    const existingProviderPriceId = String(pricePoint.providerPriceId ?? "").trim();
    const existingProviderAccountId = String(pricePoint.providerAccountId ?? "").trim();
    if (existingProviderPriceId && existingProviderAccountId === providerAccountId) {
      return {
        providerPriceId: existingProviderPriceId,
        providerAccountId,
        attached: false,
      };
    }
    await ctx.db.patch(args.pricePointId, {
      providerAccountId,
      providerPriceId,
      updatedAt: nowMs,
    });
    return {
      providerPriceId,
      providerAccountId,
      attached: true,
    };
  },
});

export const getCommunityPricePointProviderPriceInternal = internalQuery({
  args: {
    pricePointId: v.id("communityPricePoints"),
    providerAccountId: v.string(),
  },
  handler: async (ctx, args) => {
    const pricePoint = (await ctx.db.get(args.pricePointId)) as CommunityPricePointLike | null;
    if (!pricePoint) throw new Error("community_price_point_not_found");
    const providerAccountId = normalizeStripeObjectId(
      args.providerAccountId,
      "provider_account_id_required",
    );
    const storedProviderAccountId = String(pricePoint.providerAccountId ?? "").trim();
    return {
      providerPriceId:
        storedProviderAccountId === providerAccountId
          ? String(pricePoint.providerPriceId ?? "").trim() || null
          : null,
      providerAccountId: storedProviderAccountId || null,
    };
  },
});

export const createPendingPublicCommunityCheckoutSessionInternal = internalMutation({
  args: {
    sessionId: v.string(),
    communityId: v.id("communities"),
    communityLifecycleGeneration: v.number(),
    billingPeriod: v.string(),
    pricePointId: v.id("communityPricePoints"),
    amountBaseUnits: v.number(),
    currency: v.string(),
    currencyDecimals: v.number(),
    providerAccountId: v.string(),
    providerPriceId: v.string(),
    ownerUserId: v.optional(v.id("users")),
    buyerSecretHash: v.optional(v.string()),
    buyerVisitorHash: v.optional(v.string()),
    attributionAnonymousId: v.optional(v.string()),
    attributionClickId: v.optional(v.string()),
    attributionUtmSource: v.optional(v.string()),
    attributionUtmMedium: v.optional(v.string()),
    attributionUtmCampaign: v.optional(v.string()),
    attributionUtmContent: v.optional(v.string()),
    attributionReferrerHost: v.optional(v.string()),
    attributionReferralCode: v.optional(v.string()),
    expiresAt: v.number(),
    nowMs: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const nowMs = args.nowMs ?? Date.now();
    const community = await ctx.db.get(args.communityId);
    if (!community) throw new Error("community_not_found");
    if (!communityIsActive(community)) throw new Error("community_archived");
    if (
      !communityLifecycleGenerationMatches(
        community,
        args.communityLifecycleGeneration,
      )
    ) {
      throw new Error("community_lifecycle_generation_mismatch");
    }
    // A checkout may have read prices just before the owner closed paid joins.
    if (community.paidJoinsClosed) throw new Error("community_checkout_unavailable");
    if (community.mixedCheckout && (!args.ownerUserId || args.buyerSecretHash ||
        !await mixedBuyerEligible(ctx, args.communityId, args.ownerUserId, true))) throw new Error("community_checkout_unavailable");
    // Every checkout belongs to someone: a signed-in buyer, or the browser that paid.
    if (!args.ownerUserId && !args.buyerSecretHash) throw new Error("checkout_buyer_required");
    // Re-check approval, owner self-checkout, and manager-removal boundaries transactionally.
    const entryPolicy = resolveCommunityEntryPolicy(community as any);
    if (!args.ownerUserId) {
      if (entryPolicy === "approval") throw new Error("approval_required");
      if (!(await guestCheckoutAllowed(ctx, args.communityId, nowMs, args.buyerVisitorHash ?? ""))) {
        throw new Error("community_checkout_unavailable");
      }
    } else {
      if (String((community as any).ownerId ?? "") === String(args.ownerUserId)) {
        throw new Error("already_member");
      }
      const existingMembership = await getUniqueCommunityMembershipByPair({
        ctx,
        communityId: args.communityId,
        userId: args.ownerUserId,
      });
      const isActiveMember = Boolean(existingMembership && communityMembershipRowIsActive(existingMembership));
      if (entryPolicy === "approval" && !isActiveMember) {
        throw new Error("approval_required");
      }
      if (
        entryPolicy !== "paid_subscription" &&
        existingMembership &&
        communityMembershipRequiresManagerReapproval(existingMembership)
      ) {
        throw new Error("approval_required");
      }
    }
    if (community.exclusiveCheckout) {
      const approval = await approvedCheckout(ctx, community, args.ownerUserId);
      if (!approval || approval.sessionId || approval.pricePointId !== args.pricePointId || args.buyerSecretHash || args.billingPeriod !== "monthly")
        throw new Error("community_checkout_unavailable");
      await ctx.db.patch(approval._id, { sessionId: args.sessionId });
    }
    await ctx.db.insert("checkoutSessions", {
      sessionId: args.sessionId,
      mode: "community_join",
      communityId: args.communityId,
      communityLifecycleGeneration: args.communityLifecycleGeneration,
      billingPeriod: args.billingPeriod,
      pricePointId: args.pricePointId,
      amountBaseUnits: args.amountBaseUnits,
      currency: args.currency,
      currencyDecimals: args.currencyDecimals,
      providerAccountId: normalizeStripeObjectId(
        args.providerAccountId,
        "provider_account_id_required",
      ),
      providerPriceId: args.providerPriceId,
      ownerUserId: args.ownerUserId,
      buyerSecretHash: args.buyerSecretHash,
      buyerVisitorHash: args.buyerVisitorHash,
      ...acquisitionAttributionRowPatch(
        normalizeCommunityAcquisitionAttribution({
          anonymousId: args.attributionAnonymousId,
          clickId: args.attributionClickId,
          utmSource: args.attributionUtmSource,
          utmMedium: args.attributionUtmMedium,
          utmCampaign: args.attributionUtmCampaign,
          utmContent: args.attributionUtmContent,
          referrerHost: args.attributionReferrerHost,
          referralCode: args.attributionReferralCode,
        }),
      ),
      status: "pending",
      expiresAt: args.expiresAt,
      createdAt: nowMs,
      updatedAt: nowMs,
    });
    await recordCommunityJoinStarted(ctx, { communityId: args.communityId, userId: args.ownerUserId, visitorHash: args.buyerVisitorHash, nowMs });
    await recordCriticalAuditEventBestEffort(ctx, {
      eventKey: `community_checkout_created:${args.sessionId}`,
      eventType: "community_checkout_created",
      status: "started",
      actorUserId: args.ownerUserId,
      subjectUserId: args.ownerUserId,
      communityId: args.communityId,
      checkoutSessionId: args.sessionId,
      provider: "stripe",
      providerObjectId: args.providerPriceId,
      metadata: {
        billingPeriod: args.billingPeriod,
        pricePointId: String(args.pricePointId),
        amountBaseUnits: args.amountBaseUnits,
        currency: args.currency,
        currencyDecimals: args.currencyDecimals,
        providerAccountId: args.providerAccountId,
        expiresAt: args.expiresAt,
      },
      createdAt: nowMs,
    });
  },
});

export const attachCommunityStripeCheckoutSessionInternal = internalMutation({
  args: {
    sessionId: v.string(),
    providerAccountId: v.string(),
    providerCheckoutSessionId: v.string(),
    providerCustomerId: v.optional(v.union(v.string(), v.null())),
    providerSubscriptionId: v.optional(v.union(v.string(), v.null())),
    providerPriceId: v.optional(v.union(v.string(), v.null())),
    nowMs: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const nowMs = args.nowMs ?? Date.now();
    const row = (await ctx.db
      .query("checkoutSessions")
      .withIndex("by_sessionId", (q: any) => q.eq("sessionId", args.sessionId))
      .first()) as CommunityCheckoutSessionRow | null;
    if (!row) throw new Error("community_checkout_session_not_found");
    if (row.mode !== "community_join") throw new Error("community_checkout_session_invalid");
    const community = (row.communityId
      ? await ctx.db.get(row.communityId)
      : null) as CommunityLike | null;
    if (!community) throw new Error("community_not_found");
    if (!communityIsActive(community)) throw new Error("community_archived");
    if (
      !communityLifecycleGenerationMatches(
        community,
        row.communityLifecycleGeneration,
      )
    ) {
      throw new Error("community_lifecycle_generation_mismatch");
    }
    const providerAccountId = normalizeStripeObjectId(
      args.providerAccountId,
      "provider_account_id_required",
    );
    requireCommunityProviderAccountMatch({
      expectedProviderAccountId: row.providerAccountId,
      actualProviderAccountId: providerAccountId,
      missingCode: "provider_account_id_required",
      mismatchCode: "community_checkout_provider_account_mismatch",
    });
    await ctx.db.patch(row._id, {
      provider: "stripe",
      providerAccountId,
      providerCheckoutSessionId: String(args.providerCheckoutSessionId ?? "").trim() || undefined,
      providerCustomerId: String(args.providerCustomerId ?? "").trim() || row.providerCustomerId,
      providerSubscriptionId:
        String(args.providerSubscriptionId ?? "").trim() || row.providerSubscriptionId,
      providerPriceId: String(args.providerPriceId ?? "").trim() || row.providerPriceId,
      updatedAt: nowMs,
    });
    await recordCriticalAuditEventBestEffort(ctx, {
      eventKey: `community_checkout_attached_to_stripe:${args.sessionId}`,
      eventType: "community_checkout_attached_to_stripe",
      status: "succeeded",
      actorUserId: row.ownerUserId,
      subjectUserId: row.ownerUserId,
      communityId: row.communityId,
      checkoutSessionId: args.sessionId,
      provider: "stripe",
      providerObjectId: args.providerCheckoutSessionId,
      metadata: {
        providerCustomerId: args.providerCustomerId ?? null,
        providerAccountId,
        providerSubscriptionId: args.providerSubscriptionId ?? null,
        providerPriceId: args.providerPriceId ?? row.providerPriceId ?? null,
      },
      createdAt: nowMs,
    });
  },
});

export const syncPendingCommunityCheckoutSubscriptionInternal = internalMutation({
  args: {
    sessionId: v.string(),
    providerAccountId: v.string(),
    providerCheckoutSessionId: v.optional(v.union(v.string(), v.null())),
    providerCustomerId: v.optional(v.union(v.string(), v.null())),
    providerSubscriptionId: v.optional(v.union(v.string(), v.null())),
    sourceProviderInvoiceId: v.optional(v.union(v.string(), v.null())),
    sourceProviderPaymentIntentId: v.optional(v.union(v.string(), v.null())),
    sourceProviderChargeId: v.optional(v.union(v.string(), v.null())),
    // The email the buyer gave Stripe: who a payment made before signing in is for.
    buyerEmail: v.optional(v.union(v.string(), v.null())),
    providerPriceId: v.optional(v.union(v.string(), v.null())),
    subscriptionStatus: v.string(),
    currentPeriodStartAt: v.optional(v.union(v.number(), v.null())),
    currentPeriodEndAt: v.optional(v.union(v.number(), v.null())),
    cancelAtPeriodEnd: v.optional(v.union(v.boolean(), v.null())),
    markComplete: v.optional(v.boolean()),
    nowMs: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const nowMs = args.nowMs ?? Date.now();
    const row = (await ctx.db
      .query("checkoutSessions")
      .withIndex("by_sessionId", (q: any) => q.eq("sessionId", args.sessionId))
      .first()) as CommunityCheckoutSessionRow | null;
    if (!row) throw new Error("community_checkout_session_not_found");
    if (row.mode !== "community_join") throw new Error("community_checkout_session_invalid");
    const community = (row.communityId
      ? await ctx.db.get(row.communityId)
      : null) as CommunityLike | null;
    const lifecycleMatches = Boolean(
      community &&
      communityIsActive(community) &&
      communityLifecycleGenerationMatches(
        community,
        row.communityLifecycleGeneration,
      ),
    );
    const providerAccountId = normalizeStripeObjectId(
      args.providerAccountId,
      "provider_account_id_required",
    );
    requireCommunityProviderAccountMatch({
      expectedProviderAccountId: row.providerAccountId,
      actualProviderAccountId: providerAccountId,
      missingCode: "provider_account_id_required",
      mismatchCode: "community_checkout_provider_account_mismatch",
    });
    const communitySubscriptionStatus = normalizeStripeCommunitySubscriptionStatus({
      subscriptionStatus: args.subscriptionStatus,
      cancelAtPeriodEnd: args.cancelAtPeriodEnd,
    });
    await ctx.db.patch(row._id, {
      provider: "stripe",
      providerAccountId,
      providerCheckoutSessionId:
        String(args.providerCheckoutSessionId ?? "").trim() || row.providerCheckoutSessionId,
      providerCustomerId: String(args.providerCustomerId ?? "").trim() || row.providerCustomerId,
      providerSubscriptionId:
        String(args.providerSubscriptionId ?? "").trim() || row.providerSubscriptionId,
      providerPriceId: String(args.providerPriceId ?? "").trim() || row.providerPriceId,
      currentPeriodStartAt:
        typeof args.currentPeriodStartAt === "number"
          ? args.currentPeriodStartAt
          : row.currentPeriodStartAt,
      currentPeriodEndAt:
        typeof args.currentPeriodEndAt === "number"
          ? args.currentPeriodEndAt
          : row.currentPeriodEndAt,
      communitySubscriptionStatus,
      cancelAtPeriodEnd: Boolean(args.cancelAtPeriodEnd ?? communitySubscriptionStatus === "cancel_at_period_end"),
      status: lifecycleMatches
        ? args.markComplete
          ? "complete"
          : row.status
        : "expired",
      updatedAt: nowMs,
    });
    // Paid: settle it for its buyer. Paid before signing in (cash first), the
    // buyer is whoever Stripe's email belongs to, if that account exists and
    // verified it; otherwise the payment waits for the buyer to sign in.
    if (args.markComplete && lifecycleMatches && row.communityId) {
      const buyerEmail = normalizeAuthRelinkEmail(args.buyerEmail);
      if (!row.ownerUserId && buyerEmail) {
        await ctx.db.patch(row._id, { buyerEmailNormalized: buyerEmail });
        const byEmail = await verifiedUserIdForEmail(ctx, buyerEmail);
        if (byEmail) await attachCommunityCheckoutToUser(ctx, row.sessionId, byEmail, nowMs);
      } else if (row.ownerUserId) {
        await settleCommunityCheckout(ctx, row.sessionId, nowMs, {
          paymentIntentId: String(args.sourceProviderPaymentIntentId ?? "").trim() || null,
          chargeId: String(args.sourceProviderChargeId ?? "").trim() || null,
        });
      }
    }
    await recordCriticalAuditEventBestEffort(ctx, {
      eventKey: `community_subscription_synced:${args.providerSubscriptionId ?? row.providerSubscriptionId ?? args.sessionId}:${communitySubscriptionStatus}:${nowMs}`,
      eventType: "community_subscription_synced",
      status: "succeeded",
      actorUserId: row.ownerUserId,
      subjectUserId: row.ownerUserId,
      communityId: row.communityId,
      checkoutSessionId: args.sessionId,
      provider: "stripe",
      providerObjectId: String(args.providerSubscriptionId ?? row.providerSubscriptionId ?? "").trim() || undefined,
      metadata: {
        communitySubscriptionStatus,
        cancelAtPeriodEnd: Boolean(args.cancelAtPeriodEnd ?? communitySubscriptionStatus === "cancel_at_period_end"),
        markComplete: Boolean(args.markComplete),
        lifecycleMatches,
        providerAccountId,
        providerPriceId: args.providerPriceId ?? row.providerPriceId ?? null,
        currentPeriodStartAt: args.currentPeriodStartAt ?? row.currentPeriodStartAt ?? null,
        currentPeriodEndAt: args.currentPeriodEndAt ?? row.currentPeriodEndAt ?? null,
      },
      createdAt: nowMs,
    });
  },
});

export const expirePublicCommunityCheckoutSessionInternal = internalMutation({
  args: {
    sessionId: v.string(),
    nowMs: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const nowMs = args.nowMs ?? Date.now();
    const row = (await ctx.db
      .query("checkoutSessions")
      .withIndex("by_sessionId", (q: any) => q.eq("sessionId", args.sessionId))
      .first()) as CommunityCheckoutSessionRow | null;
    if (!row || row.mode !== "community_join") return;
    await ctx.db.patch(row._id, {
      status: "expired",
      updatedAt: nowMs,
    });
  },
});

export const recordStalePublicCommunityCheckoutSessionInternal = internalMutation({
  args: {
    sessionId: v.string(),
    providerAccountId: v.string(),
    providerCheckoutSessionId: v.string(),
    providerCustomerId: v.optional(v.union(v.string(), v.null())),
    providerSubscriptionId: v.optional(v.union(v.string(), v.null())),
    nowMs: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const row = (await ctx.db
      .query("checkoutSessions")
      .withIndex("by_sessionId", (q: any) => q.eq("sessionId", args.sessionId))
      .first()) as CommunityCheckoutSessionRow | null;
    if (!row || row.mode !== "community_join" || row.status !== "pending") return;
    requireCommunityProviderAccountMatch({
      expectedProviderAccountId: row.providerAccountId,
      actualProviderAccountId: args.providerAccountId,
      missingCode: "provider_account_id_required",
      mismatchCode: "community_checkout_provider_account_mismatch",
    });
    await ctx.db.patch(row._id, {
      provider: "stripe",
      providerAccountId: args.providerAccountId,
      providerCheckoutSessionId: args.providerCheckoutSessionId,
      providerCustomerId:
        String(args.providerCustomerId ?? "").trim() || row.providerCustomerId,
      providerSubscriptionId:
        String(args.providerSubscriptionId ?? "").trim() || row.providerSubscriptionId,
      updatedAt: args.nowMs ?? Date.now(),
    });
  },
});

export const getCommunityJoinCheckoutSessionInternal = internalQuery({
  args: {
    sessionId: v.string(),
  },
  handler: async (ctx, args) => {
    const row = (await ctx.db
      .query("checkoutSessions")
      .withIndex("by_sessionId", (q: any) => q.eq("sessionId", args.sessionId))
      .first()) as CommunityCheckoutSessionRow | null;
    if (!row || row.mode !== "community_join") return null;
    return {
      sessionId: row.sessionId,
      communityId: row.communityId ?? null,
      ownerUserId: row.ownerUserId ?? null,
      pricePointId: row.pricePointId ?? null,
      providerCheckoutSessionId: row.providerCheckoutSessionId ?? null,
      providerAccountId: row.providerAccountId ?? null,
      providerCustomerId: row.providerCustomerId ?? null,
      providerSubscriptionId: row.providerSubscriptionId ?? null,
      providerPriceId: row.providerPriceId ?? null,
      currentPeriodStartAt: row.currentPeriodStartAt ?? null,
      currentPeriodEndAt: row.currentPeriodEndAt ?? null,
      communitySubscriptionStatus: row.communitySubscriptionStatus ?? null,
      cancelAtPeriodEnd: row.cancelAtPeriodEnd ?? false,
      status: row.status,
      expiresAt: row.expiresAt,
    };
  },
});

export const getCommunitySubscriptionByProviderSubscriptionIdInternal = internalQuery({
  args: {
    providerAccountId: v.string(),
    providerSubscriptionId: v.string(),
  },
  handler: async (ctx, args) => {
    const providerSubscriptionId = String(args.providerSubscriptionId ?? "").trim();
    const providerAccountId = String(args.providerAccountId ?? "").trim();
    if (!providerSubscriptionId || !providerAccountId) return null;
    const row = await ctx.db
      .query("communitySubscriptions" as any)
      .withIndex("by_providerAccount_subscription", (q: any) =>
        q.eq("providerAccountId", providerAccountId).eq("providerSubscriptionId", providerSubscriptionId),
      )
      .first();
    if (!row) return null;
    return {
      communityId: row.communityId,
      userId: row.userId,
      pricePointId: row.pricePointId ?? null,
      providerAccountId: row.providerAccountId ?? null,
    };
  },
});

export const isKnownConnectedStripeCustomerInternal = internalQuery({
  args: {
    providerAccountId: v.string(),
    providerCustomerId: v.string(),
  },
  handler: async (ctx, args) => {
    const providerAccountId = String(args.providerAccountId ?? "").trim();
    const providerCustomerId = String(args.providerCustomerId ?? "").trim();
    if (!providerAccountId || !providerCustomerId) return false;
    const row = await ctx.db
      .query("communityStripeCustomers")
      .withIndex("by_account_customer", (q) =>
        q.eq("providerAccountId", providerAccountId).eq("providerCustomerId", providerCustomerId),
      )
      .first();
    return Boolean(row);
  },
});



// The one checkout for a community's paid plan, for Studio's funnel and for
// Join on the community site's private twin. Each caller validates its own
// return addresses first (Studio's origin; the twin's own /join). Access comes
// only from the provider's verified webhook, never from the return.
export async function startCommunityJoinCheckoutCore(
  ctx: any,
  args: {
    communitySlug: string;
    billingPeriod: string;
    successUrl: string;
    cancelUrl: string;
    authSubject?: string;
    // Set only by a caller that verified the session itself (the twin's edge
    // session, in an http action that has no Convex identity of its own).
    trustedUserId?: string;
    // Cash first: a buyer not signed in yet, on a site's private twin. The
    // secret goes back to that browser only (HttpOnly, via the edge); the
    // checkout keeps its hash. Paying, then signing in there (or with the
    // email given to Stripe), makes it theirs.
    guest?: boolean;
    // Who's asking, as the edge saw them (a keyed hash of their address).
    visitorHash?: string;
    // A tier of the membership (one door); missing means the base price.
    tierKey?: string;
    // Acquisition & Distribution Engineer tracking captured for this community.
    distributionAttribution?: CommunityAcquisitionAttribution | null;
  },
): Promise<{ ok: true; session_id: string; checkout_url: string; buyer_secret?: string }> {
  const nowMs = Date.now();
  const normalizedAttribution = normalizeCommunityAcquisitionAttribution(args.distributionAttribution);
  const cancelUrl = args.cancelUrl;
  const billingPeriod = normalizeBillingPeriod(args.billingPeriod);
  const checkoutConfig = (await ctx.runQuery(
    internal.communityCommerce.resolvePublicCommunityCheckoutConfigInternal as any,
    {
      communitySlug: args.communitySlug,
      billingPeriod,
      nowMs,
      ...(args.tierKey ? { tierKey: args.tierKey } : {}),
    },
  )) as {
    communityId: any;
    entryPolicy: "open" | "approval" | "paid_subscription";
    communitySlug: string;
    communityName: string;
    billingPeriod: "monthly" | "annual";
    pricePointId: any;
    amountBaseUnits: number;
    currency: string;
    currencyDecimals: number;
    providerPriceId: string | null;
    providerAccountId: string;
    platformFeeBps: number;
    oneLiner: string | null;
    communityLifecycleGeneration: number;
    tierName: string | null;
    appApprovalRequired?: boolean;
    checkoutSignIn?: boolean;
  };
  requireStripeConnectWebhookConfiguration();
  const sessionId = newOpaqueToken("chk");
  const expiresAt = nowMs + 14 * 24 * 60 * 60 * 1000;
  let ownerUserId: unknown = null;
  let stripeCustomerId: string | null = null;
  let buyerSecret: string | null = null;
  if (args.guest) {
    if (checkoutConfig.appApprovalRequired || checkoutConfig.checkoutSignIn) throw new Error("community_checkout_unavailable");
    // Unapproved strangers cannot bypass an approval-gated community via guest tier checkout.
    if (checkoutConfig.entryPolicy === "approval") {
      throw new Error("approval_required");
    }
    // An early answer before any Stripe work; the binding check is where the
    // checkout is recorded (one transaction with the insert).
    if (!(await ctx.runQuery(internal.communityCheckoutBuyer.guestCheckoutAllowedInternal, {
      communityId: checkoutConfig.communityId, nowMs, visitorHash: args.visitorHash,
    }))) {
      throw new Error("community_checkout_unavailable");
    }
    buyerSecret = newOpaqueToken("buyer");
  } else {
    if (!args.authSubject) throw new Error("auth_subject_required");
    // Studio: the caller's verified Polynet identity. The twin: the member its
    // edge-verified session belongs to.
    const actor = (args.trustedUserId
      ? await ctx.runQuery(internal.authActor.resolveAuthenticatedActorByTrustedSubjectInternal as any, {
        authSubject: args.authSubject, userId: args.trustedUserId,
      })
      : await ctx.runQuery(internal.authActor.resolveAuthenticatedActorInternal as any, {
        authSubject: args.authSubject,
      })) as { dbUserId?: unknown; email?: string | null } | null;
    ownerUserId = actor?.dbUserId ?? null;
    if (!ownerUserId) throw new Error("auth_subject_required");
    await ctx.runQuery(internal.communityCommerce.requirePublicCommunityCheckoutNotBlockedInternal as any, {
      communityId: checkoutConfig.communityId,
      userId: ownerUserId,
    });
    const eligibility = (await ctx.runQuery(
      internal.communityCommerce.getMemberCheckoutUpgradeEligibilityInternal as any,
      {
        communityId: checkoutConfig.communityId,
        userId: ownerUserId,
      },
    )) as {
      isOwner: boolean;
      hasCommunityAccess: boolean;
      hasActiveStripeSubscription: boolean;
      accessSource: string | null;
      requiresManagerReapproval: boolean;
      mixedBuyerEligible?: boolean;
    };
    if (eligibility.isOwner) {
      throw new Error("already_member");
    }
    // Approval-gated communities never let unapproved visitors skip review via tier checkout.
    if (checkoutConfig.entryPolicy === "approval" && !eligibility.hasCommunityAccess) {
      throw new Error("approval_required");
    }
    // Removed members on free/approval communities must complete manager reapproval before checkout.
    if (checkoutConfig.entryPolicy !== "paid_subscription" && eligibility.requiresManagerReapproval) {
      throw new Error("approval_required");
    }
    if (checkoutConfig.checkoutSignIn && !eligibility.mixedBuyerEligible) throw new Error("community_checkout_unavailable");
    // Already paying Polynet on Stripe: no second checkout (use plan change instead).
    if (eligibility.hasActiveStripeSubscription) {
      throw new Error("already_member");
    }
    // Outside-app subscribers manage their billing in the founder's app (avoid duplicate billing).
    if (eligibility.hasCommunityAccess && eligibility.accessSource === "app_grant") {
      throw new Error("already_member");
    }
    // Comped/grandfathered members on a paid-door community keep their durable base grant.
    if (
      eligibility.hasCommunityAccess &&
      checkoutConfig.entryPolicy === "paid_subscription" &&
      (eligibility.accessSource === "manual_grant" || eligibility.accessSource === "free_grant")
    ) {
      throw new Error("already_member");
    }
    // Already a member and trying to check out the base membership (not a named paid upgrade tier).
    if (eligibility.hasCommunityAccess && !args.tierKey) {
      throw new Error("already_member");
    }
    if (checkoutConfig.checkoutSignIn) {
      const input = { communityId: checkoutConfig.communityId, userId: ownerUserId, pricePointId: checkoutConfig.pricePointId };
      const pending = await ctx.runMutation(internal.communityCheckoutApproval.mixedSession, input);
      if (pending) {
        const { samePlan, ...receipt } = pending;
        const current = receipt.account === checkoutConfig.providerAccountId && await inspectCheckout(receipt).catch(() => null);
        if (!current || (current.status === "open" && !samePlan)) throw new Error("community_checkout_unavailable");
        if (current.status === "open") return { ok: true, session_id: receipt.sessionId, checkout_url: current.url };
        await ctx.runMutation(internal.communityCheckoutApproval.mixedSession, { ...input, expired: receipt });
      }
    }
    if (checkoutConfig.appApprovalRequired) {
      const permit = await ctx.runQuery(internal.communityCheckoutApproval.permitted, {
        communityId: checkoutConfig.communityId, userId: ownerUserId, pricePointId: checkoutConfig.pricePointId,
      });
      if (!permit) throw new Error("community_checkout_unavailable");
      if (permit !== "new") {
        const current = permit.account === checkoutConfig.providerAccountId && await inspectCheckout(permit);
        if (!current || current.status !== "open") throw new Error("community_checkout_unavailable");
        return { ok: true, session_id: permit.sessionId, checkout_url: current.url };
      }
    }
    // Join's click accepts the terms shown under it and fills the starter profile.
    await ctx.runMutation(internal.starterProfile.acceptCommunityJoinInternal, { userId: ownerUserId as any });
    stripeCustomerId = await ensureCommunityStripeCustomerForUser({
      ctx,
      userId: ownerUserId,
      email: actor?.email ?? null,
      providerAccountId: checkoutConfig.providerAccountId,
      nowMs,
    });
  }
  const providerPriceId = await ensureCommunityProviderPrice(ctx, checkoutConfig, nowMs);
  await ctx.runMutation(
    internal.communityCommerce.createPendingPublicCommunityCheckoutSessionInternal as any,
    {
      sessionId,
      communityId: checkoutConfig.communityId,
      communityLifecycleGeneration: checkoutConfig.communityLifecycleGeneration,
      billingPeriod,
      pricePointId: checkoutConfig.pricePointId,
      amountBaseUnits: checkoutConfig.amountBaseUnits,
      currency: checkoutConfig.currency,
      currencyDecimals: checkoutConfig.currencyDecimals,
      providerAccountId: checkoutConfig.providerAccountId,
      providerPriceId,
      ...(ownerUserId ? { ownerUserId } : {}),
      ...(buyerSecret ? { buyerSecretHash: await sha256Hex(buyerSecret) } : {}),
      ...(args.visitorHash ? { buyerVisitorHash: args.visitorHash } : {}),
      ...acquisitionAttributionRowPatch(normalizedAttribution),
      expiresAt,
      nowMs,
    },
  );

  let createdCheckoutSession: any = null;
  try {
    const stripe = getStripeClient();
    const stripeAttributionMetadata = distributionAttributionStripeMetadata(normalizedAttribution);
    const checkoutMetadata = {
      local_session_id: sessionId,
      community_id: String(checkoutConfig.communityId),
      community_slug: checkoutConfig.communitySlug,
      community_price_point_id: String(checkoutConfig.pricePointId),
      billing_period: billingPeriod,
      ...stripeAttributionMetadata,
    };
    const checkoutSession: any = await stripe.checkout.sessions.create({
      mode: "subscription",
      ...(stripeCustomerId ? { customer: stripeCustomerId } : {}),
      success_url: fillCheckoutSuccessUrl(args.successUrl, sessionId),
      cancel_url: cancelUrl,
      client_reference_id: sessionId,
      line_items: [
        {
          price: providerPriceId,
          quantity: 1,
        },
      ],
      metadata: checkoutMetadata,
      subscription_data: {
        application_fee_percent: checkoutConfig.platformFeeBps / 100,
        metadata: checkoutMetadata,
      },
    }, {
      stripeAccount: checkoutConfig.providerAccountId,
      idempotencyKey: `community-checkout:${checkoutConfig.providerAccountId}:${sessionId}`,
    });
    createdCheckoutSession = checkoutSession;
    const checkoutUrl: string = String(checkoutSession.url ?? "").trim();
    if (!checkoutUrl) throw new Error("stripe_checkout_url_missing");
    await ctx.runMutation(
      internal.communityCommerce.attachCommunityStripeCheckoutSessionInternal as any,
      {
        sessionId,
        providerAccountId: checkoutConfig.providerAccountId,
        providerCheckoutSessionId: checkoutSession.id,
        providerCustomerId:
          typeof checkoutSession.customer === "string" ? checkoutSession.customer : null,
        providerSubscriptionId:
          typeof checkoutSession.subscription === "string" ? checkoutSession.subscription : null,
        providerPriceId,
        nowMs: Date.now(),
      },
    );
    return {
      ok: true,
      session_id: sessionId,
      checkout_url: checkoutUrl,
      ...(buyerSecret ? { buyer_secret: buyerSecret } : {}),
    };
  } catch (error) {
    let providerCleanupComplete = !createdCheckoutSession?.id;
    if (createdCheckoutSession?.id) {
      try {
        await ctx.runMutation(
          internal.communityCommerce.recordStalePublicCommunityCheckoutSessionInternal as any,
          {
            sessionId,
            providerAccountId: checkoutConfig.providerAccountId,
            providerCheckoutSessionId: createdCheckoutSession.id,
            providerCustomerId:
              typeof createdCheckoutSession.customer === "string"
                ? createdCheckoutSession.customer
                : null,
            providerSubscriptionId:
              typeof createdCheckoutSession.subscription === "string"
                ? createdCheckoutSession.subscription
                : null,
            nowMs: Date.now(),
          },
        );
      } catch (persistenceError) {
        console.error("stale_community_checkout_persistence_failed", {
          sessionId,
          error:
            persistenceError instanceof Error
              ? persistenceError.message
              : String(persistenceError),
        });
      }
      try {
        const expired = await expireStripeCheckoutSessionIfOpen({
          providerCheckoutSessionId: createdCheckoutSession.id,
          providerAccountId: checkoutConfig.providerAccountId,
        });
        if (expired.providerSubscriptionId) {
          await cancelStripeSubscriptionIfActive({
            providerSubscriptionId: expired.providerSubscriptionId,
            providerAccountId: checkoutConfig.providerAccountId,
          });
        }
        providerCleanupComplete = true;
      } catch (cleanupError) {
        console.error("stale_community_checkout_cleanup_failed", {
          sessionId,
          error:
            cleanupError instanceof Error
              ? cleanupError.message
              : String(cleanupError),
        });
      }
    }
    if (providerCleanupComplete) {
      await ctx.runMutation(
        internal.communityCommerce.expirePublicCommunityCheckoutSessionInternal as any,
        {
          sessionId,
          nowMs: Date.now(),
        },
      );
    }
    if (isStripeConnectCheckoutCapabilityError(error)) throw new Error("community_checkout_unavailable");
    throw error;
  }
}

async function mixedBuyerEligible(ctx: import("./_generated/server").QueryCtx,
  communityId: import("./_generated/dataModel").Id<"communities">, userId: import("./_generated/dataModel").Id<"users">, inserting = false) {
  const email = (await ctx.db.get(userId))?.normalizedEmail;
  if (!email || await verifiedUserIdForEmail(ctx, email) !== userId || await hasActiveAppGrant(ctx, communityId, userId)) return false;
  const byEmail = await ctx.db.query("communityAppGrants").withIndex("by_email", q => q.eq("email", email))
    .filter(q => q.and(q.eq(q.field("communityId"), communityId), q.eq(q.field("active"), true))).first();
  if (byEmail || await mixedCheckPending(ctx, communityId, userId)) return false;
  const pending = inserting && await ctx.db.query("checkoutSessions").withIndex("by_owner_status",
    q => q.eq("ownerUserId", userId).eq("status", "pending")).filter(q => q.eq(q.field("communityId"), communityId)).first();
  if (pending) return false;
  const subs = await ctx.db.query("communitySubscriptions").withIndex("by_community_user",
    q => q.eq("communityId", communityId).eq("userId", userId)).collect();
  return !subs.some(communitySubscriptionBlocksCheckout);
}

export const getMemberCheckoutUpgradeEligibilityInternal = internalQuery({
  args: { communityId: v.id("communities"), userId: v.id("users") },
  handler: async (ctx, args) => {
    const community = (await ctx.db.get(args.communityId)) as CommunityLike | null;
    const isOwner = Boolean(community && String(community.ownerId ?? "") === String(args.userId));
    const membership = await getUniqueCommunityMembershipByPair({
      ctx,
      communityId: args.communityId,
      userId: args.userId,
    });
    const hasCommunityAccess = await requireCommunityChatAccess({
      ctx,
      communityId: args.communityId,
      userId: args.userId,
    }).then(
      () => true,
      () => false,
    );
    const requiresManagerReapproval = Boolean(
      membership && communityMembershipRequiresManagerReapproval(membership),
    );
    const subscriptions = await ctx.db
      .query("communitySubscriptions")
      .withIndex("by_community_user", q =>
        q.eq("communityId", args.communityId).eq("userId", args.userId),
      )
      .collect();
    const hasActiveStripeSubscription = subscriptions.some(row => row.source === "stripe" && communitySubscriptionBlocksCheckout(row));
    return {
      isOwner,
      hasCommunityAccess,
      hasActiveStripeSubscription,
      ...(community?.mixedCheckout && { mixedBuyerEligible: await mixedBuyerEligible(ctx, args.communityId, args.userId) }),
      accessSource: typeof membership?.accessSource === "string" ? membership.accessSource : null,
      requiresManagerReapproval,
    };
  },
});

// A second subscription that slipped past the checkout guard (say, two tabs):
// cancel it and refund it in full, retrying with growing gaps (about a day).
const DUPLICATE_REFUND_RETRY_DELAYS_MS = [60_000, 5 * 60_000, 30 * 60_000, 2 * 3_600_000, 6 * 3_600_000, 12 * 3_600_000];
export const refundDuplicateCommunitySubscriptionInternal = internalAction({
  args: {
    providerSubscriptionId: v.string(),
    providerAccountId: v.string(),
    paymentIntentId: v.union(v.string(), v.null()),
    chargeId: v.union(v.string(), v.null()),
    attempt: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const attempt = args.attempt ?? 0;
    try {
      return { ok: true, ...(await cancelAndRefundDuplicateSubscription(args)) };
    } catch (error) {
      console.error("community_duplicate_subscription_refund_failed", {
        providerSubscriptionId: args.providerSubscriptionId, attempt,
        error: error instanceof Error ? error.message : String(error),
      });
      const delay = DUPLICATE_REFUND_RETRY_DELAYS_MS[attempt];
      if (delay === undefined) return { ok: false };
      await ctx.scheduler.runAfter(delay, internal.communityCommerce.refundDuplicateCommunitySubscriptionInternal, { ...args, attempt: attempt + 1 });
      return { ok: false, retrying: true };
    }
  },
});

export const requirePublicCommunityCheckoutNotBlockedInternal = internalQuery({
  args: {
    communityId: v.id("communities"),
    userId: v.id("users"),
  },
  handler: async (ctx, args) => {
    await requireCommunityUserNotBlocked({
      ctx,
      communityId: args.communityId,
      userId: args.userId,
    });
    return { ok: true };
  },
});


// Where a checkout stands for its own buyer, read only from what the provider's
// verified webhook recorded (never from a redirect): pending until then, and
// its claim once it grants access. Studio's checkout return and the twin's Join
// both read it.
export async function resolveCheckoutSessionFinalization(ctx: any, userId: any, sessionIdRaw: unknown) {
  const nowMs = Date.now();
  const sessionId = normalizeSessionId(sessionIdRaw);
  const session = await ctx.db
    .query("checkoutSessions")
    .withIndex("by_sessionId", (q: any) => q.eq("sessionId", sessionId))
    .first();
  if (!session) {
    return {
      ok: true,
      status: "pending",
    };
  }
  if (!session.ownerUserId || String(session.ownerUserId) !== String(userId)) {
    return {
      ok: false,
      status: "forbidden",
      message: "checkout_session_forbidden",
    };
  }
  if (session.status === "expired" || (session.status !== "complete" && session.expiresAt <= nowMs)) {
    return {
      ok: false,
      status: "expired",
      message: "checkout_session_expired",
    };
  }
  if (session.mode === "community_join") {
    const community = session.communityId
      ? await ctx.db.get(session.communityId)
      : null;
    if (
      !community ||
      !communityIsActive(community) ||
      !communityLifecycleGenerationMatches(
        community,
        session.communityLifecycleGeneration,
      )
    ) {
      return {
        ok: false,
        status: "expired",
        message: "checkout_session_inactive",
      };
    }
  }
  // A duplicate never grants. The original membership can still let its
  // owner through the existing access check below.
  if (session.communityHold && session.communityHold !== "duplicate_subscription") {
    return {
      ok: false,
      status: "expired",
      message: "checkout_session_inactive",
    };
  }
  if (session.status !== "complete") {
    return {
      ok: true,
      status: "pending",
    };
  }
  const grantsAccess = communitySubscriptionStatusGrantsAccess(
    normalizeCommunitySubscriptionStatus(session.communitySubscriptionStatus ?? "active") ?? "active",
  );
  if (!grantsAccess || (session.mode === "community_join" && !(await checkoutBuyerIsIn(ctx, session)))) {
    return {
      ok: false,
      status: "expired",
      message: "checkout_session_inactive",
    };
  }
  const community = session.communityId ? ((await ctx.db.get(session.communityId)) as CommunityLike | null) : null;
  return {
    ok: true,
    status: "succeeded",
    community_id: session.communityId ? String(session.communityId) : null,
    community_slug: String(community?.slug ?? "") || null,
  };
}

// Paid and in: the grant happened (or the buyer was already a member, as after
// a refunded second payment). A refused grant (blocked since) is not "in".
async function checkoutBuyerIsIn(ctx: any, session: any): Promise<boolean> {
  if (!session.ownerUserId || !session.communityId) return false;
  return await requireCommunityChatAccess({ ctx, communityId: session.communityId, userId: session.ownerUserId }).then(() => true, () => false);
}

// The Stripe price for a community price point on the founder's account: the one
// recorded, else made once (product and price, idempotent) and recorded. Checkout
// and a member's plan change both use it.
export type CommunityProviderPriceConfig = {
  pricePointId: any; providerAccountId: string; providerPriceId?: string | null;
  communityId: any; communitySlug: string; communityName: string; tierName?: string | null; oneLiner?: string | null;
  billingPeriod: string; currency: string; amountBaseUnits: number;
};

export async function ensureCommunityProviderPrice(ctx: any, config: CommunityProviderPriceConfig, nowMs: number): Promise<string> {
  let providerPriceId = String(config.providerPriceId ?? "").trim() || null;
  if (!providerPriceId) {
    const existingProviderPrice = (await ctx.runQuery(
      internal.communityCommerce.getCommunityPricePointProviderPriceInternal as any,
      {
        pricePointId: config.pricePointId,
        providerAccountId: config.providerAccountId,
      },
    )) as { providerPriceId?: string | null; providerAccountId?: string | null } | null;
    providerPriceId = String(existingProviderPrice?.providerPriceId ?? "").trim() || null;
  }
  if (!providerPriceId) try {
    const stripe = getStripeClient();
    const pricePointId = String(config.pricePointId);
    const productIdempotencyKey = `community-price-product:${config.providerAccountId}:${pricePointId}`;
    const priceIdempotencyKey = `community-price:${config.providerAccountId}:${pricePointId}`;
    const product = await stripe.products.create({
      name: `${config.communityName}${config.tierName && config.tierName !== config.communityName ? ` · ${config.tierName}` : ""} (${config.billingPeriod})`,
      description: config.oneLiner ?? undefined,
      metadata: {
        community_id: String(config.communityId),
        community_slug: config.communitySlug,
        community_price_point_id: String(config.pricePointId),
        billing_period: config.billingPeriod,
      },
    }, {
      stripeAccount: config.providerAccountId,
      idempotencyKey: productIdempotencyKey,
    });
    const price = await stripe.prices.create({
      currency: config.currency,
      unit_amount: config.amountBaseUnits,
      recurring: {
        interval: config.billingPeriod === "annual" ? "year" : "month",
      },
      product: product.id,
      metadata: {
        community_id: String(config.communityId),
        community_slug: config.communitySlug,
        community_price_point_id: String(config.pricePointId),
        billing_period: config.billingPeriod,
      },
    }, {
      stripeAccount: config.providerAccountId,
      idempotencyKey: priceIdempotencyKey,
    });
    const attachResult = (await ctx.runMutation(
      internal.communityCommerce.attachCommunityPricePointProviderPriceInternal as any,
      {
        pricePointId: config.pricePointId,
        providerAccountId: config.providerAccountId,
        providerPriceId: price.id,
        nowMs,
      },
    )) as { providerPriceId?: string | null; providerAccountId?: string | null } | null;
    providerPriceId = String(attachResult?.providerPriceId ?? price.id).trim();
    if (!providerPriceId) throw new Error("provider_price_id_required");
  } catch (error) {
    // The founder's account can't sell this price (say, a currency it doesn't support).
    if (isStripeConnectCheckoutCapabilityError(error)) throw new Error("community_checkout_unavailable");
    throw error;
  }
  if (!providerPriceId) throw new Error("provider_price_id_required");
  return providerPriceId;
}
