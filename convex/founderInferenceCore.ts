import {
  COMMUNITY_OWNER_FUNDED_MODEL_ID,
  META_MUSE_EMBER_1_1_MODEL_ID,
  isRequestBreakdownPricedModel,
  type FounderProviderRequestUsage,
  type CommunityInferenceFundingAdmission,
  type CommunityInferenceSurface,
} from "../shared/founderInference";
import {
  POLYNET_FOUNDER_PLAN_PRICING_VERSION,
  founderPlanTierHasProactiveAgent,
  founderSubscriptionStatusGrantsAccess,
  normalizeFounderPlanTier,
} from "../shared/founderPlan";
import {
  getFounderSubscriptionByCommunity,
  settleFounderUsageReservation,
  type FounderSubscriptionRow,
  type FounderUsageCycleRow,
} from "./founderPlanCore";
import {
  calculateFounderInferenceCostMicros,
  calculateFounderRunCostMicros,
  calculateFounderRequestCosts,
  validateFounderRunPricing,
  type FounderRunPricing,
  requireFounderInferencePricingFromEnv,
} from "./founderPlanPricing";
import { hasPlatformOwnerComplimentaryAccess } from "./operatorEntitlementsCore";
import { settleOperatorGrantUsageReservation } from "./operatorGrantUsageCore";
import { communityIsActive } from "../shared/communityLifecycle";

export type FounderInferenceReceiptRow = {
  _id: any;
  receiptKey: string;
  sourceRunId: string;
  communityId: any;
  actorUserId: any;
  payerUserId: any;
  fundingMode: "platform_subscription" | "platform_operator_grant";
  founderSubscriptionId?: any;
  usageCycleId?: any;
  operatorUsageCycleId?: any;
  surface: CommunityInferenceSurface;
  provider: "openai" | "meta";
  modelId: string;
  status: "authorized" | "settled" | "failed" | "indeterminate";
  claimToken: string;
  leaseExpiresAt: number;
  providerStartedAt?: number;
  promptTokens?: number;
  completionTokens?: number;
  providerRequests?: FounderProviderRequestUsage[];
  cachedInputTokens?: number;
  cacheWriteTokens?: number;
  pricingVersion?: string;
  pricingSnapshot?: FounderRunPricing;
  reservedCostMicros?: number;
  settledCostMicros?: number;
  outcomeCode?: string;
  failureCode?: string;
  authorizedAt: number;
  settledAt?: number;
  failedAt?: number;
  createdAt: number;
  updatedAt: number;
};

export type FounderInferenceReceiptIdentity = Pick<
  FounderInferenceReceiptRow,
  | "sourceRunId"
  | "communityId"
  | "actorUserId"
  | "payerUserId"
  | "fundingMode"
  | "founderSubscriptionId"
  | "surface"
>;

function normalizedId(value: unknown): string {
  return String(value ?? "").trim();
}

function boundedCode(value: unknown, fallback: string): string {
  return String(value ?? "").trim().slice(0, 120) || fallback;
}

export function requireBoundedFounderInferenceIdentifier(
  value: unknown,
  errorCode: string,
  maxLength: number,
): string {
  const normalized = String(value ?? "").trim();
  if (!normalized || normalized.length > maxLength) throw new Error(errorCode);
  return normalized;
}

export async function getUniqueFounderInferenceReceiptByKey(
  ctx: any,
  receiptKey: string,
): Promise<FounderInferenceReceiptRow | null> {
  const normalizedReceiptKey = requireBoundedFounderInferenceIdentifier(
    receiptKey,
    "founder_inference_receipt_key_invalid",
    240,
  );
  const rows = (await ctx.db
    .query("communityInferenceReceipts" as any)
    .withIndex("by_receipt_key", (q: any) => q.eq("receiptKey", normalizedReceiptKey))
    .take(2)) as FounderInferenceReceiptRow[];
  if (rows.length > 1) throw new Error("founder_inference_receipt_ambiguous");
  return rows[0] ?? null;
}

export async function resolveCommunityInferenceModelForReceipt(
  ctx: any,
  args: {
    communityId: unknown;
    surface: CommunityInferenceSurface;
    receiptKey: string;
    evalModelId?: string;
  },
): Promise<string> {
  const receipt = await getUniqueFounderInferenceReceiptByKey(ctx, args.receiptKey);
  if (receipt) {
    if (normalizedId(receipt.communityId) !== normalizedId(args.communityId) || receipt.surface !== args.surface) {
      throw new Error("founder_inference_receipt_conflict");
    }
    return receipt.modelId;
  }
  if (args.evalModelId && process.env.POLYNET_ALLOW_SEED === "1") {
    const normalizedEval = String(args.evalModelId).trim();
    if (
      normalizedEval === COMMUNITY_OWNER_FUNDED_MODEL_ID ||
      normalizedEval === META_MUSE_EMBER_1_1_MODEL_ID
    ) {
      return normalizedEval;
    }
    throw new Error("founder_inference_model_unsupported");
  }
  return COMMUNITY_OWNER_FUNDED_MODEL_ID;
}

