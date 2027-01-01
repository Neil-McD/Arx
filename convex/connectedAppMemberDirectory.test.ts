// Members, profiles and first messages in PolyNet for Mac, end to end: every
// request goes through the real web edge into the real Convex routes, as the
// Mac's do. Synthetic people only.
import { afterEach, expect, test, vi } from "vitest";
import { fixture, read } from "../tests/connectedAppMemberTestHelper";
import { handleEdgeRequest } from "../workers/polynet-edge/src/index";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { pairwiseMemberId } from "./connectedAppMemberAccess";
import { pkceS256Challenge } from "./connectedApps";

const hour = 3600_000;
const origin = "http://127.0.0.1:47615";
const redirectUri = origin + "/connected";
const verifier = "v".repeat(43);
const secret = "synthetic-edge-secret";
const site = "https://synthetic.convex.site";
const consent = api.connectedApps.approveConnectedAppAuthorization;
const authorize = api.connectedApps.getConnectedAppAuthorizeContext;

afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

async function world() {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.stubEnv("ARX_AUTH_BRIDGE_SECRET", secret);
  const f = await fixture();
  const { t, communityId, owner, member } = f;
  // Node, unlike Workers, needs `duplex` to pass a request body on as a stream.
  vi.stubGlobal("fetch", (input: string, init: RequestInit) => t.fetch(input.slice(site.length), { ...init, duplex: "half" } as RequestInit));
  const join = (handle: string, seat: object = {}, user: object = {}) => t.run(async ctx => {
    const now = Date.now(), times = { createdAt: now, updatedAt: now };
    const found = await ctx.db.query("users").withIndex("by_authSubject", q => q.eq("authSubject", handle)).unique();
    const userId = found?._id ?? await ctx.db.insert("users", { authSubject: handle, handle, normalizedHandle: handle, displayName: handle, ...times, ...user });
    const membershipId = await ctx.db.insert("communityMemberships", { communityId, userId, role: "member", accessSource: "free_grant",
      state: "active", activationSequence: 1, activatedAt: now, ...times, ...seat });
    return { userId, membershipId };
  });
  const visitor = await join("visitor", { role: "moderator" });
  const fact = (userId: Id<"users">, kind: "goal" | "skill", body: string, consentState: "approved" | "pending" | "agent_internal" = "approved",
    where: Id<"communities"> | undefined = communityId) => t.run(ctx => ctx.db.insert("memberFacts", { userId, communityId: where, kind, body, consentState,
      provenance: "stated_interview", confidence: 1, evidenceRefs: [], stalenessScore: 0, createdByActorType: "member", version: 1, createdAt: 1, updatedAt: 1 }));
  const mac = await owner.mutation(api.connectedApps.registerPublicConnectedApp, {
    communityId, origin, name: "PolyNet for Mac", redirectPaths: ["/connected", "/"],
  });
  const auth = { clientId: mac.client_id, redirectUri, codeChallenge: await pkceS256Challenge(verifier), codeChallengeMethod: "S256",
    scope: read, desktopRenewal: true, desktopMembers: true };
  const call = (path: string, init: { token?: string; body?: object; key?: string; method?: string; origin?: string } = {}) =>
    handleEdgeRequest(new Request("https://www.polynet.ai/apps/v1/" + path, {
      method: init.method ?? (init.body ? "POST" : "GET"), headers: { origin: init.origin ?? origin,
        ...(init.body ? { "content-type": "application/json", "idempotency-key": init.key ?? crypto.randomUUID() } : {}),
        ...(init.token ? { authorization: "Bearer " + init.token } : {}) },
      ...(init.body ? { body: JSON.stringify(init.body) } : {}),
    }), { VITE_CONVEX_SITE_URL: site, ARX_AUTH_BRIDGE_SECRET: secret });
  const redeem = (code: string) => call("oauth/token", { body: { grant_type: "authorization_code", client_id: mac.client_id,
    redirect_uri: redirectUri, code, code_verifier: verifier } });
  const connect = async (subject = member, more: object = {}) =>
    ok(await redeem((await subject.mutation(consent, { ...auth, ...more })).code));
  const refresh = (refresh_token: string) => call("oauth/token", { body: { grant_type: "refresh_token", client_id: mac.client_id, refresh_token } });
  const inbox = async (subject = member, start = true) => {
    const { code } = await subject.mutation(api.macInbox.approveMacInbox,
      { codeChallenge: auth.codeChallenge, remember: true, ...(start ? { start } : {}) });
    return ok(await call("inbox/token", { body: { grant_type: "authorization_code", client_id: "polynet-mac-inbox",
      redirect_uri: redirectUri, code, code_verifier: verifier } }));
  };
  const members = async (token: string, limit = 50) => {
    const pages: any[][] = [];
    let cursor: string | null = null;
    do {
      const page: any = await ok(await call(`member/members?limit=${limit}${cursor ? "&cursor=" + encodeURIComponent(cursor) : ""}`, { token }));
      expect(page.has_more).toBe(page.next_cursor !== null);
      expect(page.items.length).toBeLessThanOrEqual(limit);
      pages.push(page.items);
      cursor = page.next_cursor;
    } while (cursor);
    return { pages, items: pages.flat() };
  };
  const named = async (token: string, name: string) => (await members(token)).items.find(item => item.name === name);
  const profile = (token: string, id: string) => call("member/members/" + id, { token });
  const who = (community: any, person: any) => ({ directory_id: community.directory_id, member_id: person.member_id, user_id: person.user_id });
  const contact = (token: string, body: object) => call("inbox/contact", { token, body });
  const start = (signed: any, person: object, text: string, id: string = crypto.randomUUID()) => call("inbox/start", { token: signed.access_token, key: id,
    body: { ...person, text, approval_id: signed.approval_id, client_message_id: id } });
  const messages = () => t.run(async ctx => ({
    conversations: await ctx.db.query("dmConversations").collect(), participants: await ctx.db.query("dmParticipants").collect(),
    messages: await ctx.db.query("dmMessages").collect(), counters: await ctx.db.query("dmRateCounters").collect(),
    emails: (await ctx.db.system.query("_scheduled_functions").collect()).filter(job => job.name.includes("maybeNotifyRecipient")).length,
  }));
  const advance = (ms: number) => vi.setSystemTime(Date.now() + ms);
  return { ...f, mac, auth, join, seat: visitor, fact, call, redeem, connect, refresh, inbox, members, named, profile, who, contact, start, messages, advance };
}

