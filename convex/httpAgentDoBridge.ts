// Convex bridge for Cloudflare Durable Objects running Polynet's Pi harness
// (docs/specs/cloudflare-pi-harness-v1.md).
//
// Convex stays canonical for users, memberships, role lenses, founder funding,
// tool authorization, stored messages, and audit receipts. Every endpoint here
// requires BOTH constant-time X-Arx-Auth-Bridge-Secret AND a verified member
// WorkOS Bearer JWT or a turn-bound delegated Guide credential.
import { ConvexError } from "convex/values";
import { sha256Hex } from "./communityCheckoutBuyer";
import { internal } from "./_generated/api";
import { runAgentTool } from "./agentTools";
import {
  claimCommunityInferenceFundingSession,
  failCommunityInferenceFundingSession,
  markCommunityInferenceFundingSessionProviderStarted,
  type CommunityInferenceFundingSession,
} from "./founderInferenceRuntime";
import { buildRuntimeRunPersistenceHelpers } from "./httpRuntimeTurnState";
import { preparePrivateTalkProviderContext } from "./runtimeAgentLoop";
import { appendRuntimeContextIntegrityCheckBestEffort } from "./runtimeContextIntegrity";
import {
  appendRuntimeToolCallFinished,
  appendRuntimeToolCallStarted,
} from "./runtimeToolCallEvents";
import {
  ensureRuntimeRunStarted,
  lookupExistingRuntimeReplay,
  persistRuntimeUserMessage,
  resolveRuntimeRunContinuation,
} from "./runtimeTurnPersistence";
import {
  resolveAuthenticatedRuntimeTurn,
  type RequireAuthenticatedActor,
  type RuntimeTurnInput,
} from "./runtimeTurnResolution";
import {
  buildCommunityTurnContract,
  checkCommunityTurnToolCall,
} from "../shared/communityTurnContract";
import { parseCommunityConversationIdentity } from "../shared/communityConversationIdentity";
import {
  type CommunityInferenceFundingAdmission,
  type FounderProviderRequestUsage,
} from "../shared/founderInference";
import {
  lensHasTool,
  parseTalkLens,
  talkToolNames,
} from "../shared/lens";
import { extractTextFromNativeToolMessageContent } from "../shared/nativeToolProtocol";
import { resolvePolynetRuntimeEngine } from "../shared/runtimeEngine";
import {
  DEFAULT_RUNTIME_KERNEL_BUDGET,
  type RuntimeKernelToolExecutionResult,
  type RuntimeKernelToolResultEnvelope,
} from "../shared/runtimeKernelTypes";
import {
  buildRuntimeProviderContextAttestation,
} from "../shared/runtimeProviderContextAttestation.ts";
import { type RetrievalToolName } from "../shared/retrievalTools";
import {
  answerLineForGuide,
  GUIDE_QUESTION_WAIT_MS,
  WAITING_FOR_PERSON,
} from "../shared/guideQuestions";
import { isMessagesPath } from "../shared/operationCatalog";
import { POLYNET_CANONICAL_TOOL_NAMES } from "../shared/polynetCanonicalToolContract.ts";
import { normalizeToolArguments } from "../shared/toolRegistry";

function isValidRuntimeRunId(value: string): boolean {
  return /^[A-Za-z0-9._:-]{1,128}$/.test(value);
}

function isValidAgentDoReceiptKeyForRun(receiptKey: string, runId: string): boolean {
  const base = `member_agent_dock:${runId}`;
  if (receiptKey === base) return true;
  const resumePrefix = `${base}:resume:`;
  if (!receiptKey.startsWith(resumePrefix)) return false;
  const suffix = receiptKey.slice(resumePrefix.length);
  return suffix.length > 0 && suffix.length <= 128 && !/[\s:]/.test(suffix);
}

function extractApprovalParkFromToolResult(
  toolResult: RuntimeKernelToolExecutionResult,
): { question_id: string; question: string; wait_ms: number } | null {
  if (toolResult.status !== "ok" || !toolResult.outputText) return null;
  try {
    const parsed = JSON.parse(toolResult.outputText) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    if (parsed.status !== WAITING_FOR_PERSON) return null;
    const questionId = typeof parsed.question_id === "string" ? parsed.question_id.trim() : "";
    if (!questionId) return null;
    return {
      question_id: questionId,
      question: typeof parsed.question === "string" ? parsed.question : "",
      wait_ms: GUIDE_QUESTION_WAIT_MS,
    };
  } catch {
    return null;
  }
}

type HttpRouteMethod = "GET" | "POST" | "DELETE" | "OPTIONS" | "PUT" | "PATCH";

type HttpRouterLike = {
  route: (config: {
    path: string;
    method: HttpRouteMethod;
    handler: any;
  }) => void;
};

type HttpActionLike = (handler: (ctx: unknown, req: Request) => Promise<Response>) => any;

export type RegisterAgentDoBridgeRoutesArgs = {
  http: HttpRouterLike;
  httpAction: HttpActionLike;
  jsonResponse: (req: Request, status: number, payload: unknown) => Response;
  optionsResponse: (req: Request) => Response;
  requireAuthenticatedActor: RequireAuthenticatedActor;
};

type AgentDoToolInput = {
  run_id?: unknown;
  thread_id?: unknown;
  thread_key?: unknown;
  community_id?: unknown;
  provider_call_id?: unknown;
  tool_name?: unknown;
  iteration?: unknown;
  args?: unknown;
  community_conversation?: unknown;
};

type AgentDoSettleInput = {
  run_id?: unknown;
  thread_id?: unknown;
  thread_key?: unknown;
  community_id?: unknown;
  outcome?: unknown;
  assistant_text?: unknown;
  assistant_message_key?: unknown;
  requested_model_id?: unknown;
  provider_started?: unknown;
  error_code?: unknown;
  error_message?: unknown;
  reason?: unknown;
  funding_session?: {
    receipt_key?: unknown;
    claim_token?: unknown;
    funding_mode?: unknown;
    model_id?: unknown;
    reserved_cost_micros?: unknown;
  } | null;
  usage?: {
    prompt_tokens?: unknown;
    completion_tokens?: unknown;
    usage_complete?: unknown;
    provider_requests?: unknown;
  } | null;
};

const internalRefs = internal as any;

function readEnv(name: string): string {
  try {
    const value = (globalThis as any)?.process?.env?.[name];
    if (typeof value === "string" && value.trim()) return value.trim();
  } catch {
    // ignore
  }
  return "";
}

function safeStringEquals(left: string, right: string): boolean {
  if (left.length !== right.length || left.length === 0) return false;
  let diff = 0;
  for (let index = 0; index < left.length; index += 1) {
    diff |= left.charCodeAt(index) ^ right.charCodeAt(index);
  }
  return diff === 0;
}

function hasValidAuthBridgeSecret(req: Request): boolean {
  const expected = readEnv("ARX_AUTH_BRIDGE_SECRET");
  const provided = String(req.headers.get("x-arx-auth-bridge-secret") ?? "").trim();
  return Boolean(expected && provided && safeStringEquals(expected, provided));
}

function readNonEmptyString(value: unknown, maxLen = 512): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.length <= maxLen ? trimmed : trimmed.slice(0, maxLen);
}

function readNonNegativeInt(value: unknown, fallback = 0): number {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric < 0) return fallback;
  return Math.floor(numeric);
}

