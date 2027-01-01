// Files, reactions and edits on posts in PolyNet for Mac, end to end: every
// request goes through the real web edge into the real Convex routes, as the
// Mac's do. Synthetic people, words and bytes only.
import { afterEach, expect, test, vi } from "vitest";
import { fixture, read } from "../tests/connectedAppMemberTestHelper";
import { handleEdgeRequest } from "../workers/polynet-edge/src/index";
import { api, internal } from "./_generated/api";
import { pkceS256Challenge } from "./connectedApps";

const hour = 3600_000;
const minute = 61_000;
const origin = "http://127.0.0.1:47615";
const redirectUri = origin + "/connected";
const verifier = "v".repeat(43);
const secret = "synthetic-edge-secret";
const site = "https://synthetic.convex.site";
const storage = "https://some-deployment.convex.cloud/api/storage/";
const write = "member:read member:write";
const consent = api.connectedApps.approveConnectedAppAuthorization;
const authorize = api.connectedApps.getConnectedAppAuthorizeContext;
const posting = { desktopPosting: true, scope: write };
const uuid = () => crypto.randomUUID();

// A complete PNG header, 3 by 2, then `tail` so that two files can differ.
const png = (tail = 0) => new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 3, 0, 0, 0, 2, 8, 6, 0, 0, 0, tail]);

afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

async function world() {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.stubEnv("ARX_AUTH_BRIDGE_SECRET", secret);
  const f = await fixture();
  const { t, communityId, ownerId, userId, membershipId, owner, member } = f;
  const hooks: { upload?: () => Promise<unknown> | unknown; download?: () => Promise<unknown> | unknown } = {};
  // The edge, Convex's own routes, and the storage provider behind them.
  vi.stubGlobal("fetch", async (input: string, init: RequestInit = {}) => {
    if (input.startsWith(storage + "upload")) {
      const bytes = await new Response(init.body).arrayBuffer();
      const type = new Headers(init.headers).get("content-type")!;
      const storageId = await t.run(async ctx => {
        const id = await ctx.storage.store(new Blob([bytes], { type }));
        // convex-test leaves out the content type that real storage records.
        await ctx.db.patch(id as any, { contentType: type } as any);
        return id;
      });
      await hooks.upload?.();
      return Response.json({ storageId });
    }
    if (input.startsWith(storage)) {
      expect(init.redirect).toBe("error");
      const bytes = await t.run(async ctx => {
        const row = (await ctx.db.system.query("_storage").collect()).find(item => item.sha256 === input.slice(storage.length));
        return row ? (await ctx.storage.get(row._id))!.arrayBuffer() : null;
      });
      const answer = await hooks.download?.();
      return answer instanceof Response ? answer : new Response(bytes);
    }
    return t.fetch(input.slice(site.length), { ...init, duplex: "half" } as RequestInit);
  });
  const rooms = await t.run(async ctx => {
    const base = { communityId, accessMode: "all_members", status: "active", postingPolicy: "members", createdAt: 1, updatedAt: 1 } as const;
    const general = await ctx.db.insert("communityChannels", { ...base, slug: "general", name: "General", position: 0, systemRole: "general" });
    const crew = await ctx.db.insert("communityChannels", { ...base, slug: "crew", name: "Crew", position: 1 });
    const pod = await ctx.db.insert("communityChannels", { ...base, slug: "pod", name: "Pod", position: 2, accessMode: "restricted" });
    const seat = await ctx.db.insert("communityChannelParticipants", { communityId, channelId: pod, principalKey: "user:" + userId, membershipId,
      membershipActivationSequence: 1, status: "active", createdByUserId: ownerId, createdAt: 1, updatedAt: 1 });
    return { general, crew, pod, seat };
  });
  const app = await owner.mutation(api.connectedApps.registerPublicConnectedApp, {
    communityId, origin, name: "PolyNet for Mac", redirectPaths: ["/connected", "/"] });
  const auth = { clientId: app.client_id, redirectUri, codeChallenge: await pkceS256Challenge(verifier), codeChallengeMethod: "S256",
    scope: read, desktopRenewal: true, desktopMedia: true };
  const env = { VITE_CONVEX_SITE_URL: site, ARX_AUTH_BRIDGE_SECRET: secret };
  const call = (path: string, init: { token?: string; body?: object; key?: string; origin?: string; headers?: Record<string, string>; bytes?: BodyInit } = {}) =>
    handleEdgeRequest(new Request("https://www.polynet.ai/apps/v1/" + path, {
      method: init.body || init.bytes !== undefined ? "POST" : "GET", headers: { origin: init.origin ?? origin,
        ...(init.body ? { "content-type": "application/json", "idempotency-key": init.key ?? uuid() } : {}),
        ...(init.token ? { authorization: "Bearer " + init.token } : {}), ...init.headers },
      ...(init.body ? { body: JSON.stringify(init.body) } : init.bytes !== undefined ? { body: init.bytes } : {}),
    }), env);
  const redeem = (code: string) => call("oauth/token", { body: { grant_type: "authorization_code", client_id: app.client_id,
    redirect_uri: redirectUri, code, code_verifier: verifier } });
  const connect = async (more: object = posting, subject = member) =>
    ok(await redeem((await subject.mutation(consent, { ...auth, ...more })).code));
  const refresh = (refresh_token: string) => call("oauth/token", { body: { grant_type: "refresh_token", client_id: app.client_id, refresh_token } });
  const where = (mac: any, channel: string = rooms.general) => ({ posting_id: mac.posting_id, channel_id: channel });
  const upload = (mac: any, more: { bytes?: BodyInit; key?: string; channel?: string; root?: string; type?: string; name?: string; headers?: Record<string, string> } = {}) =>
    call("member/attachments", { token: mac.member_token, bytes: more.bytes ?? png(), headers: {
      "idempotency-key": more.key ?? uuid(), "x-polynet-posting-id": mac.posting_id, "x-polynet-channel-id": more.channel ?? rooms.general,
      ...(more.root ? { "x-polynet-root-id": more.root } : {}), "x-polynet-file-name": encodeURIComponent(more.name ?? "café plan.png"),
      "content-type": more.type ?? "image/png", ...more.headers } });
  const file = async (mac: any, more: Parameters<typeof upload>[1] = {}) => (await ok(await upload(mac, more), 201)).attachment;
  const post = (mac: any, body: object, key?: string, slug = "general") => call(`member/channels/${slug}/threads`, { token: mac.member_token, key,
    body: { ...where(mac, slug === "general" ? rooms.general : slug === "crew" ? rooms.crew : rooms.pod), ...body } });
  const reply = (mac: any, root: string, body: object, key?: string) =>
    call(`member/threads/${root}/replies`, { token: mac.member_token, key, body: { ...where(mac), ...body } });
  const react = (mac: any, body: object, key?: string) => call("member/reactions", { token: mac.member_token, key,
    body: { target_type: "root", emoji: "👍", on: true, ...where(mac), ...body } });
  const edit = (mac: any, body: object, key?: string) => call("member/edits", { token: mac.member_token, key,
    body: { target_type: "root", expected_edited_at_ms: null, ...where(mac), ...body } });
  const thread = async (mac: any, id: string) => ok(await call("member/threads/" + id, { token: mac.member_token }));
  const download = (mac: any, id: string, from = origin) => call("member/attachments/" + id, { token: mac.member_token, origin: from });
  const files = () => t.run(ctx => ctx.db.query("communityInteractionAttachments").collect());
  const blobs = async () => (await t.run(ctx => ctx.db.system.query("_storage").collect())).length;
  const advance = (ms: number) => vi.setSystemTime(Date.now() + ms);
  const studio = (subject: typeof owner, args: object): Promise<any> => subject.mutation(api.communityInteractions.createCommunityInteractionComposerMessage,
    { communityId, channelId: rooms.general, idempotencyKey: uuid(), ...args } as any);
  return { ...f, ...rooms, mac: app, auth, hooks, call, redeem, connect, refresh, where, upload, file, post, reply, react, edit, thread,
    download, files, blobs, advance, studio };
}

