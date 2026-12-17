import { describe, expect, test, vi } from "vitest";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { CommunityAgentDO } from "./communityAgentDo";
import * as runner from "./turnRunner";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import {
  Harness,
  MemoryStorage,
  createRegistry,
  type AgentChange,
  type Conversation,
  type ConversationId,
  type ConversationInit,
  type SignalResult,
  type SignalToken,
  type Submission,
  type TaskId,
} from "@earendil-works/pi-durable";
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type Context as AiContext,
  type Model,
  type StreamOptions,
} from "@earendil-works/pi-ai";
import { createModels, createProvider, type Models } from "@earendil-works/pi-ai/models";
import {
  buildAuthorizedStatusPayload,
  buildCommunityThreadDoName,
  parseCommunityThreadDoName,
} from "./auth";
import { ConvexBridgeError, createConvexBridgeClient, type ConvexBridgeClient } from "./bridgeClient";
import { MemoryParkedTurnStore, SqliteParkedTurnStore } from "./parkedTurnStore";
import {
  buildExpiredApprovalFallbackExtension,
  buildProviderModels,
  extractTurnOutcomeFromEntries,
  resolveProviderForModelId,
  seedAdmittedHistory,
  splitAdmittedTranscript,
  stripProviderPrefix,
} from "./piAdapter";
import {
  formatDelegatedSseChunk,
  isTerminalDelegatedEvent,
  mapAgentEventToDelegatedSse,
  SqliteDelegatedStreamStore,
} from "./delegatedStreamStore";
import { handleAgentWorkerFetch } from "./router";
import {
  executeAdmittedTurn,
  executeResumedTurn,
  type ActiveTurnHandle,
  type PiBackendAdapter,
  type PiSessionAdapter,
} from "./turnRunner";
import type {
  AdmitTurnRequest,
  AdmitTurnResponse,
  AgentStreamEvent,
  AgentWorkerEnv,
  ExecuteToolRequest,
  ExecuteToolResponse,
  ParkTurnRequest,
  ParkTurnResponse,
  ResumeTurnRequest,
  ResumeTurnResponse,
  SettleTurnRequest,
  SettleTurnResponse,
} from "./types";

const TEST_SECRET = "test-bridge-secret-64-chars-0123456789abcdef0123456789abcdef0123";

function makeAdmittedTurn(overrides: Partial<Extract<AdmitTurnResponse, { replay: false }>> = {}): Extract<AdmitTurnResponse, { replay: false }> {
  return {
    ok: true,
    replay: false,
    run_id: "run_do_test_1",
    thread_id: "thread_1",
    thread_key: "community-conversation:comm_1:episode:1",
    community_id: "comm_1",
    community_slug: "builders",
    community_conversation: true,
    lens: "member_private",
    admitted_model_id: "gpt-5.4",
    max_output_tokens: 2048,
    prompt_cache_key: "comm_1:member_private",
    messages: [
      { role: "system", content: "You are the Builders community Guide." },
      { role: "user", content: "Hi earlier!" },
      { role: "assistant", content: "Welcome to Builders!" },
      { role: "user", content: "How many members are in Builders?" },
    ],
    tools: [
      {
        type: "function",
        name: "polynet_read",
        description: "Read a community file",
        parameters: {
          type: "object",
          properties: { path: { type: "string" } },
          required: ["path"],
          additionalProperties: false,
        },
        strict: true,
      },
    ],
    allowed_tool_names: ["polynet_read"],
    budget: {
      maxToolSteps: 10,
      maxRepeatedIdenticalCalls: 2,
      maxConsecutiveFailures: 5,
      maxNoProgressSteps: 5,
    },
    user_message_id: "msg_user_1",
    user_message_key: "user:community-conversation:comm_1:episode:1:run_do_test_1",
    user_message_seq: 3,
    assistant_message_key: "assistant:community-conversation:comm_1:episode:1:run_do_test_1",
    funding_session: {
      receipt_key: "member_agent_dock:run_do_test_1",
      claim_token: "claim_tok_1",
      funding_mode: "platform_subscription",
      model_id: "gpt-5.4",
      reserved_cost_micros: 5000,
    },
    ...overrides,
  };
}

type FakeStepHandler = (
  ctx: AiContext,
  options: StreamOptions | undefined,
  stepIndex: number,
) => Promise<AssistantMessage> | AssistantMessage;

function createFakeModels(steps: FakeStepHandler[], recordedContexts: AiContext[]): Models {
  let stepIndex = 0;
  const model: Model<"openai-responses"> = {
    id: "gpt-5.4",
    name: "gpt-5.4",
    api: "openai-responses",
    provider: "openai",
    baseUrl: "https://api.openai.test/v1",
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 400_000,
    maxTokens: 4096,
  };

  const runStep = (
    _model: Model<string>,
    context: AiContext,
    options?: StreamOptions,
  ) => {
    const stream = createAssistantMessageEventStream();
    const myStep = stepIndex++;
    recordedContexts.push(context);
    void (async () => {
      try {
        const handler = steps[myStep];
        if (!handler) {
          throw new Error(`Unexpected model step ${myStep}`);
        }
        const finalMsg = await handler(context, options, myStep);
        if (options?.signal?.aborted) {
          const abortedMsg: AssistantMessage = {
            ...finalMsg,
            stopReason: "aborted",
            errorMessage: "aborted",
          };
          stream.push({ type: "error", reason: "aborted", error: abortedMsg });
          stream.end(abortedMsg);
          return;
        }
        stream.push({ type: "start", partial: finalMsg });
        for (let idx = 0; idx < finalMsg.content.length; idx += 1) {
          const block = finalMsg.content[idx];
          if (block.type === "text" && block.text) {
            stream.push({ type: "text_start", contentIndex: idx, partial: finalMsg });
            stream.push({ type: "text_delta", contentIndex: idx, delta: block.text, partial: finalMsg });
            stream.push({ type: "text_end", contentIndex: idx, content: block.text, partial: finalMsg });
          }
        }
        const doneReason = finalMsg.stopReason === "toolUse" ? "toolUse" : "stop";
        stream.push({ type: "done", reason: doneReason, message: finalMsg });
        stream.end(finalMsg);
      } catch (err) {
        const errMsg: AssistantMessage = {
          role: "assistant",
          content: [],
          api: "openai-responses",
          provider: "openai",
          model: "gpt-5.4",
          usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason: options?.signal?.aborted ? "aborted" : "error",
          errorMessage: err instanceof Error ? err.message : String(err),
          timestamp: Date.now(),
        };
        stream.push({
          type: "error",
          reason: options?.signal?.aborted ? "aborted" : "error",
          error: errMsg,
        });
        stream.end(errMsg);
      }
    })();
    return stream;
  };

  const models = createModels();
  models.setProvider(
    createProvider({
      id: "openai",
      name: "OpenAI Test",
      baseUrl: "https://api.openai.test/v1",
      auth: {
        apiKey: {
          name: "Test API key",
          resolve: async () => ({ auth: { apiKey: "test-key" }, source: "env" }),
        },
      },
      models: [model],
      api: {
        stream: runStep as any,
        streamSimple: runStep as any,
      },
    }),
  );
  return models;
}

function createPersistentMemoryStorage(): MemoryStorage {
  const storage = new MemoryStorage();
  // Simulate DO SQLite surviving Harness.close() across Durable Object evictions.
  storage.close = async () => undefined;
  return storage;
}

async function createMemoryPiBackend(existingStorage?: MemoryStorage): Promise<{
  backend: PiBackendAdapter;
  storage: MemoryStorage;
  harness: Harness;
  close: () => Promise<void>;
}> {
  const registry = createRegistry();
  let currentModels = createFakeModels([], []);
  const storage = existingStorage ?? createPersistentMemoryStorage();
  const harness = await Harness.open(
    storage,
    {
      models: () => currentModels,
      registry,
      settings: {
        toolExecution: "sequential",
        compaction: { enabled: false },
      },
    },
    BACKGROUND_CONTEXT,
  );
  harness.resume();

  const submissionsByConvAndOp = new Map<string, Submission>();

  const wrapConversationId = (sessionId: string): PiSessionAdapter => {
    const convId = Number(sessionId) as ConversationId;
    const getConv = async (): Promise<Conversation> => {
      const found = await harness.conversation(convId, BACKGROUND_CONTEXT);
      if (!found) throw new Error(`conversation_not_found:${sessionId}`);
      return found;
    };
    return {
      id: sessionId,
      async submit(input, submitOpts) {
        const conv = await getConv();
        const sub = await conv.submit(
          { type: "input", content: input, requestId: submitOpts.operationId },
          BACKGROUND_CONTEXT,
        );
        submissionsByConvAndOp.set(`${sessionId}:${submitOpts.operationId}`, sub);
        return { operationId: submitOpts.operationId };
      },
      async steer(input, steerOpts) {
        const conv = await getConv();
        await conv.submit(
          {
            type: "input",
            content: input,
            whenBusy: "steer",
            requestId: steerOpts?.operationId,
          },
          BACKGROUND_CONTEXT,
        );
      },
      async abort() {
        const conv = await getConv();
        await conv.abort(BACKGROUND_CONTEXT);
      },
      async wait(operationId, signal) {
        const waitCtx = signal ? withAbortSignal(signal, BACKGROUND_CONTEXT) : BACKGROUND_CONTEXT;
        let sub = submissionsByConvAndOp.get(`${sessionId}:${operationId}`);
        if (!sub) {
          // Reopened after simulated DO eviction: re-discover the pending submission from harness.inspect().
          const inspected = await harness.inspect(BACKGROUND_CONTEXT);
          const rec = inspected.submissions.find(
            (item) => Number(item.conversationId) === Number(convId) && item.requestId === operationId,
          );
          if (!rec) {
            return { status: "unanswered", reason: "submission_not_found" };
          }
          sub = await harness.submission(rec.id, BACKGROUND_CONTEXT);
          if (!sub) {
            return { status: "unanswered", reason: "submission_not_found" };
          }
        }
        const settled = await sub.wait(waitCtx);
        if (settled.status === "done") {
          return { status: "done" };
        }
        return { status: "unanswered", reason: settled.reason };
      },
      async messages() {
        const conv = await getConv();
        const page = await conv.entries({ order: "ascending" }, 200, undefined, BACKGROUND_CONTEXT);
        return [...page.items];
      },
      async watch() {
        const conv = await getConv();
        return await conv.watch(BACKGROUND_CONTEXT);
      },
    };
  };

  const backend: PiBackendAdapter = {
    registry,
    setModelsForTurn(models) {
      currentModels = models;
    },
    async createSession(opts: { agent: AgentChange; init?: ConversationInit }) {
      const conv = await harness.createConversation(
        {
          ownership: { kind: "ownerless" },
          agent: opts.agent,
          init: opts.init,
        },
        BACKGROUND_CONTEXT,
      );
      return wrapConversationId(String(conv.id));
    },
    getSession(sessionId: string) {
      return wrapConversationId(sessionId);
    },
    async signalTask<T>(
      taskId: TaskId,
      token: SignalToken<T>,
      key: string,
      value: T,
    ): Promise<SignalResult> {
      return await harness.signal(taskId, token, key, value, BACKGROUND_CONTEXT);
    },
    async isTaskSleeping(taskId: TaskId): Promise<boolean> {
      const inspected = await harness.inspect(BACKGROUND_CONTEXT);
      const task = inspected.tasks.find((entry) => Number(entry.record.id) === Number(taskId));
      return task?.state.kind === "sleeping";
    },
  };

  return {
    backend,
    storage,
    harness,
    close: async () => {
      await harness.close(BACKGROUND_CONTEXT);
    },
  };
}

