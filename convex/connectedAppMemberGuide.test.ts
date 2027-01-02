import type { Id } from "./_generated/dataModel";
import { afterEach, expect, test, vi } from "vitest";
import { fixture, denied } from "../tests/connectedAppMemberTestHelper";
import { api, internal } from "./_generated/api";
import { GUIDE_QUESTION_WAIT_MS } from "../shared/guideQuestions";

const guide = "member:read guide:chat";
const write = guide + " member:write";
const bridgeSecret = "private-bridge-only";
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.useRealTimers(); });

async function ok(response: Promise<Response>, status = 200) {
  const res = await response;
  const body = await res.json();
  expect(res.status, JSON.stringify(body)).toBe(status);
  return body;
}

async function setup(scope = write, owner = false) {
  vi.stubEnv("ARX_AUTH_BRIDGE_SECRET", bridgeSecret);
  vi.stubEnv("POLYNET_LUNA_INPUT_COST_MICROS_PER_MILLION_TOKENS", "1000000");
  vi.stubEnv("POLYNET_LUNA_OUTPUT_COST_MICROS_PER_MILLION_TOKENS", "2000000");
  vi.stubEnv("POLYNET_FOUNDER_MAX_RUN_RESERVATION_COST_MICROS", "1000000");
  vi.stubEnv("ARX_PUBLIC_APP_URL", "https://polynet.test");
  const f = await fixture();
  const { t, communityId, ownerId, app, mint } = f;
  const userId = owner ? ownerId : f.userId;
  const now = Date.now();
  const times = { createdAt: now, updatedAt: now };
  const ids = await t.run(async ({ db }) => {
    const plan = await db.insert("operatorRoles", { userId: ownerId, role: "owner", active: true, ...times });
    const channel = { communityId, status: "active", postingPolicy: "members", accessMode: "all_members", ...times } as const;
    const general = await db.insert("communityChannels", { ...channel, slug: "general", name: "General", position: 0, systemRole: "general" });
    await db.insert("communityChannels", { ...channel, slug: "news", name: "News", position: 1, postingPolicy: "managers" });
    const hidden = await db.insert("communityChannels", { ...channel, slug: "private", name: "Private", position: 2, accessMode: "restricted" });
    await db.insert("communityPods", { communityId, channelId: hidden, visibility: "hidden", purpose: "Private", hostUserIds: [], ...times });
    const event = { communityId, createdByUserId: ownerId, title: "Live", startsAt: now + 60_000,
      timezone: "UTC", locationType: "online", visibility: "members", status: "live", ...times } as const;
    const live = await db.insert("communityEvents", event);
    const secretEvent = await db.insert("communityEvents", { ...event, podChannelId: hidden });
    await db.insert("communityGuideAlwaysAllowed", { communityId, userId, kind: "post", createdAt: now });
    return { plan, general, live, secretEvent };
  });
  const token = await mint(owner ? f.owner : f.member, app, scope);
  const client = (credential = token, secret = app.secret) => {
    const headers = { authorization: "Bearer " + secret, "x-polynet-member-token": credential };
    const base = "/apps/v1/member/guide/";
    const get = (path: string) => t.fetch(base + path, { headers });
    const post = (path: string, body: unknown, key = "key") => t.fetch(base + path, {
      method: "POST", headers: { ...headers, "content-type": "application/json", "idempotency-key": key },
      body: JSON.stringify(body),
    });
    return { get, post };
  };
  const { get, post } = client();
  const sent: Array<{ scope: any; ticket: string }> = [];
  const dispatch = vi.fn(async (url: string, req: RequestInit) => {
    const headers = new Headers(req.headers);
    if (url !== "https://polynet.test/api/internal/guide/dispatch" || headers.get("x-arx-auth-bridge-secret") !== bridgeSecret ||
        headers.has("authorization") || headers.has("cookie")) throw new Error("bad dispatch");
    const body = JSON.parse(String(req.body));
    sent.push({ scope: body, ticket: headers.get("x-polynet-guide-ticket")! });
    return Response.json({ ok: true, run_id: body.runId }, { status: 202 });
  });
  vi.stubGlobal("fetch", dispatch);
  function bridge(index = 0) {
    const { scope, ticket } = sent[index];
    const execution = crypto.randomUUID();
    const call = (op: string, body: object = {}, credential: string = execution, secret = bridgeSecret) =>
      t.fetch("/runtime/agent_do/" + op, { method: "POST", headers: { "content-type": "application/json",
        "x-arx-auth-bridge-secret": secret, "x-polynet-guide-execution": credential,
        ...(["admit", "resume"].includes(op) ? { "x-polynet-guide-ticket": ticket } : {}) },
        body: JSON.stringify({ app_id: scope.appId, user_id: scope.userId, community_id: scope.communityId,
          run_id: scope.runId, thread_id: scope.threadId, question_id: scope.questionId, ...body }),
      });
    const tool = (admit: any, tool_name: string, args: unknown) =>
      call("tool", { thread_key: admit.thread_key, tool_name, args, provider_call_id: "call-one" });
    const finish = (admit: any, question_id?: string) => call(question_id ? "park" : "settle", {
      thread_key: admit.thread_key, funding_session: admit.funding_session, question_id,
      outcome: "completed", assistant_text: "Private answer", provider_started: true,
      usage: { prompt_tokens: 25, completion_tokens: 10, usage_complete: true,
        provider_requests: [{ requestId: "provider-one", modelId: admit.admitted_model_id, serviceTier: "default",
          promptTokens: 25, completionTokens: 10, cachedInputTokens: 0, cacheWriteTokens: 0 }] },
    });
    return { call, tool, finish, scope, ticket };
  }
  async function park() {
    const queued = await ok(post("turns", { text: "Post something" }), 202);
    const b = bridge();
    const admit = await ok(b.call("admit"));
    const draft = await ok(b.tool(admit, "polynet_post", { channel: "general", text: "Approved content" }));
    const id = draft.park.question_id;
    expect((await ok(get("approvals"))).items).toEqual([]);
    expect(await ok(b.finish(admit, id))).toMatchObject({ status: "waiting_approval" });
    return { queued, admit, id, path: "approvals/" + id + "/answer" };
  }
  return { ...f, ...ids, userId, token, get, post, client, sent, bridge, park, dispatch };
}

