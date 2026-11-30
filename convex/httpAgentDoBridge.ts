// Convex bridge for Cloudflare Durable Objects running Polynet's Pi harness
// (docs/specs/cloudflare-pi-harness-v1.md).
//
// Convex stays canonical for users, memberships, role lenses, founder funding,
// tool authorization, stored messages, and audit receipts. Every endpoint here
// requires BOTH constant-time X-Arx-Auth-Bridge-Secret AND a verified member
// WorkOS Bearer JWT (requireAuthenticatedActor).
import { internal } from "./_generated/api";
import { runAgentTool } from "./agentTools";
import {
  claimCommunityInferenceFundingSession,
  failCommunityInferenceFundingSession,
  markCommunityInferenceFundingSessionProviderStarted,
  settleCommunityInferenceFundingSession,
  type CommunityInferenceFundingSession,
} from "./founderInferenceRuntime";
import { buildRuntimeRunPersistenceHelpers } from "./httpRuntimeTurnState";
import { preparePrivateTalkProviderContext } from "./runtimeAgentLoop";
import {
  appendRuntimeToolCallFinished,
  appendRuntimeToolCallStarted,
} from "./runtimeToolCallEvents";
import {
  ensureRuntimeRunStarted,
  lookupExistingRuntimeReplay,
  persistRuntimeAssistantMessage,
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
import { isMessagesPath } from "../shared/operationCatalog";
import { POLYNET_CANONICAL_TOOL_NAMES } from "../shared/polynetCanonicalToolContract.ts";
import { normalizeToolArguments } from "../shared/toolRegistry";

function isValidRuntimeRunId(value: string): boolean {
  return /^[A-Za-z0-9._:-]{1,128}$/.test(value);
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

function hasDoSettleCompletedEvent(events: unknown[], expectedEventKey: string): boolean {
  for (const raw of events) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const row = raw as Record<string, unknown>;
    if (row.eventType === "do_settle_completed" && row.eventKey === expectedEventKey) {
      return true;
    }
  }
  return false;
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
  if (preExistingRun?.status === "running") {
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
    await appendRunEvent({
      eventType: "runtime_provider_context_attested",
      eventKey: `${runId}:runtime_provider_context_attested:1`,
      payload: attestation as unknown as Record<string, unknown>,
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
        usageComplete: true,
        failureCode: code,
        disposition: "failed",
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
  const existingEvents = (await ctx.runQuery(
    internalRefs.threads.listRuntimeRunEventsByOwnerRunIdInternal,
    { ownerId: actor.dbUserId, runId },
  )) as unknown[];
  const cached = parseCachedDoToolReceipt(
    Array.isArray(existingEvents) ? existingEvents : [],
    receiptEventKey,
    toolName,
  );
  if (cached) {
    return jsonResponse(req, 200, {
      ok: true,
      cached: true,
      provider_call_id: providerCallId,
      tool_name: toolName,
      normalized_args: cached.normalizedArgs,
      tool_result: cached.toolResult,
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
      runId,
      nowMs: Date.now(),
    })
    .catch(() => undefined);

  return jsonResponse(req, 200, {
    ok: true,
    cached: false,
    provider_call_id: providerCallId,
    tool_name: toolName,
    normalized_args: normalizedArgs,
    tool_result: toolResult,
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
    { status?: string; threadId?: unknown; communityId?: unknown; modelId?: string } | null,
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

  const settleEventKey = `${runId}:do_settle_completed:1`;
  if (run.status === "ok" || run.status === "error") {
    return jsonResponse(req, 200, {
      ok: true,
      already_settled: true,
      run_id: runId,
      status: String(run.status),
    });
  }
  if (run.status === "cancelled") {
    const existingEvents = (await ctx.runQuery(
      internalRefs.threads.listRuntimeRunEventsByOwnerRunIdInternal,
      { ownerId: actor.dbUserId, runId },
    )) as unknown[];
    if (hasDoSettleCompletedEvent(Array.isArray(existingEvents) ? existingEvents : [], settleEventKey)) {
      return jsonResponse(req, 200, {
        ok: true,
        already_settled: true,
        run_id: runId,
        status: "cancelled",
      });
    }
    // Otherwise Studio cancelled this run via /runtime/runtime_cancel before the DO settled:
    // fall through with effectiveOutcome = "cancelled" so the authorized funding receipt
    // is still finalized/released and any partial text is persisted without overwriting cancellation.
  } else if (run.status !== "running") {
    return jsonResponse(req, 200, {
      ok: true,
      already_settled: true,
      run_id: runId,
      status: String(run.status ?? "ok"),
    });
  }

  const effectiveOutcome: "completed" | "failed" | "cancelled" =
    run.status === "cancelled" ? "cancelled" : outcome;

  const fundingSession = parseFundingSessionInput(input.funding_session);
  if (!fundingSession) {
    return jsonResponse(req, 400, {
      ok: false,
      code: "invalid_funding_session",
      error: "invalid_funding_session",
      message: "Valid funding_session is required to settle a Durable Object run.",
    });
  }
  const expectedReceiptKey = `member_agent_dock:${runId}`;
  if (fundingSession.receiptKey !== expectedReceiptKey) {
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
  // Derive assistantMessageKey strictly from verified threadKey + runId (never trust caller key).
  const assistantMessageKey = `assistant:${threadKey}:${runId}`;
  const requestedModelId =
    readNonEmptyString(input.requested_model_id, 120) ??
    String(run.modelId ?? fundingSession.modelId);

  const { appendRunEvent, finishRunBestEffort } = buildRuntimeRunPersistenceHelpers({
    ctx,
    userId: actor.dbUserId,
    threadId,
    runId,
  });

  if (effectiveOutcome === "completed") {
    // Always verify claimToken against the authorized funding receipt before
    // persisting any assistant message.
    try {
      await markCommunityInferenceFundingSessionProviderStarted({
        ctx,
        session: fundingSession,
      });
    } catch (error) {
      const code = error instanceof Error && error.message.trim() ? error.message.trim() : "funding_claim_rejected";
      return jsonResponse(req, 403, {
        ok: false,
        code,
        error: code,
        message: "Funding receipt claim token is invalid or no longer active.",
      });
    }
    const persisted = await persistRuntimeAssistantMessage({
      ctx,
      ownerId: actor.dbUserId,
      threadId,
      messageKey: assistantMessageKey,
      requestedModelId,
      engineId: "cloudflare_pi_do",
      inferenceSource: "platform",
      lane: "platform",
      runId,
      content: assistantText,
    });
    await settleCommunityInferenceFundingSession({
      ctx,
      session: fundingSession,
      promptTokens,
      completionTokens,
      providerRequests,
      usageComplete,
      outcomeCode: "member_agent_dock_completed",
    });
    await appendRunEvent({
      eventType: "do_settle_completed",
      eventKey: settleEventKey,
      payload: { run_id: runId, status: "ok" },
    }).catch(() => undefined);
    await finishRunBestEffort({
      status: "ok",
      reason: readNonEmptyString(input.reason, 120) ?? "completed",
    });
    return jsonResponse(req, 200, {
      ok: true,
      already_settled: false,
      run_id: runId,
      status: "ok",
      assistant_message_id: persisted.assistantMessageId,
      assistant_message_key: persisted.assistantMessageKey,
      assistant_message_seq: persisted.assistantMessageSeq,
    });
  }

  // Failed or cancelled outcome: release funding with accurate pre-spend vs indeterminate disposition.
  const errorCode =
    readNonEmptyString(input.error_code, 120) ??
    (effectiveOutcome === "cancelled" ? "user_cancelled" : "provider_error");
  const errorMessage =
    readNonEmptyString(input.error_message, 500) ??
    (effectiveOutcome === "cancelled" ? "Run cancelled by user." : "The community agent could not complete this turn.");
  try {
    if (providerStarted) {
      await markCommunityInferenceFundingSessionProviderStarted({
        ctx,
        session: fundingSession,
      });
    }
    await failCommunityInferenceFundingSession({
      ctx,
      session: fundingSession,
      promptTokens,
      completionTokens,
      providerRequests,
      usageComplete: providerStarted ? usageComplete : true,
      failureCode: errorCode,
      disposition: providerStarted ? "indeterminate" : "failed",
    });
  } catch (error) {
    const code = error instanceof Error && error.message.trim() ? error.message.trim() : "funding_claim_rejected";
    return jsonResponse(req, 403, {
      ok: false,
      code,
      error: code,
      message: "Funding receipt claim token is invalid or no longer active.",
    });
  }

  let persistedPartial: {
    assistantMessageId: string | null;
    assistantMessageKey: string | null;
    assistantMessageSeq: number | null;
  } | null = null;
  if (assistantText.trim().length > 0) {
    persistedPartial = await persistRuntimeAssistantMessage({
      ctx,
      ownerId: actor.dbUserId,
      threadId,
      messageKey: assistantMessageKey,
      requestedModelId,
      engineId: "cloudflare_pi_do",
      inferenceSource: "platform",
      lane: "platform",
      runId,
      content: assistantText,
      partialRun: {
        status: effectiveOutcome === "cancelled" ? "cancelled" : "error",
        reason: readNonEmptyString(input.reason, 120) ?? errorCode,
        errorCode,
        errorMessage,
      },
    });
  }

  const finalStatus = effectiveOutcome === "cancelled" ? "cancelled" : "error";
  await appendRunEvent({
    eventType: "do_settle_completed",
    eventKey: settleEventKey,
    payload: { run_id: runId, status: finalStatus },
  }).catch(() => undefined);
  await finishRunBestEffort({
    status: finalStatus,
    reason: readNonEmptyString(input.reason, 120) ?? errorCode,
    errorCode,
    errorMessage,
  });

  return jsonResponse(req, 200, {
    ok: true,
    already_settled: false,
    run_id: runId,
    status: finalStatus,
    assistant_message_id: persistedPartial?.assistantMessageId ?? null,
    assistant_message_key: persistedPartial?.assistantMessageKey ?? null,
    assistant_message_seq: persistedPartial?.assistantMessageSeq ?? null,
  });
}

export function registerAgentDoBridgeRoutes(args: RegisterAgentDoBridgeRoutesArgs): void {
  const { http, httpAction, jsonResponse, optionsResponse, requireAuthenticatedActor } = args;

  for (const path of [
    "/runtime/agent_do/admit",
    "/runtime/agent_do/tool",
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
      handleAgentDoToolRequest({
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
      handleAgentDoSettleRequest({
        ctx,
        req,
        jsonResponse,
        requireAuthenticatedActor,
      }),
    ),
  });
}