async function ok(response: Response, status = 200) {
  const body = await response.json();
  expect([response.status, body.error]).toEqual([status, undefined]);
  return body;
}
async function refused(response: Response, status: number, code: string) {
  const body = await response.json();
  expect([response.status, body.error.code]).toEqual([status, code]);
}

test.each([[true, true], [true, false], [false, true], [false, false]])(
  "a Members approval carries one stable directory ID (30 days %s, read sync %s)", async (remember, readSync) => {
    const { t, member, auth, connect, refresh, members, advance, call } = await world();
    const config = await ok(await call("public/config?community=club"));
    expect(config.desktop_members).toBe(true);
    expect(await member.query(authorize, auth)).toMatchObject({ ok: true, already_approved: false, scopes: [read] });
    for (const posting of [false, true]) {
      const mac = await connect(member, { desktopRenewal: remember, desktopReadSync: readSync,
        ...(posting ? { desktopPosting: true, scope: "member:read member:write" } : {}) });
      expect(mac).toMatchObject({ directory_id: expect.any(String), community: { slug: "club" }, expires_in: 14400 });
      // Declining read sync stays declined.
      expect(["read_sync_id" in mac, "posting_id" in mac, "refresh_token" in mac]).toEqual([readSync, posting, remember]);
      const session = (await t.run(ctx => ctx.db.query("connectedAppMemberSessions").order("desc").first()))!;
      expect(mac.directory_id).toBe(session._id);
      expect((await members(mac.member_token)).items).toHaveLength(3);
      if (!remember) continue;
      expect((await member.query(api.connectedApps.listMyDesktopSignIns, {})).signIns[0]).toMatchObject({ id: mac.directory_id, members: true });
      advance(4 * hour);
      const next = await ok(await refresh(mac.refresh_token));
      expect(next.directory_id).toBe(mac.directory_id);
      expect((await members(next.member_token)).items).toHaveLength(3);
    }
  });

