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

afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

const enable = api.connectedApps.enableDesktopAccess;
const settings = api.connectedApps.listConnectedApps;

test("a founder enables an empty community and a member discovers the exact read-only sign-in", async () => {
  vi.stubEnv("ARX_PUBLIC_APP_URL", "https://www.polynet.ai/");
  const { owner, member, t, communityId, app, auth } = await fixture();
  await owner.mutation(api.connectedApps.revokeConnectedApp, { communityId, appId: app.app_id });
  const discover = () => t.fetch("/apps/v1/public/config?community=club", { headers: { origin } });
  expect((await discover()).ok).toBe(false);
  expect(await owner.query(settings, { communityId })).toMatchObject({ apps: [], desktop: { status: "available" } });
  await expect(member.query(settings, { communityId })).rejects.toThrow("community_forbidden");
  await expect(member.mutation(enable, { communityId })).rejects.toThrow("community_forbidden");
  const first = await owner.mutation(enable, { communityId });
  if (first.status !== "enabled") throw new Error(first.status);
  expect(await owner.mutation(enable, { communityId })).toEqual(first);
  expect(await owner.query(settings, { communityId })).toMatchObject({
    apps: [{ app_id: first.appId, name: "PolyNet for Mac", client_kind: "public", allowed_origins: [origin],
      redirect_urls: [redirectUri], webhook_url: null, app_url: null, secret_hint: "" }],
    desktop: { ...first, communityUrl: "https://www.polynet.ai/c/club" },
  });
  expect(await (await discover()).json()).toMatchObject({
    client_id: first.appId, redirect_urls: [redirectUri], desktop_posting: true, desktop_read_sync: true,
  });
  expect(await t.run(ctx => ctx.db.query("connectedAppMemberSessions").collect())).toEqual([]);
  const request = { ...auth, clientId: first.appId, redirectUri, scope: read, desktopRenewal: true };
  expect(await member.query(authorize, request)).toMatchObject({ already_approved: false, scopes: [read] });
  const { code } = await member.mutation(consent, request);
  const response = await t.fetch("/apps/v1/oauth/token", {
    method: "POST", headers: { origin, "content-type": "application/json" },
    body: JSON.stringify({ grant_type: "authorization_code", client_id: first.appId, redirect_uri: redirectUri,
      code, code_verifier: "a".repeat(64) }),
  });
  expect(await response.json()).toMatchObject({ scope: read, member_token: expect.any(String) });
  expect(await owner.mutation(enable, { communityId })).toEqual(first);
  expect((await member.query(list, {})).signIns).toHaveLength(1);
  await owner.mutation(api.connectedApps.revokeConnectedApp, { communityId, appId: first.appId });
  expect((await discover()).ok).toBe(false);
  expect(await owner.mutation(enable, { communityId })).toMatchObject({ status: "enabled", appId: expect.not.stringMatching(first.appId) });
});

test("Mac setup checks current manager authority even on an idempotent retry", async () => {
  const { member, t, communityId, membershipId } = await fixture();
  await t.run(ctx => ctx.db.patch(membershipId, { role: "admin" }));
  expect((await member.mutation(enable, { communityId })).status).toBe("enabled");
  await t.run(ctx => ctx.db.patch(membershipId, { role: "moderator" }));
  await expect(member.mutation(enable, { communityId })).rejects.toThrow("community_forbidden");
  await expect(member.mutation(enable, { communityId, authSubject: "owner" })).rejects.toThrow();
});

test("a conflicting origin or full app list stays intact even after a stale enable click", async () => {
  const { owner, communityId, register } = await fixture();
  const current = () => owner.query(settings, { communityId });
  expect((await current()).desktop.status).toBe("available");
  const site = await owner.mutation(api.connectedApps.registerPublicConnectedApp, {
    communityId, origin, name: "Local project", redirectPaths: ["/other"],
  });
  const before = await current();
  expect(before.desktop).toEqual({ status: "conflict", name: "Local project" });
  expect(await owner.mutation(enable, { communityId })).toEqual(before.desktop);
  expect(await current()).toEqual(before);
  await owner.mutation(api.connectedApps.revokeConnectedApp, { communityId, appId: site.client_id });
  const extra = await register();
  await register();
  const full = await current();
  expect(full.desktop.status).toBe("full");
  expect(await owner.mutation(enable, { communityId })).toEqual(full.desktop);
  expect(await current()).toEqual(full);
  await owner.mutation(api.connectedApps.revokeConnectedApp, { communityId, appId: extra.app_id });
  expect((await owner.mutation(enable, { communityId })).status).toBe("enabled");
});