test("Guide requires consent and validates text, keys, paging and live surface visibility", async () => {
  const f = await setup();
  const { get, post, mint, client, live, secretEvent } = f;
  const noGuide = client(await mint());
  for (const path of ["thread", "turns/missing", "approvals"]) await denied(await noGuide.get(path), "insufficient_scope", 403);
  await denied(await noGuide.post("turns", { text: "hi" }), "insufficient_scope", 403);
  await denied(await post("turns", { text: "hello" }, ""), "invalid_idempotency_key", 400);
  await denied(await post("approvals/x/answer", { answer: "yes" }, "x".repeat(129)), "invalid_idempotency_key", 400);
  await denied(await get("approvals?cursor=tampered"), "invalid_cursor", 400);
  await denied(await get("thread?limit=51"), "invalid_request", 400);
  for (const body of [{ text: "" }, { text: "x".repeat(4001) }, { text: "hello", role: "builder" }])
    await denied(await post("turns", body), "invalid_request", 400);
  for (const surface_context of [null, {}, { location: "<script>" }, { location: "https://test" }, { location: "a", html: "x" },
    { location: "a", channel: "general", event_id: live }, { location: "a", channel: "private" },
    { location: "a", pod_slug: "private" }, { location: "a", event_id: secretEvent }, { location: "a", lesson_id: "missing" }])
    await denied(await post("turns", { text: "hi", surface_context }), "invalid_surface_context", 400);
  expect(await ok(post("turns", { text: "hi", surface_context: { location: "agenda", event_id: live } }), 202)).toMatchObject({ status: "queued", poll_after_ms: 3000 });
});

test("free, disabled, unconfigured, exhausted and failed dispatch stay closed", async () => {
  const { t, communityId, plan, post, dispatch, get } = await setup();
  const start = (key = "key") => post("turns", { text: "hi" }, key);
  await t.run(ctx => ctx.db.patch(plan, { active: false }));
  await denied(await start(), "guide_plan_required", 403);
  const config = await t.run(async ({ db }) => {
    await db.patch(plan, { active: true });
    return db.insert("communityAgentConfigs", { communityId, systemPrompt: "", agentEnabled: false, createdAt: 1, updatedAt: 1 });
  });
  await denied(await start(), "guide_unavailable", 503);
  await t.run(ctx => ctx.db.patch(config, { agentEnabled: true }));
  vi.stubEnv("ARX_AUTH_BRIDGE_SECRET", "");
  await denied(await start(), "guide_unavailable", 503);
  expect(dispatch).not.toHaveBeenCalled();
  vi.stubEnv("ARX_AUTH_BRIDGE_SECRET", bridgeSecret);
  dispatch.mockResolvedValueOnce(Response.json({ code: "guide_budget_exhausted" }, { status: 429 }));
  await denied(await start(), "guide_budget_exhausted", 429);
  dispatch.mockRejectedValueOnce(new Error("unavailable"));
  await denied(await start("network"), "guide_unavailable", 503);
  expect((await ok(get("thread"))).active_turn_id).toBeNull();
});

