import { afterEach, expect, test, vi } from "vitest";
import { internal } from "./_generated/api";
import { COMMUNITY_CHANGES_RETENTION_MS } from "./communityChanges";
import { fixture, denied } from "../tests/connectedAppMemberTestHelper";
import { BUDGET_LIMITS } from "../shared/operationCatalog";

afterEach(() => vi.unstubAllEnvs());

const write = "member:read member:write";
const posts = "/channels/general/threads";

async function setup() {
  const f = await fixture();
  const { t, ownerId, communityId, app, member, mint } = f;
  const ids = await t.run(async ctx => {
    const times = { createdAt: 100, updatedAt: 100 };
    const channel = {
      communityId, accessMode: "all_members", status: "active", postingPolicy: "members", ...times,
    } as const;
    const general = await ctx.db.insert("communityChannels", {
      ...channel, slug: "general", name: "General", position: 0, systemRole: "general",
    });
    const announcements = await ctx.db.insert("communityChannels", {
      ...channel, slug: "news", name: "News", position: 1, postingPolicy: "managers", replyPolicy: "managers",
    });
    const pod = await ctx.db.insert("communityChannels", {
      ...channel, slug: "pod", name: "Pod", position: 2, accessMode: "restricted",
    });
    const course = { communityId, createdByUserId: ownerId, name: "Course", sortOrder: 1, ...times };
    const live = await ctx.db.insert("communityResourceModules", { ...course, status: "live" });
    const draft = await ctx.db.insert("communityResourceModules", { ...course, status: "draft" });
    const lesson = {
      communityId, moduleId: live, createdByUserId: ownerId, type: "text", role: "page", title: "Lesson",
      bodyMd: "# Hello", pinned: false, sortOrder: 1, status: "draft", ...times,
    } as const;
    const first = await ctx.db.insert("communityResources", {
      ...lesson, url: "https://youtu.be/dQw4w9WgXcQ",
      lessonLinks: [{ title: "Good", url: "https://example.com/info" }, { title: "Bad", url: "javascript:alert(1)" }],
    });
    const second = await ctx.db.insert("communityResources", { ...lesson, sortOrder: 2, url: "data:text/html,secret" });
    const source = await ctx.db.insert("communityResources", { ...lesson, role: "source" });
    const hidden = await ctx.db.insert("communityResources", { ...lesson, moduleId: draft });
    return { general, announcements, pod, live, draft, first, second, source, hidden };
  });
  const token = await mint(member, app, write);
  const client = (credential = token, secret = app.secret) => {
    const headers = { authorization: "Bearer " + secret, "x-polynet-member-token": credential };
    const get = (path: string) => t.fetch("/apps/v1/member" + path, { headers });
    const post = (path: string, body: unknown, key?: string) => t.fetch("/apps/v1/member" + path, {
      method: "POST", headers: { ...headers, "content-type": "application/json", ...(key ? { "idempotency-key": key } : {}) },
      body: JSON.stringify(body),
    });
    return { get, post };
  };
  return { ...f, ...ids, client, ...client() };
}

async function ok(response: Promise<Response>, status = 200) {
  const result = await response;
  const data = await result.json();
  expect(result.status, JSON.stringify(data)).toBe(status);
  expect(result.headers.get("cache-control")).toBe("private, no-store");
  expect(result.headers.has("access-control-allow-origin")).toBe(false);
  return data;
}

