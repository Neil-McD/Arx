import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import schema from "./schema";
import { api, internal } from "./_generated/api";
import { canReceiveCommunityRevenue } from "./stripeConnectAccountCore";

const {
  oauthTokenMock,
  createAccountMock,
  retrieveAccountMock,
  createLoginLinkMock,
  retrieveSubscriptionMock,
  retrieveInvoiceMock,
  retrieveChargeMock,
  verifyWebhookMock,
} = vi.hoisted(() => ({
  oauthTokenMock: vi.fn(),
  createAccountMock: vi.fn(),
  retrieveAccountMock: vi.fn(),
  createLoginLinkMock: vi.fn(),
  retrieveSubscriptionMock: vi.fn(),
  retrieveInvoiceMock: vi.fn(),
  retrieveChargeMock: vi.fn(),
  verifyWebhookMock: vi.fn(),
}));

vi.mock("./stripeCore", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./stripeCore")>();
  return {
    ...actual,
    verifyStripeWebhookSignature: verifyWebhookMock,
    getStripeClient: () =>
      ({
        oauth: {
          token: oauthTokenMock,
        },
        accounts: {
          create: createAccountMock,
          retrieve: retrieveAccountMock,
          createLoginLink: createLoginLinkMock,
        },
        subscriptions: {
          retrieve: retrieveSubscriptionMock,
        },
        invoices: {
          retrieve: retrieveInvoiceMock,
        },
        charges: {
          retrieve: retrieveChargeMock,
        },
      }) as any,
  };
});

const modules = import.meta.glob(["./**/*.ts", "!./**/*.test.ts"]);
const NOW = Date.UTC(2026, 10, 28, 12, 0, 0);

