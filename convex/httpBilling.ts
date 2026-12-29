import { internal } from "./_generated/api";
import { endPodPaymentForRisk, POD_PAYMENT_METADATA_KEY, syncPodPaymentFromCheckoutSession, syncPodPaymentFromStripeSubscription } from "./communityPodPayments";
import { v } from "convex/values";
import { internalAction, type ActionCtx } from "./_generated/server";
import {
  getStripeClient,
  readStripeConnectClientIdOptional,
  verifyStripeWebhookSignature,
} from "./stripeCore";
import Stripe from "stripe";
import type { PublicHttpAction } from "convex/server";
import { logStructuredError } from "./errorLogging";
import { buildStripeConnectAccountSnapshot } from "./stripeConnectAccountCore";
import { normalizeStripeCommunitySubscriptionStatus, readStripeSubscriptionCycle } from "./billingCore";
import { requireCommunityProviderAccountMatch } from "./communityCommerceCore";
import { calculateApplicationFeeRefundAllocation } from "./communityApplicationFeeRefundCore";
import { cancelStripeSubscriptionIfActive } from "./stripeSubscriptionCancellation";

type HttpRouteMethod = "GET" | "POST" | "DELETE" | "OPTIONS" | "PUT" | "PATCH";

type HttpRouterLike = {
  route: (config: {
    path: string;
    method: HttpRouteMethod;
    handler: PublicHttpAction;
  }) => void;
};

type HttpActionLike = (
  handler: (ctx: ActionCtx, req: Request) => Promise<Response>,
) => PublicHttpAction;

type RegisterRuntimeBillingRoutesArgs = {
  http: HttpRouterLike;
  httpAction: HttpActionLike;
  jsonResponse: (req: Request, status: number, payload: unknown) => Response;
  optionsResponse: (req: Request) => Response;
};

