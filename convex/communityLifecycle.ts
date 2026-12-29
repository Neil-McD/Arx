import { isMembershipPrice } from "../shared/communityPricing";
import { checkCommunityAddress, rememberCommunityAddress } from "./communityAddresses";
import { internal } from "./_generated/api";
import type { MutationCtx } from "./_generated/server";
import type { Id } from "./_generated/dataModel";
import { internalMutation, internalQuery, mutation, query } from "./_generated/server";
import { requireCommunitySlugShape } from "./communitySites";
import { ConvexError, v, type Infer } from "convex/values";
import { recordCriticalAuditEvent } from "./criticalAudit";
import { syncCommunityMemberSearchEntry } from "./communityMemberSearch";
import { markCommunityMemberViewCountsStale } from "./communityMemberRecords";
import { markCommunityBillingSummaryStale } from "./communityAnalyticsRollups";
import { requireOwnerBelowFreeCommunityLimit } from "./communityCore";
import {
  type CommunityLike,
  type CommunityPricePointLike,
  assertUnclaimedPublicImageStorageId,
  normalizeAvatarFocus,
  normalizeAvatarZoom,
  normalizeBannerFocus,
  normalizeEntryPolicy,
  normalizeBannerZoom,
  normalizeName,
  normalizeOptionalCommunityImageUrl,
  normalizeOptionalText,
  normalizeSlug,
  normalizeVisibility,
  requireCommunityManager,
  requireCommunityOwner,
  resolveCommunityEntryPolicy,
  resolveCommunityBrandingFields,
  buildCommunityVisualIdentity,
  nextCommunityBrandingRevision,
  resolvePublicUserId,
  resolveUserIdForAuthenticatedRequest,
  toIsoString,
} from "./communityCore";
import {
  requireAccountSetupCompleteForUser,
  requireProfileSetupCompleteForUser,
} from "./accountSetupCore";
import {
  getCommunityPublishReadinessMissingFields,
  getCommunityPublishReadinessBlockingFields,
  type CommunityPublishReadinessInput,
} from "../shared/communityPublishReadiness";
import {
  canReceiveCommunityRevenue,
  type StripeConnectRevenueDestinationLike,
} from "./stripeConnectAccountCore";
import { COMMUNITY_FUNDING_POLICY_MANAGED } from "../shared/founderInference";
import { ensureGeneralChannel } from "./communityChannelCore";
import { syncCommunityWeeklyDigestScheduleForCommunity } from "./communityWeeklyDigestSchedule";
import { ensureCommunityPresenceBaseline } from "./communityPresenceCore";
import { communityAgentIsOn } from "./communityApps";
import { resolveCommunityInferenceFundingAdmission } from "./founderInferenceCore";
import {
  founderPlanTierHasProactiveAgent,
  founderSubscriptionStatusGrantsAccess,
  normalizeFounderPlanTier,
} from "../shared/founderPlan";
import {
  syncFounderUsageCycle,
  type FounderSubscriptionRow,
} from "./founderPlanCore";
import {
  isConfiguredFounderTierPriceId,
  requireFounderInferencePricingFromEnv,
  requireFounderStripePriceIdFromEnv,
  resolveFounderInferencePricingForTier,
  resolveFounderPlanTierFromPriceId,
} from "./founderPlanPricing";
import { hasPlatformOwnerComplimentaryAccess } from "./operatorEntitlementsCore";
import {
  communityFounderWelcomeIdempotencyKey,
} from "../shared/communityFounderWelcome";

const COMMUNITY_DELETION_QUARANTINE_CODE =
  "community_delete_lifecycle_migration_blocked" as const;

async function mapCommunityRecord(ctx: any, row: CommunityLike): Promise<{
  id: string;
  slug: string;
  name: string;
  owner_id: string;
  one_liner: string | null;
  about: string | null;
  avatar_url: string | null;
  avatar_storage_id: string | null;
  avatar_focus_x: number;
  avatar_focus_y: number;
  avatar_zoom: number;
  banner_url: string | null;
  banner_storage_id: string | null;
  banner_focus_x: number;
  banner_focus_y: number;
  banner_zoom: number;
  visibility: string;
  entry_policy: string;
  builder_knowledge_setup_pending: boolean;
  created_at: string;
  updated_at: string;
  branding_revision: number;
  settings_revision: number;
  visual_identity: ReturnType<typeof buildCommunityVisualIdentity>;
}> {
  const branding = await resolveCommunityBrandingFields(ctx, row);
  const entryPolicy = resolveCommunityEntryPolicy(row);
  const userIdCache = new Map<string, string | null>();
  return {
    id: String(row._id),
    slug: row.slug,
    name: row.name,
    owner_id: (await resolvePublicUserId(ctx, row.ownerId, userIdCache)) ?? String(row.ownerId),
    one_liner: row.oneLiner ?? null,
    about: row.about ?? null,
    avatar_url: branding.avatar_url,
    avatar_storage_id: branding.avatar_storage_id,
    avatar_focus_x: branding.avatar_focus_x,
    avatar_focus_y: branding.avatar_focus_y,
    avatar_zoom: branding.avatar_zoom,
    banner_url: branding.banner_url,
    banner_storage_id: branding.banner_storage_id,
    banner_focus_x: branding.banner_focus_x,
    banner_focus_y: branding.banner_focus_y,
    banner_zoom: branding.banner_zoom,
    visibility: row.visibility,
    entry_policy: entryPolicy,
    builder_knowledge_setup_pending: row.builderKnowledgeSetupPending === true,
    created_at: toIsoString(row.createdAt),
    updated_at: toIsoString(row.updatedAt),
    branding_revision: row.brandingRevision ?? row.updatedAt,
    settings_revision: resolveCommunitySettingsRevision(row),
    visual_identity: buildCommunityVisualIdentity(row, branding),
  };
}