function parseProviderRequests(raw: unknown): FounderProviderRequestUsage[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const parsed: FounderProviderRequestUsage[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    const modelId = readNonEmptyString(record.modelId ?? record.model_id, 120);
    if (!modelId) continue;
    parsed.push({
      requestId: readNonEmptyString(record.requestId ?? record.request_id, 128) ?? `do_req_${parsed.length + 1}`,
      modelId,
      serviceTier: readNonEmptyString(record.serviceTier ?? record.service_tier, 64) ?? "default",
      promptTokens: readNonNegativeInt(record.promptTokens ?? record.prompt_tokens, 0),
      completionTokens: readNonNegativeInt(record.completionTokens ?? record.completion_tokens, 0),
      cachedInputTokens: readNonNegativeInt(record.cachedInputTokens ?? record.cached_input_tokens, 0),
      cacheWriteTokens: readNonNegativeInt(record.cacheWriteTokens ?? record.cache_write_tokens, 0),
    });
  }
  return parsed.length > 0 ? parsed : undefined;
}

function toToolResultEnvelope(
  toolName: RetrievalToolName,
  result: RuntimeKernelToolExecutionResult,
): RuntimeKernelToolResultEnvelope<RetrievalToolName> {
  return {
    tool_name: toolName,
    success: result.status === "ok",
    status: result.status,
    exit_code: result.exitCode,
    output: result.outputText,
    error_code: result.errorCode,
    error_message: result.errorMessage,
  };
}

function parseCachedDoToolReceipt(
  events: unknown[],
  expectedEventKey: string,
  expectedToolName: string,
): { toolResult: RuntimeKernelToolExecutionResult; normalizedArgs: Record<string, unknown> } | null {
  for (const raw of events) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const row = raw as Record<string, unknown>;
    if (row.eventType !== "do_tool_receipt") continue;
    if (row.eventKey !== expectedEventKey) continue;
    const payload =
      row.payload && typeof row.payload === "object" && !Array.isArray(row.payload)
        ? (row.payload as Record<string, unknown>)
        : null;
    if (String(payload?.tool_name ?? "") !== expectedToolName) continue;
    const toolResult =
      payload?.tool_result && typeof payload.tool_result === "object" && !Array.isArray(payload.tool_result)
        ? (payload.tool_result as RuntimeKernelToolExecutionResult)
        : null;
    if (!toolResult || (toolResult.status !== "ok" && toolResult.status !== "error")) continue;
    const normalizedArgs =
      payload?.normalized_args && typeof payload.normalized_args === "object" && !Array.isArray(payload.normalized_args)
        ? (payload.normalized_args as Record<string, unknown>)
        : {};
    return { toolResult, normalizedArgs };
  }
  return null;
}

function parseFundingSessionInput(
  raw: AgentDoSettleInput["funding_session"],
): CommunityInferenceFundingSession | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const receiptKey = readNonEmptyString(raw.receipt_key, 256);
  const claimToken = readNonEmptyString(raw.claim_token, 256);
  const fundingMode = raw.funding_mode;
  const modelId = readNonEmptyString(raw.model_id, 120);
  if (
    !receiptKey ||
    !claimToken ||
    !modelId ||
    (fundingMode !== "platform_subscription" && fundingMode !== "platform_operator_grant")
  ) {
    return null;
  }
  const reservedCostMicros =
    raw.reserved_cost_micros !== undefined && Number.isFinite(Number(raw.reserved_cost_micros))
      ? Math.max(0, Math.floor(Number(raw.reserved_cost_micros)))
      : undefined;
  return {
    receiptKey,
    claimToken,
    fundingMode,
    modelId,
    ...(reservedCostMicros !== undefined ? { reservedCostMicros } : {}),
  };
}

