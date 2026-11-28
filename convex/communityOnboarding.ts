// Per-community onboarding (docs/specs/community-onboarding-v1.md):
// Zero-setup Day-0 welcome & orientation for Free, Guide, and Chief of Staff
// communities, plus owner/admin settings and safe member preview.
// Zero model calls on load; strictly fail-closed on membership and roles.
import { v } from "convex/values";
import { mutation, query } from "./_generated/server";
import { resolveUserIdForAuthenticatedRequest } from "./authActor";
import { communityAgentIsOn } from "./communityApps";
import {
  communityResourceIsLiveModulePage,
  communityResourceModuleIsLive,
  getUniqueCommunityMembershipByPair,
  normalizeCommunityRoleForOutput,
  normalizeIdValue,
  requireCommunityChatAccess,
  requireCommunityManager,
} from "./communityCore";
import { eventViewer, visibleEvents } from "./communityEventAudience";
import {
  expandCommunityEventRows,
  listCommunityEventExpansionCandidates,
} from "./communityEvents";
import { resolveCommunityInferenceFundingAdmission } from "./founderInferenceCore";
import { resolveUserProfileDisplayProjection } from "./userProfileProjection";
import {
  buildCommunityOnboardingArrival,
  buildDefaultWelcomeNote,
  normalizeOnboardingWelcomeNote,
  normalizeSafeConnectedAppUrl,
  type CommunityOnboardingArrival,
  type CommunityOnboardingSettingsView,
  type MemberOnboardingStatus,
  type OnboardingTier,
} from "../shared/communityOnboarding";
import { normalizeFounderPlanTier } from "../shared/founderPlan";

const DAY_MS = 86_400_000;
const EVENT_LOOKAHEAD_DAYS = 14;
const MODULES_SCAN_CAP = 30;
const LESSONS_SCAN_CAP = 80;
const CHANNELS_SCAN_CAP = 50;
const APPS_SCAN_CAP = 20;

function firstNameFrom(raw: string | null | undefined): string | null {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return null;
  return trimmed.split(/\s+/)[0] ?? null;
}

async function resolveCommunityOnboardingTier(
  ctx: any,
  communityId: any,
  nowMs: number,
): Promise<{ tier: OnboardingTier; agentOn: boolean }> {
  const [funding, agentOn] = await Promise.all([
    resolveCommunityInferenceFundingAdmission(ctx, communityId, nowMs).catch(
      () => ({ ok: false as const }),
    ),
    communityAgentIsOn(ctx, communityId),
  ]);

  if (!funding.ok) {
    return { tier: "free", agentOn: false };
  }
  const tier = normalizeFounderPlanTier((funding as any).planTier);
  return { tier, agentOn };
}

async function resolveIntroChannel(
  ctx: any,
  communityId: any,
  configIntroChannelId?: any,
): Promise<{ id: any; name: string } | null> {
  if (configIntroChannelId) {
    const configured = await ctx.db.get(configIntroChannelId);
    if (
      configured &&
      String(configured.communityId) === String(communityId) &&
      configured.status === "active" &&
      configured.accessMode === "all_members" &&
      configured.postingPolicy === "members"
    ) {
      return { id: configured._id, name: String(configured.name ?? "general") };
    }
  }

  const channels = await ctx.db
    .query("communityChannels")
    .withIndex("by_community_access_status_position", (q: any) =>
      q
        .eq("communityId", communityId)
        .eq("accessMode", "all_members")
        .eq("status", "active"),
    )
    .take(CHANNELS_SCAN_CAP);

  const memberWritable = channels.filter(
    (ch: any) => ch.postingPolicy === "members",
  );
  const introNamed = memberWritable.find((ch: any) => {
    const slug = String(ch.slug ?? ch.name ?? "").trim().toLowerCase();
    return slug === "introductions" || slug === "intro" || slug === "welcome";
  });
  if (introNamed) {
    return { id: introNamed._id, name: String(introNamed.name ?? "general") };
  }
  const general =
    memberWritable.find((ch: any) => ch.systemRole === "general") ??
    memberWritable[0] ??
    channels.find((ch: any) => ch.systemRole === "general") ??
    channels[0];
  return general ? { id: general._id, name: String(general.name ?? "general") } : null;
}