export function founderInferenceReceiptIdentityMatches(
  receipt: FounderInferenceReceiptRow,
  expected: FounderInferenceReceiptIdentity,
): boolean {
  return (
    receipt.sourceRunId === expected.sourceRunId &&
    normalizedId(receipt.communityId) === normalizedId(expected.communityId) &&
    normalizedId(receipt.actorUserId) === normalizedId(expected.actorUserId) &&
    normalizedId(receipt.payerUserId) === normalizedId(expected.payerUserId) &&
    receipt.fundingMode === expected.fundingMode &&
    normalizedId(receipt.founderSubscriptionId) ===
      normalizedId(expected.founderSubscriptionId) &&
    receipt.surface === expected.surface
  );
}

async function requireFounderInferenceSettlementCycle(args: {
  ctx: any;
  receipt: FounderInferenceReceiptRow;
}): Promise<FounderUsageCycleRow> {
  const { receipt } = args;
  if (!receipt.usageCycleId || !receipt.founderSubscriptionId) {
    throw new Error("founder_usage_receipt_authority_missing");
  }
  const [cycle, subscription] = (await Promise.all([
    args.ctx.db.get(receipt.usageCycleId as any),
    args.ctx.db.get(receipt.founderSubscriptionId as any),
  ])) as [FounderUsageCycleRow | null, FounderSubscriptionRow | null];
  if (
    !cycle ||
    !subscription ||
    normalizedId(cycle.founderSubscriptionId) !== normalizedId(subscription._id) ||
    normalizedId(subscription._id) !== normalizedId(receipt.founderSubscriptionId)
  ) {
    throw new Error("founder_usage_cycle_authority_mismatch");
  }
  if (
    normalizedId(cycle.communityId) !== normalizedId(receipt.communityId) ||
    normalizedId(subscription.communityId) !== normalizedId(receipt.communityId) ||
    normalizedId(subscription.ownerUserId) !== normalizedId(receipt.payerUserId)
  ) {
    throw new Error("founder_usage_cycle_community_mismatch");
  }
  if (receipt.pricingSnapshot) {
    validateFounderRunPricing(receipt.pricingSnapshot, receipt.modelId, receipt.pricingVersion);
  } else if (
    receipt.modelId !== "gpt-5.6-luna" ||
    receipt.pricingVersion !== cycle.pricingVersion ||
    cycle.pricingVersion !== "founder_plan_luna_v1"
  ) {
    throw new Error("founder_inference_pricing_version_mismatch");
  }
  return cycle;
}

export async function resolveCommunityInferenceFundingAdmission(
  ctx: any,
  communityId: any,
  nowMs: number = Date.now(),
): Promise<CommunityInferenceFundingAdmission> {
  const community = (await ctx.db.get(communityId as any)) as {
    ownerId?: any;
    inferenceFundingPolicy: "managed_required";
    lifecycleStatus?: "active" | "archived";
    lifecycleGeneration?: number;
  } | null;
  if (!community?.ownerId) return { ok: false, code: "community_not_found" };
  if (!communityIsActive(community)) {
    return { ok: false, code: "community_not_found" };
  }

  if (await hasPlatformOwnerComplimentaryAccess(ctx, community.ownerId)) {
    return {
      ok: true,
      mode: "platform_operator_grant",
      transitional: false,
      payerUserId: community.ownerId,
      planTier: "chief_of_staff",
      modelId: COMMUNITY_OWNER_FUNDED_MODEL_ID,
    };
  }

  let attachedSubscription;
  try {
    attachedSubscription = await getFounderSubscriptionByCommunity(
      ctx,
      communityId,
      nowMs,
    );
  } catch (error) {
    if (error instanceof Error && error.message === "founder_subscription_ambiguous") {
      return { ok: false, code: "founder_subscription_ambiguous" };
    }
    throw error;
  }
  if (attachedSubscription) {
    if (
      attachedSubscription.riskAccessState === "revoked" ||
      !founderSubscriptionStatusGrantsAccess({
        status: attachedSubscription.status,
        currentPeriodEndAt: attachedSubscription.currentPeriodEndAt,
        nowMs,
      })
    ) {
      return { ok: false, code: "founder_subscription_inactive" };
    }
    if (String(attachedSubscription.ownerUserId) !== String(community.ownerId)) {
      return { ok: false, code: "founder_subscription_owner_mismatch" };
    }
    return {
      ok: true,
      mode: "platform_subscription",
      transitional: false,
      payerUserId: community.ownerId,
      subscriptionId: attachedSubscription._id,
      planTier: normalizeFounderPlanTier(attachedSubscription.planTier),
      modelId: COMMUNITY_OWNER_FUNDED_MODEL_ID,
    };
  }

  return { ok: false, code: "founder_plan_required" };
}

