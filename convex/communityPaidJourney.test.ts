import Stripe from "stripe";
import { convexTest } from "convex-test";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { PLATFORM_LEGAL_DOCUMENTS } from "../shared/legalDocuments";
import { api, internal } from "./_generated/api";
import schema from "./schema";

// The SDK signs test events and the real webhook route verifies them. Only
// outbound Stripe operations are simulated. Nothing leaves this test database.
const modules = import.meta.glob(["./**/*.ts", "!./**/*.test.ts"]);
const stripe = vi.hoisted(() => ({
  products: { create: vi.fn() },
  prices: { create: vi.fn() },
  checkout: { sessions: { create: vi.fn(), retrieve: vi.fn() } },
  subscriptions: { retrieve: vi.fn(), update: vi.fn(), cancel: vi.fn() },
  charges: { retrieve: vi.fn() },
  invoices: { retrieve: vi.fn() },
  invoicePayments: { list: vi.fn() },
  refunds: { list: vi.fn() },
  applicationFees: { retrieve: vi.fn(), createRefund: vi.fn() },
}));
vi.mock("./stripeCore", async original => ({
  ...await original<typeof import("./stripeCore")>(),
  getStripeClient: () => stripe,
}));

const start = Date.UTC(2026, 10, 1);
const day = 86_400_000;
const account = "acct_pilot";
const customer = "cus_pilot";
const subscription = "sub_pilot";
const memberEmail = "member@example.com";
const invoiceUrl = "https://invoice.stripe.com/i/pilot";
const testSigningKey = "whsec_connect_fixture";

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(start);
  vi.stubEnv("ARX_PUBLIC_APP_URL", "https://www.polynet.ai");
  vi.stubEnv("ARX_AUTH_BRIDGE_SECRET", "fixture");
  vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_fixture");
  vi.stubEnv("STRIPE_WEBHOOK_SECRET", "whsec_platform_fixture");
  vi.stubEnv("STRIPE_CONNECT_WEBHOOK_SECRET", testSigningKey);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});

function invoice(period: number, paid: boolean) {
  return {
    id: "in_" + period, object: "invoice", livemode: false, customer, currency: "usd", status: paid ? "paid" : "open",
    amount_paid: paid ? 2950 : 0, amount_remaining: paid ? 0 : 2950,
    billing_reason: period ? "subscription_cycle" : "subscription_create",
    parent: { type: "subscription_details", subscription_details: { subscription } },
    hosted_invoice_url: invoiceUrl,
  };
}

function providerRecord(period: number, paid: boolean, stopping = false) {
  return {
    id: subscription, object: "subscription", customer, status: paid ? "active" : "past_due",
    cancel_at_period_end: stopping, latest_invoice: invoice(period, paid),
    items: { data: [{ price: { id: "price_pilot" },
      current_period_start: (start + 30 * day * period) / 1000,
      current_period_end: (start + 30 * day * (period + 1)) / 1000,
    }] },
  };
}

