import { afterEach, expect, test, vi } from "vitest";
import { api, internal } from "./_generated/api";
import { handleMcpPost } from "./httpMcp";
import { sha256Hex } from "./communityCheckoutBuyer";
import { ensureGeneralChannel } from "./communityChannelCore";
import { fixture, read } from "../tests/connectedAppMemberTestHelper";

const origin = "https://eoncity.io";
const local = "http://127.0.0.1:8098";
const full = "member:read member:write guide:chat";
const config = "/apps/v1/public/config?community=club";
const tokenPath = "/apps/v1/oauth/token";
const revokePath = "/apps/v1/oauth/revoke";
const memberPath = "/apps/v1/member/";
const json = { "content-type": "application/json" };
afterEach(() => vi.unstubAllEnvs());

function cors(res: Response, cache = "private, no-store", site = origin) {
  expect(res.headers.get("access-control-allow-origin")).toBe(site);
  expect(res.headers.get("vary")).toBe("Origin");
  expect(res.headers.has("access-control-allow-credentials")).toBe(false);
  expect(res.headers.get("cache-control")).toBe(cache);
}

function noCors(res: Response) {
  res.headers.forEach((_, key) => expect(key).not.toMatch(/^access-control-/));
}

async function setup() {
  const f = await fixture();
  const { owner, member, t, communityId } = f;
  const registerSite = (site: string) => owner.mutation(api.connectedApps.registerPublicConnectedApp,
    { communityId, origin: site, name: "Browser" });
  const app = await registerSite(origin);
  const clientId = app.client_id;
  const auth = { ...f.auth, clientId, redirectUri: origin + "/" };
  const approveSite = (scope = full) => member.mutation(api.connectedApps.approveConnectedAppAuthorization, { ...auth, scope });
  const oauth = (path: string, body: object, site = origin, headers = {}) => t.fetch(path, {
    method: "POST", headers: { ...json, ...(site ? { origin: site } : {}), ...headers }, body: JSON.stringify(body),
  });
  const grant = (code: string) => ({
    grant_type: "authorization_code", client_id: clientId, redirect_uri: auth.redirectUri, code, code_verifier: "a".repeat(64),
  });
  const mintSite = async (scope = full) => {
    const { code } = await approveSite(scope);
    const res = await oauth(tokenPath, grant(code));
    expect(res.status).toBe(200);
    cors(res, "no-store");
    return (await res.json()).member_token as string;
  };
  const request = (token: string, path = "me", site = origin, body?: object, key = path) =>
    t.fetch(memberPath + path, {
      method: body ? "POST" : "GET",
      headers: { authorization: "Bearer " + token, ...(site ? { origin: site } : {}),
        ...(body ? { ...json, "idempotency-key": key } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  return { ...f, clientId, registerSite, authSite: auth, approveSite, oauth, grant, mintSite, request };
}

test("discovery and all four preflights match exact active origins and never allow credentials", async () => {
  vi.stubEnv("ARX_PUBLIC_APP_URL", "https://www.polynet.ai/");
  const { t, clientId, registerSite, communityId, owner } = await setup();
  const localhost = await registerSite(local);
  for (const [site, id] of [[origin, clientId], [local, localhost.client_id]]) {
    const res = await t.fetch(config, { headers: { origin: site } });
    expect(res.status).toBe(200);
    cors(res, "public, max-age=60", site);
    expect(await res.json()).toEqual({
      client_id: id,
      redirect_urls: [site + "/"],
      community: { slug: "club", name: "Test Club" },
      web_origin: "https://www.polynet.ai",
      scopes: full.split(" "),
      admission: {
        entry: "open",
        selling: false,
        plans: [],
        join_url: "https://www.polynet.ai/c/club",
      },
    });
    for (const path of [config, tokenPath, revokePath, memberPath + "guide/turns"]) {
      const preflight = await t.fetch(path, { method: "OPTIONS", headers: { origin: site } });
      expect(preflight.status).toBe(204);
      expect(preflight.headers.get("access-control-allow-origin")).toBe(site);
      expect(preflight.headers.get("access-control-allow-methods")).toBe("GET, POST, OPTIONS");
      expect(preflight.headers.get("access-control-allow-headers")).toBe("Authorization, Content-Type, Idempotency-Key, Last-Event-ID, X-Polynet-Member-Token");
      expect(preflight.headers.get("access-control-max-age")).toBe("600");
      expect(preflight.headers.get("vary")).toBe("Origin");
      expect(preflight.headers.has("access-control-allow-credentials")).toBe(false);
    }
  }
  async function missing(site: string) {
    const headers = new Headers();
    if (site) headers.set("origin", site);
    const res = await t.fetch(config, { headers });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: { code: "resource_not_found", message: "Not found." } });
    noCors(res);
    const preflight = await t.fetch(tokenPath, { method: "OPTIONS", headers });
    expect(preflight.status).toBe(403);
    noCors(preflight);
  }
  for (const site of ["", "*", "null", origin + "/", origin + ".bad", origin + ":443", local + "0", "https://example.com"]) {
    await missing(site);
  }
  const unknown = await t.fetch(config + "x", { headers: { origin } });
  expect(unknown.status).toBe(404);
  noCors(unknown);
  await owner.mutation(api.connectedApps.revokeConnectedApp, { communityId, appId: clientId });
  await missing(origin);
  await t.run(ctx => ctx.db.patch(communityId, { lifecycleStatus: "archived" }));
  await missing(local);
});

test("browser consent binds PKCE, client, redirect, origin and scopes and mints one hashed 4-hour credential without email", async () => {
  const { t, member, visitor, auth, authSite, approveSite, grant, oauth, request, registerSite } = await setup();
  const context = api.connectedApps.getConnectedAppAuthorizeContext;
  expect(await member.query(context, auth)).toMatchObject({ client_kind: "confidential", session_ttl_seconds: 28800 });
  expect(await member.query(context, { ...authSite, scope: full })).toMatchObject({
    client_kind: "public", session_ttl_seconds: 14400, scopes: full.split(" "), already_approved: false, can_join_inline: false,
  });
  expect(await member.query(context, authSite)).toEqual({ ok: false, error: "invalid_scope" });
  await expect(member.mutation(api.connectedApps.approveConnectedAppAuthorization, authSite)).rejects.toThrow("oauth_invalid_scope");
  await expect(visitor.mutation(api.connectedApps.approveConnectedAppAuthorization, { ...authSite, scope: read }))
    .rejects.toThrow("oauth_member_access_denied");
  const other = await registerSite(local);
  const body = grant((await approveSite()).code);
  for (const res of [
    await oauth(tokenPath, body, ""), await oauth(tokenPath, body, local),
    await oauth(tokenPath, { ...body, client_id: "" }),
    await oauth(tokenPath, body, origin, { authorization: "Basic bad" }),
    await oauth(tokenPath, body, origin, { "content-type": "text/plain" }),
  ]) {
    expect(res.ok).toBe(false);
    noCors(res);
  }
  for (const bad of [{ code_verifier: "x".repeat(64) }, { redirect_uri: origin + "/other" },
    { redirect_uri: origin + "/other/.." }, { redirect_uri: local + "/" }]) {
    const res = await oauth(tokenPath, { ...body, ...bad });
    cors(res, "no-store");
    expect(await res.json()).toEqual({ error: "invalid_grant" });
  }
  expect((await oauth(tokenPath, { ...body, client_id: other.client_id }, local)).ok).toBe(false);
  const res = await oauth(tokenPath, body);
  cors(res, "no-store");
  const result = await res.json();
  expect(result).toEqual({
    user: { id: expect.stringMatching(/^pusr_[a-f0-9]{32}$/), name: "member", avatar_url: null },
    access: expect.objectContaining({ allowed: true }), scope: full, token_type: "PolynetMember",
    member_token: expect.stringMatching(/^pmem_[a-f0-9]{64}$/), expires_in: 14400,
  });
  expect(await (await oauth(tokenPath, body)).json()).toEqual({ error: "invalid_grant" });
  const row = await t.run(ctx => ctx.db.query("connectedAppMemberSessions").unique());
  expect(row).toMatchObject({ tokenHash: await sha256Hex(result.member_token), clientKind: "public" });
  expect(row!.expiresAt - row!.createdAt).toBe(14400000);
  expect(JSON.stringify(row)).not.toContain(result.member_token);
  const me = await request(result.member_token);
  cors(me);
  expect((await me.json()).user).toEqual(result.user);
  await t.run(ctx => ctx.db.patch(row!._id, { createdAt: Date.now() - 14400000 }));
  const expired = await request(result.member_token);
  cors(expired);
  expect((await expired.json()).error.code).toBe("member_session_expired");
});

test("neither client kind can borrow the other's credentials, including with a registered Origin", async () => {
  const { t, app, auth, owner, communityId, mint, mintSite, clientId, request, oauth, grant, approve, me, revoke } = await setup();
  const code = (await approve()).code;
  const bad = await oauth(tokenPath, { ...grant(code), client_id: app.app_id, redirect_uri: auth.redirectUri });
  noCors(bad);
  expect(bad.ok).toBe(false);
  const exchange = await oauth(tokenPath, { ...grant(code), redirect_uri: auth.redirectUri }, origin,
    { authorization: "Bearer " + app.secret });
  noCors(exchange);
  expect(await exchange.json()).toMatchObject({ expires_in: 28800, user: { email_verified: true } });
  const serverToken = await mint();
  const browserToken = await mintSite();
  const serverOnly = await request(serverToken);
  noCors(serverOnly);
  expect(serverOnly.status).toBe(401);
  const mixed = await me(browserToken);
  noCors(mixed);
  expect(mixed.status).toBe(401);
  await revoke(browserToken);
  expect((await request(browserToken)).status).toBe(200);
  await oauth(revokePath, { client_id: clientId, token: serverToken });
  expect((await me(serverToken)).status).toBe(200);
  const ids = { communityId, appId: clientId };
  await expect(owner.mutation(api.connectedApps.rotateConnectedAppSecret, ids)).rejects.toThrow("public_no_secret");
  await expect(owner.mutation(api.connectedApps.updateConnectedApp, { ...ids, webhookUrl: origin })).rejects.toThrow("public_no_webhook");
  await expect(owner.mutation(api.connectedApps.updateConnectedApp, { ...ids, redirectUrls: [auth.redirectUri] }))
    .rejects.toThrow("redirect_url_invalid");
  const fake = "psk_" + "c".repeat(48);
  await t.run(async ctx => {
    const row = await ctx.db.query("connectedApps").withIndex("by_appId", q => q.eq("appId", clientId)).unique();
    expect(row?.secretHash).toBeUndefined();
    await ctx.db.patch(row!._id, { secretHash: await sha256Hex(fake) });
  });
  for (const secret of [fake, browserToken]) {
    for (const path of ["access", "sales", "milestones"]) {
      const res = await t.fetch("/apps/v1/" + path, { method: path === "access" ? "GET" : "POST",
        headers: { origin, authorization: "Bearer " + secret } });
      noCors(res);
      expect(res.status).toBe(401);
    }
  }
  expect((await me(browserToken, fake)).status).toBe(401);
});

test("missing client kinds stay confidential and public sessions cannot be downgraded", async () => {
  const { t, mint, mintSite, me, request, clientId } = await setup();
  const confidential = await mint();
  const browser = await mintSite();
  await t.run(async ctx => {
    for (const row of await ctx.db.query("connectedAppMemberSessions").collect()) {
      await ctx.db.patch(row._id, { clientKind: undefined });
    }
    const app = await ctx.db.query("connectedApps").withIndex("by_appId", q => q.eq("appId", clientId)).unique();
    expect(app?.clientKind).toBe("public");
  });
  expect((await me(confidential)).status).toBe(200);
  for (const token of [confidential, browser]) {
    const res = await request(token);
    noCors(res);
    expect(res.status).toBe(401);
  }
});

test("browser revocation is client-bound, exact-origin, idempotent and browser-readable after cleanup", async () => {
  const { t, request, clientId, mintSite, oauth, registerSite } = await setup();
  const token = await mintSite();
  const body = { token, client_id: clientId };
  const other = await registerSite(local);
  for (const site of ["", origin + ".bad", local]) {
    const res = await request(token, "me", site);
    expect(res.status).toBe(401);
    noCors(res);
    const bad = await oauth(revokePath, body, site);
    expect(bad.ok).toBe(false);
    noCors(bad);
  }
  await oauth(revokePath, { ...body, client_id: other.client_id }, local);
  expect((await request(token)).status).toBe(200);
  for (let i = 0; i < 2; i++) {
    const res = await oauth(revokePath, body);
    cors(res, "no-store");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({});
  }
  const invalid = await request(token);
  cors(invalid);
  expect((await invalid.json()).error.code).toBe("member_session_invalid");
  await t.run(async ctx => {
    const row = await ctx.db.query("connectedAppMemberSessions").unique();
    await ctx.db.patch(row!._id, { expiresAt: 0 });
  });
  await t.mutation(internal.connectedApps.purgeExpiredConnectedAppMemberSessionsInternal, {});
  cors(await request(token));
});

test("all 27 member endpoints reach the same member, content and Guide handlers with public credentials", async () => {
  const { t, communityId, mintSite, request, membershipId } = await setup();
  await t.run(ctx => ensureGeneralChannel({ ctx, communityId }));
  const token = await mintSite();
  const call = async (path: string, status = 200, body?: object) => {
    const res = await request(token, path, origin, body);
    const result = await res.json();
    expect(res.status, path + " " + JSON.stringify(result)).toBe(status);
    cors(res);
    expect(JSON.stringify(result)).not.toContain("@example.com");
    return result;
  };
  const me = await call("me");
  const posts = "channels/general/threads";
  const root = await call(posts, 201, { text: "Hello" });
  expect(root.author.id).toBe(me.user.id);
  expect(await call(posts, 201, { text: "Hello" })).toEqual(root);
  const thread = "threads/" + root.id;
  await call(thread + "/replies", 201, { text: "Reply" });
  await call("reactions", 200, { target_type: "root", target_id: root.id, emoji: "👍", on: true });
  await call("channels/general/mark_read", 200, {});
  for (const path of ["channels", posts, thread, thread + "/replies", "courses", "pods", "events", "guide/thread", "guide/approvals"]) {
    await call(path);
  }
  const occurrence = "2030-12-15T00:00:00Z";
  for (const path of ["courses/x", "courses/x/lessons", "courses/x/progress", "lessons/x", "pods/x", "events/x?occurrence_starts_at=" + occurrence,
    "events/x/call_room?occurrence_starts_at=" + occurrence, "guide/turns/x"]) {
    expect((await call(path, 404)).error.code).toBe(path.startsWith("guide/") ? "guide_turn_not_found" : "resource_not_found");
  }
  await call("lessons/x/progress", 404, { done: true });
  await call("pods/x/request_join", 404, {});
  await call("events/x/call_room_join", 404, { occurrence_starts_at: occurrence });
  await call("guide/approvals/x/answer", 404, { answer: "no" });
  expect((await call("guide/turns", 403, { text: "Hello" })).error.code).toBe("guide_plan_required");
  const limited = await mintSite(read);
  for (const res of [await request(limited, "guide/thread"), await request(limited, posts, origin, { text: "No" })]) {
    cors(res);
    expect((await res.json()).error.code).toBe("insufficient_scope");
  }
  const noKey = await request(token, posts, origin, { text: "No key" }, "");
  cors(noKey);
  expect((await noKey.json()).error.code).toBe("invalid_idempotency_key");
  await t.run(ctx => ctx.db.patch(membershipId, { connectedAppGeneration: 1 }));
  expect((await call(posts, 401, { text: "Hello" })).error.code).toBe("member_session_invalid");
});

test("removing a callback invalidates outstanding codes and sessions even after re-registration", async () => {
  const { owner, communityId, clientId, approveSite, mintSite, oauth, grant, registerSite, request } = await setup();
  const token = await mintSite();
  const { code } = await approveSite();
  await owner.mutation(api.connectedApps.updateConnectedApp, { communityId, appId: clientId, redirectUrls: [] });
  expect((await registerSite(origin)).client_id).toBe(clientId);
  expect((await request(token)).status).toBe(401);
  expect((await oauth(tokenPath, grant(code))).status).toBe(400);
});

async function mcpFixture() {
  const f = await fixture();
  const { t } = f;
  const rpc = async (userId: typeof f.userId, args?: object) => {
    const actor = (await t.run(ctx => ctx.db.get(userId)))!;
    const res = await handleMcpPost({
      ctx: { runQuery: t.query.bind(t), runMutation: t.mutation.bind(t) },
      req: new Request("https://example.convex.site/runtime/mcp", {
        method: "POST", headers: json,
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: args ? "tools/call" : "tools/list",
          params: args && { name: "polynet_connect_app", arguments: args } }),
      }),
      jsonResponse: (_req, status, payload) => Response.json(payload, { status }),
      requireAuthenticatedActor: async () => ({ ok: true, actor: {
        authSubject: actor.authSubject, dbUserId: userId, userId, displayName: null, email: null, avatarUrl: null,
      } }),
    });
    return (await res.json()).result;
  };
  const first = (await t.run(ctx => ctx.db.query("users").withIndex("by_authSubject", q => q.eq("authSubject", "visitor")).unique()))!;
  const input = { community: "eon-city", create_if_missing: true, name: "Eon City", origin };
  return { ...f, rpc, first, input };
}

