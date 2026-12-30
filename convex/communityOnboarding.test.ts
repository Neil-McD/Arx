import { convexTest } from "convex-test";
import { afterEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "./_generated/api";
import schema from "./schema";
import { readPersonFacts } from "./communityPersonFacts";
import { buildSnapshot } from "./communityFounderBrief";
import { PLATFORM_LEGAL_DOCUMENTS } from "../shared/legalDocuments";
import {
  buildConciergeOpeningMessage,
  buildConciergeQuickReplies,
  buildDefaultWelcomeNote,
  buildOnboardingChatSystemPrompt,
  CONCIERGE_FIRST_QUESTION,
  CONCIERGE_GUIDE_PROMISE,
  buildFallbackOnboardingChatReply,
  enforceOnboardingReplyQuestionCap,
  finalizeOnboardingChatTurn,
  isVagueOnboardingFirstReply,
  MAX_ONBOARDING_USER_TURNS,
  MAX_ONBOARDING_WELCOME_NOTE_LENGTH,
  normalizeOnboardingLearningFocus,
  normalizeOnboardingWelcomeNote,
  normalizeSafeConnectedAppUrl,
  parseOnboardingChatModelResponse,
  reflectMemberAnswer,
} from "../shared/communityOnboarding";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("the guide's hello", () => {
  test("introduces the guide, says what it does, then asks one question", () => {
    const text = buildConciergeOpeningMessage({
      communityName: "Polynet",
      memberFirstName: "Maya",
      founderName: "Neil McDevitt",
    });
    const paragraphs = text.split("\n\n");
    expect(paragraphs).toEqual([
      "Hey Maya, welcome in. I'm the guide here. Neil set me up so nobody has to figure out Polynet alone.",
      CONCIERGE_GUIDE_PROMISE,
      CONCIERGE_FIRST_QUESTION,
    ]);
    expect(text.match(/\?/g)).toHaveLength(1);
  });

  test("passes on the founder's welcome note in their name, keeping the promise", () => {
    const paragraphs = buildConciergeOpeningMessage({
      communityName: "Polynet",
      memberFirstName: null,
      founderName: "Neil",
      customWelcomeNote: "So glad you're here",
    }).split("\n\n");
    expect(paragraphs[0]).toBe("Welcome in. I'm the guide here. Neil set me up so nobody has to figure out Polynet alone.");
    expect(paragraphs[1]).toBe('Neil asked me to pass this on: "So glad you\'re here."');
    expect(paragraphs.slice(2)).toEqual([CONCIERGE_GUIDE_PROMISE, CONCIERGE_FIRST_QUESTION]);
  });

  test("quick answers are short and all different", () => {
    const replies = buildConciergeQuickReplies();
    expect(new Set(replies).size).toBe(replies.length);
    for (const reply of replies) expect(reply.length).toBeLessThanOrEqual(30);
  });

  test("mirrors back what the member actually said in natural plain English", () => {
    expect(reflectMemberAnswer("Just getting started")).toBe("you're just getting started");
    expect(reflectMemberAnswer("Already building something")).toBe("you're already building something");
    expect(reflectMemberAnswer("Mostly looking around")).toBe("you're mostly looking around");
    expect(reflectMemberAnswer("I run a B2B agency and want 5 inbound clients this month")).toBe(
      "you run a B2B agency and want 5 inbound clients this month",
    );
    expect(reflectMemberAnswer("I'm building a SaaS for dentists")).toBe(
      "you're building a SaaS for dentists",
    );
    expect(reflectMemberAnswer("Launch my first funnel in 30 days")).toBe(
      "you want to launch your first funnel in 30 days",
    );
    expect(reflectMemberAnswer("My goal is to hit 1,000 subscribers")).toBe(
      "your goal is to hit 1,000 subscribers",
    );
    expect(reflectMemberAnswer("My B2B agency")).toBe("you're focused on your B2B agency");
    expect(reflectMemberAnswer("B2B SaaS onboarding")).toBe("you're focused on B2B SaaS onboarding");
    expect(reflectMemberAnswer("hi")).toBeNull();
    expect(reflectMemberAnswer("not sure yet")).toBeNull();
  });

  test("enforces the strict two-question cap and repeats back answers across quick replies, fallback, and live model turns", () => {
    const startingPoints = [
      {
        key: "course",
        kind: "course" as const,
        title: "Start Quickstart",
        detail: "Lesson 1 of 3 · Day 1 Setup",
        target: { kind: "knowledge" as const },
      },
    ];

    // 1) Each quick-reply chip mirrors back what the member picked and asks exactly ONE follow-up question.
    for (const chip of buildConciergeQuickReplies()) {
      const turn1 = buildFallbackOnboardingChatReply({
        memberFirstName: "Maya",
        communityName: "The Build Club",
        userMessages: [chip],
        startingPoints,
        introChannelName: "introductions",
        introPostEnabled: true,
      });
      expect(turn1.ready_to_save).toBe(false);
      expect(turn1.reply.match(/\?/g)).toHaveLength(1);
      expect(turn1.reply.toLowerCase()).toContain(chip.toLowerCase());
    }

    // 2) Turn 1 quick-reply + concrete Turn 2 repeats back what they shared, keeps both notes, and asks ZERO further questions.
    const quickThenConcrete = buildFallbackOnboardingChatReply({
      memberFirstName: "Maya",
      communityName: "The Build Club",
      userMessages: ["Just getting started", "I want to launch my first paid workshop in 30 days"],
      startingPoints,
      introChannelName: "introductions",
      introPostEnabled: true,
    });
    expect(quickThenConcrete.ready_to_save).toBe(true);
    expect(quickThenConcrete.reply).not.toContain("?");
    expect(quickThenConcrete.reply).toContain("launch your first paid workshop in 30 days");
    expect(quickThenConcrete.facts.map((f) => f.kind)).toEqual(["goal", "situation"]);
    expect(quickThenConcrete.facts[1]?.body).toBe("Just getting started");

    // 3) Even two vague/filler replies ALWAYS wrap up at Turn 2 with zero `?` and no bogus filler facts.
    const twoVagueTurns = buildFallbackOnboardingChatReply({
      memberFirstName: "Maya",
      communityName: "The Build Club",
      userMessages: ["Mostly looking around", "not sure yet"],
      startingPoints,
      introChannelName: "introductions",
      introPostEnabled: true,
    });
    expect(twoVagueTurns.ready_to_save).toBe(true);
    expect(twoVagueTurns.reply).not.toContain("?");
    expect(twoVagueTurns.facts).toEqual([]);

    // 4) Question-cap helper trims stacked Turn 1 questions to 1 and removes all `?` on wrap-up.
    expect(
      enforceOnboardingReplyQuestionCap(
        "Sounds like you're building a SaaS. What are you launching first? And what's your 30-day goal?",
        { allowQuestion: true },
      ),
    ).toBe("Sounds like you're building a SaaS. What are you launching first?");
    expect(
      enforceOnboardingReplyQuestionCap(
        "Got it — you're launching a paid workshop. Start with Quickstart. Does that sound good?",
        { allowQuestion: false },
      ),
    ).toBe("Got it — you're launching a paid workshop. Start with Quickstart.");
    expect(
      enforceOnboardingReplyQuestionCap("What else can I ask you?", {
        allowQuestion: false,
        fallbackClosing: "Got it, Maya. Start with Quickstart.",
      }),
    ).toBe("Got it, Maya. Start with Quickstart.");

    // 5) Code-level finalizer overrides a misbehaving model that tries to ask a 3rd question on Turn 2.
    const cappedTurn2 = finalizeOnboardingChatTurn({
      parsed: {
        reply: "Got it — you're launching a podcast for founders. Start with Quickstart. What microphone do you use?",
        ready_to_save: false,
        facts: [],
        intro_draft: null,
      },
      memberFirstName: "Maya",
      communityName: "The Build Club",
      userMessages: ["Just getting started", "Launching a podcast for founders"],
      startingPoints,
      introChannelName: "introductions",
      introPostEnabled: true,
    });
    expect(MAX_ONBOARDING_USER_TURNS).toBe(2);
    expect(cappedTurn2.ready_to_save).toBe(true);
    expect(cappedTurn2.reply).not.toContain("?");
    expect(cappedTurn2.reply).toContain("launching a podcast for founders");
    expect(cappedTurn2.facts.length).toBeGreaterThanOrEqual(1);
    expect(cappedTurn2.intro_draft).toContain("Maya");

    // 6) System prompt explicitly instructs mirroring and enforces Turn 1 vs Turn 2 question rules.
    const turn1Prompt = buildOnboardingChatSystemPrompt({
      communityName: "The Build Club",
      memberFirstName: "Maya",
      founderName: "Neil McDevitt",
      learningFocus: "Learn what they're building.",
      startingPoints,
      introChannelName: "introductions",
      introPostEnabled: true,
      userTurnNumber: 1,
    });
    expect(turn1Prompt).toContain("AT MOST ONE follow-up question");
    expect(turn1Prompt).toContain("repeating back");

    const turn2Prompt = buildOnboardingChatSystemPrompt({
      communityName: "The Build Club",
      memberFirstName: "Maya",
      founderName: "Neil McDevitt",
      learningFocus: "Learn what they're building.",
      startingPoints,
      introChannelName: "introductions",
      introPostEnabled: true,
      userTurnNumber: 2,
    });
    expect(turn2Prompt).toContain("FINAL turn");
    expect(turn2Prompt).toContain("DO NOT ask another question");
  });
});

const modules = import.meta.glob(["./**/*.ts", "!./**/*.test.ts"]);

async function seedCommunityFixture(
  t: ReturnType<typeof convexTest>,
  tier: "free" | "guide" | "chief_of_staff",
) {
  const nowMs = Date.now();
  return await t.run(async (ctx) => {
    const ownerId = await ctx.db.insert("users", {
      authSubject: `owner-${tier}`,
      displayName: "Neil Founder",
      handle: `neil_${tier}`,
      normalizedHandle: `neil_${tier}`,
      email: `neil-${tier}@example.com`,
      normalizedEmail: `neil-${tier}@example.com`,
      createdAt: nowMs - 10_000,
      updatedAt: nowMs - 10_000,
    });
    await ctx.db.insert("userProfileDetails", {
      userId: ownerId,
      displayName: "Neil Founder",
      avatarUrl: "https://example.com/neil.png",
      onboardingCompletedAt: nowMs - 10_000,
      createdAt: nowMs - 10_000,
      updatedAt: nowMs - 10_000,
    });

    const memberId = await ctx.db.insert("users", {
      authSubject: `member-${tier}`,
      displayName: "Maya Member",
      handle: `maya_${tier}`,
      normalizedHandle: `maya_${tier}`,
      email: `maya-${tier}@example.com`,
      normalizedEmail: `maya-${tier}@example.com`,
      createdAt: nowMs - 5_000,
      updatedAt: nowMs - 5_000,
    });
    await ctx.db.insert("userProfileDetails", {
      userId: memberId,
      displayName: "Maya Member",
      avatarUrl: "https://example.com/maya.png",
      onboardingCompletedAt: nowMs - 5_000,
      createdAt: nowMs - 5_000,
      updatedAt: nowMs - 5_000,
    });
    for (const document of PLATFORM_LEGAL_DOCUMENTS) {
      await ctx.db.insert("legalAcceptances", {
        userId: memberId,
        documentKey: document.key,
        documentVersion: document.version,
        acceptedAt: nowMs - 5_000,
        source: "test",
        createdAt: nowMs - 5_000,
      });
    }

    const adminId = await ctx.db.insert("users", {
      authSubject: `admin-${tier}`,
      displayName: "Sam Admin",
      handle: `sam_${tier}`,
      normalizedHandle: `sam_${tier}`,
      createdAt: nowMs - 5_000,
      updatedAt: nowMs - 5_000,
    });

    const outsiderId = await ctx.db.insert("users", {
      authSubject: `outsider-${tier}`,
      displayName: "Alex Outsider",
      handle: `alex_${tier}`,
      normalizedHandle: `alex_${tier}`,
      createdAt: nowMs - 5_000,
      updatedAt: nowMs - 5_000,
    });

    const communityId = await ctx.db.insert("communities", {
      ownerId,
      slug: `club-${tier.replace(/_/g, "-")}`,
      name: `Club ${tier}`,
      oneLiner: "Build and ship faster together.",
      lifecycleStatus: "active",
      lifecycleGeneration: 0,
      visibility: "published",
      inferenceFundingPolicy: "managed_required",
      entryPolicy: "open",
      activeMemberCount: 4,
      createdAt: nowMs - 10_000,
      updatedAt: nowMs - 10_000,
    } as any);

    await ctx.db.insert("communityApps", {
      communityId,
      appSlug: "community_agent",
      enabled: tier !== "free",
      updatedByUserId: ownerId,
      createdAt: nowMs - 10_000,
      updatedAt: nowMs - 10_000,
    } as any);

    if (tier !== "free") {
      await ctx.db.insert("founderSubscriptions", {
        ownerUserId: ownerId,
        communityId,
        provider: "stripe",
        providerCustomerId: `cus_${tier}`,
        providerSubscriptionId: `sub_${tier}`,
        providerPriceId: `price_${tier}`,
        planTier: tier,
        status: "active",
        currentPeriodStartAt: nowMs - 5 * 86_400_000,
        currentPeriodEndAt: nowMs + 25 * 86_400_000,
        cancelAtPeriodEnd: false,
        lastProviderEventCreatedAt: nowMs - 5 * 86_400_000,
        createdAt: nowMs - 5 * 86_400_000,
        updatedAt: nowMs - 5 * 86_400_000,
      });
    }

    const membershipId = await ctx.db.insert("communityMemberships", {
      communityId,
      userId: memberId,
      role: "member",
      state: "active",
      accessSource: "free_grant",
      activationSequence: 1,
      activatedAt: nowMs - 1_000,
      createdAt: nowMs - 1_000,
      updatedAt: nowMs - 1_000,
    });

    await ctx.db.insert("communityMemberships", {
      communityId,
      userId: adminId,
      role: "admin",
      state: "active",
      accessSource: "free_grant",
      activationSequence: 1,
      activatedAt: nowMs - 1_000,
      createdAt: nowMs - 1_000,
      updatedAt: nowMs - 1_000,
    });

    const generalId = await ctx.db.insert("communityChannels", {
      communityId,
      name: "General",
      slug: "general",
      systemRole: "general",
      accessMode: "all_members",
      postingPolicy: "members",
      status: "active",
      position: 0,
      createdByUserId: ownerId,
      createdAt: nowMs - 9_000,
      updatedAt: nowMs - 9_000,
    });

    const introId = await ctx.db.insert("communityChannels", {
      communityId,
      name: "Introductions",
      slug: "introductions",
      accessMode: "all_members",
      postingPolicy: "members",
      status: "active",
      position: 1,
      createdByUserId: ownerId,
      createdAt: nowMs - 8_000,
      updatedAt: nowMs - 8_000,
    });

    // Restricted pod room + earlier pod-only call: must NEVER leak to non-pod members or preview.
    const podChannelId = await ctx.db.insert("communityChannels", {
      communityId,
      name: "Secret Pod",
      slug: "secret-pod",
      accessMode: "restricted",
      postingPolicy: "members",
      status: "active",
      position: 2,
      createdByUserId: ownerId,
      createdAt: nowMs - 8_000,
      updatedAt: nowMs - 8_000,
    });

    const moduleId = await ctx.db.insert("communityResourceModules", {
      communityId,
      name: "Quickstart",
      sortOrder: 0,
      status: "live",
      createdByUserId: ownerId,
      createdAt: nowMs - 8_000,
      updatedAt: nowMs - 8_000,
    });

    const lessonId = await ctx.db.insert("communityResources", {
      communityId,
      moduleId,
      title: "Day 1 Setup",
      type: "note",
      role: "page",
      status: "published",
      pinned: false,
      sortOrder: 0,
      bodyMd: "Start here.",
      createdByUserId: ownerId,
      createdAt: nowMs - 7_000,
      updatedAt: nowMs - 7_000,
    });

    await ctx.db.insert("communityEvents", {
      communityId,
      title: "Private Pod Sync",
      descriptionMd: "Pod only",
      startsAt: nowMs + 1 * 86_400_000,
      endsAt: nowMs + 1 * 86_400_000 + 3_600_000,
      timezone: "UTC",
      locationType: "online",
      visibility: "members",
      podChannelId,
      status: "live",
      createdByUserId: ownerId,
      createdAt: nowMs - 6_500,
      updatedAt: nowMs - 6_500,
    });

    await ctx.db.insert("communityEvents", {
      communityId,
      title: "Weekly Kickoff",
      descriptionMd: "Live Q&A",
      startsAt: nowMs + 2 * 86_400_000,
      endsAt: nowMs + 2 * 86_400_000 + 3_600_000,
      timezone: "UTC",
      locationType: "online",
      visibility: "members",
      status: "live",
      createdByUserId: ownerId,
      createdAt: nowMs - 6_000,
      updatedAt: nowMs - 6_000,
    });

    await ctx.db.insert("connectedApps", {
      communityId,
      appId: `app_${tier}`,
      name: "Acme Studio",
      secretHash: "hash",
      secretHint: "hint",
      signingSecret: "whsec_test",
      appUrl: "https://acme.example.com",
      createdByUserId: ownerId,
      createdAt: nowMs - 5_000,
      updatedAt: nowMs - 5_000,
    } as any);

    return { ownerId, memberId, adminId, outsiderId, communityId, membershipId, moduleId, lessonId, introId, generalId };
  });
}

describe("communityOnboarding Slice 1", () => {
  test("a single live course leads to its first lesson, then Home resumes the first gap in course order", async () => {
    const t = convexTest(schema, modules);
    const { communityId, ownerId, memberId, moduleId, lessonId } = await seedCommunityFixture(t, "free");
    const viewer = t.withIdentity({ subject: "member-free" });
    const arrival = () => viewer.query(api.communityOnboarding.getMemberOnboardingArrival, { communityId });
    const steps = () => viewer.query(api.communityHomeMoments.getMemberHomeSteps, { communityId });
    const progressOnly = () => viewer.query(api.communityHomeMoments.getMemberHomeSteps, { communityId, courseOnly: true });
    const now = Date.now();
    const { second, last, other } = await t.run(async (ctx) => {
      const other = await ctx.db.insert("communityResourceModules", {
        communityId, createdByUserId: ownerId, status: "draft", name: "Unreleased", sortOrder: -1,
        createdAt: now, updatedAt: now,
      });
      const add = (order: number, title: string, course = moduleId) => ctx.db.insert("communityResources", {
        communityId, moduleId: course, title, type: "note", role: "page", status: "published", pinned: false,
        sortOrder: order, bodyMd: "Reading", createdByUserId: ownerId, createdAt: now, updatedAt: now,
      });
      await add(0, "Private draft", other);
      const last = await add(2, "Last");
      const second = await add(1, "Middle");
      return { second, last, other };
    });
    const welcome = await arrival();
    expect(await progressOnly()).toEqual([]);
    expect(welcome.starting_points[0]).toMatchObject({
      primary: true, title: "Start Quickstart", detail: "Lesson 1 of 3 · Day 1 Setup",
      target: { kind: "knowledge", moduleId },
    });
    expect(JSON.stringify(welcome)).not.toContain("Unreleased");
    await t.run(async ctx => { await ctx.db.patch(other, { status: "live" }); });
    expect((await arrival()).starting_points[0].primary).toBe(false);
    await t.run(async ctx => { await ctx.db.patch(other, { status: "draft" }); });
    const finish = (id: typeof lessonId) => t.run(async ctx => {
      await ctx.db.insert("communityLessonProgress", { communityId, userId: memberId, resourceId: id, completedAt: Date.now() });
    });
    await finish(lessonId);
    await finish(last);
    expect((await arrival()).show).toBe(false);
    expect((await steps())[0]).toMatchObject({
      kind: "continue_lesson", detail: "Lesson 2 of 3: Middle.", target: { kind: "knowledge", moduleId },
    });
    expect(await progressOnly()).toEqual([(await steps())[0]]);
    await t.run(async ctx => { await ctx.db.patch(moduleId, { status: "draft" }); });
    expect((await steps()).some(s => s.kind === "continue_lesson")).toBe(false);
    await t.run(async ctx => { await ctx.db.patch(moduleId, { status: "live" }); });
    await finish(second);
    expect(await progressOnly()).toEqual([]);
    expect((await steps()).some(s => s.kind === "continue_lesson")).toBe(false);
    await expect(t.withIdentity({ subject: "outsider-free" })
      .query(api.communityHomeMoments.getMemberHomeSteps, { communityId })).rejects.toThrow();
  });

  test("arrival and later Home suggestions honor the intro room and skip read-only, private or disabled introductions", async () => {
    const t = convexTest(schema, modules);
    const { communityId, moduleId, introId, generalId } = await seedCommunityFixture(t, "free");
    const viewer = t.withIdentity({ subject: "member-free" });
    const owner = t.withIdentity({ subject: "owner-free" });
    await t.run(async ctx => { await ctx.db.patch(moduleId, { status: "draft" }); });
    const check = async (name: string | null) => {
      const arrival = await viewer.query(api.communityOnboarding.getMemberOnboardingArrival, { communityId });
      const steps = await viewer.query(api.communityHomeMoments.getMemberHomeSteps, { communityId });
      const target = name ? { kind: "channel", name } : undefined;
      expect(arrival.starting_points.find(p => p.kind === "channel")?.target).toEqual(target);
      expect(steps.find(s => s.kind === "say_hello")?.target).toEqual(target);
      expect(arrival.starting_points.some(p => p.title.includes("Quickstart"))).toBe(false);
    };
    await check("Introductions");
    await owner.mutation(api.communityOnboarding.updateCommunityOnboardingSettings, { communityId, introChannelId: generalId });
    await check("General");
    await t.run(async ctx => { await ctx.db.patch(generalId, { postingPolicy: "managers" }); });
    await check("Introductions");
    await t.run(async ctx => { await ctx.db.patch(introId, { accessMode: "restricted" }); });
    await check(null);
    await t.run(async ctx => { await ctx.db.patch(generalId, { postingPolicy: "members" }); });
    await owner.mutation(api.communityOnboarding.updateCommunityOnboardingSettings, { communityId, introPostEnabled: false });
    await check(null);
  });
  test("normalizes welcome notes, rejects unsafe app URLs, and builds calm defaults", () => {
    expect(normalizeOnboardingWelcomeNote("   ")).toBeNull();
    expect(
      normalizeOnboardingWelcomeNote("  Hello   world \r\n\r\n\r\n  Welcome! "),
    ).toBe("Hello world\n\nWelcome!");
    const oversized = "a".repeat(MAX_ONBOARDING_WELCOME_NOTE_LENGTH + 40);
    expect(normalizeOnboardingWelcomeNote(oversized)).toHaveLength(
      MAX_ONBOARDING_WELCOME_NOTE_LENGTH,
    );

    expect(normalizeSafeConnectedAppUrl("https://app.example.com/start")).toBe(
      "https://app.example.com/start",
    );
    expect(normalizeSafeConnectedAppUrl("http://app.example.com")).toBeNull();
    expect(normalizeSafeConnectedAppUrl("javascript:alert(1)")).toBeNull();
    expect(normalizeSafeConnectedAppUrl("data:text/html,hi")).toBeNull();

    const withGoal = buildDefaultWelcomeNote({
      communityName: "Builders Club",
      oneLiner: "Ship useful AI products together",
      stageOneGoal: "Introduce yourself and launch your first workflow",
      agentOn: true,
    });
    expect(withGoal).toContain("Ship useful AI products together.");
    expect(withGoal).toContain("A good first step: introduce yourself");
  });

  test("derives zero-setup Day-0 arrival per tier (Free vs Guide vs Chief of Staff) without leaking pod events", async () => {
    const tFree = convexTest(schema, modules);
    const freeIds = await seedCommunityFixture(tFree, "free");
    const freeMember = tFree.withIdentity({ subject: "member-free" });
    const freeArrival = await freeMember.query(
      api.communityOnboarding.getMemberOnboardingArrival,
      { communityId: freeIds.communityId },
    );
    expect(freeArrival.show).toBe(true);
    expect(freeArrival.tier).toBe("free");
    expect(freeArrival.agent_on).toBe(false);
    expect(freeArrival.founder_name).toBe("Neil Founder");
    expect(freeArrival.founder_avatar_url).toBe("https://example.com/neil.png");
    expect(freeArrival.welcome_headline).toBe("Welcome to Club free");
    expect(freeArrival.is_returning_member).toBe(false);
    expect(freeArrival.starting_points.map((p) => p.kind)).toEqual([
      "course",
      "channel",
      "event",
      "app",
    ]);
    expect(freeArrival.starting_points[1]?.title).toContain("#Introductions");
    // Must show the public Weekly Kickoff, never the earlier private pod event!
    expect(freeArrival.starting_points[2]?.title).toBe("Weekly Kickoff");
    expect(freeArrival.starter_prompts).toEqual([]);

    const tGuide = convexTest(schema, modules);
    const guideIds = await seedCommunityFixture(tGuide, "guide");
    const guideMember = tGuide.withIdentity({ subject: "member-guide" });
    const guideArrival = await guideMember.query(
      api.communityOnboarding.getMemberOnboardingArrival,
      { communityId: guideIds.communityId },
    );
    expect(guideArrival.show).toBe(true);
    expect(guideArrival.tier).toBe("guide");
    expect(guideArrival.agent_on).toBe(true);
    expect(guideArrival.starter_prompts).toHaveLength(3);
    expect(guideArrival.starter_prompts[0]?.label).toBe("Where should I start?");

    const tCos = convexTest(schema, modules);
    const cosIds = await seedCommunityFixture(tCos, "chief_of_staff");
    const cosMember = tCos.withIdentity({ subject: "member-chief_of_staff" });
    const cosArrival = await cosMember.query(
      api.communityOnboarding.getMemberOnboardingArrival,
      { communityId: cosIds.communityId },
    );
    expect(cosArrival.show).toBe(true);
    expect(cosArrival.tier).toBe("chief_of_staff");
    expect(cosArrival.agent_on).toBe(true);
    expect(cosArrival.starter_prompts).toHaveLength(3);
  });

  test("hides member arrival for owners and admins, persists dismiss, and resets on rejoin", async () => {
    const t = convexTest(schema, modules);
    const ids = await seedCommunityFixture(t, "guide");

    const asOwner = t.withIdentity({ subject: "owner-guide" });
    const ownerArrival = await asOwner.query(
      api.communityOnboarding.getMemberOnboardingArrival,
      { communityId: ids.communityId },
    );
    expect(ownerArrival.show).toBe(false);

    const asAdmin = t.withIdentity({ subject: "admin-guide" });
    const adminArrival = await asAdmin.query(
      api.communityOnboarding.getMemberOnboardingArrival,
      { communityId: ids.communityId },
    );
    expect(adminArrival.show).toBe(false);

    const asMember = t.withIdentity({ subject: "member-guide" });
    const dismissed = await asMember.mutation(
      api.communityOnboarding.dismissMemberOnboardingArrival,
      { communityId: ids.communityId },
    );
    expect(dismissed).toEqual({ ok: true, status: "dismissed" });

    const afterDismiss = await asMember.query(
      api.communityOnboarding.getMemberOnboardingArrival,
      { communityId: ids.communityId },
    );
    expect(afterDismiss.show).toBe(false);
    expect(afterDismiss.status).toBe("dismissed");

    // Rejoining increments activationSequence -> member gets a fresh welcome.
    await t.run(async (ctx) => {
      await ctx.db.patch(ids.membershipId, { activationSequence: 2 });
    });
    const afterRejoin = await asMember.query(
      api.communityOnboarding.getMemberOnboardingArrival,
      { communityId: ids.communityId },
    );
    expect(afterRejoin.show).toBe(true);
    expect(afterRejoin.activation_sequence).toBe(2);
    expect(afterRejoin.status).toBe("not_started");
  });

  test("fails closed for non-members and protects settings/preview to owners and admins", async () => {
    const t = convexTest(schema, modules);
    const ids = await seedCommunityFixture(t, "guide");

    const asOutsider = t.withIdentity({ subject: "outsider-guide" });
    await expect(
      asOutsider.query(api.communityOnboarding.getMemberOnboardingArrival, {
        communityId: ids.communityId,
      }),
    ).rejects.toThrow("community_entitlement_required");

    const asMember = t.withIdentity({ subject: "member-guide" });
    await expect(
      asMember.query(api.communityOnboarding.getCommunityOnboardingSettings, {
        communityId: ids.communityId,
      }),
    ).rejects.toThrow("community_forbidden");
    await expect(
      asMember.mutation(api.communityOnboarding.updateCommunityOnboardingSettings, {
        communityId: ids.communityId,
        welcomeNote: "Unauthorized edit",
      }),
    ).rejects.toThrow("community_forbidden");
    await expect(
      asMember.query(api.communityOnboarding.previewCommunityOnboardingArrival, {
        communityId: ids.communityId,
      }),
    ).rejects.toThrow("community_forbidden");

    const asOwner = t.withIdentity({ subject: "owner-guide" });
    const initial = await asOwner.query(
      api.communityOnboarding.getCommunityOnboardingSettings,
      { communityId: ids.communityId },
    );
    expect(initial.welcome_note).toBeNull();
    expect(initial.default_welcome_note).toContain("Build and ship faster together.");

    // Preview supports unsaved draft override and writes zero member onboarding rows.
    const draftPreview = await asOwner.query(
      api.communityOnboarding.previewCommunityOnboardingArrival,
      {
        communityId: ids.communityId,
        welcomeNoteOverride: "Glad you made it in — start with Day 1 Setup!",
      },
    );
    expect(draftPreview.is_preview).toBe(true);
    expect(draftPreview.show).toBe(true);
    expect(draftPreview.welcome_body).toBe(
      "Glad you made it in — start with Day 1 Setup!",
    );
    expect(draftPreview.starting_points[2]?.title).toBe("Weekly Kickoff");
    await t.run(async (ctx) => {
      const rows = await ctx.db.query("communityMemberOnboarding").collect();
      expect(rows).toHaveLength(0);
    });

    // Save custom welcome note -> member sees it; clear -> reverts to automatic default.
    const saved = await asOwner.mutation(
      api.communityOnboarding.updateCommunityOnboardingSettings,
      {
        communityId: ids.communityId,
        welcomeNote: "Welcome inside! Drop a quick hello in #Introductions.",
      },
    );
    expect(saved.welcome_note).toBe(
      "Welcome inside! Drop a quick hello in #Introductions.",
    );

    const memberWithCustom = await asMember.query(
      api.communityOnboarding.getMemberOnboardingArrival,
      { communityId: ids.communityId },
    );
    expect(memberWithCustom.welcome_body).toBe(
      "Welcome inside! Drop a quick hello in #Introductions.",
    );
    expect(memberWithCustom.using_default_welcome).toBe(false);

    const reset = await asOwner.mutation(
      api.communityOnboarding.updateCommunityOnboardingSettings,
      {
        communityId: ids.communityId,
        welcomeNote: "",
      },
    );
    expect(reset.welcome_note).toBeNull();
  });

  test("Chief of Staff concierge onboarding writes approved facts across all 3 lenses, posts optional intro, enriches Board & Brief, and suppresses duplicate Day-0 coach touches", async () => {
    const t = convexTest(schema, modules);
    const ids = await seedCommunityFixture(t, "chief_of_staff");
    await t.run(async (ctx) => {
      const sub = await ctx.db
        .query("founderSubscriptions")
        .withIndex("by_community", (q) => q.eq("communityId", ids.communityId))
        .first();
      if (!sub) throw new Error("missing_sub");
      const now = Date.now();
      await ctx.db.insert("founderUsageCycles", {
        founderSubscriptionId: sub._id,
        communityId: ids.communityId,
        cycleKey: `cycle:${String(sub._id)}:1`,
        cycleStartAt: sub.currentPeriodStartAt ?? now - 5 * 86_400_000,
        cycleEndAt: sub.currentPeriodEndAt ?? now + 25 * 86_400_000,
        includedCostMicros: 20_000_000,
        reservedCostMicros: 0,
        settledCostMicros: 0,
        pricingVersion: "v1",
        inputCostMicrosPerMillionTokens: 1_000_000,
        outputCostMicrosPerMillionTokens: 2_000_000,
        maxRunReservationCostMicros: 1_000_000,
        status: "open",
        createdAt: now,
        updatedAt: now,
      });
    });
    const asMember = t.withIdentity({ subject: "member-chief_of_staff" });

    // 1) Initial arrival opens chat-centric concierge_popup with warm opening + quick replies.
    const arrival = await asMember.query(
      api.communityOnboarding.getMemberOnboardingArrival,
      { communityId: ids.communityId },
    );
    expect(arrival.show).toBe(true);
    expect(arrival.mode).toBe("concierge_popup");
    expect(arrival.concierge_opening).toContain("Maya");
    expect(arrival.concierge_quick_replies.length).toBeGreaterThanOrEqual(2);
    expect(arrival.intro_channel_name).toBe("Introductions");
    expect(arrival.intro_post_enabled).toBe(true);

    // 2) Chat JSON parser + graceful fallback handle vague Turn 1 vs concrete replies cleanly.
    const parsedFollowUp = parseOnboardingChatModelResponse(
      '{"reply":"What kind of business are you growing right now?","ready_to_save":false,"facts":[{"kind":"goal","body":"Grow my business"}],"intro_draft":null}',
    );
    expect(parsedFollowUp?.ready_to_save).toBe(false);

    const parsedModel = parseOnboardingChatModelResponse(
      '```json\n{"reply":"Awesome goal! Start with Quickstart.","ready_to_save":true,"facts":[{"kind":"goal","body":"Launch my first funnel in 30 days"},{"kind":"situation","body":"Just getting started from scratch"}],"intro_draft":"Hey everyone, Maya here!"}\n```',
    );
    expect(parsedModel?.facts.map((f) => f.kind)).toEqual(["goal", "situation"]);
    expect(parsedModel?.ready_to_save).toBe(true);

    // Broad/vague Turn 1 triggers one warm follow-up instead of immediately wrapping up.
    expect(isVagueOnboardingFirstReply("grow my business")).toBe(true);
    expect(isVagueOnboardingFirstReply("just looking around")).toBe(true);
    expect(isVagueOnboardingFirstReply("Launch my first client acquisition funnel in 30 days")).toBe(false);

    const vagueFirstTurn = buildFallbackOnboardingChatReply({
      memberFirstName: arrival.member_first_name,
      communityName: arrival.community_name,
      userMessages: ["grow my business"],
      startingPoints: arrival.starting_points,
      introChannelName: arrival.intro_channel_name,
      introPostEnabled: true,
    });
    expect(vagueFirstTurn.ready_to_save).toBe(false);
    expect(vagueFirstTurn.facts).toEqual([]);
    expect(vagueFirstTurn.intro_draft).toBeNull();

    // Concrete Turn 2 drops the vague opener from profile notes and wraps up cleanly.
    const resolvedSecondTurn = buildFallbackOnboardingChatReply({
      memberFirstName: arrival.member_first_name,
      communityName: arrival.community_name,
      userMessages: [
        "grow my business",
        "I run a B2B agency and want 5 inbound clients this month",
      ],
      startingPoints: arrival.starting_points,
      introChannelName: arrival.intro_channel_name,
      introPostEnabled: true,
    });
    expect(resolvedSecondTurn.ready_to_save).toBe(true);
    expect(resolvedSecondTurn.facts).toHaveLength(1);
    expect(resolvedSecondTurn.facts[0]?.kind).toBe("goal");
    expect(resolvedSecondTurn.facts[0]?.body).toContain("B2B agency");

    const fallbackTurn = buildFallbackOnboardingChatReply({
      memberFirstName: arrival.member_first_name,
      communityName: arrival.community_name,
      userMessages: [
        "Launch my first funnel in 30 days",
        "Just getting started from scratch",
      ],
      startingPoints: arrival.starting_points,
      introChannelName: arrival.intro_channel_name,
      introPostEnabled: true,
    });
    expect(fallbackTurn.ready_to_save).toBe(true);
    expect(fallbackTurn.facts.map((f) => f.kind)).toEqual(["goal", "situation"]);
    expect(fallbackTurn.starting_plan.length).toBeGreaterThanOrEqual(2);
    expect(fallbackTurn.intro_draft).toContain("Maya");

    // 2.5) Insert a waiting Day-0 coach draft BEFORE completion to prove live
    //      concierge completion immediately expires it in the same transaction.
    const preExistingDraftId = await t.run(async (ctx) => {
      const now = Date.now();
      return await ctx.db.insert("communityMemberCoachDrafts", {
        communityId: ids.communityId,
        memberUserId: ids.memberId,
        reason: "member_onboarding",
        dedupeKey: "member_onboarding:act:1",
        signalSummary: "New member joined",
        status: "waiting",
        text: "Pre-existing Day-0 draft",
        createdAt: now,
        updatedAt: now,
      } as any);
    });

    // 3) Complete concierge onboarding with explicit intro post confirmation.
    const completed = await asMember.mutation(
      api.communityOnboarding.completeMemberConciergeOnboarding,
      {
        communityId: ids.communityId,
        facts: fallbackTurn.facts.map((f) => ({ kind: f.kind, body: f.body })),
        startingPlanSteps: fallbackTurn.starting_plan.map((step) => ({
          key: step.key,
          kind: step.kind,
          title: step.title,
          detail: step.detail,
          targetKind: step.target_kind,
          ...(step.target_value ? { targetValue: step.target_value } : {}),
        })),
        postIntro: true,
        introPostText: fallbackTurn.intro_draft ?? "Hey everyone, Maya here!",
        closingReply: fallbackTurn.reply,
      },
    );
    expect(completed).toMatchObject({
      ok: true,
      facts_saved: 2,
      intro_posted: true,
      intro_channel_name: "Introductions",
    });

    // 4) All 3 lenses immediately see the member-approved People Facts.
    await t.run(async (ctx) => {
      for (const lens of ["member", "self", "builder"] as const) {
        const person = await readPersonFacts(ctx, {
          communityId: ids.communityId,
          subjectUserId: ids.memberId,
          lens,
        });
        expect(person?.shared.some((f) => f.kind === "goal" && f.body.includes("Launch my first funnel"))).toBe(true);
        expect(person?.shared.some((f) => f.kind === "situation" && f.body.includes("Just getting started"))).toBe(true);
      }

      // Optional intro landed cleanly in Introductions once.
      const roots = await ctx.db
        .query("communityInteractionRoots")
        .withIndex("by_community_actorUser_createdAt", (q) =>
          q.eq("communityId", ids.communityId).eq("actorUserId", ids.memberId),
        )
        .collect();
      expect(roots).toHaveLength(1);

      // Member Board card records privacy-safe onboarding outcome note.
      const card = await ctx.db
        .query("communityMemberJourneyCards")
        .withIndex("by_community_user", (q) =>
          q.eq("communityId", ids.communityId).eq("userId", ids.memberId),
        )
        .unique();
      expect(card?.agentOutcomeNote).toContain("Completed Day-0 onboarding");
      expect(card?.agentOutcomeNote).toContain("Launch my first funnel");

      // Daily Founder Brief includes Maya's consented goal in newMembers.
      const community = await ctx.db.get(ids.communityId);
      const briefNow = Date.now();
      const briefSnapshot = await buildSnapshot(
        ctx,
        community,
        briefNow - 86_400_000,
        briefNow,
        {
          includeFounderOnly: true,
          includeChiefOfStaff: true,
        },
      );
      expect(
        briefSnapshot.newMembers.names.some((name: string) =>
          name.includes("Maya") && name.includes("Launch my first funnel"),
        ),
      ).toBe(true);
    });

    // 5) Background Day-0 coach does NOT claim, deliver late, or allow owner
    //    approval of a redundant welcome after live concierge completion.
    const coachClaim = await t.mutation(
      internal.communityMemberCoach.claimNewMemberOnboardingCandidateInternal,
      {
        communityId: ids.communityId,
        memberUserId: ids.memberId,
        activationSequence: 1,
        isLiveJoin: true,
        nowMs: Date.now(),
      },
    );
    expect(coachClaim).toBeNull();

    // Even if a background run claimed BEFORE completion and tries to deliver AFTER:
    const lateDelivery = await t.mutation(
      internal.communityMemberCoach.recordMemberCoachJudgeOutcomeInternal,
      {
        communityId: ids.communityId,
        memberUserId: ids.memberId,
        reason: "member_onboarding",
        dedupeKey: "member_onboarding:act:1",
        signalSummary: "New member joined",
        decision: "send",
        text: "Welcome to the club!",
        requestedMode: "auto",
        isLiveJoin: true,
        nowMs: Date.now(),
      },
    );
    expect(lateDelivery).toMatchObject({
      ok: true,
      outcome: "skipped",
      reason: "live_onboarding_completed",
    });

    // Pre-existing waiting Day-0 draft was automatically expired on completion:
    await t.run(async (ctx) => {
      const expired = await ctx.db.get(preExistingDraftId);
      expect(expired?.status).toBe("skipped");
      expect(expired?.skipReason).toBe("live_onboarding_completed");
    });

    // Even if a waiting Day-0 draft somehow existed later, owner approval refuses delivery:
    const staleDraftId = await t.run(async (ctx) => {
      const now = Date.now();
      return await ctx.db.insert("communityMemberCoachDrafts", {
        communityId: ids.communityId,
        memberUserId: ids.memberId,
        reason: "member_onboarding",
        dedupeKey: "member_onboarding:act:1",
        signalSummary: "New member joined",
        status: "waiting",
        text: "Stale welcome draft",
        createdAt: now,
        updatedAt: now,
      } as any);
    });
    const asOwner = t.withIdentity({ subject: "owner-chief_of_staff" });
    await expect(
      asOwner.mutation(api.communityMemberCoach.sendMemberCoachDraft, {
        communityId: ids.communityId,
        draftId: staleDraftId,
      }),
    ).rejects.toThrow("community_member_coach_no_longer_needed");

    // 6) Home continuity: transitions to active_plan checklist, step toggle works, dismiss hides cleanly.
    const homePlan = await asMember.query(
      api.communityOnboarding.getMemberOnboardingArrival,
      { communityId: ids.communityId },
    );
    expect(homePlan.mode).toBe("active_plan");
    expect(homePlan.show).toBe(true);
    expect(homePlan.intro_posted).toBe(true);
    const firstStepKey = homePlan.starting_plan_steps[0]!.key;

    const toggled = await asMember.mutation(
      api.communityOnboarding.toggleMemberOnboardingStep,
      {
        communityId: ids.communityId,
        stepKey: firstStepKey,
        completed: true,
      },
    );
    expect(toggled.steps[0]?.completed_at).not.toBeNull();

    await asMember.mutation(api.communityOnboarding.dismissMemberOnboardingArrival, {
      communityId: ids.communityId,
    });
    const afterHide = await asMember.query(
      api.communityOnboarding.getMemberOnboardingArrival,
      { communityId: ids.communityId },
    );
    expect(afterHide.show).toBe(false);
    expect(afterHide.mode).toBe("none");
    expect(afterHide.status).toBe("completed");
  });

  test("skipping Chief of Staff pop-up never reopens it, enforces tier & host boundaries, and Settings preview writes nothing", async () => {
    const tCos = convexTest(schema, modules);
    const cosIds = await seedCommunityFixture(tCos, "chief_of_staff");
    const asCosMember = tCos.withIdentity({ subject: "member-chief_of_staff" });
    const asCosOwner = tCos.withIdentity({ subject: "owner-chief_of_staff" });

    // Skip -> moves cleanly to skipped_prompt (never pops up again).
    await asCosMember.mutation(api.communityOnboarding.skipMemberConciergeOnboarding, {
      communityId: cosIds.communityId,
    });
    const afterSkip = await asCosMember.query(
      api.communityOnboarding.getMemberOnboardingArrival,
      { communityId: cosIds.communityId },
    );
    expect(afterSkip.show).toBe(true);
    expect(afterSkip.mode).toBe("skipped_prompt");
    expect(afterSkip.status).toBe("skipped");

    // Owner cannot run member completion directly (must use preview).
    await expect(
      asCosOwner.mutation(api.communityOnboarding.completeMemberConciergeOnboarding, {
        communityId: cosIds.communityId,
        facts: [{ kind: "goal", body: "Host test" }],
        startingPlanSteps: [],
      }),
    ).rejects.toThrow("onboarding_member_only");

    // Settings preview with custom plain-English learning focus returns concierge_popup and writes zero facts.
    expect(normalizeOnboardingLearningFocus("  Learn   what they build  ")).toBe(
      "Learn what they build",
    );
    const savedFocus = await asCosOwner.mutation(
      api.communityOnboarding.updateCommunityOnboardingSettings,
      {
        communityId: cosIds.communityId,
        learningFocus: "Learn what they are building and their biggest bottleneck.",
      },
    );
    expect(savedFocus.learning_focus).toBe(
      "Learn what they are building and their biggest bottleneck.",
    );
    const preview = await asCosOwner.query(
      api.communityOnboarding.previewCommunityOnboardingArrival,
      {
        communityId: cosIds.communityId,
        learningFocusOverride: "Learn their 30-day revenue goal.",
      },
    );
    expect(preview.is_preview).toBe(true);
    expect(preview.mode).toBe("concierge_popup");
    expect(preview.learning_focus).toBe("Learn their 30-day revenue goal.");
    await tCos.run(async (ctx) => {
      expect(await ctx.db.query("memberFacts").collect()).toHaveLength(0);
    });

    // Guide tier fails closed on Chief of Staff concierge completion.
    const tGuide = convexTest(schema, modules);
    const guideIds = await seedCommunityFixture(tGuide, "guide");
    const asGuideMember = tGuide.withIdentity({ subject: "member-guide" });
    await expect(
      asGuideMember.mutation(api.communityOnboarding.completeMemberConciergeOnboarding, {
        communityId: guideIds.communityId,
        facts: [{ kind: "goal", body: "Should be blocked on Guide" }],
        startingPlanSteps: [],
      }),
    ).rejects.toThrow("onboarding_chief_of_staff_required");
    await tGuide.run(async (ctx) => {
      expect(await ctx.db.query("memberFacts").collect()).toHaveLength(0);
    });
  });

  test("same member completing onboarding in two Chief of Staff communities hands off each full welcome chat cleanly with zero key collisions", async () => {
    const t = convexTest(schema, modules);
    const first = await seedCommunityFixture(t, "chief_of_staff");

    // Seed a second Chief of Staff community where the exact same Maya user joins at activationSequence 1.
    const secondCommunityId = await t.run(async (ctx) => {
      const nowMs = Date.now();
      const communityId = await ctx.db.insert("communities", {
        ownerId: first.ownerId,
        slug: "club-second-cos",
        name: "Second Club",
        oneLiner: "Grow your newsletter.",
        lifecycleStatus: "active",
        lifecycleGeneration: 0,
        visibility: "published",
        inferenceFundingPolicy: "managed_required",
        entryPolicy: "open",
        activeMemberCount: 3,
        createdAt: nowMs - 10_000,
        updatedAt: nowMs - 10_000,
      } as any);
      await ctx.db.insert("founderSubscriptions", {
        ownerUserId: first.ownerId,
        communityId,
        provider: "stripe",
        providerCustomerId: "cus_second_cos",
        providerSubscriptionId: "sub_second_cos",
        providerPriceId: "price_second_cos",
        planTier: "chief_of_staff",
        status: "active",
        currentPeriodStartAt: nowMs - 5 * 86_400_000,
        currentPeriodEndAt: nowMs + 25 * 86_400_000,
        cancelAtPeriodEnd: false,
        lastProviderEventCreatedAt: nowMs - 5 * 86_400_000,
        createdAt: nowMs - 5 * 86_400_000,
        updatedAt: nowMs - 5 * 86_400_000,
      });
      await ctx.db.insert("communityMemberships", {
        communityId,
        userId: first.memberId,
        role: "member",
        state: "active",
        accessSource: "free_grant",
        activationSequence: 1,
        activatedAt: nowMs - 1_000,
        createdAt: nowMs - 1_000,
        updatedAt: nowMs - 1_000,
      });
      return communityId;
    });

    const asMember = t.withIdentity({ subject: "member-chief_of_staff" });

    // Complete onboarding in community #1 with a real 3-message welcome exchange.
    await asMember.mutation(api.communityOnboarding.completeMemberConciergeOnboarding, {
      communityId: first.communityId,
      facts: [{ kind: "goal", body: "Launch my first funnel in 30 days" }],
      startingPlanSteps: [],
      chatMessages: [
        { role: "assistant", text: "Hey Maya — welcome to Club chief_of_staff!" },
        { role: "user", text: "I want to launch my first funnel in 30 days." },
        { role: "assistant", text: "Awesome — start with Quickstart Lesson 1." },
      ],
    });

    // Complete onboarding in community #2 (same userId, same activationSequence: 1).
    await asMember.mutation(api.communityOnboarding.completeMemberConciergeOnboarding, {
      communityId: secondCommunityId,
      facts: [{ kind: "goal", body: "Reach 1,000 newsletter subscribers" }],
      startingPlanSteps: [],
      chatMessages: [
        { role: "assistant", text: "Hey Maya — welcome to Second Club!" },
        { role: "user", text: "I want to reach 1,000 newsletter subscribers." },
        { role: "assistant", text: "Great goal — let's sharpen your weekly cadence." },
      ],
    });

    // Verify BOTH communities' private 1:1 Guide threads received all 3 messages with community-namespaced keys.
    await t.run(async (ctx) => {
      const threads = await ctx.db
        .query("threads")
        .withIndex("by_owner_updatedAt", (q) => q.eq("ownerId", first.memberId))
        .collect();
      const firstThread = threads.find((tr) => String(tr.communityId) === String(first.communityId));
      const secondThread = threads.find((tr) => String(tr.communityId) === String(secondCommunityId));
      expect(firstThread).toBeTruthy();
      expect(secondThread).toBeTruthy();

      const firstMessages = await ctx.db
        .query("cloudMessages")
        .withIndex("by_thread_seq", (q) => q.eq("threadId", firstThread!._id))
        .collect();
      const secondMessages = await ctx.db
        .query("cloudMessages")
        .withIndex("by_thread_seq", (q) => q.eq("threadId", secondThread!._id))
        .collect();

      expect(firstMessages.map((m) => m.role)).toEqual(["assistant", "user", "assistant"]);
      expect(firstMessages.map((m) => (m.contentJson as any)?.text)).toEqual([
        "Hey Maya — welcome to Club chief_of_staff!",
        "I want to launch my first funnel in 30 days.",
        "Awesome — start with Quickstart Lesson 1.",
      ]);
      expect(firstMessages[0]?.messageKey).toBe(
        `onboarding_welcome:${String(first.communityId)}:act:1:0`,
      );

      expect(secondMessages.map((m) => m.role)).toEqual(["assistant", "user", "assistant"]);
      expect(secondMessages.map((m) => (m.contentJson as any)?.text)).toEqual([
        "Hey Maya — welcome to Second Club!",
        "I want to reach 1,000 newsletter subscribers.",
        "Great goal — let's sharpen your weekly cadence.",
      ]);
      expect(secondMessages[0]?.messageKey).toBe(
        `onboarding_welcome:${String(secondCommunityId)}:act:1:0`,
      );
    });
  });

  test("live sendMemberOnboardingChatTurn enforces the two-question cap even if the model tries to keep asking", async () => {
    vi.stubEnv("OPENAI_API_KEY", "test-key");
    vi.stubEnv("POLYNET_LUNA_INPUT_COST_MICROS_PER_MILLION_TOKENS", "1000000");
    vi.stubEnv("POLYNET_LUNA_OUTPUT_COST_MICROS_PER_MILLION_TOKENS", "2000000");
    vi.stubEnv("POLYNET_FOUNDER_MAX_RUN_RESERVATION_COST_MICROS", "1000000");

    const t = convexTest(schema, modules);
    const ids = await seedCommunityFixture(t, "chief_of_staff");
    await t.run(async (ctx) => {
      const sub = await ctx.db
        .query("founderSubscriptions")
        .withIndex("by_community", (q) => q.eq("communityId", ids.communityId))
        .first();
      if (!sub) throw new Error("missing_sub");
      const now = Date.now();
      await ctx.db.insert("founderUsageCycles", {
        founderSubscriptionId: sub._id,
        communityId: ids.communityId,
        cycleKey: `cycle:${String(sub._id)}:1`,
        cycleStartAt: sub.currentPeriodStartAt ?? now - 5 * 86_400_000,
        cycleEndAt: sub.currentPeriodEndAt ?? now + 25 * 86_400_000,
        includedCostMicros: 20_000_000,
        reservedCostMicros: 0,
        settledCostMicros: 0,
        pricingVersion: "v1",
        inputCostMicrosPerMillionTokens: 1_000_000,
        outputCostMicrosPerMillionTokens: 2_000_000,
        maxRunReservationCostMicros: 1_000_000,
        status: "open",
        createdAt: now,
        updatedAt: now,
      });
    });
    const asMember = t.withIdentity({ subject: "member-chief_of_staff" });

    const seenPayloads: any[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: any, options: any) => {
        seenPayloads.push(JSON.parse(options.body));
        return new Response(
          JSON.stringify({
            id: "resp_onboard_turn2",
            model: "gpt-6-luna",
            service_tier: "default",
            usage: {
              input_tokens: 900,
              output_tokens: 95,
              input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
            },
            output: [
              {
                type: "message",
                role: "assistant",
                content: [
                  {
                    type: "output_text",
                    text: JSON.stringify({
                      reply:
                        "Got it, Maya — sounds like you're launching a paid AI workshop for designers this month. Start with Quickstart Lesson 1. What price point are you thinking?",
                      ready_to_save: false,
                      facts: [{ kind: "goal", body: "Launch a paid AI workshop for designers this month" }],
                      intro_draft: null,
                    }),
                  },
                ],
              },
            ],
          }),
          { status: 200 },
        );
      }),
    );

    const turn2 = await asMember.action(api.communityOnboarding.sendMemberOnboardingChatTurn, {
      communityId: ids.communityId,
      messages: [
        { role: "assistant", text: "Hey Maya, welcome in. To start, what brought you here?" },
        { role: "user", text: "Just getting started" },
        { role: "assistant", text: "Got it, Maya — you're just getting started. What are you hoping to get off the ground first?" },
        { role: "user", text: "I want to launch a paid AI workshop for designers this month" },
      ],
    });

    expect(seenPayloads).toHaveLength(1);
    expect(JSON.stringify(seenPayloads[0])).toContain("DO NOT ask another question");
    expect(turn2.ready_to_save).toBe(true);
    expect(turn2.reply).not.toContain("?");
    expect(turn2.reply).toContain("paid AI workshop for designers");
    expect(turn2.facts).toEqual([
      {
        kind: "goal",
        label: "Goal",
        body: "Launch a paid AI workshop for designers this month",
      },
    ]);
    expect(turn2.intro_draft).toContain("Maya");
  });

  test("context-based onboarding auto-retires when context exists, never ambushes returning members with pop-ups, and frames returning zero-activity Free/Guide honestly", async () => {
    const now = Date.now();
    const dayAgo = now - 24 * 60 * 60_000;

    // 1) Free community: delayed first-time arrival with ONLY a join-time baseline
    //    presence row (no activeUntil) STILL gets the normal Day-0 welcome (no duplicate name).
    const tFree = convexTest(schema, modules);
    const freeIds = await seedCommunityFixture(tFree, "free");
    await tFree.run(async (ctx) => {
      await ctx.db.insert("communityPresence", {
        communityId: freeIds.communityId,
        userId: freeIds.memberId,
        lastSeenAt: dayAgo,
        createdAt: dayAgo,
        updatedAt: dayAgo,
      });
    });
    const freeMember = tFree.withIdentity({ subject: "member-free" });
    const delayedFirstVisit = await freeMember.query(
      api.communityOnboarding.getMemberOnboardingArrival,
      { communityId: freeIds.communityId },
    );
    expect(delayedFirstVisit.show).toBe(true);
    expect(delayedFirstVisit.mode).toBe("inline_welcome");
    expect(delayedFirstVisit.is_returning_member).toBe(false);
    expect(delayedFirstVisit.welcome_headline).toBe("Welcome to Club free");

    // 2) Free community: returning zero-activity member (already had a live visit >12h ago)
    //    gets an honest "Start here" heading instead of "Welcome to ...".
    await tFree.run(async (ctx) => {
      const row = await ctx.db
        .query("communityPresence")
        .withIndex("by_community_user", (q) =>
          q.eq("communityId", freeIds.communityId).eq("userId", freeIds.memberId),
        )
        .first();
      if (row) {
        await ctx.db.patch(row._id, { activeUntil: dayAgo + 90_000, firstLiveAt: dayAgo });
      }
    });
    const returningFree = await freeMember.query(
      api.communityOnboarding.getMemberOnboardingArrival,
      { communityId: freeIds.communityId },
    );
    expect(returningFree.show).toBe(true);
    expect(returningFree.mode).toBe("inline_welcome");
    expect(returningFree.is_returning_member).toBe(true);
    expect(returningFree.welcome_headline).toBe("Start here");

    // 3) Free community: the moment the member posts (or completes a lesson), inline welcome auto-retires!
    await tFree.run(async (ctx) => {
      const channel = await ctx.db
        .query("communityChannels")
        .withIndex("by_community_access_status_position", (q) =>
          q.eq("communityId", freeIds.communityId).eq("accessMode", "all_members").eq("status", "active"),
        )
        .first();
      await ctx.db.insert("communityInteractionRoots", {
        communityId: freeIds.communityId,
        channelId: channel!._id,
        actorType: "human",
        actorUserId: freeIds.memberId,
        kind: "discussion",
        status: "live",
        visibilityScope: "community",
        contentSummary: "Hey everyone!",
        replyCount: 0,
        reactionSummary: [],
        idempotencyKey: "ctx-retire-post",
        createdAt: now - 1_000,
        updatedAt: now - 1_000,
      });
    });
    const afterPostFree = await freeMember.query(
      api.communityOnboarding.getMemberOnboardingArrival,
      { communityId: freeIds.communityId },
    );
    expect(afterPostFree.show).toBe(false);
    expect(afterPostFree.mode).toBe("none");

    // 4) Chief of Staff: returning member with zero Guide context is NEVER ambushed with
    //    the pop-up — gets quiet skipped_prompt + honest "we haven't properly met yet" opener.
    const tCos = convexTest(schema, modules);
    const cosIds = await seedCommunityFixture(tCos, "chief_of_staff");
    await tCos.run(async (ctx) => {
      await ctx.db.insert("communityPresence", {
        communityId: cosIds.communityId,
        userId: cosIds.memberId,
        lastSeenAt: dayAgo,
        activeUntil: dayAgo + 90_000,
        createdAt: dayAgo,
        updatedAt: dayAgo,
      });
    });
    const cosMember = tCos.withIdentity({ subject: "member-chief_of_staff" });
    const returningCos = await cosMember.query(
      api.communityOnboarding.getMemberOnboardingArrival,
      { communityId: cosIds.communityId },
    );
    expect(returningCos.show).toBe(true);
    expect(returningCos.mode).toBe("skipped_prompt");
    expect(returningCos.is_returning_member).toBe(true);
    expect(returningCos.concierge_opening).toContain("we haven't properly met yet");
    expect(returningCos.concierge_opening).not.toContain("welcome in");

    // 5) Chief of Staff: once the Guide has real context (saved profile note), it retires completely!
    await tCos.run(async (ctx) => {
      await ctx.db.insert("memberFacts", {
        userId: cosIds.memberId,
        communityId: cosIds.communityId,
        kind: "goal",
        body: "Ship my first AI workflow this month",
        provenance: "stated_interview",
        confidence: 1,
        evidenceRefs: ["test"],
        stalenessScore: 0,
        consentState: "approved",
        createdByActorType: "member",
        createdByUserId: cosIds.memberId,
        version: 1,
        createdAt: now - 1_000,
        updatedAt: now - 1_000,
      });
    });
    const afterContextCos = await cosMember.query(
      api.communityOnboarding.getMemberOnboardingArrival,
      { communityId: cosIds.communityId },
    );
    expect(afterContextCos.show).toBe(false);
    expect(afterContextCos.mode).toBe("none");
  });

  test("a saved course opens and checks off only its own live lessons, then disappears if unpublished", async () => {
    const t = convexTest(schema, modules);
    const { communityId, moduleId, lessonId, ownerId } = await seedCommunityFixture(t, "chief_of_staff");
    const member = t.withIdentity({ subject: "member-chief_of_staff" });
    const plan = async () => (await member.query(api.communityOnboarding.getMemberOnboardingArrival, { communityId })).starting_plan_steps;
    const finish = (resourceId: string) => member.mutation(api.communityLessonProgress.setMyLessonDone, {
      communityId, resourceId, done: true,
    });
    const otherLesson = await t.run(async ctx => {
      const now = Date.now();
      const otherId = await ctx.db.insert("communityResourceModules", {
        communityId, name: "Another course", sortOrder: 1, status: "live",
        createdByUserId: ownerId, createdAt: now, updatedAt: now,
      });
      return ctx.db.insert("communityResources", {
        communityId, moduleId: otherId, title: "Elsewhere", role: "page", type: "note", status: "published",
        sortOrder: 0, pinned: false, bodyMd: "Another lesson", createdByUserId: ownerId, createdAt: now, updatedAt: now,
      });
    });
    await member.mutation(api.communityOnboarding.completeMemberConciergeOnboarding, {
      communityId, facts: [], postIntro: false,
      startingPlanSteps: [{ key: "course", kind: "course", title: "Start Quickstart", detail: "Day 1 Setup",
        targetKind: "knowledge", targetValue: moduleId }],
    });
    await finish(otherLesson);
    expect(await plan()).toMatchObject([{ target_value: moduleId, completed_at: null }]);
    await finish(lessonId);
    expect(await plan()).toMatchObject([{ target_value: moduleId, completed_at: expect.any(Number) }]);
    await t.run(async ctx => { await ctx.db.patch(moduleId, { status: "draft" }); });
    expect(await plan()).toEqual([]);
  });

  test("auto-checks starting plan boxes when the member posts in the target channel or completes a lesson", async () => {
    const t = convexTest(schema, modules);
    const ids = await seedCommunityFixture(t, "chief_of_staff");
    const asMember = t.withIdentity({ subject: "member-chief_of_staff" });

    // Complete onboarding without posting the intro yet -> both steps start unchecked.
    await asMember.mutation(api.communityOnboarding.completeMemberConciergeOnboarding, {
      communityId: ids.communityId,
      facts: [{ kind: "goal", body: "Ship my first product" }],
      startingPlanSteps: [
        {
          key: "course",
          kind: "course",
          title: "Start Quickstart",
          detail: "Lesson 1 of 1",
          targetKind: "knowledge",
        },
        {
          key: "intro",
          kind: "channel",
          title: "Say hello in #general",
          detail: "Introduce yourself",
          targetKind: "channel",
          targetValue: "general",
        },
      ],
      postIntro: false,
    });

    const before = await asMember.query(
      api.communityOnboarding.getMemberOnboardingArrival,
      { communityId: ids.communityId },
    );
    expect(before.mode).toBe("active_plan");
    expect(before.starting_plan_steps.find((s) => s.key === "course")?.completed_at).toBeNull();
    expect(before.starting_plan_steps.find((s) => s.key === "intro")?.completed_at).toBeNull();

    // Member says hello directly in #general -> "intro" step auto-checks without manual click!
    const generalChannelId = await t.run(async (ctx) => {
      const ch = await ctx.db
        .query("communityChannels")
        .withIndex("by_community_access_status_position", (q: any) =>
          q.eq("communityId", ids.communityId).eq("accessMode", "all_members").eq("status", "active"),
        )
        .first();
      return ch?._id;
    });
    const postTime = Date.now() - 5_000;
    await t.run(async (ctx) => {
      await ctx.db.insert("communityInteractionRoots", {
        communityId: ids.communityId,
        channelId: generalChannelId!,
        actorType: "human",
        actorUserId: ids.memberId,
        kind: "discussion",
        status: "live",
        visibilityScope: "community",
        contentSummary: "Hey everyone!",
        replyCount: 0,
        reactionSummary: [],
        idempotencyKey: "auto-check-hello-1",
        createdAt: postTime,
        updatedAt: postTime,
      } as any);
    });

    const afterHello = await asMember.query(
      api.communityOnboarding.getMemberOnboardingArrival,
      { communityId: ids.communityId },
    );
    expect(afterHello.starting_plan_steps.find((s) => s.key === "intro")?.completed_at).toBe(postTime);
    expect(afterHello.starting_plan_steps.find((s) => s.key === "course")?.completed_at).toBeNull();

    // Member completes a lesson -> "course" step auto-checks too!
    const lessonId = await t.run(async (ctx) => {
      const row = await ctx.db
        .query("communityResources")
        .withIndex("by_community_createdAt", (q: any) => q.eq("communityId", ids.communityId))
        .first();
      return row?._id;
    });
    const lessonDoneAt = Date.now() - 2_000;
    await t.run(async (ctx) => {
      await ctx.db.insert("communityLessonProgress", {
        communityId: ids.communityId,
        userId: ids.memberId,
        resourceId: lessonId!,
        completedAt: lessonDoneAt,
      });
    });

    const afterLesson = await asMember.query(
      api.communityOnboarding.getMemberOnboardingArrival,
      { communityId: ids.communityId },
    );
    expect(afterLesson.starting_plan_steps.find((s) => s.key === "intro")?.completed_at).toBe(postTime);
    expect(afterLesson.starting_plan_steps.find((s) => s.key === "course")?.completed_at).toBe(lessonDoneAt);
  });
});
