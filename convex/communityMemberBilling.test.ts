import { convexTest } from "convex-test";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { api, internal } from "./_generated/api";
import { requireCommunityChatAccess } from "./communityCore";
import schema from "./schema";

const modules = import.meta.glob(["./**/*.ts", "!./**/*.test.ts"]);
const stripe = vi.hoisted(() => ({ retrieve: vi.fn(), portal: vi.fn(), cancel: vi.fn() }));
vi.mock("./stripeCore", async original => ({
  ...await original<typeof import("./stripeCore")>(),
  getStripeClient: () => ({
    subscriptions: { retrieve: stripe.retrieve, update: stripe.cancel },
    billingPortal: { sessions: { create: stripe.portal } },
  }),
}));

const now = Date.now();
const end = now + 20 * 86_400_000;
const account = "acct_club";
const invoiceUrl = "https://invoice.stripe.com/i/test";
function providerSubscription(id: string, status = "past_due") {
  return {
    id, customer: "cus_member", status, cancel_at_period_end: false,
    items: { data: [{ price: { id: "price_" + id }, current_period_start: Math.floor(now / 1000), current_period_end: Math.floor(end / 1000) }] },
    latest_invoice: {
      status: status === "past_due" ? "open" : "paid", customer: "cus_member", amount_remaining: status === "past_due" ? 1500 : 0,
      parent: { subscription_details: { subscription: id } }, hosted_invoice_url: invoiceUrl,
    },
  };
}

beforeEach(() => {
  vi.stubEnv("ARX_PUBLIC_APP_URL", "https://www.polynet.ai");
  stripe.retrieve.mockReset().mockImplementation(async id => providerSubscription(id));
  stripe.portal.mockReset().mockResolvedValue({ url: "https://billing.stripe.com/p/session/test" });
  stripe.cancel.mockReset().mockResolvedValue({ status: "active", cancel_at_period_end: true });
});
afterEach(() => vi.unstubAllEnvs());

async function fixture() {
  const t = convexTest(schema, modules);
  const ids = await t.run(async ctx => {
    const user = (authSubject: string) => ctx.db.insert("users", {
      authSubject, email: authSubject + "@example.com", displayName: authSubject, createdAt: now, updatedAt: now,
    });
    const ownerId = await user("owner");
    const userId = await user("member");
    const communityId = await ctx.db.insert("communities", {
      ownerId, slug: "club", name: "Book club", visibility: "published", inferenceFundingPolicy: "managed_required",
      entryPolicy: "paid_subscription", lifecycleStatus: "active", createdAt: now, updatedAt: now,
    });
    const pricePointId = await ctx.db.insert("communityPricePoints", {
      communityId, billingPeriod: "annual", name: "Yearly", amountBaseUnits: 1500, currency: "usd", currencyDecimals: 2,
      providerAccountId: account, providerPriceId: "price_sub_main", isCurrent: true, createdAt: now, updatedAt: now,
    });
    const membershipId = await ctx.db.insert("communityMemberships", {
      communityId, userId, role: "member", accessSource: "paid_subscription", pricePointId, state: "active",
      activationSequence: 1, activatedAt: now, createdAt: now, updatedAt: now,
    });
    const payment = { communityId, userId, providerAccountId: account, providerCustomerId: "cus_member", currentPeriodEndAt: end,
      status: "past_due" as const, createdAt: now, updatedAt: now };
    const id = await ctx.db.insert("communitySubscriptions", {
      ...payment, membershipId, pricePointId, source: "stripe", providerSubscriptionId: "sub_main", cancelAtPeriodEnd: false,
    });
    const channelId = await ctx.db.insert("communityChannels", {
      communityId, name: "Writers", slug: "writers", accessMode: "restricted", status: "active", position: 1,
      postingPolicy: "members", createdByUserId: ownerId, createdAt: now, updatedAt: now,
    });
    const podId = await ctx.db.insert("communityPodPayments", {
      ...payment, channelId, providerSubscriptionId: "sub_pod", providerPriceId: "price_sub_pod", amountBaseUnits: 500,
      currency: "usd", grantedAt: now, checkoutExpiresAt: end,
    });
    const { setChannelParticipantCore } = await import("./communityChannelParticipants");
    await setChannelParticipantCore(ctx, { communityId, channelId, createdByUserId: ownerId, active: true,
      target: { kind: "member", userId }, reason: "paid" });
    return { id, membershipId, communityId, userId, podId, channelId };
  });
  const member = t.withIdentity({ subject: "member" });
  const owner = t.withIdentity({ subject: "owner" });
  const list = () => member.query(api.communityMemberBilling.listMySubscriptions, {});
  const open = (id: typeof ids.id | typeof ids.podId, mode: "payment" | "refresh" = "payment") =>
    member.action(api.communityMemberBilling.openMyBilling, { id, updatedAt: now, mode });
  return { ...ids, t, list, member, owner, open };
}