async function serverSetupFixture() {
  const f = await mcpFixture();
  const key = "psk_" + "ab".repeat(24);
  const requestId = crypto.randomUUID();
  const begin = () => f.owner.mutation(api.connectedApps.beginAppSetup, { communityId: f.communityId, requestId });
  const inspect = { community: "club", origin, client_kind: "confidential", name: "Studio", setup_id: requestId, launch_path: "/app" };
  const connect = { ...inspect, secret_sha256: await sha256Hex(key) };
  const probe = (token: string) => f.t.fetch("/apps/v1/connection", { headers: { authorization: "Bearer " + token } });
  return { ...f, key, begin, inspect, connect, probe };
}

test("copy once, connect through the agent, retry with no second app, and verify without a customer", async () => {
  const { begin, ownerId, inspect, connect, probe, rpc, key, t, owner, communityId } = await serverSetupFixture();
  expect((await rpc(ownerId, connect)).structuredContent.code).toBe("connected_app_setup_required");
  await begin();
  expect((await rpc(ownerId, inspect)).structuredContent.status).toBe("needs_credential");
  const result = await rpc(ownerId, connect);
  expect(result.isError, JSON.stringify(result)).toBe(false);
  const data = result.structuredContent;
  expect(data).toMatchObject({ status: "connected", app: { app_url: origin + "/app", redirect_urls: [] } });
  expect(data.member_url).toBe(data.api_origin + "/c/club?intent=member&app=" + data.app.app_id);
  expect(JSON.stringify(result)).not.toMatch(/psk_|whsec_|secretHash|secret_sha256/);
  expect(JSON.stringify(result)).not.toContain(connect.secret_sha256);
  expect((await rpc(ownerId, { ...connect, name: "Changed", launch_path: "/changed" })).structuredContent)
    .toMatchObject({ status: "existing", app: data.app });
  expect((await rpc(ownerId, { ...connect, secret_sha256: "a".repeat(64) })).structuredContent.code)
    .toBe("connected_app_already_connected");
  expect((await rpc(ownerId, { ...connect, origin: "https://other.example" })).isError).toBe(true);
  expect(await t.run(ctx => ctx.db.query("connectedAppSetups").collect())).toHaveLength(0);
  expect(await t.run(ctx => ctx.db.query("connectedApps").collect())).toHaveLength(2);
  expect((await probe(connect.secret_sha256)).status).toBe(401);
  const proof = await probe(key);
  expect(proof.headers.get("cache-control")).toContain("no-store");
  expect(await proof.json()).toEqual({ app_id: data.app.app_id });
  expect(await t.run(ctx => ctx.db.query("communityAppGrants").collect())).toHaveLength(0);
  expect(await t.run(ctx => ctx.db.query("communityMemberships").collect())).toHaveLength(1);
  const webhook = { communityId, appId: data.app.app_id, webhookUrl: origin + "/webhook" };
  expect((await owner.mutation(api.connectedApps.updateConnectedApp, webhook))?.webhook_signing_secret).toMatch(/^whsec_/);
  expect(await owner.mutation(api.connectedApps.updateConnectedApp, webhook)).toBeNull();
  await owner.mutation(api.connectedApps.revokeConnectedApp, { communityId, appId: data.app.app_id });
  expect((await probe(key)).status).toBe(401);
  expect((await rpc(ownerId, connect)).isError).toBe(true);
  await begin();
  expect((await rpc(ownerId, connect)).structuredContent.code).toBe("connected_app_fingerprint_unavailable");
});