async function paidCheckout(deferSignIn = false) {
  const t = convexTest(schema, modules);
  await t.run(async ctx => {
    for (const handle of ["founder", "member"]) {
      const email = handle + "@example.com";
      const userId = await ctx.db.insert("users", {
        authSubject: handle, displayName: handle, handle, normalizedHandle: handle, email,
        normalizedEmail: email, emailVerifiedAt: start, createdAt: start, updatedAt: start,
      });
      if (handle !== "founder") continue;
      await ctx.db.insert("userProfileDetails", { userId, displayName: handle, avatarUrl: "https://example.com/f.png", createdAt: start, updatedAt: start });
      for (const doc of PLATFORM_LEGAL_DOCUMENTS) {
        await ctx.db.insert("legalAcceptances", { userId, documentKey: doc.key, documentVersion: doc.version, acceptedAt: start, source: "test", createdAt: start });
      }
      await ctx.db.insert("userStripeConnectAccounts", {
        userId, stripeAccountId: account, accountType: "express", country: "US", status: "ready",
        detailsSubmitted: true, chargesEnabled: true, payoutsEnabled: true, transfersEnabled: true,
        requirementsCurrentlyDue: [], requirementsEventuallyDue: [], createdAt: start, updatedAt: start,
      });
    }
  });
  const owner = t.withIdentity({ subject: "founder" });
  const member = t.withIdentity({ subject: "member" });
  const communitySlug = "morning-club";
  const created = await owner.mutation(api.communityLifecycle.createCommunity, {
    name: "Pilot", slug: communitySlug, launch: { about: "Morning sessions", monthlyCents: 2950, listed: false },
  });
  const communityId = created.id as any;
  const app = await owner.mutation(api.connectedApps.registerConnectedApp, {
    name: "Club app", communityId, appUrl: "https://club.example.com",
  });
  const bill = async () => (await member.query(api.communityMemberBilling.listMySubscriptions, {}))[0];
  const access = async (allowed: boolean) => {
    expect(await t.query(internal.connectedApps.accessForEmailInternal, { communityId, email: memberEmail }))
      .toMatchObject({ allowed });
    expect((await member.query(api.communityAccessQueries.getMyCommunityAccessBySlug, { communitySlug }))?.can_read_chat).toBe(allowed);
  };
  const event = async (type: string, object: object, id = type, expectedStatus = 200) => {
    const payload = JSON.stringify({
      id: "evt_" + id, object: "event", account, type, created: Date.now() / 1000, livemode: false, data: { object },
    });
    const signature = await Stripe.webhooks.generateTestHeaderStringAsync({ payload, secret: testSigningKey });
    const res = await t.fetch("/billing/stripe_webhook", {
      method: "POST", body: payload, headers: { "stripe-signature": signature, "content-type": "application/json" },
    });
    const result = await res.json();
    expect(res.status, JSON.stringify(result)).toBe(expectedStatus);
    return result;
  };
  stripe.products.create.mockResolvedValue({ id: "prod_pilot" });
  stripe.prices.create.mockResolvedValue({ id: "price_pilot" });
  const initialSession = { id: "cs_pilot", url: "https://checkout.stripe.com/c/pay/pilot", payment_status: "unpaid" };
  stripe.checkout.sessions.create.mockResolvedValue(initialSession);
  const checkout = await t.fetch("/runtime/landing/guest-checkout", {
    method: "POST", headers: { "x-arx-auth-bridge-secret": "fixture", "content-type": "application/json" },
    body: JSON.stringify({ communitySlug, billingPeriod: "monthly", visitorHash: "a".repeat(64), appId: app.app_id }),
  });
  const started = await checkout.json();
  expect(checkout.status, started.code).toBe(200);
  expect(stripe.prices.create.mock.calls[0][0]).toMatchObject({ currency: "usd", unit_amount: 2950 });
  const [params, options] = stripe.checkout.sessions.create.mock.calls[0];
  expect(params).toMatchObject({
    client_reference_id: started.session_id, line_items: [{ price: "price_pilot", quantity: 1 }],
    subscription_data: { application_fee_percent: 2.9 },
    success_url: "https://www.polynet.ai/c/morning-club?checkout=" + started.session_id + "&app=" + app.app_id,
  });
  expect(options.stripeAccount).toBe(account);

  // Rename while the buyer is away. Returning to the old URL cannot grant access.
  const settings = await owner.query(api.communityLifecycle.getCommunitySettings, { communityId });
  await owner.mutation(api.communityLifecycle.saveCommunitySettings, {
    communityId, name: settings.name, slug: "renamed-club", monthlyAmountBaseUnits: 2950, expectedSettingsRevision: settings.settings_revision,
  });
  const finish = () => member.action(api.communityLanding.finishCommunityLandingCheckout, {
    communitySlug, sessionId: started.session_id, buyerSecret: started.buyer_secret, authSubject: "member",
  });
  stripe.checkout.sessions.retrieve.mockResolvedValue(initialSession);
  if (!deferSignIn) expect(await finish()).toEqual({ status: "pending" });
  await access(false);
  const paid = { ...initialSession, client_reference_id: started.session_id, metadata: params.metadata,
    payment_status: "paid", subscription, customer, customer_details: { email: deferSignIn ? "guest@example.com" : memberEmail } };
  stripe.checkout.sessions.retrieve.mockResolvedValue(paid);
  stripe.subscriptions.retrieve.mockResolvedValue(providerRecord(0, true));
  vi.setSystemTime(start + 10_000);
  await event("checkout.session.completed", paid);
  await event("checkout.session.completed", paid);
  return { t, access, event, bill, member, communityId, finish };
}

