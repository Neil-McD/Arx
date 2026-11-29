import { communityWideEvents } from "./communityEventAudience";
import { readRecentCommunityCallRecaps } from "./communityCallMemory";
import { readFounderChiefOfStaffSignals, type FounderChiefOfStaffSignals } from "./communityChiefOfStaff";
// The founder's daily brief: each morning, in the founder's time zone, the
// community agent reads the community's last day (public activity and counts
// only, never members' private conversations with the agent), writes a short
// brief, posts it into the founder's agent conversation and emails it.
// Slice A of docs/specs/proactive-community-agent-v0.md: read-only, it never
// messages members. A quiet day, or missing funding, gets a plain brief without
// a model call.
import { v } from "convex/values";
import { internal } from "./_generated/api";
import { internalAction, internalMutation, internalQuery, mutation, query } from "./_generated/server";
import { resolveUserIdForAuthenticatedRequest } from "./authActor";
import { listSharedChannelReadableRows } from "./communityChannelCore";
import { readCachedUserDisplayName as displayName } from "./profileCore";
import { communityIsActive, normalizeCommunityLifecycle } from "../shared/communityLifecycle";
import { readCommunityActiveMemberCount, communityMembershipRowIsActive, getUniqueCommunityMembershipByPair, requireCommunityChatAccess, requireCommunityManager } from "./communityCore";
import { communityAgentIsOn } from "./communityApps";
import { resolveCommunityInferenceFundingForAction } from "./founderInferenceRuntime";
import { communityHasProactiveAgentTier } from "./founderInferenceCore";
import { startFundedInferenceRun } from "./fundedInferenceGateway";
import { readCanonicalPublicAppOrigin } from "./publicAppUrl";
import { buildCommunityTabPath } from "../shared/webAppRouteState";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const WEEK_MS = 7 * DAY_MS;
const MAX_WINDOW_MS = 3 * DAY_MS;
const UPCOMING_EVENTS_WINDOW_MS = 7 * DAY_MS;
const HOME_FOUNDER_BRIEF_FRESH_MS = 36 * HOUR_MS;
const CLAIM_LEASE_MS = 10 * 60 * 1000;
const MAX_BRIEFS_PER_RUN = 25;
const FOUNDER_BRIEF_CONCURRENCY = 5;
const MAX_FOUNDER_BRIEF_CONTINUATION_ROUNDS = 4;
const JOIN_REQUEST_CHECK_CONCURRENCY = 25;
const SCAN_LIMIT = 200;
const LIST_LIMIT = 5;
const BRIEF_MAX_OUTPUT_TOKENS = 1_200;
const internalRefs = internal as any;

export type HomeFounderBrief = {
  headline: string;
  sections: Array<{ title: string; items: string[] }>;
  nextStep: string | null;
  briefDate: string;
  sentAt: string;
};

export type FounderBriefSnapshot = {
  communityName: string;
  memberCount: number;
  windowHours: number;
  newMembers: { count: number; names: string[] };
  activity: { posts: number; replies: number; activePeople: number };
  // The last seven days, for Home's figures. Active people are read from the
  // same recent scan as activity, so on a very busy week it is a floor.
  week: { joined: number; activePeople: number; messages: number };
  // Home's right column ("Today"): the channel with the most said in the
  // window, and the post there with the most replies. Shared channels only.
  busiest: { channel: string; channelSlug: string; posts: number; replies: number; people: number } | null;
  highlight: { title: string; channel: string; channelSlug: string; replies: number } | null;
  unanswered: Array<{ author: string; channel: string; text: string; hoursAgo: number }>;
  quietNewcomers: { count: number; names: string[] };
  joinRequestsPending: number;
  upcomingEvents: Array<{ title: string; startsAt: string }>;
  // Recent open-community call recaps saved by a host (Chief of Staff only;
  // never pod calls and never raw transcripts).
  recentCallRecaps?: Array<{ title: string; summary: string; openQuestions: string[] }>;
  // Founder-only Chief of Staff intelligence (populated for the daily Founder
  // Brief; never included on member Home snapshots).
  chiefOfStaff?: FounderChiefOfStaffSignals;
  // Fresh Chief of Staff morning brief surfaced directly on Home for the owner
  // (never populated on member Home snapshots or non-Chief-of-Staff communities).
  founderBrief?: HomeFounderBrief | null;
  // True on owner Home when Chief of Staff proactive automation is live
  // (used to retire duplicate legacy deterministic reminders).
  proactiveAgentActive?: boolean;
};

export type FounderBrief = {
  headline: string;
  sections: Array<{ title: string; items: string[] }>;
  nextStep: string | null;
};

// ---------- time ----------

// The founder's local date (YYYY-MM-DD) and hour in their IANA time zone.
export function localDateAndHour(nowMs: number, timeZone: string): { date: string; hour: number } {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23",
  }).formatToParts(new Date(nowMs));
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
  return { date: `${get("year")}-${get("month")}-${get("day")}`, hour: Number(get("hour")) };
}

export function validTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone }).format(0);
    return true;
  } catch {
    return false;
  }
}

export function formatEventStartInTimeZone(startsAtMs: number, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    weekday: "short",
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  }).formatToParts(new Date(startsAtMs));
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
  return `${get("weekday")} ${get("hour")}:${get("minute")} ${get("dayPeriod")}`.trim();
}

// ---------- snapshot (deterministic, bounded) ----------

