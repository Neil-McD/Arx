// Per-community onboarding (docs/specs/community-onboarding-v1.md, Slices 1 & 2):
// Zero-setup Day-0 welcome & orientation for Free & Guide, plus Chief of Staff
// interactive Welcome Concierge Pop-Up, member-approved ontology capture across
// all 3 lenses, optional one-click intro post, Home starting-plan continuity,
// and owner/admin settings & safe preview.
// Zero model calls on load; strictly fail-closed on membership, roles & blocks.
import { v } from "convex/values";
import type { Id } from "./_generated/dataModel";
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
import { createCommunityInteractionComposerMessageCore } from "./communityInteractions";
import { recordMemberJourneyCoachOutcome } from "./communityMemberJourney";
import { resolveCommunityInferenceFundingAdmission } from "./founderInferenceCore";
import { insertMemberFacts } from "./memberOntologyCore";
import { resolveUserProfileDisplayProjection } from "./userProfileProjection";
import {
  buildCommunityOnboardingArrival,
  buildDefaultOnboardingQuestions,
  buildDefaultWelcomeNote,
  isOnboardingFactKind,
  MAX_ONBOARDING_FACT_BODY_LENGTH,
  MAX_ONBOARDING_INTRO_LENGTH,
  normalizeCustomOnboardingQuestions,
  normalizeOnboardingWelcomeNote,
  normalizeSafeConnectedAppUrl,
  resolveOnboardingDisplayMode,
  type CommunityOnboardingArrival,
  type CommunityOnboardingSettingsView,
  type MemberOnboardingStatus,
  type OnboardingPersistedPlanStep,
  type OnboardingTier,
} from "../shared/communityOnboarding";
import { normalizeFounderPlanTier } from "../shared/founderPlan";

const DAY_MS = 86_400_000;
const EVENT_LOOKAHEAD_DAYS = 14;
const MODULES_SCAN_CAP = 30;
const LESSONS_SCAN_CAP = 80;
const CHANNELS_SCAN_CAP = 50;
const APPS_SCAN_CAP = 20;
const MAX_STORED_PLAN_STEPS = 4;

const customQuestionValidator = v.object({
  key: v.string(),
  kind: v.string(),
  prompt: v.string(),
  chips: v.array(v.string()),
  optional: v.optional(v.boolean()),
});

const persistedStepInputValidator = v.object({
  key: v.string(),
  kind: v.string(),
  title: v.string(),
  detail: v.string(),
  targetKind: v.string(),
  targetValue: v.optional(v.string()),
});

function firstNameFrom(raw: string | null | undefined): string | null {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return null;
  return trimmed.split(/\s+/)[0] ?? null;
}

