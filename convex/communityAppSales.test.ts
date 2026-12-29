import { convexTest } from "convex-test";
import { expect, test, vi } from "vitest";
import { api, internal } from "./_generated/api";
import schema from "./schema";
import { requireCommunityChatAccess } from "./communityCore";
import { POLYNET_RENEWAL_WEBHOOK_GRACE_MS } from "./communitySubscriptionLifecycle";
import { attachPaidCheckoutsForVerifiedEmail, sha256Hex } from "./communityCheckoutBuyer";

const modules = import.meta.glob(["./**/*.ts", "!./**/*.test.ts"]);
const NOW = Date.now();

// A paid community (Distribution Engineer's) with three tiers and its app.
async function setup(t: ReturnType<typeof convexTest>) {
  const ids = await t.run(async (ctx) => {
    const user = (handle: string, verified = true) => ctx.db.insert("users", {
      authSubject: `${handle}-subject`, displayName: handle, handle, normalizedHandle: handle,
      email: `${handle}@example.com`, normalizedEmail: `${handle}@example.com`, ...(verified ? { emailVerifiedAt: NOW } : {}),
      createdAt: NOW, updatedAt: NOW,
    });
    const ownerId = await user("owner");
    const communityId = await ctx.db.insert("communities", {
      ownerId, slug: "de-pilot", name: "Distribution Engineer", lifecycleStatus: "active", lifecycleGeneration: 0, visibility: "published",
      inferenceFundingPolicy: "managed_required", entryPolicy: "paid_subscription", activeMemberCount: 0, createdAt: NOW, updatedAt: NOW,
    } as any);
    const basePrice = await ctx.db.insert("communityPricePoints", {
      communityId, billingPeriod: "monthly", name: "Connect", amountBaseUnits: 4700, currency: "usd", currencyDecimals: 2, isCurrent: true, createdAt: NOW, updatedAt: NOW,
    } as any);
    await ctx.db.insert("communityTiers", { communityId, key: "member", name: "Connect", rank: 0, grants: ["de:connect"], createdAt: NOW, updatedAt: NOW });
    await ctx.db.insert("communityTiers", { communityId, key: "setter", name: "Setter", rank: 1, grants: ["de:setter"], createdAt: NOW, updatedAt: NOW });
    await ctx.db.insert("communityTiers", { communityId, key: "cris", name: "CRIS", rank: 2, grants: ["de:cris"], createdAt: NOW, updatedAt: NOW });
    return { ownerId, communityId, basePrice, user: null as any };
  });
  const app = await t.withIdentity({ subject: "owner-subject" }).mutation(api.connectedApps.registerConnectedApp, { communityId: ids.communityId, name: "DE" });
  return { ...ids, app };
}

const newUser = (t: ReturnType<typeof convexTest>, handle: string, verified = true) => t.run((ctx) => ctx.db.insert("users", {
  authSubject: `${handle}-subject`, displayName: handle, handle, normalizedHandle: handle,
  email: `${handle}@example.com`, normalizedEmail: `${handle}@example.com`, ...(verified ? { emailVerifiedAt: NOW } : {}), createdAt: NOW, updatedAt: NOW,
}));

const report = (t: ReturnType<typeof convexTest>, secret: string, body: Record<string, unknown>) => t.fetch("/apps/v1/sales", {
  method: "POST", headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" }, body: JSON.stringify(body),
});
const access = async (t: ReturnType<typeof convexTest>, secret: string, email: string) =>
  (await t.fetch(`/apps/v1/access?email=${encodeURIComponent(email)}`, { headers: { authorization: `Bearer ${secret}` } })).json();
const purchased = async (t: ReturnType<typeof convexTest>, secret: string, email: string) =>
  (await t.fetch(`/apps/v1/access?source=polynet&email=${encodeURIComponent(email)}`, { headers: { authorization: `Bearer ${secret}` } })).json();
const canEnter = (t: ReturnType<typeof convexTest>, communityId: any, userId: any) =>
  t.run((ctx) => requireCommunityChatAccess({ ctx, communityId, userId }).then(() => true, () => false));
const membership = (t: ReturnType<typeof convexTest>, userId: any) =>
  t.run(async (ctx) => (await ctx.db.query("communityMemberships").collect()).find((row: any) => String(row.userId) === String(userId)) as any);

test.each(["revoked", "rotated", "archived", "different app"] as const)(
  "a sale revalidates its credential in the grant transaction after the HTTP check (%s)",
  async change => {
    const t = convexTest(schema, modules);
    const { app, communityId } = await setup(t);
    const owner = t.withIdentity({ subject: "owner-subject" });
    const buyer = await newUser(t, "racing");
    const appSecretHash = await sha256Hex(app.secret);
    const checked = await t.query(internal.connectedApps.resolveConnectedAppBySecretInternal, { secretHash: appSecretHash });
    const scope = { communityId, appId: app.app_id };
    expect(checked).toEqual(scope);
    if (change === "revoked") await owner.mutation(api.connectedApps.revokeConnectedApp, scope);
    if (change === "rotated") await owner.mutation(api.connectedApps.rotateConnectedAppSecret, scope);
    if (change === "archived") await t.run(ctx => ctx.db.patch(communityId, { lifecycleStatus: "archived" }));
    if (change === "different app") {
      scope.appId = (await owner.mutation(api.connectedApps.registerConnectedApp, { communityId, name: "Other" })).app_id;
    }
    await expect(t.mutation(internal.communityAppSales.recordAppSaleInternal, {
      ...scope, appSecretHash, email: "racing@example.com", active: true,
    })).rejects.toThrow(change === "different app" ? "app_scope_mismatch" : "app_secret_invalid");
    expect(await t.run(ctx => ctx.db.query("communityAppGrants").collect())).toEqual([]);
    expect(await membership(t, buyer)).toBeNull();
  },
);

test("sales distinguish invalid secrets from a grant belonging to another community", async () => {
  const t = convexTest(schema, modules);
  const { app, communityId } = await setup(t);
  const body = { email: "buyer@example.com", active: true };
  expect((await report(t, "psk_" + "0".repeat(48), body)).status).toBe(401);
  expect((await report(t, app.secret, body)).status).toBe(200);
  await t.run(async ({ db }) => {
    const { _id, _creationTime, ...source } = (await db.get(communityId))!;
    const other = await db.insert("communities", { ...source, slug: "other" });
    const grant = (await db.query("communityAppGrants").unique())!;
    await db.patch(grant._id, { communityId: other });
  });
  const res = await report(t, app.secret, { ...body, active: false });
  expect(res.status).toBe(403);
  expect(await res.json()).toEqual({ error: "app_scope_mismatch" });
  expect(await t.run(ctx => ctx.db.query("communityAppGrants").unique())).toMatchObject({ active: true });
});