test("a member gets their annual membership and pod, including when no monthly plan is on sale", async () => {
  const { list, owner } = await fixture();
  const rows = await list();
  expect(rows).toHaveLength(2);
  expect(rows).toEqual(expect.arrayContaining([
    expect.objectContaining({ title: "Book club", period: "annual", amount: 1500, periodEnd: end, status: "past_due" }),
    expect.objectContaining({ title: "Writers · Book club", period: "monthly", amount: 500, status: "past_due" }),
  ]));
  expect(JSON.stringify(rows)).not.toMatch(/acct_club|cus_member|sub_pod|sub_main/);
  expect(await owner.query(api.communityMemberBilling.listMySubscriptions, {})).toEqual([]);
});

test("a failed renewal opens only its original Stripe invoice on the connected account, including paid pods", async () => {
  const { id, podId, open } = await fixture();
  for (const [target, subscription] of [[id, "sub_main"], [podId, "sub_pod"]] as const) {
    expect(await open(target)).toEqual({ url: invoiceUrl });
    expect(stripe.retrieve).toHaveBeenLastCalledWith(subscription, { expand: ["latest_invoice"] }, { stripeAccount: account });
  }
  expect(stripe.portal).not.toHaveBeenCalled();
});

test("a payment method change stays on the seller's account and returns to personal billing", async () => {
  const { t, id, open } = await fixture();
  await t.run(ctx => ctx.db.patch(id, { status: "active" }));
  stripe.retrieve.mockResolvedValueOnce(providerSubscription("sub_main", "active"));
  expect(await open(id)).toEqual({ url: "https://billing.stripe.com/p/session/test" });
  expect(stripe.portal).toHaveBeenCalledWith(expect.objectContaining({
    customer: "cus_member", return_url: "https://www.polynet.ai/settings/billing",
    flow_data: expect.objectContaining({ type: "payment_method_update" }),
  }), { stripeAccount: account });
});

test("a stale view, other member, removed member or archived group cannot open a billing link", async () => {
  const { owner, id, t, open, membershipId, communityId, list, podId } = await fixture();
  await expect(owner.action(api.communityMemberBilling.openMyBilling, { id, updatedAt: now, mode: "payment" })).rejects.toThrow();
  await t.run(ctx => ctx.db.patch(id, { updatedAt: now + 1 }));
  await expect(open(id)).rejects.toThrow();
  await t.run(ctx => ctx.db.patch(membershipId, { state: "removed" }));
  await expect(open(podId)).rejects.toThrow();
  expect(await list()).toEqual([]);
  await t.run(async ctx => {
    await ctx.db.patch(membershipId, { state: "active" });
    await ctx.db.patch(communityId, { lifecycleStatus: "archived" });
  });
  await expect(open(podId)).rejects.toThrow();
  expect(stripe.retrieve).not.toHaveBeenCalled();
});

