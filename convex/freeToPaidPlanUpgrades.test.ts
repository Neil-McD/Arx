import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import schema from "./schema";
import { api, internal } from "./_generated/api";
import { grantCommunityCheckout } from "./billingCore";
import { resolveMemberGrants } from "./communityTiers";

const { createCheckoutMock, createCustomerMock, createPriceMock, createProductMock } = vi.hoisted(() => ({
  createCheckoutMock: vi.fn(),
  createCustomerMock: vi.fn(),
  createPriceMock: vi.fn(),
  createProductMock: vi.fn(),
}));

vi.mock("./stripeCore", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./stripeCore")>();
  return {
    ...actual,
    getStripeClient: () =>
      ({
        checkout: {
          sessions: {
            create: createCheckoutMock,
          },
        },
        customers: {
          create: createCustomerMock,
        },
        prices: {
          create: createPriceMock,
        },
        products: {
          create: createProductMock,
        },
      }) as any,
  };
});

const modules = import.meta.glob(["./**/*.ts", "!./**/*.test.ts"]);
const NOW = Date.UTC(2026, 10, 28, 13, 0, 0);

async function seedUser(ctx: any, subject: string, email: string) {
  return await ctx.db.insert("users", {
    authSubject: subject,
    email,
    normalizedEmail: email,
    emailVerifiedAt: NOW,
    displayName: subject,
    createdAt: NOW,
    updatedAt: NOW,
  });
}

async function seedReadyConnect(ctx: any, userId: any, stripeAccountId: string) {
  return await ctx.db.insert("userStripeConnectAccounts", {
    userId,
    stripeAccountId,
    accountType: "standard",
    country: "US",
    transfersEnabled: true,
    status: "ready",
    detailsSubmitted: true,
    chargesEnabled: true,
    payoutsEnabled: true,
    requirementsCurrentlyDue: [],
    requirementsEventuallyDue: [],
    createdAt: NOW,
    updatedAt: NOW,
  });
}