// Single authoritative server gate for Chief of Staff proactive capabilities
// (Daily Founder Briefs, Member & Builder Check-Ins, and Unanswered-Question
// Auto-Replies). Guide ($20/mo) and Free ($0/mo) communities fail closed here.
export async function communityHasProactiveAgentTier(
  ctx: any,
  communityId: any,
  nowMs: number = Date.now(),
): Promise<boolean> {
  const admission = await resolveCommunityInferenceFundingAdmission(ctx, communityId, nowMs);
  return admission.ok && founderPlanTierHasProactiveAgent(admission.planTier);
}

export type AdditionalManagedCommunityAdmission =
  | {
      ok: true;
      fundedCommunityCount: number;
    }
  | {
      ok: false;
      blockingCommunityId: any;
      code: Exclude<CommunityInferenceFundingAdmission, { ok: true }>["code"];
    };

export async function settleAuthorizedFounderInferenceReceipt(args: {
  ctx: any;
  receiptKey: string;
  claimToken: string;
  promptTokens: number;
  completionTokens: number;
  providerRequests?: FounderProviderRequestUsage[];
  cachedInputTokens?: number;
  cacheWriteTokens?: number;
  usageComplete?: boolean;
  outcomeCode: string;
  failureCode?: string;
  nowMs: number;
}): Promise<FounderInferenceReceiptRow> {
  const receipt = await getUniqueFounderInferenceReceiptByKey(
    args.ctx,
    args.receiptKey,
  );
  if (!receipt) throw new Error("founder_inference_receipt_missing");
  if (receipt.status !== "authorized" || receipt.claimToken !== args.claimToken) {
    throw new Error("founder_inference_receipt_claim_invalid");
  }
  const promptTokens = Math.max(0, Math.floor(args.promptTokens));
  const completionTokens = Math.max(0, Math.floor(args.completionTokens));
  let settledCostMicros: number | undefined;
  const cycle = receipt.fundingMode === "platform_subscription"
    ? await requireFounderInferenceSettlementCycle({ ctx: args.ctx, receipt })
    : undefined;
  const missingRequestUsage = isRequestBreakdownPricedModel(receipt.modelId) && !args.providerRequests?.length;
  if (args.usageComplete === false || missingRequestUsage) {
    if (args.providerRequests?.length) {
      if (!receipt.pricingSnapshot) throw new Error("founder_inference_pricing_version_mismatch");
      const knownPromptTokens = args.providerRequests.reduce((sum, request) => sum + request.promptTokens, 0);
      const knownCompletionTokens = args.providerRequests.reduce((sum, request) => sum + request.completionTokens, 0);
      if (knownPromptTokens > promptTokens || knownCompletionTokens > completionTokens) {
        throw new Error("founder_inference_request_usage_invalid");
      }
      // Validate the known subset without treating it as the cost of the unknown request.
      calculateFounderRequestCosts({
        requests: args.providerRequests,
        pricing: receipt.pricingSnapshot,
        promptTokens: knownPromptTokens,
        completionTokens: knownCompletionTokens,
      });
    }
    if (cycle) {
      settledCostMicros = Number(receipt.reservedCostMicros);
      await settleFounderUsageReservation({
        ctx: args.ctx,
        usageCycleId: receipt.usageCycleId,
        reservedCostMicros: settledCostMicros,
        settledCostMicros,
        nowMs: args.nowMs,
      });
    } else if (receipt.operatorUsageCycleId) {
      // Unknown provider usage consumes the whole reservation, as for Builder.
      settledCostMicros = Number(receipt.reservedCostMicros);
      await settleOperatorGrantUsageReservation({
        ctx: args.ctx,
        operatorUsageCycleId: receipt.operatorUsageCycleId,
        communityId: receipt.communityId,
        reservedCostMicros: settledCostMicros,
        settledCostMicros,
        nowMs: args.nowMs,
      });
    }
    const failureCode = boundedCode(
      args.failureCode,
      "provider_token_usage_missing",
    );
    await args.ctx.db.patch(receipt._id as any, {
      status: "indeterminate",
      promptTokens,
      completionTokens,
      providerRequests: args.providerRequests,
      cachedInputTokens: args.cachedInputTokens,
      cacheWriteTokens: args.cacheWriteTokens,
      settledCostMicros,
      failureCode,
      failedAt: args.nowMs,
      updatedAt: args.nowMs,
    });
    return {
      ...receipt,
      status: "indeterminate",
      promptTokens,
      completionTokens,
      providerRequests: args.providerRequests,
      cachedInputTokens: args.cachedInputTokens,
      cacheWriteTokens: args.cacheWriteTokens,
      settledCostMicros,
      failureCode,
      failedAt: args.nowMs,
      updatedAt: args.nowMs,
    };
  }
  if (receipt.fundingMode === "platform_subscription") {
    if (!cycle) throw new Error("founder_usage_cycle_missing");
    settledCostMicros = receipt.pricingSnapshot
      ? (isRequestBreakdownPricedModel(receipt.modelId)
        ? calculateFounderRequestCosts({ requests: args.providerRequests!, pricing: receipt.pricingSnapshot, promptTokens, completionTokens })
        : calculateFounderRunCostMicros({ promptTokens, completionTokens, pricing: receipt.pricingSnapshot }))
      : calculateFounderInferenceCostMicros({
      promptTokens,
      completionTokens,
      pricing: {
        pricingVersion: POLYNET_FOUNDER_PLAN_PRICING_VERSION,
        includedCostMicros: cycle.includedCostMicros,
        inputCostMicrosPerMillionTokens: cycle.inputCostMicrosPerMillionTokens,
        outputCostMicrosPerMillionTokens: cycle.outputCostMicrosPerMillionTokens,
        maxRunReservationCostMicros: cycle.maxRunReservationCostMicros,
      },
    });
    await settleFounderUsageReservation({
      ctx: args.ctx,
      usageCycleId: receipt.usageCycleId,
      reservedCostMicros: Number(receipt.reservedCostMicros ?? 0),
      settledCostMicros,
      nowMs: args.nowMs,
    });
  } else if (receipt.fundingMode === "platform_operator_grant") {
    if (receipt.pricingSnapshot) {
      validateFounderRunPricing(receipt.pricingSnapshot, receipt.modelId, receipt.pricingVersion);
      settledCostMicros = (isRequestBreakdownPricedModel(receipt.modelId)
        ? calculateFounderRequestCosts({ requests: args.providerRequests!, pricing: receipt.pricingSnapshot, promptTokens, completionTokens })
        : calculateFounderRunCostMicros({ promptTokens, completionTokens, pricing: receipt.pricingSnapshot }));
    } else {
    const pricing = requireFounderInferencePricingFromEnv();
    if (receipt.modelId !== "gpt-5.6-luna" || receipt.pricingVersion !== "founder_plan_luna_v1" || receipt.pricingVersion !== pricing.pricingVersion) {
      throw new Error("founder_inference_pricing_version_mismatch");
    }
    settledCostMicros = calculateFounderInferenceCostMicros({
      promptTokens,
      completionTokens,
      pricing,
    });
    }
    if (receipt.operatorUsageCycleId) {
      await settleOperatorGrantUsageReservation({
        ctx: args.ctx,
        operatorUsageCycleId: receipt.operatorUsageCycleId,
        communityId: receipt.communityId,
        reservedCostMicros: Number(receipt.reservedCostMicros ?? 0),
        settledCostMicros,
        nowMs: args.nowMs,
      });
    }
  }
  await args.ctx.db.patch(receipt._id as any, {
    status: "settled",
    promptTokens,
    completionTokens,
    providerRequests: args.providerRequests,
    cachedInputTokens: args.cachedInputTokens,
    cacheWriteTokens: args.cacheWriteTokens,
    settledCostMicros,
    outcomeCode: String(args.outcomeCode ?? "completed").trim().slice(0, 120) || "completed",
    failureCode: undefined,
    settledAt: args.nowMs,
    updatedAt: args.nowMs,
  });
  return {
    ...receipt,
    status: "settled",
    promptTokens,
    completionTokens,
    providerRequests: args.providerRequests,
    cachedInputTokens: args.cachedInputTokens,
    cacheWriteTokens: args.cacheWriteTokens,
    settledCostMicros,
    outcomeCode: args.outcomeCode,
    settledAt: args.nowMs,
    updatedAt: args.nowMs,
  };
}