export function resolveCommunitySettingsRevision(community: CommunityLike): number {
  const revision = Number(community.settingsRevision ?? 0);
  return Number.isFinite(revision) && revision >= 0
    ? Math.floor(revision)
    : 0;
}

function requireExpectedCommunitySettingsRevision(
  expectedRevision: number | undefined,
  community: CommunityLike,
): void {
  if (expectedRevision === undefined) return;
  if (
    !Number.isSafeInteger(expectedRevision) ||
    expectedRevision < 0
  ) {
    throw new Error("community_settings_revision_invalid");
  }
  if (expectedRevision !== resolveCommunitySettingsRevision(community)) {
    throw new Error("community_settings_conflict");
  }
}

function requireCommunityPublishReadinessTransition(input: {
  currentVisibility?: string | null;
  nextVisibility?: string | null;
  current: CommunityPublishReadinessInput;
  next: CommunityPublishReadinessInput;
}): void {
  const blocking = getCommunityPublishReadinessBlockingFields(input);
  if (blocking.length > 0) {
    throw new Error(`community_publish_ready_required:${blocking.join(",")}`);
  }
}

function normalizePlanAmount(value: unknown, current: number | null): number | null {
  if (value === null || value === undefined) return null;
  if (value === current) return current;
  if (!isMembershipPrice(value)) throw new Error("community_price_invalid");
  return value;
}

function sameOptionalId(left: unknown, right: unknown): boolean {
  return String(left ?? "") === String(right ?? "");
}

function sameOptionalText(left: unknown, right: unknown): boolean {
  return String(left ?? "") === String(right ?? "");
}

function sameNumber(left: number, right: number): boolean {
  return Math.abs(left - right) < 0.0001;
}

async function getCurrentCommunityPriceAmounts(ctx: any, communityId: any): Promise<{
  monthlyAmount: number | null;
  annualAmount: number | null;
}> {
  const currentPricePointRows = (await ctx.db
    .query("communityPricePoints" as any)
    .withIndex("by_community", (q: any) => q.eq("communityId", communityId))
    .collect()) as CommunityPricePointLike[];
  const pickCurrentAmount = (billingPeriod: "monthly" | "annual"): number | null => {
    const current =
      currentPricePointRows
        .filter((row) => row.billingPeriod === billingPeriod && row.isCurrent && !row.tierKey)
        .sort((a, b) => b.updatedAt - a.updatedAt)[0] ?? null;
    return current ? Math.max(1, Math.floor(Number(current.amountBaseUnits ?? 0))) : null;
  };
  return {
    monthlyAmount: pickCurrentAmount("monthly"),
    annualAmount: pickCurrentAmount("annual"),
  };
}

async function mapCommunitySettingsSnapshot(
  ctx: any,
  community: CommunityLike,
): Promise<{
  community_id: string;
  name: string;
  slug: string;
  one_liner: string | null;
  about: string | null;
  avatar_url: string | null;
  avatar_storage_id: string | null;
  avatar_focus_x: number;
  avatar_focus_y: number;
  avatar_zoom: number;
  banner_url: string | null;
  banner_storage_id: string | null;
  banner_focus_x: number;
  banner_focus_y: number;
  banner_zoom: number;
  visibility: string;
  updated_at: string;
  branding_revision: number;
  settings_revision: number;
  pending_monthly_cents: number | null;
  listing_requested: boolean;
  entry_policy: ReturnType<typeof resolveCommunityEntryPolicy>;
  visual_identity: ReturnType<typeof buildCommunityVisualIdentity>;
  pricing: {
    mode: "free" | "monthly" | "annual";
    monthly_amount_base_units: number | null;
    annual_amount_base_units: number | null;
    currency: "usd";
    currency_decimals: 2;
  };
}> {
  const record = await mapCommunityRecord(ctx, community);
  const pricing = await getCurrentCommunityPriceAmounts(ctx, community._id);
  const mode = pricing.monthlyAmount !== null
    ? "monthly"
    : pricing.annualAmount !== null
      ? "annual"
      : "free";
  return {
    community_id: record.id,
    name: record.name,
    slug: record.slug,
    one_liner: record.one_liner,
    about: record.about,
    avatar_url: record.avatar_url,
    avatar_storage_id: record.avatar_storage_id,
    avatar_focus_x: record.avatar_focus_x,
    avatar_focus_y: record.avatar_focus_y,
    avatar_zoom: record.avatar_zoom,
    banner_url: record.banner_url,
    banner_storage_id: record.banner_storage_id,
    banner_focus_x: record.banner_focus_x,
    banner_focus_y: record.banner_focus_y,
    banner_zoom: record.banner_zoom,
    visibility: record.visibility,
    updated_at: record.updated_at,
    branding_revision: record.branding_revision,
    settings_revision: record.settings_revision,
    pending_monthly_cents: community.pendingLaunchMonthlyCents ?? null,
    listing_requested: community.launchListingRequested === true,
    entry_policy: resolveCommunityEntryPolicy(community),
    visual_identity: record.visual_identity,
    pricing: {
      mode,
      monthly_amount_base_units: pricing.monthlyAmount,
      annual_amount_base_units: pricing.annualAmount,
      currency: "usd",
      currency_decimals: 2,
    },
  };
}

