// A community subscription is in one of four states, and every write of that
// state goes through here, so status, cancelAtPeriodEnd and endedAt can't
// disagree:
//   active                renewing, subject to the paid-through window
//   past_due              a payment failed, subject to the same window
//   cancel_at_period_end  stop requested or confirmed, access until term end
//   ended                 no longer grants access (Stripe's "canceled" is stored as ended)
// What the membership does in response lives in communityMembershipLifecycle.

export type CommunitySubscriptionStatus = "active" | "past_due" | "cancel_at_period_end" | "ended";

export function normalizeCommunitySubscriptionStatus(raw: unknown): CommunitySubscriptionStatus | null {
  const value = String(raw ?? "").trim().toLowerCase();
  if (value === "canceled") return "ended";
  if (value === "active" || value === "past_due" || value === "cancel_at_period_end" || value === "ended") return value;
  return null;
}

export function communitySubscriptionStatusGrantsAccess(status: string | null | undefined): boolean {
  return status === "active" || status === "past_due" || status === "cancel_at_period_end";
}

// The same paid-through boundary applies to chat, plan grants and a connected
// app's proof of purchase. An open subscription still blocks duplicate checkout
// while its renewal is being reconciled, even when it no longer grants access.
export const POLYNET_RENEWAL_WEBHOOK_GRACE_MS = 48 * 60 * 60 * 1000;

type SubscriptionWindow = {
  status: string;
  source?: string;
  currentPeriodEndAt?: number;
  cancelAtPeriodEnd: boolean;
  providerCanceled?: boolean;
  riskAccessState?: string;
};

// Checkout and access are different decisions. A refunded membership can
// still renew until Stripe confirms a stop, even with paid access on hold.
export function communitySubscriptionBlocksCheckout(row: SubscriptionWindow & {
  providerSubscriptionId?: string;
  cancelRequestState?: string;
}): boolean {
  if (!row.providerSubscriptionId?.trim()) return false;
  if (communitySubscriptionStatusGrantsAccess(row.status)) return true;
  return row.source === "stripe" && row.status === "ended" && row.riskAccessState === "revoked"
    && !row.providerCanceled && row.cancelRequestState !== "confirmed";
}

export function stripeAccessUntil(row: SubscriptionWindow): number {
  const end = row.currentPeriodEndAt;
  if (typeof end !== "number" || !Number.isSafeInteger(end) || end <= 0 || end > 8.64e15) return 0;
  return row.cancelAtPeriodEnd || row.status === "cancel_at_period_end"
    ? end : end + POLYNET_RENEWAL_WEBHOOK_GRACE_MS;
}

export function communitySubscriptionIsCurrent(row: SubscriptionWindow, nowMs: number): boolean {
  if (!communitySubscriptionStatusGrantsAccess(row.status) || row.providerCanceled || row.riskAccessState === "revoked") return false;
  return row.source !== "stripe" || stripeAccessUntil(row) > nowMs;
}

// The fields that move together with the status. cancelAtPeriodEnd is always
// true for cancel_at_period_end and false once ended; Stripe can also mark an
// active or past-due subscription to stop at the period's end.
export function communitySubscriptionStatusFields(args: {
  status: CommunitySubscriptionStatus;
  cancelAtPeriodEnd?: boolean | null;
  current?: { status?: string; endedAt?: number } | null;
  nowMs: number;
}): { status: CommunitySubscriptionStatus; cancelAtPeriodEnd: boolean; endedAt: number | undefined } {
  const ended = args.status === "ended";
  return {
    status: args.status,
    cancelAtPeriodEnd: args.status === "cancel_at_period_end" || (!ended && Boolean(args.cancelAtPeriodEnd)),
    // An ended subscription keeps the moment it first ended.
    endedAt: ended
      ? (args.current?.status === "ended" && typeof args.current.endedAt === "number" ? args.current.endedAt : args.nowMs)
      : undefined,
  };
}

// Ends a subscription locally (a removal, an archive). Stripe is told separately.
export async function endCommunitySubscription(ctx: any, row: any, nowMs: number): Promise<void> {
  await ctx.db.patch(row._id, {
    ...communitySubscriptionStatusFields({ status: "ended", current: row, nowMs }),
    updatedAt: nowMs,
  });
}
