// One door, slice 2b (docs/specs/builder-modalities-v0.md): a builder's app
// reports the sales it makes through its own checkout. "This email bought
// Setter" or "it ended". Polynet records a grant the app owns
// (communityAppGrants), lets a verified account with that email into the
// community, and charges nothing: the commission follows the checkout.
//
// Access is the union of every basis (communityCore.hasActiveAppGrant is read
// by the lens): a free or comped membership, a live Polynet subscription, or
// an active app sale. Ending one never ends access another still gives.
// Someone who left or was removed is not put back by an app sale; a blocked
// person never is.
import { v } from "convex/values";
import { externalPod } from "./communityCheckoutApproval";
import { communityIsActive } from "../shared/communityLifecycle";
import { resolveConnectedAppBySecret } from "./connectedApps";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { internalMutation, type MutationCtx } from "./_generated/server";
import {
  activeAppGrantsForMember,
  adjustCommunityActiveMemberCountForMembershipTransition,
  communityMembershipRowIsActive,
  communityMembershipState,
  getActiveCommunityBlock,
  getUniqueCommunityMembershipByPair,
  normalizeCommunitySubscriptionStatus,
  communitySubscriptionStatusGrantsAccess,
} from "./communityCore";
import { activateCommunityMembershipCore, endedCommunityMembershipFields } from "./communityMembershipLifecycle";
import { syncCommunityMemberSearchEntry } from "./communityMemberSearch";
import { markCommunityMemberViewCountsStale } from "./communityMemberRecords";
import { markCommunityBillingSummaryStale } from "./communityAnalyticsRollups";
import { memberAccessChanged } from "./communityPlanPods";
import { notifyConnectedAppsMemberOutcome } from "./connectedAppNotify";
import { schedulePodBillingCheck } from "./communityPodBillingCheck";
import { enqueueCommunityMemberIdentify } from "./distributionAttribution";
import {
  acquisitionAttributionRowPatch,
  communityAcquisitionAttributionValidator,
  extractCommunityAcquisitionAttributionFromRow,
  hasAnyAttributionOnRow,
  normalizeCommunityAcquisitionAttribution,
  normalizeDistributionAttributionTracking,
} from "./distributionAttributionCore";

const EXTERNAL_REF_MAX = 120;

// The one account with this email, if its email is verified (as checkout's own lookup).
async function verifiedUserIdForEmail(ctx: any, email: string): Promise<any | null> {
  const users = await ctx.db.query("users").withIndex("by_normalizedEmail", (q: any) => q.eq("normalizedEmail", email)).take(2);
  return users.length === 1 && typeof users[0].emailVerifiedAt === "number" ? users[0]._id : null;
}

async function blocked(ctx: any, communityId: any, userId: any): Promise<boolean> {
  return Boolean(await getActiveCommunityBlock({ ctx, communityId, userId }));
}

// Does anything other than an app sale still let this member in?
async function otherBasis(ctx: any, community: any, membership: any): Promise<boolean> {
  const source = String(membership.accessSource ?? "");
  if (source === "" || source === "free_grant" || source === "manual_grant") return true;
  if (String(community.entryPolicy ?? "") !== "paid_subscription" && source !== "app_grant") return true;
  if (source !== "paid_subscription") return false;
  const subscriptions = await ctx.db.query("communitySubscriptions").withIndex("by_membership", (q: any) => q.eq("membershipId", membership._id)).collect();
  return subscriptions.some((row: any) => communitySubscriptionStatusGrantsAccess(normalizeCommunitySubscriptionStatus(row.status)));
}

export type AppSaleOutcome = "in" | "waiting_for_account" | "kept_out" | "ended" | "kept_by_other_access" | "ignored_stale";

