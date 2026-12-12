import { convexTest } from "convex-test";
import { expect, test } from "vitest";
import { PLATFORM_LEGAL_DOCUMENTS } from "../shared/legalDocuments";
import { api, internal } from "./_generated/api";
import { sha256Hex } from "./communityCheckoutBuyer";
import { evaluateCommunityChannelCapabilities, resolveCommunityChannelActor } from "./communityChannelAccess";
import { activateCommunityMembershipCore } from "./communityMembershipLifecycle";
import { unbanCommunityUserForUser } from "./communityAdmin";
import { pkceS256Challenge } from "./connectedApps";
import schema from "./schema";

const modules = import.meta.glob(["./**/*.ts", "!./**/*.test.ts"]);
const redirectUri = "https://example.com/callback";
const verifier = "a".repeat(64);
const read = "member:read";

async function fixture() {
  const t = convexTest(schema, modules);
  const ids = await t.run(async ctx => {
    const now = Date.now();
    const times = { createdAt: now, updatedAt: now };
    async function createUser(handle: string) {
      const userId = await ctx.db.insert("users", {
        authSubject: handle, handle, normalizedHandle: handle, displayName: handle,
        email: handle + "@example.com", emailVerifiedAt: now, ...times,
      });
      await ctx.db.insert("userProfileDetails", { userId, displayName: handle, ...times });
      for (const doc of PLATFORM_LEGAL_DOCUMENTS) {
        await ctx.db.insert("legalAcceptances", {
          userId, documentKey: doc.key, documentVersion: doc.version, source: "account_setup",
          acceptedAt: now, createdAt: now,
        });
      }
      return userId;
    }
    const ownerId = await createUser("owner");
    const userId = await createUser("member");
    await createUser("visitor");
    const community = {
      ownerId, name: "Test Club", lifecycleStatus: "active", lifecycleGeneration: 0,
      visibility: "published", inferenceFundingPolicy: "managed_required", entryPolicy: "open",
      activeMemberCount: 1, ...times,
    } as const;
    const communityId = await ctx.db.insert("communities", { slug: "club", ...community });

    const membershipId = await ctx.db.insert("communityMemberships", {
      communityId, userId, role: "member", accessSource: "free_grant", state: "active",
      activationSequence: 1, activatedAt: now, ...times,
    });
    return { ownerId, userId, communityId, membershipId };
  });
  const owner = t.withIdentity({ subject: "owner" });
  const member = t.withIdentity({ subject: "member" });
  const visitor = t.withIdentity({ subject: "visitor" });
  const register = (communityId = ids.communityId) => owner.mutation(api.connectedApps.registerConnectedApp, {
    communityId, name: "Client", redirectUrls: [redirectUri],
  });
  const app = await register();
  const auth = { clientId: app.app_id, redirectUri, codeChallenge: await pkceS256Challenge(verifier), codeChallengeMethod: "S256" };
  const approve = (subject = member, client = app) => subject.mutation(api.connectedApps.approveConnectedAppAuthorization, {
    ...auth, clientId: client.app_id, scope: read,
  });
  const exchange = (code: string, secret = app.secret) => t.fetch("/apps/v1/oauth/token", {
    method: "POST", headers: { authorization: "Bearer " + secret, "content-type": "application/json" },
    body: JSON.stringify({ grant_type: "authorization_code", redirect_uri: redirectUri, code, code_verifier: verifier }),
  });
  const mint = async (subject = member, client = app) => {
    const { code } = await approve(subject, client);
    const result = await exchange(code, client.secret);
    expect(result.status).toBe(200);
    return (await result.json()).member_token as string;
  };
  const me = (token?: string, secret: string | null = app.secret) => t.fetch("/apps/v1/member/me", {
    headers: {
      ...(secret ? { authorization: "Bearer " + secret } : {}),
      ...(token ? { "X-Polynet-Member-Token": token } : {}),
    },
  });
  const revoke = (token: string, secret = app.secret) => t.fetch("/apps/v1/oauth/revoke", {
    method: "POST", headers: { authorization: "Bearer " + secret, "content-type": "application/json" },
    body: JSON.stringify({ token }),
  });
  return { t, ...ids, owner, member, visitor, register, app, auth, approve, exchange, mint, me, revoke };
}