test("member HTTP discussion reads, replies, reactions, receipts and read acknowledgements", async () => {
  const { get, post, general, t, userId, mint, owner, app, client } = await setup();
  const channels = await ok(get("/channels"));
  expect(channels.items).toHaveLength(2);
  expect(channels.items[0]).toEqual({ id: general, slug: "general", name: "General", description: null, section: "shared",
    pod_slug: null, can_post: true, pinned_root_id: null, unread: false, latest_activity_at_ms: null });
  const author = { id: expect.stringMatching(/^pusr_[a-f0-9]{32}$/), name: "member", avatar_url: null, is_self: true, kind: "member" };
  const text = "  **Hello** [world](https://example.com)  ";
  const root = await ok(post(posts, { text }, "create"), 201);
  expect(root).toMatchObject({ author, channel_id: general, channel_slug: "general", text: text.trim(), preview: "Hello world",
    via_ai: false, locked: false, can_reply: true, reply_count: 0, reactions: [] });
  expect(root.author.id).toBe((await ok(get("/me"))).user.id);
  expect(await ok(get("/threads/" + root.id))).toEqual(root);
  expect(await ok(get(posts))).toEqual({ items: [root], next_cursor: null, has_more: false });
  const replies = "/threads/" + root.id + "/replies";
  const reply = await ok(post(replies, { text: "Hi" }, "reply"), 201);
  expect(reply).toMatchObject({ author, thread_id: root.id, text: "Hi", via_ai: false, reactions: [] });
  expect((await ok(get(replies))).items).toEqual([reply]);
  const other = client(await mint(owner, app, write));
  const seen = await ok(other.get(posts));
  expect(seen.items[0].author).toEqual({ ...root.author, is_self: false });
  expect(JSON.stringify(seen)).not.toContain(userId);
  expect(JSON.stringify(seen)).not.toContain("@example.com");
  expect((await ok(other.get("/channels"))).items[0].unread).toBe(true);
  const mark = "/channels/general/mark_read";
  const ack = await ok(other.post(mark, { through_at_ms: Number.MAX_SAFE_INTEGER }, "read"));
  expect(ack).toEqual({ advanced: true, seen_through_at_ms: reply.created_at_ms });
  expect(await ok(other.post(mark, { through_at_ms: 1 }, "old"))).toEqual({ ...ack, advanced: false });
  expect((await ok(other.get("/channels"))).items[0].unread).toBe(false);
  for (const [type, item] of [["root", root], ["reply", reply]] as const) {
    const action = { target_type: type, target_id: item.id, emoji: "👍", on: true };
    const reaction = await ok(post("/reactions", action, "react" + type));
    expect(reaction.reactions).toEqual([{ emoji: "👍", count: 1, reacted: true }]);
    expect((await ok(other.get(type === "root" ? posts : replies))).items[0].reactions[0].reacted).toBe(false);
    expect((await ok(post("/reactions", { ...action, on: false }, "clear" + type))).reactions).toEqual([]);
    expect(await ok(post("/reactions", action, "react" + type))).toEqual(reaction);
  }
  expect(await t.run(ctx => ctx.db.query("communityInteractionReactions").collect())).toHaveLength(0);
  expect(await ok(post(posts, { text }, "create"), 201)).toEqual(root);
  await denied(await post(posts, { text: "changed" }, "create"), "idempotency_key_conflict", 409);
  await denied(await post(replies, { text }, "create"), "idempotency_key_conflict", 409);
  await t.run(ctx => ctx.db.patch(reply.id, { status: "deleted" }));
  await denied(await post(replies, { text: "Hi" }, "reply"), "resource_not_found", 404);
  await t.run(ctx => ctx.db.patch(root.id, { status: "hidden" }));
  await denied(await post(posts, { text }, "create"), "resource_not_found", 404);
  await denied(await get(replies), "resource_not_found", 404);
});

test("published course owns lesson visibility, member totals and durable progress across sessions", async () => {
  const { get, post, t, live, first, second, source, draft, hidden, owner, mint, app, client, member } = await setup();
  const course = "/courses/" + live;
  const totals = { lesson_count: 2, completed_count: 0, next_lesson_id: first };
  const dto = { id: live, title: "Course", summary: null, cover_url: null, ...totals };
  expect(await ok(get("/courses"))).toEqual({ items: [dto], next_cursor: null, has_more: false });
  expect(await ok(get(course))).toEqual(dto);
  const page = await ok(get(course + "/lessons?limit=1"));
  expect(page.items).toEqual([{ id: first, course_id: live, title: "Lesson", order: 1, done: false, has_video: true }]);
  expect(page.has_more).toBe(true);
  expect((await ok(get(course + "/lessons?cursor=" + page.next_cursor))).items[0].id).toBe(second);
  await denied(await get(course + "/progress?cursor=" + page.next_cursor), "invalid_cursor", 400);
  const detail = await ok(get("/lessons/" + first));
  expect(detail).toEqual({ id: first, course_id: live, title: "Lesson", order: 1, done: false, body_md: "# Hello",
    video_url: "https://youtu.be/dQw4w9WgXcQ", video_provider: "youtube", links: [{ label: "Good", url: "https://example.com/info" }] });
  expect(await ok(get("/lessons/" + second))).toMatchObject({ video_url: null, video_provider: null });
  const founder = client(await mint(owner, app, write));
  for (const path of ["/courses/" + draft, "/courses/" + draft + "/lessons", "/courses/" + draft + "/progress",
    "/lessons/" + source, "/lessons/" + hidden]) await denied(await founder.get(path), "resource_not_found", 404);
  await denied(await founder.post("/lessons/" + hidden + "/progress", { done: true }, "no"), "resource_not_found", 404);
  const set = "/lessons/" + first + "/progress";
  const result = await ok(post(set, { done: true }, "finish"));
  expect(result).toEqual({ lesson_id: first, course_id: live, done: true, lesson_count: 2, completed_count: 1, next_lesson_id: second });
  expect(await ok(get(course + "/progress?limit=1"))).toMatchObject({ lesson_count: 2, completed_count: 1, next_lesson_id: second,
    has_more: true, items: [{ id: first, done: true }] });
  expect(await t.run(ctx => ctx.db.query("communityCourseProgress").unique())).toMatchObject({ doneResourceIds: [first] });
  expect(await ok(founder.get(course))).toEqual(dto);
  await ok(post(set, { done: false }, "undo"));
  const fresh = client(await mint(member, app, write));
  expect(await ok(fresh.post(set, { done: true }, "finish"))).toEqual(result);
  expect(await ok(get(course))).toEqual(dto);
  expect(await t.run(ctx => ctx.db.query("communityCourseProgress").unique())).toBeNull();
  await denied(await post("/lessons/" + second + "/progress", { done: true }, "finish"), "idempotency_key_conflict", 409);
  await t.run(ctx => ctx.db.patch(live, { status: "draft" }));
  await denied(await post(set, { done: true }, "finish"), "resource_not_found", 404);
});