// Make the membership match the app sales now on record for this person.
export async function applyAppGrants(ctx: any, communityId: any, userId: any, nowMs: number): Promise<AppSaleOutcome> {
  const community = await ctx.db.get(communityId) as any;
  if (!community || !communityIsActive(community)) return "kept_out";
  const membership = await getUniqueCommunityMembershipByPair({ ctx, communityId, userId });
  const active = await activeAppGrantsForMember(ctx, communityId, userId).collect();
  if (active.length) {
    const attributedGrant = [...active]
      .sort((a: any, b: any) => Number(a.createdAt ?? 0) - Number(b.createdAt ?? 0))
      .find((row: any) => hasAnyAttributionOnRow(row));
    const grantAttribution = attributedGrant
      ? extractCommunityAcquisitionAttributionFromRow(attributedGrant)
      : null;

    if (membership && communityMembershipRowIsActive(membership)) {
      // Already in: stamp first-touch attribution if none was recorded yet (never overwrite).
      if (!hasAnyAttributionOnRow(membership) && grantAttribution) {
        await ctx.db.patch(membership._id, {
          ...acquisitionAttributionRowPatch(grantAttribution),
          attributedAt: nowMs,
          updatedAt: nowMs,
        });
        const deTracking = normalizeDistributionAttributionTracking(grantAttribution);
        if (membership.role === "member" && deTracking) {
          try {
            await enqueueCommunityMemberIdentify({
              ctx,
              communityId,
              userId,
              tracking: deTracking,
              nowMs,
            });
          } catch {
            // Best-effort: never block external sale sync.
          }
        }
      }
      // Their tier or outside-app revenue may have changed.
      await markCommunityBillingSummaryStale(ctx, communityId, nowMs);
      await memberAccessChanged(ctx, communityId, userId);
      return "in";
    }
    const state = membership ? communityMembershipState(membership) : null;
    // Left or removed by choice, on hold over a payment, or blocked: not put back.
    if ((state && state !== "lapsed") || await blocked(ctx, communityId, userId) || String(community.ownerId) === String(userId)) return "kept_out";
    await activateCommunityMembershipCore({
      ctx,
      communityId,
      userId,
      accessSource: "app_grant" as any,
      activationReason: "connected_app_sale",
      ...(grantAttribution ? { distributionAttribution: grantAttribution } : {}),
      nowMs,
    });
    await markCommunityBillingSummaryStale(ctx, communityId, nowMs);
    return "in";
  }
  if (!membership || !communityMembershipRowIsActive(membership)) return "ended";
  if (await otherBasis(ctx, community, membership)) {
    await markCommunityBillingSummaryStale(ctx, communityId, nowMs);
    await memberAccessChanged(ctx, communityId, userId);
    return "kept_by_other_access";
  }
  const ending = endedCommunityMembershipFields({ membership, to: "lapsed", reason: "connected_app_sale_ended", nowMs });
  await ctx.db.patch(membership._id, ending);
  await adjustCommunityActiveMemberCountForMembershipTransition({ ctx, communityId, before: membership, after: { ...membership, ...ending } });
  await syncCommunityMemberSearchEntry(ctx, {
    communityId,
    userId,
    role: membership.role ?? "member",
    active: false,
    nowMs,
  });
  await markCommunityMemberViewCountsStale(ctx, communityId, nowMs);
  await markCommunityBillingSummaryStale(ctx, communityId, nowMs);
  await schedulePodBillingCheck(ctx, { communityId, userId });
  await memberAccessChanged(ctx, communityId, userId);
  try {
    const activationSequence = Math.max(1, Math.floor(Number(membership.activationSequence ?? 1)));
    const joinedAtMs = Number(membership.activatedAt ?? membership.createdAt ?? nowMs);
    await notifyConnectedAppsMemberOutcome({
      ctx,
      communityId,
      userId,
      type: "member.churned",
      dedupeKey: `member.churned:${String(userId)}:${activationSequence}`,
      occurredAtMs: nowMs,
      outcome: {
        reason: "app_sale_ended",
        detail: "connected_app_sale_ended",
        tenure_days: Math.max(0, Math.floor((nowMs - joinedAtMs) / (24 * 60 * 60_000))),
        activation_sequence: activationSequence,
      },
    });
  } catch {
    // Best-effort: never block app sale revocation.
  }
  return "ended";
}

