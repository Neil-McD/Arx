// The native Mac Inbox, end to end: every request goes through the real web
// edge into the real Convex routes, as the Mac's do. Synthetic people only.
import { afterEach, expect, test, vi } from "vitest";
import { fixture, read } from "../tests/connectedAppMemberTestHelper";
import { handleEdgeRequest } from "../workers/polynet-edge/src/index";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { sha256Hex } from "./communityCheckoutBuyer";
import { pkceS256Challenge } from "./connectedApps";

const hour = 3600_000;
const origin = "http://127.0.0.1:47615";
const redirectUri = origin + "/connected";
const clientId = "polynet-mac-inbox";
const verifier = "v".repeat(43);
const secret = "synthetic-edge-secret";
const site = "https://synthetic.convex.site";
const uuid = expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);

afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

async function world() {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.stubEnv("ARX_AUTH_BRIDGE_SECRET", secret);
  const f = await fixture();
  const { t, communityId, ownerId, userId } = f;
  vi.stubGlobal("fetch", (input: string, init: RequestInit) => t.fetch(input.slice(site.length), init));
  const visitorId = await t.run(async ctx => {
    const visitor = (await ctx.db.query("users").withIndex("by_authSubject", q => q.eq("authSubject", "visitor")).unique())!;
    const now = Date.now();
    await ctx.db.insert("communityMemberships", { communityId, userId: visitor._id, role: "member", accessSource: "free_grant",
      state: "active", activationSequence: 1, activatedAt: now, createdAt: now, updatedAt: now });
    return visitor._id;
  });
  const call = (path: string, init: { token?: string; body?: unknown; headers?: Record<string, string>; method?: string } = {}) => {
    const post = init.body !== undefined;
    return handleEdgeRequest(new Request("https://www.polynet.ai/apps/v1/inbox/" + path, {
      method: init.method ?? (post ? "POST" : "GET"),
      headers: {
        origin, ...(post ? { "content-type": "application/json", "idempotency-key": crypto.randomUUID() } : {}),
        ...(init.token ? { authorization: "Bearer " + init.token } : {}), ...init.headers,
      },
      ...(post ? { body: typeof init.body === "string" ? init.body : JSON.stringify(init.body) } : {}),
    }), { VITE_CONVEX_SITE_URL: site, ARX_AUTH_BRIDGE_SECRET: secret });
  };
  const approve = async (subject = f.member, remember = true) => (await subject.mutation(api.macInbox.approveMacInbox,
    { codeChallenge: await pkceS256Challenge(verifier), remember })).code;
  const grant = (code: string) => ({ grant_type: "authorization_code", client_id: clientId, redirect_uri: redirectUri, code, code_verifier: verifier });
  const begin = async (subject = f.member, remember = true) => {
    const response = await call("token", { body: grant(await approve(subject, remember)) });
    expect(response.status).toBe(200);
    return response.json();
  };
  const renew = (refresh_token: string) => call("token", { body: { grant_type: "refresh_token", client_id: clientId, refresh_token } });
  const reply = (token: string, conversation: string, approval_id: string, text: string, id: string = crypto.randomUUID()) =>
    call(`conversations/${conversation}/reply`, { token, body: { text, approval_id, client_message_id: id }, headers: { "idempotency-key": id } });
  // Sent from the web app.
  const send = async (from: typeof f.member, to: string, text: string, clientMessageId?: string) =>
    await from.mutation(api.directMessages.sendDirectMessageToUser, { targetUserId: to, communityId, text, ...(clientMessageId ? { clientMessageId } : {}) });
  const advance = (ms: number) => vi.setSystemTime(Date.now() + ms);
  return { ...f, ownerId, userId, visitorId, call, approve, grant, begin, renew, reply, send, advance };
}

async function refused(response: Response, status: number, code: string) {
  expect([response.status, await response.json()]).toEqual([status, { error: { code } }]);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  response.headers.forEach((_, name) => expect(name).not.toMatch(/^access-control-|^location$/));
}

async function ok(response: Response, status = 200) {
  const body = await response.json();
  expect([response.status, body.error]).toEqual([status, undefined]);
  return body;
}