async function resolveStarterCourse(
  ctx: any,
  communityId: any,
): Promise<{
  starterCourse: {
    moduleName: string;
    firstLessonTitle: string | null;
    totalLessons: number;
  } | null;
  hasKnowledge: boolean;
}> {
  const modules = (
    await ctx.db
      .query("communityResourceModules")
      .withIndex("by_community_sortOrder", (q: any) => q.eq("communityId", communityId))
      .take(MODULES_SCAN_CAP)
  )
    .filter((mod: any) => communityResourceModuleIsLive(mod))
    .sort(
      (a: any, b: any) =>
        (a.sortOrder ?? Number.MAX_SAFE_INTEGER) -
          (b.sortOrder ?? Number.MAX_SAFE_INTEGER) || a.createdAt - b.createdAt,
    );

  for (const mod of modules) {
    const liveSet = new Set([normalizeIdValue(mod._id)]);
    const lessons = (
      await ctx.db
        .query("communityResources")
        .withIndex("by_community_module", (q: any) =>
          q.eq("communityId", communityId).eq("moduleId", mod._id),
        )
        .take(LESSONS_SCAN_CAP)
    )
      .filter((row: any) => communityResourceIsLiveModulePage(row, liveSet))
      .sort(
        (a: any, b: any) =>
          (a.sortOrder ?? Number.MAX_SAFE_INTEGER) -
            (b.sortOrder ?? Number.MAX_SAFE_INTEGER) ||
          a.createdAt - b.createdAt,
      );

    if (lessons.length > 0) {
      return {
        starterCourse: {
          moduleName: String(mod.name ?? "Quickstart"),
          firstLessonTitle: lessons[0]?.title ? String(lessons[0].title) : null,
          totalLessons: lessons.length,
        },
        hasKnowledge: true,
      };
    }
  }

  return {
    starterCourse: null,
    hasKnowledge: modules.length > 0,
  };
}

async function resolveNextVisibleEvent(
  ctx: any,
  communityId: any,
  viewerUserId: any,
  nowMs: number,
  previewOnlyPublic = false,
): Promise<{ title: string; startsAt: string } | null> {
  const candidates = await listCommunityEventExpansionCandidates({
    ctx,
    communityId,
    startMs: nowMs,
    endMs: nowMs + EVENT_LOOKAHEAD_DAYS * DAY_MS,
    includeCancelled: false,
  });
  const filtered = previewOnlyPublic
    ? candidates.filter((row: any) => !row.podChannelId)
    : await visibleEvents(candidates, eventViewer(ctx, communityId, viewerUserId));
  const next = expandCommunityEventRows({
    rows: filtered,
    startMs: nowMs,
    endMs: nowMs + EVENT_LOOKAHEAD_DAYS * DAY_MS,
    includeCancelled: false,
    limit: 1,
  })[0];
  return next
    ? {
        title: String(next.title ?? "").slice(0, 120),
        startsAt: next.starts_at,
      }
    : null;
}

async function resolvePrimaryConnectedApp(
  ctx: any,
  communityId: any,
): Promise<{ name: string; appUrl: string } | null> {
  const apps = await ctx.db
    .query("connectedApps")
    .withIndex("by_community", (q: any) => q.eq("communityId", communityId))
    .take(APPS_SCAN_CAP);
  const live = apps
    .filter((app: any) => !app.revokedAt)
    .sort((a: any, b: any) => a.createdAt - b.createdAt);
  for (const app of live) {
    const safeUrl = normalizeSafeConnectedAppUrl(app.appUrl);
    const name = String(app.name ?? "").trim();
    if (safeUrl && name) {
      return { name, appUrl: safeUrl };
    }
  }
  return null;
}