test("an existing Mac registration is recognized at capacity without rewriting any app", async () => {
  const { owner, communityId, register } = await fixture();
  const existing = await owner.mutation(api.connectedApps.registerPublicConnectedApp, {
    communityId, origin, name: "Existing preview", redirectPaths: ["/", "/connected"],
  });
  await register();
  const before = await owner.query(settings, { communityId });
  expect(before.desktop).toMatchObject({ status: "enabled", appId: existing.client_id });
  expect(await owner.mutation(enable, { communityId })).toEqual({ status: "enabled", appId: existing.client_id });
  expect(await owner.query(settings, { communityId })).toEqual(before);
});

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

const postingScopes = "member:read member:write";

async function postingMac() {
  const f = await desktop();
  const { t, communityId, member, desktopAuth, oauth, grant } = f;
  const auth = { ...desktopAuth, scope: postingScopes, desktopPosting: true };
  const general = await t.run(ctx => ctx.db.insert("communityChannels", {
    communityId, slug: "general", name: "General", position: 0, systemRole: "general",
    accessMode: "all_members", status: "active", postingPolicy: "members", createdAt: 100, updatedAt: 100,
  }));
  async function signIn(remember = true) {
    const { code } = await member.mutation(consent, { ...auth, desktopRenewal: remember });
    const res = await oauth(grant(code));
    expect(res.status).toBe(200);
    return res.json();
  }
  function write(token: string, body: object, key = "my-first-post", path = "channels/general/threads") {
    return t.fetch("/apps/v1/member/" + path, { method: "POST", body: JSON.stringify(body), headers: {
      origin, authorization: "Bearer " + token, "content-type": "application/json", "idempotency-key": key,
    } });
  }
  const readChannels = async (token: string) => (await t.fetch("/apps/v1/member/channels", {
    headers: { origin, authorization: "Bearer " + token },
  })).json();
  return { ...f, auth, general, signIn, write, readChannels };
}

test.each([false, true])("posting consent is explicit, narrowly scoped and revocable (remember %s)", async remember => {
  const { t, auth, member, begin, signIn, write, readChannels, general, check, refresh, advance } = await postingMac();
  const config = await t.fetch("/apps/v1/public/config?community=club", { headers: { origin } });
  expect(await config.json()).toMatchObject({ client_id: auth.clientId, desktop_posting: true });
  const readOnly = await begin();
  expect((await readChannels(readOnly.member_token)).items[0].can_post).toBe(false);
  expect(await member.query(authorize, auth)).toMatchObject({ already_approved: false, scopes: postingScopes.split(" ") });
  for (const bad of [{ ...auth, scope: read }, { ...auth, scope: postingScopes + " guide:chat" },
    { ...auth, redirectUri: origin + "/" }]) {
    expect(await member.query(authorize, bad)).toMatchObject({ ok: false, error: "invalid_scope" });
    await expect(member.mutation(consent, bad)).rejects.toThrow("oauth_invalid_scope");
  }
  const mac = await signIn(remember);
  expect(mac).toMatchObject({ scope: postingScopes, community: { slug: "club" }, posting_id: expect.any(String) });
  expect(Boolean(mac.refresh_token)).toBe(remember);
  expect((await readChannels(mac.member_token)).items[0]).toMatchObject({ can_post: true, can_reply: true });
  expect(await member.query(authorize, { ...auth, desktopPosting: false, desktopRenewal: false }))
    .toMatchObject({ already_approved: false });
  const body = { text: "Hello", posting_id: mac.posting_id, channel_id: general };
  expect((await write(readOnly.member_token, body)).status).toBe(403);
  expect((await write(mac.member_token, { text: "Unbound" })).status).toBe(403);
  expect((await write(mac.member_token, { ...body, channel_id: undefined })).status).toBe(400);
  expect((await write(mac.member_token, { ...body, posting_id: "invalid" })).status).toBe(400);
  for (const path of ["channels/general/mark_read", "pods/secret/request_join"]) {
    expect((await write(mac.member_token, {}, "extra", path)).status).toBe(403);
  }
  expect((await write(mac.member_token, { target_type: "root", target_id: "id", on: true, emoji: "👍" },
    "reaction", "reactions")).status).toBe(403);
  const row = (await member.query(list, {})).signIns.find(item => item.posting);
  expect(row?.expiresAt).toBe(Date.now() + (remember ? month : 4 * hour));
  await member.mutation(stop, { sessionId: row!.id });
  expect((await write(mac.member_token, body)).status).toBe(401);
  expect((await check(readOnly.member_token)).status).toBe(200);
  advance(4 * hour);
  if (remember) expect((await refresh(mac.refresh_token)).status).toBe(400);
  expect(await t.run(ctx => ctx.db.query("communityInteractionRoots").collect())).toHaveLength(0);
});