async function denied(result: Response, code: string, status = 401) {
  expect(result.status).toBe(status);
  expect(result.headers.get("cache-control")).toBe("private, no-store");
  expect(result.headers.has("access-control-allow-origin")).toBe(false);
  expect(await result.json()).toMatchObject({ error: {
    code, request_id: expect.stringMatching(/^req_/), message: expect.any(String),
  } });
}

test("omitted scope still lets a non-member sign in, but delegated approval requires membership", async () => {
  const { t, visitor, auth, approve, exchange } = await fixture();
  const { code } = await visitor.mutation(api.connectedApps.approveConnectedAppAuthorization, auth);
  const response = await exchange(code);
  expect(await response.json()).toEqual({
    user: { id: expect.stringMatching(/^pusr_/), email: "visitor@example.com", email_verified: true, name: "visitor", avatar_url: null },
    access: { allowed: false, tier: null, grants: [] },
  });
  expect(await t.run(ctx => ctx.db.query("connectedAppMemberSessions").collect())).toEqual([]);
  expect(await visitor.query(api.connectedApps.getConnectedAppAuthorizeContext, { ...auth, scope: read }))
    .toMatchObject({ ok: true, access: { allowed: false } });
  await expect(approve(visitor)).rejects.toThrow("oauth_member_access_denied");
});

test("unknown, unavailable and malformed scopes fail in both consent and approval", async () => {
  const { member, auth } = await fixture();
  for (const scope of ["", " ", "member:write", "guide:chat", "member:read guide:chat", "admin", "member:read\tadmin"]) {
    expect(await member.query(api.connectedApps.getConnectedAppAuthorizeContext, { ...auth, scope }))
      .toEqual({ ok: false, error: "invalid_scope" });
    await expect(member.mutation(api.connectedApps.approveConnectedAppAuthorization, { ...auth, scope }))
      .rejects.toThrow("oauth_invalid_scope");
  }
});

test("one approved code mints exactly one hashed eight-hour credential and a minimal live profile", async () => {
  const { t, member, auth, approve, exchange, me, communityId } = await fixture();
  expect(await member.query(api.connectedApps.getConnectedAppAuthorizeContext, { ...auth, scope: read }))
    .toMatchObject({ ok: true, scopes: [read], access: { allowed: true } });
  const { code } = await approve();
  const response = await exchange(code);
  const body = await response.json();
  expect(body).toMatchObject({
    member_token: expect.stringMatching(/^pmem_[a-f0-9]{64}$/), expires_in: 28800,
    scope: read, token_type: "PolynetMember", access: { allowed: true },
  });
  expect(await (await exchange(code)).json()).toEqual({ error: "invalid_grant" });
  const sessions = await t.run(ctx => ctx.db.query("connectedAppMemberSessions").collect());
  expect(sessions).toHaveLength(1);
  expect(sessions[0].tokenHash).toBe(await sha256Hex(body.member_token));
  expect(JSON.stringify(sessions)).not.toContain(body.member_token);
  expect(sessions[0].expiresAt - sessions[0].createdAt).toBe(28_800_000);
  const result = await me(body.member_token);
  expect(result.status).toBe(200);
  expect(result.headers.get("cache-control")).toBe("private, no-store");
  expect(result.headers.has("access-control-allow-origin")).toBe(false);
  expect(await result.json()).toEqual({
    user: { id: body.user.id, name: "member", avatar_url: null },
    community: { name: "Test Club", slug: "club" },
    access: { allowed: true, tier: { key: "member", name: "Membership" }, grants: ["community"] },
    scopes: [read], guide: { available: false, name: "Test Club" },
  });
  await t.run(ctx => ctx.db.insert("communityTiers", {
    communityId, key: "member", name: "Updated", rank: 0, grants: ["extra"], createdAt: Date.now(), updatedAt: Date.now(),
  }));
  expect(await (await me(body.member_token)).json()).toMatchObject({ access: { grants: ["community", "extra"] } });
});

test("an owner without a membership gets ordinary access and no synthetic row", async () => {
  const { t, mint, me, owner, communityId } = await fixture();
  const token = await mint(owner);
  expect(await (await me(token)).json()).toMatchObject({
    user: { name: "owner" }, access: { allowed: true, tier: null, grants: ["community"] },
  });
  expect(await t.run(ctx => ctx.db.query("communityMemberships").collect())).toHaveLength(1);
  await t.run(ctx => ctx.db.patch(communityId, { ownerConnectedAppGeneration: 1 }));
  await denied(await me(token), "member_session_invalid");
});