async function readStageOneGoal(ctx: any, communityId: any): Promise<string | null> {
  const journey = await ctx.db
    .query("communityJourneyConfig")
    .withIndex("by_community", (q: any) => q.eq("communityId", communityId))
    .first();
  if (!journey || !Array.isArray(journey.stages) || journey.stages.length === 0) {
    return null;
  }
  const sorted = [...journey.stages].sort(
    (a: any, b: any) => Number(a.position ?? 0) - Number(b.position ?? 0),
  );
  const goal = String(sorted[0]?.goal ?? "").trim();
  return goal || null;
}

async function buildArrivalForContext(args: {
  ctx: any;
  community: any;
  viewerUserId: any;
  memberFirstName: string | null;
  activationSequence: number;
  status: MemberOnboardingStatus;
  show: boolean;
  isPreview: boolean;
  welcomeNoteOverride?: string | null;
  nowMs: number;
}): Promise<CommunityOnboardingArrival> {
  const { ctx, community, viewerUserId, nowMs } = args;
  const [
    tierState,
    config,
    founderDisplay,
    stageOneGoal,
    courseResult,
    nextEvent,
    connectedApp,
  ] = await Promise.all([
    resolveCommunityOnboardingTier(ctx, community._id, nowMs),
    ctx.db
      .query("communityOnboardingConfig")
      .withIndex("by_community", (q: any) => q.eq("communityId", community._id))
      .first(),
    resolveUserProfileDisplayProjection(ctx, community.ownerId),
    readStageOneGoal(ctx, community._id),
    resolveStarterCourse(ctx, community._id),
    resolveNextVisibleEvent(
      ctx,
      community._id,
      viewerUserId,
      nowMs,
      args.isPreview,
    ),
    resolvePrimaryConnectedApp(ctx, community._id),
  ]);

  const introChannel = await resolveIntroChannel(
    ctx,
    community._id,
    config?.introChannelId,
  );

  const customWelcomeNote =
    args.welcomeNoteOverride !== undefined
      ? normalizeOnboardingWelcomeNote(args.welcomeNoteOverride)
      : normalizeOnboardingWelcomeNote(config?.welcomeNote);

  return buildCommunityOnboardingArrival({
    show: args.show,
    isPreview: args.isPreview,
    tier: tierState.tier,
    agentOn: tierState.agentOn,
    status: args.status,
    activationSequence: args.activationSequence,
    communityName: String(community.name ?? "Community"),
    memberFirstName: args.memberFirstName,
    founderName: founderDisplay?.display_name ?? null,
    founderAvatarUrl: founderDisplay?.avatar_url ?? null,
    activeMemberCount: Number(community.activeMemberCount ?? 1),
    customWelcomeNote,
    oneLiner: community.oneLiner ?? null,
    description: community.description ?? null,
    stageOneGoal,
    starterCourse: courseResult.starterCourse,
    introChannelName: introChannel?.name ?? null,
    nextEvent,
    connectedApp,
    hasKnowledge: courseResult.hasKnowledge,
  });
}

