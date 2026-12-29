// Read-only operator check for a small private enrollment. The app may
// have a different merchant. Never import a sale, grant access or reveal
// a customer, a Stripe identifier or the browser id to the other product.
import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import { internalAction, internalQuery } from "./_generated/server";
import { getStripeClient, readStripeExpectsLiveMode } from "./stripeCore";
import { sha256Hex } from "./communityCheckoutBuyer";
import { setupApp } from "./communityCheckoutApproval";
import { isActivePlatformOwner } from "./operatorEntitlementsCore";
import { buildStripeConnectAccountSnapshot, canReceiveCommunityRevenue } from "./stripeConnectAccountCore";

const scope = { slug: v.string() };
// One first-party setup at a time. Only the operator's own community,
// before cutover, with its configured confidential app. No caller-supplied
// account number and no Stripe objects, identity documents or banking data
// beyond the masked destination in the operator report.
export const setupSeller = internalQuery({
  args: scope,
  handler: async (ctx, { slug }): Promise<string | null> => {
    const community = await ctx.db.query("communities").withIndex("by_slug", q => q.eq("slug", slug)).unique();
    if (!community || !await setupApp(ctx, community) ||
        !await isActivePlatformOwner(ctx, community.ownerId)) return null;
    const seller = await ctx.db.query("userStripeConnectAccounts")
      .withIndex("by_user", q => q.eq("userId", community.ownerId)).unique();
    return seller?.accountType === "express" && canReceiveCommunityRevenue(seller) ? seller.stripeAccountId : null;
  },
});

type SellerReview = {
  live: boolean; business: string | null; company: string | null; currency: string;
  publicSite: string | null; statement: string | null; cardPrefix: string | null;
  payout: { bank: string | null; last4: string; status: string } | null;
};

function publicSite(raw: string | null | undefined) {
  if (!raw) return null;
  try {
    const url = new URL(raw);
    return ["https:", "http:"].includes(url.protocol) ? url.hostname : null;
  } catch { return null; }
}

export const reviewSeller = internalAction({
  args: scope,
  handler: async (ctx, args): Promise<SellerReview> => {
    const accountId: string | null = await ctx.runQuery(internal.privateCheckoutEvidence.setupSeller, args);
    if (!accountId) throw new Error("seller_review_unavailable");
    const live = readStripeExpectsLiveMode();
    const stripe = getStripeClient();
    const account = await stripe.accounts.retrieve(accountId).catch(() => null);
    if (!account || account.id !== accountId || account.type !== "express" || !account.default_currency ||
        account.capabilities?.card_payments !== "active" || !canReceiveCommunityRevenue(buildStripeConnectAccountSnapshot(account)))
      throw new Error("seller_review_unavailable");
    const destinations = account.external_accounts ?? await stripe.accounts.listExternalAccounts(accountId, { limit: 10 })
      .catch(() => null);
    const defaults = destinations?.has_more === false ? destinations.data.filter(
      d => d.currency === account.default_currency && d.default_for_currency === true) : [];
    const bank = defaults.length === 1 ? defaults[0] : null;
    const payout = bank?.object === "bank_account" && (!bank.account || bank.account === accountId) &&
      !bank.customer && /^\d{4}$/.test(bank.last4)
      ? { bank: bank.bank_name ?? null, last4: bank.last4, status: bank.status } : null;
    if (accountId !== await ctx.runQuery(internal.privateCheckoutEvidence.setupSeller, args))
      throw new Error("seller_review_changed");
    return { live, business: account.business_profile?.name ?? null, company: account.company?.name ?? null,
      publicSite: publicSite(account.business_profile?.url),
      statement: account.settings?.payments?.statement_descriptor ?? null,
      cardPrefix: account.settings?.card_payments?.statement_descriptor_prefix ?? null,
      currency: account.default_currency, payout };
  },
});

type Session = Doc<"checkoutSessions">;
type Report = { appId: string; tier: string; rows: Array<Session | null> };

