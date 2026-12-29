import Stripe from "stripe";
import { internal } from "./_generated/api";
import { action, internalMutation, internalQuery } from "./_generated/server";
import { v } from "convex/values";
import {
  getStripeClient,
  readStripeConnectClientIdOptional,
  readStripeExpectsLiveMode,
} from "./stripeCore";
import { buildCommunityTabPath, buildSettingsPath } from "../shared/webAppRouteState";
import {
  buildStripeConnectAccountSnapshot,
  isStripeConnectAccountDeauthorized,
  normalizeOptionalStripeConnectString,
  normalizeStripeConnectRequirementList,
} from "./stripeConnectAccountCore";
import { recordCriticalAuditEventBestEffort } from "./criticalAudit";
import { readCanonicalPublicAppOrigin } from "./publicAppUrl";
import {
  getStripeConnectCountryPolicy,
  isSupportedStripeConnectCountry,
  normalizeStripeConnectCountry,
} from "../shared/stripeConnectCountries";

const STRIPE_CONNECT_CONTEXT_VALIDATOR = v.union(
  v.literal("account"),
  v.literal("community"),
);
const STRIPE_CONNECT_ACCOUNT_TYPE_VALIDATOR = v.union(
  v.literal("express"),
  v.literal("standard"),
);
const STRIPE_CONNECT_OAUTH_STATE_TTL_MS = 15 * 60 * 1000;
const STRIPE_STANDARD_DASHBOARD_URL = "https://dashboard.stripe.com";

export function buildStripeConnectOAuthCallbackUrl(origin = readCanonicalPublicAppOrigin()): string {
  return `${origin.replace(/\/+$/, "")}/stripe/connect/callback`;
}

function generateStripeConnectOAuthState(): string {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return `scoa_${toHex(bytes.buffer)}`;
}

function buildStripeConnectSettingsReturnPath(args: {
  context: "account" | "community";
  communitySlug?: string | null;
  action?: "return" | "refresh";
}): string {
  const fallbackPath = buildSettingsPath("account");
  const communitySettingsPath =
    args.context === "community"
      ? buildCommunityTabPath(args.communitySlug ?? null, "settings")
      : null;
  const path = communitySettingsPath ?? fallbackPath;
  const params = new URLSearchParams();
  params.set("connect", args.action ?? "return");
  params.set("connect_context", args.context);
  if (args.context === "community") {
    const slug = String(args.communitySlug ?? "").trim();
    if (slug) params.set("community_slug", slug);
  }
  return `${path}?${params.toString()}`;
}

function buildStripeConnectRedirectUrls(args: {
  context: "account" | "community";
  communitySlug?: string | null;
}): { refreshUrl: string; returnUrl: string } {
  const origin = readCanonicalPublicAppOrigin();
  const fallbackPath = buildSettingsPath("account");
  const communitySettingsPath =
    args.context === "community"
      ? buildCommunityTabPath(args.communitySlug ?? null, "settings")
      : null;
  const path = communitySettingsPath ?? fallbackPath;
  const buildUrl = (action: "refresh" | "return") => {
    const url = new URL(`${origin}${path}`);
    url.searchParams.set("connect", action);
    url.searchParams.set("connect_context", args.context);
    if (args.context === "community") {
      const slug = String(args.communitySlug ?? "").trim();
      if (slug) url.searchParams.set("community_slug", slug);
    }
    return url.toString();
  };
  return {
    refreshUrl: buildUrl("refresh"),
    returnUrl: buildUrl("return"),
  };
}

type StripeConnectOnboardingStage =
  | "resolve_actor"
  | "validate_country"
  | "check_payout_access"
  | "load_existing_connect_account"
  | "retrieve_connect_account"
  | "create_connect_account"
  | "create_standard_oauth_state"
  | "exchange_standard_oauth_code"
  | "sync_connect_account"
  | "create_express_login_link"
  | "create_onboarding_account_link";

type NormalizedStripeConnectOnboardingError = {
  publicMessage: string;
  errorCode: string;
  errorMessage: string;
  stripeErrorType?: string;
  stripeErrorCode?: string;
  stripeRequestId?: string;
  stripeStatusCode?: number;
};

function normalizeDiagnosticString(value: unknown, fallback = ""): string {
  const normalized = String(value ?? "").trim();
  return normalized || fallback;
}

function normalizeStripeConnectOnboardingError(error: unknown): NormalizedStripeConnectOnboardingError {
  const candidate = error as {
    code?: unknown;
    message?: unknown;
    requestId?: unknown;
    request_id?: unknown;
    statusCode?: unknown;
    status?: unknown;
    type?: unknown;
  };
  const rawMessage =
    normalizeDiagnosticString(candidate?.message) ||
    (error instanceof Error ? normalizeDiagnosticString(error.message) : normalizeDiagnosticString(error));
  if (rawMessage === "stripe_connect_payouts_only") {
    return {
      publicMessage: "A new Stripe account here can only receive payouts. Paid memberships need direct card payments. Contact Polynet support for help.",
      errorCode: rawMessage,
      errorMessage: rawMessage,
    };
  }
  const stripeErrorCode = normalizeDiagnosticString(candidate?.code);
  const stripeErrorType = normalizeDiagnosticString(candidate?.type);
  const stripeRequestId = normalizeDiagnosticString(candidate?.requestId ?? candidate?.request_id);
  const statusCandidate = Number(candidate?.statusCode ?? candidate?.status);
  const stripeStatusCode = Number.isFinite(statusCandidate) && statusCandidate > 0
    ? Math.floor(statusCandidate)
    : undefined;
  const lower = rawMessage.toLowerCase();
  const errorCode =
    stripeErrorCode ||
    (lower.includes("responsibilities of managing losses") || lower.includes("ongoing compliance")
      ? "stripe_connect_platform_profile_incomplete"
      : lower.includes("no such account") || lower.includes("resource_missing")
        ? "stripe_connect_account_missing"
        : lower.includes("account link")
          ? "stripe_connect_account_link_failed"
          : "stripe_connect_onboarding_failed");
  return {
    publicMessage:
      "Stripe Connect setup could not be opened. We logged a diagnostic, and you can retry setup in a minute.",
    errorCode,
    errorMessage: rawMessage || errorCode,
    stripeErrorType: stripeErrorType || undefined,
    stripeErrorCode: stripeErrorCode || undefined,
    stripeRequestId: stripeRequestId || undefined,
    stripeStatusCode,
  };
}

