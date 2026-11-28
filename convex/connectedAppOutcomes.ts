// Bounded, paginated outcome emitter for connected apps with webhooks.
// 1) `sweepConnectedAppMemberOutcomesInternal` (6h cron) paginates active
//    connected apps without dropping communities and fans out one worker per
//    active community with webhooks.
// 2) `sweepCommunityMemberOutcomesBatchInternal` paginates active memberships
//    in small batches (25/step) via `by_community_state_createdAt` so 30d/90d
//    veterans in large communities are never starved and Convex read/scheduler
//    limits are never exceeded.
// Emits strictly deduplicated Standard Webhooks events:
//   `member.activated`, `member.retained_30d`, `member.retained_90d`, `member.saved`.
import { v } from "convex/values";
import { internal } from "./_generated/api";
import { internalMutation } from "./_generated/server";
import { communityIsActive } from "../shared/communityLifecycle";
import {
  evaluateVerifiedSavedMember,
  isAtRiskCoachReason,
  monthlyMrrForPricePoint,
} from "../shared/memberRevenueLedger";
import { readMemberActivityTimestampsInWindow } from "./communityMemberJourney";
import { notifyConnectedAppsMemberOutcome } from "./connectedAppNotify";

const DAY_MS = 24 * 60 * 60_000;
const DEFAULT_APP_PAGE_LIMIT = 25;
const MAX_APP_PAGE_LIMIT = 50;
const MAX_ORCHESTRATOR_DEPTH = 40;
const MEMBER_BATCH_SIZE = 25;
const MAX_MEMBER_BATCH_DEPTH = 400; // up to 10,000 active members per community sweep

export const sweepConnectedAppMemberOutcomesInternal = internalMutation({
  args: {
    nowMs: v.optional(v.number()),
    limit: v.optional(v.number()),
    cursor: v.optional(v.union(v.string(), v.null())),
    depth: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const nowMs = args.nowMs ?? Date.now();
    const pageLimit = Math.max(
      1,
      Math.min(MAX_APP_PAGE_LIMIT, Math.floor(args.limit ?? DEFAULT_APP_PAGE_LIMIT)),
    );
    const depth = Math.max(0, Math.floor(args.depth ?? 0));

    // Never truncate `page.page` before advancing `continueCursor` so no community is ever skipped.
    const page = await ctx.db
      .query("connectedApps")
      .withIndex("by_revokedAt", (q) => q.eq("revokedAt", undefined))
      .paginate({ numItems: pageLimit, cursor: args.cursor ?? null });

    const seenCommunityIds = new Set<string>();
    let communitiesScheduled = 0;

    for (const app of page.page) {
      if (app.revokedAt || !app.webhookUrl) continue;
      const key = String(app.communityId);
      if (seenCommunityIds.has(key)) continue;
      seenCommunityIds.add(key);

      const community: any = await ctx.db.get(app.communityId);
      if (!community || !communityIsActive(community)) continue;

      if (ctx.scheduler) {
        await ctx.scheduler.runAfter(
          communitiesScheduled * 500,
          internal.connectedAppOutcomes.sweepCommunityMemberOutcomesBatchInternal,
          { communityId: app.communityId, nowMs, cursor: null, depth: 0 },
        );
      }
      communitiesScheduled += 1;
    }

    if (
      !page.isDone &&
      page.continueCursor &&
      depth + 1 < MAX_ORCHESTRATOR_DEPTH &&
      ctx.scheduler
    ) {
      await ctx.scheduler.runAfter(
        5_000,
        internal.connectedAppOutcomes.sweepConnectedAppMemberOutcomesInternal,
        { nowMs, limit: pageLimit, cursor: page.continueCursor, depth: depth + 1 },
      );
    }

    return { communitiesScheduled, hasMore: !page.isDone };
  },
});