test("a short posting approval expires after four hours and cannot renew or send on a new grant", async () => {
  const { t, member, signIn, advance, general, write } = await postingMac();
  const short = await signIn(false);
  expect(short.expires_in).toBe(14400);
  expect(short).not.toHaveProperty("refresh_token");
  expect(await t.run(ctx => ctx.db.query("connectedAppDesktopRefreshTokens").collect())).toEqual([]);
  const body = { text: "Draft from before expiry", channel_id: general, posting_id: short.posting_id };
  advance(4 * hour);
  expect((await write(short.member_token, body)).status).toBe(401);
  expect((await member.query(list, {})).signIns).toEqual([]);
  const again = await signIn();
  expect((await write(again.member_token, body)).status).toBe(409);
  expect(await t.run(ctx => ctx.db.query("communityInteractionRoots").collect())).toEqual([]);
});

test("losing a private channel blocks posting and recovery of a previous desktop receipt", async () => {
  const { t, communityId, membershipId, userId, ownerId, signIn, write, advance } = await postingMac();
  const { channel, access } = await t.run(async ctx => {
    const channel = await ctx.db.insert("communityChannels", {
      communityId, slug: "crew", name: "Crew", position: 1, accessMode: "restricted",
      status: "active", postingPolicy: "members", createdAt: 1, updatedAt: 1,
    });
    const access = await ctx.db.insert("communityChannelParticipants", {
      communityId, channelId: channel, principalKey: "user:" + userId, membershipId, membershipActivationSequence: 1,
      status: "active", createdByUserId: ownerId, createdAt: 1, updatedAt: 1,
    });
    return { channel, access };
  });
  const first = await signIn();
  const body = { text: "Private", channel_id: channel, posting_id: first.posting_id };
  const path = "channels/crew/threads";
  expect((await write(first.member_token, body, "sent", path)).status).toBe(201);
  const backoff = await write(first.member_token, body, "queued", path);
  expect(backoff.status).toBe(429);
  const wait = Number(backoff.headers.get("retry-after"));
  expect(wait).toBeGreaterThan(0);
  await t.run(ctx => ctx.db.patch(access, { status: "revoked" }));
  advance(wait * 1000);
  expect((await write(first.member_token, body, "queued", path)).status).toBe(404);
  const next = await signIn();
  expect((await write(next.member_token, body, "sent", path)).status).toBe(404);
  expect(await t.run(ctx => ctx.db.query("communityInteractionRoots").collect())).toHaveLength(1);
});

test("rotation keeps the approval, retry creates one post and reply, and locks still apply", async () => {
  const { t, signIn, refresh, advance, general, write } = await postingMac();
  const first = await signIn();
  const body = { text: "It worked", posting_id: first.posting_id, channel_id: general };
  const created = await write(first.member_token, body);
  expect(created.status).toBe(201);
  const post = await created.json();
  expect(post).toMatchObject({ channel_id: general, text: body.text, author: { is_self: true } });
  advance(5 * hour);
  const second = await (await refresh(first.refresh_token)).json();
  expect(second).toMatchObject({ posting_id: first.posting_id, scope: postingScopes });
  expect(await (await write(second.member_token, body)).json()).toEqual(post);
  expect((await write(second.member_token, { ...body, text: "Different" })).status).toBe(409);
  const path = "threads/" + post.id + "/replies";
  const reply = { ...body, text: "One reply" };
  const delivered = await Promise.all([1, 2].map(() => write(second.member_token, reply, "reply-id", path)));
  expect(delivered.map(r => r.status)).toEqual([201, 201]);
  expect(await delivered[0].json()).toEqual(await delivered[1].json());
  await t.run(ctx => ctx.db.patch(post.id, { lockedAt: Date.now() }));
  for (const key of ["reply-id", "new-reply"]) expect((await write(second.member_token, reply, key, path)).status).toBe(403);
  expect(await t.run(ctx => ctx.db.query("communityInteractionReplies").collect())).toHaveLength(1);
  expect(await t.run(ctx => ctx.db.query("polynetCanonicalOperationReceipts").collect())).toHaveLength(2);
});