function stripeConnectAccountCanBeRecreated(error: unknown): boolean {
  const candidate = error as {
    code?: unknown;
    message?: unknown;
    statusCode?: unknown;
    status?: unknown;
    type?: unknown;
  };
  const stripeErrorCode = normalizeDiagnosticString(candidate?.code).toLowerCase();
  const stripeErrorType = normalizeDiagnosticString(candidate?.type).toLowerCase();
  const rawMessage =
    normalizeDiagnosticString(candidate?.message) ||
    (error instanceof Error ? normalizeDiagnosticString(error.message) : normalizeDiagnosticString(error));
  const lowerMessage = rawMessage.toLowerCase();
  const statusCandidate = Number(candidate?.statusCode ?? candidate?.status);
  const stripeStatusCode = Number.isFinite(statusCandidate) && statusCandidate > 0
    ? Math.floor(statusCandidate)
    : undefined;

  return (
    stripeErrorCode === "account_invalid" ||
    stripeErrorCode === "resource_missing" ||
    (stripeErrorType === "stripepermissionerror" &&
      lowerMessage.includes("does not have access to account")) ||
    (stripeStatusCode === 403 && lowerMessage.includes("application access may have been revoked"))
  );
}

function toHex(bytes: ArrayBuffer): string {
  return Array.from(new Uint8Array(bytes))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

async function sha256HexText(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return toHex(digest);
}

function stableStripeConnectFingerprintValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => stableStripeConnectFingerprintValue(item));
  }
  if (value && typeof value === "object") {
    const output: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (item === undefined) continue;
      output[key] = stableStripeConnectFingerprintValue(item);
    }
    return Object.fromEntries(
      Object.entries(output).sort(([left], [right]) => left.localeCompare(right)),
    );
  }
  return value;
}

function stableStripeConnectFingerprintJson(value: unknown): string {
  return JSON.stringify(stableStripeConnectFingerprintValue(value));
}

function buildStripeConnectAccountCreateParams(args: {
  userId: unknown;
  country: string;
  context: "community" | "account";
}): Stripe.AccountCreateParams {
  const country = normalizeStripeConnectCountry(args.country);
  if (!country) throw new Error("stripe_connect_country_required");
  const policy = getStripeConnectCountryPolicy(country);
  if (!policy) throw new Error("stripe_connect_country_required");
  // Only new accounts for paid memberships need this preflight. Maintaining
  // an existing payout destination and Standard OAuth use their own paths.
  if (args.context === "community" && !policy.requestCardPayments) {
    throw new Error("stripe_connect_payouts_only");
  }
  return {
    type: policy.accountType,
    country,
    capabilities: {
      ...(policy.requestCardPayments ? { card_payments: { requested: true } } : {}),
      ...(policy.requestTransfers ? { transfers: { requested: true } } : {}),
    },
    tos_acceptance: policy.serviceAgreement === "recipient"
      ? { service_agreement: "recipient" }
      : undefined,
    metadata: {
      user_id: String(args.userId),
    },
  };
}

async function buildStripeConnectAccountCreateIdempotencyKey(args: {
  userId: unknown;
  country: string;
  existingStripeAccountId?: string | null;
  createParams: Stripe.AccountCreateParams;
}): Promise<string> {
  const country = normalizeStripeConnectCountry(args.country) ?? "unknown";
  const mode = normalizeDiagnosticString(args.existingStripeAccountId) ? "replace" : "create";
  const scopeFingerprint = (await sha256HexText(
    stableStripeConnectFingerprintJson({
      mode,
      userId: String(args.userId ?? ""),
      existingStripeAccountId: normalizeDiagnosticString(args.existingStripeAccountId),
      country,
    }),
  )).slice(0, 32);
  const payloadFingerprint = (await sha256HexText(
    stableStripeConnectFingerprintJson(args.createParams),
  )).slice(0, 32);
  return `polynet-connect-account:v3:${mode}:s_${scopeFingerprint}:p_${payloadFingerprint}`;
}

function stripeConnectCountryCanBeRecreated(account: Stripe.Account): boolean {
  return (
    account.details_submitted !== true &&
    account.charges_enabled !== true &&
    account.payouts_enabled !== true
  );
}