// The newest row per app and email is authoritative. A change of buyer
// leaves the previous buyer's ended sale and attribution on their own account.
export const recordAppSaleInternal = internalMutation({
  args: {
    appId: v.string(),
    appSecretHash: v.string(),
    communityId: v.id("communities"),
    email: v.string(),
    active: v.boolean(),
    occurredAtMs: v.optional(v.number()),
    tierKey: v.optional(v.string()),
    externalRef: v.optional(v.string()),
    attribution: v.optional(communityAcquisitionAttributionValidator),
    revenue: v.optional(
      v.object({
        amountBaseUnits: v.number(),
        currency: v.string(),
        currencyDecimals: v.optional(v.number()),
        billingInterval: v.union(v.literal("monthly"), v.literal("annual"), v.literal("one_time")),
      }),
    ),
  },
  handler: async (ctx, args): Promise<{ outcome: AppSaleOutcome }> => {
    // Re-read the live credential and community in the same transaction as the grant.
    const app = await resolveConnectedAppBySecret(ctx, args.appSecretHash);
    if (!app) throw new Error("app_secret_invalid");
    if (app.appId !== args.appId || app.communityId !== args.communityId) throw new Error("app_scope_mismatch");
    const email = args.email.trim().toLowerCase();
    if (!email || email.length > 320 || !email.includes("@")) throw new Error("email_required");
    const { occurredAtMs } = args;
    if (occurredAtMs !== undefined && (!Number.isSafeInteger(occurredAtMs) || occurredAtMs < 0)) {
      throw new Error("occurred_at_ms_invalid");
    }
    const latest = await ctx.db.query("communityAppGrants")
      .withIndex("by_app_email", q => q.eq("appId", args.appId).eq("email", email)).order("desc").first();
    if (latest && latest.communityId !== args.communityId) throw new Error("app_scope_mismatch");
    // Legacy integrations retain arrival order for ties. Configured external
    // sellers use an ordered stream, including tier-less cancellations.
    if (occurredAtMs !== undefined && latest?.externalEventAtMs !== undefined && occurredAtMs < latest.externalEventAtMs) {
      return { outcome: "ignored_stale" };
    }
    const community = await ctx.db.get(args.communityId);
    if (!community) throw new Error("app_scope_mismatch");
    const ordered = (community.paidJoinsClosed || community.mixedCheckout) && await ctx.db.query("communityTiers")
      .withIndex("by_community_key", q => q.eq("communityId", args.communityId))
      .filter(q => q.eq(q.field("externalAppId"), args.appId)).first();
    if (ordered) {
      if (occurredAtMs === undefined) throw new Error("occurred_at_ms_invalid");
      // A cancellation wins a tie, including when it arrived before the purchase.
      if (latest?.externalEventAtMs === occurredAtMs && (args.active || !latest.active)) return { outcome: "ignored_stale" };
    }
    const tierKey = args.tierKey ? args.tierKey.trim().toLowerCase() : "member";
    if (tierKey !== "member") {
      const tier = await ctx.db.query("communityTiers")
        .withIndex("by_community_key", (q: any) => q.eq("communityId", args.communityId).eq("key", tierKey)).first();
      if (!tier || tier.externalSourceId || (args.active && community.exclusiveCheckout?.tierKey === tierKey))
        throw new Error("community_tier_not_found");
      if (tier.externalAppId) {
        if (tier.externalAppId !== args.appId) throw new Error("app_scope_mismatch");
        // Renewals of a stopped plan and cancellations remain deliverable.
        // A new purchase cannot silently attach to a broken workshop.
        if (args.active && (!ordered || community.exclusiveCheckout ||
            (!(latest?.active && latest.tierKey === tierKey) &&
              (tier.archivedAt || !await externalPod(ctx, args.communityId, tier.podChannelIds)))))
          throw new Error("community_tier_not_found");
      }
    }
    const externalRef = args.externalRef ? args.externalRef.trim().slice(0, EXTERNAL_REF_MAX) : undefined;
    const normalizedAttribution = normalizeCommunityAcquisitionAttribution(args.attribution);
    const normalizedRevenue = (() => {
      if (!args.revenue) return null;
      const amount = args.revenue.amountBaseUnits;
      const currency = String(args.revenue.currency ?? "").trim().toUpperCase();
      if (!Number.isSafeInteger(amount) || amount < 1 || amount > 100_000_000) return null;
      if (!/^[A-Z]{3}$/.test(currency)) return null;
      const rawDecimals = args.revenue.currencyDecimals ?? 2;
      const currencyDecimals =
        Number.isSafeInteger(rawDecimals) && rawDecimals >= 0 && rawDecimals <= 4 ? rawDecimals : 2;
      return {
        amountBaseUnits: amount,
        currency,
        currencyDecimals,
        billingInterval: args.revenue.billingInterval,
      };
    })();
    const nowMs = Date.now();
    // Updates and cancellations follow the bound purchase even if its owner
    // changed email. Starting a new purchase requires current verification.
    const userId = !args.active ? latest?.userId
      : (latest?.active && latest.userId) || await verifiedUserIdForEmail(ctx, email);
    const existing = latest?.userId && latest.userId !== userId ? null : latest;
    const shouldWriteAttribution = Boolean(normalizedAttribution && (!existing || !hasAnyAttributionOnRow(existing)));
    const attributionPatch = shouldWriteAttribution ? acquisitionAttributionRowPatch(normalizedAttribution) : {};

    const MAX_REVENUE_HISTORY = 40;
    const DAY_MS = 24 * 60 * 60_000;
    const existingHistory = Array.isArray(existing?.revenueHistory) ? existing.revenueHistory : [];
    const existingHasRevenue = Boolean(
      existing &&
        typeof existing.amountBaseUnits === "number" &&
        existing.amountBaseUnits > 0 &&
        typeof existing.currency === "string" &&
        existing.currency.trim(),
    );
    const makeClosedSegment = (endMs: number) => ({
      amountBaseUnits: existing!.amountBaseUnits!,
      currency: existing!.currency!,
      ...(typeof existing!.currencyDecimals === "number" ? { currencyDecimals: existing!.currencyDecimals } : {}),
      billingInterval: (existing!.billingInterval ?? "monthly") as "monthly" | "annual" | "one_time",
      startedAt:
        typeof existing!.startedAt === "number" && existing!.startedAt > 0
          ? existing!.startedAt
          : existing!.createdAt,
      endedAt: Math.max(
        typeof existing!.startedAt === "number" && existing!.startedAt > 0
          ? existing!.startedAt
          : existing!.createdAt,
        endMs,
      ),
    });

    let revenuePatch: Record<string, unknown> = {};
    if (args.active) {
      const wasCanceled = Boolean(existing && !existing.active);
      if (wasCanceled && existingHasRevenue) {
        // Preserve the completed prior subscription interval and start a fresh one on resubscribe
        // so canceled gap months are never counted as paid cycles.
        const archived = [
          ...existingHistory,
          makeClosedSegment(existing!.endedAt ?? existing!.updatedAt ?? nowMs),
        ].slice(-MAX_REVENUE_HISTORY);
        revenuePatch = {
          revenueHistory: archived,
          ...(normalizedRevenue
            ? {
                amountBaseUnits: normalizedRevenue.amountBaseUnits,
                currency: normalizedRevenue.currency,
                currencyDecimals: normalizedRevenue.currencyDecimals,
                billingInterval: normalizedRevenue.billingInterval,
              }
            : {}),
          startedAt: nowMs,
          endedAt: undefined,
        };
      } else if (normalizedRevenue) {
        const existingStart =
          typeof existing?.startedAt === "number" && existing.startedAt > 0
            ? existing.startedAt
            : existing?.createdAt ?? nowMs;
        const planChanged =
          existingHasRevenue &&
          (existing!.amountBaseUnits !== normalizedRevenue.amountBaseUnits ||
            existing!.currency !== normalizedRevenue.currency ||
            (existing!.billingInterval ?? "monthly") !== normalizedRevenue.billingInterval);
        if (planChanged && nowMs - existingStart >= DAY_MS) {
          // Close the prior price/interval segment before starting the new plan so upgrades/downgrades
          // never retroactively reprice earlier billing periods.
          const archived = [...existingHistory, makeClosedSegment(nowMs)].slice(-MAX_REVENUE_HISTORY);
          revenuePatch = {
            revenueHistory: archived,
            amountBaseUnits: normalizedRevenue.amountBaseUnits,
            currency: normalizedRevenue.currency,
            currencyDecimals: normalizedRevenue.currencyDecimals,
            billingInterval: normalizedRevenue.billingInterval,
            startedAt: nowMs,
            endedAt: undefined,
          };
        } else {
          revenuePatch = {
            amountBaseUnits: normalizedRevenue.amountBaseUnits,
            currency: normalizedRevenue.currency,
            currencyDecimals: normalizedRevenue.currencyDecimals,
            billingInterval: normalizedRevenue.billingInterval,
            startedAt: existing?.startedAt ?? nowMs,
            endedAt: undefined,
          };
        }
      } else if (wasCanceled) {
        revenuePatch = { startedAt: nowMs, endedAt: undefined };
      } else if (existing?.endedAt !== undefined) {
        revenuePatch = { endedAt: undefined };
      }
    } else if (existing) {
      revenuePatch = { endedAt: existing.endedAt ?? nowMs };
    }
    const fields = {
      active: args.active,
      externalEventAtMs: occurredAtMs ?? latest?.externalEventAtMs,
      tierKey,
      ...(externalRef ? { externalRef } : {}),
      ...(userId ? { userId } : {}),
      ...attributionPatch,
      ...revenuePatch,
      updatedAt: nowMs,
    };
    if (existing) await ctx.db.patch(existing._id, fields);
    else await ctx.db.insert("communityAppGrants", { appId: args.appId, communityId: args.communityId, email, createdAt: nowMs, ...fields } as any);
    if (!userId) return { outcome: args.active ? "waiting_for_account" : "ended" };
    return { outcome: await applyAppGrants(ctx, args.communityId, userId, nowMs) };
  },
});

