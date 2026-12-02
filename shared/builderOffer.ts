import type {
  BuilderFundingAction,
  BuilderFundingState,
} from "./builderFunding";
import {
  POLYNET_BUILDER_OFFER_NAME,
  POLYNET_COMMUNITY_PLATFORM_FEE_BPS,
  POLYNET_FOUNDER_CHIEF_OF_STAFF_MONTHLY_PRICE_BASE_UNITS,
  POLYNET_FOUNDER_GUIDE_MONTHLY_PRICE_BASE_UNITS,
  type FounderPlanTier,
} from "./founderPlan";

export const POLYNET_BUILDER_OFFER = {
  id: "builder_community_v1",
  name: POLYNET_BUILDER_OFFER_NAME,
  priceBaseUnits: POLYNET_FOUNDER_CHIEF_OF_STAFF_MONTHLY_PRICE_BASE_UNITS,
  guidePriceBaseUnits: POLYNET_FOUNDER_GUIDE_MONTHLY_PRICE_BASE_UNITS,
  chiefOfStaffPriceBaseUnits: POLYNET_FOUNDER_CHIEF_OF_STAFF_MONTHLY_PRICE_BASE_UNITS,
  cadence: "month",
  scopeLabel: "per community",
  headline: "Give your community an agent",
  description:
    "Your community is free forever. Add Guide ($20/month) for a 24/7 member guide, Community Brain, and built-in video calls with automatic replays, or Chief of Staff ($100/month) for Call Intelligence, daily morning briefs, proactive member check-ins and auto-replies.",
  purchaseHeadline: "Turn on your community agent",
  purchaseDescription:
    "Pick Guide ($20/month) for built-in video calls, automatic replays and a 24/7 guide, or Chief of Staff ($100/month) for Call Intelligence, daily briefs, check-ins and auto-replies.",
  purchaseNote: "Your community stays free either way.",
  benefits: [
    {
      title: "Guide ($20/month · 3,000 AI credits + 5,000 call min)",
      description:
        "Built-in Zoom plus a 24/7 support rep who knows your whole community. Private guide, @mentions, Community Brain, and built-in calls with replays saved straight to Knowledge.",
    },
    {
      title: "Chief of Staff ($100/month · 20,000 AI credits + 25,000 call min)",
      description:
        "Works like a client success manager, support team and call stack in one. Everything in Guide plus Call Intelligence, Daily Founder Briefs, proactive member check-ins, auto-replies and optional $30 boosts.",
    },
    {
      title: "Free community core included",
      description:
        "What other community platforms charge $99/month for, free from day one. Unlimited members, channels, courses, pods, events, Members board, weekly digests and your own AI.",
    },
  ],
  platformFeeBps: POLYNET_COMMUNITY_PLATFORM_FEE_BPS,
} as const;

export function founderPlanTierDisplayName(tier: FounderPlanTier | null | undefined): string {
  return tier === "guide" ? "Guide" : "Chief of Staff";
}

export function formatBuilderOfferPrice(
  priceBaseUnits: number = POLYNET_BUILDER_OFFER.priceBaseUnits,
): string {
  return `$${(Math.max(0, priceBaseUnits) / 100).toFixed(0)}/month`;
}

export function builderFundingStateLabel(state: BuilderFundingState): string {
  switch (state) {
    case "builder_required":
      return "Agent plan off";
    case "checkout_pending":
      return "Checkout incomplete";
    case "builder_active":
      return "Agent plan active";
    case "builder_canceling":
      return "Agent plan ends at period end";
    case "builder_inactive":
      return "Agent plan needs attention";
    case "builder_past_due":
      return "Payment needs attention";
    case "builder_ended":
      return "Agent plan off";
    case "builder_included":
      return "Agent plan included";
  }
}

export function resolveBuilderOfferPrimaryAction(params: {
  state: BuilderFundingState;
  allowedActions: BuilderFundingAction[];
}): BuilderFundingAction | null {
  const allowed = new Set(params.allowedActions);
  if (params.state === "checkout_pending" && allowed.has("resume_checkout")) {
    return "resume_checkout";
  }
  if (params.state === "builder_past_due" || params.state === "builder_inactive") {
    return allowed.has("manage_builder") ? "manage_builder" : null;
  }
  if (allowed.has("buy_builder")) return "buy_builder";
  if (allowed.has("manage_builder")) return "manage_builder";
  return null;
}

export function builderFundingActionLabel(params: {
  action: BuilderFundingAction;
  state: BuilderFundingState;
  includePrice?: boolean;
}): string {
  const price = params.includePrice ? ` — ${formatBuilderOfferPrice()}` : "";
  switch (params.action) {
    case "buy_builder":
      return `Turn on the agent${price}`;
    case "resume_checkout":
      return "Resume checkout";
    case "manage_builder":
      return params.state === "builder_past_due" || params.state === "builder_inactive"
        ? "Fix payment"
        : "Manage subscription";
  }
}