async function recordStripeConnectOnboardingFailureDiagnostic(args: {
  ctx: any;
  userId?: unknown;
  context: "account" | "community";
  communitySlug?: string | null;
  country?: string | null;
  stage: StripeConnectOnboardingStage;
  stripeAccountId?: string | null;
  startedAtMs: number;
  error: unknown;
}) {
  const nowMs = Date.now();
  const normalized = normalizeStripeConnectOnboardingError(args.error);
  const stripeAccountId = normalizeDiagnosticString(args.stripeAccountId);
  const metadata = {
    context: args.context,
    communitySlug: normalizeDiagnosticString(args.communitySlug),
    country: normalizeDiagnosticString(args.country),
    stage: args.stage,
    stripeAccountId,
    stripeErrorType: normalized.stripeErrorType ?? "",
    stripeErrorCode: normalized.stripeErrorCode ?? "",
    stripeRequestId: normalized.stripeRequestId ?? "",
    stripeStatusCode: normalized.stripeStatusCode ?? 0,
    errorMessage: normalized.errorMessage,
  };
  const platformDiagnosticEventKey =
    `billing.stripe_connect_onboarding_failed:${String(args.userId ?? "unknown")}:${args.stage}:${nowMs}`;
  const criticalAuditEventKey =
    `stripe_connect_onboarding_failed:${String(args.userId ?? "unknown")}:${args.stage}:${nowMs}`;
  try {
    await args.ctx.runMutation((internal as any).platformDiagnostics.recordPlatformDiagnosticEventInternal, {
      eventKey: platformDiagnosticEventKey,
      eventType: "billing.stripe_connect_onboarding_failed",
      subsystem: "billing",
      severity: "error",
      status: "failed",
      surface: args.context === "community" ? "community_settings" : "account_settings",
      userId: args.userId,
      latencyMs: Math.max(0, nowMs - args.startedAtMs),
      errorCode: normalized.errorCode,
      metadata,
      createdAt: nowMs,
    });
  } catch (diagnosticError) {
    console.error("stripe_connect_onboarding_diagnostic_record_failed", {
      eventType: "billing.stripe_connect_onboarding_failed",
      eventKey: platformDiagnosticEventKey,
      error: diagnosticError instanceof Error ? diagnosticError.message : String(diagnosticError),
    });
  }
  try {
    await args.ctx.runMutation((internal as any).criticalAudit.recordCriticalAuditEventInternal, {
      eventKey: criticalAuditEventKey,
      eventType: "stripe_connect_onboarding_failed",
      severity: "error",
      status: "failed",
      actorUserId: args.userId,
      subjectUserId: args.userId,
      provider: "stripe",
      providerObjectId: stripeAccountId || normalized.stripeRequestId,
      metadata,
      createdAt: nowMs,
    });
  } catch (auditError) {
    console.error("stripe_connect_onboarding_audit_record_failed", {
      eventType: "stripe_connect_onboarding_failed",
      eventKey: criticalAuditEventKey,
      error: auditError instanceof Error ? auditError.message : String(auditError),
    });
  }
  throw new Error(normalized.publicMessage);
}

async function createStripeExpressAccountForUser(args: {
  stripe: Stripe;
  context: "community" | "account";
  userId: unknown;
  country: string;
  existingStripeAccountId?: string | null;
}) {
  const createParams = buildStripeConnectAccountCreateParams({
    context: args.context,
    userId: args.userId,
    country: args.country,
  });
  const idempotencyKey = await buildStripeConnectAccountCreateIdempotencyKey({
    userId: args.userId,
    country: args.country,
    existingStripeAccountId: args.existingStripeAccountId,
    createParams,
  });
  return await args.stripe.accounts.create(
    createParams,
    {
      idempotencyKey,
    },
  );
}

