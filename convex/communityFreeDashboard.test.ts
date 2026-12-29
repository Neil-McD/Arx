/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { expect, test, vi } from "vitest";
import { api, internal } from "./_generated/api";
import schema from "./schema";
import { PLATFORM_LEGAL_DOCUMENTS } from "../shared/legalDocuments";
import { getCommunityAndMembership, requireCommunityChatAccess, resolveCommunityLens } from "./communityCore";
import { resolveCommunityInferenceFundingAdmission } from "./founderInferenceCore";
import { FREE_COMMUNITIES_PER_OWNER } from "./communityCore";

const modules = import.meta.glob(["./*.ts", "!./*.test.ts", "./_generated/**/*.*s"]);
const NOW = Date.now();

// A founder with a finished account and no plan, not the platform owner.
async function founder(t: ReturnType<typeof convexTest>, handle = "free-founder") {
  return await t.run(async (ctx) => {
    const userId = await ctx.db.insert("users", {
      authSubject: `${handle}-subject`, displayName: "Free Founder", handle, normalizedHandle: handle, createdAt: NOW, updatedAt: NOW,
    });
    await ctx.db.insert("userProfileDetails", { userId, displayName: "Free Founder", avatarUrl: "https://example.com/f.png", createdAt: NOW, updatedAt: NOW });
    for (const document of PLATFORM_LEGAL_DOCUMENTS) {
      await ctx.db.insert("legalAcceptances", { userId, documentKey: document.key, documentVersion: document.version, acceptedAt: NOW, source: "test", createdAt: NOW });
    }
    return userId;
  });
}

test("free dashboard: a founder with no plan creates a community that runs; only the agent needs a plan", async () => {
  const t = convexTest(schema, modules);
  const ownerId = await founder(t);
  const asOwner = t.withIdentity({ subject: "free-founder-subject" });
  const created = await asOwner.mutation(api.communityLifecycle.createCommunity, { name: "Night Swimmers", slug: "night-swimmers" });
  const communityId = created.id as any;
  const result = await t.run(async (ctx) => {
    const community = (await ctx.db.get(communityId)) as any;
    const { membership } = await getCommunityAndMembership({ ctx, communityId, userId: ownerId });
    const lens = await resolveCommunityLens({ ctx, community, membership, userId: ownerId });
    await requireCommunityChatAccess({ ctx, communityId, userId: ownerId });
    const agent = await resolveCommunityInferenceFundingAdmission(ctx, communityId);
    return { operational: lens.operational, relation: lens.relation, manage: lens.can.manageMembers, agent };
  });
  expect(result).toEqual({
    operational: true, relation: "owner", manage: true,
    agent: { ok: false, code: "founder_plan_required" },
  });
});

test("free dashboard: an owner has a bounded number of live communities; archived ones don't count", async () => {
  const t = convexTest(schema, modules);
  await founder(t, "busy-founder");
  const asOwner = t.withIdentity({ subject: "busy-founder-subject" });
  const ids: any[] = [];
  for (let index = 0; index < FREE_COMMUNITIES_PER_OWNER; index += 1) {
    ids.push((await asOwner.mutation(api.communityLifecycle.createCommunity, { name: `Club ${index}`, slug: `busy-club-${index}` })).id);
  }
  await expect(asOwner.mutation(api.communityLifecycle.createCommunity, { name: "One more", slug: "busy-one-more" }))
    .rejects.toThrow("community_owner_limit_reached");
  await t.run((ctx) => ctx.db.patch(ids[0], { lifecycleStatus: "archived" } as any));
  await expect(asOwner.mutation(api.communityLifecycle.createCommunity, { name: "One more", slug: "busy-one-more" })).resolves.toMatchObject({ slug: "busy-one-more" });
});

test("free dashboard: the cap counts every live community, however much archived history comes first", async () => {
  const t = convexTest(schema, modules);
  const ownerId = await founder(t, "history-founder");
  await t.run(async (ctx) => {
    for (let index = 0; index < 205; index += 1) {
      await ctx.db.insert("communities", { ownerId, slug: `old-${index}`, name: `Old ${index}`, lifecycleStatus: "archived", lifecycleGeneration: 1,
        visibility: "unlisted", inferenceFundingPolicy: "managed_required", entryPolicy: "open", activeMemberCount: 1, createdAt: NOW, updatedAt: NOW } as any);
    }
  });
  const asOwner = t.withIdentity({ subject: "history-founder-subject" });
  for (let index = 0; index < FREE_COMMUNITIES_PER_OWNER; index += 1) {
    await asOwner.mutation(api.communityLifecycle.createCommunity, { name: `New ${index}`, slug: `history-new-${index}` });
  }
  await expect(asOwner.mutation(api.communityLifecycle.createCommunity, { name: "One more", slug: "history-one-more" }))
    .rejects.toThrow("community_owner_limit_reached");
});