export const getMemberOnboardingArrival = query({
  args: {
    authSubject: v.optional(v.string()),
    communityId: v.id("communities"),
  },
  handler: async (ctx, args): Promise<CommunityOnboardingArrival> => {
    const userId = await resolveUserIdForAuthenticatedRequest({
      ctx,
      authSubject: args.authSubject ?? null,
    });
    const { community } = await requireCommunityChatAccess({
      ctx,
      communityId: args.communityId,
      userId,
    });

    const nowMs = Date.now();
    const isOwner = String(community.ownerId) === String(userId);
    const membership = isOwner
      ? null
      : await getUniqueCommunityMembershipByPair({
          ctx,
          communityId: community._id,
          userId,
        });
    const isHostRole =
      isOwner || normalizeCommunityRoleForOutput(membership?.role) === "admin";
    const activationSequence = Math.max(
      1,
      Number((membership as any)?.activationSequence ?? 1),
    );

    if (isHostRole) {
      const tierState = await resolveCommunityOnboardingTier(
        ctx,
        community._id,
        nowMs,
      );
      return buildCommunityOnboardingArrival({
        show: false,
        isPreview: false,
        tier: tierState.tier,
        agentOn: tierState.agentOn,
        status: "completed",
        activationSequence,
        communityName: String(community.name ?? "Community"),
        activeMemberCount: Number(community.activeMemberCount ?? 1),
      });
    }

    const record = await ctx.db
      .query("communityMemberOnboarding")
      .withIndex("by_community_user_activation", (q: any) =>
        q
          .eq("communityId", community._id)
          .eq("userId", userId)
          .eq("activationSequence", activationSequence),
      )
      .first();

    const status: MemberOnboardingStatus =
      (record?.status as MemberOnboardingStatus | undefined) ?? "not_started";
    if (status !== "not_started") {
      const tierState = await resolveCommunityOnboardingTier(
        ctx,
        community._id,
        nowMs,
      );
      return buildCommunityOnboardingArrival({
        show: false,
        isPreview: false,
        tier: tierState.tier,
        agentOn: tierState.agentOn,
        status,
        activationSequence,
        communityName: String(community.name ?? "Community"),
        activeMemberCount: Number(community.activeMemberCount ?? 1),
      });
    }

    const viewerDisplay = await resolveUserProfileDisplayProjection(ctx, userId);
    return await buildArrivalForContext({
      ctx,
      community,
      viewerUserId: userId,
      memberFirstName: firstNameFrom(viewerDisplay?.display_name),
      activationSequence,
      status: "not_started",
      show: true,
      isPreview: false,
      nowMs,
    });
  },
});

export const dismissMemberOnboardingArrival = mutation({
  args: {
    authSubject: v.optional(v.string()),
    communityId: v.id("communities"),
  },
  handler: async (ctx, args) => {
    const userId = await resolveUserIdForAuthenticatedRequest({
      ctx,
      authSubject: args.authSubject ?? null,
    });
    const { community } = await requireCommunityChatAccess({
      ctx,
      communityId: args.communityId,
      userId,
    });
    const membership =
      String(community.ownerId) === String(userId)
        ? null
        : await getUniqueCommunityMembershipByPair({
            ctx,
            communityId: community._id,
            userId,
          });

    const activationSequence = Math.max(
      1,
      Number((membership as any)?.activationSequence ?? 1),
    );
    const nowMs = Date.now();
    const existing = await ctx.db
      .query("communityMemberOnboarding")
      .withIndex("by_community_user_activation", (q: any) =>
        q
          .eq("communityId", community._id)
          .eq("userId", userId)
          .eq("activationSequence", activationSequence),
      )
      .first();

    if (existing) {
      if (existing.status === "completed") {
        return { ok: true, status: "completed" as const };
      }
      await ctx.db.patch(existing._id, {
        status: "dismissed",
        dismissedAt: existing.dismissedAt ?? nowMs,
        updatedAt: nowMs,
      });
      return { ok: true, status: "dismissed" as const };
    }

    await ctx.db.insert("communityMemberOnboarding", {
      communityId: community._id,
      userId,
      activationSequence,
      status: "dismissed",
      dismissedAt: nowMs,
      createdAt: nowMs,
      updatedAt: nowMs,
    });
    return { ok: true, status: "dismissed" as const };
  },
});

