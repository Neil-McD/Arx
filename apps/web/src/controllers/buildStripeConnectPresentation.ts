import { formatStripeConnectCountry, stripeConnectCountryUsesRecipientServiceAgreement } from "../../../../shared/stripeConnectCountries";
import type { AccountCommerceStatus } from "../../../../shared/accountCommerceStatusGateway";

export type StripeConnectPresentation = {
  status: AccountCommerceStatus["stripe_connect"]["status"];
  isReady: boolean;
  payoutsOnly: boolean;
  newAccountWarning: string | null;
  requirementsPreview: string[];
  connectCtaLabel: string;
  statusTitle: string;
  statusMessage: string;
};

type StripeConnectPresentationSurface = "account" | "community";

export function buildStripeConnectPresentation(args: {
  accountCommerceStatus: AccountCommerceStatus | null;
  surface: StripeConnectPresentationSurface;
  selectedCountry?: string;
  platformFeeBpsOverride?: number | null;
}): StripeConnectPresentation {
  const stripeConnect = args.accountCommerceStatus?.stripe_connect ?? null;
  const status = stripeConnect?.status ?? "not_connected";
  const isReady = stripeConnect?.can_receive_community_revenue === true;
  // Stripe's cross-border accounts (e.g. Kuwait) get payouts but not card payments.
  const payoutsOnly = stripeConnect?.service_agreement === "recipient";
  // A country policy predicts the agreement for a NEW Express account only.
  // Existing accounts are governed by their actual Stripe status.
  const creatingExpress = !stripeConnect?.account_id ||
    (stripeConnect.account_type !== "standard" && !!stripeConnect.country && args.selectedCountry !== stripeConnect.country);
  const newAccountWarning = args.surface === "community" && creatingExpress &&
    stripeConnectCountryUsesRecipientServiceAgreement(args.selectedCountry)
    ? `A new Stripe Express account in ${formatStripeConnectCountry(args.selectedCountry)} can only receive payouts. It cannot take membership payments. You can still launch for free.`
    : null;
  const requirementsPreview = stripeConnect?.requirements_currently_due?.slice(0, 3) ?? [];
  const hasRequirementsPreview = requirementsPreview.length > 0;
  const platformFeePercent = Number(
    args.platformFeeBpsOverride ?? args.accountCommerceStatus?.platform_fee_bps ?? 0,
  ) / 100;
  const connectCtaLabel = isReady || status === "ready"
    ? "Open Stripe dashboard"
    : status === "pending_requirements" || status === "restricted"
      ? "Continue Stripe setup"
      : "Connect Stripe";
  const statusTitle = isReady
    ? "Ready for paid community subscriptions"
    : payoutsOnly
      ? "Members can't pay to join yet"
    : status === "ready"
      ? "Direct card charges are not enabled"
    : status === "restricted"
      ? "Action required before payouts can start"
      : status === "pending_requirements" && !hasRequirementsPreview
        ? "Stripe is reviewing your payout setup"
        : status === "pending_requirements"
          ? "Finish Stripe setup before payouts can start"
          : "Not connected";

  const statusMessage = (() => {
    if (isReady) {
      const accountLabel =
        stripeConnect?.account_type === "standard"
          ? "Your connected Stripe account handles payment processing and payouts directly."
          : "Stripe Connect Express handles payment processing, verification, and payouts.";
      return `Polynet owns pricing, access, and community revenue reporting. ${accountLabel} Polynet keeps ${platformFeePercent.toFixed(1)}%; Stripe processing fees are charged separately to your connected account.`;
    }
    if (
      status === "restricted" &&
      stripeConnect?.requirements_disabled_reason === "application_deauthorized"
    ) {
      return "Your Stripe account was disconnected from Polynet. Reconnect your Stripe account to accept paid memberships again.";
    }
    if (payoutsOnly) {
      return "This Stripe account supports payouts only, not card payments. Paid joining is paused. Paid memberships require an eligible Stripe account that supports direct charges. Contact Polynet support to review your options. Your saved price is unchanged.";
    }
    if (status === "ready") {
      return "This connected account can receive transfers, but it cannot create the direct card charges required for paid community subscriptions.";
    }
    if (status === "restricted") {
      return args.surface === "community"
        ? "Stripe needs more information or action before this community can charge for access."
        : "Stripe needs more information or action before paid community subscriptions can start.";
    }
    if (status === "pending_requirements" && !hasRequirementsPreview) {
      return args.surface === "community"
        ? "Stripe is still reviewing or activating your account before this community can charge for access."
        : "Stripe is still reviewing or activating your account before payouts can start.";
    }
    if (status === "pending_requirements") {
      return args.surface === "community"
        ? "Finish Stripe setup before enabling paid access for this community."
        : "Finish Stripe onboarding before you enable paid access on your community.";
    }
    return args.surface === "community"
      ? "Connect Stripe before enabling paid access for this community."
      : "Connect Stripe to accept paid community subscriptions.";
  })();

  return {
    status,
    isReady,
    payoutsOnly,
    newAccountWarning,
    requirementsPreview,
    connectCtaLabel,
    statusTitle,
    statusMessage,
  };
}