test("free dashboard: restoring a free community counts against the cap, as creating does", async () => {
  const t = convexTest(schema, modules);
  const ownerId = await founder(t, "restore-founder");
  const asOwner = t.withIdentity({ subject: "restore-founder-subject" });
  const archivedId = await t.run(async (ctx) => {
    const id = await ctx.db.insert("communities", { ownerId, slug: "restore-me", name: "Restore me", lifecycleStatus: "archived", lifecycleGeneration: 1,
      visibility: "unlisted", inferenceFundingPolicy: "managed_required", entryPolicy: "open", activeMemberCount: 1,
      createdAt: NOW, updatedAt: NOW } as any);
    await ctx.db.insert("communityArchiveBillingJobs", { communityId: id, lifecycleGeneration: 1, status: "complete", attemptCount: 0,
      nextAttemptAt: NOW, completedAt: NOW, createdAt: NOW, updatedAt: NOW } as any);
    return id;
  });
  for (let index = 0; index < FREE_COMMUNITIES_PER_OWNER; index += 1) {
    await asOwner.mutation(api.communityLifecycle.createCommunity, { name: `Live ${index}`, slug: `restore-live-${index}` });
  }
  const restore = () => asOwner.mutation((api as any).communityColdArchive.restoreCommunityWithoutPayment, { communityId: archivedId, lifecycleGeneration: 1 });
  await expect(restore()).rejects.toThrow("community_owner_limit_reached");
  // Its old plan, ended by archive cleanup, doesn't exempt it.
  await t.run((ctx) => ctx.db.insert("founderSubscriptions", {
    ownerUserId: ownerId, communityId: archivedId, provider: "stripe", providerCustomerId: "cus_r", providerSubscriptionId: "sub_r", providerPriceId: "price_r",
    status: "ended", cancelAtPeriodEnd: false, lastProviderEventCreatedAt: NOW, currentPeriodStartAt: NOW - 2000, currentPeriodEndAt: NOW - 1000,
    attachedAt: NOW - 2000, createdAt: NOW, updatedAt: NOW,
  } as any));
  await expect(restore()).rejects.toThrow("community_owner_limit_reached");
  // One live community archived: there's room, and it comes back.
  const live = await t.run((ctx) => ctx.db.query("communities").withIndex("by_slug", (q) => q.eq("slug", "restore-live-0")).first());
  await t.run((ctx) => ctx.db.patch(live!._id, { lifecycleStatus: "archived" } as any));
  await expect(restore()).resolves.toMatchObject({ ok: true, changed: true });
});

test("free dashboard: a founder at the cap still creates a community that brings its own Agent plan", async () => {
  vi.stubEnv("POLYNET_FOUNDER_STRIPE_PRICE_ID", "price_agent_plan");
  vi.stubEnv("POLYNET_LUNA_INPUT_COST_MICROS_PER_MILLION_TOKENS", "200000");
  vi.stubEnv("POLYNET_LUNA_OUTPUT_COST_MICROS_PER_MILLION_TOKENS", "1200000");
  vi.stubEnv("POLYNET_FOUNDER_MAX_RUN_RESERVATION_COST_MICROS", "1000000");
  try {
    const t = convexTest(schema, modules);
    const ownerId = await founder(t, "funded-founder");
    const asOwner = t.withIdentity({ subject: "funded-founder-subject" });
    for (let index = 0; index < FREE_COMMUNITIES_PER_OWNER; index += 1) {
      await asOwner.mutation(api.communityLifecycle.createCommunity, { name: `Club ${index}`, slug: `funded-club-${index}` });
    }
    await expect(asOwner.mutation(api.communityLifecycle.createCommunity, { name: "Free one", slug: "funded-free-one" }))
      .rejects.toThrow("community_owner_limit_reached");
    const subscriptionId = await t.run((ctx) => ctx.db.insert("founderSubscriptions", {
      ownerUserId: ownerId, provider: "stripe", providerCustomerId: "cus_f", providerSubscriptionId: "sub_f", providerPriceId: "price_agent_plan",
      status: "active", cancelAtPeriodEnd: false, lastProviderEventCreatedAt: NOW, currentPeriodStartAt: NOW - 1000, currentPeriodEndAt: NOW + 86_400_000,
      createdAt: NOW, updatedAt: NOW,
    } as any));
    const funded = await asOwner.mutation(api.communityLifecycle.createCommunity, { name: "Funded one", slug: "funded-one", founderSubscriptionId: subscriptionId });
    expect(funded).toMatchObject({ slug: "funded-one" });
    expect(await t.run((ctx) => ctx.db.get(subscriptionId))).toMatchObject({ communityId: funded.id });
  } finally {
    vi.unstubAllEnvs();
  }
});