test("single-use admission, read-only member lens, isolated prompt, pagination, settlement and idempotency", async () => {
  const { t, post, get, bridge, sent, client, app, register, mint, member, owner, userId } = await setup(guide, true);
  const body = { text: "  First\r\nquestion  ", surface_context: { location: "chat", channel: "general" } };
  const queued = await ok(post("turns", body), 202);
  expect(await ok(post("turns", body), 202)).toEqual(queued);
  expect(sent).toHaveLength(1);
  await denied(await post("turns", { text: "second" }), "idempotency_key_conflict", 409);
  await denied(await post("turns", body, "new"), "guide_turn_active", 409);
  const b = bridge();
  expect((await b.call("admit", {}, undefined, "wrong")).status).toBe(401);
  expect((await b.call("admit", { user_id: "someone_else" })).status).toBe(403);
  await t.run(async ({ db }) => {
    for (const connectedAppId of [undefined, "another_app"]) await db.insert("cloudMessages", {
      threadId: b.scope.threadId, ownerId: userId, connectedAppId, role: "assistant", seq: 1,
      messageKey: crypto.randomUUID(), contentJson: { text: "Studio secret" }, createdAt: 1,
    });
  });
  const admit = await ok(b.call("admit"));
  expect(admit.allowed_tool_names).toEqual(["polynet_read"]);
  expect(admit.messages).toHaveLength(2);
  expect(admit.messages[0].content).toContain('"app_location":"chat"');
  expect(admit.messages[1]).toEqual({ role: "user", content: "First\nquestion" });
  expect((await b.call("admit")).status).toBe(403);
  for (const name of ["polynet_post", "polynet_remove", "polynet_write", "polynet_message"])
    expect((await b.tool(admit, name, {})).status).toBe(403);
  expect((await b.tool(admit, "polynet_read", { path: "/messages" })).status).toBe(403);
  expect((await ok(b.tool(admit, "polynet_read", { path: "channels" }))).tool_result.outputText).toContain("General");
  expect(await ok(get("turns/" + queued.id))).toMatchObject({ status: "running", poll_after_ms: 3000 });
  expect(await ok(b.finish(admit))).toMatchObject({ status: "ok" });
  expect(await ok(b.finish(admit))).toMatchObject({ already_settled: true });
  expect(await ok(get("turns/" + queued.id))).toMatchObject({ status: "completed", poll_after_ms: null, message: { role: "assistant", text: "Private answer" } });
  const first = await ok(get("thread?limit=1"));
  expect(first.items[0].text).toBe("Private answer");
  expect((await ok(get("thread?cursor=" + first.next_cursor))).items).toHaveLength(1);
  const second = await register();
  for (const other of [client(await mint(member, app, guide)), client(await mint(owner, second, guide), second.secret)]) {
    await denied(await other.get("turns/" + queued.id), "guide_turn_not_found", 404);
    await denied(await other.get("thread?cursor=" + first.next_cursor), "invalid_cursor", 400);
    expect((await ok(other.get("thread"))).items).toEqual([]);
  }
  expect(await owner.query(api.threads.getCloudThreadByThreadKey, { threadKey: admit.thread_key })).toBeNull();
});