async function ok(response: Response, status = 200) {
  const body = await response.json();
  expect([response.status, body.error]).toEqual([status, undefined]);
  return body;
}
async function refused(response: Response, status: number, code: string) {
  const body = await response.json();
  expect([response.status, body.error?.code]).toEqual([status, code]);
}

test.each([[true, true], [false, false], [true, false], [false, true]])(
  "a media approval keeps one ID through renewal (members %s, read sync %s)", async (desktopMembers, desktopReadSync) => {
    const { member, auth, connect, refresh, advance, call } = await world();
    expect((await ok(await call("public/config?community=club"))).desktop_media).toBe(true);
    for (const more of [{}, posting]) {
      expect(await member.query(authorize, { ...auth, ...more })).toMatchObject({ ok: true, already_approved: false });
      const short = await connect({ ...more, desktopMembers, desktopReadSync, desktopRenewal: false });
      expect(short.media_id).toMatch(/^[a-zA-Z0-9_-]{1,128}$/);
      expect(short).not.toHaveProperty("refresh_token");
      const mac = await connect({ ...more, desktopMembers, desktopReadSync });
      expect(mac).toMatchObject({ community: { slug: "club" }, scope: "scope" in more ? write : read });
      expect(["posting_id" in mac, "directory_id" in mac, "read_sync_id" in mac]).toEqual(["scope" in more, desktopMembers, desktopReadSync]);
      const row = (await member.query(api.connectedApps.listMyDesktopSignIns, {})).signIns.find(item => item.id === mac.media_id);
      expect(row).toMatchObject({ media: true });
      advance(4 * hour);
      const next = await ok(await refresh(mac.refresh_token));
      expect([next.media_id, next.posting_id, next.directory_id, next.read_sync_id]).toEqual([mac.media_id, mac.posting_id, mac.directory_id, mac.read_sync_id]);
      await member.mutation(api.connectedApps.revokeMyDesktopSignIn, { sessionId: mac.media_id });
      await refused(await call("member/channels", { token: next.member_token }), 401, "member_session_invalid");
    }
  });

