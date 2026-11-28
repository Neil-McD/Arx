import { convexTest } from "convex-test";
import { afterEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "./_generated/api";
import schema from "./schema";
import { activateCommunityMembershipCore } from "./communityMembershipLifecycle";
import { signStandardWebhook } from "./connectedApps";
import { recordCurrentPlatformLegalAcceptance } from "./legalAcceptances";
import { executePolynetCanonicalTool } from "./polynetCanonicalExecutor";
import {
  PRIVACY_AI_DATA_POLICY_DOCUMENT,
  TERMS_OF_SERVICE_DOCUMENT,
} from "../shared/legalDocuments";

const modules = import.meta.glob(["./**/*.ts", "!./**/*.test.ts"]);
const DAY_MS = 24 * 60 * 60_000;

afterEach(() => {
  vi.unstubAllGlobals();
});

async function seedUser(
  ctx: any,
  args: { handle: string; verified?: boolean; nowMs: number },
) {
  const id = await ctx.db.insert("users", {
    authSubject: `${args.handle}-subject`,
    displayName: args.handle,
    handle: args.handle,
    normalizedHandle: args.handle,
    email: `${args.handle}@example.com`,
    normalizedEmail: `${args.handle}@example.com`,
    ...(args.verified !== false ? { emailVerifiedAt: args.nowMs } : {}),
    createdAt: args.nowMs,
    updatedAt: args.nowMs,
  });
  await recordCurrentPlatformLegalAcceptance(ctx, {
    userId: id,
    termsVersion: TERMS_OF_SERVICE_DOCUMENT.version,
    privacyPolicyVersion: PRIVACY_AI_DATA_POLICY_DOCUMENT.version,
    source: "test",
    acceptedAt: args.nowMs,
  });
  return id;
}

function makeMcpCtx(t: ReturnType<typeof convexTest>, authSubject: string) {
  const authed = t.withIdentity({ subject: authSubject }) as any;
  return {
    runQuery: (ref: any, a: any) => authed.query(ref, a),
    runMutation: (ref: any, a: any) => authed.mutation(ref, a),
    runAction: (ref: any, a: any) => authed.action(ref, a),
  };
}

describe("Universal connected-app member outcome webhooks & MCP builder/attribution.json", () => {
  test("emits signed, deduplicated member.joined, member.activated, member.retained_30d, member.retained_90d, member.saved, and member.churned with attribution while preserving access.changed and app isolation", async () => {
    const t = convexTest(schema, modules);
    const nowMs = Date.UTC(2026, 10, 28, 12, 0, 0);
    const joinedAtMs = nowMs - 95 * DAY_MS;

    const ids = await t.run(async (ctx) => {
      const ownerId = await seedUser(ctx, { handle: "owner", nowMs: joinedAtMs });
      const memberId = await seedUser(ctx, { handle: "alice", nowMs: joinedAtMs });
      const unverifiedId = await seedUser(ctx, {
        handle: "unverified",
        verified: false,
        nowMs: joinedAtMs,
      });
      const communityId = await ctx.db.insert("communities", {
        ownerId,
        slug: "builders-guild",
        name: "Builders Guild",
        lifecycleStatus: "active",
        lifecycleGeneration: 0,
        visibility: "published",
        inferenceFundingPolicy: "managed_required",
        entryPolicy: "open",
        activeMemberCount: 0,
        createdAt: joinedAtMs - 10 * DAY_MS,
        updatedAt: joinedAtMs,
      } as any);
      const otherCommunityId = await ctx.db.insert("communities", {
        ownerId,
        slug: "other-guild",
        name: "Other Guild",
        lifecycleStatus: "active",
        lifecycleGeneration: 0,
        visibility: "published",
        inferenceFundingPolicy: "managed_required",
        entryPolicy: "open",
        activeMemberCount: 0,
        createdAt: joinedAtMs - 10 * DAY_MS,
        updatedAt: joinedAtMs,
      } as any);
      return { ownerId, memberId, unverifiedId, communityId, otherCommunityId };
    });

    const asOwner = t.withIdentity({ subject: "owner-subject" });
    const appA = await asOwner.mutation(api.connectedApps.registerConnectedApp, {
      communityId: ids.communityId,
      name: "Connected App A",
      webhookUrl: "https://app-a.example.com/webhooks/polynet",
    });
    const appB = await asOwner.mutation(api.connectedApps.registerConnectedApp, {
      communityId: ids.communityId,
      name: "Connected App B",
      webhookUrl: "https://app-b.example.com/webhooks/polynet",
    });
    const otherCommunityApp = await asOwner.mutation(api.connectedApps.registerConnectedApp, {
      communityId: ids.otherCommunityId,
      name: "Other Community App",
      webhookUrl: "https://other.example.com/webhooks/polynet",
    });

    // Link Alice's pairwise user ID for App A only (must NEVER leak to App B).
    const pairwiseAlice = "pusr_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    await t.run(async (ctx) => {
      await ctx.db.insert("connectedAppUserIdentities", {
        appId: appA.app_id,
        communityId: ids.communityId,
        pairwiseUserId: pairwiseAlice,
        userId: ids.memberId,
        createdAt: joinedAtMs,
        updatedAt: joinedAtMs,
      });
    });

    const sentRequests: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
    vi.stubGlobal("fetch", async (url: string, init: any) => {
      sentRequests.push({
        url: String(url),
        headers: init?.headers ?? {},
        body: String(init?.body ?? ""),
      });
      return new Response("ok", { status: 200 });
    });

    // 1. Member joins with DE + UTM attribution -> emits both access.changed (thin) and member.joined (rich).
    await t.run(async (ctx) => {
      await activateCommunityMembershipCore({
        ctx,
        communityId: ids.communityId,
        userId: ids.memberId,
        accessSource: "free_grant",
        activationReason: "public_join",
        nowMs: joinedAtMs,
        distributionAttribution: {
          anonymousId: "11111111-1111-4111-8111-111111111111",
          clickId: "22222222-2222-4222-8222-222222222222",
          utmSource: "youtube",
          utmCampaign: "launch",
        },
      });
      // Unverified user joins -> fails closed (no webhooks emitted).
      await activateCommunityMembershipCore({
        ctx,
        communityId: ids.communityId,
        userId: ids.unverifiedId,
        accessSource: "free_grant",
        activationReason: "public_join",
        nowMs: joinedAtMs,
      });
    });

    const deliveriesAfterJoin = await t.run((ctx) =>
      ctx.db.query("connectedAppDeliveries").collect(),
    );
    expect(deliveriesAfterJoin.filter((d) => d.appId === otherCommunityApp.app_id)).toHaveLength(0);
    expect(deliveriesAfterJoin.filter((d) => d.email === "unverified@example.com")).toHaveLength(0);

    const appAAccessDelivery = deliveriesAfterJoin.find(
      (d) => d.appId === appA.app_id && d.type === "access.changed",
    );
    const appAJoinedDelivery = deliveriesAfterJoin.find(
      (d) => d.appId === appA.app_id && d.type === "member.joined",
    );
    const appBJoinedDelivery = deliveriesAfterJoin.find(
      (d) => d.appId === appB.app_id && d.type === "member.joined",
    );
    expect(appAAccessDelivery).toBeTruthy();
    expect(appAJoinedDelivery).toBeTruthy();
    expect(appBJoinedDelivery).toBeTruthy();

    // Deliver App A's access.changed and member.joined, plus App B's member.joined.
    await t.action(internal.connectedApps.deliverConnectedAppWebhookInternal, {
      deliveryId: appAAccessDelivery!._id,
    });
    await t.action(internal.connectedApps.deliverConnectedAppWebhookInternal, {
      deliveryId: appAJoinedDelivery!._id,
    });
    await t.action(internal.connectedApps.deliverConnectedAppWebhookInternal, {
      deliveryId: appBJoinedDelivery!._id,
    });

    const appARequests = sentRequests.filter(
      (r) => r.url === "https://app-a.example.com/webhooks/polynet",
    );
    const appBRequests = sentRequests.filter(
      (r) => r.url === "https://app-b.example.com/webhooks/polynet",
    );
    expect(appARequests.length).toBeGreaterThanOrEqual(2);
    for (const req of appARequests) {
      const expectedSig = await signStandardWebhook(
        appA.webhook_signing_secret!,
        req.headers["webhook-id"]!,
        Number(req.headers["webhook-timestamp"]),
        req.body,
      );
      expect(req.headers["webhook-signature"]).toBe(expectedSig);
    }

    const parsedAccess = appARequests
      .map((r) => JSON.parse(r.body))
      .find((p) => p.type === "access.changed");
    expect(parsedAccess).toEqual({
      type: "access.changed",
      data: { email: "alice@example.com" },
      occurred_at: new Date(appAAccessDelivery!.createdAt).toISOString(),
    });

    const parsedJoinedA = appARequests
      .map((r) => JSON.parse(r.body))
      .find((p) => p.type === "member.joined");
    expect(parsedJoinedA.data).toMatchObject({
      community_slug: "builders-guild",
      email: "alice@example.com",
      user_id: pairwiseAlice,
      attribution: {
        source: "distribution_engineer",
        source_label: "Distribution Engineer",
        anonymous_id: "11111111-1111-4111-8111-111111111111",
        click_id: "22222222-2222-4222-8222-222222222222",
        utm_source: "youtube",
        utm_campaign: "launch",
      },
      outcome: {
        access_source: "free_grant",
        reason: "public_join",
        activation_sequence: 1,
        rejoined: false,
      },
    });

    // Pairwise user_id from App A NEVER leaks to App B.
    const parsedJoinedB = appBRequests
      .map((r) => JSON.parse(r.body))
      .find((p) => p.type === "member.joined");
    expect(parsedJoinedB.data.user_id).toBeUndefined();

    // 2. Member hits first milestone -> emits member.activated ONCE per app; second milestone does NOT duplicate.
    await t.mutation(internal.communityMemberJourney.recordConnectedAppMilestoneInternal, {
      appId: appA.app_id,
      communityId: ids.communityId,
      pairwiseUserId: pairwiseAlice,
      milestone: "launched_campaign",
      label: "Launched first campaign",
      idempotencyKey: "m1",
    });
    await t.mutation(internal.communityMemberJourney.recordConnectedAppMilestoneInternal, {
      appId: appA.app_id,
      communityId: ids.communityId,
      pairwiseUserId: pairwiseAlice,
      milestone: "booked_call",
      label: "Booked first call",
      idempotencyKey: "m2",
    });

    const appAActivated = (
      await t.run((ctx) => ctx.db.query("connectedAppDeliveries").collect())
    ).filter((d) => d.appId === appA.app_id && d.type === "member.activated");
    expect(appAActivated).toHaveLength(1);
    expect(JSON.parse(appAActivated[0]!.payloadJson!).data.outcome).toMatchObject({
      signal: "milestone",
      milestone_key: "launched_campaign",
    });

    // 3. Seed a Chief of Staff verified save (at-risk check-in -> activity -> Stripe paid renewal)
    //    and run the 6h outcome sweep twice -> emits retained_30d, retained_90d, and saved ONCE per app.
    const sentCoachAt = nowMs - 20 * DAY_MS;
    const reengagedAt = nowMs - 15 * DAY_MS;
    const renewedAt = nowMs - 5 * DAY_MS;
    await t.run(async (ctx) => {
      const membership = await ctx.db
        .query("communityMemberships")
        .withIndex("by_community_user", (q) =>
          q.eq("communityId", ids.communityId).eq("userId", ids.memberId),
        )
        .unique();
      const pricePointId = await ctx.db.insert("communityPricePoints", {
        communityId: ids.communityId,
        name: "Pro Monthly",
        amountBaseUnits: 9900,
        currency: "USD",
        currencyDecimals: 2,
        billingPeriod: "monthly",
        isCurrent: true,
        createdAt: joinedAtMs,
        updatedAt: joinedAtMs,
      } as any);
      await ctx.db.insert("communitySubscriptions", {
        communityId: ids.communityId,
        userId: ids.memberId,
        membershipId: membership!._id,
        pricePointId,
        source: "stripe",
        status: "active",
        currentPeriodStartAt: renewedAt,
        currentPeriodEndAt: renewedAt + 30 * DAY_MS,
        cancelAtPeriodEnd: false,
        createdAt: joinedAtMs,
        updatedAt: renewedAt,
      } as any);
      await ctx.db.insert("communityMemberCoachDrafts", {
        communityId: ids.communityId,
        memberUserId: ids.memberId,
        reason: "quiet_member",
        dedupeKey: "quiet_member:alice:1",
        signalSummary: "Quiet for 14 days",
        status: "sent",
        sentText: "Checking in on your campaign!",
        sentAt: sentCoachAt,
        createdAt: sentCoachAt,
        updatedAt: sentCoachAt,
      } as any);
      await ctx.db.insert("communityPresence", {
        communityId: ids.communityId,
        userId: ids.memberId,
        lastSeenAt: reengagedAt,
        createdAt: joinedAtMs,
        updatedAt: reengagedAt,
      } as any);
    });

    const orchestrator = await t.mutation(
      internal.connectedAppOutcomes.sweepConnectedAppMemberOutcomesInternal,
      { nowMs },
    );
    expect(orchestrator.communitiesScheduled).toBe(2);

    const firstSweep = await t.mutation(
      internal.connectedAppOutcomes.sweepCommunityMemberOutcomesBatchInternal,
      { communityId: ids.communityId, nowMs },
    );
    expect(firstSweep.membersProcessed).toBe(2); // alice + unverified (unverified fails closed inside notify)
    expect(firstSweep.enqueued).toBe(6); // 3 outcomes (retained_30d, retained_90d, saved) x 2 apps

    const secondSweep = await t.mutation(
      internal.connectedAppOutcomes.sweepCommunityMemberOutcomesBatchInternal,
      { communityId: ids.communityId, nowMs },
    );
    expect(secondSweep.enqueued).toBe(0);

    // Next monthly Stripe renewal (30 days later) for the SAME at-risk check-in must NOT fire a duplicate member.saved.
    await t.run(async (ctx) => {
      const sub = await ctx.db.query("communitySubscriptions").first();
      await ctx.db.patch(sub!._id, {
        currentPeriodStartAt: renewedAt + 30 * DAY_MS,
        currentPeriodEndAt: renewedAt + 60 * DAY_MS,
        updatedAt: renewedAt + 30 * DAY_MS,
      });
    });
    const nextRenewalSweep = await t.mutation(
      internal.connectedAppOutcomes.sweepCommunityMemberOutcomesBatchInternal,
      { communityId: ids.communityId, nowMs: nowMs + 30 * DAY_MS },
    );
    expect(nextRenewalSweep.enqueued).toBe(0);

    const appADeliveries = (
      await t.run((ctx) => ctx.db.query("connectedAppDeliveries").collect())
    ).filter((d) => d.appId === appA.app_id);
    const byType = (type: string) => appADeliveries.filter((d) => d.type === type);
    expect(byType("member.activated")).toHaveLength(1);
    expect(byType("member.retained_30d")).toHaveLength(1);
    expect(byType("member.retained_90d")).toHaveLength(1);
    expect(byType("member.saved")).toHaveLength(1);

    const savedPayload = JSON.parse(byType("member.saved")[0]!.payloadJson!);
    expect(savedPayload.data.outcome).toMatchObject({
      saved_mrr_base_units: 9900,
      currency: "USD",
      verified_at: new Date(renewedAt).toISOString(),
    });

    // 4. Member leaves -> emits member.churned once per app.
    await t.withIdentity({ subject: "alice-subject" }).mutation(
      api.communityAdmin.leaveCommunity,
      { communityId: ids.communityId },
    );
    const appAChurned = (
      await t.run((ctx) => ctx.db.query("connectedAppDeliveries").collect())
    ).filter((d) => d.appId === appA.app_id && d.type === "member.churned");
    expect(appAChurned).toHaveLength(1);
    expect(JSON.parse(appAChurned[0]!.payloadJson!).data.outcome).toMatchObject({
      reason: "left",
      activation_sequence: 1,
    });
  });

  test("handles legacy rejoin sequence increment, cycle-2 post activation without cycle-1 bleed, blocked-member fail-closed, and earliest-signal matching", async () => {
    const t = convexTest(schema, modules);
    const nowMs = Date.UTC(2026, 10, 28, 12, 0, 0);
    const cycle1Start = nowMs - 40 * DAY_MS;
    const cycle2Start = nowMs - 5 * DAY_MS;

    const ids = await t.run(async (ctx) => {
      const ownerId = await seedUser(ctx, { handle: "owner3", nowMs: cycle1Start });
      const memberId = await seedUser(ctx, { handle: "bob", nowMs: cycle1Start });
      const blockedId = await seedUser(ctx, { handle: "blocked", nowMs: cycle1Start });
      const communityId = await ctx.db.insert("communities", {
        ownerId,
        slug: "rejoin-guild",
        name: "Rejoin Guild",
        lifecycleStatus: "active",
        lifecycleGeneration: 0,
        visibility: "published",
        inferenceFundingPolicy: "managed_required",
        entryPolicy: "open",
        activeMemberCount: 2,
        createdAt: cycle1Start - 10 * DAY_MS,
        updatedAt: cycle1Start,
      } as any);
      const channelId = await ctx.db.insert("communityChannels", {
        communityId,
        slug: "general",
        name: "General",
        accessMode: "all_members",
        postingPolicy: "members",
        status: "active",
        position: 0,
        createdAt: cycle1Start,
        updatedAt: cycle1Start,
      } as any);
      // Legacy membership (activationSequence omitted) that left after cycle 1.
      await ctx.db.insert("communityMemberships", {
        communityId,
        userId: memberId,
        role: "member",
        accessSource: "free_grant",
        state: "left",
        activatedAt: cycle1Start,
        revokedAt: cycle1Start + 10 * DAY_MS,
        revokedReason: "left_by_member",
        createdAt: cycle1Start,
        updatedAt: cycle1Start + 10 * DAY_MS,
      } as any);
      // Cycle-1 post (must NOT trigger cycle-2 activation).
      await ctx.db.insert("communityInteractionRoots", {
        communityId,
        channelId,
        actorType: "human",
        actorUserId: memberId,
        kind: "discussion",
        status: "live",
        visibilityScope: "community",
        contentSummary: "Cycle 1 post",
        replyCount: 0,
        reactionSummary: [],
        idempotencyKey: "post-cycle-1",
        createdAt: cycle1Start + DAY_MS,
        updatedAt: cycle1Start + DAY_MS,
      } as any);
      // Blocked member (active row + active block) must NEVER emit positive outcomes.
      await ctx.db.insert("communityMemberships", {
        communityId,
        userId: blockedId,
        role: "member",
        accessSource: "free_grant",
        state: "active",
        activationSequence: 1,
        activatedAt: cycle1Start,
        createdAt: cycle1Start,
        updatedAt: cycle1Start,
      } as any);
      await ctx.db.insert("communityBlocks", {
        communityId,
        userId: blockedId,
        createdByUserId: ownerId,
        reason: "spam",
        createdAt: cycle1Start + DAY_MS,
        updatedAt: cycle1Start + DAY_MS,
      } as any);
      return { ownerId, memberId, blockedId, communityId, channelId };
    });

    const app = await t
      .withIdentity({ subject: "owner3-subject" })
      .mutation(api.connectedApps.registerConnectedApp, {
        communityId: ids.communityId,
        name: "Rejoin App",
        webhookUrl: "https://rejoin.example.com/webhooks/polynet",
      });

    // Legacy member rejoins -> activationSequence MUST become 2 (never collide on 1).
    const rejoined = await t.run(async (ctx) =>
      activateCommunityMembershipCore({
        ctx,
        communityId: ids.communityId,
        userId: ids.memberId,
        accessSource: "free_grant",
        activationReason: "public_join",
        nowMs: cycle2Start,
      }),
    );
    expect(rejoined.membership.activationSequence).toBe(2);

    // Before posting in cycle 2, sweep must NOT activate Bob from his cycle-1 post and must skip blocked user.
    const beforeCycle2Post = await t.mutation(
      internal.connectedAppOutcomes.sweepCommunityMemberOutcomesBatchInternal,
      { communityId: ids.communityId, nowMs },
    );
    expect(beforeCycle2Post.enqueued).toBe(0);

    // Bob posts on Day 1 of cycle 2 AND completes a milestone on Day 3 -> earliest signal MUST be first_post.
    const postAt = cycle2Start + DAY_MS;
    const milestoneAt = cycle2Start + 3 * DAY_MS;
    await t.run(async (ctx) => {
      await ctx.db.insert("communityInteractionRoots", {
        communityId: ids.communityId,
        channelId: ids.channelId,
        actorType: "human",
        actorUserId: ids.memberId,
        kind: "discussion",
        status: "live",
        visibilityScope: "community",
        contentSummary: "Cycle 2 post",
        replyCount: 0,
        reactionSummary: [],
        idempotencyKey: "post-cycle-2",
        createdAt: postAt,
        updatedAt: postAt,
      } as any);
      await ctx.db.insert("communityMemberJourneyCards", {
        communityId: ids.communityId,
        userId: ids.memberId,
        stageKey: "getting_started",
        completedMilestones: [{ key: "step_1", completedAt: milestoneAt, source: "app" }],
        updatedByUserId: ids.ownerId,
        createdAt: milestoneAt,
        updatedAt: milestoneAt,
      } as any);
    });

    const afterCycle2Post = await t.mutation(
      internal.connectedAppOutcomes.sweepCommunityMemberOutcomesBatchInternal,
      { communityId: ids.communityId, nowMs },
    );
    expect(afterCycle2Post.enqueued).toBe(1);

    const activated = (
      await t.run((ctx) => ctx.db.query("connectedAppDeliveries").collect())
    ).filter((d) => d.appId === app.app_id && d.type === "member.activated");
    expect(activated).toHaveLength(1);
    expect(activated[0]!.dedupeKey).toBe(`member.activated:${String(ids.memberId)}:2`);
    const payload = JSON.parse(activated[0]!.payloadJson!);
    expect(payload.occurred_at).toBe(new Date(postAt).toISOString());
    expect(payload.data.outcome).toMatchObject({
      signal: "first_post",
      days_to_activate: 1,
      activation_sequence: 2,
    });
  });

  test("Official Polynet MCP builder/attribution.json is readable by owner and admin, and fails closed for members, moderators, and public community agent", async () => {
    const t = convexTest(schema, modules);
    const nowMs = Date.UTC(2026, 10, 28, 12, 0, 0);

    const ids = await t.run(async (ctx) => {
      const ownerId = await seedUser(ctx, { handle: "owner2", nowMs });
      const adminId = await seedUser(ctx, { handle: "admin2", nowMs });
      const modId = await seedUser(ctx, { handle: "mod2", nowMs });
      const memberId = await seedUser(ctx, { handle: "member2", nowMs });
      const communityId = await ctx.db.insert("communities", {
        ownerId,
        slug: "mcp-guild",
        name: "MCP Guild",
        lifecycleStatus: "active",
        lifecycleGeneration: 0,
        visibility: "published",
        inferenceFundingPolicy: "managed_required",
        entryPolicy: "open",
        activeMemberCount: 3,
        createdAt: nowMs - 40 * DAY_MS,
        updatedAt: nowMs,
      } as any);
      await ctx.db.insert("communityMemberships", {
        communityId,
        userId: adminId,
        role: "admin",
        accessSource: "manual_grant",
        state: "active",
        activationSequence: 1,
        activatedAt: nowMs - 30 * DAY_MS,
        createdAt: nowMs - 30 * DAY_MS,
        updatedAt: nowMs - 30 * DAY_MS,
      } as any);
      await ctx.db.insert("communityMemberships", {
        communityId,
        userId: modId,
        role: "moderator",
        accessSource: "manual_grant",
        state: "active",
        activationSequence: 1,
        activatedAt: nowMs - 20 * DAY_MS,
        createdAt: nowMs - 20 * DAY_MS,
        updatedAt: nowMs - 20 * DAY_MS,
      } as any);
      await ctx.db.insert("communityMemberships", {
        communityId,
        userId: memberId,
        role: "member",
        accessSource: "free_grant",
        state: "active",
        activationSequence: 1,
        activatedAt: nowMs - 10 * DAY_MS,
        attributionUtmSource: "partner_podcast",
        attributionUtmCampaign: "fall",
        createdAt: nowMs - 10 * DAY_MS,
        updatedAt: nowMs - 10 * DAY_MS,
      } as any);
      return { ownerId, adminId, modId, memberId, communityId };
    });

    const attrPath = "/communities/mcp-guild/builder/attribution.json";
    const builderDirPath = "/communities/mcp-guild/builder/";

    // Owner and Admin can list and read builder/attribution.json via canonical MCP executor.
    for (const [label, userId, authSubject] of [
      ["owner", ids.ownerId, "owner2-subject"],
      ["admin", ids.adminId, "admin2-subject"],
    ] as const) {
      const listed = await executePolynetCanonicalTool({
        ctx: makeMcpCtx(t, authSubject),
        authSubject,
        userId: String(userId),
        principalKind: "external_mcp",
        evidenceSurface: "external_mcp",
        toolName: "polynet_list",
        input: { path: builderDirPath },
      });
      expect(listed.ok, `${label} list builder/`).toBe(true);
      const paths = ((listed as any).value?.entries ?? []).map((e: any) => e.path);
      expect(paths).toContain(attrPath);

      const read = await executePolynetCanonicalTool({
        ctx: makeMcpCtx(t, authSubject),
        authSubject,
        userId: String(userId),
        principalKind: "external_mcp",
        evidenceSurface: "external_mcp",
        toolName: "polynet_read",
        input: { path: attrPath },
      });
      expect(read.ok, `${label} read builder/attribution.json`).toBe(true);
      const doc = JSON.parse((read as any).value.body);
      expect(doc.window).toBe("90d");
      expect(doc.webhook_outcomes.events).toContain("member.retained_30d");
      expect(Array.isArray(doc.by_source)).toBe(true);
      expect(doc.by_source.some((row: any) => row.source === "utm:partner_podcast")).toBe(true);
    }

    // Member, Moderator, and public community agent ALL fail closed on builder/attribution.json.
    for (const attempt of [
      { label: "member_mcp", userId: ids.memberId, authSubject: "member2-subject", principalKind: "external_mcp" as const, evidenceSurface: "external_mcp" as const },
      { label: "mod_mcp", userId: ids.modId, authSubject: "mod2-subject", principalKind: "external_mcp" as const, evidenceSurface: "external_mcp" as const },
      { label: "public_agent", userId: ids.ownerId, authSubject: "owner2-subject", principalKind: "community_agent" as const, evidenceSurface: "community_concierge" as const, mountedCommunityId: String(ids.communityId) },
    ]) {
      const read = await executePolynetCanonicalTool({
        ctx: makeMcpCtx(t, attempt.authSubject),
        authSubject: attempt.authSubject,
        userId: String(attempt.userId),
        principalKind: attempt.principalKind,
        evidenceSurface: attempt.evidenceSurface,
        ...(attempt.mountedCommunityId ? { mountedCommunityId: attempt.mountedCommunityId } : {}),
        toolName: "polynet_read",
        input: { path: attrPath },
      });
      expect(read.ok, `${attempt.label} must fail closed on builder/attribution.json`).toBe(false);
    }

    for (const [userId] of [[ids.memberId], [ids.modId]] as const) {
      await expect(
        t.query(internal.communityRetentionAnalytics.readCommunityAttributionForTrustedManagerInternal, {
          userId,
          communityId: ids.communityId,
        }),
      ).rejects.toThrow();
    }

    // Moderator listing builder/ sees ONLY join-requests/, never builder/attribution.json.
    const modList = await executePolynetCanonicalTool({
      ctx: makeMcpCtx(t, "mod2-subject"),
      authSubject: "mod2-subject",
      userId: String(ids.modId),
      principalKind: "external_mcp",
      evidenceSurface: "external_mcp",
      toolName: "polynet_list",
      input: { path: builderDirPath },
    });
    expect(modList.ok).toBe(true);
    const modPaths = ((modList as any).value?.entries ?? []).map((e: any) => e.path);
    expect(modPaths).toEqual(["/communities/mcp-guild/builder/join-requests/"]);
  });
});