test("missing legacy counters default to zero, but invalid activation values cannot approve a post", async () => {
  const { t, member, auth, membershipId, signIn, write, general } = await postingMac();
  for (const activationSequence of [undefined, Number.MAX_SAFE_INTEGER]) {
    await t.run(ctx => ctx.db.patch(membershipId, { activationSequence }));
    expect((await signIn(false)).posting_id).toBeTruthy();
  }
  const mac = await signIn();
  for (const activationSequence of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
    await t.run(async ctx => {
      await ctx.db.patch(membershipId, { activationSequence });
      const session = (await ctx.db.query("connectedAppMemberSessions").collect()).find(s => s.desktopPostingId === mac.posting_id)!;
      await ctx.db.patch(session._id, { membershipActivationSequence: activationSequence });
    });
    await expect(member.mutation(consent, auth)).rejects.toThrow("oauth_member_access_denied");
    const response = await write(mac.member_token, { channel_id: general, posting_id: mac.posting_id, text: "Stop" });
    expect(response.status).toBe(401);
  }
});

test("re-entry can recover a visible receipt but cannot publish an old send or change channels", async () => {
  const { t, auth, member, communityId, membershipId, general, signIn, write, advance, grant, oauth } = await postingMac();
  const old = await signIn();
  const body = { text: "Before leaving", posting_id: old.posting_id, channel_id: general };
  const created = await write(old.member_token, body);
  expect(created.status).toBe(201);
  const prior = await created.json();
  const { code } = await member.mutation(consent, { ...auth, desktopRenewal: false });
  await member.mutation(api.communityAdmin.leaveCommunity, { communityId });
  expect((await write(old.member_token, body)).ok).toBe(false);
  await member.mutation(api.communityLanding.joinCommunityFromLanding, { communitySlug: "club", authSubject: "member" });
  expect((await t.run(ctx => ctx.db.get(membershipId)))?.activationSequence).toBeGreaterThan(1);
  expect((await oauth(grant(code))).status).toBe(400);
  expect((await write(old.member_token, body)).status).toBe(401);
  const next = await signIn();
  expect(next.posting_id).not.toBe(old.posting_id);
  expect(await (await write(next.member_token, body)).json()).toEqual(prior);
  const refused = await write(next.member_token, body, "never-accepted");
  expect(refused.status).toBe(409);
  expect(await refused.json()).toMatchObject({ error: { code: "posting_approval_changed" } });
  advance(61_000);
  const fresh = { ...body, posting_id: next.posting_id };
  expect((await write(next.member_token, { ...fresh, channel_id: "another-channel" }, "new-key")).status).toBe(404);
  expect((await write(next.member_token, fresh, "approved-again")).status).toBe(201);
  await t.run(ctx => ctx.db.patch(prior.id, { status: "deleted" }));
  expect((await write(next.member_token, body)).status).toBe(404);
  expect(await t.run(ctx => ctx.db.query("communityInteractionRoots").collect())).toHaveLength(2);
});

const uuid4 = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

async function syncingMac() {
  const f = await postingMac();
  const { t, member, oauth, grant, desktopAuth, communityId, userId, ownerId, general, write } = f;
  const auth = { ...desktopAuth, desktopReadSync: true };
  async function sync(more: object = {}, subject = member) {
    const { code } = await subject.mutation(consent, { ...auth, ...more });
    const res = await oauth(grant(code));
    expect(res.status).toBe(200);
    return res.json();
  }
  const mark = (token: string, body: object, key: string = crypto.randomUUID(), slug = "general") =>
    write(token, body, key, "channels/" + slug + "/mark_read");
  async function say(more: object = {}) {
    return t.run(ctx => ctx.db.insert("communityInteractionRoots", {
      communityId, channelId: general, actorType: "human", actorUserId: ownerId, kind: "discussion",
      idempotencyKey: crypto.randomUUID(), visibilityScope: "community", status: "live", contentSummary: "Private words", replyCount: 0,
      reactionSummary: [], createdAt: Date.now(), updatedAt: Date.now(), ...more,
    } as any));
  }
  async function tag(fields: object) {
    return t.run(ctx => ctx.db.insert("communityInteractionMentions", {
      communityId, channelId: general, mentionKind: "user", mentionedUserId: userId, notifyState: "pending",
      createdAt: Date.now(), updatedAt: Date.now(), ...fields,
    } as any));
  }
  const cursors = () => t.run(ctx => ctx.db.query("communityReadCursors").collect());
  return { ...f, syncAuth: auth, sync, mark, say, tag, cursors };
}