test("registering or reconnecting a website never publishes a sidebar link without an app address", async () => {
  const { owner, member, communityId, clientId, registerSite } = await setup();
  const links = async () => (await member.query(api.connectedApps.listCommunityAppLinks, { communityId })).apps;
  const webLinks = async () => (await links()).filter(app => app.url.startsWith(origin));
  expect(await webLinks()).toEqual([]);
  const setAddress = (appUrl: string) => owner.mutation(api.connectedApps.updateConnectedApp, { communityId, appId: clientId, appUrl });
  await setAddress(origin + "/members");
  await registerSite(origin);
  expect(await webLinks()).toEqual([{ name: "Browser", url: origin + "/members" }]);
  await setAddress("");
  await registerSite(origin);
  expect(await webLinks()).toEqual([]);
});

test("the copied reference alone cannot connect an app, widen a callback, or create another community", async () => {
  const { begin, inspect, connect, t, member, communityId, ownerId, userId, first, rpc } = await serverSetupFixture();
  await expect(member.mutation(api.connectedApps.beginAppSetup, { communityId, requestId: inspect.setup_id })).rejects.toThrow();
  await begin();
  expect((await rpc(userId, connect)).isError).toBe(true);
  expect((await rpc(first._id, connect)).isError).toBe(true);
  for (const changes of [
    { setup_id: crypto.randomUUID() }, { origin: local }, { launch_path: "//attacker.example" },
    { community: "other", create_if_missing: true }, { origin: origin + "/path" }, { client_kind: "public" },
    { redirect_paths: ["//other.example"] }, { secret_sha256: "G".repeat(64) }, { secret_sha256: "too short" },
  ]) expect((await rpc(ownerId, { ...connect, ...changes })).isError, JSON.stringify(changes)).toBe(true);
  expect(await t.run(ctx => ctx.db.query("communities").collect())).toHaveLength(1);
  const setup = (await t.run(ctx => ctx.db.query("connectedAppSetups").unique()))!;
  await t.run(ctx => ctx.db.patch(setup._id, { expiresAt: Date.now() - 1 }));
  expect((await rpc(ownerId, connect)).structuredContent.code).toBe("connected_app_setup_required");
  await t.mutation(internal.connectedApps.pruneExpiredConnectedAppAuthCodesInternal, {});
  expect(await t.run(ctx => ctx.db.query("connectedAppSetups").collect())).toHaveLength(0);
  expect(await t.run(ctx => ctx.db.query("connectedApps").collect())).toHaveLength(1);
});