async function seedFounder(ctx: any, subject: string, email: string) {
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

describe("Slice 3: Stripe Connect Standard OAuth (link existing Stripe account)", () => {
  beforeEach(() => {
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_live_test_placeholder_key");
    vi.stubEnv("STRIPE_CONNECT_CLIENT_ID", "ca_TestClientId123456");
    vi.stubEnv("PUBLIC_APP_URL", "https://www.polynet.ai");
    oauthTokenMock.mockReset();
    retrieveAccountMock.mockReset();
    createAccountMock.mockReset();
    createLoginLinkMock.mockReset();
    retrieveSubscriptionMock.mockReset();
    retrieveInvoiceMock.mockReset();
    retrieveChargeMock.mockReset();
    verifyWebhookMock.mockReset();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("preflights new Express membership accounts without disrupting payout maintenance or Standard OAuth", async () => {
    const t = convexTest(schema, modules);
    const subject = "preflight-founder";
    const userId = await t.run(ctx => seedFounder(ctx, subject, "founder@example.com"));
    const founder = t.withIdentity({ subject });
    const start = (country: string, mode: "express" | "standard" = "express") =>
      founder.action(api.creatorCommerce.startConnectOnboarding, { authSubject: subject, context: "community", country, mode, communitySlug: "club" });
    await expect(start("kw")).rejects.toThrow("can only receive payouts");
    expect(createAccountMock).not.toHaveBeenCalled();
    expect(await t.query(internal.creatorCommerce.getUserStripeConnectAccountInternal, { userId })).toBeNull();
    expect((await start("KW", "standard")).url).toContain("https://connect.stripe.com/oauth/authorize");
    await t.mutation(internal.creatorCommerce.syncUserStripeConnectAccountInternal, {
      userId, stripeAccountId: "acct_payout", accountType: "express", status: "ready", country: "KW",
      serviceAgreement: "recipient", transfersEnabled: true, detailsSubmitted: true, chargesEnabled: false,
      payoutsEnabled: true, requirementsCurrentlyDue: [], requirementsEventuallyDue: [], requirementsDisabledReason: null, nowMs: NOW,
    });
    retrieveAccountMock.mockResolvedValueOnce({
      id: "acct_payout", type: "express", country: "KW", details_submitted: true, charges_enabled: false,
      payouts_enabled: true, capabilities: { transfers: "active" }, tos_acceptance: { service_agreement: "recipient" },
    });
    createLoginLinkMock.mockResolvedValueOnce({ url: "https://connect.stripe.com/express/test" });
    expect(await start("KW")).toEqual({ url: "https://connect.stripe.com/express/test" });
    expect(createLoginLinkMock).toHaveBeenCalledWith("acct_payout");
    expect(createAccountMock).not.toHaveBeenCalled();
    expect((await founder.query(api.auth.getAccountCommerceStatus, { authSubject: subject }))?.stripe_connect)
      .toMatchObject({ can_receive_community_revenue: false, service_agreement: "recipient" });
  });

  it("eligible Express onboarding requests card payments and transfers on the same account", async () => {
    const t = convexTest(schema, modules);
    const subject = "eligible-founder";
    await t.run(ctx => seedFounder(ctx, subject, "eligible@example.com"));
    createAccountMock.mockResolvedValueOnce({
      id: "acct_eligible", type: "express", country: "US", details_submitted: true, charges_enabled: true,
      payouts_enabled: true, capabilities: { transfers: "active", card_payments: "active" },
    });
    createLoginLinkMock.mockResolvedValueOnce({ url: "https://connect.stripe.com/express/test" });
    const founder = t.withIdentity({ subject });
    await founder.action(api.creatorCommerce.startConnectOnboarding, {
      authSubject: subject, context: "community", country: "US", mode: "express", communitySlug: "club",
    });
    expect(createAccountMock).toHaveBeenCalledTimes(1);
    expect(createAccountMock.mock.calls[0][0]).toMatchObject({
      type: "express", country: "US", capabilities: { card_payments: { requested: true }, transfers: { requested: true } },
    });
    expect((await founder.query(api.auth.getAccountCommerceStatus, { authSubject: subject }))?.stripe_connect)
      .toMatchObject({ can_receive_community_revenue: true });
  });

  it("links an existing Standard Stripe account via single-use OAuth state, opens dashboard.stripe.com directly, and rejects state replay or cross-user claim", async () => {
    const t = convexTest(schema, modules);
    const ids = await t.run(async (ctx) => {
      const founderA = await seedFounder(ctx, "founder_std_a", "founder-a@example.com");
      const founderB = await seedFounder(ctx, "founder_std_b", "founder-b@example.com");
      return { founderA, founderB };
    });

    const asFounderA = t.withIdentity({ subject: "founder_std_a" });
    const asFounderB = t.withIdentity({ subject: "founder_std_b" });

    // Before linking: getAccountCommerceStatus exposes can_connect_existing_stripe = true.
    const statusBefore = await asFounderA.query(api.auth.getAccountCommerceStatus, {
      authSubject: "founder_std_a",
    });
    expect(statusBefore?.stripe_connect.can_connect_existing_stripe).toBe(true);
    expect(statusBefore?.stripe_connect.account_type).toBeNull();

    // 1. Start Standard OAuth flow -> returns connect.stripe.com URL with fixed callback URI.
    const started = await asFounderA.action(api.creatorCommerce.startConnectOnboarding, {
      authSubject: "founder_std_a",
      context: "community",
      communitySlug: "builders-club",
      mode: "standard",
    });
    const authUrl = new URL(started.url);
    expect(authUrl.origin).toBe("https://connect.stripe.com");
    expect(authUrl.pathname).toBe("/oauth/authorize");
    expect(authUrl.searchParams.get("client_id")).toBe("ca_TestClientId123456");
    expect(authUrl.searchParams.get("scope")).toBe("read_write");
    expect(authUrl.searchParams.get("redirect_uri")).toBe("https://www.polynet.ai/stripe/connect/callback");
    const state = authUrl.searchParams.get("state")!;
    expect(state).toMatch(/^scoa_[a-f0-9]{48}$/);

    // 2. Another founder cannot claim Founder A's OAuth state.
    const crossUser = await asFounderB.action(api.creatorCommerce.completeStandardConnectOAuth, {
      authSubject: "founder_std_b",
      code: "ac_live_cross_user",
      state,
    });
    expect(crossUser).toMatchObject({ ok: false, error: "stripe_connect_oauth_state_mismatch" });
    expect(oauthTokenMock).not.toHaveBeenCalled();

    // 3. Founder A completes OAuth -> account saved as standard & ready.
    oauthTokenMock.mockResolvedValueOnce({
      stripe_user_id: "acct_existing_std_1",
      scope: "read_write",
      livemode: true,
    });
    retrieveAccountMock.mockResolvedValueOnce({
      id: "acct_existing_std_1",
      type: "standard",
      country: "US",
      details_submitted: true,
      charges_enabled: true,
      payouts_enabled: true,
      capabilities: { transfers: "active" },
      requirements: { currently_due: [], eventually_due: [], disabled_reason: null },
    });

    const completed = await asFounderA.action(api.creatorCommerce.completeStandardConnectOAuth, {
      authSubject: "founder_std_a",
      code: "ac_live_valid_1",
      state,
    });
    expect(completed).toEqual({
      ok: true,
      status: "ready",
      redirectPath: "/c/builders-club/settings/community?connect=return&connect_context=community&community_slug=builders-club",
    });

    // 4. Replaying the same state is rejected (single-use).
    const replayed = await asFounderA.action(api.creatorCommerce.completeStandardConnectOAuth, {
      authSubject: "founder_std_a",
      code: "ac_live_valid_1",
      state,
    });
    expect(replayed).toMatchObject({ ok: false, error: "stripe_connect_oauth_state_used" });

    // 5. Status reports standard + ready + locked against replacing with another account.
    const statusAfter = await asFounderA.query(api.auth.getAccountCommerceStatus, {
      authSubject: "founder_std_a",
    });
    expect(statusAfter?.stripe_connect).toMatchObject({
      status: "ready",
      account_type: "standard",
      account_id: "acct_existing_std_1",
      country: "US",
      can_receive_community_revenue: true,
      can_connect_existing_stripe: false,
    });

    // 6. Opening Stripe for a Standard account goes straight to dashboard.stripe.com (never createLoginLink!).
    const openStandard = await asFounderA.action(api.creatorCommerce.startConnectOnboarding, {
      authSubject: "founder_std_a",
      context: "community",
      communitySlug: "builders-club",
      mode: "standard",
    });
    expect(openStandard.url).toBe("https://dashboard.stripe.com");
    expect(createLoginLinkMock).not.toHaveBeenCalled();

    // 7. Founder B cannot hijack Founder A's already-linked Stripe account.
    const startedB = await asFounderB.action(api.creatorCommerce.startConnectOnboarding, {
      authSubject: "founder_std_b",
      context: "account",
      mode: "standard",
    });
    const stateB = new URL(startedB.url).searchParams.get("state")!;
    oauthTokenMock.mockResolvedValueOnce({
      stripe_user_id: "acct_existing_std_1",
      scope: "read_write",
      livemode: true,
    });
    retrieveAccountMock.mockResolvedValueOnce({
      id: "acct_existing_std_1",
      type: "standard",
      country: "US",
      details_submitted: true,
      charges_enabled: true,
      payouts_enabled: true,
      capabilities: { transfers: "active" },
      requirements: { currently_due: [], eventually_due: [], disabled_reason: null },
    });
    const hijack = await asFounderB.action(api.creatorCommerce.completeStandardConnectOAuth, {
      authSubject: "founder_std_b",
      code: "ac_live_hijack",
      state: stateB,
    });
    expect(hijack).toMatchObject({ ok: false, error: "stripe_connect_account_in_use" });
    void ids;
  });

  it("rejects test/live mode mismatch, protects live-commerce accounts from swapping, and fails closed on deauthorization", async () => {
    const t = convexTest(schema, modules);
    const ids = await t.run(async (ctx) => {
      const founderId = await seedFounder(ctx, "founder_guard", "guard@example.com");
      const communityId = await ctx.db.insert("communities", {
        ownerId: founderId,
        slug: "guarded-club",
        name: "Guarded Club",
        visibility: "published",
        entryPolicy: "paid_subscription",
        inferenceFundingPolicy: "managed_required",
        createdAt: NOW,
        updatedAt: NOW,
      });
      return { founderId, communityId };
    });
    const asFounder = t.withIdentity({ subject: "founder_guard" });

    // 1. Reject livemode mismatch (test token while platform key is sk_live_).
    const s1 = await asFounder.action(api.creatorCommerce.startConnectOnboarding, {
      authSubject: "founder_guard",
      context: "account",
      mode: "standard",
    });
    const state1 = new URL(s1.url).searchParams.get("state")!;
    oauthTokenMock.mockResolvedValueOnce({
      stripe_user_id: "acct_test_mismatch",
      scope: "read_write",
      livemode: false,
    });
    const mismatch = await asFounder.action(api.creatorCommerce.completeStandardConnectOAuth, {
      authSubject: "founder_guard",
      code: "ac_test_wrong_mode",
      state: state1,
    });
    expect(mismatch).toMatchObject({ ok: false, error: "stripe_connect_mode_mismatch" });

    // 2. Seed an active Standard account with a live price point, then deauthorize it via webhook helper.
    await t.run(async (ctx) => {
      await ctx.db.insert("userStripeConnectAccounts", {
        userId: ids.founderId,
        stripeAccountId: "acct_live_locked_1",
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
      await ctx.db.insert("communityPricePoints", {
        communityId: ids.communityId,
        billingPeriod: "monthly",
        name: "Pro",
        amountBaseUnits: 4900,
        currency: "usd",
        currencyDecimals: 2,
        providerAccountId: "acct_live_locked_1",
        providerPriceId: "price_live_1",
        isCurrent: true,
        createdAt: NOW,
        updatedAt: NOW,
      });
    });

    // Deauthorization immediately revokes checkout eligibility (fail closed).
    const deauth = await t.mutation(internal.creatorCommerce.markUserStripeConnectAccountDeauthorizedInternal, {
      stripeAccountId: "acct_live_locked_1",
      nowMs: NOW + 1000,
    });
    expect(deauth).toMatchObject({ updated: true, stripeAccountId: "acct_live_locked_1" });
    const rowAfterDeauth = await t.query(internal.creatorCommerce.getUserStripeConnectAccountInternal, {
      userId: ids.founderId,
    });
    expect(rowAfterDeauth?.status).toBe("restricted");
    expect(rowAfterDeauth?.requirementsDisabledReason).toBe("application_deauthorized");
    expect(canReceiveCommunityRevenue(rowAfterDeauth)).toBe(false);
    const deauthAudit = await t.run((ctx) => ctx.db.query("criticalAuditEvents").collect());
    expect(deauthAudit.some((e: any) => e.eventType === "stripe_connect_account_deauthorized")).toBe(true);

    // After deauthorization, founder may start OAuth to re-link their SAME account,
    // but attempting to swap to a DIFFERENT Stripe account is blocked because live price points exist.
    const s2 = await asFounder.action(api.creatorCommerce.startConnectOnboarding, {
      authSubject: "founder_guard",
      context: "community",
      communitySlug: "guarded-club",
      mode: "standard",
    });
    const state2 = new URL(s2.url).searchParams.get("state")!;
    oauthTokenMock.mockResolvedValueOnce({
      stripe_user_id: "acct_different_999",
      scope: "read_write",
      livemode: true,
    });
    const blockedSwap = await asFounder.action(api.creatorCommerce.completeStandardConnectOAuth, {
      authSubject: "founder_guard",
      code: "ac_live_other",
      state: state2,
    });
    expect(blockedSwap).toMatchObject({ ok: false, error: "stripe_connect_account_locked" });

    // Re-authorizing the SAME account succeeds and restores ready status!
    const s3 = await asFounder.action(api.creatorCommerce.startConnectOnboarding, {
      authSubject: "founder_guard",
      context: "community",
      communitySlug: "guarded-club",
      mode: "standard",
    });
    const state3 = new URL(s3.url).searchParams.get("state")!;
    oauthTokenMock.mockResolvedValueOnce({
      stripe_user_id: "acct_live_locked_1",
      scope: "read_write",
      livemode: true,
    });
    retrieveAccountMock.mockResolvedValueOnce({
      id: "acct_live_locked_1",
      type: "standard",
      country: "US",
      details_submitted: true,
      charges_enabled: true,
      payouts_enabled: true,
      capabilities: { transfers: "active" },
      requirements: { currently_due: [], eventually_due: [], disabled_reason: null },
    });
    const restored = await asFounder.action(api.creatorCommerce.completeStandardConnectOAuth, {
      authSubject: "founder_guard",
      code: "ac_live_same",
      state: state3,
    });
    expect(restored).toMatchObject({ ok: true, status: "ready" });
  });

  it("preserves deauthorization across out-of-order account.updated syncs until explicit OAuth reconnection", async () => {
    const t = convexTest(schema, modules);
    const founderId = await t.run(async (ctx) => {
      const id = await seedFounder(ctx, "founder_ooo", "ooo@example.com");
      await ctx.db.insert("userStripeConnectAccounts", {
        userId: id,
        stripeAccountId: "acct_ooo_std_1",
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
      return id;
    });
    const asFounder = t.withIdentity({ subject: "founder_ooo" });

    // 1. Deauthorization webhook fires first.
    await t.mutation(internal.creatorCommerce.markUserStripeConnectAccountDeauthorizedInternal, {
      stripeAccountId: "acct_ooo_std_1",
      nowMs: NOW + 5000,
    });

    // 2. An older/out-of-order account.updated sync arrives later with enabled flags.
    await t.mutation(internal.creatorCommerce.syncUserStripeConnectAccountInternal, {
      userId: founderId,
      stripeAccountId: "acct_ooo_std_1",
      accountType: "standard",
      country: "US",
      transfersEnabled: true,
      status: "ready",
      detailsSubmitted: true,
      chargesEnabled: true,
      payoutsEnabled: true,
      requirementsCurrentlyDue: [],
      requirementsEventuallyDue: [],
      requirementsDisabledReason: null,
      nowMs: NOW + 6000,
    });

    // Deauthorization MUST remain intact: checkout stays closed and OAuth reconnect stays open.
    const rowAfterOutOfOrder = await t.query(internal.creatorCommerce.getUserStripeConnectAccountInternal, {
      userId: founderId,
    });
    expect(rowAfterOutOfOrder).toMatchObject({
      status: "restricted",
      chargesEnabled: false,
      payoutsEnabled: false,
      transfersEnabled: false,
      requirementsDisabledReason: "application_deauthorized",
      deauthorizedAt: NOW + 5000,
    });
    expect(canReceiveCommunityRevenue(rowAfterOutOfOrder)).toBe(false);

    const status = await asFounder.query(api.auth.getAccountCommerceStatus, {
      authSubject: "founder_ooo",
    });
    expect(status?.stripe_connect.can_receive_community_revenue).toBe(false);
    expect(status?.stripe_connect.can_connect_existing_stripe).toBe(true);

    // Starting Standard onboarding returns an OAuth reconnect URL (NOT dashboard.stripe.com).
    const reconnectStart = await asFounder.action(api.creatorCommerce.startConnectOnboarding, {
      authSubject: "founder_ooo",
      context: "account",
      mode: "standard",
    });
    const reconnectUrl = new URL(reconnectStart.url);
    expect(reconnectUrl.origin).toBe("https://connect.stripe.com");
    const state = reconnectUrl.searchParams.get("state")!;

    // 3. Explicit OAuth reconnection clears deauthorizedAt and restores ready state.
    oauthTokenMock.mockResolvedValueOnce({
      stripe_user_id: "acct_ooo_std_1",
      scope: "read_write",
      livemode: true,
    });
    retrieveAccountMock.mockResolvedValueOnce({
      id: "acct_ooo_std_1",
      type: "standard",
      country: "US",
      details_submitted: true,
      charges_enabled: true,
      payouts_enabled: true,
      capabilities: { transfers: "active" },
      requirements: { currently_due: [], eventually_due: [], disabled_reason: null },
    });
    const reconnected = await asFounder.action(api.creatorCommerce.completeStandardConnectOAuth, {
      authSubject: "founder_ooo",
      code: "ac_live_reauth_1",
      state,
    });
    expect(reconnected).toMatchObject({ ok: true, status: "ready" });

    const rowAfterReconnect = await t.query(internal.creatorCommerce.getUserStripeConnectAccountInternal, {
      userId: founderId,
    });
    expect(rowAfterReconnect?.status).toBe("ready");
    expect(rowAfterReconnect?.deauthorizedAt).toBeNull();
    expect(canReceiveCommunityRevenue(rowAfterReconnect)).toBe(true);
  });

  it("enforces swap lock across >50 owned communities and paid-pod commerce", async () => {
    const t = convexTest(schema, modules);
    const { founderManyId, founderPodId } = await t.run(async (ctx) => {
      // Scenario A: founder owns 55 communities; only community #55 has a live price point.
      const founderMany = await seedFounder(ctx, "founder_many", "many@example.com");
      await ctx.db.insert("userStripeConnectAccounts", {
        userId: founderMany,
        stripeAccountId: "acct_many_1",
        accountType: "standard",
        country: "US",
        transfersEnabled: false,
        status: "restricted",
        detailsSubmitted: true,
        chargesEnabled: false,
        payoutsEnabled: false,
        requirementsCurrentlyDue: [],
        requirementsEventuallyDue: [],
        requirementsDisabledReason: "application_deauthorized",
        deauthorizedAt: NOW,
        createdAt: NOW,
        updatedAt: NOW,
      });
      let lastCommunityId: any = null;
      for (let i = 1; i <= 55; i += 1) {
        lastCommunityId = await ctx.db.insert("communities", {
          ownerId: founderMany,
          slug: `many-club-${i}`,
          name: `Many Club ${i}`,
          visibility: "unlisted",
          entryPolicy: i === 55 ? "paid_subscription" : "open",
          inferenceFundingPolicy: "managed_required",
          createdAt: NOW + i,
          updatedAt: NOW + i,
        });
      }
      await ctx.db.insert("communityPricePoints", {
        communityId: lastCommunityId,
        billingPeriod: "monthly",
        name: "Pro",
        amountBaseUnits: 2900,
        currency: "usd",
        currencyDecimals: 2,
        providerAccountId: "acct_many_1",
        providerPriceId: "price_many_55",
        isCurrent: true,
        createdAt: NOW,
        updatedAt: NOW,
      });

      // Scenario B: founder owns a free community with a paid pod payment (no communityPricePoints/communitySubscriptions).
      const founderPod = await seedFounder(ctx, "founder_pod", "pod@example.com");
      const member = await seedFounder(ctx, "member_pod_buyer", "buyer@example.com");
      await ctx.db.insert("userStripeConnectAccounts", {
        userId: founderPod,
        stripeAccountId: "acct_pod_1",
        accountType: "standard",
        country: "US",
        transfersEnabled: false,
        status: "restricted",
        detailsSubmitted: true,
        chargesEnabled: false,
        payoutsEnabled: false,
        requirementsCurrentlyDue: [],
        requirementsEventuallyDue: [],
        requirementsDisabledReason: "application_deauthorized",
        deauthorizedAt: NOW,
        createdAt: NOW,
        updatedAt: NOW,
      });
      const freeClubId = await ctx.db.insert("communities", {
        ownerId: founderPod,
        slug: "free-club-paid-pod",
        name: "Free Club Paid Pod",
        visibility: "published",
        entryPolicy: "open",
        inferenceFundingPolicy: "managed_required",
        createdAt: NOW,
        updatedAt: NOW,
      });
      const channelId = await ctx.db.insert("communityChannels", {
        communityId: freeClubId,
        slug: "vip-pod",
        name: "VIP Pod",
        accessMode: "restricted",
        postingPolicy: "members",
        status: "active",
        position: 0,
        createdAt: NOW,
        updatedAt: NOW,
      });
      await ctx.db.insert("communityPodPayments", {
        communityId: freeClubId,
        channelId,
        userId: member,
        status: "active",
        amountBaseUnits: 4900,
        currency: "usd",
        providerAccountId: "acct_pod_1",
        providerPriceId: "price_pod_1",
        providerSubscriptionId: "sub_pod_1",
        checkoutExpiresAt: NOW + 3600_000,
        createdAt: NOW,
        updatedAt: NOW,
      });

      return { founderManyId: founderMany, founderPodId: founderPod };
    });

    const lockMany = await t.query(internal.creatorCommerce.userHasLockedStripeConnectAccountInternal, {
      userId: founderManyId,
    });
    expect(lockMany).toEqual({
      locked: true,
      existingAccountId: "acct_many_1",
      deauthorized: true,
    });

    const lockPod = await t.query(internal.creatorCommerce.userHasLockedStripeConnectAccountInternal, {
      userId: founderPodId,
    });
    expect(lockPod).toEqual({
      locked: true,
      existingAccountId: "acct_pod_1",
      deauthorized: true,
    });

    // Attempting to swap founderPod to a different Stripe account is rejected.
    const asFounderPod = t.withIdentity({ subject: "founder_pod" });
    const startPod = await asFounderPod.action(api.creatorCommerce.startConnectOnboarding, {
      authSubject: "founder_pod",
      context: "account",
      mode: "standard",
    });
    const statePod = new URL(startPod.url).searchParams.get("state")!;
    oauthTokenMock.mockResolvedValueOnce({
      stripe_user_id: "acct_pod_replacement",
      scope: "read_write",
      livemode: true,
    });
    const swapPod = await asFounderPod.action(api.creatorCommerce.completeStandardConnectOAuth, {
      authSubject: "founder_pod",
      code: "ac_live_pod_swap",
      state: statePod,
    });
    expect(swapPod).toMatchObject({ ok: false, error: "stripe_connect_account_locked" });
  });

  it("ignores unrelated outside-business Stripe webhooks on connected Standard accounts with zero follow-up Stripe API calls", async () => {
    const t = convexTest(schema, modules);
    const postWebhook = async (event: Record<string, unknown>) => {
      verifyWebhookMock.mockResolvedValueOnce({ event, scope: "connect" });
      const res = await t.fetch("/billing/stripe_webhook", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "stripe-signature": "t=1700000000,v1=test_sig",
        },
        body: JSON.stringify(event),
      });
      return { status: res.status, body: await res.json() };
    };

    // 1. Outside-business subscription renewal (invoice.paid) -> ignored with 0 Stripe API calls.
    const invPaid = await postWebhook({
      id: "evt_outside_inv_paid_1",
      type: "invoice.paid",
      account: "acct_existing_std_busy",
      created: Math.floor(NOW / 1000),
      data: {
        object: {
          id: "in_outside_1",
          billing_reason: "subscription_cycle",
          subscription: "sub_outside_saas_999",
          amount_paid: 4900,
          currency: "usd",
        },
      },
    });
    expect(invPaid.status).toBe(200);
    expect(invPaid.body).toMatchObject({
      ok: true,
      ignored: true,
      reason: "community_subscription_not_found",
    });

    // 2. Outside-business failed invoice (invoice.payment_failed) -> ignored with 0 Stripe API calls.
    const invFailed = await postWebhook({
      id: "evt_outside_inv_failed_1",
      type: "invoice.payment_failed",
      account: "acct_existing_std_busy",
      created: Math.floor(NOW / 1000),
      data: {
        object: {
          id: "in_outside_2",
          subscription: "sub_outside_saas_999",
        },
      },
    });
    expect(invFailed.status).toBe(200);
    expect(invFailed.body).toMatchObject({
      ok: true,
      ignored: true,
      reason: "community_subscription_not_found",
    });

    // 3. Outside-business charge.refunded (no application_fee, no matching app ID, unknown customer)
    // -> ignored with 0 Stripe API calls (no invoices.retrieve!).
    const chargeRefunded = await postWebhook({
      id: "evt_outside_charge_refunded_1",
      type: "charge.refunded",
      account: "acct_existing_std_busy",
      created: Math.floor(NOW / 1000),
      data: {
        object: {
          id: "ch_outside_1",
          customer: "cus_outside_saas_1",
          invoice: "in_outside_3",
          application: "ca_SomeOtherPlatform",
          application_fee: null,
          amount: 4900,
          amount_refunded: 4900,
          currency: "usd",
          refunds: {
            data: [{ id: "re_outside_1", amount: 4900, status: "succeeded" }],
          },
        },
      },
    });
    expect(chargeRefunded.status).toBe(200);
    expect(chargeRefunded.body).toMatchObject({
      ok: true,
      ignored: true,
      reason: "connected_charge_not_polynet",
    });

    expect(retrieveSubscriptionMock).not.toHaveBeenCalled();
    expect(retrieveInvoiceMock).not.toHaveBeenCalled();
    expect(retrieveChargeMock).not.toHaveBeenCalled();
  });
});
