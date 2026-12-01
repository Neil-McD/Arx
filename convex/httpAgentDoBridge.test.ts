/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { afterEach, describe, expect, test, vi } from "vitest";
import { getFunctionName } from "convex/server";
import { internal } from "./_generated/api";
import schema from "./schema";
import {
  handleAgentDoAdmitRequest,
  handleAgentDoSettleRequest,
  handleAgentDoToolRequest,
  registerAgentDoBridgeRoutes,
} from "./httpAgentDoBridge";
import type { RequireAuthenticatedActor } from "./runtimeTurnResolution";
import { COMMUNITY_OWNER_FUNDED_MODEL_ID } from "../shared/founderInference";
import { buildCommunityConversationThreadKey } from "../shared/communityConversationIdentity";

const convexModules = import.meta.glob([
  "./*.ts",
  "!./*.test.ts",
  "./_generated/**/*.*s",
]);

const TEST_BRIDGE_SECRET = "test-do-bridge-secret-64-chars-0123456789abcdef0123456789abcdef";

const jsonResponse = (_req: Request, status: number, payload: unknown) =>
  new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });

const ACTOR = {
  userId: "user_member_1",
  dbUserId: "user_member_1",
  authSubject: "sub_member_1",
  email: "member@polynet.ai",
  displayName: "Test Member",
  avatarUrl: null,
};

const okActor: RequireAuthenticatedActor = async () => ({ ok: true, actor: ACTOR });
const deniedActor: RequireAuthenticatedActor = async () => ({
  ok: false,
  response: jsonResponse(new Request("https://test.local"), 401, {
    ok: false,
    code: "auth_invalid_bearer_token",
  }),
});