test.each([[false, false], [false, true], [true, false], [true, true]])(
  "read sync is its own approval (posting %s, remember %s)", async (posting, remember) => {
    const { member, syncAuth, sync, refresh, advance, t } = await syncingMac();
    const more = { desktopRenewal: remember, ...(posting ? { desktopPosting: true, scope: postingScopes } : {}) };
    expect(await member.query(authorize, { ...syncAuth, ...more })).toMatchObject({ already_approved: false });
    const mac = await sync(more);
    expect(mac).toMatchObject({ scope: posting ? postingScopes : read, community: { slug: "club" }, expires_in: 14400 });
    expect(mac.read_sync_id).toMatch(uuid4);
    expect(mac.posting_id).not.toBe(mac.read_sync_id);
    expect("posting_id" in mac).toBe(posting);
    expect("refresh_token" in mac).toBe(remember);
    const { signIns } = await member.query(list, {});
    expect(signIns).toHaveLength(1);
    expect(signIns[0]).toMatchObject({ readSync: true, expiresAt: Date.now() + (remember ? month : 4 * hour) });
    expect("posting" in signIns[0]).toBe(posting);
    expect(JSON.stringify(signIns)).not.toContain(mac.read_sync_id);
    // A remembered choice here must never approve another app request quietly.
    expect(await member.query(authorize, { ...syncAuth, ...more, desktopReadSync: false, desktopPosting: false, desktopRenewal: false }))
      .toMatchObject({ already_approved: false });
    if (!remember) {
      expect(await t.run(ctx => ctx.db.query("connectedAppDesktopRefreshTokens").collect())).toEqual([]);
      return;
    }
    advance(4 * hour);
    expect(await (await refresh(mac.refresh_token)).json()).toMatchObject({
      read_sync_id: mac.read_sync_id, scope: mac.scope, refresh_expires_in: (month - 4 * hour) / 1000,
      ...(posting ? { posting_id: mac.posting_id } : {}),
    });
  },
);

test("an approval without read sync never gains it, at exchange, renewal or beside a newer sign-in", async () => {
  const { member, auth, desktopAuth, syncAuth, oauth, grant, refresh, advance, sync, mark, general, say } = await syncingMac();
  const macs = [];
  for (const old of [desktopAuth, auth]) {
    const { code } = await member.mutation(consent, old);
    const mac = await (await oauth({ ...grant(code), desktop_read_sync: "1", read_sync_id: crypto.randomUUID() })).json();
    expect(mac.member_token).toBeTruthy();
    expect(mac).not.toHaveProperty("read_sync_id");
    macs.push(mac);
  }
  const newer = await sync();
  advance(4 * hour);
  await say();
  for (const mac of macs) {
    expect((await refresh(mac.refresh_token, { desktop_read_sync: "1" })).status).toBe(400);
    const next = await (await refresh(mac.refresh_token)).json();
    expect(next).not.toHaveProperty("read_sync_id");
    const response = await mark(next.member_token, { through_at_ms: Date.now(), channel_id: general, read_sync_id: newer.read_sync_id });
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: { code: "insufficient_scope" } });
  }
  for (const bad of [{ ...syncAuth, scope: postingScopes }, { ...syncAuth, redirectUri: origin + "/" },
    { ...syncAuth, scope: read + " guide:chat" }]) {
    expect(await member.query(authorize, bad)).toMatchObject({ ok: false, error: "invalid_scope" });
    await expect(member.mutation(consent, bad)).rejects.toThrow("oauth_invalid_scope");
  }
});

test.each([false, true])("read sync consent is bound to the approving seat (remember %s)", async remember => {
  const { member, syncAuth, oauth, grant, t, membershipId, sync, mark, general, say } = await syncingMac();
  const mac = await sync({ desktopRenewal: remember });
  const { code } = await member.mutation(consent, { ...syncAuth, desktopRenewal: remember });
  await t.run(ctx => ctx.db.patch(membershipId, { activationSequence: 2 }));
  expect((await oauth(grant(code))).status).toBe(400);
  await say();
  const body = { through_at_ms: Date.now(), channel_id: general, read_sync_id: mac.read_sync_id };
  expect((await mark(mac.member_token, body)).status).toBe(401);
  await t.run(ctx => ctx.db.patch(membershipId, { activationSequence: 0.5 }));
  await expect(member.mutation(consent, syncAuth)).rejects.toThrow("oauth_member_access_denied");
});

