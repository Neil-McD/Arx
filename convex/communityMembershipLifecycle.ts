import { internal } from "./_generated/api";
import { communityAgentIsOn } from "./communityApps";
import { communityHasProactiveAgentTier } from "./founderInferenceCore";
import { memberAccessChanged } from "./communityPlanPods";
import { notifyConnectedAppsMemberOutcome } from "./connectedAppNotify";
import {
  type CommunityMembershipLike,
  type CommunityMembershipState,
  COMMUNITY_MEMBERSHIP_PAYMENT_HOLD_REASONS,
  adjustCommunityActiveMemberCountForMembershipTransition,
  communityMembershipRowIsActive,
  communityMembershipState,
  getUniqueCommunityMembershipByPair,
  normalizeCommunityRoleForOutput,
} from "./communityCore";
import { syncCommunityMemberSearchEntry } from "./communityMemberSearch";
import { markCommunityMemberViewCountsStale } from "./communityMemberRecords";
import { incrementCommunityDailyAnalytics } from "./communityAnalyticsRollups";
import { recordCommunityActivityEventBestEffort } from "./communityActivity";
import { ensureCommunityPresenceBaseline } from "./communityPresenceCore";
import { deleteCommunityJoinRequestByPair } from "./communityJoinRequestCore";
import { enqueueCommunityMemberIdentify } from "./distributionAttribution";
import {
  acquisitionAttributionRowPatch,
  hasAnyAttributionOnRow,
  normalizeCommunityAcquisitionAttribution,
  normalizeDistributionAttributionTracking,
  type CommunityAcquisitionAttribution,
} from "./distributionAttributionCore";

export type CommunityMembershipAccessSource =
  | "free_grant"
  | "manual_grant"
  | "paid_subscription"
  | "app_grant";

export async function activateCommunityMembershipCore(args: {
  ctx: any;
  communityId: any;
  userId: any;
  role?: "admin" | "moderator" | "member";
  accessSource: CommunityMembershipAccessSource;
  pricePointId?: any;
  activationReason: string;
  nowMs: number;
  skipMemberCountSync?: boolean;
  distributionAttribution?: CommunityAcquisitionAttribution | null;
}): Promise<{
  membership: CommunityMembershipLike;
  accessGranted: boolean;
  activationMarker: string | null;
}> {
  const incomingAttribution = normalizeCommunityAcquisitionAttribution(args.distributionAttribution);
  const existing = await getUniqueCommunityMembershipByPair({
    ctx: args.ctx,
    communityId: args.communityId,
    userId: args.userId,
  });
  const existingHasAttribution = hasAnyAttributionOnRow(existing);
  const attributionPatch =
    !existingHasAttribution && incomingAttribution
      ? {
          ...acquisitionAttributionRowPatch(incomingAttribution),
          attributedAt: args.nowMs,
        }
      : {};
  const effectiveDeAttribution = existingHasAttribution
    ? normalizeDistributionAttributionTracking({
        anonymousId: existing?.attributionAnonymousId,
        clickId: existing?.attributionClickId,
      })
    : normalizeDistributionAttributionTracking(incomingAttribution);

  if (existing && communityMembershipRowIsActive(existing)) {
    const role = args.role ?? (normalizeCommunityRoleForOutput(existing.role) || "member");
    await args.ctx.db.patch(existing._id, {
      role,
      accessSource: args.accessSource,
      ...(args.pricePointId ? { pricePointId: args.pricePointId } : {}),
      ...attributionPatch,
      state: "active",
      updatedAt: args.nowMs,
    });
    const refreshed = (await args.ctx.db.get(existing._id)) as CommunityMembershipLike | null;
    if (!refreshed) throw new Error("community_membership_not_found");
    await ensureCommunityPresenceBaseline({
      ctx: args.ctx,
      communityId: args.communityId,
      userId: args.userId,
      baselineAt: Number(existing.activatedAt ?? existing.createdAt ?? args.nowMs),
    });
    await deleteCommunityJoinRequestByPair({
      ctx: args.ctx,
      communityId: args.communityId,
      userId: args.userId,
    });
    return {
      membership: refreshed,
      accessGranted: false,
      activationMarker: null,
    };
  }

  const activationSequence = existing
    ? Math.max(1, Math.floor(Number(existing.activationSequence ?? 1))) + 1
    : 1;
  // Coming back after leaving, removal or a ban starts as a member: a role
  // held before is never restored by rejoining.
  const role = args.role ?? "member";
  let membershipId: any;
  if (existing) {
    membershipId = existing._id;
    await args.ctx.db.patch(existing._id, {
      role,
      accessSource: args.accessSource,
      ...(args.pricePointId ? { pricePointId: args.pricePointId } : {}),
      ...attributionPatch,
      state: "active",
      activationSequence,
      connectedAppGeneration: (existing.connectedAppGeneration ?? 0) + 1,
      activatedAt: args.nowMs,
      revokedAt: undefined,
      revokedReason: undefined,
      updatedAt: args.nowMs,
    });
  } else {
    membershipId = await args.ctx.db.insert("communityMemberships" as any, {
      communityId: args.communityId,
      userId: args.userId,
      role,
      accessSource: args.accessSource,
      ...(args.pricePointId ? { pricePointId: args.pricePointId } : {}),
      ...attributionPatch,
      state: "active",
      activationSequence,
      activatedAt: args.nowMs,
      webVisits: {},
      createdAt: args.nowMs,
      updatedAt: args.nowMs,
    });
  }
  const membership = (await args.ctx.db.get(membershipId)) as CommunityMembershipLike | null;
  if (!membership) throw new Error("community_membership_activation_failed");
  await ensureCommunityPresenceBaseline({
    ctx: args.ctx,
    communityId: args.communityId,
    userId: args.userId,
    baselineAt: args.nowMs,
  });
  if (!args.skipMemberCountSync) {
    await adjustCommunityActiveMemberCountForMembershipTransition({
      ctx: args.ctx,
      communityId: args.communityId,
      before: existing,
      after: membership,
    });
  }
  await syncCommunityMemberSearchEntry(args.ctx, {
    communityId: args.communityId,
    userId: args.userId,
    role,
    active: true,
    nowMs: args.nowMs,
  });
  await markCommunityMemberViewCountsStale(args.ctx, args.communityId, args.nowMs);
  if (!existing) {
    await incrementCommunityDailyAnalytics(args.ctx, {
      communityId: args.communityId,
      nowMs: args.nowMs,
      newMembersDelta: 1,
    });
  }
  await recordCommunityActivityEventBestEffort({
    ctx: args.ctx,
    communityId: args.communityId,
    type: "member_joined",
    actorUserId: args.userId,
    targetType: "membership",
    targetId: membershipId,
    dedupeKey: `member_joined:${String(membershipId)}:${activationSequence}`,
    nowMs: args.nowMs,
  });
  await deleteCommunityJoinRequestByPair({
    ctx: args.ctx,
    communityId: args.communityId,
    userId: args.userId,
  });
  // One door: the community's connected apps re-read this person's access and receive the joined outcome.
  await memberAccessChanged(args.ctx, args.communityId, args.userId);
  try {
    await notifyConnectedAppsMemberOutcome({
      ctx: args.ctx,
      communityId: args.communityId,
      userId: args.userId,
      type: "member.joined",
      dedupeKey: `member.joined:${String(args.userId)}:${activationSequence}`,
      occurredAtMs: args.nowMs,
      outcome: {
        access_source: args.accessSource,
        reason: args.activationReason,
        activation_sequence: activationSequence,
        rejoined: Boolean(existing),
      },
    });
  } catch {
    // Best-effort: never block membership activation or checkout settlement.
  }
  // Best-effort per-community Distribution Engineer identify delivery (never blocks join/checkout).
  if (role === "member" && effectiveDeAttribution) {
    try {
      await enqueueCommunityMemberIdentify({
        ctx: args.ctx,
        communityId: args.communityId,
        userId: args.userId,
        tracking: effectiveDeAttribution,
        nowMs: args.nowMs,
      });
    } catch {
      // Best-effort: never block membership activation or checkout settlement.
    }
  }
  // Automated Day-0 Member Onboarding (Chief of Staff plan only; $0 on Free/Guide).
  if (role === "member" && args.ctx.scheduler) {
    try {
      const [agentOn, hasProactive] = await Promise.all([
        communityAgentIsOn(args.ctx, args.communityId),
        communityHasProactiveAgentTier(args.ctx, args.communityId, args.nowMs),
      ]);
      if (agentOn && hasProactive) {
        const isLiveJoin =
          args.activationReason === "public_join" ||
          args.activationReason === "billing_entitlement" ||
          args.activationReason === "connected_app_rejoin";
        await args.ctx.scheduler.runAfter(
          15_000,
          (internal as any).communityMemberCoach.runNewMemberOnboardingInternal,
          {
            communityId: args.communityId,
            memberUserId: args.userId,
            activationSequence,
            isLiveJoin,
          },
        );
      }
    } catch {
      // Best-effort: never block membership activation or checkout settlement.
    }
  }
  return {
    membership,
    accessGranted: true,
    activationMarker: `${String(membershipId)}:${activationSequence}:${args.activationReason}`,
  };
}

