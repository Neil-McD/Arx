import Stripe from "stripe";
import {
  normalizeStripeConnectCountry,
  stripeConnectCountryUsesRecipientServiceAgreement,
} from "../shared/stripeConnectCountries";

export type StripeConnectStatus =
  | "not_connected"
  | "onboarding_required"
  | "pending_requirements"
  | "ready"
  | "restricted";

export type StoredStripeConnectStatus = Exclude<StripeConnectStatus, "not_connected">;

export type StripeConnectRevenueDestinationLike = {
  stripeAccountId?: unknown;
  status?: unknown;
  chargesEnabled?: unknown;
  payoutsEnabled?: unknown;
  transfersEnabled?: unknown;
  serviceAgreement?: unknown;
  requirementsDisabledReason?: unknown;
  deauthorizedAt?: unknown;
};

export function isStripeConnectAccountDeauthorized(
  account: StripeConnectRevenueDestinationLike | null | undefined,
): boolean {
  if (!account) return false;
  if (typeof account.deauthorizedAt === "number" && Number.isFinite(account.deauthorizedAt)) {
    return true;
  }
  return (
    String(account.status ?? "").trim().toLowerCase() === "restricted" &&
    String(account.requirementsDisabledReason ?? "").trim() === "application_deauthorized"
  );
}

export function normalizeStripeConnectRequirementList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((value) => String(value ?? "").trim())
    .filter(Boolean)
    .slice(0, 64);
}

export function normalizeOptionalStripeConnectString(
  raw: unknown,
  maxLen = 300,
): string | null {
  const value = String(raw ?? "").trim();
  if (!value) return null;
  return value.slice(0, maxLen);
}

export function deriveStoredStripeConnectStatus(args: {
  detailsSubmitted: boolean;
  chargesEnabled: boolean;
  payoutsEnabled: boolean;
  transfersEnabled: boolean;
  recipientServiceAgreement: boolean;
  requirementsDisabledReason: string | null;
}): StoredStripeConnectStatus {
  const paymentRouteReady = args.recipientServiceAgreement
    ? args.transfersEnabled && args.payoutsEnabled
    : args.chargesEnabled && args.payoutsEnabled;
  if (paymentRouteReady) return "ready";
  if (args.requirementsDisabledReason) return "restricted";
  if (!args.detailsSubmitted) return "onboarding_required";
  return "pending_requirements";
}

export function getStripeConnectDestinationAccountId(
  account: StripeConnectRevenueDestinationLike | null | undefined,
): string | null {
  const accountId = String(account?.stripeAccountId ?? "").trim();
  return accountId || null;
}

// Community checkout charges directly on the founder's own Stripe account. A
// recipient-only account (Stripe's cross-border service agreement, e.g. Kuwait)
// can receive transfers and payouts but can't take those card payments, even
// when Stripe reports it ready.
export function canReceiveCommunityRevenue(
  account: StripeConnectRevenueDestinationLike | null | undefined,
): boolean {
  if (isStripeConnectAccountDeauthorized(account)) return false;
  const connectStatus = String(account?.status ?? "").trim().toLowerCase();
  return (
    getStripeConnectDestinationAccountId(account) !== null &&
    connectStatus === "ready" &&
    account?.payoutsEnabled === true &&
    account?.chargesEnabled === true &&
    String(account?.serviceAgreement ?? "").trim().toLowerCase() !== "recipient"
  );
}

// Stripe refusing a charge on the founder's account because of what that account
// can do (currency, capability), not because of the buyer: checkout is closed
// for this community, not "try again".
export function isStripeConnectCheckoutCapabilityError(error: unknown): boolean {
  const record = (error ?? {}) as { type?: unknown; message?: unknown };
  if (String(record.type ?? "") !== "StripeInvalidRequestError") return false;
  return /do(?:es)? not support|currently supports these currencies|card_payments|cannot (?:create|accept) (?:charges|payments)/i
    .test(String(record.message ?? ""));
}

export type StripeConnectAccountType = "express" | "standard";

export function buildStripeConnectAccountSnapshot(
  account: Stripe.Account,
  args?: { readyAtMs?: number; fallbackAccountType?: StripeConnectAccountType },
): {
  stripeAccountId: string;
  accountType: StripeConnectAccountType;
  country: string | null;
  serviceAgreement: string | null;
  transfersEnabled: boolean;
  status: StoredStripeConnectStatus;
  detailsSubmitted: boolean;
  chargesEnabled: boolean;
  payoutsEnabled: boolean;
  requirementsCurrentlyDue: string[];
  requirementsEventuallyDue: string[];
  requirementsDisabledReason: string | null;
  onboardingCompleteAt?: number;
} {
  const detailsSubmitted = account.details_submitted === true;
  const chargesEnabled = account.charges_enabled === true;
  const payoutsEnabled = account.payouts_enabled === true;
  const country = normalizeStripeConnectCountry(account.country);
  const serviceAgreement = normalizeOptionalStripeConnectString(
    account.tos_acceptance?.service_agreement,
    40,
  );
  const recipientServiceAgreement =
    serviceAgreement === "recipient" || stripeConnectCountryUsesRecipientServiceAgreement(country);
  const transfersEnabled = account.capabilities?.transfers === "active";
  const requirementsDisabledReason = normalizeOptionalStripeConnectString(
    account.requirements?.disabled_reason,
  );
  const accountType: StripeConnectAccountType =
    account.type === "standard"
      ? "standard"
      : account.type === "express"
        ? "express"
        : args?.fallbackAccountType ?? "express";
  const status = deriveStoredStripeConnectStatus({
    detailsSubmitted,
    chargesEnabled,
    payoutsEnabled,
    transfersEnabled,
    recipientServiceAgreement,
    requirementsDisabledReason,
  });
  return {
    stripeAccountId: account.id,
    accountType,
    country,
    serviceAgreement,
    transfersEnabled,
    status,
    detailsSubmitted,
    chargesEnabled,
    payoutsEnabled,
    requirementsCurrentlyDue: normalizeStripeConnectRequirementList(
      account.requirements?.currently_due,
    ),
    requirementsEventuallyDue: normalizeStripeConnectRequirementList(
      account.requirements?.eventually_due,
    ),
    requirementsDisabledReason,
    onboardingCompleteAt: status === "ready" ? args?.readyAtMs ?? Date.now() : undefined,
  };
}
