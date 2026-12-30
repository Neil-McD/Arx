// The provider owns checkout and billing. Only authenticated GETs to the
// provider's own API may supply a membership. Never follow a payload URL.
import { readStripeExpectsLiveMode } from "./stripeCore";

export type Provider = "stripe" | "whop";
export type Offer = { provider: Provider; offer: string; seller: string };
export type Purchase = { id: string; buyer: string; email: string };
export type Page = { purchases: Purchase[]; next?: string };

function requireEvidence(ok: unknown): asserts ok {
  if (!ok) throw new Error("external_offer_unverified");
}

// Whop sandbox and live credentials look identical. Convex supplies the
// deployment URL. Never infer a destination from a key or a browser setting.
export function whopEnvironment(): "sandbox" | "live" | null {
  switch (process.env.CONVEX_CLOUD_URL) {
    case "https://quick-porcupine-949.convex.cloud": return "sandbox";
    case "https://wry-hawk-715.convex.cloud": return "live";
    default: return null;
  }
}

function whopApi() {
  const environment = whopEnvironment();
  requireEvidence(environment);
  return environment === "sandbox" ? "https://sandbox-api.whop.com/api/v1" : "https://api.whop.com/api/v1";
}

async function get(provider: Provider, key: string, path: string) {
  const stripe = provider === "stripe";
  const url = (stripe ? "https://api.stripe.com/v1" : whopApi()) + path;
  const response = await fetch(url, {
    method: "GET", redirect: "error",
    headers: {
      Authorization: "Bearer " + key,
      ...(stripe ? { "Stripe-Version": "2024-06-20" } : { "Api-Version-Date": "2026-12-23" }),
    },
    signal: AbortSignal.timeout(10_000),
  });
  requireEvidence(response.ok);
  return await response.json() as Record<string, any>;
}

function emailOf(raw: unknown) {
  requireEvidence(typeof raw === "string" && raw.length <= 320 && /^[^\s@]+@[^\s@]+$/.test(raw.trim()));
  return raw.trim().toLowerCase();
}

export async function verifyOffer(provider: Provider, offer: string, key: string): Promise<Offer> {
  requireEvidence(key.length >= 16 && key.length <= 512 && !/\s/.test(key));
  if (provider === "stripe") {
    const live = readStripeExpectsLiveMode();
    requireEvidence(/^price_[a-zA-Z0-9]{1,120}$/.test(offer) && key.startsWith(live ? "rk_live_" : "rk_test_"));
    const price = await get(provider, key, "/prices/" + offer);
    requireEvidence(price.id === offer && price.object === "price" && price.livemode === live &&
      price.type === "recurring" && typeof price.product === "string" &&
      !price.metadata?.community_price_point_id && !price.metadata?.pod_channel_id);
    return { provider, offer, seller: price.product };
  }
  requireEvidence(!/^(?:sk|rk|pk)_(?:live|test)_/.test(key));
  requireEvidence(/^plan_[a-zA-Z0-9]{1,120}$/.test(offer));
  const variant = await get(provider, key, "/variants/" + offer);
  requireEvidence(variant.id === offer && /^biz_[a-zA-Z0-9]+$/.test(variant.account?.id));
  // Whop can return an empty or partial list for a credential that lost
  // access to the account. Never interpret that as every buyer canceling.
  const actions = ["plan:basic:read", "member:basic:read", "member:email:read"];
  const query = new URLSearchParams({ resource_id: variant.account.id, actions: actions.join(",") });
  const permissions = await get(provider, key, "/permissions?" + query);
  requireEvidence(Array.isArray(permissions.data) && actions.every(action =>
    permissions.data.some((grant: any) => grant.action === action && grant.granted === true)));
  return { provider, offer, seller: variant.account.id };
}