test("Studio can finish the same install when a harness lacks the latest MCP tool", async () => {
  const { begin, connect, owner, ownerId, rpc, communityId } = await serverSetupFixture();
  await begin();
  const { client_kind: _, ...input } = connect;
  const registered = await owner.mutation(api.connectedApps.finishAppSetup, { ...input, communityId });
  expect(registered.status).toBe("connected");
  expect((await rpc(ownerId, connect)).structuredContent).toEqual({ ...registered, status: "existing" });
});

test("a newer copy replaces the previous setup and a browser install consumes it exactly once", async () => {
  const { begin, owner, ownerId, rpc, connect, communityId, t } = await serverSetupFixture();
  await begin();
  const setup_id = crypto.randomUUID();
  await owner.mutation(api.connectedApps.beginAppSetup, { communityId, requestId: setup_id });
  expect((await rpc(ownerId, connect)).structuredContent.code).toBe("connected_app_setup_required");
  const browser = { origin, community: "club", setup_id, name: "Site", client_kind: "public" };
  const result = await rpc(ownerId, browser);
  expect(result.isError).toBe(false);
  expect((await rpc(ownerId, browser)).structuredContent.app).toEqual(result.structuredContent.app);
  expect((await rpc(ownerId, { ...browser, redirect_paths: ["/unexpected"] })).isError).toBe(true);
  expect((await rpc(ownerId, { ...browser, origin: local })).structuredContent.code).toBe("connected_app_setup_required");
  expect(result.structuredContent.snippet).toContain('"scopes":["member:read"]');
  expect((await rpc(ownerId, { ...connect, setup_id })).structuredContent.code).toBe("connected_app_setup_required");
  expect(await t.run(ctx => ctx.db.query("connectedAppSetups").collect())).toHaveLength(0);
});