test("a media approval is tied to its seat and callback, and no other client can ask for one", async () => {
  const { t, owner, member, communityId, membershipId, app, auth, redeem } = await world();
  const { code } = await member.mutation(consent, auth);
  const activation = (activationSequence: number) => t.run(ctx => ctx.db.patch(membershipId, { activationSequence }));
  await activation(2);
  expect((await redeem(code)).status).toBe(400);
  await activation(0.5);
  await expect(member.mutation(consent, auth)).rejects.toThrow("oauth_member_access_denied");
  await activation(1);
  const web = await owner.mutation(api.connectedApps.registerPublicConnectedApp, {
    communityId, origin: "https://app.example.com", name: "Site", redirectPaths: ["/connected"] });
  for (const more of [{ clientId: app.app_id, redirectUri: "https://example.com/callback" }, { redirectUri: origin + "/" },
    { scope: read + " guide:chat" }, { scope: write }, { clientId: web.client_id, redirectUri: web.redirect_urls[0] }]) {
    const request = { ...auth, desktopRenewal: false, ...more };
    expect(await member.query(authorize, request)).toEqual({ ok: false, error: "invalid_scope" });
    await expect(member.mutation(consent, request)).rejects.toThrow("oauth_invalid_scope");
  }
});

test("a file goes from the Mac to a post and a reply, and comes back only as bytes", async () => {
  const w = await world();
  const { t, connect, file, post, reply, thread, download, call, files, studio, owner } = w;
  const mac = await connect();
  const one = await file(mac);
  expect(one).toEqual({ id: expect.any(String), name: "café plan.png", mime: "image/png", size: png().length, width: 3, height: 2 });
  // Nothing is said until Send.
  expect(await t.run(ctx => ctx.db.query("communityInteractionRoots").collect())).toEqual([]);
  await refused(await download(mac, one.id), 404, "resource_not_found");
  const two = await file(mac, { bytes: "plain words", type: "text/plain", name: "notes.txt" });
  expect(two).toEqual({ id: expect.any(String), name: "notes.txt", mime: "application/octet-stream", size: 11 });
  const root = await ok(await post(mac, { text: "", attachment_ids: [one.id, two.id] }), 201);
  expect(root).toMatchObject({ text: "", preview: "Shared attachments: café plan.png, notes.txt", via_ai: false, edited_at_ms: null, has_files: true, attachments: [one, two] });
  expect(await thread(mac, root.id)).toEqual(root);

  const three = await file(mac, { root: root.id, bytes: png(3) });
  const answer = await ok(await reply(mac, root.id, { text: "And this", attachment_ids: [three.id] }), 201);
  expect(answer).toMatchObject({ thread_id: root.id, text: "And this", has_files: true, attachments: [three] });
  const replies = await ok(await call(`member/threads/${root.id}/replies`, { token: mac.member_token }));
  expect(replies.items).toEqual([answer]);

  for (const [id, bytes] of [[one.id, png()], [three.id, png(3)]] as const) {
    const response = await download(mac, id);
    expect(response.status).toBe(200);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
    expect(Object.fromEntries(response.headers as any)).toMatchObject({ "content-type": "application/octet-stream", "cache-control": "private, no-store",
      "x-content-type-options": "nosniff", "content-disposition": "attachment; filename*=UTF-8''caf%C3%A9%20plan.png", "access-control-allow-origin": origin });
    expect(response.headers.has("location")).toBe(false);
  }
  const quiet = (await studio(owner, { text: "No files here" })).interaction.root_id;
  expect(await thread(mac, quiet)).toMatchObject({ text: "No files here", has_files: false, attachments: [], edited_at_ms: null });
  const stored = await files();
  expect(JSON.stringify([root, answer])).not.toContain("http");
  for (const row of stored) expect(JSON.stringify([root, answer])).not.toContain(row.storageId);
});

