// Customer-facing information only. Stripe identifiers and links are never in
// the live subscription list. An action mints a link only on a member's click.
export type MemberSubscription = {
  id: string;
  updatedAt: number;
  communityId: string;
  channelId: string | null;
  title: string;
  amount: number;
  currency: string;
  decimals: number;
  period: "monthly" | "annual";
  periodEnd: number | null;
  // A payment hold exposes only the stop control. It grants no access.
  status: "active" | "past_due" | "cancel_at_period_end" | "payment_hold";
  fullRefundAt?: number;
  cancellation: "pending" | "confirmed" | "failed" | null;
};

export type MembershipRefund = Pick<MemberSubscription, "id" | "communityId" | "updatedAt" | "cancellation"> & {
  status: "payment_hold";
  handle: string;
  fullRefundAt: number;
};

export const MEMBER_BILLING_PATH = "/settings/billing";