test("an approval becomes one account session with exactly the agreed fields, and only hashes are stored", async () => {
  const { t, member, userId, begin, call, approve, grant, advance } = await world();
  expect(await member.query(api.macInbox.getMacInboxConsent, {})).toEqual({
    name: "member", email: "member@example.com", email_verified: true, setup_required: false,
  });
  const signed = await begin();
  expect(signed).toEqual({
    token_type: "PolynetInbox", scope: "inbox", access_token: expect.stringMatching(/^pinb_[a-f0-9]{64}$/), expires_in: 14400,
    user: { id: expect.stringMatching(/^[A-Za-z0-9_-]{1,128}$/), name: "member" }, approval_id: uuid,
    refresh_token: expect.stringMatching(/^pirf_[a-f0-9]{64}$/), refresh_expires_in: 2592000,
  });
  expect(signed.user.id).not.toContain(userId);
  const short = await begin(member, false);
  expect(Object.keys(short).sort()).toEqual(["access_token", "approval_id", "expires_in", "scope", "token_type", "user"]);
  expect(short.user).toEqual(signed.user);
  expect(short.approval_id).not.toBe(signed.approval_id);
  const stored = JSON.stringify(await t.run(async ctx => [
    await ctx.db.query("macInboxTokens").collect(), await ctx.db.query("macInboxGrants").collect(), await ctx.db.query("macInboxAuthCodes").collect(),
  ]));
  for (const token of [signed.access_token, signed.refresh_token, short.access_token]) {
    expect(stored).not.toContain(token);
    expect(stored).toContain(await sha256Hex(token));
  }

  const code = await approve();
  await refused(await call("token", { body: { ...grant(code), code_verifier: "w".repeat(43) } }), 400, "invalid_grant");
  await refused(await call("token", { body: { ...grant(code), redirect_uri: origin + "/" } }), 400, "invalid_grant");
  await refused(await call("token", { body: { ...grant(code), client_id: "app_0123456789abcdef0123" } }), 400, "invalid_client");
  await refused(await call("token", { body: { ...grant(code), scope: "inbox" } }), 400, "invalid_request");
  await ok(await call("token", { body: grant(code) }));
  await refused(await call("token", { body: grant(code) }), 400, "invalid_grant");
  const late = await approve();
  advance(5 * 60_000);
  await refused(await call("token", { body: grant(late) }), 400, "invalid_grant");
});

test("the account session and community sign-ins never stand in for each other", async () => {
  const { t, owner, member, communityId, approve, begin, call, mint, app, send } = await world();
  const mac = await owner.mutation(api.connectedApps.registerPublicConnectedApp, {
    communityId, origin, name: "PolyNet for Mac", redirectPaths: ["/connected"],
  });
  const codeChallenge = await pkceS256Challenge(verifier);
  // The general flow does not know this client, and a community app cannot ask for messages.
  expect(await member.query(api.connectedApps.getConnectedAppAuthorizeContext,
    { clientId, redirectUri, codeChallenge, codeChallengeMethod: "S256", scope: read })).toEqual({ ok: false, error: "invalid_client" });
  await expect(member.mutation(api.connectedApps.approveConnectedAppAuthorization,
    { clientId: mac.client_id, redirectUri, codeChallenge, codeChallengeMethod: "S256", scope: "inbox" })).rejects.toThrow("oauth_invalid_scope");
  const general = (body: object) => t.fetch("/apps/v1/oauth/token", { method: "POST", headers: { origin, "content-type": "application/json" },
    body: JSON.stringify({ grant_type: "authorization_code", redirect_uri: redirectUri, code_verifier: verifier, ...body }) });
  expect((await general({ client_id: mac.client_id, code: await approve() })).status).toBe(400);
  expect((await general({ client_id: clientId, code: await approve() })).status).toBe(401);

  const inbox = await begin();
  const community = await mint(member, app);
  await refused(await call("conversations", { token: community }), 401, "invalid_token");
  const memberApi = await t.fetch("/apps/v1/member/me", { headers: { origin, authorization: "Bearer " + inbox.access_token } });
  expect(memberApi.status).toBe(401);

  // A manager can remove every app and the member; the account session and its history stay.
  const { conversation } = await send(member, "owner", "Hello");
  await owner.mutation(api.connectedApps.revokeConnectedApp, { communityId, appId: mac.client_id });
  await owner.mutation(api.connectedApps.revokeConnectedApp, { communityId, appId: app.app_id });
  await t.run(ctx => ctx.db.patch(communityId, { lifecycleStatus: "archived" } as any));
  expect((await ok(await call("conversations", { token: inbox.access_token }))).items).toMatchObject([{ id: conversation.id }]);
  expect(await owner.query(api.macInbox.listMyMacInboxSignIns, {})).toEqual([]);
});