// Read only active, unclaimed sales. Continue in bounded batches for a buyer
// with many purchases and recheck email ownership on every scheduled page.
export async function attachAppGrantsForVerifiedEmail(
  ctx: MutationCtx, userId: Id<"users">, email: unknown, nowMs: number, cursor: string | null = null,
): Promise<number> {
  const normalized = String(email ?? "").trim().toLowerCase();
  if (!normalized) return 0;
  const page = await ctx.db.query("communityAppGrants").withIndex("by_email_unattached",
    q => q.eq("email", normalized).eq("userId", undefined).eq("active", true))
    .paginate({ numItems: 20, cursor });
  if (page.page.length && await verifiedUserIdForEmail(ctx, normalized) !== userId) return 0;
  const communities = new Set<Id<"communities">>();
  for (const row of page.page) {
    if (!communities.has(row.communityId)) {
      const community = await ctx.db.get(row.communityId);
      if (!community || !communityIsActive(community)) continue;
      communities.add(row.communityId);
    }
    await ctx.db.patch(row._id, { userId, updatedAt: nowMs });
  }
  for (const communityId of communities) {
    await applyAppGrants(ctx, communityId, userId, nowMs);
  }
  if (!page.isDone) {
    await ctx.scheduler.runAfter(0, internal.communityAppSales.continueAppGrantAttachmentInternal, {
      userId, email: normalized, cursor: page.continueCursor,
    });
  }
  return communities.size;
}

export const continueAppGrantAttachmentInternal = internalMutation({
  args: { userId: v.id("users"), email: v.string(), cursor: v.string() },
  handler: (ctx, args): Promise<number> =>
    attachAppGrantsForVerifiedEmail(ctx, args.userId, args.email, Date.now(), args.cursor),
});