function resolveCommunitySettingsState(args: any, community: CommunityLike, currentPricing: {
  monthlyAmount: number | null;
  annualAmount: number | null;
}) {
  const normalizedSlug = normalizeSlug(args.slug);
  const monthlyAmount = normalizePlanAmount(args.monthlyAmountBaseUnits, currentPricing.monthlyAmount);
  const annualAmount = normalizePlanAmount(args.annualAmountBaseUnits, currentPricing.annualAmount);
  if (monthlyAmount !== null && annualAmount !== null) {
    throw new Error("community_pricing_mode_invalid");
  }

  const monetizationChanged =
    monthlyAmount !== currentPricing.monthlyAmount || annualAmount !== currentPricing.annualAmount;
  const hasPaidPlan = monthlyAmount !== null || annualAmount !== null;
  const currentEntryPolicy = resolveCommunityEntryPolicy(community);
  const nextEntryPolicy: "open" | "approval" | "paid_subscription" = hasPaidPlan
    ? "paid_subscription"
    : currentEntryPolicy === "approval"
      ? "approval"
      : "open";
  const currency = String(args.currency ?? "usd")
    .trim()
    .toLowerCase() || "usd";
  const currencyDecimals = Math.max(0, Math.floor(args.currencyDecimals ?? 2));
  const nextName = normalizeName(args.name);
  const nextOneLiner = normalizeOptionalText(args.oneLiner);
  const nextAbout = normalizeOptionalText(args.about, 8_000);
  const nextAvatarStorageId =
    args.avatarStorageId !== undefined
      ? (args.avatarStorageId ?? undefined)
      : args.avatarUrl !== undefined
        ? undefined
        : community.avatarStorageId;
  const nextBannerStorageId =
    args.bannerStorageId !== undefined
      ? (args.bannerStorageId ?? undefined)
      : args.bannerUrl !== undefined
        ? undefined
        : community.bannerStorageId;
  const nextAvatarUrl =
    nextAvatarStorageId
      ? undefined
      : args.avatarUrl !== undefined
        ? normalizeOptionalCommunityImageUrl(args.avatarUrl)
        : community.avatarUrl;
  const nextAvatarFocusX =
    args.avatarFocusX !== undefined ? normalizeAvatarFocus(args.avatarFocusX) : normalizeAvatarFocus(community.avatarFocusX);
  const nextAvatarFocusY =
    args.avatarFocusY !== undefined ? normalizeAvatarFocus(args.avatarFocusY) : normalizeAvatarFocus(community.avatarFocusY);
  const nextAvatarZoom =
    args.avatarZoom !== undefined ? normalizeAvatarZoom(args.avatarZoom) : normalizeAvatarZoom(community.avatarZoom);
  const nextBannerUrl =
    nextBannerStorageId
      ? undefined
      : args.bannerUrl !== undefined
        ? normalizeOptionalCommunityImageUrl(args.bannerUrl)
        : community.bannerUrl;
  const nextBannerFocusX =
    args.bannerFocusX !== undefined ? normalizeBannerFocus(args.bannerFocusX) : normalizeBannerFocus(community.bannerFocusX);
  const nextBannerFocusY =
    args.bannerFocusY !== undefined ? normalizeBannerFocus(args.bannerFocusY) : normalizeBannerFocus(community.bannerFocusY);
  const nextBannerZoom =
    args.bannerZoom !== undefined ? normalizeBannerZoom(args.bannerZoom) : normalizeBannerZoom(community.bannerZoom);
  const nextVisibility = args.visibility !== undefined
    ? normalizeVisibility(args.visibility)
    : community.visibility;

  return {
    normalizedSlug,
    monthlyAmount,
    annualAmount,
    monetizationChanged,
    nextEntryPolicy,
    currency,
    currencyDecimals,
    nextName,
    nextOneLiner,
    nextAbout,
    nextAvatarStorageId,
    nextBannerStorageId,
    nextAvatarUrl,
    nextAvatarFocusX,
    nextAvatarFocusY,
    nextAvatarZoom,
    nextBannerUrl,
    nextBannerFocusX,
    nextBannerFocusY,
    nextBannerZoom,
    nextVisibility,
    identityChanged: nextName !== community.name || normalizedSlug !== community.slug,
    brandingChanged:
      !sameOptionalText(nextAvatarUrl, community.avatarUrl) ||
      !sameOptionalId(nextAvatarStorageId, community.avatarStorageId) ||
      !sameNumber(nextAvatarFocusX, normalizeAvatarFocus(community.avatarFocusX)) ||
      !sameNumber(nextAvatarFocusY, normalizeAvatarFocus(community.avatarFocusY)) ||
      !sameNumber(nextAvatarZoom, normalizeAvatarZoom(community.avatarZoom)) ||
      !sameOptionalText(nextBannerUrl, community.bannerUrl) ||
      !sameOptionalId(nextBannerStorageId, community.bannerStorageId) ||
      !sameNumber(nextBannerFocusX, normalizeBannerFocus(community.bannerFocusX)) ||
      !sameNumber(nextBannerFocusY, normalizeBannerFocus(community.bannerFocusY)) ||
      !sameNumber(nextBannerZoom, normalizeBannerZoom(community.bannerZoom)),
    visibilityChanged: nextVisibility !== community.visibility,
  };
}