test("explicit member post approval ignores Studio always-allow, rechecks write scope, resumes and posts exactly once", async () => {
  const { get, post, t, park, member, mint, app, client, communityId, bridge, userId } = await setup();
  const { queued, admit, id, path } = await park();
  expect(await member.query(api.communityGuideQuestions.listGuideQuestions, { communityId })).toEqual([]);
  expect((await ok(get("approvals"))).items).toEqual([{ id, kind: "post", turn_id: queued.id,
    text: "Approved content", destination: "General", question: "Post this in General?", expires_at: expect.any(String) }]);
  await denied(await client(await mint(member, app, guide)).post(path, { answer: "yes" }, "yes"), "insufficient_scope", 403);
  await denied(await post(path, { answer: "always" }, "yes"), "invalid_request", 400);
  expect(await t.run(ctx => ctx.db.query("communityInteractionRoots").collect())).toHaveLength(0);
  const answer = await ok(post(path, { answer: "yes" }, "yes"), 202);
  expect(answer).toMatchObject({ id, turn_id: queued.id, status: "done" });
  expect(await ok(post(path, { answer: "yes" }, "yes"), 202)).toEqual(answer);
  await denied(await post(path, { answer: "yes" }, "twice"), "approval_already_answered", 409);
  expect(await t.run(ctx => ctx.db.query("communityInteractionRoots").collect())).toMatchObject([
    { actorType: "community_agent", actorUserId: userId, contentSummary: "Approved content" },
  ]);
  const b = bridge(1);
  const resumed = await ok(b.call("resume", { thread_key: admit.thread_key }));
  expect(resumed.decision.status).toBe("done");
  expect((await b.call("resume", { thread_key: admit.thread_key })).status).toBe(403);
  expect(await ok(b.finish(resumed))).toMatchObject({ status: "ok" });
  expect((await ok(get("approvals"))).items).toEqual([]);
});

test("owner cannot override member channel policy, decline never posts", async () => {
  const { t, park, post, general, bridge, mint, owner, app, client } = await setup(write, true);
  const { path, admit } = await park();
  await t.run(ctx => ctx.db.patch(general, { postingPolicy: "managers" }));
  await denied(await post(path, { answer: "yes" }, "post"), "participation_denied", 403);
  const reader = client(await mint(owner, app, guide));
  expect(await ok(reader.post(path, { answer: "no" }, "no"), 202)).toMatchObject({ status: "declined" });
  const resumed = await ok(bridge(1).call("resume", { thread_key: admit.thread_key }));
  expect(resumed.allowed_tool_names).toEqual(["polynet_read"]);
  expect(await t.run(ctx => ctx.db.query("communityInteractionRoots").collect())).toHaveLength(0);
});

test("mid-turn revocation blocks tools and assistant persistence but reconciles incurred usage", async () => {
  const { t, post, bridge, token, revoke } = await setup();
  await ok(post("turns", { text: "test" }), 202);
  const b = bridge();
  const admit = await ok(b.call("admit"));
  await revoke(token);
  expect((await b.tool(admit, "polynet_read", { path: "channels" })).status).toBe(403);
  expect(await ok(b.finish(admit))).toMatchObject({ status: "cancelled" });
  expect(await t.run(ctx => ctx.db.query("cloudMessages").collect())).toHaveLength(1);
  expect(await t.run(ctx => ctx.db.query("communityInferenceReceipts").first())).toMatchObject({ status: "settled" });
});

test("expired cards and dispatch tickets do nothing and release the active turn", async () => {
  const { t, park, post, get, bridge } = await setup();
  const { id, path } = await park();
  await t.run(ctx => ctx.db.patch(id, { createdAt: Date.now() - GUIDE_QUESTION_WAIT_MS }));
  await denied(await post(path, { answer: "yes" }, "late"), "approval_expired", 409);
  expect(await t.run(ctx => ctx.db.query("communityInteractionRoots").collect())).toHaveLength(0);
  await ok(post("turns", { text: "second" }, "new"), 202);
  await t.run(async ({ db }) => {
    const row = (await db.query("connectedAppGuideTurns").order("desc").first())!;
    await db.patch(row._id, { ticketExpiresAt: 1, updatedAt: 1 });
  });
  expect((await bridge(1).call("admit")).status).toBe(403);
  await t.mutation(internal.connectedAppMemberGuide.sweepGuideTurnsInternal);
  expect((await ok(get("thread"))).active_turn_id).toBeNull();
});