test("earlier approvals, other apps and other clients never see the directory", async () => {
  const { t, owner, member, app, mint, communityId, auth, connect, refresh, call, advance } = await world();
  const old = [];
  for (const more of [{}, { desktopReadSync: true }, { desktopPosting: true, scope: "member:read member:write" }]) {
    const mac = await connect(member, { ...more, desktopMembers: false });
    expect(mac).not.toHaveProperty("directory_id");
    old.push(mac);
  }
  const newer = await connect();
  advance(4 * hour);
  for (const mac of old) {
    const next = await ok(await refresh(mac.refresh_token));
    expect(next).not.toHaveProperty("directory_id");
    for (const path of ["members", "members/owner"]) await refused(await call("member/" + path, { token: next.member_token }), 403, "insufficient_scope");
    await ok(await call("member/channels", { token: next.member_token }));
  }
  expect(newer.directory_id).toBeTruthy();
  const headers = { authorization: "Bearer " + app.secret, "x-polynet-member-token": await mint() };
  for (const sent of [headers, { ...headers, "x-arx-auth-bridge-secret": secret }]) {
    expect((await t.fetch("/apps/v1/member/members", { headers: sent })).status).toBe(403);
  }
  const site = await owner.mutation(api.connectedApps.registerPublicConnectedApp, {
    communityId, origin: "https://app.example.com", name: "Site", redirectPaths: ["/connected"] });
  const clients = [{ clientId: app.app_id, redirectUri: "https://example.com/callback" }, { redirectUri: origin + "/" }, { scope: read + " guide:chat" },
    { scope: "member:read member:write" }, { clientId: site.client_id, redirectUri: site.redirect_urls[0] }];
  for (const more of clients) {
    const request = { ...auth, desktopRenewal: false, ...more };
    expect(await member.query(authorize, request)).toEqual({ ok: false, error: "invalid_scope" });
    await expect(member.mutation(consent, request)).rejects.toThrow("oauth_invalid_scope");
  }
});

test("a Members approval is bound to its seat and ends with the sign-in", async () => {
  const { t, member, membershipId, auth, redeem, connect, call } = await world();
  const mac = await connect(member, { desktopRenewal: false });
  const { code } = await member.mutation(consent, { ...auth, desktopRenewal: false });
  const activation = (activationSequence: number) => t.run(ctx => ctx.db.patch(membershipId, { activationSequence }));
  await activation(2);
  expect((await redeem(code)).status).toBe(400);
  await refused(await call("member/members", { token: mac.member_token }), 401, "member_session_invalid");
  await activation(0.5);
  await expect(member.mutation(consent, auth)).rejects.toThrow("oauth_member_access_denied");
  await activation(1);
  await ok(await call("member/members", { token: mac.member_token }));
  await member.mutation(api.connectedApps.revokeMyDesktopSignIn, { sessionId: mac.directory_id });
  await refused(await call("member/members", { token: mac.member_token }), 401, "member_session_invalid");
});