test("renewal keeps the person, approval and final deadline, and a reused renewal ends only that Mac", async () => {
  const { begin, renew, call, advance } = await world();
  const first = await begin();
  const other = await begin();
  const early = await renew(first.refresh_token);
  expect(early.headers.get("retry-after")).toBe("10800");
  await refused(early, 429, "too_early");
  advance(3 * hour);
  const second = await ok(await renew(first.refresh_token));
  expect(second).toMatchObject({ user: first.user, approval_id: first.approval_id, expires_in: 14400, refresh_expires_in: 2592000 - 10800 });
  expect(second.access_token).not.toBe(first.access_token);
  // A request still holding the replaced token renews rather than signing out.
  await refused(await call("conversations", { token: first.access_token }), 401, "expired");
  await ok(await call("conversations", { token: second.access_token }));
  advance(4 * hour);
  await refused(await call("conversations", { token: second.access_token }), 401, "expired");
  const third = await ok(await renew(second.refresh_token));
  await refused(await renew(first.refresh_token), 400, "invalid_grant");
  await refused(await call("conversations", { token: third.access_token }), 401, "revoked");
  await refused(await renew(third.refresh_token), 400, "invalid_grant");
  const kept = await ok(await renew(other.refresh_token));
  advance(30 * 24 * hour - 7 * hour - 60_000);
  const last = await ok(await renew(kept.refresh_token));
  expect([last.expires_in, last.refresh_expires_in]).toEqual([60, 60]);
  advance(60_000);
  await refused(await call("conversations", { token: last.access_token }), 401, "revoked");
  await refused(await renew(last.refresh_token), 400, "invalid_grant");
});

test("the Mac or its owner can end one sign-in, nobody else can, and ended rows are purged", async () => {
  const { t, owner, member, begin, call, advance } = await world();
  const list = () => member.query(api.macInbox.listMyMacInboxSignIns, {});
  const [a, b, c] = [await begin(), await begin(), await begin(member, false)];
  const end = (token: string) => call("revoke", { body: { client_id: clientId, token } });
  expect(await ok(await end(a.refresh_token))).toEqual({ ok: true });
  expect(await ok(await end(a.refresh_token))).toEqual({ ok: true });
  expect(await ok(await end("pinb_" + "0".repeat(64)))).toEqual({ ok: true });
  await refused(await call("conversations", { token: a.access_token }), 401, "revoked");
  await ok(await end(c.access_token));
  const rows = await list();
  expect(rows).toEqual([{ id: expect.any(String), createdAt: expect.any(Number), expiresAt: expect.any(Number) }]);
  await owner.mutation(api.macInbox.revokeMyMacInboxSignIn, { grantId: rows[0].id });
  await ok(await call("conversations", { token: b.access_token }));
  await member.mutation(api.macInbox.revokeMyMacInboxSignIn, { grantId: rows[0].id });
  await refused(await call("conversations", { token: b.access_token }), 401, "revoked");
  expect(await list()).toEqual([]);
  advance(30 * 24 * hour);
  await t.mutation(internal.macInbox.purgeEndedMacInboxInternal, {});
  expect(await t.run(async ctx => [await ctx.db.query("macInboxTokens").collect(), await ctx.db.query("macInboxGrants").collect(),
    await ctx.db.query("macInboxAuthCodes").collect()])).toEqual([[], [], []]);
});

test("the account is checked again on every request, renewal and approval", async () => {
  const { t, userId, member, begin, approve, grant, renew, call, advance } = await world();
  const signed = await begin();
  const code = await approve();
  const verified = (emailVerifiedAt?: number) => t.run(ctx => ctx.db.patch(userId, { emailVerifiedAt }));
  await verified(undefined);
  await refused(await call("conversations", { token: signed.access_token }), 401, "account_unavailable");
  await refused(await call("token", { body: grant(code) }), 400, "invalid_grant");
  await expect(approve()).rejects.toThrow("mac_inbox_verified_email_required");
  await verified(Date.now());
  await ok(await call("conversations", { token: signed.access_token }));
  await t.run(async ctx => { for (const row of await ctx.db.query("legalAcceptances").collect()) if (row.userId === userId) await ctx.db.delete(row._id); });
  await refused(await call("conversations", { token: signed.access_token }), 401, "account_unavailable");
  await expect(approve()).rejects.toThrow("mac_inbox_account_setup_required");
  expect(await member.query(api.macInbox.getMacInboxConsent, {})).toMatchObject({ setup_required: true });
  advance(3 * hour);
  await refused(await renew(signed.refresh_token), 400, "invalid_grant");
  expect(await member.query(api.macInbox.listMyMacInboxSignIns, {})).toEqual([]);
});