export async function handleAgentDoAdmitRequest(args: {
  ctx: any;
  req: Request;
  jsonResponse: (req: Request, status: number, payload: unknown) => Response;
  requireAuthenticatedActor: RequireAuthenticatedActor;
}): Promise<Response> {
  const { ctx, req, jsonResponse, requireAuthenticatedActor } = args;
  if (!hasValidAuthBridgeSecret(req)) {
    return jsonResponse(req, 401, {
      ok: false,
      code: "auth_bridge_unauthorized",
      error: "auth_bridge_unauthorized",
      message: "Auth bridge authorization is required.",
    });
  }

  let input: RuntimeTurnInput;
  try {
    input = (await req.json()) as RuntimeTurnInput;
  } catch {
    return jsonResponse(req, 400, {
      ok: false,
      code: "invalid_request",
      error: "invalid_request",
      message: "Invalid JSON payload.",
    });
  }

  const requestId =
    String(req.headers.get("x-arx-request-id") ?? "").trim() ||
    `do_admit_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

  const resolved = await resolveAuthenticatedRuntimeTurn({
    ctx,
    req,
    input,
    requestId,
    requireAuthenticatedActor,
    fail: (status, payload) => jsonResponse(req, status, payload),
    setStage: () => {},
  });
  if (!resolved.ok) return resolved.response;

  const {
    actor,
    threadKey,
    ownedThread,
    conversationMessages,
    persistedConversationHistory,
    requestedModelId: resolvedModelId,
    lane,
    modelRef: resolvedModelRef,
    maxTokens,
    inferenceSource,
    requestedRuntimeEngine,
    runtimeCommunityId,
    runtimeCommunityName,
    runtimeCommunitySlug,
    runtimeCommunityOneLiner,
    runtimeCommunityAbout,
    runtimeCommunityChannels,
    runtimeCommunitySystemPrompt,
    runtimeCommunityLens,
    allowedToolNames,
    invocationSurface,
    communityAgentSurfaceContext,
    communityInferenceAdmission,
  } = resolved.value;

  if (
    invocationSurface !== "member_agent_dock" ||
    !runtimeCommunityId ||
    !runtimeCommunityLens ||
    !communityInferenceAdmission?.ok
  ) {
    return jsonResponse(req, 403, {
      ok: false,
      code: "agent_do_community_context_required",
      error: "agent_do_community_context_required",
      message: "Cloudflare Pi harness runs require an admitted community agent context.",
    });
  }

  const rawIdempotencyKey = readNonEmptyString(input.idempotency_key, 128);
  const runId = rawIdempotencyKey && isValidRuntimeRunId(rawIdempotencyKey)
    ? rawIdempotencyKey
    : `do_run_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;

  const receiptKey = `member_agent_dock:${runId}`;
  const admittedModelId = (await ctx.runQuery(
    internalRefs.founderInference.resolveCommunityInferenceModelInternal,
    { communityId: runtimeCommunityId, surface: "member_agent_dock", receiptKey },
  )) as string;
  const requestedModelId = admittedModelId || resolvedModelId;
  const modelRef = admittedModelId ? `openai/${admittedModelId}` : resolvedModelRef;

  const explicitUserMessageKey = String(input.user_message_key ?? "").trim();
  const userMessageKeyForRun = explicitUserMessageKey || `user:${threadKey}:${runId}`;
  const assistantMessageKeyForRun = `assistant:${threadKey}:${runId}`;

  // Idempotent replay before touching run or funding records.
  const existingReplay = await lookupExistingRuntimeReplay({
    ctx,
    ownerId: actor.dbUserId,
    threadId: ownedThread._id,
    assistantMessageKeyForRun,
    userMessageKeyForRun,
    inferenceSource,
  });
  if (existingReplay) {
    return jsonResponse(req, 200, {
      ok: true,
      replay: true,
      run_id: runId,
      thread_id: String(ownedThread._id),
      thread_key: threadKey,
      community_id: runtimeCommunityId,
      ...existingReplay,
    });
  }

  // Reject duplicate admit on an already-active run before mutating anything.
  const preExistingRun = (await ctx.runQuery(
    internalRefs.threads.getRuntimeRunByOwnerRunIdInternal,
    { ownerId: actor.dbUserId, runId },
  )) as { status?: string; threadId?: unknown; modelId?: string } | null;
  if (preExistingRun?.status === "running" || preExistingRun?.status === "waiting_approval") {
    return jsonResponse(req, 409, {
      ok: false,
      code: "thread_run_in_progress",
      error: "thread_run_in_progress",
      message: "This community AI turn is already in progress.",
      run_id: runId,
    });
  }
  if (
    preExistingRun &&
    (String(preExistingRun.threadId ?? "") !== String(ownedThread._id) ||
      (preExistingRun.modelId && preExistingRun.modelId !== requestedModelId))
  ) {
    return jsonResponse(req, 409, {
      ok: false,
      code: "runtime_run_model_changed",
      error: "runtime_run_model_changed",
      message: "This run cannot resume with a different thread or model. Start a new turn.",
      run_id: runId,
    });
  }

  const latestUserContent = conversationMessages[conversationMessages.length - 1]?.content;
  const latestUserText =
    extractTextFromNativeToolMessageContent(latestUserContent) ||
    (Array.isArray(latestUserContent) && latestUserContent.some((part) => part.type === "image")
      ? "[Image attached]"
      : "");
  const runtimeCommunityContextVersion = Number.isFinite(Number(ownedThread.contextVersion ?? 0))
    ? Math.max(0, Math.floor(Number(ownedThread.contextVersion ?? 0)))
    : 0;
  const runtimeEngineResolution = resolvePolynetRuntimeEngine({ requestedRuntimeEngine });
  const runStartedAt = Date.now();

  const runStartArgs: Record<string, unknown> = {
    ownerId: actor.dbUserId,
    threadId: ownedThread._id,
    runId,
    lane,
    visibility: "user_visible",
    communityId: runtimeCommunityId as any,
    communityContextVersion: runtimeCommunityContextVersion,
    modelId: requestedModelId,
    engineId: "cloudflare_pi_do",
    runtimeEngineRequested: runtimeEngineResolution.requestedRuntimeEngine ?? undefined,
    runtimeEngineResolved: runtimeEngineResolution.resolvedRuntimeEngine,
    runtimeEngineSource: runtimeEngineResolution.runtimeEngineSource,
    executionMode: "agentic",
    contractName: "lens_tools_v1",
    contractVersion: "v1",
    latestUserText,
    startedAt: runStartedAt,
    nowMs: runStartedAt,
  };

  const started = await ensureRuntimeRunStarted({
    ctx,
    ownerId: actor.dbUserId,
    threadId: ownedThread._id,
    runStartArgs,
    fail: (status, payload) => jsonResponse(req, status, payload),
  });
  if (!started.ok) return started.response;

  const continuation = await resolveRuntimeRunContinuation({
    runStatus: started.runStatus,
    ctx,
    ownerId: actor.dbUserId,
    threadId: ownedThread._id,
    assistantMessageKeyForRun,
    userMessageKeyForRun,
    inferenceSource,
    replayVisibleMessages: true,
  });
  if (continuation.kind === "replay") {
    return jsonResponse(req, 200, {
      ok: true,
      replay: true,
      run_id: runId,
      thread_id: String(ownedThread._id),
      thread_key: threadKey,
      community_id: runtimeCommunityId,
      ...continuation.replay,
    });
  }
  if (continuation.kind === "not_resumable") {
    return jsonResponse(req, 409, {
      ok: false,
      code: "runtime_run_not_resumable",
      error: "runtime_run_not_resumable",
      message: `Run is already in terminal state (${continuation.runStatus}).`,
      run_id: runId,
    });
  }

  const { appendRunEvent, finishRunBestEffort } = buildRuntimeRunPersistenceHelpers({
    ctx,
    userId: actor.dbUserId,
    threadId: ownedThread._id,
    runId,
  });

  let claimedFunding: CommunityInferenceFundingSession | null = null;
  let providerExecutionHandedOff = false;
  try {
    const persistedUser = await persistRuntimeUserMessage({
      ctx,
      ownerId: actor.dbUserId,
      threadId: ownedThread._id,
      messageKey: userMessageKeyForRun,
      requestedModelId,
      runId,
      latestUserText,
    });

    await appendRunEvent({
      eventType: "runtime_context_resolved",
      eventKey: `${runId}:runtime_context_resolved:1`,
      payload: {
        run_id: runId,
        thread_id: String(ownedThread._id),
        invocation_surface: invocationSurface,
        community_id: runtimeCommunityId,
        community_slug: runtimeCommunitySlug ?? null,
        community_context_version: runtimeCommunityContextVersion,
        lens: runtimeCommunityLens.lens,
      },
    });

    await appendRunEvent({
      eventType: "turn_contract",
      eventKey: `${runId}:turn_contract:harness:1`,
      payload: {
        run_id: runId,
        harness_kind: "polynet",
        fixed_runtime_tool_names: allowedToolNames,
        contract_name: "lens_tools_v1",
        contract_version: "v1",
      },
    });

    const prepared = await preparePrivateTalkProviderContext({
      ctx,
      userId: actor.dbUserId,
      threadId: String(ownedThread._id),
      authSubject: actor.authSubject,
      requestedModelId,
      inferenceSource,
      modelRef,
      messages: conversationMessages,
      persistedConversationHistory,
      maxTokens,
      runId,
      harnessName: "chat_tools",
      allowedToolNames,
      invocationSurface,
      communityId: runtimeCommunityId,
      communityName: runtimeCommunityName,
      communitySlug: runtimeCommunitySlug,
      communityOneLiner: runtimeCommunityOneLiner,
      communityAbout: runtimeCommunityAbout,
      communityChannels: runtimeCommunityChannels,
      communitySystemPrompt: runtimeCommunitySystemPrompt,
      communityLens: runtimeCommunityLens,
      communityContextVersion: runtimeCommunityContextVersion,
      communityAgentSurfaceContext,
      threadWorkingState: ownedThread.workingState ?? null,
      appendRunEvent: async (event) => {
        await appendRunEvent(event);
      },
    });
    if (!prepared.ok) {
      await finishRunBestEffort({
        status: "error",
        reason: prepared.failure.code,
        errorCode: prepared.failure.code,
        errorMessage: prepared.failure.message,
      });
      return jsonResponse(req, prepared.failure.status, {
        ok: false,
        code: prepared.failure.code,
        error: prepared.failure.code,
        message: prepared.failure.message,
        run_id: runId,
      });
    }

    const {
      nativeTranscript,
      promptCacheKey,
      runtimePromptBundle,
      runtimeContextManifest,
      activeProviderTools,
      communityConversation,
    } = prepared.context;

    // Record the mandatory initial provider context attestation before funding claim.
    const attestation = await buildRuntimeProviderContextAttestation({
      surface: invocationSurface,
      runId,
      userId: actor.dbUserId,
      threadId: String(ownedThread._id),
      communityId: runtimeCommunityId,
      communityContextVersion: runtimeCommunityContextVersion,
      requestedModelId,
      inferenceSource,
      modelRef,
      maxOutputTokens: maxTokens,
      toolChoice: "auto",
      parallelToolCalls: false,
      messages: nativeTranscript,
      promptSections: runtimePromptBundle.sections,
      contextManifest: runtimeContextManifest,
      toolSchemaFormat: "responses_api",
      toolNames: activeProviderTools.activeToolNames,
      providerTools: activeProviderTools.responsesTools,
    });
    const attested = (await ctx.runMutation(
      internalRefs.threads.recordRuntimeProviderContextAttestationInternal,
      {
        ownerId: actor.dbUserId,
        threadId: ownedThread._id,
        runId,
        attestation,
        nowMs: Date.now(),
      },
    )) as { ok?: boolean; errorCode?: string } | null;
    if (!attested?.ok) {
      throw new Error(attested?.errorCode || "runtime_provider_context_attestation_failed");
    }

    await appendRuntimeContextIntegrityCheckBestEffort({
      ctx,
      ownerId: actor.dbUserId,
      runId,
      appendRunEvent,
    });

    claimedFunding = await claimCommunityInferenceFundingSession({
      ctx,
      receiptKey,
      sourceRunId: runId,
      communityId: runtimeCommunityId,
      actorUserId: actor.dbUserId,
      surface: "member_agent_dock",
      admission: communityInferenceAdmission,
    });
    if (claimedFunding.modelId !== requestedModelId) {
      throw new Error("founder_inference_model_changed_before_start");
    }

    // Record provider execution handoff BEFORE returning a runnable packet to the
    // Durable Object: if the DO spends tokens and then dies without calling /settle,
    // lease expiration settles as indeterminate rather than falsely releasing headroom
    // as authorization_expired_before_provider.
    await markCommunityInferenceFundingSessionProviderStarted({
      ctx,
      session: claimedFunding,
    });
    providerExecutionHandedOff = true;

    return jsonResponse(req, 200, {
      ok: true,
      replay: false,
      run_id: runId,
      thread_id: String(ownedThread._id),
      thread_key: threadKey,
      community_id: runtimeCommunityId,
      community_slug: runtimeCommunitySlug,
      community_conversation: communityConversation,
      lens: runtimeCommunityLens.lens,
      admitted_model_id: claimedFunding.modelId,
      max_output_tokens: maxTokens,
      prompt_cache_key: promptCacheKey,
      messages: nativeTranscript,
      tools: activeProviderTools.responsesTools,
      allowed_tool_names: activeProviderTools.activeToolNames,
      budget: DEFAULT_RUNTIME_KERNEL_BUDGET,
      user_message_id: persistedUser.userMessageId,
      user_message_key: persistedUser.userMessageKey ?? userMessageKeyForRun,
      user_message_seq: persistedUser.userMessageSeq,
      assistant_message_key: assistantMessageKeyForRun,
      funding_session: {
        receipt_key: claimedFunding.receiptKey,
        claim_token: claimedFunding.claimToken,
        funding_mode: claimedFunding.fundingMode,
        model_id: claimedFunding.modelId,
        reserved_cost_micros: claimedFunding.reservedCostMicros ?? null,
      },
    });
  } catch (error) {
    const code = error instanceof Error ? error.message : String(error ?? "agent_do_admit_failed");
    const isReceiptConflict =
      code === "inference_receipt_in_progress" ||
      code === "inference_receipt_already_settled" ||
      code === "founder_inference_receipt_conflict";
    if (claimedFunding) {
      await failCommunityInferenceFundingSession({
        ctx,
        session: claimedFunding,
        promptTokens: 0,
        completionTokens: 0,
        providerRequests: undefined,
        usageComplete: !providerExecutionHandedOff,
        failureCode: code,
        disposition: providerExecutionHandedOff ? "indeterminate" : "failed",
      }).catch(() => undefined);
    }
    if (!isReceiptConflict) {
      await finishRunBestEffort({
        status: "error",
        reason: code,
        errorCode: code,
        errorMessage: "Failed to admit Durable Object agent run.",
      }).catch(() => undefined);
    }
    return jsonResponse(req, isReceiptConflict ? 409 : 503, {
      ok: false,
      code: isReceiptConflict ? "thread_run_in_progress" : code,
      error: isReceiptConflict ? "thread_run_in_progress" : code,
      message: isReceiptConflict
        ? "This community AI turn is already being processed."
        : "Failed to admit Durable Object agent run.",
      run_id: runId,
    });
  }
}