const unusedParkAndResume = {
  parkTurn: async (_body: ParkTurnRequest): Promise<ParkTurnResponse> => {
    throw new Error("parkTurn should not be called in this test");
  },
  resumeTurn: async (_body: ResumeTurnRequest): Promise<ResumeTurnResponse> => {
    throw new Error("resumeTurn should not be called in this test");
  },
};

describe("polynet-agent Worker routing and auth fail-closed", () => {
  test("GET /health succeeds and /api/agent/* enforces double auth + deterministic DO keying", async () => {
    const routedNames: string[] = [];
    const fakeEnv: AgentWorkerEnv = {
      CONVEX_SITE_URL: "https://wry-hawk-715.convex.site",
      ARX_AUTH_BRIDGE_SECRET: TEST_SECRET,
      OPENAI_API_KEY: "test-key",
      CLOUDFLARE_ENV: "staging",
      COMMUNITY_AGENT: {
        idFromName(name: string) {
          routedNames.push(name);
          return name as unknown as DurableObjectId;
        },
        get() {
          return {
            fetch: async () => new Response(JSON.stringify({ ok: true, routed: true }), { status: 200 }),
          } as unknown as DurableObjectStub;
        },
      } as unknown as DurableObjectNamespace,
    };

    const healthRes = await handleAgentWorkerFetch(new Request("https://polynet-agent.internal/health"), fakeEnv);
    expect(healthRes.status).toBe(200);
    expect(await healthRes.json()).toMatchObject({ ok: true, service: "polynet-agent" });

    // Missing bridge secret -> 401
    const noSecret = await handleAgentWorkerFetch(
      new Request("https://polynet-agent.internal/api/agent/status", {
        headers: { authorization: "Bearer jwt_1" },
      }),
      fakeEnv,
    );
    expect(noSecret.status).toBe(401);

    // Missing bearer token -> 401
    const noBearer = await handleAgentWorkerFetch(
      new Request("https://polynet-agent.internal/api/agent/status", {
        headers: { "x-arx-auth-bridge-secret": TEST_SECRET },
      }),
      fakeEnv,
    );
    expect(noBearer.status).toBe(401);

    // Invalid communityId containing ":" -> 400
    const badScope = await handleAgentWorkerFetch(
      new Request("https://polynet-agent.internal/api/agent/status", {
        headers: {
          "x-arx-auth-bridge-secret": TEST_SECRET,
          authorization: "Bearer jwt_1",
          "x-polynet-community-id": "comm:injected",
          "x-polynet-thread-key": "community-conversation:comm_1:episode:1",
        },
      }),
      fakeEnv,
    );
    expect(badScope.status).toBe(400);
    expect(buildCommunityThreadDoName({ communityId: "comm:bad", threadKey: "t1" })).toBeNull();

    // Valid double-auth request routes to community:${communityId}:thread:${threadKey}
    const okRes = await handleAgentWorkerFetch(
      new Request("https://polynet-agent.internal/api/agent/status", {
        headers: {
          "x-arx-auth-bridge-secret": TEST_SECRET,
          authorization: "Bearer jwt_1",
          "x-polynet-community-id": "comm_1",
          "x-polynet-thread-key": "community-conversation:comm_1:episode:1",
        },
      }),
      fakeEnv,
    );
    expect(okRes.status).toBe(200);
    expect(routedNames).toEqual(["community:comm_1:thread:community-conversation:comm_1:episode:1"]);
    expect(parseCommunityThreadDoName(routedNames[0])).toEqual({
      communityId: "comm_1",
      threadKey: "community-conversation:comm_1:episode:1",
    });
    expect(parseCommunityThreadDoName("community:bad:extra:thread:foo")).toBeNull();

    // P1: status payload hides active turn content/tools from a different actor (used by onConnect + WS ping)
    const activeSnapshot = {
      runId: "run_private_1",
      fullContent: "Secret member draft",
      tools: [{ call_id: "c1", tool_name: "polynet_read", status: "running" }],
    };
    expect(
      buildAuthorizedStatusPayload({
        actorToken: "jwt_other_actor",
        activeActorToken: "jwt_owner_actor",
        activeSnapshot,
      }),
    ).toEqual({ active: false, run_id: null, full_content: "", tools: [] });
    expect(
      buildAuthorizedStatusPayload({
        actorToken: "jwt_owner_actor",
        activeActorToken: "jwt_owner_actor",
        activeSnapshot,
      }),
    ).toEqual({
      active: true,
      run_id: "run_private_1",
      full_content: "Secret member draft",
      tools: [{ call_id: "c1", tool_name: "polynet_read", status: "running" }],
    });
    // Slice 3B: same sealed-cookie actor stays authorized across JWT rotation on refresh/tabs,
    // while a different actorId fails closed even with an active snapshot.
    expect(
      buildAuthorizedStatusPayload({
        actorToken: "jwt_owner_rotated_after_refresh",
        actorId: "user_owner_1",
        activeActorToken: "jwt_owner_actor",
        activeActorId: "user_owner_1",
        activeSnapshot,
      }),
    ).toEqual({
      active: true,
      run_id: "run_private_1",
      full_content: "Secret member draft",
      tools: [{ call_id: "c1", tool_name: "polynet_read", status: "running" }],
    });
    expect(
      buildAuthorizedStatusPayload({
        actorToken: "jwt_owner_actor",
        actorId: "user_other_2",
        activeActorToken: "jwt_owner_actor",
        activeActorId: "user_owner_1",
        activeSnapshot,
      }),
    ).toEqual({ active: false, run_id: null, full_content: "", tools: [] });
  });
});

describe("ConvexBridgeClient retry semantics", () => {
  test("retries transient 503 on idempotent /tool and /settle but never retries 409 on /admit", async () => {
    const calls: string[] = [];
    let toolAttempts = 0;
    const client = createConvexBridgeClient({
      convexSiteUrl: "https://wry-hawk-715.convex.site",
      bridgeSecret: TEST_SECRET,
      actorBearerToken: "jwt_test",
      fetchImpl: async (input) => {
        const url = String(input);
        calls.push(url);
        if (url.endsWith("/runtime/agent_do/admit")) {
          return new Response(JSON.stringify({ ok: false, code: "thread_run_in_progress" }), { status: 409 });
        }
        if (url.endsWith("/runtime/agent_do/tool")) {
          toolAttempts += 1;
          if (toolAttempts === 1) {
            return new Response(JSON.stringify({ ok: false, code: "transient_503" }), { status: 503 });
          }
          return new Response(
            JSON.stringify({
              ok: true,
              cached: false,
              provider_call_id: "call_1",
              tool_name: "polynet_read",
              normalized_args: { path: "/communities/builders/community.md" },
              tool_result: { status: "ok", exitCode: 0, outputText: "12 members", errorCode: null, errorMessage: null },
            }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ ok: true, already_settled: false, run_id: "r1", status: "ok" }), {
          status: 200,
        });
      },
    });

    await expect(client.admitTurn({ thread_id: "t1" })).rejects.toMatchObject({
      status: 409,
      code: "thread_run_in_progress",
    });
    expect(calls.filter((u) => u.endsWith("/admit"))).toHaveLength(1);

    const toolRes = await client.executeTool({
      run_id: "r1",
      thread_id: "t1",
      thread_key: "tk1",
      community_id: "comm_1",
      community_conversation: true,
      provider_call_id: "call_1",
      tool_name: "polynet_read",
      iteration: 1,
      args: { path: "/communities/builders/community.md" },
    });
    expect(toolRes.tool_result.outputText).toBe("12 members");
    expect(toolAttempts).toBe(2);
  });
});

