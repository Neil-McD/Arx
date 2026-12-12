import {
  communityMembershipRowIsActive,
  getUniqueCommunityMembershipByPair,
  normalizeIdValue,
  requireCommunityChatAccess,
} from "./communityCore";
import { heldTiers } from "./communityHeldTiers";

export type ChannelActorKind = "human" | "community_agent_for_member" | "external_mcp" | "community_agent" | "community_app";
export type ChannelCapabilities = { canRead: boolean; canPost: boolean; canReply: boolean; canManage: boolean };
export type ChannelPolicy = {
  _id?: any;
  communityId: any;
  status: "active" | "archived";
  accessMode: "all_members" | "restricted";
  postingPolicy: "members" | "managers";
  replyPolicy?: "members" | "managers" | "disabled";
};

// Constructed by server handlers AFTER authenticating the caller. Never accept
// this object, its manager bit, or its principal key from a public API argument.
export type ChannelActor = {
  communityId: any;
  kind: ChannelActorKind;
  principalKey: string;
  userId?: any;
  isManager: boolean;
  membershipId?: string;
  membershipActivationSequence?: number;
};

export async function resolveCommunityChannelActor(args: {
  ctx: any; communityId: any; userId: any; kind?: ChannelActorKind;
}): Promise<ChannelActor> {
  const kind = args.kind ?? "human";
  if (!["human", "community_agent_for_member", "external_mcp", "community_agent", "community_app"].includes(kind)) {
    throw new Error("community_channel_actor_invalid");
  }
  const { community } = await requireCommunityChatAccess(args);
  // A sponsor keeps the community run authorized, but never lends their
  // private-room grants or administrative privileges to the community agent.
  if (kind === "community_agent") {
    return { communityId: community._id, kind, principalKey: "community_agent", isManager: false };
  }
  const isOwner = normalizeIdValue(community.ownerId) === normalizeIdValue(args.userId);
  const membership = isOwner && kind !== "community_app"
    ? null
    : await getUniqueCommunityMembershipByPair(args);
  return {
    communityId: community._id,
    kind,
    principalKey: `user:${normalizeIdValue(args.userId)}`,
    userId: args.userId,
    isManager: kind !== "community_app" && (isOwner || membership?.role === "admin"),
    ...(membership && communityMembershipRowIsActive(membership) ? {
      membershipId: normalizeIdValue(membership._id),
      membershipActivationSequence: Math.max(0, Math.floor(Number(membership.activationSequence ?? 0))),
    } : {}),
  };
}

export function evaluateCommunityChannelCapabilities(args: {
  channel: ChannelPolicy; actor: ChannelActor; hasGrant: boolean;
}): ChannelCapabilities {
  const { channel, actor, hasGrant } = args;
  const denied = { canRead: false, canPost: false, canReply: false, canManage: false };
  if (
    !["human", "community_agent_for_member", "external_mcp", "community_agent", "community_app"].includes(actor.kind) ||
    !actor.principalKey ||
    !normalizeIdValue(channel.communityId) ||
    normalizeIdValue(channel.communityId) !== normalizeIdValue(actor.communityId) ||
    channel.status !== "active" ||
    !["all_members", "restricted"].includes(channel.accessMode) ||
    !["members", "managers"].includes(channel.postingPolicy) ||
    !["members", "managers", "disabled"].includes(channel.replyPolicy ?? "members")
  ) return denied;
  const manager = actor.kind !== "community_agent" && actor.kind !== "community_app" && actor.isManager === true;
  const canRead = channel.accessMode === "all_members" || manager || hasGrant;
  const publisher = manager || (actor.kind === "community_agent" && hasGrant);
  return {
    canRead,
    canPost: canRead && (channel.postingPolicy === "members" || publisher),
    canReply: canRead && (channel.replyPolicy !== "disabled") &&
      ((channel.replyPolicy ?? "members") === "members" || publisher),
    canManage: canRead && actor.kind === "human" && manager,
  };
}

export async function getCommunityChannelCapabilities(args: {
  ctx: any; channel: ChannelPolicy; actor: ChannelActor;
}): Promise<ChannelCapabilities> {
  let hasGrant = false;
  if (args.channel._id && normalizeIdValue(args.channel.communityId) === normalizeIdValue(args.actor.communityId)) {
    // Shared member-post rooms need no grant lookup. Manager-only publishing
    // by a community agent, and all restricted access, require an exact grant.
    if (args.channel.accessMode === "restricted" || args.channel.postingPolicy === "managers" || args.channel.replyPolicy === "managers") {
      const rows = await args.ctx.db.query("communityChannelParticipants")
        .withIndex("by_channel_principal", (q: any) =>
          q.eq("channelId", args.channel._id).eq("principalKey", args.actor.principalKey))
        .take(2);
      if (rows.length > 1) throw new Error("community_channel_participant_duplicate");
      const grant = rows[0];
      hasGrant = grant?.status === "active" &&
        normalizeIdValue(grant.communityId) === normalizeIdValue(args.channel.communityId) &&
        (args.actor.kind === "community_agent" || (
          Boolean(args.actor.membershipId) &&
          normalizeIdValue(grant.membershipId) === args.actor.membershipId &&
          grant.membershipActivationSequence === args.actor.membershipActivationSequence
        ));
      // Plan-derived seats synchronize asynchronously for large communities;
      // revalidate plan-only seats against live held tiers so removing a pod
      // from a tier revokes access immediately (fail closed).
      if (
        hasGrant &&
        args.actor.kind !== "community_agent" &&
        Array.isArray(grant?.reasons) &&
        grant.reasons.length > 0 &&
        grant.reasons.every((reason: string) => reason === "plan")
      ) {
        const actorUserId =
          args.actor.userId ??
          (args.actor.principalKey.startsWith("user:")
            ? args.ctx.db.normalizeId("users", args.actor.principalKey.slice("user:".length))
            : null);
        const held = actorUserId
          ? await heldTiers(args.ctx, args.channel.communityId, actorUserId)
          : null;
        hasGrant = Boolean(
          held?.tiers.some((tier) =>
            tier.podChannelIds.some(
              (channelId: any) => normalizeIdValue(channelId) === normalizeIdValue(args.channel._id),
            ),
          ),
        );
      }
    }
  }
  return evaluateCommunityChannelCapabilities({ ...args, hasGrant });
}

export async function requireCommunityChannelCapability(args: {
  ctx: any; channel: ChannelPolicy; actor: ChannelActor; capability: keyof ChannelCapabilities;
}): Promise<ChannelCapabilities> {
  const capabilities = await getCommunityChannelCapabilities(args);
  if (!capabilities[args.capability]) throw new Error("community_channel_unavailable");
  return capabilities;
}