export const candidates = internalQuery({
  args: scope,
  handler: async (ctx, { slug }): Promise<Report | null> => {
    const community = await ctx.db.query("communities").withIndex("by_slug", q => q.eq("slug", slug)).unique();
    const gate = community?.exclusiveCheckout;
    if (!community || !gate) return null;
    const sessions = await ctx.db.query("checkoutSessions").withIndex("by_community_status",
      q => q.eq("communityId", community._id).eq("status", "complete")).take(51);
    if (sessions.length > 50) throw new Error("review_requires_pagination");
    const rows: Report["rows"] = [];
    for (const row of sessions) {
      if (row.mode !== "community_join") continue;
      const price = row.pricePointId && await ctx.db.get(row.pricePointId);
      if (!price || price.communityId !== community._id) { rows.push(null); continue; }
      if (price.tierKey !== gate.tierKey) continue;
      const sub = row.providerAccountId && row.providerSubscriptionId && await ctx.db.query("communitySubscriptions")
        .withIndex("by_providerAccount_subscription", q => q.eq("providerAccountId", row.providerAccountId)
          .eq("providerSubscriptionId", row.providerSubscriptionId)).unique();
      rows.push(sub && sub.source === "stripe" && sub.communityId === community._id && sub.userId === row.ownerUserId &&
        sub.pricePointId === price._id && sub.providerCustomerId === row.providerCustomerId && sub.riskAccessState !== "revoked" &&
        !row.communityHold && row.membershipGrantedAt && price.billingPeriod === "monthly" &&
        price.providerAccountId === row.providerAccountId && price.amountBaseUnits === row.amountBaseUnits &&
        price.currency === row.currency && price.currencyDecimals === 2 ? row : null);
    }
    return { appId: gate.appId, tier: gate.tierKey, rows };
  },
});

type Payment = { amount: number; currency: string; started: number; paid: number; clickId?: string; browserProof?: string };

async function initialInvoice(row: Session, live: boolean) {
  if (!row.providerCheckoutSessionId || !row.providerAccountId || !row.providerCustomerId || !row.providerSubscriptionId) return null;
  const session = await getStripeClient().checkout.sessions.retrieve(row.providerCheckoutSessionId, { expand: ["invoice"] },
    { stripeAccount: row.providerAccountId });
  const invoice = session.invoice;
  if (session.id !== row.providerCheckoutSessionId || session.livemode !== live || session.mode !== "subscription" ||
      session.client_reference_id !== row.sessionId || session.status !== "complete" || session.payment_status !== "paid" ||
      session.subscription !== row.providerSubscriptionId || session.customer !== row.providerCustomerId ||
      !invoice || typeof invoice === "string" || invoice.livemode !== live || invoice.customer !== row.providerCustomerId ||
      invoice.billing_reason !== "subscription_create" || invoice.status !== "paid" || invoice.amount_remaining !== 0 ||
      invoice.amount_paid <= 0 || invoice.amount_paid !== row.amountBaseUnits || invoice.currency !== row.currency ||
      !invoice.status_transitions.paid_at) return null;
  const details = invoice.parent?.subscription_details;
  if (details?.subscription !== row.providerSubscriptionId) return null;
  for (const metadata of [session.metadata, details.metadata]) {
    if (metadata?.local_session_id !== row.sessionId || metadata.community_id !== row.communityId ||
        metadata.community_price_point_id !== row.pricePointId || metadata.billing_period !== "monthly") return null;
  }
  const click = row.attributionClickId;
  const browser = row.attributionAnonymousId;
  const matched = click && browser && [session.metadata, details.metadata].every(
    m => m?.de_cid === click && m.de_aid === browser);
  return { id: invoice.id, payment: {
    amount: invoice.amount_paid, currency: invoice.currency, started: row.createdAt, paid: invoice.status_transitions.paid_at * 1000,
    ...(matched && { clickId: click, browserProof: await sha256Hex(click + ":" + browser) }),
  } };
}

// Initial invoices only. This is gross collection evidence, never a payout,
// net revenue, renewal count, permission to charge, or proof of a video view.
export const initialPayments = internalAction({
  args: scope,
  handler: async (ctx, args): Promise<{ appId: string; tier: string; live: boolean; payments: Payment[]; unresolved: number } | null> => {
    const report: Report | null = await ctx.runQuery(internal.privateCheckoutEvidence.candidates, args);
    if (!report) return null;
    const live = readStripeExpectsLiveMode();
    const byInvoice = new Map<string, Payment>();
    let unresolved = 0;
    for (const row of report.rows) {
      const found = row && await initialInvoice(row, live).catch(() => null);
      if (!found || byInvoice.has(found.id)) { unresolved++; continue; }
      byInvoice.set(found.id, found.payment);
    }
    return { appId: report.appId, tier: report.tier, live, payments: [...byInvoice.values()], unresolved };
  },
});
