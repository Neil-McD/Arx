/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { expect, test, vi } from "vitest";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import schema from "./schema";
import { renderEmailTemplate } from "./emailCore";
import { parseAppRouteFromPathname } from "../shared/webAppRouteState";
import { PLATFORM_LEGAL_DOCUMENTS, PRIVACY_AI_DATA_POLICY_DOCUMENT, TERMS_OF_SERVICE_DOCUMENT } from "../shared/legalDocuments";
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

test.each([false, true])("explicit instant join works independently of Discover (listed=%s)", async (listed) => {
  const t = convexTest(schema, modules);
  await founder(t);
  const userId = await founder(t, "visitor");
  const owner = t.withIdentity({ subject: "free-founder-subject" });
  const visitor = t.withIdentity({ subject: "visitor-subject" });
  const communitySlug = "morning-club";
  const created = await owner.mutation(api.communityLifecycle.createCommunity, {
    name: "Morning Club", slug: communitySlug, oneLiner: "Early swims",
    avatarUrl: "https://example.com/picture.png", bannerUrl: "https://example.com/banner.png",
    launch: { about: "Meet at sunrise", listed, monthlyCents: null, instantJoin: true },
  });
  const communityId = created.id as Id<"communities">;
  expect(await owner.query(api.communityLifecycle.getCommunitySettings, { communityId }))
    .toMatchObject({ entry_policy: "open", visibility: listed ? "published" : "unlisted" });
  expect(await t.query(api.communityLanding.getCommunityLandingPage, { communitySlug }))
    .toMatchObject({ available: true, gate: "join", signed_in: false, listed, plans: [] });
  for (let attempt = 0; attempt < 2; attempt++) {
    expect(await visitor.mutation(api.communityLanding.joinCommunityFromLanding, { communitySlug, authSubject: "visitor-subject" }))
      .toMatchObject({ outcome: "joined" });
  }
  expect(await visitor.query(api.communityAccessQueries.getMyCommunityAccessBySlug, { communitySlug, authSubject: "visitor-subject" }))
    .toMatchObject({ can_enter_community: true });
  const members = await t.run(ctx => ctx.db.query("communityMemberships").collect());
  expect(members.filter(row => row.userId === userId && row.communityId === communityId)).toHaveLength(1);
  expect(await t.run(ctx => ctx.db.query("communityJoinRequests").collect())).toHaveLength(0);
  expect(await t.run(ctx => ctx.db.query("checkoutSessions").collect())).toHaveLength(0);
});

test("a paid launch cannot also request instant free access", async () => {
  const t = convexTest(schema, modules);
  await founder(t);
  const owner = t.withIdentity({ subject: "free-founder-subject" });
  await expect(owner.mutation(api.communityLifecycle.createCommunity, {
    name: "Morning Club", slug: "morning-club",
    launch: { about: "", listed: false, monthlyCents: 2950, instantJoin: true },
  })).rejects.toThrow("community_launch_access_conflict");
  expect(await t.run(ctx => ctx.db.query("communities").collect())).toHaveLength(0);
});

test("web bootstrap uses the verified profile name and never publishes an email or a client hint", async ({ onTestFinished }) => {
  vi.useFakeTimers();
  onTestFinished(() => { vi.useRealTimers(); });
  const t = convexTest(schema, modules);
  const email = "private.member+summer@example.com";
  for (const [subject, name] of [["email-only", email], ["with-name", "Jules Rivera"]]) {
    const actor = t.withIdentity({ subject, name, email: subject === "email-only" ? email : "secondary@example.com", emailVerified: true });
    await actor.mutation(api.auth.bootstrapActor, { authState: "authenticated", authSubject: subject, displayName: "Client Hint" });
    const result = await t.run(async ctx => {
      const user = (await ctx.db.query("users").collect()).find(row => row.authSubject === subject)!;
      const profile = await ctx.db.query("userProfileDetails").withIndex("by_user", q => q.eq("userId", user._id)).unique();
      return { name: profile?.displayName, handle: user.handle };
    });
    expect(result).toEqual(subject === "email-only"
      ? { name: expect.stringMatching(/^Member \d{6}$/), handle: expect.stringMatching(/^member-\d{6}$/) }
      : { name: "Jules Rivera", handle: "jules-rivera" });
  }
});

