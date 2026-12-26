import { afterEach, expect, test, vi } from "vitest";
import { fixture, read } from "../tests/connectedAppMemberTestHelper";
import { api, internal } from "./_generated/api";
import { sha256Hex } from "./communityCheckoutBuyer";

const hour = 3600_000;
const month = 30 * 24 * hour;
const origin = "http://127.0.0.1:47615";
const redirectUri = origin + "/connected";
const authorize = api.connectedApps.getConnectedAppAuthorizeContext;
const consent = api.connectedApps.approveConnectedAppAuthorization;
const list = api.connectedApps.listMyDesktopSignIns;
const stop = api.connectedApps.revokeMyDesktopSignIn;

afterEach(() => vi.useRealTimers());

async function desktop() {
  vi.useFakeTimers({ toFake: ["Date"] });
  const f = await fixture();
  const { owner, member, t, communityId } = f;
  const { client_id } = await owner.mutation(api.connectedApps.registerPublicConnectedApp, {
    communityId, origin, name: "PolyNet for Mac", redirectPaths: ["/connected", "/"],
  });
  const auth = { ...f.auth, clientId: client_id, redirectUri, scope: read, desktopRenewal: true };
  const oauth = (body: object, site = origin, endpoint = "token") => t.fetch("/apps/v1/oauth/" + endpoint, {
    method: "POST", headers: { origin: site, "content-type": "application/json" },
    body: JSON.stringify({ client_id, ...body }),
  });
  const grant = (code: string) => ({
    grant_type: "authorization_code", redirect_uri: redirectUri, code, code_verifier: "a".repeat(64),
  });
  const begin = async (subject = member, remember = true) => {
    const { code } = await subject.mutation(consent, { ...auth, desktopRenewal: remember });
    const response = await oauth(grant(code));
    expect(response.status).toBe(200);
    return response.json();
  };
  const refresh = (refresh_token: string, more = {}, site = origin) =>
    oauth({ grant_type: "refresh_token", refresh_token, ...more }, site);
  const check = (token: string) => t.fetch("/apps/v1/member/me", { headers: { origin, authorization: "Bearer " + token } });
  const advance = (ms: number) => vi.setSystemTime(Date.now() + ms);
  return { ...f, desktopAuth: auth, oauth, grant, begin, refresh, check, advance };
}

test("desktop asks again even after short consent and renewal is bound to the approved code", async () => {
  const { member, begin, auth, desktopAuth, oauth, grant, app, t } = await desktop();
  const short = await begin(member, false);
  expect(short.expires_in).toBe(14400);
  expect(short).not.toHaveProperty("refresh_token");
  expect(await member.query(authorize, desktopAuth)).toMatchObject({
    already_approved: false, session_ttl_seconds: 14400, desktop_ttl_seconds: 2592000,
  });
  const { code } = await member.mutation(consent, { ...desktopAuth, desktopRenewal: false });
  const regular = await (await oauth({ ...grant(code), desktopRenewal: true, access_type: "offline" })).json();
  expect(regular.member_token).toBeTruthy();
  expect(regular.refresh_token).toBeUndefined();
  expect(await t.run(ctx => ctx.db.query("connectedAppDesktopRefreshTokens").collect())).toEqual([]);
  for (const invalid of [
    { ...auth, clientId: app.app_id, desktopRenewal: true, scope: read },
    { ...desktopAuth, redirectUri: origin + "/" },
    { ...desktopAuth, scope: "member:read member:write" },
    { ...desktopAuth, scope: "member:read guide:chat" },
  ]) {
    expect(await member.query(authorize, invalid)).toEqual({ ok: false, error: "invalid_scope" });
    await expect(member.mutation(consent, invalid)).rejects.toThrow("oauth_invalid_scope");
  }
});

test("only the matching PKCE client gets one read-only 30-day sign-in, stored as hashes", async () => {
  const { member, desktopAuth, oauth, grant, check, t } = await desktop();
  const { code } = await member.mutation(consent, desktopAuth);
  const body = grant(code);
  expect((await oauth({ ...body, code_verifier: "b".repeat(64) })).status).toBe(400);
  expect((await oauth(body, "https://example.com")).status).toBe(401);
  const issued = await oauth(body);
  expect(issued.headers.get("cache-control")).toBe("no-store");
  expect(issued.headers.get("access-control-allow-origin")).toBe(origin);
  const first = await issued.json();
  expect(first).toMatchObject({
    expires_in: 14400, refresh_expires_in: 2592000, scope: read, token_type: "PolynetMember",
    refresh_token: expect.stringMatching(/^pdesk_[a-f0-9]{64}$/),
  });
  expect(first.user).not.toHaveProperty("email");
  expect((await oauth(body)).status).toBe(400);
  const rows = await t.run(async ctx => [
    await ctx.db.query("connectedAppMemberSessions").unique(),
    await ctx.db.query("connectedAppDesktopRefreshTokens").unique(),
  ]);
  expect(rows[0]?.tokenHash).toBe(await sha256Hex(first.member_token));
  expect(rows[1]?.tokenHash).toBe(await sha256Hex(first.refresh_token));
  expect(JSON.stringify(rows)).not.toContain(first.refresh_token);
  expect(JSON.stringify(rows)).not.toContain(first.member_token);
  expect((await check(first.refresh_token)).status).toBe(401);
  expect((await check(first.member_token)).status).toBe(200);
  expect(await member.query(authorize, { ...desktopAuth, desktopRenewal: false })).toMatchObject({ already_approved: false });
});