export async function finalizeKnownNoSpendFounderInferenceReceipt(args: {
  ctx: any;
  receipt: FounderInferenceReceiptRow;
  claimToken: string;
  failureCode: string;
  nowMs: number;
}): Promise<FounderInferenceReceiptRow> {
  const { receipt } = args;
  if (receipt.status !== "authorized" || receipt.claimToken !== args.claimToken) {
    throw new Error("founder_inference_receipt_claim_invalid");
  }
  if (receipt.fundingMode === "platform_subscription") {
    await requireFounderInferenceSettlementCycle({ ctx: args.ctx, receipt });
    const reservedCostMicros = Number(receipt.reservedCostMicros);
    if (!Number.isSafeInteger(reservedCostMicros) || reservedCostMicros <= 0) {
      throw new Error("founder_usage_receipt_authority_missing");
    }
    await settleFounderUsageReservation({
      ctx: args.ctx,
      usageCycleId: receipt.usageCycleId,
      reservedCostMicros,
      settledCostMicros: 0,
      nowMs: args.nowMs,
    });
  } else if (receipt.operatorUsageCycleId) {
    await settleOperatorGrantUsageReservation({
      ctx: args.ctx,
      operatorUsageCycleId: receipt.operatorUsageCycleId,
      communityId: receipt.communityId,
      reservedCostMicros: Number(receipt.reservedCostMicros),
      settledCostMicros: 0,
      nowMs: args.nowMs,
    });
  }
  const failureCode = boundedCode(args.failureCode, "provider_rejected_before_spend");
  await args.ctx.db.patch(receipt._id as any, {
    status: "failed",
    failureCode,
    failedAt: args.nowMs,
    updatedAt: args.nowMs,
  });
  return {
    ...receipt,
    status: "failed",
    failureCode,
    failedAt: args.nowMs,
    updatedAt: args.nowMs,
  };
}

