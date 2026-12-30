import Stripe from "stripe";
import { connect } from "../packages/app-sdk/src/browser";
import { createPolynetApp } from "../packages/app-sdk/src/client";
import { planAuthorizationPath } from "../shared/publicPlanJoin";
import { convexTest } from "convex-test";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { PLATFORM_LEGAL_DOCUMENTS } from "../shared/legalDocuments";
import { api, internal } from "./_generated/api";
import schema from "./schema";

// The SDK signs test events and the real webhook route verifies them. Only
// outbound Stripe operations are simulated. Nothing leaves this test database.
const modules = import.meta.glob(["./**/*.ts", "!./**/*.test.ts"]);
const stripe = vi.hoisted(() => ({
  accounts: { retrieve: vi.fn(), listExternalAccounts: vi.fn() },
  products: { create: vi.fn() },
  customers: { create: vi.fn(), retrieve: vi.fn() },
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

async function setup(privateEntry = false) {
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
    name: "Pilot", slug: communitySlug, launch: { about: "Morning sessions", monthlyCents: privateEntry ? 4700 : 2950, listed: false },
  });
  const communityId = created.id as any;
  const app = await owner.mutation(api.connectedApps.registerConnectedApp, {
    name: "Club app", communityId, appUrl: "https://club.example.com",
    ...(privateEntry ? { webhookUrl: "https://club.example.com/updates" } : {}),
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
  const initialSession = { id: "cs_pilot", mode: "subscription", livemode: false, url: "https://checkout.stripe.com/c/pay/pilot", payment_status: "unpaid" };
  stripe.checkout.sessions.create.mockResolvedValue(initialSession);
  return { t, owner, member, communityId, communitySlug, app, access, event, bill, initialSession };
}

async function paidCheckout(deferSignIn = false) {
  const { t, owner, member, communityId, communitySlug, app, access, event, bill, initialSession } = await setup();
  const checkout = await t.fetch("/runtime/landing/guest-checkout", {
    method: "POST", headers: { "x-arx-auth-bridge-secret": "fixture", "content-type": "application/json" },
    body: JSON.stringify({ communitySlug, billingPeriod: "monthly", visitorHash: "a".repeat(64), appId: app.app_id }),
  });
  const started = await checkout.json();
  expect(checkout.status, started.code).toBe(200);
  expect(stripe.prices.create.mock.calls[0][0]).toMatchObject({ currency: "usd", unit_amount: 2950 });
  const [params, options] = stripe.checkout.sessions.create.mock.calls[0];
  expect(params.cancel_url).toContain("&period=monthly");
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
  const proof = () => t.query(internal.connectedApps.accessForEmailInternal, {
    communityId, email: memberEmail, checkoutAppId: app.app_id,
  });
  return { t, access, event, bill, member, communityId, finish, proof };
}

async function purchase() {
  const { t, access, event, bill, member, communityId, finish, proof } = await paidCheckout();
  expect(await finish()).toEqual({ status: "joined" });
  await access(true);
  const subscriptions = await t.run(ctx => ctx.db.query("communitySubscriptions").collect());
  expect(subscriptions).toHaveLength(1);
  expect(subscriptions[0]).toMatchObject({ providerAccountId: account, providerCustomerId: customer, providerSubscriptionId: subscription });
  expect(await bill()).toMatchObject({ amount: 2950, status: "active", periodEnd: start + 30 * day });
  return { t, member, communityId, bill, access, event, finish, proof, subscriptionId: subscriptions[0]._id };
}

test("a failed renewal uses the original invoice, observes renewal grace, recovers, then stops exactly at period end", async () => {
  const { t, member, communityId, bill, access, event, subscriptionId, proof } = await purchase();
  const first = await proof();
  expect(first).toMatchObject({ monthly_funding: { start_ms: start, reference: expect.stringMatching(/^[a-f0-9]{64}$/) } });
  expect(JSON.stringify(first)).not.toContain(subscription);
  expect(JSON.stringify(first)).not.toContain(account);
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
  expect(await proof()).toEqual(first);
  vi.setSystemTime(start + 32 * day + 1000);
  await access(false);
  expect(await member.action(api.communityMemberBilling.openMyBilling, {
    id: subscriptionId, updatedAt: (await bill()).updatedAt, mode: "payment",
  })).toEqual({ url: invoiceUrl });
  expect(stripe.checkout.sessions.create).toHaveBeenCalledTimes(1);
  stripe.subscriptions.retrieve.mockResolvedValue(providerRecord(1, true));
  await event("invoice.paid", invoice(1, true));
  await access(true);
  const renewed = await proof();
  expect(renewed).toMatchObject({ monthly_funding: { start_ms: start + 30 * day } });
  if (!("monthly_funding" in renewed && "monthly_funding" in first)) throw new Error("missing funding");
  expect(renewed.monthly_funding?.reference).not.toBe(first.monthly_funding?.reference);
  await event("invoice.paid", invoice(1, true));
  expect(await proof()).toEqual(renewed);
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
  expect(await proof()).not.toHaveProperty("monthly_funding");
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

test("a third notice accepts the exact completed full fee refund while a duplicate holds the lock", async () => {
  const { t, event, access } = await purchase();
  const { charge, partial, fee } = prepareRefund();
  const full = { ...partial, amount: charge.amount };
  const paidBack = { ...charge, application_fee_amount: fee.amount, amount_refunded: charge.amount };
  stripe.charges.retrieve.mockResolvedValue(paidBack);
  stripe.refunds.list.mockResolvedValue({ data: [full], has_more: false });
  await event("charge.refunded", paidBack);
  expect(fee.amount_refunded).toBe(fee.amount);
  const locks = internal.communityApplicationFeeRefunds;
  const held = { providerApplicationFeeId: fee.id, claimToken: "concurrent-duplicate" };
  await t.mutation(locks.claimCommunityApplicationFeeRefundLockInternal, {
    ...held, providerAccountId: account, nowMs: Date.now(),
  });
  stripe.applicationFees.retrieve.mockClear();
  vi.setTimerTickMode("nextTimerAsync");
  try {
    const result = await event("refund.updated", full);
    expect(result.applicationFeeRefundResult.processed).toEqual([{ provider_refund_id: full.id, duplicate: true }]);
    // A conflicting amount is not proof of settlement. Do not acknowledge it.
    stripe.charges.retrieve.mockResolvedValue({ ...paidBack, application_fee_amount: fee.amount + 1 });
    const retry = await event("refund.updated", full, "different-fee", 400);
    expect(retry.code).toBe("community_application_fee_refund_lock_busy");
  } finally {
    vi.setTimerTickMode("manual");
  }
  expect(stripe.applicationFees.retrieve).not.toHaveBeenCalled();
  expect(stripe.applicationFees.createRefund).toHaveBeenCalledTimes(1);
  await expect(t.mutation(locks.releaseCommunityApplicationFeeRefundLockInternal, {
    ...held, nowMs: Date.now(),
  })).resolves.toEqual({ ok: true });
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

test("private setup checks only the platform owner's selected Express seller and returns a masked default bank", async () => {
  const { t, communityId, communitySlug, app } = await setup(true);
  const review = () => t.action(internal.privateCheckoutEvidence.reviewSeller, { slug: communitySlug });
  vi.stubEnv("PRIVATE_CHECKOUT_APP_ID", app.app_id);
  await expect(review()).rejects.toThrow("seller_review_unavailable");
  const connection = await t.run(async ctx => {
    const ownerId = (await ctx.db.get(communityId) as any).ownerId;
    await ctx.db.insert("operatorRoles", { userId: ownerId, active: true, role: "owner", createdAt: start, updatedAt: start });
    return (await ctx.db.query("userStripeConnectAccounts").unique())!._id;
  });
  vi.stubEnv("PRIVATE_CHECKOUT_APP_ID", "other");
  await expect(review()).rejects.toThrow("seller_review_unavailable");
  expect(stripe.accounts.retrieve).not.toHaveBeenCalled();
  vi.stubEnv("PRIVATE_CHECKOUT_APP_ID", app.app_id);
  const bank = { object: "bank_account", account, last4: "1234", bank_name: "Example", currency: "usd",
    status: "verified", default_for_currency: true, routing_number: "sensitive", account_holder_name: "private" };
  const seller = { id: account, type: "express", default_currency: "usd",
    business_profile: { name: "Studio", url: "https://studio.example.com/old-name?private=1" },
    settings: { payments: { statement_descriptor: "STUDIO" }, card_payments: { statement_descriptor_prefix: "STU" } },
    company: { name: "Studio LLC", address: "private" }, country: "US", charges_enabled: true, payouts_enabled: true,
    capabilities: { card_payments: "active" }, external_accounts: { has_more: false,
      data: [{ ...bank, currency: "eur" }, { ...bank, default_for_currency: false }, bank] } };
  stripe.accounts.retrieve.mockResolvedValue(seller);
  const expected = { live: false, business: "Studio", company: "Studio LLC", currency: "usd",
    publicSite: "studio.example.com", statement: "STUDIO", cardPrefix: "STU",
    payout: { bank: "Example", status: "verified", last4: "1234" } };
  expect(await review()).toEqual(expected);
  stripe.accounts.retrieve.mockResolvedValueOnce({ ...seller, settings: undefined,
    business_profile: { url: "mailto:private@example.com" } });
  expect(await review()).toEqual({ ...expected, business: null, publicSite: null, statement: null, cardPrefix: null });
  expect(stripe.accounts.retrieve).toHaveBeenCalledWith(account);
  for (const external_accounts of [
    { data: [bank, bank], has_more: false }, { data: [bank], has_more: true }, { data: [bank] },
    ...[{ customer: "customer" }, { account: "other" }, { last4: "12345678" }, { currency: "eur" }, { object: "card" }]
      .map(patch => ({ data: [{ ...bank, ...patch }], has_more: false })),
  ]) {
    stripe.accounts.retrieve.mockResolvedValueOnce({ ...seller, external_accounts });
    expect(await review()).toEqual({ ...expected, payout: null });
  }
  stripe.accounts.retrieve.mockResolvedValueOnce({ ...seller, external_accounts: undefined });
  stripe.accounts.listExternalAccounts.mockResolvedValueOnce({ data: [bank], has_more: false });
  expect(await review()).toEqual(expected);
  expect(stripe.accounts.listExternalAccounts).toHaveBeenCalledWith(account, { limit: 10 });
  for (const change of [{ id: "different" }, { type: "standard" }, { charges_enabled: false },
    { payouts_enabled: false }, { capabilities: { card_payments: "pending" } }]) {
    stripe.accounts.retrieve.mockResolvedValueOnce({ ...seller, ...change });
    await expect(review()).rejects.toThrow("seller_review_unavailable");
  }
  stripe.accounts.retrieve.mockRejectedValueOnce(new Error("private"));
  await expect(review()).rejects.toThrow("seller_review_unavailable");
  stripe.accounts.retrieve.mockImplementationOnce(async () => {
    await t.run(ctx => ctx.db.patch(connection, { deauthorizedAt: start }));
    return seller;
  });
  await expect(review()).rejects.toThrow("seller_review_changed");
  await expect(review()).rejects.toThrow("seller_review_unavailable");
});

test("the private checkout switch reconciles only a still-matching, verified Stripe expiry", async () => {
  const { t, owner, communityId, member, app, initialSession } = await setup(true);
  const settings = () => owner.query(api.communityTiers.listCommunityTiers, { communityId });
  expect((await settings()).private_checkout_app).toBeUndefined();
  vi.stubEnv("PRIVATE_CHECKOUT_APP_ID", app.app_id);
  expect((await settings()).private_checkout_app).toMatchObject({ id: app.app_id });
  const { ownerId, id } = await t.run(async ctx => {
    const ownerId = (await ctx.db.get(communityId) as any).ownerId;
    const id = await ctx.db.insert("checkoutSessions", {
      communityId, mode: "community_join", provider: "stripe", status: "pending", sessionId: "previous",
      providerAccountId: account, providerCheckoutSessionId: initialSession.id,
      expiresAt: start - 1, createdAt: start - day, updatedAt: start - day,
    });
    return { ownerId, id };
  });
  const current = () => t.run(ctx => ctx.db.get(id));
  const reconcile = () => owner.action(api.communityCheckoutApproval.reconcilePrior, { communityId });
  await expect(member.action(api.communityCheckoutApproval.reconcilePrior, { communityId })).rejects.toThrow();
  expect(stripe.checkout.sessions.retrieve).not.toHaveBeenCalled();
  const expired = { ...initialSession, status: "expired", client_reference_id: "previous", metadata: { local_session_id: "previous" } };
  stripe.checkout.sessions.retrieve.mockRejectedValueOnce(new Error("unreachable"));
  await reconcile();
  for (const delta of [{ livemode: true }, { status: "open" }, { payment_status: "paid" }, { id: "cs_other" },
    { subscription }, { client_reference_id: "elsewhere" }, { metadata: {} }, { mode: "payment" }]) {
    stripe.checkout.sessions.retrieve.mockResolvedValueOnce({ ...expired, ...delta });
    await reconcile();
    expect((await current())?.status).toBe("pending");
  }
  stripe.checkout.sessions.retrieve.mockResolvedValue(expired);
  const review = await t.action(internal.communityCheckoutApproval.reviewPrior, { communityId, ownerId });
  expect(review).toMatchObject({ checked: 1, open: 0, unresolved: 0 });
  expect(review.expired).toHaveLength(1);
  expect((await current())?.status).toBe("pending");
  await t.run(ctx => ctx.db.patch(id, { providerAccountId: "acct_replaced" }));
  await t.mutation(internal.communityCheckoutApproval.reconcileVerified, { communityId, ownerId, expired: review.expired });
  expect((await current())?.status).toBe("pending");
  await t.run(ctx => ctx.db.patch(id, { providerAccountId: account }));
  await reconcile();
  expect(stripe.checkout.sessions.retrieve).toHaveBeenLastCalledWith(initialSession.id, {}, { stripeAccount: account });
  expect(await current()).toMatchObject({ status: "expired", providerCheckoutSessionId: initialSession.id });
  expect(stripe.checkout.sessions.create).not.toHaveBeenCalled();
});

test("historical platform joins require their original platform price, member and Stripe metadata before reconciliation", async () => {
  const { t, owner, app, communityId, initialSession } = await setup(true);
  vi.stubEnv("PRIVATE_CHECKOUT_APP_ID", app.app_id);
  const createdAt = Date.UTC(2026, 6, 25);
  const { ownerId, id, pricePointId } = await t.run(async ctx => {
    const ownerId = (await ctx.db.get(communityId) as any).ownerId;
    const buyer = await ctx.db.query("users").filter(q => q.eq(q.field("authSubject"), "member")).unique();
    const terms = { communityId, providerPriceId: "price_early", billingPeriod: "monthly",
      amountBaseUnits: 2700, currency: "usd", currencyDecimals: 2, createdAt, updatedAt: createdAt };
    const pricePointId = await ctx.db.insert("communityPricePoints", {
      ...terms, name: "Prior", isCurrent: false, archivedAt: start - day,
    });
    const id = await ctx.db.insert("checkoutSessions", {
      ...terms, ownerUserId: buyer!._id, mode: "community_join", provider: "stripe", status: "pending", pricePointId,
      sessionId: "earlier", providerCheckoutSessionId: initialSession.id, expiresAt: createdAt + day,
    });
    return { ownerId, id, pricePointId };
  });
  const metadata = { local_session_id: "earlier", community_id: communityId, community_price_point_id: pricePointId, billing_period: "monthly" };
  const expired = { ...initialSession, status: "expired", client_reference_id: "earlier", metadata };
  const review = () => t.action(internal.communityCheckoutApproval.reviewPrior, { communityId, ownerId });
  const status = () => t.run(async ctx => (await ctx.db.get(id))?.status);
  for (const delta of [{ metadata: { ...metadata, community_id: "elsewhere" } },
    { metadata: { ...metadata, community_price_point_id: "other" } }, { metadata: { ...metadata, billing_period: "annual" } },
    { subscription }, { payment_status: "paid" }, { livemode: true }]) {
    stripe.checkout.sessions.retrieve.mockResolvedValueOnce({ ...expired, ...delta });
    expect(await review()).toMatchObject({ unresolved: 1, expired: [] });
  }
  stripe.checkout.sessions.retrieve.mockResolvedValue(expired);
  const verified = await review();
  expect(verified.expired).toHaveLength(1);
  expect(stripe.checkout.sessions.retrieve).toHaveBeenLastCalledWith(initialSession.id);
  expect(await status()).toBe("pending");
  stripe.checkout.sessions.retrieve.mockClear();
  await t.run(ctx => ctx.db.patch(id, { createdAt: start }));
  expect(await review()).toMatchObject({ unresolved: 1, expired: [] });
  await t.run(ctx => ctx.db.patch(id, { createdAt, providerPriceId: "different" }));
  expect(await review()).toMatchObject({ unresolved: 1, expired: [] });
  expect(stripe.checkout.sessions.retrieve).not.toHaveBeenCalled();
  await t.run(ctx => ctx.db.patch(id, { providerPriceId: "price_early", ownerUserId: ownerId }));
  await t.mutation(internal.communityCheckoutApproval.reconcileVerified, { communityId, ownerId, expired: verified.expired });
  expect(await status()).toBe("pending");
  await owner.action(api.communityCheckoutApproval.reconcilePrior, { communityId });
  expect(await status()).toBe("expired");
});

async function privateOffer(visibility: "listed" | "hidden" = "listed") {
  const fixture = await setup(true);
  const { t, owner, member, communityId, communitySlug, app } = fixture;
  const grants = ["de:connect", "de:builder-v1"];
  const workshop = await t.run(async ctx => {
    const ownerId = (await ctx.db.get(communityId) as any).ownerId;
    const channelId = await ctx.db.insert("communityChannels", {
      communityId, slug: "workshop", name: "Weekly workshop", accessMode: "restricted", postingPolicy: "members",
      status: "active", position: 3, createdByUserId: ownerId, createdAt: start, updatedAt: start,
    });
    await ctx.db.insert("communityPods", { communityId, channelId, purpose: "Review offers", visibility,
      ...(visibility === "listed" ? { seats: 10 } : {}),
      createdAt: start, updatedAt: start });
    return channelId;
  });
  const savedPlan = { communityId, name: "Builder", grants, monthlyAmountBaseUnits: 9700, podChannelIds: [workshop] };
  vi.stubEnv("PRIVATE_CHECKOUT_APP_ID", app.app_id);
  await owner.mutation(api.communityTiers.saveCommunityTier, { ...savedPlan, exclusiveCheckoutAppId: app.app_id });
  const plan = "builder";
  const approve = { tier: plan, amount: 9700, currency: "usd", grants, before: start + 60_000 };
  const check = async (request?: typeof approve, email = memberEmail) => {
    const result = await t.fetch("/apps/v1/checkout", {
      method: "POST", headers: { authorization: "Bearer " + app.secret, "content-type": "application/json" },
      body: JSON.stringify({ email, approve: request }),
    });
    expect(result.status).toBe(200);
    return (await result.json()).status;
  };
  const landing = async () => member.query(api.communityLanding.getCommunityLandingPage, { communitySlug, authSubject: "member" });
  const startCheckout = () => member.action(api.communityLanding.startCommunityLandingCheckout, {
    communitySlug, appId: app.app_id, plan, billingPeriod: "monthly", authSubject: "member",
    distributionAttribution: { clickId: "87595ead-2413-4b40-8473-a0fa67871926", anonymousId: "ca72d2d0-cc36-407b-b4c5-a8db3b88c969" },
  });
  return { ...fixture, grants, savedPlan, workshop, plan, approve, check, landing, startCheckout };
}

test("loss of the included group stops both approvals and a previously approved purchase", async () => {
  const { t, check, approve, workshop, startCheckout, landing } = await privateOffer();
  expect(await check(approve)).toBe("approved");
  await t.run(ctx => ctx.db.patch(workshop, { status: "archived" }));
  expect(await check(approve)).toBe("unavailable");
  expect(await landing()).toMatchObject({ plans: [] });
  await expect(startCheckout()).rejects.toThrow("community_checkout_unavailable");
  expect(stripe.checkout.sessions.create).not.toHaveBeenCalled();
});

test("only the exact expired Stripe session frees a checkout and a changed email cannot buy twice", async () => {
  const { t, check, approve, startCheckout, initialSession, landing } = await privateOffer();
  expect(await check(approve)).toBe("approved");
  vi.setSystemTime(start + 16 * 60_000);
  await expect(startCheckout()).rejects.toThrow("community_checkout_unavailable");
  expect(await check()).toBe("clear");
  expect(await check({ ...approve, before: Date.now() + 60_000 })).toBe("approved");
  stripe.customers.create.mockResolvedValue({ id: customer });
  stripe.customers.retrieve.mockResolvedValue({ id: customer });
  const result = await startCheckout();
  const row = (await t.run(ctx => ctx.db.query("checkoutSessions").unique()))!;
  const newEmail = "changed@example.com";
  await t.run(ctx => ctx.db.patch(row.ownerUserId!, { email: newEmail, normalizedEmail: newEmail }));
  expect(await check(undefined, newEmail)).toBe("pending");
  expect(await landing()).toMatchObject({ plans: [] });
  await t.run(ctx => ctx.db.patch(row.ownerUserId!, { email: memberEmail, normalizedEmail: memberEmail }));
  vi.setSystemTime(start + 2 * day);
  const expired = { ...initialSession, status: "expired", client_reference_id: result.session_id, metadata: { local_session_id: result.session_id } };
  stripe.checkout.sessions.retrieve.mockResolvedValueOnce({ ...expired, id: "cs_wrong" });
  expect(await check()).toBe("pending");
  stripe.checkout.sessions.retrieve.mockResolvedValueOnce({ ...expired, status: "complete", payment_status: "paid", subscription });
  expect(await check()).toBe("pending");
  stripe.checkout.sessions.retrieve.mockResolvedValueOnce(expired);
  expect(await check()).toBe("clear");
  expect(await check({ ...approve, before: Date.now() + 60_000 })).toBe("approved");
  expect(stripe.checkout.sessions.create).toHaveBeenCalledTimes(1);
});

test("a disputed private sale holds the workshop and software together, and a reversal keeps the same funding receipt", async () => {
  const { t, communityId, app, approve, check, event, startCheckout, initialSession, landing } = await privateOffer();
  expect(await check(approve)).toBe("approved");
  stripe.customers.create.mockResolvedValue({ id: customer });
  stripe.customers.retrieve.mockResolvedValue({ id: customer });
  const started = await startCheckout();
  const paid = { ...initialSession, client_reference_id: started.session_id, metadata: stripe.checkout.sessions.create.mock.calls[0][0].metadata,
    payment_status: "paid", subscription, customer, customer_details: { email: memberEmail } };
  stripe.checkout.sessions.retrieve.mockResolvedValue(paid);
  const record = providerRecord(0, true);
  record.latest_invoice.amount_paid = 9700;
  stripe.subscriptions.retrieve.mockResolvedValue(record);
  await event("checkout.session.completed", paid);
  const subscriptionRow = (await t.run(ctx => ctx.db.query("communitySubscriptions").unique()))!;
  const software = () => t.query(internal.connectedApps.accessForEmailInternal, { communityId, email: memberEmail, checkoutAppId: app.app_id });
  const grants = async () => (await t.query(internal.connectedApps.accessForEmailInternal, { communityId, email: memberEmail })).grants;
  const before = await software();
  expect(before).toMatchObject({ allowed: true, monthly_funding: { start_ms: start } });
  const source = { communityId, userId: subscriptionRow.userId, source: "stripe" as const,
    providerSubscriptionId: subscription, providerAccountId: account };
  const sync = internal.communityCommerce.syncCommunitySubscriptionLifecycleInternal;
  await t.mutation(sync, { ...source, status: "ended", revokedReason: "subscription_dispute_opened", providerEventCreatedAt: start + 3000 });
  expect((await software()).allowed).toBe(false);
  expect(await grants()).not.toContain("pod:workshop");
  expect(await landing()).not.toHaveProperty("member_start");
  expect(await check(approve)).toBe("held");
  await t.mutation(sync, { ...source, status: "active", allowRiskRestoration: true, providerEventCreatedAt: start + 1000 });
  expect((await software()).allowed).toBe(false);
  await t.mutation(sync, { ...source, status: "active", allowRiskRestoration: true, providerEventCreatedAt: start + 5000 });
  expect(await software()).toEqual(before);
  expect(await grants()).toContain("pod:workshop");
  await t.mutation(sync, { ...source, status: "ended", revokedReason: "subscription_refunded", providerEventCreatedAt: start + 6000 });
  expect((await software()).allowed).toBe(false);
  expect(await grants()).not.toContain("pod:workshop");
  expect(await check(approve)).toBe("held");
  expect(stripe.checkout.sessions.create).toHaveBeenCalledTimes(1);
});

test.each(["listed", "hidden"] as const)("exclusive checkout binds one payment and private workshop (%s)", async (visibility) => {
  const { t, owner, member, communityId, communitySlug, app, event, initialSession, bill,
    grants, savedPlan, workshop, plan, approve, check, landing, startCheckout } = await privateOffer(visibility);
  const appDoctor = await t.fetch("/apps/v1/doctor", { headers: { authorization: "Bearer " + app.secret } });
  expect((await appDoctor.json()).checkout).toMatchObject({
    status: "app_approval", provider: "stripe_connect", selling: false, plans: [], app_id: app.app_id, approval_plan: plan,
  });
  expect((await owner.query(api.connectedApps.listConnectedApps, { communityId })).checkout_plans).toEqual([]);
  expect(await landing()).toMatchObject({ app_checkout: true, plans: [] });
  expect(await check()).toBe("clear");
  expect(await check({ ...approve, amount: 4700 })).toBe("unavailable");
  expect(await check({ ...approve, grants: ["de:connect"] })).toBe("unavailable");
  expect(await check({ ...approve, before: start })).toBe("unavailable");
  await expect(startCheckout()).rejects.toThrow("community_checkout_unavailable");
  expect(await check(approve)).toBe("approved");
  expect(await check()).toBe("pending");
  expect(await landing()).toMatchObject({ plans: [{ plan, title: "Builder" }] });
  expect(await t.query(api.communityLanding.getCommunityLandingPage, { communitySlug })).toMatchObject({ plans: [] });
  expect(await owner.query(api.communityLanding.getCommunityLandingPage, { communitySlug, authSubject: "founder" })).toMatchObject({ plans: [] });
  for (const maybePlan of [undefined, plan]) {
    const guest = await t.fetch("/runtime/landing/guest-checkout", {
      method: "POST", headers: { "x-arx-auth-bridge-secret": "fixture", "content-type": "application/json" },
      body: JSON.stringify({ communitySlug, billingPeriod: "monthly", visitorHash: "a".repeat(64), plan: maybePlan, appId: app.app_id }),
    });
    expect(guest.ok).toBe(false);
  }
  expect(stripe.checkout.sessions.create).not.toHaveBeenCalled();
  stripe.customers.create.mockResolvedValue({ id: customer });
  stripe.customers.retrieve.mockResolvedValue({ id: customer });
  const attempts = await Promise.allSettled([startCheckout(), startCheckout()]);
  expect(attempts.filter(r => r.status === "fulfilled")).toHaveLength(1);
  const result = attempts.find(r => r.status === "fulfilled");
  if (!result || result.status !== "fulfilled") throw new Error("no checkout");
  expect(stripe.checkout.sessions.create).toHaveBeenCalledTimes(1);
  expect(await check(approve)).toBe("pending");
  const [params, options] = stripe.checkout.sessions.create.mock.calls[0];
  expect(options.stripeAccount).toBe(account);
  expect(params.customer).toBe(customer);
  stripe.checkout.sessions.retrieve.mockResolvedValue({ ...initialSession, status: "open",
    client_reference_id: result.value.session_id, metadata: params.metadata });
  expect(await check(approve)).toBe("resume");
  expect(await check()).toBe("pending");
  expect(await landing()).toMatchObject({ resume_checkout: true });
  expect(await startCheckout()).toEqual(result.value);
  expect(stripe.checkout.sessions.create).toHaveBeenCalledTimes(1);
  expect(params.subscription_data.application_fee_percent).toBe(2.9);
  expect(params.subscription_data.metadata.de_cid).toBe("87595ead-2413-4b40-8473-a0fa67871926");
  expect(params.metadata.de_cid).toBe(params.subscription_data.metadata.de_cid);
  const proof = () => t.query(internal.connectedApps.accessForEmailInternal, { communityId, email: memberEmail, checkoutAppId: app.app_id });
  expect(await proof()).toMatchObject({ allowed: false });
  const paid = { ...initialSession, client_reference_id: result.value.session_id, metadata: params.metadata,
    payment_status: "paid", subscription, customer, customer_details: { email: memberEmail } };
  stripe.checkout.sessions.retrieve.mockResolvedValue(paid);
  const record = providerRecord(0, true);
  record.latest_invoice.amount_paid = 9700;
  stripe.subscriptions.retrieve.mockResolvedValue(record);
  vi.setSystemTime(start + 1000);
  await event("checkout.session.completed", paid);
  await event("checkout.session.completed", paid);
  expect(await bill()).toMatchObject({ amount: 9700, status: "active" });
  expect(await landing()).toMatchObject({ plans: [], member_start: { plan: "Builder", pod_slug: "workshop" },
    return_app: { app_id: app.app_id, url: "https://club.example.com" } });
  expect(await t.query(api.communityLanding.getCommunityLandingPage, { communitySlug })).not.toHaveProperty("member_start");
  const invoiceProof = () => t.action(internal.privateCheckoutEvidence.initialPayments, { slug: communitySlug });
  expect(await invoiceProof()).toMatchObject({ unresolved: 1, payments: [] });
  const firstInvoice = { ...record.latest_invoice, status_transitions: { paid_at: start / 1000 + 1 },
    parent: { subscription_details: { subscription, metadata: params.metadata } } };
  stripe.checkout.sessions.retrieve.mockResolvedValue({ ...paid, status: "complete", invoice: firstInvoice });
  const report = await invoiceProof();
  expect(report).toMatchObject({ live: false, tier: "builder", appId: app.app_id, unresolved: 0,
    payments: [{ amount: 9700, currency: "usd", started: start, paid: start + 1000,
      clickId: params.metadata.de_cid, browserProof: expect.stringMatching(/^[a-f0-9]{64}$/) }] });
  for (const value of [memberEmail, params.metadata.de_aid, customer, subscription, firstInvoice.id, account])
    expect(JSON.stringify(report)).not.toContain(value);
  stripe.checkout.sessions.retrieve.mockResolvedValueOnce({ ...paid, status: "complete", invoice: {
    ...firstInvoice, parent: { subscription_details: { subscription, metadata: { ...params.metadata, de_cid: "wrong" } } } } });
  expect((await invoiceProof())?.payments[0]).not.toHaveProperty("clickId");
  stripe.checkout.sessions.retrieve.mockResolvedValueOnce({ ...paid, status: "complete", invoice: { ...firstInvoice, amount_paid: 4700 } });
  expect(await invoiceProof()).toMatchObject({ unresolved: 1, payments: [] });
  expect(await proof()).toMatchObject({ allowed: true, tier: { key: plan }, grants: ["community", ...grants],
    monthly_funding: { start_ms: start, reference: expect.any(String) } });
  const membership = await t.query(internal.connectedApps.accessForEmailInternal, { communityId, email: memberEmail });
  expect(membership.grants).toContain("pod:workshop");
  // A real membership purchased in the other app keeps the common room,
  // while only a holder of the named tier can enter this workshop.
  const legacyEmail = "legacy@example.com";
  await t.run(async ctx => {
    const ownerId = (await ctx.db.get(communityId) as any).ownerId;
    await ctx.db.insert("founderSubscriptions", {
      communityId, ownerUserId: ownerId, planTier: "guide", status: "active", provider: "stripe",
      providerCustomerId: "cus_host", providerSubscriptionId: "sub_host", providerPriceId: "price_host",
      currentPeriodStartAt: start, currentPeriodEndAt: start + 30 * day, cancelAtPeriodEnd: false,
      lastProviderEventCreatedAt: start, createdAt: start, updatedAt: start,
    });
    const userId = await ctx.db.insert("users", {
      authSubject: "legacy", displayName: "Legacy", handle: "legacy", normalizedHandle: "legacy",
      normalizedEmail: legacyEmail, email: legacyEmail, emailVerifiedAt: start, createdAt: start, updatedAt: start,
    });
    for (const doc of PLATFORM_LEGAL_DOCUMENTS)
      await ctx.db.insert("legalAcceptances", { userId, documentKey: doc.key, documentVersion: doc.version,
        acceptedAt: start, source: "test", createdAt: start });
  });
  const legacy = t.withIdentity({ subject: "legacy" });
  const outside = await t.fetch("/apps/v1/sales", { method: "POST",
    headers: { authorization: "Bearer " + app.secret, "content-type": "application/json" },
    body: JSON.stringify({ email: legacyEmail, active: true, tier: plan }) });
  expect(outside.status).toBe(400);
  expect((await legacy.query(api.communityAccessQueries.getMyCommunityAccessBySlug, { communitySlug }))?.can_read_chat).not.toBe(true);
  const sale = await t.fetch("/apps/v1/sales", { method: "POST",
    headers: { authorization: "Bearer " + app.secret, "content-type": "application/json" },
    body: JSON.stringify({ email: legacyEmail, active: true }) });
  expect(sale.ok).toBe(true);
  expect(await check(approve, legacyEmail)).toBe("held");
  expect((await legacy.query(api.communityAccessQueries.getMyCommunityAccessBySlug, { communitySlug }))?.can_read_chat).toBe(true);
  const common = await t.query(internal.connectedApps.accessForEmailInternal, { communityId, email: legacyEmail });
  expect(common.grants).not.toContain("pod:workshop");
  vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", "cf_account");
  vi.stubEnv("CLOUDFLARE_REALTIMEKIT_APP_ID", "app_fixture");
  vi.stubEnv("CLOUDFLARE_REALTIMEKIT_API_TOKEN", "token_fixture");
  const callStart = start + 60_000;
  const scheduled = await owner.mutation(api.communityEvents.saveCommunityEvent, {
    eventId: null, payload: { community_id: String(communityId), pod_channel_id: String(workshop),
      title: "Builder workshop", starts_at: new Date(callStart).toISOString(), ends_at: new Date(callStart + 45 * 60_000).toISOString(),
      timezone: "UTC", location_type: "online", call_room_provider: "polynet", call_recording_enabled: false,
      call_visibility: "hosts_only", recurrence_frequency: "weekly", recurrence_until: new Date(callStart + 21 * day).toISOString() },
  });
  const call = { communityId, eventId: scheduled.parent_event_id, occurrenceStartsAt: callStart };
  await expect(legacy.query(api.communityCallRooms.getEventCallRoomStatus, call)).rejects.toThrow("community_event_not_found");
  expect(await member.query(api.communityCallRooms.getEventCallRoomStatus, call))
    .toMatchObject({ can_join_now: true, auto_record: false, auto_transcribe: false });
  const reminderTime = callStart + 6 * day - 60_000;
  vi.setSystemTime(reminderTime);
  const reminders = await t.action(internal.eventReminders.enqueueEventReminderEmailsInternal, { nowMs: reminderTime });
  expect(reminders).toMatchObject({ enqueued: 1, recipients: 1 });
  const due = await t.mutation(internal.email.claimDueEmailOutboxBatchInternal, { nowMs: reminderTime });
  const privateCalls = due.filter(job => job.templateKey === "event_reminder");
  expect(privateCalls.map(job => job.recipientEmail)).toEqual([memberEmail]);
  expect(await t.mutation(internal.email.prepareMentionEmailDispatchInternal, {
    outboxId: privateCalls[0]!._id, attemptCount: privateCalls[0]!.attemptCount,
  })).toMatchObject({ recipientEmail: memberEmail, payload: { eventTitle: "Builder workshop" } });
  expect(await check()).toBe("held");
  expect(await check(approve)).toBe("held");
  await expect(owner.mutation(api.communityTiers.saveCommunityTier, { ...savedPlan, key: plan, grants: [] }))
    .rejects.toThrow("community_existing_plan_terms");
  await owner.mutation(api.communityTiers.archiveCommunityTier, { communityId, key: plan });
  expect(await proof()).toMatchObject({ allowed: true, grants: ["community", ...grants] });
});

async function externalOffer(save = true) {
  const fixture = await setup(true);
  const { t, owner, communityId, app } = fixture;
  const external = { tier: "builder", grants: ["de:connect", "de:builder-v1"], pod: "builder-workshop" };
  const { workshop, pod, buyer } = await t.run(async ctx => {
    const workshop = await ctx.db.insert("communityChannels", {
      communityId, slug: external.pod, name: "Builder workshop", accessMode: "restricted", postingPolicy: "members",
      status: "active", position: 3, createdAt: start, updatedAt: start,
    });
    const pod = await ctx.db.insert("communityPods", { communityId, channelId: workshop, purpose: "Review",
      visibility: "hidden", createdAt: start, updatedAt: start });
    const buyer = await ctx.db.query("users").withIndex("by_normalizedEmail", q => q.eq("normalizedEmail", memberEmail)).unique();
    return { workshop, pod, buyer: buyer!._id };
  });
  const plan = { communityId, name: "Builder", grants: external.grants, podChannelIds: [workshop],
    externalAppId: app.app_id, closePaidJoins: true };
  const bind = () => owner.mutation(api.communityTiers.saveCommunityTier, plan);
  if (save) expect(await bind()).toEqual({ key: "builder" });
  const post = (path: string, body: object, secret = app.secret) => t.fetch("/apps/v1/" + path, {
    method: "POST", headers: { authorization: "Bearer " + secret, "content-type": "application/json" },
    body: JSON.stringify({ email: memberEmail, ...body }),
  });
  const check = async (body: object = { external }, secret = app.secret) => (await post("checkout", body, secret)).json();
  const sale = async (active: boolean, occurred_at_ms: number, email = memberEmail) => {
    const response = await post("sales", { email, active, occurred_at_ms, ...(active && { tier: external.tier }) });
    expect(response.status).toBe(200);
    return (await response.json()).outcome;
  };
  const read = async (email = memberEmail, source = "") => (await t.fetch(
    "/apps/v1/access?email=" + encodeURIComponent(email) + source, { headers: { authorization: "Bearer " + app.secret } })).json();
  return { ...fixture, workshop, buyer, pod, external, plan, bind, post, check, sale, read };
}

test.each(["https://join.frontier.example", "http://localhost:4422"])("paid SDK join on %s returns the buyer to the registered site with verified access", async origin => {
  const { owner, member, communityId, communitySlug, event, t, initialSession, access } = await setup();
  await owner.mutation(api.communityTiers.saveCommunityTier, { communityId, name: "Builder", grants: ["studio:builder"], monthlyAmountBaseUnits: 9700 });
  const { client_id } = await owner.mutation(api.connectedApps.registerPublicConnectedApp, { communityId, origin, redirectPaths: ["/welcome"] });
  const bytes = new Map<string, string>();
  const storage = {
    getItem: (key: string) => bytes.get(key) ?? null,
    setItem: (key: string, value: string) => { bytes.set(key, value); },
    removeItem: (key: string) => { bytes.delete(key); },
  } as Storage;
  const location = Object.assign(new URL("/pricing", origin), { assign: vi.fn() });
  const browser = () => connect({
    community: communitySlug, location: location as unknown as Location, storage,
    fetch: async (input, init) => {
      const url = new URL(String(input));
      expect(url.origin).toBe("https://www.polynet.ai");
      expect(init?.credentials).toBe("omit");
      const headers = new Headers(init?.headers);
      headers.set("origin", origin);
      return t.fetch(url.pathname + url.search, { ...init, headers });
    },
  });
  const app = browser();
  expect((await app.ready()).status).toBe("guest");
  const link = await app.join({ plan: "builder", returnTo: "/first-lesson", continuation: { goal: "Create a desk" } });
  expect(location.assign).toHaveBeenCalledWith(link.href);
  expect(link.pathname + link.search).toBe("/c/morning-club?plan=builder&period=monthly&app=" + client_id);
  expect(link.href).not.toMatch(/desk|first-lesson|code_verifier|pmem_|psk_/);
  const page = await t.query(api.communityLanding.getCommunityLandingPage, { communitySlug, appId: client_id });
  if (!page.ok) throw new Error("missing offer");
  const chosen = page.plans.find(p => p.plan === link.searchParams.get("plan") && p.billing_period === link.searchParams.get("period"));
  expect(chosen?.price).toBe("$97");
  const path = planAuthorizationPath(link.hash, client_id, page.public_redirect_urls);
  expect(path).toMatch(/^\/oauth\/authorize\?/);
  const auth = new URL(path!, link.origin).searchParams;
  expect(auth.get("redirect_uri")).toBe(origin + "/welcome");
  expect(planAuthorizationPath(link.hash, client_id, [origin + "/elsewhere"])).toBeNull();
  expect(planAuthorizationPath(link.hash, "app_" + "0".repeat(20), page.public_redirect_urls)).toBeNull();

  // Only the buyer's confirmation on the hosted page starts a payment.
  expect(stripe.checkout.sessions.create).not.toHaveBeenCalled();
  const result = await t.fetch("/runtime/landing/guest-checkout", {
    method: "POST", headers: { "x-arx-auth-bridge-secret": "fixture", "content-type": "application/json" },
    body: JSON.stringify({ communitySlug, billingPeriod: chosen!.billing_period, plan: chosen!.plan,
      visitorHash: "f".repeat(64), appId: client_id }),
  });
  expect(result.status).toBe(200);
  const started = await result.json();
  const [params] = stripe.checkout.sessions.create.mock.calls[0];
  expect(params.success_url).toBe(link.origin + link.pathname + "?checkout=" + started.session_id + "&plan=builder&app=" + client_id);
  expect(params.cancel_url).toBe(link.origin + link.pathname + "?checkout=canceled&plan=builder&app=" + client_id);
  expect(stripe.prices.create.mock.calls[0][0].unit_amount).toBe(9700);
  await access(false);
  const paid = { ...initialSession, client_reference_id: started.session_id, metadata: params.metadata,
    payment_status: "paid", subscription, customer, customer_details: { email: memberEmail } };
  stripe.checkout.sessions.retrieve.mockResolvedValue(paid);
  const record = providerRecord(0, true);
  record.latest_invoice.amount_paid = 9700;
  stripe.subscriptions.retrieve.mockResolvedValue(record);
  await event("checkout.session.completed", paid);
  await event("checkout.session.completed", paid);
  expect(await member.action(api.communityLanding.finishCommunityLandingCheckout, {
    communitySlug, sessionId: started.session_id, buyerSecret: started.buyer_secret, authSubject: "member",
  })).toEqual({ status: "joined" });
  await t.run(async ctx => {
    const user = (await ctx.db.query("users").withIndex("by_authSubject", q => q.eq("authSubject", "member")).unique())!;
    for (const doc of PLATFORM_LEGAL_DOCUMENTS)
      await ctx.db.insert("legalAcceptances", { userId: user._id, documentKey: doc.key, documentVersion: doc.version,
        acceptedAt: start, source: "test", createdAt: start });
  });
  const approved = await member.mutation(api.connectedApps.approveConnectedAppAuthorization, {
    clientId: auth.get("client_id")!, redirectUri: auth.get("redirect_uri")!,
    scope: auth.get("scope")!, codeChallenge: auth.get("code_challenge")!, codeChallengeMethod: auth.get("code_challenge_method")!,
  });
  location.href = approved.redirect_uri + "?code=" + approved.code + "&state=" + auth.get("state");
  const returned = await browser().ready();
  expect(returned).toMatchObject({ status: "member", fromCallback: true, returnTo: "/first-lesson",
    continuation: { goal: "Create a desk" }, me: { access: { allowed: true, grants: ["community", "studio:builder"] } } });
  expect(stripe.checkout.sessions.create).toHaveBeenCalledTimes(1);
  expect(await t.run(ctx => ctx.db.query("communitySubscriptions").collect())).toHaveLength(1);
});

test("a founder site, builder and server discover the same native offers, then only the authorized seller sees external terms", async () => {
  const { t, owner, communityId, communitySlug, app, bind, external, pod } = await externalOffer(false);
  const origin = "https://frontier.example";
  const site = await owner.mutation(api.connectedApps.registerPublicConnectedApp, { communityId, origin, redirectPaths: ["/start"] });
  const other = await owner.mutation(api.connectedApps.registerConnectedApp, { communityId, name: "Other server" });
  const config = async () => (await t.fetch("/apps/v1/public/config?community=" + communitySlug, { headers: { origin } })).json();
  const doctor = async (secret = app.secret) => (await t.fetch("/apps/v1/doctor", { headers: { authorization: "Bearer " + secret } })).json();
  const ownerId = await t.run(async ctx => (await ctx.db.get("communities", communityId))!.ownerId);
  const inspect = async () => (await t.query(internal.communityTiers.listCommunityTiersForTrustedManagerInternal, { communityId, userId: ownerId })).checkout;
  await owner.mutation(api.communityTiers.saveCommunityTier, { communityId, name: "Club", monthlyAmountBaseUnits: 9700, grants: ["private:software"] });
  await owner.mutation(api.communityTiers.saveCommunityTier, { communityId, name: "Old", monthlyAmountBaseUnits: 4900, grants: [] });
  await owner.mutation(api.communityTiers.archiveCommunityTier, { communityId, key: "old" });
  await t.run(async ctx => {
    await ctx.db.insert("communityPricePoints", { communityId, name: "Annual", amountBaseUnits: 47000, billingPeriod: "annual",
      currency: "usd", currencyDecimals: 2, isCurrent: true, createdAt: start, updatedAt: start });
  });
  const studio = () => owner.query(api.connectedApps.listConnectedApps, { communityId });
  const native = await inspect();
  expect((await studio()).checkout_plans).toEqual(native.plans);
  expect(native).toMatchObject({ status: "native", provider: "stripe_connect", paid_joins_closed: false, selling: true });
  expect(native.plans.map(p => [p.key, p.billing_period, p.price])).toEqual([
    ["member", "monthly", "$47"], ["member", "annual", "$470"], ["club", "monthly", "$97"],
  ]);
  const page = await t.query(api.communityLanding.getCommunityLandingPage, { communitySlug });
  expect(page).toMatchObject({ plans: native.plans.map(p => ({ plan: p.key === "member" ? null : p.key, billing_period: p.billing_period, price: p.price })) });
  const client = await config();
  expect(client).toMatchObject({ client_id: site.client_id, redirect_urls: [origin + "/start"], admission: { plans: native.plans } });
  expect(JSON.stringify(client)).not.toContain("private:software");
  expect((await doctor()).checkout).toEqual(native);
  expect(native.plans[2].checkout_url).toBe("https://www.polynet.ai/c/morning-club?plan=club&period=monthly");

  await bind();
  const outside = await inspect();
  expect((await studio()).checkout_plans).toEqual([]);
  expect(outside).toMatchObject({ status: "external", provider: "external_stripe", sync: "connected_app", app_id: app.app_id,
    paid_joins_closed: true, selling: false, plans: [], external_plans: [{ key: "builder", status: "check_required", external }] });
  expect((await doctor()).checkout).toEqual(outside);
  const sdk = createPolynetApp({ appId: app.app_id, appSecret: app.secret, apiOrigin: "https://www.polynet.ai",
    fetch: (input, init) => t.fetch(new URL(String(input)).pathname, init) });
  expect(await sdk.checkout.checkExternal(memberEmail, external)).toEqual({ app_id: app.app_id, status: "clear" });
  expect(await sdk.checkout.checkExternal(memberEmail, { ...external, pod: "wrong" })).toMatchObject({ status: "unavailable" });
  const unrelated = (await doctor(other.secret)).checkout;
  expect(unrelated.app_id).toBeUndefined();
  expect(unrelated.external_plans[0].external).toBeUndefined();
  expect(JSON.stringify(unrelated)).not.toContain(external.pod);
  const closed = await config();
  expect(closed.admission).toMatchObject({ selling: false, plans: [] });
  expect(JSON.stringify(closed)).not.toMatch(/private:software|builder-workshop|checkout_url|de:connect/);
  await t.run(ctx => ctx.db.patch(pod, { visibility: "listed" }));
  expect((await doctor()).checkout.external_plans).toEqual([{ key: "builder", status: "unavailable" }]);
  await owner.mutation(api.communityTiers.archiveCommunityTier, { communityId, key: "builder" });
  expect(await inspect()).toMatchObject({ status: "paused", provider: null, paid_joins_closed: true, plans: [] });
  expect(stripe.checkout.sessions.create).not.toHaveBeenCalled();
  expect(await t.run(ctx => ctx.db.query("communityCheckoutApprovals").collect())).toEqual([]);
});

test("external checkout needs explicit owner closure, a live server and verified resolution of old checkouts", async () => {
  const { t, owner, member, communityId, app, plan, bind, check, pod, initialSession } = await externalOffer(false);
  expect(await check()).toMatchObject({ status: "unavailable" });
  expect((await owner.query(api.communityTiers.listCommunityTiers, { communityId })).external_apps)
    .toEqual([{ id: app.app_id, name: "Club app" }]);
  await expect(member.mutation(api.communityTiers.saveCommunityTier, plan)).rejects.toThrow();
  for (const change of [{ externalAppId: "unknown" }, { monthlyAmountBaseUnits: 9700 }, { closePaidJoins: false },
    { exclusiveCheckoutAppId: app.app_id }, { grants: [] }, { podChannelIds: [] }]) {
    await expect(owner.mutation(api.communityTiers.saveCommunityTier, { ...plan, ...change })).rejects.toThrow();
  }
  await t.run(ctx => ctx.db.patch(pod, { visibility: "listed" }));
  await expect(bind()).rejects.toThrow();
  const id = await t.run(async ctx => {
    await ctx.db.patch(pod, { visibility: "hidden" });
    return ctx.db.insert("checkoutSessions", {
      communityId, mode: "community_join", provider: "stripe", status: "complete", sessionId: "older",
      providerAccountId: account, providerCheckoutSessionId: initialSession.id,
      expiresAt: start - 1, createdAt: start - day, updatedAt: start - day,
    });
  });
  await expect(bind()).rejects.toThrow("community_checkout_pending");
  await t.run(ctx => ctx.db.patch(id, { status: "pending" }));
  const review = () => owner.action(api.communityCheckoutApproval.reconcilePrior, { communityId, externalAppId: app.app_id });
  stripe.checkout.sessions.retrieve.mockResolvedValue({ ...initialSession, status: "open",
    client_reference_id: "older", metadata: { local_session_id: "older" } });
  await review();
  await expect(bind()).rejects.toThrow("community_checkout_pending");
  expect((await t.run(ctx => ctx.db.get(communityId)) as any).paidJoinsClosed).toBeUndefined();
  stripe.checkout.sessions.retrieve.mockResolvedValue({ ...initialSession, status: "expired",
    client_reference_id: "older", metadata: { local_session_id: "older" } });
  await review();
  expect(await bind()).toEqual({ key: "builder" });
  expect(await check()).toMatchObject({ status: "clear" });
  await t.run(ctx => ctx.db.patch(id, { status: "pending" }));
  expect(await check()).toMatchObject({ status: "pending" });
  expect(stripe.checkout.sessions.create).not.toHaveBeenCalled();
});

test("external check matches exact terms and never issues approval, prices, checkout or a plan switch", async () => {
  const { t, owner, member, communityId, communitySlug, app, plan, check, post, buyer, workshop, pod, external } = await externalOffer();
  expect(await check()).toEqual({ app_id: app.app_id, status: "clear", external });
  expect(await check({})).toEqual({ app_id: app.app_id, status: "clear" });
  const other = await owner.mutation(api.connectedApps.registerConnectedApp, { communityId, name: "Other" });
  expect(await check({ external }, other.secret)).toMatchObject({ status: "unavailable" });
  expect((await post("sales", { tier: "builder", active: true, occurred_at_ms: start }, other.secret)).status).toBe(403);
  const approve = { tier: "builder", amount: 9700, grants: external.grants, currency: "usd", before: start + 60_000 };
  for (const body of [{ approve }, { approve, external }, { external: null }, { external: {} },
    ...[{ tier: "member" }, { pod: "other" }, { grants: ["de:connect"] }, { grants: [...external.grants, "de:connect"] },
      { amount: 9700 }].map(delta => ({ external: { ...external, ...delta } }))]) {
    expect(await check(body)).toEqual({ app_id: app.app_id, status: "unavailable" });
  }
  expect(await check({ email: "founder@example.com", external })).toMatchObject({ status: "held" });
  await t.run(ctx => ctx.db.patch(communityId, { paidJoinsClosed: false }));
  expect(await check()).toMatchObject({ status: "unavailable" });
  await t.run(ctx => ctx.db.patch(communityId, { paidJoinsClosed: true }));
  await t.run(ctx => ctx.db.patch(pod, { visibility: "listed" }));
  expect(await check()).toMatchObject({ status: "unavailable" });
  await t.run(ctx => ctx.db.patch(pod, { visibility: "hidden" }));
  await t.run(ctx => ctx.db.patch(workshop, { status: "archived" }));
  expect(await check()).toMatchObject({ status: "unavailable" });
  await t.run(ctx => ctx.db.patch(workshop, { status: "active" }));
  await expect(owner.mutation(api.communityTiers.saveCommunityTier, { ...plan, key: "builder", monthlyAmountBaseUnits: 9700 }))
    .rejects.toThrow("community_existing_plan_terms");
  expect(await member.query(api.communityLanding.getCommunityLandingPage, { communitySlug })).toMatchObject({ paid_joins_closed: true, plans: [] });
  expect(await t.query(api.communityLanding.getCommunityLandingPage, { communitySlug })).toMatchObject({ plans: [] });
  for (const key of [undefined, "builder", "member"]) {
    const guest = await t.fetch("/runtime/landing/guest-checkout", {
      method: "POST", headers: { "x-arx-auth-bridge-secret": "fixture", "content-type": "application/json" },
      body: JSON.stringify({ communitySlug, billingPeriod: "monthly", visitorHash: "a".repeat(64), plan: key, appId: app.app_id }),
    });
    expect(guest.ok).toBe(false);
    await expect(member.action(api.communityLanding.startCommunityLandingCheckout, {
      communitySlug, authSubject: "member", billingPeriod: "monthly", plan: key, appId: app.app_id,
    })).rejects.toThrow("community_checkout_unavailable");
  }
  const prices = await t.run(ctx => ctx.db.query("communityPricePoints").collect());
  expect(prices.some(p => p.tierKey === "builder")).toBe(false);
  await expect(t.mutation(internal.communityCommerce.createPendingPublicCommunityCheckoutSessionInternal, {
    communityId, communityLifecycleGeneration: 0, sessionId: "raced", ownerUserId: buyer,
    billingPeriod: "monthly", pricePointId: prices[0]._id, amountBaseUnits: 4700, currency: "usd",
    currencyDecimals: 2, providerAccountId: account, providerPriceId: "price_previous", expiresAt: start + day,
  })).rejects.toThrow("community_checkout_unavailable");
  expect(await t.run(ctx => ctx.db.query("communityCheckoutApprovals").collect())).toEqual([]);
  expect(await t.run(ctx => ctx.db.query("checkoutSessions").collect())).toEqual([]);
  expect(stripe.checkout.sessions.create).not.toHaveBeenCalled();
  expect(stripe.prices.create).not.toHaveBeenCalled();
  expect(stripe.customers.create).not.toHaveBeenCalled();
});

test("external Builder lifecycle orders failures, restoration, cancellation and refund without funding a native workspace", async () => {
  const { t, owner, member, communityId, check, post, sale, read, external, access } = await externalOffer();
  const workshop = () => member.query(api.communityPods.getPodPage, { communityId, podSlug: external.pod });
  expect((await post("sales", { active: true, tier: "builder" })).status).toBe(400);
  expect(await sale(true, 10)).toBe("in");
  await access(true);
  expect(await workshop()).toMatchObject({ kind: "inside" });
  expect((await read()).grants).toEqual(["community", ...external.grants, "pod:builder-workshop"]);
  const { tiers } = await owner.query(api.communityTiers.listCommunityTiers, { communityId });
  expect(tiers.find(tier => tier.external_app_id)).toMatchObject({ members: 1, monthly_amount_base_units: null });
  expect(await read(memberEmail, "&source=polynet")).toMatchObject({ allowed: false });
  expect((await read(memberEmail, "&source=polynet")).monthly_funding).toBeUndefined();
  expect(await check()).toMatchObject({ status: "held" });
  expect(await check({})).toMatchObject({ status: "held" });
  expect(await sale(true, 10)).toBe("ignored_stale");
  expect(await sale(false, 9)).toBe("ignored_stale");
  expect(await sale(true, 11)).toBe("in");
  expect(await sale(false, 12)).toBe("ended"); // renewal failure
  await access(false);
  expect(await sale(true, 12)).toBe("ignored_stale");
  expect(await sale(true, 13)).toBe("in");
  expect(await workshop()).toMatchObject({ kind: "inside" });
  expect(await sale(false, 12)).toBe("ignored_stale");
  expect(await sale(false, 14)).toBe("ended"); // cancellation
  expect(await sale(false, 14)).toBe("ignored_stale");
  expect(await sale(true, 15)).toBe("in");
  expect(await sale(false, 15)).toBe("ended"); // same-timestamp refund wins
  expect(await sale(true, 15)).toBe("ignored_stale");
  await access(false);
  expect(await t.run(ctx => ctx.db.query("communitySubscriptions").collect())).toEqual([]);
  expect(await t.run(ctx => ctx.db.query("checkoutSessions").collect())).toEqual([]);
  expect(stripe.checkout.sessions.create).not.toHaveBeenCalled();
});

test("verified signup claims a pending Builder sale once and a recycled address cannot take it", async () => {
  const { t, sale, check, external, read } = await externalOffer();
  const email = "buyer@example.com";
  expect(await check({ email, external })).toMatchObject({ status: "clear", external });
  expect(await sale(true, 10, email)).toBe("waiting_for_account");
  expect(await check({ email, external })).toMatchObject({ status: "held" });
  const userId = await t.run(ctx => ctx.db.insert("users", { authSubject: "buyer", handle: "buyer", normalizedHandle: "buyer",
    displayName: "Buyer", email, normalizedEmail: email, createdAt: start, updatedAt: start }));
  const claim = () => t.mutation(internal.communityCheckoutBuyer.attachPaidCheckoutsForVerifiedEmailInternal, { email, userId });
  expect(await claim()).toEqual({ attached: 0 });
  expect(await read(email)).toMatchObject({ allowed: false });
  await t.run(ctx => ctx.db.patch(userId, { emailVerifiedAt: start }));
  expect(await claim()).toEqual({ attached: 1 });
  expect(await claim()).toEqual({ attached: 0 });
  expect((await read(email)).grants).toContain("pod:builder-workshop");
  const moved = "changed@example.com";
  await t.run(async ctx => {
    await ctx.db.patch(userId, { email: moved, normalizedEmail: moved });
    await ctx.db.insert("users", { authSubject: "second", handle: "second", normalizedHandle: "second",
      displayName: "Second", email, normalizedEmail: email, emailVerifiedAt: start, createdAt: start, updatedAt: start });
  });
  expect(await check({ email, external })).toMatchObject({ status: "held" });
  expect(await sale(true, 11, email)).toBe("in");
  expect(await read(email)).toMatchObject({ allowed: false });
  expect((await read(moved)).grants).toContain("pod:builder-workshop");
  expect(await sale(false, 12, email)).toBe("ended");
  expect(await read(moved)).toMatchObject({ allowed: false });
  expect(await sale(true, 13, email)).toBe("in");
  expect(await sale(false, 12, email)).toBe("ignored_stale");
  expect((await read(email)).grants).toContain("pod:builder-workshop");
});

async function workshopOffer() {
  const f = await externalOffer(false);
  const { owner, communityId, workshop } = f;
  await owner.mutation(api.communityTiers.saveCommunityTier, { communityId, key: "member", name: "Connect", grants: ["de:connect"] });
  await owner.mutation(api.communityTiers.saveCommunityTier, {
    communityId, name: "CRIS", monthlyAmountBaseUnits: 29700, grants: ["de:cris"], podChannelIds: [workshop],
  });
  return f;
}

test.each(["member", "cris"])("a returning %s app buyer can rejoin without opening a second checkout", async tier => {
  const { t, member, buyer, communityId, communitySlug, post, app, read, external } = await workshopOffer();
  await t.run(async ctx => {
    await ctx.db.insert("userProfileDetails", { userId: buyer, displayName: "Member", avatarUrl: "https://example.com/m.png", createdAt: start, updatedAt: start });
    for (const doc of PLATFORM_LEGAL_DOCUMENTS) {
      await ctx.db.insert("legalAcceptances", { userId: buyer, documentKey: doc.key, documentVersion: doc.version, acceptedAt: start, source: "test", createdAt: start });
    }
  });
  const landing = (appId?: string) => member.query(api.communityLanding.getCommunityLandingPage, { communitySlug, authSubject: "member", appId });
  const checkout = (plan?: string) => member.action(api.communityLanding.startCommunityLandingCheckout, {
    communitySlug, billingPeriod: "monthly", plan, authSubject: "member",
  });
  const report = async (active: boolean, occurred_at_ms: number) => (await post("sales", {
    active, occurred_at_ms, ...(active && tier === "cris" ? { tier } : {}),
  })).json();
  // Simulate a checkout that passed its eligibility query before the app sale.
  const price = await t.run(ctx => ctx.db.query("communityPricePoints").first());
  const insertPending = () => t.mutation(internal.communityCommerce.createPendingPublicCommunityCheckoutSessionInternal, {
    communityId, communityLifecycleGeneration: 0, sessionId: "raced", ownerUserId: buyer,
    billingPeriod: "monthly", pricePointId: price!._id, amountBaseUnits: 4700, currency: "usd",
    currencyDecimals: 2, providerAccountId: account, providerPriceId: "price_previous", expiresAt: start + day,
  });
  expect(await report(true, 1)).toMatchObject({ outcome: "in" });
  await expect(insertPending()).rejects.toThrow("already_member");
  await member.mutation(api.communityAdmin.leaveCommunity, { communityId, expectedBilling: null });
  await expect(insertPending()).rejects.toThrow("already_member");
  expect(await report(true, 2)).toMatchObject({ outcome: "kept_out" });
  for (const appId of [undefined, app.app_id]) {
    expect(await landing(appId)).toMatchObject({
      gate: "join", plans: [], viewer: { state: "visitor", can_rejoin_on_app: true },
    });
  }
  for (const plan of ["cris", undefined]) await expect(checkout(plan)).rejects.toThrow("already_member");
  expect(stripe.customers.create).not.toHaveBeenCalled();
  expect(stripe.checkout.sessions.create).not.toHaveBeenCalled();
  expect(await t.run(ctx => ctx.db.query("checkoutSessions").collect())).toEqual([]);
  expect(await member.mutation(api.communityLanding.joinCommunityFromLanding, { communitySlug, authSubject: "member" }))
    .toMatchObject({ outcome: "joined" });
  expect(await read()).toMatchObject({ allowed: true, tier: { key: tier } });
  expect(await member.query(api.communityPods.getPodPage, { communityId, podSlug: external.pod }))
    .toMatchObject({ kind: tier === "cris" ? "inside" : "not_found" });
  expect((await read(memberEmail, "&source=polynet")).allowed).toBe(false);

  await member.mutation(api.communityAdmin.leaveCommunity, { communityId, expectedBilling: null });
  await report(false, 3);
  expect(await landing()).toMatchObject({ gate: "checkout", viewer: { state: "visitor" } });
  stripe.customers.create.mockResolvedValue({ id: customer });
  await checkout("cris");
  expect(stripe.checkout.sessions.create).toHaveBeenCalledTimes(1);
});

test("late renewal notice: the access API and workshop agree when only independent Connect remains", async () => {
  const { t, member, communityId, communitySlug, post, read, event, initialSession, external, workshop, buyer } = await workshopOffer();
  const checkout = await t.fetch("/runtime/landing/guest-checkout", {
    method: "POST", headers: { "x-arx-auth-bridge-secret": "fixture", "content-type": "application/json" },
    body: JSON.stringify({ communitySlug, billingPeriod: "monthly", visitorHash: "a".repeat(64), plan: "cris" }),
  });
  expect(checkout.status).toBe(200);
  const started = await checkout.json();
  const paid = { ...initialSession, client_reference_id: started.session_id, metadata: stripe.checkout.sessions.create.mock.calls[0][0].metadata,
    payment_status: "paid", subscription, customer, customer_details: { email: memberEmail } };
  stripe.checkout.sessions.retrieve.mockResolvedValue(paid);
  const record = providerRecord(0, true);
  record.latest_invoice.amount_paid = 29700;
  stripe.subscriptions.retrieve.mockResolvedValue(record);
  vi.setSystemTime(start + 10_000);
  await event("checkout.session.completed", paid);
  await event("checkout.session.completed", paid);
  expect(await member.action(api.communityLanding.finishCommunityLandingCheckout, {
    communitySlug, sessionId: started.session_id, buyerSecret: started.buyer_secret, authSubject: "member",
  })).toMatchObject({ status: "joined" });
  expect((await post("sales", { active: true, occurred_at_ms: start + 12_000 })).ok).toBe(true);
  const room = () => member.query(api.communityPods.getPodPage, { communityId, podSlug: external.pod });
  expect((await room()).kind).toBe("inside");
  expect((await read()).grants).toContain("pod:builder-workshop");
  expect((await read(memberEmail, "&source=polynet")).allowed).toBe(true);
  vi.setSystemTime(start + 32 * day + 1);
  expect((await room()).kind).toBe("not_found");
  expect((await read(memberEmail, "&source=polynet")).allowed).toBe(false);
  expect(await read()).toMatchObject({ allowed: true, grants: ["community", "de:connect"] });

  for (const reasons of [["host", "plan"], ["paid", "plan"], undefined] as const) {
    await t.run(async ctx => {
      const seat = await ctx.db.query("communityChannelParticipants").withIndex("by_channel_principal",
        q => q.eq("channelId", workshop).eq("principalKey", "user:" + buyer)).unique();
      await ctx.db.patch(seat!._id, { reasons: reasons && [...reasons] });
    });
    expect((await room()).kind).toBe("inside");
    expect((await read()).grants).toContain("pod:builder-workshop");
  }
  expect(stripe.checkout.sessions.create).toHaveBeenCalledTimes(1);
});

test("CRIS can include the hidden Builder workshop before Builder opens, with one app state and no extra funding", async () => {
  const { t, owner, member, communityId, communitySlug, workshop, external, app, post, check, read, bind, sale } = await externalOffer(false);
  const save = (args: { key?: string; podChannelIds?: typeof workshop[] }) =>
    owner.mutation(api.communityTiers.saveCommunityTier, {
      communityId, name: "CRIS", grants: ["de:cris"], monthlyAmountBaseUnits: 29700, ...args,
    });
  await owner.mutation(api.communityTiers.saveCommunityTier, { communityId, key: "member", name: "Connect", grants: ["de:connect"] });
  expect(await save({})).toEqual({ key: "cris" });
  const report = async (occurred_at_ms: number, tier?: string) => {
    const res = await post("sales", { active: true, occurred_at_ms, tier });
    expect(res.status).toBe(200);
    return (await res.json()).outcome;
  };
  const pod = () => member.query(api.communityPods.getPodPage, { communityId, podSlug: external.pod });
  const inventory = () => t.run(async ctx => ({
    prices: await ctx.db.query("communityPricePoints").collect(),
    apps: (await ctx.db.query("connectedApps").collect()).map(a => a.appId),
  }));
  const offers = async () => {
    const page = await t.query(api.communityLanding.getCommunityLandingPage, { communitySlug });
    if (!page.ok) throw new Error("missing community");
    return page.plans;
  };
  const before = await inventory();
  const native = await offers();
  expect(await report(10, "cris")).toBe("in");
  expect((await pod()).kind).toBe("not_found");
  // Apply the pod to the existing tier. A current CRIS holder needs no new sale.
  await save({ key: "cris", podChannelIds: [workshop] });
  expect(native.map(plan => plan.title)).toEqual(["Connect", "CRIS"]);
  expect(await offers()).toEqual(native);
  const preview = await member.query(api.communityPlanChange.getMyCommunityPlan, { communityId });
  expect(preview.plans.find(p => p.key === "cris")).toMatchObject({ includes: [] });
  expect(await check()).toMatchObject({ status: "unavailable" });
  expect((await post("sales", { active: true, tier: "builder", occurred_at_ms: 11 })).status).toBe(400);
  const expectWorkshop = async (key: string, grants: string[]) => {
    expect((await pod()).kind).toBe("inside");
    expect(await read()).toMatchObject({ allowed: true, tier: { key }, grants: ["community", ...grants, "pod:builder-workshop"] });
    const funded = await read(memberEmail, "&source=polynet");
    expect(funded.allowed).toBe(false);
    expect(funded.monthly_funding).toBeUndefined();
    const rows = await t.run(ctx => ctx.db.query("communityAppGrants").withIndex("by_app_email",
      q => q.eq("appId", app.app_id).eq("email", memberEmail)).collect());
    expect(rows).toMatchObject([{ active: true, tierKey: key }]);
  };
  await expectWorkshop("cris", ["de:cris"]);
  expect(await report(10, "cris")).toBe("in"); // Legacy ties are processed in arrival order.
  expect(await report(9)).toBe("ignored_stale");
  await expectWorkshop("cris", ["de:cris"]);
  expect(await report(12)).toBe("in");
  expect((await pod()).kind).toBe("not_found");
  expect((await read()).grants).toEqual(["community", "de:connect"]);
  expect(await report(13, "cris")).toBe("in");
  await expectWorkshop("cris", ["de:cris"]);

  // Future opt-in, in the fixture only. Whichever agreement remains owns the same seat.
  await bind();
  expect(await sale(true, 14)).toBe("in");
  await expectWorkshop("builder", external.grants);
  expect(await report(15, "cris")).toBe("in");
  expect(await sale(false, 14)).toBe("ignored_stale");
  await expectWorkshop("cris", ["de:cris"]);
  expect(await sale(false, 16)).toBe("ended");
  expect((await read()).allowed).toBe(false);
  expect(await inventory()).toEqual(before);
  expect(await t.run(ctx => ctx.db.query("communitySubscriptions").collect())).toEqual([]);
  expect(await t.run(ctx => ctx.db.query("checkoutSessions").collect())).toEqual([]);
  expect(stripe.checkout.sessions.create).not.toHaveBeenCalled();
});

test("legacy app members keep their plan when only Builder is configured to include the private workshop", async () => {
  const { owner, member, communityId, workshop, external, bind, post, sale, read, check, access } = await externalOffer(false);
  await owner.mutation(api.communityTiers.saveCommunityTier, { communityId, key: "member", name: "Connect", grants: ["de:connect"] });
  for (const [name, price] of [["Setter", 19700], ["CRIS", 29700]] as const) {
    await owner.mutation(api.communityTiers.saveCommunityTier, {
      communityId, name, monthlyAmountBaseUnits: price, grants: ["de:" + name.toLowerCase()],
    });
  }
  const report = async (occurred_at_ms: number, tier?: string) => {
    const response = await post("sales", { active: true, occurred_at_ms, tier });
    expect(response.status).toBe(200);
    return (await response.json()).outcome;
  };
  // This membership predates the external checkout and its required timestamp.
  expect((await post("sales", { active: true })).status).toBe(200);
  expect(await bind()).toEqual({ key: "builder" });
  expect(await check()).toMatchObject({ status: "held" });
  expect((await post("sales", { active: true })).status).toBe(400);
  expect((await post("sales", { active: false })).status).toBe(400);

  const date = (days: number) => new Date(start + days * day).toISOString();
  await owner.mutation(api.communityEvents.saveCommunityEvent, { eventId: null, payload: {
    community_id: String(communityId), pod_channel_id: String(workshop), title: "Workshop",
    starts_at: date(1), timezone: "UTC", location_type: "online", recurrence_frequency: "weekly",
  } });
  const expectPlan = async (key: string, grants: string[]) => {
    await access(true);
    expect(await read()).toMatchObject({ tier: { key }, grants: ["community", ...grants] });
    expect(await read(memberEmail, "&source=polynet")).toMatchObject({ allowed: false });
    const pod = await member.query(api.communityPods.getPodPage, { communityId, podSlug: external.pod });
    expect(pod.kind).toBe(key === "builder" ? "inside" : "not_found");
    const events = await member.query(api.communityEvents.listCommunityEvents, { communityId, startIso: date(0), endIso: date(14) });
    expect(events.map(event => event.title)).toEqual(key === "builder" ? ["Workshop", "Workshop"] : []);
  };
  await expectPlan("member", ["de:connect"]);
  expect(await report(10)).toBe("in");
  expect(await report(10)).toBe("ignored_stale");
  await expectPlan("member", ["de:connect"]);

  // The app reports an existing agreement change, never a second checkout.
  expect(await sale(true, 12)).toBe("in");
  expect(await report(11)).toBe("ignored_stale");
  await expectPlan("builder", [...external.grants, "pod:builder-workshop"]);
  // Builder ended, but a qualifying legacy agreement still exists.
  expect(await report(13)).toBe("in");
  expect(await sale(true, 12)).toBe("ignored_stale");
  await expectPlan("member", ["de:connect"]);
  for (const [timestamp, key] of [[14, "setter"], [15, "cris"]] as const) {
    expect(await report(timestamp, key)).toBe("in");
    await expectPlan(key, ["de:" + key]);
  }
  expect(stripe.checkout.sessions.create).not.toHaveBeenCalled();
});

test.each(["builder", "cris"])("independent Connect billing retains only its own grants after a %s refund", async tier => {
  const { t, buyer, communityId, member, owner, check, post, sale, read, bind, external, workshop: channel } = await externalOffer(false);
  if (tier === "cris") await owner.mutation(api.communityTiers.saveCommunityTier, {
    communityId, name: "CRIS", monthlyAmountBaseUnits: 29700, grants: ["de:cris"], podChannelIds: [channel],
  });
  await owner.mutation(api.communityTiers.saveCommunityTier, { communityId, key: "member", name: "Connect", grants: ["de:connect"] });
  const id = await t.run(async ctx => {
    const price = (await ctx.db.query("communityPricePoints").first())!;
    await ctx.db.patch(price._id, { providerAccountId: account });
    const membershipId = await ctx.db.insert("communityMemberships", {
      communityId, userId: buyer, role: "member", accessSource: "paid_subscription", pricePointId: price._id,
      state: "active", activationSequence: 1, activatedAt: start, createdAt: start, updatedAt: start,
    });
    return ctx.db.insert("communitySubscriptions", {
      communityId, userId: buyer, membershipId, pricePointId: price._id, source: "stripe", status: "active",
      providerSubscriptionId: subscription, providerAccountId: account, currentPeriodStartAt: start, currentPeriodEndAt: start + 30 * day,
      cancelAtPeriodEnd: false, createdAt: start, updatedAt: start,
    });
  });
  const snapshot = () => t.run(async ctx => ({ sub: await ctx.db.get(id), prices: await ctx.db.query("communityPricePoints").collect() }));
  const before = await snapshot();
  const native = () => read(memberEmail, "&source=polynet");
  const proof = await native();
  expect(proof).toMatchObject({ allowed: true, grants: ["community", "de:connect"], monthly_funding: { start_ms: start } });
  await bind();
  expect(await check()).toMatchObject({ status: "held" });
  expect(await check({})).toMatchObject({ status: "held" });
  expect(await member.query(api.communityPlanChange.getMyCommunityPlan, { communityId })).toMatchObject({ can_change: false, plans: [] });
  await expect(t.query(internal.communityPlanChange.planChangeTargetInternal, { userId: buyer, communityId, plan: "builder" }))
    .rejects.toThrow("plan_unavailable");
  const workshop = () => member.query(api.communityPods.getPodPage, { communityId, podSlug: external.pod });
  expect(await workshop()).toMatchObject({ kind: "not_found" });
  // A report is authoritative about an outside purchase already made, even
  // when the preflight would have held a new sale.
  const reported = await post("sales", { active: true, tier, occurred_at_ms: 100 });
  expect(await reported.json()).toMatchObject({ outcome: "in" });
  expect(await workshop()).toMatchObject({ kind: "inside" });
  expect(await native()).toEqual(proof);
  expect(await sale(false, 101)).toBe("kept_by_other_access");
  expect(await workshop()).toMatchObject({ kind: "not_found" });
  expect((await read()).grants).toEqual(["community", "de:connect"]);
  expect(await native()).toEqual(proof);
  expect(await snapshot()).toEqual(before);
  expect(stripe.subscriptions.update).not.toHaveBeenCalled();
  expect(stripe.subscriptions.cancel).not.toHaveBeenCalled();
});

test("an external plan never needs a Polynet seller and stopping sales preserves existing app rights", async () => {
  const { t, communityId, owner, app, bind, check, sale, read, post } = await externalOffer(false);
  await t.run(async ctx => { await ctx.db.delete((await ctx.db.query("userStripeConnectAccounts").unique())!._id); });
  await bind();
  expect(await check()).toMatchObject({ status: "clear" });
  expect(await sale(true, 100)).toBe("in");
  const other = await owner.mutation(api.connectedApps.registerConnectedApp, { communityId, name: "Independent" });
  expect((await post("sales", { active: true }, other.secret)).ok).toBe(true);
  await owner.mutation(api.communityTiers.archiveCommunityTier, { communityId, key: "builder" });
  expect(await check()).toEqual({ app_id: app.app_id, status: "unavailable" });
  expect((await post("sales", { email: "new@example.com", tier: "builder", active: true, occurred_at_ms: 101 })).status).toBe(400);
  expect(await sale(true, 102)).toBe("in");
  expect((await read()).grants).toContain("pod:builder-workshop");
  expect(await sale(false, 103)).toBe("in");
  expect(await read()).toMatchObject({ allowed: true, grants: ["community"] });
  expect((await owner.query(api.communityTiers.listCommunityTiers, { communityId })).paid_joins_closed).toBe(true);
});

test("external checkout holds blocked, removed and payment-held buyers and rejects ambiguous identity", async () => {
  const { t, buyer, communityId, check, external, post, sale, read } = await externalOffer();
  const id = await t.run(ctx => ctx.db.insert("communityMemberships", {
    communityId, userId: buyer, role: "member", accessSource: "app_grant", state: "left",
    activationSequence: 1, activatedAt: start, createdAt: start, updatedAt: start,
  }));
  for (const state of ["left", "removed", "payment_hold"] as const) {
    await t.run(ctx => ctx.db.patch(id, { state }));
    expect(await check()).toMatchObject({ status: "held" });
  }
  const block = await t.run(async ctx => {
    await ctx.db.patch(id, { state: "lapsed" });
    const founder = await ctx.db.query("users").withIndex("by_normalizedEmail", q => q.eq("normalizedEmail", "founder@example.com")).unique();
    return ctx.db.insert("communityBlocks", { communityId, userId: buyer, createdByUserId: founder!._id, createdAt: start, updatedAt: start });
  });
  expect(await check()).toMatchObject({ status: "held" });
  expect(await sale(true, 1)).toBe("kept_out");
  expect(await read()).toMatchObject({ allowed: false });
  await sale(false, 2);
  await t.run(async ctx => {
    await ctx.db.patch(block, { liftedAt: start });
    await ctx.db.patch(buyer, { emailVerifiedAt: undefined });
  });
  expect(await check()).toMatchObject({ status: "unavailable" });
  await t.run(async ctx => {
    await ctx.db.patch(buyer, { emailVerifiedAt: start });
    await ctx.db.insert("users", { authSubject: "duplicate", handle: "duplicate", normalizedHandle: "duplicate",
      displayName: "Duplicate", email: memberEmail, normalizedEmail: memberEmail, emailVerifiedAt: start, createdAt: start, updatedAt: start });
  });
  expect(await check()).toMatchObject({ status: "unavailable" });
  expect((await post("checkout", { external }, "psk_" + "0".repeat(48))).status).toBe(401);
});

test("a native approval cannot be smuggled into a malformed external check", async () => {
  const { t, app, approve, check } = await privateOffer("hidden");
  for (const external of [null, false, {}, { tier: "builder", grants: approve.grants, pod: "workshop" }]) {
    const result = await t.fetch("/apps/v1/checkout", {
      method: "POST", headers: { authorization: "Bearer " + app.secret, "content-type": "application/json" },
      body: JSON.stringify({ email: memberEmail, approve, external }),
    });
    expect(await result.json()).toEqual({ app_id: app.app_id, status: "unavailable" });
  }
  expect(await check()).toBe("clear");
  expect(await t.run(ctx => ctx.db.query("communityCheckoutApprovals").collect())).toEqual([]);
});

test("the sign-in handler only attaches the outside purchase with verified identity", async () => {
  const { t, sale, external, read, communityId } = await externalOffer();
  const email = "signup@example.com";
  expect(await sale(true, start, email)).toBe("waiting_for_account");
  const subject = "signup";
  const signIn = (emailVerified: boolean) => t.withIdentity({ email, emailVerified, subject, name: "New buyer" })
    .mutation(api.auth.bootstrapActor, { authState: "authenticated", authSubject: subject, email });
  await signIn(false);
  expect(await read(email)).toMatchObject({ allowed: false });
  await signIn(true);
  await signIn(true);
  const signedIn = t.withIdentity({ email, emailVerified: true, subject });
  expect(await signedIn.query(api.communityPods.getPodPage, { communityId, podSlug: external.pod })).toMatchObject({ kind: "inside" });
  expect(await read(email)).toMatchObject({ allowed: true, tier: { key: "builder" } });
  expect(await read(email, "&source=polynet")).toMatchObject({ allowed: false });
  expect(await t.run(ctx => ctx.db.query("checkoutSessions").collect())).toEqual([]);
});

test("one community checkout rejects mixed setup and a second seller while keeping the original app contract", async () => {
  const { t, owner, plan, communityId, bind, check, external, communitySlug } = await externalOffer(false);
  await expect(owner.mutation(api.communityTiers.saveCommunityTier, {
    ...plan, closePaidJoins: false, keepNativeJoins: true,
  } as any)).rejects.toThrow();
  expect(await t.query(api.communityLanding.getCommunityLandingPage, { communitySlug })).toMatchObject({ ok: true, plans: [{ plan: null }] });
  await bind();
  const other = await owner.mutation(api.connectedApps.registerConnectedApp, { communityId, name: "Second" });
  await expect(owner.mutation(api.communityTiers.saveCommunityTier, {
    ...plan, name: "Second", externalAppId: other.app_id,
  })).rejects.toThrow("community_checkout_app_unavailable");
  const settings = await owner.query(api.communityTiers.listCommunityTiers, { communityId });
  expect(settings.external_apps?.map(app => app.id)).toEqual([plan.externalAppId]);
  expect(settings.can_sync).toBeUndefined();
  expect(await check({ external, allow_native: true })).toMatchObject({ status: "unavailable" });
  expect(await check()).toMatchObject({ status: "clear", external });
  expect(await t.query(api.communityLanding.getCommunityLandingPage, { communitySlug })).toMatchObject({ paid_joins_closed: true, plans: [] });
});