async function recordStripeWebhookAudit(
  ctx: any,
  args: {
    eventKey: string;
    eventType: "stripe_webhook_received" | "stripe_webhook_processed" | "stripe_webhook_failed";
    severity?: "info" | "warning" | "error";
    status: "started" | "succeeded" | "failed" | "ignored";
    stripeEventType?: string | null;
    stripeEventId?: string | null;
    providerObjectId?: string | null;
    metadata?: Record<string, unknown>;
  },
): Promise<void> {
  try {
    await ctx.runMutation(internal.criticalAudit.recordCriticalAuditEventInternal as any, {
      eventKey: args.eventKey,
      eventType: args.eventType,
      severity: args.severity ?? "info",
      status: args.status,
      provider: "stripe",
      providerObjectId: args.providerObjectId ?? args.stripeEventId ?? null,
      metadata: {
        stripeEventType: args.stripeEventType ?? null,
        stripeEventId: args.stripeEventId ?? null,
        ...(args.metadata ?? {}),
      },
      createdAt: Date.now(),
    });
  } catch (error) {
    console.error("stripe_webhook_audit_record_failed", {
      eventType: args.eventType,
      stripeEventType: args.stripeEventType,
      stripeEventId: args.stripeEventId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

function readStripeSignature(req: Request): string | null {
  const signature = String(req.headers.get("stripe-signature") ?? "").trim();
  return signature || null;
}

function readStripeMetadataString(
  metadata: Stripe.Metadata | null | undefined,
  key: string,
): string | null {
  const value = metadata?.[key];
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed || null;
}

function readStripeLocalSessionIdFromCheckoutSession(
  session: Stripe.Checkout.Session,
): string | null {
  const clientReferenceId = String(session.client_reference_id ?? "").trim();
  if (clientReferenceId) return clientReferenceId;
  return readStripeMetadataString(session.metadata, "local_session_id");
}

function readStripeInvoiceSubscriptionId(invoice: Stripe.Invoice): string | null {
  return readStripeObjectId(invoice.parent?.subscription_details?.subscription)
    ?? readStripeObjectId((invoice as any).subscription);
}

function readStripeObjectId(value: unknown): string | null {
  if (typeof value === "string" && value.trim()) return value.trim();
  if (value && typeof value === "object") {
    const id = (value as { id?: unknown }).id;
    if (typeof id === "string" && id.trim()) return id.trim();
  }
  return null;
}

function readStripeInvoiceEvidence(invoice: Stripe.Invoice | null | undefined): {
  sourceProviderInvoiceId: string | null;
  sourceProviderPaymentIntentId: string | null;
  sourceProviderChargeId: string | null;
} {
  if (!invoice) {
    return {
      sourceProviderInvoiceId: null,
      sourceProviderPaymentIntentId: null,
      sourceProviderChargeId: null,
    };
  }
  const latestCharge = readStripeObjectId((invoice as any).latest_charge);
  const directCharge = readStripeObjectId((invoice as any).charge);
  const directPaymentIntent = readStripeObjectId((invoice as any).payment_intent);
  const firstInvoicePayment = (invoice as any)?.payments?.data?.[0]?.payment;
  return {
    sourceProviderInvoiceId: readStripeObjectId(invoice),
    sourceProviderPaymentIntentId:
      directPaymentIntent ||
      readStripeObjectId(firstInvoicePayment?.payment_intent) ||
      null,
    sourceProviderChargeId:
      latestCharge ||
      directCharge ||
      readStripeObjectId((invoice as any).payment_intent?.latest_charge) ||
      readStripeObjectId(firstInvoicePayment?.charge) ||
      null,
  };
}

function readStripeSubscriptionLatestInvoice(subscription: Stripe.Subscription): Stripe.Invoice | null {
  const latestInvoice = (subscription as any)?.latest_invoice;
  if (latestInvoice && typeof latestInvoice === "object") return latestInvoice as Stripe.Invoice;
  return null;
}

function readStripeChargeEvidence(charge: Stripe.Charge): {
  sourceProviderChargeId: string | null;
  sourceProviderPaymentIntentId: string | null;
  sourceProviderInvoiceId: string | null;
} {
  return {
    sourceProviderChargeId: readStripeObjectId(charge),
    sourceProviderPaymentIntentId: readStripeObjectId((charge as any).payment_intent),
    sourceProviderInvoiceId: readStripeObjectId((charge as any).invoice),
  };
}

function readStripeRefundEvidence(refund: Stripe.Refund): {
  sourceProviderRefundId: string | null;
  sourceProviderChargeId: string | null;
  sourceProviderPaymentIntentId: string | null;
} {
  return {
    sourceProviderRefundId: readStripeObjectId(refund),
    sourceProviderChargeId: readStripeObjectId((refund as any).charge),
    sourceProviderPaymentIntentId: readStripeObjectId((refund as any).payment_intent),
  };
}

function readStripeDisputeEvidence(dispute: Stripe.Dispute): {
  sourceProviderDisputeId: string | null;
  sourceProviderChargeId: string | null;
  sourceProviderPaymentIntentId: string | null;
} {
  return {
    sourceProviderDisputeId: readStripeObjectId(dispute),
    sourceProviderChargeId: readStripeObjectId((dispute as any).charge),
    sourceProviderPaymentIntentId: readStripeObjectId((dispute as any).payment_intent),
  };
}

function stripeResourceMissing(error: any): boolean {
  return error?.statusCode === 404 || error?.code === "resource_missing";
}

async function retrieveStripeChargeForEvidence(
  chargeId: string | null,
  providerAccountId?: string | null,
): Promise<Stripe.Charge | null> {
  if (!chargeId) return null;
  try {
    return await getStripeClient().charges.retrieve(
      chargeId,
      {},
      providerAccountId ? { stripeAccount: providerAccountId } : undefined,
    );
  } catch (error: any) {
    if (stripeResourceMissing(error)) return null;
    throw error;
  }
}

// Founders who connect an existing Standard Stripe account also run outside-business
// charges on that same account. Skip downstream Stripe invoice/subscription lookups
// when a connected charge carries neither a Polynet application/fee nor a known
// Polynet customer on that account.
async function isConnectedChargePotentiallyPolynet(
  ctx: any,
  args: { providerAccountId: string; charge: Stripe.Charge },
): Promise<boolean> {
  if (readStripeObjectId((args.charge as any).application_fee)) return true;
  const chargeApplicationId = readStripeObjectId((args.charge as any).application);
  const configuredClientId = readStripeConnectClientIdOptional();
  if (chargeApplicationId && configuredClientId && chargeApplicationId === configuredClientId) {
    return true;
  }
  const providerCustomerId = readStripeObjectId((args.charge as any).customer);
  if (!providerCustomerId) return false;
  return Boolean(
    await ctx.runQuery(
      internal.communityCommerce.isKnownConnectedStripeCustomerInternal as any,
      {
        providerAccountId: args.providerAccountId,
        providerCustomerId,
      },
    ),
  );
}

async function listStripeRefundsForCharge(args: {
  providerAccountId: string | null;
  providerChargeId: string;
}): Promise<Stripe.Refund[]> {
  const stripe = getStripeClient();
  const refunds: Stripe.Refund[] = [];
  let startingAfter: string | undefined;
  for (let pageIndex = 0; pageIndex < 10; pageIndex += 1) {
    const page = await stripe.refunds.list(
      {
        charge: args.providerChargeId,
        limit: 100,
        ...(startingAfter ? { starting_after: startingAfter } : {}),
      },
      args.providerAccountId ? { stripeAccount: args.providerAccountId } : undefined,
    );
    refunds.push(...page.data);
    if (!page.has_more) return refunds;
    startingAfter = page.data[page.data.length - 1]?.id;
    if (!startingAfter) break;
  }
  throw new Error("stripe_charge_refund_scan_truncated");
}

function stripeRefundStatusIsSucceeded(refund: Stripe.Refund): boolean {
  return String((refund as any)?.status ?? "").trim().toLowerCase() === "succeeded";
}

async function reverseCommunityApplicationFeesForRefund(args: {
  ctx: any;
  event: Stripe.Event;
  refund: Stripe.Refund;
  charge: Stripe.Charge;
  providerSubscriptionId: string;
}): Promise<Record<string, unknown>> {
  const providerAccountId = readStripeEventAccountId(args.event);
  if (!providerAccountId) {
    return { ok: true, ignored: true, reason: "application_fee_refund_platform_event" };
  }
  const providerChargeId = readStripeObjectId(args.charge.id);
  const targetProviderRefundId = readStripeObjectId(args.refund.id);
  const providerApplicationFeeId = readStripeObjectId((args.charge as any).application_fee);
  if (!providerChargeId || !targetProviderRefundId || !providerApplicationFeeId) {
    return { ok: true, ignored: true, reason: "application_fee_refund_identity_missing" };
  }
  const { providerSubscriptionId } = args;
  const communitySubscription = await args.ctx.runQuery(
    internal.communityCommerce.getCommunitySubscriptionByProviderSubscriptionIdInternal as any,
    { providerAccountId, providerSubscriptionId },
  );
  // A pod payment is community commerce too (same account, same 2.9%).
  const podPayment = communitySubscription?.communityId ? null : await args.ctx.runQuery(
    internal.communityPodPayments.getPodPaymentByProviderSubscriptionInternal,
    { providerAccountId, providerSubscriptionId },
  );
  if (!communitySubscription?.communityId && !podPayment) {
    const providerCustomerId = readStripeObjectId(args.charge.customer);
    if (!providerCustomerId || !await args.ctx.runQuery(internal.communityCheckoutBuyer.hasCompletedGuestPaymentInternal, {
      providerAccountId, providerSubscriptionId, providerCustomerId,
    })) {
      return { ok: true, ignored: true, reason: "application_fee_refund_not_community_commerce" };
    }
  }

  // Only a single verified full refund can cover the whole charge. Split
  // refunds still need the cumulative allocation under the fee lock.
  const feeAmount = args.charge.application_fee_amount;
  const fullRefund = feeAmount != null && feeAmount > 0 && args.charge.amount > 0 &&
    args.charge.amount_refunded === args.charge.amount && args.refund.amount === args.charge.amount
    ? {
        providerChargeId,
        providerRefundId: targetProviderRefundId,
        feeAmountBaseUnits: feeAmount,
        currency: String(args.charge.currency ?? "").trim().toLowerCase(),
      }
    : undefined;
  const lockClaimToken = crypto.randomUUID();
  const claimLock = () => args.ctx.runMutation(
    internal.communityApplicationFeeRefunds.claimCommunityApplicationFeeRefundLockInternal,
    { providerAccountId, providerApplicationFeeId, fullRefund, claimToken: lockClaimToken, nowMs: Date.now() },
  );
  // Stripe can send refund.created and charge.refunded concurrently. Give
  // the other delivery a short window to finish, then re-read all refunds
  // under the same fee lock. A stalled holder still requires Stripe to retry.
  let lock = await claimLock();
  for (const delayMs of [250, 650, 1_400]) {
    if (lock?.errorCode !== "community_application_fee_refund_lock_busy") break;
    await new Promise<void>(resolve => setTimeout(resolve, delayMs));
    lock = await claimLock();
  }
  if (!lock?.ok) {
    throw new Error(lock?.errorCode ?? "community_application_fee_refund_lock_busy");
  }
  if (lock.completed) {
    return {
      ok: true,
      provider_account_id: providerAccountId,
      provider_application_fee_id: providerApplicationFeeId,
      processed: [{ provider_refund_id: targetProviderRefundId, duplicate: true }],
    };
  }

  try {
    const applicationFee = await getStripeClient().applicationFees.retrieve(
      providerApplicationFeeId,
    );
    if (
      readStripeObjectId((applicationFee as any).account) !== providerAccountId ||
      readStripeObjectId((applicationFee as any).charge) !== providerChargeId ||
      String(applicationFee.currency ?? "").trim().toLowerCase() !==
        String(args.charge.currency ?? "").trim().toLowerCase()
    ) {
      throw new Error("community_application_fee_refund_provider_identity_mismatch");
    }
    const applicationFeeAmountBaseUnits = Math.max(
      0,
      Math.floor(Number(applicationFee.amount ?? 0)),
    );
    const refunds = (await listStripeRefundsForCharge({
      providerAccountId,
      providerChargeId,
    }))
      .filter(row => stripeRefundStatusIsSucceeded(row) && readStripeObjectId(row.charge) === providerChargeId)
      .sort((left, right) =>
        Number(left.created ?? 0) - Number(right.created ?? 0) || left.id.localeCompare(right.id),
      );
    if (!refunds.some((refund) => refund.id === targetProviderRefundId)) {
      return { ok: true, ignored: true, reason: "application_fee_target_refund_not_succeeded" };
    }

    const existingRows = await args.ctx.runQuery(
      internal.communityApplicationFeeRefunds.listCommunityApplicationFeeRefundsInternal,
      { providerApplicationFeeId },
    ) as Array<{
      providerRefundId: string;
      amountBaseUnits: number;
      requestedProviderRefundAmountBaseUnits?: number;
      status: string;
    }>;
    const recorded = new Map(existingRows.map(row => [row.providerRefundId, row]));
    const claimed = new Map(existingRows.map(row => [row.providerRefundId, row.amountBaseUnits]));
    let accountedRefundAmount = existingRows
      .filter(row => row.status === "succeeded")
      .reduce((sum, row) => sum + row.amountBaseUnits, 0);
    // Settle any interrupted request with its original idempotency key before
    // comparing Stripe's fee balance against new refund allocations.
    refunds.sort((a, b) => Number(claimed.has(b.id)) - Number(claimed.has(a.id)));
    const processed: Array<Record<string, unknown>> = [];
    for (const refund of refunds) {
      const existing = recorded.get(refund.id);
      if (existing?.status === "succeeded") {
        processed.push({ provider_refund_id: refund.id, duplicate: true });
        continue;
      }
      const allocationAmountBaseUnits = calculateApplicationFeeRefundAllocation({
        chargeAmountBaseUnits: args.charge.amount,
        applicationFeeAmountBaseUnits,
        targetRefundId: refund.id,
        refunds, claimed,
      });
      if (allocationAmountBaseUnits <= 0) continue;

      let requestedProviderRefundAmountBaseUnits = Number(
        existing?.requestedProviderRefundAmountBaseUnits,
      );
      if (!Number.isFinite(requestedProviderRefundAmountBaseUnits)) {
        const applicationFee = await getStripeClient().applicationFees.retrieve(
          providerApplicationFeeId,
        );
        const externallyCoveredAmount = Math.max(
          0,
          Math.floor(Number(applicationFee.amount_refunded ?? 0)) - accountedRefundAmount,
        );
        requestedProviderRefundAmountBaseUnits = Math.max(
          0,
          allocationAmountBaseUnits - Math.min(allocationAmountBaseUnits, externallyCoveredAmount),
        );
      }
      requestedProviderRefundAmountBaseUnits = Math.max(
        0,
        Math.floor(requestedProviderRefundAmountBaseUnits),
      );

      const claimToken = crypto.randomUUID();
      const claim = await args.ctx.runMutation(
        (internal as any).communityApplicationFeeRefunds
          .claimCommunityApplicationFeeRefundInternal,
        {
          providerAccountId,
          providerChargeId,
          providerApplicationFeeId,
          providerRefundId: refund.id,
          amountBaseUnits: allocationAmountBaseUnits,
          requestedProviderRefundAmountBaseUnits,
          currency: String(args.charge.currency ?? "").trim().toLowerCase(),
          claimToken,
          nowMs: Date.now(),
        },
      );
      if (!claim?.ok) throw new Error(claim?.errorCode ?? "community_application_fee_refund_claim_failed");
      if (claim.completed) {
        accountedRefundAmount += allocationAmountBaseUnits;
        processed.push({ provider_refund_id: refund.id, duplicate: true });
        continue;
      }

      let providerApplicationFeeRefundId: string | undefined;
      try {
        if (requestedProviderRefundAmountBaseUnits > 0) {
          const feeRefund = await getStripeClient().applicationFees.createRefund(
            providerApplicationFeeId,
            { amount: requestedProviderRefundAmountBaseUnits },
            {
              idempotencyKey:
                `community-application-fee-refund:${providerAccountId}:${refund.id}`,
            },
          );
          providerApplicationFeeRefundId = feeRefund.id;
        }
        await args.ctx.runMutation(
          (internal as any).communityApplicationFeeRefunds
            .completeCommunityApplicationFeeRefundInternal,
          {
            providerAccountId,
            providerRefundId: refund.id,
            claimToken,
            providerApplicationFeeRefundId,
            providerRefundedAmountBaseUnits: requestedProviderRefundAmountBaseUnits,
            nowMs: Date.now(),
          },
        );
      } catch (error) {
        await args.ctx.runMutation(
          (internal as any).communityApplicationFeeRefunds
            .failCommunityApplicationFeeRefundInternal,
          {
            providerAccountId,
            providerRefundId: refund.id,
            claimToken,
            failureCode: error instanceof Error ? error.message : String(error),
            disposition: "indeterminate",
            nowMs: Date.now(),
          },
        );
        throw error;
      }
      accountedRefundAmount += allocationAmountBaseUnits;
      processed.push({
        provider_refund_id: refund.id,
        application_fee_refund_id: providerApplicationFeeRefundId ?? null,
        allocation_amount_base_units: allocationAmountBaseUnits,
        provider_refunded_amount_base_units: requestedProviderRefundAmountBaseUnits,
      });
    }
    return {
      ok: true,
      provider_account_id: providerAccountId,
      provider_application_fee_id: providerApplicationFeeId,
      processed,
    };
  } finally {
    await args.ctx.runMutation(
      (internal as any).communityApplicationFeeRefunds
        .releaseCommunityApplicationFeeRefundLockInternal,
      {
        providerApplicationFeeId,
        claimToken: lockClaimToken,
        nowMs: Date.now(),
      },
    );
  }
}

async function retrieveStripeInvoiceForEvidence(
  invoiceId: string | null,
  providerAccountId?: string | null,
): Promise<Stripe.Invoice | null> {
  if (!invoiceId) return null;
  try {
    return await getStripeClient().invoices.retrieve(
      invoiceId,
      {},
      providerAccountId ? { stripeAccount: providerAccountId } : undefined,
    );
  } catch (error: any) {
    if (stripeResourceMissing(error)) return null;
    throw error;
  }
}

function readStripePaymentReady(raw: unknown): boolean {
  const paymentStatus = String(raw ?? "")
    .trim()
    .toLowerCase();
  return paymentStatus === "paid" || paymentStatus === "no_payment_required";
}

function readStripeEventCreatedAtMs(event: Stripe.Event): number {
  return Number(event.created ?? 0) > 0 ? Number(event.created) * 1000 : Date.now();
}

function readStripeEventAccountId(event: Stripe.Event): string | null {
  const providerAccountId = String(event.account ?? "").trim();
  return providerAccountId || null;
}

function toIsoStringOrUndefined(ms: number | null): string | undefined {
  return typeof ms === "number" && Number.isFinite(ms)
    ? new Date(ms).toISOString()
    : undefined;
}

async function retrieveStripeSubscriptionForEvidence(
  subscriptionId: string | null,
  providerAccountId?: string | null,
): Promise<Stripe.Subscription | null> {
  const normalized = String(subscriptionId ?? "").trim();
  if (!normalized) return null;
  try {
    return await getStripeClient().subscriptions.retrieve(
      normalized,
      {},
      providerAccountId ? { stripeAccount: providerAccountId } : undefined,
    );
  } catch (error: any) {
    if (stripeResourceMissing(error)) return null;
    throw error;
  }
}

async function resolveStripeSubscriptionIdFromCharge(
  charge: Stripe.Charge | null,
  providerAccountId?: string | null,
): Promise<string | null> {
  if (!charge) return null;
  const legacyInvoiceId = readStripeObjectId((charge as any).invoice);
  if (legacyInvoiceId) {
    const invoice = await retrieveStripeInvoiceForEvidence(legacyInvoiceId, providerAccountId);
    if (invoice?.customer && charge.customer && readStripeObjectId(invoice.customer) !== readStripeObjectId(charge.customer)) {
      return null;
    }
    return invoice ? readStripeInvoiceSubscriptionId(invoice) : null;
  }

  // Since Stripe Basil, a charge no longer names its invoice. Resolve the
  // payment on the charge's own account. Never guess among split allocations.
  const intent = readStripeObjectId(charge.payment_intent);
  const customer = readStripeObjectId(charge.customer);
  if (!intent || !customer) return null;
  const matches = await getStripeClient().invoicePayments.list(
    {
      payment: { type: "payment_intent", payment_intent: intent },
      status: "paid", limit: 2, expand: ["data.invoice"],
    },
    providerAccountId ? { stripeAccount: providerAccountId } : undefined,
  );
  if (matches.has_more || matches.data.length !== 1) return null;
  const match = matches.data[0];
  if (match.status !== "paid" || match.payment.type !== "payment_intent"
    || readStripeObjectId(match.payment.payment_intent) !== intent
    || match.amount_paid !== charge.amount || match.currency !== charge.currency
    || match.livemode !== charge.livemode) return null;
  const invoice = typeof match.invoice === "string"
    ? await retrieveStripeInvoiceForEvidence(match.invoice, providerAccountId)
    : match.invoice;
  if (!invoice || invoice.deleted || readStripeObjectId(invoice.customer) !== customer
    || invoice.currency !== charge.currency || invoice.livemode !== charge.livemode) return null;
  return readStripeInvoiceSubscriptionId(invoice);
}

async function syncCommunitySubscriptionFromStripeSubscription(
  ctx: any,
  event: Stripe.Event,
  subscription: Stripe.Subscription | null,
  options?: {
    preserveRiskRevocation?: boolean;
    allowRiskRestoration?: boolean;
    isTerminalCancellation?: boolean;
    forceStatus?: "active" | "past_due" | "cancel_at_period_end" | "ended";
    providerEventCreatedAt?: number;
  },
): Promise<Record<string, unknown>> {
  const providerSubscriptionId = String(subscription?.id ?? "").trim();
  if (!subscription || !providerSubscriptionId) {
    return { ok: true, ignored: true, reason: "stripe_subscription_missing" };
  }
  const providerAccountId = readStripeEventAccountId(event);
  if (!providerAccountId) {
    return { ok: true, ignored: true, reason: "community_subscription_provider_account_required" };
  }
  const existingCommunitySubscription = await ctx.runQuery(
    internal.communityCommerce
      .getCommunitySubscriptionByProviderSubscriptionIdInternal as any,
    {
      providerAccountId,
      providerSubscriptionId,
    },
  );
  if (!existingCommunitySubscription?.communityId || !existingCommunitySubscription?.userId) {
    return { ok: true, ignored: true, reason: "community_subscription_not_found" };
  }
  const providerPriceId = subscription.items.data[0]?.price?.id ?? null;
  const { cycleStartedAt, cycleEndsAt } = readStripeSubscriptionCycle(subscription);
  const normalizedCommunityStatus =
    options?.forceStatus ??
    normalizeStripeCommunitySubscriptionStatus({
      subscriptionStatus: subscription.status,
      cancelAtPeriodEnd: (subscription as any)?.cancel_at_period_end,
    });
  const providerEventCreatedAt =
    typeof options?.providerEventCreatedAt === "number" && Number.isFinite(options.providerEventCreatedAt)
      ? Math.floor(options.providerEventCreatedAt)
      : readStripeEventCreatedAtMs(event);
  const result = await ctx.runMutation(
    internal.communityCommerce.syncCommunitySubscriptionLifecycleInternal as any,
    {
      communityId: existingCommunitySubscription.communityId,
      userId: existingCommunitySubscription.userId,
      source: "stripe",
      pricePointId: existingCommunitySubscription.pricePointId ?? undefined,
      providerAccountId,
      providerPriceId,
      providerSubscriptionId,
      providerCustomerId:
        typeof subscription.customer === "string" ? subscription.customer : null,
      status: normalizedCommunityStatus,
      currentPeriodStartIso: toIsoStringOrUndefined(cycleStartedAt),
      currentPeriodEndIso: toIsoStringOrUndefined(cycleEndsAt),
      cancelAtPeriodEnd: Boolean((subscription as any)?.cancel_at_period_end),
      preserveRiskRevocation: options?.preserveRiskRevocation === true,
      allowRiskRestoration: options?.allowRiskRestoration === true,
      isTerminalCancellation:
        options?.isTerminalCancellation === true ||
        String(subscription.status ?? "").trim().toLowerCase() === "canceled",
      providerEventCreatedAt,
      nowMs: providerEventCreatedAt,
    },
  );
  if (result?.ignored) return result;
  return {
    ok: true,
    subscription_status: normalizedCommunityStatus,
    provider_subscription_id: providerSubscriptionId,
    provider_account_id: providerAccountId,
  };
}

async function syncFounderSubscriptionFromStripeSubscription(
  ctx: any,
  event: Stripe.Event,
  subscription: Stripe.Subscription | null,
  options?: {
    forceStatus?: "past_due" | "ended";
    allowRiskRestoration?: boolean;
  },
): Promise<Record<string, any>> {
  if (readStripeEventAccountId(event)) {
    return { ok: true, ignored: true, reason: "founder_subscription_connected_event" };
  }
  const providerSubscriptionId = String(subscription?.id ?? "").trim();
  if (!subscription || !providerSubscriptionId) {
    return { ok: true, ignored: true, reason: "stripe_subscription_missing" };
  }
  const providerPriceId = subscription.items.data[0]?.price?.id ?? null;
  const { cycleStartedAt, cycleEndsAt } = readStripeSubscriptionCycle(subscription);
  return await ctx.runMutation(
    (internal as any).founderBilling.syncFounderSubscriptionFromStripeInternal,
    {
      localSessionId:
        readStripeMetadataString(subscription.metadata, "local_session_id") ?? null,
      providerCustomerId:
        typeof subscription.customer === "string" ? subscription.customer : null,
      providerSubscriptionId,
      providerPriceId,
      subscriptionStatus:
        options?.forceStatus ?? normalizeStripeCommunitySubscriptionStatus({
          subscriptionStatus: subscription.status,
          cancelAtPeriodEnd: (subscription as any)?.cancel_at_period_end,
        }),
      currentPeriodStartAt: cycleStartedAt,
      currentPeriodEndAt: cycleEndsAt,
      cancelAtPeriodEnd: Boolean((subscription as any)?.cancel_at_period_end),
      providerEventCreatedAt: readStripeEventCreatedAtMs(event),
      allowRiskRestoration: options?.allowRiskRestoration === true,
    },
  );
}

async function syncFounderSubscriptionRiskStatus(
  ctx: any,
  event: Stripe.Event,
  args: {
    providerSubscriptionId: string | null;
    status: "past_due" | "ended";
    revokedReason: string;
  },
): Promise<Record<string, any>> {
  if (readStripeEventAccountId(event)) {
    return { ok: true, ignored: true, reason: "founder_subscription_connected_event" };
  }
  const providerSubscriptionId = String(args.providerSubscriptionId ?? "").trim();
  if (!providerSubscriptionId) {
    return { ok: true, ignored: true, reason: "founder_subscription_id_missing" };
  }
  return await ctx.runMutation(
    (internal as any).founderBilling.syncFounderSubscriptionRiskStatusInternal,
    {
      providerSubscriptionId,
      status: args.status,
      revokedReason: args.revokedReason,
      providerEventCreatedAt: readStripeEventCreatedAtMs(event),
    },
  );
}

async function syncCommunitySubscriptionRiskStatus(
  ctx: any,
  event: Stripe.Event,
  args: {
    providerSubscriptionId: string | null;
    status: "active" | "past_due" | "cancel_at_period_end" | "canceled" | "ended";
    revokedReason: string;
  },
): Promise<Record<string, unknown>> {
  const providerSubscriptionId = String(args.providerSubscriptionId ?? "").trim();
  if (!providerSubscriptionId) {
    return { ok: true, ignored: true, reason: "community_subscription_id_missing" };
  }
  const providerAccountId = readStripeEventAccountId(event);
  if (!providerAccountId) {
    return { ok: true, ignored: true, reason: "community_subscription_provider_account_required" };
  }
  // A refund or dispute on a paid pod: that pod's access ends.
  if (args.status === "ended" || args.status === "canceled") {
    const podResult = await endPodPaymentForRisk(ctx, { providerAccountId, providerSubscriptionId, reason: args.revokedReason });
    if (podResult) return podResult;
  }
  const existingCommunitySubscription = await ctx.runQuery(
    internal.communityCommerce
      .getCommunitySubscriptionByProviderSubscriptionIdInternal as any,
    {
      providerAccountId,
      providerSubscriptionId,
    },
  );
  if (!existingCommunitySubscription?.communityId || !existingCommunitySubscription?.userId) {
    // Paid before signing in and not granted yet: there's no subscription row,
    // so the refund or dispute is kept on the checkout, which then never grants.
    if (args.status === "ended" || args.status === "canceled") {
      const recorded = await ctx.runMutation(internal.communityCheckoutBuyer.revokeUngrantedCommunityCheckoutInternal, {
        providerAccountId, providerSubscriptionId, revokedReason: args.revokedReason,
      });
      if (recorded.revoked) return { ok: true, provider_subscription_id: providerSubscriptionId, checkout_revoked: true };
    }
    return { ok: true, ignored: true, reason: "community_subscription_not_found" };
  }
  const eventCreatedAtMs = readStripeEventCreatedAtMs(event);
  const lifecycle = await ctx.runMutation(
    internal.communityCommerce.syncCommunitySubscriptionLifecycleInternal as any,
    {
      communityId: existingCommunitySubscription.communityId,
      userId: existingCommunitySubscription.userId,
      source: "stripe",
      pricePointId: existingCommunitySubscription.pricePointId ?? undefined,
      providerAccountId,
      providerSubscriptionId,
      status: args.status,
      revokedReason: args.revokedReason,
      isRiskRevocation: args.status === "ended" || args.status === "canceled",
      providerEventCreatedAt: eventCreatedAtMs,
      nowMs: eventCreatedAtMs,
    },
  );
  if (lifecycle?.ignored) return lifecycle;
  return {
    ok: true,
    provider_subscription_id: providerSubscriptionId,
    provider_account_id: providerAccountId,
    subscription_status: args.status,
    revoked_reason: args.revokedReason,
  };
}

// Either notice can arrive first. A current charge has no embedded refunds
// by default, and its total may include pending money. Count settled rows only.
async function reconcileSubscriptionRefund(
  ctx: any,
  event: Stripe.Event,
  charge: Stripe.Charge | null,
  notification?: Stripe.Refund,
) {
  const providerAccountId = readStripeEventAccountId(event);
  const providerSubscriptionId = await resolveStripeSubscriptionIdFromCharge(charge, providerAccountId);
  if (!charge || !providerSubscriptionId) return { ignored: true, reason: "refund_subscription_missing" };
  const refunds = (await listStripeRefundsForCharge({ providerAccountId, providerChargeId: charge.id }))
    .filter(row => stripeRefundStatusIsSucceeded(row) && readStripeObjectId(row.charge) === charge.id);
  const refund = notification ? refunds.find(row => row.id === notification.id) : refunds[0];
  if (!refund) return { ignored: true, reason: "refund_not_succeeded" };
  const total = refunds.reduce((sum, row) => sum + row.amount, 0);
  const communityAccessResult = charge.amount > 0 && total >= charge.amount
    ? await revokeFullyRefundedSubscription(ctx, event, providerSubscriptionId)
    : { ok: true, ignored: true, reason: "partial_refund_access_retained" };
  // A guest with no grant has no subscription in personal Billing to stop.
  // The full-refund hold is permanent. Confirm the exact checkout on this
  // seller before stopping renewal. A failed call leaves the hold in place
  // and fails the webhook so delivery can retry the idempotent stop.
  const providerCustomerId = readStripeObjectId(charge.customer);
  if (communityAccessResult.checkout_revoked && providerAccountId && providerCustomerId &&
    await ctx.runQuery(internal.communityCheckoutBuyer.hasCompletedGuestPaymentInternal, {
      providerAccountId, providerSubscriptionId, providerCustomerId, requireUngrantedRefund: true,
    })) {
    const stopped = await cancelStripeSubscriptionIfActive({ providerAccountId, providerSubscriptionId });
    if (stopped === "missing") throw new Error("refunded_guest_subscription_missing");
  }
  // The fee reconciler reads all refunds again under the fee lock. One pass
  // covers the entire charge, even when Stripe replays every notification.
  const applicationFeeRefundResult = await reverseCommunityApplicationFeesForRefund({
    ctx, event, charge, refund, providerSubscriptionId,
  });
  return { communityAccessResult, applicationFeeRefundResult };
}

async function revokeFullyRefundedSubscription(ctx: any, event: Stripe.Event, providerSubscriptionId: string) {
  const founderSubscriptionResult = await syncFounderSubscriptionRiskStatus(ctx, event, {
    providerSubscriptionId,
    status: "ended",
    revokedReason: "subscription_refunded",
  });
  if (!founderSubscriptionResult?.ignored) return founderSubscriptionResult;
  return await syncCommunitySubscriptionRiskStatus(ctx, event, {
    providerSubscriptionId,
    status: "ended",
    revokedReason: "subscription_refunded",
  });
}

async function syncCommunityAccessForDispute(
  ctx: any,
  event: Stripe.Event,
  args: {
    charge: Stripe.Charge | null;
    outcome: "opened" | "won" | "lost" | "funds_reinstated" | "unknown";
  },
): Promise<Record<string, unknown>> {
  const providerAccountId = readStripeEventAccountId(event);
  const providerSubscriptionId = await resolveStripeSubscriptionIdFromCharge(
    args.charge,
    providerAccountId,
  );
  if (!providerSubscriptionId) {
    return { ok: true, ignored: true, reason: "dispute_subscription_missing" };
  }
  if (args.outcome === "opened") {
    const founderSubscriptionResult = await syncFounderSubscriptionRiskStatus(ctx, event, {
      providerSubscriptionId,
      status: "ended",
      revokedReason: "subscription_dispute_opened",
    });
    if (!founderSubscriptionResult?.ignored) return founderSubscriptionResult;
    return await syncCommunitySubscriptionRiskStatus(ctx, event, {
      providerSubscriptionId,
      status: "ended",
      revokedReason: "subscription_dispute_opened",
    });
  }
  if (args.outcome === "lost") {
    const founderSubscriptionResult = await syncFounderSubscriptionRiskStatus(ctx, event, {
      providerSubscriptionId,
      status: "ended",
      revokedReason: "subscription_dispute_lost",
    });
    if (!founderSubscriptionResult?.ignored) return founderSubscriptionResult;
    return await syncCommunitySubscriptionRiskStatus(ctx, event, {
      providerSubscriptionId,
      status: "ended",
      revokedReason: "subscription_dispute_lost",
    });
  }
  if (args.outcome === "won" || args.outcome === "funds_reinstated") {
    const subscription = await retrieveStripeSubscriptionForEvidence(
      providerSubscriptionId,
      providerAccountId,
    );
    const founderSubscriptionResult = await syncFounderSubscriptionFromStripeSubscription(
      ctx,
      event,
      subscription,
      { allowRiskRestoration: true },
    );
    if (!founderSubscriptionResult?.ignored) return founderSubscriptionResult;
    const communityResult = await syncCommunitySubscriptionFromStripeSubscription(
      ctx,
      event,
      subscription,
      { allowRiskRestoration: true },
    );
    // Paid before signing in and not granted yet: the dispute's block on the
    // checkout lifts, so the buyer gets in when they sign in.
    if ((communityResult as any)?.ignored && providerAccountId) {
      const restored = await ctx.runMutation(internal.communityCheckoutBuyer.restoreUngrantedCommunityCheckoutInternal, {
        providerAccountId, providerSubscriptionId,
      });
      if (restored.restored) return { ok: true, provider_subscription_id: providerSubscriptionId, checkout_restored: true };
    }
    return communityResult;
  }
  return {
    ok: true,
    ignored: true,
    reason: "dispute_outcome_unknown",
    provider_subscription_id: providerSubscriptionId,
  };
}

export function registerRuntimeBillingRoutes(
  args: RegisterRuntimeBillingRoutesArgs,
): void {
  const { http, httpAction, jsonResponse } = args;

  http.route({
    path: "/billing/stripe_webhook",
    method: "POST",
    handler: httpAction(async (ctx, req) => {
      const requestPath = new URL(req.url).pathname;
      const signature = readStripeSignature(req);
      if (!signature) {
        return jsonResponse(req, 400, {
          ok: false,
          code: "stripe_signature_missing",
          error: "stripe_signature_missing",
          message: "Missing Stripe signature.",
        });
      }

      const payload = await req.text();
      let event: Stripe.Event;
      let webhookScope: "account" | "connect" | null = null;
      let stripeEventType: string | null = null;
      let stripeEventId: string | null = null;
      try {
        const verifiedWebhook = await verifyStripeWebhookSignature({ payload, signature });
        event = verifiedWebhook.event;
        webhookScope = verifiedWebhook.scope;
        stripeEventType = event.type;
        stripeEventId = event.id;
        await recordStripeWebhookAudit(ctx, {
          eventKey: `stripe_webhook_received:${event.id}`,
          eventType: "stripe_webhook_received",
          status: "started",
          stripeEventType,
          stripeEventId,
          metadata: {
            stripeAccountId: readStripeEventAccountId(event),
            webhookScope,
          },
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        logStructuredError("stripe_webhook_signature_invalid", {
          error,
          requestPath,
          hasSignature: true,
        });
        return jsonResponse(req, 400, {
          ok: false,
          code: "stripe_signature_invalid",
          error: "stripe_signature_invalid",
          message,
        });
      }

      try {
        const processedResponse = async (
          responsePayload: Record<string, unknown>,
          status: "succeeded" | "ignored" = "succeeded",
        ) => {
          await recordStripeWebhookAudit(ctx, {
            eventKey: `stripe_webhook_processed:${stripeEventId ?? "unknown"}:${status}:${String(responsePayload.reason ?? responsePayload.event ?? "received")}`,
            eventType: "stripe_webhook_processed",
            status,
            stripeEventType,
            stripeEventId,
            metadata: {
              stripeAccountId: readStripeEventAccountId(event),
              webhookScope,
              response: responsePayload,
            },
          });
          return jsonResponse(req, 200, responsePayload);
        };

        const eventCreatedAt =
          Number(event.created ?? 0) > 0
            ? Number(event.created) * 1000
            : Date.now();
        const providerAccountId = readStripeEventAccountId(event);

        // A connected seller may also use other apps or test environments.
        // Their metadata is a string, not necessarily a local payment ID.
        const podPaymentId = event.type === "checkout.session.completed"
          || event.type === "checkout.session.async_payment_succeeded"
          || event.type === "customer.subscription.updated"
          || event.type === "customer.subscription.deleted"
          ? readStripeMetadataString(event.data.object.metadata, POD_PAYMENT_METADATA_KEY) : null;
        if (podPaymentId) {
          if (!providerAccountId) {
            return processedResponse({ ok: true, ignored: true, event: event.type, reason: "pod_payment_provider_account_required" }, "ignored");
          }
          if (!await ctx.runQuery(internal.communityPodPayments.normalizePodPaymentIdInternal, { paymentId: podPaymentId })) {
            return processedResponse({ ok: true, ignored: true, event: event.type, reason: "pod_payment_id_invalid" }, "ignored");
          }
        }

        if (
          event.type === "checkout.session.completed" ||
          event.type === "checkout.session.async_payment_succeeded"
        ) {
          const session = event.data.object as Stripe.Checkout.Session;
          const boostReceiptKey = !providerAccountId
            && readStripeMetadataString(session.metadata, "checkout_mode") === "founder_usage_boost"
            ? readStripeMetadataString(session.metadata, "boost_receipt_key")
            : null;
          if (boostReceiptKey) {
            if (!readStripePaymentReady(session.payment_status)) {
              return processedResponse({
                ok: true,
                ignored: true,
                event: event.type,
                reason: "founder_usage_boost_payment_pending",
              }, "ignored");
            }
            const boostResult = await (ctx as any).runMutation(
              (internal as any).founderUsageBoosts.grantFounderUsageBoostFromStripeInternal,
              {
                receiptKey: boostReceiptKey,
                providerCheckoutSessionId: session.id,
                providerCustomerId:
                  typeof session.customer === "string" ? session.customer : null,
                providerPaymentIntentId:
                  typeof session.payment_intent === "string" ? session.payment_intent : null,
                providerChargeId: null,
                amountTotalCents: Number(session.amount_total ?? 0),
                currency: String(session.currency ?? ""),
                providerEventCreatedAt: eventCreatedAt,
                nowMs: Date.now(),
              },
            );
            if (boostResult?.retryable) {
              throw new Error(String(boostResult.reason || "founder_usage_boost_retryable"));
            }
            return processedResponse({
              ok: true,
              received: !boostResult?.ignored,
              ignored: Boolean(boostResult?.ignored),
              event: event.type,
              result: boostResult,
            }, boostResult?.ignored ? "ignored" : "succeeded");
          }
          const localSessionId =
            readStripeLocalSessionIdFromCheckoutSession(session);
          if (localSessionId) {
            const founderCheckoutSession = providerAccountId
              ? null
              : await (ctx as any).runQuery(
                  (internal as any).founderBilling
                    .getFounderSubscriptionCheckoutSessionInternal,
                  { sessionId: localSessionId },
                );
            if (founderCheckoutSession) {
              if (!readStripePaymentReady(session.payment_status)) {
                return processedResponse({
                  ok: true,
                  ignored: true,
                  event: event.type,
                  reason: "founder_subscription_payment_pending",
                }, "ignored");
              }
              const subscriptionId =
                typeof session.subscription === "string" ? session.subscription : null;
              if (!subscriptionId) {
                return processedResponse({
                  ok: true,
                  ignored: true,
                  event: event.type,
                  reason: "founder_subscription_missing",
                }, "ignored");
              }
              const subscription = await getStripeClient().subscriptions.retrieve(subscriptionId);
              const providerPriceId = subscription.items.data[0]?.price?.id ?? null;
              const { cycleStartedAt, cycleEndsAt } = readStripeSubscriptionCycle(subscription);
              const result = await (ctx as any).runMutation(
                (internal as any).founderBilling.syncFounderSubscriptionFromStripeInternal,
                {
                  localSessionId,
                  providerCheckoutSessionId: session.id,
                  providerCustomerId:
                    typeof subscription.customer === "string"
                      ? subscription.customer
                      : typeof session.customer === "string"
                        ? session.customer
                        : null,
                  providerSubscriptionId: subscription.id,
                  providerPriceId,
                  subscriptionStatus: normalizeStripeCommunitySubscriptionStatus({
                    subscriptionStatus: subscription.status,
                    cancelAtPeriodEnd: (subscription as any)?.cancel_at_period_end,
                  }),
                  currentPeriodStartAt: cycleStartedAt,
                  currentPeriodEndAt: cycleEndsAt,
                  cancelAtPeriodEnd: Boolean((subscription as any)?.cancel_at_period_end),
                  verifiedCheckoutPayment: true,
                  providerEventCreatedAt: eventCreatedAt,
                },
              );
              return processedResponse({
                ok: true,
                received: true,
                event: event.type,
                result,
              });
            }
          }
        }

        // A community checkout: paid now, or (bank debits) paid later when the
        // delayed payment succeeds; the pending first notice is ignored below.
        if (event.type === "checkout.session.completed" || event.type === "checkout.session.async_payment_succeeded") {
          const session = event.data.object as Stripe.Checkout.Session;
          // A paid pod's checkout (communityPodPayments), never a community join.
          if (podPaymentId && providerAccountId) {
            const outcome = await syncPodPaymentFromCheckoutSession(ctx, {
              paymentId: podPaymentId, providerAccountId, session, providerEventAt: readStripeEventCreatedAtMs(event),
            });
            return outcome === "synced"
              ? processedResponse({ ok: true, received: true, event: event.type })
              : processedResponse({ ok: true, ignored: true, event: event.type, reason: `pod_payment_${outcome}` }, "ignored");
          }
          const localSessionId =
            readStripeLocalSessionIdFromCheckoutSession(session);
          if (!localSessionId) {
            return processedResponse({
              ok: true,
              ignored: true,
              event: event.type,
              reason: "checkout_local_session_id_missing",
            }, "ignored");
          }
          const communityCheckoutSession = await (ctx as any).runQuery(
            internal.communityCommerce.getCommunityJoinCheckoutSessionInternal as any,
            {
              sessionId: localSessionId,
            },
          );
          if (communityCheckoutSession) {
            const communityProviderAccountId = requireCommunityProviderAccountMatch({
              expectedProviderAccountId: communityCheckoutSession.providerAccountId,
              actualProviderAccountId: providerAccountId,
              missingCode: "community_checkout_provider_account_required",
              mismatchCode: "community_checkout_provider_account_mismatch",
            });
            const synced = await syncCommunityCheckoutFromStripe(ctx, {
              localSessionId,
              providerAccountId: communityProviderAccountId,
              session,
              nowMs: Number(event.created ?? 0) > 0 ? Number(event.created) * 1000 : Date.now(),
            });
            if (synced !== "synced") {
              return processedResponse({
                ok: true,
                ignored: true,
                event: event.type,
                reason: synced,
              }, "ignored");
            }
            return processedResponse({
              ok: true,
              received: true,
              event: event.type,
            });
          }
          return processedResponse({
            ok: true,
            ignored: true,
            event: event.type,
            reason: "checkout_session_not_found",
          }, "ignored");
        }

        if (
          event.type === "invoice.paid" ||
          event.type === "invoice.payment_succeeded"
        ) {
          const invoice = event.data.object as Stripe.Invoice;
          const billingReason = String(invoice.billing_reason ?? "").trim();
          if (billingReason !== "subscription_cycle") {
            return processedResponse({
              ok: true,
              ignored: true,
              event: event.type,
              reason: "invoice_not_subscription_cycle",
              billingReason,
            }, "ignored");
          }
          const providerSubscriptionId = readStripeInvoiceSubscriptionId(invoice);
          if (!providerSubscriptionId) {
            return processedResponse({
              ok: true,
              ignored: true,
              event: event.type,
              reason: "invoice_subscription_missing",
            }, "ignored");
          }
          const amountBaseUnits = Number(invoice.amount_paid ?? 0);
          const currency = String(invoice.currency ?? "").trim().toLowerCase();
          if (!Number.isFinite(amountBaseUnits) || amountBaseUnits <= 0 || !currency) {
            return processedResponse({
              ok: true,
              ignored: true,
              event: event.type,
              reason: "invoice_paid_amount_missing",
            }, "ignored");
          }
          // Connected Standard accounts also emit renewals for the founder's own
          // outside-business subscriptions; check Convex first before calling Stripe.
          if (providerAccountId) {
            const knownCommunitySubscription = await (ctx as any).runQuery(
              internal.communityCommerce
                .getCommunitySubscriptionByProviderSubscriptionIdInternal as any,
              {
                providerAccountId,
                providerSubscriptionId,
              },
            );
            if (!knownCommunitySubscription?.communityId || !knownCommunitySubscription?.userId) {
              return processedResponse({
                ok: true,
                ignored: true,
                event: event.type,
                reason: "community_subscription_not_found",
              }, "ignored");
            }
          }
          const subscription = await retrieveStripeSubscriptionForEvidence(
            providerSubscriptionId,
            providerAccountId,
          );
          const founderSubscriptionResult = await syncFounderSubscriptionFromStripeSubscription(
            ctx,
            event,
            subscription,
          );
          if (!founderSubscriptionResult?.ignored) {
            return processedResponse({
              ok: true,
              received: true,
              event: event.type,
              founderSubscriptionResult,
            });
          }
          const rawEventAtMs = readStripeEventCreatedAtMs(event);
          const paidAtSec = Number((invoice as any)?.status_transitions?.paid_at ?? 0);
          const effectiveInvoiceEventAtMs =
            Number.isFinite(paidAtSec) && paidAtSec > 0
              ? Math.min(rawEventAtMs, Math.floor(paidAtSec * 1000))
              : rawEventAtMs;
          const communityLifecycleResult = await syncCommunitySubscriptionFromStripeSubscription(
            ctx,
            event,
            subscription,
            {
              allowRiskRestoration: true,
              providerEventCreatedAt: effectiveInvoiceEventAtMs,
            },
          );
          return processedResponse({
            ok: true,
            received: true,
            event: event.type,
            communityLifecycleResult,
          });
        }

        if (event.type === "invoice.payment_failed") {
          const invoice = event.data.object as Stripe.Invoice;
          const providerSubscriptionId = readStripeInvoiceSubscriptionId(invoice);
          if (!providerSubscriptionId) {
            return processedResponse({
              ok: true,
              ignored: true,
              event: event.type,
              reason: "invoice_subscription_missing",
            }, "ignored");
          }
          // Skip outside-business failed invoices on connected Standard accounts without hitting Stripe.
          if (providerAccountId) {
            const knownCommunitySubscription = await (ctx as any).runQuery(
              internal.communityCommerce
                .getCommunitySubscriptionByProviderSubscriptionIdInternal as any,
              {
                providerAccountId,
                providerSubscriptionId,
              },
            );
            if (!knownCommunitySubscription?.communityId || !knownCommunitySubscription?.userId) {
              return processedResponse({
                ok: true,
                ignored: true,
                event: event.type,
                reason: "community_subscription_not_found",
              }, "ignored");
            }
          }
          const subscription = await retrieveStripeSubscriptionForEvidence(
            providerSubscriptionId,
            providerAccountId,
          );
          const founderSubscriptionResult = await syncFounderSubscriptionFromStripeSubscription(
            ctx,
            event,
            subscription,
            { forceStatus: "past_due" },
          );
          if (!founderSubscriptionResult?.ignored) {
            return processedResponse({
              ok: true,
              received: true,
              event: event.type,
              founderSubscriptionResult,
            });
          }
          const founderRiskResult = await syncFounderSubscriptionRiskStatus(ctx, event, {
            providerSubscriptionId,
            status: "past_due",
            revokedReason: "subscription_payment_failed",
          });
          if (!founderRiskResult?.ignored) {
            return processedResponse({
              ok: true,
              received: true,
              event: event.type,
              founderSubscriptionResult: founderRiskResult,
            });
          }
          const communityLifecycleResult = subscription
            ? await syncCommunitySubscriptionFromStripeSubscription(ctx, event, subscription, {
              preserveRiskRevocation: true,
            })
            : await syncCommunitySubscriptionRiskStatus(ctx, event, {
              providerSubscriptionId,
              status: "past_due",
              revokedReason: "subscription_payment_failed",
            });
          return processedResponse({
            ok: true,
            received: true,
            event: event.type,
            communityLifecycleResult,
          });
        }

        if (
          event.type === "refund.created" ||
          event.type === "refund.updated" ||
          event.type === "refund.failed"
        ) {
          const refund = event.data.object as Stripe.Refund;
          const refundStatus = String((refund as any)?.status ?? "")
            .trim()
            .toLowerCase();
          if (
            event.type === "refund.failed" ||
            refundStatus === "failed" ||
            refundStatus === "canceled"
          ) {
            const refundEvidence = readStripeRefundEvidence(refund);
            const charge = await retrieveStripeChargeForEvidence(
              refundEvidence.sourceProviderChargeId,
              providerAccountId,
            );
            if (
              providerAccountId &&
              charge &&
              !(await isConnectedChargePotentiallyPolynet(ctx, { providerAccountId, charge }))
            ) {
              return processedResponse({
                ok: true,
                ignored: true,
                event: event.type,
                reason: "connected_charge_not_polynet",
              }, "ignored");
            }
            const providerSubscriptionId = await resolveStripeSubscriptionIdFromCharge(
              charge,
              providerAccountId,
            );
            const subscription = await retrieveStripeSubscriptionForEvidence(
              providerSubscriptionId,
              providerAccountId,
            );
            const founderSubscriptionResult = await syncFounderSubscriptionFromStripeSubscription(
              ctx,
              event,
              subscription,
              { allowRiskRestoration: true },
            );
            if (!founderSubscriptionResult?.ignored) {
              return processedResponse({
                ok: true,
                received: true,
                event: event.type,
                reason: "refund_failed_no_reversal",
                founderSubscriptionResult,
              });
            }
            const communityAccessResult = await syncCommunitySubscriptionFromStripeSubscription(
              ctx,
              event,
              subscription,
              { preserveRiskRevocation: true },
            );
            return processedResponse({
              ok: true,
              received: true,
              event: event.type,
              reason: "refund_failed_no_reversal",
              communityAccessResult,
            });
          }
          const refundEvidence = readStripeRefundEvidence(refund);
          if (!refundEvidence.sourceProviderRefundId) {
            return processedResponse({
              ok: true,
              ignored: true,
              event: event.type,
              reason: "refund_id_missing",
            }, "ignored");
          }
          const charge = await retrieveStripeChargeForEvidence(
            refundEvidence.sourceProviderChargeId,
            providerAccountId,
          );
          if (
            providerAccountId &&
            charge &&
            !(await isConnectedChargePotentiallyPolynet(ctx, { providerAccountId, charge }))
          ) {
            return processedResponse({
              ok: true,
              ignored: true,
              event: event.type,
              reason: "connected_charge_not_polynet",
            }, "ignored");
          }
          if (!providerAccountId && charge) {
            const boostRevoke = await (ctx as any).runMutation(
              (internal as any).founderUsageBoosts.revokeFounderUsageBoostFromStripeInternal,
              {
                providerPaymentIntentId:
                  typeof charge.payment_intent === "string" ? charge.payment_intent : null,
                receiptKey: readStripeMetadataString((charge as any)?.metadata, "boost_receipt_key"),
                outcome: "refunded",
                revokedReason: "boost_refunded",
                providerEventCreatedAt: eventCreatedAt,
                nowMs: Date.now(),
              },
            );
            if (!boostRevoke?.ignored) {
              return processedResponse({
                ok: true,
                received: true,
                event: event.type,
                boostRevoke,
              });
            }
          }
          const result = await reconcileSubscriptionRefund(ctx, event, charge, refund);
          return processedResponse({
            ok: true,
            received: true,
            event: event.type,
            ...result,
          }, result.ignored ? "ignored" : "succeeded");
        }

        if (event.type === "charge.refunded") {
          const charge = event.data.object as Stripe.Charge;
          if (!providerAccountId) {
            const boostRevoke = await (ctx as any).runMutation(
              (internal as any).founderUsageBoosts.revokeFounderUsageBoostFromStripeInternal,
              {
                providerPaymentIntentId:
                  typeof charge.payment_intent === "string" ? charge.payment_intent : null,
                receiptKey: readStripeMetadataString((charge as any)?.metadata, "boost_receipt_key"),
                outcome: "refunded",
                revokedReason: "boost_charge_refunded",
                providerEventCreatedAt: eventCreatedAt,
                nowMs: Date.now(),
              },
            );
            if (!boostRevoke?.ignored) {
              return processedResponse({
                ok: true,
                received: true,
                event: event.type,
                boostRevoke,
              });
            }
          }
          const chargeEvidence = readStripeChargeEvidence(charge);
          if (
            providerAccountId &&
            !(await isConnectedChargePotentiallyPolynet(ctx, { providerAccountId, charge }))
          ) {
            return processedResponse({
              ok: true,
              ignored: true,
              event: event.type,
              reason: "connected_charge_not_polynet",
              sourceProviderChargeId: chargeEvidence.sourceProviderChargeId,
            }, "ignored");
          }
          const result = await reconcileSubscriptionRefund(ctx, event, charge);
          return processedResponse({
            ok: true,
            received: true,
            event: event.type,
            ...result,
          }, result.ignored ? "ignored" : "succeeded");
        }

        if (
          event.type === "charge.dispute.created" ||
          event.type === "charge.dispute.closed" ||
          event.type === "charge.dispute.funds_reinstated"
        ) {
          const dispute = event.data.object as Stripe.Dispute;
          const disputeEvidence = readStripeDisputeEvidence(dispute);
          if (!disputeEvidence.sourceProviderDisputeId) {
            return processedResponse({
              ok: true,
              ignored: true,
              event: event.type,
              reason: "dispute_id_missing",
            }, "ignored");
          }
          const charge = await retrieveStripeChargeForEvidence(
            disputeEvidence.sourceProviderChargeId,
            providerAccountId,
          );
          if (
            providerAccountId &&
            charge &&
            !(await isConnectedChargePotentiallyPolynet(ctx, { providerAccountId, charge }))
          ) {
            return processedResponse({
              ok: true,
              ignored: true,
              event: event.type,
              reason: "connected_charge_not_polynet",
            }, "ignored");
          }
          if (event.type === "charge.dispute.created") {
            if (!providerAccountId && charge) {
              const boostRevoke = await (ctx as any).runMutation(
                (internal as any).founderUsageBoosts.revokeFounderUsageBoostFromStripeInternal,
                {
                  providerPaymentIntentId:
                    typeof charge.payment_intent === "string" ? charge.payment_intent : null,
                  receiptKey: readStripeMetadataString((charge as any)?.metadata, "boost_receipt_key"),
                  outcome: "disputed",
                  revokedReason: "boost_dispute_opened",
                  providerEventCreatedAt: eventCreatedAt,
                  nowMs: Date.now(),
                },
              );
              if (!boostRevoke?.ignored) {
                return processedResponse({
                  ok: true,
                  received: true,
                  event: event.type,
                  boostRevoke,
                });
              }
            }
            const communityAccessResult = await syncCommunityAccessForDispute(ctx, event, {
              charge,
              outcome: "opened",
            });
            return processedResponse({
              ok: true,
              received: true,
              event: event.type,
              communityAccessResult,
            });
          }
          const disputeStatus = String(dispute.status ?? "").trim().toLowerCase();
          const outcome =
            event.type === "charge.dispute.funds_reinstated"
              ? "funds_reinstated"
              : disputeStatus === "won"
                ? "won"
                : disputeStatus === "lost"
                  ? "lost"
                  : "unknown";
          if (!providerAccountId && charge) {
            const boostResolution = await (ctx as any).runMutation(
              (internal as any).founderUsageBoosts.resolveFounderUsageBoostDisputeFromStripeInternal,
              {
                providerPaymentIntentId:
                  typeof charge.payment_intent === "string" ? charge.payment_intent : null,
                receiptKey: readStripeMetadataString((charge as any)?.metadata, "boost_receipt_key"),
                outcome,
                providerEventCreatedAt: eventCreatedAt,
                nowMs: Date.now(),
              },
            );
            if (!boostResolution?.ignored) {
              let founderSubscriptionResult: Record<string, unknown> | null = null;
              if (boostResolution?.restoreProviderSubscriptionId) {
                const stripeSubscription = await retrieveStripeSubscriptionForEvidence(
                  String(boostResolution.restoreProviderSubscriptionId),
                  null,
                );
                founderSubscriptionResult = await syncFounderSubscriptionFromStripeSubscription(
                  ctx,
                  event,
                  stripeSubscription,
                  { allowRiskRestoration: true },
                );
              }
              return processedResponse({
                ok: true,
                received: true,
                event: event.type,
                boostResolution,
                ...(founderSubscriptionResult ? { founderSubscriptionResult } : {}),
              });
            }
          }
          const communityAccessResult = await syncCommunityAccessForDispute(ctx, event, {
            charge,
            outcome,
          });
          return processedResponse({
            ok: true,
            received: true,
            event: event.type,
            communityAccessResult,
          });
        }

        if (
          event.type === "customer.subscription.updated" ||
          event.type === "customer.subscription.deleted"
        ) {
          let subscription = event.data.object as Stripe.Subscription;
          // A direct status check can see payment before Stripe delivers its
          // success event. Don't re-open a recovered bill on a delayed failure.
          // Event times only distinguish seconds, so a timestamp tie alone
          // cannot tell a replay from a genuine new failure.
          if (providerAccountId && event.type === "customer.subscription.updated" && subscription.status === "past_due") {
            const target = { providerAccountId, providerSubscriptionId: subscription.id };
            const known = podPaymentId
              ? await ctx.runQuery(internal.communityPodPayments.getPodPaymentByProviderSubscriptionInternal, target)
              : await ctx.runQuery(internal.communityCommerce.getCommunitySubscriptionByProviderSubscriptionIdInternal, target);
            if (known) {
              const current = await retrieveStripeSubscriptionForEvidence(subscription.id, providerAccountId);
              if (!current || current.status !== "past_due" || current.id !== subscription.id
                || readStripeObjectId(current.customer) !== readStripeObjectId(subscription.customer)) {
                return processedResponse({
                  ok: true, ignored: true, event: event.type, reason: "subscription_failure_superseded",
                }, "ignored");
              }
              subscription = current;
            }
          }
          // A paid pod's subscription: its own row, its own grant.
          if (podPaymentId && providerAccountId) {
            const podResult = await syncPodPaymentFromStripeSubscription(ctx, {
              paymentId: podPaymentId, providerAccountId,
              subscription: event.type === "customer.subscription.deleted" ? { ...subscription, status: "canceled" } : subscription,
              providerEventAt: readStripeEventCreatedAtMs(event),
            });
            return processedResponse({ ok: true, received: true, event: event.type, podResult });
          }
          const localSessionId = readStripeMetadataString(
            subscription.metadata,
            "local_session_id",
          );
          const providerPriceId = subscription.items.data[0]?.price?.id ?? null;
          const { cycleStartedAt, cycleEndsAt } =
            readStripeSubscriptionCycle(subscription);
          const normalizedCommunityStatus =
            normalizeStripeCommunitySubscriptionStatus({
              subscriptionStatus: subscription.status,
              cancelAtPeriodEnd: (subscription as any)?.cancel_at_period_end,
            });
          const founderSubscriptionResult = await syncFounderSubscriptionFromStripeSubscription(
            ctx,
            event,
            subscription,
            event.type === "customer.subscription.deleted" ? { forceStatus: "ended" } : undefined,
          );
          if (!founderSubscriptionResult?.ignored) {
            return processedResponse({
              ok: true,
              received: true,
              event: event.type,
              founderSubscriptionResult,
            });
          }
          if (localSessionId) {
            const communityCheckoutSession = await (ctx as any).runQuery(
              internal.communityCommerce.getCommunityJoinCheckoutSessionInternal as any,
              {
                sessionId: localSessionId,
              },
            );
            if (communityCheckoutSession) {
              const communityProviderAccountId = requireCommunityProviderAccountMatch({
                expectedProviderAccountId: communityCheckoutSession.providerAccountId,
                actualProviderAccountId: providerAccountId,
                missingCode: "community_subscription_provider_account_required",
                mismatchCode: "community_subscription_provider_account_mismatch",
              });
              await (ctx as any).runMutation(
                internal.communityCommerce
                  .syncPendingCommunityCheckoutSubscriptionInternal as any,
                {
                  sessionId: localSessionId,
                  providerAccountId: communityProviderAccountId,
                  providerCustomerId:
                    typeof subscription.customer === "string"
                      ? subscription.customer
                      : null,
                  providerSubscriptionId: subscription.id,
                  providerPriceId,
                  subscriptionStatus: normalizedCommunityStatus,
                  currentPeriodStartAt: cycleStartedAt,
                  currentPeriodEndAt: cycleEndsAt,
                  cancelAtPeriodEnd: Boolean((subscription as any)?.cancel_at_period_end),
                  markComplete: false,
                  nowMs:
                    Number(event.created ?? 0) > 0
                      ? Number(event.created) * 1000
                      : Date.now(),
                },
              );
            }
          }
          const communityLifecycleResult = await syncCommunitySubscriptionFromStripeSubscription(
            ctx,
            event,
            subscription,
            {
              preserveRiskRevocation: true,
              ...(event.type === "customer.subscription.deleted"
                ? { forceStatus: "ended" as const, isTerminalCancellation: true }
                : {}),
            },
          );
          if (!communityLifecycleResult.ignored) {
            return processedResponse({
              ok: true,
              received: true,
              event: event.type,
              communityLifecycleResult,
            });
          }
          return processedResponse({
            ok: true,
            ignored: true,
            event: event.type,
            reason: communityLifecycleResult.reason ?? "community_subscription_not_found",
          }, "ignored");
        }

        if (event.type === "account.updated") {
          const account = event.data.object as Stripe.Account;
          const nowMs =
            Number(event.created ?? 0) > 0 ? Number(event.created) * 1000 : Date.now();
          const existingConnectAccount = await (ctx as any).runQuery(
            internal.creatorCommerce.getUserStripeConnectAccountByStripeAccountIdInternal as any,
            {
              stripeAccountId: account.id,
            },
          );
          const metadataUserId = readStripeMetadataString(account.metadata, "user_id");
          const userId = existingConnectAccount?.userId ?? metadataUserId ?? null;
          if (!userId) {
            return processedResponse({
              ok: true,
              ignored: true,
              event: event.type,
              reason: "stripe_connect_user_missing",
            }, "ignored");
          }
          const snapshot = buildStripeConnectAccountSnapshot(account, {
            readyAtMs: nowMs,
            fallbackAccountType:
              existingConnectAccount?.accountType === "standard" ? "standard" : "express",
          });
          await (ctx as any).runMutation(
            internal.creatorCommerce.syncUserStripeConnectAccountInternal as any,
            {
              userId,
              stripeAccountId: snapshot.stripeAccountId,
              accountType: snapshot.accountType,
              country: snapshot.country,
              serviceAgreement: snapshot.serviceAgreement,
              transfersEnabled: snapshot.transfersEnabled,
              status: snapshot.status,
              detailsSubmitted: snapshot.detailsSubmitted,
              chargesEnabled: snapshot.chargesEnabled,
              payoutsEnabled: snapshot.payoutsEnabled,
              requirementsCurrentlyDue: snapshot.requirementsCurrentlyDue,
              requirementsEventuallyDue: snapshot.requirementsEventuallyDue,
              requirementsDisabledReason: snapshot.requirementsDisabledReason,
              onboardingCompleteAt: snapshot.onboardingCompleteAt,
              nowMs,
            },
          );
          return processedResponse({
            ok: true,
            received: true,
            event: event.type,
          });
        }

        if (event.type === "account.application.deauthorized") {
          const deauthorizedAccountId = String(event.account ?? "").trim();
          const nowMs =
            Number(event.created ?? 0) > 0 ? Number(event.created) * 1000 : Date.now();
          if (!deauthorizedAccountId) {
            return processedResponse({
              ok: true,
              ignored: true,
              event: event.type,
              reason: "stripe_connect_account_missing",
            }, "ignored");
          }
          const result = await (ctx as any).runMutation(
            internal.creatorCommerce.markUserStripeConnectAccountDeauthorizedInternal as any,
            {
              stripeAccountId: deauthorizedAccountId,
              nowMs,
            },
          );
          return processedResponse({
            ok: true,
            received: true,
            event: event.type,
            ...result,
          });
        }

        return processedResponse({
          ok: true,
          ignored: true,
          event: event.type,
        }, "ignored");
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        logStructuredError("stripe_webhook_failed", {
          error,
          requestPath,
          stripeEventType: stripeEventType ?? undefined,
          stripeEventId: stripeEventId ?? undefined,
        });
        await recordStripeWebhookAudit(ctx, {
          eventKey: `stripe_webhook_failed:${stripeEventId ?? "unknown"}:${message || "stripe_webhook_failed"}`,
          eventType: "stripe_webhook_failed",
          severity: "error",
          status: "failed",
          stripeEventType,
          stripeEventId,
          metadata: {
            stripeAccountId: readStripeEventAccountId(event),
            webhookScope,
            requestPath,
            errorMessage: message || "Stripe webhook failed.",
          },
        });
        return jsonResponse(req, 400, {
          ok: false,
          code: message || "stripe_webhook_failed",
          error: message || "stripe_webhook_failed",
          message: message || "Stripe webhook failed.",
        });
      }
    }),
  });
}

// A paid community checkout, as Stripe has it, into Polynet's record (and so
// membership): from Stripe's verified notice, or from the return page asking
// Stripe directly so the member needn't wait for the notice. Same path either way.
export async function syncCommunityCheckoutFromStripe(
  ctx: any,
  args: { localSessionId: string; providerAccountId: string; session: Stripe.Checkout.Session; nowMs: number },
): Promise<"synced" | "community_checkout_payment_pending" | "community_subscription_missing"> {
  const session = args.session;
    if (!readStripePaymentReady(session.payment_status)) return "community_checkout_payment_pending";
    const subscriptionId =
      typeof session.subscription === "string"
        ? session.subscription
        : null;
    if (!subscriptionId) return "community_subscription_missing";
    const stripe = getStripeClient();
    const subscription =
      await stripe.subscriptions.retrieve(
        subscriptionId,
        {},
        { stripeAccount: args.providerAccountId },
      );
    const providerPriceId = subscription.items.data[0]?.price?.id ?? null;
    const { cycleStartedAt, cycleEndsAt } =
      readStripeSubscriptionCycle(subscription);
    const latestInvoice =
      readStripeSubscriptionLatestInvoice(subscription) ??
      await retrieveStripeInvoiceForEvidence(
        readStripeObjectId((subscription as any)?.latest_invoice),
        args.providerAccountId,
      );
    const initialInvoiceEvidence = readStripeInvoiceEvidence(
      latestInvoice,
    );
    await (ctx as any).runMutation(
      internal.communityCommerce
        .syncPendingCommunityCheckoutSubscriptionInternal as any,
      {
        sessionId: args.localSessionId,
        providerAccountId: args.providerAccountId,
        providerCheckoutSessionId: session.id,
        providerCustomerId:
          typeof subscription.customer === "string"
            ? subscription.customer
            : typeof session.customer === "string"
              ? session.customer
              : null,
        providerSubscriptionId: subscription.id,
        sourceProviderInvoiceId:
          initialInvoiceEvidence.sourceProviderInvoiceId ?? undefined,
        sourceProviderPaymentIntentId:
          initialInvoiceEvidence.sourceProviderPaymentIntentId ?? undefined,
        sourceProviderChargeId:
          initialInvoiceEvidence.sourceProviderChargeId ?? undefined,
        providerPriceId,
        subscriptionStatus: normalizeStripeCommunitySubscriptionStatus({
          subscriptionStatus: subscription.status,
          cancelAtPeriodEnd: (subscription as any)?.cancel_at_period_end,
        }),
        currentPeriodStartAt: cycleStartedAt,
        currentPeriodEndAt: cycleEndsAt,
        cancelAtPeriodEnd: Boolean((subscription as any)?.cancel_at_period_end),
        markComplete: true,
        buyerEmail: session.customer_details?.email ?? null,
        nowMs: args.nowMs,
      },
    );
    return "synced";
}

// Back from Stripe (the site's Finish): if Polynet hasn't heard yet, ask Stripe
// for this checkout. Only a paid, complete checkout on the founder's account counts.
export const confirmCommunityCheckoutWithStripeInternal = internalAction({
  args: { sessionId: v.string() },
  handler: async (ctx, args) => {
    const row = (await ctx.runQuery(internal.communityCommerce.getCommunityJoinCheckoutSessionInternal as any, { sessionId: args.sessionId })) as {
      status: string; providerCheckoutSessionId: string | null; providerAccountId: string | null;
    } | null;
    if (!row || row.status !== "pending" || !row.providerCheckoutSessionId || !row.providerAccountId) return { outcome: "skipped" };
    const session = await getStripeClient().checkout.sessions.retrieve(row.providerCheckoutSessionId, {}, { stripeAccount: row.providerAccountId });
    if (session.status !== "complete" || readStripeLocalSessionIdFromCheckoutSession(session) !== args.sessionId) return { outcome: "not_paid" };
    return { outcome: await syncCommunityCheckoutFromStripe(ctx, {
      localSessionId: args.sessionId, providerAccountId: row.providerAccountId, session, nowMs: Date.now(),
    }) };
  },
});