async function paidCommunityPricingBlocker(args: {
  ctx: MutationCtx;
  ownerId: Id<"users">;
  nowMs: number;
}) {
  const ownerBilling = (await args.ctx.runQuery(
    internal.auth.getAccountCommerceAccessForUserInternal as any,
    {
      userId: args.ownerId,
      nowMs: args.nowMs,
    },
  )) as { has_payouts?: unknown } | null;
  if (ownerBilling?.has_payouts !== true) {
    return "community_payout_access_required";
  }
  const connectAccount = (await args.ctx.runQuery(
    internal.creatorCommerce.getUserStripeConnectAccountInternal as any,
    {
      userId: args.ownerId,
    },
  )) as StripeConnectRevenueDestinationLike | null;
  if (!connectAccount) {
    return "community_stripe_connect_required";
  }
  if (!canReceiveCommunityRevenue(connectAccount)) {
    return "community_stripe_connect_not_ready";
  }
}

async function requireCommunitySettingsPermissions(args: {
  ctx: any;
  communityId: any;
  community: CommunityLike;
  userId: any;
  state: ReturnType<typeof resolveCommunitySettingsState>;
  nowMs: number;
}) {
  if (args.state.identityChanged) {
    await requireCommunityOwner({
      ctx: args.ctx,
      communityId: args.communityId,
      userId: args.userId,
    });
  }
  if (args.state.brandingChanged) {
    await requireCommunityOwner({
      ctx: args.ctx,
      communityId: args.communityId,
      userId: args.userId,
    });
  }
  if (args.state.visibilityChanged) {
    await requireCommunityOwner({
      ctx: args.ctx,
      communityId: args.communityId,
      userId: args.userId,
    });
  }
  requireCommunityPublishReadinessTransition({
    currentVisibility: args.community.visibility,
    nextVisibility: args.state.nextVisibility,
    current: {
      name: args.community.name,
      oneLiner: args.community.oneLiner,
      avatarUrl: args.community.avatarUrl,
      avatarStorageId: args.community.avatarStorageId,
      bannerUrl: args.community.bannerUrl,
      bannerStorageId: args.community.bannerStorageId,
    },
    next: {
      name: args.state.nextName,
      oneLiner: args.state.nextOneLiner,
      avatarUrl: args.state.nextAvatarUrl,
      avatarStorageId: args.state.nextAvatarStorageId,
      bannerUrl: args.state.nextBannerUrl,
      bannerStorageId: args.state.nextBannerStorageId,
    },
  });
  if (args.state.monetizationChanged && (args.state.monthlyAmount !== null || args.state.annualAmount !== null)) {
    const blocker = await paidCommunityPricingBlocker({
      ctx: args.ctx,
      ownerId: args.community.ownerId,
      nowMs: args.nowMs,
    });
    if (blocker) throw new Error(blocker);
  }
}

async function upsertCommunityPricePoint(args: {
  ctx: any;
  communityId: any;
  billingPeriod: "monthly" | "annual";
  amountBaseUnits: number | null;
  name: string;
  description: string | null | undefined;
  currency: string;
  currencyDecimals: number;
  nowMs: number;
}): Promise<string | null> {
  const rows = (await args.ctx.db
    .query("communityPricePoints" as any)
    .withIndex("by_community_billingPeriod", (q: any) =>
      q.eq("communityId", args.communityId).eq("billingPeriod", args.billingPeriod),
    )
    .collect()) as CommunityPricePointLike[];
  rows.sort((a, b) => b.updatedAt - a.updatedAt);
  // The base membership's prices only: a tier's are never touched here.
  const currentRows = rows.filter((row) => Boolean(row.isCurrent) && !row.tierKey).sort((a, b) => b.updatedAt - a.updatedAt);
  const current = currentRows[0] ?? null;

  if (args.amountBaseUnits === null) {
    for (const row of currentRows) {
      await args.ctx.db.patch(row._id as any, {
        isCurrent: false,
        archivedAt: row.archivedAt ?? args.nowMs,
        updatedAt: args.nowMs,
      });
    }
    return null;
  }

  const hasMatchingCurrent = Boolean(
    current &&
      current.amountBaseUnits === args.amountBaseUnits &&
      current.currency === args.currency &&
      current.currencyDecimals === args.currencyDecimals,
  );

  if (hasMatchingCurrent && current) {
    await args.ctx.db.patch(current._id as any, {
      name: args.name,
      description: args.description,
      isCurrent: true,
      archivedAt: undefined,
      updatedAt: args.nowMs,
    });
    for (const extra of currentRows.slice(1)) {
      await args.ctx.db.patch(extra._id as any, {
        isCurrent: false,
        archivedAt: extra.archivedAt ?? args.nowMs,
        updatedAt: args.nowMs,
      });
    }
    return String(current._id);
  }

  for (const row of currentRows) {
    await args.ctx.db.patch(row._id as any, {
      isCurrent: false,
      archivedAt: row.archivedAt ?? args.nowMs,
      updatedAt: args.nowMs,
    });
  }

  const pricePointId = await args.ctx.db.insert("communityPricePoints" as any, {
    communityId: args.communityId,
    billingPeriod: args.billingPeriod,
    name: args.name,
    description: args.description,
    amountBaseUnits: args.amountBaseUnits,
    currency: args.currency,
    currencyDecimals: args.currencyDecimals,
    isCurrent: true,
    createdAt: args.nowMs,
    updatedAt: args.nowMs,
  });
  await markCommunityMemberViewCountsStale(args.ctx, args.communityId, args.nowMs);
  await markCommunityBillingSummaryStale(args.ctx, args.communityId, args.nowMs);
  return String(pricePointId);
}