test("reading files takes its own approval, never posting, and never another app's token", async () => {
  const w = await world();
  const { t, connect, file, post, download, call, app, mint, member, owner, refresh, advance, upload, react, edit, where } = w;
  const mac = await connect();
  const one = await file(mac);
  const root = await ok(await post(mac, { text: "Look", attachment_ids: [one.id] }), 201);
  const viewer = await connect({}, owner);
  expect((await download(viewer, one.id)).status).toBe(200);
  await refused(await upload({ ...viewer, posting_id: mac.posting_id }), 403, "insufficient_scope");
  for (const send of [react, edit]) await refused(await send({ ...viewer, posting_id: mac.posting_id }, { target_id: root.id, text: undefined, ...(send === edit ? { text: "x", emoji: undefined, on: undefined } : {}) }), 403, "insufficient_scope");

  // Approvals from before this existed learn that there are files, and no more.
  for (const more of [{ desktopMedia: false }, { ...posting, desktopMedia: false }, { ...posting, desktopMedia: false, desktopMembers: true, desktopReadSync: true }]) {
    let old = await connect(more);
    expect(old).not.toHaveProperty("media_id");
    advance(4 * hour);
    old = { ...old, ...await ok(await refresh(old.refresh_token)) };
    expect(old).not.toHaveProperty("media_id");
    const seen = await ok(await call("member/threads/" + root.id, { token: old.member_token }));
    expect(seen).toMatchObject({ text: "Look", has_files: true, edited_at_ms: null });
    expect(seen).not.toHaveProperty("attachments");
    await refused(await download(old, one.id), 403, "insufficient_scope");
    if (!old.posting_id) continue;
    await refused(await upload(old), 403, "insufficient_scope");
    await refused(await post(old, { text: "Hi", attachment_ids: [one.id] }), 403, "insufficient_scope");
    await refused(await react(old, { target_id: root.id }), 403, "insufficient_scope");
    await refused(await edit(old, { target_id: root.id, text: "Changed" }), 403, "insufficient_scope");
    await ok(await post(old, { text: "Words still work" }), 201);
  }

  // Another app in the same community, for the same person.
  const headers = { authorization: "Bearer " + app.secret, "x-polynet-member-token": await mint(member, app, write) };
  const ask = (path: string, body?: object) => handleEdgeRequest(new Request("https://www.polynet.ai/apps/v1/member/" + path, {
    method: body ? "POST" : "GET", headers: { ...headers, ...(body ? { "content-type": "application/json", "idempotency-key": uuid() } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}) }), { VITE_CONVEX_SITE_URL: site, ARX_AUTH_BRIDGE_SECRET: secret });
  await refused(await ask("attachments/" + one.id), 403, "insufficient_scope");
  const plain = await ok(await ask("threads/" + root.id));
  for (const key of ["has_files", "attachments", "edited_at_ms"]) expect(plain).not.toHaveProperty(key);
  const target = { target_type: "root", target_id: root.id };
  expect(await ok(await ask("reactions", { ...target, emoji: "🎉", on: true }))).toEqual({ ...target, reactions: [{ emoji: "🎉", count: 1, reacted: true }] });
  await refused(await ask("reactions", { ...target, emoji: "🎉", on: true, ...where(mac) }), 400, "invalid_request");
  await refused(await ask("edits", { ...target, text: "No", expected_edited_at_ms: null, ...where(mac) }), 400, "invalid_request");
  await refused(await ask("channels/general/threads", { text: "No", attachment_ids: [one.id] }), 400, "invalid_request");
  // A Mac token used from another origin, or without the edge, gets nothing.
  expect((await download(mac, one.id, "https://app.example.com")).status).toBe(401);
  const direct = await t.fetch("/apps/v1/member/attachments/" + one.id, { headers: { origin, authorization: "Bearer " + mac.member_token } });
  await refused(direct, 503, "service_unavailable");
});

test("a download checks the room, the message and the member again, including after storage answers", async () => {
  const w = await world();
  const { t, connect, file, post, reply, download, pod, seat, crew, hooks, membershipId, owner } = w;
  const mac = await connect();
  const inPod = await file(mac, { channel: pod });
  const root = await ok(await post(mac, { text: "Pod only", attachment_ids: [inPod.id] }, uuid(), "pod"), 201);
  expect((await download(mac, inPod.id)).status).toBe(200);
  // Owning the community is no seat in a pod.
  await refused(await download(await connect({}, owner), inPod.id), 404, "resource_not_found");
  hooks.download = () => t.run(ctx => ctx.db.patch(seat, { status: "revoked" }));
  await refused(await download(mac, inPod.id), 404, "resource_not_found");
  hooks.download = undefined;
  await refused(await download(mac, inPod.id), 404, "resource_not_found");
  await t.run(ctx => ctx.db.patch(seat, { status: "active" }));
  for (const answer of [new Response("gone", { status: 500 }), new Response(null, { status: 302, headers: { location: "https://evil.example" } })]) {
    hooks.download = () => answer;
    const response = await download(mac, inPod.id);
    expect(response.headers.has("location")).toBe(false);
    await refused(response, 503, "service_unavailable");
  }
  hooks.download = undefined;
  const change = (patch: object) => t.run(ctx => ctx.db.patch(root.id, patch));
  for (const patch of [{ status: "hidden" }, { visibilityScope: "admin" }, { channelId: crew }]) {
    await change(patch);
    await refused(await download(mac, inPod.id), 404, "resource_not_found");
    await change({ status: "live", visibilityScope: "community", channelId: pod });
  }
  expect((await download(mac, inPod.id)).status).toBe(200);

  const first = await ok(await post(mac, { text: "Open room" }), 201);
  const under = await file(mac, { root: first.id });
  await ok(await reply(mac, first.id, { text: "", attachment_ids: [under.id] }), 201);
  expect((await download(mac, under.id)).status).toBe(200);
  await t.run(ctx => ctx.db.patch(first.id, { status: "deleted" }));
  await refused(await download(mac, under.id), 404, "resource_not_found");
  for (const id of ["nothing", root.id]) await refused(await download(mac, id), 404, "resource_not_found");
  await t.run(ctx => ctx.db.patch(membershipId, { state: "left" }));
  await refused(await download(mac, inPod.id), 403, "member_access_denied");
});