test("the directory pages everyone listed once, owner first, across empty pages and without private data", async () => {
  const { t, owner, ownerId, userId, communityId, join, fact, connect, members, call, mac, advance, seat } = await world();
  // The owner also holds a seat, and is still listed once, as the owner.
  await join("owner", { role: "admin" });
  const held = await join("held", { state: "payment_hold" });
  for (let i = 0; i < 6; i++) await join("gone" + i, { state: i % 2 ? "left" : "removed" });
  const returned = await join("returned", { state: "left" });
  advance(1000);
  const now = Date.now();
  const again = await t.run(async ctx => {
    const { _id, _creationTime, ...row } = (await ctx.db.get(returned.membershipId))!;
    return ctx.db.insert("communityMemberships", { ...row, state: "active", createdAt: now });
  });
  // An older active row does not speak for someone who has since left.
  const lapsed = await join("lapsed", { createdAt: now - 500 });
  await t.run(async ctx => {
    const { _id, _creationTime, ...row } = (await ctx.db.get(lapsed.membershipId))!;
    await ctx.db.insert("communityMemberships", { ...row, state: "left", createdAt: now });
  });
  const barred = await join("barred");
  await t.run(async ctx => {
    const block = { communityId, userId: barred.userId, createdByUserId: ownerId, createdAt: 1, updatedAt: 1 };
    await ctx.db.insert("communityBlocks", { ...block, liftedAt: 2 });
    await ctx.db.insert("communityBlocks", block);
  });
  await join("nameless", { role: "admin" }, { displayName: "private@example.com", avatarUrl: "javascript:alert(1)" });
  await fact(held.userId, "goal", "Opening a bakery");
  await fact(held.userId, "skill", "Unapproved guess", "pending");
  await t.run(ctx => ctx.db.insert("communityPresence", { communityId, userId: held.userId, lastSeenAt: now, activeUntil: now + 60_000, createdAt: now, updatedAt: now }));

  const { member_token: token } = await connect();
  const all = await members(token);
  const id = expect.stringMatching(/^pusr_[a-f0-9]{32}$/);
  const shape = { user_id: id, you: false, working_on: null, here_now: false, avatar_url: null, avatar_focus_x: 0.5, avatar_focus_y: 0.5, avatar_zoom: 1 };
  expect(all.items[0]).toEqual({ ...shape, member_id: "owner", name: "owner", role: "owner" });
  const byName = Object.fromEntries(all.items.map(item => [item.name, item]));
  expect(Object.keys(byName).sort()).toEqual(["Member", "held", "member", "owner", "returned", "visitor"]);
  expect(byName.held).toEqual({ ...shape, member_id: held.membershipId, name: "held", role: "member", working_on: "Opening a bakery", here_now: true });
  expect(byName.returned.member_id).toBe(again);
  expect(byName.member).toMatchObject({ you: true, role: "member", user_id: await pairwiseMemberId(mac.client_id, userId) });
  expect(byName.visitor).toMatchObject({ role: "moderator", member_id: seat.membershipId });
  expect(byName.Member).toMatchObject({ role: "admin", avatar_url: null });
  expect(JSON.stringify(all)).not.toMatch(/@example\.com|Unapproved|payment|javascript/);
  for (const internalId of [ownerId, userId, held.userId]) expect(JSON.stringify(all)).not.toContain(internalId);
  for (const limit of [1, 2, 3]) {
    const paged = await members(token, limit);
    expect(paged.items, String(limit)).toEqual(all.items);
  }
  expect((await members(token, 1)).pages.some(page => page.length === 0)).toBe(true);

  const { next_cursor: cursor } = await ok(await call("member/members?limit=2", { token }));
  const next = "member/members?cursor=" + encodeURIComponent(cursor);
  for (const query of ["limit=0", "limit=51", "limit=2&limit=2", "q=held"]) await refused(await call("member/members?" + query, { token }), 400, "invalid_request");
  for (const bad of [cursor + "a", "x.y"]) await refused(await call("member/members?cursor=" + bad, { token }), 400, "invalid_cursor");
  const other = await connect(owner);
  await refused(await call(next, { token: other.member_token }), 400, "invalid_cursor");
  // A list begun under one owner cannot continue under another.
  await t.run(ctx => ctx.db.patch(communityId, { ownerId: held.userId }));
  await refused(await call(next, { token }), 400, "invalid_cursor");
  const moved = (await members(token)).items;
  expect(moved.map(item => [item.name, item.role]).slice(0, 1)).toEqual([["held", "owner"]]);
  expect(moved.filter(item => item.name === "held")).toHaveLength(1);
  expect(moved.find(item => item.name === "owner")).toMatchObject({ role: "admin" });
});

test("a long run of people who left gives short pages, never a missing member", async () => {
  const { t, communityId, join, connect, members } = await world();
  const { userId } = await join("first-gone", { state: "left" });
  await t.run(async ctx => {
    for (let i = 0; i < 1100; i++) await ctx.db.insert("communityMemberships", { communityId, userId, role: "member", state: "left", createdAt: Date.now(), updatedAt: 1 });
  });
  await join("latest", { createdAt: Date.now() + 1 });
  const { pages, items } = await members((await connect()).member_token);
  expect(pages.length).toBeGreaterThan(2);
  expect(items.map(item => item.name)).toEqual(["owner", "member", "visitor", "latest"]);
});

