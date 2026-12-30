import { convexTest } from "convex-test";
import Stripe from "stripe";
import { Webhook } from "standardwebhooks";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { api, internal } from "./_generated/api";
import { mixedCheckPending } from "./communityCheckoutApproval";
import { attachAppGrantsForVerifiedEmail } from "./communityAppSales";
import { readOfferPage, verifyOffer } from "./externalOffers";
import schema from "./schema";

const modules = import.meta.glob(["./**/*.ts", "!./**/*.test.ts"]);
const now = Date.UTC(2026, 11, 1);
const email = "member@example.com";
const stripe = { provider: "stripe", name: "Studio", offer: "price_Studio", key: "rk_test_fixture_only", webhook: "whsec_fixture_only" } as const;
const whop = { provider: "whop", name: "Class", offer: "plan_Class", key: "fixture_whop_read", webhook: "ws_fixture_only_123" } as const;
const price = { object: "price", id: stripe.offer, product: "prod_One", livemode: false, type: "recurring" };
function subscription() {
  return {
    object: "subscription", id: "sub_One", livemode: false, customer: { object: "customer", id: "cus_One", email },
    status: "active", items: { data: [{ price }] }, current_period_end: now / 1000 + 86400,
    latest_invoice: { object: "invoice", id: "in_1", subscription: "sub_One", customer: "cus_One",
      amount_paid: 9700, status: "paid", paid: true,
      charge: { object: "charge", customer: "cus_One", invoice: "in_1", paid: true, refunded: false, disputed: false } },
  };
}
const account = { id: "biz_One" };
const membership = { account, id: "mem_One", variant_id: whop.offer, user_id: "user_One", member_id: "mber_One", status: "active" };
const member = { id: membership.member_id, account_id: account.id, user: { id: membership.user_id }, email, banned_at: null };
const list = (...data: unknown[]) => ({ object: "list", has_more: false, data });
const memberships = (...data: unknown[]) => ({ page_info: { has_next_page: false }, data });
const remote = vi.fn();
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(now);
  vi.stubEnv("ARX_DB_KEY", "fixture-only");
  vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_fixture");
  vi.stubGlobal("fetch", remote);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

async function setup(verified = true) {
  const t = convexTest(schema, modules);
  const { communityId, userId } = await t.run(async ctx => {
    const user = (handle: string, valid: boolean) => ctx.db.insert("users", {
      authSubject: handle, handle, displayName: handle, normalizedHandle: handle,
      email: handle + "@example.com", normalizedEmail: handle + "@example.com", ...(valid && { emailVerifiedAt: now }),
      createdAt: now, updatedAt: now,
    });
    const ownerId = await user("founder", true);
    const userId = await user("member", verified);
    const communityId = await ctx.db.insert("communities", {
      ownerId, slug: "club", name: "Club", lifecycleStatus: "active", lifecycleGeneration: 0, visibility: "unlisted",
      inferenceFundingPolicy: "managed_required", entryPolicy: "paid_subscription", activeMemberCount: 0, createdAt: now, updatedAt: now,
    } as any);
    return { communityId, userId };
  });
  const owner = t.withIdentity({ subject: "founder" });
  const buyer = t.withIdentity({ subject: "member" });
  const app = await owner.mutation(api.connectedApps.registerConnectedApp, { communityId, name: "Test" });
  const response: Record<string, unknown> = {
    ["/v1/prices/price_Studio"]: price, ["/v1/subscriptions"]: list(subscription()),
    ["/api/v1/permissions"]: { data: ["member:basic:read", "plan:basic:read", "member:email:read"].map(action => ({ action, granted: true })) },
    ["/api/v1/variants/plan_Class"]: { id: whop.offer, account },
    ["/api/v1/memberships"]: memberships(membership), ["/api/v1/members/mber_One"]: member,
  };
  remote.mockImplementation(async (raw: string, init: RequestInit) => {
    const url = new URL(raw);
    if (init.method !== "GET" || init.redirect !== "error" || !["api.stripe.com", "api.whop.com"].includes(url.host)) throw new Error();
    const body = response[url.pathname];
    return body ? Response.json(body) : new Response(null, { status: 503 });
  });
  const options = (offer: typeof stripe | typeof whop) => ({
    ...offer, communityId, grants: [offer.provider + ":paid"], podChannelIds: [], keepNativeJoins: true as const,
  });
  const connect = (offer: typeof stripe | typeof whop) => owner.action(api.externalBilling.connect, options(offer));
  const source = async (provider = "stripe") => (await t.run(ctx => ctx.db.query("communityBillingSources").collect()))
    .find(row => row.provider === provider)!;
  const sync = async (provider = "stripe") => {
    const row = await source(provider);
    await t.action(internal.externalBilling.sync, { id: row._id, revision: row.revision });
  };
  const grants = () => t.run(ctx => ctx.db.query("communityAppGrants").collect());
  const access = async (suffix = "") => (await t.fetch("/apps/v1/access?email=" + email + suffix, {
    headers: { authorization: "Bearer " + app.secret },
  })).json();
  return { t, communityId, userId, owner, buyer, app, response, options, connect, sync, grants, access, source };
}