async function purchase() {
  const { t, access, event, bill, member, communityId, finish } = await paidCheckout();
  expect(await finish()).toEqual({ status: "joined" });
  await access(true);
  const subscriptions = await t.run(ctx => ctx.db.query("communitySubscriptions").collect());
  expect(subscriptions).toHaveLength(1);
  expect(subscriptions[0]).toMatchObject({ providerAccountId: account, providerCustomerId: customer, providerSubscriptionId: subscription });
  expect(await bill()).toMatchObject({ amount: 2950, status: "active", periodEnd: start + 30 * day });
  return { t, member, communityId, bill, access, event, finish, subscriptionId: subscriptions[0]._id };
}

test("a failed renewal uses the original invoice, observes renewal grace, recovers, then stops exactly at period end", async () => {
  const { t, member, communityId, bill, access, event, subscriptionId } = await purchase();
  vi.setSystemTime(start + 30 * day + 1000);
  stripe.subscriptions.retrieve.mockResolvedValue(providerRecord(1, false));
  await event("invoice.payment_failed", invoice(1, false));
  const failed = await bill();
  expect(failed).toMatchObject({ status: "past_due", periodEnd: start + 30 * day });
  expect(await member.action(api.communityMemberBilling.openMyBilling, {
    id: subscriptionId, updatedAt: failed.updatedAt, mode: "refresh",
  })).toEqual({ url: null });
  expect((await bill()).periodEnd).toBe(start + 30 * day);
  await access(true);
  vi.setSystemTime(start + 32 * day + 1000);
  await access(false);
  expect(await member.action(api.communityMemberBilling.openMyBilling, {
    id: subscriptionId, updatedAt: (await bill()).updatedAt, mode: "payment",
  })).toEqual({ url: invoiceUrl });
  expect(stripe.checkout.sessions.create).toHaveBeenCalledTimes(1);
  stripe.subscriptions.retrieve.mockResolvedValue(providerRecord(1, true));
  await event("invoice.paid", invoice(1, true));
  await access(true);
  const recovered = await bill();
  expect(recovered).toMatchObject({ id: failed.id, status: "active", periodEnd: start + 60 * day });
  await member.mutation(api.communityAdmin.leaveCommunity, {
    communityId, expectedBilling: { id: subscriptionId, updatedAt: recovered.updatedAt },
  });
  expect((await bill()).cancellation).toBe("pending");
  stripe.subscriptions.update.mockResolvedValue(providerRecord(1, true, true));
  await t.action(internal.communityAdmin.cancelCommunitySubscriptionsAtPeriodEndInternal, {
    targets: [{ providerAccountId: account, providerSubscriptionId: subscription }],
  });
  expect((await bill()).cancellation).toBe("confirmed");
  vi.setSystemTime(start + 60 * day - 1);
  await access(true);
  vi.setSystemTime(start + 60 * day + 1);
  await access(false);
});