test("both credentials must match the exact app and community, including the same owner's other apps", async () => {
  const { mint, me, register, ownerId, t } = await fixture();
  const otherId = await t.run(ctx => ctx.db.insert("communities", {
    slug: "other", name: "Other", ownerId, inferenceFundingPolicy: "managed_required",
    visibility: "published", entryPolicy: "open", createdAt: Date.now(), updatedAt: Date.now(),
  }));
  const token = await mint();
  await denied(await me(token, null), "app_secret_required");
  await denied(await me(token, "psk_" + "0".repeat(48)), "app_secret_invalid");
  await denied(await me(), "member_token_required");
  await denied(await me("bad"), "member_session_invalid");
  await denied(await me("pmem_" + "0".repeat(64)), "member_session_invalid");
  await denied(await me(token, (await register()).secret), "member_session_invalid");
  await denied(await me(token, (await register(otherId)).secret), "member_session_invalid");
  await t.run(async ctx => {
    const session = await ctx.db.query("connectedAppMemberSessions").unique();
    await ctx.db.patch(session!._id, { communityId: otherId });
  });
  await denied(await me(token), "member_session_invalid");
});

test("only the issuing app can revoke and an unknown, expired or already revoked token is indistinguishable", async () => {
  const { mint, me, register, revoke, t } = await fixture();
  const token = await mint();
  const ok = async (credential: string, secret?: string) => {
    const result = await revoke(credential, secret);
    expect(result.status).toBe(200);
    expect(await result.json()).toEqual({});
  };
  await ok(token, (await register()).secret);
  expect((await me(token)).status).toBe(200);
  await ok(token);
  await ok(token);
  await ok("pmem_" + "1".repeat(64));
  await denied(await me(token), "member_session_invalid");
  const fresh = await mint();
  await t.run(async ctx => {
    const session = (await ctx.db.query("connectedAppMemberSessions").collect()).find(s => !s.revokedAt);
    await ctx.db.patch(session!._id, { expiresAt: Date.now() - 1 });
  });
  await denied(await me(fresh), "member_session_expired");
  await ok(fresh);
  expect(await t.mutation(internal.connectedApps.purgeExpiredConnectedAppMemberSessionsInternal, {})).toBe(1);
  await denied(await me(fresh), "member_session_invalid");
  expect(await t.run(ctx => ctx.db.query("connectedAppMemberSessions").collect())).toHaveLength(1);
});

test.each(["rotation", "disconnect", "callback removal"])("%s invalidates issued sessions and pending codes", async reason => {
  const { mint, approve, me, exchange, owner, app, communityId } = await fixture();
  const token = await mint();
  const { code } = await approve();
  const args = { communityId, appId: app.app_id };
  let secret = app.secret;
  if (reason === "rotation") {
    secret = (await owner.mutation(api.connectedApps.rotateConnectedAppSecret, args)).secret;
    await denied(await me(token), "app_secret_invalid");
  } else if (reason === "disconnect") {
    await owner.mutation(api.connectedApps.revokeConnectedApp, args);
    await denied(await me(token), "app_secret_invalid");
    expect((await exchange(code)).status).toBe(401);
    return;
  } else {
    await owner.mutation(api.connectedApps.updateConnectedApp, { ...args, redirectUrls: [] });
    await denied(await me(token), "member_session_invalid");
    await owner.mutation(api.connectedApps.updateConnectedApp, { ...args, redirectUrls: [redirectUri] });
  }
  await denied(await me(token, secret), "member_session_invalid");
  expect(await (await exchange(code, secret)).json()).toEqual({ error: "invalid_grant" });
});