test("an upload is retried once, bounded, typed by its bytes, and leaves nothing behind when refused", async () => {
  const w = await world();
  const { t, connect, upload, file, files, blobs, hooks, member, owner, studio, seat, pod, advance, crew } = w;
  const mac = await connect();
  const key = uuid();
  const one = await file(mac, { key });
  expect((await ok(await upload(mac, { key }))).attachment).toEqual(one);
  expect((await ok(await upload(mac, { key: key.toUpperCase() }))).attachment).toEqual(one);
  expect([(await files()).length, await blobs()]).toEqual([1, 1]);
  for (const more of [{ name: "other.png" }, { channel: crew }, { bytes: "words", type: "text/plain" }]) {
    await refused(await upload(mac, { key, ...more }), 409, "idempotency_key_conflict");
  }
  await t.run(ctx => ctx.db.patch(one.id, { storageId: undefined }));
  await refused(await upload(mac, { key }), 409, "operation_in_progress");
  await t.run(ctx => ctx.db.delete(one.id));
  const before = await blobs();

  const malformed: [Parameters<typeof upload>[1], number, string][] = [
    [{ headers: { "idempotency-key": "not-a-uuid" } }, 400, "invalid_idempotency_key"],
    [{ headers: { "x-polynet-posting-id": "nope" } }, 400, "invalid_request"],
    [{ headers: { "x-polynet-channel-id": "" } }, 400, "invalid_request"],
    [{ headers: { "x-polynet-file-name": "%E0%A4%A" } }, 400, "invalid_request"],
    [{ headers: { "x-polynet-file-name": "" } }, 400, "invalid_request"],
    [{ name: "a".repeat(256) }, 400, "invalid_request"],
    [{ name: "first\nsecond" }, 400, "invalid_request"],
    [{ name: "folder/file.txt" }, 400, "invalid_request"],
    [{ bytes: "" }, 400, "invalid_request"],
    [{ bytes: "<script>", type: "image/png" }, 415, "unsupported_media_type"],
    [{ bytes: new Uint8Array(5 * 1024 * 1024 + 1), type: "text/plain" }, 413, "payload_too_large"],
    [{ headers: { "x-polynet-posting-id": uuid() } }, 409, "posting_approval_changed"],
    [{ channel: "nowhere" }, 404, "resource_not_found"], [{ root: "nowhere" }, 404, "resource_not_found"],
  ];
  for (const [more, status, code] of malformed) await refused(await upload(mac, more), status, code);

  const closed = (await studio(owner, { text: "Closed" })).interaction.root_id;
  // The thread is in General, whatever room the header says.
  await refused(await upload(mac, { root: closed, channel: crew }), 404, "resource_not_found");
  await t.run(ctx => ctx.db.patch(closed, { lockedAt: 1 }));
  await refused(await upload(mac, { root: closed }), 403, "participation_denied");
  await t.run(ctx => ctx.db.patch(crew, { postingPolicy: "managers" }));
  await refused(await upload(mac, { channel: crew }), 403, "participation_denied");
  // An owner uses the Mac as a member, without manager access.
  await refused(await upload(await connect(posting, owner), { channel: pod }), 404, "resource_not_found");

  // Access lost while the bytes were on their way.
  hooks.upload = () => t.run(ctx => ctx.db.patch(seat, { status: "revoked" }));
  await refused(await upload(mac, { channel: pod }), 404, "resource_not_found");
  hooks.upload = () => member.mutation(api.connectedApps.revokeMyDesktopSignIn, { sessionId: mac.media_id });
  await refused(await upload(mac), 401, "member_session_invalid");
  hooks.upload = undefined;
  expect((await files()).filter(row => row.status !== "failed")).toEqual([]);
  expect(await blobs()).toBe(before);

  const next = await connect();
  for (let i = 0; i < 16; i++) await file(next, { bytes: png(i) });
  await refused(await upload(next), 429, "rate_limited");
  advance(31 * 60_000);
  for (const row of await files()) await t.mutation(internal.communityAttachmentUploads.cleanupInternal, { attachmentId: row._id });
  expect(await blobs()).toBe(before);
  await file(next);
});