async function loadSettingsView(
  ctx: any,
  community: any,
  nowMs: number,
): Promise<CommunityOnboardingSettingsView> {
  const [tierState, config, stageOneGoal] = await Promise.all([
    resolveCommunityOnboardingTier(ctx, community._id, nowMs),
    ctx.db
      .query("communityOnboardingConfig")
      .withIndex("by_community", (q: any) => q.eq("communityId", community._id))
      .first(),
    readStageOneGoal(ctx, community._id),
  ]);

  const introChannel = await resolveIntroChannel(
    ctx,
    community._id,
    config?.introChannelId,
  );

  return {
    tier: tierState.tier,
    agent_on: tierState.agentOn,
    welcome_note: normalizeOnboardingWelcomeNote(config?.welcomeNote),
    default_welcome_note: buildDefaultWelcomeNote({
      communityName: String(community.name ?? "Community"),
      oneLiner: community.oneLiner ?? null,
      description: community.description ?? null,
      stageOneGoal,
      agentOn: tierState.agentOn,
    }),
    intro_channel_name: introChannel?.name ?? null,
    intro_post_enabled: config?.introPostEnabled ?? true,
    updated_at: config?.updatedAt ?? null,
  };
}

export const getCommunityOnboardingSettings = query({
  args: {
    authSubject: v.optional(v.string()),
    communityId: v.id("communities"),
  },
  handler: async (ctx, args): Promise<CommunityOnboardingSettingsView> => {
    const userId = await resolveUserIdForAuthenticatedRequest({
      ctx,
      authSubject: args.authSubject ?? null,
    });
    const { community } = await requireCommunityManager({
      ctx,
      communityId: args.communityId,
      userId,
    });
    return await loadSettingsView(ctx, community, Date.now());
  },
});

export const updateCommunityOnboardingSettings = mutation({
  args: {
    authSubject: v.optional(v.string()),
    communityId: v.id("communities"),
    welcomeNote: v.optional(v.string()),
  },
  handler: async (ctx, args): Promise<CommunityOnboardingSettingsView> => {
    const userId = await resolveUserIdForAuthenticatedRequest({
      ctx,
      authSubject: args.authSubject ?? null,
    });
    const { community } = await requireCommunityManager({
      ctx,
      communityId: args.communityId,
      userId,
    });

    const nowMs = Date.now();
    const normalizedWelcome = normalizeOnboardingWelcomeNote(args.welcomeNote);
    const existing = await ctx.db
      .query("communityOnboardingConfig")
      .withIndex("by_community", (q: any) =>
        q.eq("communityId", community._id),
      )
      .first();

    if (existing) {
      await ctx.db.patch(existing._id, {
        welcomeNote: normalizedWelcome ?? undefined,
        updatedByUserId: userId,
        updatedAt: nowMs,
      });
    } else {
      await ctx.db.insert("communityOnboardingConfig", {
        communityId: community._id,
        ...(normalizedWelcome ? { welcomeNote: normalizedWelcome } : {}),
        updatedByUserId: userId,
        createdAt: nowMs,
        updatedAt: nowMs,
      });
    }

    return await loadSettingsView(ctx, community, nowMs);
  },
});

export const previewCommunityOnboardingArrival = query({
  args: {
    authSubject: v.optional(v.string()),
    communityId: v.id("communities"),
    welcomeNoteOverride: v.optional(v.string()),
  },
  handler: async (ctx, args): Promise<CommunityOnboardingArrival> => {
    const userId = await resolveUserIdForAuthenticatedRequest({
      ctx,
      authSubject: args.authSubject ?? null,
    });
    const { community } = await requireCommunityManager({
      ctx,
      communityId: args.communityId,
      userId,
    });

    const viewerDisplay = await resolveUserProfileDisplayProjection(ctx, userId);
    return await buildArrivalForContext({
      ctx,
      community,
      viewerUserId: userId,
      memberFirstName: firstNameFrom(viewerDisplay?.display_name) ?? "there",
      activationSequence: 1,
      status: "not_started",
      show: true,
      isPreview: true,
      ...(args.welcomeNoteOverride !== undefined
        ? { welcomeNoteOverride: args.welcomeNoteOverride }
        : {}),
      nowMs: Date.now(),
    });
  },
});