test("the edge forwards only bridge credentials, rejects browser or app auth and requires the service binding", async () => {
  const { handleEdgeRequest } = await import("../workers/polynet-edge/src/index");
  const service = vi.fn(async (input: RequestInfo | URL) => {
    const req = input as Request;
    expect(req.url).toBe("https://polynet-agent.internal/api/internal/guide/dispatch");
    expect(req.headers.get("x-arx-auth-bridge-secret")).toBe(bridgeSecret);
    expect(req.headers.get("x-polynet-guide-ticket")).toBe("one-use");
    expect(req.headers.has("x-polynet-actor-id")).toBe(false);
    return Response.json({ ok: true }, { status: 202 });
  });
  const edge = (extra: Record<string, string>, bound = true) => handleEdgeRequest(
    new Request("https://polynet.test/api/internal/guide/dispatch", { method: "POST",
      headers: { "x-arx-auth-bridge-secret": bridgeSecret, "x-polynet-guide-ticket": "one-use", ...extra }, body: "{}" }),
    { ARX_AUTH_BRIDGE_SECRET: bridgeSecret, AGENT_WORKER: bound ? { fetch: service } : undefined });
  const rejected: Record<string, string>[] = [{ authorization: "Bearer psk_app" }, { cookie: "session=studio" },
    { "x-arx-auth-bridge-secret": "wrong" }, { "x-polynet-guide-ticket": "" }];
  for (const extra of rejected) {
    expect((await edge(extra)).status).toBe(401);
  }
  expect((await edge({}, false)).status).toBe(503);
  expect((await edge({ "x-polynet-actor-id": "spoofed" })).status).toBe(202);
  expect(service).toHaveBeenCalledTimes(1);
});

test("no Studio, owner or other app can see or answer another member's card", async () => {
  const { park, register, member, owner, app, client, mint, t, communityId, userId, post, get } = await setup();
  const { path, id, queued } = await park();
  const second = await register();
  for (const other of [client(await mint(owner, app, write)), client(await mint(member, second, write), second.secret)]) {
    expect((await ok(other.get("approvals"))).items).toEqual([]);
    await denied(await other.post(path, { answer: "yes" }, "bad"), "resource_not_found", 404);
  }
  const studio = await t.run(({ db }) => db.insert("communityGuideQuestions", {
    userId, communityId, status: "waiting", kind: "post", toolName: "polynet_post", question: "Studio secret",
    inputJson: "{}", createdAt: Date.now(),
  }));
  await denied(await post("approvals/" + studio + "/answer", { answer: "yes" }, "foreign"), "resource_not_found", 404);
  expect((await ok(get("approvals"))).items.map((row: { id: string }) => row.id)).toEqual([id]);
  expect(await ok(get("turns/" + queued.id))).toMatchObject({ status: "waiting_for_approval", approval_id: id });
  await denied(await post("turns", { text: "next" }, "next"), "guide_turn_active", 409);
  expect(await t.run(ctx => ctx.db.query("communityInteractionRoots").collect())).toHaveLength(0);
});

test("the dispatch acknowledgement is reconciled against actual Convex admission, even if delivery loses its response", async () => {
  const { t, communityId, owner, dispatch, post, get } = await setup();
  await owner.mutation(api.communityHandbook.approveCommunityHandbook, { communityId, text: "Shared orientation" });
  await owner.mutation(api.communityHandbook.saveCommunityHandbookDraft, { communityId, text: "Unpublished draft" });
  let admitted: any;
  dispatch.mockImplementationOnce(async (_, req) => {
    const body = JSON.parse(String(req.body));
    admitted = await ok(t.fetch("/runtime/agent_do/admit", { method: "POST",
      headers: { "content-type": "application/json", "x-arx-auth-bridge-secret": bridgeSecret,
        "x-polynet-guide-ticket": new Headers(req.headers).get("x-polynet-guide-ticket")!,
        "x-polynet-guide-execution": crypto.randomUUID() },
      body: JSON.stringify({ app_id: body.appId, user_id: body.userId, thread_id: body.threadId, community_id: body.communityId, run_id: body.runId }),
    }));
    throw new Error("lost ack");
  });
  const queued = await ok(post("turns", { text: "Where do I start?" }), 202);
  expect(admitted.messages[0].content).toContain("Shared orientation");
  expect(admitted.messages[0].content).not.toContain("Unpublished draft");
  expect((await ok(get("turns/" + queued.id))).status).toBe("running");
});