test("a portal created while the payer loses membership is not handed back", async () => {
  const { id, membershipId, t, open } = await fixture();
  stripe.retrieve.mockResolvedValueOnce(providerSubscription("sub_main", "active"));
  stripe.portal.mockImplementationOnce(async () => {
    await t.run(ctx => ctx.db.patch(membershipId, { state: "removed" }));
    return { url: "https://billing.stripe.com/p/session/old" };
  });
  await expect(open(id)).rejects.toThrow("member_billing_changed");
  expect(stripe.portal).toHaveBeenCalledTimes(1);
});

test("a disconnected seller or a customer linked to a different user cannot redirect the payer", async () => {
  const { id, open, t, list } = await fixture();
  stripe.retrieve.mockRejectedValueOnce(new Error("unavailable"));
  await expect(open(id)).rejects.toThrow();
  await t.run(async ctx => {
    const owner = await ctx.db.query("users").withIndex("by_authSubject", q => q.eq("authSubject", "owner")).unique();
    await ctx.db.insert("communityStripeCustomers", {
      userId: owner!._id, provider: "stripe", providerAccountId: account,
      providerCustomerId: "cus_member", createdAt: now, updatedAt: now,
    });
  });
  await expect(open(id)).rejects.toThrow("member_billing_unavailable");
  expect(stripe.retrieve).toHaveBeenCalledTimes(1);
  expect(stripe.portal).not.toHaveBeenCalled();
  expect((await list()).find(row => row.id === id)).toMatchObject({ status: "past_due", updatedAt: now });
});

test("the customer, invoice and subscription must agree before a payment link is returned", async () => {
  const { id, open } = await fixture();
  for (const change of [{ customer: "cus_elsewhere" }, { id: "sub_other" }, { status: "canceled" },
    { latest_invoice: { ...providerSubscription("sub_other").latest_invoice } },
    { latest_invoice: { ...providerSubscription("sub_main").latest_invoice, hosted_invoice_url: "https://example.com" } }]) {
    stripe.retrieve.mockResolvedValueOnce({ ...providerSubscription("sub_main"), ...change });
    await expect(open(id)).rejects.toThrow();
  }
  expect(stripe.portal).not.toHaveBeenCalled();
});

test("Stripe can repair a missed renewal without a second checkout or a redirect grant", async () => {
  const { id, open, t, userId, communityId, list } = await fixture();
  await t.run(ctx => ctx.db.patch(id, { currentPeriodEndAt: now - 3 * 86_400_000 }));
  const chat = () => t.run(ctx => requireCommunityChatAccess({ ctx, userId, communityId }).then(() => true, () => false));
  expect(await chat()).toBe(false);
  stripe.retrieve.mockResolvedValueOnce(providerSubscription("sub_main", "active"));
  expect(await open(id, "refresh")).toEqual({ url: null });
  expect(await chat()).toBe(true);
  expect((await list()).find(row => row.id === id)).toMatchObject({ status: "active", periodEnd: Math.floor(end / 1000) * 1000 });
  expect(await t.run(ctx => ctx.db.query("communitySubscriptions").collect())).toHaveLength(1);
});

test("a refund or repurchase arriving during a Stripe lookup wins over the pending read", async () => {
  const { id, open, t } = await fixture();
  stripe.retrieve.mockImplementationOnce(async () => {
    await t.run(ctx => ctx.db.patch(id, { status: "ended", riskAccessState: "revoked", updatedAt: now + 1 }));
    return providerSubscription("sub_main", "active");
  });
  await expect(open(id, "refresh")).rejects.toThrow();
  expect(await t.run(ctx => ctx.db.get(id))).toMatchObject({ status: "ended", riskAccessState: "revoked" });
});