test("a profile adds only what the person shared, and is checked again each time", async () => {
  const { t, owner, member, userId, communityId, join, fact, connect, named, profile, seat } = await world();
  const ana = await join("ana", {}, { email: "ana@example.com" });
  await t.run(async ctx => {
    await ctx.db.insert("userProfileDetails", { userId: ana.userId, displayName: "Ana", bio: " Bakes bread. ",
      socialLinks: { youtube: "youtube.com/@ana", x: "https://evil.example/ana" }, avatarUrl: "https://cdn.example.com/a.png", createdAt: 1, updatedAt: 1 });
    const { _id, _creationTime, ...club } = (await ctx.db.get(communityId))!;
    const elsewhere = await ctx.db.insert("communities", { ...club, slug: "secret-club", name: "Secret Club" });
    for (const person of [ana.userId, userId]) await ctx.db.insert("communityMemberships", { communityId: elsewhere, userId: person, role: "member",
      accessSource: "free_grant", state: "active", createdAt: 1, updatedAt: 1 });
    await ctx.db.insert("memberFacts", { userId: ana.userId, communityId: elsewhere, kind: "goal", body: "Said elsewhere", consentState: "approved",
      provenance: "stated_interview", confidence: 1, evidenceRefs: [], stalenessScore: 0, createdByActorType: "member", version: 1, createdAt: 1, updatedAt: 1 });
  });
  await fact(ana.userId, "goal", "Opening a bakery");
  await fact(ana.userId, "skill", "Watched by the agent", "agent_internal");
  await fact(userId, "goal", "Find a bakery partner");
  const { member_token: token } = await connect();
  const row = await named(token, "Ana");
  const seen = await ok(await profile(token, ana.membershipId));
  expect(seen).toEqual({ ...row, handle: "ana", bio: "Bakes bread.", links: { youtube: "https://youtube.com/@ana", x: "", instagram: "" },
    facts: [{ kind: "goal", label: "Working on", body: "Opening a bakery" }], in_common: ["Opening a bakery"], can_message: true });
  expect(row).toMatchObject({ working_on: "Opening a bakery", avatar_url: "https://cdn.example.com/a.png" });
  expect(JSON.stringify(seen)).not.toMatch(/ana@example|secret|Secret|elsewhere|agent/);
  expect(await ok(await profile(token, "owner"))).toMatchObject({ member_id: "owner", role: "owner", can_message: true });
  const me = (await named(token, "member"))!.member_id;
  expect(await ok(await profile(token, me))).toMatchObject({ you: true, can_message: false, in_common: [] });

  const messageable = async () => (await ok(await profile(token, ana.membershipId))).can_message;
  await owner.mutation(api.directMessages.blockDirectMessageUser, { targetUserId: "member" });
  expect((await ok(await profile(token, "owner"))).can_message).toBe(false);
  const standing = (state: "active" | "payment_hold" | "left") => t.run(ctx => ctx.db.patch(ana.membershipId, { state }));
  // On hold they are still listed but cannot be written to from here, even though another community is shared.
  await standing("payment_hold");
  expect(await messageable()).toBe(false);
  await standing("left");
  await refused(await profile(token, ana.membershipId), 404, "resource_not_found");
  await standing("active");
  expect(await messageable()).toBe(true);
  const foreign = await t.run(async ctx => (await ctx.db.query("communityMemberships").collect()).find(item => item.communityId !== communityId)!._id);
  const ownSeat = await join("owner");
  for (const id of [foreign, ownSeat.membershipId, ana.userId, "nobody"]) await refused(await profile(token, id), 404, "resource_not_found");
  await t.run(ctx => ctx.db.insert("communityBlocks", { communityId, userId: seat.userId, createdByUserId: userId, createdAt: 1, updatedAt: 1 }));
  await refused(await profile(token, seat.membershipId), 404, "resource_not_found");
  expect(member).toBeTruthy();
});

