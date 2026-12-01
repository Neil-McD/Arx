/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { afterEach, describe, expect, test, vi } from "vitest";
import { getFunctionName } from "convex/server";
import { api, internal } from "./_generated/api";
import schema from "./schema";
import {
  handleAgentDoAdmitRequest,
  handleAgentDoParkRequest,
  handleAgentDoResumeRequest,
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
  fundingActive?: boolean;
  lens?: "member_private" | "builder_private";
  initialRunStatus?: "running" | "cancelled" | "ok";
  existingAssistant?: { _id: string; messageKey: string; seq: number; contentJson: unknown } | null;
} = {}) {
  let membershipActive = overrides.membershipActive ?? true;
  let fundingActive = overrides.fundingActive ?? true;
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
      parkedQuestionId?: string;
    }
  >();
  const questions = new Map<
    string,
    {
      id: string;
      communityId: string;
      userId: string;
      runId?: string;
      question: string;
      status: "waiting" | "done" | "declined" | "failed";
      resultLine: string | null;
      resultPath: string | null;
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
    setFundingActive(active: boolean) {
      fundingActive = active;
    },
    setQuestion(
      id: string,
      patch: Partial<{
        status: "waiting" | "done" | "declined" | "failed";
        resultLine: string | null;
        resultPath: string | null;
      }>,
    ) {
      const existing = questions.get(id);
      if (existing) Object.assign(existing, patch);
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
        if (!fundingActive) {
          return { ok: false, code: "founder_subscription_inactive" };
        }
        return {
          ok: true,
          mode: "platform_subscription",
          payerUserId: "user_owner_1",
          subscriptionId: "sub_1",
          modelId: COMMUNITY_OWNER_FUNDED_MODEL_ID,
        };
      }
      if (fnName === "threads:readAgentDoResumeStateInternal") {
        const run = runs.get(String(args.runId ?? ""));
        if (!run || run.ownerId !== String(args.ownerId ?? "") || run.threadId !== String(args.threadId ?? "") || run.communityId !== String(args.communityId ?? "")) {
          return { ok: false, status: 404, code: "runtime_run_not_found" };
        }
        if (run.status !== "waiting_approval" || run.parkedQuestionId !== String(args.questionId ?? "")) {
          return { ok: false, status: 409, code: "runtime_run_not_parked" };
        }
        const question = questions.get(String(args.questionId ?? ""));
        if (!question) return { ok: false, status: 404, code: "guide_question_not_found" };
        if (question.status === "waiting") {
          return { ok: false, status: 409, code: "guide_question_still_waiting" };
        }
        return {
          ok: true,
          runId: run.runId,
          threadId: run.threadId,
          threadKey: String(args.threadKey ?? ""),
          communityId: run.communityId,
          modelId: run.modelId,
          question: {
            id: question.id,
            question: question.question,
            status: question.status,
            resultLine: question.resultLine,
            resultPath: question.resultPath,
          },
        };
      }
      if (fnName === "communityGuideQuestions:isAlwaysAllowedInternal") {
        return false;
      }
      if (fnName === "communityChannels:getCommunityChannelBySlugInternal") {
        return { _id: "chan_general", slug: "general", name: "General", communityId: "comm_1" };
      }
      if (fnName === "communityChannels:getChannelPostingRulesInternal") {
        return { postingAllowed: true };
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
      if (fnName === "threads:getRuntimeRunEventByKeyInternal") {
        const runId = String(args.runId ?? "");
        const eventKey = String(args.eventKey ?? "");
        return runEvents.find((e) => e.runId === runId && e.eventKey === eventKey) ?? null;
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
      if (fnName === "threads:recordRuntimeProviderContextAttestationInternal") {
        const runId = String(args.runId ?? "");
        const eventKey = `${runId}:runtime_provider_context_attested:initial:1`;
        const existing = runEvents.find((e) => e.eventKey === eventKey);
        if (existing) return { ok: true, duplicate: true };
        runEvents.push({
          _id: `ev_${seqCounter}`,
          runId,
          seq: seqCounter++,
          eventType: "runtime_provider_context_attested",
          eventKey,
          payload: (args.attestation as Record<string, unknown>) ?? {},
          createdAt: Date.now(),
        });
        return { ok: true, duplicate: false };
      }
      if (fnName === "threads:finishCloudRuntimeRun") {
        const existing = runs.get(String(args.runId ?? ""));
        if (existing) existing.status = String(args.status ?? "ok");
        return { ok: true };
      }
      if (fnName === "threads:touchCloudRuntimeRunHeartbeatInternal") {
        if (!args.threadId) {
          throw new Error("ArgumentValidationError: Object is missing the required field `threadId`.");
        }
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
        const existing = receipts.get(receiptKey);
        if (existing) {
          if (existing.providerStartedAt !== undefined) {
            existing.status = "indeterminate";
            return { ok: false, errorCode: "inference_receipt_indeterminate" };
          }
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
      if (fnName === "communityGuideQuestions:askInternal") {
        const questionId = `q_${seqCounter++}`;
        questions.set(questionId, {
          id: questionId,
          communityId: String(args.communityId ?? "comm_1"),
          userId: String(args.userId ?? ""),
          runId: typeof args.runId === "string" ? args.runId : undefined,
          question: String(args.question ?? "Post in #general?"),
          status: "waiting",
          resultLine: null,
          resultPath: null,
        });
        return { ok: true, questionId };
      }
      if (fnName === "threads:parkAgentDoTurnAtomicInternal") {
        const run = runs.get(String(args.runId ?? ""));
        const receipt = receipts.get(String(args.receiptKey ?? ""));
        if (!run) return { ok: false, status: 404, code: "runtime_run_not_found" };
        if (!receipt || receipt.claimToken !== String(args.claimToken ?? "")) {
          return { ok: false, status: 403, code: "founder_inference_receipt_claim_invalid" };
        }
        const question = questions.get(String(args.questionId ?? ""));
        if (!question) return { ok: false, status: 404, code: "guide_question_not_found" };
        if (run.status === "waiting_approval" && run.parkedQuestionId === question.id) {
          return { ok: true, alreadyParked: true, status: "waiting_approval", receiptStatus: receipt.status };
        }
        receipt.status = "settled";
        run.status = "waiting_approval";
        run.parkedQuestionId = question.id;
        return { ok: true, alreadyParked: false, status: "waiting_approval", receiptStatus: "settled" };
      }
      if (fnName === "threads:resumeAgentDoTurnAtomicInternal") {
        const run = runs.get(String(args.runId ?? ""));
        const question = questions.get(String(args.questionId ?? ""));
        if (!run || !question) return { ok: false, status: 404, code: "runtime_run_not_found" };
        if (run.status !== "waiting_approval" || run.parkedQuestionId !== question.id) {
          return { ok: false, status: 409, code: "runtime_run_not_parked" };
        }
        if (question.status === "waiting") {
          return { ok: false, status: 409, code: "guide_question_still_waiting" };
        }
        run.status = "running";
        run.parkedQuestionId = undefined;
        return {
          ok: true,
          runId: run.runId,
          status: "running",
          question: {
            id: question.id,
            question: question.question,
            status: question.status,
            resultLine: question.resultLine,
            resultPath: question.resultPath,
          },
        };
      }
      if (fnName === "founderInference:failCommunityInferenceReceiptInternal") {
        const receipt = receipts.get(String(args.receiptKey ?? ""));
        if (receipt && receipt.claimToken === String(args.claimToken ?? "")) {
          receipt.status = args.disposition === "indeterminate" ? "indeterminate" : "failed";
        }
        return { ok: true };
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
        { path: "/runtime/agent_do/park", method: "POST" },
        { path: "/runtime/agent_do/resume", method: "POST" },
        { path: "/runtime/agent_do/settle", method: "POST" },
        { path: "/runtime/agent_do/admit", method: "OPTIONS" },
        { path: "/runtime/agent_do/tool", method: "OPTIONS" },
        { path: "/runtime/agent_do/park", method: "OPTIONS" },
        { path: "/runtime/agent_do/resume", method: "OPTIONS" },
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
      ["/runtime/agent_do/park", handleAgentDoParkRequest],
      ["/runtime/agent_do/resume", handleAgentDoResumeRequest],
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

  test("Slice 4A-1 HTTP bridge: /tool returns park descriptor, /park settles pre-park lease, /resume re-verifies lens & funding and issues fresh :resume receipt accepted by /settle", async () => {
    process.env.ARX_AUTH_BRIDGE_SECRET = TEST_BRIDGE_SECRET;
    const ctx = createFakeConvexCtx({ lens: "member_private" });

    const admitRes = await handleAgentDoAdmitRequest({
      ctx,
      req: makeReq("/runtime/agent_do/admit", {
        thread_id: buildCommunityConversationThreadKey("comm_1", 1),
        invocation_surface: "member_agent_dock",
        requested_agentic_tools: true,
        idempotency_key: "run_cf_park_http_1",
        user_message_key: "user_msg_park_http_1",
        surface_context: {
          version: 1,
          kind: "community",
          community_slug: "builders",
          section: "agent",
        },
        message: { text: "Post a welcome message in #general" },
      }),
      jsonResponse,
      requireAuthenticatedActor: okActor,
    });
    expect(admitRes.status).toBe(200);
    const admitted = (await admitRes.json()) as Record<string, any>;

    // 1. Simulate a tool call that asks a guide approval question (via cached do_tool_receipt)
    const questionId = "q_approve_post_1";
    ctx.runMutation(internal.communityGuideQuestions.askInternal, {
      communityId: "comm_1",
      userId: ACTOR.dbUserId,
      runId: "run_cf_park_http_1",
      question: "Post this in #general as you?",
    });
    // Seed the actual tool receipt emitted by waitingToolAnswer(question, questionId)
    const waitingToolPayload = {
      status: "waiting_for_person",
      question: "Post this in #general as you?",
      question_id: questionId,
      instruction: "Tell the person clearly that you asked them to approve this.",
    };
    ctx.runEvents.push({
      _id: "ev_cached_park_tool",
      runId: "run_cf_park_http_1",
      seq: 99,
      eventType: "do_tool_receipt",
      eventKey: "run_cf_park_http_1:do_tool_receipt:call_post_1",
      payload: {
        provider_call_id: "call_post_1",
        tool_name: "polynet_read",
        normalized_args: { path: "/communities/builders/community.md" },
        tool_result: {
          status: "ok",
          outputText: JSON.stringify(waitingToolPayload),
          errorCode: null,
          errorMessage: null,
        },
      },
      createdAt: Date.now(),
    });

    const toolRes = await handleAgentDoToolRequest({
      ctx,
      req: makeReq("/runtime/agent_do/tool", {
        run_id: "run_cf_park_http_1",
        thread_id: "thread_1",
        thread_key: admitted.thread_key,
        community_id: "comm_1",
        provider_call_id: "call_post_1",
        tool_name: "polynet_read",
        iteration: 1,
        args: { path: "/communities/builders/community.md" },
      }),
      jsonResponse,
      requireAuthenticatedActor: okActor,
    });
    expect(toolRes.status).toBe(200);
    const toolBody = (await toolRes.json()) as Record<string, any>;
    expect(toolBody.park).toMatchObject({
      question_id: questionId,
      question: "Post this in #general as you?",
    });
    expect(typeof toolBody.park.wait_ms).toBe("number");
    expect(toolBody.park.wait_ms).toBeGreaterThan(0);

    // Seed matching questionId in fake ctx via askInternal (seqCounter was incremented)
    const asked = (await ctx.runMutation(internal.communityGuideQuestions.askInternal, {
      communityId: "comm_1",
      userId: ACTOR.dbUserId,
      runId: "run_cf_park_http_1",
      question: "Post this in #general as you?",
    })) as { questionId: string };
    const realQuestionId = asked.questionId;

    // 2. /park rejects mismatched receipt_key
    const badParkRes = await handleAgentDoParkRequest({
      ctx,
      req: makeReq("/runtime/agent_do/park", {
        run_id: "run_cf_park_http_1",
        thread_id: "thread_1",
        thread_key: admitted.thread_key,
        community_id: "comm_1",
        question_id: realQuestionId,
        funding_session: { ...admitted.funding_session, receipt_key: "member_agent_dock:other_run" },
      }),
      jsonResponse,
      requireAuthenticatedActor: okActor,
    });
    expect(badParkRes.status).toBe(403);

    // 3. Valid /park settles pre-park funding and transitions run to waiting_approval
    const parkRes = await handleAgentDoParkRequest({
      ctx,
      req: makeReq("/runtime/agent_do/park", {
        run_id: "run_cf_park_http_1",
        thread_id: "thread_1",
        thread_key: admitted.thread_key,
        community_id: "comm_1",
        question_id: realQuestionId,
        funding_session: admitted.funding_session,
        usage: { prompt_tokens: 210, completion_tokens: 30, usage_complete: true },
      }),
      jsonResponse,
      requireAuthenticatedActor: okActor,
    });
    expect(parkRes.status).toBe(200);
    expect(await parkRes.json()).toMatchObject({
      ok: true,
      status: "waiting_approval",
      receipt_status: "settled",
    });

    // 4. /resume rejects while question is still waiting (409)
    const waitingResumeRes = await handleAgentDoResumeRequest({
      ctx,
      req: makeReq("/runtime/agent_do/resume", {
        run_id: "run_cf_park_http_1",
        thread_id: "thread_1",
        thread_key: admitted.thread_key,
        community_id: "comm_1",
        question_id: realQuestionId,
      }),
      jsonResponse,
      requireAuthenticatedActor: okActor,
    });
    expect(waitingResumeRes.status).toBe(409);
    expect(((await waitingResumeRes.json()) as { code: string }).code).toBe("guide_question_still_waiting");

    // 5. Mark question answered, then verify /resume fails closed on revoked membership (403) and revoked funding (403)
    ctx.setQuestion(realQuestionId, {
      status: "done",
      resultLine: "Posted in #general as you.",
      resultPath: "/c/builders/chat/general",
    });

    ctx.setMembershipActive(false);
    const revokedMemberResume = await handleAgentDoResumeRequest({
      ctx,
      req: makeReq("/runtime/agent_do/resume", {
        run_id: "run_cf_park_http_1",
        thread_id: "thread_1",
        thread_key: admitted.thread_key,
        community_id: "comm_1",
        question_id: realQuestionId,
      }),
      jsonResponse,
      requireAuthenticatedActor: okActor,
    });
    expect(revokedMemberResume.status).toBe(403);
    expect(((await revokedMemberResume.json()) as { code: string }).code).toBe("community_lens_unavailable");
    ctx.setMembershipActive(true);

    ctx.setFundingActive(false);
    const unfundedResume = await handleAgentDoResumeRequest({
      ctx,
      req: makeReq("/runtime/agent_do/resume", {
        run_id: "run_cf_park_http_1",
        thread_id: "thread_1",
        thread_key: admitted.thread_key,
        community_id: "comm_1",
        question_id: realQuestionId,
      }),
      jsonResponse,
      requireAuthenticatedActor: okActor,
    });
    expect(unfundedResume.status).toBe(403);
    expect(((await unfundedResume.json()) as { code: string }).code).toBe("community_ai_unavailable");
    ctx.setFundingActive(true);

    // 6. Concurrent /resume requests: both read waiting_approval, only ONE wins the atomic
    // transition & claims the fresh :resume:<questionId> receipt, and the losing duplicate
    // fails closed with 409 BEFORE touching claimCommunityInferenceReceiptInternal.
    const resumeBodyPayload = {
      run_id: "run_cf_park_http_1",
      thread_id: "thread_1",
      thread_key: admitted.thread_key,
      community_id: "comm_1",
      question_id: realQuestionId,
    };
    const [resumeResA, resumeResB] = await Promise.all([
      handleAgentDoResumeRequest({
        ctx,
        req: makeReq("/runtime/agent_do/resume", resumeBodyPayload),
        jsonResponse,
        requireAuthenticatedActor: okActor,
      }),
      handleAgentDoResumeRequest({
        ctx,
        req: makeReq("/runtime/agent_do/resume", resumeBodyPayload),
        jsonResponse,
        requireAuthenticatedActor: okActor,
      }),
    ]);
    const resumeStatuses = [resumeResA.status, resumeResB.status].sort((a, b) => a - b);
    expect(resumeStatuses).toEqual([200, 409]);
    const winningResumeRes = resumeResA.status === 200 ? resumeResA : resumeResB;
    const resumed = (await winningResumeRes.json()) as Record<string, any>;
    expect(resumed).toMatchObject({
      ok: true,
      run_id: "run_cf_park_http_1",
      lens: "member_private",
      admitted_model_id: COMMUNITY_OWNER_FUNDED_MODEL_ID,
      funding_session: {
        receipt_key: `member_agent_dock:run_cf_park_http_1:resume:${realQuestionId}`,
        funding_mode: "platform_subscription",
        model_id: COMMUNITY_OWNER_FUNDED_MODEL_ID,
      },
      decision: {
        question_id: realQuestionId,
        status: "done",
        result_line: "Posted in #general as you.",
        result_path: "/c/builders/chat/general",
      },
    });
    expect(resumed.decision.answer_line_for_guide).toContain("Posted in #general as you.");
    // Winning post-resume receipt MUST still be authorized (not clobbered to indeterminate)
    expect(ctx.receipts.get(`member_agent_dock:run_cf_park_http_1:resume:${realQuestionId}`)?.status).toBe("authorized");

    // 7. /settle accepts the fresh :resume:<questionId> funding_session and finishes the turn
    const finalSettleRes = await handleAgentDoSettleRequest({
      ctx,
      req: makeReq("/runtime/agent_do/settle", {
        run_id: "run_cf_park_http_1",
        thread_id: "thread_1",
        thread_key: admitted.thread_key,
        community_id: "comm_1",
        outcome: "completed",
        assistant_text: "Posted your welcome note in #general!",
        assistant_message_key: admitted.assistant_message_key,
        funding_session: resumed.funding_session,
        usage: { prompt_tokens: 320, completion_tokens: 40, usage_complete: true },
      }),
      jsonResponse,
      requireAuthenticatedActor: okActor,
    });
    expect(finalSettleRes.status).toBe(200);
    expect(await finalSettleRes.json()).toMatchObject({
      ok: true,
      already_settled: false,
      status: "ok",
      receipt_status: "settled",
    });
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

  test("Slice 4A-1: atomic park settles pre-park lease, refuses resume while waiting, resumes with fresh funding slice, and settles", async () => {
    const t = convexTest(schema, convexModules);
    const { receiptKey, ownerId, asOwner, threadId, threadKey, communityId } = await seedFundedDoRun(t, {
      runId: "run_park_resume_1",
      claimToken: "claim_pre_park_1",
    });

    // Seed a waiting approval question owned by this user for this run
    const questionId = await t.run(async (ctx) => {
      return await ctx.db.insert("communityGuideQuestions", {
        communityId,
        userId: ownerId,
        kind: "post",
        toolName: "polynet_write",
        inputJson: JSON.stringify({ path: "/communities/builders/channels/general/posts", mode: "create" }),
        question: "Post this in #general as you?",
        place: "general",
        text: "Welcome everyone!",
        status: "waiting",
        runId: "run_park_resume_1",
        createdAt: BASE_NOW + 100,
      });
    });

    // 1. Park settles the pre-park receipt atomically and moves run -> waiting_approval
    const preParkRequests = [
      {
        requestId: "resp_pre_park_1",
        modelId: COMMUNITY_OWNER_FUNDED_MODEL_ID,
        serviceTier: "default",
        promptTokens: 300,
        completionTokens: 45,
        cachedInputTokens: 0,
        cacheWriteTokens: 0,
      },
    ];
    const parked = await t.mutation(internal.threads.parkAgentDoTurnAtomicInternal, {
      ownerId,
      threadId,
      threadKey,
      communityId,
      runId: "run_park_resume_1",
      questionId,
      receiptKey,
      claimToken: "claim_pre_park_1",
      promptTokens: 300,
      completionTokens: 45,
      providerRequests: preParkRequests,
      usageComplete: true,
      nowMs: BASE_NOW + 200,
    });
    expect(parked).toMatchObject({
      ok: true,
      alreadyParked: false,
      status: "waiting_approval",
      receiptStatus: "settled",
    });

    // listGuideQuestions exposes the originating threadKey so Studio resumes the parked DO even after starting a new chat
    const listedQuestions = await asOwner.query(api.communityGuideQuestions.listGuideQuestions, {
      communityId,
    });
    expect(listedQuestions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: String(questionId),
          threadKey,
        }),
      ]),
    );

    // Retry of park is idempotent
    const parkedRepeat = await t.mutation(internal.threads.parkAgentDoTurnAtomicInternal, {
      ownerId,
      threadId,
      threadKey,
      communityId,
      runId: "run_park_resume_1",
      questionId,
      receiptKey,
      claimToken: "claim_pre_park_1",
      promptTokens: 300,
      completionTokens: 45,
      providerRequests: preParkRequests,
      usageComplete: true,
      nowMs: BASE_NOW + 210,
    });
    expect(parkedRepeat).toMatchObject({ ok: true, alreadyParked: true, status: "waiting_approval" });

    // 2. Resume state rejects while question is still waiting (409)
    const waitingState = await t.query(internal.threads.readAgentDoResumeStateInternal, {
      ownerId,
      threadId,
      threadKey,
      communityId,
      runId: "run_park_resume_1",
      questionId,
    });
    expect(waitingState).toMatchObject({ ok: false, status: 409, code: "guide_question_still_waiting" });

    // 3. User clicks Yes -> question becomes "done" with authoritative resultLine
    await t.run(async (ctx) => {
      await ctx.db.patch(questionId, {
        status: "done",
        answeredAt: BASE_NOW + 600_000,
        resultLine: "Posted in #general as you.",
        resultPath: "/c/builders/chat/general",
      });
    });

    const readyState = await t.query(internal.threads.readAgentDoResumeStateInternal, {
      ownerId,
      threadId,
      threadKey,
      communityId,
      runId: "run_park_resume_1",
      questionId,
    });
    expect(readyState).toMatchObject({
      ok: true,
      runId: "run_park_resume_1",
      question: {
        id: String(questionId),
        status: "done",
        resultLine: "Posted in #general as you.",
      },
    });

    // 4. Acquire exclusive resume fence (waiting_approval -> running) BEFORE claiming fresh receipt
    const resumed = await t.mutation(internal.threads.resumeAgentDoTurnAtomicInternal, {
      ownerId,
      threadId,
      threadKey,
      communityId,
      runId: "run_park_resume_1",
      questionId,
      nowMs: BASE_NOW + 600_500,
    });
    expect(resumed).toMatchObject({ ok: true, runId: "run_park_resume_1", status: "running" });

    // A racing duplicate resume MUST fail closed with 409 BEFORE touching any funding receipt
    const duplicateResume = await t.mutation(internal.threads.resumeAgentDoTurnAtomicInternal, {
      ownerId,
      threadId,
      threadKey,
      communityId,
      runId: "run_park_resume_1",
      questionId,
      nowMs: BASE_NOW + 600_510,
    });
    expect(duplicateResume).toMatchObject({ ok: false, status: 409, code: "runtime_run_not_parked" });

    // Only the single winner claims the fresh post-resume funding receipt and marks provider started
    const resumeReceiptKey = `member_agent_dock:run_park_resume_1:resume:${String(questionId)}`;
    const resumeClaim = await t.mutation(internal.founderInference.claimCommunityInferenceReceiptInternal, {
      receiptKey: resumeReceiptKey,
      sourceRunId: "run_park_resume_1",
      communityId,
      actorUserId: ownerId,
      expectedPayerUserId: ownerId,
      expectedFundingMode: "platform_operator_grant",
      surface: "member_agent_dock",
      claimToken: "claim_post_resume_1",
      nowMs: BASE_NOW + 600_550,
    });
    expect(resumeClaim.ok).toBe(true);

    const resumeStarted = await t.mutation(
      internal.founderInference.markCommunityInferenceProviderStartedInternal,
      {
        receiptKey: resumeReceiptKey,
        claimToken: "claim_post_resume_1",
        nowMs: BASE_NOW + 600_650,
      },
    );
    expect(resumeStarted.ok).toBe(true);

    // Delayed duplicate /park for q1 arriving AFTER resume MUST stay idempotent and NOT re-park the active run!
    const delayedDupPark = await t.mutation(internal.threads.parkAgentDoTurnAtomicInternal, {
      ownerId,
      threadId,
      threadKey,
      communityId,
      runId: "run_park_resume_1",
      questionId,
      receiptKey,
      claimToken: "claim_pre_park_1",
      promptTokens: 300,
      completionTokens: 45,
      providerRequests: preParkRequests,
      usageComplete: true,
      nowMs: BASE_NOW + 600_700,
    });
    expect(delayedDupPark).toMatchObject({
      ok: true,
      alreadyParked: true,
      status: "already_resumed",
    });

    // And an already-settled older receipt MUST NOT be allowed to park a brand-new question q2 on the resumed run
    const secondQuestionId = await t.run(async (ctx) => {
      return await ctx.db.insert("communityGuideQuestions", {
        communityId,
        userId: ownerId,
        kind: "post",
        toolName: "polynet_write",
        inputJson: "{}",
        question: "Post a second message?",
        status: "waiting",
        runId: "run_park_resume_1",
        createdAt: BASE_NOW + 600_710,
      });
    });
    const staleReceiptPark = await t.mutation(internal.threads.parkAgentDoTurnAtomicInternal, {
      ownerId,
      threadId,
      threadKey,
      communityId,
      runId: "run_park_resume_1",
      questionId: secondQuestionId,
      receiptKey,
      claimToken: "claim_pre_park_1",
      promptTokens: 300,
      completionTokens: 45,
      usageComplete: true,
      nowMs: BASE_NOW + 600_720,
    });
    expect(staleReceiptPark).toMatchObject({
      ok: false,
      status: 409,
      code: "funding_receipt_not_authorized",
    });

    // Run MUST still be "running" and winning post-resume receipt MUST still be "authorized"
    const liveRunAfterRaces = await t.run(async (ctx) =>
      await ctx.db
        .query("runtimeRuns")
        .withIndex("by_owner_runId", (q) => q.eq("ownerId", ownerId).eq("runId", "run_park_resume_1"))
        .first(),
    );
    expect(liveRunAfterRaces?.status).toBe("running");

    // 5. Final settle reconciles the post-resume receipt atomically and persists the final reply
    const settled = await t.mutation(internal.threads.settleAgentDoTurnAtomicInternal, {
      ownerId,
      threadId,
      threadKey,
      communityId,
      runId: "run_park_resume_1",
      outcome: "completed",
      receiptKey: resumeReceiptKey,
      claimToken: "claim_post_resume_1",
      promptTokens: 410,
      completionTokens: 60,
      providerRequests: [
        {
          requestId: "resp_post_resume_1",
          modelId: COMMUNITY_OWNER_FUNDED_MODEL_ID,
          serviceTier: "default",
          promptTokens: 410,
          completionTokens: 60,
          cachedInputTokens: 0,
          cacheWriteTokens: 0,
        },
      ],
      usageComplete: true,
      providerStarted: true,
      requestedModelId: COMMUNITY_OWNER_FUNDED_MODEL_ID,
      assistantText: "Done! I posted your welcome message to #general.",
      nowMs: BASE_NOW + 601_000,
    });
    expect(settled).toMatchObject({
      ok: true,
      alreadySettled: false,
      status: "ok",
      receiptStatus: "settled",
    });

    const storedMsg = await asOwner.query(internal.threads.getCloudThreadMessageByOwnerMessageKey, {
      ownerId,
      threadId,
      messageKey: `assistant:${threadKey}:run_park_resume_1`,
    });
    expect((storedMsg?.contentJson as any)?.text).toBe(
      "Done! I posted your welcome message to #general.",
    );
  });

  test("Slice 4A-1: new turn supersedes parked run and concurrent cancel fences park atomically", async () => {
    const t = convexTest(schema, convexModules);
    const { receiptKey, ownerId, asOwner, threadId, threadKey, communityId } = await seedFundedDoRun(t, {
      runId: "run_park_supersede_1",
      claimToken: "claim_sup_1",
    });

    const questionId = await t.run(async (ctx) => {
      return await ctx.db.insert("communityGuideQuestions", {
        communityId,
        userId: ownerId,
        kind: "post",
        toolName: "polynet_write",
        inputJson: JSON.stringify({ path: "/communities/builders/channels/general/posts" }),
        question: "Post in #general?",
        status: "waiting",
        runId: "run_park_supersede_1",
        createdAt: BASE_NOW + 50,
      });
    });

    const parked = await t.mutation(internal.threads.parkAgentDoTurnAtomicInternal, {
      ownerId,
      threadId,
      threadKey,
      communityId,
      runId: "run_park_supersede_1",
      questionId,
      receiptKey,
      claimToken: "claim_sup_1",
      promptTokens: 100,
      completionTokens: 20,
      usageComplete: true,
      nowMs: BASE_NOW + 100,
    });
    expect(parked).toMatchObject({ ok: true, status: "waiting_approval" });

    // User moves on and starts a fresh turn on the exact same thread -> supersedes parked run!
    const newRun = await asOwner.mutation(internal.threads.ensureCloudRuntimeRunStarted, {
      ownerId,
      threadId,
      runId: "run_newer_turn_2",
      lane: "platform",
      communityId,
      modelId: COMMUNITY_OWNER_FUNDED_MODEL_ID,
      nowMs: BASE_NOW + 500,
    });
    expect(newRun?.status).toBe("running");

    // Even if the old question is later marked done, the superseded run MUST NOT resume
    await t.run(async (ctx) => {
      await ctx.db.patch(questionId, { status: "done", answeredAt: BASE_NOW + 600, resultLine: "Done." });
    });
    const resumeState = await t.query(internal.threads.readAgentDoResumeStateInternal, {
      ownerId,
      threadId,
      threadKey,
      communityId,
      runId: "run_park_supersede_1",
      questionId,
    });
    expect(resumeState).toMatchObject({
      ok: false,
      status: 409,
      code: "runtime_run_not_parked",
      runStatus: "cancelled",
    });

    // Separate test: cancelling while running fences a racing /park atomically
    const run2 = await seedFundedDoRun(t, {
      runId: "run_cancel_before_park",
      claimToken: "claim_cbp_1",
    });
    const q2Id = await t.run(async (ctx) => {
      return await ctx.db.insert("communityGuideQuestions", {
        communityId: run2.communityId,
        userId: run2.ownerId,
        kind: "post",
        toolName: "polynet_write",
        inputJson: "{}",
        question: "Post?",
        status: "waiting",
        runId: "run_cancel_before_park",
        createdAt: BASE_NOW + 50,
      });
    });
    // Cancel run_cancel_before_park first
    await t.mutation(internal.threads.cancelCloudRuntimeRunByThreadKeyInternal, {
      ownerId: run2.ownerId,
      threadKey: run2.threadKey,
      runId: "run_cancel_before_park",
      nowMs: BASE_NOW + 200,
    });
    // Racing park MUST respect cancellation fence
    const fencedPark = await t.mutation(internal.threads.parkAgentDoTurnAtomicInternal, {
      ownerId: run2.ownerId,
      threadId: run2.threadId,
      threadKey: run2.threadKey,
      communityId: run2.communityId,
      runId: "run_cancel_before_park",
      questionId: q2Id,
      receiptKey: run2.receiptKey,
      claimToken: "claim_cbp_1",
      promptTokens: 50,
      completionTokens: 10,
      usageComplete: false,
      nowMs: BASE_NOW + 250,
    });
    expect(fencedPark).toMatchObject({ ok: true, status: "cancelled", receiptStatus: "indeterminate" });
  });
});