export async function handleAgentDoToolRequest(args: {
  ctx: any;
  req: Request;
  jsonResponse: (req: Request, status: number, payload: unknown) => Response;
  requireAuthenticatedActor: RequireAuthenticatedActor;
}): Promise<Response> {
  const { ctx, req, jsonResponse, requireAuthenticatedActor } = args;
  if (!hasValidAuthBridgeSecret(req)) {
    return jsonResponse(req, 401, {
      ok: false,
      code: "auth_bridge_unauthorized",
      error: "auth_bridge_unauthorized",
      message: "Auth bridge authorization is required.",
    });
  }

  const auth = await requireAuthenticatedActor(ctx, req);
  if (!auth.ok) return auth.response;
  const actor = auth.actor;

  let input: AgentDoToolInput;
  try {
    input = (await req.json()) as AgentDoToolInput;
  } catch {
    return jsonResponse(req, 400, {
      ok: false,
      code: "invalid_request",
      error: "invalid_request",
      message: "Invalid JSON payload.",
    });
  }

  const runId = readNonEmptyString(input.run_id, 128);
  const threadId = readNonEmptyString(input.thread_id, 128);
  const threadKey = readNonEmptyString(input.thread_key, 256);
  const communityId = readNonEmptyString(input.community_id, 128);
  const providerCallId = readNonEmptyString(input.provider_call_id, 256);
  const toolName = readNonEmptyString(input.tool_name, 120) as RetrievalToolName | null;
  const iteration = readNonNegativeInt(input.iteration, 1);
  const rawArgs =
    input.args && typeof input.args === "object" && !Array.isArray(input.args)
      ? (input.args as Record<string, unknown>)
      : {};

  if (!runId || !threadId || !threadKey || !communityId || !providerCallId || !toolName) {
    return jsonResponse(req, 400, {
      ok: false,
      code: "invalid_request",
      error: "invalid_request",
      message: "run_id, thread_id, thread_key, community_id, provider_call_id, and tool_name are required.",
    });
  }

  // 1. Verify thread ownership, run ownership, community/thread binding, and active state.
  const [ownedThread, run] = (await Promise.all([
    ctx.runQuery(internalRefs.threads.getCloudThreadByThreadKey, {
      ownerId: actor.dbUserId,
      threadKey,
    }),
    ctx.runQuery(internalRefs.threads.getRuntimeRunByOwnerRunIdInternal, {
      ownerId: actor.dbUserId,
      runId,
    }),
  ])) as [
    { _id?: unknown; communityId?: unknown } | null,
    { status?: string; threadId?: unknown; communityId?: unknown } | null,
  ];

  if (
    !ownedThread ||
    String(ownedThread._id ?? "") !== threadId ||
    String(ownedThread.communityId ?? "") !== communityId ||
    !run ||
    String(run.threadId ?? "") !== threadId ||
    String(run.communityId ?? "") !== communityId
  ) {
    return jsonResponse(req, 404, {
      ok: false,
      code: "runtime_run_not_found",
      error: "runtime_run_not_found",
      message: "Runtime run not found.",
    });
  }

  if (run.status !== "running") {
    return jsonResponse(req, 409, {
      ok: false,
      code: run.status === "cancelled" ? "runtime_run_cancelled" : "runtime_run_not_active",
      error: run.status === "cancelled" ? "runtime_run_cancelled" : "runtime_run_not_active",
      message: `Runtime run is no longer active (${String(run.status ?? "unknown")}).`,
    });
  }

  // 2. Re-derive community membership and live role lens from stored state on every call
  // (including crash-retries so a revoked member fails closed even on cached receipts).
  let resolvedCommunity: { community_id?: unknown; community_lens?: unknown } | null = null;
  try {
    resolvedCommunity = (await ctx.runQuery(
      internalRefs.communityAgent.resolveRuntimeCommunityPromptContextInternal,
      {
        userId: actor.dbUserId,
        authSubject: actor.authSubject,
        communityId,
      },
    )) as { community_id?: unknown; community_lens?: unknown } | null;
  } catch {
    resolvedCommunity = null;
  }
  const liveLens = parseTalkLens(resolvedCommunity?.community_lens);
  if (!resolvedCommunity || String(resolvedCommunity.community_id ?? "") !== communityId || !liveLens) {
    return jsonResponse(req, 403, {
      ok: false,
      code: "community_lens_unavailable",
      error: "community_lens_unavailable",
      message: "Community membership or lens is no longer available.",
    });
  }

  const allowedForTalk = talkToolNames(liveLens);
  if (!lensHasTool(liveLens.lens, toolName) || !allowedForTalk.includes(toolName)) {
    return jsonResponse(req, 403, {
      ok: false,
      code: "tool_not_allowed_for_lens",
      error: "tool_not_allowed_for_lens",
      message: `Tool "${toolName}" is not permitted for lens "${liveLens.lens}".`,
    });
  }

  // 3. Crash-recovery idempotency: return cached receipt if this providerCallId already ran.
  const receiptEventKey = `${runId}:do_tool_receipt:${providerCallId}`;
  const existingReceiptEvent = (await ctx.runQuery(
    internalRefs.threads.getRuntimeRunEventByKeyInternal,
    { ownerId: actor.dbUserId, runId, eventKey: receiptEventKey },
  )) as unknown;
  const cached = parseCachedDoToolReceipt(
    existingReceiptEvent ? [existingReceiptEvent] : [],
    receiptEventKey,
    toolName,
  );
  if (cached) {
    const cachedPark = extractApprovalParkFromToolResult(cached.toolResult);
    return jsonResponse(req, 200, {
      ok: true,
      cached: true,
      provider_call_id: providerCallId,
      tool_name: toolName,
      normalized_args: cached.normalizedArgs,
      tool_result: cached.toolResult,
      ...(cachedPark ? { park: cachedPark } : {}),
    });
  }

  let communityConversation = input.community_conversation === true;
  if (threadKey) {
    try {
      if (parseCommunityConversationIdentity({ threadKey, communityId })) {
        communityConversation = true;
      }
    } catch {
      return jsonResponse(req, 403, {
        ok: false,
        code: "community_conversation_scope_mismatch",
        error: "community_conversation_scope_mismatch",
        message: "Thread key does not match community scope.",
      });
    }
  }
  const turnContract = buildCommunityTurnContract({
    surface: communityConversation ? "ask_in_conversation" : "ask",
    communityId,
    speakerUserId: String(actor.dbUserId),
  });

  const { appendRunEvent } = buildRuntimeRunPersistenceHelpers({
    ctx,
    userId: actor.dbUserId,
    threadId,
    runId,
  });

  let normalizedArgs: Record<string, unknown> = rawArgs;
  let argumentErrorMessage: string | null = null;
  const ownMessages =
    communityConversation &&
    isMessagesPath(rawArgs.path) &&
    (POLYNET_CANONICAL_TOOL_NAMES as readonly string[]).includes(toolName);
  if (!ownMessages) {
    try {
      normalizedArgs = normalizeToolArguments(toolName, rawArgs);
    } catch (error) {
      argumentErrorMessage =
        error instanceof Error && error.message.trim()
          ? error.message.trim()
          : `Invalid arguments for tool "${toolName}".`;
    }
  }

  let toolResult: RuntimeKernelToolExecutionResult;
  if (argumentErrorMessage) {
    toolResult = {
      status: "error",
      exitCode: null,
      outputText: "",
      errorCode: "invalid_tool_arguments",
      errorMessage: argumentErrorMessage,
    };
    await appendRunEvent({
      eventType: "tool_call_refused",
      eventKey: `${runId}:tool_call_refused:${providerCallId}`,
      payload: { run_id: runId, tool_name: toolName, reason: "invalid_tool_arguments" },
    }).catch(() => undefined);
  } else {
    const contractCheck = checkCommunityTurnToolCall(turnContract, toolName, normalizedArgs);
    if (!contractCheck.ok) {
      toolResult = {
        status: "error",
        exitCode: null,
        outputText: "",
        errorCode: contractCheck.errorCode,
        errorMessage: contractCheck.errorMessage,
      };
      await appendRunEvent({
        eventType: "tool_call_refused",
        eventKey: `${runId}:tool_call_refused:${providerCallId}`,
        payload: { run_id: runId, tool_name: toolName, reason: contractCheck.errorCode },
      }).catch(() => undefined);
    } else {
      await appendRuntimeToolCallStarted({
        appendRunEvent: async (event) => {
          await appendRunEvent(event);
        },
        runId,
        harnessName: "chat_tools",
        communityId,
        iteration,
        providerCallId,
        toolName,
        args: normalizedArgs,
      }).catch(() => undefined);

      toolResult = await runAgentTool({
        ctx,
        userId: actor.dbUserId,
        communityId,
        authSubject: actor.authSubject,
        runId,
        toolCallId: providerCallId,
        toolName,
        args: normalizedArgs,
        evidenceSurface: "member_agent_dock",
        communityBoundConversation: communityConversation,
      });

      await appendRuntimeToolCallFinished({
        appendRunEvent: async (event) => {
          await appendRunEvent(event);
        },
        runId,
        harnessName: "chat_tools",
        iteration,
        providerCallId,
        toolName,
        args: normalizedArgs,
        toolResult,
        toolResultEnvelope: toToolResultEnvelope(toolName, toolResult),
      }).catch(() => undefined);
    }
  }

  // Persist idempotency receipt keyed by providerCallId so a DO crash-retry replays
  // this exact tool result instead of re-executing side-effecting tools.
  await appendRunEvent({
    eventType: "do_tool_receipt",
    eventKey: receiptEventKey,
    payload: {
      run_id: runId,
      provider_call_id: providerCallId,
      tool_name: toolName,
      normalized_args: normalizedArgs,
      tool_result: toolResult,
    },
  });

  await ctx
    .runMutation(internalRefs.threads.touchCloudRuntimeRunHeartbeatInternal, {
      ownerId: actor.dbUserId,
      threadId: ownedThread._id,
      runId,
      nowMs: Date.now(),
    })
    .catch(() => undefined);

  const park = extractApprovalParkFromToolResult(toolResult);
  return jsonResponse(req, 200, {
    ok: true,
    cached: false,
    provider_call_id: providerCallId,
    tool_name: toolName,
    normalized_args: normalizedArgs,
    tool_result: toolResult,
    ...(park ? { park } : {}),
  });
}

