import assert from "node:assert/strict";
import { test, vi } from "vitest";
import type Stripe from "stripe";
import { api } from "../../convex/_generated/api";
import { getStripeClient } from "../../convex/stripeCore";
import { setup, type Fixture } from "./fixture";
import { refundRun, sellerRefundRun } from "./refunds";
import { checkStagingReceipts, openSandbox, listen, until, type Sandbox } from "./provider";

async function clockRun(env: Sandbox, listener: Awaited<ReturnType<typeof listen>>, fixture: Fixture) {
  const { stripe, opts } = env;
  const { access, deliver, bill, email, member, communityId, t } = fixture;
  const clock = await stripe.testHelpers.testClocks.create({
    name: "Polynet renewal " + fixture.run, frozen_time: Math.floor(Date.now() / 1000),
  }, opts);
  const advance = async (frozen_time: number) => {
    await stripe.testHelpers.testClocks.advance(clock.id, { frozen_time }, opts);
    await until("test clock ready", async () => {
      const updated = await stripe.testHelpers.testClocks.retrieve(clock.id, {}, opts);
      assert(updated.status !== "internal_failure");
      return updated.status === "ready" ? true : null;
    }, 90);
  };
  let hosted: string | undefined;
  try {
    const customer = await stripe.customers.create({
      email, test_clock: clock.id, metadata: { polynet_sandbox_run: fixture.run },
    }, opts);
    assert.equal(customer.livemode, false);
    const { session, finish } = await fixture.start(customer.id);
    hosted = session.id;
    assert.equal((await finish()).status, "pending");
    await access(false);
    await listener.pay(session);
    await deliver("checkout.session.completed", event => event.id === session.id, true);
    assert.equal((await finish()).status, "joined");
    assert.equal((await finish()).status, "joined");
    await access(true);
    const rows = await t.run(ctx => ctx.db.query("communitySubscriptions").collect());
    assert.equal(rows.length, 1);
    const id = rows[0].providerSubscriptionId;
    assert(id && rows[0].providerCustomerId === customer.id);
    const read = () => stripe.subscriptions.retrieve(id, { expand: ["latest_invoice"] }, opts);
    const paid = await read();
    assert(!paid.livemode && paid.customer === customer.id && paid.test_clock === clock.id);
    assert.equal(paid.application_fee_percent, 2.9);
    assert.equal(paid.status, "active");
    const firstTerm = paid.items.data[0].current_period_end;
    assert.equal((await bill()).periodEnd, firstTerm * 1000);
    console.info("Checkout confirmed. Replay and repeat return produced one membership and app access.");
    const failing = await stripe.paymentMethods.attach("pm_card_chargeCustomerFail", { customer: customer.id }, opts);
    await stripe.subscriptions.update(id, { default_payment_method: failing.id }, opts);
    await advance(firstTerm + 5);
    await advance(firstTerm + 7_200);
    const failed = await until("failed renewal", async () => {
      const sub = await read();
      return sub.status === "past_due" ? sub : null;
    });
    const invoice = failed.latest_invoice as Stripe.Invoice;
    assert(invoice?.status === "open" && invoice.amount_remaining === 2950);
    await deliver("invoice.payment_failed", event => event.id === invoice.id);
    const due = await bill();
    assert.equal(due.status, "past_due");
    const billingAction = async (mode: "refresh" | "payment") => {
      const current = await bill();
      return member.action(api.communityMemberBilling.openMyBilling, { id: rows[0]._id, updatedAt: current.updatedAt, mode });
    };
    await billingAction("refresh");
    assert.equal((await bill()).periodEnd, firstTerm * 1000);
    await access(true, firstTerm * 1000 + 1);
    await access(false, (firstTerm + 48 * 3600) * 1000 + 1);
    // The signed invoice URL can rotate between reads. Observe the unmodified
    // Stripe response used by Billing and verify the actual invoice identity.
    const reads = vi.spyOn(getStripeClient().subscriptions, "retrieve");
    const link = await billingAction("payment");
    const latest = (await reads.mock.results[0].value).latest_invoice as Stripe.Invoice;
    reads.mockRestore();
    assert(latest.id === invoice.id && latest.customer === customer.id && latest.status === "open");
    assert(link.url && link.url === latest.hosted_invoice_url);
    console.info("Decline and 48-hour boundary confirmed. Same invoice, URL rotated:", link.url !== invoice.hosted_invoice_url);
    await listener.recover(latest);
    const repaired = await stripe.invoices.retrieve(invoice.id, {}, opts);
    assert.equal(repaired.amount_paid, 2950);
    await deliver("invoice.paid", event => event.id === invoice.id);
    const current = await bill();
    assert.equal(current.status, "active");
    const nextTerm = (await read()).items.data[0].current_period_end;
    assert(nextTerm > firstTerm);
    assert.equal(current.periodEnd, nextTerm * 1000);
    await access(true, (firstTerm + 49 * 3600) * 1000);
    assert.equal((await stripe.subscriptions.list({ customer: customer.id, status: "all" }, opts)).data.length, 1);
    console.info("Recovery charged the same invoice once. One Stripe subscription remains.");
    await member.mutation(api.communityAdmin.leaveCommunity, {
      communityId, expectedBilling: { id: rows[0]._id, updatedAt: current.updatedAt },
    });
    await until("Polynet stop requested with Stripe", async () => (await read()).cancel_at_period_end || null);
    await deliver("customer.subscription.updated", event => event.id === id && event.cancel_at_period_end);
    assert.equal((await bill()).cancellation, "confirmed");
    await access(true, nextTerm * 1000 - 1);
    await access(false, nextTerm * 1000 + 1);
    await advance(nextTerm + 3);
    await deliver("customer.subscription.deleted", event => event.id === id);
    assert.equal((await read()).status, "canceled");
    await access(false);
    console.info("Stripe confirmed the scheduled stop and cancellation. Both access paths closed.");
  } finally {
    if (hosted) {
      const checkout = await stripe.checkout.sessions.retrieve(hosted, {}, opts);
      if (checkout.status === "open") await stripe.checkout.sessions.expire(hosted, {}, opts);
    }
    const removed = await stripe.testHelpers.testClocks.del(clock.id, {}, opts);
    assert(removed.deleted);
    console.info("Test clock removed.");
  }
}

test("Polynet Connect sandbox preflight", async () => {
  const listener = await listen(await openSandbox());
  listener.close();
  console.info("Test platform, seller, destinations and CLI ready. No payment created.");
});

test.each(["renewal", "guest-refund", "member-refund", "seller-stop"])("Polynet Connect sandbox %s", async (journey) => {
  const env = await openSandbox();
  const listener = await listen(env);
  try {
    const fixture = await setup(env, listener);
    console.info("Polynet sandbox ready · " + fixture.run);
    if (journey === "renewal") await clockRun(env, listener, fixture);
    else if (journey === "seller-stop") await sellerRefundRun(env, fixture);
    else await refundRun(env, listener, fixture, journey === "guest-refund");
    console.info("Verified Stripe CLI deliveries", fixture.handled);
    await checkStagingReceipts([...fixture.eventIds]);
  } finally {
    vi.restoreAllMocks();
    listener.close();
    vi.unstubAllEnvs();
  }
});