test("Send claims each file once, for the person, approval, room and thread it was uploaded for", async () => {
  const w = await world();
  const { t, connect, file, post, reply, files, advance, refresh, owner, studio, communityId, general } = w;
  const mac = await connect();
  const one = await file(mac);
  const root = (await studio(owner, { text: "Question" })).interaction.root_id;
  const other = (await studio(owner, { text: "Another" })).interaction.root_id;
  const forReply = await file(mac, { root });
  const unavailable = async (response: Promise<Response>) => refused(await response, 409, "attachment_unavailable");
  const second = await connect();
  const theirs = await file(await connect(posting, owner));
  const web = await t.mutation(internal.communityAttachmentUploads.prepareInternal, { ownerId: w.userId, communityId, channelId: general, messageKey: "web", name: "web.png", mime: "image/png" });
  const late = await file(mac);
  await t.run(ctx => ctx.db.patch(late.id, { uploadExpiresAt: Date.now() }));
  await unavailable(post(second, { text: "", attachment_ids: [one.id] }));
  await unavailable(post(mac, { text: "", attachment_ids: [one.id] }, uuid(), "crew"));
  await unavailable(reply(mac, root, { text: "", attachment_ids: [one.id] }));
  await unavailable(reply(mac, other, { text: "", attachment_ids: [forReply.id] }));
  for (const id of [forReply.id, theirs.id, web.attachmentId, late.id, "nothing", root]) await unavailable(post(mac, { text: "Hi", attachment_ids: [id] }));
  // One bad file holds back the whole message.
  await unavailable(post(mac, { text: "Hi", attachment_ids: [one.id, theirs.id] }));
  for (const body of [{ text: "" }, { text: "", attachment_ids: [] }, { text: "", attachment_ids: [one.id, one.id] }, { text: "", attachment_ids: one.id },
    { text: "", attachment_ids: [1] }, { text: "@sam", attachment_ids: [one.id] }, { text: "a", attachment_ids: Array.from({ length: 9 }, (_, i) => "f" + i) }]) {
    await refused(await post(mac, body), 400, "invalid_request");
  }
  expect((await files()).every(row => row.status === "pending")).toBe(true);

  // A lost reply is asked for again, here after the credentials rotated too.
  const key = uuid(), body = { text: "", attachment_ids: [one.id] };
  const sent = await ok(await post(mac, body, key), 201);
  expect(sent.attachments).toEqual([one]);
  expect(await ok(await post(mac, body, key), 201)).toEqual(sent);
  await refused(await post(mac, { text: "", attachment_ids: [late.id] }, key), 409, "idempotency_key_conflict");
  advance(minute);
  await unavailable(post(mac, body));
  advance(4 * hour);
  const renewed = { ...mac, ...await ok(await refresh(mac.refresh_token)) };
  expect(await ok(await post(renewed, body, key), 201)).toEqual(sent);
  const mine = (await t.run(ctx => ctx.db.query("communityInteractionRoots").collect())).filter(row => row.actorUserId === w.userId);
  expect(mine).toHaveLength(1);
});

test("a reaction is set exactly, in the right room, and answers with the post as it is now", async () => {
  const { t, connect, react, reply, owner, studio, crew, thread, call } = await world();
  const mac = await connect();
  const root = (await studio(owner, { text: "Ship it?" })).interaction.root_id;
  const key = uuid(), target = { target_type: "root", target_id: root };
  expect(await ok(await react(mac, target, key))).toEqual({ ...target, reactions: [{ emoji: "👍", count: 1, reacted: true }] });
  await owner.mutation(api.communityInteractions.toggleCommunityInteractionReaction, { targetType: "root", targetId: root, emoji: "👍" });
  const both = { ...target, reactions: [{ emoji: "👍", count: 2, reacted: true }] };
  expect(await ok(await react(mac, target, key))).toEqual(both);
  expect(await ok(await react(mac, target))).toEqual(both);
  expect(await ok(await react(mac, { ...target, on: false }))).toEqual({ ...target, reactions: [{ emoji: "👍", count: 1, reacted: false }] });
  // Reacting is not an edit.
  expect((await thread(mac, root)).edited_at_ms).toBeNull();
  const answer = await ok(await reply(mac, root, { text: "Yes" }), 201);
  expect((await ok(await react(mac, { target_type: "reply", target_id: answer.id, emoji: "🎉" }))).reactions).toEqual([{ emoji: "🎉", count: 1, reacted: true }]);

  await refused(await react(mac, { ...target, channel_id: crew }), 404, "resource_not_found");
  await refused(await react(mac, { ...target, target_type: "reply" }), 404, "resource_not_found");
  await refused(await react(mac, { ...target, on: false }, key), 409, "idempotency_key_conflict");
  for (const more of [{ channel_id: undefined }, { posting_id: undefined }, { emoji: "ok" }, { extra: 1 }]) await refused(await react(mac, { ...target, ...more }), 400, "invalid_request");
  await refused(await call("member/reactions", { token: mac.member_token, body: { ...target, emoji: "👍", on: true } }), 403, "insufficient_scope");
  const next = await connect();
  await refused(await react({ ...next, posting_id: mac.posting_id }, target, key), 409, "posting_approval_changed");
  await t.run(ctx => ctx.db.patch(root, { status: "hidden" }));
  for (const again of [key, uuid()]) await refused(await react(mac, target, again), 404, "resource_not_found");
});