test("changing seats between approval and exchange requires new consent", async () => {
  const { member, desktopAuth, oauth, grant, t, membershipId } = await desktop();
  const { code } = await member.mutation(consent, desktopAuth);
  await t.run(ctx => ctx.db.patch(membershipId, { activationSequence: 2 }));
  const result = await oauth(grant(code));
  expect(result.status).toBe(400);
  expect(await result.json()).toEqual({ error: "invalid_grant" });
  expect((await member.query(list, {})).signIns).toEqual([]);
});

test("rotate both credentials after bearer expiry without moving the 30-day deadline", async () => {
  const { begin, refresh, check, advance, t } = await desktop();
  const first = await begin();
  const early = await refresh(first.refresh_token);
  expect(early.status).toBe(429);
  expect(early.headers.get("retry-after")).toBe("10800");
  advance(4 * hour);
  expect((await check(first.member_token)).status).toBe(401);
  await t.mutation(internal.connectedApps.purgeExpiredConnectedAppMemberSessionsInternal, {});
  const second = await (await refresh(first.refresh_token)).json();
  expect(second).toMatchObject({ user: { id: first.user.id }, community: { slug: "club" },
    scope: read, expires_in: 14400, refresh_expires_in: (month - 4 * hour) / 1000 });
  expect(second.member_token).not.toBe(first.member_token);
  expect(second.refresh_token).not.toBe(first.refresh_token);
  expect((await check(first.member_token)).status).toBe(401);
  expect((await check(second.member_token)).status).toBe(200);
  advance(month - 5 * hour);
  const last = await (await refresh(second.refresh_token)).json();
  expect(last).toMatchObject({ expires_in: 3600, refresh_expires_in: 3600 });
  expect((await check(last.member_token)).status).toBe(200);
  advance(hour);
  expect((await check(last.member_token)).status).toBe(401);
  expect((await refresh(last.refresh_token)).status).toBe(400);
  await t.mutation(internal.connectedApps.purgeExpiredConnectedAppMemberSessionsInternal, {});
  expect(await t.run(ctx => ctx.db.query("connectedAppDesktopRefreshTokens").collect())).toEqual([]);
  expect(await t.run(ctx => ctx.db.query("connectedAppMemberSessions").collect())).toEqual([]);
});

test("reuse of an old renewal ends that device only, even multiple rotations later", async () => {
  const { begin, refresh, check, advance } = await desktop();
  const first = await begin();
  advance(3.5 * hour);
  const second = await (await refresh(first.refresh_token)).json();
  expect((await check(first.member_token)).status).toBe(401);
  advance(4 * hour);
  const third = await (await refresh(second.refresh_token)).json();
  const other = await begin();
  expect((await check(third.member_token)).status).toBe(200);
  expect((await refresh(first.refresh_token)).status).toBe(400);
  expect((await check(third.member_token)).status).toBe(401);
  expect((await check(other.member_token)).status).toBe(200);
  advance(4 * hour);
  expect((await refresh(third.refresh_token)).status).toBe(400);
  expect((await refresh(other.refresh_token)).status).toBe(200);
});

test("account settings show only your renewable sign-ins and can stop the current bearer and renewal", async () => {
  const { member, owner, begin, check, refresh, advance } = await desktop();
  const first = await begin();
  const normal = await begin(member, false);
  const other = await begin(owner);
  const { signIns: mine } = await member.query(list, {});
  expect(mine).toHaveLength(1);
  expect(mine[0]).toEqual({ id: expect.any(String), app: "PolyNet for Mac", community: "Test Club",
    createdAt: Date.now(), expiresAt: Date.now() + month });
  await owner.mutation(stop, { sessionId: mine[0].id });
  expect((await check(first.member_token)).status).toBe(200);
  await member.mutation(stop, { sessionId: mine[0].id });
  expect((await check(first.member_token)).status).toBe(401);
  expect((await check(other.member_token)).status).toBe(200);
  expect((await check(normal.member_token)).status).toBe(200);
  expect((await member.query(list, {})).signIns).toEqual([]);
  advance(5 * hour);
  expect((await refresh(first.refresh_token)).status).toBe(400);
});