export const COMMUNITY_MEMBER_LEFT_REASON = "left_by_member";

// Every move out of `active`. Granting (above) is the only way back in.
const ENDING_MOVES: Record<CommunityMembershipState, readonly CommunityMembershipState[]> = {
  active: ["left", "removed", "lapsed", "payment_hold"],
  left: [],
  removed: [],
  lapsed: ["payment_hold"],
  // Only once an event that lifts holds has arrived (see below).
  payment_hold: ["lapsed"],
};

export function canEndCommunityMembership(from: CommunityMembershipState, to: CommunityMembershipState): boolean {
  return ENDING_MOVES[from].includes(to);
}

// The fields a membership ending writes.
export function endedCommunityMembershipFields(args: {
  membership: CommunityMembershipLike;
  to: CommunityMembershipState;
  reason: string;
  nowMs: number;
}) {
  const from = communityMembershipState(args.membership);
  if (!from || !canEndCommunityMembership(from, args.to)) {
    throw new Error(`community_membership_transition_invalid:${from}->${args.to}`);
  }
  return {
    state: args.to,
    connectedAppGeneration: (args.membership.connectedAppGeneration ?? 0) + 1,
    revokedAt: args.nowMs,
    revokedReason: args.reason,
    updatedAt: args.nowMs,
  };
}

// What a subscription update from the payment provider does to a membership.
// It never brings back someone who left or was removed, and only an event that
// lifts holds (a new paid invoice, a won dispute) clears a payment hold.
export function communityMembershipStateAfterSubscriptionUpdate(args: {
  current: CommunityMembershipState;
  grantsAccess: boolean;
  liftsHold: boolean;
  reason: string;
}): CommunityMembershipState {
  if (args.current === "left" || args.current === "removed") return args.current;
  if (args.current === "payment_hold" && !args.liftsHold) return "payment_hold";
  if (args.grantsAccess) return "active";
  return COMMUNITY_MEMBERSHIP_PAYMENT_HOLD_REASONS.has(args.reason) ? "payment_hold" : "lapsed";
}
