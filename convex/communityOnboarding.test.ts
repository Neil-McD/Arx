import { convexTest } from "convex-test";
import { describe, expect, test } from "vitest";
import { api } from "./_generated/api";
import schema from "./schema";
import {
  buildDefaultWelcomeNote,
  MAX_ONBOARDING_WELCOME_NOTE_LENGTH,
  normalizeOnboardingWelcomeNote,
  normalizeSafeConnectedAppUrl,
} from "../shared/communityOnboarding";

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
      onboardingCompletedAt: nowMs - 5_000,
      createdAt: nowMs - 5_000,
      updatedAt: nowMs - 5_000,
    });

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

    await ctx.db.insert("communityChannels", {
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

    await ctx.db.insert("communityChannels", {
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

    await ctx.db.insert("communityResources", {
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

    return { ownerId, memberId, adminId, outsiderId, communityId, membershipId };
  });
}

describe("communityOnboarding Slice 1", () => {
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
    expect(freeArrival.welcome_headline).toBe("Welcome to Club free, Maya");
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
});