function prepareRefund() {
  const charge = { id: "ch_pilot", livemode: false, currency: "usd", customer, payment_intent: "pi_pilot", application_fee: "fee_pilot", amount: 2950, amount_refunded: 1475 };
  const fee = { id: "fee_pilot", account, charge: charge.id, currency: "usd", amount: 86, amount_refunded: 0 };
  const partial = { id: "re_first", created: Date.now() / 1000, charge: charge.id, amount: 1475, status: "succeeded" };
  stripe.charges.retrieve.mockResolvedValue(charge);
  stripe.invoices.retrieve.mockResolvedValue(invoice(0, true));
  stripe.invoicePayments.list.mockResolvedValue({ has_more: false, data: [{
    invoice: "in_0", livemode: false, status: "paid", payment: { type: "payment_intent", payment_intent: charge.payment_intent }, amount_paid: 2950, currency: "usd",
  }] });
  stripe.refunds.list.mockResolvedValue({ data: [partial], has_more: false });
  stripe.applicationFees.retrieve.mockResolvedValue(fee);
  stripe.applicationFees.createRefund.mockImplementation(async (_id, { amount }) => {
    fee.amount_refunded += amount;
    return { id: "fr_" + fee.amount_refunded };
  });
  return { charge, partial, fee };
}

test("an unclaimed checkout proves the exact seller, customer and subscription together", async () => {
  const { t } = await paidCheckout(true);
  const match = { providerAccountId: account, providerCustomerId: customer, providerSubscriptionId: subscription };
  const lookup = (fields: Partial<typeof match>) =>
    t.query(internal.communityCheckoutBuyer.hasCompletedGuestPaymentInternal, { ...match, ...fields });
  expect(await lookup({})).toBe(true);
  expect(await lookup({ providerAccountId: "acct_other" })).toBe(false);
  expect(await lookup({ providerCustomerId: "cus_other" })).toBe(false);
  expect(await lookup({ providerSubscriptionId: "sub_other" })).toBe(false);
});

test("a refund before sign-in stops the exact guest subscription once, closes access and returns the fee", async () => {
  const { t, access, event, finish } = await paidCheckout(true);
  const sessions = () => t.run(ctx => ctx.db.query("checkoutSessions").first());
  expect((await sessions())?.ownerUserId).toBeUndefined();
  vi.setSystemTime(start + day);
  const { charge, partial, fee } = prepareRefund();
  charge.amount_refunded = charge.amount;
  const full = { ...partial, amount: charge.amount };
  stripe.refunds.list.mockResolvedValue({ data: [full], has_more: false });
  stripe.subscriptions.cancel.mockImplementation(async () => {
    const canceled = { ...providerRecord(0, true), status: "canceled" };
    stripe.subscriptions.retrieve.mockResolvedValue(canceled);
    return canceled;
  });
  await event("refund.created", full);
  await event("charge.refunded", charge);
  expect(stripe.subscriptions.cancel).toHaveBeenCalledTimes(1);
  expect(stripe.subscriptions.cancel).toHaveBeenCalledWith(subscription, {}, { stripeAccount: account });
  expect((await sessions())?.communityHold).toBe("refunded");
  expect(await finish()).toEqual({ status: "refunded" });
  expect(await finish()).toEqual({ status: "refunded" });
  await access(false);
  expect(await t.run(ctx => ctx.db.query("communitySubscriptions").collect())).toEqual([]);
  expect(fee.amount_refunded).toBe(86);
  expect(stripe.applicationFees.createRefund).toHaveBeenCalledTimes(1);
});

