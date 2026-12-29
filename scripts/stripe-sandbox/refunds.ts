import assert from "node:assert/strict";
import type Stripe from "stripe";
import { api } from "../../convex/_generated/api";
import type { Fixture } from "./fixture";
import { until, type Sandbox, type listen } from "./provider";

type Listener = Awaited<ReturnType<typeof listen>>;

async function ledger({ stripe, opts, seller }: Sandbox, sub: Stripe.Subscription) {
  const invoice = sub.latest_invoice;
  assert(invoice && typeof invoice !== "string" && !invoice.livemode && invoice.customer === sub.customer);
  assert(invoice.status === "paid" && invoice.amount_paid === 2950 && invoice.currency === "usd");
  const payments = await stripe.invoicePayments.list({ invoice: invoice.id, status: "paid" }, opts);
  assert(payments.data.length === 1 && !payments.has_more);
  const payment = payments.data[0];
  const intent = payment.payment.payment_intent;
  assert(!payment.livemode && payment.amount_paid === invoice.amount_paid && typeof intent === "string");
  const pi = await stripe.paymentIntents.retrieve(intent, {}, opts);
  assert(!pi.livemode && pi.customer === sub.customer && typeof pi.latest_charge === "string");
  const chargeId = pi.latest_charge;
  const charge = await until("charge, fee and balance entry", async () => {
    const ch = await stripe.charges.retrieve(chargeId, { expand: ["balance_transaction"] }, opts);
    return ch.application_fee && ch.balance_transaction ? ch : null;
  });
  assert(charge.paid && !charge.livemode && charge.amount === 2950 && charge.amount_refunded === 0);
  assert(charge.customer === sub.customer && charge.payment_intent === pi.id && charge.currency === "usd");
  const feeId = charge.application_fee;
  assert(typeof feeId === "string");
  const readFee = async () => {
    const fee = await stripe.applicationFees.retrieve(feeId, { expand: ["balance_transaction"] });
    assert(!fee.livemode && fee.charge === charge.id && fee.account === seller.id && fee.currency === "usd");
    assert.equal(fee.amount, 86);
    return fee;
  };
  const fee = await readFee();
  assert.equal(fee.amount_refunded, 0);
  const entry = charge.balance_transaction;
  assert(entry && typeof entry !== "string" && entry.amount === 2950 && entry.currency === "usd");
  assert.equal(entry.amount - entry.fee, entry.net);
  assert.equal(entry.fee_details.filter(d => d.type === "application_fee").reduce((n,d) => n + d.amount, 0), fee.amount);
  const credit = fee.balance_transaction;
  assert(credit && typeof credit !== "string" && credit.amount === fee.amount && credit.currency === "usd");
  assert.equal(credit.net, credit.amount - credit.fee);
  console.info("USD test ledger (cents)", { gross: entry.amount, applicationFee: fee.amount,
    otherSellerFees: entry.fee - fee.amount, sellerNet: entry.net, platformNet: credit.net });
  return { charge, feeId, readFee, entry, credit };
}