test("only a new Inbox approval may start conversations, and renewal keeps that as it was", async () => {
  const { member, connect, named, who, inbox, contact, start, call, advance, messages } = await world();
  const community = await connect();
  const person = who(community, await named(community.member_token, "visitor"));
  const replyOnly = await inbox(member, false);
  const full = await inbox();
  expect(replyOnly).not.toHaveProperty("can_start");
  expect(full.can_start).toBe(true);
  expect((await member.query(api.macInbox.listMyMacInboxSignIns, {})).map(row => row.start ?? false).sort()).toEqual([false, true]);
  await refused(await contact(replyOnly.access_token, person), 403, "start_not_allowed");
  await refused(await start(replyOnly, person, "Hello"), 403, "start_not_allowed");
  expect((await messages()).messages).toEqual([]);
  advance(3 * hour);
  const renew = async (refresh_token: string) => ok(await call("inbox/token", { body: { grant_type: "refresh_token", client_id: "polynet-mac-inbox", refresh_token } }));
  expect(await renew(replyOnly.refresh_token)).not.toHaveProperty("can_start");
  const renewed = await renew(full.refresh_token);
  expect(renewed).toMatchObject({ can_start: true, approval_id: full.approval_id });
  await ok(await start(renewed, person, "Hello"), 201);
});

test("contact finds an existing conversation and writes nothing; the first send creates exactly one", async () => {
  const { t, visitor, connect, named, who, inbox, contact, start, call, messages } = await world();
  const community = await connect();
  const signed = await inbox();
  const person = who(community, await named(community.member_token, "visitor"));
  const before = await messages();
  expect(await ok(await contact(signed.access_token, person))).toEqual({ conversation_id: null });
  expect(await messages()).toEqual(before);

  const key = crypto.randomUUID();
  const first = await ok(await start(signed, person, "  Hi there  ", key), 201);
  expect(first).toEqual({ conversation_id: expect.any(String), message: { id: expect.any(String), seq: 1, mine: true, text: "Hi there",
    at_ms: Date.now(), via_ai: false, has_files: false, client_message_id: key } });
  expect(await ok(await start(signed, person, "Hi there", key), 201)).toEqual(first);
  const landed = await messages();
  expect([landed.conversations.length, landed.participants.length, landed.messages.length, landed.emails]).toEqual([1, 2, 1, 1]);
  expect(await ok(await contact(signed.access_token, person))).toEqual({ conversation_id: first.conversation_id });
  expect(await messages()).toEqual(landed);

  // The other person wrote first, or both did: still one conversation.
  const theirs = await connect(visitor), them = await inbox(visitor);
  const me = who(theirs, await named(theirs.member_token, "member"));
  const competing = await Promise.all([start(signed, person, "One"), start(them, me, "Two")]);
  for (const response of competing) expect((await ok(response, 201)).conversation_id).toBe(first.conversation_id);
  expect((await messages()).messages.map(row => row.seq).sort()).toEqual([1, 2, 3]);
  expect((await ok(await call("inbox/conversations", { token: them.access_token }))).items).toMatchObject([{ id: first.conversation_id, last_seq: 3 }]);

  // One the person left is not open to them, until they write again.
  const mine = await t.run(async ctx => {
    const row = (await ctx.db.query("dmParticipants").collect())[0];
    await ctx.db.patch(row._id, { status: "left" });
    return row._id;
  });
  expect(await ok(await contact(signed.access_token, person))).toEqual({ conversation_id: null });
  expect((await ok(await start(signed, person, "Back"), 201)).conversation_id).toBe(first.conversation_id);
  expect((await t.run(ctx => ctx.db.get(mine)))?.status).toBe("active");
});

test("two first sends at once make one conversation, and one message per ID", async () => {
  const { connect, named, who, inbox, start, messages } = await world();
  const community = await connect();
  const signed = await inbox();
  const person = who(community, await named(community.member_token, "visitor"));
  const key = crypto.randomUUID();
  const results = await Promise.all([start(signed, person, "Same", key), start(signed, person, "Same", key), start(signed, person, "Other")]);
  const bodies = await Promise.all(results.map(response => ok(response, 201)));
  expect(new Set(bodies.map(body => body.conversation_id)).size).toBe(1);
  expect(bodies[0]).toEqual(bodies[1]);
  const after = await messages();
  expect([after.conversations.length, after.messages.length, after.emails]).toEqual([1, 2, 2]);
});