export const getUserStripeConnectAccountInternal = internalQuery({
  args: {
    userId: v.id("users"),
  },
  handler: async (ctx, args) => {
    const row = await ctx.db
      .query("userStripeConnectAccounts")
      .withIndex("by_user", (q) => q.eq("userId", args.userId))
      .first();
    if (!row) return null;
    return {
      userId: row.userId,
      stripeAccountId: row.stripeAccountId,
      accountType: row.accountType,
      country: row.country ?? null,
      serviceAgreement: row.serviceAgreement ?? null,
      transfersEnabled: row.transfersEnabled === true,
      status: row.status,
      detailsSubmitted: row.detailsSubmitted,
      chargesEnabled: row.chargesEnabled,
      payoutsEnabled: row.payoutsEnabled,
      requirementsCurrentlyDue: row.requirementsCurrentlyDue ?? [],
      requirementsEventuallyDue: row.requirementsEventuallyDue ?? [],
      requirementsDisabledReason: row.requirementsDisabledReason ?? null,
      deauthorizedAt: row.deauthorizedAt ?? null,
      onboardingCompleteAt: row.onboardingCompleteAt ?? null,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  },
});

export const getUserStripeConnectAccountByStripeAccountIdInternal = internalQuery({
  args: {
    stripeAccountId: v.string(),
  },
  handler: async (ctx, args) => {
    const stripeAccountId = String(args.stripeAccountId ?? "").trim();
    if (!stripeAccountId) return null;
    const row = await ctx.db
      .query("userStripeConnectAccounts")
      .withIndex("by_stripeAccountId", (q) => q.eq("stripeAccountId", stripeAccountId))
      .first();
    if (!row) return null;
    return {
      userId: row.userId,
      stripeAccountId: row.stripeAccountId,
      accountType: row.accountType,
      country: row.country ?? null,
      serviceAgreement: row.serviceAgreement ?? null,
      transfersEnabled: row.transfersEnabled === true,
      status: row.status,
      chargesEnabled: row.chargesEnabled,
      payoutsEnabled: row.payoutsEnabled,
      requirementsDisabledReason: row.requirementsDisabledReason ?? null,
      deauthorizedAt: row.deauthorizedAt ?? null,
    };
  },
});

// Exact O(1) indexed checks across every commerce surface bound to a Stripe Connect
// account (community prices, community subscriptions, paid pods, and pod payments).
// No community-count or row-count truncation: founders may own unlimited communities.
async function stripeAccountHasLiveCommerce(
  ctx: any,
  stripeAccountId: string,
): Promise<boolean> {
  const pricePoint = await ctx.db
    .query("communityPricePoints")
    .withIndex("by_providerAccountId", (q: any) => q.eq("providerAccountId", stripeAccountId))
    .first();
  if (pricePoint) return true;

  const subscription = await ctx.db
    .query("communitySubscriptions")
    .withIndex("by_providerAccount_subscription", (q: any) =>
      q.eq("providerAccountId", stripeAccountId),
    )
    .first();
  if (subscription) return true;

  const paidPod = await ctx.db
    .query("communityPods")
    .withIndex("by_providerAccountId", (q: any) => q.eq("providerAccountId", stripeAccountId))
    .first();
  if (paidPod) return true;

  const podPayment = await ctx.db
    .query("communityPodPayments")
    .withIndex("by_provider_subscription", (q: any) => q.eq("providerAccountId", stripeAccountId))
    .first();
  return Boolean(podPayment);
}

async function isExistingConnectAccountLockedForSwap(
  ctx: any,
  existing: any,
): Promise<boolean> {
  if (!existing) return false;
  const deauthorized = isStripeConnectAccountDeauthorized(existing);
  if (
    !deauthorized &&
    (existing.status === "ready" ||
      existing.detailsSubmitted === true ||
      existing.chargesEnabled === true ||
      existing.payoutsEnabled === true)
  ) {
    return true;
  }
  const accountId = normalizeOptionalStripeConnectString(existing.stripeAccountId);
  if (!accountId) return false;
  return await stripeAccountHasLiveCommerce(ctx, accountId);
}

export const userHasLockedStripeConnectAccountInternal = internalQuery({
  args: { userId: v.id("users") },
  handler: async (ctx, args): Promise<{ locked: boolean; existingAccountId: string | null; deauthorized: boolean }> => {
    const existing = await ctx.db
      .query("userStripeConnectAccounts")
      .withIndex("by_user", (q) => q.eq("userId", args.userId))
      .first();
    if (!existing) return { locked: false, existingAccountId: null, deauthorized: false };
    const deauthorized = isStripeConnectAccountDeauthorized(existing);
    const locked = await isExistingConnectAccountLockedForSwap(ctx, existing);
    return {
      locked,
      existingAccountId: normalizeOptionalStripeConnectString(existing.stripeAccountId),
      deauthorized,
    };
  },
});

export const createStandardConnectOAuthStateInternal = internalMutation({
  args: {
    stateHash: v.string(),
    userId: v.id("users"),
    context: STRIPE_CONNECT_CONTEXT_VALIDATOR,
    communitySlug: v.optional(v.string()),
    expiresAt: v.number(),
    nowMs: v.number(),
  },
  handler: async (ctx, args) => {
    await ctx.db.insert("stripeConnectOAuthStates", {
      stateHash: args.stateHash,
      userId: args.userId,
      context: args.context,
      ...(args.communitySlug ? { communitySlug: args.communitySlug } : {}),
      expiresAt: args.expiresAt,
      createdAt: args.nowMs,
    });
    return { ok: true };
  },
});

export const claimStandardConnectOAuthStateInternal = internalMutation({
  args: {
    stateHash: v.string(),
    userId: v.id("users"),
    nowMs: v.number(),
  },
  handler: async (
    ctx,
    args,
  ): Promise<
    | { ok: true; context: "account" | "community"; communitySlug: string | null }
    | { ok: false; error: string }
  > => {
    const row = await ctx.db
      .query("stripeConnectOAuthStates")
      .withIndex("by_stateHash", (q) => q.eq("stateHash", args.stateHash))
      .first();
    if (!row) return { ok: false, error: "stripe_connect_oauth_state_invalid" };
    if (row.usedAt !== undefined) return { ok: false, error: "stripe_connect_oauth_state_used" };
    if (row.expiresAt <= args.nowMs) return { ok: false, error: "stripe_connect_oauth_state_expired" };
    if (String(row.userId) !== String(args.userId)) {
      return { ok: false, error: "stripe_connect_oauth_state_mismatch" };
    }
    await ctx.db.patch(row._id, { usedAt: args.nowMs });
    return {
      ok: true,
      context: row.context,
      communitySlug: row.communitySlug ?? null,
    };
  },
});

export const markUserStripeConnectAccountDeauthorizedInternal = internalMutation({
  args: {
    stripeAccountId: v.string(),
    nowMs: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const nowMs = args.nowMs ?? Date.now();
    const stripeAccountId = String(args.stripeAccountId ?? "").trim();
    if (!stripeAccountId) return { updated: false, reason: "stripe_connect_account_missing" };
    const existing = await ctx.db
      .query("userStripeConnectAccounts")
      .withIndex("by_stripeAccountId", (q) => q.eq("stripeAccountId", stripeAccountId))
      .first();
    if (!existing) return { updated: false, reason: "stripe_connect_account_not_found" };
    const deauthorizedAt = Math.max(Number(existing.deauthorizedAt ?? 0), nowMs);
    await ctx.db.patch(existing._id, {
      status: "restricted",
      chargesEnabled: false,
      payoutsEnabled: false,
      transfersEnabled: false,
      requirementsDisabledReason: "application_deauthorized",
      deauthorizedAt,
      updatedAt: nowMs,
    });
    await recordCriticalAuditEventBestEffort(ctx, {
      eventKey: `stripe_connect_account_deauthorized:${stripeAccountId}:${nowMs}`,
      eventType: "stripe_connect_account_deauthorized",
      severity: "warning",
      status: "succeeded",
      actorUserId: existing.userId,
      subjectUserId: existing.userId,
      provider: "stripe",
      providerObjectId: stripeAccountId,
      metadata: {
        accountType: existing.accountType,
        previousStatus: existing.status,
      },
      createdAt: nowMs,
    });
    return { updated: true, userId: String(existing.userId), stripeAccountId };
  },
});

export const syncUserStripeConnectAccountInternal = internalMutation({
  args: {
    userId: v.id("users"),
    stripeAccountId: v.string(),
    accountType: v.optional(STRIPE_CONNECT_ACCOUNT_TYPE_VALIDATOR),
    country: v.optional(v.union(v.string(), v.null())),
    serviceAgreement: v.optional(v.union(v.string(), v.null())),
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
    requirementsDisabledReason: v.optional(v.union(v.string(), v.null())),
    onboardingCompleteAt: v.optional(v.union(v.number(), v.null())),
    rejectLiveAccountSwap: v.optional(v.boolean()),
    clearDeauthorization: v.optional(v.boolean()),
    nowMs: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const nowMs = args.nowMs ?? Date.now();
    const targetStripeAccountId = String(args.stripeAccountId ?? "").trim();
    const existingByUser = await ctx.db
      .query("userStripeConnectAccounts")
      .withIndex("by_user", (q) => q.eq("userId", args.userId))
      .first();
    const existingByAccount =
      existingByUser && String(existingByUser.stripeAccountId) === targetStripeAccountId
        ? existingByUser
        : await ctx.db
            .query("userStripeConnectAccounts")
            .withIndex("by_stripeAccountId", (q) => q.eq("stripeAccountId", targetStripeAccountId))
            .first();
    // Anti-takeover invariant: never reassign a Stripe account already owned by another Polynet founder.
    if (existingByAccount && String(existingByAccount.userId) !== String(args.userId)) {
      throw new Error("stripe_connect_account_in_use");
    }
    // Never silently replace a live/commerce-bearing Stripe account with a different account.
    if (
      args.rejectLiveAccountSwap === true &&
      existingByUser &&
      String(existingByUser.stripeAccountId) !== targetStripeAccountId &&
      (await isExistingConnectAccountLockedForSwap(ctx, existingByUser))
    ) {
      throw new Error("stripe_connect_account_locked");
    }
    const existing = existingByUser ?? existingByAccount ?? null;
    // Out-of-order Stripe account.updated webhooks or refreshes must never clear
    // an explicit application_deauthorized revocation. Only a fresh OAuth reconnection
    // (clearDeauthorization: true) or an allowed replacement with a different account can.
    const preserveDeauthorization =
      Boolean(existing) &&
      String(existing?.stripeAccountId ?? "") === targetStripeAccountId &&
      isStripeConnectAccountDeauthorized(existing) &&
      args.clearDeauthorization !== true;
    const patch = {
      userId: args.userId,
      stripeAccountId: targetStripeAccountId,
      accountType: args.accountType ?? existing?.accountType ?? "express",
      country: normalizeStripeConnectCountry(args.country) ?? existing?.country,
      serviceAgreement:
        normalizeOptionalStripeConnectString(args.serviceAgreement, 40) ?? existing?.serviceAgreement,
      transfersEnabled: preserveDeauthorization ? false : args.transfersEnabled === true,
      status: preserveDeauthorization ? ("restricted" as const) : args.status,
      detailsSubmitted: args.detailsSubmitted === true,
      chargesEnabled: preserveDeauthorization ? false : args.chargesEnabled === true,
      payoutsEnabled: preserveDeauthorization ? false : args.payoutsEnabled === true,
      requirementsCurrentlyDue: normalizeStripeConnectRequirementList(args.requirementsCurrentlyDue),
      requirementsEventuallyDue: normalizeStripeConnectRequirementList(args.requirementsEventuallyDue),
      requirementsDisabledReason: preserveDeauthorization
        ? "application_deauthorized"
        : normalizeOptionalStripeConnectString(args.requirementsDisabledReason) ?? undefined,
      deauthorizedAt: preserveDeauthorization
        ? existing?.deauthorizedAt ?? nowMs
        : undefined,
      onboardingCompleteAt:
        typeof args.onboardingCompleteAt === "number" && Number.isFinite(args.onboardingCompleteAt)
          ? args.onboardingCompleteAt
          : existing?.onboardingCompleteAt,
      updatedAt: nowMs,
    };
    if (existing) {
      await ctx.db.patch(existing._id, patch);
      await recordCriticalAuditEventBestEffort(ctx, {
        eventKey: `stripe_connect_account_synced:${patch.stripeAccountId}:${nowMs}`,
        eventType: "stripe_connect_account_synced",
        status: "succeeded",
        actorUserId: args.userId,
        subjectUserId: args.userId,
        provider: "stripe",
        providerObjectId: patch.stripeAccountId,
        metadata: {
          connectStatus: patch.status,
          country: patch.country ?? "",
          serviceAgreement: patch.serviceAgreement ?? "",
          transfersEnabled: patch.transfersEnabled,
          chargesEnabled: patch.chargesEnabled,
          payoutsEnabled: patch.payoutsEnabled,
          detailsSubmitted: patch.detailsSubmitted,
        },
        createdAt: nowMs,
      });
      return {
        userId: String(args.userId),
        stripeAccountId: patch.stripeAccountId,
        status: patch.status,
      };
    }
    await ctx.db.insert("userStripeConnectAccounts", {
      ...patch,
      createdAt: nowMs,
    });
    await recordCriticalAuditEventBestEffort(ctx, {
      eventKey: `stripe_connect_account_synced:${patch.stripeAccountId}:${nowMs}`,
      eventType: "stripe_connect_account_synced",
      status: "succeeded",
      actorUserId: args.userId,
      subjectUserId: args.userId,
      provider: "stripe",
      providerObjectId: patch.stripeAccountId,
      metadata: {
        connectStatus: patch.status,
        country: patch.country ?? "",
        serviceAgreement: patch.serviceAgreement ?? "",
        transfersEnabled: patch.transfersEnabled,
        chargesEnabled: patch.chargesEnabled,
        payoutsEnabled: patch.payoutsEnabled,
        detailsSubmitted: patch.detailsSubmitted,
      },
      createdAt: nowMs,
    });
    return {
      userId: String(args.userId),
      stripeAccountId: patch.stripeAccountId,
      status: patch.status,
    };
  },
});

// Back from Stripe's setup: read the account from Stripe now instead of waiting
// for its account.updated notice, so the founder sees "ready" on arrival. Best
// effort: the webhook stays authoritative and catches up either way.
export const refreshMyStripeConnectAccount = action({
  args: { authSubject: v.optional(v.string()) },
  handler: async (ctx, args): Promise<{ status: string | null }> => {
    try {
      const actor = (await ctx.runQuery(internal.authActor.resolveAuthenticatedActorInternal as any, {
        authSubject: args.authSubject ?? null,
      })) as { dbUserId?: unknown } | null;
      const userId = actor?.dbUserId;
      if (!userId) return { status: null };
      const existing = (await ctx.runQuery(internal.creatorCommerce.getUserStripeConnectAccountInternal as any, { userId })) as {
        stripeAccountId?: string | null;
        accountType?: "express" | "standard" | null;
      } | null;
      const accountId = normalizeOptionalStripeConnectString(existing?.stripeAccountId);
      if (!accountId) return { status: null };
      if (isStripeConnectAccountDeauthorized(existing)) return { status: "restricted" };
      const account = await getStripeClient().accounts.retrieve(accountId);
      const nowMs = Date.now();
      const snapshot = buildStripeConnectAccountSnapshot(account, {
        readyAtMs: nowMs,
        fallbackAccountType: existing?.accountType === "standard" ? "standard" : "express",
      });
      await ctx.runMutation(internal.creatorCommerce.syncUserStripeConnectAccountInternal as any, {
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
        onboardingCompleteAt: snapshot.status === "ready" ? nowMs : null,
        nowMs,
      });
      return { status: snapshot.status };
    } catch (error) {
      console.warn("stripe_connect_refresh_failed", { error: error instanceof Error ? error.message : String(error) });
      return { status: null };
    }
  },
});

export const startConnectOnboarding = action({
  args: {
    userId: v.optional(v.id("users")),
    authSubject: v.optional(v.string()),
    context: STRIPE_CONNECT_CONTEXT_VALIDATOR,
    communitySlug: v.optional(v.string()),
    country: v.optional(v.string()),
    mode: v.optional(STRIPE_CONNECT_ACCOUNT_TYPE_VALIDATOR),
  },
  handler: async (ctx, args): Promise<{ url: string }> => {
    const startedAtMs = Date.now();
    let stage: StripeConnectOnboardingStage = "resolve_actor";
    let diagnosticUserId: unknown;
    let diagnosticStripeAccountId: string | null = null;
    let diagnosticCountry: string | null = null;
    try {
      const requestedMode = args.mode ?? "express";
      stage = "validate_country";
      const rawRequestedCountry = String(args.country ?? "").trim();
      if (requestedMode !== "standard" && rawRequestedCountry && !isSupportedStripeConnectCountry(rawRequestedCountry)) {
        throw new Error("stripe_connect_country_unsupported");
      }
      const requestedCountry =
        requestedMode === "standard" ? null : normalizeStripeConnectCountry(rawRequestedCountry);
      diagnosticCountry = requestedCountry;

      stage = "resolve_actor";
      const actor = (await ctx.runQuery(internal.authActor.resolveAuthenticatedActorInternal as any, {
        authSubject: args.authSubject ?? null,
      })) as { dbUserId?: unknown; email?: string | null };
      const userId = actor?.dbUserId;
      diagnosticUserId = userId;
      if (!userId) throw new Error("user_not_found");
      if (args.userId && String(args.userId) !== String(userId)) {
        throw new Error("user_id_mismatch");
      }
      stage = "check_payout_access";
      const accountAccess = (await ctx.runQuery(
        internal.auth.getAccountCommerceAccessForUserInternal as any,
        { userId, nowMs: Date.now() },
      )) as { account_tier?: unknown; has_payouts?: unknown } | null;
      const hasPayoutAccess = accountAccess?.has_payouts === true;
      if (!hasPayoutAccess) {
        throw new Error("creator_payout_access_required");
      }

      stage = "load_existing_connect_account";
      const existing = (await ctx.runQuery(
        internal.creatorCommerce.getUserStripeConnectAccountInternal as any,
        { userId },
      )) as {
        stripeAccountId?: string | null;
        accountType?: "express" | "standard" | null;
        status?: string | null;
        requirementsDisabledReason?: string | null;
        deauthorizedAt?: number | null;
        country?: string | null;
      } | null;

      if (requestedMode === "standard") {
        const clientId = readStripeConnectClientIdOptional();
        if (!clientId) throw new Error("stripe_connect_standard_unavailable");
        if (
          existing?.accountType === "standard" &&
          existing.status === "ready" &&
          !isStripeConnectAccountDeauthorized(existing)
        ) {
          return { url: STRIPE_STANDARD_DASHBOARD_URL };
        }
        const lockState = (await ctx.runQuery(
          internal.creatorCommerce.userHasLockedStripeConnectAccountInternal as any,
          { userId },
        )) as { locked: boolean; deauthorized: boolean };
        // Deauthorized accounts may re-authorize their existing Stripe account; live locked accounts cannot be swapped.
        if (lockState.locked && !lockState.deauthorized) {
          throw new Error("stripe_connect_account_locked");
        }
        stage = "create_standard_oauth_state";
        const state = generateStripeConnectOAuthState();
        const stateHash = await sha256HexText(state);
        const nowMs = Date.now();
        const normalizedSlug = String(args.communitySlug ?? "").trim().toLowerCase() || undefined;
        await ctx.runMutation(internal.creatorCommerce.createStandardConnectOAuthStateInternal as any, {
          stateHash,
          userId,
          context: args.context,
          ...(normalizedSlug ? { communitySlug: normalizedSlug } : {}),
          expiresAt: nowMs + STRIPE_CONNECT_OAUTH_STATE_TTL_MS,
          nowMs,
        });
        const oauthParams = new URLSearchParams({
          response_type: "code",
          client_id: clientId,
          scope: "read_write",
          redirect_uri: buildStripeConnectOAuthCallbackUrl(),
          state,
        });
        return { url: `https://connect.stripe.com/oauth/authorize?${oauthParams.toString()}` };
      }

      const stripe = getStripeClient();
      let account: Stripe.Account;
      const existingAccountId = normalizeOptionalStripeConnectString(existing?.stripeAccountId);
      const existingCountry = normalizeStripeConnectCountry(existing?.country);
      const existingIsStandard = existing?.accountType === "standard";
      const ensureCountryForCreate = () => {
        const country = requestedCountry ?? existingCountry;
        if (!country) throw new Error("stripe_connect_country_required");
        diagnosticCountry = country;
        return country;
      };
      if (existingAccountId && existingIsStandard) {
        if (isStripeConnectAccountDeauthorized(existing)) {
          return { url: STRIPE_STANDARD_DASHBOARD_URL };
        }
        stage = "retrieve_connect_account";
        diagnosticStripeAccountId = existingAccountId;
        try {
          account = await stripe.accounts.retrieve(existingAccountId);
          const nowMs = Date.now();
          const snapshot = buildStripeConnectAccountSnapshot(account, {
            readyAtMs: nowMs,
            fallbackAccountType: "standard",
          });
          stage = "sync_connect_account";
          await ctx.runMutation(internal.creatorCommerce.syncUserStripeConnectAccountInternal as any, {
            userId,
            stripeAccountId: snapshot.stripeAccountId,
            accountType: "standard",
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
            onboardingCompleteAt: snapshot.status === "ready" ? nowMs : null,
            nowMs,
          });
        } catch {
          // Even if Stripe retrieval lags or was deauthorized, let the founder open their Stripe dashboard.
        }
        return { url: STRIPE_STANDARD_DASHBOARD_URL };
      }
      if (existingAccountId) {
        stage = "retrieve_connect_account";
        diagnosticStripeAccountId = existingAccountId;
        try {
          account = await stripe.accounts.retrieve(existingAccountId);
          const accountCountry = normalizeStripeConnectCountry(account.country);
          diagnosticCountry = requestedCountry ?? accountCountry ?? existingCountry;
          if (requestedCountry && accountCountry && requestedCountry !== accountCountry) {
            if (!stripeConnectCountryCanBeRecreated(account)) {
              throw new Error("stripe_connect_country_locked");
            }
            stage = "create_connect_account";
            account = await createStripeExpressAccountForUser({
              context: args.context,
              stripe,
              userId,
              country: requestedCountry,
              existingStripeAccountId: existingAccountId,
            });
            diagnosticStripeAccountId = account.id;
            diagnosticCountry = requestedCountry;
          }
        } catch (error) {
          if (!stripeConnectAccountCanBeRecreated(error)) throw error;
          console.warn("stripe_connect_stale_account_recovered", {
            stage,
            stripeAccountId: existingAccountId,
            stripeErrorCode: normalizeStripeConnectOnboardingError(error).stripeErrorCode ?? "",
          });
          stage = "create_connect_account";
          const country = ensureCountryForCreate();
          account = await createStripeExpressAccountForUser({
            context: args.context,
            stripe,
            userId,
            country,
            existingStripeAccountId: existingAccountId,
          });
          diagnosticStripeAccountId = account.id;
        }
      } else {
        stage = "create_connect_account";
        const country = ensureCountryForCreate();
        account = await createStripeExpressAccountForUser({
          context: args.context,
          stripe,
          userId,
          country,
        });
        diagnosticStripeAccountId = account.id;
      }

      const nowMs = Date.now();
      const snapshot = buildStripeConnectAccountSnapshot(account, { readyAtMs: nowMs });
      diagnosticStripeAccountId = snapshot.stripeAccountId;
      stage = "sync_connect_account";
      await ctx.runMutation(internal.creatorCommerce.syncUserStripeConnectAccountInternal as any, {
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
        onboardingCompleteAt: snapshot.status === "ready" ? nowMs : null,
        nowMs,
      });

      if (snapshot.status === "ready") {
        if (snapshot.accountType === "standard") {
          return { url: STRIPE_STANDARD_DASHBOARD_URL };
        }
        stage = "create_express_login_link";
        const loginLink = await stripe.accounts.createLoginLink(account.id);
        const url = String((loginLink as { url?: unknown })?.url ?? "").trim();
        if (!url) throw new Error("stripe_connect_dashboard_url_missing");
        return { url };
      }

      const { returnUrl, refreshUrl } = buildStripeConnectRedirectUrls({
        context: args.context,
        communitySlug: args.communitySlug ?? null,
      });
      stage = "create_onboarding_account_link";
      const accountLink = await stripe.accountLinks.create({
        account: account.id,
        type: "account_onboarding",
        return_url: returnUrl,
        refresh_url: refreshUrl,
      });
      const url = String(accountLink.url ?? "").trim();
      if (!url) throw new Error("stripe_connect_onboarding_url_missing");
      return { url };
    } catch (error) {
      await recordStripeConnectOnboardingFailureDiagnostic({
        ctx,
        userId: diagnosticUserId,
        context: args.context,
        communitySlug: args.communitySlug ?? null,
        country: diagnosticCountry,
        stage,
        stripeAccountId: diagnosticStripeAccountId,
        startedAtMs,
        error,
      });
      throw error;
    }
  },
});

export const completeStandardConnectOAuth = action({
  args: {
    authSubject: v.optional(v.string()),
    code: v.string(),
    state: v.string(),
  },
  handler: async (
    ctx,
    args,
  ): Promise<
    | { ok: true; status: string; redirectPath: string }
    | { ok: false; error: string; redirectPath: string }
  > => {
    const startedAtMs = Date.now();
    const defaultRedirect = buildSettingsPath("account");
    let stage: StripeConnectOnboardingStage = "resolve_actor";
    let diagnosticUserId: unknown;
    let diagnosticStripeAccountId: string | null = null;
    let redirectPath = defaultRedirect;
    let oauthContext: "account" | "community" = "account";
    let oauthCommunitySlug: string | null = null;

    try {
      const code = String(args.code ?? "").trim();
      const state = String(args.state ?? "").trim();
      if (!code || code.length > 256 || !/^scoa_[a-f0-9]{48}$/.test(state)) {
        return { ok: false, error: "stripe_connect_oauth_state_invalid", redirectPath };
      }
      if (!readStripeConnectClientIdOptional()) {
        return { ok: false, error: "stripe_connect_standard_unavailable", redirectPath };
      }
      const expectsLiveMode = readStripeExpectsLiveMode();

      stage = "resolve_actor";
      const actor = (await ctx.runQuery(internal.authActor.resolveAuthenticatedActorInternal as any, {
        authSubject: args.authSubject ?? null,
      })) as { dbUserId?: unknown } | null;
      const userId = actor?.dbUserId;
      diagnosticUserId = userId;
      if (!userId) return { ok: false, error: "user_not_found", redirectPath };

      stage = "check_payout_access";
      const accountAccess = (await ctx.runQuery(
        internal.auth.getAccountCommerceAccessForUserInternal as any,
        { userId, nowMs: Date.now() },
      )) as { has_payouts?: unknown } | null;
      if (accountAccess?.has_payouts !== true) {
        return { ok: false, error: "creator_payout_access_required", redirectPath };
      }

      const stateHash = await sha256HexText(state);
      const nowMs = Date.now();
      const claimed = (await ctx.runMutation(
        internal.creatorCommerce.claimStandardConnectOAuthStateInternal as any,
        { stateHash, userId, nowMs },
      )) as
        | { ok: true; context: "account" | "community"; communitySlug: string | null }
        | { ok: false; error: string };
      if (!claimed.ok) {
        return { ok: false, error: claimed.error, redirectPath };
      }
      oauthContext = claimed.context;
      oauthCommunitySlug = claimed.communitySlug;
      redirectPath = buildStripeConnectSettingsReturnPath({
        context: oauthContext,
        communitySlug: oauthCommunitySlug,
      });

      const lockState = (await ctx.runQuery(
        internal.creatorCommerce.userHasLockedStripeConnectAccountInternal as any,
        { userId },
      )) as { locked: boolean; existingAccountId: string | null; deauthorized: boolean };
      if (lockState.locked && !lockState.deauthorized) {
        return { ok: false, error: "stripe_connect_account_locked", redirectPath };
      }

      stage = "exchange_standard_oauth_code";
      const stripe = getStripeClient();
      const tokenResponse = await stripe.oauth.token({
        grant_type: "authorization_code",
        code,
      });
      const stripeUserId = String(tokenResponse?.stripe_user_id ?? "").trim();
      const scope = String(tokenResponse?.scope ?? "").trim();
      const livemode = tokenResponse?.livemode;
      if (!/^acct_[A-Za-z0-9_]+$/.test(stripeUserId) || scope !== "read_write" || typeof livemode !== "boolean") {
        return { ok: false, error: "stripe_connect_oauth_invalid_response", redirectPath };
      }
      if (livemode !== expectsLiveMode) {
        return { ok: false, error: "stripe_connect_mode_mismatch", redirectPath };
      }
      diagnosticStripeAccountId = stripeUserId;

      // If the user previously had live commerce on a deauthorized account, only re-authorizing that SAME account is allowed.
      if (
        lockState.locked &&
        lockState.deauthorized &&
        lockState.existingAccountId &&
        lockState.existingAccountId !== stripeUserId
      ) {
        return { ok: false, error: "stripe_connect_account_locked", redirectPath };
      }

      stage = "retrieve_connect_account";
      const account = await stripe.accounts.retrieve(stripeUserId);
      const syncNowMs = Date.now();
      const snapshot = buildStripeConnectAccountSnapshot(account, {
        readyAtMs: syncNowMs,
        fallbackAccountType: "standard",
      });

      stage = "sync_connect_account";
      await ctx.runMutation(internal.creatorCommerce.syncUserStripeConnectAccountInternal as any, {
        userId,
        stripeAccountId: snapshot.stripeAccountId,
        accountType: "standard",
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
        onboardingCompleteAt: snapshot.status === "ready" ? syncNowMs : null,
        rejectLiveAccountSwap: true,
        clearDeauthorization: true,
        nowMs: syncNowMs,
      });

      return { ok: true, status: snapshot.status, redirectPath };
    } catch (error) {
      const code = error instanceof Error ? error.message : String(error ?? "");
      if (
        code.includes("stripe_connect_account_in_use") ||
        code.includes("stripe_connect_account_locked") ||
        code.includes("stripe_connect_mode_mismatch")
      ) {
        return {
          ok: false,
          error: code.includes("stripe_connect_account_in_use")
            ? "stripe_connect_account_in_use"
            : code.includes("stripe_connect_account_locked")
              ? "stripe_connect_account_locked"
              : "stripe_connect_mode_mismatch",
          redirectPath,
        };
      }
      try {
        await recordStripeConnectOnboardingFailureDiagnostic({
          ctx,
          userId: diagnosticUserId,
          context: oauthContext,
          communitySlug: oauthCommunitySlug,
          stage,
          stripeAccountId: diagnosticStripeAccountId,
          startedAtMs,
          error,
        });
      } catch {
        // Diagnostic helper always throws a public message after logging.
      }
      return { ok: false, error: "stripe_connect_oauth_failed", redirectPath };
    }
  },
});