export const sweepCommunityMemberOutcomesBatchInternal = internalMutation({
  args: {
    communityId: v.id("communities"),
    nowMs: v.optional(v.number()),
    cursor: v.optional(v.union(v.string(), v.null())),
    depth: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const nowMs = args.nowMs ?? Date.now();
    const depth = Math.max(0, Math.floor(args.depth ?? 0));

    const community: any = await ctx.db.get(args.communityId);
    if (!community || !communityIsActive(community)) {
      return { membersProcessed: 0, enqueued: 0, hasMore: false };
    }

    const apps = (
      await ctx.db
        .query("connectedApps")
        .withIndex("by_community", (q) => q.eq("communityId", args.communityId))
        .collect()
    ).filter((row) => !row.revokedAt && Boolean(row.webhookUrl));
    if (apps.length === 0) {
      return { membersProcessed: 0, enqueued: 0, hasMore: false };
    }

    const page = await ctx.db
      .query("communityMemberships")
      .withIndex("by_community_state_createdAt", (q) =>
        q.eq("communityId", args.communityId).eq("state", "active"),
      )
      .order("asc")
      .paginate({ numItems: MEMBER_BATCH_SIZE, cursor: args.cursor ?? null });

    const ownerKey = String(community.ownerId);
    const ninetyDaysAgoMs = nowMs - 90 * DAY_MS;
    const pricePointCache = new Map<string, any>();

    let membersProcessed = 0;
    let enqueued = 0;

    for (const membership of page.page) {
      if (String(membership.userId) === ownerKey) continue;
      membersProcessed += 1;

      const userKey = String(membership.userId);
      const activationSequence = Math.max(
        1,
        Math.floor(Number(membership.activationSequence ?? 1)),
      );
      const joinedAtMs = Number(membership.activatedAt ?? membership.createdAt ?? nowMs);
      const tenureDays = Math.max(0, Math.floor((nowMs - joinedAtMs) / DAY_MS));
      const cycleStartMs = activationSequence > 1 ? joinedAtMs : 0;

      // Bounded per-member indexed reads (no full community table scans).
      const [
        card,
        earliestRoot,
        earliestReply,
        earliestLesson,
        memberSubs,
        recentCoachDrafts,
        presenceRows,
      ] = await Promise.all([
        ctx.db
          .query("communityMemberJourneyCards")
          .withIndex("by_community_user", (q) =>
            q.eq("communityId", args.communityId).eq("userId", membership.userId),
          )
          .first(),
        ctx.db
          .query("communityInteractionRoots")
          .withIndex("by_community_actorUser_createdAt", (q) =>
            cycleStartMs > 0
              ? q
                  .eq("communityId", args.communityId)
                  .eq("actorUserId", membership.userId)
                  .gte("createdAt", cycleStartMs)
              : q.eq("communityId", args.communityId).eq("actorUserId", membership.userId),
          )
          .order("asc")
          .filter((q) => q.eq(q.field("status"), "live"))
          .first(),
        ctx.db
          .query("communityInteractionReplies")
          .withIndex("by_community_actorUser_createdAt", (q) =>
            cycleStartMs > 0
              ? q
                  .eq("communityId", args.communityId)
                  .eq("actorUserId", membership.userId)
                  .gte("createdAt", cycleStartMs)
              : q.eq("communityId", args.communityId).eq("actorUserId", membership.userId),
          )
          .order("asc")
          .filter((q) => q.eq(q.field("status"), "live"))
          .first(),
        ctx.db
          .query("communityLessonProgress")
          .withIndex("by_community_user_completedAt", (q) =>
            cycleStartMs > 0
              ? q
                  .eq("communityId", args.communityId)
                  .eq("userId", membership.userId)
                  .gte("completedAt", cycleStartMs)
              : q.eq("communityId", args.communityId).eq("userId", membership.userId),
          )
          .order("asc")
          .first(),
        ctx.db
          .query("communitySubscriptions")
          .withIndex("by_membership", (q) => q.eq("membershipId", membership._id))
          .collect(),
        ctx.db
          .query("communityMemberCoachDrafts")
          .withIndex("by_community_member_createdAt", (q) =>
            q
              .eq("communityId", args.communityId)
              .eq("memberUserId", membership.userId)
              .gte("createdAt", Math.max(cycleStartMs, ninetyDaysAgoMs)),
          )
          .order("asc")
          .take(25),
        ctx.db
          .query("communityPresence")
          .withIndex("by_community_user", (q) =>
            q.eq("communityId", args.communityId).eq("userId", membership.userId),
          )
          .take(10),
      ]);

      // 1. Activation: pick the exact earliest activation signal in this cycle so
      //    `signal`, `occurred_at`, and `days_to_activate` always agree.
      const activationSignals: Array<{ signal: "milestone" | "outcome" | "first_post" | "first_lesson"; atMs: number }> = [];
      const completedMilestones = Array.isArray(card?.completedMilestones)
        ? card.completedMilestones.filter(
            (m: any) =>
              typeof m?.completedAt === "number" &&
              Number.isFinite(m.completedAt) &&
              m.completedAt >= cycleStartMs,
          )
        : [];
      if (completedMilestones.length > 0) {
        activationSignals.push({
          signal: "milestone",
          atMs: Math.min(...completedMilestones.map((m: any) => Number(m.completedAt))),
        });
      }
      const cardOutcomes = Array.isArray(card?.outcomes)
        ? card.outcomes.filter(
            (o: any) =>
              typeof o?.at === "number" && Number.isFinite(o.at) && o.at >= cycleStartMs,
          )
        : [];
      if (cardOutcomes.length > 0) {
        activationSignals.push({
          signal: "outcome",
          atMs: Math.min(...cardOutcomes.map((o: any) => Number(o.at))),
        });
      }
      const postTimestamps = [earliestRoot?.createdAt, earliestReply?.createdAt].filter(
        (ts): ts is number => typeof ts === "number" && Number.isFinite(ts),
      );
      if (postTimestamps.length > 0) {
        activationSignals.push({
          signal: "first_post",
          atMs: Math.min(...postTimestamps),
        });
      }
      if (
        earliestLesson &&
        typeof earliestLesson.completedAt === "number" &&
        Number.isFinite(earliestLesson.completedAt)
      ) {
        activationSignals.push({
          signal: "first_lesson",
          atMs: earliestLesson.completedAt,
        });
      }

      if (activationSignals.length > 0) {
        activationSignals.sort((a, b) => a.atMs - b.atMs);
        const earliest = activationSignals[0]!;
        const res = await notifyConnectedAppsMemberOutcome({
          ctx,
          communityId: args.communityId,
          userId: membership.userId,
          type: "member.activated",
          dedupeKey: `member.activated:${userKey}:${activationSequence}`,
          occurredAtMs: earliest.atMs,
          outcome: {
            signal: earliest.signal,
            days_to_activate: Math.max(0, Math.floor((earliest.atMs - joinedAtMs) / DAY_MS)),
            activation_sequence: activationSequence,
          },
        });
        enqueued += res.enqueued;
      }

      // 2. 30-day active retention milestone.
      if (nowMs - joinedAtMs >= 30 * DAY_MS) {
        const res = await notifyConnectedAppsMemberOutcome({
          ctx,
          communityId: args.communityId,
          userId: membership.userId,
          type: "member.retained_30d",
          dedupeKey: `member.retained_30d:${userKey}:${activationSequence}`,
          occurredAtMs: nowMs,
          outcome: {
            tenure_days: tenureDays,
            activation_sequence: activationSequence,
          },
        });
        enqueued += res.enqueued;
      }

      // 3. 90-day active retention milestone.
      if (nowMs - joinedAtMs >= 90 * DAY_MS) {
        const res = await notifyConnectedAppsMemberOutcome({
          ctx,
          communityId: args.communityId,
          userId: membership.userId,
          type: "member.retained_90d",
          dedupeKey: `member.retained_90d:${userKey}:${activationSequence}`,
          occurredAtMs: nowMs,
          outcome: {
            tenure_days: tenureDays,
            activation_sequence: activationSequence,
          },
        });
        enqueued += res.enqueued;
      }

      // 4. Chief of Staff verified save: strictly scoped to check-ins sent in this
      //    membership cycle and deduplicated per originating check-in draft so a
      //    single check-in never fires multiple `member.saved` events across renewals.
      const eligibleCoachDrafts = recentCoachDrafts
        .filter(
          (d) =>
            d.status === "sent" &&
            isAtRiskCoachReason(d.reason) &&
            typeof d.sentAt === "number" &&
            Number.isFinite(d.sentAt) &&
            d.sentAt >= Math.max(cycleStartMs, ninetyDaysAgoMs),
        )
        .sort((a, b) => Number(a.sentAt) - Number(b.sentAt));
      const earliestCoachDraft = eligibleCoachDrafts[0] ?? null;

      if (earliestCoachDraft && memberSubs.length > 0) {
        const sortedSubs = [...memberSubs].sort(
          (a, b) => Number(b.updatedAt ?? 0) - Number(a.updatedAt ?? 0),
        );
        const primarySub = sortedSubs.find((s) => s.status !== "ended") ?? sortedSubs[0] ?? null;
        if (primarySub?.pricePointId) {
          const ppKey = String(primarySub.pricePointId);
          let pricePoint = pricePointCache.get(ppKey);
          if (pricePoint === undefined) {
            pricePoint = (await ctx.db.get(primarySub.pricePointId)) ?? null;
            pricePointCache.set(ppKey, pricePoint);
          }
          if (pricePoint && typeof pricePoint.amountBaseUnits === "number") {
            const sentAt = Number(earliestCoachDraft.sentAt);
            const renewedAt =
              typeof primarySub.currentPeriodStartAt === "number" &&
              Number.isFinite(primarySub.currentPeriodStartAt)
                ? primarySub.currentPeriodStartAt
                : null;
            const inWindowActivity =
              renewedAt !== null && renewedAt > sentAt
                ? await readMemberActivityTimestampsInWindow(ctx, {
                    communityId: args.communityId,
                    userId: membership.userId,
                    afterMs: sentAt,
                    throughMs: renewedAt,
                  })
                : [];
            const baseTimestamps = [
              ...presenceRows.map((p) => (typeof p?.lastSeenAt === "number" ? p.lastSeenAt : null)),
              typeof card?.lastAppActivityAt === "number" ? card.lastAppActivityAt : null,
              ...completedMilestones.map((m: any) => Number(m.completedAt)),
              ...inWindowActivity,
            ];
            const verifiedSave = evaluateVerifiedSavedMember({
              earliestAtRiskSentAtMs: sentAt,
              activityTimestampsMs: baseTimestamps,
              subscription: {
                status: primarySub.status,
                currentPeriodStartAt: primarySub.currentPeriodStartAt,
                riskAccessState: (primarySub as any).riskAccessState,
                activeMrrBaseUnits: monthlyMrrForPricePoint({
                  amountBaseUnits: pricePoint.amountBaseUnits,
                  currency: String(pricePoint.currency ?? "USD"),
                  currencyDecimals: Number(pricePoint.currencyDecimals ?? 2),
                  billingPeriod: String(pricePoint.billingPeriod ?? "monthly"),
                }),
                currency: String(pricePoint.currency ?? "USD"),
                currencyDecimals: Number(pricePoint.currencyDecimals ?? 2),
              },
              membershipRevokedReason: membership.revokedReason,
            });
            if (verifiedSave.saved) {
              const verifiedAtIso = verifiedSave.verified_at;
              const verifiedAtMs = Date.parse(verifiedAtIso);
              const res = await notifyConnectedAppsMemberOutcome({
                ctx,
                communityId: args.communityId,
                userId: membership.userId,
                type: "member.saved",
                dedupeKey: `member.saved:${userKey}:${activationSequence}:${String(earliestCoachDraft._id)}`,
                occurredAtMs: Number.isFinite(verifiedAtMs) ? verifiedAtMs : nowMs,
                outcome: {
                  saved_mrr_base_units: verifiedSave.saved_mrr_base_units,
                  currency: verifiedSave.currency,
                  currency_decimals: verifiedSave.currency_decimals,
                  verified_at: verifiedAtIso,
                  activation_sequence: activationSequence,
                },
              });
              enqueued += res.enqueued;
            }
          }
        }
      }
    }

    if (
      !page.isDone &&
      page.continueCursor &&
      depth + 1 < MAX_MEMBER_BATCH_DEPTH &&
      ctx.scheduler
    ) {
      await ctx.scheduler.runAfter(
        1_000,
        internal.connectedAppOutcomes.sweepCommunityMemberOutcomesBatchInternal,
        {
          communityId: args.communityId,
          nowMs,
          cursor: page.continueCursor,
          depth: depth + 1,
        },
      );
    }

    return { membersProcessed, enqueued, hasMore: !page.isDone };
  },
});