test("delayed sales and cancellations cannot overwrite newer access, revenue or attribution", async () => {
  const t = convexTest(schema, modules);
  const { app, communityId } = await setup(t);
  const buyer = await newUser(t, "ordered");
  const email = "ordered@example.com";
  const send = async (active: boolean, occurred_at_ms: number, extra: Record<string, unknown> = {}) => {
    const res = await report(t, app.secret, { email, active, occurred_at_ms, ...extra });
    expect(res.status).toBe(200);
    return (await res.json()).outcome;
  };
  const state = () => t.run(async ctx => ({
    grant: await ctx.db.query("communityAppGrants").unique(),
    membership: await ctx.db.query("communityMemberships").unique(),
    deliveries: await ctx.db.query("connectedAppDeliveries").collect(),
  }));
  expect(await send(true, 200, { tier: "setter", revenue: { amount_base_units: 900, currency: "USD" } })).toBe("in");
  const sold = await state();
  expect(sold.grant).toMatchObject({ externalEventAtMs: 200, active: true, amountBaseUnits: 900 });
  expect(await send(false, 100, { tier: "removed-tier" })).toBe("ignored_stale");
  expect(await state()).toEqual(sold);
  expect(await canEnter(t, communityId, buyer)).toBe(true);
  expect(await send(false, 300)).toBe("ended");
  const ended = await state();
  expect(await send(true, 250, { tier: "cris", attribution: { utm_source: "stale" } })).toBe("ignored_stale");
  expect(await state()).toEqual(ended);
  expect(await canEnter(t, communityId, buyer)).toBe(false);
  // Ties and old clients still use arrival order, without clearing the timestamp.
  expect(await send(true, 300)).toBe("in");
  expect(await (await report(t, app.secret, { email, active: false })).json()).toEqual({ outcome: "ended" });
  expect(await send(true, 299)).toBe("ignored_stale");
  expect((await state()).grant).toMatchObject({ active: false, externalEventAtMs: 300 });
});

test("malformed sale timestamps fail closed without a grant", async () => {
  const t = convexTest(schema, modules);
  const { app } = await setup(t);
  for (const occurred_at_ms of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, "200", null]) {
    const res = await report(t, app.secret, { email: "buyer@example.com", active: true, occurred_at_ms });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "occurred_at_ms_invalid" });
  }
  expect(await t.run(ctx => ctx.db.query("communityAppGrants").collect())).toEqual([]);
});

test("cancellation follows the bound buyer, but a new purchase needs a currently verified buyer", async () => {
  const t = convexTest(schema, modules);
  const { app, communityId } = await setup(t);
  const buyer = await newUser(t, "original");
  const email = "original@example.com";
  const send = async (active: boolean, extra: Record<string, unknown> = {}) =>
    (await report(t, app.secret, { email, active, tier: "setter", ...extra })).json();
  expect(await send(true, {
    revenue: { amount_base_units: 4900, currency: "USD" }, attribution: { utm_source: "original" },
  })).toEqual({ outcome: "in" });
  await t.run(ctx => ctx.db.patch(buyer, { email: "changed@example.com", normalizedEmail: "changed@example.com" }));
  expect(await send(false, { occurred_at_ms: 400 })).toEqual({ outcome: "ended" });
  expect((await membership(t, buyer)).state).toBe("lapsed");
  expect(await send(true)).toEqual({ outcome: "waiting_for_account" });
  expect(await canEnter(t, communityId, buyer)).toBe(false);
  await t.run(ctx => attachPaidCheckoutsForVerifiedEmail(ctx, buyer, email, NOW));
  expect(await canEnter(t, communityId, buyer)).toBe(false);
  const nextBuyer = await newUser(t, "newbuyer");
  await t.run(async ctx => {
    await ctx.db.patch(nextBuyer, { email, normalizedEmail: email });
    await attachPaidCheckoutsForVerifiedEmail(ctx, nextBuyer, email, NOW);
  });
  expect(await canEnter(t, communityId, nextBuyer)).toBe(true);
  expect(await canEnter(t, communityId, buyer)).toBe(false);
  const grants = await t.run(ctx => ctx.db.query("communityAppGrants").withIndex("by_app_email",
    q => q.eq("appId", app.app_id).eq("email", email)).collect());
  expect(grants).toHaveLength(2);
  expect(grants[0]).toMatchObject({ userId: buyer, active: false, amountBaseUnits: 4900, attributionUtmSource: "original" });
  expect(grants[1]).toMatchObject({ userId: nextBuyer, active: true, externalEventAtMs: 400 });
  expect(grants[1].amountBaseUnits).toBeUndefined();
  expect(grants[1].attributionUtmSource).toBeUndefined();
  expect(await send(false, { occurred_at_ms: 399 })).toEqual({ outcome: "ignored_stale" });
  expect(await canEnter(t, communityId, nextBuyer)).toBe(true);
  expect(await send(false)).toEqual({ outcome: "ended" });
  expect(await canEnter(t, communityId, nextBuyer)).toBe(false);
});

test("inactive sale history cannot hide access or tiers and verified sign-in claims only unassigned active grants", async () => {
  const t = convexTest(schema, modules);
  const { app, communityId, ownerId } = await setup(t);
  const buyer = await newUser(t, "existing");
  const email = "future@example.com";
  const assigned = await t.run(async ctx => {
    const base = { communityId, tierKey: "member", active: false, createdAt: NOW, updatedAt: NOW };
    for (let i = 0; i < 32; i++) {
      const row = { ...base, appId: "historical-" + i };
      await ctx.db.insert("communityAppGrants", { ...row, email });
      await ctx.db.insert("communityAppGrants", { ...row, email: "existing@example.com", userId: buyer });
    }
    return ctx.db.insert("communityAppGrants", { ...base, email, appId: "assigned", userId: ownerId, active: true });
  });
  for (const handle of ["existing", "future"]) {
    const addr = handle + "@example.com";
    const res = await report(t, app.secret, {
      email: addr, active: true, tier: "cris", revenue: { amount_base_units: 4900, currency: "USD" },
    });
    expect(await res.json()).toEqual({ outcome: handle === "existing" ? "in" : "waiting_for_account" });
    const userId = handle === "existing" ? buyer : await newUser(t, handle);
    if (handle === "future") await t.run(ctx => attachPaidCheckoutsForVerifiedEmail(ctx, userId, addr, NOW));
    expect(await canEnter(t, communityId, userId)).toBe(true);
    expect(await access(t, app.secret, addr)).toMatchObject({ allowed: true, tier: { key: "cris" }, grants: ["community", "de:cris"] });
    const record = await t.withIdentity({ subject: "owner-subject" }).query(api.communityMemberRecords.getCommunityMemberRecord, {
      communityId, membershipId: (await membership(t, userId))._id,
    });
    expect(record?.revenue?.active_mrr_base_units).toBe(4900);
  }
  expect((await t.run(ctx => ctx.db.get(assigned)))?.userId).toBe(ownerId);
  const history = await t.run(ctx => ctx.db.query("communityAppGrants").withIndex("by_email", q => q.eq("email", email)).collect());
  expect(history.filter(row => !row.active && row.userId === undefined)).toHaveLength(32);
});