export async function finalizeFounderInferenceFailureInTransaction(args: {
  ctx: any;
  receipt: FounderInferenceReceiptRow;
  claimToken: string;
  promptTokens: number;
  completionTokens: number;
  providerRequests?: FounderProviderRequestUsage[];
  cachedInputTokens?: number;
  cacheWriteTokens?: number;
  failureCode: string;
  usageComplete?: boolean;
  disposition: "failed" | "indeterminate";
  nowMs: number;
}): Promise<{ ok: true; status: "indeterminate" | "settled" | "failed" }> {
  const { receipt } = args;
  if (receipt.status !== "authorized" || receipt.claimToken !== args.claimToken) {
    throw new Error("founder_inference_receipt_claim_invalid");
  }
  const promptTokens = Math.max(0, Math.floor(args.promptTokens));
  const completionTokens = Math.max(0, Math.floor(args.completionTokens));
  const failureCode = boundedCode(args.failureCode, "provider_error");
  if (
    args.usageComplete === false ||
    (args.disposition === "indeterminate" && promptTokens === 0 && completionTokens === 0)
  ) {
    await settleAuthorizedFounderInferenceReceipt({
      ctx: args.ctx,
      receiptKey: receipt.receiptKey,
      claimToken: args.claimToken,
      promptTokens,
      completionTokens,
      providerRequests: args.providerRequests,
      cachedInputTokens: args.cachedInputTokens,
      cacheWriteTokens: args.cacheWriteTokens,
      usageComplete: false,
      outcomeCode: failureCode,
      failureCode: "provider_token_usage_missing",
      nowMs: args.nowMs,
    });
    return { ok: true, status: "indeterminate" };
  }
  if (promptTokens > 0 || completionTokens > 0) {
    await settleAuthorizedFounderInferenceReceipt({
      ctx: args.ctx,
      receiptKey: receipt.receiptKey,
      claimToken: args.claimToken,
      promptTokens,
      completionTokens,
      providerRequests: args.providerRequests,
      cachedInputTokens: args.cachedInputTokens,
      cacheWriteTokens: args.cacheWriteTokens,
      usageComplete: true,
      outcomeCode: failureCode,
      nowMs: args.nowMs,
    });
    return { ok: true, status: "settled" };
  }
  await finalizeKnownNoSpendFounderInferenceReceipt({
    ctx: args.ctx,
    receipt,
    claimToken: args.claimToken,
    failureCode,
    nowMs: args.nowMs,
  });
  return { ok: true, status: "failed" };
}