export async function refundRun(env: Sandbox, listener: Listener, fixture: Fixture, beforeSignIn: boolean) {
  const { stripe, opts, seller } = env;
  const { t, access, deliver, email, run } = fixture;
  const { session, finish } = await fixture.start();
  const expectedEmail = beforeSignIn ? "guest-" + run + "@example.com" : email;
  assert(!session.customer && !session.subscription && session.mode === "subscription");
  const getSub = async () => {
    const s = await stripe.checkout.sessions.retrieve(session.id, {}, opts);
    assert(!s.livemode && s.id === session.id && s.client_reference_id === session.client_reference_id);
    if (s.status === "open") {
      await stripe.checkout.sessions.expire(s.id, {}, opts);
      return null;
    }
    if (!s.subscription) return null;
    assert(s.status === "complete" && s.payment_status === "paid" && s.amount_total === 2950);
    assert(typeof s.subscription === "string" && typeof s.customer === "string");
    const sub = await stripe.subscriptions.retrieve(s.subscription, { expand: ["latest_invoice"] }, opts);
    assert(!sub.livemode && sub.customer === s.customer && sub.id === s.subscription);
    return { sub, checkout: s };
  };
  try {
    console.info("Guest test email " + expectedEmail);
    if (!beforeSignIn) assert.equal((await finish()).status, "pending");
    await access(false);
    await listener.pay(session);
    const paid = await getSub();
    assert(paid && paid.sub.status === "active" && paid.sub.application_fee_percent === 2.9);
    assert(paid.checkout.customer_details?.email === expectedEmail, "Use the displayed synthetic buyer address");
    const sub = paid.sub;
    await deliver("checkout.session.completed", e => e.id === session.id, true);
    const subscriptions = () => t.run(ctx => ctx.db.query("communitySubscriptions").collect());
    const getLocal = () => t.run(ctx => ctx.db.query("checkoutSessions").unique());
    const local = await getLocal();
    assert(local && local.sessionId === session.client_reference_id && local.providerAccountId === seller.id);
    assert(local.providerSubscriptionId === sub.id && local.providerCustomerId === sub.customer);
    if (beforeSignIn) {
      assert(!local.ownerUserId && !local.membershipGrantedAt);
      assert.equal((await subscriptions()).length, 0);
    } else {
      assert.equal((await finish()).status, "joined");
      assert.equal((await finish()).status, "joined");
      const rows = await subscriptions();
      assert(rows.length === 1 && rows[0].providerSubscriptionId === sub.id &&
        rows[0].providerAccountId === seller.id && rows[0].providerCustomerId === sub.customer);
    }
    await access(!beforeSignIn);
    const { charge, readFee, feeId, entry, credit } = await ledger(env, sub);
    const amounts = beforeSignIn ? [2950] : [1475, 1475];
    let returned = 0;
    let sellerNet = entry.net;
    let platformNet = credit.net;
    for (const [index, amount] of amounts.entries()) {
      const refund = await stripe.refunds.create({ charge: charge.id, amount }, {
        ...opts, idempotencyKey: "polynet-sandbox-" + run + "-" + index,
      });
      assert(refund.charge === charge.id && refund.amount === amount && refund.currency === "usd");
      await until("settled test refund", async () => {
        const value = await stripe.refunds.retrieve(refund.id, {}, opts);
        assert(value.status !== "failed" && value.status !== "canceled");
        return value.status === "succeeded" ? true : null;
      });
      returned += amount;
      const byRefund = () => deliver("refund.created", e => e.id === refund.id, true);
      const byCharge = () => deliver("charge.refunded", e => e.id === charge.id && e.amount_refunded === returned, true);
      if (index === 0) { await byRefund(); await byCharge(); }
      else { await byCharge(); await byRefund(); }
      await access(!beforeSignIn && returned < charge.amount);
      const reread = await stripe.charges.retrieve(charge.id, {}, opts);
      assert.equal(reread.amount_refunded, returned);
      const fee = await readFee();
      assert.equal(fee.amount_refunded, returned === 2950 ? 86 : 43);
      const rows = await t.run(ctx => ctx.db.query("communityApplicationFeeRefunds").collect());
      assert.equal(rows.length, index + 1);
      const row = rows.find(r => r.providerRefundId === refund.id);
      assert(row && row.providerChargeId === charge.id && row.providerAccountId === seller.id &&
        row.providerApplicationFeeId === feeId && row.status === "succeeded");
      assert.equal(row.amountBaseUnits, beforeSignIn ? 86 : 43);
      assert.equal(row.providerRefundedAmountBaseUnits, row.amountBaseUnits);
      const reversal = fee.refunds.data.find(r => r.id === row.providerApplicationFeeRefundId);
      assert(reversal && reversal.amount === row.amountBaseUnits && fee.refunds.data.length === rows.length);
      const debit = await stripe.applicationFees.retrieveRefund(feeId, reversal.id, { expand: ["balance_transaction"] });
      const debitEntry = debit.balance_transaction;
      assert(debitEntry && typeof debitEntry !== "string" && debitEntry.amount === -reversal.amount);
      platformNet += debitEntry.net;
      const refundEntry = (await stripe.refunds.retrieve(refund.id, { expand: ["balance_transaction"] }, opts)).balance_transaction;
      assert(refundEntry && typeof refundEntry !== "string" && refundEntry.amount === -amount);
      sellerNet += refundEntry.net;
      console.info("Refund reconciled (USD cents)", { returned, feeReturned: fee.amount_refunded,
        access: !beforeSignIn && returned < charge.amount, refundNet: refundEntry.net, platformNet });
    }
    assert.equal(platformNet, 0);
    const feeCredits = await until("seller application fee credits", async () => {
      const entries = await stripe.balanceTransactions.list({ source: charge.id, limit: 20 }, opts);
      assert(!entries.has_more);
      const credits = entries.data.filter(tx => tx.type === "adjustment" && tx.reporting_category === "fee");
      if (credits.length !== amounts.length) return null;
      assert(credits.every(tx => tx.currency === "usd" && tx.net === (beforeSignIn ? 86 : 43)));
      return credits.reduce((sum, tx) => sum + tx.net, 0);
    });
    assert.equal(feeCredits, credit.amount);
    assert.equal(sellerNet + feeCredits, -(entry.fee - credit.amount));
    console.info("After full refund (USD cents)", { sellerNet: sellerNet + feeCredits, feeCredits, platformNet });
    if (beforeSignIn) {
      assert.equal((await getLocal())?.communityHold, "refunded");
      const canceled = await stripe.subscriptions.retrieve(sub.id, {}, opts);
      assert.equal(canceled.status, "canceled", "Refunded guest must not renew");
      await deliver("customer.subscription.deleted", e => e.id === sub.id);
      assert.notEqual((await finish()).status, "joined");
      assert.equal((await subscriptions()).length, 0);
      console.info("Full guest refund canceled renewal before sign-in. No grant on return.");
    } else {
      const [row] = await subscriptions();
      assert.equal(row.riskAccessState, "revoked");
      const held = await fixture.bill();
      assert(held && held.id === row._id && held.status === "payment_hold" && !held.cancellation);
      const result = await fixture.member.mutation(api.communityAdmin.leaveCommunity, {
        communityId: fixture.communityId, expectedBilling: { id: row._id, updatedAt: held.updatedAt },
      });
      assert(result.ok && !result.access_until);
      await until("held member stop", async () => {
        const state = await stripe.subscriptions.retrieve(sub.id, {}, opts);
        return state.cancel_at_period_end || null;
      });
      await deliver("customer.subscription.updated", e => e.id === sub.id && e.cancel_at_period_end);
      assert.equal((await fixture.bill()).cancellation, "confirmed");
      console.info("Member stopped the held subscription in Billing. Stripe confirmed no renewal.");
    }
    await access(false);
  } finally {
    const active = await getSub();
    if (active && active.sub.status !== "canceled") {
      const stop = await stripe.subscriptions.cancel(active.sub.id, { prorate: false, invoice_now: false }, opts);
      assert(stop.status === "canceled" && !stop.livemode);
      console.info("Test subscription cleanup confirmed.");
    }
  }
}