describe("Free communities & free-member upgrades to paid plans + Analytics external app MRR", () => {
  beforeEach(() => {
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_live_test_placeholder_key");
    vi.stubEnv("STRIPE_CONNECT_WEBHOOK_SECRET", "whsec_connect_test");
    vi.stubEnv("PUBLIC_APP_URL", "https://www.polynet.ai");
    createCheckoutMock.mockReset();
    createCustomerMock.mockReset();
    createPriceMock.mockReset();
    createProductMock.mockReset();
    createCustomerMock.mockResolvedValue({ id: "cus_member_1" });
    createProductMock.mockResolvedValue({ id: "prod_pro_1" });
    createPriceMock.mockResolvedValue({ id: "price_pro_1" });
    createCheckoutMock.mockResolvedValue({
      id: "cs_live_upgrade_1",
      url: "https://checkout.stripe.com/c/pay/cs_live_upgrade_1",
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("lets a free community sell paid tiers, upgrades an existing free member in place, blocks double-billing, and drops cleanly back to free on cancel", async () => {
    const t = convexTest(schema, modules);
    const ids = await t.run(async (ctx) => {
      const founder = await seedUser(ctx, "founder_free_tiers", "founder@example.com");
      const member = await seedUser(ctx, "member_free_1", "member@example.com");
      await seedReadyConnect(ctx, founder, "acct_founder_free_1");
      const communityId = await ctx.db.insert("communities", {
        ownerId: founder,
        slug: "free-builders",
        name: "Free Builders",
        visibility: "published",
        entryPolicy: "open",
        inferenceFundingPolicy: "managed_required",
        activeMemberCount: 2,
        createdAt: NOW,
        updatedAt: NOW,
      });
      const podChannelId = await ctx.db.insert("communityChannels", {
        communityId,
        slug: "vip-pod",
        name: "VIP Pod",
        accessMode: "restricted",
        postingPolicy: "members",
        status: "active",
        position: 1,
        createdAt: NOW,
        updatedAt: NOW,
      });
      await ctx.db.insert("communityPods", {
        communityId,
        channelId: podChannelId,
        purpose: "Pro members room",
        visibility: "listed",
        createdAt: NOW,
        updatedAt: NOW,
      });
      await ctx.db.insert("communityTiers", {
        communityId,
        key: "pro",
        name: "Pro",
        rank: 1,
        grants: ["pro:access"],
        podChannelIds: [podChannelId],
        createdAt: NOW,
        updatedAt: NOW,
      });
      const proPriceId = await ctx.db.insert("communityPricePoints", {
        communityId,
        billingPeriod: "monthly",
        name: "Pro",
        amountBaseUnits: 4900,
        currency: "usd",
        currencyDecimals: 2,
        tierKey: "pro",
        isCurrent: true,
        providerAccountId: "acct_founder_free_1",
        providerPriceId: "price_pro_existing_1",
        createdAt: NOW,
        updatedAt: NOW,
      });
      // Existing active free member!
      const membershipId = await ctx.db.insert("communityMemberships", {
        communityId,
        userId: member,
        role: "member",
        accessSource: "free_grant",
        state: "active",
        activationSequence: 1,
        activatedAt: NOW,
        createdAt: NOW,
        updatedAt: NOW,
      });
      return { founder, member, communityId, podChannelId, proPriceId, membershipId };
    });

    const asMember = t.withIdentity({ subject: "member_free_1" });

    // 1. Public landing page keeps front door free ("join"), while exposing the Pro tier for direct upgrade links.
    const landing = (await asMember.query(api.communityLanding.getCommunityLandingPage, {
      communitySlug: "free-builders",
      authSubject: "member_free_1",
    })) as any;
    expect(landing.ok).toBe(true);
    expect(landing.gate).toBe("join");
    expect(landing.viewer).toMatchObject({ state: "member", has_paid_subscription: false });
    expect(landing.plans.some((p: any) => p.plan === "pro")).toBe(true);

    // 2. Inside the community: My Plan and locked Pod both allow upgrading directly!
    const myPlan = await asMember.query(api.communityPlanChange.getMyCommunityPlan, {
      authSubject: "member_free_1",
      communityId: ids.communityId,
    });
    expect(myPlan).toMatchObject({
      member: true,
      can_change: false,
      can_upgrade: true,
      community_slug: "free-builders",
    });

    const podPage = (await asMember.query(api.communityPods.getPodPage, {
      authSubject: "member_free_1",
      communityId: ids.communityId,
      podSlug: "vip-pod",
    })) as any;
    expect(podPage).toMatchObject({
      kind: "outside",
      can_switch_plan: false,
      can_upgrade_plan: true,
      community_slug: "free-builders",
    });

    // 3. Existing free member starts direct Pro checkout -> succeeds (NO "already_member" error!).
    const started = await asMember.action(api.communityLanding.startCommunityLandingCheckout, {
      communitySlug: "free-builders",
      billingPeriod: "monthly",
      plan: "pro",
      authSubject: "member_free_1",
    });
    expect(started.checkout_url).toBe("https://checkout.stripe.com/c/pay/cs_live_upgrade_1");

    // 4. Stripe confirms checkout -> grantCommunityCheckout upgrades membership in place + creates subscription.
    await t.run(async (ctx) => {
      const session = await ctx.db
        .query("checkoutSessions")
        .withIndex("by_sessionId", (q) => q.eq("sessionId", started.session_id))
        .first();
      expect(session).toBeTruthy();
      await ctx.db.patch(session!._id, {
        status: "complete",
        providerSubscriptionId: "sub_free_to_pro_1",
        providerCustomerId: "cus_member_1",
        communitySubscriptionStatus: "active",
        currentPeriodStartAt: NOW,
        currentPeriodEndAt: NOW + 30 * 86_400_000,
        updatedAt: NOW + 1000,
      });
      await grantCommunityCheckout({
        ctx,
        checkoutSession: await ctx.db.get(session!._id),
        nowMs: NOW + 1000,
      });
    });

    // Member now holds Pro tier, pro:access grant, and VIP Pod access!
    const grantsAfterUpgrade = await t.run((ctx) => resolveMemberGrants(ctx, ids.communityId, ids.member));
    expect(grantsAfterUpgrade.allowed).toBe(true);
    expect(grantsAfterUpgrade.tier?.key).toBe("pro");
    expect(grantsAfterUpgrade.grants).toContain("pro:access");
    expect(grantsAfterUpgrade.grants).toContain("pod:vip-pod");

    // 5. Already-paying Pro member is blocked from starting a second Stripe checkout (no double-billing!).
    await expect(
      asMember.action(api.communityLanding.startCommunityLandingCheckout, {
        communitySlug: "free-builders",
        billingPeriod: "monthly",
        plan: "pro",
        authSubject: "member_free_1",
      }),
    ).rejects.toThrow("already_member");

    // 6. Canceling Pro later drops member cleanly back to FREE membership (stays in community, loses Pro grants & pod).
    await t.mutation(internal.communityCommerce.syncCommunitySubscriptionLifecycleInternal, {
      communityId: ids.communityId,
      userId: ids.member,
      source: "stripe",
      status: "ended",
      providerAccountId: "acct_founder_free_1",
      providerSubscriptionId: "sub_free_to_pro_1",
      isTerminalCancellation: true,
      nowMs: NOW + 60_000,
    });

    const membershipAfterCancel = await t.run((ctx) => ctx.db.get(ids.membershipId));
    expect(membershipAfterCancel?.state).toBe("active");
    expect(membershipAfterCancel?.accessSource).toBe("free_grant");
    expect(membershipAfterCancel?.pricePointId).toBeUndefined();

    const grantsAfterCancel = await t.run((ctx) => resolveMemberGrants(ctx, ids.communityId, ids.member));
    expect(grantsAfterCancel.allowed).toBe(true);
    expect(grantsAfterCancel.tier?.key).toBe("member");
    expect(grantsAfterCancel.grants).not.toContain("pro:access");
    expect(grantsAfterCancel.grants).not.toContain("pod:vip-pod");
  });

  it("blocks unapproved strangers from bypassing an approval community via tier checkout, while allowing approved members to upgrade", async () => {
    const t = convexTest(schema, modules);
    const ids = await t.run(async (ctx) => {
      const founder = await seedUser(ctx, "founder_approval", "founder-app@example.com");
      const stranger = await seedUser(ctx, "stranger_1", "stranger@example.com");
      const approved = await seedUser(ctx, "approved_1", "approved@example.com");
      const externalBuyer = await seedUser(ctx, "external_buyer_1", "external@example.com");
      await seedReadyConnect(ctx, founder, "acct_founder_app_1");
      const communityId = await ctx.db.insert("communities", {
        ownerId: founder,
        slug: "approved-only",
        name: "Approved Only",
        visibility: "published",
        entryPolicy: "approval",
        inferenceFundingPolicy: "managed_required",
        activeMemberCount: 3,
        createdAt: NOW,
        updatedAt: NOW,
      });
      await ctx.db.insert("communityTiers", {
        communityId,
        key: "pro",
        name: "Pro",
        rank: 1,
        grants: ["pro:access"],
        createdAt: NOW,
        updatedAt: NOW,
      });
      await ctx.db.insert("communityPricePoints", {
        communityId,
        billingPeriod: "monthly",
        name: "Pro",
        amountBaseUnits: 4900,
        currency: "usd",
        currencyDecimals: 2,
        tierKey: "pro",
        isCurrent: true,
        providerAccountId: "acct_founder_app_1",
        providerPriceId: "price_app_pro_1",
        createdAt: NOW,
        updatedAt: NOW,
      });
      await ctx.db.insert("communityMemberships", {
        communityId,
        userId: approved,
        role: "member",
        accessSource: "manual_grant",
        state: "active",
        activationSequence: 1,
        activatedAt: NOW,
        createdAt: NOW,
        updatedAt: NOW,
      });
      await ctx.db.insert("communityMemberships", {
        communityId,
        userId: externalBuyer,
        role: "member",
        accessSource: "app_grant",
        state: "active",
        activationSequence: 1,
        activatedAt: NOW,
        createdAt: NOW,
        updatedAt: NOW,
      });
      return { communityId, stranger, approved, externalBuyer };
    });

    const asStranger = t.withIdentity({ subject: "stranger_1" });
    const asApproved = t.withIdentity({ subject: "approved_1" });
    const asExternal = t.withIdentity({ subject: "external_buyer_1" });

    // Stranger cannot see paid tier on approval landing page or bypass via checkout!
    const strangerLanding = (await asStranger.query(api.communityLanding.getCommunityLandingPage, {
      communitySlug: "approved-only",
      authSubject: "stranger_1",
    })) as any;
    expect(strangerLanding.plans).toEqual([]);
    await expect(
      asStranger.action(api.communityLanding.startCommunityLandingCheckout, {
        communitySlug: "approved-only",
        billingPeriod: "monthly",
        plan: "pro",
        authSubject: "stranger_1",
      }),
    ).rejects.toThrow("approval_required");

    // Approved member CAN see Pro and start checkout!
    const approvedLanding = (await asApproved.query(api.communityLanding.getCommunityLandingPage, {
      communitySlug: "approved-only",
      authSubject: "approved_1",
    })) as any;
    expect(approvedLanding.plans.some((p: any) => p.plan === "pro")).toBe(true);
    const started = await asApproved.action(api.communityLanding.startCommunityLandingCheckout, {
      communitySlug: "approved-only",
      billingPeriod: "monthly",
      plan: "pro",
      authSubject: "approved_1",
    });
    expect(started.checkout_url).toBe("https://checkout.stripe.com/c/pay/cs_live_upgrade_1");

    // Outside-app subscriber (app_grant) does NOT get duplicate upgrade prompt inside Settings.
    const externalPlan = await asExternal.query(api.communityPlanChange.getMyCommunityPlan, {
      authSubject: "external_buyer_1",
      communityId: ids.communityId,
    });
    expect(externalPlan.can_upgrade).toBe(false);
  });

  it("reports recurring outside-app monthly revenue separately on Analytics summary without mixing it into Polynet MRR", async () => {
    const t = convexTest(schema, modules);
    const ids = await t.run(async (ctx) => {
      const founder = await seedUser(ctx, "founder_analytics", "founder-a@example.com");
      const m1 = await seedUser(ctx, "m_monthly", "m1@example.com");
      const m2 = await seedUser(ctx, "m_annual", "m2@example.com");
      const m3 = await seedUser(ctx, "m_onetime", "m3@example.com");
      const communityId = await ctx.db.insert("communities", {
        ownerId: founder,
        slug: "app-billed-club",
        name: "App Billed Club",
        visibility: "published",
        entryPolicy: "open",
        inferenceFundingPolicy: "managed_required",
        activeMemberCount: 4,
        createdAt: NOW,
        updatedAt: NOW,
      });
      const appId = "app_1234567890abcdef1234";
      await ctx.db.insert("connectedApps", {
        communityId,
        appId,
        name: "Founder SaaS",
        secretHash: "hash",
        secretHint: "pref",
        signingSecret: "whsec_test",
        createdByUserId: founder,
        createdAt: NOW,
        updatedAt: NOW,
      });
      for (const userId of [m1, m2, m3]) {
        await ctx.db.insert("communityMemberships", {
          communityId,
          userId,
          role: "member",
          accessSource: "app_grant",
          state: "active",
          activationSequence: 1,
          activatedAt: NOW,
          createdAt: NOW,
          updatedAt: NOW,
        });
      }
      // $49/mo recurring
      await ctx.db.insert("communityAppGrants", {
        communityId,
        appId,
        email: "m1@example.com",
        userId: m1,
        active: true,
        tierKey: "pro",
        amountBaseUnits: 4900,
        currency: "USD",
        currencyDecimals: 2,
        billingInterval: "monthly",
        startedAt: NOW,
        createdAt: NOW,
        updatedAt: NOW,
      });
      // $1,200/yr recurring -> $100/mo
      await ctx.db.insert("communityAppGrants", {
        communityId,
        appId,
        email: "m2@example.com",
        userId: m2,
        active: true,
        tierKey: "pro",
        amountBaseUnits: 120000,
        currency: "USD",
        currencyDecimals: 2,
        billingInterval: "annual",
        startedAt: NOW,
        createdAt: NOW,
        updatedAt: NOW,
      });
      // $500 one-time -> excluded from MRR
      await ctx.db.insert("communityAppGrants", {
        communityId,
        appId,
        email: "m3@example.com",
        userId: m3,
        active: true,
        tierKey: "pro",
        amountBaseUnits: 50000,
        currency: "USD",
        currencyDecimals: 2,
        billingInterval: "one_time",
        startedAt: NOW,
        createdAt: NOW,
        updatedAt: NOW,
      });
      return { communityId };
    });

    const asFounder = t.withIdentity({ subject: "founder_analytics" });
    // Test both the fallback Analytics snapshot and the materialized rollup summary!
    const snapshotFallback = (await asFounder.query(api.communityAdmin.getCommunityAnalyticsSnapshot, {
      authSubject: "founder_analytics",
      communityId: ids.communityId,
      range: "30d",
    })) as any;
    expect(snapshotFallback.summary.mrr_base_units).toBe(0);
    expect(snapshotFallback.summary.external_app_mrr_base_units).toBe(14900);
    expect(snapshotFallback.summary.external_app_currency).toBe("USD");
    expect(snapshotFallback.summary.external_app_currency_decimals).toBe(2);

    await t.mutation(internal.communityAnalyticsRollups.recomputeCommunityBillingSummaryInternal, {
      communityId: ids.communityId,
    });
    const snapshotRollup = (await asFounder.query(api.communityAdmin.getCommunityAnalyticsSnapshot, {
      authSubject: "founder_analytics",
      communityId: ids.communityId,
      range: "30d",
    })) as any;
    expect(snapshotRollup?.summary.mrr_base_units).toBe(0);
    expect(snapshotRollup?.summary.external_app_mrr_base_units).toBe(14900);
    expect(snapshotRollup?.summary.external_app_currency).toBe("USD");
    expect(snapshotRollup?.summary.external_app_currency_decimals).toBe(2);
  });
});