async function upsertCommunitySettingsPricePoints(args: {
  ctx: any;
  communityId: any;
  state: ReturnType<typeof resolveCommunitySettingsState>;
  nowMs: number;
}) {
  await upsertCommunityPricePoint({
    ctx: args.ctx,
    communityId: args.communityId,
    billingPeriod: "monthly",
    amountBaseUnits: args.state.monthlyAmount,
    name: args.state.nextName,
    description: args.state.nextOneLiner,
    currency: args.state.currency,
    currencyDecimals: args.state.currencyDecimals,
    nowMs: args.nowMs,
  });
  await upsertCommunityPricePoint({
    ctx: args.ctx,
    communityId: args.communityId,
    billingPeriod: "annual",
    amountBaseUnits: args.state.annualAmount,
    name: args.state.nextName,
    description: args.state.nextOneLiner,
    currency: args.state.currency,
    currencyDecimals: args.state.currencyDecimals,
    nowMs: args.nowMs,
  });
}

const createCommunityArgs = v.object({
    launch: v.optional(v.object({
      about: v.string(), listed: v.boolean(), monthlyCents: v.union(v.number(), v.null()),
      instantJoin: v.optional(v.boolean()),
    })),
    ownerId: v.optional(v.id("users")),
    authSubject: v.optional(v.string()),
    name: v.string(),
    slug: v.string(),
    visibility: v.optional(v.string()),
    avatarStorageId: v.optional(v.union(v.id("_storage"), v.null())),
    avatarUrl: v.optional(v.union(v.string(), v.null())),
    avatarFocusX: v.optional(v.number()),
    avatarFocusY: v.optional(v.number()),
    avatarZoom: v.optional(v.number()),
    oneLiner: v.optional(v.union(v.string(), v.null())),
    bannerStorageId: v.optional(v.union(v.id("_storage"), v.null())),
    bannerUrl: v.optional(v.union(v.string(), v.null())),
    bannerFocusX: v.optional(v.number()),
    bannerFocusY: v.optional(v.number()),
    bannerZoom: v.optional(v.number()),
    entryPolicy: v.optional(v.string()),
    founderSubscriptionId: v.optional(v.id("founderSubscriptions")),
});

export const createCommunity = mutation({
  args: createCommunityArgs,
  handler: async (ctx, args) => {
    const ownerId = await resolveUserIdForAuthenticatedRequest({
      ctx,
      userId: args.ownerId,
      authSubject: args.authSubject ?? null,
    });
    const created = await createCommunityForOwner(ctx, ownerId, args);
    return await mapCommunityRecord(ctx, created);
  },
});