test("owner-only binding rejects native prices, full keys, wrong modes and duplicate mappings", async () => {
  const { owner, buyer, communityId, options, connect, t, source, app } = await setup();
  await expect(buyer.action(api.externalBilling.connect, options(stripe))).rejects.toThrow("external_source_unavailable");
  await expect(connect({ ...stripe, key: "sk_live_not_allowed" } as any)).rejects.toThrow("external_offer_unverified");
  expect(remote).not.toHaveBeenCalled();
  remote.mockResolvedValueOnce(Response.json({ ...price, livemode: true }));
  await expect(connect(stripe)).rejects.toThrow("external_offer_unverified");
  const native = await t.run(ctx => ctx.db.insert("communityPricePoints", {
    communityId, providerPriceId: stripe.offer, name: "Member", amountBaseUnits: 1000, isCurrent: true,
    billingPeriod: "monthly", currency: "usd", currencyDecimals: 2, createdAt: now, updatedAt: now,
  }));
  await expect(connect(stripe)).rejects.toThrow("external_offer_in_use");
  await t.run(ctx => ctx.db.patch(native, { providerPriceId: "price_Native" }));
  await connect(stripe);
  await expect(connect(stripe)).rejects.toThrow("external_offer_in_use");
  const saved = await source();
  const settings = await owner.query(api.communityTiers.listCommunityTiers, { communityId });
  expect(settings).toMatchObject({ mixed_checkout: true, tiers: [{ base: true }, { key: "studio", monthly_amount_base_units: null,
    sync: { provider: "stripe", webhook: true } }] });
  for (const secret of [stripe.key, stripe.webhook]) expect(JSON.stringify([saved, settings])).not.toContain(secret);
  expect(JSON.stringify(settings)).not.toContain(saved.encryptedSecretHex);
  await expect(owner.mutation(api.communityTiers.archiveCommunityTier, { communityId, key: "studio" })).rejects.toThrow();
  const fakeSale = await t.fetch("/apps/v1/sales", { method: "POST", headers: {
    authorization: "Bearer " + app.secret, "content-type": "application/json",
  }, body: JSON.stringify({ email, active: true, tier: "studio" }) });
  expect(fakeSale.ok).toBe(false);
  expect(await t.run(ctx => ctx.db.query("communityPricePoints").collect())).toHaveLength(1);
});

