import { eventViewer, visibleEvents } from "./communityEventAudience";
import { expandCommunityEventRows, listCommunityEventExpansionCandidates } from "./communityEvents";
// Home's "For you" member steps (docs/specs/community-agent-gateway-v0.md):
// everything read here is what this viewer may already see. No model.
import { v } from "convex/values";
import { query, type QueryCtx } from "./_generated/server";
import type { Id } from "./_generated/dataModel";
import { memberVisibleLessons } from "./communityLessonProgress";
import { resolveIntroChannel } from "./communityOnboardingChannels";
import { resolveUserIdForAuthenticatedRequest } from "./authActor";
import {
  communityResourceModuleIsLive,
  requireCommunityChatAccess,
} from "./communityCore";
import { memberNextSteps } from "../shared/communityHomeMoments";

const DAY_MS = 86_400_000;
const COURSES_CAP = 20;

async function viewer(ctx: any, authSubject: string | undefined, communityId: any) {
  const userId = await resolveUserIdForAuthenticatedRequest({ ctx, authSubject: authSubject ?? null });
  const { community } = await requireCommunityChatAccess({ ctx, communityId, userId });
  return { userId, community };
}

// The next live event this person may see in the coming three days (their own
// pod's call counts; individually cancelled dates are skipped).
async function nextEventFor(ctx: any, communityId: any, userId: any, nowMs: number) {
  const candidates = await listCommunityEventExpansionCandidates({
    ctx,
    communityId,
    startMs: nowMs,
    endMs: nowMs + 3 * DAY_MS,
    includeCancelled: false,
  });
  const visible = await visibleEvents(candidates, eventViewer(ctx, communityId, userId));
  const event = expandCommunityEventRows({
    rows: visible,
    startMs: nowMs,
    endMs: nowMs + 3 * DAY_MS,
    includeCancelled: false,
    limit: 1,
  })[0];
  return event ? { title: String(event.title ?? "").slice(0, 120), startsAt: event.starts_at } : null;
}

// Home's "For you" (a member's list): everything that is for them now, most
// useful first. No model; only what this person may already see.
export const getMemberHomeSteps = query({
  args: { authSubject: v.optional(v.string()), communityId: v.id("communities"), courseOnly: v.optional(v.boolean()) },
  handler: async (ctx, args) => {
    const { userId } = await viewer(ctx, args.authSubject, args.communityId);
    // Free Home only needs a bookmark. Skip the discussion and event reads.
    if (args.courseOnly) {
      return memberNextSteps({
        courseInProgress: await courseInProgress(ctx, args.communityId, userId),
        hasPosted: false, joinedRecently: false, generalChannel: null, nextEvent: null,
      });
    }
    const nowMs = Date.now();
    const [myRoots, myReplies, membership, config, course, event] = await Promise.all([
      ctx.db.query("communityInteractionRoots")
        .withIndex("by_community_actorUser_createdAt", (q: any) =>
          q.eq("communityId", args.communityId).eq("actorUserId", userId))
        .order("desc")
        .take(5),
      ctx.db.query("communityInteractionReplies")
        .withIndex("by_community_actorUser_createdAt", (q: any) =>
          q.eq("communityId", args.communityId).eq("actorUserId", userId))
        .order("desc")
        .take(5),
      ctx.db.query("communityMemberships").withIndex("by_community_user", (q: any) => q.eq("communityId", args.communityId).eq("userId", userId)).first(),
      ctx.db.query("communityOnboardingConfig").withIndex("by_community", (q) => q.eq("communityId", args.communityId)).first(),
      courseInProgress(ctx, args.communityId, userId),
      nextEventFor(ctx, args.communityId, userId, nowMs),
    ]);
    const isLive = (row: any) => row.status === "live";
    const hasPosted = myRoots.some(isLive) || myReplies.some(isLive);
    const joinedRecently = Boolean(membership && nowMs - (membership.activatedAt ?? membership.createdAt) < 14 * DAY_MS);
    const intro = joinedRecently && !hasPosted && config?.introPostEnabled !== false
      ? await resolveIntroChannel(ctx, args.communityId, config?.introChannelId)
      : null;
    return memberNextSteps({
      courseInProgress: course,
      hasPosted,
      joinedRecently,
      generalChannel: intro?.name ?? null,
      nextEvent: event,
    });
  },
});

// The most recently studied unfinished course. Never use progress from a
// different community or a lesson that is no longer visible to this member.
async function courseInProgress(ctx: QueryCtx, communityId: Id<"communities">, userId: Id<"users">) {
  const doneRows = await ctx.db.query("communityLessonProgress")
    .withIndex("by_community_user_completedAt", q => q.eq("communityId", communityId).eq("userId", userId))
    .order("desc").take(2_000);
  const done = new Set(doneRows.map(row => row.resourceId));
  const seen = new Set<Id<"communityResourceModules">>();
  for (const row of doneRows.slice(0, 50)) {
    if (seen.size >= COURSES_CAP) break;
    const resource = await ctx.db.get(row.resourceId);
    if (!resource?.moduleId || resource.communityId !== communityId || seen.has(resource.moduleId)) continue;
    const module = await ctx.db.get(resource.moduleId);
    if (!module || module.communityId !== communityId || !communityResourceModuleIsLive(module)) continue;
    const lessons = await memberVisibleLessons(ctx, communityId, module);
    seen.add(module._id);
    if (!lessons.some(lesson => done.has(lesson._id))) continue;
    const nextIndex = lessons.findIndex(lesson => !done.has(lesson._id));
    if (nextIndex < 0) continue;
    return {
      moduleId: String(module._id), course: module.name,
      lessonNumber: nextIndex + 1, total: lessons.length, lessonTitle: lessons[nextIndex].title,
    };
  }
  return null;
}