function mapStoredSteps(raw: any[] | undefined | null): OnboardingPersistedPlanStep[] {
  if (!Array.isArray(raw)) return [];
  const mapped: OnboardingPersistedPlanStep[] = [];
  for (const row of raw.slice(0, MAX_STORED_PLAN_STEPS)) {
    const kind =
      row?.kind === "course" ||
      row?.kind === "channel" ||
      row?.kind === "event" ||
      row?.kind === "app"
        ? row.kind
        : "course";
    const targetKind =
      row?.targetKind === "channel" ||
      row?.targetKind === "knowledge" ||
      row?.targetKind === "events" ||
      row?.targetKind === "app"
        ? row.targetKind
        : "knowledge";
    const targetValue =
      targetKind === "app"
        ? normalizeSafeConnectedAppUrl(row?.targetValue)
        : row?.targetValue
          ? String(row.targetValue).trim().slice(0, 120) || null
          : null;
    if (targetKind === "app" && !targetValue) continue;
    const key = String(row?.key ?? "").trim().slice(0, 40);
    const title = String(row?.title ?? "").trim().slice(0, 100);
    const detail = String(row?.detail ?? "").trim().slice(0, 180);
    if (!key || !title) continue;
    mapped.push({
      key,
      kind,
      title,
      detail,
      target_kind: targetKind,
      target_value: targetValue,
      completed_at: typeof row?.completedAt === "number" ? row.completedAt : null,
    });
  }
  return mapped;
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

async function listMemberWritableChannels(
  ctx: any,
  communityId: any,
): Promise<Array<{ id: any; name: string; slug: string; systemRole?: string }>> {
  const channels = await ctx.db
    .query("communityChannels")
    .withIndex("by_community_access_status_position", (q: any) =>
      q
        .eq("communityId", communityId)
        .eq("accessMode", "all_members")
        .eq("status", "active"),
    )
    .take(CHANNELS_SCAN_CAP);

  return channels
    .filter((ch: any) => ch.postingPolicy === "members")
    .map((ch: any) => ({
      id: ch._id,
      name: String(ch.name ?? "general"),
      slug: String(ch.slug ?? ch.name ?? "general").trim().toLowerCase(),
      systemRole: ch.systemRole ? String(ch.systemRole) : undefined,
    }));
}

async function resolveIntroChannel(
  ctx: any,
  communityId: any,
  configIntroChannelId?: any,
): Promise<{ id: Id<"communityChannels">; name: string } | null> {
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

  const memberWritable = await listMemberWritableChannels(ctx, communityId);
  const introNamed = memberWritable.find(
    (ch) => ch.slug === "introductions" || ch.slug === "intro" || ch.slug === "welcome",
  );
  if (introNamed) {
    return { id: introNamed.id, name: introNamed.name };
  }
  const general =
    memberWritable.find((ch) => ch.systemRole === "general") ?? memberWritable[0];
  if (general) {
    return { id: general.id, name: general.name };
  }

  const allPublic = await ctx.db
    .query("communityChannels")
    .withIndex("by_community_access_status_position", (q: any) =>
      q
        .eq("communityId", communityId)
        .eq("accessMode", "all_members")
        .eq("status", "active"),
    )
    .take(5);
  const fallback =
    allPublic.find((ch: any) => ch.systemRole === "general") ?? allPublic[0];
  return fallback ? { id: fallback._id, name: String(fallback.name ?? "general") } : null;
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
  dismissedAt?: number | null;
  introPosted?: boolean;
  startingPlanSteps?: OnboardingPersistedPlanStep[];
  isHostRole: boolean;
  isPreview: boolean;
  welcomeNoteOverride?: string | null;
  introPostEnabledOverride?: boolean;
  customQuestionsOverride?: unknown;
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

  const customQuestions =
    args.customQuestionsOverride !== undefined
      ? normalizeCustomOnboardingQuestions(args.customQuestionsOverride)
      : normalizeCustomOnboardingQuestions(config?.customQuestions);

  const introPostEnabled =
    args.introPostEnabledOverride !== undefined
      ? args.introPostEnabledOverride
      : config?.introPostEnabled !== false;

  const steps = args.startingPlanSteps ?? [];
  const mode = resolveOnboardingDisplayMode({
    isHostRole: args.isHostRole,
    isPreview: args.isPreview,
    tier: tierState.tier,
    agentOn: tierState.agentOn,
    status: args.status,
    dismissedAt: args.dismissedAt,
    hasActivePlanSteps: steps.length > 0,
  });

  return buildCommunityOnboardingArrival({
    show: mode !== "none",
    mode,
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
    introChannelId: introChannel ? String(introChannel.id) : null,
    introChannelName: introChannel?.name ?? null,
    introPostEnabled: Boolean(introPostEnabled && introChannel),
    introPosted: Boolean(args.introPosted),
    customQuestions,
    startingPlanSteps: steps,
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
        mode: "none",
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
    const storedSteps = mapStoredSteps(record?.startingPlanSteps);
    const tierState = await resolveCommunityOnboardingTier(
      ctx,
      community._id,
      nowMs,
    );
    const mode = resolveOnboardingDisplayMode({
      isHostRole: false,
      isPreview: false,
      tier: tierState.tier,
      agentOn: tierState.agentOn,
      status,
      dismissedAt: record?.dismissedAt ?? null,
      hasActivePlanSteps: storedSteps.length > 0,
    });

    if (mode === "none") {
      return buildCommunityOnboardingArrival({
        show: false,
        mode: "none",
        isPreview: false,
        tier: tierState.tier,
        agentOn: tierState.agentOn,
        status,
        activationSequence,
        communityName: String(community.name ?? "Community"),
        activeMemberCount: Number(community.activeMemberCount ?? 1),
        introPosted: Boolean(record?.introPostedAt),
        startingPlanSteps: storedSteps,
      });
    }

    const viewerDisplay = await resolveUserProfileDisplayProjection(ctx, userId);
    return await buildArrivalForContext({
      ctx,
      community,
      viewerUserId: userId,
      memberFirstName: firstNameFrom(viewerDisplay?.display_name),
      activationSequence,
      status,
      dismissedAt: record?.dismissedAt ?? null,
      introPosted: Boolean(record?.introPostedAt),
      startingPlanSteps: storedSteps,
      isHostRole: false,
      isPreview: false,
      nowMs,
    });
  },
});

export const skipMemberConciergeOnboarding = mutation({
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
      if (existing.status === "completed" || existing.status === "dismissed") {
        return { ok: true, status: existing.status };
      }
      await ctx.db.patch(existing._id, {
        status: "skipped",
        updatedAt: nowMs,
      });
      return { ok: true, status: "skipped" as const };
    }

    await ctx.db.insert("communityMemberOnboarding", {
      communityId: community._id,
      userId,
      activationSequence,
      status: "skipped",
      createdAt: nowMs,
      updatedAt: nowMs,
    });
    return { ok: true, status: "skipped" as const };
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
        // Keep completion intact while hiding the Home starting-plan card.
        await ctx.db.patch(existing._id, {
          dismissedAt: existing.dismissedAt ?? nowMs,
          updatedAt: nowMs,
        });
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

export const completeMemberConciergeOnboarding = mutation({
  args: {
    authSubject: v.optional(v.string()),
    communityId: v.id("communities"),
    facts: v.array(
      v.object({
        kind: v.string(),
        body: v.string(),
      }),
    ),
    startingPlanSteps: v.array(persistedStepInputValidator),
    postIntro: v.optional(v.boolean()),
    introPostText: v.optional(v.string()),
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
    if (isHostRole) {
      throw new Error("onboarding_member_only");
    }

    const nowMs = Date.now();
    const tierState = await resolveCommunityOnboardingTier(
      ctx,
      community._id,
      nowMs,
    );
    if (tierState.tier !== "chief_of_staff" || !tierState.agentOn) {
      throw new Error("onboarding_chief_of_staff_required");
    }

    const activationSequence = Math.max(
      1,
      Number((membership as any)?.activationSequence ?? 1),
    );

    // 1) Write explicitly member-approved People Facts directly into the canonical
    //    member ontology (provenance: "stated_interview" -> consentState: "approved").
    const seenKinds = new Set<string>();
    const factDrafts: Array<{
      kind: "goal" | "situation" | "interest" | "skill" | "preference";
      body: string;
      provenance: "stated_interview";
      evidenceRef: string;
    }> = [];
    for (const entry of args.facts.slice(0, 5)) {
      if (!isOnboardingFactKind(entry.kind)) continue;
      if (seenKinds.has(entry.kind)) continue;
      const body = String(entry.body ?? "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, MAX_ONBOARDING_FACT_BODY_LENGTH);
      if (!body) continue;
      seenKinds.add(entry.kind);
      factDrafts.push({
        kind: entry.kind,
        body,
        provenance: "stated_interview",
        evidenceRef: `onboarding:act:${activationSequence}`,
      });
    }

    let factsSaved = 0;
    if (factDrafts.length > 0) {
      const inserted = await insertMemberFacts(ctx, {
        userId,
        communityId: community._id,
        drafts: factDrafts,
        createdByActorType: "member",
        createdByUserId: userId,
        confirmMarker: `onboarding:act:${activationSequence}`,
        nowMs,
      });
      factsSaved = inserted.length;
    }

    // 2) Normalize & sanitize the personalized starting plan steps for Home continuity.
    const cleanSteps: Array<{
      key: string;
      kind: string;
      title: string;
      detail: string;
      targetKind: string;
      targetValue?: string;
    }> = [];
    const seenStepKeys = new Set<string>();
    for (const step of args.startingPlanSteps.slice(0, MAX_STORED_PLAN_STEPS)) {
      const key = String(step.key ?? "").trim().slice(0, 40);
      const title = String(step.title ?? "").trim().slice(0, 100);
      const detail = String(step.detail ?? "").trim().slice(0, 180);
      const kind =
        step.kind === "course" ||
        step.kind === "channel" ||
        step.kind === "event" ||
        step.kind === "app"
          ? step.kind
          : "course";
      const targetKind =
        step.targetKind === "channel" ||
        step.targetKind === "knowledge" ||
        step.targetKind === "events" ||
        step.targetKind === "app"
          ? step.targetKind
          : "knowledge";
      if (!key || !title || seenStepKeys.has(key)) continue;
      if (targetKind === "app") {
        const safeUrl = normalizeSafeConnectedAppUrl(step.targetValue);
        if (!safeUrl) continue;
        seenStepKeys.add(key);
        cleanSteps.push({ key, kind, title, detail, targetKind, targetValue: safeUrl });
      } else {
        seenStepKeys.add(key);
        const val = step.targetValue ? String(step.targetValue).trim().slice(0, 120) : undefined;
        cleanSteps.push({
          key,
          kind,
          title,
          detail,
          targetKind,
          ...(val ? { targetValue: val } : {}),
        });
      }
    }

    const existing = await ctx.db
      .query("communityMemberOnboarding")
      .withIndex("by_community_user_activation", (q: any) =>
        q
          .eq("communityId", community._id)
          .eq("userId", userId)
          .eq("activationSequence", activationSequence),
      )
      .first();

    // 3) Optional one-click intro post — strictly member-confirmed and idempotent.
    let introPosted = Boolean(existing?.introPostedAt);
    let introPostedAt: number | undefined = existing?.introPostedAt;
    let introChannelName: string | null = null;

    if (args.postIntro === true && !existing?.introPostedAt) {
      const cleanedIntro = String(args.introPostText ?? "")
        .replace(/\r\n?/g, "\n")
        .trim()
        .slice(0, MAX_ONBOARDING_INTRO_LENGTH);
      if (cleanedIntro) {
        const config = await ctx.db
          .query("communityOnboardingConfig")
          .withIndex("by_community", (q: any) => q.eq("communityId", community._id))
          .first();
        if (config?.introPostEnabled !== false) {
          const introChannel = await resolveIntroChannel(
            ctx,
            community._id,
            config?.introChannelId,
          );
          if (introChannel) {
            const channelRow = await ctx.db.get(introChannel.id);
            if (
              channelRow &&
              channelRow.status === "active" &&
              channelRow.accessMode === "all_members" &&
              channelRow.postingPolicy === "members"
            ) {
              await createCommunityInteractionComposerMessageCore(
                ctx,
                {
                  communityId: community._id,
                  channelId: channelRow._id,
                  idempotencyKey: `onboarding_intro:${String(community._id)}:${String(userId)}:${activationSequence}`,
                  text: cleanedIntro,
                },
                userId,
                false,
              );
              introPosted = true;
              introPostedAt = nowMs;
              introChannelName = String(channelRow.name ?? introChannel.name);
            }
          }
        }
      }
    }

    // 4) Persist member onboarding completion & starting plan steps cleanly.
    if (existing) {
      await ctx.db.patch(existing._id, {
        status: "completed",
        completedAt: existing.completedAt ?? nowMs,
        dismissedAt: undefined,
        startingPlanSteps: cleanSteps,
        ...(introPostedAt ? { introPostedAt } : {}),
        updatedAt: nowMs,
      });
    } else {
      await ctx.db.insert("communityMemberOnboarding", {
        communityId: community._id,
        userId,
        activationSequence,
        status: "completed",
        completedAt: nowMs,
        startingPlanSteps: cleanSteps,
        ...(introPostedAt ? { introPostedAt } : {}),
        createdAt: nowMs,
        updatedAt: nowMs,
      });
    }

    // 5) Expire any already-waiting Day-0 member_onboarding coach draft for this
    //    activation sequence so founders never see or send a redundant welcome.
    const onboardingDedupeKey = `member_onboarding:act:${activationSequence}`;
    const waitingDrafts = await ctx.db
      .query("communityMemberCoachDrafts")
      .withIndex("by_community_member_dedupe", (q: any) =>
        q
          .eq("communityId", community._id)
          .eq("memberUserId", userId)
          .eq("dedupeKey", onboardingDedupeKey),
      )
      .take(10);
    for (const draft of waitingDrafts) {
      if (draft.status === "waiting" && draft.reason === "member_onboarding") {
        await ctx.db.patch(draft._id, {
          status: "skipped",
          skipReason: "live_onboarding_completed",
          decidedAt: nowMs,
          updatedAt: nowMs,
        });
      }
    }

    // 6) Enrich the Member Board card immediately with a strictly privacy-safe
    //    outcome note (using only consented goal fact, never private words).
    const goalDraft = factDrafts.find((f) => f.kind === "goal")?.body ?? null;
    const outcomeParts = ["Completed Day-0 onboarding"];
    if (goalDraft) {
      outcomeParts.push(`goal: ${goalDraft.slice(0, 120)}`);
    }
    if (introPosted) {
      outcomeParts.push("posted intro");
    }
    await recordMemberJourneyCoachOutcome(ctx, {
      communityId: community._id,
      memberUserId: userId,
      outcomeNote: outcomeParts.join(" · "),
      nowMs,
    });

    return {
      ok: true,
      facts_saved: factsSaved,
      intro_posted: introPosted,
      intro_channel_name: introChannelName,
    };
  },
});

export const toggleMemberOnboardingStep = mutation({
  args: {
    authSubject: v.optional(v.string()),
    communityId: v.id("communities"),
    stepKey: v.string(),
    completed: v.boolean(),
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
    const record = await ctx.db
      .query("communityMemberOnboarding")
      .withIndex("by_community_user_activation", (q: any) =>
        q
          .eq("communityId", community._id)
          .eq("userId", userId)
          .eq("activationSequence", activationSequence),
      )
      .first();
    if (!record || !Array.isArray(record.startingPlanSteps)) {
      return { ok: true, steps: [] as OnboardingPersistedPlanStep[] };
    }
    const nowMs = Date.now();
    const updatedRaw = record.startingPlanSteps.map((step: any) =>
      String(step.key) === args.stepKey
        ? {
            ...step,
            completedAt: args.completed ? (step.completedAt ?? nowMs) : undefined,
          }
        : step,
    );
    await ctx.db.patch(record._id, {
      startingPlanSteps: updatedRaw,
      updatedAt: nowMs,
    });
    return { ok: true, steps: mapStoredSteps(updatedRaw) };
  },
});

async function loadSettingsView(
  ctx: any,
  community: any,
  nowMs: number,
): Promise<CommunityOnboardingSettingsView> {
  const [tierState, config, stageOneGoal, courseResult, connectedApp, writableChannels] =
    await Promise.all([
      resolveCommunityOnboardingTier(ctx, community._id, nowMs),
      ctx.db
        .query("communityOnboardingConfig")
        .withIndex("by_community", (q: any) => q.eq("communityId", community._id))
        .first(),
      readStageOneGoal(ctx, community._id),
      resolveStarterCourse(ctx, community._id),
      resolvePrimaryConnectedApp(ctx, community._id),
      listMemberWritableChannels(ctx, community._id),
    ]);

  const introChannel = await resolveIntroChannel(
    ctx,
    community._id,
    config?.introChannelId,
  );

  const defaultQuestions = buildDefaultOnboardingQuestions({
    communityName: String(community.name ?? "Community"),
    stageOneGoal,
    starterCourseName: courseResult.starterCourse?.moduleName,
    connectedAppName: connectedApp?.name,
  });
  const customQuestions = normalizeCustomOnboardingQuestions(config?.customQuestions);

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
    intro_channel_id: introChannel ? String(introChannel.id) : null,
    intro_channel_name: introChannel?.name ?? null,
    available_intro_channels: writableChannels.map((ch) => ({
      id: String(ch.id),
      name: ch.name,
    })),
    intro_post_enabled: config?.introPostEnabled ?? true,
    questions: customQuestions ?? defaultQuestions,
    default_questions: defaultQuestions,
    using_default_questions: !customQuestions,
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
    introPostEnabled: v.optional(v.boolean()),
    introChannelId: v.optional(v.union(v.id("communityChannels"), v.null())),
    customQuestions: v.optional(v.array(customQuestionValidator)),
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
    const existing = await ctx.db
      .query("communityOnboardingConfig")
      .withIndex("by_community", (q: any) =>
        q.eq("communityId", community._id),
      )
      .first();

    let validatedIntroChannelId = existing?.introChannelId;
    if (args.introChannelId !== undefined) {
      if (args.introChannelId === null) {
        validatedIntroChannelId = undefined;
      } else {
        const ch = await ctx.db.get(args.introChannelId);
        if (
          !ch ||
          String(ch.communityId) !== String(community._id) ||
          ch.status !== "active" ||
          ch.accessMode !== "all_members" ||
          ch.postingPolicy !== "members"
        ) {
          throw new Error("onboarding_intro_channel_invalid");
        }
        validatedIntroChannelId = ch._id;
      }
    }

    const nextWelcomeNote =
      args.welcomeNote !== undefined
        ? (normalizeOnboardingWelcomeNote(args.welcomeNote) ?? undefined)
        : existing?.welcomeNote;

    const nextIntroPostEnabled =
      args.introPostEnabled !== undefined
        ? args.introPostEnabled
        : existing?.introPostEnabled;

    const nextCustomQuestions =
      args.customQuestions !== undefined
        ? (normalizeCustomOnboardingQuestions(args.customQuestions) ?? undefined)
        : existing?.customQuestions;

    if (existing) {
      await ctx.db.patch(existing._id, {
        welcomeNote: nextWelcomeNote,
        introChannelId: validatedIntroChannelId,
        introPostEnabled: nextIntroPostEnabled,
        customQuestions: nextCustomQuestions,
        updatedByUserId: userId,
        updatedAt: nowMs,
      });
    } else {
      await ctx.db.insert("communityOnboardingConfig", {
        communityId: community._id,
        ...(nextWelcomeNote ? { welcomeNote: nextWelcomeNote } : {}),
        ...(validatedIntroChannelId ? { introChannelId: validatedIntroChannelId } : {}),
        ...(nextIntroPostEnabled !== undefined
          ? { introPostEnabled: nextIntroPostEnabled }
          : {}),
        ...(nextCustomQuestions ? { customQuestions: nextCustomQuestions } : {}),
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
    introPostEnabledOverride: v.optional(v.boolean()),
    customQuestionsOverride: v.optional(v.array(customQuestionValidator)),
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
      isHostRole: false,
      isPreview: true,
      ...(args.welcomeNoteOverride !== undefined
        ? { welcomeNoteOverride: args.welcomeNoteOverride }
        : {}),
      ...(args.introPostEnabledOverride !== undefined
        ? { introPostEnabledOverride: args.introPostEnabledOverride }
        : {}),
      ...(args.customQuestionsOverride !== undefined
        ? { customQuestionsOverride: args.customQuestionsOverride }
        : {}),
      nowMs: Date.now(),
    });
  },
});
