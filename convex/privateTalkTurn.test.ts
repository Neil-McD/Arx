/// <reference types="vite/client" />
// A whole private talk with the guide (the Agent page's turn), end to end over
// the canonical Cloudflare Durable Object Convex bridge (/runtime/agent_do/*)
// and /runtime/runtime_cancel: admission, lens tools, funding, audit receipts,
// cancellation, and replay.
import { convexTest } from "convex-test";
import { afterEach, expect, test, vi } from "vitest";
import { api } from "./_generated/api";
import schema from "./schema";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

const modules = import.meta.glob(["./*.ts", "!./*.test.ts", "./_generated/**/*.*s"]);
const NOW = Date.now();
const TEST_BRIDGE_SECRET = "private-talk-turn-bridge-secret-32bytes";

function stubProviderEnv() {
  vi.stubEnv("ARX_AUTH_BRIDGE_SECRET", TEST_BRIDGE_SECRET);
  vi.stubEnv("OPENAI_API_KEY", "test-key");
  vi.stubEnv("POLYNET_LUNA_INPUT_COST_MICROS_PER_MILLION_TOKENS", "1000000");
  vi.stubEnv("POLYNET_LUNA_OUTPUT_COST_MICROS_PER_MILLION_TOKENS", "2000000");
  vi.stubEnv("POLYNET_FOUNDER_MAX_RUN_RESERVATION_COST_MICROS", "1000000");
  vi.stubEnv("ARX_PUBLIC_APP_URL", "https://www.polynet.ai");
}

async function world(t: any) {
  return await t.run(async (ctx: any) => {
    const user = (subject: string, handle: string) =>
      ctx.db.insert("users", {
        authSubject: subject,
        displayName: handle,
        handle,
        normalizedHandle: handle,
        email: `${handle}@example.com`,
        createdAt: NOW,
        updatedAt: NOW,
      });
    const ownerId = await user("owner-subject", "owner");
    const memberId = await user("member-subject", "maya");
    const communityId = await ctx.db.insert("communities", {
      ownerId,
      slug: "club",
      name: "Club",
      visibility: "published",
      inferenceFundingPolicy: "managed_required",
      entryPolicy: "open",
      activeMemberCount: 2,
      createdAt: NOW,
      updatedAt: NOW,
    });
    await ctx.db.insert("communityMemberships", {
      communityId,
      userId: memberId,
      role: "member",
      accessSource: "free_grant",
      state: "active",
      createdAt: NOW,
      updatedAt: NOW,
    });
    // Funded: the owner is the platform operator.
    await ctx.db.insert("operatorRoles", {
      userId: ownerId,
      role: "owner",
      active: true,
      createdAt: NOW,
      updatedAt: NOW,
    });
    await ctx.db.insert("communityChannels", {
      communityId,
      systemRole: "general",
      slug: "general",
      name: "General",
      accessMode: "all_members",
      postingPolicy: "members",
      status: "active",
      position: 0,
      createdAt: NOW,
      updatedAt: NOW,
    });
    return { ownerId, memberId, communityId };
  });
}

const stateOf = (t: any) =>
  t.run(async (ctx: any) => ({
    runs: await ctx.db.query("runtimeRuns").collect(),
    events: await ctx.db.query("runtimeRunEvents").collect(),
    receipts: await ctx.db.query("communityInferenceReceipts").collect(),
    messages: await ctx.db.query("cloudMessages").collect(),
  }));

async function startTalk(t: any, w: any, text: string) {
  const member = t.withIdentity({ subject: "member-subject", email: "maya@example.com" });
  const conversation: any = await member.mutation(api.threads.ensureCommunityAgentConversation, {
    communityId: w.communityId,
  });
  await member.mutation(api.threads.addCloudThreadMessage, {
    threadId: conversation.thread_id,
    messageKey: "user-1",
    role: "user",
    contentJson: { text },
  });
  return { member, conversation };
}

const doHeaders = {
  authorization: "Bearer test",
  "content-type": "application/json",
  "x-arx-auth-bridge-secret": TEST_BRIDGE_SECRET,
};

const admit = (member: any, threadKey: string, extra: Record<string, unknown> = {}) =>
  member.fetch("/runtime/agent_do/admit", {
    method: "POST",
    headers: doHeaders,
    body: JSON.stringify({
      thread_id: threadKey,
      invocation_surface: "member_agent_dock",
      requested_agentic_tools: true,
      surface_context: { version: 1, kind: "community", community_slug: "club", section: "agent" },
      user_message_key: "user-1",
      idempotency_key: "turn-1",
      ...extra,
    }),
  });

const callTool = (
  member: any,
  admitted: any,
  toolName: string,
  args: Record<string, unknown>,
  callId = "call-1",
) =>
  member.fetch("/runtime/agent_do/tool", {
    method: "POST",
    headers: doHeaders,
    body: JSON.stringify({
      run_id: admitted.run_id,
      thread_id: admitted.thread_id,
      thread_key: admitted.thread_key,
      community_id: admitted.community_id,
      provider_call_id: callId,
      tool_name: toolName,
      iteration: 1,
      args,
      community_conversation: admitted.community_conversation,
    }),
  });