test("conversations page past fifty, newest first, with current mute, block, read and preview", async () => {
  const { t, owner, member, visitor, userId, communityId, begin, call, send, advance } = await world();
  await t.run(async ctx => {
    for (let i = 0; i < 55; i++) {
      const at = Date.now() - hour - i * 1000;
      const times = { createdAt: at, updatedAt: at };
      const peer = await ctx.db.insert("users", { authSubject: `peer-${i}`, displayName: i ? `Peer ${i}` : "peer@example.com", ...times });
      const conversationId = await ctx.db.insert("dmConversations", { kind: "direct", canonicalKey: `synthetic-${i}`, createdByUserId: peer,
        createdFromCommunityId: communityId, lastSeq: 0, ...times });
      for (const person of [userId, peer]) await ctx.db.insert("dmParticipants", { conversationId, participantType: "user", userId: person,
        status: "active", lastReadSeq: 0, lastActivityAt: at, ...times });
    }
  });
  const withOwner = (await send(owner, "member", "**Lunch**\non Friday?")).conversation.id;
  advance(1000);
  const withVisitor = (await send(member, "visitor", "You: bring snacks")).conversation.id;
  await member.mutation(api.directMessages.setDirectConversationMuted, { conversationId: withOwner as Id<"dmConversations">, muted: true });
  await member.mutation(api.directMessages.blockDirectMessageUser, { targetUserId: "visitor" });
  await visitor.mutation(api.directMessages.blockDirectMessageUser, { targetUserId: "owner" });
  const { access_token: token } = await begin();
  const first = await ok(await call("conversations?limit=40", { token }));
  expect(first.items).toHaveLength(40);
  expect(first.items[0]).toEqual({ id: withVisitor, name: "visitor", last_seq: 1, read_seq: 1, muted: false, blocked: true,
    last_at_ms: Date.now(), preview: "You: bring snacks", mine: true });
  expect(first.items[1]).toEqual({ id: withOwner, name: "owner", last_seq: 1, read_seq: 0, muted: true, blocked: false,
    last_at_ms: Date.now() - 1000, preview: "Lunch on Friday?", mine: false });
  expect(first.items[2]).toEqual({ id: expect.any(String), name: "Member", last_seq: 0, read_seq: 0, muted: false, blocked: false,
    last_at_ms: 0, preview: "", mine: false });
  const second = await ok(await call("conversations?cursor=" + encodeURIComponent(first.next_cursor), { token }));
  expect(second.items).toHaveLength(17);
  expect(second.next_cursor).toBeNull();
  expect(new Set([...first.items, ...second.items].map(item => item.id)).size).toBe(57);
  await refused(await call("conversations?cursor=nonsense", { token }), 400, "invalid_cursor");
  // The blocked person is not told.
  const theirs = await begin(visitor);
  expect((await ok(await call("conversations", { token: theirs.access_token }))).items[0]).toMatchObject({ id: withVisitor, blocked: false, mine: false });
});

test("two shared communities are one conversation, and history outlives both while sends stop", async () => {
  const { t, owner, ownerId, userId, membershipId, begin, call, reply, send } = await world();
  const second = await t.run(async ctx => {
    const { _id, _creationTime, ...club } = (await ctx.db.query("communities").first())!;
    const communityId = await ctx.db.insert("communities", { ...club, slug: "second", ownerId });
    const { _id: _m, _creationTime: _c, ...seat } = (await ctx.db.get(membershipId))!;
    return await ctx.db.insert("communityMemberships", { ...seat, communityId, userId });
  });
  const { conversation: { id } } = await send(owner, "member", "Hi");
  const { access_token: token, approval_id } = await begin();
  const leave = (seat: Id<"communityMemberships">) => t.run(ctx => ctx.db.patch(seat, { state: "left" }));
  await leave(membershipId);
  await ok(await reply(token, id, approval_id, "Still here"), 201);
  expect((await ok(await call("conversations", { token }))).items).toMatchObject([{ id, last_seq: 2 }]);
  await leave(second);
  await refused(await reply(token, id, approval_id, "Anyone?"), 403, "send_denied");
  expect((await ok(await call(`conversations/${id}/messages`, { token }))).items.map((m: any) => m.text)).toEqual(["Hi", "Still here"]);
});