test("no delegated manager powers, private grant rechecked for all write replays", async () => {
  const { post, get, t, communityId, membershipId, ownerId, userId, pod, announcements, app, mint, owner, client } = await setup();
  const newsRoot = await t.run(async ctx => {
    await ctx.db.patch(membershipId, { role: "admin" });
    return ctx.db.insert("communityInteractionRoots", {
      communityId, channelId: announcements, actorType: "human", actorUserId: ownerId, status: "live",
      visibilityScope: "community", kind: "announcement", contentSummary: "News", reactionSummary: [], replyCount: 0,
      idempotencyKey: "news", createdAt: 1, updatedAt: 1,
    });
  });
  const privatePosts = "/channels/pod/threads";
  for (const as of [client(), client(await mint(owner, app, write))]) {
    expect((await ok(as.get("/channels?section=private"))).items).toEqual([]);
    await denied(await as.get(privatePosts), "resource_not_found", 404);
    await denied(await as.post(privatePosts, { text: "no" }, "denied"), "resource_not_found", 404);
    expect((await ok(as.get("/channels"))).items[1].can_post).toBe(false);
    await denied(await as.post("/channels/news/threads", { text: "no" }, "denied"), "participation_denied", 403);
    await denied(await as.post("/threads/" + newsRoot + "/replies", { text: "no" }, "denied"), "participation_denied", 403);
  }
  const grant = await t.run(ctx => ctx.db.insert("communityChannelParticipants", {
    communityId, channelId: pod, principalKey: "user:" + userId, membershipId, membershipActivationSequence: 1,
    status: "active", createdByUserId: ownerId, createdAt: 1, updatedAt: 1,
  }));
  expect((await ok(get("/channels?section=private"))).items[0]).toMatchObject({ id: pod, slug: "pod", section: "private", pod_slug: "pod" });
  const root = await ok(post(privatePosts, { text: "private" }, "post"), 201);
  const replies = "/threads/" + root.id + "/replies";
  const reply = await ok(post(replies, { text: "answer" }, "reply"), 201);
  const reaction = { target_type: "reply", target_id: reply.id, emoji: "🔥", on: true };
  await ok(post("/reactions", reaction, "emoji"));
  await ok(post("/channels/pod/mark_read", {}, "ack"));
  await t.run(ctx => ctx.db.patch(grant, { status: "revoked" }));
  await denied(await get("/threads/" + root.id), "resource_not_found", 404);
  for (const [path, body, key] of [[privatePosts, { text: "private" }, "post"], [replies, { text: "answer" }, "reply"],
    ["/reactions", reaction, "emoji"], ["/channels/pod/mark_read", {}, "ack"]] as const) {
    await denied(await post(path, body, key), "resource_not_found", 404);
  }
});

test("equal timestamps paginate without skips and cursors bind app, user, channel and section", async () => {
  const { get, client, owner, member, register, mint, app, t, communityId, general, userId } = await setup();
  const { roots, replies } = await t.run(async ctx => {
    const base = { communityId, channelId: general, actorUserId: userId, actorType: "human", createdAt: 500, updatedAt: 500,
      contentSummary: "tied", status: "live", visibilityScope: "community", reactionSummary: [] } as const;
    const roots = [], replies = [];
    for (let i = 0; i < 6; i++) {
      const fields = { ...base, reactionSummary: [], idempotencyKey: String(i), visibilityScope: i % 2 ? "public" as const : "community" as const };
      roots.push(await ctx.db.insert("communityInteractionRoots", { ...fields, kind: "discussion", replyCount: 0 }));
      replies.push(await ctx.db.insert("communityInteractionReplies", { ...fields, rootId: roots[0], seq: i + 1 }));
    }
    return { roots, replies };
  });
  const list = "/threads/" + roots[0] + "/replies";
  for (const [path, ids] of [[posts, roots], [list, replies]] as const) {
    const received: string[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 3; i++) {
      const next = await ok(get(path + "?limit=2" + (cursor ? "&cursor=" + cursor : "")));
      received.push(...next.items.map((item: { id: string }) => item.id));
      cursor = next.next_cursor;
      expect(next.has_more).toBe(i !== 2);
    }
    expect(cursor).toBeNull();
    expect(received).toEqual([...ids].sort());
  }
  const cursor = (await ok(get(posts + "?limit=1"))).next_cursor;
  const page = posts + "?cursor=" + cursor;
  const other = await register();
  await denied(await client(await mint(owner, app, write)).get(page), "invalid_cursor", 400);
  await denied(await client(await mint(member, other, write), other.secret).get(page), "invalid_cursor", 400);
  await denied(await get("/channels/news/threads?cursor=" + cursor), "invalid_cursor", 400);
  await denied(await get(page + "x"), "invalid_cursor", 400);
  const channels = await ok(get("/channels?limit=1"));
  expect((await ok(get("/channels?cursor=" + channels.next_cursor))).items[0].slug).toBe("news");
  await denied(await get("/channels?section=private&cursor=" + channels.next_cursor), "invalid_cursor", 400);
});