test("edge-attested Guide GETs run as pure queries with read-time approval expiry and gated _stream_scope", async () => {
  const { t, app, token, park, sent } = await setup();
  const { queued, id } = await park();
  const edgeGet = (path: string, extra: Record<string, string> = {}) =>
    t.fetch("/apps/v1/member/guide/" + path, {
      headers: {
        authorization: "Bearer " + app.secret,
        "x-polynet-member-token": token,
        ...extra,
      },
    });

  // Unattested caller asking for stream scope NEVER receives _stream_scope.
  const unattested = await ok(edgeGet("turns/" + queued.id, { "x-polynet-include-stream-scope": "1" }));
  expect(unattested._stream_scope).toBeUndefined();

  // Edge-attested caller receives _stream_scope and executes zero budget writes.
  const beforeCounters = await t.run(ctx => ctx.db.query("accessBudgetCounters").collect());
  const attested = await ok(edgeGet("turns/" + queued.id, {
    "x-arx-auth-bridge-secret": bridgeSecret,
    "x-polynet-include-stream-scope": "1",
  }));
  expect(attested._stream_scope).toMatchObject({
    appId: sent[0].scope.appId,
    userId: sent[0].scope.userId,
    communityId: sent[0].scope.communityId,
    threadId: sent[0].scope.threadId,
    runId: sent[0].scope.runId,
    turnId: queued.id,
  });
  expect(await t.run(ctx => ctx.db.query("accessBudgetCounters").collect())).toEqual(beforeCounters);

  // Expired approval is computed as a read-time view without mutating the DB row.
  await t.run(ctx => ctx.db.patch(id, { createdAt: Date.now() - GUIDE_QUESTION_WAIT_MS - 1_000 }));
  const expiredTurn = await ok(edgeGet("turns/" + queued.id, { "x-arx-auth-bridge-secret": bridgeSecret }));
  expect(expiredTurn).toMatchObject({ status: "failed", approval_id: null, error: { code: "approval_expired" } });
  const expiredApprovals = await ok(edgeGet("approvals", { "x-arx-auth-bridge-secret": bridgeSecret }));
  expect(expiredApprovals.items).toEqual([]);
  const rawTurn = await t.run(ctx => ctx.db.query("connectedAppGuideTurns").unique());
  expect(rawTurn?.status).toBe("waiting_for_approval");
});

const macOrigin = "http://127.0.0.1:47615";
const macCallback = macOrigin + "/connected";
async function macGuide(f: Awaited<ReturnType<typeof setup>>, shared = true) {
  const { t, member, owner, communityId, auth } = f;
  const app = await owner.mutation(api.connectedApps.enableDesktopAccess, { communityId });
  if (app.status !== "enabled") throw new Error(app.status);
  const request = { ...auth, clientId: app.appId, redirectUri: macCallback, scope: guide, desktopGuide: shared };
  if (shared) expect(await member.query(api.connectedApps.getConnectedAppAuthorizeContext, request))
    .toMatchObject({ ok: true, already_approved: false });
  const { code } = await member.mutation(api.connectedApps.approveConnectedAppAuthorization, request);
  const grant = await ok(t.fetch("/apps/v1/oauth/token", { method: "POST",
    headers: { origin: macOrigin, "content-type": "application/json" },
    body: JSON.stringify({ grant_type: "authorization_code", client_id: app.appId, redirect_uri: macCallback,
      code, code_verifier: "a".repeat(64) }) }));
  expect(grant.desktop_guide).toBe(shared ? true : undefined);
  expect(grant.refresh_token).toBeUndefined();
  const headers = { origin: macOrigin, authorization: "Bearer " + grant.member_token };
  const base = "/apps/v1/member/guide/";
  return {
    get: (path = "thread") => t.fetch(base + path, { headers: { ...headers, "x-arx-auth-bridge-secret": bridgeSecret } }),
    send: (expected_thread?: string, key = "mac") => t.fetch(base + "turns", { method: "POST",
      headers: { ...headers, "content-type": "application/json", "idempotency-key": key },
      body: JSON.stringify({ text: "From Mac", expected_thread }) }),
  };
}