test("overlapping refund and charge notices both finish with one fee reversal", async () => {
  const { t, event, access } = await paidCheckout(true);
  const { charge, partial, fee } = prepareRefund();
  charge.amount_refunded = charge.amount;
  const full = { ...partial, amount: charge.amount };
  stripe.refunds.list.mockResolvedValue({ data: [full], has_more: false });
  stripe.subscriptions.cancel.mockImplementation(async () => {
    const canceled = { ...providerRecord(0, true), status: "canceled" };
    stripe.subscriptions.retrieve.mockResolvedValue(canceled);
    return canceled;
  });
  // Start the second signed delivery while Stripe is still reversing the fee.
  vi.useRealTimers();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(start + day);
  let started!: () => void;
  const reversing = new Promise<void>(resolve => { started = resolve; });
  stripe.applicationFees.createRefund.mockImplementationOnce(async (_id, { amount }) => {
    started();
    await new Promise(resolve => setTimeout(resolve, 150));
    fee.amount_refunded += amount;
    return { id: "fr_overlap" };
  });
  const first = event("refund.created", full);
  await reversing;
  const [, replay] = await Promise.all([first, event("charge.refunded", charge)]);
  expect(replay.applicationFeeRefundResult.processed).toEqual([{ provider_refund_id: full.id, duplicate: true }]);
  expect(stripe.subscriptions.cancel).toHaveBeenCalledTimes(1);
  expect(stripe.applicationFees.createRefund).toHaveBeenCalledTimes(1);
  expect(fee.amount_refunded).toBe(86);
  expect(await t.run(ctx => ctx.db.query("communityApplicationFeeRefunds").unique()))
    .toMatchObject({ status: "succeeded", providerRefundedAmountBaseUnits: 86 });
  await access(false);
});

test("a stalled fee lock still asks Stripe to retry without taking over the other delivery", async () => {
  const { t, event, access } = await purchase();
  const { partial, fee } = prepareRefund();
  const locks = internal.communityApplicationFeeRefunds;
  const held = { providerApplicationFeeId: fee.id, claimToken: "other-delivery" };
  await t.mutation(locks.claimCommunityApplicationFeeRefundLockInternal, {
    ...held, providerAccountId: account, nowMs: Date.now(),
  });
  // Signing and verifying the event can finish after a one-off timer drain.
  // Advance each retry as the webhook schedules it, leaving the other lock held.
  vi.setTimerTickMode("nextTimerAsync");
  const before = Date.now();
  const response = await event("refund.created", partial, "stalled", 400);
  vi.setTimerTickMode("manual");
  expect(Date.now()).toBeGreaterThan(before);
  expect(response).toMatchObject({ code: "community_application_fee_refund_lock_busy" });
  expect(stripe.applicationFees.createRefund).not.toHaveBeenCalled();
  await expect(t.mutation(locks.releaseCommunityApplicationFeeRefundLockInternal, {
    ...held, nowMs: Date.now(),
  })).resolves.toEqual({ ok: true });
  await event("refund.created", partial, "stalled");
  expect(fee.amount_refunded).toBe(43);
  expect(stripe.applicationFees.createRefund).toHaveBeenCalledTimes(1);
  await access(true);
});

test("a failed stop keeps the guest blocked and a Stripe retry finishes it without a second fee refund", async () => {
  const { t, event, access } = await paidCheckout(true);
  const { charge, partial, fee } = prepareRefund();
  const full = { ...partial, amount: charge.amount };
  charge.amount_refunded = charge.amount;
  stripe.refunds.list.mockResolvedValue({ data: [full], has_more: false });
  stripe.subscriptions.cancel.mockRejectedValueOnce(new Error("synthetic_stop_failure")).mockResolvedValueOnce({ status: "canceled" });
  await event("charge.refunded", charge, "stop-retry", 400);
  expect((await t.run(ctx => ctx.db.query("checkoutSessions").unique()))?.communityHold).toBe("refunded");
  await access(false);
  await event("charge.refunded", charge, "stop-retry");
  expect(stripe.subscriptions.cancel).toHaveBeenCalledTimes(2);
  expect(fee.amount_refunded).toBe(86);
  expect(stripe.applicationFees.createRefund).toHaveBeenCalledTimes(1);
});