// Both adapters authenticate their owner before entering this transaction.
export async function createCommunityForOwner(
  ctx: MutationCtx, ownerId: Id<"users">, args: Infer<typeof createCommunityArgs>,
) {
    await requireAccountSetupCompleteForUser(ctx, ownerId);
    const nowMs = Date.now();
    const operatorComped = await hasPlatformOwnerComplimentaryAccess(ctx, ownerId);
    let founderSubscription: FounderSubscriptionRow | null = null;
    if (args.founderSubscriptionId) {
      founderSubscription = (await ctx.db.get(
        args.founderSubscriptionId,
      )) as FounderSubscriptionRow | null;
      if (
        !founderSubscription ||
        String(founderSubscription.ownerUserId) !== String(ownerId)
      ) {
        throw new Error("founder_subscription_forbidden");
      }
      if (founderSubscription.communityId) {
        throw new Error("founder_subscription_already_attached");
      }
      if (founderSubscription.riskAccessState === "revoked") {
        throw new Error("founder_subscription_risk_revoked");
      }
      requireFounderStripePriceIdFromEnv();
      if (
        !isConfiguredFounderTierPriceId(founderSubscription.providerPriceId)
      ) {
        throw new Error("founder_subscription_price_mismatch");
      }
      if (!founderSubscriptionStatusGrantsAccess({
        status: founderSubscription.status,
        currentPeriodEndAt: founderSubscription.currentPeriodEndAt,
        nowMs,
      })) {
        throw new Error("founder_subscription_inactive");
      }
    }
    // Creating is free; a plan bought first still attaches below. Without
    // payment as the brake, an owner has a bounded number of live communities;
    // a community created with its own verified Agent plan is never capped.
    if (!operatorComped && !founderSubscription) await requireOwnerBelowFreeCommunityLimit(ctx, ownerId);
    const slug = normalizeSlug(args.slug);
    requireCommunitySlugShape(slug);
    await checkCommunityAddress(ctx, slug);

    const launch = args.launch;
    const cents = launch?.monthlyCents;
    if (launch?.instantJoin && cents != null) throw new Error("community_launch_access_conflict");
    if (cents != null && !isMembershipPrice(cents)) {
      throw new Error("community_price_invalid");
    }
    const blocked = cents != null && await paidCommunityPricingBlocker({ ctx, ownerId, nowMs });
    const entryPolicy = launch
      ? (cents != null ? "paid_subscription" : launch.instantJoin ? "open" : "approval")
      : normalizeEntryPolicy(args.entryPolicy, "approval");
    const avatarStorageId = args.avatarStorageId
      ? await assertUnclaimedPublicImageStorageId(ctx, args.avatarStorageId, "community_avatar_invalid")
      : undefined;
    const bannerStorageId = args.bannerStorageId
      ? await assertUnclaimedPublicImageStorageId(ctx, args.bannerStorageId, "community_banner_invalid")
      : undefined;
    const name = normalizeName(args.name);
    const oneLiner = normalizeOptionalText(args.oneLiner);
    const avatarUrl = avatarStorageId ? undefined : normalizeOptionalCommunityImageUrl(args.avatarUrl);
    const bannerUrl = bannerStorageId ? undefined : normalizeOptionalCommunityImageUrl(args.bannerUrl);
    const identity = { name, oneLiner, avatarUrl, avatarStorageId, bannerUrl, bannerStorageId };
    const requestedVisibility = launch
      ? (launch.listed && !blocked && !getCommunityPublishReadinessMissingFields(identity).length ? "published" : "unlisted")
      : args.visibility === undefined ? "unlisted" : normalizeVisibility(args.visibility);
    requireCommunityPublishReadinessTransition({
      currentVisibility: "unlisted",
      nextVisibility: requestedVisibility,
      current: {},
      next: identity,
    });
    const communityId = await ctx.db.insert("communities", {
      ownerId,
      slug,
      name,
      lifecycleStatus: "active",
      lifecycleGeneration: 0,
      builderKnowledgeSetupPending: true,
      about: normalizeOptionalText(launch?.about, 4000),
      launchListingRequested: launch?.listed && requestedVisibility === "unlisted" ? true : undefined,
      pendingLaunchMonthlyCents: blocked ? cents : undefined,
      oneLiner,
      avatarUrl,
      avatarStorageId,
      avatarFocusX: normalizeAvatarFocus(args.avatarFocusX),
      avatarFocusY: normalizeAvatarFocus(args.avatarFocusY),
      avatarZoom: normalizeAvatarZoom(args.avatarZoom),
      bannerUrl,
      bannerStorageId,
      bannerFocusX: normalizeBannerFocus(args.bannerFocusX),
      bannerFocusY: normalizeBannerFocus(args.bannerFocusY),
      bannerZoom: normalizeBannerZoom(args.bannerZoom),
      brandingRevision: nowMs,
      settingsRevision: 0,
      visibility: requestedVisibility,
      inferenceFundingPolicy: COMMUNITY_FUNDING_POLICY_MANAGED,
      entryPolicy,
      activeMemberCount: 1,
      memberSearchIndexedAt: nowMs,
      analyticsRollupIndexedAt: nowMs,
      createdAt: nowMs,
      updatedAt: nowMs,
    });
    await ctx.db.insert("communityBillingSummary", {
      communityId,
      mrrBaseUnits: 0,
      mixedCurrency: false,
      activePaidMembers: 0,
      paidUserCount: 0,
      plans: [],
      computedAt: nowMs,
      dirtyWhileRecomputing: false,
    });
    await syncCommunityMemberSearchEntry(ctx, {
      communityId,
      userId: ownerId,
      role: "owner",
      active: true,
      nowMs,
    });
    await syncCommunityWeeklyDigestScheduleForCommunity(ctx, {
      communityId,
      nowMs,
    });
    if (founderSubscription) {
      const planTier = normalizeFounderPlanTier(
        founderSubscription.planTier ??
          resolveFounderPlanTierFromPriceId(founderSubscription.providerPriceId),
      );
      await ctx.db.patch(founderSubscription._id, {
        communityId,
        planTier,
        attachedAt: nowMs,
        updatedAt: nowMs,
      });
      await syncFounderUsageCycle({
        ctx,
        subscription: {
          ...founderSubscription,
          communityId,
          planTier,
          attachedAt: nowMs,
          updatedAt: nowMs,
        },
        cycleStartAt: founderSubscription.currentPeriodStartAt,
        cycleEndAt: founderSubscription.currentPeriodEndAt,
        pricing: resolveFounderInferencePricingForTier(
          planTier,
          requireFounderInferencePricingFromEnv(),
        ),
        nowMs,
      });
    }
    await ensureCommunityPresenceBaseline({
      ctx,
      communityId,
      userId: ownerId,
      baselineAt: nowMs,
    });
    await ensureGeneralChannel({ ctx, communityId, nowMs });
    await ctx.scheduler.runAfter(
      0,
      internal.communityInteractions.createCommunityAgentCanonicalInteractionInternal,
      {
        userId: ownerId,
        communityId,
        idempotencyKey: communityFounderWelcomeIdempotencyKey(communityId),
        founderBootstrap: true,
      },
    );
    // A blocked price is a draft, never a sellable price or free admission.
    if (cents != null && !blocked) {
      await upsertCommunityPricePoint({
        ctx, communityId, billingPeriod: "monthly", amountBaseUnits: cents,
        name, description: oneLiner, currency: "usd", currencyDecimals: 2, nowMs,
      });
    }
    const created = await ctx.db.get(communityId);
    if (!created) throw new Error("community_create_failed");
    return created;
}

export const generateCommunityBrandingUploadUrl = mutation({
  args: {
    authSubject: v.optional(v.string()),
    kind: v.union(v.literal("avatar"), v.literal("banner")),
  },
  handler: async (ctx, args) => {
    const userId = await resolveUserIdForAuthenticatedRequest({
      ctx,
      authSubject: args.authSubject ?? null,
    });
    await requireProfileSetupCompleteForUser(ctx, userId);
    const uploadUrl = await ctx.storage.generateUploadUrl();
    return {
      kind: args.kind,
      uploadUrl,
    };
  },
});

