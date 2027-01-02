import { founderProviderRequestUsageValidator } from "./founderPlanPricing";
import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import { communityWeeklyDigestSnapshotValidator } from "./communityWeeklyDigestValidators";
import { channelAccessModeValidator, channelPostingPolicyValidator, channelReplyPolicyValidator } from "./communityChannelValidators";

// The seat a Mac consent was given from. Exchange must still find it.
const desktopSeat = {
  membershipId: v.optional(v.id("communityMemberships")),
  membershipActivationSequence: v.optional(v.number()),
  ownerAtIssue: v.boolean(),
};
const connectedAppClientKind = v.optional(v.union(v.literal("confidential"), v.literal("public")));
const connectedAppMemberScope = v.union(
  v.literal("member:read"), v.literal("member:write"), v.literal("guide:chat"),
);

export default defineSchema({
  users: defineTable({
    authSubject: v.string(),
    email: v.optional(v.string()),
    normalizedEmail: v.optional(v.string()),
    emailVerifiedAt: v.optional(v.number()),
    emailVerificationSource: v.optional(
      v.union(
        v.literal("oauth_provider"),
        v.literal("magic_link"),
        v.literal("manual_change_code"),
      ),
    ),
    displayName: v.optional(v.string()),
    handle: v.optional(v.string()),
    normalizedHandle: v.optional(v.string()),
    avatarUrl: v.optional(v.string()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_authSubject", ["authSubject"])
    .index("by_email", ["email"])
    .index("by_normalizedEmail", ["normalizedEmail"])
    .index("by_normalizedHandle", ["normalizedHandle"]),

  distributionAttributionDeliveries: defineTable({
    userId: v.id('users'),
    communityId: v.optional(v.id('communities')),
    deliveryKey: v.string(),
    sourceEventId: v.string(),
    anonymousId: v.optional(v.string()),
    clickId: v.optional(v.string()),
    status: v.union(
      v.literal('pending'),
      v.literal('delivering'),
      v.literal('delivered'),
      v.literal('needs_attention'),
    ),
    attemptCount: v.number(),
    resumeCount: v.optional(v.number()),
    attemptToken: v.optional(v.string()),
    leaseExpiresAt: v.optional(v.number()),
    nextAttemptAt: v.optional(v.number()),
    responseStatus: v.optional(v.number()),
    lastErrorCode: v.optional(v.string()),
    downstreamViewerId: v.optional(v.string()),
    downstreamLeadEventId: v.optional(v.string()),
    downstreamLeadCreated: v.optional(v.boolean()),
    downstreamReplayed: v.optional(v.boolean()),
    deliveredAt: v.optional(v.number()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index('by_delivery_key', ['deliveryKey'])
    .index('by_user', ['userId'])
    .index('by_community_user', ['communityId', 'userId'])
    .index('by_community_status_updatedAt', ['communityId', 'status', 'updatedAt'])
    .index('by_status_next_attempt_at', ['status', 'nextAttemptAt'])
    .index('by_status_lease_expires_at', ['status', 'leaseExpiresAt']),

  communityDistributionConnections: defineTable({
    communityId: v.id('communities'),
    accountId: v.string(),
    encryptedWebhookKeyHex: v.string(),
    webhookKeyIvHex: v.string(),
    webhookKeyVersion: v.number(),
    webhookKeyHint: v.string(),
    connectedByUserId: v.id('users'),
    createdAt: v.number(),
    updatedAt: v.number(),
  }).index('by_community', ['communityId']),

  // Retired (Option B Slice 1): browser sessions now live in stateless AES-256-GCM
  // sealed first-party cookies with zero Convex session writes. Retained for one
  // release with zero writers before data deletion and schema removal with Neil's approval.
  authSessions: defineTable({
    sessionId: v.string(),
    authSubject: v.string(),
    userId: v.id("users"),
    replacedBySessionId: v.optional(v.string()),
    encryptedSecretHex: v.optional(v.string()),
    secretIvHex: v.optional(v.string()),
    secretVersion: v.optional(v.number()),
    accessTokenExpiresAt: v.optional(v.number()),
    email: v.optional(v.string()),
    displayName: v.optional(v.string()),
    avatarUrl: v.optional(v.string()),
    refreshGeneration: v.optional(v.number()),
    refreshLeaseId: v.optional(v.string()),
    refreshLeaseExpiresAt: v.optional(v.number()),
    lastUsedAt: v.optional(v.number()),
    idleExpiresAt: v.optional(v.number()),
    absoluteExpiresAt: v.optional(v.number()),
    lastRefreshAt: v.optional(v.number()),
    revokedAt: v.optional(v.number()),
    revokedReason: v.optional(v.string()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_sessionId", ["sessionId"])
    .index("by_authSubject", ["authSubject"])
    .index("by_user", ["userId"])
    .index("by_revokedAt", ["revokedAt"]),

  userEntitlements: defineTable({
    userId: v.id("users"),
    tier: v.union(v.literal("free"), v.literal("architect")),
    source: v.union(
      v.literal("default"),
      v.literal("admin_override"),
      v.literal("manual_grant"),
      v.literal("premium_subscription"),
    ),
    startsAt: v.number(),
    endsAt: v.optional(v.number()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_user", ["userId"])
    .index("by_user_startsAt", ["userId", "startsAt"]),

  operatorRoles: defineTable({
    userId: v.id("users"),
    email: v.optional(v.string()),
    normalizedEmail: v.optional(v.string()),
    role: v.union(v.literal("owner"), v.literal("operator"), v.literal("readonly")),
    active: v.boolean(),
    createdBy: v.optional(v.id("users")),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_user", ["userId"])
    .index("by_normalizedEmail", ["normalizedEmail"])
    .index("by_active_role", ["active", "role"]),

  userStripeConnectAccounts: defineTable({
    userId: v.id("users"),
    stripeAccountId: v.string(),
    accountType: v.union(v.literal("express"), v.literal("standard")),
    country: v.optional(v.string()),
    serviceAgreement: v.optional(v.string()),
    transfersEnabled: v.optional(v.boolean()),
    status: v.union(
      v.literal("onboarding_required"),
      v.literal("pending_requirements"),
      v.literal("ready"),
      v.literal("restricted"),
    ),
    detailsSubmitted: v.boolean(),
    chargesEnabled: v.boolean(),
    payoutsEnabled: v.boolean(),
    requirementsCurrentlyDue: v.array(v.string()),
    requirementsEventuallyDue: v.array(v.string()),
    requirementsDisabledReason: v.optional(v.string()),
    deauthorizedAt: v.optional(v.number()),
    onboardingCompleteAt: v.optional(v.number()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_user", ["userId"])
    .index("by_stripeAccountId", ["stripeAccountId"]),

  // Short-lived, single-use OAuth states for linking an existing Stripe Standard account.
  stripeConnectOAuthStates: defineTable({
    stateHash: v.string(),
    userId: v.id("users"),
    context: v.union(v.literal("account"), v.literal("community")),
    communitySlug: v.optional(v.string()),
    expiresAt: v.number(),
    usedAt: v.optional(v.number()),
    createdAt: v.number(),
  })
    .index("by_stateHash", ["stateHash"])
    .index("by_user_createdAt", ["userId", "createdAt"]),

  legalAcceptances: defineTable({
    userId: v.id("users"),
    documentKey: v.string(),
    documentVersion: v.string(),
    acceptedAt: v.number(),
    source: v.string(),
    createdAt: v.number(),
  })
    .index("by_user", ["userId"])
    .index("by_user_document_version", ["userId", "documentKey", "documentVersion"])
    .index("by_document_version_acceptedAt", ["documentKey", "documentVersion", "acceptedAt"]),


  founderSubscriptions: defineTable({
    ownerUserId: v.id("users"),
    communityId: v.optional(v.id("communities")),
    attachedAt: v.optional(v.number()),
    provider: v.literal("stripe"),
    providerCustomerId: v.string(),
    providerSubscriptionId: v.string(),
    providerPriceId: v.string(),
    // Resolved subscription tier (`guide` = $20/$3 AI reactive, `chief_of_staff` = $100/$20 AI proactive).
    // Absent on legacy $79 subscriptions, which grandfather as `chief_of_staff`.
    planTier: v.optional(v.union(v.literal("guide"), v.literal("chief_of_staff"))),
    status: v.union(
      v.literal("active"),
      v.literal("past_due"),
      v.literal("cancel_at_period_end"),
      v.literal("canceled"),
      v.literal("ended"),
    ),
    currentPeriodStartAt: v.number(),
    currentPeriodEndAt: v.number(),
    cancelAtPeriodEnd: v.boolean(),
    endedAt: v.optional(v.number()),
    revokedReason: v.optional(v.string()),
    riskAccessState: v.optional(
      v.union(v.literal("clear"), v.literal("revoked")),
    ),
    riskStateChangedAt: v.optional(v.number()),
    lastProviderEventCreatedAt: v.number(),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_owner", ["ownerUserId"])
    .index("by_owner_status", ["ownerUserId", "status"])
    .index("by_status", ["status"])
    .index("by_community", ["communityId"])
    .index("by_provider_subscription", ["providerSubscriptionId"]),

  communityArchiveBillingJobs: defineTable({
    communityId: v.id("communities"),
    lifecycleGeneration: v.number(),
    status: v.union(
      v.literal("pending"),
      v.literal("complete"),
      v.literal("blocked"),
    ),
    attemptCount: v.number(),
    nextAttemptAt: v.number(),
    lastErrorCode: v.optional(v.string()),
    completedAt: v.optional(v.number()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_community_generation", ["communityId", "lifecycleGeneration"])
    .index("by_status_nextAttemptAt", ["status", "nextAttemptAt"]),

  founderUsageCycles: defineTable({
    founderSubscriptionId: v.id("founderSubscriptions"),
    communityId: v.id("communities"),
    cycleKey: v.string(),
    cycleStartAt: v.number(),
    cycleEndAt: v.number(),
    includedCostMicros: v.number(),
    // Additive paid usage boosts granted for this active billing cycle (Step 1/2
    // of docs/specs/agent-pricing-and-overage-v1.md). Absent means 0.
    paidBoostCostMicros: v.optional(v.number()),
    paidBoostCount: v.optional(v.number()),
    reservedCostMicros: v.number(),
    settledCostMicros: v.number(),
    pricingVersion: v.string(),
    inputCostMicrosPerMillionTokens: v.number(),
    outputCostMicrosPerMillionTokens: v.number(),
    maxRunReservationCostMicros: v.number(),
    status: v.union(v.literal("open"), v.literal("closed")),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_subscription", ["founderSubscriptionId"])
    .index("by_subscription_status", ["founderSubscriptionId", "status"])
    .index("by_cycle_key", ["cycleKey"])
    .index("by_community_status", ["communityId", "status"]),

  // Prepaid Community Usage Boost receipts (docs/specs/agent-pricing-and-overage-v1.md,
  // Step 2): one row per $30 boost checkout, strictly bound to an active Stripe
  // founder subscription and billing cycle. Granted only by verified Stripe webhooks.
  founderUsageBoostReceipts: defineTable({
    receiptKey: v.string(),
    communityId: v.id("communities"),
    communityLifecycleGeneration: v.number(),
    ownerUserId: v.id("users"),
    founderSubscriptionId: v.id("founderSubscriptions"),
    usageCycleId: v.id("founderUsageCycles"),
    cycleKey: v.string(),
    priceCents: v.number(),
    currency: v.string(),
    grantedAllowanceMicros: v.number(),
    status: v.union(
      v.literal("pending"),
      v.literal("granted"),
      v.literal("expired"),
      v.literal("refunded"),
      v.literal("disputed"),
    ),
    providerCheckoutSessionId: v.optional(v.string()),
    providerCustomerId: v.optional(v.string()),
    providerPaymentIntentId: v.optional(v.string()),
    providerChargeId: v.optional(v.string()),
    providerEventCreatedAt: v.optional(v.number()),
    revokedReason: v.optional(v.string()),
    expiresAt: v.number(),
    grantedAt: v.optional(v.number()),
    revokedAt: v.optional(v.number()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_receipt_key", ["receiptKey"])
    .index("by_provider_checkout_session", ["providerCheckoutSessionId"])
    .index("by_provider_payment_intent", ["providerPaymentIntentId"])
    .index("by_cycle_status", ["usageCycleId", "status"])
    .index("by_subscription_status", ["founderSubscriptionId", "status"])
    .index("by_community_createdAt", ["communityId", "createdAt"]),

  // Monthly (UTC) spend ledger for operator-funded communities. The operator
  // grant waives payment but keeps the same bounded allowance as Builder.
  operatorGrantUsageCycles: defineTable({
    communityId: v.id("communities"),
    cycleKey: v.string(),
    cycleStartAt: v.number(),
    cycleEndAt: v.number(),
    includedCostMicros: v.number(),
    reservedCostMicros: v.number(),
    settledCostMicros: v.number(),
    createdAt: v.number(),
    updatedAt: v.number(),
  }).index("by_cycle_key", ["cycleKey"]),

  communityInferenceReceipts: defineTable({
    receiptKey: v.string(),
    sourceRunId: v.string(),
    communityId: v.id("communities"),
    actorUserId: v.id("users"),
    payerUserId: v.id("users"),
    fundingMode: v.union(
      v.literal("platform_subscription"),
      v.literal("platform_operator_grant"),
    ),
    founderSubscriptionId: v.optional(v.id("founderSubscriptions")),
    usageCycleId: v.optional(v.id("founderUsageCycles")),
    operatorUsageCycleId: v.optional(v.id("operatorGrantUsageCycles")),
    surface: v.union(
      v.literal("member_agent_dock"),
      v.literal("community_funnel_builder"),
      v.literal("community_agent_mention"),
      v.literal("community_autonomous_cognition"),
      v.literal("community_workflow_action"),
      v.literal("community_setup_generation"),
      v.literal("community_founder_brief"),
    ),
    provider: v.union(v.literal("openai"), v.literal("meta")),
    modelId: v.string(),
    status: v.union(
      v.literal("authorized"),
      v.literal("settled"),
      v.literal("failed"),
      v.literal("indeterminate"),
    ),
    claimToken: v.string(),
    leaseExpiresAt: v.number(),
    providerStartedAt: v.optional(v.number()),
    promptTokens: v.optional(v.number()),
    completionTokens: v.optional(v.number()),
    cachedInputTokens: v.optional(v.number()),
    cacheWriteTokens: v.optional(v.number()),
    pricingVersion: v.optional(v.string()),
    providerRequests: v.optional(v.array(founderProviderRequestUsageValidator)),
    pricingSnapshot: v.optional(v.object({
      modelId: v.string(),
      pricingVersion: v.string(),
      inputCostMicrosPerMillionTokens: v.number(),
      outputCostMicrosPerMillionTokens: v.number(),
      cachedInputCostMicrosPerMillionTokens: v.optional(v.number()),
      cacheWriteCostMicrosPerMillionTokens: v.optional(v.number()),
      longContextThresholdTokens: v.optional(v.number()),
    })),
    reservedCostMicros: v.optional(v.number()),
    settledCostMicros: v.optional(v.number()),
    outcomeCode: v.optional(v.string()),
    failureCode: v.optional(v.string()),
    authorizedAt: v.number(),
    settledAt: v.optional(v.number()),
    failedAt: v.optional(v.number()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_receipt_key", ["receiptKey"])
    .index("by_source_run", ["sourceRunId"])
    .index("by_actor_community_createdAt", ["actorUserId", "communityId", "createdAt"])
    .index("by_community_createdAt", ["communityId", "createdAt"])
    .index("by_payer_createdAt", ["payerUserId", "createdAt"]),

  communityPaidToolReceipts: defineTable({
    receiptKey: v.string(),
    sourceRunId: v.string(),
    toolCallId: v.string(),
    communityId: v.id("communities"),
    actorUserId: v.id("users"),
    payerUserId: v.id("users"),
    fundingMode: v.union(
      v.literal("platform_subscription"),
      v.literal("platform_operator_grant"),
    ),
    founderSubscriptionId: v.optional(v.id("founderSubscriptions")),
    usageCycleId: v.optional(v.id("founderUsageCycles")),
    operatorUsageCycleId: v.optional(v.id("operatorGrantUsageCycles")),
    toolName: v.union(v.literal("web_research"), v.literal("web_crawl")),
    action: v.union(
      v.literal("search"),
      v.literal("open_page"),
      v.literal("find_in_page"),
      v.literal("crawl"),
    ),
    status: v.union(
      v.literal("authorized"),
      v.literal("settled"),
      v.literal("failed"),
      v.literal("indeterminate"),
    ),
    claimToken: v.string(),
    leaseExpiresAt: v.number(),
    providerStartedAt: v.optional(v.number()),
    pricingVersion: v.string(),
    reservedCostMicros: v.number(),
    settledCostMicros: v.optional(v.number()),
    provider: v.optional(v.string()),
    outcomeCode: v.optional(v.string()),
    failureCode: v.optional(v.string()),
    authorizedAt: v.number(),
    settledAt: v.optional(v.number()),
    failedAt: v.optional(v.number()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_receipt_key", ["receiptKey"])
    .index("by_source_run", ["sourceRunId"])
    .index("by_actor_community_createdAt", ["actorUserId", "communityId", "createdAt"])
    .index("by_cycle_createdAt", ["usageCycleId", "createdAt"])
    .index("by_community_createdAt", ["communityId", "createdAt"]),



  providerCostEntries: defineTable({
    costKey: v.string(),
    userId: v.optional(v.id("users")),
    projectId: v.optional(v.string()),
    communityId: v.optional(v.id("communities")),
    runId: v.optional(v.string()),
    category: v.union(
      v.literal("workspace"),
      v.literal("web"),
      v.literal("voice"),
    ),
    component: v.union(
      v.literal("blaxel_active_runtime"),
      v.literal("blaxel_volume_storage"),
      v.literal("blaxel_standby_snapshot"),
      v.literal("web_research_call"),
      v.literal("web_crawl_provider_call"),
      v.literal("web_screenshot_provider_call"),
      v.literal("daytona_codex_runtime_active"),
      v.literal("voice_transcription"),
      v.literal("knowledge_model_inference"),
      v.literal("call_room_realtimekit"),
    ),
    provider: v.string(),
    resourceId: v.optional(v.string()),
    periodStart: v.number(),
    periodEnd: v.number(),
    quantityKind: v.string(),
    quantity: v.number(),
    rawVendorCostUsd: v.number(),
    evidence: v.union(
      v.literal("estimated"),
      v.literal("provider_reported"),
      v.literal("exact"),
    ),
    billingDisposition: v.union(
      v.literal("tracked_only"),
      v.literal("rolled_into_user_usage"),
      v.literal("platform_absorbed"),
    ),
    linkedCreditKey: v.optional(v.string()),
    metadata: v.optional(v.any()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_costKey", ["costKey"])
    .index("by_user_period", ["userId", "periodStart"])
    .index("by_community_period", ["communityId", "periodStart"])
    .index("by_category_period", ["category", "periodStart"])
    .index("by_component_period", ["component", "periodStart"])
    .index("by_linkedCreditKey", ["linkedCreditKey"]),



  criticalAuditEvents: defineTable({
    eventKey: v.string(),
    eventType: v.string(),
    severity: v.union(v.literal("info"), v.literal("warning"), v.literal("error")),
    status: v.union(
      v.literal("started"),
      v.literal("succeeded"),
      v.literal("failed"),
      v.literal("blocked"),
      v.literal("ignored"),
    ),
    actorUserId: v.optional(v.id("users")),
    subjectUserId: v.optional(v.id("users")),
    communityId: v.optional(v.id("communities")),
    checkoutSessionId: v.optional(v.string()),
    provider: v.union(v.literal("polynet"), v.literal("stripe"), v.literal("convex")),
    providerObjectId: v.optional(v.string()),
    metadata: v.optional(v.any()),
    createdAt: v.number(),
  })
    .index("by_eventKey", ["eventKey"])
    .index("by_type_createdAt", ["eventType", "createdAt"])
    .index("by_severity_createdAt", ["severity", "createdAt"])
    .index("by_actor_createdAt", ["actorUserId", "createdAt"])
    .index("by_community_createdAt", ["communityId", "createdAt"])
    .index("by_community_subject_createdAt", ["communityId", "subjectUserId", "createdAt"])
    .index("by_createdAt", ["createdAt"])
    .index("by_providerObject", ["provider", "providerObjectId"]),

  platformDiagnosticEvents: defineTable({
    eventKey: v.string(),
    eventType: v.string(),
    subsystem: v.union(
      v.literal("auth"),
      v.literal("access"),
      v.literal("security"),
      v.literal("billing"),
      v.literal("runtime"),
      v.literal("mcp"),
      v.literal("tool"),
      v.literal("community"),
      v.literal("funnel"),
      v.literal("deploy"),
      v.literal("diagnostics"),
    ),
    severity: v.union(v.literal("info"), v.literal("warning"), v.literal("error")),
    status: v.union(
      v.literal("started"),
      v.literal("succeeded"),
      v.literal("failed"),
      v.literal("blocked"),
      v.literal("ignored"),
    ),
    surface: v.optional(v.string()),
    userId: v.optional(v.id("users")),
    communityId: v.optional(v.id("communities")),
    threadId: v.optional(v.id("threads")),
    runId: v.optional(v.string()),
    requestId: v.optional(v.string()),
    release: v.optional(v.string()),
    latencyMs: v.optional(v.number()),
    errorCode: v.optional(v.string()),
    metadata: v.optional(v.any()),
    createdAt: v.number(),
  })
    .index("by_eventKey", ["eventKey"])
    .index("by_type_createdAt", ["eventType", "createdAt"])
    .index("by_subsystem_createdAt", ["subsystem", "createdAt"])
    .index("by_severity_createdAt", ["severity", "createdAt"])
    .index("by_status_createdAt", ["status", "createdAt"])
    .index("by_user_createdAt", ["userId", "createdAt"])
    .index("by_community_createdAt", ["communityId", "createdAt"]),

  checkoutSessions: defineTable({
    sessionId: v.string(),
    mode: v.union(
      v.literal("community_join"),
      v.literal("founder_subscription"),
    ),
    provider: v.optional(v.literal("stripe")),
    providerCheckoutSessionId: v.optional(v.string()),
    providerAccountId: v.optional(v.string()),
    providerCustomerId: v.optional(v.string()),
    providerSubscriptionId: v.optional(v.string()),
    providerPriceId: v.optional(v.string()),
    currentPeriodStartAt: v.optional(v.number()),
    currentPeriodEndAt: v.optional(v.number()),
    communitySubscriptionStatus: v.optional(
      v.union(
        v.literal("active"),
        v.literal("past_due"),
        v.literal("cancel_at_period_end"),
        v.literal("canceled"),
        v.literal("ended"),
      ),
    ),
    cancelAtPeriodEnd: v.optional(v.boolean()),
    communityId: v.optional(v.id("communities")),
    communityLifecycleGeneration: v.optional(v.number()),
    billingPeriod: v.optional(v.string()),
    pricePointId: v.optional(v.id("communityPricePoints")),
    amountBaseUnits: v.optional(v.number()),
    currency: v.optional(v.string()),
    currencyDecimals: v.optional(v.number()),
    // community_join: when Stripe's notice made the buyer a member (once).
    membershipGrantedAt: v.optional(v.number()),
    // community_join paid before signing in (cash first): the SHA-256 of the
    // secret only the paying browser holds, and the email given to Stripe.
    // Either one attaches the payment to the account that signs in.
    buyerSecretHash: v.optional(v.string()),
    buyerEmailNormalized: v.optional(v.string()),
    // Who started a checkout before signing in, as a keyed hash of their
    // address (from the edge): the per-visitor limit counts these.
    buyerVisitorHash: v.optional(v.string()),
    // Acquisition & Distribution Engineer origin captured when starting a community checkout.
    attributionAnonymousId: v.optional(v.string()),
    attributionClickId: v.optional(v.string()),
    attributionUtmSource: v.optional(v.string()),
    attributionUtmMedium: v.optional(v.string()),
    attributionUtmCampaign: v.optional(v.string()),
    attributionUtmContent: v.optional(v.string()),
    attributionReferrerHost: v.optional(v.string()),
    attributionReferralCode: v.optional(v.string()),
    // community_join held before it was granted (a payment made before signing
    // in has no subscription row yet): never grants while held. A refund is
    // final; only a dispute's hold lifts (when the dispute is won).
    communityHold: v.optional(
      v.union(
        v.literal("refunded"),
        v.literal("disputed"),
        v.literal("buyer_blocked"),
        v.literal("approval_required"),
        v.literal("owner_self_checkout"),
        v.literal("duplicate_subscription"),
      ),
    ),
    ownerUserId: v.optional(v.id("users")),
    founderSubscriptionId: v.optional(v.id("founderSubscriptions")),
    founderRiskState: v.optional(
      v.union(v.literal("clear"), v.literal("revoked")),
    ),
    founderRiskStateChangedAt: v.optional(v.number()),
    founderRiskRevokedReason: v.optional(v.string()),
    lastProviderEventCreatedAt: v.optional(v.number()),
    status: v.union(v.literal("pending"), v.literal("complete"), v.literal("expired")),
    expiresAt: v.number(),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_buyerEmailNormalized", ["buyerEmailNormalized"])
    .index("by_sessionId", ["sessionId"])
    .index("by_providerCheckoutSessionId", ["providerCheckoutSessionId"])
    .index("by_providerSubscriptionId", ["providerSubscriptionId"])
    .index("by_owner", ["ownerUserId"])
    .index("by_owner_status", ["ownerUserId", "status"])
    .index("by_mode_status", ["mode", "status"])
    .index("by_community_status", ["communityId", "status"])
    .index("by_join_settlement", ["communityId", "mode", "status", "membershipGrantedAt"])
    .index("by_createdAt", ["createdAt"]),

  userStripeCustomers: defineTable({
    userId: v.id("users"),
    provider: v.literal("stripe"),
    providerCustomerId: v.string(),
    email: v.optional(v.string()),
    paymentMethodStatus: v.optional(
      v.union(v.literal("active"), v.literal("missing"), v.literal("detached")),
    ),
    providerDefaultPaymentMethodId: v.optional(v.string()),
    paymentMethodCheckedAt: v.optional(v.number()),
    cardBrand: v.optional(v.string()),
    cardLast4: v.optional(v.string()),
    cardExpMonth: v.optional(v.number()),
    cardExpYear: v.optional(v.number()),
    cardRemovedAt: v.optional(v.number()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_user", ["userId"])
    .index("by_providerCustomerId", ["providerCustomerId"])
    .index("by_providerDefaultPaymentMethodId", ["providerDefaultPaymentMethodId"]),

  communityStripeCustomers: defineTable({
    userId: v.id("users"),
    provider: v.literal("stripe"),
    providerAccountId: v.string(),
    providerCustomerId: v.string(),
    email: v.optional(v.string()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_user_account", ["userId", "providerAccountId"])
    .index("by_account_customer", ["providerAccountId", "providerCustomerId"]),








  userProfileDetails: defineTable({
    userId: v.id("users"),
    displayName: v.optional(v.string()),
    avatarUrl: v.optional(v.string()),
    avatarStorageId: v.optional(v.id("_storage")),
    avatarFocusX: v.optional(v.number()),
    avatarFocusY: v.optional(v.number()),
    avatarZoom: v.optional(v.number()),
    bio: v.optional(v.string()),
    socialLinks: v.optional(
      v.object({
        youtube: v.optional(v.string()),
        x: v.optional(v.string()),
        instagram: v.optional(v.string()),
      }),
    ),
    // Deprecated compatibility field: current onboarding no longer writes direction.
    onboardingDirection: v.optional(
      v.union(
        v.literal("build_community"),
        v.literal("discover_community"),
        v.literal("learn_about_polynet"),
      ),
    ),
    onboardingCompletedAt: v.optional(v.number()),
    /* Deterministic capture: IANA timezone from the member's browser
       (Intl.DateTimeFormat), refreshed when it drifts. Never asked. */
    timezone: v.optional(v.string()),
    timezoneCapturedAt: v.optional(v.number()),
    createdAt: v.number(),
    updatedAt: v.number(),
  }).index("by_user", ["userId"]),

  emailPreferences: defineTable({
    userId: v.id("users"),
    // Absent means enabled so restored digest delivery remains migration-free.
    weeklyDigestEnabled: v.optional(v.boolean()),
    // Compatibility-only field for deployments with pre-retirement rows.
    founderDigestEnabled: v.optional(v.boolean()),
    eventReminderEnabled: v.boolean(),
    // Mention ping emails; absent means enabled.
    mentionEmailsEnabled: v.optional(v.boolean()),
    // Direct message emails; absent means enabled.
    dmEmailsEnabled: v.optional(v.boolean()),
    founderAdminEmailsEnabled: v.boolean(),
    createdAt: v.number(),
    updatedAt: v.number(),
  }).index("by_user", ["userId"]),

  // One bounded scheduling authority per community. This stores only control
  // state; rendered email payloads and delivery receipts remain in emailOutbox.
  communityWeeklyDigestSchedules: defineTable({
    communityId: v.id("communities"),
    communityLifecycleGeneration: v.number(),
    status: v.union(
      v.literal("scheduled"),
      v.literal("processing"),
      v.literal("paused"),
      v.literal("needs_attention"),
    ),
    nextAttemptAt: v.optional(v.number()),
    periodStartDay: v.optional(v.string()),
    periodEndDay: v.optional(v.string()),
    recipientCursor: v.optional(v.string()),
    // One temporary member-safe payload reused across paginated recipient
    // batches. It is cleared when the weekly run completes.
    digestSnapshot: v.optional(communityWeeklyDigestSnapshotValidator),
    failureCount: v.number(),
    leaseToken: v.optional(v.string()),
    leaseExpiresAt: v.optional(v.number()),
    lastErrorCode: v.optional(v.string()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_community", ["communityId"])
    .index("by_status_nextAttemptAt", ["status", "nextAttemptAt"])
    .index("by_status_leaseExpiresAt", ["status", "leaseExpiresAt"]),

  emailOutbox: defineTable({
    kind: v.string(),
    // Mention mail keeps source identity, never a copied preview as authority.
    sourceMentionId: v.optional(v.id("communityInteractionMentions")),
    communityId: v.optional(v.id("communities")),
    communityLifecycleGeneration: v.optional(v.number()),
    recipientUserId: v.optional(v.id("users")),
    recipientEmail: v.string(),
    templateKey: v.string(),
    payload: v.any(),
    dedupeKey: v.optional(v.string()),
    provider: v.optional(v.string()),
    providerMessageId: v.optional(v.string()),
    status: v.union(
      v.literal("pending"),
      v.literal("sending"),
      v.literal("sent"),
      v.literal("failed"),
      v.literal("suppressed"),
    ),
    // 0 = urgent/transactional, 1 = mention_notification, 2 = bulk (reminders/digests).
    priorityRank: v.optional(v.number()),
    scheduledAt: v.number(),
    attemptCount: v.number(),
    lastAttemptAt: v.optional(v.number()),
    sentAt: v.optional(v.number()),
    failureReason: v.optional(v.string()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_status_scheduledAt", ["status", "scheduledAt"])
    .index("by_status_priority_scheduledAt", ["status", "priorityRank", "scheduledAt"])
    .index("by_dedupeKey", ["dedupeKey"])
    .index("by_recipientUserId", ["recipientUserId"])
    .index("by_recipientUserId_kind_createdAt", ["recipientUserId", "kind", "createdAt"])
    .index("by_providerMessageId", ["providerMessageId"])
    .index("by_createdAt", ["createdAt"]),

  emailDeliveries: defineTable({
    outboxId: v.optional(v.id("emailOutbox")),
    provider: v.string(),
    providerMessageId: v.optional(v.string()),
    eventType: v.string(),
    payload: v.any(),
    createdAt: v.number(),
  })
    .index("by_outbox", ["outboxId"])
    .index("by_providerMessageId", ["providerMessageId"])
    .index("by_createdAt", ["createdAt"]),


  /* Member ontology ledger — docs/member-ontology-contract-v1.md.
     communityId null = platform-wide; set = scoped to that community (this
     column IS the cross-community isolation mechanism). consentState is
     derived from provenance at birth; transitions are member-driven only. */
  memberFacts: defineTable({
    userId: v.id("users"),
    communityId: v.optional(v.id("communities")),
    kind: v.union(
      v.literal("situation"),
      v.literal("goal"),
      v.literal("skill"),
      v.literal("interest"),
      v.literal("availability"),
      v.literal("preference"),
      v.literal("link"),
    ),
    body: v.string(),
    provenance: v.union(
      v.literal("stated_bridge"),
      v.literal("stated_interview"),
      v.literal("form_answer"),
      v.literal("social_enrichment"),
      v.literal("inferred_agent"),
      v.literal("observed_behavior"),
    ),
    confidence: v.number(),
    evidenceRefs: v.array(v.string()),
    stalenessScore: v.number(),
    consentState: v.union(
      v.literal("approved"),
      v.literal("pending"),
      v.literal("rejected"),
      v.literal("retracted"),
      v.literal("superseded"),
      v.literal("agent_internal"),
    ),
    createdByActorType: v.union(
      v.literal("member"),
      v.literal("admin"),
      v.literal("agent"),
      v.literal("compiler"),
      v.literal("system"),
    ),
    createdByUserId: v.optional(v.id("users")),
    version: v.number(),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_user", ["userId"])
    .index("by_user_community", ["userId", "communityId"])
    .index("by_community_kind", ["communityId", "kind"])
    .index("by_user_consentState", ["userId", "consentState"])
    .index("by_community_consentState", ["communityId", "consentState"]),

  /* Fast profile-card projection of approved platform-scoped facts. The
     ledger is truth; only recomputeMemberSpine writes here. */
  memberProfileSpines: defineTable({
    userId: v.id("users"),
    situation: v.optional(v.string()),
    goals: v.array(v.string()),
    interests: v.array(v.string()),
    links: v.array(v.string()),
    factCount: v.number(),
    updatedAt: v.number(),
  }).index("by_user", ["userId"]),

  communities: defineTable({
    // Optional owner-selected private intake. Existing memberships and billing
    // continue unchanged. Losing the app never silently reopens guest sales.
    paidJoinsClosed: v.optional(v.boolean()),
    exclusiveCheckout: v.optional(v.object({ appId: v.string(), tierKey: v.string() })),
    integrationReadPilotEnabled: v.optional(v.boolean()),
    ownerId: v.id("users"),
    slug: v.string(),
    name: v.string(),
    lifecycleStatus: v.optional(
      v.union(v.literal("active"), v.literal("archived")),
    ),
    lifecycleGeneration: v.optional(v.number()),
    ownerConnectedAppGeneration: v.optional(v.number()),
    builderKnowledgeSetupPending: v.optional(v.boolean()),
    pendingLaunchMonthlyCents: v.optional(v.number()),
    launchListingRequested: v.optional(v.boolean()),
    builderKnowledgeBuildStage: v.optional(
      v.union(v.literal("architecture"), v.literal("content")),
    ),
    builderKnowledgeBuildLeaseToken: v.optional(v.string()),
    builderKnowledgeBuildLeaseExpiresAt: v.optional(v.number()),
    oneLiner: v.optional(v.string()),
    about: v.optional(v.string()),
    externalFunnelUrl: v.optional(v.string()),
    externalFunnelActive: v.optional(v.boolean()),
    avatarUrl: v.optional(v.string()),
    avatarStorageId: v.optional(v.id("_storage")),
    avatarFocusX: v.optional(v.number()),
    avatarFocusY: v.optional(v.number()),
    avatarZoom: v.optional(v.number()),
    bannerUrl: v.optional(v.string()),
    bannerStorageId: v.optional(v.id("_storage")),
    bannerFocusX: v.optional(v.number()),
    bannerFocusY: v.optional(v.number()),
    bannerZoom: v.optional(v.number()),
    brandingRevision: v.optional(v.number()),
    settingsRevision: v.optional(v.number()),
    visibility: v.union(v.literal("published"), v.literal("unlisted")),
    // Where members spend time, the owner's switch: Polynet's app (absent) or
    // the community's own deployed site. Joining and the public page are the
    // site's either way (communityMemberExperience).
    memberExperience: v.optional(v.union(v.literal("app"), v.literal("site"))),
    inferenceFundingPolicy: v.literal("managed_required"),
    entryPolicy: v.union(
      v.literal("open"),
      v.literal("approval"),
      v.literal("paid_subscription"),
    ),
    activeFunnelSlot: v.optional(
      v.union(
        v.literal("default"),
        v.literal("custom_1"),
        v.literal("custom_2"),
      ),
    ),
    activeMemberCount: v.optional(v.number()),
    // Set once communityMemberSearch contains all active members of this community.
    memberSearchIndexedAt: v.optional(v.number()),
    memberSearchBackfillStartedAt: v.optional(v.number()),
    // Set once communityDailyAnalytics contains historical visit/join/member counts.
    analyticsRollupIndexedAt: v.optional(v.number()),
    analyticsRollupBackfillStartedAt: v.optional(v.number()),
    analyticsRollupBackfillCutoffMs: v.optional(v.number()),
    // Pre-computed Discover card activity stats, refreshed on a 15-minute cron.
    discoverLastActiveAt: v.optional(v.number()),
    discoverPosts7dCount: v.optional(v.number()),
    discoverActivityComputedAt: v.optional(v.number()),
    // Durable activity marker for bounded memory metabolism. The revision is
    // incremented with each new canonical outcome; settlement clears pending
    // only when no newer outcome arrived during the sweep.
    memoryMetabolismPending: v.optional(v.boolean()),
    memoryMetabolismRevision: v.optional(v.number()),
    memoryMetabolismSettledRevision: v.optional(v.number()),
    memoryMetabolismRequestedAt: v.optional(v.number()),
    // The host's house rules for members' own AIs (rules.md; convex/communityAiRules.ts).
    aiHouseRules: v.optional(v.string()),
    // Set when the host has turned off posting through members' own AIs.
    // They still read. Unset means allowed.
    aiPostingOff: v.optional(v.boolean()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_owner", ["ownerId"])
    .index("by_owner_createdAt", ["ownerId", "createdAt"])
    .index("by_slug", ["slug"])
    .index("by_memoryMetabolismPending_requestedAt", [
      "memoryMetabolismPending",
      "memoryMetabolismRequestedAt",
    ])
    .index("by_visibility_updatedAt", ["visibility", "updatedAt"]),

  // Historical addresses stay with their community, including while archived.
  communityAddressAliases: defineTable({
    communityId: v.id("communities"),
    slug: v.string(),
    createdAt: v.number(),
  }).index("by_slug", ["slug"]),

  // One channel model for shared and invite-only rooms; General stays shared.
  communityChannels: defineTable({
    communityId: v.id("communities"),
    systemRole: v.optional(v.literal("general")),
    slug: v.string(),
    name: v.string(),
    normalizedName: v.optional(v.string()),
    accessMode: channelAccessModeValidator,
    postingPolicy: channelPostingPolicyValidator,
    replyPolicy: v.optional(channelReplyPolicyValidator),
    status: v.union(v.literal("active"), v.literal("archived")),
    position: v.number(),
    pinnedRootId: v.optional(v.id("communityInteractionRoots")),
    // A line about the channel, next to its name (design v1's "Share what worked").
    description: v.optional(v.string()),
    createdByUserId: v.optional(v.id("users")),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_community_slug", ["communityId", "slug"])
    .index("by_community_status_normalizedName", ["communityId", "status", "normalizedName"])
    .index("by_community_systemRole", ["communityId", "systemRole"])
    .index("by_community_status_position", ["communityId", "status", "position"])
    .index("by_community_access_status_position", ["communityId", "accessMode", "status", "position"]),

  // Manager-owned grants, unique per channel/principal. Human grants bind to
  // the current community-membership activation; rejoining requires reinviting.
  // Pods (docs/specs/pods-v0.md): a pod is an invite-only room plus this
  // record of what it is for. A room with no record is a hidden pod.
  communityPods: defineTable({
    communityId: v.id("communities"),
    channelId: v.id("communityChannels"),
    purpose: v.string(),
    // Listed: members see it from outside and can ask to join. Missing means
    // hidden (every private room from before pods).
    visibility: v.optional(v.union(v.literal("listed"), v.literal("hidden"))),
    // No limit when missing.
    seats: v.optional(v.number()),
    // Members the builder made hosts of this pod (builders and admins always are).
    hostUserIds: v.optional(v.array(v.id("users"))),
    // "What you get": up to four short lines on the pod's outside page.
    whatYouGet: v.optional(v.array(v.string())),
    // The outside page's sales words (a few short paragraphs) and its cover,
    // with the cover's focus point (0 to 1).
    aboutMd: v.optional(v.string()),
    bannerStorageId: v.optional(v.id("_storage")),
    bannerFocusX: v.optional(v.number()),
    bannerFocusY: v.optional(v.number()),
    bannerZoom: v.optional(v.number()),
    // Paid pods (slice 2b): the monthly price charged on top of membership.
    // Missing means not paid. The Stripe product and price on the builder's
    // account are made on first checkout; a new amount clears the price, so
    // existing members keep theirs (their subscriptions carry it).
    priceAmountBaseUnits: v.optional(v.number()),
    priceCurrency: v.optional(v.string()),
    providerAccountId: v.optional(v.string()),
    providerProductId: v.optional(v.string()),
    providerPriceId: v.optional(v.string()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_community_channel", ["communityId", "channelId"])
    .index("by_providerAccountId", ["providerAccountId"]),
  // A member's payment for a paid pod: one row per checkout, which becomes the
  // subscription once Stripe confirms it. Kept apart from communitySubscriptions
  // (one per membership). While it grants, the member is on the pod's list.
  communityPodPayments: defineTable({
    communityId: v.id("communities"),
    channelId: v.id("communityChannels"),
    userId: v.id("users"),
    status: v.union(
      v.literal("pending"),
      v.literal("active"),
      v.literal("past_due"),
      v.literal("cancel_at_period_end"),
      v.literal("ended"),
      v.literal("expired"),
    ),
    amountBaseUnits: v.number(),
    currency: v.string(),
    providerAccountId: v.string(),
    providerPriceId: v.string(),
    providerCheckoutSessionId: v.optional(v.string()),
    checkoutUrl: v.optional(v.string()),
    checkoutExpiresAt: v.number(),
    providerCustomerId: v.optional(v.string()),
    providerSubscriptionId: v.optional(v.string()),
    currentPeriodEndAt: v.optional(v.number()),
    // Stripe can stop renewal while the current invoice is still past due.
    cancelAtPeriodEnd: v.optional(v.boolean()),
    // When this payment put the member on the pod's list (so ending it takes
    // them off, and a host's own grant is never touched).
    grantedAt: v.optional(v.number()),
    // Paid but never let in (or a second payment for the same pod): a full
    // refund is owed. Kept until Stripe has refunded, whatever the status.
    refundDue: v.optional(v.boolean()),
    // Ended because the pod became unreachable; Stripe subscription cancel
    // is retried by the hourly sweep until confirmed.
    cancelDue: v.optional(v.boolean()),
    lastProviderEventAt: v.optional(v.number()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_channel_user", ["channelId", "userId"])
    .index("by_channel_status", ["channelId", "status"])
    .index("by_user", ["userId"])
    .index("by_provider_subscription", ["providerAccountId", "providerSubscriptionId"])
    .index("by_status", ["status"])
    .index("by_refundDue", ["refundDue"])
    .index("by_cancelDue", ["cancelDue"])
    .index("by_community", ["communityId"]),
  // Asking to join a listed pod: the pod's hosts approve or decline; a full
  // pod puts the request on its waitlist.
  communityPodRequests: defineTable({
    communityId: v.id("communities"),
    channelId: v.id("communityChannels"),
    userId: v.id("users"),
    status: v.union(v.literal("pending"), v.literal("waitlist"), v.literal("approved"), v.literal("declined")),
    decidedByUserId: v.optional(v.id("users")),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_channel_user", ["channelId", "userId"])
    .index("by_channel_status", ["channelId", "status"]),

  communityChannelParticipants: defineTable({
    communityId: v.id("communities"),
    channelId: v.id("communityChannels"),
    principalKey: v.string(),
    membershipId: v.optional(v.id("communityMemberships")),
    membershipActivationSequence: v.optional(v.number()),
    status: v.union(v.literal("active"), v.literal("revoked")),
    // Why a member's seat is open: a host added them, they pay for the pod, or
    // their plan includes it. Open while any reason holds; each part of the
    // system adds or removes only its own. Missing on an open seat from before
    // reasons: the host's.
    reasons: v.optional(v.array(v.union(v.literal("host"), v.literal("paid"), v.literal("plan")))),
    createdByUserId: v.id("users"),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_channel_principal", ["channelId", "principalKey"])
    .index("by_channel_status", ["channelId", "status"])
    .index("by_community_principal_status", ["communityId", "principalKey", "status"]),

  // Denormalized active-member search index for instant `@` mention autocomplete
  // and author lookup at 10k+ member scale (convex/communityMemberSearch.ts).
  communityMemberSearch: defineTable({
    communityId: v.id("communities"),
    userId: v.id("users"),
    role: v.string(),
    displayName: v.string(),
    handle: v.optional(v.string()),
    searchText: v.string(),
    active: v.boolean(),
    updatedAt: v.number(),
  })
    .index("by_community_user", ["communityId", "userId"])
    .index("by_user", ["userId"])
    .index("by_community_active_updatedAt", ["communityId", "active", "updatedAt"])
    .searchIndex("search_members", {
      searchField: "searchText",
      filterFields: ["communityId", "active"],
    }),

  communityMemberships: defineTable({
    communityId: v.id("communities"),
    userId: v.id("users"),
    role: v.union(v.literal("admin"), v.literal("moderator"), v.literal("member")),
    accessSource: v.optional(
      v.union(
        v.literal("free_grant"),
        v.literal("manual_grant"),
        v.literal("paid_subscription"),
        // One door: let in by a sale the builder's app made and reported.
        v.literal("app_grant"),
      ),
    ),
    pricePointId: v.optional(v.id("communityPricePoints")),
    // See CommunityMembershipState in communityCore.
    state: v.union(
      v.literal("active"),
      v.literal("left"),
      v.literal("removed"),
      v.literal("lapsed"),
      v.literal("payment_hold"),
    ),
    activationSequence: v.optional(v.number()),
    connectedAppGeneration: v.optional(v.number()),
    activatedAt: v.optional(v.number()),
    // Starts on first admission. Absent on pre-instrumentation memberships.
    // A welcome or an idle presence lease never creates a visit.
    webVisits: v.optional(v.object({
      firstAt: v.optional(v.number()),
      day7At: v.optional(v.number()),
      week4At: v.optional(v.number()),
    })),
    // History only: when and why a membership last ended. Never decides access.
    revokedAt: v.optional(v.number()),
    revokedReason: v.optional(v.string()),
    // First-touch acquisition & Distribution Engineer origin stamped for this community membership.
    attributionAnonymousId: v.optional(v.string()),
    attributionClickId: v.optional(v.string()),
    attributionUtmSource: v.optional(v.string()),
    attributionUtmMedium: v.optional(v.string()),
    attributionUtmCampaign: v.optional(v.string()),
    attributionUtmContent: v.optional(v.string()),
    attributionReferrerHost: v.optional(v.string()),
    attributionReferralCode: v.optional(v.string()),
    attributedAt: v.optional(v.number()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_user", ["userId"])
    .index("by_user_createdAt", ["userId", "createdAt"])
    .index("by_community", ["communityId"])
    .index("by_community_user", ["communityId", "userId"])
    .index("by_community_createdAt", ["communityId", "createdAt"])
    .index("by_community_state_createdAt", ["communityId", "state", "createdAt"])
    .index("by_community_pricePoint", ["communityId", "pricePointId"])
    // Who holds a role (the community card names its admins and moderators).
    .index("by_community_role_state", ["communityId", "role", "state"]),



  // The founder's daily brief (docs/specs/proactive-community-agent-v0.md, slice A).
  // Home's "since you were last here" (docs/specs/community-agent-gateway-v0.md):
  // when this person last opened Home here, kept per account.
  communityMemberVisits: defineTable({
    communityId: v.id("communities"),
    userId: v.id("users"),
    // The visit before this one; "since you were last here" means since this.
    previousVisitAt: v.optional(v.number()),
    currentVisitAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_community_user", ["communityId", "userId"]),
  // Owner moments (docs/specs/community-agent-gateway-v0.md): which milestone
  // or problem card the owner was shown on Home, and when it was dismissed.
  communityOwnerMoments: defineTable({
    communityId: v.id("communities"),
    key: v.string(),
    shownAt: v.number(),
    dismissedAt: v.optional(v.number()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_community_key", ["communityId", "key"]),
  userGuideSettings: defineTable({
    userId: v.id("users"),
    soulMd: v.optional(v.string()),
    soulUpdatedAt: v.optional(v.number()),
    allowPostWithoutAsking: v.optional(v.boolean()),
    allowMessageWithoutAsking: v.optional(v.boolean()),
    coachMuted: v.optional(v.boolean()),
    createdAt: v.number(),
    updatedAt: v.number(),
  }).index("by_user", ["userId"]),

  communityFounderBriefSettings: defineTable({
    communityId: v.id("communities"),
    enabled: v.boolean(),
    emailEnabled: v.optional(v.boolean()),
    localHour: v.number(),
    timeZone: v.string(),
    timeZoneSource: v.optional(v.union(v.literal("default"), v.literal("explicit"))),
    nextDueAt: v.number(),
    updatedByUserId: v.id("users"),
    createdAt: v.number(),
    updatedAt: v.number(),
  }).index("by_community", ["communityId"])
    .index("by_enabled_nextDueAt", ["enabled", "nextDueAt"]),

  communityFounderBriefs: defineTable({
    communityId: v.id("communities"),
    ownerUserId: v.id("users"),
    briefDate: v.string(),
    status: v.union(v.literal("running"), v.literal("sent"), v.literal("failed")),
    windowStartMs: v.number(),
    windowEndMs: v.number(),
    leaseExpiresAt: v.number(),
    attempts: v.number(),
    writer: v.optional(v.union(v.literal("model"), v.literal("deterministic"))),
    stats: v.optional(v.record(v.string(), v.number())),
    threadMessageKey: v.optional(v.string()),
    // Saved before delivery starts: a retry re-sends exactly this, to the same thread.
    delivery: v.optional(v.object({
      threadId: v.string(),
      markdown: v.string(),
      emailPayload: v.any(),
      communityLifecycleGeneration: v.number(),
      writer: v.union(v.literal("model"), v.literal("deterministic")),
    })),
    errorCode: v.optional(v.string()),
    createdAt: v.number(),
    updatedAt: v.number(),
    sentAt: v.optional(v.number()),
  }).index("by_community_date", ["communityId", "briefDate"])
    .index("by_community_status_windowEnd", ["communityId", "status", "windowEndMs"]),






  communityPresence: defineTable({
    communityId: v.id("communities"),
    userId: v.id("users"),
    lastSeenAt: v.number(),
    // Additive rolling lease: active clients populate this on their next
    // server-authorized heartbeat; historical lastSeenAt rows remain valid data.
    activeUntil: v.optional(v.number()),
    // Timestamp of the member's first real live heartbeat (distinguishes a
    // delayed first visit from an earlier join-time baseline row).
    firstLiveAt: v.optional(v.number()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_community_lastSeenAt", ["communityId", "lastSeenAt"])
    .index("by_community_activeUntil", ["communityId", "activeUntil"])
    .index("by_community_user", ["communityId", "userId"])
    .index("by_user", ["userId"])
    .index("by_user_activeUntil", ["userId", "activeUntil"]),

  communityJoinRequests: defineTable({
    communityId: v.id("communities"),
    userId: v.id("users"),
    // Code writes pending and denied; approved and canceled are old rows that
    // readers skip (an approved request becomes a membership and is deleted).
    status: v.union(v.literal("pending"), v.literal("denied"), v.literal("approved"), v.literal("canceled")),
    message: v.optional(v.string()),
    deniedAt: v.optional(v.number()),
    reapplyAt: v.optional(v.number()),
    attributionAnonymousId: v.optional(v.string()),
    attributionClickId: v.optional(v.string()),
    attributionUtmSource: v.optional(v.string()),
    attributionUtmMedium: v.optional(v.string()),
    attributionUtmCampaign: v.optional(v.string()),
    attributionUtmContent: v.optional(v.string()),
    attributionReferrerHost: v.optional(v.string()),
    attributionReferralCode: v.optional(v.string()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_user", ["userId"])
    .index("by_community", ["communityId"])
    .index("by_community_user", ["communityId", "userId"])
    .index("by_community_status_createdAt", ["communityId", "status", "createdAt"]),

  communityBlocks: defineTable({
    communityId: v.id("communities"),
    userId: v.id("users"),
    createdByUserId: v.id("users"),
    reason: v.optional(v.string()),
    liftedAt: v.optional(v.number()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_user", ["userId"])
    .index("by_community", ["communityId"])
    .index("by_community_user", ["communityId", "userId"])
    .index("by_community_liftedAt", ["communityId", "liftedAt"]),

  // Pre-computed host Members view counts for large communities (500+ members),
  // refreshed asynchronously in paginated batches when marked stale.
  communityMemberViewCounts: defineTable({
    communityId: v.id("communities"),
    counts: v.object({
      everyone: v.number(),
      on_hold: v.number(),
      cancelling: v.number(),
      know_little: v.number(),
      past: v.number(),
    }),
    withAccess: v.number(),
    prices: v.array(
      v.object({
        price_point_id: v.string(),
        label: v.string(),
        count: v.number(),
        current: v.boolean(),
      }),
    ),
    computedAt: v.number(),
    staleAt: v.optional(v.number()),
    recomputingStartedAt: v.optional(v.number()),
    dirtyWhileRecomputing: v.optional(v.boolean()),
  })
    .index("by_community", ["communityId"])
    .index("by_staleAt", ["staleAt"]),

  // Daily community analytics rollups (communityAnalyticsRollups.ts): compact
  // UTC-day totals updated incrementally on visits, join starts, activations,
  // and billing recomputes so Analytics reads 7-365 rows instead of raw history.
  communityDailyAnalytics: defineTable({
    communityId: v.id("communities"),
    dayKey: v.string(),
    dayStartMs: v.number(),
    visits: v.number(),
    joinStarts: v.number(),
    newMembers: v.number(),
    mrrBaseUnits: v.optional(v.number()),
    hasMrrSnapshot: v.optional(v.boolean()),
    updatedAt: v.number(),
  })
    .index("by_community_dayKey", ["communityId", "dayKey"])
    .index("by_community_dayStartMs", ["communityId", "dayStartMs"])
    .index("by_community_hasMrr_dayStartMs", ["communityId", "hasMrrSnapshot", "dayStartMs"]),

  // Live billing and plan breakdown summary per community (communityAnalyticsRollups.ts),
  // refreshed asynchronously in bounded batches when marked stale.
  communityBillingSummary: defineTable({
    communityId: v.id("communities"),
    mrrBaseUnits: v.number(),
    currency: v.optional(v.string()),
    currencyDecimals: v.optional(v.number()),
    mixedCurrency: v.boolean(),
    externalAppMrrBaseUnits: v.optional(v.number()),
    externalAppCurrency: v.optional(v.string()),
    externalAppCurrencyDecimals: v.optional(v.number()),
    externalAppMixedCurrency: v.optional(v.boolean()),
    activePaidMembers: v.number(),
    paidUserCount: v.number(),
    plans: v.array(
      v.object({
        key: v.string(),
        name: v.string(),
        members: v.number(),
        mrr_base_units: v.union(v.number(), v.null()),
      }),
    ),
    computedAt: v.number(),
    staleAt: v.optional(v.number()),
    recomputingStartedAt: v.optional(v.number()),
    dirtyWhileRecomputing: v.optional(v.boolean()),
  })
    .index("by_community", ["communityId"])
    .index("by_staleAt", ["staleAt"]),

  // Pre-computed platform-wide operator overview totals refreshed in paginated
  // background batches so operator dashboards never scan every row on read.
  platformOperatorSummary: defineTable({
    key: v.string(),
    totals: v.any(),
    computedAt: v.number(),
  }).index("by_key", ["key"]),

  communityAnalyticsEvents: defineTable({
    communityId: v.id("communities"),
    eventType: v.union(v.literal("funnel_visit"), v.literal("funnel_join_started")),
    visitorKey: v.optional(v.string()),
    visitorKeyHash: v.optional(v.string()),
    userId: v.optional(v.id("users")),
    createdAt: v.number(),
  })
    .index("by_community_createdAt", ["communityId", "createdAt"])
    .index("by_community_event_createdAt", ["communityId", "eventType", "createdAt"])
    .index("by_community_visitor_hash_event", ["communityId", "visitorKeyHash", "eventType"])
    .index("by_community_visitor_event", ["communityId", "visitorKey", "eventType"]),

  platformBusinessVisits: defineTable({
    pathKind: v.union(v.literal("home"), v.literal("community_funnel")),
    scopeKey: v.string(),
    communityId: v.optional(v.id("communities")),
    visitorKeyHash: v.string(),
    userId: v.optional(v.id("users")),
    source: v.union(
      v.literal("direct"),
      v.literal("search"),
      v.literal("social"),
      v.literal("referral"),
      v.literal("unknown"),
    ),
    visitBucketStartAt: v.number(),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_createdAt", ["createdAt"])
    .index("by_path_createdAt", ["pathKind", "createdAt"])
    .index("by_scope_createdAt", ["scopeKey", "createdAt"])
    .index("by_visitor_hash_createdAt", ["visitorKeyHash", "createdAt"])
    .index("by_visitor_scope_bucket", ["visitorKeyHash", "pathKind", "scopeKey", "visitBucketStartAt"]),

  // A host's notes on a member (docs/design/members-invariants.md): only the
  // people who manage members read or write them; the member never sees them.
  communityMemberNotes: defineTable({
    communityId: v.id("communities"),
    subjectUserId: v.id("users"),
    authorUserId: v.id("users"),
    body: v.string(),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_community_subject_createdAt", ["communityId", "subjectUserId", "createdAt"]),

  // Member Journey Board configuration (docs/specs/proactive-community-agent-v0.md):
  // Ordered plain-English stages for the community, editable by owners/admins.
  communityJourneyConfig: defineTable({
    communityId: v.id("communities"),
    stages: v.array(
      v.object({
        key: v.string(),
        name: v.string(),
        goal: v.string(),
        position: v.number(),
        checkpoints: v.optional(
          v.array(
            v.object({
              key: v.string(),
              label: v.string(),
              kind: v.union(
                v.literal("first_post"),
                v.literal("regular_posts"),
                v.literal("first_lesson"),
                v.literal("shared_goal"),
                v.literal("custom"),
              ),
            }),
          ),
        ),
      }),
    ),
    autoAdvanceEnabled: v.optional(v.boolean()),
    updatedByUserId: v.id("users"),
    createdAt: v.number(),
    updatedAt: v.number(),
  }).index("by_community", ["communityId"]),

  // Per-community onboarding configuration (docs/specs/community-onboarding-v1.md):
  // Optional founder overrides on top of zero-setup automatic defaults.
  communityOnboardingConfig: defineTable({
    communityId: v.id("communities"),
    welcomeNote: v.optional(v.string()),
    // Plain-English brief telling Chief of Staff what to learn about new members
    // naturally during the Day-0 Welcome Chat (replaces intake forms).
    learningFocus: v.optional(v.string()),
    introChannelId: v.optional(v.id("communityChannels")),
    introPostEnabled: v.optional(v.boolean()),
    customQuestions: v.optional(
      v.array(
        v.object({
          key: v.string(),
          kind: v.string(),
          prompt: v.string(),
          chips: v.array(v.string()),
          optional: v.optional(v.boolean()),
        }),
      ),
    ),
    updatedByUserId: v.id("users"),
    createdAt: v.number(),
    updatedAt: v.number(),
  }).index("by_community", ["communityId"]),

  // Per-member onboarding state scoped to (communityId, userId, activationSequence)
  // so leaving and rejoining gets a fresh arrival without nagging active members.
  communityMemberOnboarding: defineTable({
    communityId: v.id("communities"),
    userId: v.id("users"),
    activationSequence: v.number(),
    status: v.union(
      v.literal("not_started"),
      v.literal("completed"),
      v.literal("skipped"),
      v.literal("dismissed"),
    ),
    dismissedAt: v.optional(v.number()),
    completedAt: v.optional(v.number()),
    introPostedAt: v.optional(v.number()),
    startingPlanSteps: v.optional(
      v.array(
        v.object({
          key: v.string(),
          kind: v.string(),
          title: v.string(),
          detail: v.string(),
          targetKind: v.string(),
          targetValue: v.optional(v.string()),
          completedAt: v.optional(v.number()),
        }),
      ),
    ),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_community_user", ["communityId", "userId"])
    .index("by_community_user_activation", [
      "communityId",
      "userId",
      "activationSequence",
    ]),

  // Member Journey Board card state per active member: current stage, optional
  // manual health status override, founder instruction read by the proactive
  // Chief of Staff on its next check-in, completed custom milestones, logged
  // member outcomes/wins, and strictly privacy-safe agent outcome note.
  communityMemberJourneyCards: defineTable({
    communityId: v.id("communities"),
    userId: v.id("users"),
    stageKey: v.string(),
    statusOverride: v.optional(
      v.union(
        v.literal("on_track"),
        v.literal("stuck"),
        v.literal("needs_you"),
        v.literal("quiet"),
        v.literal("done"),
      ),
    ),
    founderInstruction: v.optional(v.string()),
    founderInstructionUpdatedAt: v.optional(v.number()),
    completedMilestones: v.optional(
      v.array(
        v.object({
          key: v.string(),
          label: v.optional(v.string()),
          completedAt: v.number(),
          source: v.union(
            v.literal("founder"),
            v.literal("app"),
            v.literal("mcp"),
            v.literal("agent"),
          ),
        }),
      ),
    ),
    outcomes: v.optional(
      v.array(
        v.object({
          id: v.string(),
          text: v.string(),
          at: v.number(),
          source: v.union(
            v.literal("founder"),
            v.literal("app"),
            v.literal("mcp"),
            v.literal("agent"),
          ),
        }),
      ),
    ),
    agentOutcomeNote: v.optional(v.string()),
    agentOutcomeAt: v.optional(v.number()),
    // Stage key for which the host dismissed a Chief of Staff "ready to advance"
    // proposal (or manually moved a member back to), so Home never nags twice.
    dismissedAdvanceForStageKey: v.optional(v.string()),
    // Most recent verified connected-app activity timestamp (milestone, win,
    // or daily active ping via POST /apps/v1/milestones). Pure active pings
    // are deduplicated to at most one write per UTC day.
    lastAppActivityAt: v.optional(v.number()),
    // Bounded ring buffer of recent idempotency keys from POST /apps/v1/milestones
    // so retries never double-count milestones or wins.
    appEventKeys: v.optional(v.array(v.string())),
    updatedByUserId: v.optional(v.id("users")),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_community_user", ["communityId", "userId"])
    .index("by_community_stage", ["communityId", "stageKey"]),

  communityPricePoints: defineTable({
    communityId: v.id("communities"),
    billingPeriod: v.string(),
    name: v.string(),
    description: v.optional(v.string()),
    amountBaseUnits: v.number(),
    currency: v.string(),
    currencyDecimals: v.number(),
    // One door (docs/specs/builder-modalities-v0.md): the tier this price sells.
    // Missing means the community's base membership price, the one Settings
    // edits and the doorstep shows. Every reader of "the" price reads only
    // those; a tier's prices are read only through communityTiers.
    tierKey: v.optional(v.string()),
    isCurrent: v.boolean(),
    archivedAt: v.optional(v.number()),
    providerAccountId: v.optional(v.string()),
    providerPriceId: v.optional(v.string()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_community", ["communityId"])
    .index("by_provider_price", ["providerPriceId"])
    .index("by_community_billingPeriod", ["communityId", "billingPeriod"])
    .index("by_community_current", ["communityId", "isCurrent"])
    .index("by_providerAccountId", ["providerAccountId"]),

  // Tiers (one door): levels of one membership, held one at a time, each
  // with the grants it gives (the names a connected app reads, never prices).
  // The base membership is the tier "member", here only once the builder has
  // named it or given it grants. A tier's price is a communityPricePoints row
  // with its key; changing the amount makes a new one (members keep theirs).
  communityTiers: defineTable({
    communityId: v.id("communities"),
    key: v.string(),
    name: v.string(),
    rank: v.number(),
    grants: v.array(v.string()),
    // External checkout is a permanent binding. There is no native price.
    externalAppId: v.optional(v.string()),
    externalSourceId: v.optional(v.id("communityBillingSources")),
    // The pods this plan includes: whoever holds the plan has a seat in each
    // (communityPlanPods.ts). Missing means none.
    podChannelIds: v.optional(v.array(v.id("communityChannels"))),
    // No new joins; members on it keep it, and its grants.
    archivedAt: v.optional(v.number()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_community_key", ["communityId", "key"]),

  // One read-only upstream offer per external plan. Credentials never leave the backend.
  communityBillingSources: defineTable({
    communityId: v.id("communities"), ownerId: v.id("users"),
    provider: v.union(v.literal("stripe"), v.literal("whop")),
    offer: v.string(), seller: v.string(), tierKey: v.string(),
    encryptedSecretHex: v.string(), secretIvHex: v.string(), secretVersion: v.number(),
    hasWebhook: v.boolean(), revision: v.number(), nextAt: v.number(),
    scanRevision: v.optional(v.number()), cursor: v.optional(v.string()),
    sweeping: v.optional(v.boolean()), refreshAgain: v.optional(v.boolean()),
    lastSuccessAt: v.optional(v.number()), lastErrorAt: v.optional(v.number()),
    lastHookAt: v.optional(v.number()), disconnectedAt: v.optional(v.number()),
  }).index("by_offer", ["communityId", "provider", "offer"])
    .index("by_due", ["nextAt"]),

  // An app approval only permits opening checkout. It grants no membership.
  communityCheckoutApprovals: defineTable({
    communityId: v.id("communities"),
    appId: v.string(),
    buyerHash: v.string(),
    pricePointId: v.id("communityPricePoints"),
    expiresAt: v.number(),
    sessionId: v.optional(v.string()),
  }).index("by_buyer", ["communityId", "buyerHash"]),

  // Copying the setup prompt authorizes one installation by the SAME signed-in
  // manager in this community. The reference alone conveys no authority.
  connectedAppSetups: defineTable({
    communityId: v.id("communities"),
    userId: v.id("users"),
    requestId: v.string(),
    expiresAt: v.number(),
  }).index("by_manager", ["communityId", "userId"]).index("by_expiry", ["expiresAt"]),
  // Connected apps (one door, connectedApps.ts): a builder's own app,
  // registered with their community. Its secret is kept only as a hash.
  connectedApps: defineTable({
    officialMac: v.optional(v.literal(true)),
    clientKind: connectedAppClientKind,
    allowedOrigins: v.optional(v.array(v.string())),
    memberCursorKey: v.optional(v.string()),
    memberSessionGeneration: v.optional(v.number()),
    communityId: v.id("communities"),
    appId: v.string(),
    name: v.string(),
    secretHash: v.optional(v.string()),
    secretHint: v.string(),
    // Signs access.changed webhooks (Standard Webhooks); Polynet signs with it.
    signingSecret: v.optional(v.string()),
    webhookUrl: v.optional(v.string()),
    // Where members open the app: shown in the community's left column.
    appUrl: v.optional(v.string()),
    // Exact OAuth 2.1 callback URLs allowed for "Sign in with Polynet".
    redirectUrls: v.optional(v.array(v.string())),
    createdByUserId: v.id("users"),
    revokedAt: v.optional(v.number()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_community", ["communityId"])
    .index("by_appId", ["appId"])
    .index("by_community_active", ["communityId", "revokedAt"])
    .index("by_public_origin", ["clientKind", "revokedAt", "allowedOrigins"])
    .index("by_secretHash", ["secretHash"])
    .index("by_revokedAt", ["revokedAt"]),
  // Short-lived one-time OAuth 2.1 + PKCE authorization codes for connected apps
  // ("Sign in with Polynet", connectedApps.ts). Only the SHA-256 hash is stored.
  connectedAppAuthCodes: defineTable({
    // Posting always needs a fresh, seat-bound approval, even for four hours.
    // Read sync is chosen on the same consent screen, separately from posting.
    desktopPosting: v.optional(v.object({
      ...desktopSeat, renewable: v.boolean(), readSync: v.optional(v.boolean()),
      members: v.optional(v.boolean()), media: v.optional(v.boolean()),
    })),
    // A read-only sign-in that may also move this member's read positions.
    desktopReadSync: v.optional(v.object({
      ...desktopSeat, renewable: v.boolean(), members: v.optional(v.boolean()), media: v.optional(v.boolean()),
    })),
    // Read-only with the member directory, and no read sync.
    desktopMembers: v.optional(v.object({ ...desktopSeat, renewable: v.boolean(), media: v.optional(v.boolean()) })),
    // Read-only with attached files, and neither of the others.
    desktopMedia: v.optional(v.object({ ...desktopSeat, renewable: v.boolean() })),
    desktopGuide: v.optional(v.object(desktopSeat)),
    // A renewable code must still represent the same seat at exchange.
    desktopRenewal: v.optional(v.object(desktopSeat)),
    scopes: v.optional(v.array(connectedAppMemberScope)),
    appGeneration: v.optional(v.number()),
    memberGeneration: v.optional(v.number()),
    communityLifecycleGeneration: v.optional(v.number()),
    codeHash: v.string(),
    appId: v.string(),
    communityId: v.id("communities"),
    userId: v.id("users"),
    redirectUri: v.string(),
    codeChallenge: v.string(),
    codeChallengeMethod: v.literal("S256"),
    expiresAt: v.number(),
    usedAt: v.optional(v.number()),
    createdAt: v.number(),
  })
    .index("by_codeHash", ["codeHash"])
    .index("by_user_createdAt", ["userId", "createdAt"])
    .index("by_expiresAt", ["expiresAt"]),
  connectedAppMemberSessions: defineTable({
    // Non-secret identifier of this approval. Stable across credential rotation.
    desktopPostingId: v.optional(v.string()),
    // The separate approval to move this member's read positions. Also stable
    // across rotation, and present only when the member chose it at consent.
    desktopReadSyncId: v.optional(v.string()),
    // This approval disclosed the member directory and profiles. Sign-ins from
    // before it existed stay without it.
    desktopMembers: v.optional(v.literal(true)),
    // This approval disclosed attached files and, with posting, sending them,
    // reacting, and editing one's own words. Earlier ones stay without it.
    desktopMedia: v.optional(v.literal(true)),
    desktopGuide: v.optional(v.literal(true)),
    // Renewable desktop sessions have a fixed final expiry. Their current
    // bearer is still valid for at most four hours from its own issue time.
    desktopTokenIssuedAt: v.optional(v.number()),
    clientKind: connectedAppClientKind,
    appId: v.string(),
    communityId: v.id("communities"),
    userId: v.id("users"),
    pairwiseUserId: v.string(),
    tokenHash: v.string(),
    scopes: v.array(connectedAppMemberScope),
    appGeneration: v.number(),
    communityLifecycleGeneration: v.number(),
    memberGeneration: v.number(),
    membershipId: v.optional(v.id("communityMemberships")),
    membershipActivationSequence: v.optional(v.number()),
    ownerAtIssue: v.boolean(),
    redirectUri: v.string(),
    createdAt: v.number(),
    expiresAt: v.number(),
    revokedAt: v.optional(v.number()),
    revokedReason: v.optional(v.union(
      v.literal("logout"), v.literal("app_revoked"), v.literal("secret_rotated"),
      v.literal("access_ended"), v.literal("blocked"), v.literal("user_revoked"),
    )),
  })
    .index("by_tokenHash", ["tokenHash"])
    .index("by_user_desktop", ["userId", "revokedAt", "desktopTokenIssuedAt"])
    .index("by_app_user", ["appId", "userId"])
    .index("by_community_user", ["communityId", "userId"])
    .index("by_expiresAt", ["expiresAt"]),
  // Keep used hashes until the grant ends so reusing any one of them stops
  // renewal and the current bearer, even several rotations later.
  connectedAppDesktopRefreshTokens: defineTable({
    sessionId: v.id("connectedAppMemberSessions"),
    tokenHash: v.string(),
    expiresAt: v.number(),
    usedAt: v.optional(v.number()),
  })
    .index("by_tokenHash", ["tokenHash"])
    .index("by_expiresAt", ["expiresAt"]),
  // PolyNet for Mac's Inbox (macInbox.ts): a person's own approval for one Mac,
  // never a community's. These rows have no community or app on purpose, so a
  // manager cannot see or end them. Only hashes of credentials are stored.
  macInboxAuthCodes: defineTable({
    codeHash: v.string(),
    userId: v.id("users"),
    codeChallenge: v.string(),
    renewable: v.boolean(),
    canStart: v.optional(v.literal(true)),
    expiresAt: v.number(),
    usedAt: v.optional(v.number()),
    createdAt: v.number(),
  })
    .index("by_codeHash", ["codeHash"])
    .index("by_user_createdAt", ["userId", "createdAt"])
    .index("by_expiresAt", ["expiresAt"]),
  macInboxGrants: defineTable({
    userId: v.id("users"),
    // Names this approval to the Mac. Not a credential; stable across rotation.
    approvalId: v.string(),
    renewable: v.boolean(),
    // This approval disclosed first messages. Absent: replies only.
    canStart: v.optional(v.literal(true)),
    // Only the access token issued at this moment is current.
    accessIssuedAt: v.number(),
    createdAt: v.number(),
    expiresAt: v.number(),
    revokedAt: v.optional(v.number()),
    revokedReason: v.optional(v.union(
      v.literal("signed_out"), v.literal("user_revoked"), v.literal("refresh_reused"), v.literal("account_unavailable"),
    )),
  })
    .index("by_user_active", ["userId", "revokedAt", "expiresAt"])
    .index("by_expiresAt", ["expiresAt"]),
  // Every credential is kept until its grant ends: a spent refresh token used
  // again ends the grant, and an old access token can be told to renew.
  macInboxTokens: defineTable({
    grantId: v.id("macInboxGrants"),
    kind: v.union(v.literal("access"), v.literal("refresh")),
    tokenHash: v.string(),
    issuedAt: v.number(),
    usedAt: v.optional(v.number()),
    grantExpiresAt: v.number(),
  })
    .index("by_tokenHash", ["tokenHash"])
    .index("by_grantExpiresAt", ["grantExpiresAt"]),
  connectedAppGuideTurns: defineTable({
    desktopGuide: v.optional(v.literal(true)),
    appId: v.string(), userId: v.id("users"), communityId: v.id("communities"),
    sessionId: v.id("connectedAppMemberSessions"), threadId: v.id("threads"),
    characterSlug: v.optional(v.string()),
    characterId: v.optional(v.id("communityCharacters")),
    turnId: v.string(), runId: v.string(), text: v.string(),
    surface: v.optional(v.string()),
    status: v.union(v.literal("queued"), v.literal("running"), v.literal("waiting_for_approval"),
      v.literal("completed"), v.literal("failed"), v.literal("cancelled")),
    questionId: v.optional(v.id("communityGuideQuestions")),
    assistantId: v.optional(v.id("cloudMessages")),
    ticketHash: v.optional(v.string()), ticketExpiresAt: v.optional(v.number()),
    executionHash: v.optional(v.string()), executionExpiresAt: v.optional(v.number()), executionReceiptKey: v.optional(v.string()),
    errorCode: v.optional(v.string()), createdAt: v.number(), updatedAt: v.number(),
  })
    .index("by_execution_expiry", ["executionExpiresAt"])
    .index("by_app_user_turn", ["appId", "userId", "turnId"])
    .index("by_app_user_community_status", ["appId", "userId", "communityId", "status"])
    .index("by_run", ["runId"])
    .index("by_thread_createdAt", ["threadId", "createdAt"])
    .index("by_status_updatedAt", ["status", "updatedAt"]),

  // Community-owned agentic characters (Slice 2.1). Each character is a
  // community-configured persona of the community's single agent identity,
  // sharing its funding/quota allowance and member-only tool ceiling.
  communityCharacters: defineTable({
    communityId: v.id("communities"),
    slug: v.string(),
    name: v.string(),
    role: v.string(),
    bio: v.optional(v.string()),
    instructions: v.string(),
    avatarUrl: v.optional(v.string()),
    location: v.optional(v.string()),
    active: v.boolean(),
    position: v.number(),
    createdByUserId: v.id("users"),
    updatedByUserId: v.id("users"),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_community", ["communityId", "position"])
    .index("by_community_active_position", ["communityId", "active", "position"])
    .index("by_community_slug", ["communityId", "slug"]),

  // Single-use participant links. Only a digest crosses the storage boundary.
  connectedAppCallHandoffs: defineTable({
    tokenHash: v.string(),
    appId: v.string(),
    sessionId: v.id("connectedAppMemberSessions"),
    communityId: v.id("communities"),
    userId: v.id("users"),
    eventId: v.id("communityEvents"),
    occurrenceStartsAtMs: v.number(),
    receiptKey: v.optional(v.string()),
    createdAt: v.number(),
    expiresAt: v.number(),
    redeemedAt: v.optional(v.number()),
  })
    .index("by_tokenHash", ["tokenHash"])
    .index("by_expiresAt", ["expiresAt"])
    .index("by_session_event", ["sessionId", "eventId", "receiptKey", "redeemedAt"]),
  // Pairwise Sign-in-with-Polynet user IDs (pusr_...) mapped back to users
  // for server-to-server connected-app calls (e.g. POST /apps/v1/milestones).
  // Scoped strictly to (appId, pairwiseUserId) so apps stay isolated.
  connectedAppUserIdentities: defineTable({
    appId: v.string(),
    communityId: v.id("communities"),
    pairwiseUserId: v.string(),
    userId: v.id("users"),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_app_pairwiseUserId", ["appId", "pairwiseUserId"])
    .index("by_app_user", ["appId", "userId"]),
  // Sales a connected app made through its own checkout and reported
  // (communityAppSales.ts): its latest word per email. No fee. userId is set
  // once an account with that verified email exists.
  communityAppGrants: defineTable({
    // Provider purchases use a disjoint source namespace and a stable purchase ID.
    sourceSeenRevision: v.optional(v.number()), sourceBuyer: v.optional(v.string()),
    appId: v.string(),
    communityId: v.id("communities"),
    email: v.string(),
    userId: v.optional(v.id("users")),
    tierKey: v.string(),
    active: v.boolean(),
    externalRef: v.optional(v.string()),
    externalEventAtMs: v.optional(v.number()),
    // Optional first-touch acquisition & DE origin reported with an outside-Stripe sale.
    attributionAnonymousId: v.optional(v.string()),
    attributionClickId: v.optional(v.string()),
    attributionUtmSource: v.optional(v.string()),
    attributionUtmMedium: v.optional(v.string()),
    attributionUtmCampaign: v.optional(v.string()),
    attributionUtmContent: v.optional(v.string()),
    attributionReferrerHost: v.optional(v.string()),
    attributionReferralCode: v.optional(v.string()),
    // Optional founder-reported outside-app billing for Member Records & Analytics LTV
    // (never touches Polynet payouts/fees or Chief of Staff verified saved revenue).
    amountBaseUnits: v.optional(v.number()),
    currency: v.optional(v.string()),
    currencyDecimals: v.optional(v.number()),
    billingInterval: v.optional(v.union(v.literal("monthly"), v.literal("annual"), v.literal("one_time"))),
    startedAt: v.optional(v.number()),
    endedAt: v.optional(v.number()),
    revenueHistory: v.optional(
      v.array(
        v.object({
          amountBaseUnits: v.number(),
          currency: v.string(),
          currencyDecimals: v.optional(v.number()),
          billingInterval: v.union(v.literal("monthly"), v.literal("annual"), v.literal("one_time")),
          startedAt: v.number(),
          endedAt: v.number(),
        }),
      ),
    ),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_purchase", ["appId", "externalRef"])
    .index("by_source_seen", ["appId", "active", "sourceSeenRevision"])
    .index("by_app_email", ["appId", "email"])
    .index("by_community_user", ["communityId", "userId"])
    .index("by_community_active_user", ["communityId", "active", "userId"])
    .index("by_email_unattached", ["email", "userId", "active"])
    .index("by_email", ["email"]),
  // Signed Standard Webhooks deliveries to connected apps (`access.changed` and
  // universal `member.*` outcome events), retried until delivered.
  connectedAppDeliveries: defineTable({
    appId: v.string(),
    communityId: v.id("communities"),
    eventId: v.string(),
    type: v.union(
      v.literal("access.changed"),
      v.literal("member.joined"),
      v.literal("member.activated"),
      v.literal("member.retained_30d"),
      v.literal("member.retained_90d"),
      v.literal("member.saved"),
      v.literal("member.churned"),
    ),
    email: v.string(),
    // Optional full JSON body for structured outcome events (`access.changed` omits it
    // and delivers the original `{ type, data: { email }, occurred_at }` shape).
    payloadJson: v.optional(v.string()),
    // Optional per-app idempotency key so outcome milestones fire at most once per cycle.
    dedupeKey: v.optional(v.string()),
    status: v.union(v.literal("pending"), v.literal("delivered"), v.literal("failed")),
    attempts: v.number(),
    nextAttemptAt: v.number(),
    lastError: v.optional(v.string()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_app_status", ["appId", "status"])
    .index("by_app_dedupeKey", ["appId", "dedupeKey"]),

  communitySubscriptions: defineTable({
    communityId: v.id("communities"),
    userId: v.id("users"),
    membershipId: v.id("communityMemberships"),
    pricePointId: v.id("communityPricePoints"),
    source: v.optional(v.union(v.literal("stripe"), v.literal("external_sync"))),
    // See communitySubscriptionLifecycle: the only writer of status,
    // cancelAtPeriodEnd and endedAt. Stripe's "canceled" is stored as ended.
    status: v.union(
      v.literal("active"),
      v.literal("past_due"),
      v.literal("cancel_at_period_end"),
      v.literal("ended"),
    ),
    providerSubscriptionId: v.optional(v.string()),
    providerAccountId: v.optional(v.string()),
    providerCustomerId: v.optional(v.string()),
    currentPeriodStartAt: v.optional(v.number()),
    currentPeriodEndAt: v.optional(v.number()),
    cancelAtPeriodEnd: v.boolean(),
    // When the member left (asked to stop renewing). Until Stripe confirms the
    // cancellation, Polynet keeps asking; a renewal Stripe reports after this
    // time is re-cancelled instead of reopening billing.
    cancelRequestedAt: v.optional(v.number()),
    // Distinguish a local request from a provider-confirmed stop.
    cancelRequestState: v.optional(v.union(v.literal("pending"), v.literal("confirmed"), v.literal("failed"))),
    // Latest Stripe subscription timestamp (risk events have their own clock) so older
    // out-of-order webhooks cannot overwrite newer states or reopen ended rows.
    lastProviderEventCreatedAt: v.optional(v.number()),
    // True only when Stripe terminally canceled/deleted the subscription (as
    // opposed to recoverable provider states like paused/unpaid).
    providerCanceled: v.optional(v.boolean()),
    // Tracks refund/dispute payment holds so delayed or duplicate invoice.paid
    // events from the refunded charge cannot lift the hold.
    riskAccessState: v.optional(v.union(v.literal("clear"), v.literal("revoked"))),
    riskStateChangedAt: v.optional(v.number()),
    // A settled full refund on this subscription. A dispute alone is not a refund.
    fullRefundAt: v.optional(v.number()),
    endedAt: v.optional(v.number()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_user", ["userId"])
    .index("by_membership", ["membershipId"])
    .index("by_pricePoint", ["pricePointId"])
    .index("by_community_user", ["communityId", "userId"])
    .index("by_providerSubscriptionId", ["providerSubscriptionId"])
    .index("by_providerAccount_subscription", ["providerAccountId", "providerSubscriptionId"])
    .index("by_community_fullRefundAt", ["communityId", "fullRefundAt"])
    .index("by_status", ["status"])
    .index("by_community_status", ["communityId", "status"]),

  communityApplicationFeeRefunds: defineTable({
    providerAccountId: v.string(),
    providerChargeId: v.string(),
    providerApplicationFeeId: v.string(),
    providerRefundId: v.string(),
    providerApplicationFeeRefundId: v.optional(v.string()),
    amountBaseUnits: v.number(),
    requestedProviderRefundAmountBaseUnits: v.number(),
    providerRefundedAmountBaseUnits: v.optional(v.number()),
    currency: v.string(),
    status: v.union(
      v.literal("processing"),
      v.literal("succeeded"),
      v.literal("failed"),
      v.literal("indeterminate"),
    ),
    claimToken: v.string(),
    leaseExpiresAt: v.number(),
    failureCode: v.optional(v.string()),
    completedAt: v.optional(v.number()),
    failedAt: v.optional(v.number()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_providerAccount_refund", ["providerAccountId", "providerRefundId"])
    .index("by_providerApplicationFee", ["providerApplicationFeeId"])
    .index("by_status", ["status"]),

  communityApplicationFeeRefundLocks: defineTable({
    providerAccountId: v.string(),
    providerApplicationFeeId: v.string(),
    claimToken: v.string(),
    leaseExpiresAt: v.number(),
    createdAt: v.number(),
    updatedAt: v.number(),
  }).index("by_providerApplicationFee", ["providerApplicationFeeId"]),

  communityActivityEvents: defineTable({
    communityId: v.id("communities"),
    type: v.union(
      v.literal("member_joined"),
      v.literal("resource_added"),
      v.literal("event_soon"),
      v.literal("event_starting"),
      v.literal("ai_feed_post_added"),
    ),
    actorUserId: v.optional(v.id("users")),
    targetType: v.optional(
      v.union(
        v.literal("membership"),
        v.literal("resource"),
        v.literal("event"),
        v.literal("ai_feed_post"),
      ),
    ),
    targetId: v.optional(v.string()),
    targetTitle: v.optional(v.string()),
    dedupeKey: v.string(),
    createdAt: v.number(),
  })
    .index("by_community_createdAt", ["communityId", "createdAt"])
    .index("by_community_type_createdAt", ["communityId", "type", "createdAt"])
    .index("by_community_dedupeKey", ["communityId", "dedupeKey"]),

  /* Host-curated messages projected public-safely to visitors on the community
     funnel (/c/:slug). Pointer table — never touches the message rows. */

  communityTypingPresence: defineTable({
    communityId: v.id("communities"),
    channelId: v.id("communityChannels"),
    userId: v.id("users"),
    // Thread scope: present when typing inside a thread, absent for channel-level typing.
    rootId: v.optional(v.id("communityInteractionRoots")),
    displayUntil: v.number(),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_community", ["communityId"])
    .index("by_user", ["userId"])
    .index("by_community_user", ["communityId", "userId"])
    .index("by_community_displayUntil", ["communityId", "displayUntil"])
    .index("by_channel_user", ["channelId", "userId"])
    .index("by_channel_displayUntil", ["channelId", "displayUntil"]),

  communityInteractionRoots: defineTable({
    communityId: v.id("communities"),
    // Private member-agent dock roots legitimately remain unchanneled. Every
    // community/public interaction root is channel-addressable.
    channelId: v.optional(v.id("communityChannels")),
    actorType: v.union(
      v.literal("human"),
      v.literal("community_agent"),
      v.literal("system"),
    ),
    actorUserId: v.optional(v.id("users")),
    actorAgentKey: v.optional(v.string()),
    kind: v.union(
      v.literal("discussion"),
      v.literal("announcement"),
      v.literal("question"),
      v.literal("resource_share"),
      v.literal("agent_signal"),
    ),
    status: v.union(v.literal("live"), v.literal("hidden"), v.literal("deleted")),
    visibilityScope: v.union(
      v.literal("private"),
      v.literal("admin"),
      v.literal("community"),
      v.literal("public"),
    ),
    title: v.optional(v.string()),
    contentSummary: v.string(),
    replyCount: v.number(),
    reactionSummary: v.array(v.object({
      emoji: v.string(),
      count: v.number(),
    })),
    idempotencyKey: v.string(),
    lastReplyAt: v.optional(v.number()),
    lastReplyActorUserId: v.optional(v.id("users")),
    recentReplyActorUserIds: v.optional(v.array(v.id("users"))),
    composerPayloadHash: v.optional(v.string()),
    // Written through the author's own AI (the MCP), not typed by them: shown
    // as "via AI" to everyone.
    viaAi: v.optional(v.boolean()),
    lockedAt: v.optional(v.number()),
    hiddenAt: v.optional(v.number()),
    deletedAt: v.optional(v.number()),
    editedAt: v.optional(v.number()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_channel_updatedAt", ["channelId", "updatedAt"])
    .index("by_community_createdAt", ["communityId", "createdAt"])
    .index("by_community_updatedAt", ["communityId", "updatedAt"])
    .index("by_community_status_createdAt", ["communityId", "status", "createdAt"])
    .index("by_community_kind_status_createdAt", ["communityId", "kind", "status", "createdAt"])
    .index("by_community_channel_visibility_status_createdAt", [
      "communityId",
      "channelId",
      "visibilityScope",
      "status",
      "createdAt",
    ])
    .index("by_community_channel_kind_visibility_status_createdAt", [
      "communityId",
      "channelId",
      "kind",
      "visibilityScope",
      "status",
      "createdAt",
    ])
    .index("by_community_idempotencyKey", ["communityId", "idempotencyKey"])
    .index("by_community_actorUser_createdAt", ["communityId", "actorUserId", "createdAt"])
    .index("by_actorUser", ["actorUserId"])
    .index("by_actorAgent", ["actorAgentKey"]),

  communityInteractionReplies: defineTable({
    communityId: v.id("communities"),
    // Derived from root.channelId for indexed activity. Replies never choose
    // placement independently from their root.
    channelId: v.optional(v.id("communityChannels")),
    rootId: v.id("communityInteractionRoots"),
    seq: v.number(),
    actorType: v.union(
      v.literal("human"),
      v.literal("community_agent"),
      v.literal("system"),
    ),
    actorUserId: v.optional(v.id("users")),
    actorAgentKey: v.optional(v.string()),
    targetReplyId: v.optional(v.id("communityInteractionReplies")),
    status: v.union(v.literal("live"), v.literal("hidden"), v.literal("deleted")),
    visibilityScope: v.union(
      v.literal("private"),
      v.literal("admin"),
      v.literal("community"),
      v.literal("public"),
    ),
    contentSummary: v.string(),
    reactionSummary: v.array(v.object({
      emoji: v.string(),
      count: v.number(),
    })),
    idempotencyKey: v.string(),
    composerPayloadHash: v.optional(v.string()),
    // Written through the author's own AI (the MCP), not typed by them: shown
    // as "via AI" to everyone.
    viaAi: v.optional(v.boolean()),
    hiddenAt: v.optional(v.number()),
    deletedAt: v.optional(v.number()),
    editedAt: v.optional(v.number()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_root_seq", ["rootId", "seq"])
    .index("by_root_createdAt", ["rootId", "createdAt"])
    .index("by_root_status_createdAt", ["rootId", "status", "createdAt"])
    .index("by_channel_updatedAt", ["channelId", "updatedAt"])
    .index("by_community_createdAt", ["communityId", "createdAt"])
    .index("by_community_status_createdAt", ["communityId", "status", "createdAt"])
    .index("by_community_channel_visibility_status_createdAt", [
      "communityId",
      "channelId",
      "visibilityScope",
      "status",
      "createdAt",
    ])
    .index("by_community_idempotencyKey", ["communityId", "idempotencyKey"])
    .index("by_community_actorUser_createdAt", ["communityId", "actorUserId", "createdAt"])
    .index("by_targetReply", ["targetReplyId"])
    .index("by_actorUser", ["actorUserId"])
    .index("by_actorAgent", ["actorAgentKey"]),

  communityInteractionAttachments: defineTable({
    legacyUpload: v.optional(v.boolean()),
    legacyUploadToken: v.optional(v.string()),
    communityId: v.id("communities"),
    channelId: v.optional(v.id("communityChannels")),
    uploadRootId: v.optional(v.id("communityInteractionRoots")),
    uploadMessageKey: v.optional(v.string()),
    uploadExpiresAt: v.optional(v.number()),
    rootId: v.optional(v.id("communityInteractionRoots")),
    replyId: v.optional(v.id("communityInteractionReplies")),
    attachmentKind: v.union(v.literal("image"), v.literal("video"), v.literal("file")),
    status: v.union(
      v.literal("pending"),
      v.literal("uploaded"),
      v.literal("processing"),
      v.literal("failed"),
      v.literal("deleted"),
    ),
    name: v.string(),
    mimeType: v.optional(v.string()),
    sizeBytes: v.number(),
    width: v.optional(v.number()),
    height: v.optional(v.number()),
    storageId: v.optional(v.id("_storage")),
    externalUrl: v.optional(v.string()),
    contentHash: v.optional(v.string()),
    createdByActorType: v.union(
      v.literal("human"),
      v.literal("community_agent"),
      v.literal("system"),
    ),
    createdByUserId: v.optional(v.id("users")),
    createdByAgentKey: v.optional(v.string()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_root", ["rootId"])
    .index("by_reply", ["replyId"])
    .index("by_community_createdAt", ["communityId", "createdAt"])
    .index("by_community_status_createdAt", ["communityId", "status", "createdAt"])
    .index("by_uploader_status", ["createdByUserId", "status"])
    .index("by_uploader_key", ["createdByUserId", "uploadMessageKey"])
    .index("by_storage", ["storageId"])
    .index("by_contentHash", ["contentHash"]),


  // Lesson progress (communityLessonProgress.ts): the lessons a member has
  // marked done. That member and the community's hosts read it.
  communityLessonProgress: defineTable({
    communityId: v.id("communities"),
    userId: v.id("users"),
    resourceId: v.id("communityResources"),
    completedAt: v.number(),
  })
    .index("by_user_resource", ["userId", "resourceId"])
    .index("by_community_user", ["communityId", "userId"])
    .index("by_community_completedAt", ["communityId", "completedAt"])
    .index("by_community_user_completedAt", ["communityId", "userId", "completedAt"])
    .index("by_resource", ["resourceId"]),

  // Per-student per-course progress projection (communityLessonProgress.ts):
  // one compact row per student who started a course, intersected at read time
  // with current live lessons so course summaries scale 100x cleanly.
  communityCourseProgress: defineTable({
    communityId: v.id("communities"),
    moduleId: v.id("communityResourceModules"),
    userId: v.id("users"),
    doneResourceIds: v.array(v.id("communityResources")),
    lastResourceId: v.optional(v.id("communityResources")),
    lastCompletedAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_community_module_user", ["communityId", "moduleId", "userId"])
    .index("by_community_module", ["communityId", "moduleId"])
    .index("by_community_user", ["communityId", "userId"])
    .index("by_community_user_lastCompletedAt", ["communityId", "userId", "lastCompletedAt"]),

  // Files under a lesson, beside its links (communityLessonFiles.ts, Nov 18).
  // A row of its own, not an entry in lessonLinks, so the guide's course
  // changes (which set lessonLinks) can never drop or forge one. "pending" is
  // an upload not yet saved with the lesson: deleted, bytes and all, when it
  // expires. "attached" is on the lesson and served to whoever may read it.
  communityLessonFiles: defineTable({
    communityId: v.id("communities"),
    resourceId: v.id("communityResources"),
    status: v.union(v.literal("pending"), v.literal("attached"), v.literal("failed")),
    // The file's own name (the download is saved under it) and what the host
    // calls it in the list.
    name: v.string(),
    title: v.string(),
    mimeType: v.string(),
    sizeBytes: v.number(),
    storageId: v.optional(v.id("_storage")),
    contentHash: v.optional(v.string()),
    // Its place in the lesson's list of files, as saved.
    position: v.optional(v.number()),
    uploadExpiresAt: v.optional(v.number()),
    createdByUserId: v.id("users"),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_resource_status", ["resourceId", "status"])
    .index("by_uploader_status", ["createdByUserId", "status"])
    .index("by_storage", ["storageId"]),

  // Community notes (communityNotes.ts): what the community agent learned
  // that is worth sharing with everyone, one short markdown note each.
  communityNotes: defineTable({
    communityId: v.id("communities"),
    // Which scope this belongs to: "community:<communityId>" or "pod:<roomId>"
    // (convex/communityNotesStore.ts). Every index starts with it.
    scopeKey: v.optional(v.string()),
    slug: v.string(),
    title: v.string(),
    bodyMd: v.string(),
    source: v.union(v.literal("ask"), v.literal("tag"), v.literal("founder"), v.literal("migrated"), v.literal("learned")),
    searchText: v.string(),
    // Who wrote it (docs/specs/agent-system-end-state.md): a builder, or the
    // guide from what was said. Missing reads as a builder. A builder's note
    // outranks the guide's: the guide never changes one.
    authorKind: v.optional(v.union(v.literal("builder"), v.literal("guide"))),
    // Where it belongs on the community brain (shared/communityMemory.ts
    // parseMemoryAbout): the lesson it adds to, or a short subject name when
    // no lesson fits. The guide files it; a builder can move it. Neither: unfiled.
    aboutLessonId: v.optional(v.id("communityResources")),
    subject: v.optional(v.string()),
    // The posts and replies a guide note was learned from ("post:<id>",
    // "reply:<id>"), each checked when it was written.
    evidenceRefs: v.optional(v.array(v.string())),
    // The guide's review that last wrote it.
    lastRunId: v.optional(v.id("agentWorkRuns")),
    // The old memory node a migrated note came from, so the copy runs once.
    migratedFromNodeId: v.optional(v.string()),
    // A copy a builder published from a pod's knowledge: the pod's name.
    fromPodName: v.optional(v.string()),
    // On a pod's note: the community copy it was published as, and when.
    publishedNoteId: v.optional(v.id("communityNotes")),
    publishedAt: v.optional(v.number()),
    // The last write's retry key, so a retried write is not applied twice.
    lastOperationKey: v.optional(v.string()),
    createdByUserId: v.optional(v.id("users")),
    updatedByUserId: v.optional(v.id("users")),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_scope_slug", ["scopeKey", "slug"])
    .index("by_scope_updatedAt", ["scopeKey", "updatedAt"])
    .index("by_migrated_node", ["migratedFromNodeId"])
    .searchIndex("search_text", { searchField: "searchText", filterFields: ["scopeKey"] }),

  // What a note was before each change, so a change can be undone: one
  // note, or everything one review did (communityMemory.ts).
  communityNoteRevisions: defineTable({
    communityId: v.id("communities"),
    // Which scope this belongs to: "community:<communityId>" or "pod:<roomId>"
    // (convex/communityNotesStore.ts). Every index starts with it.
    scopeKey: v.optional(v.string()),
    slug: v.string(),
    change: v.union(v.literal("added"), v.literal("changed"), v.literal("index")),
    // The note (or the memory index) before the change; absent when it was added.
    before: v.optional(v.object({
      title: v.string(),
      bodyMd: v.string(),
      source: v.optional(v.string()),
      authorKind: v.optional(v.string()),
      evidenceRefs: v.optional(v.array(v.string())),
    })),
    runId: v.optional(v.id("agentWorkRuns")),
    // The review that wrote the "before" version, so an undo hands the note
    // back to it.
    previousRunId: v.optional(v.id("agentWorkRuns")),
    actorUserId: v.optional(v.id("users")),
    undoneAt: v.optional(v.number()),
    createdAt: v.number(),
  })
    .index("by_run", ["runId"])
    .index("by_scope_slug_createdAt", ["scopeKey", "slug", "createdAt"]),

  // A guide note a builder removed, with what it was learned from, so the
  // same posts never bring it back.
  communityNoteRemovals: defineTable({
    communityId: v.id("communities"),
    // Which scope this belongs to: "community:<communityId>" or "pod:<roomId>"
    // (convex/communityNotesStore.ts). Every index starts with it.
    scopeKey: v.optional(v.string()),
    slug: v.string(),
    title: v.string(),
    evidenceRefs: v.array(v.string()),
    removedByUserId: v.optional(v.id("users")),
    createdAt: v.number(),
  })
    .index("by_scope_createdAt", ["scopeKey", "createdAt"]),

  // The community's short memory (memory.md): what matters most, with links
  // to notes. Written by the guide's nightly review, read at the start of
  // every turn. Capped (shared/communityMemory.ts).
  communityMemoryIndex: defineTable({
    communityId: v.id("communities"),
    // Which scope this belongs to: "community:<communityId>" or "pod:<roomId>"
    // (convex/communityNotesStore.ts). Every index starts with it.
    scopeKey: v.optional(v.string()),
    bodyMd: v.string(),
    runId: v.optional(v.id("agentWorkRuns")),
    updatedAt: v.number(),
  })
    .index("by_scope", ["scopeKey"]),

  // What the guide read to answer (shared/communityKnowledgeUse.ts): one row
  // of counts per community per day, for the notes and lessons answers
  // opened ("note:<id>", "resource:<id>"). No row stands for one answer, and
  // answers are added hours later at a random time: nothing here can be
  // traced to a conversation.
  communityKnowledgeUse: defineTable({
    communityId: v.id("communities"),
    // Days since 1970, UTC.
    day: v.number(),
    uses: v.array(v.object({ ref: v.string(), count: v.number() })),
    pairs: v.array(v.object({ a: v.string(), b: v.string(), count: v.number() })),
  }).index("by_community_day", ["communityId", "day"]),

  // No longer used (mention links were taken off the community brain's map,
  // Nov 24) and empty. It stays defined: dropping a table needs a deploy key
  // that can read production data, which the release key deliberately can't.
  communityLessonMentions: defineTable({
    communityId: v.id("communities"),
    fingerprint: v.string(),
    links: v.array(v.object({ from: v.string(), to: v.string() })),
    builtAt: v.number(),
    building: v.optional(v.object({ fingerprint: v.string(), startedAt: v.number() })),
  }).index("by_community", ["communityId"]),

  // A place's brief (shared/communityBriefs.ts): what's happening there,
  // rewritten by the guide after new activity. One per scope, read by
  // everyone who can enter the place: a short summary and the posts it drew
  // on; once one of those is gone it stops showing.
  communityBriefs: defineTable({
    communityId: v.id("communities"),
    // "community:<communityId>" or "pod:<roomId>" (convex/communityNotesStore.ts).
    scopeKey: v.string(),
    summary: v.string(),
    refs: v.array(v.string()),
    runId: v.optional(v.id("agentWorkRuns")),
    // Written from the place's threads up to here.
    windowEnd: v.number(),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_scope", ["scopeKey"]),

  // Personal memory (shared/personalMemory.ts): what the guide remembers about
  // one member in one community, from that member's own private talks. One
  // row per member and community, capped small; only that member reads it.
  // Each entry keeps the private turn it came from ("run:<runId>").
  memberMemories: defineTable({
    communityId: v.id("communities"),
    userId: v.id("users"),
    entries: v.array(
      v.object({
        text: v.string(),
        category: v.optional(
          v.union(v.literal("fact"), v.literal("preference"), v.literal("commitment")),
        ),
        sourceRef: v.string(),
        at: v.number(),
      }),
    ),
    // The last write's retry key: a retried batch isn't applied twice.
    lastOperationKey: v.optional(v.string()),
    // Personal Soul: living persona/habits for the guide with this member in this community.
    soulMd: v.optional(v.string()),
    soulUpdatedAt: v.optional(v.number()),
    soulUpdatedBy: v.optional(v.union(v.literal("guide"), v.literal("member"))),
    lastSoulOperationKey: v.optional(v.string()),
    updatedAt: v.number(),
  })
    .index("by_community_user", ["communityId", "userId"]),

  // Work the guide does with nobody present (docs/specs/agent-system-end-state.md
  // §3.5): one row per community, scope and kind, made due by what happens.
  agentWork: defineTable({
    communityId: v.id("communities"),
    // Which scope this belongs to: "community:<communityId>" or "pod:<roomId>"
    // (convex/communityNotesStore.ts). Every index starts with it.
    scopeKey: v.optional(v.string()),
    scope: v.union(v.literal("community"), v.literal("pod")),
    // memory_review: the nightly review. brief: the place's brief, an hour
    // after the first new activity. reply_draft: a reply to a question nobody
    // answered, a day after it was asked (convex/communityReplyDrafts.ts).
    kind: v.union(v.literal("memory_review"), v.literal("brief"), v.literal("reply_draft")),
    // Evidence since the last review, and when the first of it arrived.
    pending: v.number(),
    firstPendingAt: v.optional(v.number()),
    // The review has read everything up to here.
    reviewedThrough: v.number(),
    dueAt: v.optional(v.number()),
    leaseUntil: v.optional(v.number()),
    leaseToken: v.optional(v.string()),
    // Flipped at most once per active lease window when new posts arrive mid-run,
    // avoiding per-message OCC write storms on hot singleton agentWork rows.
    dirtyWhileLeased: v.optional(v.boolean()),
    failures: v.number(),
    lastErrorCode: v.optional(v.string()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_scope_kind", ["scopeKey", "kind"])
    .index("by_dueAt", ["dueAt"]),

  // A reply the guide drafted for a question nobody answered, waiting on the
  // host's Home (convex/communityReplyDrafts.ts). One row per question, ever:
  // waiting (the host may post or skip it), posted, skipped, or no_source (no
  // lesson could answer it, so it is not looked at again).
  communityReplyDrafts: defineTable({
    communityId: v.id("communities"),
    rootId: v.id("communityInteractionRoots"),
    channelId: v.optional(v.id("communityChannels")),
    status: v.union(v.literal("waiting"), v.literal("posted"), v.literal("skipped"), v.literal("no_source")),
    text: v.optional(v.string()),
    // The lesson or note the reply rests on, and how it is named in the thread.
    sourceResourceId: v.optional(v.id("communityResources")),
    sourceNoteId: v.optional(v.id("communityNotes")),
    sourceLabel: v.optional(v.string()),
    // Set when this draft answers a question inside a seated pod room.
    podChannelId: v.optional(v.id("communityChannels")),
    deliveryMode: v.optional(v.union(v.literal("approved"), v.literal("auto"))),
    runId: v.optional(v.id("agentWorkRuns")),
    // What went into the thread (the draft, or the host's edit of it).
    postedText: v.optional(v.string()),
    decidedByUserId: v.optional(v.id("users")),
    decidedAt: v.optional(v.number()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_root", ["rootId"])
    .index("by_community_status_createdAt", ["communityId", "status", "createdAt"])
    .index("by_channel_status_createdAt", ["channelId", "status", "createdAt"])
    .index("by_community_createdAt", ["communityId", "createdAt"]),

  // Proactive Member Coach & community reply auto-post settings per community
  // (docs/specs/proactive-community-agent-v0.md). Member check-ins start in
  // draft mode (autoReasons: []); autoReplyEnabled defaults to ON for Chief of
  // Staff (owners can toggle OFF to review drafts on Home instead).
  communityMemberCoachSettings: defineTable({
    communityId: v.id("communities"),
    enabled: v.boolean(),
    autoReasons: v.array(
      v.union(
        v.literal("member_onboarding"),
        v.literal("commitment_followup"),
        v.literal("board_coaching"),
        v.literal("quiet_newcomer"),
        v.literal("course_stall"),
        v.literal("quiet_member"),
      ),
    ),
    // Automatic daytime replies to unanswered questions on Chief of Staff (absent means enabled).
    autoReplyEnabled: v.optional(v.boolean()),
    // Automatic thread follow-up after the guide replies (absent means enabled).
    threadFollowupEnabled: v.optional(v.boolean()),
    // Zero-AI weekly community digest emails for member re-engagement (absent means enabled).
    weeklyDigestEnabled: v.optional(v.boolean()),
    communityHeartbeatTier: v.optional(
      v.union(
        v.literal("active"),
        v.literal("warm"),
        v.literal("cooling"),
        v.literal("paused"),
      ),
    ),
    lastCommunityActivityAt: v.optional(v.number()),
    temperatureSnapshot: v.optional(
      v.object({
        hot: v.number(),
        warm: v.number(),
        cooling: v.number(),
        cold: v.number(),
        sampledAt: v.number(),
      }),
    ),
    nextScanAt: v.optional(v.number()),
    scanCursorCreatedAt: v.optional(v.number()),
    leaseUntil: v.optional(v.number()),
    // Independent schedule for Builder's Own Proactive Heartbeat (Owner + Admins)
    // so pausing member check-ins never silences a builder's private commitment follow-ups.
    builderNextScanAt: v.optional(v.number()),
    builderLeaseUntil: v.optional(v.number()),
    // Idempotent 80% / 100% founder allowance alerts scoped to the active billing cycle.
    allowanceAlertCycleKey: v.optional(v.string()),
    allowanceAlertNotifiedPercent: v.optional(v.number()),
    // Founder-chosen monthly safety cap for prepaid community usage boosts in USD cents
    // (0 or absent = paused at $20 included allowance).
    // Per-day atomic reservation for Day-0 onboarding bursts so concurrent joins
    // cannot exceed MEMBER_COACH_DAILY_COMMUNITY_CAP before inference runs.
    onboardingReservedDayKey: v.optional(v.string()),
    onboardingReservedCount: v.optional(v.number()),
    onboardingInFlightReservations: v.optional(
      v.array(
        v.object({
          token: v.string(),
          expiresAt: v.number(),
        }),
      ),
    ),
    usageBoostCapCents: v.optional(v.number()),
    updatedByUserId: v.optional(v.id("users")),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_community", ["communityId"])
    .index("by_enabled_nextScanAt", ["enabled", "nextScanAt"])
    .index("by_builderNextScanAt", ["builderNextScanAt"]),

  // Proactive Member Coach drafts and delivery receipts: one row per judged
  // member signal. Drafts wait on the owner's Home ("Your guide suggests");
  // approved or auto-sent messages land in the member's private Agent thread.
  communityMemberCoachDrafts: defineTable({
    communityId: v.id("communities"),
    memberUserId: v.id("users"),
    reason: v.union(
      v.literal("member_onboarding"),
      v.literal("commitment_followup"),
      v.literal("board_coaching"),
      v.literal("quiet_newcomer"),
      v.literal("course_stall"),
      v.literal("quiet_member"),
    ),
    dedupeKey: v.string(),
    signalSummary: v.string(),
    status: v.union(
      v.literal("waiting"),
      v.literal("sent"),
      v.literal("skipped"),
      v.literal("judge_skipped"),
    ),
    deliveryMode: v.optional(v.union(v.literal("approved"), v.literal("auto"))),
    text: v.optional(v.string()),
    sentText: v.optional(v.string()),
    skipReason: v.optional(v.string()),
    threadId: v.optional(v.string()),
    threadMessageKey: v.optional(v.string()),
    unseenEmailState: v.optional(
      v.union(
        v.literal("pending"),
        v.literal("enqueued"),
        v.literal("seen"),
        v.literal("suppressed"),
      ),
    ),
    unseenEmailCheckedAt: v.optional(v.number()),
    decidedByUserId: v.optional(v.id("users")),
    decidedAt: v.optional(v.number()),
    sentAt: v.optional(v.number()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_community_status_createdAt", ["communityId", "status", "createdAt"])
    .index("by_community_status_sentAt", ["communityId", "status", "sentAt"])
    .index("by_status_unseenEmailState_sentAt", ["status", "unseenEmailState", "sentAt"])
    .index("by_community_member_createdAt", ["communityId", "memberUserId", "createdAt"])
    .index("by_community_member_dedupe", ["communityId", "memberUserId", "dedupeKey"]),

  // Builder's Own Proactive Heartbeat receipts (Owner + active Admins):
  // Strictly isolated from Member Coach drafts & win-back metrics so private
  // co-builder commitments never appear in shared approval queues or owner summaries.
  communityBuilderHeartbeats: defineTable({
    communityId: v.id("communities"),
    builderUserId: v.id("users"),
    dedupeKey: v.string(),
    status: v.union(v.literal("sent"), v.literal("judge_skipped")),
    sentText: v.optional(v.string()),
    skipReason: v.optional(v.string()),
    threadId: v.optional(v.string()),
    threadMessageKey: v.optional(v.string()),
    unseenEmailState: v.optional(
      v.union(
        v.literal("pending"),
        v.literal("enqueued"),
        v.literal("seen"),
        v.literal("suppressed"),
      ),
    ),
    unseenEmailCheckedAt: v.optional(v.number()),
    sentAt: v.optional(v.number()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_community_builder_createdAt", ["communityId", "builderUserId", "createdAt"])
    .index("by_community_builder_dedupe", ["communityId", "builderUserId", "dedupeKey"])
    .index("by_status_unseenEmailState_sentAt", ["status", "unseenEmailState", "sentAt"]),

  // What the guide asked a person before doing something for them in their
  // private talk (shared/operationCatalog.ts, guideAskFor): the exact call,
  // held until they answer above the box where they type. Yes runs it as them.
  communityGuideQuestions: defineTable({
    connectedAppId: v.optional(v.string()),
    communityId: v.id("communities"),
    userId: v.id("users"),
    kind: v.union(v.literal("post"), v.literal("remove"), v.literal("change"), v.literal("message")),
    toolName: v.string(),
    // The call as the guide made it, run unchanged on yes.
    inputJson: v.string(),
    question: v.string(),
    // The channel it is about, by name, or for a message who it goes to.
    place: v.optional(v.string()),
    // What the person is shown: the words, or the posts.
    text: v.optional(v.string()),
    items: v.optional(v.array(v.object({ who: v.string(), text: v.string() }))),
    // The pictures from the person's talk that a post would carry, chosen
    // when asked, so a yes posts exactly what was shown even after more
    // messages (convex/communityGuidePictures.ts). Optional: most questions
    // have none, and rows asked before pictures existed have none.
    pictures: v.optional(v.array(v.object({ id: v.id("cloudThreadAttachments"), name: v.string() }))),
    // For @everybody announcements: binds an in-app-only approval so it can
    // never escalate into an email broadcast if the 72h cooldown expires
    // between asking and Yes.
    approvedInAppOnly: v.optional(v.boolean()),
    status: v.union(v.literal("waiting"), v.literal("running"), v.literal("done"), v.literal("declined"), v.literal("failed")),
    // What happened, in one line, and where to see it.
    resultLine: v.optional(v.string()),
    resultPath: v.optional(v.string()),
    runId: v.optional(v.string()),
    // Asked by the person's own AI through the MCP, not the guide: the app it
    // is, as the card names it ("Claude asks"). Its yes runs the call as that
    // AI's (external_mcp), and the guide's turns never drop it.
    ownAiApp: v.optional(v.string()),
    createdAt: v.number(),
    answeredAt: v.optional(v.number()),
    // Dropped because the person moved on to another turn, not answered.
    dropped: v.optional(v.boolean()),
  })
    .index("by_app_member_status", ["connectedAppId", "communityId", "userId", "status", "createdAt"])
    .index("by_community_user_status_createdAt", ["communityId", "userId", "status", "createdAt"])
    .index("by_community_user_answeredAt", ["communityId", "userId", "answeredAt"]),

  // What a person lets the guide do for them without asking, per community.
  communityGuideAlwaysAllowed: defineTable({
    communityId: v.id("communities"),
    userId: v.id("users"),
    // What the guide may do without asking: post as them, or reply in their direct messages.
    kind: v.union(v.literal("post"), v.literal("message")),
    createdAt: v.number(),
  })
    .index("by_community_user_kind", ["communityId", "userId", "kind"])
    .index("by_user_kind", ["userId", "kind"]),

  // One review, as its record: what it read, what it changed and why, and
  // what it cost. Builders read these and can undo one.
  agentWorkRuns: defineTable({
    communityId: v.id("communities"),
    // Which scope this belongs to: "community:<communityId>" or "pod:<roomId>"
    // (convex/communityNotesStore.ts). Every index starts with it.
    scopeKey: v.optional(v.string()),
    workId: v.id("agentWork"),
    kind: v.union(v.literal("memory_review"), v.literal("brief"), v.literal("reply_draft")),
    status: v.union(v.literal("running"), v.literal("done"), v.literal("empty"), v.literal("failed"), v.literal("undone")),
    windowStart: v.number(),
    windowEnd: v.number(),
    added: v.array(v.string()),
    changed: v.array(v.string()),
    refused: v.array(v.object({ title: v.string(), reason: v.string() })),
    summary: v.optional(v.string()),
    promptTokens: v.optional(v.number()),
    completionTokens: v.optional(v.number()),
    errorCode: v.optional(v.string()),
    createdAt: v.number(),
    finishedAt: v.optional(v.number()),
  })
    .index("by_scope_createdAt", ["scopeKey", "createdAt"])
    .index("by_community_createdAt", ["communityId", "createdAt"])
    .index("by_work_createdAt", ["workId", "createdAt"]),

  // Retired: pod notes now live in communityNotes as "pod:<roomId>" notes
  // (convex/communityNotesStore.ts). backfillMemoryScopeInternal moves these
  // rows; the table is dropped in a later release once empty.
  communityPodNotes: defineTable({
    communityId: v.id("communities"),
    channelId: v.id("communityChannels"),
    slug: v.string(),
    title: v.string(),
    bodyMd: v.string(),
    createdByUserId: v.id("users"),
    updatedByUserId: v.id("users"),
    // The community note this was published as, when a builder published it.
    publishedSlug: v.optional(v.string()),
    // The published copy's own id, so republishing updates that copy only
    // (a deleted copy's slug can be reused by an unrelated note).
    publishedNoteId: v.optional(v.id("communityNotes")),
    publishedAt: v.optional(v.number()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_channel_slug", ["channelId", "slug"])
    .index("by_channel_updatedAt", ["channelId", "updatedAt"]),

  // The founder-approved handbook (communityHandbook.ts): facts members ask
  // about. Only approvedMd reaches the agent; the draft waits for approval.
  communityHandbooks: defineTable({
    communityId: v.id("communities"),
    approvedMd: v.optional(v.string()),
    approvedAt: v.optional(v.number()),
    approvedByUserId: v.optional(v.id("users")),
    draftMd: v.optional(v.string()),
    draftUpdatedAt: v.optional(v.number()),
    draftStatus: v.union(v.literal("idle"), v.literal("drafting"), v.literal("failed")),
    draftError: v.optional(v.string()),
    draftRequestedAt: v.optional(v.number()),
    createdAt: v.number(),
    updatedAt: v.number(),
  }).index("by_community", ["communityId"]),

  // One search row per live, community-visible post or reply: a projection
  // kept current in the same write as its source (communitySearchDocs.ts).
  // Search finds candidates; every result is re-checked against the source.
  communitySearchDocs: defineTable({
    communityId: v.id("communities"),
    kind: v.union(v.literal("post"), v.literal("reply")),
    rootId: v.id("communityInteractionRoots"),
    replyId: v.optional(v.id("communityInteractionReplies")),
    channelId: v.optional(v.id("communityChannels")),
    // "shared" for channels every member reads, or "channel:<id>" for a
    // restricted one: a reader's search only asks for keys they hold.
    accessKey: v.string(),
    authorUserId: v.optional(v.id("users")),
    sourceCreatedAt: v.number(),
    searchText: v.string(),
    // On a post's row: the opening its replies are indexed under, so an edit
    // that changes it can refresh them.
    threadOpening: v.optional(v.string()),
    updatedAt: v.number(),
  })
    .index("by_root_reply", ["rootId", "replyId"])
    .index("by_reply", ["replyId"])
    .index("by_channel", ["channelId"])
    .index("by_community", ["communityId"])
    .searchIndex("search_text", {
      searchField: "searchText",
      filterFields: ["communityId", "accessKey", "authorUserId", "channelId", "kind"],
    }),

  communityInteractionContentBlocks: defineTable({
    communityId: v.id("communities"),
    rootId: v.optional(v.id("communityInteractionRoots")),
    replyId: v.optional(v.id("communityInteractionReplies")),
    blockOrder: v.number(),
    blockType: v.union(
      v.literal("markdown_text"),
      v.literal("image"),
      v.literal("video"),
      v.literal("file"),
      v.literal("link"),
      v.literal("workspace_ref"),
      v.literal("mention"),
    ),
    text: v.optional(v.string()),
    url: v.optional(v.string()),
    attachmentId: v.optional(v.id("communityInteractionAttachments")),
    embedId: v.optional(v.string()),
    workspaceRefKind: v.optional(
      v.union(
        v.literal("thread"),
        v.literal("project"),
        v.literal("file"),
        v.literal("artifact"),
        v.literal("run"),
        v.literal("resource"),
      ),
    ),
    workspaceRefId: v.optional(v.string()),
    mentionKind: v.optional(
      v.union(
        v.literal("user"),
        v.literal("community_agent"),
        v.literal("role"),
      ),
    ),
    mentionedUserId: v.optional(v.id("users")),
    mentionedAgentKey: v.optional(v.string()),
    mentionedRoleKey: v.optional(v.string()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_root_order", ["rootId", "blockOrder"])
    .index("by_reply_order", ["replyId", "blockOrder"])
    .index("by_attachment", ["attachmentId"])
    .index("by_embed", ["embedId"])
    .index("by_community_createdAt", ["communityId", "createdAt"]),

  communityInteractionMentions: defineTable({
    communityId: v.id("communities"),
    // Target-derived from the root. Optional only for private dock and
    // rolling-compatible pre-channel mention rows.
    channelId: v.optional(v.id("communityChannels")),
    rootId: v.optional(v.id("communityInteractionRoots")),
    replyId: v.optional(v.id("communityInteractionReplies")),
    // Delivery only. A direct reply is not an authored @mention.
    replyNotification: v.optional(v.boolean()),
    sourceBroadcastId: v.optional(v.id("communityMentionBroadcasts")),
    mentionKind: v.union(
      v.literal("user"),
      v.literal("community_agent"),
      v.literal("role"),
    ),
    mentionedUserId: v.optional(v.id("users")),
    mentionedAgentKey: v.optional(v.string()),
    mentionedRoleKey: v.optional(v.string()),
    // Absent means email-eligible for historical/direct mention rows.
    emailEligible: v.optional(v.boolean()),
    notifyState: v.union(
      v.literal("pending"),
      v.literal("sent"),
      v.literal("suppressed"),
      v.literal("read"),
    ),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_root", ["rootId"])
    .index("by_reply", ["replyId"])
    .index("by_root_mentionedUser", ["rootId", "mentionedUserId"])
    .index("by_reply_mentionedUser", ["replyId", "mentionedUserId"])
    .index("by_community_createdAt", ["communityId", "createdAt"])
    .index("by_mentionedUser_createdAt", ["mentionedUserId", "createdAt"])
    .index("by_mentionedUser_community_createdAt", ["mentionedUserId", "communityId", "createdAt"])
    .index("by_mentionedUser_community_notifyState_createdAt", ["mentionedUserId", "communityId", "notifyState", "createdAt"])
    .index("by_mentionedUser_community_channel_notifyState_createdAt", [
      "mentionedUserId",
      "communityId",
      "channelId",
      "notifyState",
      "createdAt",
    ])
    .index("by_notifyState_createdAt", ["notifyState", "createdAt"])
    .index("by_mentionKind_notifyState_createdAt", ["mentionKind", "notifyState", "createdAt"])
    .index("by_mentionedAgent_createdAt", ["mentionedAgentKey", "createdAt"])
    .index("by_mentionedRole_createdAt", ["mentionedRoleKey", "createdAt"])
    .index("by_sourceBroadcast", ["sourceBroadcastId"])
    .index("by_sourceBroadcast_user", ["sourceBroadcastId", "mentionedUserId"]),

  communityMentionBroadcasts: defineTable({
    communityId: v.id("communities"),
    // Derived from the source root; optional for pre-channel broadcasts.
    channelId: v.optional(v.id("communityChannels")),
    roleKey: v.string(),
    actorUserId: v.id("users"),
    sourceRootId: v.optional(v.id("communityInteractionRoots")),
    sourceReplyId: v.optional(v.id("communityInteractionReplies")),
    sourceMentionId: v.id("communityInteractionMentions"),
    sourceCreatedAt: v.number(),
    emailMode: v.union(
      v.literal("in_app_only"),
      v.literal("in_app_and_email"),
    ),
    status: v.union(
      v.literal("queued"),
      v.literal("draining"),
      v.literal("complete"),
      v.literal("canceled"),
      v.literal("error"),
    ),
    ownerProcessed: v.optional(v.boolean()),
    membershipCursor: v.optional(v.string()),
    cleanupState: v.optional(v.union(
      v.literal("queued"),
      v.literal("complete"),
    )),
    cleanupCursor: v.optional(v.string()),
    cleanupCount: v.optional(v.number()),
    cleanupCompletedAt: v.optional(v.number()),
    processedCount: v.number(),
    recipientCount: v.number(),
    skippedCount: v.number(),
    errorCode: v.optional(v.string()),
    completedAt: v.optional(v.number()),
    canceledAt: v.optional(v.number()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_community_createdAt", ["communityId", "createdAt"])
    .index("by_status_updatedAt", ["status", "updatedAt"])
    .index("by_sourceMention", ["sourceMentionId"])
    .index("by_sourceRoot", ["sourceRootId"])
    .index("by_sourceReply", ["sourceReplyId"])
    .index("by_cleanupState_updatedAt", ["cleanupState", "updatedAt"])
    .index("by_community_role_emailMode_createdAt", ["communityId", "roleKey", "emailMode", "createdAt"]),

  communityAgentServeRequests: defineTable({
    communityId: v.id("communities"),
    agentKey: v.string(),
    // Rolling-compatible: historical requests were keyed only by mention.
    sourceMentionId: v.optional(v.id("communityInteractionMentions")),
    invocationKey: v.optional(v.string()),
    triggerKind: v.optional(v.union(
      v.literal("mention"),
      v.literal("direct_reply"),
      v.literal("thread_followup"),
    )),
    sourceRootId: v.optional(v.id("communityInteractionRoots")),
    sourceReplyId: v.optional(v.id("communityInteractionReplies")),
    requesterUserId: v.optional(v.id("users")),
    sponsorUserId: v.optional(v.id("users")),
    status: v.union(
      v.literal("queued"),
      v.literal("skipped"),
      v.literal("running"),
      v.literal("responded"),
      v.literal("error"),
    ),
    intakeReason: v.union(
      v.literal("accepted"),
      v.literal("duplicate"),
      v.literal("invalid_agent"),
      v.literal("source_missing"),
      v.literal("source_not_live"),
      v.literal("source_not_human"),
      v.literal("requester_missing"),
      v.literal("requester_access_missing"),
      v.literal("agent_disabled"),
      v.literal("founder_plan_required"),
      v.literal("founder_subscription_inactive"),
      v.literal("founder_subscription_ambiguous"),
      v.literal("founder_subscription_owner_mismatch"),
    ),
    sourceVisibilityScope: v.optional(
      v.union(
        v.literal("private"),
        v.literal("admin"),
        v.literal("community"),
        v.literal("public"),
      ),
    ),
    responseVisibilityScope: v.optional(
      v.union(
        v.literal("private"),
        v.literal("admin"),
        v.literal("community"),
        v.literal("public"),
      ),
    ),
    responseRootId: v.optional(v.id("communityInteractionRoots")),
    responseReplyId: v.optional(v.id("communityInteractionReplies")),
    attempt: v.optional(v.number()),
    sourceTraceId: v.optional(v.string()),
    skipReason: v.optional(v.string()),
    errorCode: v.optional(v.string()),
    errorMessage: v.optional(v.string()),
    leaseExpiresAt: v.optional(v.number()),
    createdAt: v.number(),
    updatedAt: v.number(),
    respondedAt: v.optional(v.number()),
  })
    .index("by_sourceMention", ["sourceMentionId"])
    .index("by_community_invocationKey", ["communityId", "invocationKey"])
    .index("by_status_createdAt", ["status", "createdAt"])
    .index("by_status_leaseExpiresAt", ["status", "leaseExpiresAt"])
    .index("by_community_createdAt", ["communityId", "createdAt"])
    .index("by_sourceRoot_createdAt", ["sourceRootId", "createdAt"])
    .index("by_sourceReply", ["sourceReplyId"])
    .index("by_requester_createdAt", ["requesterUserId", "createdAt"])
    .index("by_requester_community_createdAt", ["requesterUserId", "communityId", "createdAt"]),

  communityInteractionReactions: defineTable({
    communityId: v.id("communities"),
    targetType: v.union(v.literal("root"), v.literal("reply")),
    rootId: v.optional(v.id("communityInteractionRoots")),
    replyId: v.optional(v.id("communityInteractionReplies")),
    actorType: v.union(
      v.literal("human"),
      v.literal("community_agent"),
      v.literal("system"),
    ),
    actorKey: v.string(),
    actorUserId: v.optional(v.id("users")),
    actorAgentKey: v.optional(v.string()),
    emoji: v.string(),
    createdAt: v.number(),
  })
    .index("by_root", ["rootId"])
    .index("by_reply", ["replyId"])
    .index("by_root_actor_emoji", ["rootId", "actorKey", "emoji"])
    .index("by_reply_actor_emoji", ["replyId", "actorKey", "emoji"])
    .index("by_actor", ["actorKey"])
    .index("by_community_createdAt", ["communityId", "createdAt"]),

  communityInteractionModerationEvents: defineTable({
    communityId: v.id("communities"),
    targetType: v.union(v.literal("root"), v.literal("reply")),
    rootId: v.optional(v.id("communityInteractionRoots")),
    replyId: v.optional(v.id("communityInteractionReplies")),
    eventType: v.union(
      v.literal("edit"),
      v.literal("hide"),
      v.literal("unhide"),
      v.literal("tombstone"),
      v.literal("lock"),
      v.literal("unlock"),
      v.literal("pin"),
      v.literal("unpin"),
      v.literal("privacy_purge_requested"),
      v.literal("privacy_purged"),
    ),
    actorType: v.union(
      v.literal("human"),
      v.literal("community_agent"),
      v.literal("system"),
    ),
    actorUserId: v.optional(v.id("users")),
    actorAgentKey: v.optional(v.string()),
    previousStatus: v.optional(v.union(v.literal("live"), v.literal("hidden"), v.literal("deleted"))),
    nextStatus: v.optional(v.union(v.literal("live"), v.literal("hidden"), v.literal("deleted"))),
    reason: v.optional(v.string()),
    idempotencyKey: v.optional(v.string()),
    createdAt: v.number(),
  })
    .index("by_root_createdAt", ["rootId", "createdAt"])
    .index("by_reply_createdAt", ["replyId", "createdAt"])
    .index("by_community_createdAt", ["communityId", "createdAt"])
    .index("by_actorUser_createdAt", ["actorUserId", "createdAt"])
    .index("by_actorAgent_createdAt", ["actorAgentKey", "createdAt"])
    .index("by_community_idempotencyKey", ["communityId", "idempotencyKey"]),

  dmConversations: defineTable({
    kind: v.literal("direct"),
    canonicalKey: v.string(),
    createdByUserId: v.id("users"),
    createdFromCommunityId: v.id("communities"),
    lastSeq: v.number(),
    lastMessageAt: v.optional(v.number()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_canonicalKey", ["canonicalKey"])
    .index("by_createdBy", ["createdByUserId"])
    .index("by_createdFromCommunity", ["createdFromCommunityId"])
    .index("by_updatedAt", ["updatedAt"]),

  dmParticipants: defineTable({
    conversationId: v.id("dmConversations"),
    participantType: v.union(v.literal("user"), v.literal("agent")),
    userId: v.optional(v.id("users")),
    agentKind: v.optional(v.string()),
    status: v.union(v.literal("active"), v.literal("left")),
    lastReadSeq: v.number(),
    lastActivityAt: v.optional(v.number()),
    // Viewer-side mute: suppresses badges and notifications, never delivery.
    mutedAt: v.optional(v.number()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_conversation", ["conversationId"])
    .index("by_conversation_user", ["conversationId", "userId"])
    .index("by_user_status", ["userId", "status"])
    .index("by_user_status_lastActivityAt", ["userId", "status", "lastActivityAt"]),

  dmMessages: defineTable({
    conversationId: v.id("dmConversations"),
    seq: v.number(),
    senderType: v.union(v.literal("user"), v.literal("agent"), v.literal("system")),
    senderUserId: v.optional(v.id("users")),
    senderAgentParticipantId: v.optional(v.id("dmParticipants")),
    // Client-generated idempotency key; retries of a committed send return the
    // original message instead of inserting a duplicate.
    clientMessageId: v.optional(v.string()),
    contentJson: v.any(),
    // Sent through the sender's own AI (the MCP), not typed by them: shown as
    // "via AI" to both people.
    viaAi: v.optional(v.boolean()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_conversation", ["conversationId"])
    .index("by_conversation_seq", ["conversationId", "seq"])
    .index("by_conversation_clientMessageId", ["conversationId", "clientMessageId"])
    .index("by_senderUser", ["senderUserId"])
    // One send from the Mac belongs to one conversation (macInbox.ts).
    .index("by_sender_clientMessageId", ["senderUserId", "clientMessageId"]),

  // A file sent in a direct message. The sender reserves a row, the server
  // stores the bytes itself, and one send claims the row for one message.
  // Nothing here is trusted from the browser: not the storage id, the size
  // or the type.
  dmAttachments: defineTable({
    uploaderUserId: v.id("users"),
    conversationId: v.optional(v.id("dmConversations")),
    // A first message to someone: the conversation does not exist yet.
    targetUserId: v.optional(v.id("users")),
    messageId: v.optional(v.id("dmMessages")),
    uploadMessageKey: v.string(),
    uploadExpiresAt: v.number(),
    status: v.union(v.literal("pending"), v.literal("sent"), v.literal("failed")),
    attachmentKind: v.union(v.literal("image"), v.literal("video"), v.literal("file")),
    name: v.string(),
    mimeType: v.string(),
    sizeBytes: v.number(),
    width: v.optional(v.number()),
    height: v.optional(v.number()),
    storageId: v.optional(v.id("_storage")),
    contentHash: v.optional(v.string()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_uploader_status", ["uploaderUserId", "status"])
    .index("by_storage", ["storageId"])
    .index("by_message", ["messageId"]),

  dmBlocks: defineTable({
    blockerUserId: v.id("users"),
    blockedUserId: v.id("users"),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_blocker_blocked", ["blockerUserId", "blockedUserId"])
    .index("by_blocked_blocker", ["blockedUserId", "blockerUserId"]),

  // What a person's own AI posted lately, by its words, so the same words
  // are not posted twice in a community in a day (shared/aiPostingRules.ts).
  // The words an AI sent in someone's direct messages, by person and
  // conversation, for a day: the same words to more than three people is a
  // blast (convex/directMessages.ts, checkAiDirectReply).
  aiMessageFingerprints: defineTable({
    userId: v.id("users"),
    conversationId: v.id("dmConversations"),
    fingerprint: v.string(),
    createdAt: v.number(),
  }).index("by_user_fingerprint", ["userId", "fingerprint"]),

  aiPostFingerprints: defineTable({
    userId: v.id("users"),
    communityId: v.id("communities"),
    fingerprint: v.string(),
    // The request that posted them, so that request sent again (a retry
    // after a crash) is not taken for a second post of the same words.
    key: v.optional(v.string()),
    // The post that says them (interaction:root:<id> or interaction:reply:<id>),
    // once it exists: editing it without changing its words is not a repeat.
    ref: v.optional(v.string()),
    createdAt: v.number(),
  }).index("by_user_community_fingerprint", ["userId", "communityId", "fingerprint"]),

  // Append-only invalidation hint feed for connected-app member clients
  // (`GET /apps/v1/member/changes?cursor=`). Rows are hints to refetch
  // canonical objects, pruned after 7 days by cron (Phase 1 Slice 1.4).
  communityChanges: defineTable({
    communityId: v.id("communities"),
    at: v.number(),
    kind: v.union(
      v.literal("thread.created"),
      v.literal("thread.updated"),
      v.literal("thread.deleted"),
      v.literal("reply.created"),
      v.literal("reply.updated"),
      v.literal("reply.deleted"),
      v.literal("reaction.changed"),
      v.literal("channel.pinned"),
      v.literal("event.changed"),
      v.literal("pod.changed"),
      v.literal("course.changed"),
    ),
    objectType: v.union(
      v.literal("thread"),
      v.literal("reply"),
      v.literal("channel"),
      v.literal("event"),
      v.literal("pod"),
      v.literal("course"),
    ),
    objectId: v.string(),
    parentId: v.optional(v.string()),
    channelId: v.optional(v.id("communityChannels")),
    audience: v.union(v.literal("community"), v.literal("channel"), v.literal("user")),
    userId: v.optional(v.id("users")),
  })
    .index("by_community_at", ["communityId", "at"])
    .index("by_user_at", ["communityId", "userId", "at"])
    .index("by_at", ["at"]),

  // What a person does through their own AI (the MCP) or a community's site:
  // one row per person, budget and place, counted per minute and per day
  // (convex/accessBudgets.ts; the budgets are in shared/operationCatalog.ts).
  connectedAppBudgetCounters: defineTable({
    appId: v.string(),
    minuteStartMs: v.number(),
    minuteCount: v.number(),
    dayStartMs: v.number(),
    dayCount: v.number(),
    updatedAt: v.number(),
  }).index("by_appId", ["appId"]),

  accessBudgetCounters: defineTable({
    userId: v.id("users"),
    budget: v.string(),
    scope: v.string(),
    minuteStartMs: v.number(),
    minuteCount: v.number(),
    dayStartMs: v.number(),
    dayCount: v.number(),
    // What names the last request counted (its idempotency key and its
    // whole content), so the same request sent again (a retry) is not
    // counted, or refused, a second time.
    lastKey: v.optional(v.string()),
    updatedAt: v.number(),
  }).index("by_user_budget_scope", ["userId", "budget", "scope"]),

  // No longer written (replaced by accessBudgetCounters, Nov 17 2026); kept
  // declared until its rows are cleared.
  memberWriteRateCounters: defineTable({
    userId: v.id("users"),
    windowStartMs: v.number(),
    count: v.number(),
    updatedAt: v.number(),
  }).index("by_user", ["userId"]),

  dmRateCounters: defineTable({
    userId: v.id("users"),
    kind: v.union(v.literal("message"), v.literal("conversation")),
    windowStartMs: v.number(),
    count: v.number(),
    updatedAt: v.number(),
  }).index("by_user_kind", ["userId", "kind"]),

  dmTypingPresence: defineTable({
    conversationId: v.id("dmConversations"),
    userId: v.id("users"),
    displayUntil: v.number(),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_conversation", ["conversationId"])
    .index("by_user", ["userId"])
    .index("by_conversation_user", ["conversationId", "userId"])
    .index("by_conversation_displayUntil", ["conversationId", "displayUntil"]),

  communityAgentConfigs: defineTable({
    communityId: v.id("communities"),
    landingJson: v.optional(v.any()),
    systemPrompt: v.string(),
    // Owner-set display name for the agent's taggable identity; absent means
    // the community's own name.
    agentDisplayName: v.optional(v.string()),
    // Owner off-switch for the memory agent. Absent means enabled; inference
    // admission is resolved through the canonical managed-funding policy.
    agentEnabled: v.optional(v.boolean()),
    // Community Soul: living voice and habits for shared channels and pods.
    communitySoulMd: v.optional(v.string()),
    communitySoulUpdatedAt: v.optional(v.number()),
    communitySoulUpdatedBy: v.optional(v.union(v.literal("guide"), v.literal("founder"))),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_community", ["communityId"])
    .index("by_community_updatedAt", ["communityId", "updatedAt"]),

  // Per-run event log for community agent runs (@mentions): prompts, tool
  // calls and results, and the final outcome, in sequence. The audit trail that
  // makes a run reconstructable after the fact.
  communityAgentRunEvents: defineTable({
    communityId: v.id("communities"),
    runId: v.string(),
    seq: v.number(),
    kind: v.union(
      v.literal("context_snapshot"),
      v.literal("system_prompt"),
      v.literal("wake_context"),
      v.literal("reasoning"),
      v.literal("assistant"),
      v.literal("tool_call"),
      v.literal("tool_result"),
      v.literal("input_budget"),
      v.literal("context_projection"),
      v.literal("final"),
      v.literal("error"),
    ),
    toolName: v.optional(v.string()),
    status: v.optional(v.string()),
    errorCode: v.optional(v.string()),
    content: v.string(),
    createdAt: v.number(),
  })
    .index("by_run_seq", ["runId", "seq"])
    .index("by_community_createdAt", ["communityId", "createdAt"]),

  // Community front ends: a community's own domain (exact origin). One domain
  // belongs to one community; deleting it ends sign-in there.
  communityDomains: defineTable({
    communityId: v.id("communities"),
    origin: v.string(),
    createdAt: v.number(),
    // "private": a site's private twin (<slug>--me<suffix>.<sites domain>),
    // where members' own pages live; its sessions may read personal data.
    // Absent: a site origin.
    kind: v.optional(v.union(v.literal("site"), v.literal("private"))),
  }).index("by_origin", ["origin"])
    .index("by_community", ["communityId"]),

  // Each published site deploy (polynet deploy): who put which files live where.
  // A change the owner's own AI asked for, waiting for the owner to approve it
  // in Studio (Nov 6). One kind so far: where members spend time.
  // A community's public page (its doorstep): the sales sections its owner
  // fills in (shared/communityPublicPage.ts). One row per community.
  communityPublicPages: defineTable({
    communityId: v.id("communities"),
    forYou: v.array(v.string()),
    notFor: v.array(v.string()),
    firstSteps: v.array(v.object({ title: v.string(), text: v.string() })),
    results: v.array(v.object({ quote: v.string(), name: v.string(), role: v.string() })),
    founderBio: v.string(),
    video: v.optional(v.object({ provider: v.union(v.literal("youtube"), v.literal("vimeo"), v.literal("loom")), id: v.string() })),
    guarantee: v.string(),
    objections: v.array(v.object({ question: v.string(), answer: v.string() })),
    revision: v.number(),
    updatedByUserId: v.id("users"),
    // "Draft with AI": a suggestion for the empty sections, never saved as the
    // page itself; the owner reads it into the form, edits and saves.
    draftStatus: v.optional(v.union(v.literal("drafting"), v.literal("ready"), v.literal("failed"))),
    draftRequestedAt: v.optional(v.number()),
    draftError: v.optional(v.string()),
    draft: v.optional(v.object({
      forYou: v.array(v.string()),
      notFor: v.array(v.string()),
      firstSteps: v.array(v.object({ title: v.string(), text: v.string() })),
      objections: v.array(v.object({ question: v.string(), answer: v.string() })),
    })),
    createdAt: v.number(),
    updatedAt: v.number(),
  }).index("by_community", ["communityId"]),

  communityOwnerApprovals: defineTable({
    communityId: v.id("communities"),
    kind: v.literal("member_experience"),
    requestedByUserId: v.id("users"),
    fromValue: v.string(),
    toValue: v.string(),
    status: v.union(v.literal("pending"), v.literal("approved"), v.literal("declined"), v.literal("expired"), v.literal("replaced"), v.literal("stale")),
    expiresAt: v.number(),
    decidedByUserId: v.optional(v.id("users")),
    decidedAt: v.optional(v.number()),
    createdAt: v.number(),
  }).index("by_community_kind_status", ["communityId", "kind", "status"]),

  communitySiteDeploys: defineTable({
    communityId: v.id("communities"),
    userId: v.id("users"),
    hostname: v.string(),
    fileCount: v.number(),
    totalBytes: v.number(),
    createdAt: v.number(),
  }).index("by_community_createdAt", ["communityId", "createdAt"]),

  // A member's session on a community's domain, held by the community edge in
  // an HttpOnly cookie. Only the SHA-256 of the token is stored.
  communityAppSessions: defineTable({
    tokenHash: v.string(),
    domainId: v.id("communityDomains"),
    communityId: v.id("communities"),
    userId: v.id("users"),
    expiresAt: v.number(),
    // Hash of the watch-only token the edge derives from the session token.
    watchTokenHash: v.optional(v.string()),
    // Recorded when the session is minted: "private" only on a private twin's
    // origin. Personal endpoints refuse every other session. Absent: "site".
    kind: v.optional(v.union(v.literal("site"), v.literal("private"))),
  })
    .index("by_tokenHash", ["tokenHash"])
    .index("by_watchTokenHash", ["watchTokenHash"])
    .index("by_domain_user_expiresAt", ["domainId", "userId", "expiresAt"])
    // Signing out of Polynet ends every one of the person's site sessions.
    .index("by_user", ["userId"]),

  // One-time sign-in codes from Polynet's login to a community's edge, deleted
  // when presented. Only hashes of the code and state are stored.
  communityAppHandoffs: defineTable({
    codeHash: v.string(),
    stateHash: v.string(),
    domainId: v.id("communityDomains"),
    userId: v.id("users"),
    expiresAt: v.number(),
  })
    .index("by_codeHash", ["codeHash"])
    .index("by_user_expiresAt", ["userId", "expiresAt"]),



  communityMemberSettings: defineTable({
    communityId: v.id("communities"),
    userId: v.id("users"),
    muted: v.boolean(),
    coachMuted: v.optional(v.boolean()),
    builderCoachMuted: v.optional(v.boolean()),
    mutedUntil: v.optional(v.number()),
    chatLastSeenSeq: v.optional(v.number()),
    // Timestamp boundary for the canonical chat "new messages" divider (roots order by created_at).
    chatLastSeenAt: v.optional(v.number()),
    aiFeedLastSeenAt: v.optional(v.number()),
    // Latest mention-of-me the user has seen in this community (the mention
    // ping clears when they open the community chat).
    mentionsLastSeenAt: v.optional(v.number()),
    resourcesLastSeenAt: v.optional(v.number()),
    eventsLastSeenAt: v.optional(v.number()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_user", ["userId"])
    .index("by_community", ["communityId"])
    .index("by_community_user", ["communityId", "userId"]),

  // One durable, monotonic position per member and community chat stream.
  // The requested position is always re-authorized and clamped to the
  // server-visible chat head before this projection advances.
  communityReadCursors: defineTable({
    communityId: v.id("communities"),
    channelId: v.id("communityChannels"),
    userId: v.id("users"),
    streamKind: v.literal("chat"),
    seenThroughAt: v.number(),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_user", ["userId"])
    .index("by_community", ["communityId"])
    .index("by_community_user", ["communityId", "userId"])
    .index("by_community_user_stream", ["communityId", "userId", "streamKind"])
    .index("by_community_channel_user_stream", ["communityId", "channelId", "userId", "streamKind"]),

  communityResources: defineTable({
    communityId: v.id("communities"),
    moduleId: v.optional(v.id("communityResourceModules")),
    createdByUserId: v.id("users"),
    type: v.string(),
    role: v.optional(v.union(v.literal("page"), v.literal("source"))),
    status: v.optional(
      v.union(
        v.literal("draft"),
        v.literal("review"),
        v.literal("published"),
        v.literal("processing"),
        v.literal("failed"),
      ),
    ),
    sourceResourceId: v.optional(v.id("communityResources")),
    title: v.string(),
    bodyMd: v.optional(v.string()),
    bodyChars: v.optional(v.number()),
    bodyHash: v.optional(v.string()),
    bodyMigratedAt: v.optional(v.number()),
    url: v.optional(v.string()),
    fileKey: v.optional(v.string()),
    // A lesson's resources: links a member can open from the lesson (Nov 14).
    // Only on pages; the guide reads the same links as ordinary sources.
    lessonLinks: v.optional(v.array(v.object({ title: v.string(), url: v.string() }))),
    sourceIngestionStatus: v.optional(
      v.union(
        v.literal("not_required"),
        v.literal("queued"),
        v.literal("processing"),
        v.literal("ready"),
        v.literal("failed"),
      ),
    ),
    sourceIngestionKind: v.optional(
      v.union(
        v.literal("manual"),
        v.literal("url"),
        v.literal("file"),
      ),
    ),
    sourceIngestionError: v.optional(v.string()),
    sourceIngestionAttemptedAt: v.optional(v.number()),
    sourceIngestedAt: v.optional(v.number()),
    sourceIngestionLeaseId: v.optional(v.string()),
    sourceIngestionLeaseExpiresAt: v.optional(v.number()),
    sourceIngestionAttempt: v.optional(v.number()),
    sourceOriginalFilename: v.optional(v.string()),
    sourceOriginalMimeType: v.optional(v.string()),
    sourceOriginalBytes: v.optional(v.number()),
    pinned: v.boolean(),
    sortOrder: v.optional(v.number()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_community", ["communityId"])
    .index("by_community_module", ["communityId", "moduleId"])
    .index("by_community_module_sortOrder", ["communityId", "moduleId", "sortOrder"])
    .index("by_community_role_status", ["communityId", "role", "status"])
    .index("by_community_status_createdAt", ["communityId", "status", "createdAt"])
    .index("by_community_createdAt", ["communityId", "createdAt"])
    .index("by_createdBy", ["createdByUserId"]),

  communityResourceContents: defineTable({
    communityId: v.id("communities"),
    resourceId: v.id("communityResources"),
    bodyMd: v.string(),
    bodyChars: v.number(),
    bodyHash: v.string(),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_resource", ["resourceId"])
    .index("by_community_resource", ["communityId", "resourceId"])
    .index("by_community_updatedAt", ["communityId", "updatedAt"]),

  communitySourceUnits: defineTable({
    communityId: v.id("communities"),
    crawlJobId: v.id("communitySourceCrawlJobs"),
    sourceResourceId: v.optional(v.id("communityResources")),
    rootUrl: v.string(),
    unitKey: v.string(),
    unitKind: v.union(v.literal("page"), v.literal("virtual_section")),
    title: v.optional(v.string()),
    sourceUrl: v.string(),
    parentUrl: v.optional(v.string()),
    path: v.optional(v.string()),
    order: v.number(),
    depth: v.number(),
    status: v.union(
      v.literal("ready"),
      v.literal("failed"),
      v.literal("skipped"),
    ),
    bodyChars: v.number(),
    bodyOriginalChars: v.number(),
    bodyHash: v.string(),
    bodyTruncated: v.optional(v.boolean()),
    captureMethod: v.optional(v.string()),
    error: v.optional(v.string()),
    seenCount: v.number(),
    lastSeenAt: v.number(),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_community_crawl_job", ["communityId", "crawlJobId"])
    .index("by_crawl_job_order", ["crawlJobId", "order"])
    .index("by_community_unit_key", ["communityId", "unitKey"])
    .index("by_source_resource", ["sourceResourceId"])
    .index("by_community_status_lastSeenAt", ["communityId", "status", "lastSeenAt"]),

  communitySourceUnitContents: defineTable({
    communityId: v.id("communities"),
    sourceUnitId: v.id("communitySourceUnits"),
    bodyMd: v.string(),
    bodyChars: v.number(),
    bodyHash: v.string(),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_source_unit", ["sourceUnitId"])
    .index("by_community_source_unit", ["communityId", "sourceUnitId"])
    .index("by_community_updatedAt", ["communityId", "updatedAt"]),

  communitySourceCrawlJobs: defineTable({
    communityId: v.id("communities"),
    createdByUserId: v.id("users"),
    provider: v.union(v.literal("simple"), v.literal("crawl4ai"), v.literal("firecrawl")),
    rootUrl: v.string(),
    status: v.union(
      v.literal("queued"),
      v.literal("crawling"),
      v.literal("saving_sources"),
      v.literal("ready"),
      v.literal("failed"),
    ),
    maxPages: v.number(),
    maxDepth: v.number(),
    pageCount: v.number(),
    readyPageCount: v.number(),
    failedPageCount: v.number(),
    savedSourceCount: v.number(),
    skippedSourceCount: v.number(),
    sourceResourceIds: v.optional(v.array(v.id("communityResources"))),
    error: v.optional(v.string()),
    startedAt: v.optional(v.number()),
    completedAt: v.optional(v.number()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_community_createdAt", ["communityId", "createdAt"])
    .index("by_community_status_createdAt", ["communityId", "status", "createdAt"])
    .index("by_createdBy", ["createdByUserId"]),

  communityResourceModules: defineTable({
    communityId: v.id("communities"),
    createdByUserId: v.id("users"),
    status: v.optional(v.union(v.literal("draft"), v.literal("live"))),
    name: v.string(),
    descriptionMd: v.optional(v.string()),
    bannerUrl: v.optional(v.string()),
    bannerStorageId: v.optional(v.id("_storage")),
    bannerFocusX: v.optional(v.number()),
    bannerFocusY: v.optional(v.number()),
    bannerZoom: v.optional(v.number()),
    sortOrder: v.number(),
    // When the course last went from draft to published: the moment its
    // lessons became new to members (the Knowledge dot). updatedAt moves on
    // every rename and reorder, so it can't say this.
    publishedAt: v.optional(v.number()),
    progressIndexedAt: v.optional(v.number()),
    progressBackfillStartedAt: v.optional(v.number()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_community", ["communityId"])
    .index("by_community_sortOrder", ["communityId", "sortOrder"])
    .index("by_community_publishedAt", ["communityId", "publishedAt"])
    .index("by_createdBy", ["createdByUserId"]),

  communityResourceBuilderChangesets: defineTable({
    communityId: v.id("communities"),
    createdByUserId: v.id("users"),
    idempotencyKey: v.optional(v.string()),
    status: v.union(
      v.literal("staged"),
      v.literal("approved"),
      v.literal("applied"),
      v.literal("rejected"),
      v.literal("failed"),
      v.literal("expired"),
    ),
    summary: v.string(),
    operations: v.array(v.any()),
    preflight: v.any(),
    result: v.optional(v.any()),
    error: v.optional(v.string()),
    createdAt: v.number(),
    updatedAt: v.number(),
    approvedAt: v.optional(v.number()),
    approvedByUserId: v.optional(v.id("users")),
    rejectedAt: v.optional(v.number()),
    rejectedByUserId: v.optional(v.id("users")),
    appliedAt: v.optional(v.number()),
    appliedByUserId: v.optional(v.id("users")),
  })
    .index("by_community_status_createdAt", ["communityId", "status", "createdAt"])
    .index("by_community_createdAt", ["communityId", "createdAt"])
    .index("by_community_creator_idempotencyKey", [
      "communityId",
      "createdByUserId",
      "idempotencyKey",
    ])
    .index("by_createdBy", ["createdByUserId"]),

  polynetCanonicalOperationReceipts: defineTable({
    connectedAppId: v.optional(v.string()),
    communityId: v.id("communities"),
    userId: v.id("users"),
    principalKind: v.union(
      v.literal("community_agent_for_member"),
      v.literal("external_mcp"),
      v.literal("community_agent"),
      v.literal("community_app"),
    ),
    toolName: v.union(v.literal("polynet_write"), v.literal("polynet_call")),
    idempotencyKey: v.string(),
    requestFingerprint: v.string(),
    status: v.union(
      v.literal("executing"),
      v.literal("completed"),
      v.literal("failed"),
    ),
    attemptToken: v.optional(v.string()),
    attemptCount: v.optional(v.number()),
    leaseExpiresAt: v.optional(v.number()),
    result: v.optional(v.any()),
    lastErrorCode: v.optional(v.string()),
    lastErrorMessage: v.optional(v.string()),
    failedAt: v.optional(v.number()),
    createdAt: v.number(),
    updatedAt: v.number(),
  }).index("by_scope_key", [
    "communityId",
    "userId",
    "principalKind",
    "toolName",
    "idempotencyKey",
  ]),

  communityEvents: defineTable({
    communityId: v.id("communities"),
    createdByUserId: v.id("users"),
    title: v.string(),
    descriptionMd: v.optional(v.string()),
    startsAt: v.number(),
    endsAt: v.optional(v.number()),
    timezone: v.string(),
    locationType: v.union(v.literal("online"), v.literal("physical"), v.literal("tbd")),
    locationLabel: v.optional(v.string()),
    url: v.optional(v.string()),
    callRoomProvider: v.optional(v.union(v.literal("external"), v.literal("polynet"))),
    callRecordingEnabled: v.optional(v.boolean()),
    callVisibility: v.optional(v.union(v.literal("members"), v.literal("hosts_only"))),
    visibility: v.union(v.literal("members"), v.literal("public")),
    // A pod's call: visible only to people who can enter that pod
    // (convex/communityEventAudience.ts is the one rule).
    podChannelId: v.optional(v.id("communityChannels")),
    status: v.union(v.literal("live"), v.literal("cancelled")),
    cancellationNote: v.optional(v.string()),
    cancelledAt: v.optional(v.number()),
    cancelledOccurrences: v.optional(
      v.array(
        v.object({
          startsAt: v.number(),
          cancelledAt: v.number(),
          cancelledByUserId: v.optional(v.id("users")),
          note: v.optional(v.string()),
        }),
      ),
    ),
    recurrenceFrequency: v.optional(v.union(v.literal("none"), v.literal("daily"), v.literal("weekly"), v.literal("monthly"))),
    recurrenceInterval: v.optional(v.number()),
    recurrenceUntil: v.optional(v.number()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_community", ["communityId"])
    .index("by_community_startsAt", ["communityId", "startsAt"])
    .index("by_community_status_startsAt", ["communityId", "status", "startsAt"])
    .index("by_community_status_endsAt", ["communityId", "status", "endsAt"])
    .index("by_community_status_recurrenceFrequency_startsAt", ["communityId", "status", "recurrenceFrequency", "startsAt"])
    .index("by_community_status_updatedAt", ["communityId", "status", "updatedAt"])
    .index("by_status_startsAt", ["status", "startsAt"])
    .index("by_status_recurrenceFrequency_startsAt", ["status", "recurrenceFrequency", "startsAt"])
    .index("by_pod_status_startsAt", ["podChannelId", "status", "startsAt"])
    .index("by_createdBy", ["createdByUserId"]),

  // Chief of Staff call memories (Slice 1): host-consented transcripts turned
  // into member-safe recaps and cited living notes, strictly isolated by
  // scopeKey ("community:<communityId>" or "pod:<podChannelId>"). Only
  // communityNotesStore.ts queries or inserts this table.
  communityCallMemories: defineTable({
    communityId: v.id("communities"),
    scopeKey: v.string(),
    eventId: v.id("communityEvents"),
    occurrenceStartsAt: v.number(),
    podChannelId: v.optional(v.id("communityChannels")),
    title: v.string(),
    replayUrl: v.optional(v.string()),
    visibility: v.optional(v.union(v.literal("members"), v.literal("hosts_only"))),
    recordingStorageKey: v.optional(v.string()),
    recordingDurationSeconds: v.optional(v.number()),
    recordingStatus: v.optional(
      v.union(v.literal("recording"), v.literal("ready"), v.literal("failed")),
    ),
    // Public chat typed during a Polynet Room call (RealtimeKit export).
    chatMessages: v.optional(
      v.array(v.object({ atMs: v.number(), name: v.string(), text: v.string() })),
    ),
    chatImportedAt: v.optional(v.number()),
    consentConfirmedAt: v.number(),
    consentConfirmedByUserId: v.id("users"),
    transcriptText: v.string(),
    summaryMd: v.string(),
    takeaways: v.array(v.string()),
    decisions: v.array(v.string()),
    actionItems: v.array(v.string()),
    openQuestions: v.array(v.string()),
    status: v.union(v.literal("processing"), v.literal("ready"), v.literal("failed")),
    errorMessage: v.optional(v.string()),
    learnedNoteSlugs: v.optional(v.array(v.string())),
    recapPostStatus: v.optional(
      v.union(v.literal("waiting"), v.literal("posted"), v.literal("skipped")),
    ),
    recapPostDraftMd: v.optional(v.string()),
    recapPostChannelId: v.optional(v.id("communityChannels")),
    recapPostRootId: v.optional(v.id("communityInteractionRoots")),
    recapPostUpdatedAt: v.optional(v.number()),
    createdByUserId: v.id("users"),
    updatedByUserId: v.id("users"),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_scope_event_occurrence", ["scopeKey", "eventId", "occurrenceStartsAt"])
    .index("by_scope_updatedAt", ["scopeKey", "updatedAt"])
    .index("by_scope_occurrence", ["scopeKey", "occurrenceStartsAt"])
    .index("by_scope_recapPostStatus_updatedAt", ["scopeKey", "recapPostStatus", "updatedAt"]),

  communityCallFollowups: defineTable({
    communityId: v.id("communities"),
    scopeKey: v.string(),
    eventId: v.id("communityEvents"),
    occurrenceStartsAt: v.number(),
    nudgedUserId: v.optional(v.id("users")),
    nudgedAt: v.optional(v.number()),
    dismissedByUserId: v.optional(v.id("users")),
    dismissedAt: v.optional(v.number()),
    updatedAt: v.number(),
  })
    .index("by_scope_event_occurrence", ["scopeKey", "eventId", "occurrenceStartsAt"])
    .index("by_scope_updatedAt", ["scopeKey", "updatedAt"]),

  // Built-in Polynet Call Rooms (Cloudflare RealtimeKit): one row per event
  // occurrence, created lazily on first Join so every Friday has an exact 1:1
  // Cloudflare meeting ID for webhooks, attendance, and automatic Call Memory.
  communityCallRooms: defineTable({
    communityId: v.id("communities"),
    scopeKey: v.string(),
    eventId: v.id("communityEvents"),
    occurrenceStartsAt: v.number(),
    podChannelId: v.optional(v.id("communityChannels")),
    provider: v.literal("cloudflare_realtimekit"),
    providerMeetingId: v.string(),
    latestSessionId: v.optional(v.string()),
    status: v.union(
      v.literal("live"),
      v.literal("ended"),
      v.literal("transcribing"),
      v.literal("completed"),
      v.literal("failed"),
    ),
    transcribeOnEnd: v.boolean(),
    recordOnStart: v.boolean(),
    createdByUserId: v.id("users"),
    attendedUserIds: v.array(v.id("users")),
    startedAt: v.number(),
    endedAt: v.optional(v.number()),
    durationSeconds: v.optional(v.number()),
    estimatedParticipantMinutes: v.optional(v.number()),
    callMemoryId: v.optional(v.id("communityCallMemories")),
    failureMessage: v.optional(v.string()),
    lastWebhookUuid: v.optional(v.string()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_event_occurrence", ["eventId", "occurrenceStartsAt"])
    .index("by_providerMeetingId", ["providerMeetingId"])
    .index("by_community_startedAt", ["communityId", "startedAt"])
    .index("by_scope_event_occurrence", ["scopeKey", "eventId", "occurrenceStartsAt"]),

  communityEvidenceRetrievalLogs: defineTable({
    communityId: v.id("communities"),
    userId: v.id("users"),
    surface: v.union(
      v.literal("member_agent_dock"),
      v.literal("coding_harness"),
      v.literal("external_mcp"),
      v.literal("community_concierge"),
    ),
    capability: v.union(
      v.literal("community_repository_search"),
      v.literal("community_chat_search"),
      v.literal("community_chat_read"),
      v.literal("community_resources_search"),
      v.literal("community_resources_read"),
      v.literal("community_resource_read"),
      v.literal("community_ai_feed_search"),
      v.literal("community_ai_feed_read"),
    ),
    // Compatibility only for rows written before the metadata-only audit
    // contract. New retrieval logs must not copy raw search text.
    query: v.optional(v.string()),
    resultRefs: v.array(v.string()),
    createdAt: v.number(),
  })
    .index("by_community_createdAt", ["communityId", "createdAt"])
    .index("by_user_createdAt", ["userId", "createdAt"])
    .index("by_community_surface_createdAt", ["communityId", "surface", "createdAt"]),









  memberAgentChannels: defineTable({
    ownerId: v.id("users"),
    scopeKey: v.optional(v.union(v.literal("global"), v.literal("community"))),
    communityId: v.optional(v.id("communities")),
    activeEpisodeId: v.optional(v.id("memberAgentEpisodes")),
    communityNameSnapshot: v.optional(v.string()),
    communityDeletedAt: v.optional(v.number()),
    nextOrdinal: v.number(),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_owner_scope", ["ownerId", "scopeKey"])
    .index("by_owner_scope_community", ["ownerId", "scopeKey", "communityId"])
    .index("by_owner", ["ownerId"])
    .index("by_owner_community", ["ownerId", "communityId"])
    .index("by_community", ["communityId"])
    .index("by_community_updatedAt", ["communityId", "updatedAt"]),

  memberAgentEpisodes: defineTable({
    channelId: v.id("memberAgentChannels"),
    threadId: v.id("threads"),
    ordinal: v.number(),
    status: v.union(v.literal("active"), v.literal("closed")),
    startedAt: v.number(),
    closedAt: v.optional(v.number()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_channel_ordinal", ["channelId", "ordinal"])
    .index("by_thread", ["threadId"]),

  threads: defineTable({
    connectedAppId: v.optional(v.string()),
    ownerId: v.id("users"),
    // Retired Nov 5 (agent no longer writes community notes): nothing writes
    // or reads it; dropped with the next table-drop release.
    privateSourceSeenAtSeq: v.optional(v.number()),
    threadKey: v.optional(v.string()),
    title: v.optional(v.string()),
    titleSource: v.union(v.literal("auto"), v.literal("manual")),
    communityId: v.optional(v.string()),
    modelId: v.optional(v.string()),
    contextVersion: v.optional(v.number()),
    workingState: v.optional(
      v.object({
        version: v.optional(v.number()),
        goal: v.optional(v.string()),
        status: v.optional(
          v.union(
            v.literal("idle"),
            v.literal("in_progress"),
            v.literal("blocked"),
            v.literal("needs_verification"),
            v.literal("complete"),
          ),
        ),
        currentStep: v.optional(v.string()),
        plan: v.optional(v.array(v.string())),
        completedSteps: v.optional(v.array(v.string())),
        decisions: v.optional(v.array(v.string())),
        openQuestions: v.optional(v.array(v.string())),
        focusFiles: v.optional(v.array(v.string())),
        lastResult: v.optional(v.string()),
        verificationStatus: v.optional(
          v.union(
            v.literal("not_needed"),
            v.literal("needed"),
            v.literal("passed"),
            v.literal("failed"),
          ),
        ),
        filesTouched: v.optional(v.array(v.string())),
        filesChanged: v.array(v.string()),
        verifiedFindings: v.array(v.string()),
        recentActions: v.optional(v.array(v.string())),
        lastDiagnostic: v.optional(v.string()),
        openIssue: v.optional(v.string()),
        blocker: v.optional(v.string()),
        nextAction: v.optional(v.string()),
        updatedAt: v.number(),
      }),
    ),
    latestUserVisibleCompletedRunId: v.optional(v.string()),
    lastSeenUserVisibleCompletedRunId: v.optional(v.string()),
    characterSlug: v.optional(v.string()),
    characterId: v.optional(v.id("communityCharacters")),
    lastSeq: v.optional(v.number()),
    createdAt: v.number(),
    updatedAt: v.number(),
    archivedAt: v.optional(v.number()),
  })
    .index("by_app_member", ["connectedAppId", "ownerId", "communityId"])
    .index("by_app_member_character", ["connectedAppId", "ownerId", "communityId", "characterSlug"])
    .index("by_app_member_character_id", ["connectedAppId", "ownerId", "communityId", "characterId"])
    .index("by_owner", ["ownerId"])
    .index("by_owner_updatedAt", ["ownerId", "updatedAt"])
    .index("by_owner_threadKey", ["ownerId", "threadKey"]),

  cloudMessages: defineTable({
    connectedAppId: v.optional(v.string()),
    ownerId: v.id("users"),
    threadId: v.id("threads"),
    messageKey: v.string(),
    seq: v.number(),
    role: v.union(v.literal("user"), v.literal("assistant"), v.literal("system")),
    contentJson: v.any(),
    engineId: v.optional(v.string()),
    modelId: v.optional(v.string()),
    runId: v.optional(v.string()),
    createdAt: v.number(),
  })
    .index("by_app_thread_seq", ["connectedAppId", "threadId", "ownerId", "seq"])
    .index("by_thread", ["threadId"])
    .index("by_thread_seq", ["threadId", "seq"])
    .index("by_owner_messageKey", ["ownerId", "messageKey"]),

  cloudThreadAttachments: defineTable({
    ownerId: v.id("users"),
    threadId: v.id("threads"),
    storageId: v.id("_storage"),
    messageKey: v.string(),
    status: v.union(v.literal("pending"), v.literal("attached")),
    attachedMessageId: v.optional(v.id("cloudMessages")),
    name: v.string(),
    mime: v.string(),
    size: v.number(),
    width: v.optional(v.number()),
    height: v.optional(v.number()),
    createdAt: v.number(),
  })
    .index("by_owner_thread_storage", ["ownerId", "threadId", "storageId"])
    .index("by_owner_messageKey", ["ownerId", "messageKey"])
    .index("by_owner_createdAt", ["ownerId", "createdAt"])
    .index("by_storage", ["storageId"])
    .index("by_thread", ["threadId"]),

  cloudThreadAttachmentUploadTickets: defineTable({
    ownerId: v.id("users"),
    threadId: v.id("threads"),
    ticketKey: v.string(),
    messageKey: v.string(),
    claimedStorageId: v.optional(v.id("_storage")),
    createdAt: v.number(),
    expiresAt: v.number(),
    claimedAt: v.optional(v.number()),
  })
    .index("by_owner_ticketKey", ["ownerId", "ticketKey"])
    .index("by_owner_createdAt", ["ownerId", "createdAt"])
    .index("by_thread", ["threadId"]),

  runtimeRuns: defineTable({
    connectedAppId: v.optional(v.string()),
    ownerId: v.id("users"),
    threadId: v.id("threads"),
    runId: v.string(),
    lane: v.string(),
    visibility: v.optional(v.union(v.literal("user_visible"), v.literal("internal_hidden"))),
    internalFollowupKind: v.optional(v.string()),
    communityId: v.optional(v.id("communities")),
    communityContextVersion: v.optional(v.number()),
    modelId: v.optional(v.string()),
    engineId: v.optional(v.string()),
    executionMode: v.optional(v.string()),
    contractName: v.optional(v.string()),
    contractVersion: v.optional(v.string()),
    harnessProfile: v.optional(v.string()),
    harnessProfileSource: v.optional(v.string()),
    capabilityFamilies: v.optional(v.array(v.string())),
    accountPlan: v.optional(v.union(v.literal("free"), v.literal("premium"))),
    runtimeHarnessTelemetrySummary: v.optional(v.any()),
    startedContextSnapshot: v.optional(v.any()),
    activeContextSnapshot: v.optional(v.any()),
    activeContextSnapshotUpdatedAt: v.optional(v.number()),
    finishedContextSnapshot: v.optional(v.any()),
    pendingUserSteering: v.optional(
      v.array(
        v.object({
          text: v.string(),
          receivedAt: v.number(),
          messageKey: v.optional(v.string()),
        }),
      ),
    ),
    stopRequestedAt: v.optional(v.number()),
    stopReason: v.optional(v.string()),
    parkedQuestionId: v.optional(v.id("communityGuideQuestions")),
    parkedAt: v.optional(v.number()),
    status: v.union(
      v.literal("running"),
      v.literal("waiting_approval"),
      v.literal("ok"),
      v.literal("error"),
      v.literal("cancelled"),
    ),
    reason: v.optional(v.string()),
    errorCode: v.optional(v.string()),
    errorMessage: v.optional(v.string()),
    lastEventSeq: v.number(),
    startedAt: v.number(),
    finishedAt: v.optional(v.number()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_app_owner_run", ["connectedAppId", "ownerId", "runId"])
    .index("by_owner_runId", ["ownerId", "runId"])
    .index("by_thread_status_startedAt", ["threadId", "status", "startedAt"])
    .index("by_thread_startedAt", ["threadId", "startedAt"])
    .index("by_owner_startedAt", ["ownerId", "startedAt"])
    .index("by_status_startedAt", ["status", "startedAt"])
    .index("by_status_updatedAt", ["status", "updatedAt"]),

  runtimeRunEvents: defineTable({
    ownerId: v.id("users"),
    threadId: v.id("threads"),
    runId: v.string(),
    seq: v.number(),
    eventType: v.string(),
    eventKey: v.optional(v.string()),
    payload: v.any(),
    createdAt: v.number(),
  })
    .index("by_owner_run_seq", ["ownerId", "runId", "seq"])
    .index("by_thread_run_seq", ["threadId", "runId", "seq"])
    .index("by_owner_run_eventKey", ["ownerId", "runId", "eventKey"])
    .index("by_eventType_createdAt", ["eventType", "createdAt"]),

});