test("paid launch without payouts survives reload, remains unavailable and cannot silently become free", async () => {
  const t = convexTest(schema, modules);
  await founder(t);
  await founder(t, "visitor");
  const owner = t.withIdentity({ subject: "free-founder-subject" });
  const visitor = t.withIdentity({ subject: "visitor-subject" });
  const created = await owner.mutation(api.communityLifecycle.createCommunity, {
    slug: "night-club", name: "Night Club", oneLiner: "After dark",
    launch: { about: "Weekly swims", listed: true, monthlyCents: 2900 },
  });
  const communityId = created.id as any;
  const read = () => owner.query(api.communityLifecycle.getCommunitySettings, { communityId });
  const page = () => t.query(api.communityLanding.getCommunityLandingPage, { communitySlug: "night-club" });
  const first = await read();
  expect(first).toMatchObject({ visibility: "unlisted", about: "Weekly swims", pending_monthly_cents: 2900, listing_requested: true });
  expect(await page()).toMatchObject({ available: false, plans: [] });
  await expect(visitor.mutation(api.communityLanding.joinCommunityFromLanding, { communitySlug: "night-club" })).rejects.toThrow();
  const edit = { communityId, slug: "night-club", name: "Night Club", about: "Edited", visibility: "unlisted",
    expectedSettingsRevision: first.settings_revision };
  const saved = await owner.mutation(api.communityLifecycle.saveCommunitySettings, edit);
  expect(saved.pending_monthly_cents).toBe(2900);
  expect(await page()).toMatchObject({ available: false });
  await expect(owner.mutation(api.communityLifecycle.saveCommunitySettings, { ...edit, switchLaunchToFree: true })).rejects.toThrow(/conflict/);
  const latest = { ...edit, expectedSettingsRevision: saved.settings_revision };
  await expect(owner.mutation(api.communityLifecycle.saveCommunitySettings, { ...latest, monthlyAmountBaseUnits: 2900 })).rejects.toThrow(/payout|connect/);
  await owner.mutation(api.communityLifecycle.saveCommunitySettings, { ...latest, switchLaunchToFree: true });
  expect((await read()).pending_monthly_cents).toBeNull();
  expect(await page()).toMatchObject({ available: true, gate: "request_access" });
});

test("free launch saves the offer atomically and keeps incomplete Discover listing unlisted", async () => {
  const t = convexTest(schema, modules);
  await founder(t);
  const owner = t.withIdentity({ subject: "free-founder-subject" });
  const created = await owner.mutation(api.communityLifecycle.createCommunity, {
    name: "First light", slug: "first-light", launch: { about: "First swim", listed: true, monthlyCents: null },
  });
  expect(await owner.query(api.communityLifecycle.getCommunitySettings, { communityId: created.id as any }))
    .toMatchObject({ about: "First swim", visibility: "unlisted", listing_requested: true, pending_monthly_cents: null });
});

test("a ready Stripe account supports immediate launch and explicit activation after onboarding", async () => {
  const t = convexTest(schema, modules);
  const userId = await founder(t);
  const owner = t.withIdentity({ subject: "free-founder-subject" });
  const offer = { name: "First light", oneLiner: "Early swims", avatarUrl: "https://example.com/p.png", bannerUrl: "https://example.com/b.png",
    launch: { about: "Weekly", listed: true, monthlyCents: 2950 } };
  await expect(owner.mutation(api.communityLifecycle.createCommunity, {
    ...offer, slug: "early-swim", launch: { ...offer.launch, monthlyCents: 49 },
  })).rejects.toThrow("community_price_invalid");
  const paused = await owner.mutation(api.communityLifecycle.createCommunity, { ...offer, slug: "early-swim" });
  await t.run(async ctx => {
    await ctx.db.insert("userStripeConnectAccounts", {
      userId, stripeAccountId: "acct_swim", accountType: "express", country: "US", transfersEnabled: true,
      status: "ready", detailsSubmitted: true, chargesEnabled: true, payoutsEnabled: true,
      requirementsCurrentlyDue: [], requirementsEventuallyDue: [], createdAt: NOW, updatedAt: NOW,
    });
  });
  const settings = await owner.query(api.communityLifecycle.getCommunitySettings, { communityId: paused.id as any });
  expect(settings.pending_monthly_cents).toBe(2950);
  const activate = { communityId: paused.id as any, expectedSettingsRevision: settings.settings_revision,
    slug: settings.slug, name: settings.name, monthlyAmountBaseUnits: 2950 };
  const saved = await owner.mutation(api.communityLifecycle.saveCommunitySettings, activate);
  expect(saved.pending_monthly_cents).toBeNull();
  await expect(owner.mutation(api.communityLifecycle.saveCommunitySettings, activate)).rejects.toThrow(/conflict/);
  for (const monthlyAmountBaseUnits of [-1, 0, 49, 2950.9, 10_000_000]) {
    await expect(owner.mutation(api.communityLifecycle.saveCommunitySettings, {
      ...activate, expectedSettingsRevision: saved.settings_revision, monthlyAmountBaseUnits,
    })).rejects.toThrow("community_price_invalid");
  }
  await owner.mutation(api.communityLifecycle.createCommunity, { ...offer, slug: "ready-swim" });
  for (const communitySlug of ["early-swim", "ready-swim"]) {
    expect(await t.query(api.communityLanding.getCommunityLandingPage, { communitySlug }))
      .toMatchObject({ available: true, listed: communitySlug === "ready-swim", gate: "checkout", plans: [{ price: "$29.50", billing_period: "monthly" }] });
  }

  await owner.mutation(api.communityLifecycle.saveCommunitySettings, {
    ...activate, slug: "dawn-swim", expectedSettingsRevision: saved.settings_revision,
  });
  expect(await t.query(internal.communityCommerce.resolvePublicCommunityCheckoutConfigInternal, {
    communitySlug: "early-swim", billingPeriod: "monthly",
  })).toMatchObject({ communityId: paused.id, communitySlug: "dawn-swim", amountBaseUnits: 2950, providerAccountId: "acct_swim" });
});