export const getCommunitySettings = query({
  args: {
    userId: v.optional(v.id("users")),
    authSubject: v.optional(v.string()),
    communityId: v.id("communities"),
  },
  handler: async (ctx, args) => {
    const userId = await resolveUserIdForAuthenticatedRequest({
      ctx,
      userId: args.userId,
      authSubject: args.authSubject ?? null,
    });
    const { community } = await requireCommunityManager({
      ctx,
      communityId: args.communityId,
      userId,
    });
    return await mapCommunitySettingsSnapshot(ctx, community);
  },
});

// Studio's settings save, for a user already resolved: the whole profile and
// pricing in one write, with the owner-only checks for identity, branding and
// visibility. Every field is the next state: one left out is cleared.
async function saveCommunitySettingsCore(ctx: any, args: any) {
  const userId = args.userId;
  const nowMs = Date.now();
  const { community } = await requireCommunityManager({
    ctx,
    communityId: args.communityId,
    userId: args.userId,
  });
  requireExpectedCommunitySettingsRevision(
    args.expectedSettingsRevision,
    community,
  );
  const currentPricing = await getCurrentCommunityPriceAmounts(ctx, args.communityId);
  const settingsState = resolveCommunitySettingsState(args, community, currentPricing);
  const pending = community.pendingLaunchMonthlyCents != null;
  const activate = settingsState.monthlyAmount !== null || settingsState.annualAmount !== null;
  if (args.switchLaunchToFree && (!pending || activate)) throw new Error("community_settings_conflict");
  if (pending && (activate || args.switchLaunchToFree)) {
    await requireCommunityOwner({ ctx, communityId: args.communityId, userId });
    if (args.expectedSettingsRevision === undefined ||
        (activate && settingsState.monthlyAmount !== community.pendingLaunchMonthlyCents)) {
      throw new Error("community_settings_conflict");
    }
  }
  const paused = pending && !activate && !args.switchLaunchToFree;
  if (paused && settingsState.nextVisibility === "published") throw new Error("community_launch_pending");
  await requireCommunitySettingsPermissions({
    ctx,
    communityId: args.communityId,
    community,
    userId,
    state: settingsState,
    nowMs,
  });

  const previousAvatarStorageId = community.avatarStorageId;
  const previousBannerStorageId = community.bannerStorageId;
  if (
    settingsState.nextAvatarStorageId &&
    String(settingsState.nextAvatarStorageId) !== String(previousAvatarStorageId ?? "")
  ) {
    await assertUnclaimedPublicImageStorageId(ctx, settingsState.nextAvatarStorageId, "community_avatar_invalid");
  }
  if (
    settingsState.nextBannerStorageId &&
    String(settingsState.nextBannerStorageId) !== String(previousBannerStorageId ?? "")
  ) {
    await assertUnclaimedPublicImageStorageId(ctx, settingsState.nextBannerStorageId, "community_banner_invalid");
  }
  if (settingsState.normalizedSlug !== community.slug) {
    requireCommunitySlugShape(settingsState.normalizedSlug);
    await checkCommunityAddress(ctx, settingsState.normalizedSlug, community._id);
    await rememberCommunityAddress(ctx, community._id, community.slug, nowMs);
  }

  await ctx.db.patch(community._id as any, {
    name: settingsState.nextName,
    slug: settingsState.normalizedSlug,
    oneLiner: settingsState.nextOneLiner,
    about: settingsState.nextAbout,
    avatarUrl: settingsState.nextAvatarUrl,
    avatarStorageId: settingsState.nextAvatarStorageId,
    avatarFocusX: settingsState.nextAvatarFocusX,
    avatarFocusY: settingsState.nextAvatarFocusY,
    avatarZoom: settingsState.nextAvatarZoom,
    bannerUrl: settingsState.nextBannerUrl,
    bannerStorageId: settingsState.nextBannerStorageId,
    bannerFocusX: settingsState.nextBannerFocusX,
    bannerFocusY: settingsState.nextBannerFocusY,
    bannerZoom: settingsState.nextBannerZoom,
    visibility: settingsState.nextVisibility,
    entryPolicy: paused ? "paid_subscription" : args.switchLaunchToFree ? "approval" : settingsState.nextEntryPolicy,
    pendingLaunchMonthlyCents: paused ? community.pendingLaunchMonthlyCents : undefined,
    launchListingRequested: settingsState.nextVisibility === "published" ? undefined : community.launchListingRequested,
    ...(
      settingsState.identityChanged || settingsState.brandingChanged
        ? { brandingRevision: nextCommunityBrandingRevision(community) }
        : null
    ),
    settingsRevision: resolveCommunitySettingsRevision(community) + 1,
    updatedAt: nowMs,
  });

  // Replaced branding storage blobs are intentionally left un-deleted here:
  // without server-bound upload ownership, deleting a replaced ID could delete
  // another tenant's asset (matching profiles.ts).

  await upsertCommunitySettingsPricePoints({
    ctx,
    communityId: args.communityId,
    state: settingsState,
    nowMs,
  });

  const updated = (await ctx.db.get(community._id as any)) as CommunityLike | null;
  if (!updated) throw new Error("community_not_found");
  return await mapCommunitySettingsSnapshot(ctx, updated);
}