test("an author edits their own words, once per version, and the files stay", async () => {
  const { t, connect, file, post, reply, edit, react, thread, download, member, owner, advance, studio, call } = await world();
  const mac = await connect();
  const one = await file(mac);
  const root = await ok(await post(mac, { text: "", attachment_ids: [one.id] }), 201);
  advance(1000);
  await ok(await react(mac, { target_id: root.id }));
  const key = uuid(), body = { target_id: root.id, text: " First\r\nwords " };
  const first = await ok(await edit(mac, body, key));
  expect(first).toMatchObject({ id: root.id, text: "First\nwords", edited_at_ms: Date.now(), has_files: true, attachments: [one],
    created_at_ms: root.created_at_ms, reactions: [{ emoji: "👍", count: 1, reacted: true }], channel_id: root.channel_id, reply_count: 0 });
  expect(await thread(mac, root.id)).toEqual(first);
  expect((await download(mac, one.id)).status).toBe(200);
  expect(await ok(await edit(mac, body, key))).toEqual(first);
  await refused(await edit(mac, { ...body, text: "Different" }, key), 409, "idempotency_key_conflict");
  await refused(await edit(mac, { target_id: root.id, text: "Over an old version" }), 409, "edit_conflict");

  // An edit in Studio in the very same millisecond is still a new version.
  await member.mutation(api.communityInteractions.editCommunityInteractionMessage, { targetType: "root", targetId: root.id, text: "From the web" });
  const web = await thread(mac, root.id);
  expect(web).toMatchObject({ text: "From the web", edited_at_ms: first.edited_at_ms + 1, attachments: [one] });
  await refused(await edit(mac, { target_id: root.id, text: "Stale", expected_edited_at_ms: first.edited_at_ms }), 409, "edit_conflict");
  // A retry of an edit that landed reports the post as it is now.
  expect(await ok(await edit(mac, body, key))).toEqual(web);
  const both = await Promise.all(["A", "B"].map(text => edit(mac, { target_id: root.id, text, expected_edited_at_ms: web.edited_at_ms })));
  expect(both.map(response => response.status).sort()).toEqual([200, 409]);

  const answer = await ok(await reply(mac, root.id, { text: "Typo" }), 201);
  expect(await ok(await edit(mac, { target_type: "reply", target_id: answer.id, text: "Fixed" }))).toMatchObject({ id: answer.id, thread_id: root.id, text: "Fixed", edited_at_ms: Date.now() });
  const changes = await ok(await call("member/changes", { token: mac.member_token }));
  expect(JSON.stringify(changes)).toContain("reply.updated");
  const theirs = (await studio(owner, { text: "Not yours" })).interaction.root_id;
  await refused(await edit(mac, { target_id: theirs, text: "Mine now" }), 403, "participation_denied");
  // What the guide wrote for someone stays the guide's.
  await t.run(ctx => ctx.db.patch(answer.id, { actorType: "community_agent" }));
  await refused(await edit(mac, { target_type: "reply", target_id: answer.id, text: "Mine now", expected_edited_at_ms: answer.edited_at_ms }), 403, "participation_denied");
});

test("an edit adds no mention, keeps the ones there, and needs the current approval and room", async () => {
  const w = await world();
  const { t, connect, edit, thread, studio, member, ownerId, crew, pod, seat } = w;
  const mac = await connect();
  const id = (await studio(member, { text: "Thanks @owner, see <b>this</b>", mentions: [{ userId: "owner" }] })).interaction.root_id;
  const mentions = () => t.run(ctx => ctx.db.query("communityInteractionMentions").collect());
  expect(await mentions()).toHaveLength(1);
  for (const text of ["Hi @sam", "Hi @owner and @everybody", "@everyone", "Hi <i>you</i>", "![x](https://example.com/x.png)", "(@sam)", "@!"]) {
    await refused(await edit(mac, { target_id: id, text }), 400, "invalid_request");
  }
  for (const more of [{ text: "" }, { text: " \n" }, { text: "a\0" }, { text: "a".repeat(8001) }, { expected_edited_at_ms: undefined }, { expected_edited_at_ms: -1 },
    { expected_edited_at_ms: "0" }, { target_type: "post" }, { channel_id: undefined }, { posting_id: "x" }, { attachment_ids: [] }]) {
    await refused(await edit(mac, { target_id: id, text: "Fine", ...more }), 400, "invalid_request");
  }
  expect((await thread(mac, id)).edited_at_ms).toBeNull();
  const kept = await ok(await edit(mac, { target_id: id, text: "Thank you @Owner! Write me at me@example.com about <b>this" }));
  expect(kept.text).toContain("@Owner!");
  expect((await mentions()).map(row => [row.mentionedUserId, row.notifyState])).toEqual([[ownerId, "pending"]]);

  const expected_edited_at_ms = kept.edited_at_ms;
  await refused(await edit(mac, { target_id: id, text: "x", expected_edited_at_ms, channel_id: crew }), 404, "resource_not_found");
  await refused(await edit(mac, { target_type: "reply", target_id: id, text: "x", expected_edited_at_ms }), 404, "resource_not_found");
  const next = await connect();
  const key = uuid();
  await refused(await edit({ ...next, posting_id: mac.posting_id }, { target_id: id, text: "x", expected_edited_at_ms }, key), 409, "posting_approval_changed");
  const inPod = (await studio(member, { text: "In the pod", channelId: pod })).interaction.root_id;
  const body = { target_id: inPod, channel_id: pod, text: "Still in the pod" };
  await ok(await edit(mac, body, key));
  await t.run(ctx => ctx.db.patch(seat, { status: "revoked" }));
  for (const again of [key, uuid()]) await refused(await edit(mac, body, again), 404, "resource_not_found");
  await member.mutation(api.connectedApps.revokeMyDesktopSignIn, { sessionId: mac.media_id });
  await refused(await edit(mac, { target_id: id, text: "x", expected_edited_at_ms }), 401, "member_session_invalid");
});