test("setup cannot cross managers, even when both can manage the same community", async () => {
  const { begin, t, membershipId, rpc, userId, ownerId, connect } = await serverSetupFixture();
  await t.run(ctx => ctx.db.patch(membershipId, { role: "admin" }));
  await begin();
  expect((await rpc(userId, connect)).structuredContent.code).toBe("connected_app_setup_required");
  expect((await rpc(ownerId, connect)).isError).toBe(false);
});

test("MCP lists connect for a first-time account and atomically creates one canonical community and public app", async () => {
  const { rpc, first, t, input } = await mcpFixture();
  expect((await rpc(first._id)).tools).toContainEqual(expect.objectContaining({ name: "polynet_connect_app" }));
  expect((await rpc(first._id, { ...input, create_if_missing: false })).structuredContent.code).toBe("community_not_found");
  const result = await rpc(first._id, input);
  expect(result.isError, JSON.stringify(result)).toBe(false);
  expect(JSON.stringify(result)).not.toMatch(/psk_|whsec_|secretHash/);
  const data = result.structuredContent;
  expect(data).toEqual({
    community: { slug: input.community, name: input.name, created: true },
    admission: { entry: "approval", selling: false, plans: [], join_url: "https://www.polynet.ai/c/eon-city" },
    app: { name: input.name, client_id: expect.stringMatching(/^app_/), client_kind: "public",
      allowed_origins: [origin], redirect_urls: [origin + "/"] },
    api_origin: expect.stringMatching(/^https:\/\//), web_origin: expect.stringMatching(/^https:\/\//),
    install: "npm install https://www.polynet.ai/sdk/polynet-app-sdk-0.3.1.tgz",
    snippet: expect.stringContaining("@polynet/app-sdk/browser"),
  });
  const again = await rpc(first._id, { ...input, redirect_paths: ["/", "/world", "/world"] });
  expect(again.structuredContent).toMatchObject({
    community: { created: false }, app: { client_id: data.app.client_id, redirect_urls: [origin + "/", origin + "/world"] },
  });
  expect((await rpc(first._id, input)).structuredContent).toEqual(again.structuredContent);
  const community = await t.run(ctx => ctx.db.query("communities").withIndex("by_slug", q => q.eq("slug", input.community)).unique());
  expect(community).toMatchObject({ ownerId: first._id, visibility: "unlisted", entryPolicy: "approval", lifecycleStatus: "active" });
  expect(await t.run(ctx => ctx.db.query("communityChannels").unique())).toMatchObject({ communityId: community!._id, slug: "general" });
  const res = await t.fetch("/apps/v1/public/config?community=eon-city", { headers: { origin } });
  expect((await res.json()).client_id).toBe(data.app.client_id);
});

test("MCP checks current manager rights, account setup and verified email", async () => {
  const { t, rpc, first, userId, ownerId, membershipId, input, communityId } = await mcpFixture();
  const existing = { ...input, community: "club" };
  for (const id of [first._id, userId]) expect((await rpc(id, existing)).structuredContent.code).toBe("community_forbidden");
  await t.run(ctx => ctx.db.patch(membershipId, { role: "moderator" }));
  expect((await rpc(userId, existing)).isError).toBe(true);
  await t.run(ctx => ctx.db.patch(membershipId, { role: "admin" }));
  const result = await rpc(userId, existing);
  expect(result.isError).toBe(false);
  expect((await rpc(ownerId, existing)).structuredContent.app).toEqual(result.structuredContent.app);
  await t.run(ctx => ctx.db.patch(communityId, { lifecycleStatus: "archived" }));
  expect((await rpc(ownerId, existing)).structuredContent.code).toBe("community_archived");
  await t.run(ctx => ctx.db.patch(userId, { emailVerifiedAt: undefined }));
  expect((await rpc(userId, input)).structuredContent.code).toBe("verified_email_required");
  await t.run(async ctx => {
    const detail = (await ctx.db.query("legalAcceptances").collect()).find(row => row.userId === ownerId)!;
    await ctx.db.delete(detail._id);
  });
  expect((await rpc(ownerId, input)).structuredContent.code).toBe("account_setup_required");
});

test("the tenth unfunded community can be created alongside a funded one, the eleventh cannot", async () => {
  const { t, rpc, first, input } = await mcpFixture();
  await t.run(async ctx => {
    for (let i = 0; i < 10; i++) {
      const communityId = await ctx.db.insert("communities", { ownerId: first._id, slug: "club-" + i, name: "Other",
        lifecycleStatus: "active", visibility: "unlisted", inferenceFundingPolicy: "managed_required",
        entryPolicy: "open", createdAt: 1, updatedAt: 1 });
      if (i === 0) await ctx.db.insert("founderSubscriptions", {
        ownerUserId: first._id, communityId, provider: "stripe", providerCustomerId: "cus_test", providerSubscriptionId: "sub_test",
        providerPriceId: "price_test", status: "active", cancelAtPeriodEnd: false, lastProviderEventCreatedAt: 1,
        currentPeriodStartAt: 1, currentPeriodEndAt: Date.now() + 86400000, createdAt: 1, updatedAt: 1,
      });
    }
  });
  expect((await rpc(first._id, input)).structuredContent.community.created).toBe(true);
  const over = await rpc(first._id, { ...input, community: "eleventh-free" });
  expect(over.structuredContent.code).toBe("community_owner_limit_reached");
  expect((await rpc(first._id, input)).structuredContent.community.created).toBe(false);
});

test("MCP rejects unsafe registrations and unknown fields before any durable effects", async () => {
  const { rpc, first, t, input } = await mcpFixture();
  for (const bad of [
    ...["http://eoncity.io", "https://*.test", "null", "*", origin + "/", origin + "/path", "https://x@y.test",
      "https://site.test?x", "http://localhost", "http://127.0.0.2:1234"].map(origin => ({ origin })),
    ...["callback", "//host", "/\\bad", "/bad?query", "/bad#hash", "/a/..//host"].map(path => ({ redirect_paths: [path] })),
    { redirect_paths: [] }, { redirect_paths: Array(6).fill("/") }, { community: "-bad" }, { userId: first._id },
    { create_if_missing: "true" }, { name: " " },
  ]) {
    expect((await rpc(first._id, { ...input, ...bad })).isError, JSON.stringify(bad)).toBe(true);
  }
  expect(await t.run(ctx => ctx.db.query("communities").collect())).toHaveLength(1);
  const created = await rpc(first._id, { ...input, origin: "http://localhost:5173" });
  expect(created.structuredContent.app.redirect_urls).toEqual(["http://localhost:5173/"]);
});

test("1-click inline join works on Open communities and fails closed on Approval/Paid", async () => {
  const { t, communityId, visitor, authSite, grant, oauth, request } = await setup();
  const context = api.connectedApps.getConnectedAppAuthorizeContext;
  const approve = api.connectedApps.approveConnectedAppAuthorization;

  // Approval-required community cannot inline-join.
  await t.run(ctx => ctx.db.patch(communityId, { entryPolicy: "approval" }));
  expect(await visitor.query(context, { ...authSite, scope: full })).toMatchObject({
    ok: true, can_join_inline: false, already_approved: false, access: { allowed: false },
  });
  await expect(visitor.mutation(approve, { ...authSite, scope: full, joinCommunity: true }))
    .rejects.toThrow("oauth_member_access_denied");

  // Paid community cannot inline-join.
  await t.run(ctx => ctx.db.patch(communityId, { entryPolicy: "paid_subscription" }));
  expect(await visitor.query(context, { ...authSite, scope: full })).toMatchObject({
    ok: true, can_join_inline: false, access: { allowed: false },
  });
  await expect(visitor.mutation(approve, { ...authSite, scope: full, joinCommunity: true }))
    .rejects.toThrow("oauth_member_access_denied");

  // Open community allows 1-click join + authorize in one atomic step.
  await t.run(ctx => ctx.db.patch(communityId, { entryPolicy: "open" }));
  expect(await visitor.query(context, { ...authSite, scope: full })).toMatchObject({
    ok: true, can_join_inline: true, already_approved: false, access: { allowed: false },
  });
  const approved = await visitor.mutation(approve, { ...authSite, scope: full, joinCommunity: true });
  const exchanged = await oauth(tokenPath, grant(approved.code));
  expect(exchanged.status).toBe(200);
  const payload = await exchanged.json();
  expect(payload.expires_in).toBe(14400);
  expect((await request(payload.member_token)).status).toBe(200);

  // Returning citizen on the exact same scopes gets remembered consent (0-click return).
  expect(await visitor.query(context, { ...authSite, scope: full })).toMatchObject({
    ok: true, already_approved: true, can_join_inline: false, access: { allowed: true },
  });
});

test("remembered consent never widens scopes and resets on generation bump or user revocation", async () => {
  const { t, member, authSite, approveSite, grant, oauth, clientId, communityId } = await setup();
  const context = api.connectedApps.getConnectedAppAuthorizeContext;

  // Approve only member:read first.
  const code = (await approveSite(read)).code;
  const exchanged = await oauth(tokenPath, grant(code));
  expect(exchanged.status).toBe(200);

  // Same scope is remembered; wider scopes are NOT remembered.
  expect(await member.query(context, { ...authSite, scope: read })).toMatchObject({ ok: true, already_approved: true });
  expect(await member.query(context, { ...authSite, scope: full })).toMatchObject({ ok: true, already_approved: false });

  // Normal logout still remembers prior consent when user clicks Sign in again.
  const payload = await exchanged.json();
  await oauth(revokePath, { client_id: clientId, token: payload.member_token });
  expect(await member.query(context, { ...authSite, scope: read })).toMatchObject({ ok: true, already_approved: true });

  // Explicit user_revoked or app generation bump resets remembered consent.
  await t.run(async ctx => {
    const appRow = await ctx.db.query("connectedApps").withIndex("by_appId", q => q.eq("appId", clientId)).unique();
    expect(appRow?.appUrl).toBeUndefined();
    await ctx.db.patch(appRow!._id, { memberSessionGeneration: (appRow!.memberSessionGeneration ?? 0) + 1 });
  });
  expect(await member.query(context, { ...authSite, scope: read })).toMatchObject({ ok: true, already_approved: false });
  expect(communityId).toBeTruthy();
});

test("public config exposes canonical admission policy and sellable paid plans only when Connect is active", async () => {
  vi.stubEnv("ARX_PUBLIC_APP_URL", "https://www.polynet.ai/");
  const { t, communityId, ownerId } = await setup();

  await t.run(ctx => ctx.db.patch(communityId, { entryPolicy: "approval" }));
  const approvalRes = await t.fetch(config, { headers: { origin } });
  expect(approvalRes.status).toBe(200);
  expect((await approvalRes.json()).admission).toEqual({
    entry: "approval",
    selling: false,
    plans: [],
    join_url: "https://www.polynet.ai/c/club",
  });

  // Paid without active Stripe Connect is not selling yet.
  await t.run(async ctx => {
    await ctx.db.patch(communityId, { entryPolicy: "paid_subscription" });
    await ctx.db.insert("communityPricePoints", {
      communityId,
      billingPeriod: "monthly",
      name: "Citizenship",
      amountBaseUnits: 2900,
      currency: "USD",
      currencyDecimals: 2,
      isCurrent: true,
      createdAt: 1,
      updatedAt: 1,
    });
  });
  const notSellingRes = await t.fetch(config, { headers: { origin } });
  expect(notSellingRes.status).toBe(200);
  expect((await notSellingRes.json()).admission).toEqual({
    entry: "paid",
    selling: false,
    plans: [],
    join_url: "https://www.polynet.ai/c/club",
  });

  // Once owner Connect can receive charges, paid admission exposes the sellable plan allowlist.
  await t.run(ctx => ctx.db.insert("userStripeConnectAccounts", {
    userId: ownerId,
    stripeAccountId: "acct_test_123",
    accountType: "express",
    status: "ready",
    detailsSubmitted: true,
    chargesEnabled: true,
    payoutsEnabled: true,
    requirementsCurrentlyDue: [],
    requirementsEventuallyDue: [],
    createdAt: 1,
    updatedAt: 1,
  }));
  const paidRes = await t.fetch(config, { headers: { origin } });
  expect(paidRes.status).toBe(200);
  expect((await paidRes.json()).admission).toEqual({
    entry: "paid",
    selling: true,
    plans: [
      {
        name: "Citizenship",
        key: "member", title: "Citizenship",
        checkout_url: "https://www.polynet.ai/c/club?plan=member&period=monthly",
        price: "$29",
        billing_period: "monthly",
        label: "Join $29/month",
      },
    ],
    join_url: "https://www.polynet.ai/c/club",
  });
});

test("a connected site configured before a rename still gets the current join link", async () => {
  vi.stubEnv("ARX_PUBLIC_APP_URL", "https://www.polynet.ai/");
  const { t, clientId, communityId, owner } = await setup();
  const before = await owner.query(api.communityLifecycle.getCommunitySettings, { communityId });
  await owner.mutation(api.communityLifecycle.saveCommunitySettings, {
    communityId, name: before.name, slug: "renamed-club", expectedSettingsRevision: before.settings_revision,
  });
  const res = await t.fetch(config, { headers: { origin } });
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({
    client_id: clientId, requested_slug: "club", community: { slug: "renamed-club" },
    admission: { entry: "open", join_url: "https://www.polynet.ai/c/renamed-club" },
  });
  noCors(await t.fetch(config, { headers: { origin: "https://other.example.com" } }));
});
