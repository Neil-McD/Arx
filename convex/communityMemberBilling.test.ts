import { convexTest } from "convex-test";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { api, internal } from "./_generated/api";
import { createCommunitySubscriptionForMembership } from "./billingCore";
import { requireCommunityChatAccess } from "./communityCore";
import schema from "./schema";

const modules = import.meta.glob(["./**/*.ts", "!./**/*.test.ts"]);
const stripe = vi.hoisted(() => ({
  retrieve: vi.fn(), portal: vi.fn(), cancel: vi.fn(), stop: vi.fn(),
  charge: vi.fn(), invoice: vi.fn(), payments: vi.fn(), refunds: vi.fn(), fee: vi.fn(), reverse: vi.fn(),
}));
vi.mock("./stripeCore", async original => ({
  ...await original<typeof import("./stripeCore")>(),
  verifyStripeWebhookSignature: async ({ payload }: { payload: string }) => ({ scope: "connect", event: JSON.parse(payload) }),
  getStripeClient: () => ({
    subscriptions: { retrieve: stripe.retrieve, update: stripe.cancel, cancel: stripe.stop },
    billingPortal: { sessions: { create: stripe.portal } },
    charges: { retrieve: stripe.charge }, invoices: { retrieve: stripe.invoice },
    invoicePayments: { list: stripe.payments }, refunds: { list: stripe.refunds },
    applicationFees: { retrieve: stripe.fee, createRefund: stripe.reverse },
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
  for (const mock of Object.values(stripe)) mock.mockReset();
  vi.stubEnv("ARX_PUBLIC_APP_URL", "https://www.polynet.ai");
  stripe.retrieve.mockImplementation(async id => providerSubscription(id));
  stripe.portal.mockResolvedValue({ url: "https://billing.stripe.com/p/session/test" });
  stripe.cancel.mockResolvedValue({ status: "active", cancel_at_period_end: true });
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
  const notify = async (type: string, object: { id: string; charge?: string }) => {
    const result = await t.fetch("/billing/stripe_webhook", {
      method: "POST", headers: { "stripe-signature": "fixture" },
      body: JSON.stringify({ id: "evt_" + object.id, account, type, data: { object }, created: Math.floor(now / 1000) }),
    });
    expect(result.status).toBe(200);
    return result.json();
  };
  return { ...ids, t, list, member, owner, open, notify };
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

test.each(["sub_main", "sub_pod"])("a redelivered failure for %s cannot undo a direct payment check", async subscription => {
  const { id, podId, t, member, notify, list } = await fixture();
  const target = subscription === "sub_main" ? id : podId;
  const failed = {
    ...providerSubscription(subscription),
    metadata: subscription === "sub_pod" ? { pod_payment_id: podId } : {},
  };
  const bill = async () => (await list()).find(row => row.id === target)!;
  await t.run(ctx => ctx.db.patch(target, { status: "active" }));
  await notify("customer.subscription.updated", failed);
  expect((await bill()).status).toBe("past_due");
  stripe.retrieve.mockResolvedValue(providerSubscription(subscription, "active"));
  await member.action(api.communityMemberBilling.openMyBilling, {
    id: target, updatedAt: (await bill()).updatedAt, mode: "refresh",
  });
  expect((await bill()).status).toBe("active");
  await notify("customer.subscription.updated", failed);
  expect((await bill()).status).toBe("active");
  expect(stripe.retrieve).toHaveBeenLastCalledWith(subscription, {}, { stripeAccount: account });
  // A new, genuine failure, even in the same second, must still apply.
  stripe.retrieve.mockResolvedValue(failed);
  await notify("customer.subscription.updated", failed);
  expect((await bill()).status).toBe("past_due");
});

test("a past-due notice from an unrelated seller subscription does not call Stripe", async () => {
  const { notify } = await fixture();
  await notify("customer.subscription.updated", providerSubscription("sub_outside"));
  expect(stripe.retrieve).not.toHaveBeenCalled();
});

test("a seller's foreign pod reference is ignored before any checkout or subscription changes", async () => {
  const { notify, list, id } = await fixture();
  const before = await list();
  for (const reference of ["other-system", id]) {
    const metadata = { pod_payment_id: reference };
    const foreign = { ...providerSubscription("sub_other"), metadata };
    const checkout = { id: "cs_other", status: "complete", payment_status: "paid", subscription: foreign.id, metadata };
    for (const type of ["customer.subscription.updated", "customer.subscription.deleted",
      "checkout.session.completed", "checkout.session.async_payment_succeeded"]) {
      expect(await notify(type, type.startsWith("checkout.") ? checkout : foreign)).toMatchObject({
        ignored: true, reason: "pod_payment_id_invalid",
      });
    }
  }
  expect(stripe.retrieve).not.toHaveBeenCalled();
  expect(await list()).toEqual(before);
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

// Current Stripe charges carry a payment intent, but no invoice. Keep the
// authoritative invoice payment on the same seller as the subscription.
async function refundFixture(subscription = "sub_main") {
  const state = await fixture();
  const charge = {
    id: "ch_owned", payment_intent: "pi_paid", application_fee: "fee_owned", customer: "cus_member",
    amount: 1500, amount_refunded: 750, currency: "usd", livemode: false,
  };
  const invoice = {
    id: "in_member", customer: charge.customer, currency: "usd", livemode: false,
    parent: { subscription_details: { subscription } },
  };
  const payment = {
    invoice, amount_paid: charge.amount, currency: "usd", status: "paid", livemode: false,
    payment: { type: "payment_intent", payment_intent: "pi_paid" },
  };
  const refunds = [{ id: "re_half", charge: charge.id, amount: 750, created: 1, status: "succeeded" }];
  const fee = { account, charge: charge.id, currency: "usd", amount: 43, amount_refunded: 0 };
  stripe.charge.mockResolvedValue(charge);
  stripe.payments.mockResolvedValue({ data: [payment], has_more: false });
  stripe.invoice.mockResolvedValue(invoice);
  stripe.refunds.mockResolvedValue({ data: refunds, has_more: false });
  stripe.fee.mockResolvedValue(fee);
  stripe.reverse.mockImplementation(async (_id, { amount }) => {
    fee.amount_refunded += amount;
    return { id: "fr_" + fee.amount_refunded };
  });
  return { ...state, charge, payment, refunds, fee };
}

test.each(["sub_main", "sub_pod"])("refunds for %s reverse the fee once and remove only the fully refunded access", async subscription => {
  const { t, id, membershipId, podId, notify, charge, refunds, fee } = await refundFixture(subscription);
  await notify("refund.created", refunds[0]);
  expect(stripe.payments).toHaveBeenCalledTimes(1);
  expect(stripe.payments).toHaveBeenCalledWith(expect.objectContaining({
    payment: { type: "payment_intent", payment_intent: "pi_paid" }, status: "paid",
  }), { stripeAccount: account });
  expect(fee.amount_refunded).toBe(21);
  expect(await t.run(ctx => ctx.db.get(membershipId))).toMatchObject({ state: "active" });
  expect((await t.run(ctx => ctx.db.get(podId)))?.grantedAt).toBeTruthy();
  charge.amount_refunded = 1500;
  refunds.push({ ...refunds[0], id: "re_rest", created: 2 });
  for (let i = 0; i < 2; i++) await notify("refund.created", refunds[1]);
  expect(fee.amount_refunded).toBe(43);
  expect(stripe.reverse.mock.calls.map(call => call[1].amount)).toEqual([21, 22]);
  expect(stripe.reverse).toHaveBeenLastCalledWith("fee_owned", { amount: 22 }, {
    idempotencyKey: "community-application-fee-refund:acct_club:re_rest",
  });
  if (subscription === "sub_main") {
    expect(await t.run(ctx => ctx.db.get(id))).toMatchObject({ status: "ended", riskAccessState: "revoked" });
    expect(await t.run(ctx => ctx.db.get(membershipId))).toMatchObject({ state: "payment_hold" });
  } else {
    expect(await t.run(ctx => ctx.db.get(podId))).toMatchObject({ status: "ended" });
    expect((await t.run(ctx => ctx.db.get(podId)))?.grantedAt).toBeUndefined();
    expect(stripe.stop).toHaveBeenCalledWith("sub_pod", {}, { stripeAccount: account });
    expect(await t.run(ctx => ctx.db.get(membershipId))).toMatchObject({ state: "active" });
  }
});

test("an ambiguous or mismatched invoice payment cannot remove access or reverse money", async () => {
  const { t, id, payment, notify, charge, refunds } = await refundFixture();
  charge.amount_refunded = charge.amount;
  for (const data of [
    [], [payment, payment], [{ ...payment, status: "open" }],
    [{ ...payment, payment: { ...payment.payment, payment_intent: "pi_other" } }],
    [{ ...payment, invoice: { ...payment.invoice, customer: "cus_elsewhere" } }],
    [{ ...payment, livemode: true }], [{ ...payment, amount_paid: 500 }],
  ]) {
    stripe.payments.mockResolvedValueOnce({ data, has_more: false });
    await notify("refund.created", refunds[0]);
  }
  expect(stripe.reverse).not.toHaveBeenCalled();
  expect(await t.run(ctx => ctx.db.get(id))).toMatchObject({ status: "past_due" });
});

test("a charge without expanded refunds reconciles all successful refunds, regardless of delivery order", async () => {
  const { t, id, notify, charge, refunds, fee } = await refundFixture();
  await notify("charge.refunded", charge);
  expect(stripe.refunds).toHaveBeenCalledWith({ charge: charge.id, limit: 100 }, { stripeAccount: account });
  expect(fee.amount_refunded).toBe(21);
  expect(await t.run(ctx => ctx.db.get(id))).toMatchObject({ status: "past_due" });
  // Stripe only orders timestamps to a second. A later refund can sort first.
  const second = { ...refunds[0], id: "re_again", status: "pending" };
  refunds.push(second);
  charge.amount_refunded = charge.amount;
  await notify("refund.created", second);
  await notify("charge.refunded", charge);
  expect(fee.amount_refunded).toBe(21);
  expect(await t.run(ctx => ctx.db.get(id))).toMatchObject({ status: "past_due" });
  second.status = "succeeded";
  await notify("charge.refunded", charge);
  await notify("refund.updated", second);
  await notify("refund.created", refunds[0]);
  expect(fee.amount_refunded).toBe(43);
  expect(stripe.reverse).toHaveBeenCalledTimes(2);
  expect(await t.run(ctx => ctx.db.get(id))).toMatchObject({ status: "ended", riskAccessState: "revoked" });
});

test("a fee already returned by Stripe is credited before PolyNet reverses the remainder", async () => {
  const { notify, charge, refunds, fee } = await refundFixture();
  fee.amount_refunded = 21;
  await notify("refund.created", refunds[0]);
  expect(stripe.reverse).not.toHaveBeenCalled();
  charge.amount_refunded = charge.amount;
  refunds.push({ ...refunds[0], id: "re_rest", created: 2 });
  await notify("charge.refunded", charge);
  expect(fee.amount_refunded).toBe(43);
  expect(stripe.reverse).toHaveBeenCalledTimes(1);
});

test("a replay of an old refund cannot revoke a newer verified renewal", async () => {
  const { t, id, userId, communityId, membershipId, notify, charge, refunds, fee } = await refundFixture();
  refunds[0].amount = charge.amount;
  await notify("charge.refunded", charge);
  expect(await t.run(ctx => ctx.db.get(membershipId))).toMatchObject({ state: "payment_hold" });
  await t.mutation(internal.communityCommerce.syncCommunitySubscriptionLifecycleInternal, {
    communityId, userId, source: "stripe", providerSubscriptionId: "sub_main", providerAccountId: account,
    status: "active", allowRiskRestoration: true, providerEventCreatedAt: now + 2000,
  });
  expect(await t.run(ctx => ctx.db.get(membershipId))).toMatchObject({ state: "active" });
  expect(await notify("refund.created", refunds[0])).toMatchObject({
    communityAccessResult: { ignored: true, reason: "community_subscription_refund_superseded" },
  });
  expect(await t.run(ctx => ctx.db.get(id))).toMatchObject({ status: "active", riskAccessState: "clear" });
  expect(await t.run(ctx => ctx.db.get(membershipId))).toMatchObject({ state: "active" });
  expect(fee.amount_refunded).toBe(43);
  expect(stripe.reverse).toHaveBeenCalledTimes(1);
  // At the same timestamp the refund still wins.
  await t.mutation(internal.communityCommerce.syncCommunitySubscriptionLifecycleInternal, {
    communityId, userId, source: "stripe", providerSubscriptionId: "sub_main", providerAccountId: account,
    status: "ended", revokedReason: "subscription_refunded", providerEventCreatedAt: now + 2000,
  });
  expect(await t.run(ctx => ctx.db.get(membershipId))).toMatchObject({ state: "payment_hold" });
});

test("after a lost Stripe response, reconcile the earlier claim before allocating the last cent", async () => {
  const { t, notify, charge, refunds, fee } = await refundFixture();
  await t.mutation(internal.communityApplicationFeeRefunds.claimCommunityApplicationFeeRefundInternal, {
    providerAccountId: account, providerChargeId: charge.id, providerApplicationFeeId: charge.application_fee,
    providerRefundId: refunds[0].id, amountBaseUnits: 21, requestedProviderRefundAmountBaseUnits: 21,
    currency: charge.currency, claimToken: "interrupted", nowMs: now - 360_000,
  });
  // The first request reached Stripe. Retrying its key returns the same receipt.
  fee.amount_refunded = 21;
  stripe.reverse.mockResolvedValueOnce({ id: "fr_existing" });
  refunds.push({ ...refunds[0], id: "re_earlier_sort" });
  await notify("charge.refunded", charge);
  expect(stripe.reverse.mock.calls.map(([, request, options]) => [request.amount, options.idempotencyKey])).toEqual([
    [21, "community-application-fee-refund:acct_club:re_half"],
    [22, "community-application-fee-refund:acct_club:re_earlier_sort"],
  ]);
  expect(fee.amount_refunded).toBe(43);
});

test("a refunded membership can stop its own Stripe renewal without access, a payment link or a new grant", async () => {
  const { t, id, userId, communityId, membershipId, member, owner, list, notify, charge, refunds } = await refundFixture();
  refunds[0].amount = charge.amount;
  await notify("charge.refunded", charge);
  const bills = await list();
  expect(bills).toMatchObject([{ id, status: "payment_hold", fullRefundAt: expect.any(Number), cancellation: null }]);
  const expectedBilling = { id, updatedAt: bills[0].updatedAt };
  const stop = () => member.mutation(api.communityAdmin.leaveCommunity, { communityId, expectedBilling });
  const checkout = () => t.query(internal.communityCommerce.getMemberCheckoutUpgradeEligibilityInternal, { communityId, userId });
  const invite = () => member.query(api.communityLanding.getCommunityLandingPage, { communitySlug: "club", authSubject: "member" });
  const chat = () => t.run(ctx => requireCommunityChatAccess({ ctx, userId, communityId }).then(() => true, () => false));
  expect(await chat()).toBe(false);
  expect(await checkout()).toMatchObject({ hasActiveStripeSubscription: true, hasCommunityAccess: false });
  expect(await invite()).toMatchObject({ viewer: { has_paid_subscription: true } });
  for (const mode of ["payment", "refresh"] as const) {
    await expect(member.action(api.communityMemberBilling.openMyBilling, { ...expectedBilling, mode })).rejects.toThrow("member_billing_changed");
  }
  expect(stripe.portal).not.toHaveBeenCalled();
  expect(stripe.retrieve).not.toHaveBeenCalled();
  await expect(owner.mutation(api.communityAdmin.leaveCommunity, { communityId, expectedBilling })).rejects.toThrow();
  await expect(member.mutation(api.communityAdmin.leaveCommunity, {
    communityId, expectedBilling: { id, updatedAt: expectedBilling.updatedAt - 1 },
  })).rejects.toThrow("member_billing_changed");
  expect(await stop()).toMatchObject({ ok: true, access_until: null });
  expect(await list()).toMatchObject([{ id, status: "payment_hold", cancellation: "pending" }]);
  expect((await checkout()).hasActiveStripeSubscription).toBe(true);
  const targets = [{ providerSubscriptionId: "sub_main", providerAccountId: account }];
  const scheduled = await t.run(ctx => ctx.db.system.query("_scheduled_functions").collect());
  expect(scheduled.filter(row => row.name.includes("cancelCommunitySubscriptionsAtPeriodEndInternal"))).toMatchObject([{ args: [{ targets }] }]);
  await notify("charge.refunded", charge);
  expect(await list()).toMatchObject([{ status: "payment_hold", cancellation: "pending" }]);
  await t.action(internal.communityAdmin.cancelCommunitySubscriptionsAtPeriodEndInternal, { targets });
  expect(stripe.cancel).toHaveBeenCalledWith("sub_main", { cancel_at_period_end: true }, { stripeAccount: account });
  expect(await list()).toMatchObject([{ status: "payment_hold", cancellation: "confirmed" }]);
  expect((await checkout()).hasActiveStripeSubscription).toBe(false);
  expect(await t.run(ctx => ctx.db.get(membershipId))).toMatchObject({ state: "payment_hold" });
  expect(await t.run(ctx => ctx.db.get(id))).toMatchObject({ status: "ended", riskAccessState: "revoked", cancelAtPeriodEnd: false });
  expect(await chat()).toBe(false);
  await notify("customer.subscription.deleted", providerSubscription("sub_main", "canceled"));
  const receipt = (await list())[0];
  expect(receipt).toMatchObject({ id, status: "payment_hold", fullRefundAt: bills[0].fullRefundAt, cancellation: "confirmed" });
  const selection = { id, updatedAt: receipt.updatedAt };
  await expect(member.mutation(api.communityAdmin.leaveCommunity, { communityId, expectedBilling: selection })).rejects.toThrow("member_billing_changed");
  for (const mode of ["payment", "refresh"] as const) {
    await expect(member.action(api.communityMemberBilling.openMyBilling, { ...selection, mode })).rejects.toThrow("member_billing_changed");
  }
  expect(await chat()).toBe(false);
  expect((await checkout()).hasActiveStripeSubscription).toBe(false);
  expect(await invite()).toMatchObject({ viewer: { has_paid_subscription: false } });
});

async function sellerRefundFixture() {
  const state = await refundFixture();
  const { t, communityId, owner, userId } = state;
  const sellerId = await t.run(async ctx => {
    const community = (await ctx.db.get(communityId))!;
    await ctx.db.patch(userId, { handle: "jules", normalizedHandle: "jules" });
    return ctx.db.insert("userStripeConnectAccounts", {
      userId: community.ownerId, stripeAccountId: account, accountType: "standard", status: "ready",
      detailsSubmitted: true, chargesEnabled: true, payoutsEnabled: true, requirementsCurrentlyDue: [],
      requirementsEventuallyDue: [], createdAt: now, updatedAt: now,
    });
  });
  const review = () => owner.query(api.communityMemberBilling.listMembershipRefunds, { communityId });
  return { ...state, review, sellerId };
}

test("a full refund leaves renewal unchanged until the connected owner confirms a stop for that exact receipt", async () => {
  const { t, owner, member, notify, charge, refunds, communityId, id, membershipId, list, review, sellerId } = await sellerRefundFixture();
  await notify("charge.refunded", charge);
  expect(await review()).toEqual([]);
  refunds[0].amount = charge.amount;
  await notify("refund.updated", refunds[0]);
  const [receipt] = await review();
  expect(receipt).toEqual({
    id, communityId, handle: "jules", updatedAt: expect.any(Number), fullRefundAt: Math.floor(now / 1000) * 1000,
    cancellation: null, status: "payment_hold",
  });
  const selected = { id, communityId, updatedAt: receipt.updatedAt, fullRefundAt: receipt.fullRefundAt };
  const stop = () => owner.mutation(api.communityMemberBilling.stopRefundedRenewal, selected);
  const scheduledStops = () => t.run(async ctx => (await ctx.db.system.query("_scheduled_functions").collect())
    .filter(row => row.name.includes("cancelCommunitySubscriptionsAtPeriodEndInternal")));
  await expect(member.query(api.communityMemberBilling.listMembershipRefunds, { communityId })).rejects.toThrow();
  await expect(member.mutation(api.communityMemberBilling.stopRefundedRenewal, selected)).rejects.toThrow();
  await expect(owner.mutation(api.communityMemberBilling.stopRefundedRenewal, { ...selected, updatedAt: receipt.updatedAt - 1 })).rejects.toThrow();
  await expect(owner.mutation(api.communityMemberBilling.stopRefundedRenewal, { ...selected, fullRefundAt: 0 })).rejects.toThrow();
  await t.run(ctx => ctx.db.patch(sellerId, { stripeAccountId: "acct_other" }));
  expect(await review()).toEqual([]);
  await expect(stop()).rejects.toThrow();
  await t.run(ctx => ctx.db.patch(sellerId, { stripeAccountId: account, deauthorizedAt: now }));
  await expect(stop()).rejects.toThrow();
  await t.run(ctx => ctx.db.patch(sellerId, { deauthorizedAt: undefined }));
  expect(await scheduledStops()).toEqual([]);
  expect(stripe.cancel).not.toHaveBeenCalled();
  expect(stripe.stop).not.toHaveBeenCalled();
  await stop();
  await expect(stop()).rejects.toThrow("member_billing_changed");
  const targets = [{ providerSubscriptionId: "sub_main", providerAccountId: account }];
  expect(await scheduledStops()).toMatchObject([{ args: [{ targets }] }]);
  for (const read of [list, review]) expect(await read()).toMatchObject([{ id, cancellation: "pending" }]);
  await t.action(internal.communityAdmin.cancelCommunitySubscriptionsAtPeriodEndInternal, { targets });
  expect(stripe.cancel).toHaveBeenCalledTimes(1);
  for (const read of [list, review]) expect(await read()).toMatchObject([{ id, cancellation: "confirmed" }]);
  expect(await t.run(ctx => ctx.db.get(membershipId))).toMatchObject({ state: "payment_hold" });
  expect(stripe.portal).not.toHaveBeenCalled();
});

test.each(["before", "after", "delivered late"])("Stripe dashboard stop %s a full refund keeps the same renewal result", async order => {
  const { t, review, list, id, userId, communityId, charge, refunds, notify } = await sellerRefundFixture();
  const sync = (stop: boolean, offset: number) => t.mutation(internal.communityCommerce.syncCommunitySubscriptionLifecycleInternal, {
    communityId, userId, source: "stripe", providerAccountId: account, providerSubscriptionId: "sub_main",
    status: stop ? "cancel_at_period_end" : "active", cancelAtPeriodEnd: stop,
    providerEventCreatedAt: now + offset, nowMs: now + offset,
  });
  if (order === "before") await sync(true, -2000);
  refunds[0].amount = charge.amount;
  await notify("charge.refunded", charge);
  if (order !== "before") await sync(true, order === "delivered late" ? -2000 : 2000);
  await notify("charge.refunded", charge);
  for (const read of [list, review]) expect(await read()).toMatchObject([{ id, status: "payment_hold", cancellation: "confirmed" }]);
  expect(await t.run(ctx => ctx.db.get(id))).toMatchObject({ status: "ended", cancelAtPeriodEnd: false });
  expect((await sync(false, -3000)).ignored).toBe(true);
  expect(await list()).toMatchObject([{ cancellation: "confirmed" }]);
  await sync(false, 3000);
  expect(await list()).toMatchObject([{ cancellation: null, status: "payment_hold" }]);
  await t.mutation(internal.communityCommerce.syncCommunitySubscriptionLifecycleInternal, {
    communityId, userId, source: "stripe", providerAccountId: account, providerSubscriptionId: "sub_main",
    status: "active", allowRiskRestoration: true, providerEventCreatedAt: now + 4000,
  });
  expect(await review()).toEqual([]);
  expect((await list())[0].fullRefundAt).toBeUndefined();
});

test("a replacement purchase retires the old refund selection and ignores an in-flight old refund notice", async () => {
  const { t, owner, userId, communityId, membershipId, id, charge, refunds, review, notify } = await sellerRefundFixture();
  refunds[0].amount = charge.amount;
  await notify("charge.refunded", charge);
  await notify("customer.subscription.deleted", providerSubscription("sub_main", "canceled"));
  const [prior] = await review();
  expect(prior.cancellation).toBe("confirmed");
  await t.run(async ctx => {
    const previous = (await ctx.db.get(id))!;
    await ctx.db.patch(membershipId, { state: "active", revokedAt: undefined, revokedReason: undefined });
    await createCommunitySubscriptionForMembership({
      ctx, communityId, membershipId, userId, providerAccountId: account, providerSubscriptionId: "sub_new",
      providerCustomerId: "cus_member", pricePointId: previous.pricePointId, currentPeriodEndAt: end, nowMs: now + 3000,
    });
  });
  expect(await review()).toEqual([]);
  await expect(owner.mutation(api.communityMemberBilling.stopRefundedRenewal, {
    communityId, id, updatedAt: prior.updatedAt, fullRefundAt: prior.fullRefundAt,
  })).rejects.toThrow("member_billing_changed");
  const late = await t.mutation(internal.communityCommerce.syncCommunitySubscriptionLifecycleInternal, {
    communityId, userId, source: "stripe", providerAccountId: account, providerSubscriptionId: "sub_main",
    status: "ended", revokedReason: "subscription_refunded", providerEventCreatedAt: now + 4000,
  });
  expect(late).toMatchObject({ ignored: true, reason: "community_subscription_replaced" });
  const replacement = await t.run(ctx => ctx.db.get(id));
  expect(replacement).toMatchObject({ status: "active", providerSubscriptionId: "sub_new", riskAccessState: "clear" });
  expect(replacement?.fullRefundAt).toBeUndefined();
  expect(replacement?.cancelRequestedAt).toBeUndefined();
  expect(stripe.cancel).not.toHaveBeenCalled();
});

test("disputes alone never offer the seller a refund decision", async () => {
  const { t, id, owner, list, review, communityId, notify, charge } = await sellerRefundFixture();
  await notify("charge.dispute.created", { id: "dp_member", charge: charge.id });
  const [held] = await list();
  expect(held.status).toBe("payment_hold");
  expect(held.fullRefundAt).toBeUndefined();
  expect(await review()).toEqual([]);
  await expect(owner.mutation(api.communityMemberBilling.stopRefundedRenewal, {
    id, communityId, updatedAt: held.updatedAt, fullRefundAt: now,
  })).rejects.toThrow("member_billing_changed");
  expect(await t.run(ctx => ctx.db.get(id))).toMatchObject({ riskAccessState: "revoked" });
});

test("a held payment only permits a stop for the current payer of an available community", async () => {
  const { t, id, userId, communityId, membershipId, member, list } = await fixture();
  await t.run(async ctx => {
    await ctx.db.patch(id, { status: "ended", riskAccessState: "revoked" });
    await ctx.db.patch(membershipId, { state: "payment_hold" });
  });
  const stop = () => member.mutation(api.communityAdmin.leaveCommunity, { communityId, expectedBilling: { id, updatedAt: now } });
  expect(await list()).toMatchObject([{ status: "payment_hold" }]);
  await t.run(ctx => ctx.db.patch(membershipId, { state: "removed" }));
  expect(await list()).toEqual([]);
  await expect(stop()).rejects.toThrow("member_billing_changed");
  await t.run(async ctx => {
    await ctx.db.patch(membershipId, { state: "payment_hold" });
    await ctx.db.patch(communityId, { lifecycleStatus: "archived" });
  });
  expect(await list()).toEqual([]);
  await expect(stop()).rejects.toThrow("member_billing_changed");
  await t.run(async ctx => {
    await ctx.db.patch(communityId, { lifecycleStatus: "active" });
    await ctx.db.patch(id, { providerCanceled: true });
  });
  expect(await list()).toEqual([]);
  await expect(stop()).rejects.toThrow("member_billing_changed");
  await t.run(async ctx => {
    await ctx.db.patch(id, { providerCanceled: false });
    const community = await ctx.db.get(communityId);
    expect(community!.ownerId).not.toBe(userId);
    await ctx.db.insert("communityStripeCustomers", {
      userId: community!.ownerId, provider: "stripe", providerAccountId: account,
      providerCustomerId: "cus_member", createdAt: now, updatedAt: now,
    });
  });
  expect(await list()).toEqual([]);
  await expect(stop()).rejects.toThrow("member_billing_changed");
  expect(await t.run(ctx => ctx.db.system.query("_scheduled_functions").collect())).toEqual([]);
});

test("disputes use the same invoice payment lookup and still support a legacy charge's invoice", async () => {
  const { t, id, notify, charge } = await refundFixture();
  await notify("charge.dispute.created", { id: "dp_member", charge: charge.id });
  expect(await t.run(ctx => ctx.db.get(id))).toMatchObject({ status: "ended", riskAccessState: "revoked" });
  expect(stripe.payments).toHaveBeenCalledTimes(1);
  stripe.charge.mockResolvedValue({ ...charge, invoice: "in_member" });
  await notify("charge.dispute.created", { id: "dp_legacy", charge: charge.id });
  expect(stripe.invoice).toHaveBeenCalledWith("in_member", {}, { stripeAccount: account });
  expect(stripe.payments).toHaveBeenCalledTimes(1);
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

test("refreshing a failed pod renewal preserves its last paid date", async () => {
  const { podId, t, open } = await fixture();
  const previousEnd = now - 1000;
  await t.run(ctx => ctx.db.patch(podId, { currentPeriodEndAt: previousEnd }));
  expect(await open(podId, "refresh")).toEqual({ url: null });
  expect(await t.run(ctx => ctx.db.get(podId))).toMatchObject({ currentPeriodEndAt: previousEnd, status: "past_due" });
});