export async function handleAgentDoSettleRequest(args: {
  ctx: any;
  req: Request;
  jsonResponse: (req: Request, status: number, payload: unknown) => Response;
  requireAuthenticatedActor: RequireAuthenticatedActor;
}): Promise<Response> {
  const { ctx, req, jsonResponse, requireAuthenticatedActor } = args;
  if (!hasValidAuthBridgeSecret(req)) {
    return jsonResponse(req, 401, {
      ok: false,
      code: "auth_bridge_unauthorized",
      error: "auth_bridge_unauthorized",
      message: "Auth bridge authorization is required.",
    });
  }

  const auth = await requireAuthenticatedActor(ctx, req);
  if (!auth.ok) return auth.response;
  const actor = auth.actor;

  let input: AgentDoSettleInput;
  try {
    input = (await req.json()) as AgentDoSettleInput;
  } catch {
    return jsonResponse(req, 400, {
      ok: false,
      code: "invalid_request",
      error: "invalid_request",
      message: "Invalid JSON payload.",
    });
  }

  const runId = readNonEmptyString(input.run_id, 128);
  const threadId = readNonEmptyString(input.thread_id, 128);
  const threadKey = readNonEmptyString(input.thread_key, 256);
  const communityId = readNonEmptyString(input.community_id, 128);
  const outcome =
    input.outcome === "completed" || input.outcome === "failed" || input.outcome === "cancelled"
      ? input.outcome
      : null;

  if (!runId || !threadId || !threadKey || !communityId || !outcome) {
    return jsonResponse(req, 400, {
      ok: false,
      code: "invalid_request",
      error: "invalid_request",
      message: "run_id, thread_id, thread_key, community_id, and valid outcome are required.",
    });
  }

  const fundingSession = parseFundingSessionInput(input.funding_session);
  if (!fundingSession) {
    return jsonResponse(req, 400, {
      ok: false,
      code: "invalid_funding_session",
      error: "invalid_funding_session",
      message: "Valid funding_session is required to settle a Durable Object run.",
    });
  }
  if (!isValidAgentDoReceiptKeyForRun(fundingSession.receiptKey, runId)) {
    return jsonResponse(req, 403, {
      ok: false,
      code: "funding_receipt_mismatch",
      error: "funding_receipt_mismatch",
      message: "Funding receipt does not match run_id.",
    });
  }

  const promptTokens = readNonNegativeInt(input.usage?.prompt_tokens, 0);
  const completionTokens = readNonNegativeInt(input.usage?.completion_tokens, 0);
  const usageComplete = input.usage?.usage_complete !== false;
  const providerRequests = parseProviderRequests(input.usage?.provider_requests);
  const providerStarted = input.provider_started !== false;
  const assistantText = typeof input.assistant_text === "string" ? input.assistant_text : "";
  const requestedModelId =
    readNonEmptyString(input.requested_model_id, 120) ?? fundingSession.modelId;

  // Atomically reconcile funding receipt, assistant message persistence, and
  // runtime run status in a single Convex transaction so:
  // 1. Concurrent /runtime/runtime_cancel cannot interleave with completion persistence.
  // 2. Recovery succeeds even if the funding receipt already reached a terminal state.
  const settled = (await ctx.runMutation(internalRefs.threads.settleAgentDoTurnAtomicInternal, {
    ownerId: actor.dbUserId,
    threadId,
    threadKey,
    communityId,
    runId,
    outcome,
    receiptKey: fundingSession.receiptKey,
    claimToken: fundingSession.claimToken,
    promptTokens,
    completionTokens,
    providerRequests,
    usageComplete,
    providerStarted,
    requestedModelId,
    assistantText,
    reason: readNonEmptyString(input.reason, 120) ?? undefined,
    errorCode: readNonEmptyString(input.error_code, 120) ?? undefined,
    errorMessage: readNonEmptyString(input.error_message, 500) ?? undefined,
    nowMs: Date.now(),
  })) as
    | { ok: false; status: number; code: string }
    | {
        ok: true;
        alreadySettled: boolean;
        status: string;
        receiptStatus: string;
        assistantMessageId: string | null;
        assistantMessageKey: string | null;
        assistantMessageSeq: number | null;
      };

  if (!settled.ok) {
    return jsonResponse(req, settled.status, {
      ok: false,
      code: settled.code,
      error: settled.code,
      message:
        settled.status === 404
          ? "Runtime run not found."
          : "Funding receipt claim token is invalid or does not match this run.",
    });
  }

  return jsonResponse(req, 200, {
    ok: true,
    already_settled: settled.alreadySettled,
    run_id: runId,
    status: settled.status,
    receipt_status: settled.receiptStatus,
    assistant_message_id: settled.assistantMessageId,
    assistant_message_key: settled.assistantMessageKey,
    assistant_message_seq: settled.assistantMessageSeq,
  });
}