test("verified signup, duplicate reads, failed renewal, restoration, refund, cancellation and original identity", async () => {
  const { connect, sync, grants, access, t, response, userId } = await setup(false);
  await connect(stripe);
  await sync();
  expect(await grants()).toMatchObject([{ active: true }]);
  expect((await grants())[0].userId).toBeUndefined();
  await t.run(async ctx => {
    await ctx.db.patch(userId, { emailVerifiedAt: now });
    await attachAppGrantsForVerifiedEmail(ctx, userId, email, now);
  });
  await sync();
  expect(await grants()).toHaveLength(1);
  expect(await access()).toMatchObject({ allowed: true, grants: ["community", "stripe:paid"] });
  expect(await access("&source=polynet")).toMatchObject({ allowed: false });
  const sub = subscription();
  sub.customer.email = "another@example.com";
  response["/v1/subscriptions"] = list(sub);
  await sync();
  expect(await grants()).toMatchObject([{ userId, email, active: true }]);
  for (const status of ["past_due", "active", "refunded", "active", "canceled"]) {
    sub.status = status === "refunded" ? "active" : status;
    sub.latest_invoice.charge.refunded = status === "refunded";
    await sync();
    expect(await access()).toMatchObject({ allowed: status === "active" });
  }
  expect(await t.run(ctx => ctx.db.query("communitySubscriptions").collect())).toEqual([]);
  expect(await t.run(ctx => ctx.db.query("checkoutSessions").collect())).toEqual([]);
});

test("a failed last page, stale response, rotated key and disconnect cannot erase an independent Whop seat", async () => {
  const { t, owner, buyer, response, source, access, connect, sync, options, communityId } = await setup();
  await connect(stripe);
  await connect(whop);
  await sync(); await sync("whop");
  expect((await access()).grants.sort()).toEqual(["community", "stripe:paid", "whop:paid"]);
  const row = await source();
  const id = row._id;
  expect(await t.run(ctx => mixedCheckPending(ctx, communityId))).toBe(false);
  response["/v1/subscriptions"] = { ...list({ ...subscription(), id: "sub_Other", status: "canceled" }), has_more: true };
  await sync();
  expect((await source()).cursor).toBe("sub_Other");
  response["/v1/subscriptions"] = null;
  await sync();
  expect((await source()).lastErrorAt).toBe(now);
  expect(await t.run(ctx => mixedCheckPending(ctx, communityId))).toBe(true);
  expect((await access()).grants).toContain("stripe:paid");
  response["/v1/subscriptions"] = list(subscription());
  await owner.action(api.externalBilling.connect, { ...options(stripe), replace: id, key: "rk_test_rotated_fixture" });
  await t.mutation(internal.externalBilling.applyPage, { id, revision: row.revision, page: { purchases: [] } });
  expect((await access()).grants).toContain("stripe:paid");
  const remove = { communityId, id, operation: "disconnect" as const };
  await expect(buyer.mutation(api.externalBilling.manage, remove)).rejects.toThrow();
  await owner.mutation(api.externalBilling.manage, remove);
  await sync();
  expect((await source()).encryptedSecretHex).toBe("");
  expect(await access()).toMatchObject({ allowed: true, grants: ["community", "whop:paid"] });
  response["/api/v1/memberships"] = memberships({ ...membership, status: "canceled" });
  await sync("whop");
  expect(await access()).toMatchObject({ allowed: false });
});

test("Whop documented raw-secret signature verifies with the published timestamp", () => {
  // https://docs.whop.com/developer/guides/webhooks
  const id = "msg_bQPHmO2eBnHYtWWuxAN9K3Xd";
  const key = "ws_" + "0123456789abcdef".repeat(4);
  vi.setSystemTime(1786381404000);
  const payload = JSON.stringify({ id, type: "payment.succeeded", api_version: "v1" });
  expect(new Webhook(key, { format: "raw" }).verify(payload, {
    "webhook-id": id, "webhook-timestamp": "1786381404",
    "webhook-signature": "v1,046B11XXOpx7zrQSTM+XYW8FwYZ+NqHCuvMDAF5Wr/A=",
  })).toMatchObject({ id });
});