// Pin the Stripe version with expandable invoice.charge. A refunded or
// disputed latest payment cannot keep a seat just because Stripe still
// considers the subscription active. No cancellation or refund calls here.
async function stripePage(source: Offer, key: string, cursor?: string): Promise<Page> {
  const params = new URLSearchParams({ price: source.offer, status: "all", limit: "10" });
  params.append("expand[]", "data.customer");
  params.append("expand[]", "data.latest_invoice.charge");
  if (cursor) params.set("starting_after", cursor);
  const page = await get("stripe", key, "/subscriptions?" + params);
  requireEvidence(page.object === "list" && Array.isArray(page.data) && typeof page.has_more === "boolean");
  const purchases: Purchase[] = [];
  for (const sub of page.data) {
    requireEvidence(sub.object === "subscription" && /^sub_[a-zA-Z0-9]+$/.test(sub.id) &&
      sub.livemode === readStripeExpectsLiveMode() && Array.isArray(sub.items?.data));
    if (sub.metadata?.local_session_id || sub.metadata?.community_price_point_id || sub.metadata?.pod_payment_id) continue;
    requireEvidence(["active", "trialing", "past_due", "unpaid", "paused", "incomplete", "incomplete_expired", "canceled"].includes(sub.status));
    if (!["active", "trialing"].includes(sub.status)) continue;
    requireEvidence(sub.items.data.some((item: any) =>
      item.price?.id === source.offer && item.price.product === source.seller));
    requireEvidence(Number.isSafeInteger(sub.current_period_end));
    if (sub.pause_collection || sub.current_period_end * 1000 <= Date.now()) continue;
    const invoice = sub.latest_invoice;
    if (sub.status === "active") {
      requireEvidence(invoice?.object === "invoice" && invoice.subscription === sub.id &&
        invoice.customer === sub.customer?.id && Number.isSafeInteger(invoice.amount_paid) && invoice.amount_paid >= 0 &&
        typeof invoice.paid === "boolean" && typeof invoice.status === "string");
      if (invoice.status !== "paid" || invoice.paid !== true) continue;
      if (invoice.amount_paid > 0) {
        const charge = invoice.charge;
        requireEvidence(charge?.object === "charge" && charge.customer === invoice.customer &&
          charge.invoice === invoice.id && typeof charge.paid === "boolean" && typeof charge.refunded === "boolean" && typeof charge.disputed === "boolean");
        if (!charge.paid || charge.refunded || charge.disputed) continue;
      }
    }
    requireEvidence(sub.customer?.object === "customer" && !sub.customer.deleted && /^cus_[a-zA-Z0-9]+$/.test(sub.customer.id));
    purchases.push({ id: sub.id, buyer: sub.customer.id, email: emailOf(sub.customer.email) });
  }
  const next = page.data[page.data.length - 1]?.id;
  if (page.has_more) requireEvidence(next && next !== cursor);
  return { purchases, ...(page.has_more && { next }) };
}

async function whopPage(source: Offer, key: string, cursor?: string): Promise<Page> {
  const params = new URLSearchParams({ account_id: source.seller, variant_id: source.offer, first: "10" });
  if (cursor) params.set("after", cursor);
  const page = await get("whop", key, "/memberships?" + params);
  requireEvidence(Array.isArray(page.data) && typeof page.page_info?.has_next_page === "boolean");
  const purchases: Purchase[] = [];
  for (const row of page.data) {
    requireEvidence(row.account?.id === source.seller && row.variant_id === source.offer &&
      /^mem_[a-zA-Z0-9]+$/.test(row.id) && ["active", "trialing", "completed", "past_due", "canceled", "expired", "scheduled", "unresolved"].includes(row.status));
    if (!["active", "trialing", "completed"].includes(row.status)) continue;
    if (row.expires_at != null) {
      requireEvidence(Number.isFinite(Date.parse(row.expires_at)));
      if (Date.parse(row.expires_at) <= Date.now()) continue;
    }
    // Unclaimed and business purchases have no verified personal identity.
    if (row.member_id === null || row.user_id === null) continue;
    requireEvidence(/^user_[a-zA-Z0-9]+$/.test(row.user_id));
    requireEvidence(/^mber_[a-zA-Z0-9]+$/.test(row.member_id));
    const member = await get("whop", key, "/members/" + row.member_id);
    requireEvidence(member.id === row.member_id && member.account_id === source.seller && member.user?.id === row.user_id);
    requireEvidence(member.banned_at === null || typeof member.banned_at === "string");
    if (!member.banned_at) purchases.push({ id: row.id, buyer: row.user_id, email: emailOf(member.email) });
  }
  const next = page.page_info.end_cursor;
  if (page.page_info.has_next_page) requireEvidence(page.data.length && typeof next === "string" && next && next !== cursor);
  return { purchases, ...(page.page_info.has_next_page && { next }) };
}

export async function readOfferPage(source: Offer, key: string, cursor?: string): Promise<Page> {
  return source.provider === "stripe" ? stripePage(source, key, cursor) : whopPage(source, key, cursor);
}