test("a read-only Mac with read sync moves one channel forward, and can write nothing else", async () => {
  const { sync, mark, write, say, general, readChannels, cursors, advance } = await syncingMac();
  const mac = await sync();
  const token = mac.member_token;
  const first = Date.now();
  const root = await say();
  advance(1000);
  await say();
  const latest = Date.now();
  const body = { through_at_ms: first, channel_id: general, read_sync_id: mac.read_sync_id };
  const malformed = [{}, { through_at_ms: first }, { ...body, through_at_ms: undefined }, { ...body, channel_id: undefined },
    { ...body, read_sync_id: undefined }, { ...body, through_at_ms: 0 }, { ...body, through_at_ms: 1.5 }, { ...body, through_at_ms: "1" },
    { ...body, channel_id: "" }, { ...body, read_sync_id: "yes" }, { ...body, posting_id: mac.read_sync_id }];
  for (const [index, bad] of malformed.entries()) {
    // The two ordinary shapes are valid requests this approval doesn't cover.
    expect((await mark(token, bad)).status, JSON.stringify(bad)).toBe(index < 2 ? 403 : 400);
  }
  const wrong = await mark(token, { ...body, read_sync_id: crypto.randomUUID() });
  expect(wrong.status).toBe(403);
  expect(await wrong.json()).toMatchObject({ error: { code: "read_sync_approval_changed" } });
  expect((await mark(token, { ...body, channel_id: "another-channel" })).status).toBe(404);
  const post = { text: "No", channel_id: general, posting_id: mac.read_sync_id };
  for (const [path, data] of [["channels/general/threads", post], [`threads/${root}/replies`, post],
    ["reactions", { target_type: "root", target_id: root, emoji: "👍", on: true }], ["lessons/any/progress", { done: true }],
    ["pods/any/request_join", {}], ["guide/turns", { text: "Hi" }]] as const) {
    expect((await write(token, data, "other", path)).status, path).toBe(403);
  }
  expect(await cursors()).toEqual([]);

  const result = async (response: Promise<Response>) => { const r = await response; expect(r.status).toBe(200); return r.json(); };
  expect(await result(mark(token, body, "one"))).toEqual({ advanced: true, seen_through_at_ms: first });
  expect((await readChannels(token)).items[0]).toMatchObject({ unread: true, can_post: false,
    attention: { seen_through_at_ms: first, latest_from_others_at_ms: latest } });
  expect(await result(mark(token, { ...body, through_at_ms: Number.MAX_SAFE_INTEGER }))).toEqual({ advanced: true, seen_through_at_ms: latest });
  expect(await result(mark(token, body))).toEqual({ advanced: false, seen_through_at_ms: latest });
  // A retry reports its own outcome and never moves the position back.
  expect(await result(mark(token, body, "one"))).toEqual({ advanced: true, seen_through_at_ms: first });
  expect((await mark(token, { ...body, through_at_ms: latest }, "one")).status).toBe(409);
  expect((await readChannels(token)).items[0]).toMatchObject({ unread: false, attention: { seen_through_at_ms: latest } });
  expect(await cursors()).toHaveLength(1);
});

test("a replayed mark needs the same approval and channel, and ends with the sign-in", async () => {
  const { t, member, communityId, sync, mark, say, general, advance, refresh, cursors } = await syncingMac();
  const mac = await sync();
  await say();
  const body = { through_at_ms: Date.now(), channel_id: general, read_sync_id: mac.read_sync_id };
  expect((await mark(mac.member_token, body, "kept")).status).toBe(200);
  const other = await sync();
  expect((await mark(other.member_token, body, "kept")).status).toBe(403);
  advance(4 * hour);
  expect((await mark(mac.member_token, body, "kept")).status).toBe(401);
  const next = await (await refresh(mac.refresh_token)).json();
  expect(await (await mark(next.member_token, body, "kept")).json()).toEqual({ advanced: true, seen_through_at_ms: body.through_at_ms });
  // The same address now names a different room.
  const old = await t.run(ctx => ctx.db.insert("communityChannels", { communityId, slug: "crew", name: "Crew", position: 1,
    accessMode: "all_members", status: "active", postingPolicy: "members", createdAt: 1, updatedAt: 1 }));
  await say({ channelId: old });
  const crew = { ...body, through_at_ms: Date.now(), channel_id: old };
  expect((await mark(next.member_token, crew, "crew", "crew")).status).toBe(200);
  await t.run(async ctx => {
    await ctx.db.patch(old, { slug: "old-crew" });
    await ctx.db.insert("communityChannels", { communityId, slug: "crew", name: "Crew", position: 2,
      accessMode: "all_members", status: "active", postingPolicy: "members", createdAt: 1, updatedAt: 1 });
  });
  for (const key of ["crew", "again"]) expect((await mark(next.member_token, crew, key, "crew")).status).toBe(404);
  const before = await cursors();
  const row = (await member.query(list, {})).signIns.find(item => item.expiresAt === mac.refresh_expires_in * 1000 + body.through_at_ms);
  await member.mutation(stop, { sessionId: row!.id });
  expect((await mark(next.member_token, body, "kept")).status).toBe(401);
  expect(await cursors()).toEqual(before);
});