test("all writes require delegated write scope, a valid key and a closed body schema", async () => {
  const { get, post, mint, client, first, t } = await setup();
  const reader = client(await mint());
  for (const [path, input] of [[posts, { text: "hello" }], ["/threads/unknown/replies", { text: "reply" }],
    ["/reactions", { target_type: "root", target_id: "unknown", emoji: "👍", on: true }],
    ["/channels/general/mark_read", {}], ["/lessons/" + first + "/progress", { done: true }]] as const) {
    await denied(await reader.post(path, input, "valid"), "insufficient_scope", 403);
    for (const key of [undefined, "a".repeat(129), "é"]) await denied(await post(path, input, key), "invalid_idempotency_key", 400);
    await denied(await post(path, { ...input, author: "manager" }, "test"), "invalid_request", 400);
  }
  for (const text of ["", " ".repeat(30), "x".repeat(8001), "@everybody hello", "test @member", "<script>alert(1)</script>", "![img](x)"]) {
    await denied(await post(posts, { text }, "text"), "invalid_request", 400);
  }
  for (const body of [{ mentions: [] }, { attachments: [] }, { asCommunityAgent: true }]) {
    await denied(await post(posts, { text: "hello", ...body }, "msg"), "invalid_request", 400);
  }
  for (const emoji of ["hi", "", "🔥🔥", "a".repeat(33)]) {
    await denied(await post("/reactions", { target_type: "root", target_id: "x", emoji, on: true }, "key"), "invalid_request", 400);
  }
  for (const through_at_ms of [-1, null, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    await denied(await post("/channels/general/mark_read", { through_at_ms }, "key"), "invalid_request", 400);
  }
  for (const query of ["limit=0", "limit=51", "limit=1.5", "limit=1&limit=2", "section=all", "user_id=bad"]) {
    await denied(await get("/channels?" + query), "invalid_request", 400);
  }
  await denied(await get("/courses?cursor="), "invalid_cursor", 400);
  expect(await t.run(ctx => ctx.db.query("polynetCanonicalOperationReceipts").collect())).toHaveLength(0);
  expect(await t.run(ctx => ctx.db.query("accessBudgetCounters").collect())).toHaveLength(0);
  expect((await ok(post(posts, { text: "x".repeat(8000) }, "a".repeat(128)), 201)).text.length).toBe(8000);
});

test("foreign communities, hidden scopes, locked discussions and mismatched reply lineage fail closed", async () => {
  const { get, post, t, general, announcements, ownerId, communityId, userId, live, first } = await setup();
  const { root, reply, foreign, hidden } = await t.run(async ctx => {
    const foreign = await ctx.db.insert("communities", {
      slug: "foreign", name: "Foreign", ownerId, inferenceFundingPolicy: "managed_required",
      visibility: "published", entryPolicy: "open", createdAt: 1, updatedAt: 1,
    });
    const row = { communityId, channelId: general, actorUserId: userId, actorType: "human", createdAt: 10, updatedAt: 10,
      contentSummary: "locked", status: "live", visibilityScope: "community", idempotencyKey: "seed" } as const;
    const root = await ctx.db.insert("communityInteractionRoots", { ...row, kind: "discussion", lockedAt: 10, replyCount: 0, reactionSummary: [] });
    const hidden = await ctx.db.insert("communityInteractionRoots", {
      ...row, idempotencyKey: "other", visibilityScope: "admin", kind: "discussion", replyCount: 0, reactionSummary: [],
    });
    const reply = await ctx.db.insert("communityInteractionReplies", {
      ...row, channelId: announcements, rootId: root, seq: 1, reactionSummary: [],
    });
    return { root, reply, foreign, hidden };
  });
  expect((await ok(get(posts))).items).toMatchObject([{ id: root, locked: true, can_reply: false }]);
  expect((await ok(get("/threads/" + root + "/replies"))).items).toEqual([]);
  await denied(await post("/threads/" + root + "/replies", { text: "blocked" }, "reply"), "participation_denied", 403);
  await denied(await get("/threads/" + hidden), "resource_not_found", 404);
  await denied(await post("/reactions", { target_type: "reply", target_id: reply, emoji: "👍", on: true }, "x"), "resource_not_found", 404);
  await t.run(async ctx => {
    await ctx.db.patch(live, { communityId: foreign });
    await ctx.db.patch(root, { communityId: foreign });
    await ctx.db.patch(reply, { communityId: foreign });
    await ctx.db.patch(general, { communityId: foreign });
  });
  for (const path of [posts, "/threads/" + root, "/threads/" + root + "/replies", "/courses/" + live,
    "/lessons/" + first, "/threads/unknown", "/courses/unknown", "/lessons/unknown"]) {
    await denied(await get(path), "resource_not_found", 404);
  }
  await denied(await post("/lessons/" + first + "/progress", { done: true }, "no"), "resource_not_found", 404);
  await denied(await post("/reactions", { target_type: "root", target_id: root, emoji: "👍", on: true }, "x"), "resource_not_found", 404);
});

test("atomic per-user budgets span apps without writing a shared app_total hotspot or charging retries/rejected writes", async () => {
  const { post, t, mint, owner, app, register, member, client, first, get } = await setup();
  const second = await register();
  const otherApp = client(await mint(member, second, write), second.secret);
  const otherUser = client(await mint(owner, app, write));
  const root = await ok(post(posts, { text: "one" }, "one"), 201);
  const action = { target_type: "root", target_id: root.id, emoji: "👍", on: true };
  const reaction = await ok(post("/reactions", action, "react"));
  await ok(post("/channels/general/mark_read", {}, "ack"));
  const counters = () => t.run(ctx => ctx.db.query("accessBudgetCounters").collect());
  expect(await t.run(ctx => ctx.db.query("connectedAppBudgetCounters").collect())).toHaveLength(0);
  const initial = await counters();
  expect(initial.map(row => row.budget).sort()).toEqual(["app_ack", "light", "post", "post_channel"]);
  const limited = async (res: Response) => {
    expect(res.status).toBe(429);
    const { error } = await res.json();
    expect(error.code).toBe("rate_limited");
    expect(error.retry_after_ms).toBeGreaterThan(0);
    expect(Number(res.headers.get("retry-after"))).toBe(Math.ceil(error.retry_after_ms / 1000));
  };
  await limited(await otherApp.post(posts, { text: "new" }, "one"));
  expect(await counters()).toEqual(initial);
  expect(await ok(post(posts, { text: "one" }, "one"), 201)).toEqual(root);
  const replies = "/threads/" + root.id + "/replies";
  for (const [budget, path, data] of [["post", replies, { text: "another" }], ["light", "/lessons/" + first + "/progress", { done: true }],
    ["app_ack", "/channels/general/mark_read", {}]] as const) {
    const row = initial.find(item => item.budget === budget)!;
    const limit = BUDGET_LIMITS[budget];
    for (const counts of [{ minuteCount: limit.perMinute }, { minuteCount: 0, dayCount: limit.perDay }]) {
      await t.run(ctx => ctx.db.patch(row._id, counts));
      await limited(await otherApp.post(path, data, "new"));
    }
  }
  await ok(get("/me"));
  const readRow = (await counters()).find(item => item.budget === "read")!;
  await t.run(ctx => ctx.db.patch(readRow._id, { minuteCount: BUDGET_LIMITS.read.perMinute }));
  await limited(await get("/me"));
  // Per-user read limit never blocks another member on the same app.
  await ok(otherUser.get("/channels"));
  expect(await ok(post("/reactions", action, "react"))).toEqual(reaction);
  expect(await t.run(ctx => ctx.db.query("polynetCanonicalOperationReceipts").collect())).toHaveLength(3);
  expect(await t.run(ctx => ctx.db.query("communityInteractionReplies").collect())).toHaveLength(0);
  expect(await t.run(ctx => ctx.db.query("communityLessonProgress").collect())).toHaveLength(0);
  expect(await t.run(ctx => ctx.db.query("connectedAppBudgetCounters").collect())).toHaveLength(0);
});

test("channels expose only live readable pinned_root_id and messages preserve via_ai provenance", async () => {
  const { get, post, general, t } = await setup();
  const root = await ok(post(posts, { text: "Welcome thread" }, "pin-root"), 201);
  const replies = "/threads/" + root.id + "/replies";
  const reply = await ok(post(replies, { text: "AI assisted reply" }, "pin-reply"), 201);
  expect(root.via_ai).toBe(false);
  expect(reply.via_ai).toBe(false);

  await t.run(async ctx => {
    await ctx.db.patch(general, { pinnedRootId: root.id });
    await ctx.db.patch(root.id, { viaAi: true });
    await ctx.db.patch(reply.id, { viaAi: true });
  });

  expect((await ok(get("/channels"))).items[0].pinned_root_id).toBe(root.id);
  expect((await ok(get("/threads/" + root.id))).via_ai).toBe(true);
  expect((await ok(get(replies))).items[0].via_ai).toBe(true);

  // Fail closed when the pinned root becomes hidden or deleted.
  await t.run(ctx => ctx.db.patch(root.id, { status: "hidden" }));
  expect((await ok(get("/channels"))).items[0].pinned_root_id).toBeNull();
  await t.run(ctx => ctx.db.patch(root.id, { status: "deleted" }));
  expect((await ok(get("/channels"))).items[0].pinned_root_id).toBeNull();
});

test("edge-attested GET reads execute as pure queries with zero budget writes, self-heal legacy cursor keys, and still enforce live authority", async () => {
  vi.stubEnv("ARX_AUTH_BRIDGE_SECRET", "edge-secret-123");
  const { t, app, membershipId, member, mint } = await setup();
  const token = await mint(member, app, write);
  const edgeGet = (path: string, bridge = "edge-secret-123") =>
    t.fetch("/apps/v1/member" + path, {
      headers: {
        authorization: "Bearer " + app.secret,
        "x-polynet-member-token": token,
        ...(bridge ? { "x-arx-auth-bridge-secret": bridge } : {}),
      },
    });

  // Simulate a legacy connected app row created before memberCursorKey existed.
  await t.run(async ctx => {
    const row = await ctx.db.query("connectedApps").withIndex("by_appId", q => q.eq("appId", app.app_id)).unique();
    expect(row?.memberCursorKey).toBeTruthy();
    await ctx.db.patch(row!._id, { memberCursorKey: undefined });
  });

  const meRes = await edgeGet("/me");
  expect(meRes.status).toBe(200);
  expect(meRes.headers.get("x-polynet-app-id")).toBe(app.app_id);

  // First paginated read heals memberCursorKey once; subsequent reads perform zero writes.
  const chRes = await edgeGet("/channels");
  expect(chRes.status).toBe(200);
  expect(chRes.headers.get("x-polynet-app-id")).toBe(app.app_id);
  const healedRow = await t.run(ctx => ctx.db.query("connectedApps").withIndex("by_appId", q => q.eq("appId", app.app_id)).unique());
  expect(healedRow?.memberCursorKey).toBeTruthy();

  // Zero accessBudgetCounters or connectedAppBudgetCounters rows written by edge-attested GETs.
  expect(await t.run(ctx => ctx.db.query("accessBudgetCounters").collect())).toHaveLength(0);
  expect(await t.run(ctx => ctx.db.query("connectedAppBudgetCounters").collect())).toHaveLength(0);

  // Unattested GET (wrong bridge secret) must NOT skip per-user read budgets or expose X-Polynet-App-Id.
  const unattested = await edgeGet("/me", "wrong-secret");
  expect(unattested.status).toBe(200);
  expect(unattested.headers.has("x-polynet-app-id")).toBe(false);
  expect(await t.run(ctx => ctx.db.query("accessBudgetCounters").collect())).toHaveLength(1);

  // Live authority is still re-derived on every edge-attested pure query.
  await t.run(ctx => ctx.db.patch(membershipId, { state: "removed" }));
  await denied(await edgeGet("/me"), "member_access_denied", 403);
  await denied(await edgeGet("/channels"), "member_access_denied", 403);
});

test("member change feed returns cross-device hints, enforces live channel/user isolation, resets after 7 days, and purges expired rows", async () => {
  vi.stubEnv("ARX_AUTH_BRIDGE_SECRET", "edge-secret-changes");
  const { t, app, communityId, general, pod, member, owner, ownerId, userId, mint, post } = await setup();
  const token1 = await mint(member, app, write);
  // A second independent session for the same member (simulating another device).
  const token2 = await mint(member, app, write);
  const ownerToken = await mint(owner, app, write);

  const edgeChanges = (token: string, qs = "") =>
    t.fetch("/apps/v1/member/changes" + qs, {
      headers: {
        authorization: "Bearer " + app.secret,
        "x-polynet-member-token": token,
        "x-arx-auth-bridge-secret": "edge-secret-changes",
      },
    });

  // 1. Initial sync returns an anchored signed cursor with zero budget writes.
  const initial = await ok(edgeChanges(token1));
  expect(initial).toMatchObject({ items: [], has_more: false, reset_required: false });
  expect(typeof initial.next_cursor).toBe("string");
  expect(await t.run(ctx => ctx.db.query("accessBudgetCounters").collect())).toHaveLength(0);

  // 2. Domain writes (thread, reply, reaction) plus a restricted pod change and another user's private pod hint.
  const root = await ok(post(posts, { text: "Hello changes" }, "chg-root"), 201);
  const reply = await ok(post("/threads/" + root.id + "/replies", { text: "First reply" }, "chg-reply"), 201);
  await ok(post("/reactions", { target_type: "root", target_id: root.id, emoji: "🔥", on: true }, "chg-react"));
  await t.run(async ctx => {
    const now = Date.now();
    // Private pod channel change: member does NOT have read access to `pod`.
    await ctx.db.insert("communityChanges", {
      communityId,
      at: now + 5,
      kind: "thread.created",
      objectType: "thread",
      objectId: "secret_pod_root",
      channelId: pod,
      audience: "channel",
    });
    // User-scoped hint for owner: must NOT leak to member.
    await ctx.db.insert("communityChanges", {
      communityId,
      at: now + 6,
      kind: "pod.changed",
      objectType: "pod",
      objectId: String(pod),
      channelId: pod,
      audience: "user",
      userId: ownerId,
    });
    // User-scoped hint for member: MUST appear for member, NOT for owner.
    await ctx.db.insert("communityChanges", {
      communityId,
      at: now + 7,
      kind: "pod.changed",
      objectType: "pod",
      objectId: String(pod),
      channelId: pod,
      audience: "user",
      userId,
    });
  });

  // 3. Resume from another device (token2) with the cursor from token1.
  const delta = await ok(edgeChanges(token2, "?cursor=" + encodeURIComponent(initial.next_cursor)));
  expect(delta.reset_required).toBe(false);
  expect(delta.items.map((item: { kind: string; object_id: string }) => [item.kind, item.object_id])).toEqual([
    ["thread.created", root.id],
    ["reply.created", reply.id],
    ["reaction.changed", root.id],
    ["pod.changed", String(pod)],
  ]);
  expect(JSON.stringify(delta)).not.toContain("secret_pod_root");
  expect(delta.items[1]).toMatchObject({ parent_id: root.id, channel_id: general });

  // Owner sees their own user hint and does NOT see member's user hint or restricted pod without seat.
  const ownerDelta = await ok(edgeChanges(ownerToken));
  expect(ownerDelta.items.some((item: { kind: string; object_id: string }) => item.kind === "pod.changed" && item.object_id === String(pod))).toBe(true);

  // 4. Cursor older than 7-day retention returns reset_required: true (member signs back in 8 days later).
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(Date.now() + COMMUNITY_CHANGES_RETENTION_MS + 60_000);
    const token3 = await mint(member, app, write);
    const expired = await ok(edgeChanges(token3, "?cursor=" + encodeURIComponent(delta.next_cursor)));
    expect(expired).toMatchObject({ items: [], has_more: false, reset_required: true });
    expect(typeof expired.next_cursor).toBe("string");

    // 5. Hourly TTL purge removes expired rows while keeping fresh ones.
    await t.run(ctx =>
      ctx.db.insert("communityChanges", {
        communityId,
        at: Date.now(),
        kind: "event.changed",
        objectType: "event",
        objectId: "evt_fresh",
        audience: "community",
      }),
    );
    const purged = await t.mutation((internal as any).communityChanges.purgeExpiredCommunityChangesInternal, {});
    expect(purged.deleted).toBeGreaterThanOrEqual(6);
    const remaining = await t.run(ctx => ctx.db.query("communityChanges").collect());
    expect(remaining.map(r => r.objectId)).toEqual(["evt_fresh"]);
  } finally {
    vi.useRealTimers();
  }
});

