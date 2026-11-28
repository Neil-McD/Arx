// Bounded periodic outcome emitter for connected apps with webhooks.
// Reuses the canonical retention & Chief of Staff verified-save math from
// `communityRetentionAnalytics.ts` and emits strictly deduplicated Standard
// Webhooks events (`member.activated`, `member.retained_30d`,
// `member.retained_90d`, `member.saved`) only for active communities that have
// at least one non-revoked connected app with a webhook URL configured.
import { v } from "convex/values";
import { internal } from "./_generated/api";
import { internalMutation } from "./_generated/server";
import { communityIsActive } from "../shared/communityLifecycle";
import { getActiveCommunityBlock } from "./communityCore";
import { loadCommunityRetentionSignals } from "./communityRetentionAnalytics";
import { notifyConnectedAppsMemberOutcome } from "./connectedAppNotify";

const DAY_MS = 24 * 60 * 60_000;
const DEFAULT_COMMUNITY_LIMIT = 25;
const MAX_COMMUNITY_LIMIT = 50;
const MAX_SWEEP_DEPTH = 20;

export const sweepConnectedAppMemberOutcomesInternal = internalMutation({
  args: {
    nowMs: v.optional(v.number()),
    limit: v.optional(v.number()),
    cursor: v.optional(v.union(v.string(), v.null())),
    depth: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const nowMs = args.nowMs ?? Date.now();
    const limit = Math.max(
      1,
      Math.min(MAX_COMMUNITY_LIMIT, Math.floor(args.limit ?? DEFAULT_COMMUNITY_LIMIT)),
    );
    const depth = Math.max(0, Math.floor(args.depth ?? 0));

    const page = await ctx.db
      .query("connectedApps")
      .withIndex("by_revokedAt", (q) => q.eq("revokedAt", undefined))
      .paginate({ numItems: limit * 2, cursor: args.cursor ?? null });

    const targetCommunityIds: Array<any> = [];
    const seenCommunityIds = new Set<string>();
    for (const app of page.page) {
      if (app.revokedAt || !app.webhookUrl) continue;
      const key = String(app.communityId);
      if (seenCommunityIds.has(key)) continue;
      seenCommunityIds.add(key);
      targetCommunityIds.push(app.communityId);
      if (targetCommunityIds.length >= limit) break;
    }

    let communitiesScanned = 0;
    let enqueued = 0;

    for (const communityId of targetCommunityIds) {
      const community: any = await ctx.db.get(communityId);
      if (!community || !communityIsActive(community)) continue;
      communitiesScanned += 1;

      const { memberInputs, membershipsByUserId } = await loadCommunityRetentionSignals(ctx, {
        communityId,
        community,
        range: "90d",
        nowMs,
      });

      for (const member of memberInputs) {
        if (!member.isActive) continue;
        const membership = membershipsByUserId.get(member.userId);
        if (!membership) continue;
        const blocked = await getActiveCommunityBlock({
          ctx,
          communityId,
          userId: membership.userId,
        });
        if (blocked) continue;

        const activationSequence = Math.max(
          1,
          Math.floor(Number(membership.activationSequence ?? 1)),
        );
        const tenureDays = Math.max(0, Math.floor((nowMs - member.joinedAtMs) / DAY_MS));

        // 1. Activation: first completed milestone, post, or lesson during this
        //    membership cycle (for rejoins with activationSequence > 1, ignore
        //    signals predating the rejoin timestamp).
        const cycleStartMs = activationSequence > 1 ? member.joinedAtMs : 0;
        const cycleMilestones = member.completedMilestones.filter(
          (m) => m.completedAt >= cycleStartMs,
        );
        const hasCyclePost =
          member.postsCount > 0 &&
          (cycleStartMs === 0 || (member.firstPostAtMs !== null && member.firstPostAtMs >= cycleStartMs));
        const hasCycleLesson =
          member.lessonsDoneCount > 0 &&
          (cycleStartMs === 0 || (member.firstLessonAtMs !== null && member.firstLessonAtMs >= cycleStartMs));
        const hasCycleMilestone = cycleMilestones.length > 0;
        if (hasCycleMilestone || hasCyclePost || hasCycleLesson) {
          const earliestMilestoneMs = hasCycleMilestone
            ? Math.min(...cycleMilestones.map((m) => m.completedAt))
            : null;
          const activationCandidates = [
            earliestMilestoneMs,
            hasCyclePost ? member.firstPostAtMs : null,
            hasCycleLesson ? member.firstLessonAtMs : null,
          ].filter((ts): ts is number => typeof ts === "number" && Number.isFinite(ts));
          const activatedAtMs =
            activationCandidates.length > 0 ? Math.min(...activationCandidates) : nowMs;
          const signal = hasCycleMilestone
            ? "milestone"
            : hasCyclePost
              ? "first_post"
              : "first_lesson";
          const res = await notifyConnectedAppsMemberOutcome({
            ctx,
            communityId,
            userId: membership.userId,
            type: "member.activated",
            dedupeKey: `member.activated:${member.userId}:${activationSequence}`,
            occurredAtMs: activatedAtMs,
            outcome: {
              signal,
              days_to_activate: Math.max(
                0,
                Math.floor((activatedAtMs - member.joinedAtMs) / DAY_MS),
              ),
              activation_sequence: activationSequence,
            },
          });
          enqueued += res.enqueued;
        }

        // 2. 30-day active retention milestone.
        if (nowMs - member.joinedAtMs >= 30 * DAY_MS) {
          const res = await notifyConnectedAppsMemberOutcome({
            ctx,
            communityId,
            userId: membership.userId,
            type: "member.retained_30d",
            dedupeKey: `member.retained_30d:${member.userId}:${activationSequence}`,
            occurredAtMs: nowMs,
            outcome: {
              tenure_days: tenureDays,
              activation_sequence: activationSequence,
            },
          });
          enqueued += res.enqueued;
        }

        // 3. 90-day active retention milestone.
        if (nowMs - member.joinedAtMs >= 90 * DAY_MS) {
          const res = await notifyConnectedAppsMemberOutcome({
            ctx,
            communityId,
            userId: membership.userId,
            type: "member.retained_90d",
            dedupeKey: `member.retained_90d:${member.userId}:${activationSequence}`,
            occurredAtMs: nowMs,
            outcome: {
              tenure_days: tenureDays,
              activation_sequence: activationSequence,
            },
          });
          enqueued += res.enqueued;
        }

        // 4. Chief of Staff verified save (strict 3-step Stripe-renewal proof).
        if (member.verifiedSave90d.saved) {
          const verifiedAtIso = member.verifiedSave90d.verified_at;
          const verifiedAtMs = Date.parse(verifiedAtIso);
          const res = await notifyConnectedAppsMemberOutcome({
            ctx,
            communityId,
            userId: membership.userId,
            type: "member.saved",
            dedupeKey: `member.saved:${member.userId}:${activationSequence}:${verifiedAtIso}`,
            occurredAtMs: Number.isFinite(verifiedAtMs) ? verifiedAtMs : nowMs,
            outcome: {
              saved_mrr_base_units: member.verifiedSave90d.saved_mrr_base_units,
              currency: member.verifiedSave90d.currency,
              currency_decimals: member.verifiedSave90d.currency_decimals,
              verified_at: verifiedAtIso,
              activation_sequence: activationSequence,
            },
          });
          enqueued += res.enqueued;
        }
      }
    }

    if (!page.isDone && page.continueCursor && depth + 1 < MAX_SWEEP_DEPTH && ctx.scheduler) {
      await ctx.scheduler.runAfter(
        5_000,
        internal.connectedAppOutcomes.sweepConnectedAppMemberOutcomesInternal,
        { nowMs, limit, cursor: page.continueCursor, depth: depth + 1 },
      );
    }

    return { communitiesScanned, enqueued, hasMore: !page.isDone };
  },
});