const settle = (
  member: any,
  admitted: any,
  overrides: Record<string, unknown> = {},
) =>
  member.fetch("/runtime/agent_do/settle", {
    method: "POST",
    headers: doHeaders,
    body: JSON.stringify({
      run_id: admitted.run_id,
      thread_id: admitted.thread_id,
      thread_key: admitted.thread_key,
      community_id: admitted.community_id,
      outcome: "completed",
      assistant_text: "The club meets on Saturdays.",
      requested_model_id: admitted.admitted_model_id,
      provider_started: true,
      funding_session: admitted.funding_session,
      usage: {
        prompt_tokens: 1200,
        completion_tokens: 80,
        usage_complete: true,
        provider_requests: [
          {
            model_id: admitted.admitted_model_id,
            prompt_tokens: 1200,
            completion_tokens: 80,
            cached_input_tokens: 0,
            cache_write_tokens: 0,
            service_tier: "default",
          },
        ],
      },
      ...overrides,
    }),
  });

test("legacy /runtime/runtime_turn route is retired (404)", async () => {
  stubProviderEnv();
  const t = convexTest(schema, modules);
  const w = await world(t);
  const { member, conversation } = await startTalk(t, w, "Still here?");
  const res = await member.fetch("/runtime/runtime_turn", {
    method: "POST",
    headers: { authorization: "Bearer test", "content-type": "application/json" },
    body: JSON.stringify({ thread_id: conversation.thread_key }),
  });
  expect(res.status).toBe(404);
});

test("a private talk: the guide uses a tool through the canonical door, answers, and the turn is funded, recorded and saved", async () => {
  stubProviderEnv();
  const t = convexTest(schema, modules);
  const w = await world(t);
  const { member, conversation } = await startTalk(t, w, "When does the club meet?");

  const admitRes = await admit(member, conversation.thread_key);
  const admitted = await admitRes.json();
  expect(admitRes.status, JSON.stringify(admitted)).toBe(200);
  expect(admitted.ok).toBe(true);
  expect(admitted.replay).toBe(false);
  expect(JSON.stringify(admitted.messages)).toContain("When does the club meet?");

  const tools = (admitted.tools ?? []).map((tool: any) => tool.name).sort();
  expect(tools).toEqual(
    expect.arrayContaining([
      "polynet_list",
      "polynet_read",
      "polynet_search",
      "polynet_post",
      "polynet_remember",
    ]),
  );
  expect(tools).not.toContain("search_product_docs");
  // The general action tools are the server's, never the model's.
  expect(tools).not.toContain("polynet_call");
  expect(tools).not.toContain("polynet_write");

  const toolRes = await callTool(member, admitted, "polynet_list", { path: "/" });
  const toolPayload = await toolRes.json();
  expect(toolRes.status, JSON.stringify(toolPayload)).toBe(200);
  expect(toolPayload.ok).toBe(true);
  expect(String(toolPayload.tool_result?.outputText ?? "")).toContain("/communities/club/");

  const settleRes = await settle(member, admitted);
  const settled = await settleRes.json();
  expect(settleRes.status, JSON.stringify(settled)).toBe(200);
  expect(settled.ok).toBe(true);
  expect(settled.status).toBe("ok");

  const state = await stateOf(t);
  expect(state.runs).toHaveLength(1);
  expect(state.runs[0]).toMatchObject({ status: "ok" });
  const eventTypes = state.events.map((event: any) => event.eventType);
  for (const step of [
    "run_started",
    "runtime_context_resolved",
    "turn_contract",
    "runtime_prompt_bundle_resolved",
    "runtime_provider_context_attested",
    "tool_call_started",
    "tool_call_finished",
    "do_settle_completed",
    "runtime_context_integrity_checked",
    "run_finished",
  ]) {
    expect(eventTypes, step).toContain(step);
  }
  expect(eventTypes.indexOf("tool_call_started")).toBeLessThan(
    eventTypes.indexOf("tool_call_finished"),
  );
  // Funded once, by the owner, and settled.
  expect(state.receipts).toHaveLength(1);
  expect(state.receipts[0]).toMatchObject({ status: "settled", communityId: w.communityId });
  expect(
    state.messages.some(
      (message: any) =>
        message.role === "assistant" && JSON.stringify(message.contentJson).includes("Saturdays"),
    ),
  ).toBe(true);
});