test("signed hooks wake a read, never trust the payload, and reject cross-account or forged notifications", async () => {
  const { t, source, connect, grants, sync, response } = await setup();
  await connect(whop);
  await connect(stripe);
  const hook = async (provider: string, body: object, valid = true) => {
    const raw = JSON.stringify(body);
    const headers: Record<string, string> = provider === "stripe" ? {
      "stripe-signature": await Stripe.webhooks.generateTestHeaderStringAsync({ payload: raw, secret: stripe.webhook }),
    } : {
      "webhook-id": "msg_One", "webhook-timestamp": String(now / 1000),
      "webhook-signature": new Webhook(whop.webhook, { format: "raw" }).sign("msg_One", new Date(now), raw),
    };
    return (await t.fetch("/billing/external/" + (await source(provider))._id, {
      method: "POST", headers, body: valid ? raw : raw + " ",
    })).status;
  };
  const event = { id: "msg_One", api_version: "v1", account_id: account.id, data: { email: "other@example.com" } };
  for (const provider of ["stripe", "whop"]) expect(await hook(provider, event, false)).toBe(400);
  expect(await hook("stripe", { livemode: true })).toBe(400);
  expect(await hook("whop", { ...event, account_id: "biz_Two" })).toBe(400);
  expect(await hook("stripe", { livemode: false, type: "invoice.paid" })).toBe(204);
  expect(await hook("whop", event)).toBe(204);
  expect(await hook("whop", event)).toBe(204);
  expect(await grants()).toEqual([]);
  response["/api/v1/memberships"] = memberships();
  await sync("whop");
  expect(await grants()).toEqual([]);
  expect((await source("whop")).lastHookAt).toBe(now);
});

test("provider reads reject wrong owners, malformed pagination and unauthorized email reads", async () => {
  const { response } = await setup();
  const offer = await verifyOffer("whop", whop.offer, whop.key);
  for (const invalid of [{ ...member, email: null }, { ...member, user: { id: "other" } }, { ...member, account_id: "other" }]) {
    response["/api/v1/members/mber_One"] = invalid;
    await expect(readOfferPage(offer, whop.key)).rejects.toThrow();
  }
  for (const invalid of [memberships({ ...membership, variant_id: "plan_Invalid" }), { data: [], page_info: { has_next_page: true } }]) {
    response["/api/v1/memberships"] = invalid;
    await expect(readOfferPage(offer, whop.key)).rejects.toThrow();
  }
  response["/api/v1/permissions"] = { data: [] };
  await expect(verifyOffer("whop", whop.offer, whop.key)).rejects.toThrow();
  const stripeOffer = await verifyOffer("stripe", stripe.offer, stripe.key);
  response["/v1/subscriptions"] = list({ ...subscription(), metadata: { local_session_id: "native" } });
  expect((await readOfferPage(stripeOffer, stripe.key)).purchases).toEqual([]);
});

test("a paged import survives scheduled retries, two purchases for the same buyer end independently", async () => {
  const { response, source, t, communityId, owner, connect, sync, grants, access } = await setup();
  await connect(stripe);
  const id = (await source())._id;
  expect(await t.run(ctx => mixedCheckPending(ctx, communityId))).toBe(true);
  response["/v1/subscriptions"] = { ...list(subscription()), has_more: true };
  await sync();
  const second = subscription();
  second.id = second.latest_invoice.subscription = "sub_Two";
  response["/v1/subscriptions"] = list(second);
  vi.setSystemTime(now + 6 * 60_000);
  await t.mutation(internal.externalBilling.due, {});
  await sync();
  expect((await grants()).filter(row => row.active)).toHaveLength(2);
  expect(await t.run(ctx => mixedCheckPending(ctx, communityId))).toBe(false);
  await owner.mutation(api.externalBilling.manage, { id, communityId, operation: "refresh" });
  await sync();
  expect((await grants()).filter(row => row.active).map(row => row.externalRef)).toEqual(["sub_Two"]);
  expect(await access()).toMatchObject({ allowed: true });
  response["/v1/subscriptions"] = list();
  await sync();
  expect(await access()).toMatchObject({ allowed: false });
});