test("a pod refresh preserves the webhook cursor and cannot undo a concurrent payment change", async () => {
  const { podId, t, open } = await fixture();
  await t.run(ctx => ctx.db.patch(podId, { lastProviderEventAt: 1000 }));
  stripe.retrieve.mockResolvedValueOnce(providerSubscription("sub_pod", "active"));
  await open(podId, "refresh");
  const current = await t.run(ctx => ctx.db.get(podId));
  expect(current).toMatchObject({ lastProviderEventAt: 1000, status: "active" });
  const sync = {
    paymentId: podId, providerAccountId: account, providerSubscriptionId: "sub_pod", providerCustomerId: "cus_member",
  };
  await t.mutation(internal.communityPodPayments.syncPodPaymentInternal, {
    ...sync, subscriptionStatus: "past_due", cancelAtPeriodEnd: true, providerEventAt: 2000,
  });
  await expect(t.mutation(internal.communityPodPayments.syncPodPaymentInternal, {
    ...sync, subscriptionStatus: "active", expectedUpdatedAt: current!.updatedAt, providerEventAt: null,
  })).rejects.toThrow("member_billing_changed");
  expect(await t.run(ctx => ctx.db.get(podId))).toMatchObject({
    lastProviderEventAt: 2000, status: "past_due", cancelAtPeriodEnd: true,
  });
});

test("a pod can stop renewing while an unpaid invoice still needs attention", async () => {
  const { podId, member, communityId, channelId, list, userId, t } = await fixture();
  await member.action(api.communityPodPayments.leavePod, { communityId, channelId, expectedPaymentId: podId });
  expect((await list()).find(row => row.id === podId)).toMatchObject({ status: "past_due", cancellation: "confirmed" });
  const plan = await t.query(internal.communityPodPayments.podLeavePlanInternal, {
    communityId, channelId, userId,
  });
  expect(plan).toMatchObject({ renewing: [], leaving: true });
  expect(stripe.cancel).toHaveBeenCalledTimes(1);
});

test("a refresh cannot extend a term from an unrecognized price or incomplete provider record", async () => {
  const { id, podId, open, t } = await fixture();
  for (const [target, subscription] of [[id, "sub_main"], [podId, "sub_pod"]] as const) {
    const current = providerSubscription(subscription, "active");
    for (const item of [{ ...current.items.data[0], price: { id: "price_unknown" } },
      { ...current.items.data[0], current_period_end: undefined }]) {
      stripe.retrieve.mockResolvedValueOnce({ ...current, items: { data: [item] } });
      await expect(open(target, "refresh")).rejects.toThrow();
      expect(await t.run(ctx => ctx.db.get(target))).toMatchObject({ status: "past_due", updatedAt: now });
    }
  }
});

test("a local request is never treated as provider confirmation when the cancellation flag is absent", async () => {
  const { id, member, userId, t, communityId, list } = await fixture();
  await member.mutation(api.communityAdmin.leaveCommunity, { communityId, expectedBilling: { id, updatedAt: now } });
  const sync = { communityId, userId, source: "stripe" as const, providerAccountId: account, status: "past_due" as const };
  await t.mutation(internal.communityCommerce.syncCommunitySubscriptionLifecycleInternal, {
    ...sync, providerSubscriptionId: "sub_main",
  });
  expect((await list()).find(row => row.id === id)?.cancellation).toBe("pending");
  await t.mutation(internal.communityCommerce.syncCommunitySubscriptionLifecycleInternal, sync);
  expect((await list()).find(row => row.id === id)?.cancellation).toBe("pending");
  await t.mutation(internal.communityCommerce.syncCommunitySubscriptionLifecycleInternal, {
    ...sync, providerSubscriptionId: "sub_main", cancelAtPeriodEnd: true,
  });
  expect((await list()).find(row => row.id === id)?.cancellation).toBe("confirmed");
});