test("an ordinary app keeps its own mark_read and channel shape, without the desktop fields", async () => {
  const { t, app, mint, member, say, general } = await syncingMac();
  const headers = { authorization: "Bearer " + app.secret, "x-polynet-member-token": await mint(member, app, postingScopes) };
  await say();
  const mark = (body: object, key: string) => t.fetch("/apps/v1/member/channels/general/mark_read", { method: "POST",
    headers: { ...headers, "content-type": "application/json", "idempotency-key": key }, body: JSON.stringify(body) });
  const { items } = await (await t.fetch("/apps/v1/member/channels", { headers })).json();
  expect(items[0]).toMatchObject({ unread: true });
  expect(items[0]).not.toHaveProperty("attention");
  const body = { through_at_ms: Date.now(), channel_id: general, read_sync_id: crypto.randomUUID() };
  expect((await mark(body, "desktop")).status).toBe(400);
  expect(await (await mark({}, "ordinary")).json()).toEqual({ advanced: true, seen_through_at_ms: Date.now() });
});

test.each(["four hours", "thirty days", "posting"])("an existing %s approval sees who tagged it, by reference only", async kind => {
  const { t, owner, member, begin, signIn, readChannels, communityId, general, userId, ownerId, say, advance, mark } = await syncingMac();
  vi.stubEnv("ARX_AUTH_BRIDGE_SECRET", "edge-secret");
  const mac = kind === "posting" ? await signIn() : await begin(member, kind === "thirty days");
  const compose = (subject: typeof owner, args: object) => subject.mutation(api.communityInteractions.createCommunityInteractionComposerMessage,
    { communityId, channelId: general, idempotencyKey: crypto.randomUUID(), ...args } as any);
  const start = Date.now();
  const mine = (await compose(member, { text: "My question" })).interaction.root_id;
  advance(1000);
  const named = (await compose(owner, { text: "@member secret plan", mentions: [{ userId }] })).interaction.root_id;
  advance(1000);
  const answer = (await compose(owner, { rootId: mine, text: "An answer" })).interaction;
  advance(1000);
  const all = (await compose(owner, { text: "@everybody hello", mentions: [{ roleKey: "everybody" }] })).interaction.root_id;
  const broadcast = await t.run(ctx => ctx.db.query("communityMentionBroadcasts").first());
  await t.mutation(internal.communityMentionBroadcasts.processQueuedCommunityMentionBroadcastsInternal,
    { broadcastId: broadcast!._id, nowMs: Date.now() });
  const page = await readChannels(mac.member_token);
  const id = expect.any(String);
  expect(page.items[0].attention).toEqual({ seen_through_at_ms: 0, latest_from_others_at_ms: start + 3000, mentions: [
    { id, root_id: all, reply_id: null, created_at_ms: start + 3000, everybody: true, reply: false },
    { id, root_id: mine, reply_id: answer.reply_id, created_at_ms: start + 2000, everybody: false, reply: true },
    { id, root_id: named, reply_id: null, created_at_ms: start + 1000, everybody: false, reply: false },
  ] });
  for (const hidden of ["secret plan", "An answer", userId, ownerId]) expect(JSON.stringify(page)).not.toContain(hidden);
  const headers = { origin, authorization: "Bearer " + mac.member_token, "x-arx-auth-bridge-secret": "edge-secret" };
  expect(await (await t.fetch("/apps/v1/member/channels", { headers })).json()).toEqual(page);
  // Studio's read position is the same one.
  await member.mutation(api.communityAttention.acknowledgeCommunityChatRead, { communityId, channelId: general, throughAtMs: start + 2000 });
  expect((await readChannels(mac.member_token)).items[0].attention).toMatchObject({ seen_through_at_ms: start + 2000, mentions: [{ root_id: all }] });
  await say({ actorUserId: userId, createdAt: start + 4000 });
  expect((await readChannels(mac.member_token)).items[0]).toMatchObject({ latest_activity_at_ms: start + 4000,
    attention: { latest_from_others_at_ms: start + 3000 } });
  expect((await mark(mac.member_token, { through_at_ms: 1 })).status).toBe(403);
});

test("marking a room read on the Mac clears its tags in Studio too", async () => {
  const { member, communityId, sync, mark, say, tag, general, readChannels } = await syncingMac();
  const mac = await sync();
  await tag({ rootId: await say() });
  const home = async () => (await member.query(api.communityAttention.listMyHomeTags, { communityId })).lines.length;
  expect(await home()).toBe(1);
  expect((await readChannels(mac.member_token)).items[0].attention.mentions).toHaveLength(1);
  await mark(mac.member_token, { through_at_ms: Date.now(), channel_id: general, read_sync_id: mac.read_sync_id });
  expect(await home()).toBe(0);
  expect((await readChannels(mac.member_token)).items[0]).toMatchObject({ unread: false, attention: { mentions: [] } });
});