function makeReq(path: string, body: unknown, opts: { secret?: string | null } = {}) {
  const headers = new Headers({
    "content-type": "application/json",
    authorization: "Bearer test_jwt",
  });
  if (opts.secret !== null) {
    headers.set("x-arx-auth-bridge-secret", opts.secret ?? TEST_BRIDGE_SECRET);
  }
  return new Request(`https://wry-hawk-715.convex.site${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

function createFakeConvexCtx(overrides: {
  membershipActive?: boolean;
  lens?: "member_private" | "builder_private";
  initialRunStatus?: "running" | "cancelled" | "ok";
  existingAssistant?: { _id: string; messageKey: string; seq: number; contentJson: unknown } | null;
} = {}) {
  let membershipActive = overrides.membershipActive ?? true;
  const lens = overrides.lens ?? "member_private";
  const runs = new Map<
    string,
    {
      runId: string;
      ownerId: string;
      threadId: string;
      communityId: string;
      modelId: string;
      status: string;
    }
  >();
  const runEvents: Array<{
    _id: string;
    runId: string;
    seq: number;
    eventType: string;
    eventKey?: string;
    payload: Record<string, unknown>;
    createdAt: number;
  }> = [];
  const messages = new Map<
    string,
    { _id: string; messageKey: string; seq: number; role: string; contentJson: unknown }
  >();
  if (overrides.existingAssistant) {
    messages.set(overrides.existingAssistant.messageKey, {
      ...overrides.existingAssistant,
      role: "assistant",
    });
  }
  const receipts = new Map<
    string,
    {
      receiptKey: string;
      claimToken: string;
      modelId: string;
      status: "authorized" | "settled" | "failed" | "indeterminate";
      providerStartedAt?: number;
      promptTokens?: number;
      completionTokens?: number;
    }
  >();
  const readCalls: Array<{ path: string }> = [];
  let seqCounter = 1;

  const ctx = {
    setMembershipActive(active: boolean) {
      membershipActive = active;
    },
    setRunStatus(runId: string, status: string) {
      const existing = runs.get(runId);
      if (existing) existing.status = status;
    },
    get runs() {
      return runs;
    },
    get runEvents() {
      return runEvents;
    },
    get receipts() {
      return receipts;
    },
    get messages() {
      return messages;
    },
    get readCalls() {
      return readCalls;
    },
    async runQuery(ref: unknown, args: Record<string, unknown>) {
      const fnName = getFunctionName(ref as any);
      if (fnName === "threads:getCloudThreadByThreadKey") {
        return {
          _id: "thread_1",
          communityId: "comm_1",
          contextVersion: 1,
          workingState: null,
        };
      }
      if (fnName === "threads:listCommunityAgentRuntimeMessagesInternal") {
        return {
          expectedUserSeq: 1,
          rows: [
            {
              seq: 1,
              role: "user",
              messageKey: String(args.expectedUserMessageKey ?? "user_msg_1"),
              contentJson: { text: "Read community.md for me" },
            },
          ],
          hasMore: false,
          nextBeforeSeq: null,
        };
      }
      if (fnName === "communityAgent:resolveRuntimeCommunityPromptContextInternal") {
        if (!membershipActive) return null;
        return {
          community_id: "comm_1",
          community_name: "Builders",
          community_slug: "builders",
          community_one_liner: "Build together",
          community_about: "A builder community",
          community_channels: [{ slug: "general", name: "General" }],
          community_system_prompt: null,
          community_lens: {
            lens,
            relation: lens === "builder_private" ? "owner" : "member",
            timeZone: "America/New_York",
          },
        };
      }
      if (fnName === "founderInference:resolveCommunityInferenceFundingAdmissionInternal") {
        return {
          ok: true,
          mode: "platform_subscription",
          payerUserId: "user_owner_1",
          subscriptionId: "sub_1",
          modelId: COMMUNITY_OWNER_FUNDED_MODEL_ID,
        };
      }
      if (fnName === "founderInference:resolveCommunityInferenceModelInternal") {
        return COMMUNITY_OWNER_FUNDED_MODEL_ID;
      }
      if (fnName === "threads:getRuntimeRunByOwnerRunIdInternal") {
        const found = runs.get(String(args.runId ?? ""));
        if (!found || found.ownerId !== String(args.ownerId ?? "")) return null;
        return found;
      }
      if (fnName === "threads:listRuntimeRunEventsByOwnerRunIdInternal") {
        const runId = String(args.runId ?? "");
        return runEvents.filter((e) => e.runId === runId);
      }
      if (fnName === "threads:getCloudThreadMessageByOwnerMessageKey") {
        return messages.get(String(args.messageKey ?? "")) ?? null;
      }
      if (fnName === "threads:listRecentRuntimeToolFinishedEventsByOwnerThreadIdInternal") {
        return [];
      }
      if (fnName === "profiles:resolveCommunityAgentIdentityContextInternal") {
        return { display_name: "Test Member", handle: "member", bio: null, timezone: "UTC", social_links: [] };
      }
      if (fnName === "communityMemberJourney:readMemberGuideCoachingContextInternal") {
        return null;
      }
      if (fnName === "communityCapabilityContext:resolveCommunityCapabilityContextInternal") {
        if (!membershipActive) return { ok: false, code: "not_member" };
        return {
          ok: true,
          context: {
            communityId: "comm_1",
            communitySlug: "builders",
            access: {
              relation: lens === "builder_private" ? "owner" : "member",
              is_entitled: true,
              can_enter_community: true,
              can_read_chat: true,
              can_post_chat: true,
              can_moderate: false,
              can_manage_resources: lens === "builder_private",
            },
          },
        };
      }
      if (fnName === "communityOntologyCards:loadCommunityCardSourceInternal") {
        readCalls.push({ path: "/communities/builders/community.md" });
        return {
          name: "Builders",
          slug: "builders",
          oneLiner: "Build together",
          about: "A builder community",
          visibility: "published",
          entryPolicy: { kind: "open", summary: "Open to join" },
          memberCount: 12,
          canonicalUrl: "https://www.polynet.ai/c/builders",
          people: [{ name: "Founder", handle: "founder", role: "owner" }],
          courses: [],
          coursesIncomplete: false,
        };
      }
      if (fnName === "communityChannels:listCommunityChannelPageInternal") {
        return { channels: [], hasMore: false, nextCursor: null };
      }
      if (fnName === "communityEvents:listCommunityEventsForSemanticRepositoryInternal") {
        return { events: [], hasMore: false, nextCursor: null };
      }
      return null;
    },
    async runMutation(ref: unknown, args: Record<string, unknown>) {
      const fnName = getFunctionName(ref as any);
      if (fnName === "threads:ensureCloudRuntimeRunStarted") {
        const runId = String(args.runId ?? "");
        const existing = runs.get(runId);
        if (!existing) {
          runs.set(runId, {
            runId,
            ownerId: String(args.ownerId ?? ""),
            threadId: String(args.threadId ?? ""),
            communityId: String(args.communityId ?? ""),
            modelId: String(args.modelId ?? COMMUNITY_OWNER_FUNDED_MODEL_ID),
            status: overrides.initialRunStatus ?? "running",
          });
        }
        return { status: runs.get(runId)!.status };
      }
      if (fnName === "threads:appendCloudRuntimeRunEvent") {
        const eventKey = typeof args.eventKey === "string" ? args.eventKey : undefined;
        if (eventKey) {
          const existing = runEvents.find((e) => e.eventKey === eventKey);
          if (existing) return existing;
        }
        const entry = {
          _id: `ev_${seqCounter}`,
          runId: String(args.runId ?? ""),
          seq: seqCounter++,
          eventType: String(args.eventType ?? ""),
          eventKey,
          payload: (args.payload as Record<string, unknown>) ?? {},
          createdAt: Date.now(),
        };
        runEvents.push(entry);
        return entry;
      }
      if (fnName === "threads:finishCloudRuntimeRun") {
        const existing = runs.get(String(args.runId ?? ""));
        if (existing) existing.status = String(args.status ?? "ok");
        return { ok: true };
      }
      if (fnName === "threads:touchCloudRuntimeRunHeartbeatInternal") {
        return { ok: true };
      }
      if (fnName === "threads:upsertCloudThreadMessageByMessageKey" || fnName === "threads:addCloudThreadMessage") {
        const messageKey = String(args.messageKey ?? "");
        const existing = messages.get(messageKey);
        if (existing) return existing;
        const created = {
          _id: `msg_${seqCounter}`,
          messageKey,
          seq: seqCounter++,
          role: String(args.role ?? "assistant"),
          contentJson: args.contentJson,
        };
        messages.set(messageKey, created);
        return created;
      }
      if (fnName === "founderInference:claimCommunityInferenceReceiptInternal") {
        const receiptKey = String(args.receiptKey ?? "");
        if (receipts.has(receiptKey)) {
          return { ok: false, errorCode: "inference_receipt_in_progress" };
        }
        receipts.set(receiptKey, {
          receiptKey,
          claimToken: String(args.claimToken ?? ""),
          modelId: COMMUNITY_OWNER_FUNDED_MODEL_ID,
          status: "authorized",
        });
        return {
          ok: true,
          modelId: COMMUNITY_OWNER_FUNDED_MODEL_ID,
          reservedCostMicros: 5000,
        };
      }
      if (fnName === "founderInference:markCommunityInferenceProviderStartedInternal") {
        const receipt = receipts.get(String(args.receiptKey ?? ""));
        if (!receipt || receipt.status !== "authorized" || receipt.claimToken !== String(args.claimToken ?? "")) {
          return { ok: false, errorCode: "founder_inference_receipt_claim_invalid" };
        }
        receipt.providerStartedAt = Date.now();
        return { ok: true };
      }
      if (fnName === "founderInference:settleCommunityInferenceReceiptInternal") {
        const receipt = receipts.get(String(args.receiptKey ?? ""));
        if (!receipt || receipt.claimToken !== String(args.claimToken ?? "")) {
          return { ok: false, status: "rejected" };
        }
        receipt.status = "settled";
        receipt.promptTokens = Number(args.promptTokens ?? 0);
        receipt.completionTokens = Number(args.completionTokens ?? 0);
        return { ok: true, status: "settled" };
      }
      if (fnName === "threads:settleAgentDoTurnAtomicInternal") {
        const runId = String(args.runId ?? "");
        const threadId = String(args.threadId ?? "");
        const threadKey = String(args.threadKey ?? "");
        const communityId = String(args.communityId ?? "");
        const receiptKey = String(args.receiptKey ?? "");
        const claimToken = String(args.claimToken ?? "");
        const run = runs.get(runId);
        if (!run || run.ownerId !== String(args.ownerId ?? "") || run.threadId !== threadId || run.communityId !== communityId) {
          return { ok: false, status: 404, code: "runtime_run_not_found" };
        }
        const receipt = receipts.get(receiptKey);
        if (!receipt || receipt.claimToken !== claimToken) {
          return { ok: false, status: 403, code: "founder_inference_receipt_claim_invalid" };
        }
        const settleEventKey = `${runId}:do_settle_completed:1`;
        const alreadyRecorded = runEvents.some((e) => e.eventType === "do_settle_completed" && e.eventKey === settleEventKey);
        if (run.status === "ok" || run.status === "error" || (run.status === "cancelled" && receipt.status !== "authorized" && alreadyRecorded)) {
          return {
            ok: true,
            alreadySettled: true,
            status: run.status,
            receiptStatus: receipt.status,
            assistantMessageId: null,
            assistantMessageKey: null,
            assistantMessageSeq: null,
          };
        }
        const effectiveOutcome = run.status === "cancelled" ? "cancelled" : String(args.outcome ?? "failed");
        const finalStatus = effectiveOutcome === "completed" ? "ok" : effectiveOutcome === "cancelled" ? "cancelled" : "error";
        if (receipt.status === "authorized") {
          if (effectiveOutcome === "completed") {
            receipt.status = args.usageComplete === false ? "indeterminate" : "settled";
            receipt.promptTokens = Number(args.promptTokens ?? 0);
            receipt.completionTokens = Number(args.completionTokens ?? 0);
          } else {
            const started = receipt.providerStartedAt !== undefined || args.providerStarted === true;
            receipt.status = started ? "indeterminate" : "failed";
          }
        }
        const assistantMessageKey = `assistant:${threadKey}:${runId}`;
        const assistantText = String(args.assistantText ?? "");
        let persisted: { _id: string; messageKey: string; seq: number } | null = null;
        if (effectiveOutcome === "completed" || assistantText.trim().length > 0) {
          const created = {
            _id: `msg_${seqCounter}`,
            messageKey: assistantMessageKey,
            seq: seqCounter++,
            role: "assistant",
            contentJson: {
              text: assistantText,
              meta: {
                ...(effectiveOutcome !== "completed" ? { partial_run: { incomplete: true, status: finalStatus } } : {}),
              },
            },
          };
          messages.set(assistantMessageKey, created);
          persisted = created;
        }
        if (!alreadyRecorded) {
          runEvents.push({
            _id: `ev_${seqCounter}`,
            runId,
            seq: seqCounter++,
            eventType: "do_settle_completed",
            eventKey: settleEventKey,
            payload: { run_id: runId, status: finalStatus },
            createdAt: Date.now(),
          });
        }
        if (run.status === "running") {
          run.status = finalStatus;
        }
        return {
          ok: true,
          alreadySettled: false,
          status: finalStatus,
          receiptStatus: receipt.status,
          assistantMessageId: persisted?._id ?? null,
          assistantMessageKey: persisted?.messageKey ?? null,
          assistantMessageSeq: persisted?.seq ?? null,
        };
      }
      if (fnName === "founderInference:finalizeCommunityInferenceFailureInternal") {
        const receipt = receipts.get(String(args.receiptKey ?? ""));
        if (!receipt || receipt.claimToken !== String(args.claimToken ?? "")) {
          return { ok: false, errorCode: "founder_inference_receipt_claim_invalid" };
        }
        receipt.status = args.disposition === "indeterminate" ? "indeterminate" : "failed";
        return { ok: true, status: receipt.status };
      }
      return { ok: true };
    },
    async runAction() {
      return { ok: true };
    },
  };
  return ctx;
}

const originalBridgeSecret = process.env.ARX_AUTH_BRIDGE_SECRET;

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  if (originalBridgeSecret === undefined) {
    delete process.env.ARX_AUTH_BRIDGE_SECRET;
  } else {
    process.env.ARX_AUTH_BRIDGE_SECRET = originalBridgeSecret;
  }
});

describe("Convex Cloudflare DO Pi harness bridge (/runtime/agent_do/*)", () => {
  test("registers POST and OPTIONS handlers for admit, tool, and settle", () => {
    const routes: Array<{ path: string; method: string }> = [];
    registerAgentDoBridgeRoutes({
      http: {
        route: ({ path, method }) => routes.push({ path, method }),
      },
      httpAction: (fn) => fn,
      jsonResponse,
      optionsResponse: () => new Response(null, { status: 204 }),
      requireAuthenticatedActor: okActor,
    });
    expect(routes).toEqual(
      expect.arrayContaining([
        { path: "/runtime/agent_do/admit", method: "POST" },
        { path: "/runtime/agent_do/tool", method: "POST" },
        { path: "/runtime/agent_do/settle", method: "POST" },
        { path: "/runtime/agent_do/admit", method: "OPTIONS" },
        { path: "/runtime/agent_do/tool", method: "OPTIONS" },
        { path: "/runtime/agent_do/settle", method: "OPTIONS" },
      ]),
    );
  });

  test("enforces double authentication (fails closed without both bridge secret and actor JWT)", async () => {
    process.env.ARX_AUTH_BRIDGE_SECRET = TEST_BRIDGE_SECRET;
    const ctx = createFakeConvexCtx();

    for (const [path, handler] of [
      ["/runtime/agent_do/admit", handleAgentDoAdmitRequest],
      ["/runtime/agent_do/tool", handleAgentDoToolRequest],
      ["/runtime/agent_do/settle", handleAgentDoSettleRequest],
    ] as const) {
      // Missing bridge secret -> 401
      const noSecretRes = await handler({
        ctx,
        req: makeReq(path, {}, { secret: null }),
        jsonResponse,
        requireAuthenticatedActor: okActor,
      });
      expect(noSecretRes.status).toBe(401);
      expect(((await noSecretRes.json()) as { code: string }).code).toBe("auth_bridge_unauthorized");

      // Wrong bridge secret -> 401
      const wrongSecretRes = await handler({
        ctx,
        req: makeReq(path, {}, { secret: "wrong-secret" }),
        jsonResponse,
        requireAuthenticatedActor: okActor,
      });
      expect(wrongSecretRes.status).toBe(401);

      // Valid bridge secret but invalid user JWT -> 401
      const badActorRes = await handler({
        ctx,
        req: makeReq(path, {}),
        jsonResponse,
        requireAuthenticatedActor: deniedActor,
      });
      expect(badActorRes.status).toBe(401);
      expect(((await badActorRes.json()) as { code: string }).code).toBe("auth_invalid_bearer_token");
    }
  });

  test("full DO turn lifecycle: admit -> duplicate 409 -> tool + lens check + crash-retry cache -> settle + idempotent replay", async () => {
    process.env.ARX_AUTH_BRIDGE_SECRET = TEST_BRIDGE_SECRET;
    const ctx = createFakeConvexCtx({ lens: "member_private" });

    const admitBody = {
      thread_id: buildCommunityConversationThreadKey("comm_1", 1),
      invocation_surface: "member_agent_dock",
      requested_agentic_tools: true,
      idempotency_key: "run_cf_do_1",
      user_message_key: "user_msg_1",
      surface_context: {
        version: 1,
        kind: "community",
        community_slug: "builders",
        section: "agent",
      },
      message: { text: "Read community.md for me" },
    };

    // 1. Admit turn
    const admitRes = await handleAgentDoAdmitRequest({
      ctx,
      req: makeReq("/runtime/agent_do/admit", admitBody),
      jsonResponse,
      requireAuthenticatedActor: okActor,
    });
    const admitted = (await admitRes.json()) as Record<string, any>;
    expect({ status: admitRes.status, admitted }).toMatchObject({ status: 200, admitted: { ok: true, replay: false } });
    expect(admitted.run_id).toBe("run_cf_do_1");
    expect(admitted.admitted_model_id).toBe(COMMUNITY_OWNER_FUNDED_MODEL_ID);
    expect(admitted.funding_session.receipt_key).toBe("member_agent_dock:run_cf_do_1");
    expect(admitted.funding_session.claim_token).toBeTruthy();
    // P1 invariant: providerStartedAt MUST be marked before returning runnable packet to DO.
    expect(ctx.receipts.get("member_agent_dock:run_cf_do_1")?.providerStartedAt).toBeTypeOf("number");
    expect(ctx.runEvents.some((e) => e.eventType === "runtime_provider_context_attested")).toBe(true);

    // 2. Duplicate admit while running returns 409 without killing the active run
    const dupAdmitRes = await handleAgentDoAdmitRequest({
      ctx,
      req: makeReq("/runtime/agent_do/admit", admitBody),
      jsonResponse,
      requireAuthenticatedActor: okActor,
    });
    expect(dupAdmitRes.status).toBe(409);
    expect(ctx.runs.get("run_cf_do_1")?.status).toBe("running");

    // 3. Tool call disallowed for member_private lens -> 403
    const forbiddenToolRes = await handleAgentDoToolRequest({
      ctx,
      req: makeReq("/runtime/agent_do/tool", {
        run_id: "run_cf_do_1",
        thread_id: "thread_1",
        thread_key: admitted.thread_key,
        community_id: "comm_1",
        provider_call_id: "call_forbidden_1",
        tool_name: "polynet_write",
        iteration: 1,
        args: { path: "handbook.md", content: "hacked" },
      }),
      jsonResponse,
      requireAuthenticatedActor: okActor,
    });
    expect(forbiddenToolRes.status).toBe(403);
    expect(((await forbiddenToolRes.json()) as { code: string }).code).toBe("tool_not_allowed_for_lens");

    // 3b. Invalid tool args return structured invalid_tool_arguments error (not 500)
    const badArgsRes = await handleAgentDoToolRequest({
      ctx,
      req: makeReq("/runtime/agent_do/tool", {
        run_id: "run_cf_do_1",
        thread_id: "thread_1",
        thread_key: admitted.thread_key,
        community_id: "comm_1",
        provider_call_id: "call_bad_args_1",
        tool_name: "polynet_read",
        iteration: 1,
        args: { path: "../secret.md" },
      }),
      jsonResponse,
      requireAuthenticatedActor: okActor,
    });
    expect(badArgsRes.status).toBe(200);
    const badArgsBody = (await badArgsRes.json()) as Record<string, any>;
    expect(badArgsBody.tool_result.status).toBe("error");
    expect(badArgsBody.tool_result.errorCode).toBe("invalid_tool_arguments");

    // 4. Authorized tool call runs once and writes do_tool_receipt
    const readsBefore = ctx.readCalls.length;
    const toolPayload = {
      run_id: "run_cf_do_1",
      thread_id: "thread_1",
      thread_key: admitted.thread_key,
      community_id: "comm_1",
      provider_call_id: "call_read_1",
      tool_name: "polynet_read",
      iteration: 1,
      args: { path: "/communities/builders/community.md" },
    };
    const toolRes1 = await handleAgentDoToolRequest({
      ctx,
      req: makeReq("/runtime/agent_do/tool", toolPayload),
      jsonResponse,
      requireAuthenticatedActor: okActor,
    });
    expect(toolRes1.status).toBe(200);
    const toolBody1 = (await toolRes1.json()) as Record<string, any>;
    expect(toolBody1.ok).toBe(true);
    expect(toolBody1.cached).toBe(false);
    expect(toolBody1.tool_result).toMatchObject({ status: "ok", errorCode: null, errorMessage: null });
    expect(ctx.readCalls.length).toBe(readsBefore + 1);

    // 5. Simulated DO crash-retry with identical provider_call_id returns cached receipt without re-executing tool
    const toolRes2 = await handleAgentDoToolRequest({
      ctx,
      req: makeReq("/runtime/agent_do/tool", toolPayload),
      jsonResponse,
      requireAuthenticatedActor: okActor,
    });
    expect(toolRes2.status).toBe(200);
    const toolBody2 = (await toolRes2.json()) as Record<string, any>;
    expect(toolBody2.ok).toBe(true);
    expect(toolBody2.cached).toBe(true);
    expect(toolBody2.tool_result).toEqual(toolBody1.tool_result);
    expect(ctx.readCalls.length).toBe(readsBefore + 1);

    // 6. Revoked membership mid-turn fails closed on both new AND cached provider_call_id retries
    ctx.setMembershipActive(false);
    const revokedRetryRes = await handleAgentDoToolRequest({
      ctx,
      req: makeReq("/runtime/agent_do/tool", toolPayload),
      jsonResponse,
      requireAuthenticatedActor: okActor,
    });
    expect(revokedRetryRes.status).toBe(403);
    expect(((await revokedRetryRes.json()) as { code: string }).code).toBe("community_lens_unavailable");
    const revokedToolRes = await handleAgentDoToolRequest({
      ctx,
      req: makeReq("/runtime/agent_do/tool", {
        ...toolPayload,
        provider_call_id: "call_read_2",
      }),
      jsonResponse,
      requireAuthenticatedActor: okActor,
    });
    expect(revokedToolRes.status).toBe(403);
    expect(((await revokedToolRes.json()) as { code: string }).code).toBe("community_lens_unavailable");
    ctx.setMembershipActive(true);

    // 7. Settle rejects mismatched receipt_key or forged claim_token before persisting any message
    const badReceiptRes = await handleAgentDoSettleRequest({
      ctx,
      req: makeReq("/runtime/agent_do/settle", {
        run_id: "run_cf_do_1",
        thread_id: "thread_1",
        thread_key: admitted.thread_key,
        community_id: "comm_1",
        outcome: "completed",
        assistant_text: "Here is community.md",
        assistant_message_key: admitted.assistant_message_key,
        funding_session: {
          ...admitted.funding_session,
          receipt_key: "member_agent_dock:wrong_run",
        },
      }),
      jsonResponse,
      requireAuthenticatedActor: okActor,
    });
    expect(badReceiptRes.status).toBe(403);

    const forgedClaimRes = await handleAgentDoSettleRequest({
      ctx,
      req: makeReq("/runtime/agent_do/settle", {
        run_id: "run_cf_do_1",
        thread_id: "thread_1",
        thread_key: admitted.thread_key,
        community_id: "comm_1",
        outcome: "completed",
        assistant_text: "Spoofed message",
        assistant_message_key: admitted.assistant_message_key,
        funding_session: {
          ...admitted.funding_session,
          claim_token: "forged_claim_token",
        },
      }),
      jsonResponse,
      requireAuthenticatedActor: okActor,
    });
    expect(forgedClaimRes.status).toBe(403);
    expect(ctx.messages.has(admitted.assistant_message_key)).toBe(false);

    // 8. Valid completed settle persists assistant message, settles funding, and marks run ok
    const settlePayload = {
      run_id: "run_cf_do_1",
      thread_id: "thread_1",
      thread_key: admitted.thread_key,
      community_id: "comm_1",
      outcome: "completed",
      assistant_text: "Here is what community.md says.",
      assistant_message_key: admitted.assistant_message_key,
      funding_session: admitted.funding_session,
      usage: {
        prompt_tokens: 420,
        completion_tokens: 85,
        usage_complete: true,
        provider_requests: [
          { modelId: COMMUNITY_OWNER_FUNDED_MODEL_ID, promptTokens: 420, completionTokens: 85 },
        ],
      },
    };
    const settleRes1 = await handleAgentDoSettleRequest({
      ctx,
      req: makeReq("/runtime/agent_do/settle", settlePayload),
      jsonResponse,
      requireAuthenticatedActor: okActor,
    });
    expect(settleRes1.status).toBe(200);
    const settleBody1 = (await settleRes1.json()) as Record<string, any>;
    expect(settleBody1.ok).toBe(true);
    expect(settleBody1.already_settled).toBe(false);
    expect(settleBody1.status).toBe("ok");
    expect(ctx.receipts.get("member_agent_dock:run_cf_do_1")?.status).toBe("settled");
    expect(ctx.receipts.get("member_agent_dock:run_cf_do_1")?.promptTokens).toBe(420);
    expect(ctx.runs.get("run_cf_do_1")?.status).toBe("ok");

    // 9. Repeated settle is idempotent
    const settleRes2 = await handleAgentDoSettleRequest({
      ctx,
      req: makeReq("/runtime/agent_do/settle", settlePayload),
      jsonResponse,
      requireAuthenticatedActor: okActor,
    });
    expect(settleRes2.status).toBe(200);
    expect(((await settleRes2.json()) as Record<string, any>).already_settled).toBe(true);

    // 10. Repeated admit after completion returns idempotent replay with zero new funding claim
    const replayRes = await handleAgentDoAdmitRequest({
      ctx,
      req: makeReq("/runtime/agent_do/admit", admitBody),
      jsonResponse,
      requireAuthenticatedActor: okActor,
    });
    expect(replayRes.status).toBe(200);
    const replayBody = (await replayRes.json()) as Record<string, any>;
    expect(replayBody.replay).toBe(true);
    expect(replayBody.content).toBe("Here is what community.md says.");
  });

  test("cancelled/failed settle releases funding with accurate disposition and refuses further tools on cancelled run", async () => {
    process.env.ARX_AUTH_BRIDGE_SECRET = TEST_BRIDGE_SECRET;
    const ctx = createFakeConvexCtx({ lens: "member_private" });

    const admitRes = await handleAgentDoAdmitRequest({
      ctx,
      req: makeReq("/runtime/agent_do/admit", {
        thread_id: buildCommunityConversationThreadKey("comm_1", 1),
        invocation_surface: "member_agent_dock",
        requested_agentic_tools: true,
        idempotency_key: "run_cf_cancel_1",
        user_message_key: "user_msg_cancel_1",
        surface_context: {
          version: 1,
          kind: "community",
          community_slug: "builders",
          section: "agent",
        },
        message: { text: "Start something long" },
      }),
      jsonResponse,
      requireAuthenticatedActor: okActor,
    });
    const admitted = (await admitRes.json()) as Record<string, any>;
    expect(admitRes.status).toBe(200);

    // Settle as cancelled after provider started with partial assistant text
    const cancelSettleRes = await handleAgentDoSettleRequest({
      ctx,
      req: makeReq("/runtime/agent_do/settle", {
        run_id: "run_cf_cancel_1",
        thread_id: "thread_1",
        thread_key: admitted.thread_key,
        community_id: "comm_1",
        outcome: "cancelled",
        provider_started: true,
        assistant_text: "Partial answer before stop...",
        assistant_message_key: admitted.assistant_message_key,
        funding_session: admitted.funding_session,
        usage: { prompt_tokens: 200, completion_tokens: 15, usage_complete: false },
      }),
      jsonResponse,
      requireAuthenticatedActor: okActor,
    });
    expect(cancelSettleRes.status).toBe(200);
    const cancelBody = (await cancelSettleRes.json()) as Record<string, any>;
    expect(cancelBody.status).toBe("cancelled");
    expect(cancelBody.assistant_message_id).toBeTruthy();
    expect(ctx.receipts.get("member_agent_dock:run_cf_cancel_1")?.status).toBe("indeterminate");

    // Subsequent tool call on cancelled run fails closed with 409 runtime_run_cancelled
    const lateToolRes = await handleAgentDoToolRequest({
      ctx,
      req: makeReq("/runtime/agent_do/tool", {
        run_id: "run_cf_cancel_1",
        thread_id: "thread_1",
        thread_key: admitted.thread_key,
        community_id: "comm_1",
        provider_call_id: "call_late_1",
        tool_name: "polynet_read",
        iteration: 1,
        args: { path: "/community.md" },
      }),
      jsonResponse,
      requireAuthenticatedActor: okActor,
    });
    expect(lateToolRes.status).toBe(409);
    expect(((await lateToolRes.json()) as { code: string }).code).toBe("runtime_run_cancelled");

    // Repeated settle on already-settled cancelled run is idempotent
    const dupCancelSettleRes = await handleAgentDoSettleRequest({
      ctx,
      req: makeReq("/runtime/agent_do/settle", {
        run_id: "run_cf_cancel_1",
        thread_id: "thread_1",
        thread_key: admitted.thread_key,
        community_id: "comm_1",
        outcome: "cancelled",
        funding_session: admitted.funding_session,
      }),
      jsonResponse,
      requireAuthenticatedActor: okActor,
    });
    expect(dupCancelSettleRes.status).toBe(200);
    expect(((await dupCancelSettleRes.json()) as Record<string, any>).already_settled).toBe(true);
  });

  test("external /runtime/runtime_cancel before DO settle still releases funding and blocks racing completion", async () => {
    process.env.ARX_AUTH_BRIDGE_SECRET = TEST_BRIDGE_SECRET;
    const ctx = createFakeConvexCtx({ lens: "member_private" });

    const admitRes = await handleAgentDoAdmitRequest({
      ctx,
      req: makeReq("/runtime/agent_do/admit", {
        thread_id: buildCommunityConversationThreadKey("comm_1", 1),
        invocation_surface: "member_agent_dock",
        requested_agentic_tools: true,
        idempotency_key: "run_cf_ext_cancel_1",
        user_message_key: "user_msg_ext_cancel_1",
        surface_context: {
          version: 1,
          kind: "community",
          community_slug: "builders",
          section: "agent",
        },
        message: { text: "Race with external cancel" },
      }),
      jsonResponse,
      requireAuthenticatedActor: okActor,
    });
    const admitted = (await admitRes.json()) as Record<string, any>;
    expect(admitRes.status).toBe(200);

    // Simulate Studio calling /runtime/runtime_cancel while DO is mid-stream
    ctx.setRunStatus("run_cf_ext_cancel_1", "cancelled");

    // DO finishes and tries to settle with outcome: "completed" and a spoofed message key
    const raceSettleRes = await handleAgentDoSettleRequest({
      ctx,
      req: makeReq("/runtime/agent_do/settle", {
        run_id: "run_cf_ext_cancel_1",
        thread_id: "thread_1",
        thread_key: admitted.thread_key,
        community_id: "comm_1",
        outcome: "completed",
        provider_started: true,
        assistant_text: "Partial streamed output",
        assistant_message_key: "assistant:spoofed:key",
        funding_session: admitted.funding_session,
        usage: { prompt_tokens: 150, completion_tokens: 20, usage_complete: false },
      }),
      jsonResponse,
      requireAuthenticatedActor: okActor,
    });
    expect(raceSettleRes.status).toBe(200);
    const raceBody = (await raceSettleRes.json()) as Record<string, any>;
    expect(raceBody.already_settled).toBe(false);
    expect(raceBody.status).toBe("cancelled");
    // Funding receipt MUST be finalized (not left stuck in "authorized")
    expect(ctx.receipts.get("member_agent_dock:run_cf_ext_cancel_1")?.status).toBe("indeterminate");
    // Message key MUST be server-derived, ignoring the spoofed key
    expect(raceBody.assistant_message_key).toBe(admitted.assistant_message_key);
    expect(ctx.messages.has("assistant:spoofed:key")).toBe(false);
  });
});

describe("Atomic Convex DO settlement & lease-expiry invariants (convex-test)", () => {
  const BASE_NOW = Date.UTC(2026, 10, 30, 18, 0, 0);

  async function seedFundedDoRun(
    t: ReturnType<typeof convexTest>,
    opts: { runId: string; claimToken: string; markProviderStarted?: boolean },
  ) {
    vi.stubEnv("POLYNET_LUNA_INPUT_COST_MICROS_PER_MILLION_TOKENS", "1000000");
    vi.stubEnv("POLYNET_LUNA_OUTPUT_COST_MICROS_PER_MILLION_TOKENS", "2000000");
    vi.stubEnv("POLYNET_FOUNDER_MAX_RUN_RESERVATION_COST_MICROS", "1000000");

    const seeded = await t.run(async (ctx) => {
      const ownerId = await ctx.db.insert("users", {
        authSubject: `sub_owner_${opts.runId}`,
        displayName: "Owner",
        createdAt: BASE_NOW,
        updatedAt: BASE_NOW,
      });
      await ctx.db.insert("operatorRoles", {
        userId: ownerId,
        role: "owner",
        active: true,
        createdAt: BASE_NOW,
        updatedAt: BASE_NOW,
      });
      const communityId = await ctx.db.insert("communities", {
        ownerId,
        slug: `do-test-${opts.runId.toLowerCase().replace(/[^a-z0-9]/g, "-")}`,
        name: "DO Test Community",
        visibility: "published",
        inferenceFundingPolicy: "managed_required",
        entryPolicy: "open",
        activeMemberCount: 1,
        createdAt: BASE_NOW,
        updatedAt: BASE_NOW,
      });
      return { ownerId, communityId };
    });

    const ensured = await t.mutation(
      internal.threads.ensureCommunityAgentConversationForTrustedUserInternal,
      {
        communityId: seeded.communityId,
        trustedUserId: seeded.ownerId,
      },
    );
    const threadId = ensured.thread_id as any;
    const threadKey = ensured.thread_key;

    const asOwner = t.withIdentity({ subject: `sub_owner_${opts.runId}` });
    await asOwner.mutation(internal.threads.ensureCloudRuntimeRunStarted, {
      ownerId: seeded.ownerId,
      threadId,
      runId: opts.runId,
      lane: "platform",
      visibility: "user_visible",
      communityId: seeded.communityId,
      communityContextVersion: 0,
      modelId: COMMUNITY_OWNER_FUNDED_MODEL_ID,
      engineId: "cloudflare_pi_do",
      startedAt: BASE_NOW,
      nowMs: BASE_NOW,
    });

    const receiptKey = `member_agent_dock:${opts.runId}`;
    const claim = await t.mutation(internal.founderInference.claimCommunityInferenceReceiptInternal, {
      receiptKey,
      sourceRunId: opts.runId,
      communityId: seeded.communityId,
      actorUserId: seeded.ownerId,
      expectedPayerUserId: seeded.ownerId,
      expectedFundingMode: "platform_operator_grant",
      surface: "member_agent_dock",
      claimToken: opts.claimToken,
      nowMs: BASE_NOW,
    });
    expect(claim.ok).toBe(true);

    if (opts.markProviderStarted !== false) {
      const started = await t.mutation(internal.founderInference.markCommunityInferenceProviderStartedInternal, {
        receiptKey,
        claimToken: opts.claimToken,
        nowMs: BASE_NOW,
      });
      expect(started.ok).toBe(true);
    }

    return { ...seeded, asOwner, threadId, threadKey, receiptKey };
  }

  test("P1: handed-off receipt expires as indeterminate (never known no-spend) if DO dies before settle", async () => {
    const t = convexTest(schema, convexModules);
    const { receiptKey, ownerId, threadId, threadKey, communityId } = await seedFundedDoRun(t, {
      runId: "run_p1_expire_1",
      claimToken: "claim_p1_1",
      markProviderStarted: true,
    });

    // Simulate lease expiry after DO dies mid-turn without calling /settle
    await t.run(async (ctx) => {
      const receipt = await ctx.db
        .query("communityInferenceReceipts")
        .withIndex("by_receipt_key", (q) => q.eq("receiptKey", receiptKey))
        .unique();
      expect(receipt?.providerStartedAt).toBeTypeOf("number");
      await ctx.db.patch(receipt!._id, { leaseExpiresAt: BASE_NOW - 1 });
    });

    const expired = await t.mutation(internal.founderInference.expireCommunityInferenceReceiptInternal, {
      receiptKey,
      expectedClaimToken: "claim_p1_1",
    });
    expect(expired).toMatchObject({ alreadyFinalized: false, status: "indeterminate" });

    // P2 #1 recovery: even after receipt expired to terminal "indeterminate",
    // settleAgentDoTurnAtomicInternal with verified claimToken still finishes the running run!
    const recovered = await t.mutation(internal.threads.settleAgentDoTurnAtomicInternal, {
      ownerId,
      threadId,
      threadKey,
      communityId,
      runId: "run_p1_expire_1",
      outcome: "completed",
      receiptKey,
      claimToken: "claim_p1_1",
      promptTokens: 300,
      completionTokens: 90,
      usageComplete: true,
      providerStarted: true,
      requestedModelId: COMMUNITY_OWNER_FUNDED_MODEL_ID,
      assistantText: "Recovered answer after lease expiry.",
      nowMs: BASE_NOW + 1000,
    });
    expect(recovered).toMatchObject({
      ok: true,
      alreadySettled: false,
      status: "ok",
      receiptStatus: "indeterminate",
      assistantMessageKey: `assistant:${threadKey}:run_p1_expire_1`,
    });
  });

  test("P2 #1: usageComplete=false commits indeterminate receipt AND finishes run cleanly in one transaction", async () => {
    const t = convexTest(schema, convexModules);
    const { receiptKey, ownerId, threadId, threadKey, communityId } = await seedFundedDoRun(t, {
      runId: "run_p2_incomplete_usage",
      claimToken: "claim_p2_usage",
    });

    const res = await t.mutation(internal.threads.settleAgentDoTurnAtomicInternal, {
      ownerId,
      threadId,
      threadKey,
      communityId,
      runId: "run_p2_incomplete_usage",
      outcome: "completed",
      receiptKey,
      claimToken: "claim_p2_usage",
      promptTokens: 120,
      completionTokens: 40,
      usageComplete: false,
      providerStarted: true,
      requestedModelId: COMMUNITY_OWNER_FUNDED_MODEL_ID,
      assistantText: "Completed answer with missing token telemetry.",
      nowMs: BASE_NOW + 500,
    });
    expect(res).toMatchObject({
      ok: true,
      alreadySettled: false,
      status: "ok",
      receiptStatus: "indeterminate",
    });

    // Repeat settle is idempotent
    const repeat = await t.mutation(internal.threads.settleAgentDoTurnAtomicInternal, {
      ownerId,
      threadId,
      threadKey,
      communityId,
      runId: "run_p2_incomplete_usage",
      outcome: "completed",
      receiptKey,
      claimToken: "claim_p2_usage",
      promptTokens: 120,
      completionTokens: 40,
      usageComplete: false,
      providerStarted: true,
      requestedModelId: COMMUNITY_OWNER_FUNDED_MODEL_ID,
      assistantText: "Completed answer with missing token telemetry.",
      nowMs: BASE_NOW + 600,
    });
    expect(repeat).toMatchObject({ ok: true, alreadySettled: true, status: "ok" });
  });

  test("P2 #2: atomic cancellation fence prevents completed reply after /runtime/runtime_cancel", async () => {
    const t = convexTest(schema, convexModules);
    const { receiptKey, ownerId, asOwner, threadId, threadKey, communityId } = await seedFundedDoRun(t, {
      runId: "run_p2_cancel_fence",
      claimToken: "claim_p2_cancel",
    });

    // Studio cancels the run concurrently
    const cancelled = await t.mutation(internal.threads.cancelCloudRuntimeRunByThreadKeyInternal, {
      ownerId,
      threadKey,
      runId: "run_p2_cancel_fence",
      nowMs: BASE_NOW + 200,
    });
    expect(cancelled?.status).toBe("cancelled");

    // Forged claimToken is rejected with 403 and writes no message
    const forged = await t.mutation(internal.threads.settleAgentDoTurnAtomicInternal, {
      ownerId,
      threadId,
      threadKey,
      communityId,
      runId: "run_p2_cancel_fence",
      outcome: "completed",
      receiptKey,
      claimToken: "wrong_claim_token",
      promptTokens: 100,
      completionTokens: 50,
      usageComplete: true,
      providerStarted: true,
      requestedModelId: COMMUNITY_OWNER_FUNDED_MODEL_ID,
      assistantText: "Should not persist",
      nowMs: BASE_NOW + 300,
    });
    expect(forged).toEqual({ ok: false, status: 403, code: "founder_inference_receipt_claim_invalid" });

    // Racing DO completion is fenced atomically: status stays cancelled, message has partial_run
    const fenced = await t.mutation(internal.threads.settleAgentDoTurnAtomicInternal, {
      ownerId,
      threadId,
      threadKey,
      communityId,
      runId: "run_p2_cancel_fence",
      outcome: "completed",
      receiptKey,
      claimToken: "claim_p2_cancel",
      promptTokens: 100,
      completionTokens: 50,
      usageComplete: false,
      providerStarted: true,
      requestedModelId: COMMUNITY_OWNER_FUNDED_MODEL_ID,
      assistantText: "Partial output before stop",
      nowMs: BASE_NOW + 400,
    });
    expect(fenced).toMatchObject({
      ok: true,
      alreadySettled: false,
      status: "cancelled",
      receiptStatus: "indeterminate",
    });

    // Stored message MUST carry partial_run.incomplete === true so replay never treats it as completed
    const storedMsg = await asOwner.query(internal.threads.getCloudThreadMessageByOwnerMessageKey, {
      ownerId,
      threadId,
      messageKey: `assistant:${threadKey}:run_p2_cancel_fence`,
    });
    expect((storedMsg?.contentJson as any)?.meta?.partial_run).toMatchObject({
      incomplete: true,
      status: "cancelled",
    });
  });
});