test("the directory sign-in must be this person's, standing, and disclosed; the person must still match", async () => {
  const { t, owner, member, visitor, communityId, seat, mac, connect, named, who, inbox, contact, start, messages, advance, refresh, join } = await world();
  const community = await connect();
  const signed = await inbox();
  const target = await named(community.member_token, "visitor");
  const person = who(community, target);
  const both = async (body: object, status: number, code: string) => {
    await refused(await contact(signed.access_token, body), status, code);
    await refused(await start(signed, body, "Hello"), status, code);
  };
  const theirs = await connect(visitor);
  const undisclosed = await connect(member, { desktopMembers: false });
  const undisclosedId = await t.run(async ctx => (await ctx.db.query("connectedAppMemberSessions").collect()).find(row => !row.desktopMembers)!._id);
  expect(undisclosed).not.toHaveProperty("directory_id");
  for (const directory_id of [theirs.directory_id, undisclosedId, seat.membershipId, "unknown"]) await both({ ...person, directory_id }, 403, "directory_unavailable");
  const ownerRow = await named(community.member_token, "owner");
  await both({ ...person, member_id: "owner" }, 404, "member_not_found");
  await both({ ...person, user_id: ownerRow.user_id }, 404, "member_not_found");
  await both({ ...person, user_id: await pairwiseMemberId("polynet-mac-inbox", seat.userId) }, 404, "member_not_found");
  await both({ ...person, member_id: "nobody" }, 404, "member_not_found");
  await both(who(community, await named(community.member_token, "member")), 403, "message_not_allowed");

  const standing = (state: "active" | "left" | "payment_hold") => t.run(ctx => ctx.db.patch(seat.membershipId, { state }));
  await standing("left");
  await both(person, 404, "member_not_found");
  await standing("payment_hold");
  await both(person, 403, "message_not_allowed");
  await standing("active");
  for (const [blocker, blocked] of [[visitor, "member"], [member, "visitor"]] as const) {
    await blocker.mutation(api.directMessages.blockDirectMessageUser, { targetUserId: blocked });
    await both(person, 403, "message_not_allowed");
    await blocker.mutation(api.directMessages.unblockDirectMessageUser, { targetUserId: blocked });
  }
  // "owner" saved before ownership moved never reaches the new owner.
  await join("owner");
  await t.run(ctx => ctx.db.patch(communityId, { ownerId: seat.userId }));
  await both(who(community, ownerRow), 404, "member_not_found");
  await both(person, 404, "member_not_found");
  await ok(await contact(signed.access_token, { ...person, member_id: "owner" }));
  await t.run(async ctx => ctx.db.patch(communityId, { ownerId: (await ctx.db.query("users").first())!._id }));

  // The sign-in outlives its four-hour bearer, and ends when it is ended.
  advance(5 * hour);
  const fresh = await inbox();
  expect(await ok(await contact(fresh.access_token, person))).toEqual({ conversation_id: null });
  const next = await ok(await refresh(community.refresh_token));
  expect(next.directory_id).toBe(community.directory_id);
  expect((await messages()).conversations).toEqual([]);
  await member.mutation(api.connectedApps.revokeMyDesktopSignIn, { sessionId: community.directory_id });
  await refused(await contact(fresh.access_token, person), 403, "directory_unavailable");
  await refused(await start(fresh, person, "Hello"), 403, "directory_unavailable");
  const short = await connect(member, { desktopRenewal: false });
  await ok(await contact(fresh.access_token, { ...person, directory_id: short.directory_id }));
  await owner.mutation(api.connectedApps.revokeConnectedApp, { communityId, appId: mac.client_id });
  await refused(await contact(fresh.access_token, { ...person, directory_id: short.directory_id }), 403, "directory_unavailable");
  expect(await messages()).toMatchObject({ conversations: [], messages: [], counters: [], emails: 0 });
});