test("member/changes pagination drains cleanly under limit=1, equal-timestamp bursts, hidden-row bursts, and saturated merged scans", async () => {
  process.env.ARX_AUTH_BRIDGE_SECRET = "edge-secret-burst";
  const { t, app, communityId, general, pod, userId, mint } = await setup();
  const token = await mint();
  const edgeChanges = (qs = "") =>
    t.fetch(`/apps/v1/member/changes${qs}`, {
      method: "GET",
      headers: {
        authorization: "Bearer " + app.secret,
        "x-polynet-member-token": token,
        "x-arx-auth-bridge-secret": "edge-secret-burst",
      },
    });

  // 1. Initial sync establishes tail cursor.
  const init = await ok(edgeChanges("?limit=1"));
  expect(init.has_more).toBe(false);
  const baseAt = Date.now() + 100;

  // 2. Two visible rows with identical `at` at `limit=1` MUST drain in 2 pages (no stall).
  await t.run(async (ctx) => {
    await ctx.db.insert("communityChanges", {
      communityId,
      at: baseAt,
      kind: "thread.created",
      objectType: "thread",
      objectId: "same_ts_A",
      channelId: general,
      audience: "channel",
    });
    await ctx.db.insert("communityChanges", {
      communityId,
      at: baseAt,
      kind: "thread.created",
      objectType: "thread",
      objectId: "same_ts_B",
      channelId: general,
      audience: "channel",
    });
  });

  const p1 = await ok(edgeChanges("?limit=1&cursor=" + encodeURIComponent(init.next_cursor)));
  expect(p1.has_more).toBe(true);
  expect(p1.items.map((i: { object_id: string }) => i.object_id)).toEqual(["same_ts_A"]);
  const p2 = await ok(edgeChanges("?limit=1&cursor=" + encodeURIComponent(p1.next_cursor)));
  expect(p2.has_more).toBe(false);
  expect(p2.items.map((i: { object_id: string }) => i.object_id)).toEqual(["same_ts_B"]);

  // 3. Burst of 25 visible rows sharing the exact same `at` at `limit=20` drains in 2 pages.
  const burstAt = baseAt + 20_000;
  await t.run(async (ctx) => {
    for (let i = 0; i < 25; i += 1) {
      await ctx.db.insert("communityChanges", {
        communityId,
        at: burstAt,
        kind: "reaction.changed",
        objectType: "thread",
        objectId: `burst_${String(i).padStart(2, "0")}`,
        channelId: general,
        audience: "channel",
      });
    }
  });

  const b1 = await ok(edgeChanges("?limit=20&cursor=" + encodeURIComponent(p2.next_cursor)));
  expect(b1.has_more).toBe(true);
  expect(b1.items).toHaveLength(20);
  const b2 = await ok(edgeChanges("?limit=20&cursor=" + encodeURIComponent(b1.next_cursor)));
  expect(b2.has_more).toBe(false);
  const combinedBurst = [...b1.items, ...b2.items]
    .map((i: { object_id: string }) => i.object_id)
    .filter((id) => id.startsWith("burst_"));
  expect(new Set(combinedBurst).size).toBe(25);

  // 4. >200 hidden rows (in a private pod the member cannot read) within 10s +
  //    a community row at T+500 + a user row at T+1000 MUST drain without stalling
  //    or skipping the community row at T+500 (P2-1 merged-scan clamp).
  const hiddenStart = burstAt + 20_000;
  await t.run(async (ctx) => {
    for (let i = 0; i < 210; i += 1) {
      await ctx.db.insert("communityChanges", {
        communityId,
        at: hiddenStart + Math.floor(i / 2),
        kind: "thread.created",
        objectType: "thread",
        objectId: `hidden_${i}`,
        channelId: pod,
        audience: "channel",
      });
    }
    await ctx.db.insert("communityChanges", {
      communityId,
      at: hiddenStart + 500,
      kind: "thread.created",
      objectType: "thread",
      objectId: "visible_after_hidden",
      channelId: general,
      audience: "channel",
    });
    await ctx.db.insert("communityChanges", {
      communityId,
      at: hiddenStart + 1_000,
      kind: "pod.changed",
      objectType: "pod",
      objectId: "user_hint_after_hidden",
      channelId: pod,
      audience: "user",
      userId,
    });
  });

  let cursor = b2.next_cursor;
  const collected: string[] = [];
  let pages = 0;
  while (pages < 5) {
    pages += 1;
    const page = await ok(edgeChanges("?limit=20&cursor=" + encodeURIComponent(cursor)));
    for (const item of page.items as Array<{ object_id: string }>) {
      collected.push(item.object_id);
    }
    cursor = page.next_cursor;
    if (!page.has_more) break;
  }
  expect(pages).toBeLessThan(5);
  expect(collected).toContain("visible_after_hidden");
  expect(collected).toContain("user_hint_after_hidden");
  expect(collected.some((id) => id.startsWith("hidden_"))).toBe(false);
});

test("hidden parent activity cannot move the delegated read cursor, and removed members cannot replay", async () => {
  const { get, post, t, membershipId } = await setup();
  const root = await ok(post(posts, { text: "root" }, "root"), 201);
  const replies = "/threads/" + root.id + "/replies";
  await ok(post(replies, { text: "child" }, "child"), 201);
  await t.run(ctx => ctx.db.patch(root.id, { status: "hidden" }));
  expect((await ok(get("/channels"))).items[0].latest_activity_at_ms).toBeNull();
  expect(await ok(post("/channels/general/mark_read", {}, "mark"))).toEqual({ advanced: false, seen_through_at_ms: 0 });
  await denied(await post(replies, { text: "child" }, "child"), "resource_not_found", 404);
  await t.run(ctx => ctx.db.patch(membershipId, { state: "removed" }));
  await denied(await post("/channels/general/mark_read", {}, "mark"), "member_access_denied", 403);
});