test("renames keep invitations, approval and archive status attached to exactly one community", async () => {
  const t = convexTest(schema, modules);
  await founder(t);
  await founder(t, "visitor");
  const owner = t.withIdentity({ subject: "free-founder-subject" });
  const visitor = t.withIdentity({ subject: "visitor-subject" });
  const name = "Sunrise Swim";
  const created = await owner.mutation(api.communityLifecycle.createCommunity, { name, slug: "sunrise-swim", entryPolicy: "approval" });
  const communityId = created.id as any;
  const read = () => owner.query(api.communityLifecycle.getCommunitySettings, { communityId });
  const rename = (slug: string, expectedSettingsRevision: number) => owner.mutation(
    api.communityLifecycle.saveCommunitySettings, { communityId, name, slug, expectedSettingsRevision },
  );
  const original = await read();
  const second = await rename("dawn-swimmers", original.settings_revision);
  await expect(rename("stale-name", original.settings_revision)).rejects.toThrow(/conflict/);
  const third = await rename("sun-club", second.settings_revision);
  const invite = { communitySlug: "sunrise-swim" };
  const request = { ...invite, authSubject: "visitor-subject" };
  const page = () => t.query(api.communityLanding.getCommunityLandingPage, invite);
  expect(await page()).toMatchObject({ ok: true, community: { slug: "sun-club" }, listed: false });
  expect(await owner.query(api.communityAccessQueries.getMyCommunityAccessBySlug, invite))
    .toMatchObject({ community_id: communityId, can_read_chat: true });
  await visitor.mutation(api.communityLanding.joinCommunityFromLanding, request);
  expect(await visitor.query(api.communityLanding.getCommunityLandingPage, { ...request, communitySlug: "dawn-swimmers" }))
    .toMatchObject({ viewer: { state: "pending" } });
  await visitor.mutation(api.communityLanding.cancelCommunityJoinRequestFromLanding, request);
  const claim = (slug: string) => visitor.mutation(api.communityLifecycle.createCommunity, { slug, name: "Another club" });
  await expect(claim("sunrise-swim")).rejects.toThrow("community_slug_taken");
  const other = await claim("another-club");
  const details = await visitor.query(api.communityLifecycle.getCommunitySettings, { communityId: other.id as any });
  await expect(visitor.mutation(api.communityLifecycle.saveCommunitySettings, {
    communityId: other.id as any, name: details.name, slug: "dawn-swimmers", expectedSettingsRevision: details.settings_revision,
  })).rejects.toThrow("community_slug_taken");
  const reverted = await rename("sunrise-swim", third.settings_revision);
  expect(await page()).toMatchObject({ community: { slug: "sunrise-swim" } });
  await rename("sun-club", reverted.settings_revision);
  expect(await page()).toMatchObject({ community: { slug: "sun-club" } });
  await owner.mutation(api.communityColdArchive.archiveCommunity, { communityId });
  expect(await page()).toEqual({ ok: false });
  await expect(claim("sunrise-swim")).rejects.toThrow("community_slug_taken");
  await expect(visitor.mutation(api.communityLanding.joinCommunityFromLanding, request)).rejects.toThrow("community_archived");
});