test("neither partial refunds nor a legacy invoice with a different customer can stop an unclaimed subscription", async () => {
  const { event, access } = await paidCheckout(true);
  const { charge, partial } = prepareRefund();
  await event("refund.created", partial);
  expect(stripe.subscriptions.cancel).not.toHaveBeenCalled();
  stripe.refunds.list.mockResolvedValue({ data: [{ ...partial, amount: charge.amount }], has_more: false });
  await event("charge.refunded", { ...charge, amount_refunded: charge.amount, customer: "cus_elsewhere", invoice: "in_0" });
  expect(stripe.subscriptions.cancel).not.toHaveBeenCalled();
  await access(false);
});

test("modern Stripe refunds retain partial access, reverse fees once, and close both doors on full refund", async () => {
  const { t, access, event, finish } = await purchase();
  vi.setSystemTime(start + day);
  const { charge, partial, fee } = prepareRefund();
  await event("refund.created", partial);
  await access(true);
  expect(fee.amount_refunded).toBe(43);
  vi.setSystemTime(start + 2 * day);
  const rest = { ...partial, id: "re_last", created: Date.now() / 1000 };
  charge.amount_refunded = charge.amount;
  const pending = { ...rest, status: "pending" };
  stripe.refunds.list.mockResolvedValue({ data: [pending, partial], has_more: false });
  await event("refund.created", pending, "refund_pending");
  await event("charge.refunded", charge, "charge_pending");
  expect(fee.amount_refunded).toBe(43);
  await access(true);
  stripe.refunds.list.mockResolvedValue({ data: [rest, partial], has_more: false });
  await event("charge.refunded", charge);
  await access(false);
  expect(await finish()).toEqual({ status: "inactive" });
  await access(false);
  await event("refund.updated", rest);
  expect(fee.amount_refunded).toBe(86);
  expect(stripe.applicationFees.createRefund).toHaveBeenCalledTimes(2);
  expect(stripe.subscriptions.cancel).not.toHaveBeenCalled();
  expect(stripe.invoicePayments.list).toHaveBeenCalledWith(expect.objectContaining({
    payment: { type: "payment_intent", payment_intent: charge.payment_intent },
  }), { stripeAccount: account });
  const rows = await t.run(ctx => ctx.db.query("communityApplicationFeeRefunds").collect());
  expect(rows).toHaveLength(2);
  for (const row of rows) expect(row).toMatchObject({ status: "succeeded", amountBaseUnits: 43, providerRefundedAmountBaseUnits: 43 });
});

test("a split payment is never attributed by guessing and old direct invoice references still work", async () => {
  const { event, access } = await purchase();
  vi.setSystemTime(start + day);
  vi.stubEnv("STRIPE_CONNECT_CLIENT_ID", "ca_TestPilot");
  const charge = { id: "ch_demo", livemode: false, application: "ca_TestPilot", currency: "usd", customer, payment_intent: "pi_demo", amount: 2950, amount_refunded: 2950 };
  const refund = { id: "re_demo", charge: charge.id, amount: charge.amount, created: Date.now() / 1000, status: "succeeded" };
  const payment = { invoice: "in_0", livemode: false, payment: { type: "payment_intent", payment_intent: charge.payment_intent },
    amount_paid: 1475, currency: "usd", status: "paid" };
  stripe.invoicePayments.list.mockResolvedValue({ data: [payment, { ...payment, invoice: "in_other" }], has_more: false });
  stripe.invoices.retrieve.mockResolvedValue(invoice(0, true));
  stripe.refunds.list.mockResolvedValue({ data: [refund], has_more: false });
  await event("charge.refunded", charge);
  await access(true);
  expect(stripe.invoicePayments.list).toHaveBeenCalledTimes(1);
  expect(stripe.invoices.retrieve).not.toHaveBeenCalled();
  await event("charge.refunded", { ...charge, invoice: "in_0" }, "legacy");
  await access(false);
  expect(stripe.invoicePayments.list).toHaveBeenCalledTimes(1);
  expect(stripe.invoices.retrieve).toHaveBeenCalledWith("in_0", {}, { stripeAccount: account });
});