function clip(raw: unknown, max: number): string {
  const text = String(raw ?? "").replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

export async function buildSnapshot(
  ctx: any,
  community: any,
  windowStartMs: number,
  nowMs: number,
  options?: { includeFounderOnly?: boolean; includeChiefOfStaff?: boolean; timeZone?: string | null },
): Promise<FounderBriefSnapshot> {
  const includeFounderOnly = options?.includeFounderOnly !== false;
  const includeChiefOfStaff = includeFounderOnly && options?.includeChiefOfStaff === true;
  const names = new Map<string, string>();
  const ownerId = String(community.ownerId);
  const memberRows = (from: number, to: number) => ctx.db.query("communityMemberships")
    .withIndex("by_community_createdAt", (q: any) => q.eq("communityId", community._id).gte("createdAt", from).lt("createdAt", to))
    .order("desc").take(SCAN_LIMIT);
  const [roots, replies, recentJoins, newcomerRows, weekJoins, joinRequests, events] = await Promise.all([
    listSharedChannelReadableRows<any>({ ctx, tableName: "communityInteractionRoots", communityId: community._id, limit: SCAN_LIMIT }),
    listSharedChannelReadableRows<any>({ ctx, tableName: "communityInteractionReplies", communityId: community._id, limit: SCAN_LIMIT }),
    // Joins in the reporting window, and newcomers who joined 3 to 14 days ago,
    // read separately so a busy fortnight can't hide yesterday's joins.
    memberRows(windowStartMs, nowMs),
    includeFounderOnly ? memberRows(nowMs - 14 * DAY_MS, nowMs - 3 * DAY_MS) : Promise.resolve([]),
    memberRows(nowMs - WEEK_MS, nowMs),
    includeFounderOnly
      ? ctx.db.query("communityJoinRequests")
          .withIndex("by_community_status_createdAt", (q: any) => q.eq("communityId", community._id).eq("status", "pending"))
          .take(SCAN_LIMIT)
      : Promise.resolve([]),
    ctx.db.query("communityEvents")
      .withIndex("by_community_status_startsAt", (q: any) =>
        q.eq("communityId", community._id).eq("status", "live").gte("startsAt", nowMs).lt("startsAt", nowMs + UPCOMING_EVENTS_WINDOW_MS))
      .take(LIST_LIMIT),
  ]);
  const live = (row: any) => row.status === "live";
  const human = (row: any) => row.actorType === "human" && row.actorUserId;
  const inWindow = (row: any) => Number(row.createdAt) >= windowStartMs && Number(row.createdAt) < nowMs;

  const windowRoots = roots.filter((row: any) => live(row) && inWindow(row));
  const windowReplies = replies.filter((row: any) => live(row) && inWindow(row));
  const activePeople = new Set(
    [...windowRoots, ...windowReplies].filter(human).map((row: any) => String(row.actorUserId)),
  );

  const activeMember = (row: any) => communityMembershipRowIsActive(row) && String(row.userId) !== ownerId;
  const joined = recentJoins.filter(activeMember);
  const inWeek = (row: any) => Number(row.createdAt) >= nowMs - WEEK_MS && Number(row.createdAt) < nowMs;
  const weekActivePeople = new Set(
    [...roots, ...replies].filter((row: any) => live(row) && human(row) && inWeek(row)).map((row: any) => String(row.actorUserId)),
  );

  // Anyone who has posted or replied in the recent scan is not quiet.
  const everActive = new Set([...roots, ...replies].filter(human).map((row: any) => String(row.actorUserId)));
  const quiet = newcomerRows.filter((row: any) => activeMember(row) && !everActive.has(String(row.userId)));

  // Only a question can be waiting for an answer: a post marked as one, or
  // one that asks something. A win nobody replied to isn't waiting.
  const asksSomething = (row: any) => row.kind === "question" || String(row.title ?? row.contentSummary ?? "").includes("?");
  const unansweredRows = roots
    .filter((row: any) => live(row) && human(row) && String(row.actorUserId) !== ownerId
      && asksSomething(row)
      && Number(row.replyCount ?? 0) === 0
      && Number(row.createdAt) <= nowMs - 2 * HOUR_MS && Number(row.createdAt) >= nowMs - MAX_WINDOW_MS)
    .sort((a: any, b: any) => Number(a.createdAt) - Number(b.createdAt))
    .slice(0, LIST_LIMIT);
  const channelNames = new Map<string, string>();
  const uniqueUnansweredChannelIds = Array.from(
    new Map(unansweredRows.filter((row: any) => row.channelId).map((row: any) => [String(row.channelId), row.channelId])).values(),
  );
  const uniqueUnansweredAuthors = Array.from(
    new Map(unansweredRows.filter((row: any) => row.actorUserId).map((row: any) => [String(row.actorUserId), row.actorUserId])).values(),
  );
  await Promise.all([
    ...uniqueUnansweredChannelIds.map(async (channelId) => {
      const channel = await ctx.db.get(channelId);
      channelNames.set(String(channelId), channel?.name ? String(channel.name) : "a channel");
    }),
    ...uniqueUnansweredAuthors.map((userId) => displayName(ctx, userId, names)),
  ]);
  const unanswered = [];
  for (const row of unansweredRows) {
    const channelKey = String(row.channelId ?? "");
    unanswered.push({
      author: await displayName(ctx, row.actorUserId, names),
      channel: channelNames.get(channelKey) ?? "a channel",
      text: clip(row.title || row.contentSummary, 160),
      hoursAgo: Math.round((nowMs - Number(row.createdAt)) / HOUR_MS),
    });
  }

  const channelRow = async (channelId: any) => {
    const key = String(channelId ?? "");
    if (!key) return null;
    const channel = await ctx.db.get(channelId);
    return channel ? { name: String(channel.name ?? "a channel"), slug: String(channel.slug ?? "") } : null;
  };
  const byChannel = new Map<string, { channelId: any; posts: number; replies: number; people: Set<string> }>();
  for (const [row, isReply] of [...windowRoots.map((row: any) => [row, false] as const), ...windowReplies.map((row: any) => [row, true] as const)]) {
    const key = String(row.channelId ?? "");
    if (!key) continue;
    const entry = byChannel.get(key) ?? { channelId: row.channelId, posts: 0, replies: 0, people: new Set<string>() };
    if (isReply) entry.replies += 1; else entry.posts += 1;
    if (human(row)) entry.people.add(String(row.actorUserId));
    byChannel.set(key, entry);
  }
  const top = [...byChannel.values()].sort((a, b) => (b.posts + b.replies) - (a.posts + a.replies))[0] ?? null;
  const liveRoots = roots.filter((row: any) => live(row) && Number(row.createdAt) >= nowMs - MAX_WINDOW_MS);
  const repliedTo = [...liveRoots]
    .filter((row: any) => Number(row.replyCount ?? 0) > 0 && String(row.title || row.contentSummary || "").trim())
    .sort((a: any, b: any) => Number(b.replyCount ?? 0) - Number(a.replyCount ?? 0) || Number(b.createdAt) - Number(a.createdAt))[0] ?? null;
  const [topChannel, highlightChannel] = await Promise.all([
    top ? channelRow(top.channelId) : Promise.resolve(null),
    repliedTo ? channelRow(repliedTo.channelId) : Promise.resolve(null),
  ]);
  const busiest = top && topChannel
    ? { channel: topChannel.name, channelSlug: topChannel.slug, posts: top.posts, replies: top.replies, people: top.people.size }
    : null;
  const highlight = repliedTo && highlightChannel
    ? { title: clip(repliedTo.title || repliedTo.contentSummary, 140), channel: highlightChannel.name, channelSlug: highlightChannel.slug, replies: Number(repliedTo.replyCount ?? 0) }
    : null;

  const nameList = async (rows: any[]) =>
    await Promise.all(rows.slice(0, LIST_LIMIT).map((row) => displayName(ctx, row.userId, names)));

  // For Chief of Staff Morning Briefs, enrich newly joined member names with
  // their explicitly consented community-scoped goal fact (if shared during
  // Day-0 onboarding). Strictly People Facts only — never private chat words.
  const newMemberNameList = async (rows: any[]) =>
    await Promise.all(
      rows.slice(0, LIST_LIMIT).map(async (row) => {
        const name = await displayName(ctx, row.userId, names);
        if (!includeChiefOfStaff) return name;
        const facts = await ctx.db
          .query("memberFacts")
          .withIndex("by_user_community", (q: any) =>
            q.eq("userId", row.userId).eq("communityId", community._id),
          )
          .order("desc")
          .take(12);
        const goalFact = facts.find(
          (fact: any) =>
            fact.kind === "goal" &&
            fact.consentState === "approved" &&
            (fact.provenance === "stated_interview" ||
              fact.provenance === "stated_bridge" ||
              fact.provenance === "form_answer"),
        );
        const goalBody = goalFact ? clip(String(goalFact.body ?? ""), 64) : "";
        return goalBody ? `${name} (goal: ${goalBody})` : name;
      }),
    );

  const pendingJoinRequests: any[] = [];
  if (includeFounderOnly) {
    const nonOwnerRequests = joinRequests.filter((request: any) => String(request.userId) !== ownerId);
    for (let start = 0; start < nonOwnerRequests.length; start += JOIN_REQUEST_CHECK_CONCURRENCY) {
      const chunk = nonOwnerRequests.slice(start, start + JOIN_REQUEST_CHECK_CONCURRENCY);
      const memberships = await Promise.all(
        chunk.map((request: any) =>
          getUniqueCommunityMembershipByPair({
            ctx,
            communityId: community._id,
            userId: request.userId,
          }).catch(() => null),
        ),
      );
      chunk.forEach((request: any, idx: number) => {
        const membership = memberships[idx];
        if (membership && communityMembershipRowIsActive(membership)) return;
        pendingJoinRequests.push(request);
      });
    }
  }

  const [newMemberNames, quietNewcomerNames, chiefOfStaff, recentCallRecaps] = includeFounderOnly
    ? await Promise.all([
        newMemberNameList(joined),
        nameList(quiet),
        includeChiefOfStaff
          ? readFounderChiefOfStaffSignals(ctx, { community, windowStartMs, nowMs })
          : Promise.resolve(undefined),
        includeChiefOfStaff
          ? readRecentCommunityCallRecaps(ctx, community._id, windowStartMs, nowMs)
          : Promise.resolve([]),
      ])
    : [[], [], undefined, []];

  return {
    communityName: String(community.name ?? community.slug ?? "your community"),
    memberCount: readCommunityActiveMemberCount(community) ?? 0,
    windowHours: Math.max(1, Math.round((nowMs - windowStartMs) / HOUR_MS)),
    newMembers: { count: joined.length, names: newMemberNames },
    activity: { posts: windowRoots.length, replies: windowReplies.length, activePeople: activePeople.size },
    week: {
      joined: weekJoins.filter(activeMember).length, activePeople: weekActivePeople.size,
      // Posts and replies in the last week, from the same recent scan (a floor on a very busy week).
      messages: [...roots, ...replies].filter((row: any) => live(row) && inWeek(row)).length,
    },
    busiest,
    highlight,
    unanswered,
    quietNewcomers: includeFounderOnly ? { count: quiet.length, names: quietNewcomerNames } : { count: 0, names: [] },
    joinRequestsPending: pendingJoinRequests.length,
    upcomingEvents: communityWideEvents(events).map((event: any) => {
      const startsAtMs = Number(event.startsAt);
      const timeZone = options?.timeZone && validTimeZone(options.timeZone) ? options.timeZone : null;
      return {
        title: clip(event.title, 120),
        startsAt: timeZone ? formatEventStartInTimeZone(startsAtMs, timeZone) : new Date(startsAtMs).toISOString(),
      };
    }),
    ...(recentCallRecaps.length > 0 ? { recentCallRecaps } : {}),
    ...(chiefOfStaff ? { chiefOfStaff } : {}),
  };
}

export function snapshotIsQuiet(snapshot: FounderBriefSnapshot): boolean {
  const cos = snapshot.chiefOfStaff;
  const hasChiefOfStaffActivity = Boolean(
    (snapshot.recentCallRecaps?.length ?? 0) > 0 ||
      (cos &&
        (cos.proactiveGuide.coachDraftsWaiting > 0 ||
          cos.proactiveGuide.replyDraftsWaiting > 0 ||
          cos.proactiveGuide.coachSentInWindow > 0 ||
          cos.proactiveGuide.repliesAutoPostedInWindow > 0 ||
          cos.stalledLearners.length > 0 ||
          cos.quietPayingMembers.count > 0 ||
          cos.risingContributors.length > 0 ||
          (cos.journeyPulse?.readyToAdvanceCount ?? 0) > 0 ||
          (cos.journeyPulse?.needsAttentionCount ?? 0) > 0 ||
          (cos.journeyPulse?.recentWins.length ?? 0) > 0)),
  );
  return snapshot.newMembers.count === 0 && snapshot.activity.posts === 0 && snapshot.activity.replies === 0
    && snapshot.unanswered.length === 0 && snapshot.joinRequestsPending === 0 && snapshot.upcomingEvents.length === 0
    && !hasChiefOfStaffActivity;
}

// ---------- writing ----------

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

// The brief without a model: plain facts in the same shape.
export function deterministicBrief(snapshot: FounderBriefSnapshot): FounderBrief {
  if (snapshotIsQuiet(snapshot)) {
    return {
      headline: `A quiet day in ${snapshot.communityName}`,
      sections: [{ title: "Activity", items: [`No new members, posts or replies in the last ${snapshot.windowHours} hours.`] }],
      nextStep: snapshot.quietNewcomers.count
        ? `Say hello to a quiet newcomer: ${snapshot.quietNewcomers.names[0]}.`
        : "Post something that invites a reply, like a question for the week.",
    };
  }
  const cos = snapshot.chiefOfStaff;
  const sections: FounderBrief["sections"] = [];
  const waiting: string[] = [];
  if (snapshot.joinRequestsPending) waiting.push(`${plural(snapshot.joinRequestsPending, "join request")} to review.`);
  if (cos) {
    const waitingDrafts = cos.proactiveGuide.coachDraftsWaiting + cos.proactiveGuide.replyDraftsWaiting;
    if (waitingDrafts > 0) {
      const parts: string[] = [];
      if (cos.proactiveGuide.coachDraftsWaiting) parts.push(`${plural(cos.proactiveGuide.coachDraftsWaiting, "member check-in")}`);
      if (cos.proactiveGuide.replyDraftsWaiting) parts.push(`${plural(cos.proactiveGuide.replyDraftsWaiting, "reply draft")}`);
      waiting.push(`Your guide suggests: ${parts.join(" and ")} ready on Home.`);
    }
    if (cos.journeyPulse && cos.journeyPulse.readyToAdvanceCount > 0) {
      const sample = cos.journeyPulse.readyToAdvanceNames.length
        ? ` (${cos.journeyPulse.readyToAdvanceNames.join(", ")})`
        : "";
      waiting.push(
        `Member Board: ${plural(cos.journeyPulse.readyToAdvanceCount, "member")} ready to advance${sample}.`,
      );
    }
  }
  for (const post of snapshot.unanswered) waiting.push(`${post.author} in #${post.channel}, ${post.hoursAgo}h with no reply: "${post.text}"`);
  if (waiting.length) sections.push({ title: "Waiting on you", items: waiting.slice(0, 5) });

  if (cos && (cos.proactiveGuide.coachSentInWindow > 0 || cos.proactiveGuide.repliesAutoPostedInWindow > 0)) {
    const guideItems: string[] = [];
    if (cos.proactiveGuide.coachSentInWindow) {
      guideItems.push(`Sent ${plural(cos.proactiveGuide.coachSentInWindow, "private member check-in")}.`);
    }
    if (cos.proactiveGuide.repliesAutoPostedInWindow) {
      guideItems.push(`Auto-replied to ${plural(cos.proactiveGuide.repliesAutoPostedInWindow, "unanswered question")}.`);
    }
    sections.push({ title: "Your guide", items: guideItems });
  }

  const people: string[] = [];
  if (snapshot.newMembers.count) people.push(`${plural(snapshot.newMembers.count, "new member")}: ${snapshot.newMembers.names.join(", ")}.`);
  if (cos && cos.quietPayingMembers.count > 0) {
    people.push(`${plural(cos.quietPayingMembers.count, "paying member")} quiet 14+ days: ${cos.quietPayingMembers.names.join(", ")}.`);
  }
  if (cos && cos.stalledLearners.length > 0) {
    const topStall = cos.stalledLearners[0]!;
    people.push(`${plural(topStall.stalledCount, "learner")} stalled in ${topStall.course}: ${topStall.sampleNames.join(", ")}.`);
  }
  if (cos && cos.risingContributors.length > 0) {
    const topContrib = cos.risingContributors.map((c) => `${c.name} (${c.posts + c.replies})`).join(", ");
    people.push(`Rising contributors this week: ${topContrib}.`);
  }
  if (cos && cos.journeyPulse && cos.journeyPulse.recentWins.length > 0) {
    const wins = cos.journeyPulse.recentWins.map((w) => `${w.memberName} — ${w.text}`).join("; ");
    people.push(`Recent member wins: ${wins}.`);
  }
  if (cos && cos.journeyPulse && cos.journeyPulse.needsAttentionCount > 0) {
    const namesSuffix = cos.journeyPulse.needsAttentionNames.length
      ? `: ${cos.journeyPulse.needsAttentionNames.join(", ")}`
      : "";
    people.push(
      `Member Board: ${plural(cos.journeyPulse.needsAttentionCount, "member")} stuck or needing attention${namesSuffix}.`,
    );
  }
  if (snapshot.quietNewcomers.count) people.push(`${plural(snapshot.quietNewcomers.count, "newcomer")} haven't posted yet: ${snapshot.quietNewcomers.names.join(", ")}.`);
  if (people.length) sections.push({ title: "People", items: people.slice(0, 5) });

  const activityItems: string[] = [];
  if (snapshot.activity.posts > 0 || snapshot.activity.replies > 0) {
    activityItems.push(
      `${plural(snapshot.activity.posts, "post")} and ${plural(snapshot.activity.replies, "reply")} from ${plural(snapshot.activity.activePeople, "person")} in the last ${snapshot.windowHours} hours.`,
    );
  }
  if (cos && cos.podHealth.length > 0) {
    const podSummary = cos.podHealth
      .slice(0, 3)
      .map((pod) => `${pod.name} (${plural(pod.seats, "member")}, ${plural(pod.messages7d, "message")} this week)`)
      .join("; ");
    activityItems.push(`Pods: ${podSummary}.`);
  }
  if (snapshot.recentCallRecaps?.length) {
    for (const recap of snapshot.recentCallRecaps.slice(0, 2)) {
      const openQ = recap.openQuestions[0] ? ` Open question: ${recap.openQuestions[0]}` : "";
      activityItems.push(`Call recap — ${recap.title}: ${recap.summary}${openQ}`);
    }
  }
  if (activityItems.length) sections.push({ title: "Activity", items: activityItems });

  if (snapshot.upcomingEvents.length) {
    sections.push({ title: "Coming up", items: snapshot.upcomingEvents.map((event) => `${event.title} (${event.startsAt})`) });
  }
  const nextStep = snapshot.unanswered[0]
    ? `Reply to ${snapshot.unanswered[0].author} in #${snapshot.unanswered[0].channel}.`
    : cos && (cos.proactiveGuide.coachDraftsWaiting > 0 || cos.proactiveGuide.replyDraftsWaiting > 0)
      ? `Review your guide's waiting drafts below.`
      : cos && cos.journeyPulse && cos.journeyPulse.readyToAdvanceCount > 0
        ? `Approve ${plural(cos.journeyPulse.readyToAdvanceCount, "stage move")} ready below.`
        : cos && cos.quietPayingMembers.names[0]
          ? `Check in with paying member ${cos.quietPayingMembers.names[0]}, who has been quiet for 2+ weeks.`
          : cos && cos.stalledLearners[0]
            ? `Follow up with learners paused in ${cos.stalledLearners[0].course}.`
            : null;
  return {
    headline: waiting.length ? `${plural(waiting.length, "thing")} waiting on you in ${snapshot.communityName}` : `Your day in ${snapshot.communityName}`,
    sections: sections.slice(0, 5),
    nextStep,
  };
}

export const FOUNDER_BRIEF_PROMPT = [
  "You are this community's AI chief of staff writing the founder's morning brief.",
  "Write like a sharp chief of staff: short, specific, warm, high-signal, zero filler.",
  "Use only facts in the snapshot. Never invent people, numbers or events, and never quote or speculate about members' private chats or private pod messages.",
  "HARD RULE — NEVER REPORT ZEROS OR ABSENT ITEMS: never write sentences OR trailing clauses like 'No pending join requests', 'No unanswered posts', 'No recent wins', 'No quiet paying members', 'No stalled learners', 'No reply drafts waiting', 'None were sent', or 'No upcoming events'. If a category has nothing real to report, omit it completely.",
  "HARD RULE — PLAIN FOUNDER LANGUAGE ONLY: never use internal jargon like 'coach draft', 'in the window', or 'seats'. Say 'check-in draft', 'over the last 24 hours', and 'members'.",
  "The founder reads this brief directly on Home. Never tell them to 'Open Home' or 'Go to Home' — speak directly to the actions right below (e.g., 'Approve the waiting stage moves below' or 'Review Josh's check-in draft').",
  "Lead with what needs the founder (join requests, waiting check-in or reply drafts, ready Member Board stage moves, unanswered posts), then what the guide handled, then people signals (recent wins, Member Board needs-attention highlights, quiet paying members at churn risk, stalled learners, rising contributors, new and quiet newcomers), then activity/pods, recent call recaps (highlighting takeaways and open questions when present), and upcoming events (only when present).",
  "Name people. Event start times are already formatted in the founder's local time (e.g. \"Sat 7:00 AM\"); include them naturally without raw UTC timestamps.",
  "End with one concrete next step the founder can act on right away (or ask you to run right here in chat).",
  "Reply with JSON only: {\"headline\": string (max 90 chars), \"sections\": [{\"title\": string (max 30 chars), \"items\": [string (max 220 chars)]}] (1-4 sections, 1-4 items each), \"next_step\": string (max 160 chars)}.",
].join("\n");

const ZERO_SIGNAL_BRIEF_ITEM_PATTERN =
  /^(?:no\s+(?:pending\s+join\s+requests|unanswered\s+(?:posts|questions)|recent\s+(?:member\s+)?wins|quiet\s+paying\s+members|stalled\s+(?:course\s+)?learners|reply\s+drafts|check-?in\s+drafts|coach\s+drafts|upcoming\s+events|new\s+members|activity)|none\s+(?:were\s+sent|waiting)|zero\s+(?:pending|new|unanswered|upcoming|waiting))/i;

const TRAILING_ZERO_CLAUSE_PATTERNS: RegExp[] = [
  /[;,]?\s*(?:and\s+)?none\s+were\s+sent(?:\s+(?:in\s+the\s+window|over\s+the\s+last\s+24\s+hours|today|recently))?(?=[;,.]|$)/gi,
  /[;,]?\s*(?:and\s+)?no\s+(?:reply\s+drafts|check-?in\s+drafts|coach\s+drafts|pending\s+join\s+requests|unanswered\s+(?:posts|questions)|upcoming\s+events)(?:\s+(?:are\s+)?waiting)?(?=[;,.]|$)/gi,
];

export function isZeroSignalBriefItem(item: string): boolean {
  return ZERO_SIGNAL_BRIEF_ITEM_PATTERN.test(item.trim());
}

export function cleanBriefLine(text: string): string {
  let out = String(text ?? "").trim();
  if (!out || isZeroSignalBriefItem(out)) return "";
  for (const pattern of TRAILING_ZERO_CLAUSE_PATTERNS) {
    out = out.replace(pattern, "");
  }
  out = out
    .replace(/\bcoach drafts\b/gi, (match) => (match[0] === "C" ? "Check-in drafts" : "check-in drafts"))
    .replace(/\bcoach draft\b/gi, (match) => (match[0] === "C" ? "Check-in draft" : "check-in draft"))
    .replace(/\bin the window\b/gi, "in the last 24 hours")
    .replace(/\s*[;,]\s*([.?!])$/g, "$1")
    .replace(/\s*[;,]\s*$/g, "")
    .replace(/\s{2,}/g, " ")
    .trim();
  if (!/[a-z0-9]/i.test(out) || isZeroSignalBriefItem(out)) return "";
  if (!/[.?!]$/.test(out) && /[.?!]$/.test(text.trim())) {
    out += ".";
  }
  return out;
}

export function cleanBriefNextStep(text: string | null | undefined): string | null {
  const cleaned = cleanBriefLine(String(text ?? ""));
  if (!cleaned) return null;
  const withoutOpenHome = cleaned.replace(
    /^(?:open|go\s+to|head\s+to|check)\s+home\s+(?:and|to)\s+/i,
    "",
  );
  if (!withoutOpenHome) return cleaned;
  return withoutOpenHome.charAt(0).toUpperCase() + withoutOpenHome.slice(1);
}

// Parses and bounds the model's brief; null when it isn't usable.
export function parseBrief(raw: string): FounderBrief | null {
  let value: any;
  try {
    const start = raw.indexOf("{");
    const end = raw.lastIndexOf("}");
    value = JSON.parse(raw.slice(start, end + 1));
  } catch {
    return null;
  }
  const headline = clip(cleanBriefLine(String(value?.headline ?? "")), 120);
  const rawSections = (Array.isArray(value?.sections) ? value.sections : [])
    .map((section: any) => ({
      title: clip(section?.title, 40),
      items: (Array.isArray(section?.items) ? section.items : [])
        .map((item: unknown) => clip(cleanBriefLine(String(item ?? "")), 260))
        .filter(Boolean)
        .slice(0, 5),
    }))
    .filter((section: any) => section.title && section.items.length)
    .slice(0, 5);
  const filteredSections = rawSections
    .map((section: { title: string; items: string[] }) => ({
      title: section.title,
      items: section.items.filter((item) => !isZeroSignalBriefItem(item)),
    }))
    .filter((section: { title: string; items: string[] }) => section.items.length > 0);
  const sections = filteredSections.length > 0 ? filteredSections : rawSections;
  if (!headline || !sections.length) return null;
  return { headline, sections, nextStep: clip(cleanBriefNextStep(value?.next_step), 200) || null };
}

export function briefMarkdown(brief: FounderBrief): string {
  return [
    `**${brief.headline}**`,
    ...brief.sections.map((section) => [`### ${section.title}`, ...section.items.map((item) => `- ${item}`)].join("\n")),
    brief.nextStep ? `**Suggested next step:** ${brief.nextStep}` : "",
  ].filter(Boolean).join("\n\n");
}

// ---------- scheduling ----------

const MAX_ATTEMPTS = 3;
const RETRY_AFTER_MS = 30 * 60 * 1000;

function localMinute(nowMs: number, timeZone: string): number {
  const minute = new Intl.DateTimeFormat("en-US", { timeZone, minute: "2-digit" })
    .formatToParts(new Date(nowMs)).find((part) => part.type === "minute")?.value;
  return Number(minute ?? 0);
}

// The next moment after afterMs when it is localHour:00 in the founder's time
// zone. Steps in quarter hours, so fractional offsets (India, Nepal) land on time.
export function nextOccurrenceMs(afterMs: number, localHour: number, timeZone: string): number {
  const QUARTER_MS = HOUR_MS / 4;
  let at = Math.floor(afterMs / QUARTER_MS) * QUARTER_MS + QUARTER_MS;
  for (let step = 0; step < 4 * 50; step += 1, at += QUARTER_MS) {
    if (localDateAndHour(at, timeZone).hour === localHour && localMinute(at, timeZone) === 0) return at;
  }
  return afterMs + DAY_MS;
}

// Due now when today's hour has already come, otherwise at the next one.
function firstDueAtMs(nowMs: number, localHour: number, timeZone: string): number {
  return localDateAndHour(nowMs, timeZone).hour >= localHour ? nowMs : nextOccurrenceMs(nowMs, localHour, timeZone);
}

async function readSettings(ctx: any, communityId: any) {
  return await ctx.db.query("communityFounderBriefSettings")
    .withIndex("by_community", (q: any) => q.eq("communityId", communityId)).unique();
}

async function scheduleNext(ctx: any, communityId: any, nowMs: number, retry: boolean) {
  const settings = await readSettings(ctx, communityId);
  if (!settings) return;
  await ctx.db.patch(settings._id, {
    nextDueAt: retry ? nowMs + RETRY_AFTER_MS : nextOccurrenceMs(nowMs, settings.localHour, settings.timeZone),
  });
}

const DEFAULT_BRIEF_LOCAL_HOUR = 8;

// Only the community's owner turns the brief on, picks its hour, email copy, and time zone.
async function saveFounderBriefSettings(ctx: any, args: {
  communityId: any; enabled: boolean; emailEnabled?: boolean; localHour: number; timeZone: string; actorUserId: any;
}) {
  const community = await ctx.db.get(args.communityId);
  if (!community || String(community.ownerId) !== String(args.actorUserId)) throw new Error("founder_brief_owner_required");
  if (!Number.isInteger(args.localHour) || args.localHour < 0 || args.localHour > 23) throw new Error("founder_brief_hour_invalid");
  if (!validTimeZone(args.timeZone)) throw new Error("founder_brief_time_zone_invalid");
  const nowMs = Date.now();
  const existing = await readSettings(ctx, args.communityId);
  const emailEnabled =
    typeof args.emailEnabled === "boolean"
      ? args.emailEnabled
      : existing?.emailEnabled !== false;
  const fields = {
    enabled: args.enabled,
    emailEnabled,
    localHour: args.localHour,
    timeZone: args.timeZone,
    timeZoneSource: "explicit" as const,
    updatedByUserId: args.actorUserId,
    nextDueAt: firstDueAtMs(nowMs, args.localHour, args.timeZone),
    updatedAt: nowMs,
  };
  if (existing) await ctx.db.patch(existing._id, fields);
  else await ctx.db.insert("communityFounderBriefSettings", { communityId: args.communityId, ...fields, createdAt: nowMs });
  return { ok: true };
}

function mapFounderBriefSettings(settings: any) {
  return settings
    ? {
        enabled: Boolean(settings.enabled),
        email_enabled: settings.emailEnabled !== false,
        local_hour: settings.localHour,
        time_zone: settings.timeZoneSource === "default" ? null : settings.timeZone,
      }
    : {
        enabled: true,
        email_enabled: true,
        local_hour: DEFAULT_BRIEF_LOCAL_HOUR,
        time_zone: null,
      };
}

// Auto-enrolls Chief of Staff communities so the Morning Founder Brief runs by
// default without requiring the founder to flip an initial switch in Settings.
// Previously disabled schedules are also upgraded to the always-on policy, and
// default UTC rows stay marked `timeZoneSource: "default"` until the founder's
// local browser time zone is captured.
export async function ensureChiefOfStaffFounderBriefEnrolled(
  ctx: any,
  args: { communityId: any; ownerUserId: any; nowMs: number },
): Promise<boolean> {
  const existing = await readSettings(ctx, args.communityId);
  if (existing) {
    if (!existing.enabled) {
      await ctx.db.patch(existing._id, {
        enabled: true,
        nextDueAt: nextOccurrenceMs(args.nowMs, existing.localHour, existing.timeZone),
        updatedAt: args.nowMs,
      });
      return true;
    }
    return false;
  }
  await ctx.db.insert("communityFounderBriefSettings", {
    communityId: args.communityId,
    enabled: true,
    emailEnabled: true,
    localHour: DEFAULT_BRIEF_LOCAL_HOUR,
    timeZone: "UTC",
    timeZoneSource: "default",
    nextDueAt: nextOccurrenceMs(args.nowMs, DEFAULT_BRIEF_LOCAL_HOUR, "UTC"),
    updatedByUserId: args.ownerUserId,
    createdAt: args.nowMs,
    updatedAt: args.nowMs,
  });
  return true;
}

export const setFounderBriefSettingsInternal = internalMutation({
  args: {
    communityId: v.id("communities"),
    enabled: v.boolean(),
    emailEnabled: v.optional(v.boolean()),
    localHour: v.number(),
    timeZone: v.string(),
    actorUserId: v.id("users"),
  },
  handler: async (ctx, args) => await saveFounderBriefSettings(ctx, args),
});

// Studio: the owner reads and changes their brief in Settings.
export const getFounderBriefSettings = query({
  args: { authSubject: v.optional(v.string()), communityId: v.id("communities") },
  handler: async (ctx, args) => {
    const userId = await resolveUserIdForAuthenticatedRequest({ ctx, authSubject: args.authSubject ?? null });
    const community = await ctx.db.get(args.communityId);
    if (!community || String(community.ownerId) !== String(userId)) throw new Error("founder_brief_owner_required");
    return mapFounderBriefSettings(await readSettings(ctx, args.communityId));
  },
});

async function readFreshHomeFounderBrief(
  ctx: any,
  communityId: any,
  nowMs: number,
  proactiveActive: boolean,
): Promise<HomeFounderBrief | null> {
  if (!proactiveActive) return null;
  const latest = await ctx.db
    .query("communityFounderBriefs")
    .withIndex("by_community_status_windowEnd", (q: any) =>
      q.eq("communityId", communityId).eq("status", "sent"),
    )
    .order("desc")
    .first();
  if (!latest) return null;
  const sentAtMs = Number(latest.sentAt ?? latest.updatedAt ?? 0);
  if (!Number.isFinite(sentAtMs) || nowMs - sentAtMs > HOME_FOUNDER_BRIEF_FRESH_MS) return null;
  const payload = latest.delivery?.emailPayload;
  const headline = clip(cleanBriefLine(String(payload?.headline ?? "")), 140);
  const sections = (Array.isArray(payload?.sections) ? payload.sections : [])
    .map((section: any) => ({
      title: clip(section?.title, 40),
      items: (Array.isArray(section?.items) ? section.items : [])
        .map((item: unknown) => clip(cleanBriefLine(String(item ?? "")), 260))
        .filter((item: string) => Boolean(item) && !isZeroSignalBriefItem(item))
        .slice(0, 5),
    }))
    .filter((section: { title: string; items: string[] }) => section.title && section.items.length > 0)
    .slice(0, 5);
  if (!headline || sections.length === 0) return null;
  return {
    headline,
    sections,
    nextStep: clip(cleanBriefNextStep(payload?.nextStep), 200) || null,
    briefDate: String(latest.briefDate ?? ""),
    sentAt: new Date(sentAtMs).toISOString(),
  };
}

// Home (design system v1): the same facts the brief reads, live, for the last
// day. Owner only, like the brief itself, and nothing the brief doesn't send.
export const getCommunityHomeSnapshot = query({
  args: { authSubject: v.optional(v.string()), communityId: v.id("communities") },
  handler: async (ctx, args): Promise<FounderBriefSnapshot | null> => {
    const userId = await resolveUserIdForAuthenticatedRequest({ ctx, authSubject: args.authSubject ?? null });
    const community = await ctx.db.get(args.communityId);
    if (!community || String(community.ownerId) !== String(userId)) throw new Error("community_home_owner_required");
    if (!communityIsActive(community)) return null;
    const nowMs = Date.now();
    const [agentOn, proactiveTier, snapshot] = await Promise.all([
      communityAgentIsOn(ctx, args.communityId),
      communityHasProactiveAgentTier(ctx, args.communityId, nowMs),
      buildSnapshot(ctx, community, nowMs - DAY_MS, nowMs),
    ]);
    const proactiveAgentActive = agentOn && proactiveTier;
    const founderBrief = await readFreshHomeFounderBrief(
      ctx,
      args.communityId,
      nowMs,
      proactiveAgentActive,
    );
    return {
      ...snapshot,
      proactiveAgentActive,
      ...(founderBrief ? { founderBrief } : {}),
    };
  },
});

// Home for a member (design system v1): only what any member can already see
// in the shared channels and on Events. No join requests, no names of who
// joined or who has been quiet; those stay with the owner.
export const getCommunityMemberHomeSnapshot = query({
  args: { authSubject: v.optional(v.string()), communityId: v.id("communities") },
  handler: async (ctx, args): Promise<FounderBriefSnapshot | null> => {
    const userId = await resolveUserIdForAuthenticatedRequest({ ctx, authSubject: args.authSubject ?? null });
    const { community } = await requireCommunityChatAccess({ ctx, communityId: args.communityId, userId });
    if (!communityIsActive(community as any)) return null;
    const nowMs = Date.now();
    return await buildSnapshot(ctx, community, nowMs - DAY_MS, nowMs, { includeFounderOnly: false });
  },
});

export const setFounderBriefSettings = mutation({
  args: {
    authSubject: v.optional(v.string()),
    communityId: v.id("communities"),
    enabled: v.boolean(),
    emailEnabled: v.optional(v.boolean()),
    localHour: v.number(),
    timeZone: v.string(),
  },
  handler: async (ctx, args) => {
    const userId = await resolveUserIdForAuthenticatedRequest({ ctx, authSubject: args.authSubject ?? null });
    await saveFounderBriefSettings(ctx, { ...args, actorUserId: userId });
    return mapFounderBriefSettings(await readSettings(ctx, args.communityId));
  },
});

// Enabled communities whose next brief is due, oldest first. Every claim moves
// nextDueAt forward, so a bounded scan still reaches every community.
export const listDueFounderBriefsInternal = internalQuery({
  args: { nowMs: v.number() },
  handler: async (ctx, args) => {
    const settings = await ctx.db.query("communityFounderBriefSettings")
      .withIndex("by_enabled_nextDueAt", (q) => q.eq("enabled", true).lte("nextDueAt", args.nowMs))
      .take(MAX_BRIEFS_PER_RUN);
    return settings.map((row) => ({ communityId: row.communityId, briefDate: localDateAndHour(args.nowMs, row.timeZone).date }));
  },
});

export const claimFounderBriefInternal = internalMutation({
  args: { communityId: v.id("communities"), briefDate: v.string(), nowMs: v.number() },
  handler: async (ctx, args) => {
    const community = await ctx.db.get(args.communityId);
    if (!community || !communityIsActive(community)) {
      // An archived community waits a day at a time, so it never blocks the queue.
      await scheduleNext(ctx, args.communityId, args.nowMs, false);
      return null;
    }
    // Daily Founder Briefs require the community agent to be on AND an active
    // Chief of Staff tier (or operator grant). Disabled-agent, Free, Guide,
    // past-due, expired, and risk-revoked communities fail closed.
    const [agentOn, proactiveTier] = await Promise.all([
      communityAgentIsOn(ctx, args.communityId),
      communityHasProactiveAgentTier(ctx, args.communityId, args.nowMs),
    ]);
    if (!agentOn || !proactiveTier) {
      await scheduleNext(ctx, args.communityId, args.nowMs, false);
      return null;
    }
    const existing = await ctx.db.query("communityFounderBriefs")
      .withIndex("by_community_date", (q) => q.eq("communityId", args.communityId).eq("briefDate", args.briefDate)).unique();
    if (existing) {
      const leased = existing.status === "running" && existing.leaseExpiresAt >= args.nowMs;
      if (leased) return null;
      if (existing.status === "sent" || existing.attempts >= MAX_ATTEMPTS) {
        await scheduleNext(ctx, args.communityId, args.nowMs, false);
        return null;
      }
    }
    const previous = await ctx.db.query("communityFounderBriefs")
      .withIndex("by_community_status_windowEnd", (q) => q.eq("communityId", args.communityId).eq("status", "sent"))
      .order("desc").first();
    const windowStartMs = Math.max(args.nowMs - MAX_WINDOW_MS, previous?.windowEndMs ?? args.nowMs - DAY_MS);
    // Once delivery has started, the window and content are fixed: a retry
    // finishes delivering the same brief.
    const delivery = existing?.delivery ?? null;
    const fields = {
      status: "running" as const,
      windowStartMs: delivery ? existing!.windowStartMs : windowStartMs,
      windowEndMs: delivery ? existing!.windowEndMs : args.nowMs,
      leaseExpiresAt: args.nowMs + CLAIM_LEASE_MS, updatedAt: args.nowMs,
    };
    let briefId;
    if (existing) {
      briefId = existing._id;
      await ctx.db.patch(existing._id, { ...fields, attempts: existing.attempts + 1, errorCode: undefined });
    } else {
      briefId = await ctx.db.insert("communityFounderBriefs", {
        communityId: args.communityId, ownerUserId: community.ownerId, briefDate: args.briefDate,
        ...fields, attempts: 1, createdAt: args.nowMs,
      });
    }
    // Hold the schedule while this attempt runs; finishing sets the next time.
    await scheduleNext(ctx, args.communityId, args.nowMs, true);
    const briefSettings = await readSettings(ctx, args.communityId);
    return {
      briefId,
      ownerUserId: community.ownerId,
      windowStartMs: fields.windowStartMs,
      windowEndMs: fields.windowEndMs,
      delivery,
      emailEnabled: briefSettings?.emailEnabled !== false,
    };
  },
});

export const recordFounderBriefDeliveryInternal = internalMutation({
  args: {
    briefId: v.id("communityFounderBriefs"),
    delivery: v.object({
      threadId: v.string(), markdown: v.string(), emailPayload: v.any(),
      communityLifecycleGeneration: v.number(),
      writer: v.union(v.literal("model"), v.literal("deterministic")),
    }),
  },
  handler: async (ctx, args) => {
    await ctx.db.patch(args.briefId, { delivery: args.delivery, updatedAt: Date.now() });
  },
});

export const readFounderBriefSnapshotInternal = internalQuery({
  args: { communityId: v.id("communities"), windowStartMs: v.number(), nowMs: v.number() },
  handler: async (ctx, args) => {
    const community = await ctx.db.get(args.communityId);
    if (!community || !communityIsActive(community)) return null;
    const settings = await readSettings(ctx, args.communityId);
    return {
      snapshot: await buildSnapshot(ctx, community, args.windowStartMs, args.nowMs, {
        includeFounderOnly: true,
        includeChiefOfStaff: true,
        timeZone: settings?.timeZone ?? null,
      }),
      communitySlug: String(community.slug ?? ""),
      communityLifecycleGeneration: normalizeCommunityLifecycle(community).generation,
    };
  },
});

export const finishFounderBriefInternal = internalMutation({
  args: {
    briefId: v.id("communityFounderBriefs"),
    status: v.union(v.literal("sent"), v.literal("failed")),
    writer: v.optional(v.union(v.literal("model"), v.literal("deterministic"))),
    stats: v.optional(v.record(v.string(), v.number())),
    threadMessageKey: v.optional(v.string()),
    errorCode: v.optional(v.string()),
    nowMs: v.number(),
  },
  handler: async (ctx, { briefId, nowMs, ...fields }) => {
    const brief = await ctx.db.get(briefId);
    if (!brief) return;
    await ctx.db.patch(briefId, {
      ...fields, updatedAt: nowMs, leaseExpiresAt: nowMs,
      ...(fields.status === "sent" ? { sentAt: nowMs } : {}),
    });
    // A failed attempt retries in 30 minutes, up to three attempts a day.
    await scheduleNext(ctx, brief.communityId, nowMs, fields.status === "failed" && brief.attempts < MAX_ATTEMPTS);
  },
});

// Asks the model for the brief. Null when funding, the provider or the reply
// isn't usable: the caller then sends the plain brief.
async function writeWithModel(ctx: any, claim: any, communityId: any, briefDate: string, snapshot: FounderBriefSnapshot, stats: Record<string, number>) {
  const funding = await resolveCommunityInferenceFundingForAction(ctx, communityId);
  if (!funding.ok) return null;
  let run;
  try {
    run = await startFundedInferenceRun({
      ctx, communityId, actorUserId: claim.ownerUserId, surface: "community_founder_brief",
      receiptKey: `community_founder_brief:${String(communityId)}:${briefDate}:${claim.windowEndMs}`,
      sourceRunId: `community-founder-brief:${String(claim.briefId)}`, admission: funding,
    });
  } catch {
    // Usage exhausted, rate limited or funding changed: no model today.
    return null;
  }
  try {
    const response = await run.request({
      messages: [
        { role: "system", content: FOUNDER_BRIEF_PROMPT },
        { role: "user", content: JSON.stringify(snapshot) },
      ],
      maxTokens: BRIEF_MAX_OUTPUT_TOKENS,
      tools: [],
    });
    if (!response.ok || response.type !== "assistant") {
      await run.fail(response.ok ? "invalid_model_output" : response.code);
      return null;
    }
    const settled = await run.settle("provider_completed");
    stats.promptTokens = Number(response.promptTokens ?? 0);
    stats.completionTokens = Number(response.completionTokens ?? 0);
    return settled ? parseBrief(response.assistantText) : null;
  } catch (error) {
    await run.fail(error instanceof Error ? error.message.slice(0, 120) : "founder_brief_provider_failed").catch(() => {});
    return null;
  }
}

// Writes the brief (model when there is something to say and funding allows,
// plain otherwise) and delivers it to the founder's agent thread and email.
// The thread message and email are keyed by date, so a retry never doubles them.
async function writeAndDeliver(ctx: any, args: { communityId: any; briefDate: string; nowMs: number }) {
  const claim = await ctx.runMutation(internalRefs.communityFounderBrief.claimFounderBriefInternal, args);
  if (!claim) return "skipped";
  const finish = (status: "sent" | "failed", extra: Record<string, unknown>) =>
    ctx.runMutation(internalRefs.communityFounderBrief.finishFounderBriefInternal, { briefId: claim.briefId, status, nowMs: Date.now(), ...extra });
  try {
    const threadMessageKey = `founder-brief:${String(args.communityId)}:${args.briefDate}`;
    let delivery = claim.delivery as null | {
      threadId: string; markdown: string; emailPayload: any; communityLifecycleGeneration: number; writer: "model" | "deterministic";
    };
    let stats: Record<string, number> | undefined;
    if (!delivery) {
      const read = await ctx.runQuery(internalRefs.communityFounderBrief.readFounderBriefSnapshotInternal, {
        communityId: args.communityId, windowStartMs: claim.windowStartMs, nowMs: claim.windowEndMs,
      });
      if (!read) {
        await finish("failed", { errorCode: "community_unavailable" });
        return "failed";
      }
      const snapshot = read.snapshot as FounderBriefSnapshot;
      stats = {
        newMembers: snapshot.newMembers.count, posts: snapshot.activity.posts, replies: snapshot.activity.replies,
        unanswered: snapshot.unanswered.length, quietNewcomers: snapshot.quietNewcomers.count,
        joinRequests: snapshot.joinRequestsPending, upcomingEvents: snapshot.upcomingEvents.length,
      };
      const modelBrief = snapshotIsQuiet(snapshot)
        ? null : await writeWithModel(ctx, claim, args.communityId, args.briefDate, snapshot, stats);
      const brief = modelBrief ?? deterministicBrief(snapshot);
      const conversation = await ctx.runMutation(internalRefs.threads.ensureCommunityAgentConversationForTrustedUserInternal, {
        communityId: args.communityId, trustedUserId: claim.ownerUserId,
      }) as { thread_id: string };
      const agentPath = buildCommunityTabPath(read.communitySlug, "agent" as any);
      delivery = {
        threadId: String(conversation.thread_id),
        markdown: briefMarkdown(brief),
        writer: modelBrief ? "model" : "deterministic",
        communityLifecycleGeneration: read.communityLifecycleGeneration,
        emailPayload: {
          communityName: snapshot.communityName, dateLabel: args.briefDate, headline: brief.headline,
          sections: brief.sections, nextStep: brief.nextStep,
          actionUrl: agentPath ? `${readCanonicalPublicAppOrigin()}${agentPath}` : readCanonicalPublicAppOrigin(),
        },
      };
      await ctx.runMutation(internalRefs.communityFounderBrief.recordFounderBriefDeliveryInternal, { briefId: claim.briefId, delivery });
    }
    const writer = delivery.writer;
    await ctx.runMutation(internalRefs.threads.addCloudThreadMessageForTrustedOwnerInternal, {
      trustedOwnerId: claim.ownerUserId, threadId: delivery.threadId, messageKey: threadMessageKey, role: "assistant",
      contentJson: { text: delivery.markdown, meta: { kind: "founder_brief", brief_date: args.briefDate, writer } },
    });
    if (claim.emailEnabled !== false) {
      await ctx.runMutation(internalRefs.email.enqueueEmailJobInternal, {
        kind: "founder_daily_brief",
        communityId: args.communityId,
        communityLifecycleGeneration: delivery.communityLifecycleGeneration,
        recipientUserId: claim.ownerUserId,
        templateKey: "founder_daily_brief",
        payload: delivery.emailPayload,
        dedupeKey: threadMessageKey,
      });
    }
    await finish("sent", { writer, ...(stats ? { stats } : {}), threadMessageKey });
    return "sent";
  } catch (error) {
    await finish("failed", { errorCode: error instanceof Error ? error.message.slice(0, 120) : "founder_brief_failed" });
    return "failed";
  }
}

export const processDueFounderBriefsInternal = internalAction({
  args: {
    continuationRound: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const nowMs = Date.now();
    const round = Math.max(0, Math.floor(args.continuationRound ?? 0));
    const due = await ctx.runQuery(internalRefs.communityFounderBrief.listDueFounderBriefsInternal, { nowMs });
    const outcomes: Record<string, number> = {};
    for (let start = 0; start < due.length; start += FOUNDER_BRIEF_CONCURRENCY) {
      const chunk = due.slice(start, start + FOUNDER_BRIEF_CONCURRENCY);
      const results = await Promise.all(
        chunk.map((item: { communityId: any; briefDate: string }) =>
          writeAndDeliver(ctx, { communityId: item.communityId, briefDate: item.briefDate, nowMs }),
        ),
      );
      for (const outcome of results) {
        outcomes[outcome] = (outcomes[outcome] ?? 0) + 1;
      }
    }
    const madeProgress = Object.entries(outcomes).some(([outcome, count]) => outcome !== "skipped" && count > 0);
    if (due.length >= MAX_BRIEFS_PER_RUN && madeProgress && round < MAX_FOUNDER_BRIEF_CONTINUATION_ROUNDS) {
      await ctx.scheduler.runAfter(2_000, internalRefs.communityFounderBrief.processDueFounderBriefsInternal, {
        continuationRound: round + 1,
      });
    }
    return { due: due.length, outcomes };
  },
});

// Sends today's brief now (staging and acceptance checks), ignoring the hour.
export const sendFounderBriefNowInternal = internalAction({
  args: { communityId: v.id("communities"), timeZone: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const nowMs = Date.now();
    const timeZone = args.timeZone && validTimeZone(args.timeZone) ? args.timeZone : "UTC";
    return await writeAndDeliver(ctx, { communityId: args.communityId, briefDate: localDateAndHour(nowMs, timeZone).date, nowMs });
  },
});

// Latest sent Daily Founder Brief for owners and admins through Official Polynet
// MCP and Studio Guide Chat (builder/brief.md). Never reads private member chats.
export const readLatestFounderBriefForTrustedManagerInternal = internalQuery({
  args: {
    userId: v.id("users"),
    communityId: v.id("communities"),
  },
  handler: async (ctx, args) => {
    const { community } = await requireCommunityManager({
      ctx,
      communityId: args.communityId,
      userId: args.userId,
    });
    const nowMs = Date.now();
    const [latest, agentOn, proactiveTier] = await Promise.all([
      ctx.db
        .query("communityFounderBriefs")
        .withIndex("by_community_status_windowEnd", (q) =>
          q.eq("communityId", args.communityId).eq("status", "sent"),
        )
        .order("desc")
        .first(),
      communityAgentIsOn(ctx, args.communityId),
      communityHasProactiveAgentTier(ctx, args.communityId, nowMs),
    ]);
    if (!latest || !latest.delivery?.markdown) {
      const note = !proactiveTier
        ? "Daily Founder Briefs run on the Chief of Staff plan. Enable it in Settings to receive automatic morning briefs."
        : !agentOn
          ? "The community Guide is currently turned off. Turn it on in Settings to receive Daily Founder Briefs."
          : "No Daily Founder Brief has been sent yet. The first morning brief will arrive on the next scheduled morning run.";
      return {
        has_brief: false as const,
        markdown: `# Daily Founder Brief — ${String(community.name ?? "Community")}\n\n${note}`,
      };
    }
    const pausedNotice = !proactiveTier
      ? "> Note: Daily Founder Briefs are currently paused because this community is not on the Chief of Staff plan. Showing the most recent brief sent."
      : !agentOn
        ? "> Note: Daily Founder Briefs are currently paused because the community Guide is turned off. Showing the most recent brief sent."
        : null;
    const header = [
      `# Daily Founder Brief — ${String(community.name ?? "Community")}`,
      `Date: ${latest.briefDate} · Sent: ${new Date(latest.sentAt ?? latest.updatedAt).toISOString()}`,
      ...(pausedNotice ? ["", pausedNotice] : []),
      "",
      latest.delivery.markdown,
    ].join("\n");
    return {
      has_brief: true as const,
      paused: Boolean(pausedNotice),
      brief_date: latest.briefDate,
      sent_at: new Date(latest.sentAt ?? latest.updatedAt).toISOString(),
      markdown: header,
    };
  },
});