test("messages page in both directions, oldest first, and show a file without its token", async () => {
  const { t, owner, member, userId, begin, call, send, reply } = await world();
  const mine = crypto.randomUUID();
  const { conversation: { id } } = await send(member, "owner", "one", mine);
  for (const text of ["two", "three", "four"]) await send(owner, "member", text, "theirs-" + text);
  await t.run(async ctx => {
    const conversationId = id as Id<"dmConversations">, now = Date.now();
    const base = { conversationId, senderType: "user" as const, senderUserId: userId, createdAt: now, updatedAt: now };
    await ctx.db.insert("dmMessages", { ...base, seq: 5, clientMessageId: "not an id", contentJson: { text: "", attachments: [{ id: "private-file-token", name: "secret.pdf" }] } });
    await ctx.db.insert("dmMessages", { ...base, seq: 6, viaAi: true, contentJson: { text: "six" } });
    await ctx.db.patch(conversationId, { lastSeq: 6 });
  });
  const { access_token: token, approval_id } = await begin();
  const page = async (query: string) => {
    const { items, more, ...rest } = await ok(await call(`conversations/${id}/messages${query}`, { token }));
    expect(rest).toEqual({});
    return { seqs: items.map((m: any) => m.seq), more, items };
  };
  const all = await page("");
  expect(all).toMatchObject({ seqs: [1, 2, 3, 4, 5, 6], more: false });
  const shape = { id: expect.any(String), at_ms: Date.now(), via_ai: false, has_files: false };
  expect(all.items[0]).toEqual({ ...shape, seq: 1, mine: true, text: "one", client_message_id: mine });
  expect(all.items[1]).toEqual({ ...shape, seq: 2, mine: false, text: "two" });
  expect(all.items[4]).toEqual({ ...shape, seq: 5, mine: true, text: "", has_files: true });
  expect(all.items[5]).toEqual({ ...shape, seq: 6, mine: true, text: "six", via_ai: true });
  expect(JSON.stringify(all.items)).not.toMatch(/private-file-token|secret\.pdf/);
  expect(await page("?limit=2")).toMatchObject({ seqs: [5, 6], more: true });
  expect(await page("?limit=2&before_seq=5")).toMatchObject({ seqs: [3, 4], more: true });
  expect(await page("?limit=2&before_seq=3")).toMatchObject({ seqs: [1, 2], more: false });
  expect(await page("?limit=2&after_seq=1")).toMatchObject({ seqs: [2, 3], more: true });
  expect(await page("?limit=2&after_seq=4")).toMatchObject({ seqs: [5, 6], more: false });
  expect(await page("?after_seq=6")).toMatchObject({ seqs: [], more: false });
  expect((await ok(await call("conversations", { token }))).items[0].preview).toBe("six");

  // Someone else's conversation looks exactly like one that does not exist.
  const { conversation: { id: private_ } } = await send(owner, "visitor", "Not for the member");
  for (const other of [private_, "nope"]) {
    await refused(await call(`conversations/${other}/messages`, { token }), 404, "conversation_not_found");
    await refused(await call(`conversations/${other}/read`, { token, body: { through_seq: 1 } }), 404, "conversation_not_found");
    await refused(await reply(token, other, approval_id, "Hello"), 404, "conversation_not_found");
  }
});