test("subscription failure emails open personal billing and retry delivery stays idempotent", async () => {
  const { id, t, userId, communityId } = await fixture();
  await t.run(ctx => ctx.db.patch(id, { status: "active" }));
  for (let attempt = 0; attempt < 2; attempt++) {
    await t.mutation(internal.communityCommerce.syncCommunitySubscriptionLifecycleInternal, {
      communityId, userId, source: "stripe", providerAccountId: account, providerSubscriptionId: "sub_main", status: "past_due",
    });
  }
  const messages = await t.run(ctx => ctx.db.query("emailOutbox").collect());
  expect(messages.filter(row => row.kind === "billing_issue")).toMatchObject([
    { payload: { actionUrl: "https://www.polynet.ai/settings/billing" } },
  ]);
});

test("a paid cancellation never falls through to free Leave and a free Leave cannot stop a new purchase", async () => {
  const { id, member, communityId, membershipId, t } = await fixture();
  const leave = (expectedBilling: { id: typeof id; updatedAt: number } | null) =>
    member.mutation(api.communityAdmin.leaveCommunity, { communityId, expectedBilling });
  await expect(leave(null)).rejects.toThrow("member_billing_changed");
  await expect(leave({ id, updatedAt: now - 1 })).rejects.toThrow("member_billing_changed");
  await t.run(ctx => ctx.db.patch(id, { status: "ended" }));
  await expect(leave({ id, updatedAt: now })).rejects.toThrow("member_billing_changed");
  expect(await t.run(ctx => ctx.db.get(membershipId))).toMatchObject({ state: "active" });
  expect(await t.run(ctx => ctx.db.system.query("_scheduled_functions").collect())).toEqual([]);
});

test("a late cancellation result cannot mark a replacement subscription canceled", async () => {
  const { id, t, member, communityId, list } = await fixture();
  await member.mutation(api.communityAdmin.leaveCommunity, { communityId, expectedBilling: { id, updatedAt: now } });
  expect((await list()).find(row => row.id === id)).toMatchObject({ status: "past_due", cancellation: "pending" });
  const targets = [{ providerAccountId: account, providerSubscriptionId: "sub_main" }];
  stripe.cancel.mockRejectedValueOnce(new Error("no confirmation"));
  await t.action(internal.communityAdmin.cancelCommunitySubscriptionsAtPeriodEndInternal, { targets, attempt: 6 });
  expect((await list()).find(row => row.id === id)?.cancellation).toBe("failed");
  const bill = (await list()).find(row => row.id === id)!;
  await member.mutation(api.communityAdmin.leaveCommunity, { communityId, expectedBilling: { id, updatedAt: bill.updatedAt } });
  await t.action(internal.communityAdmin.cancelCommunitySubscriptionsAtPeriodEndInternal, { targets });
  expect((await list()).find(row => row.id === id)?.cancellation).toBe("confirmed");
  await t.mutation(internal.communityAdmin.recordLeaveCancellationInternal, { target: targets[0], confirmed: false });
  expect((await list()).find(row => row.id === id)?.cancellation).toBe("confirmed");
  await t.run(ctx => ctx.db.patch(id, {
    providerSubscriptionId: "sub_replacement", cancelRequestState: undefined, cancelRequestedAt: undefined,
    status: "active", cancelAtPeriodEnd: false,
  }));
  await t.mutation(internal.communityAdmin.recordLeaveCancellationInternal, { target: targets[0], confirmed: true });
  expect((await list()).find(row => row.id === id)?.cancellation).toBeNull();
});

test("pod cancellation on a stale bill never removes a current free seat", async () => {
  const { podId, t, member, communityId, channelId } = await fixture();
  await t.run(ctx => ctx.db.patch(podId, { status: "ended", grantedAt: undefined }));
  await expect(member.action(api.communityPodPayments.leavePod, {
    communityId, channelId, expectedPaymentId: podId,
  })).rejects.toThrow("member_billing_changed");
  expect(await t.run(ctx => ctx.db.query("communityChannelParticipants").first())).toMatchObject({ status: "active" });
  expect(stripe.cancel).not.toHaveBeenCalled();
});