test("a landed first message is recovered, never repeated, and unsent words need the current approval", async () => {
  const { member, visitor, connect, named, who, inbox, start, call, messages } = await world();
  const community = await connect();
  const signed = await inbox();
  const person = who(community, await named(community.member_token, "visitor"));
  const host = who(community, await named(community.member_token, "owner"));
  const key = crypto.randomUUID();
  const first = await ok(await start(signed, person, "Hello", key), 201);
  await refused(await start(signed, person, "Other words", key), 409, "idempotency_key_conflict");
  await refused(await start(signed, host, "Hello", key), 409, "idempotency_key_conflict");
  const next = await inbox();
  await refused(await start({ ...next, approval_id: signed.approval_id }, host, "Queued before"), 409, "approval_changed");
  // Neither a block nor the end of the community sign-in hides what was sent.
  await visitor.mutation(api.directMessages.blockDirectMessageUser, { targetUserId: "member" });
  expect(await ok(await start(signed, person, "Hello", key), 201)).toEqual(first);
  await member.mutation(api.connectedApps.revokeMyDesktopSignIn, { sessionId: community.directory_id });
  expect(await ok(await start(next, person, "Hello", key), 201)).toEqual(first);
  await refused(await start(next, { ...person, directory_id: "unknown" }, "Hello", key), 403, "directory_unavailable");
  // A start and a reply share one ID space.
  await refused(await call(`inbox/conversations/${first.conversation_id}/reply`, { token: next.access_token, key,
    body: { text: "Changed", approval_id: next.approval_id, client_message_id: key } }), 409, "idempotency_key_conflict");
  expect((await messages()).messages).toHaveLength(1);
});

test("malformed, blank and too frequent starts are refused without a conversation", async () => {
  const { t, userId, connect, named, who, inbox, contact, start, call, messages } = await world();
  const community = await connect();
  const signed = await inbox();
  const token = signed.access_token;
  const person = who(community, await named(community.member_token, "visitor"));
  await refused(await start(signed, person, "x".repeat(4001)), 400, "message_too_long");
  const id = crypto.randomUUID();
  const body = { ...person, text: "Hi", approval_id: signed.approval_id, client_message_id: id };
  for (const bad of [{ ...body, text: " \n" }, { ...body, text: "broken \ud800" }, { ...body, user_id: "visitor" }, { ...body, member_id: "a/b" },
    { ...body, directory_id: "" }, { ...body, approval_id: "x" }, { ...body, client_message_id: crypto.randomUUID() }, { ...body, attachments: [] }, person]) {
    await refused(await call("inbox/start", { token, body: bad, key: id }), 400, "invalid_request");
  }
  for (const bad of [{ ...person, text: "Hi" }, { ...person, user_id: userId }, {}]) await refused(await contact(token, bad), 400, "invalid_request");
  await refused(await call("inbox/contact", { token, body: person, key: "not-a-uuid" }), 400, "invalid_request");
  await refused(await call("inbox/start", { body, key: id }), 401, "token_required");
  await refused(await call("inbox/start", { token, body, key: id, origin: "https://evil.example" }), 403, "origin_denied");
  for (const path of ["inbox/contact", "inbox/start"]) expect((await call(path, { token })).status).toBe(405);

  const counter = (kind: "message" | "conversation", count: number) => t.run(ctx =>
    ctx.db.insert("dmRateCounters", { userId, kind, windowStartMs: Date.now() - 10_000, count, updatedAt: Date.now() }));
  const row = await counter("conversation", 15);
  const limited = await start(signed, person, "Hi");
  // The limit on new conversations is hourly.
  expect(limited.headers.get("retry-after")).toBe("3590");
  expect((await limited.clone().json()).error.scope).toBe("new_conversations");
  await refused(limited, 429, "rate_limited");
  const counters = await t.run(ctx => ctx.db.query("dmRateCounters").collect());
  expect(counters.map(c => [c.kind, c.count])).toEqual([["conversation", 15]]);
  expect(await messages()).toMatchObject({ conversations: [], participants: [], messages: [], emails: 0 });
  await t.run(async ctx => { await ctx.db.delete(row); for (const c of await ctx.db.query("dmRateCounters").collect()) await ctx.db.delete(c._id); });
  await counter("message", 25);
  const busy = await start(signed, person, "Hi");
  expect(busy.headers.get("retry-after")).toBe("50");
  expect((await busy.clone().json()).error.scope).toBeUndefined();
  await refused(busy, 429, "rate_limited");
  expect(await messages()).toMatchObject({ conversations: [], messages: [] });
  expect(await t.query(internal.macInbox.contactFromMacInboxInternal, { tokenHash: "x", directoryId: "x", memberId: "x", pairwiseUserId: "x" }))
    .toEqual({ error: "invalid_token" });
});