test("read progress only moves forward to what was seen, and settles the waiting email", async () => {
  const { t, owner, ownerId, member, userId, begin, call, send } = await world();
  const { conversation: { id } } = await send(owner, "member", "1");
  for (const text of ["2", "3", "4", "5"]) await send(owner, "member", text);
  const { access_token: token } = await begin();
  await ok(await call(`conversations/${id}/messages`, { token }));
  const position = async () => (await ok(await call("conversations", { token }))).items[0].read_seq;
  expect(await position()).toBe(0);
  const mark = async (through_seq: number) => ok(await call(`conversations/${id}/read`, { token, body: { through_seq } }));
  expect(await mark(4)).toEqual({ read_seq: 4 });
  expect((await member.query(api.directMessages.listMyDirectConversations, {}))[0]).toMatchObject({ unread_count: 1 });
  expect(await mark(2)).toEqual({ read_seq: 4 });
  const email = (messageSeq: number) => t.query(internal.directMessageEmails.evaluateDirectMessageEmailInternal,
    { conversationId: id as Id<"dmConversations">, messageSeq, recipientUserId: userId, senderUserId: ownerId });
  expect(await email(4)).toMatchObject({ shouldSend: false, skipped: "read" });
  expect(await email(5)).not.toMatchObject({ skipped: "read" });
  await member.mutation(api.directMessages.markDirectConversationRead, { conversationId: id as Id<"dmConversations">, throughSeq: 5 });
  expect(await position()).toBe(5);
  expect(await mark(99)).toEqual({ read_seq: 5 });
  for (const body of [{ through_seq: -1 }, { through_seq: 1.5 }, { through_seq: "3" }, {}, { through_seq: 1, extra: true }]) {
    await refused(await call(`conversations/${id}/read`, { token, body }), 400, "invalid_request");
  }
});

test("a reply lands once as the person, and its receipt survives a new approval, a block and a departure", async () => {
  const { t, owner, member, membershipId, begin, call, reply, send, renew, advance } = await world();
  const { conversation: { id } } = await send(owner, "member", "Hi");
  const first = await begin();
  const token = first.access_token;
  const key = crypto.randomUUID();
  const body = await ok(await reply(token, id, first.approval_id, "  On my way  ", key), 201);
  expect(body).toEqual({ message: { id: expect.any(String), seq: 2, mine: true, text: "On my way", at_ms: Date.now(), via_ai: false, has_files: false, client_message_id: key } });
  expect(await ok(await reply(token, id, first.approval_id, "  On my way  ", key), 201)).toEqual(body);
  expect((await owner.query(api.directMessages.listDirectMessages, { conversationId: id as Id<"dmConversations"> })).map((m: any) => [m.content_json.text, m.via_ai]))
    .toEqual([["Hi", false], ["On my way", false]]);
  const nudges = await t.run(async ctx => (await ctx.db.system.query("_scheduled_functions").collect()).filter(job => job.name.includes("maybeNotifyRecipient")));
  expect(nudges).toHaveLength(2);

  await refused(await reply(token, id, first.approval_id, "Other words", key), 409, "idempotency_key_conflict");
  const { conversation: { id: elsewhere } } = await send(member, "visitor", "Hey");
  await refused(await reply(token, elsewhere, first.approval_id, "On my way", key), 409, "idempotency_key_conflict");

  // A fresh approval recovers what landed and never sends what did not.
  const next = await begin();
  expect(await ok(await reply(next.access_token, id, first.approval_id, "On my way", key), 201)).toEqual(body);
  await refused(await reply(next.access_token, id, first.approval_id, "Queued before"), 409, "approval_changed");
  // Renewal is the same approval.
  advance(3 * hour);
  const renewed = await ok(await renew(first.refresh_token));
  await ok(await reply(renewed.access_token, id, first.approval_id, "Queued offline"), 201);

  await owner.mutation(api.directMessages.blockDirectMessageUser, { targetUserId: "member" });
  const now = renewed.access_token;
  await refused(await reply(now, id, first.approval_id, "Hello?"), 403, "send_denied");
  expect(await ok(await reply(now, id, first.approval_id, "On my way", key), 201)).toEqual(body);
  await t.run(ctx => ctx.db.patch(membershipId, { state: "left" }));
  expect(await ok(await reply(now, id, first.approval_id, "On my way", key), 201)).toEqual(body);
  expect((await ok(await call("conversations", { token: now }))).items.find((c: any) => c.id === id)).toMatchObject({ last_seq: 3 });
});