describe("Pi durable turn runner over real @earendil-works/pi-durable Harness", () => {
  test("idempotent completed replay emits cached reply with 0 model calls and 0 settle calls", async () => {
    const { backend, close } = await createMemoryPiBackend();
    try {
      const recordedContexts: AiContext[] = [];
      let settleCalls = 0;
      const bridge: ConvexBridgeClient = {
        ...unusedParkAndResume,
        async admitTurn() {
          return {
            ok: true,
            replay: true,
            run_id: "run_replay_1",
            thread_id: "thread_1",
            thread_key: "community-conversation:comm_1:episode:1",
            community_id: "comm_1",
            content: "Cached replay answer.",
            assistantMessageId: "msg_a_1",
            assistantMessageKey: "assistant:k1",
            assistantMessageSeq: 4,
          };
        },
        async executeTool() {
          throw new Error("should not execute tool on replay");
        },
        async settleTurn() {
          settleCalls += 1;
          throw new Error("should not settle on replay");
        },
      };

      const events: AgentStreamEvent[] = [];
      const res = await executeAdmittedTurn({
        admitRequest: { thread_id: "community-conversation:comm_1:episode:1", idempotency_key: "run_replay_1" },
        bridge,
        backend,
        createModelsForTurn: () => createFakeModels([], recordedContexts),
        onEvent: (ev) => events.push(ev),
      });

      expect(res).toMatchObject({ ok: true, replay: true, status: "ok", content: "Cached replay answer." });
      expect(recordedContexts).toHaveLength(0);
      expect(settleCalls).toBe(0);
      expect(events.map((e) => e.event)).toEqual(["start", "delta", "done"]);
    } finally {
      await close();
    }
  });

  test("executes multi-step tool loop, streams deltas, and settles exact per-request OpenAI usage", async () => {
    const { backend, close } = await createMemoryPiBackend();
    try {
      const recordedContexts: AiContext[] = [];
      const toolRequests: ExecuteToolRequest[] = [];
      const settleRequests: SettleTurnRequest[] = [];
      const events: AgentStreamEvent[] = [];

      const bridge: ConvexBridgeClient = {
        ...unusedParkAndResume,
        async admitTurn() {
          return makeAdmittedTurn();
        },
        async executeTool(body): Promise<ExecuteToolResponse> {
          toolRequests.push(body);
          return {
            ok: true,
            cached: false,
            provider_call_id: body.provider_call_id,
            tool_name: body.tool_name,
            normalized_args: body.args,
            tool_result: {
              status: "ok",
              exitCode: 0,
              outputText: "# Builders\nActive members: 12",
              errorCode: null,
              errorMessage: null,
            },
          };
        },
        async settleTurn(body): Promise<SettleTurnResponse> {
          settleRequests.push(body);
          return {
            ok: true,
            already_settled: false,
            run_id: body.run_id,
            status: "ok",
            receipt_status: "settled",
            assistant_message_id: "msg_asst_9",
            assistant_message_key: "assistant:community-conversation:comm_1:episode:1:run_do_test_1",
            assistant_message_seq: 4,
          };
        },
      };

      const models = createFakeModels(
        [
          // Step 1: call polynet_read
          () => ({
            role: "assistant",
            content: [
              {
                type: "toolCall",
                id: "call_read_community_1",
                name: "polynet_read",
                arguments: { path: "/communities/builders/community.md" },
              },
            ],
            api: "openai-responses",
            provider: "openai",
            model: "gpt-5.4",
            responseModel: "gpt-5.4",
            responseId: "resp_step_1",
            usage: {
              // pi-ai reports uncached input separately from cacheRead/cacheWrite
              input: 110,
              output: 30,
              cacheRead: 40,
              cacheWrite: 0,
              totalTokens: 180,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
            stopReason: "toolUse",
            timestamp: Date.now(),
          }),
          // Step 2: final answer
          () => ({
            role: "assistant",
            content: [{ type: "text", text: "Builders currently has 12 active members." }],
            api: "openai-responses",
            provider: "openai",
            model: "gpt-5.4",
            responseModel: "gpt-5.4",
            responseId: "resp_step_2",
            usage: {
              // High cache hit (cacheRead > uncached input): total prompt = 100 + 120 = 220
              input: 100,
              output: 18,
              cacheRead: 120,
              cacheWrite: 0,
              totalTokens: 238,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
            stopReason: "stop",
            timestamp: Date.now(),
          }),
        ],
        recordedContexts,
      );

      const result = await executeAdmittedTurn({
        admitRequest: {
          thread_id: "community-conversation:comm_1:episode:1",
          idempotency_key: "run_do_test_1",
          message: { text: "How many members are in Builders?" },
        },
        bridge,
        backend,
        createModelsForTurn: () => models,
        onEvent: (ev) => events.push(ev),
      });

      expect(result).toMatchObject({
        ok: true,
        replay: false,
        status: "ok",
        content: "Builders currently has 12 active members.",
      });

      // Seeded prior history (user + assistant) + system instructions + latest user message were sent to step 1
      expect(recordedContexts).toHaveLength(2);
      expect(recordedContexts[0].messages.length).toBeGreaterThanOrEqual(4);
      expect(JSON.stringify(recordedContexts[0].messages)).toContain("You are the Builders community Guide.");

      // Tool executed via Convex bridge with exact provider_call_id
      expect(toolRequests).toHaveLength(1);
      expect(toolRequests[0]).toMatchObject({
        run_id: "run_do_test_1",
        provider_call_id: "call_read_community_1",
        tool_name: "polynet_read",
        args: { path: "/communities/builders/community.md" },
      });

      // Settlement sent exact per-request OpenAI token accounting (excluding seeded history!)
      expect(settleRequests).toHaveLength(1);
      expect(settleRequests[0]).toMatchObject({
        run_id: "run_do_test_1",
        outcome: "completed",
        assistant_text: "Builders currently has 12 active members.",
        usage: {
          prompt_tokens: 370,
          completion_tokens: 48,
          usage_complete: true,
          provider_requests: [
            {
              requestId: "resp_step_1",
              modelId: "gpt-5.4",
              serviceTier: "default",
              promptTokens: 150,
              completionTokens: 30,
              cachedInputTokens: 40,
              cacheWriteTokens: 0,
            },
            {
              requestId: "resp_step_2",
              modelId: "gpt-5.4",
              serviceTier: "default",
              promptTokens: 220,
              completionTokens: 18,
              cachedInputTokens: 120,
              cacheWriteTokens: 0,
            },
          ],
        },
      });

      expect(events.some((e) => e.event === "tool_start")).toBe(true);
      expect(events.some((e) => e.event === "tool_finish")).toBe(true);
      expect(events.some((e) => e.event === "delta")).toBe(true);
      expect(events[events.length - 1]).toMatchObject({
        event: "done",
        data: { status: "ok", content: "Builders currently has 12 active members." },
      });
    } finally {
      await close();
    }
  });

  test("mid-turn steer injects user steering message before next model step", async () => {
    const { backend, close } = await createMemoryPiBackend();
    try {
      const recordedContexts: AiContext[] = [];
      let activeHandle: ActiveTurnHandle | null = null;
      const settleRequests: SettleTurnRequest[] = [];

      const bridge: ConvexBridgeClient = {
        ...unusedParkAndResume,
        async admitTurn() {
          return makeAdmittedTurn({ run_id: "run_steer_1" });
        },
        async executeTool(body): Promise<ExecuteToolResponse> {
          // While tool 1 runs, user steers the active turn mid-flight!
          await activeHandle?.steer("Keep it to 3 words.");
          return {
            ok: true,
            cached: false,
            provider_call_id: body.provider_call_id,
            tool_name: body.tool_name,
            normalized_args: body.args,
            tool_result: {
              status: "ok",
              exitCode: 0,
              outputText: "Active members: 12",
              errorCode: null,
              errorMessage: null,
            },
          };
        },
        async settleTurn(body): Promise<SettleTurnResponse> {
          settleRequests.push(body);
          return {
            ok: true,
            already_settled: false,
            run_id: body.run_id,
            status: "ok",
            assistant_message_id: "msg_steer_1",
            assistant_message_key: "assistant:k_steer",
            assistant_message_seq: 5,
          };
        },
      };

      const models = createFakeModels(
        [
          () => ({
            role: "assistant",
            content: [
              {
                type: "toolCall",
                id: "call_steer_1",
                name: "polynet_read",
                arguments: { path: "/communities/builders/community.md" },
              },
            ],
            api: "openai-responses",
            provider: "openai",
            model: "gpt-5.4",
            responseId: "resp_steer_1",
            usage: {
              input: 100,
              output: 20,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 120,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
            stopReason: "toolUse",
            timestamp: Date.now(),
          }),
          () => ({
            role: "assistant",
            content: [{ type: "text", text: "Twelve active members." }],
            api: "openai-responses",
            provider: "openai",
            model: "gpt-5.4",
            responseId: "resp_steer_2",
            usage: {
              input: 140,
              output: 5,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 145,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
            stopReason: "stop",
            timestamp: Date.now(),
          }),
        ],
        recordedContexts,
      );

      const res = await executeAdmittedTurn({
        admitRequest: { thread_id: "community-conversation:comm_1:episode:1", idempotency_key: "run_steer_1" },
        bridge,
        backend,
        createModelsForTurn: () => models,
        onActiveTurn: (handle) => {
          activeHandle = handle;
        },
      });

      expect(res.ok).toBe(true);
      expect(recordedContexts).toHaveLength(2);
      // Verify step 2's prompt context includes the injected steering user message
      const step2Serialized = JSON.stringify(recordedContexts[1].messages);
      expect(step2Serialized).toContain("Keep it to 3 words.");
      expect(settleRequests[0]?.outcome).toBe("completed");
    } finally {
      await close();
    }
  });

  test("mid-turn stop aborts Pi session and settles cleanly as cancelled", async () => {
    const { backend, close } = await createMemoryPiBackend();
    try {
      const recordedContexts: AiContext[] = [];
      let activeHandle: ActiveTurnHandle | null = null;
      const settleRequests: SettleTurnRequest[] = [];

      const bridge: ConvexBridgeClient = {
        ...unusedParkAndResume,
        async admitTurn() {
          return makeAdmittedTurn({ run_id: "run_stop_1" });
        },
        async executeTool(body): Promise<ExecuteToolResponse> {
          // User clicks Stop mid-turn!
          void activeHandle?.stop();
          await new Promise((r) => setTimeout(r, 25));
          return {
            ok: true,
            cached: false,
            provider_call_id: body.provider_call_id,
            tool_name: body.tool_name,
            normalized_args: body.args,
            tool_result: { status: "ok", exitCode: 0, outputText: "ok", errorCode: null, errorMessage: null },
          };
        },
        async settleTurn(body): Promise<SettleTurnResponse> {
          settleRequests.push(body);
          return {
            ok: true,
            already_settled: false,
            run_id: body.run_id,
            status: "cancelled",
            receipt_status: "indeterminate",
            assistant_message_id: null,
            assistant_message_key: null,
            assistant_message_seq: null,
          };
        },
      };

      const models = createFakeModels(
        [
          () => ({
            role: "assistant",
            content: [
              {
                type: "toolCall",
                id: "call_stop_1",
                name: "polynet_read",
                arguments: { path: "/communities/builders/community.md" },
              },
            ],
            api: "openai-responses",
            provider: "openai",
            model: "gpt-5.4",
            responseId: "resp_stop_1",
            usage: {
              input: 100,
              output: 15,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 115,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
            stopReason: "toolUse",
            timestamp: Date.now(),
          }),
        ],
        recordedContexts,
      );

      const res = await executeAdmittedTurn({
        admitRequest: { thread_id: "community-conversation:comm_1:episode:1", idempotency_key: "run_stop_1" },
        bridge,
        backend,
        createModelsForTurn: () => models,
        onActiveTurn: (handle) => {
          activeHandle = handle;
        },
      });

      expect(res.status).toBe("cancelled");
      expect(recordedContexts).toHaveLength(1);
      expect(settleRequests).toHaveLength(1);
      expect(settleRequests[0]).toMatchObject({
        run_id: "run_stop_1",
        outcome: "cancelled",
        usage: { usage_complete: false },
      });
    } finally {
      await close();
    }
  });

  test("revoked community lens mid-turn (403) terminates immediately and settles failed without another model call", async () => {
    const { backend, close } = await createMemoryPiBackend();
    try {
      const recordedContexts: AiContext[] = [];
      const settleRequests: SettleTurnRequest[] = [];

      const bridge: ConvexBridgeClient = {
        ...unusedParkAndResume,
        async admitTurn() {
          return makeAdmittedTurn({ run_id: "run_revoked_1" });
        },
        async executeTool(): Promise<ExecuteToolResponse> {
          throw new ConvexBridgeError(403, "community_lens_unavailable", "Membership revoked.");
        },
        async settleTurn(body): Promise<SettleTurnResponse> {
          settleRequests.push(body);
          return {
            ok: true,
            already_settled: false,
            run_id: body.run_id,
            status: "error",
            receipt_status: "indeterminate",
            assistant_message_id: null,
            assistant_message_key: null,
            assistant_message_seq: null,
          };
        },
      };

      const models = createFakeModels(
        [
          () => ({
            role: "assistant",
            content: [
              {
                type: "toolCall",
                id: "call_revoked_1",
                name: "polynet_read",
                arguments: { path: "/communities/builders/community.md" },
              },
            ],
            api: "openai-responses",
            provider: "openai",
            model: "gpt-5.4",
            responseId: "resp_revoked_1",
            usage: {
              input: 100,
              output: 12,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 112,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
            stopReason: "toolUse",
            timestamp: Date.now(),
          }),
        ],
        recordedContexts,
      );

      const res = await executeAdmittedTurn({
        admitRequest: { thread_id: "community-conversation:comm_1:episode:1", idempotency_key: "run_revoked_1" },
        bridge,
        backend,
        createModelsForTurn: () => models,
      });

      expect(res.ok).toBe(false);
      expect(res.status).toBe("error");
      expect(recordedContexts).toHaveLength(1);
      expect(settleRequests).toHaveLength(1);
      expect(settleRequests[0]).toMatchObject({
        run_id: "run_revoked_1",
        outcome: "failed",
        error_code: "community_lens_unavailable",
      });
    } finally {
      await close();
    }
  });

  test("safety deadline aborts hung turn and settles failed with turn_safety_timeout", async () => {
    const { backend, close } = await createMemoryPiBackend();
    try {
      const recordedContexts: AiContext[] = [];
      const settleRequests: SettleTurnRequest[] = [];

      const bridge: ConvexBridgeClient = {
        ...unusedParkAndResume,
        async admitTurn() {
          return makeAdmittedTurn({ run_id: "run_timeout_1" });
        },
        async executeTool(): Promise<ExecuteToolResponse> {
          throw new Error("unexpected tool");
        },
        async settleTurn(body): Promise<SettleTurnResponse> {
          settleRequests.push(body);
          return {
            ok: true,
            already_settled: false,
            run_id: body.run_id,
            status: "error",
            receipt_status: "indeterminate",
            assistant_message_id: null,
            assistant_message_key: null,
            assistant_message_seq: null,
          };
        },
      };

      const models = createFakeModels(
        [
          async (_ctx, options) => {
            await new Promise<void>((resolve) => {
              const timer = setTimeout(resolve, 10_000);
              options?.signal?.addEventListener(
                "abort",
                () => {
                  clearTimeout(timer);
                  resolve();
                },
                { once: true },
              );
            });
            return {
              role: "assistant",
              content: [],
              api: "openai-responses",
              provider: "openai",
              model: "gpt-5.4",
              usage: {
                input: 0,
                output: 0,
                cacheRead: 0,
                cacheWrite: 0,
                totalTokens: 0,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
              },
              stopReason: "aborted",
              timestamp: Date.now(),
            };
          },
        ],
        recordedContexts,
      );

      const res = await executeAdmittedTurn({
        admitRequest: { thread_id: "community-conversation:comm_1:episode:1", idempotency_key: "run_timeout_1" },
        bridge,
        backend,
        createModelsForTurn: () => models,
        safetyTimeoutMs: 1_000,
      });

      expect(res.ok).toBe(false);
      expect(res.status).toBe("error");
      expect(settleRequests).toHaveLength(1);
      expect(settleRequests[0]).toMatchObject({
        run_id: "run_timeout_1",
        outcome: "failed",
        error_code: "turn_safety_timeout",
      });
    } finally {
      await close();
    }
  });

  test("P2: enforces maxRepeatedIdenticalCalls before calling Convex /tool and stops on consecutive failures", async () => {
    const { backend, close } = await createMemoryPiBackend();
    try {
      const recordedContexts: AiContext[] = [];
      const toolRequests: ExecuteToolRequest[] = [];
      const settleRequests: SettleTurnRequest[] = [];

      const bridge: ConvexBridgeClient = {
        ...unusedParkAndResume,
        async admitTurn() {
          return makeAdmittedTurn({
            run_id: "run_budget_1",
            budget: {
              maxToolSteps: 10,
              maxRepeatedIdenticalCalls: 1,
              maxConsecutiveFailures: 2,
              maxNoProgressSteps: 2,
            },
          });
        },
        async executeTool(body): Promise<ExecuteToolResponse> {
          toolRequests.push(body);
          return {
            ok: true,
            cached: false,
            provider_call_id: body.provider_call_id,
            tool_name: body.tool_name,
            normalized_args: body.args,
            tool_result: {
              status: "error",
              exitCode: null,
              outputText: "",
              errorCode: "not_found",
              errorMessage: "File not found.",
            },
          };
        },
        async settleTurn(body): Promise<SettleTurnResponse> {
          settleRequests.push(body);
          return {
            ok: true,
            already_settled: false,
            run_id: body.run_id,
            status: "error",
            receipt_status: "indeterminate",
            assistant_message_id: null,
            assistant_message_key: null,
            assistant_message_seq: null,
          };
        },
      };

      const makeToolCallStep = (callId: string, respId: string): AssistantMessage => ({
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: callId,
            name: "polynet_read",
            arguments: { path: "/communities/builders/missing.md" },
          },
        ],
        api: "openai-responses",
        provider: "openai",
        model: "gpt-5.4",
        responseId: respId,
        usage: {
          input: 100,
          output: 15,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 115,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "toolUse",
        timestamp: Date.now(),
      });

      const models = createFakeModels(
        [
          () => makeToolCallStep("call_dup_1", "resp_dup_1"),
          // Model tries the exact same failing call a second time — budget must block BEFORE Convex /tool!
          () => makeToolCallStep("call_dup_2", "resp_dup_2"),
          () => makeToolCallStep("call_dup_3", "resp_dup_3"),
        ],
        recordedContexts,
      );

      const res = await executeAdmittedTurn({
        admitRequest: { thread_id: "community-conversation:comm_1:episode:1", idempotency_key: "run_budget_1" },
        bridge,
        backend,
        createModelsForTurn: () => models,
      });

      // Only the FIRST call reached Convex /tool; the repeated call was blocked locally and tripped no-progress limit!
      expect(toolRequests).toHaveLength(1);
      expect(recordedContexts).toHaveLength(2);
      expect(res.ok).toBe(false);
      expect(res.status).toBe("error");
      expect(settleRequests[0]).toMatchObject({
        run_id: "run_budget_1",
        outcome: "failed",
        error_code: "runtime_tool_no_progress_limit",
      });
    } finally {
      await close();
    }
  });

  test("preserves Stop requested during admission and settles cancelled with 0 model calls", async () => {
    const { backend, close } = await createMemoryPiBackend();
    try {
      const settleRequests: SettleTurnRequest[] = [];
      const events: AgentStreamEvent[] = [];
      let modelFactoryCalled = false;

      const bridge: ConvexBridgeClient = {
        ...unusedParkAndResume,
        admitTurn: async () =>
          makeAdmittedTurn({
            run_id: "run_early_cancel_1",
          }),
        executeTool: async () => {
          throw new Error("should not execute tools");
        },
        settleTurn: async (body): Promise<SettleTurnResponse> => {
          settleRequests.push(body);
          return {
            ok: true,
            already_settled: false,
            status: "cancelled",
            run_id: body.run_id,
            receipt_status: "indeterminate",
            assistant_message_id: null,
            assistant_message_key: null,
            assistant_message_seq: null,
          };
        },
      };

      const res = await executeAdmittedTurn({
        admitRequest: {
          thread_id: "community-conversation:comm_1:episode:1",
          idempotency_key: "run_early_cancel_1",
        },
        bridge,
        backend,
        createModelsForTurn: () => {
          modelFactoryCalled = true;
          throw new Error("model should never be created on early stop");
        },
        shouldAbortBeforeStart: () => true,
        onEvent: (ev) => events.push(ev),
      });

      expect(modelFactoryCalled).toBe(false);
      expect(res.ok).toBe(false);
      expect(res.status).toBe("cancelled");
      expect(settleRequests).toHaveLength(1);
      expect(settleRequests[0]).toMatchObject({
        run_id: "run_early_cancel_1",
        outcome: "cancelled",
        provider_started: false,
        error_code: "user_cancelled",
      });
      expect(events.some((e) => e.event === "done" && e.data.status === "cancelled")).toBe(true);
    } finally {
      await close();
    }
  });
});

describe("Slice 4A-2: Durable ToolPark approval pause & PiHarness.signal() resume (real pi-durable)", () => {
  test("parks mid-turn on approval card, survives simulated DO eviction/reopen, resumes via signal, and settles incremental post-resume tokens", async () => {
    const parkedStore = new MemoryParkedTurnStore();
    const { backend: backend1, storage, close: close1 } = await createMemoryPiBackend();
    const recordedContexts: AiContext[] = [];
    const parkRequests: ParkTurnRequest[] = [];
    const settleRequests: SettleTurnRequest[] = [];
    const phase1Events: AgentStreamEvent[] = [];
    const phase2Events: AgentStreamEvent[] = [];

    const admitted = makeAdmittedTurn({
      run_id: "run_park_resume_do_1",
      tools: [
        {
          type: "function",
          name: "polynet_write",
          description: "Post in a community channel",
          parameters: {
            type: "object",
            properties: { path: { type: "string" }, text: { type: "string" } },
            required: ["path", "text"],
            additionalProperties: false,
          },
          strict: true,
        },
      ],
      allowed_tool_names: ["polynet_write"],
    });

    const bridgePhase1: ConvexBridgeClient = {
      ...unusedParkAndResume,
      admitTurn: async () => admitted,
      executeTool: async (body): Promise<ExecuteToolResponse> => ({
        ok: true,
        cached: false,
        provider_call_id: body.provider_call_id,
        tool_name: body.tool_name,
        normalized_args: body.args,
        tool_result: {
          status: "ok",
          exitCode: 0,
          outputText: JSON.stringify({
            ok: true,
            status: "waiting_for_person",
            question: "Post this in #General as you?",
            question_id: "q_approval_1",
            note: "Waiting for person.",
          }),
          errorCode: null,
          errorMessage: null,
        },
        park: {
          question_id: "q_approval_1",
          question: "Post this in #General as you?",
          wait_ms: 18 * 60 * 60 * 1000,
        },
      }),
      parkTurn: async (body): Promise<ParkTurnResponse> => {
        parkRequests.push(body);
        return {
          ok: true,
          already_parked: false,
          run_id: body.run_id,
          question_id: body.question_id,
          status: "waiting_approval",
          receipt_status: "settled",
          question_status: "waiting",
        };
      },
      settleTurn: async (body): Promise<SettleTurnResponse> => {
        settleRequests.push(body);
        return {
          ok: true,
          already_settled: false,
          run_id: body.run_id,
          status: "ok",
          receipt_status: "settled",
          assistant_message_id: "msg_final_1",
          assistant_message_key: admitted.assistant_message_key,
          assistant_message_seq: 4,
        };
      },
    };

    // Phase 1: Model calls polynet_write -> Convex returns park descriptor -> DO parks & settles pre-park tokens
    const phase1Models = createFakeModels(
      [
        () => ({
          role: "assistant",
          content: [
            {
              type: "toolCall",
              id: "call_write_1",
              name: "polynet_write",
              arguments: { path: "/communities/builders/channels/general/", text: "Hello everyone!" },
            },
          ],
          api: "openai-responses",
          provider: "openai",
          model: "gpt-5.4",
          usage: {
            input: 120,
            output: 20,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 140,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason: "toolUse",
          timestamp: Date.now(),
        }),
      ],
      recordedContexts,
    );

    const phase1Result = await executeAdmittedTurn({
      admitRequest: {
        thread_id: admitted.thread_key,
        idempotency_key: admitted.run_id,
      },
      bridge: bridgePhase1,
      backend: backend1,
      createModelsForTurn: () => phase1Models,
      parkedTurnStore: parkedStore,
      actorId: "user_member_1",
      onEvent: (ev) => phase1Events.push(ev),
    });

    expect(phase1Result.ok).toBe(true);
    expect(phase1Result.status).toBe("parked");
    expect(phase1Result.parkedQuestionId).toBe("q_approval_1");
    expect(settleRequests).toHaveLength(0); // Pre-park slice settled by /park, NOT /settle!
    expect(parkRequests).toHaveLength(1);
    expect(parkRequests[0]).toMatchObject({
      run_id: "run_park_resume_do_1",
      question_id: "q_approval_1",
      funding_session: admitted.funding_session,
      usage: {
        prompt_tokens: 120,
        completion_tokens: 20,
        usage_complete: true,
      },
    });
    expect(phase1Events.some((e) => e.event === "parked" && e.data.question_id === "q_approval_1")).toBe(true);

    const savedRow = parkedStore.getByQuestionId("q_approval_1");
    expect(savedRow).not.toBeNull();
    // Verify ZERO secrets/JWTs/claim tokens are stored in parked metadata
    expect(JSON.stringify(savedRow)).not.toContain("claim_tok_1");

    // Simulate Durable Object eviction & cold restart hours later over the exact same durable storage!
    await close1();
    const { backend: backend2, close: close2 } = await createMemoryPiBackend(storage);

    try {
      const resumedFundingSession = {
        receipt_key: "member_agent_dock:run_park_resume_do_1:resume:q_approval_1",
        claim_token: "claim_tok_resume_2",
        funding_mode: "platform_subscription" as const,
        model_id: "gpt-5.4",
        reserved_cost_micros: 5000,
      };
      const resumedPacket: ResumeTurnResponse = {
        ok: true,
        run_id: admitted.run_id,
        thread_id: admitted.thread_id,
        thread_key: admitted.thread_key,
        community_id: admitted.community_id,
        lens: "member_private",
        admitted_model_id: "gpt-5.4",
        max_output_tokens: 2048,
        allowed_tool_names: ["polynet_write"],
        budget: admitted.budget,
        funding_session: resumedFundingSession,
        decision: {
          question_id: "q_approval_1",
          question: "Post this in #General as you?",
          status: "done",
          result_line: "Posted in #General as you.",
          result_path: "/c/builders/chat/general",
          answer_line_for_guide: "They said Yes to 'Post this in #General as you?': Posted in #General as you.",
        },
      };

      // Phase 2: Model receives the authoritative approval outcome and generates final confirmation
      const phase2Models = createFakeModels(
        [
          (ctx) => {
            // Verify the resumed model actually sees the authoritative tool result from ApprovalDecisionSignal!
            const serialized = JSON.stringify(ctx.messages);
            expect(serialized).toContain("Posted in #General as you.");
            return {
              role: "assistant",
              content: [{ type: "text", text: "Done! I posted your welcome message in #General." }],
              api: "openai-responses",
              provider: "openai",
              model: "gpt-5.4",
              usage: {
                input: 240,
                output: 35,
                cacheRead: 0,
                cacheWrite: 0,
                totalTokens: 275,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
              },
              stopReason: "stop",
              timestamp: Date.now(),
            };
          },
        ],
        recordedContexts,
      );

      const phase2Result = await executeResumedTurn({
        parkedRow: savedRow!,
        resumed: resumedPacket,
        bridge: bridgePhase1,
        backend: backend2,
        createModelsForResume: () => phase2Models,
        parkedTurnStore: parkedStore,
        actorId: "user_member_1",
        onEvent: (ev) => phase2Events.push(ev),
      });

      expect(phase2Result.ok).toBe(true);
      expect(phase2Result.status).toBe("ok");
      expect(phase2Result.content).toBe("Done! I posted your welcome message in #General.");
      expect(parkedStore.getByQuestionId("q_approval_1")).toBeNull();

      // Final /settle MUST use the fresh :resume funding session and ONLY incremental post-resume tokens (no double-billing!)
      expect(settleRequests).toHaveLength(1);
      expect(settleRequests[0]).toMatchObject({
        run_id: "run_park_resume_do_1",
        outcome: "completed",
        assistant_text: "Done! I posted your welcome message in #General.",
        funding_session: resumedFundingSession,
        usage: {
          prompt_tokens: 240,
          completion_tokens: 35,
          usage_complete: true,
        },
      });
      expect(phase2Events.some((e) => e.event === "done" && e.data.status === "ok")).toBe(true);
    } finally {
      await close2();
    }
  });

  test("cancel fence before park aborts cleanly without persisting a parked turn", async () => {
    const parkedStore = new MemoryParkedTurnStore();
    const { backend, close } = await createMemoryPiBackend();
    const recordedContexts: AiContext[] = [];
    const settleRequests: SettleTurnRequest[] = [];

    try {
      const admitted = makeAdmittedTurn({
        run_id: "run_park_cancelled_1",
        tools: [
          {
            type: "function",
            name: "polynet_write",
            description: "Post in channel",
            parameters: { type: "object", properties: { text: { type: "string" } } },
          },
        ],
        allowed_tool_names: ["polynet_write"],
      });

      const bridge: ConvexBridgeClient = {
        ...unusedParkAndResume,
        admitTurn: async () => admitted,
        executeTool: async (body) => ({
          ok: true,
          cached: false,
          provider_call_id: body.provider_call_id,
          tool_name: body.tool_name,
          normalized_args: body.args,
          tool_result: {
            status: "ok",
            exitCode: 0,
            outputText: JSON.stringify({ status: "waiting_for_person", question_id: "q_cancel_1" }),
            errorCode: null,
            errorMessage: null,
          },
          park: {
            question_id: "q_cancel_1",
            question: "Post this?",
            wait_ms: 60_000,
          },
        }),
        parkTurn: async (body) => ({
          ok: true,
          already_parked: false,
          run_id: body.run_id,
          question_id: body.question_id,
          status: "cancelled",
          receipt_status: "indeterminate",
        }),
        settleTurn: async (body) => {
          settleRequests.push(body);
          return {
            ok: true,
            already_settled: false,
            run_id: body.run_id,
            status: "cancelled",
            receipt_status: "indeterminate",
            assistant_message_id: null,
            assistant_message_key: null,
            assistant_message_seq: null,
          };
        },
      };

      const models = createFakeModels(
        [
          () => ({
            role: "assistant",
            content: [{ type: "toolCall", id: "call_c1", name: "polynet_write", arguments: { text: "hi" } }],
            api: "openai-responses",
            provider: "openai",
            model: "gpt-5.4",
            usage: { input: 50, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 60, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
            stopReason: "toolUse",
            timestamp: Date.now(),
          }),
        ],
        recordedContexts,
      );

      const res = await executeAdmittedTurn({
        admitRequest: { thread_id: admitted.thread_key, idempotency_key: admitted.run_id },
        bridge,
        backend,
        createModelsForTurn: () => models,
        parkedTurnStore: parkedStore,
      });

      expect(res.status).toBe("cancelled");
      expect(parkedStore.listAll()).toHaveLength(0);
      expect(settleRequests).toHaveLength(1);
      expect(settleRequests[0].outcome).toBe("cancelled");
    } finally {
      await close();
    }
  });

  test("cold-start expired approval fallback terminates with zero model calls when wait_ms expires", async () => {
    const parkedStore = new MemoryParkedTurnStore();
    const { backend: backend1, storage, close: close1 } = await createMemoryPiBackend();
    const recordedContexts: AiContext[] = [];
    const expiredIds: string[] = [];

    const admitted = makeAdmittedTurn({
      run_id: "run_park_expire_1",
      tools: [
        {
          type: "function",
          name: "polynet_write",
          description: "Post in channel",
          parameters: { type: "object", properties: { text: { type: "string" } } },
        },
      ],
      allowed_tool_names: ["polynet_write"],
    });

    const bridge: ConvexBridgeClient = {
      ...unusedParkAndResume,
      admitTurn: async () => admitted,
      executeTool: async (body) => ({
        ok: true,
        cached: false,
        provider_call_id: body.provider_call_id,
        tool_name: body.tool_name,
        normalized_args: body.args,
        tool_result: {
          status: "ok",
          exitCode: 0,
          outputText: JSON.stringify({ status: "waiting_for_person", question_id: "q_expire_1" }),
          errorCode: null,
          errorMessage: null,
        },
        park: {
          question_id: "q_expire_1",
          question: "Post this?",
          wait_ms: 1_000, // 1s expiry for fast test
        },
      }),
      parkTurn: async (body) => ({
        ok: true,
        already_parked: false,
        run_id: body.run_id,
        question_id: body.question_id,
        status: "waiting_approval",
        receipt_status: "settled",
        question_status: "waiting",
      }),
      settleTurn: async () => {
        throw new Error("should not settle");
      },
    };

    const res = await executeAdmittedTurn({
      admitRequest: { thread_id: admitted.thread_key, idempotency_key: admitted.run_id },
      bridge,
      backend: backend1,
      createModelsForTurn: () =>
        createFakeModels(
          [
            () => ({
              role: "assistant",
              content: [{ type: "toolCall", id: "call_exp_1", name: "polynet_write", arguments: { text: "hi" } }],
              api: "openai-responses",
              provider: "openai",
              model: "gpt-5.4",
              usage: { input: 50, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 60, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
              stopReason: "toolUse",
              timestamp: Date.now(),
            }),
          ],
          recordedContexts,
        ),
      parkedTurnStore: parkedStore,
    });
    expect(res.status).toBe("parked");
    const savedRow = parkedStore.getByQuestionId("q_expire_1")!;
    expect(savedRow).not.toBeNull();
    await close1();

    // Wait for the 1s sleep deadline, then reopen with ONLY the cold-start expiry fallback extension
    await new Promise((r) => setTimeout(r, 1_100));
    let coldModelCalls = 0;
    const coldRegistry = createRegistry();
    coldRegistry.install(
      buildExpiredApprovalFallbackExtension(savedRow.tools, (qId) => {
        expiredIds.push(qId);
        parkedStore.deleteByQuestionId(qId);
      }),
    );
    const coldHarness = await Harness.open(
      storage,
      {
        models: () =>
          createFakeModels(
            [
              () => {
                coldModelCalls += 1;
                throw new Error("expired fallback must NOT call OpenAI!");
              },
            ],
            [],
          ),
        registry: coldRegistry,
        settings: { toolExecution: "sequential", compaction: { enabled: false } },
      },
      BACKGROUND_CONTEXT,
    );
    try {
      coldHarness.resume();
      const inspected = await coldHarness.inspect(BACKGROUND_CONTEXT);
      const subRec = inspected.submissions.find((s) => s.requestId === savedRow.operation_id);
      if (subRec) {
        const sub = await coldHarness.submission(subRec.id, BACKGROUND_CONTEXT);
        await sub?.wait(BACKGROUND_CONTEXT);
      }
      expect(coldModelCalls).toBe(0);
      expect(expiredIds).toContain("q_expire_1");
      expect(parkedStore.getByQuestionId("q_expire_1")).toBeNull();
    } finally {
      await coldHarness.close(BACKGROUND_CONTEXT);
    }
  });

  test("splitAdmittedTranscript forwards camelCase imageUrl HTTPS photos as base64 ImageContent and blocks unsafe URLs", async () => {
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(pngBytes, {
        status: 200,
        headers: { "content-type": "image/png" },
      }),
    );
    try {
      const result = await splitAdmittedTranscript([
        { role: "system", content: "You are a helpful Guide." },
        {
          role: "user",
          content: [
            { type: "text", text: "What is in this photo?" },
            { type: "image", imageUrl: "https://wry-hawk-715.convex.cloud/api/storage/signed-photo-1" },
            { type: "image", imageUrl: "http://127.0.0.1/secret.png" },
            { type: "image", image_url: "data:image/jpeg;base64,/9j/4AAQ" },
          ],
        },
      ]);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(result.latestUserInput).toEqual([
        { type: "text", text: "What is in this photo?" },
        { type: "image", mimeType: "image/png", data: btoa(String.fromCharCode(...pngBytes)) },
        { type: "text", text: "[Image attachment unavailable]" },
        { type: "image", mimeType: "image/jpeg", data: "/9j/4AAQ" },
      ]);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  test("buildProviderModels registers native Pi 1.9.0 Meta muse-ember-1.1 and fails closed without META_API_KEY", () => {
    expect(resolveProviderForModelId("muse-ember-1.1")).toBe("meta");
    expect(resolveProviderForModelId("meta/muse-ember-1.1")).toBe("meta");
    expect(resolveProviderForModelId("gpt-6-luna")).toBe("openai");
    expect(stripProviderPrefix("meta/muse-ember-1.1")).toBe("muse-ember-1.1");

    expect(() =>
      buildProviderModels({
        openAiApiKey: "sk-openai-only",
        admittedModelId: "muse-ember-1.1",
      }),
    ).toThrow("meta_api_key_missing");

    const metaModels = buildProviderModels({
      openAiApiKey: "sk-openai-only",
      metaApiKey: "meta-test-key",
      admittedModelId: "muse-ember-1.1",
      maxOutputTokens: 2048,
    });
    const resolved = metaModels.getModel("meta", "muse-ember-1.1");
    expect(resolved).toBeDefined();
    expect(resolved?.provider).toBe("meta");
    expect(resolved?.api).toBe("openai-responses");
    expect(resolved?.baseUrl).toBe("https://api.meta.ai/v1");
    expect(resolved?.contextWindow).toBe(1_048_576);
    expect(resolved?.maxTokens).toBe(2048);
    expect(resolved?.cost.input).toBe(0.07);
    expect(resolved?.cost.output).toBe(0.35);
    expect(resolved?.cost.cacheRead).toBe(0.002);
  });

  test("seedAdmittedHistory tags assistant entries with resolved provider and stripped modelId", async () => {
    const appended: Array<{ entry: unknown; payload: any }> = [];
    const fakeTx = {
      appendEntry: async (entry: unknown, _convId: unknown, payload: any) => {
        appended.push({ entry, payload });
      },
    } as any;

    await seedAdmittedHistory(
      fakeTx,
      1 as ConversationId,
      [
        { role: "user", content: "Hi" },
        { role: "assistant", content: "Hello from Muse." },
      ],
      "meta/muse-ember-1.1",
    );

    expect(appended).toHaveLength(2);
    const assistantMsg = appended[1].payload.model[0] as AssistantMessage;
    expect(assistantMsg.provider).toBe("meta");
    expect(assistantMsg.model).toBe("muse-ember-1.1");
  });

  test("extractTurnOutcomeFromEntries recombines pi-ai uncached input with cacheRead and cacheWrite into total promptTokens", () => {
    const fakeAssistantEntry = {
      kind: "pi.assistant",
      model: [
        {
          role: "assistant",
          content: [{ type: "text", text: "Cached answer" }],
          api: "openai-responses",
          provider: "meta",
          model: "muse-ember-1.1",
          responseModel: "muse-ember-1.1-20261208",
          responseId: "resp_cache_heavy",
          usage: {
            input: 200,
            output: 50,
            cacheRead: 8_000,
            cacheWrite: 100,
            totalTokens: 8_350,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason: "stop",
          timestamp: Date.now(),
        },
      ],
    } as any;

    const extracted = extractTurnOutcomeFromEntries({
      entries: [fakeAssistantEntry],
      seededEntryCount: 0,
      fallbackModelId: "muse-ember-1.1",
    });

    expect(extracted.usageComplete).toBe(true);
    expect(extracted.promptTokens).toBe(8_300);
    expect(extracted.completionTokens).toBe(50);
    expect(extracted.providerRequests).toEqual([
      {
        requestId: "resp_cache_heavy",
        modelId: "muse-ember-1.1-20261208",
        serviceTier: "default",
        promptTokens: 8_300,
        completionTokens: 50,
        cachedInputTokens: 8_000,
        cacheWriteTokens: 100,
      },
    ]);
  });

  test("executeAdmittedTurn sets thinkingLevel to medium on Pi sessions", async () => {
    const capturedAgentChanges: AgentChange[] = [];
    const { backend: realBackend, close } = await createMemoryPiBackend();
    const spyingBackend: PiBackendAdapter = {
      ...realBackend,
      createSession: async (args) => {
        capturedAgentChanges.push(args.agent);
        return await realBackend.createSession(args);
      },
    };

    try {
      const admitted = makeAdmittedTurn({ admitted_model_id: "muse-ember-1.1" });
      const bridge: ConvexBridgeClient = {
        admitTurn: async () => admitted,
        executeTool: async () => {
          throw new Error("unexpected tool call");
        },
        settleTurn: async () => ({
          ok: true,
          already_settled: false,
          run_id: admitted.run_id,
          status: "ok",
          assistant_message_id: "msg_1",
          assistant_message_key: "key_1",
          assistant_message_seq: 1,
        }),
        parkTurn: async () => {
          throw new Error("unexpected park");
        },
        resumeTurn: async () => {
          throw new Error("unexpected resume");
        },
      };

      const metaModel: Model<"openai-responses"> = {
        id: "muse-ember-1.1",
        name: "Muse Ember 1.1",
        api: "openai-responses",
        provider: "meta",
        baseUrl: "https://api.meta.test/v1",
        reasoning: true,
        input: ["text", "image"],
        cost: { input: 0.07, output: 0.35, cacheRead: 0.002, cacheWrite: 0 },
        contextWindow: 1_048_576,
        maxTokens: 2048,
      };
      const runMetaStep = () => {
        const stream = createAssistantMessageEventStream();
        void (async () => {
          const finalMsg: AssistantMessage = {
            role: "assistant",
            content: [{ type: "text", text: "Hi from Meta!" }],
            api: "openai-responses",
            provider: "meta",
            model: "muse-ember-1.1",
            responseModel: "muse-ember-1.1",
            responseId: "resp_meta_turn_1",
            usage: {
              input: 100,
              output: 10,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 110,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
            stopReason: "stop",
            timestamp: Date.now(),
          };
          stream.push({ type: "done", reason: "stop", message: finalMsg });
          stream.end(finalMsg);
        })();
        return stream;
      };
      const metaModels = createModels();
      metaModels.setProvider(
        createProvider({
          id: "meta",
          name: "Meta Test",
          baseUrl: "https://api.meta.test/v1",
          auth: {
            apiKey: {
              name: "Meta API key",
              resolve: async () => ({ auth: { apiKey: "meta-test-key" }, source: "env" }),
            },
          },
          models: [metaModel],
          api: {
            stream: runMetaStep as any,
            streamSimple: runMetaStep as any,
          },
        }),
      );

      const res = await executeAdmittedTurn({
        admitRequest: { thread_id: admitted.thread_key, idempotency_key: admitted.run_id, message: { text: "Hello" } },
        bridge,
        backend: spyingBackend,
        createModelsForTurn: () => metaModels,
      });

      expect(res.ok).toBe(true);
      expect(res.status).toBe("ok");
      expect(capturedAgentChanges).toHaveLength(1);
      expect(capturedAgentChanges[0].model).toEqual({ provider: "meta", modelId: "muse-ember-1.1" });
      expect(capturedAgentChanges[0].thinkingLevel).toBe("medium");
    } finally {
      await close();
    }
  });
});

// The Cloudflare Agent shell requires workerd. Exercise the actual DO request
// handlers and both SQLite stores in Node, with no live Cloudflare bindings.
vi.mock("agents", () => ({
  Agent: class {
    lifecycle = { use() {} };
    constructor(readonly ctx: DurableObjectState, readonly env: AgentWorkerEnv) {}
    get name() { return this.ctx.id.name; }
    getConnections() { return []; }
  },
}));
vi.mock("agents/harness/pi", () => ({ PiHarness: class {} }));

function testSql(db: DatabaseSync) {
  return {
    exec(query: string, ...bindings: SQLInputValue[]) {
      const rows = db.prepare(query).all(...bindings);
      return { toArray: () => rows };
    },
  };
}

describe("delegated Guide Worker transport", () => {
  test("only secret and ticket route to independent app + member Durable Objects", async () => {
    const names: string[] = [];
    const env = { ARX_AUTH_BRIDGE_SECRET: TEST_SECRET, COMMUNITY_AGENT: {
      idFromName(name: string) { names.push(name); return name; },
      get() { return { fetch: async () => new Response(null, { status: 202 }) }; },
    } } as unknown as AgentWorkerEnv;
    const path = "https://polynet-agent.internal/api/internal/guide/dispatch";
    const route = (headers: Record<string, string>, appId = "app1", userId = "u1") =>
      handleAgentWorkerFetch(new Request(path, { method: "POST", headers,
        body: JSON.stringify({ appId, userId, communityId: "club", threadId: "t", runId: "run" }) }), env);
    const both = { "x-arx-auth-bridge-secret": TEST_SECRET, "x-polynet-guide-ticket": "one-use" };
    expect((await route({ "x-arx-auth-bridge-secret": TEST_SECRET })).status).toBe(401);
    expect((await route({ "x-polynet-guide-ticket": "one-use" })).status).toBe(401);
    expect((await route({ ...both, authorization: "Bearer psk_app" })).status).toBe(401);
    expect((await route({ ...both, cookie: "studio=session" })).status).toBe(401);
    expect((await route(both, "app:invalid")).status).toBe(400);
    expect((await route(both)).status).toBe(202);
    await route(both, "app2");
    await route(both, "app1", "u2");
    expect(names).toEqual(["delegated:app1:u1:club:t", "delegated:app2:u1:club:t", "delegated:app1:u2:club:t"]);
  });

  test("never sends a bearer, rotates execution credentials on resume and limits tickets to admission", async () => {
    const requests: Array<{ headers: Headers; body: Record<string, string> }> = [];
    const client = (ticket: string) => createConvexBridgeClient({
      convexSiteUrl: "https://convex.test", bridgeSecret: TEST_SECRET, delegated: { appId: "app", userId: "member", ticket },
      fetchImpl: async (_, init) => {
        requests.push({ headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) });
        return Response.json({ ok: true });
      },
    });
    const first = client("ticket1");
    await first.admitTurn({ thread_id: "thread" });
    await first.executeTool({} as ExecuteToolRequest);
    await first.parkTurn({} as ParkTurnRequest);
    const next = client("ticket2");
    await next.resumeTurn({} as ResumeTurnRequest);
    await next.settleTurn({} as SettleTurnRequest);
    for (const { body, headers } of requests) {
      expect(body).toMatchObject({ app_id: "app", user_id: "member" });
      expect(headers.has("authorization")).toBe(false);
      expect(headers.get("x-arx-auth-bridge-secret")).toBe(TEST_SECRET);
    }
    expect(requests.map(r => r.headers.get("x-polynet-guide-ticket"))).toEqual(["ticket1", null, null, "ticket2", null]);
    const ids = requests.map(r => r.headers.get("x-polynet-guide-execution"));
    expect(ids[0]).toBeTruthy();
    expect(ids[3]).not.toBe(ids[0]);
    expect(ids).toEqual([ids[0], ids[0], ids[0], ids[3], ids[3]]);
  });

  test("delegated SSE event allowlist drops tool/reasoning details and strips message text from done", () => {
    expect(
      mapAgentEventToDelegatedSse(
        {
          event: "tool_start",
          data: { run_id: "ag_1", call_id: "c1", tool_name: "polynet_read", status: "running" },
        },
        "gt_1",
      ),
    ).toBeNull();
    expect(
      mapAgentEventToDelegatedSse(
        {
          event: "tool_finish",
          data: { run_id: "ag_1", call_id: "c1", tool_name: "polynet_read", status: "ok" },
        },
        "gt_1",
      ),
    ).toBeNull();
    expect(
      mapAgentEventToDelegatedSse(
        {
          event: "delta",
          data: { run_id: "ag_1", delta: "Hello", full_content: "Hello", stage: "streaming" },
        },
        "gt_1",
      ),
    ).toEqual({ event: "delta", data: { turn_id: "gt_1", delta: "Hello" } });
    const done = mapAgentEventToDelegatedSse(
      {
        event: "done",
        data: {
          run_id: "ag_1",
          content: "Private text",
          full_content: "Private text",
          status: "ok",
          replay: false,
          engine_id: "cloudflare_pi_do",
          assistant_message_id: "m1",
          assistant_message_key: "k1",
          assistant_message_seq: 1,
          prompt_tokens: 10,
          completion_tokens: 5,
        },
      },
      "gt_1",
    );
    expect(done).toEqual({ event: "done", data: { turn_id: "gt_1" } });
    expect(isTerminalDelegatedEvent("done")).toBe(true);
    expect(isTerminalDelegatedEvent("delta")).toBe(false);
    expect(
      formatDelegatedSseChunk({
        run_id: "ag_1",
        seq: 4,
        event_type: "done",
        payload_json: JSON.stringify({ turn_id: "gt_1" }),
        created_at_ms: 1,
      }),
    ).toBe('id: 4\nevent: done\ndata: {"turn_id":"gt_1"}\n\n');
  });

  test("router /api/internal/guide/events enforces bridge auth, rejects browser credentials, and routes to delegated DO", async () => {
    const routedNames: string[] = [];
    const env = {
      ARX_AUTH_BRIDGE_SECRET: TEST_SECRET,
      CONVEX_SITE_URL: "https://convex.test",
      OPENAI_API_KEY: "test",
      COMMUNITY_AGENT: {
        idFromName(name: string) {
          routedNames.push(name);
          return name as unknown as DurableObjectId;
        },
        get() {
          return {
            fetch: async () =>
              new Response("event: done\ndata: {\"turn_id\":\"gt_1\"}\n\n", {
                status: 200,
                headers: { "content-type": "text/event-stream; charset=utf-8" },
              }),
          } as unknown as DurableObjectStub;
        },
      } as unknown as DurableObjectNamespace,
    };

    const scopeHeaders = {
      "x-arx-auth-bridge-secret": TEST_SECRET,
      "x-polynet-app-id": "app_1",
      "x-polynet-user-id": "user_1",
      "x-polynet-community-id": "comm_1",
      "x-polynet-thread-id": "thread_1",
      "x-polynet-run-id": "ag_1",
      "x-polynet-turn-id": "gt_1",
    };

    // Missing bridge secret -> 401
    expect(
      (await handleAgentWorkerFetch(new Request("https://polynet-agent.internal/api/internal/guide/events"), env))
        .status,
    ).toBe(401);

    // Browser authorization header present -> 401
    expect(
      (
        await handleAgentWorkerFetch(
          new Request("https://polynet-agent.internal/api/internal/guide/events", {
            headers: { ...scopeHeaders, authorization: "Bearer pmem_bad" },
          }),
          env,
        )
      ).status,
    ).toBe(401);

    // Valid internal request routes to delegated DO
    const okRes = await handleAgentWorkerFetch(
      new Request("https://polynet-agent.internal/api/internal/guide/events", {
        headers: scopeHeaders,
      }),
      env,
    );
    expect(okRes.status).toBe(200);
    expect(routedNames).toEqual(["delegated:app_1:user_1:comm_1:thread_1"]);
  });

  test.for(["done", "approval_required", "error", "throw", "error_then_throw"] as const)(
    "a resumed delegated DO streams a live delta and a single terminal frame (%s)", async (outcome, { onTestFinished }) => {
      const terminal = outcome === "throw" || outcome === "error_then_throw" ? "error" : outcome;
      const db = new DatabaseSync(":memory:");
      const sql = testSql(db);
      const scope = { appId: "app", userId: "member", communityId: "club", threadId: "th", runId: "ag_1", turnId: "gt_1", questionId: "old" };
      const work: Promise<unknown>[] = [];
      const ctx = { storage: { sql }, id: { name: "delegated:app:member:club:th" },
        waitUntil: (task: Promise<unknown>) => work.push(task) } as unknown as DurableObjectState;
      const env = { CONVEX_SITE_URL: "https://convex.test", OPENAI_API_KEY: "test", ARX_AUTH_BRIDGE_SECRET: TEST_SECRET } as AgentWorkerEnv;
      const agent = new CommunityAgentDO(ctx, env);
      new SqliteParkedTurnStore(sql).save({
        question_id: "old", run_id: "ag_1", thread_id: "th", thread_key: "thread-key", community_id: "club",
        community_conversation: true, actor_id: "member", pi_session_id: "pi", pi_task_id: 1, operation_id: "op",
        admitted_model_id: "gpt-5.4", max_output_tokens: 512, tools: [], budget: makeAdmittedTurn().budget,
        entry_count_at_park: 1, created_at_ms: Date.now(),
      });
      const log = new SqliteDelegatedStreamStore(sql);
      log.append("ag_1", "approval_required", { turn_id: "gt_1", approval_id: "old" });
      const bridge = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ ok: true }));
      let emit!: (event: AgentStreamEvent) => void;
      let finish!: () => void;
      const waiting = new Promise<void>(resolve => { finish = resolve; });
      // Pause the runner exactly at its event boundary. The real Pi resume is exercised above.
      const resume = vi.spyOn(runner, "executeResumedTurn").mockImplementationOnce(async opts => {
        emit = opts.onEvent!;
        await waiting;
        if (outcome === "throw" || outcome === "error_then_throw") throw new Error("private runner error");
        return { ok: true, replay: false, runId: "ag_1", status: "ok", content: "", settled: null };
      });
      onTestFinished(async () => {
        finish();
        await Promise.all(work);
        bridge.mockRestore();
        resume.mockRestore();
        db.close();
      });
      const url = "https://agent.test/api/internal/guide/";
      const headers = { "x-arx-auth-bridge-secret": TEST_SECRET };
      const dispatch = await agent.onRequest(new Request(url + "dispatch", { method: "POST",
        headers: { ...headers, "x-polynet-guide-ticket": "ticket" }, body: JSON.stringify(scope) }));
      expect(dispatch.status).toBe(202);
      expect(bridge.mock.calls[0][0]).toBe("https://convex.test/runtime/agent_do/resume");
      const events = await agent.onRequest(new Request(url + "events", { headers: {
        ...headers, "x-polynet-app-id": "app", "x-polynet-user-id": "member", "x-polynet-community-id": "club",
        "x-polynet-thread-id": "th", "x-polynet-run-id": "ag_1", "x-polynet-turn-id": "gt_1",
      } }));
      expect(events.headers.get("content-type")).toContain("text/event-stream");
      const reader = events.body!.getReader();
      const frame = async () => new TextDecoder().decode((await reader.read()).value);
      expect(await frame()).toContain('"status":"resumed"');
      emit({ event: "delta", data: { run_id: "ag_1", delta: "Live", full_content: "Live", stage: "streaming" } });
      expect(log.listAfter("ag_1", 2).map(c => c.event_type)).toEqual(["delta"]);
      expect(await frame()).toBe('id: 3\nevent: delta\ndata: {"turn_id":"gt_1","delta":"Live"}\n\n');
      if (terminal === "done") {
        emit({ event: "done", data: { run_id: "ag_1", content: "private", full_content: "private", status: "ok",
          replay: false, engine_id: "cloudflare_pi_do", assistant_message_id: null, assistant_message_key: null,
          assistant_message_seq: null, prompt_tokens: null, completion_tokens: null } });
      } else if (terminal === "approval_required") {
        emit({ event: "parked", data: { run_id: "ag_1", question_id: "new", question: "private", wait_ms: 1000 } });
      } else if (outcome !== "throw") {
        emit({ event: "error", data: { run_id: "ag_1", code: "provider_error", message: "private" } });
      }
      finish();
      await Promise.all(work);
      const last = await frame();
      expect(last).toContain("event: " + terminal);
      expect(last).not.toContain("private");
      if (terminal === "error") expect(last).toContain(outcome === "throw" ? "guide_unavailable" : "provider_error");
      if (terminal === "approval_required") expect(last).toContain('"approval_id":"new"');
      expect((await reader.read()).done).toBe(true);
      expect(log.listAfter("ag_1", 0).map(c => c.event_type)).toEqual(["status", "delta", terminal]);
    },
  );

  test("SqliteDelegatedStreamStore.resetForResume preserves monotonic seq across approval resume and clears prior approval_required", ({ onTestFinished }) => {
    const db = new DatabaseSync(":memory:");
    onTestFinished(() => db.close());
    const store = new SqliteDelegatedStreamStore(testSql(db));
    const c1 = store.append("run_1", "status", { turn_id: "gt_1", status: "running" });
    const c2 = store.append("run_1", "delta", { turn_id: "gt_1", delta: "Drafting..." });
    const c3 = store.append("run_1", "approval_required", { turn_id: "gt_1", approval_id: "ap_1" });
    expect([c1.seq, c2.seq, c3.seq]).toEqual([1, 2, 3]);
    expect(store.hasTerminal("run_1")).toBe(true);

    // Resuming after approval keeps monotonic seq (4, 5, 6) and drops old approval_required.
    const c4 = store.resetForResume("run_1", { turn_id: "gt_1", status: "resumed" });
    expect(c4.seq).toBe(4);
    expect(store.hasTerminal("run_1")).toBe(false);
    const c5 = store.append("run_1", "delta", { turn_id: "gt_1", delta: "Posted!" });
    const c6 = store.append("run_1", "done", { turn_id: "gt_1" });
    expect([c5.seq, c6.seq]).toEqual([5, 6]);
    expect(store.hasTerminal("run_1")).toBe(true);

    // A client resuming with its pre-approval Last-Event-ID: 3 sees 4, 5, 6 with zero drops.
    expect(store.listAfter("run_1", 3).map((c) => [c.seq, c.event_type])).toEqual([
      [4, "status"],
      [5, "delta"],
      [6, "done"],
    ]);
    // A fresh client starting at 0 after resume never trips on the old approval_required frame.
    expect(store.listAfter("run_1", 0).map((c) => [c.seq, c.event_type])).toEqual([
      [4, "status"],
      [5, "delta"],
      [6, "done"],
    ]);
  });
});