test("Mac and web read the same active episode, preserving old app isolation and turn permissions", async () => {
  const f = await setup();
  const { member, communityId, bridge } = f;
  const web = await member.mutation(api.threads.ensureCommunityAgentConversation, { communityId });
  const threadId = web.thread_id as Id<"threads">;
  await member.mutation(api.threads.addCloudThreadMessage, { threadId, role: "user", contentJson: { text: "From web" } });
  const old = await macGuide(f, false);
  const mac = await macGuide(f);
  expect((await ok(old.get())).items).toEqual([]);
  expect(await ok(mac.get())).toMatchObject({ thread_id: threadId, items: [{ text: "From web" }] });
  expect((await old.send(threadId)).status).toBe(400);
  expect((await mac.send()).status).toBe(400);
  const turn = await ok(mac.send(threadId), 202);
  const b = bridge();
  expect(b.scope.threadId).toBe(threadId);
  const admit = await ok(b.call("admit"));
  expect(admit.thread_key).toBe(web.thread_key);
  expect(admit.messages.slice(-2).map((m: any) => m.content)).toEqual(["From web", "From Mac"]);
  expect(admit.allowed_tool_names).not.toContain("polynet_post");
  expect((await old.get("turns/" + turn.id)).status).toBe(404);
  expect((await mac.send(threadId, "another")).status).toBe(409);
  await expect(member.mutation(api.threads.startNewCommunityAgentConversation, { communityId,
    expectedActiveEpisodeId: web.episode_id as Id<"memberAgentEpisodes"> })).rejects.toThrow("community_conversation_turn_running");
  await ok(b.finish(admit));
  expect(await ok(mac.get("turns/" + turn.id))).toMatchObject({ status: "completed", message: { text: "Private answer" } });
  expect((await ok(mac.send(threadId), 202)).id).toBe(turn.id);
  const rows = await member.query(api.threads.listNewestCloudThreadMessages, { threadId });
  expect(rows.map(row => (row.contentJson as { text: string }).text)).toEqual(["From web", "From Mac", "Private answer"]);
  expect((await ok(mac.get())).items.map((m: any) => m.id)).toEqual(rows.map(row => row._id));
  const recent = await ok(mac.get("thread?limit=2"));
  expect(recent.items.map((m: any) => m.text)).toEqual(["From Mac", "Private answer"]);
  const older = "thread?cursor=" + recent.next_cursor;
  expect((await ok(mac.get(older))).items).toMatchObject([{ text: "From web" }]);
  expect((await old.get(older)).status).toBe(400);
  expect((await ok(old.get())).items).toEqual([]);
  expect((await ok(f.get("thread"))).items).toEqual([]);
  const next = await member.mutation(api.threads.startNewCommunityAgentConversation, { communityId, expectedActiveEpisodeId: web.episode_id as Id<"memberAgentEpisodes"> });
  expect(await ok(mac.get())).toMatchObject({ thread_id: next.thread_id, items: [] });
  expect((await mac.get("turns/" + turn.id)).status).toBe(404);
  expect((await mac.send(threadId, "stale")).status).toBe(409);
  expect((await mac.get(older)).status).toBe(400);
  await f.t.run(ctx => ctx.db.patch(f.membershipId, { activationSequence: 2 }));
  expect((await mac.get()).ok).toBe(false);
});

test("Mac can create the first web episode and cannot admit after web changed it", async () => {
  const f = await setup();
  const mac = await macGuide(f);
  expect(await ok(mac.get())).toMatchObject({ thread_id: "new", items: [] });
  await ok(mac.send("new"), 202);
  const web = await f.member.mutation(api.threads.ensureCommunityAgentConversation, { communityId: f.communityId });
  expect(f.bridge().scope.threadId).toBe(web.thread_id);
  await f.member.mutation(api.threads.startNewCommunityAgentConversation, { communityId: f.communityId, expectedActiveEpisodeId: web.episode_id as Id<"memberAgentEpisodes"> });
  expect((await f.bridge().call("admit")).ok).toBe(false);
  expect((await ok(mac.get())).items).toEqual([]);
});

test("matching a loopback address or app name cannot grant web Guide access", async () => {
  const { owner, member, communityId, auth } = await setup();
  const app = await owner.mutation(api.connectedApps.registerPublicConnectedApp, {
    communityId, name: "PolyNet for Mac", origin: macOrigin, redirectPaths: ["/connected"],
  });
  const args = { ...auth, clientId: app.client_id, redirectUri: macCallback, scope: guide, desktopGuide: true };
  expect(await member.query(api.connectedApps.getConnectedAppAuthorizeContext, args)).toMatchObject({ ok: false });
  await expect(member.mutation(api.connectedApps.approveConnectedAppAuthorization, args)).rejects.toThrow("invalid_scope");
});