test("replies are never cut, blank, mislabelled or over the shared message limit", async () => {
  const { owner, begin, call, reply, send, advance } = await world();
  const { conversation: { id } } = await send(owner, "member", "Hi");
  const { access_token: token, approval_id } = await begin();
  await refused(await reply(token, id, approval_id, "🙂".repeat(2000) + "!"), 400, "message_too_long");
  await refused(await reply(token, id, approval_id, " \n "), 400, "invalid_request");
  await refused(await reply(token, id, approval_id, "broken \ud800"), 400, "invalid_request");
  const key = crypto.randomUUID();
  const body = { text: "Hi", approval_id, client_message_id: key };
  const post = (value: unknown, headers: Record<string, string> = { "idempotency-key": key }) =>
    call(`conversations/${id}/reply`, { token, body: value, headers });
  await refused(await post(body, { "idempotency-key": crypto.randomUUID() }), 400, "invalid_request");
  await refused(await post(body, { "idempotency-key": "" }), 400, "invalid_request");
  await refused(await post({ ...body, client_message_id: "1" }, { "idempotency-key": "1" }), 400, "invalid_request");
  await refused(await post({ ...body, attachments: [] }), 400, "invalid_request");
  await refused(await post(body, { "idempotency-key": key, "content-type": "text/plain" }), 400, "invalid_request");
  await refused(await post("x".repeat(40_000)), 400, "invalid_request");
  const longest = "\u0001".repeat(3999) + "!";
  expect((await ok(await reply(token, id, approval_id, longest), 201)).message.text).toBe(longest);
  const last = crypto.randomUUID();
  for (let i = 0; i < 24; i++) await ok(await reply(token, id, approval_id, `m${i}`, i === 23 ? last : undefined), 201);
  advance(20_000);
  const limited = await reply(token, id, approval_id, "one more");
  expect(limited.headers.get("retry-after")).toBe("40");
  await refused(limited, 429, "rate_limited");
  await ok(await reply(token, id, approval_id, "m23", last), 201);
});

test("a saved community person matches only their own account and needs no current membership", async () => {
  const { t, owner, member, visitor, app, mint, membershipId, begin, call } = await world();
  await mint(member, app);
  await mint(owner, app);
  const identities = await t.run(ctx => ctx.db.query("connectedAppUserIdentities").collect());
  const { access_token: token } = await begin(member);
  const match = async (access: string, client_id: string, user_id: string) =>
    (await ok(await call("match", { token: access, body: { client_id, user_id } }))).matches;
  const results = await Promise.all(identities.map(row => match(token, row.appId, row.pairwiseUserId)));
  expect(results.sort()).toEqual([false, true]);
  await t.run(ctx => ctx.db.patch(membershipId, { state: "left" }));
  const again = await Promise.all(identities.map(row => match(token, row.appId, row.pairwiseUserId)));
  expect(again.filter(Boolean)).toHaveLength(1);
  expect(await match(token, "app_other", identities[0].pairwiseUserId)).toBe(false);
  const stranger = await begin(visitor);
  for (const row of identities) expect(await match(stranger.access_token, row.appId, row.pairwiseUserId)).toBe(false);
  await refused(await call("match", { token, body: { client_id: "a b", user_id: "x" } }), 400, "invalid_request");
});

test("requests from anywhere but the Mac through the edge are refused without CORS", async () => {
  const { t, begin, call } = await world();
  const { access_token: token } = await begin();
  for (const other of ["https://evil.example", "http://127.0.0.1:47616", "null", ""]) {
    await refused(await call("conversations", { token, headers: { origin: other } }), 403, "origin_denied");
  }
  await refused(await t.fetch("/apps/v1/inbox/conversations", { headers: { origin, authorization: "Bearer " + token } }), 503, "service_unavailable");
  await refused(await call("conversations"), 401, "token_required");
  await refused(await call("conversations", { token: "pinb_" + "0".repeat(64) }), 401, "invalid_token");
  for (const query of ["limit=0", "limit=51", "limit=x", "limit=1&limit=2", "cursor=", "q=1"]) {
    await refused(await call("conversations?" + query, { token }), 400, "invalid_request");
  }
  for (const query of ["before_seq=1&after_seq=1", "after_seq=-1", "before_seq=1.5", "limit=101"]) {
    await refused(await call("conversations/abc/messages?" + query, { token }), 400, "invalid_request");
  }
  await refused(await call("token?x=1", { body: {} }), 400, "invalid_request");
  await refused(await call("token", { body: { client_id: clientId, grant_type: "password" } }), 400, "unsupported_grant_type");
});