type AgentDoParkInput = {
  run_id?: unknown;
  thread_id?: unknown;
  thread_key?: unknown;
  community_id?: unknown;
  question_id?: unknown;
  funding_session?: AgentDoSettleInput["funding_session"];
  usage?: {
    prompt_tokens?: unknown;
    completion_tokens?: unknown;
    usage_complete?: unknown;
    provider_requests?: unknown;
  };
};

export async function handleAgentDoParkRequest(args: {
  ctx: any;
  req: Request;
  jsonResponse: (req: Request, status: number, payload: unknown) => Response;
  requireAuthenticatedActor: RequireAuthenticatedActor;
}): Promise<Response> {
  const { ctx, req, jsonResponse, requireAuthenticatedActor } = args;
  if (!hasValidAuthBridgeSecret(req)) {
    return jsonResponse(req, 401, {
      ok: false,
      code: "auth_bridge_unauthorized",
      error: "auth_bridge_unauthorized",
      message: "Auth bridge authorization is required.",
    });
  }

  const auth = await requireAuthenticatedActor(ctx, req);
  if (!auth.ok) return auth.response;
  const actor = auth.actor;

  let input: AgentDoParkInput;
  try {
    input = (await req.json()) as AgentDoParkInput;
  } catch {
    return jsonResponse(req, 400, {
      ok: false,
      code: "invalid_request",
      error: "invalid_request",
      message: "Invalid JSON payload.",
    });
  }

  const runId = readNonEmptyString(input.run_id, 128);
  const threadId = readNonEmptyString(input.thread_id, 128);
  const threadKey = readNonEmptyString(input.thread_key, 256);
  const communityId = readNonEmptyString(input.community_id, 128);
  const questionId = readNonEmptyString(input.question_id, 128);

  if (!runId || !threadId || !threadKey || !communityId || !questionId) {
    return jsonResponse(req, 400, {
      ok: false,
      code: "invalid_request",
      error: "invalid_request",
      message: "run_id, thread_id, thread_key, community_id, and question_id are required.",
    });
  }

  const fundingSession = parseFundingSessionInput(input.funding_session);
  if (!fundingSession) {
    return jsonResponse(req, 400, {
      ok: false,
      code: "invalid_funding_session",
      error: "invalid_funding_session",
      message: "Valid funding_session is required to park a Durable Object run.",
    });
  }
  if (!isValidAgentDoReceiptKeyForRun(fundingSession.receiptKey, runId)) {
    return jsonResponse(req, 403, {
      ok: false,
      code: "funding_receipt_mismatch",
      error: "funding_receipt_mismatch",
      message: "Funding receipt does not match run_id.",
    });
  }

  const promptTokens = readNonNegativeInt(input.usage?.prompt_tokens, 0);
  const completionTokens = readNonNegativeInt(input.usage?.completion_tokens, 0);
  const usageComplete = input.usage?.usage_complete !== false;
  const providerRequests = parseProviderRequests(input.usage?.provider_requests);

  const parked = (await ctx.runMutation(internalRefs.threads.parkAgentDoTurnAtomicInternal, {
    ownerId: actor.dbUserId,
    threadId,
    threadKey,
    communityId,
    runId,
    questionId,
    receiptKey: fundingSession.receiptKey,
    claimToken: fundingSession.claimToken,
    promptTokens,
    completionTokens,
    providerRequests,
    usageComplete,
    nowMs: Date.now(),
  })) as
    | { ok: false; status: number; code: string }
    | {
        ok: true;
        alreadyParked: boolean;
        status: "waiting_approval" | "cancelled" | "already_resumed";
        receiptStatus: string;
        questionStatus?: string;
      };

  if (!parked.ok) {
    return jsonResponse(req, parked.status, {
      ok: false,
      code: parked.code,
      error: parked.code,
      message:
        parked.status === 404
          ? "Runtime run or approval question not found."
          : parked.code === "guide_question_not_waiting"
            ? "Approval question is no longer waiting."
            : "Unable to park Durable Object run.",
    });
  }

  return jsonResponse(req, 200, {
    ok: true,
    already_parked: parked.alreadyParked,
    run_id: runId,
    question_id: questionId,
    status: parked.status,
    receipt_status: parked.receiptStatus,
    ...(parked.questionStatus ? { question_status: parked.questionStatus } : {}),
  });
}

