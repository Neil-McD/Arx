import type { Doc, Id } from "./_generated/dataModel";
import type { QueryCtx } from "./_generated/server";
import type { MemberReturnWindow } from "../shared/retentionAnalytics";

const DAY = 86_400_000;
const WINDOWS = [
  { field: "day7At", start: 7 * DAY, end: 8 * DAY },
  { field: "week4At", start: 21 * DAY, end: 28 * DAY },
] as const;
type Window = typeof WINDOWS[number];
type Visits = Doc<"communityMemberships">["webVisits"];

// The first admission is stable through exits and re-joins. A first visit
// delayed until the observation window is still only the first visit.
// Each membership receives at most three additional writes, all server timed.
export function nextWebVisit(joined: number, visits: Visits, now: number): Visits {
  if (!visits || now < joined || now >= joined + WINDOWS[1].end) return;
  if (visits.firstAt === undefined) return { firstAt: now };
  for (const { field, start, end } of WINDOWS) {
    if (visits[field] === undefined && visits.firstAt < joined + start &&
        now >= joined + start && now < joined + end) {
      return { ...visits, [field]: now };
    }
  }
}

// Only public/community contributions made by the member count here.
// A private thread or an automated post must never become participation.
async function participated(ctx: QueryCtx, member: Doc<"communityMemberships">, window: Window) {
  const { userId, communityId, createdAt } = member;
  const from = createdAt + window.start;
  const until = createdAt + window.end;
  const contribution = (table: "communityInteractionRoots" | "communityInteractionReplies") =>
    ctx.db.query(table)
      .withIndex("by_community_actorUser_createdAt", q => q.eq("communityId", communityId)
        .eq("actorUserId", userId).gte("createdAt", from).lt("createdAt", until))
      .filter(q => q.and(
        q.eq(q.field("status"), "live"),
        q.eq(q.field("actorType"), "human"),
        q.neq(q.field("viaAi"), true),
        q.or(q.eq(q.field("visibilityScope"), "community"), q.eq(q.field("visibilityScope"), "public")),
      )).first();
  if (await contribution("communityInteractionRoots") || await contribution("communityInteractionReplies")) return true;
  return Boolean(await ctx.db.query("communityLessonProgress")
    .withIndex("by_community_user_completedAt", q => q.eq("communityId", communityId)
      .eq("userId", userId).gte("completedAt", from).lt("completedAt", until))
    .first());
}

// The caller enforces manager access. Fetch each mature cohort directly so
// a busy week of new joins cannot crowd older eligible members out of view.
export async function readMemberReturns(ctx: QueryCtx, args: {
  communityId: Id<"communities">; ownerId: Id<"users">; since: number; now: number; limit: number;
}) {
  async function measure(window: Window): Promise<MemberReturnWindow> {
    const candidates = await ctx.db.query("communityMemberships")
      .withIndex("by_community_createdAt", q => q.eq("communityId", args.communityId)
        .gte("createdAt", args.since - window.end).lte("createdAt", args.now - window.end))
      .filter(q => q.neq(q.field("userId"), args.ownerId))
      .order("desc").take(args.limit + 1);
    const members = candidates.slice(0, args.limit);
    const tracked = members.filter(m => m.webVisits !== undefined);
    const returned = tracked.filter(({ webVisits, createdAt }) => {
      const at = webVisits?.[window.field];
      return at !== undefined && webVisits?.firstAt !== undefined &&
        webVisits.firstAt >= createdAt && webVisits.firstAt < createdAt + window.start &&
        at >= createdAt + window.start && at < createdAt + window.end;
    }).length;
    const active = (await Promise.all(members.map(m => participated(ctx, m, window)))).filter(Boolean).length;
    return {
      eligible: members.length, tracked: tracked.length, returned,
      visit_rate: tracked.length ? returned / tracked.length : null,
      participated: active, participation_rate: members.length ? active / members.length : null,
      is_capped: candidates.length > args.limit,
    };
  }
  const [day7, week4] = await Promise.all(WINDOWS.map(measure));
  return { day7, week4 };
}