test.each(["leave", "remove", "block", "archive"])("%s denies immediately and restoration never revives consent", async event => {
  const { t, mint, approve, me, exchange, owner, member, communityId, membershipId, userId, ownerId } = await fixture();
  const token = await mint();
  const { code } = await approve();
  if (event === "leave") await member.mutation(api.communityAdmin.leaveCommunity, { communityId });
  if (event === "remove") await owner.action(api.communityAdmin.removeCommunityMember, { communityId, targetMembershipId: membershipId });
  if (event === "block") await owner.mutation(internal.communityAdmin.blockCommunityUserInternal, { communityId, targetUserId: userId });
  if (event === "archive") await owner.mutation(api.communityColdArchive.archiveCommunity, { communityId });
  await denied(await me(token), "member_access_denied", 403);
  if (event === "archive") {
    await t.run(async ctx => {
      const job = await ctx.db.query("communityArchiveBillingJobs").unique();
      await ctx.db.patch(job!._id, { status: "complete", completedAt: Date.now() });
    });
    await owner.mutation(api.communityColdArchive.restoreCommunityWithoutPayment, { communityId, lifecycleGeneration: 1 });
  } else {
    expect(await t.run(ctx => ctx.db.get(membershipId))).toMatchObject({ connectedAppGeneration: 1 });
    if (event === "block") {
      await t.run(ctx => unbanCommunityUserForUser(ctx, { userId: ownerId, communityId, targetUserId: userId }));
    } else {
      if (event === "remove") {
        // Self-service reapplication has a 14-day cooldown. Exercise a fresh manual grant.
        await t.run(ctx => activateCommunityMembershipCore({
          ctx, communityId, userId, accessSource: "manual_grant", activationReason: "approved", nowMs: Date.now(),
        }));
      } else {
        await member.mutation(api.communityLanding.joinCommunityFromLanding, { communitySlug: "club", authSubject: "member" });
      }
      expect(await t.run(ctx => ctx.db.get(membershipId))).toMatchObject({ connectedAppGeneration: 2 });
    }
  }
  await denied(await me(token), "member_session_invalid");
  expect(await (await exchange(code)).json()).toEqual({ error: "invalid_grant" });
  expect((await me(await mint())).status).toBe(200);
});

test("membership activation, pairwise identity, current account status and granted scopes are rechecked", async () => {
  const { t, mint, me, membershipId, userId, ownerId } = await fixture();
  const token = await mint();
  const session = await t.run(ctx => ctx.db.query("connectedAppMemberSessions").unique());
  await t.run(ctx => ctx.db.patch(session!._id, { scopes: ["member:write"] }));
  await denied(await me(token), "insufficient_scope", 403);
  await t.run(ctx => ctx.db.patch(session!._id, { scopes: [read], userId: ownerId }));
  await denied(await me(token), "member_session_invalid");
  await t.run(ctx => ctx.db.patch(session!._id, { userId }));
  await t.run(ctx => ctx.db.patch(membershipId, { activationSequence: 2 }));
  await denied(await me(token), "member_session_invalid");
  const fresh = await mint();
  await t.run(ctx => ctx.db.patch(userId, { emailVerifiedAt: undefined }));
  await denied(await me(fresh), "member_access_denied", 403);
});

test("delegated owners and admins never inherit manager powers, even when passed a stale manager bit", async () => {
  const { t, communityId, ownerId, userId, membershipId } = await fixture();
  await t.run(ctx => ctx.db.patch(membershipId, { role: "admin" }));
  for (const id of [ownerId, userId]) {
    const actor = await t.run(ctx => resolveCommunityChannelActor({ ctx, communityId, userId: id, kind: "community_app" }));
    expect(actor.isManager).toBe(false);
    expect(actor.membershipId).toBe(id === ownerId ? undefined : membershipId);
    const channel = { communityId, status: "active", postingPolicy: "managers", replyPolicy: "managers" } as const;
    for (const isManager of [false, true]) {
      const check = (accessMode: "restricted" | "all_members", hasGrant: boolean) =>
        evaluateCommunityChannelCapabilities({ actor: { ...actor, isManager }, channel: { ...channel, accessMode }, hasGrant });
      expect(check("restricted", false).canRead).toBe(false);
      expect(check("all_members", false)).toEqual({ canRead: true, canPost: false, canReply: false, canManage: false });
      expect(check("restricted", true)).toEqual({ canRead: true, canPost: false, canReply: false, canManage: false });
    }
  }
});