test("a lost device is still visible and revocable beyond the first settings page", async () => {
  const { member, begin, refresh, advance } = await desktop();
  const old = await begin();
  for (let i = 0; i < 25; i++) {
    advance(hour);
    await begin();
  }
  const first = await member.query(list, {});
  expect(first.signIns).toHaveLength(25);
  expect(first.next).toBeTruthy();
  const last = await member.query(list, { cursor: first.next! });
  expect(last.next).toBeNull();
  expect(last.signIns).toHaveLength(1);
  await member.mutation(stop, { sessionId: last.signIns[0].id });
  expect((await refresh(old.refresh_token)).status).toBe(400);
  const after = await member.query(list, {});
  expect(after.signIns).toHaveLength(25);
  expect(after.next).toBeNull();
});

test.each(["member_token", "refresh_token"])("disconnect using %s ends both credentials", async key => {
  const { begin, oauth, check, refresh, advance } = await desktop();
  const first = await begin();
  for (let i = 0; i < 2; i++) {
    expect((await oauth({ token: first[key] }, origin, "revoke")).status).toBe(200);
  }
  expect((await check(first.member_token)).status).toBe(401);
  advance(4 * hour);
  expect((await refresh(first.refresh_token)).status).toBe(400);
});

test("the desktop grant cannot change app, origin, or permissions", async () => {
  const { begin, refresh, advance, t, owner, ownerId } = await desktop();
  const first = await begin();
  const otherId = await t.run(ctx => ctx.db.insert("communities", {
    slug: "other", name: "Other", ownerId, inferenceFundingPolicy: "managed_required",
    visibility: "published", entryPolicy: "open", createdAt: Date.now(), updatedAt: Date.now(),
  }));
  const other = await owner.mutation(api.connectedApps.registerPublicConnectedApp, {
    communityId: otherId, origin, name: "Other", redirectPaths: ["/connected"],
  });
  advance(4 * hour);
  expect((await refresh(first.refresh_token, { client_id: other.client_id })).status).toBe(400);
  expect((await refresh(first.refresh_token, {}, "http://127.0.0.1:47616")).status).toBe(401);
  expect((await refresh(first.refresh_token, { scope: "member:read member:write" })).status).toBe(400);
  expect((await refresh(first.member_token)).status).toBe(400);
  expect((await refresh(first.refresh_token)).status).toBe(200);
});

test.each(["leave", "rejoin", "blocked", "activation", "verification", "archive", "owner", "disconnect", "callback"])(
  "renewal rechecks current authority after %s", async reason => {
    const { t, member, owner, begin, refresh, communityId, userId, membershipId, desktopAuth, advance } = await desktop();
    const first = await begin(reason === "owner" ? owner : member);
    if (reason === "leave" || reason === "rejoin") await member.mutation(api.communityAdmin.leaveCommunity, { communityId });
    if (reason === "rejoin") await member.mutation(api.communityLanding.joinCommunityFromLanding, { communitySlug: "club", authSubject: "member" });
    if (reason === "blocked") await owner.mutation(internal.communityAdmin.blockCommunityUserInternal, { communityId, targetUserId: userId });
    if (reason === "activation") await t.run(ctx => ctx.db.patch(membershipId, { activationSequence: 2 }));
    if (reason === "verification") await t.run(ctx => ctx.db.patch(userId, { emailVerifiedAt: undefined }));
    if (reason === "archive") await t.run(ctx => ctx.db.patch(communityId, { lifecycleStatus: "archived" }));
    if (reason === "owner") await t.run(ctx => ctx.db.patch(communityId, { ownerConnectedAppGeneration: 1 }));
    const app = { communityId, appId: desktopAuth.clientId };
    if (reason === "disconnect") await owner.mutation(api.connectedApps.revokeConnectedApp, app);
    if (reason === "callback") {
      await owner.mutation(api.connectedApps.updateConnectedApp, { ...app, redirectUrls: [origin + "/"] });
      await owner.mutation(api.connectedApps.updateConnectedApp, { ...app, redirectUrls: [redirectUri] });
    }
    advance(5 * hour);
    const response = await refresh(first.refresh_token);
    expect([400, 401, 403]).toContain(response.status);
    expect(await response.json()).not.toHaveProperty("member_token");
  },
);