test("the provider failing: the turn ends in an error, the run says so, and the owner isn't charged as if it answered", async () => {
  stubProviderEnv();
  const t = convexTest(schema, modules);
  const w = await world(t);
  const { member, conversation } = await startTalk(t, w, "Hello?");
  const admitted = await (await admit(member, conversation.thread_key)).json();

  const settleRes = await settle(member, admitted, {
    outcome: "failed",
    assistant_text: "",
    provider_started: false,
    error_code: "openai_500",
    error_message: "boom",
    usage: { prompt_tokens: 0, completion_tokens: 0, usage_complete: true, provider_requests: [] },
  });
  expect(settleRes.status).toBe(200);

  const state = await stateOf(t);
  expect(state.runs[0]?.status).toBe("error");
  for (const receipt of state.receipts) {
    expect(receipt.status).not.toMatch(/settled|reserved/);
  }
});

test("a tool this turn wasn't offered fails closed before anything runs", async () => {
  stubProviderEnv();
  const t = convexTest(schema, modules);
  const w = await world(t);
  const { member, conversation } = await startTalk(t, w, "How much is Polynet?");
  const admitted = await (await admit(member, conversation.thread_key)).json();

  const toolRes = await callTool(member, admitted, "search_product_docs", { query: "pricing" });
  expect(toolRes.status).toBe(403);
  const state = await stateOf(t);
  const types = state.events.map((event: any) => event.eventType);
  expect(types).not.toContain("tool_call_started");
});

test("the tools a member's private talk is offered today", async () => {
  stubProviderEnv();
  const t = convexTest(schema, modules);
  const w = await world(t);
  const { member, conversation } = await startTalk(t, w, "Hi");
  const admitted = await (await admit(member, conversation.thread_key)).json();

  // Reading, web research (web_crawl was deleted), then one named tool per
  // thing a member may do here, in the order shared/actionTools.ts lists them.
  // Never the general action tools. Replying in the member's own direct
  // messages is offered, and waits for their yes every time.
  expect((admitted.tools ?? []).map((tool: any) => tool.name)).toEqual([
    "polynet_list",
    "polynet_read",
    "polynet_search",
    "web_research",
    "polynet_post",
    "polynet_reply",
    "polynet_edit_post",
    "polynet_delete_post",
    "polynet_react",
    "polynet_mark_lesson_done",
    "polynet_mark_channel_read",
    "polynet_request_join_pod",
    "polynet_reply_message",
    "polynet_remember",
    "polynet_update_soul",
  ]);
  // The guide's tools never ask for the community: the talk is in one.
  for (const tool of admitted.tools ?? []) {
    if (
      String(tool.name).startsWith("polynet_") &&
      !["polynet_list", "polynet_read", "polynet_search"].includes(tool.name)
    ) {
      expect(Object.keys(tool.parameters?.properties ?? {}), tool.name).not.toContain("community");
    }
  }
});

test("the same turn sent twice is answered once", async () => {
  stubProviderEnv();
  const t = convexTest(schema, modules);
  const w = await world(t);
  const { member, conversation } = await startTalk(t, w, "Say it once.");
  const admitted = await (await admit(member, conversation.thread_key)).json();
  await settle(member, admitted, { assistant_text: "Once." });

  const replayRes = await admit(member, conversation.thread_key);
  const replay = await replayRes.json();
  expect(replayRes.status).toBe(200);
  expect(replay.replay).toBe(true);
  expect(replay.content).toBe("Once.");

  const state = await stateOf(t);
  expect(state.runs).toHaveLength(1);
  expect(state.receipts).toHaveLength(1);
});

test("cancelled mid-turn: the run stops as cancelled and no finished answer is saved", async () => {
  stubProviderEnv();
  const t = convexTest(schema, modules);
  const w = await world(t);
  const { member, conversation } = await startTalk(t, w, "Take your time.");
  const admitted = await (await admit(member, conversation.thread_key)).json();

  // Member cancels via authoritative /runtime/runtime_cancel before the next tool runs.
  const cancelRes = await member.fetch("/runtime/runtime_cancel", {
    method: "POST",
    headers: { authorization: "Bearer test", "content-type": "application/json" },
    body: JSON.stringify({ thread_id: conversation.thread_key, run_id: "turn-1" }),
  });
  expect(cancelRes.status).toBe(200);

  // Subsequent tool calls fail closed once cancelled.
  const toolAfterCancel = await callTool(member, admitted, "polynet_list", { path: "/" });
  expect(toolAfterCancel.status).toBe(409);

  // Settling the aborted DO turn preserves partial content marked incomplete and reconciles funding.
  const settleRes = await settle(member, admitted, {
    outcome: "cancelled",
    assistant_text: "Partial stream...",
    reason: "user_cancelled",
  });
  expect(settleRes.status).toBe(200);

  const state = await stateOf(t);
  expect(state.runs[0]?.status).toBe("cancelled");
  const replies = state.messages.filter((message: any) => message.role === "assistant");
  for (const reply of replies) {
    expect(reply.contentJson?.meta?.partial_run).toMatchObject({
      status: "cancelled",
      incomplete: true,
    });
  }
  for (const receipt of state.receipts) {
    expect(receipt.status).not.toBe("reserved");
  }
});