type AgentDoResumeInput = {
  run_id?: unknown;
  thread_id?: unknown;
  thread_key?: unknown;
  community_id?: unknown;
  question_id?: unknown;
};

export async function handleAgentDoResumeRequest(args: {
  ctx: any;
  req: Request;
  jsonResponse: (req: Request, status: number, payload: unknown) => Response;
  requireAuthenticatedActor: RequireAuthenticatedActor;
}): Promise<Response> {
  const { ctx, req, jsonResponse, requireAuthenticatedActor } = args;
  if (!hasValidAuthBridgeSecret(req)) {
    return jsonResponse(req, 401, {
      ok: false,
      code: "auth_bridge_unauthorized",
      error: "auth_bridge_unauthorized",
      message: "Auth bridge authorization is required.",
    });
  }

  const auth = await requireAuthenticatedActor(ctx, req);
  if (!auth.ok) return auth.response;
  const actor = auth.actor;

  let input: AgentDoResumeInput;
  try {
    input = (await req.json()) as AgentDoResumeInput;
  } catch {
    return jsonResponse(req, 400, {
      ok: false,
      code: "invalid_request",
      error: "invalid_request",
      message: "Invalid JSON payload.",
    });
  }

  const runId = readNonEmptyString(input.run_id, 128);
  const threadId = readNonEmptyString(input.thread_id, 128);
  const threadKey = readNonEmptyString(input.thread_key, 256);
  const communityId = readNonEmptyString(input.community_id, 128);
  const questionId = readNonEmptyString(input.question_id, 128);

  if (!runId || !threadId || !threadKey || !communityId || !questionId) {
    return jsonResponse(req, 400, {
      ok: false,
      code: "invalid_request",
      error: "invalid_request",
      message: "run_id, thread_id, thread_key, community_id, and question_id are required.",
    });
  }

  // 1. Validate parked run + answered approval question ownership and state.
  const state = (await ctx.runQuery(internalRefs.threads.readAgentDoResumeStateInternal, {
    ownerId: actor.dbUserId,
    threadId,
    threadKey,
    communityId,
    runId,
    questionId,
  })) as
    | { ok: false; status: number; code: string }
    | {
        ok: true;
        runId: string;
        threadId: string;
        threadKey: string;
        communityId: string;
        modelId: string | null;
        question: {
          id: string;
          question: string;
          status: "done" | "declined" | "failed";
          resultLine: string | null;
          resultPath: string | null;
        };
      };

  if (!state.ok) {
    return jsonResponse(req, state.status, {
      ok: false,
      code: state.code,
      error: state.code,
      message:
        state.code === "guide_question_still_waiting"
          ? "Approval question has not been answered yet."
          : state.code === "runtime_run_not_parked"
            ? "This run is not parked awaiting this approval."
            : state.code === "thread_run_in_progress"
              ? "Another turn is already in progress on this thread."
              : "Parked runtime run or approval question not found.",
    });
  }

  // 2. Re-derive live membership, active community state, and live TalkLens (fail closed).
  let liveContext: { community_id?: unknown; community_lens?: unknown } | null = null;
  try {
    liveContext = (await ctx.runQuery(
      internalRefs.communityAgent.resolveRuntimeCommunityPromptContextInternal,
      {
        userId: actor.dbUserId,
        communityId,
        authSubject: actor.authSubject,
      },
    )) as { community_id?: unknown; community_lens?: unknown } | null;
  } catch (error) {
    const code = error instanceof Error && error.message ? error.message : "community_access_denied";
    return jsonResponse(req, 403, {
      ok: false,
      code,
      error: code,
      message: "Community membership or lens is no longer authorized to resume this turn.",
    });
  }

  const liveLens = parseTalkLens(liveContext?.community_lens);
  if (!liveContext || String(liveContext.community_id ?? "") !== communityId || !liveLens) {
    return jsonResponse(req, 403, {
      ok: false,
      code: "community_lens_unavailable",
      error: "community_lens_unavailable",
      message: "Community lens is no longer authorized to resume this turn.",
    });
  }

  // 3. Re-check live founder funding admission before claiming a fresh post-resume lease.
  const admission = (await ctx.runQuery(
    internalRefs.founderInference.resolveCommunityInferenceFundingAdmissionInternal,
    { communityId },
  )) as CommunityInferenceFundingAdmission;

  if (!admission || admission.ok === false) {
    const fundingCode = admission?.code ?? "community_agent_funding_required";
    return jsonResponse(req, 403, {
      ok: false,
      code: "community_ai_unavailable",
      error: "community_ai_unavailable",
      funding_code: fundingCode,
      community_id: communityId,
      message: "Community AI is currently unavailable. The community owner can restore it from Billing.",
    });
  }

  const receiptKey = `member_agent_dock:${runId}:resume:${questionId}`;
  let claimedFunding: CommunityInferenceFundingSession | null = null;
  let runTransitionedToRunning = false;
  let providerExecutionHandedOff = false;

  try {
    // 4. Atomically acquire the exclusive resume fence (waiting_approval -> running)
    // BEFORE claiming the shared post-resume funding receipt. Because Convex mutations
    // are strictly serializable, at most one concurrent /resume request can win this
    // transition; any racing duplicate gets 409 here and NEVER calls
    // claimCommunityInferenceFundingSession (which would otherwise mark a live
    // provider-started receipt as indeterminate).
    const resumed = (await ctx.runMutation(internalRefs.threads.resumeAgentDoTurnAtomicInternal, {
      ownerId: actor.dbUserId,
      threadId,
      threadKey,
      communityId,
      runId,
      questionId,
      nowMs: Date.now(),
    })) as
      | { ok: false; status: number; code: string }
      | {
          ok: true;
          runId: string;
          status: "running";
          question: {
            id: string;
            question: string;
            status: "done" | "declined" | "failed";
            resultLine: string | null;
            resultPath: string | null;
          };
        };

    if (!resumed.ok) {
      return jsonResponse(req, resumed.status, {
        ok: false,
        code: resumed.code,
        error: resumed.code,
        message: "Unable to transition parked run back to running.",
      });
    }
    runTransitionedToRunning = true;

    // 5. Only the single winning resume request claims the fresh post-resume receipt
    // and marks provider handoff.
    claimedFunding = await claimCommunityInferenceFundingSession({
      ctx,
      receiptKey,
      sourceRunId: runId,
      communityId,
      actorUserId: actor.dbUserId,
      surface: "member_agent_dock",
      admission,
    });

    await markCommunityInferenceFundingSessionProviderStarted({
      ctx,
      session: claimedFunding,
    });
    providerExecutionHandedOff = true;

    const allowedToolNames = talkToolNames(liveLens);

    return jsonResponse(req, 200, {
      ok: true,
      run_id: runId,
      thread_id: threadId,
      thread_key: threadKey,
      community_id: communityId,
      lens: liveLens.lens,
      admitted_model_id: claimedFunding.modelId,
      max_output_tokens: 2048,
      allowed_tool_names: allowedToolNames,
      budget: DEFAULT_RUNTIME_KERNEL_BUDGET,
      funding_session: {
        receipt_key: claimedFunding.receiptKey,
        claim_token: claimedFunding.claimToken,
        funding_mode: claimedFunding.fundingMode,
        model_id: claimedFunding.modelId,
        reserved_cost_micros: claimedFunding.reservedCostMicros ?? null,
      },
      decision: {
        question_id: resumed.question.id,
        question: resumed.question.question,
        status: resumed.question.status,
        result_line: resumed.question.resultLine,
        result_path: resumed.question.resultPath,
        answer_line_for_guide: answerLineForGuide({
          question: resumed.question.question,
          status: resumed.question.status,
          resultLine: resumed.question.resultLine,
        }),
      },
    });
  } catch (error) {
    const code = error instanceof Error && error.message ? error.message : "agent_do_resume_failed";
    const isReceiptConflict =
      code === "inference_receipt_in_progress" ||
      code === "inference_receipt_already_settled" ||
      code === "founder_inference_receipt_conflict";
    if (claimedFunding) {
      await failCommunityInferenceFundingSession({
        ctx,
        session: claimedFunding,
        promptTokens: 0,
        completionTokens: 0,
        usageComplete: !providerExecutionHandedOff,
        failureCode: code,
        disposition: providerExecutionHandedOff ? "indeterminate" : "failed",
      }).catch(() => undefined);
    }
    if (runTransitionedToRunning) {
      await ctx
        .runMutation(internalRefs.threads.finishCloudRuntimeRun, {
          ownerId: actor.dbUserId,
          threadId,
          runId,
          status: "error",
          reason: code,
          errorCode: code,
          errorMessage: "Failed to hand off resumed Durable Object agent run.",
          nowMs: Date.now(),
        })
        .catch(() => undefined);
    }
    return jsonResponse(req, isReceiptConflict ? 409 : 503, {
      ok: false,
      code: isReceiptConflict ? "thread_run_in_progress" : code,
      error: isReceiptConflict ? "thread_run_in_progress" : code,
      message: isReceiptConflict
        ? "This parked approval has already been resumed."
        : "Failed to resume Durable Object agent run.",
    });
  }
}