test("verified email attachment drains more than one page of pending grants", async () => {
  vi.useFakeTimers();
  try {
    const t = convexTest(schema, modules);
    const { communityId } = await setup(t);
    const userId = await newUser(t, "bulk");
    const email = "bulk@example.com";
    await t.run(async ctx => {
      for (let i = 0; i < 42; i++) {
        await ctx.db.insert("communityAppGrants", {
          appId: "prior-" + i, communityId, email, tierKey: "setter", active: true, createdAt: NOW, updatedAt: NOW,
        });
      }
      await attachPaidCheckoutsForVerifiedEmail(ctx, userId, email, NOW);
    });
    const attached = () => t.run(ctx => ctx.db.query("communityAppGrants")
      .withIndex("by_community_user", q => q.eq("communityId", communityId).eq("userId", userId)).collect());
    expect(await attached()).toHaveLength(20);
    await t.finishAllScheduledFunctions(() => vi.runAllTimers());
    expect(await attached()).toHaveLength(42);
    expect(await canEnter(t, communityId, userId)).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});

test("an app's own sale lets the buyer in, free of Polynet's fee; its end takes them out", async () => {
  const t = convexTest(schema, modules);
  const ids = await setup(t);
  const buyer = await newUser(t, "buyer");
  // Bad reports are refused.
  expect((await report(t, `psk_${"0".repeat(48)}`, { email: "buyer@example.com", active: true })).status).toBe(401);
  expect((await report(t, ids.app.secret, { email: "buyer@example.com" })).status).toBe(400);
  expect((await report(t, ids.app.secret, { email: "buyer@example.com", active: true, tier: "platinum" })).status).toBe(400);
  // "buyer@ bought Setter on our site": in, with Setter's grants, no checkout and no fee.
  const sold = await report(t, ids.app.secret, { email: "Buyer@Example.com", active: true, tier: "setter", external_ref: "sub_de_123" });
  expect(await sold.json()).toEqual({ outcome: "in" });
  expect(await membership(t, buyer)).toMatchObject({ state: "active", accessSource: "app_grant" });
  expect(await canEnter(t, ids.communityId, buyer)).toBe(true);
  expect(await access(t, ids.app.secret, "buyer@example.com")).toEqual({ allowed: true, tier: { key: "setter", name: "Setter" }, grants: ["community", "de:setter"] });
  expect(await t.run((ctx) => ctx.db.query("checkoutSessions").collect())).toEqual([]);
  // An upgrade on their site: the tier follows.
  await report(t, ids.app.secret, { email: "buyer@example.com", active: true, tier: "cris" });
  expect((await access(t, ids.app.secret, "buyer@example.com")).tier).toEqual({ key: "cris", name: "CRIS" });
  // It ends: out.
  expect(await (await report(t, ids.app.secret, { email: "buyer@example.com", active: false })).json()).toEqual({ outcome: "ended" });
  expect(await membership(t, buyer)).toMatchObject({ state: "lapsed", revokedReason: "connected_app_sale_ended" });
  expect(await canEnter(t, ids.communityId, buyer)).toBe(false);
  expect(await access(t, ids.app.secret, "buyer@example.com")).toEqual({ allowed: false, tier: null, grants: [] });
  // Bought again later: back in.
  expect(await (await report(t, ids.app.secret, { email: "buyer@example.com", active: true })).json()).toEqual({ outcome: "in" });
  expect(await canEnter(t, ids.communityId, buyer)).toBe(true);
});

test("a sale to an email with no account waits, and lands when that verified email signs in", async () => {
  const t = convexTest(schema, modules);
  const ids = await setup(t);
  expect(await (await report(t, ids.app.secret, { email: "later@example.com", active: true, tier: "setter" })).json()).toEqual({ outcome: "waiting_for_account" });
  // An unverified account with that email isn't enough.
  const later = await newUser(t, "later", false);
  expect(await (await report(t, ids.app.secret, { email: "later@example.com", active: true, tier: "setter" })).json()).toEqual({ outcome: "waiting_for_account" });
  // Verified and signed in: collected.
  await t.run((ctx) => ctx.db.patch(later, { emailVerifiedAt: NOW } as any));
  await t.run((ctx) => attachPaidCheckoutsForVerifiedEmail(ctx, later, "later@example.com", NOW));
  expect(await canEnter(t, ids.communityId, later)).toBe(true);
  expect((await access(t, ids.app.secret, "later@example.com")).tier).toEqual({ key: "setter", name: "Setter" });
});

test("access is the union: either side ending leaves the other's access in place", async () => {
  const t = convexTest(schema, modules);
  const ids = await setup(t);
  const both = await newUser(t, "both");
  // A Polynet subscriber on Connect...
  await t.run(async (ctx) => {
    const membershipId = await ctx.db.insert("communityMemberships", {
      communityId: ids.communityId, userId: both, role: "member", accessSource: "paid_subscription", pricePointId: ids.basePrice,
      state: "active", activationSequence: 1, activatedAt: NOW, createdAt: NOW, updatedAt: NOW,
    } as any);
    await ctx.db.insert("communitySubscriptions", {
      communityId: ids.communityId, userId: both, membershipId, pricePointId: ids.basePrice, source: "stripe", status: "active",
      providerSubscriptionId: "sub_polynet", providerAccountId: "acct_de", currentPeriodEndAt: NOW + 86_400_000, cancelAtPeriodEnd: false, createdAt: NOW, updatedAt: NOW,
    } as any);
  });
  // ...who also bought CRIS on the app's site: the grants are both, the tier the highest.
  expect(await (await report(t, ids.app.secret, { email: "both@example.com", active: true, tier: "cris" })).json()).toEqual({ outcome: "in" });
  expect(await access(t, ids.app.secret, "both@example.com")).toEqual({ allowed: true, tier: { key: "cris", name: "CRIS" }, grants: ["community", "de:cris", "de:connect"] });
  expect(await purchased(t, ids.app.secret, "both@example.com")).toEqual({
    source: "polynet", app_id: ids.app.app_id, member_id: expect.stringMatching(/^pusr_[a-f0-9]{32}$/),
    allowed: true, tier: { key: "member", name: "Connect" }, grants: ["community", "de:connect"],
    period_end_ms: NOW + 86_400_000, access_until_ms: NOW + 86_400_000 + 48 * 60 * 60_000, cancel_at_period_end: false,
  });
  // The app sale ends: the Polynet subscription still lets them in.
  expect(await (await report(t, ids.app.secret, { email: "both@example.com", active: false })).json()).toEqual({ outcome: "kept_by_other_access" });
  expect(await canEnter(t, ids.communityId, both)).toBe(true);
  expect((await access(t, ids.app.secret, "both@example.com")).grants).toEqual(["community", "de:connect"]);
  // The other way round: an app sale again, then the Polynet subscription ends.
  await report(t, ids.app.secret, { email: "both@example.com", active: true, tier: "setter" });
  // Expiry can precede the final webhook. The independent sale must retain
  // its own grants without inheriting the expired Polynet plan.
  await t.run(async ctx => {
    const payment = await ctx.db.query("communitySubscriptions").unique();
    await ctx.db.patch(payment!._id, { currentPeriodEndAt: NOW - POLYNET_RENEWAL_WEBHOOK_GRACE_MS - 1 });
  });
  expect(await canEnter(t, ids.communityId, both)).toBe(true);
  expect((await access(t, ids.app.secret, "both@example.com")).grants).toEqual(["community", "de:setter"]);
  expect(await purchased(t, ids.app.secret, "both@example.com")).toMatchObject({ allowed: false, grants: [] });
  await t.mutation(internal.communityCommerce.syncCommunitySubscriptionLifecycleInternal, {
    communityId: ids.communityId, userId: both, source: "stripe", status: "canceled", providerAccountId: "acct_de", providerSubscriptionId: "sub_polynet",
  });
  expect(await membership(t, both)).toMatchObject({ state: "active" });
  expect(await canEnter(t, ids.communityId, both)).toBe(true);
  expect(await access(t, ids.app.secret, "both@example.com")).toEqual({ allowed: true, tier: { key: "setter", name: "Setter" }, grants: ["community", "de:setter"] });
  expect(await purchased(t, ids.app.secret, "both@example.com")).toEqual({
    source: "polynet", app_id: ids.app.app_id, allowed: false, tier: null, grants: [],
  });
  // Now the app sale ends too: nothing left, out.
  expect(await (await report(t, ids.app.secret, { email: "both@example.com", active: false })).json()).toEqual({ outcome: "ended" });
  expect(await canEnter(t, ids.communityId, both)).toBe(false);
});

test("an app sale never puts back someone who left, was removed or is blocked; a comp outlasts it", async () => {
  const t = convexTest(schema, modules);
  const ids = await setup(t);
  const states: Array<[string, string]> = [["leaver", "left"], ["removed", "removed"]];
  for (const [handle, state] of states) {
    const userId = await newUser(t, handle);
    await t.run((ctx) => ctx.db.insert("communityMemberships", {
      communityId: ids.communityId, userId, role: "member", accessSource: "paid_subscription", state, activationSequence: 1, createdAt: NOW, updatedAt: NOW,
    } as any));
    expect(await (await report(t, ids.app.secret, { email: `${handle}@example.com`, active: true })).json()).toEqual({ outcome: "kept_out" });
    expect(await canEnter(t, ids.communityId, userId)).toBe(false);
  }
  const blockedId = await newUser(t, "blocked");
  await t.run((ctx) => ctx.db.insert("communityBlocks", { communityId: ids.communityId, userId: blockedId, createdByUserId: ids.ownerId, createdAt: NOW, updatedAt: NOW } as any));
  expect(await (await report(t, ids.app.secret, { email: "blocked@example.com", active: true })).json()).toEqual({ outcome: "kept_out" });
  expect(await canEnter(t, ids.communityId, blockedId)).toBe(false);
  // A comped member who also buys on the app's site keeps the comp when that ends.
  const comped = await newUser(t, "comped");
  await t.run((ctx) => ctx.db.insert("communityMemberships", {
    communityId: ids.communityId, userId: comped, role: "member", accessSource: "manual_grant", state: "active", activationSequence: 1, activatedAt: NOW, createdAt: NOW, updatedAt: NOW,
  } as any));
  await report(t, ids.app.secret, { email: "comped@example.com", active: true, tier: "setter" });
  expect(await (await report(t, ids.app.secret, { email: "comped@example.com", active: false })).json()).toEqual({ outcome: "kept_by_other_access" });
  expect(await canEnter(t, ids.communityId, comped)).toBe(true);
});

test("changing a plan's grants tells the app, for everyone holding that plan", async () => {
  const t = convexTest(schema, modules);
  const ids = await setup(t);
  const asOwner = t.withIdentity({ subject: "owner-subject" });
  await asOwner.mutation(api.connectedApps.updateConnectedApp, { communityId: ids.communityId, appId: ids.app.app_id, webhookUrl: "https://de.example.com/polynet" });
  const buyer = await newUser(t, "buyer");
  await report(t, ids.app.secret, { email: "buyer@example.com", active: true, tier: "setter" });
  const before = (await t.run((ctx) => ctx.db.query("connectedAppDeliveries").collect())).length;
  // A rename alone tells nobody; changing Setter's grants tells its holder.
  await asOwner.mutation(api.communityTiers.saveCommunityTier, { communityId: ids.communityId, key: "setter", name: "Setter Pro", grants: ["de:setter"], monthlyAmountBaseUnits: 19700 });
  expect((await t.run((ctx) => ctx.db.query("connectedAppDeliveries").collect())).length).toBe(before);
  await asOwner.mutation(api.communityTiers.saveCommunityTier, { communityId: ids.communityId, key: "setter", name: "Setter Pro", grants: ["de:setter", "de:reports"], monthlyAmountBaseUnits: 19700 });
  const after = await t.run((ctx) => ctx.db.query("connectedAppDeliveries").collect());
  expect(after.length).toBe(before + 1);
  expect(after[after.length - 1]).toMatchObject({ email: "buyer@example.com", type: "access.changed" });
  void buyer;
});

test("someone who left comes back on their app purchase by joining, without paying twice; a removed member or a payment hold doesn't", async () => {
  const t = convexTest(schema, modules);
  const ids = await setup(t);
  const { communityAppJoinProjection } = await import("./communityAppJoin");
  for (const [handle, state] of [["leaver", "left"], ["removed", "removed"], ["held", "payment_hold"]] as const) {
    const userId = await newUser(t, handle);
    await t.run((ctx) => ctx.db.insert("communityMemberships", {
      communityId: ids.communityId, userId, role: "member", accessSource: "app_grant", state, activationSequence: 1, createdAt: NOW, updatedAt: NOW,
    } as any));
    // The app still reports the purchase; the sale alone doesn't put them back.
    expect(await (await report(t, ids.app.secret, { email: `${handle}@example.com`, active: true, tier: "setter" })).json()).toEqual({ outcome: "kept_out" });
    const projection = await t.run(async (ctx) => communityAppJoinProjection(ctx, (await ctx.db.get(ids.communityId)) as any, userId));
    const joined = await t.withIdentity({ subject: `${handle}-subject` }).mutation(api.communityLanding.joinCommunityFromLanding, {
      communitySlug: "de-pilot", authSubject: `${handle}-subject`,
    });
    if (state === "left") {
      // Their own choice: Join, not a price, and they're in on the app's plan.
      expect(projection.gate).toBe("join");
      expect(projection.plans).toEqual([]);
      expect(joined.outcome).toBe("joined");
      expect(await canEnter(t, ids.communityId, userId)).toBe(true);
      expect((await membership(t, userId)).accessSource).toBe("app_grant");
      expect((await access(t, ids.app.secret, `${handle}@example.com`)).tier).toEqual({ key: "setter", name: "Setter" });
    } else {
      expect(projection.gate).toBe("checkout");
      expect(joined.outcome).toBe("paid_plan_required");
      expect(await canEnter(t, ids.communityId, userId)).toBe(false);
    }
  }
});

test("external app sales carry attribution & DE lead handoff (including pre-signup) and report outside-app revenue without inflating verified saves", async () => {
  vi.stubEnv("ARX_DB_KEY", "test-db-encryption-key-for-slice-2-sales");
  try {
  const t = convexTest(schema, modules);
  const ids = await setup(t);
  const AID = "6df50193-e11a-49cf-91e7-18e09ede226f";
  const CID = "883c5850-e04d-4c60-9869-024102985541";
  const DE_ACCOUNT = "2d6f6736-3df3-49b7-b84c-c82db2d5f412";
  const asOwner = t.withIdentity({ subject: "owner-subject" });

  // Connect Distribution Engineer workspace for this community.
  await asOwner.mutation(api.distributionAttribution.saveCommunityDistributionConnection, {
    communityId: ids.communityId,
    accountId: DE_ACCOUNT,
    webhookKey: "whk_secret_sales_test_key_123456",
  });

  // 1. Existing Polynet user buys on the founder's outside Stripe with DE tags + revenue.
  const existingBuyer = await newUser(t, "ext_buyer");
  const res1 = await report(t, ids.app.secret, {
    email: "ext_buyer@example.com",
    active: true,
    tier: "setter",
    external_ref: "sub_ext_1",
    attribution: {
      de_aid: AID,
      de_cid: CID,
      utm_source: "youtube",
      utm_campaign: "demo-video",
    },
    revenue: {
      amount_base_units: 9900,
      currency: "USD",
      billing_interval: "monthly",
    },
  });
  expect(res1.status).toBe(200);
  expect(await res1.json()).toEqual({ outcome: "in" });

  const mem1 = await membership(t, existingBuyer);
  expect(mem1).toMatchObject({
    state: "active",
    accessSource: "app_grant",
    attributionAnonymousId: AID,
    attributionClickId: CID,
    attributionUtmSource: "youtube",
    attributionUtmCampaign: "demo-video",
  });

  // DE lead delivery was enqueued automatically for the outside-Stripe buyer!
  const deliveries1 = await t.run((ctx) => ctx.db.query("distributionAttributionDeliveries").collect());
  expect(deliveries1.some((d: any) => String(d.userId) === String(existingBuyer) && d.clickId === CID)).toBe(true);

  // Member Record shows source AND outside-app revenue labeled includes_external_app_sales.
  const record1 = await asOwner.query(api.communityMemberRecords.getCommunityMemberRecord, {
    authSubject: "owner-subject",
    communityId: ids.communityId,
    membershipId: mem1._id,
  });
  expect(record1?.attribution).toMatchObject({
    source_label: "Distribution Engineer · demo-video",
    click_id: CID,
  });
  expect(record1?.revenue).toMatchObject({
    active_mrr_base_units: 9900,
    realized_ltv_base_units: 9900,
    currency: "USD",
    includes_external_app_sales: true,
  });

  // First-touch honesty: a later external sale report with different UTMs never overwrites original source.
  await report(t, ids.app.secret, {
    email: "ext_buyer@example.com",
    active: true,
    tier: "cris",
    attribution: { utm_source: "newsletter", utm_campaign: "later-blast" },
    revenue: { amount_base_units: 19900, currency: "USD", billing_interval: "monthly" },
  });
  const mem1After = await membership(t, existingBuyer);
  expect(mem1After.attributionUtmSource).toBe("youtube");
  expect(mem1After.attributionUtmCampaign).toBe("demo-video");

  // 2. Pre-signup buyer: attribution & revenue wait on the grant and attach when verified email signs in!
  const res2 = await report(t, ids.app.secret, {
    email: "pre_signup@example.com",
    active: true,
    tier: "setter",
    attribution: { utm_source: "newsletter", utm_campaign: "issue-12" },
    revenue: { amount_base_units: 120000, currency: "USD", billing_interval: "annual" },
  });
  expect(await res2.json()).toEqual({ outcome: "waiting_for_account" });
  const preUser = await newUser(t, "pre_signup", true);
  await t.run((ctx) => attachPaidCheckoutsForVerifiedEmail(ctx, preUser, "pre_signup@example.com", NOW));
  const mem2 = await membership(t, preUser);
  expect(mem2).toMatchObject({
    state: "active",
    accessSource: "app_grant",
    attributionUtmSource: "newsletter",
    attributionUtmCampaign: "issue-12",
  });

  // 3. Analytics includes outside-app LTV by source, while Verified Saved Revenue stays strictly 0!
  await t.run(async (ctx) => {
    // Even if Chief of Staff sent an at-risk check-in to ext_buyer, outside-app revenue must NOT count as a Stripe verified save.
    await ctx.db.insert("communityMemberCoachDrafts", {
      communityId: ids.communityId,
      memberUserId: existingBuyer,
      reason: "quiet_member",
      status: "sent",
      signalSummary: "Quiet",
      sentText: "Checking in!",
      dedupeKey: "ext-buyer-checkin-1",
      sentAt: NOW - 5 * 24 * 60 * 60_000,
      createdAt: NOW - 5 * 24 * 60 * 60_000,
      updatedAt: NOW - 5 * 24 * 60 * 60_000,
    });
  });
  const analytics = await asOwner.query(api.communityRetentionAnalytics.getCommunityRetentionAnalytics, {
    authSubject: "owner-subject",
    communityId: ids.communityId,
    range: "all",
  });
  const deRow = analytics.by_source.find((row: any) => row.source === "distribution_engineer");
  const nlRow = analytics.by_source.find((row: any) => row.source === "newsletter");
  expect(deRow).toMatchObject({ members: 1, paid_members: 1, avg_realized_ltv_base_units: 19900 });
  expect(nlRow).toMatchObject({ members: 1, paid_members: 1, avg_realized_ltv_base_units: 120000 });
  expect(analytics.saved_revenue.saved_members_30d).toBe(0);
  expect(analytics.saved_revenue.saved_mrr_30d_base_units).toBe(0);

  // 4. Malformed & non-primitive optional attribution/revenue fields are safely ignored and NEVER break granting access.
  const safeUser = await newUser(t, "safe_buyer");
  const resBadOptional = await report(t, ids.app.secret, {
    email: "safe_buyer@example.com",
    active: true,
    tier: "setter",
    attribution: { de_aid: { toString: null }, referrer_host: "javascript:alert(1)" },
    revenue: {
      amount_base_units: { toString: null },
      currency: "USD",
      currency_decimals: { valueOf: null },
      billing_interval: { toString: null },
    },
  });
  expect(resBadOptional.status).toBe(200);
  expect(await resBadOptional.json()).toEqual({ outcome: "in" });
  expect(await canEnter(t, ids.communityId, safeUser)).toBe(true);
  } finally {
    vi.unstubAllEnvs();
  }
});

test("external app revenue preserves historical plan prices across upgrades and excludes canceled gaps on resubscribe", async () => {
  const jan1 = Date.UTC(2026, 0, 1, 12, 0, 0);
  const jan20 = Date.UTC(2026, 0, 20, 12, 0, 0);
  const apr1 = Date.UTC(2026, 3, 1, 12, 0, 0);
  const jun1 = Date.UTC(2026, 5, 1, 12, 0, 0);
  const dateNowSpy = vi.spyOn(Date, "now");
  try {
    const t = convexTest(schema, modules);
    dateNowSpy.mockReturnValue(jan1);
    const ids = await setup(t);
    const asOwner = t.withIdentity({ subject: "owner-subject" });

    // A: $10/mo in Jan, Feb, Mar -> upgrades to $20/mo on Apr 1 -> realized LTV must be $50 (not $80).
    const upgrader = await newUser(t, "upgrader");
    await report(t, ids.app.secret, {
      email: "upgrader@example.com",
      active: true,
      tier: "setter",
      revenue: { amount_base_units: 1000, currency: "USD", billing_interval: "monthly" },
    });
    dateNowSpy.mockReturnValue(apr1);
    await report(t, ids.app.secret, {
      email: "upgrader@example.com",
      active: true,
      tier: "cris",
      revenue: { amount_base_units: 2000, currency: "USD", billing_interval: "monthly" },
    });
    const upMem = await membership(t, upgrader);
    const upRecord = await asOwner.query(api.communityMemberRecords.getCommunityMemberRecord, {
      authSubject: "owner-subject",
      communityId: ids.communityId,
      membershipId: upMem._id,
    });
    expect(upRecord?.revenue).toMatchObject({
      active_mrr_base_units: 2000,
      realized_ltv_base_units: 5000,
      billing_cycles_paid: 4,
      currency: "USD",
      includes_external_app_sales: true,
    });

    // B: $10/mo on Jan 1 -> cancels Jan 20 -> resubscribes Jun 1 -> realized LTV must be $20 (2 cycles, not $60).
    dateNowSpy.mockReturnValue(jan1);
    const returner = await newUser(t, "returner");
    await report(t, ids.app.secret, {
      email: "returner@example.com",
      active: true,
      tier: "setter",
      revenue: { amount_base_units: 1000, currency: "USD", billing_interval: "monthly" },
    });
    dateNowSpy.mockReturnValue(jan20);
    await report(t, ids.app.secret, {
      email: "returner@example.com",
      active: false,
    });
    dateNowSpy.mockReturnValue(jun1);
    await report(t, ids.app.secret, {
      email: "returner@example.com",
      active: true,
      tier: "setter",
      revenue: { amount_base_units: 1000, currency: "USD", billing_interval: "monthly" },
    });
    const retMem = await membership(t, returner);
    const retRecord = await asOwner.query(api.communityMemberRecords.getCommunityMemberRecord, {
      authSubject: "owner-subject",
      communityId: ids.communityId,
      membershipId: retMem._id,
    });
    expect(retRecord?.revenue).toMatchObject({
      active_mrr_base_units: 1000,
      realized_ltv_base_units: 2000,
      billing_cycles_paid: 2,
      currency: "USD",
      includes_external_app_sales: true,
    });
  } finally {
    dateNowSpy.mockRestore();
  }
});

test("the subscription-only check never echoes free, unverified, expired, refunded or mismatched access", async () => {
  const t = convexTest(schema, modules);
  const { app, communityId, basePrice } = await setup(t);
  const userId = await newUser(t, "member");
  const email = "member@example.com";
  const read = () => purchased(t, app.secret, email);
  const none = { source: "polynet", app_id: app.app_id, allowed: false, tier: null, grants: [] };
  expect(await read()).toEqual(none);
  const membershipId = await t.run(ctx => ctx.db.insert("communityMemberships", {
    communityId, userId, role: "member", accessSource: "manual_grant", state: "active",
    activationSequence: 1, activatedAt: NOW, createdAt: NOW, updatedAt: NOW,
  }));
  expect(await read()).toEqual(none);
  const sub = await t.run(async ctx => {
    await ctx.db.patch(membershipId, { accessSource: "paid_subscription", pricePointId: basePrice });
    return ctx.db.insert("communitySubscriptions", {
      communityId, userId, membershipId, pricePointId: basePrice, source: "stripe", status: "cancel_at_period_end",
      providerSubscriptionId: "sub_live", providerAccountId: "acct_live", currentPeriodEndAt: NOW + 86400000,
      cancelAtPeriodEnd: true, createdAt: NOW, updatedAt: NOW,
    });
  });
  expect(await read()).toMatchObject({ allowed: true, cancel_at_period_end: true, grants: ["community", "de:connect"] });
  await t.run(ctx => ctx.db.patch(userId, { emailVerifiedAt: undefined }));
  expect(await read()).toEqual(none);
  await t.run(ctx => ctx.db.patch(userId, { emailVerifiedAt: NOW }));
  for (const patch of [
    { riskAccessState: "revoked" }, { currentPeriodEndAt: NOW - 1 }, { source: "external_sync" },
    { providerAccountId: undefined }, { providerCanceled: true }, { status: "ended" },
  ] as const) {
    const original = await t.run(ctx => ctx.db.get(sub));
    await t.run(ctx => ctx.db.patch(sub, patch));
    expect(await read()).toEqual(none);
    await t.run(ctx => ctx.db.replace(sub, original!));
  }
  await t.run(ctx => ctx.db.patch(membershipId, { pricePointId: undefined }));
  expect(await read()).toEqual(none);
  const url = "/apps/v1/access?email=member%40example.com&source=polynet";
  expect((await t.fetch(url)).status).toBe(401);
  expect((await t.fetch(url + "&source=union", { headers: { authorization: "Bearer " + app.secret } })).status).toBe(400);
});

test("auto-renewing Polynet subscriptions survive delayed renewal webhooks within grace while canceled ones end at period end", async () => {
  const baseNow = Date.UTC(2026, 5, 1, 12, 0, 0);
  const dateNowSpy = vi.spyOn(Date, "now");
  try {
    dateNowSpy.mockReturnValue(baseNow);
    const t = convexTest(schema, modules);
    const { app, communityId, basePrice } = await setup(t);
    const userId = await newUser(t, "renewer");
    const email = "renewer@example.com";
    const periodEnd = baseNow + 60 * 60_000;
    const subId = await t.run(async (ctx) => {
      const membershipId = await ctx.db.insert("communityMemberships", {
        communityId, userId, role: "member", accessSource: "paid_subscription", pricePointId: basePrice,
        state: "active", activationSequence: 1, activatedAt: baseNow, createdAt: baseNow, updatedAt: baseNow,
      });
      return ctx.db.insert("communitySubscriptions", {
        communityId, userId, membershipId, pricePointId: basePrice, source: "stripe", status: "active",
        providerSubscriptionId: "sub_renew_1", providerAccountId: "acct_live", currentPeriodEndAt: periodEnd,
        cancelAtPeriodEnd: false, createdAt: baseNow, updatedAt: baseNow,
      });
    });

    const nativeAccess = () => t.run(async ctx =>
      requireCommunityChatAccess({ ctx, communityId, userId }).then(() => true, () => false));
    // 1 hour past periodEnd before Stripe's renewal webhook lands: still allowed for auto-renewing sub.
    dateNowSpy.mockReturnValue(periodEnd + 60 * 60_000);
    expect(await nativeAccess()).toBe(true);
    expect(await purchased(t, app.secret, email)).toMatchObject({
      allowed: true,
      period_end_ms: periodEnd,
      access_until_ms: periodEnd + POLYNET_RENEWAL_WEBHOOK_GRACE_MS,
      cancel_at_period_end: false,
      grants: ["community", "de:connect"],
    });

    // If the member had scheduled cancellation at period end, access ends immediately past periodEnd (zero grace).
    await t.run((ctx) => ctx.db.patch(subId, { cancelAtPeriodEnd: true, status: "cancel_at_period_end" }));
    expect(await nativeAccess()).toBe(false);
    expect(await purchased(t, app.secret, email)).toEqual({
      source: "polynet", app_id: app.app_id, allowed: false, tier: null, grants: [],
    });

    // Restore auto-renewing state, then advance past the 48h grace window: fails closed.
    await t.run((ctx) => ctx.db.patch(subId, { cancelAtPeriodEnd: false, status: "active" }));
    dateNowSpy.mockReturnValue(periodEnd + POLYNET_RENEWAL_WEBHOOK_GRACE_MS + 1);
    expect(await nativeAccess()).toBe(false);
    expect(await purchased(t, app.secret, email)).toEqual({
      source: "polynet", app_id: app.app_id, allowed: false, tier: null, grants: [],
    });
    // A new paid period restores access. The boundary itself is exclusive.
    const newEnd = periodEnd + 30 * 86_400_000;
    await t.run(ctx => ctx.db.patch(subId, { currentPeriodEndAt: newEnd, status: "past_due" }));
    expect(await nativeAccess()).toBe(true);
    await t.run(ctx => ctx.db.patch(subId, { cancelAtPeriodEnd: true }));
    dateNowSpy.mockReturnValue(newEnd);
    expect(await nativeAccess()).toBe(false);
    expect(await purchased(t, app.secret, email)).toMatchObject({ allowed: false });
    await t.run(ctx => ctx.db.patch(subId, { currentPeriodEndAt: undefined, status: "active", cancelAtPeriodEnd: false }));
    expect(await nativeAccess()).toBe(false);
    expect(await purchased(t, app.secret, email)).toMatchObject({ allowed: false });
  } finally {
    dateNowSpy.mockRestore();
  }
});

test("plain subscription renewals and cancel_at_period_end toggles emit access.changed to connected apps", async () => {
  const t = convexTest(schema, modules);
  const { app, communityId, basePrice } = await setup(t);
  await t.withIdentity({ subject: "owner-subject" }).mutation(api.connectedApps.updateConnectedApp, {
    communityId,
    appId: app.app_id,
    webhookUrl: "https://app.example.com/webhooks/polynet",
  });
  const userId = await newUser(t, "subscriber");
  const initialEnd = NOW + 30 * 24 * 60 * 60_000;
  const renewedEnd = NOW + 60 * 24 * 60 * 60_000;
  await t.run(async (ctx) => {
    const membershipId = await ctx.db.insert("communityMemberships", {
      communityId, userId, role: "member", accessSource: "paid_subscription", pricePointId: basePrice,
      state: "active", activationSequence: 1, activatedAt: NOW, createdAt: NOW, updatedAt: NOW,
    });
    await ctx.db.insert("communitySubscriptions", {
      communityId, userId, membershipId, pricePointId: basePrice, source: "stripe", status: "active",
      providerSubscriptionId: "sub_notify_1", providerAccountId: "acct_live", currentPeriodEndAt: initialEnd,
      cancelAtPeriodEnd: false, createdAt: NOW, updatedAt: NOW,
    });
  });

  const before = (await t.run((ctx) => ctx.db.query("connectedAppDeliveries").collect())).length;
  // Plain renewal: status stays "active" and pricePointId stays the same, only currentPeriodEndAt advances.
  await t.mutation(internal.communityCommerce.syncCommunitySubscriptionLifecycleInternal, {
    communityId,
    userId,
    source: "stripe",
    status: "active",
    pricePointId: basePrice,
    providerAccountId: "acct_live",
    providerSubscriptionId: "sub_notify_1",
    currentPeriodEndIso: new Date(renewedEnd).toISOString(),
    cancelAtPeriodEnd: false,
    providerEventCreatedAt: NOW + 1000,
    nowMs: NOW + 1000,
  });
  const afterRenewal = await t.run((ctx) => ctx.db.query("connectedAppDeliveries").collect());
  expect(afterRenewal.length).toBe(before + 1);
  expect(afterRenewal[afterRenewal.length - 1]).toMatchObject({
    email: "subscriber@example.com",
    type: "access.changed",
  });

  // No-op duplicate webhook with identical period end and flags must not spam access.changed.
  await t.mutation(internal.communityCommerce.syncCommunitySubscriptionLifecycleInternal, {
    communityId,
    userId,
    source: "stripe",
    status: "active",
    pricePointId: basePrice,
    providerAccountId: "acct_live",
    providerSubscriptionId: "sub_notify_1",
    currentPeriodEndIso: new Date(renewedEnd).toISOString(),
    cancelAtPeriodEnd: false,
    providerEventCreatedAt: NOW + 2000,
    nowMs: NOW + 2000,
  });
  expect((await t.run((ctx) => ctx.db.query("connectedAppDeliveries").collect())).length).toBe(before + 1);

  // Toggling cancelAtPeriodEnd to true notifies connected apps.
  await t.mutation(internal.communityCommerce.syncCommunitySubscriptionLifecycleInternal, {
    communityId,
    userId,
    source: "stripe",
    status: "active",
    pricePointId: basePrice,
    providerAccountId: "acct_live",
    providerSubscriptionId: "sub_notify_1",
    currentPeriodEndIso: new Date(renewedEnd).toISOString(),
    cancelAtPeriodEnd: true,
    providerEventCreatedAt: NOW + 3000,
    nowMs: NOW + 3000,
  });
  const afterCancelToggle = await t.run((ctx) => ctx.db.query("connectedAppDeliveries").collect());
  expect(afterCancelToggle.length).toBe(before + 2);
  expect(afterCancelToggle[afterCancelToggle.length - 1]).toMatchObject({
    email: "subscriber@example.com",
    type: "access.changed",
  });
});

test("GET /apps/v1/doctor redacts webhook query params, reports plans, and POST /apps/v1/doctor/test-event sends a signed zero-PII webhook", async () => {
  const { verifyPolynetWebhook } = await import("../packages/app-sdk/src/webhooks");
  const t = convexTest(schema, modules);
  const { app, communityId } = await setup(t);
  const updated = await t.withIdentity({ subject: "owner-subject" }).mutation(api.connectedApps.updateConnectedApp, {
    communityId,
    appId: app.app_id,
    webhookUrl: "https://de.example.com/api/polynet/webhook?token=topsecret",
  });

  expect((await t.fetch("/apps/v1/doctor")).status).toBe(401);
  const res = await t.fetch("/apps/v1/doctor", {
    headers: { authorization: `Bearer ${app.secret}` },
  });
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(body).toMatchObject({
    ok: true,
    app_id: app.app_id,
    name: "DE",
    client_kind: "confidential",
    community: {
      slug: "de-pilot",
      name: "Distribution Engineer",
      entry_policy: "paid_subscription",
    },
    webhook: {
      configured: true,
      url: "https://de.example.com/api/polynet/webhook",
    },
  });
  expect(body.plans.map((p: any) => p.key)).toEqual(["member", "setter", "cris"]);
  expect(body.plans[1].grants).toEqual(["community", "de:setter"]);
  expect(JSON.stringify(body)).not.toContain(app.secret);
  expect(JSON.stringify(body)).not.toContain("topsecret");

  // POST /apps/v1/doctor/test-event sends a signed Standard Webhooks payload with data.test === true and zero PII.
  let captured: { url: string; headers: Headers; body: string } | null = null;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      captured = { url: String(input), headers: new Headers(init?.headers), body: String(init?.body ?? "") };
      return new Response(null, { status: 204 });
    }),
  );
  try {
    const testRes = await t.fetch("/apps/v1/doctor/test-event", {
      method: "POST",
      headers: { authorization: `Bearer ${app.secret}` },
    });
    expect(testRes.status).toBe(200);
    const testBody = await testRes.json();
    expect(testBody).toMatchObject({
      ok: true,
      delivered: true,
      status: 204,
      webhook_url: "https://de.example.com/api/polynet/webhook",
    });
    expect(captured).not.toBeNull();
    const verified = await verifyPolynetWebhook({
      rawBody: captured!.body,
      headers: captured!.headers,
      signingSecret: updated?.webhook_signing_secret ?? app.webhook_signing_secret!,
    });
    expect(verified).toMatchObject({
      ok: true,
      event: { type: "access.changed", data: { test: true } },
    });
    expect(captured!.body).not.toContain("@");
  } finally {
    vi.unstubAllGlobals();
  }
});

