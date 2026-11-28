import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import schema from "./schema";
import { api, internal } from "./_generated/api";
import { canReceiveCommunityRevenue } from "./stripeConnectAccountCore";

const { oauthTokenMock, retrieveAccountMock, createLoginLinkMock } = vi.hoisted(() => ({
  oauthTokenMock: vi.fn(),
  retrieveAccountMock: vi.fn(),
  createLoginLinkMock: vi.fn(),
}));

vi.mock("./stripeCore", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./stripeCore")>();
  return {
    ...actual,
    getStripeClient: () =>
      ({
        oauth: {
          token: oauthTokenMock,
        },
        accounts: {
          retrieve: retrieveAccountMock,
          createLoginLink: createLoginLinkMock,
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
    createLoginLinkMock.mockReset();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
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
});