test("a new member can ask to join a free launch, get approved and return to the founder's reply", async ({ onTestFinished }) => {
  vi.useFakeTimers();
  vi.stubEnv("ARX_PUBLIC_APP_URL", "https://polynet.test");
  onTestFinished(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });
  const t = convexTest(schema, modules);
  const host = t.withIdentity({ subject: "first-host", name: "First host", email: "host@example.com", emailVerified: true });
  await host.mutation(api.auth.bootstrapActor, { authState: "authenticated", authSubject: "first-host" });
  await host.mutation(api.profiles.upsertProfileDetail, {
    displayName: "First host", handle: "first-host",
    termsOfServiceVersion: TERMS_OF_SERVICE_DOCUMENT.version,
    privacyPolicyVersion: PRIVACY_AI_DATA_POLICY_DOCUMENT.version,
  });
  const authSubject = "first-member";
  const identity = { subject: authSubject, name: "First member", email: "first@example.com", emailVerified: true };
  const member = t.withIdentity(identity);
  const communitySlug = "early-swimmers";
  const created = await host.mutation(api.communityLifecycle.createCommunity, {
    name: "Early Swimmers", slug: communitySlug, oneLiner: "Swim before work",
    launch: { about: "Which beach this week?", listed: false, monthlyCents: null },
  });
  const communityId = created.id as Id<"communities">;
  const invite = { communitySlug, authSubject };
  const landing = api.communityLanding.getCommunityLandingPage;
  const access = api.communityAccessQueries.getMyCommunityAccessBySlug;
  expect(await t.query(landing, { communitySlug })).toMatchObject({
    community: { id: communityId, slug: communitySlug }, listed: false, signed_in: false,
    available: true, gate: "request_access", plans: [],
  });
  const signIn = { authState: "authenticated" as const, authSubject };
  await member.mutation(api.auth.bootstrapActor, signIn);
  expect(await member.query(landing, invite)).toMatchObject({ viewer: { state: "visitor", setup_required: false } });
  expect(await member.mutation(api.communityLanding.joinCommunityFromLanding, invite)).toMatchObject({ outcome: "approval_pending" });
  expect(await member.query(landing, invite)).toMatchObject({ viewer: { state: "pending" } });
  expect(await member.query(access, invite)).toMatchObject({ join_request_status: "pending", can_enter_community: false });
  await expect(member.query(api.communityChannels.listCommunityChannels, { communityId })).rejects.toThrow();
  const requests = () => host.query(api.communityAdmin.listCommunityJoinRequests, { communityId });
  await member.mutation(api.communityLanding.joinCommunityFromLanding, invite);
  const jobs = () => t.run(ctx => ctx.db.query("emailOutbox").collect());
  const alerts = (await jobs()).filter(row => row.kind === "community_join_request");
  expect(alerts).toHaveLength(1);
  expect(alerts[0]).toMatchObject({ recipientEmail: "host@example.com", status: "pending", payload: {} });
  const [notice] = await t.mutation(internal.email.claimDueEmailOutboxBatchInternal, { nowMs: Date.now() });
  expect(notice.payload.actionUrl).toBe("https://polynet.test/c/early-swimmers/home");
  const pending = await requests();
  expect(pending).toHaveLength(1);
  const decision = { requestId: pending[0].id as Id<"communityJoinRequests"> };
  await host.mutation(api.communityAdmin.approveCommunityJoinRequest, decision);
  await host.mutation(api.communityAdmin.approveCommunityJoinRequest, decision);
  expect(await requests()).toHaveLength(0);
  // Approval raced the mail worker. The owner no longer has a request to review.
  expect(await t.mutation(internal.email.prepareMentionEmailDispatchInternal, {
    outboxId: notice._id, attemptCount: notice.attemptCount,
  })).toBeNull();
  const emails = await jobs();
  expect(emails.filter(row => row.kind === "community_access_granted")).toMatchObject([
    { payload: { actionUrl: "https://polynet.test/c/early-swimmers/home" } },
  ]);
  expect(await member.query(access, invite)).toMatchObject({ can_enter_community: true });
  expect(await member.query(landing, invite)).toMatchObject({ viewer: { state: "member" }, community: { member_count: 2 } });
  const { channels } = await member.query(api.communityChannels.listCommunityChannels, { communityId });
  const channelId = channels.find(row => row.is_general)!.id as Id<"communityChannels">;
  const send = api.communityInteractions.createCommunityInteractionComposerMessage;
  const arrival = () => member.query(api.communityOnboarding.getMemberOnboardingArrival, { communityId, authSubject });
  expect(await arrival()).toMatchObject({ mode: "inline_welcome", starting_points: [{ target: {kind: "channel", name: "General"} }] });
  const question = await member.mutation(send, {
    communityId, channelId, idempotencyKey: "first-question", text: "Which beach tomorrow?",
  });
  const rootId = question.interaction.root_id as Id<"communityInteractionRoots">;
  const answer = { communityId, channelId, rootId, idempotencyKey: "first-answer", text: "North beach at seven." };
  const firstAnswer = await host.mutation(send, answer);
  expect((await host.mutation(send, answer)).interaction.deduped).toBe(true);
  expect((await arrival()).show).toBe(false);
  const home = () => member.query(api.communityAttention.listMyHomeTags, { communityId });
  expect((await home()).lines).toMatchObject([{ rootId, title: "First host replied to you in #General", detail: answer.text }]);
  expect((await host.query(api.communityAttention.listMyHomeTags, { communityId })).lines).toEqual([]);
  const process = () => t.action(internal.communityMentionEmails.processPendingMentionEmailsInternal, {});
  expect((await process()).enqueued).toBe(0);
  vi.setSystemTime(Date.now() + 16 * 60_000);
  expect((await process()).enqueued).toBe(1);
  expect((await process()).enqueued).toBe(0);
  const batch = await t.mutation(internal.email.claimDueEmailOutboxBatchInternal, { nowMs: Date.now() });
  const reply = batch.find(row => row.templateKey === "mention_notification")!;
  expect(reply.recipientEmail).toBe("first@example.com");
  expect(renderEmailTemplate(reply).subject).toBe("First host replied to you in Early Swimmers");
  expect(parseAppRouteFromPathname(new URL(reply.payload.actionUrl).pathname)).toMatchObject({
    communitySlug, communityThreadId: rootId,
  });
  await member.mutation(api.emailPreferences.updateMyEmailPreferences, { authSubject, mentionEmailsEnabled: false });
  expect(await t.mutation(internal.email.prepareMentionEmailDispatchInternal, {
    outboxId: reply._id, attemptCount: reply.attemptCount,
  })).toBeNull();
  vi.setSystemTime(Date.now() + 24 * 3_600_000);
  const returning = t.withIdentity(identity);
  await returning.mutation(api.auth.bootstrapActor, signIn);
  const roots = await returning.query(api.communityInteractions.listCommunityInteractionRoots, { communityId, channelId });
  expect(roots.roots.some(row => row.root.id === rootId)).toBe(true);
  const thread = await returning.query(api.communityInteractions.listCommunityInteractionReplies, { rootId });
  expect(thread.replies).toHaveLength(1);
  expect(thread.replies[0].content_blocks[0].text).toBe(answer.text);
  expect(thread.replies[0].mentions).toEqual([]);
  const user = await t.run(ctx => ctx.db.query("users").filter(q => q.eq(q.field("authSubject"), authSubject)).first());
  await host.mutation(send, { ...answer, text: `@${user!.handle} see you there`, idempotencyKey: "explicit",
    mentions: [{ userId: user!._id }] });
  await member.mutation(send, { ...answer, text: "Thanks", idempotencyKey: "self" });
  expect((await home()).lines).toHaveLength(2);
  expect(await t.run(ctx => ctx.db.query("communityInteractionMentions").collect())).toHaveLength(2);
  await host.mutation(send, { ...answer, text: "Bring a towel", idempotencyKey: "unread" });
  vi.setSystemTime(Date.now() + 16 * 60_000);
  expect((await process()).enqueued).toBe(0);
  const unread = (await home()).lines;
  expect(unread.some(row => row.detail === "Bring a towel")).toBe(true);
  expect(unread.some(row => row.title === "First host tagged you in #General")).toBe(true);
  await member.mutation(send, { ...answer, text: "See you soon!", idempotencyKey: "nested",
    replyToMessageId: firstAnswer.interaction.reply_id! });
  const hostHome = await host.query(api.communityAttention.listMyHomeTags, { communityId });
  expect(hostHome.lines).toMatchObject([{ rootId, detail: "See you soon!" }]);
  expect(await t.run(ctx => ctx.db.query("checkoutSessions").collect())).toHaveLength(0);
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