export const saveCommunitySettings = mutation({
  args: {
    userId: v.optional(v.id("users")),
    authSubject: v.optional(v.string()),
    communityId: v.id("communities"),
    switchLaunchToFree: v.optional(v.boolean()),
    expectedSettingsRevision: v.optional(v.number()),
    name: v.string(),
    slug: v.string(),
    oneLiner: v.optional(v.union(v.string(), v.null())),
    about: v.optional(v.union(v.string(), v.null())),
    avatarStorageId: v.optional(v.union(v.id("_storage"), v.null())),
    avatarUrl: v.optional(v.union(v.string(), v.null())),
    avatarFocusX: v.optional(v.number()),
    avatarFocusY: v.optional(v.number()),
    avatarZoom: v.optional(v.number()),
    bannerStorageId: v.optional(v.union(v.id("_storage"), v.null())),
    bannerUrl: v.optional(v.union(v.string(), v.null())),
    bannerFocusX: v.optional(v.number()),
    bannerFocusY: v.optional(v.number()),
    bannerZoom: v.optional(v.number()),
    visibility: v.optional(v.string()),
    monthlyAmountBaseUnits: v.optional(v.union(v.number(), v.null())),
    annualAmountBaseUnits: v.optional(v.union(v.number(), v.null())),
    currency: v.optional(v.string()),
    currencyDecimals: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const userId = await resolveUserIdForAuthenticatedRequest({
      ctx,
      userId: args.userId,
      authSubject: args.authSubject ?? null,
    });
    return await saveCommunitySettingsCore(ctx, { ...args, userId });
  },
});

// The community itself as a manager's own AI reads it (the MCP): the profile,
// visibility, how people join, and the revision a change must name.
export const readCommunitySettingsForTrustedManagerInternal = internalQuery({
  args: { userId: v.id("users"), communityId: v.id("communities") },
  handler: async (ctx, args) => {
    const { community } = await requireCommunityManager({ ctx, communityId: args.communityId, userId: args.userId });
    return await builderSettingsView(ctx, community);
  },
});

async function builderSettingsView(ctx: any, community: CommunityLike) {
  const [snapshot, agentOn, fundingAdmission] = await Promise.all([
    mapCommunitySettingsSnapshot(ctx, community),
    communityAgentIsOn(ctx, community._id),
    resolveCommunityInferenceFundingAdmission(ctx, community._id, Date.now()),
  ]);
  const planTier = fundingAdmission.ok ? fundingAdmission.planTier : "free";
  return {
    name: snapshot.name, slug: snapshot.slug, one_liner: snapshot.one_liner, about: snapshot.about,
    visibility: snapshot.visibility, join_mode: resolveCommunityEntryPolicy(community),
    pricing_mode: snapshot.pricing.mode, avatar_url: snapshot.avatar_url, banner_url: snapshot.banner_url,
    ai_plan: {
      tier: planTier,
      hosted_ai_funded: fundingAdmission.ok,
      hosted_agent_on: agentOn,
      proactive_chief_of_staff_active:
        fundingAdmission.ok && agentOn && founderPlanTierHasProactiveAgent(planTier),
    },
    settings_revision: snapshot.settings_revision, updated_at: snapshot.updated_at,
  };
}

// A person's own AI changing the profile (the MCP): only the fields it gives
// change. Everything else, pricing and pictures included, is carried over, so
// the full-replace save above never clears what wasn't mentioned.
export const updateCommunityProfileForTrustedUserInternal = internalMutation({
  args: {
    userId: v.id("users"),
    communityId: v.id("communities"),
    expectedSettingsRevision: v.number(),
    name: v.optional(v.string()),
    slug: v.optional(v.string()),
    oneLiner: v.optional(v.union(v.string(), v.null())),
    about: v.optional(v.union(v.string(), v.null())),
    visibility: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const community = (await ctx.db.get(args.communityId)) as CommunityLike | null;
    if (!community) throw new Error("community_not_found");
    const pricing = await getCurrentCommunityPriceAmounts(ctx, args.communityId);
    const currentPrice = ((await ctx.db.query("communityPricePoints" as any)
      .withIndex("by_community", (q: any) => q.eq("communityId", args.communityId))
      .collect()) as Array<{ isCurrent: boolean; currency: string; currencyDecimals: number; tierKey?: string }>).find((row) => row.isCurrent && !row.tierKey);
    await saveCommunitySettingsCore(ctx, {
      userId: args.userId,
      communityId: args.communityId,
      expectedSettingsRevision: args.expectedSettingsRevision,
      name: args.name ?? community.name,
      slug: args.slug ?? community.slug,
      oneLiner: args.oneLiner !== undefined ? args.oneLiner : (community as any).oneLiner ?? null,
      about: args.about !== undefined ? args.about : (community as any).about ?? null,
      visibility: args.visibility ?? community.visibility,
      monthlyAmountBaseUnits: pricing.monthlyAmount,
      annualAmountBaseUnits: pricing.annualAmount,
      ...(currentPrice ? { currency: currentPrice.currency, currencyDecimals: currentPrice.currencyDecimals } : {}),
    });
    // The community as this write left it, read in the same transaction.
    const updated = (await ctx.db.get(args.communityId)) as CommunityLike | null;
    if (!updated) throw new Error("community_not_found");
    return await builderSettingsView(ctx, updated);
  },
});


export const deleteCommunity = mutation({
  args: {
    userId: v.optional(v.id("users")),
    authSubject: v.optional(v.string()),
    communityId: v.id("communities"),
  },
  handler: async (ctx, args) => {
    const userId = await resolveUserIdForAuthenticatedRequest({
      ctx,
      userId: args.userId,
      authSubject: args.authSubject ?? null,
    });
    await requireCommunityOwner({
      ctx,
      communityId: args.communityId,
      userId,
    });

    throw new ConvexError({
      code: COMMUNITY_DELETION_QUARANTINE_CODE,
      reason: COMMUNITY_DELETION_QUARANTINE_CODE,
    });
  },
});