test("the same client key is independent across apps through reserve, complete, fail and retry", async () => {
  const { t, communityId, userId, app, register } = await fixture();
  const second = await register();
  const base = {
    communityId, userId, principalKind: "community_app", toolName: "polynet_call",
    idempotencyKey: "shared-key", requestFingerprint: "payload",
  } as const;
  const a = { ...base, connectedAppId: app.app_id };
  const b = { ...base, connectedAppId: second.app_id };
  const receipts = internal.polynetCanonicalReceipts;
  const reserve = (args: typeof a) => t.mutation(receipts.reserveCanonicalOperationReceiptInternal, args);
  const first = await reserve(a);
  const other = await reserve(b);
  expect(first.status).toBe("executing");
  expect(other.status).toBe("executing");
  await t.mutation(receipts.completeCanonicalOperationReceiptInternal, { ...a, attemptToken: first.attemptToken!, result: "one" });
  await t.mutation(receipts.failCanonicalOperationReceiptInternal, {
    ...b, attemptToken: other.attemptToken!, errorCode: "retry", errorMessage: "retry",
  });
  expect(await reserve(a)).toMatchObject({ status: "completed", result: "one" });
  expect(await reserve(b)).toMatchObject({ status: "executing", reclaimed: true });
  expect(await t.mutation(receipts.reserveCanonicalOperationReceiptInternal, { ...a, requestFingerprint: "different" })).toMatchObject({ code: "idempotency_key_conflict" });
  const rows = await t.run(ctx => ctx.db.query("polynetCanonicalOperationReceipts").collect());
  expect(rows).toHaveLength(2);
  for (const row of rows) {
    expect(row.idempotencyKey).toBe("appv1:" + await sha256Hex(JSON.stringify([
      row.connectedAppId, communityId, userId, base.idempotencyKey,
    ])));
  }
});

test("member reads share the 120/min and 5000/day limits across sessions and apps", async () => {
  const { t, mint, me, member, register, userId } = await fixture();
  const token = await mint();
  const second = await register();
  const other = await mint(member, second);
  expect((await me(token)).status).toBe(200);
  const counter = await t.run(ctx => ctx.db.query("accessBudgetCounters").unique());
  expect(counter).toMatchObject({ userId, budget: "read", scope: "", minuteCount: 1, dayCount: 1 });
  for (const counts of [{ minuteCount: 119, dayCount: 119 }, { minuteCount: 0, dayCount: 4999 }]) {
    await t.run(ctx => ctx.db.patch(counter!._id, counts));
    expect((await me(token)).status).toBe(200);
    const limited = await me(other, second.secret);
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(await limited.json()).toMatchObject({ error: {
      code: "rate_limited", retry_after_ms: expect.any(Number), request_id: expect.stringMatching(/^req_/),
    } });
  }
});

test.each(["subscription_refunded", "subscription_ended"])("%s fences both the old session and code after paid reactivation", async revokedReason => {
  const { t, communityId, userId, membershipId, mint, me, approve, exchange } = await fixture();
  const now = Date.now();
  const provider = { providerAccountId: "acct_test", providerSubscriptionId: "sub_test" };
  await t.run(async ctx => {
    await ctx.db.patch(communityId, { entryPolicy: "paid_subscription" });
    const pricePointId = await ctx.db.insert("communityPricePoints", {
      communityId, billingPeriod: "monthly", name: "Monthly", amountBaseUnits: 500, currency: "usd",
      currencyDecimals: 2, isCurrent: true, providerAccountId: provider.providerAccountId,
      providerPriceId: "price_test", createdAt: now, updatedAt: now,
    });
    await ctx.db.patch(membershipId, { pricePointId, accessSource: "paid_subscription" });
    await ctx.db.insert("communitySubscriptions", {
      communityId, userId, membershipId, pricePointId, source: "stripe", status: "active", ...provider,
      currentPeriodStartAt: now, currentPeriodEndAt: now + 86_400_000, cancelAtPeriodEnd: false,
      createdAt: now, updatedAt: now,
    });
  });
  const token = await mint();
  const { code } = await approve();
  const subscription = { communityId, userId, source: "stripe" as const, ...provider };
  const sync = internal.communityCommerce.syncCommunitySubscriptionLifecycleInternal;
  await t.mutation(sync, { ...subscription, status: "ended", revokedReason });
  await denied(await me(token), "member_access_denied", 403);
  await t.mutation(sync, { ...subscription, status: "active" });
  expect(await t.run(ctx => ctx.db.get(membershipId))).toMatchObject({ connectedAppGeneration: 2, state: "active" });
  await denied(await me(token), "member_session_invalid");
  expect(await (await exchange(code)).json()).toEqual({ error: "invalid_grant" });
  expect((await me(await mint())).status).toBe(200);
});