async function delegatedBridge(ctx: any, req: Request, op: string, json: RegisterAgentDoBridgeRoutesArgs["jsonResponse"]) {
  const execution = req.headers.get("x-polynet-guide-execution");
  const ticket = req.headers.get("x-polynet-guide-ticket");
  if (!hasValidAuthBridgeSecret(req) || !execution || req.headers.has("authorization") || req.headers.has("cookie")) {
    return json(req, 401, { ok: false, code: "guide_credential_invalid" });
  }
  try {
    const input = await req.json() as any;
    if (input?.usage) input.usage.provider_requests = parseProviderRequests(input.usage.provider_requests);
    const response = await ctx.runMutation(internal.connectedAppMemberGuide.guideBridgeInternal, {
      op, input, executionHash: await sha256Hex(execution), ticketHash: ticket ? await sha256Hex(ticket) : undefined,
    });
    return json(req, response.ok ? 200 : response.status, response);
  } catch (error) {
    const code = error instanceof ConvexError && typeof error.data === "string" ? error.data : "guide_unavailable";
    return json(req, code === "rate_limited" || code === "guide_budget_exhausted" ? 429 : 403, { ok: false, code });
  }
}

export function registerAgentDoBridgeRoutes(args: RegisterAgentDoBridgeRoutesArgs): void {
  const { http, httpAction, jsonResponse, optionsResponse, requireAuthenticatedActor } = args;

  for (const path of [
    "/runtime/agent_do/admit",
    "/runtime/agent_do/tool",
    "/runtime/agent_do/park",
    "/runtime/agent_do/resume",
    "/runtime/agent_do/settle",
  ]) {
    http.route({
      path,
      method: "OPTIONS",
      handler: httpAction(async (_ctx, req) => optionsResponse(req)),
    });
  }

  http.route({
    path: "/runtime/agent_do/admit",
    method: "POST",
    handler: httpAction(async (ctx, req) =>
      req.headers.has("x-polynet-guide-execution") ? delegatedBridge(ctx, req, "admit", jsonResponse) :
      handleAgentDoAdmitRequest({
        ctx,
        req,
        jsonResponse,
        requireAuthenticatedActor,
      }),
    ),
  });

  http.route({
    path: "/runtime/agent_do/tool",
    method: "POST",
    handler: httpAction(async (ctx, req) =>
      req.headers.has("x-polynet-guide-execution") ? delegatedBridge(ctx, req, "tool", jsonResponse) :
      handleAgentDoToolRequest({
        ctx,
        req,
        jsonResponse,
        requireAuthenticatedActor,
      }),
    ),
  });

  http.route({
    path: "/runtime/agent_do/park",
    method: "POST",
    handler: httpAction(async (ctx, req) =>
      req.headers.has("x-polynet-guide-execution") ? delegatedBridge(ctx, req, "park", jsonResponse) :
      handleAgentDoParkRequest({
        ctx,
        req,
        jsonResponse,
        requireAuthenticatedActor,
      }),
    ),
  });

  http.route({
    path: "/runtime/agent_do/resume",
    method: "POST",
    handler: httpAction(async (ctx, req) =>
      req.headers.has("x-polynet-guide-execution") ? delegatedBridge(ctx, req, "resume", jsonResponse) :
      handleAgentDoResumeRequest({
        ctx,
        req,
        jsonResponse,
        requireAuthenticatedActor,
      }),
    ),
  });

  http.route({
    path: "/runtime/agent_do/settle",
    method: "POST",
    handler: httpAction(async (ctx, req) =>
      req.headers.has("x-polynet-guide-execution") ? delegatedBridge(ctx, req, "settle", jsonResponse) :
      handleAgentDoSettleRequest({
        ctx,
        req,
        jsonResponse,
        requireAuthenticatedActor,
      }),
    ),
  });
}