test("tags the Mac may not see are left out: taken down, moved, suppressed, your own, or someone else's", async () => {
  const { t, communityId, ownerId, userId, begin, readChannels, say, tag, general } = await syncingMac();
  const mac = await begin();
  const other = await t.run(ctx => ctx.db.insert("communityChannels", { communityId, slug: "crew", name: "Crew", position: 1,
    accessMode: "all_members", status: "active", postingPolicy: "members", createdAt: 1, updatedAt: 1 }));
  const reply = (rootId: string, more: object = {}) => t.run(ctx => ctx.db.insert("communityInteractionReplies", {
    communityId, channelId: general, rootId, seq: 1, idempotencyKey: crypto.randomUUID(), actorType: "human", actorUserId: ownerId, status: "live", visibilityScope: "community",
    contentSummary: "Words", reactionSummary: [], createdAt: Date.now(), updatedAt: Date.now(), ...more,
  } as any));
  const live = await say();
  const hidden = await say({ status: "hidden" });
  const moved = await say({ channelId: other });
  const cases: Record<string, object> = {
    hidden: { rootId: hidden }, deleted: { rootId: await say({ status: "deleted" }) }, staff: { rootId: await say({ visibilityScope: "admin" }) },
    moved: { rootId: moved }, "under a hidden post": { replyId: await reply(hidden) }, "under a moved post": { replyId: await reply(moved) },
    "hidden reply": { replyId: await reply(live, { status: "hidden" }) }, mismatched: { rootId: live, replyId: await reply(moved) },
    suppressed: { rootId: live, notifyState: "suppressed" }, own: { rootId: await say({ actorUserId: userId }) },
    "someone else": { rootId: live, mentionedUserId: ownerId }, "without a post": {},
  };
  const found = async () => (await readChannels(mac.member_token)).items.flatMap((item: any) => item.attention.mentions);
  for (const [name, fields] of Object.entries(cases)) {
    const id = await tag(fields);
    expect(await found(), name).toEqual([]);
    await t.run(ctx => ctx.db.delete(id));
  }
  // A tag from before channels existed still belongs to General.
  const legacy = await say({ channelId: undefined });
  for (const notifyState of ["pending", "sent", "read"]) await tag({ channelId: undefined, rootId: legacy, notifyState });
  expect((await found()).map((item: any) => item.root_id)).toEqual([legacy, legacy, legacy]);
});

test("a pod's tags need a seat in it, even for the owner, and one busy room stays bounded", async () => {
  const { t, communityId, owner, ownerId, userId, membershipId, begin, say, tag, advance, general } = await syncingMac();
  const { pod, seat } = await t.run(async ctx => {
    const pod = await ctx.db.insert("communityChannels", { communityId, slug: "pod", name: "Pod", position: 1, accessMode: "restricted",
      status: "active", postingPolicy: "members", createdAt: 1, updatedAt: 1 });
    const seat = await ctx.db.insert("communityChannelParticipants", { communityId, channelId: pod, principalKey: "user:" + userId, membershipId,
      membershipActivationSequence: 1, status: "active", createdByUserId: ownerId, createdAt: 1, updatedAt: 1 });
    return { pod, seat };
  });
  const rootId = await say({ channelId: pod });
  const byMember = await say({ channelId: pod, actorUserId: userId });
  await tag({ channelId: pod, rootId });
  await tag({ channelId: pod, rootId: byMember, mentionedUserId: ownerId });
  const pods = async (token: string) => (await (await t.fetch("/apps/v1/member/channels?section=private", {
    headers: { origin, authorization: "Bearer " + token } })).json()).items;
  const mac = await begin();
  expect(await pods(mac.member_token)).toMatchObject([{ id: pod, attention: { mentions: [{ root_id: rootId }] } }]);
  expect(await pods((await begin(owner)).member_token)).toEqual([]);
  await t.run(ctx => ctx.db.patch(seat, { status: "revoked" }));
  expect(await pods(mac.member_token)).toEqual([]);

  const times: number[] = [];
  for (let i = 0; i < 18; i++) {
    advance(10);
    times.push(Date.now());
    await tag({ rootId: await say(), notifyState: ["pending", "sent", "read"][i % 3] });
  }
  const shared = await (await t.fetch("/apps/v1/member/channels", { headers: { origin, authorization: "Bearer " + mac.member_token } })).json();
  const room = shared.items.find((item: any) => item.id === general);
  expect(room.attention.mentions.map((item: any) => item.created_at_ms)).toEqual(times.reverse().slice(0, 10));
});