test("a Mac edit cannot multiply an existing mention or change the address of an embedded image", async () => {
  const { connect, studio, member, edit, thread } = await world();
  const mac = await connect();
  const text = "Thanks @owner ![map](https://example.com/a.png)";
  const id = (await studio(member, { text, mentions: [{ userId: "owner" }] })).interaction.root_id;
  for (const extra of [text + " @owner", text.replace("/a.png", "/b.png")]) {
    await refused(await edit(mac, { target_id: id, text: extra }), 400, "invalid_request");
  }
  expect((await thread(mac, id)).text).toEqual(text);
});

test("only the Mac's origin is told it may send the file headers", async () => {
  const { owner, communityId } = await world();
  await owner.mutation(api.connectedApps.registerPublicConnectedApp, { communityId, origin: "https://app.example.com", name: "Site", redirectPaths: ["/"] });
  const preflight = async (from: string) => (await handleEdgeRequest(new Request("https://www.polynet.ai/apps/v1/member/attachments", {
    method: "OPTIONS", headers: { origin: from } }), { VITE_CONVEX_SITE_URL: site, ARX_AUTH_BRIDGE_SECRET: secret })).headers.get("access-control-allow-headers");
  expect(await preflight(origin)).toContain("X-Polynet-Posting-Id");
  expect(await preflight("https://app.example.com")).not.toContain("X-Polynet-Posting-Id");
});

test("an interrupted post can replace one expired upload and still use the original message key", async () => {
  const { connect, post, file, upload, advance, t, thread } = await world();
  const mac = await connect(), key = uuid(), postKey = uuid();
  const oldest = await file(mac, { key });
  advance(10 * 60_000);
  const other = uuid(), fresh = await file(mac, { key: other, bytes: png(2) });
  advance(21 * 60_000);
  const send = (first: string) => post(mac, { text: "", attachment_ids: [first, fresh.id] }, postKey);
  await refused(await send(oldest.id), 409, "attachment_unavailable");
  const replacement = await file(mac, { key });
  expect(replacement.id).not.toEqual(oldest.id);
  expect((await ok(await upload(mac, { key: other, bytes: png(2) }))).attachment).toEqual(fresh);
  const sent = await ok(await send(replacement.id), 201);
  expect(sent.attachments.map((a: { id: string }) => a.id).sort()).toEqual([fresh.id, replacement.id].sort());
  expect(await ok(await send(replacement.id), 201)).toEqual(sent);
  expect(await t.run(ctx => ctx.db.query("communityInteractionRoots").collect())).toHaveLength(1);
  const reader = await connect({ desktopMedia: false, scope: read });
  const preview = await thread(reader, sent.id);
  expect(preview).toMatchObject({ has_files: true, text: "", preview: "Shared attachment" });
  expect(JSON.stringify(preview)).not.toContain("café");
});

test("a file descriptor is only returned for one matching community, room and message", async () => {
  const { connect, file, post, reply, thread, general, crew, t, communityId } = await world();
  const mac = await connect();
  const one = await file(mac);
  const root = await ok(await post(mac, { text: "Map", attachment_ids: [one.id] }), 201);
  const response = await ok(await reply(mac, root.id, { text: "Ready" }), 201);
  const other = await t.run(async ctx => {
    const { _id, _creationTime, ...base } = (await ctx.db.get(communityId))!;
    return ctx.db.insert("communities", { ...base, slug: "different" });
  });
  for (const patch of [{ channelId: crew }, { replyId: response.id }, { communityId: other }]) {
    await t.run(ctx => ctx.db.patch(one.id, patch));
    expect(await thread(mac, root.id)).toMatchObject({ has_files: false, attachments: [] });
    await t.run(ctx => ctx.db.patch(one.id, { channelId: general, replyId: undefined, communityId }));
  }
});