test("paid member leave immediately emits access.changed to connected apps", async () => {
  const t = convexTest(schema, modules);
  const { app, communityId, basePrice } = await setup(t);
  await t.withIdentity({ subject: "owner-subject" }).mutation(api.connectedApps.updateConnectedApp, {
    communityId,
    appId: app.app_id,
    webhookUrl: "https://de.example.com/api/polynet/webhook",
  });
  const leaverId = await newUser(t, "paid_leaver");
  await t.run(async (ctx) => {
    const membershipId = await ctx.db.insert("communityMemberships", {
      communityId, userId: leaverId, role: "member", accessSource: "paid_subscription", pricePointId: basePrice,
      state: "active", activationSequence: 1, activatedAt: NOW, createdAt: NOW, updatedAt: NOW,
    });
    await ctx.db.insert("communitySubscriptions", {
      communityId, userId: leaverId, membershipId, pricePointId: basePrice, source: "stripe", status: "active",
      providerSubscriptionId: "sub_leave_1", providerAccountId: "acct_live", currentPeriodEndAt: NOW + 86_400_000,
      cancelAtPeriodEnd: false, createdAt: NOW, updatedAt: NOW,
    });
  });

  const before = (await t.run((ctx) => ctx.db.query("connectedAppDeliveries").collect())).length;
  await t.withIdentity({ subject: "paid_leaver-subject" }).mutation(api.communityAdmin.leaveCommunity, {
    communityId,
  });
  const after = await t.run((ctx) => ctx.db.query("connectedAppDeliveries").collect());
  expect(after.length).toBe(before + 1);
  expect(after[after.length - 1]).toMatchObject({
    email: "paid_leaver@example.com",
    type: "access.changed",
  });
});
