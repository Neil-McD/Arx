// Shared end-to-end turn orchestration for a Polynet community agent turn.
// Used identically by CommunityAgentDO (PiHarness over DO SQLite) and Vitest
// (pi-durable Harness over MemoryStorage).
import type {
  AgentChange,
  ConversationInit,
  ConversationWatch,
  EntryRecord,
  Extension,
  Registry,
  SignalResult,
  SignalToken,
  TaskId,
  ToolRegistration,
  UserInput,
} from "@earendil-works/pi-durable";
import type { Models } from "@earendil-works/pi-ai/models";
import { ApprovalDecisionSignal } from "./approvalSignal";
import { ConvexBridgeError, type ConvexBridgeClient } from "./bridgeClient";
import type { ParkedTurnRecord, ParkedTurnStore } from "./parkedTurnStore";
import {
  buildPolynetToolsExtension,
  extractLivePartialText,
  extractTurnOutcomeFromEntries,
  resolveProviderForModelId,
  seedAdmittedHistory,
  splitAdmittedTranscript,
  stripProviderPrefix,
  type AdmittedLiveTurn,
  type PolynetToolRunContext,
} from "./piAdapter";
import type {
  AdmitTurnRequest,
  AdmitTurnResponse,
  AgentStreamEvent,
  FundingSessionPayload,
  ResumeTurnResponse,
  SettleTurnResponse,
} from "./types";

export const DEFAULT_TURN_SAFETY_TIMEOUT_MS = 8.5 * 60_000; // 8m30s, safely inside Convex's 10m funding lease
const PARK_SLEEP_COMMIT_TIMEOUT_MS = 2_000;
const PARK_SLEEP_POLL_INTERVAL_MS = 10;

export interface ActiveTurnHandle {
  readonly runId: string;
  readonly piSessionId: string;
  steer(text: string, operationId?: string): Promise<void>;
  stop(): Promise<void>;
}

export interface PiSessionAdapter {
  readonly id: string;
  submit(input: UserInput, opts: { operationId: string }): Promise<{ operationId: string }>;
  steer(input: UserInput, opts?: { operationId?: string }): Promise<void>;
  abort(): Promise<void>;
  wait(
    operationId: string,
    signal?: AbortSignal,
  ): Promise<{
    status: "done" | "unanswered";
    reason?: string;
    text?: string;
  }>;
  messages(): Promise<EntryRecord[]>;
  watch(): Promise<ConversationWatch>;
}

export interface PiBackendAdapter {
  readonly registry: Registry<ToolRegistration>;
  setModelsForTurn(models: Models): void;
  createSession(opts: {
    agent: AgentChange;
    init?: ConversationInit;
  }): Promise<PiSessionAdapter>;
  getSession?(sessionId: string): PiSessionAdapter;
  signalTask?<T>(
    taskId: TaskId,
    token: SignalToken<T>,
    key: string,
    value: T,
  ): Promise<SignalResult>;
  isTaskSleeping?(taskId: TaskId): Promise<boolean>;
}

export interface ExecuteAdmittedTurnOptions {
  admitRequest: AdmitTurnRequest;
  preAdmitted?: AdmitTurnResponse;
  bridge: ConvexBridgeClient;
  backend: PiBackendAdapter;
  createModelsForTurn: (admitted: AdmittedLiveTurn) => Models;
  parkedTurnStore?: ParkedTurnStore;
  actorId?: string | null;
  onEvent?: (event: AgentStreamEvent) => void;
  onActiveTurn?: (handle: ActiveTurnHandle | null, admitted: AdmittedLiveTurn | null) => void;
  onAdmittedLiveTurn?: (admitted: AdmittedLiveTurn) => Promise<void> | void;
  shouldAbortBeforeStart?: () => boolean;
  safetyTimeoutMs?: number;
}

export interface ExecuteResumedTurnOptions {
  parkedRow: ParkedTurnRecord;
  resumed: ResumeTurnResponse;
  bridge: ConvexBridgeClient;
  backend: PiBackendAdapter;
  createModelsForResume: (params: {
    admittedModelId: string;
    maxOutputTokens: number;
  }) => Models;
  parkedTurnStore?: ParkedTurnStore;
  actorId?: string | null;
  onEvent?: (event: AgentStreamEvent) => void;
  onActiveTurn?: (handle: ActiveTurnHandle | null) => void;
  shouldAbortBeforeStart?: () => boolean;
  safetyTimeoutMs?: number;
}

export interface ExecuteAdmittedTurnResult {
  ok: boolean;
  replay: boolean;
  runId: string;
  status: "ok" | "cancelled" | "error" | "parked";
  content: string;
  settled: SettleTurnResponse | null;
  parkedQuestionId?: string;
  autoResumeQuestionId?: string;
  errorCode?: string;
  errorMessage?: string;
}

function isAnsweredQuestionStatus(status: string | undefined): boolean {
  return status === "done" || status === "declined" || status === "failed";
}

interface SharedExecutionWindowParams {
  runId: string;
  threadId: string;
  threadKey: string;
  communityId: string;
  communityConversation: boolean;
  admittedModelId: string;
  maxOutputTokens: number;
  fundingSession: FundingSessionPayload;
  toolContext: PolynetToolRunContext;
  operationId: string;
  usageStartEntryIndex: number;
  bridge: ConvexBridgeClient;
  backend: PiBackendAdapter;
  parkedTurnStore?: ParkedTurnStore;
  actorId?: string | null;
  safetyTimeoutMs: number;
  onEvent?: (event: AgentStreamEvent) => void;
  onActiveTurnHandle?: (handle: ActiveTurnHandle | null) => void;
  shouldAbortBeforeStart?: () => boolean;
  prepareAndStartSession: (
    toolsExt: Extension<ToolRegistration>,
  ) => Promise<
    | {
        ok: true;
        session: PiSessionAdapter;
        startWait: (waitSignal: AbortSignal) => Promise<{
          status: "done" | "unanswered";
          reason?: string;
          text?: string;
        }>;
      }
    | {
        ok: false;
        failureCode: string;
        failureMessage: string;
        providerStarted: boolean;
      }
  >;
}

async function runPiExecutionWindow(
  params: SharedExecutionWindowParams,
): Promise<ExecuteAdmittedTurnResult> {
  const {
    runId,
    threadId,
    threadKey,
    communityId,
    communityConversation,
    admittedModelId,
    maxOutputTokens,
    fundingSession,
    toolContext,
    operationId,
    usageStartEntryIndex,
    bridge,
    backend,
    parkedTurnStore,
    actorId,
    safetyTimeoutMs,
    onEvent,
    onActiveTurnHandle,
  } = params;

  let fatalToolStop: { code: string; message: string; cancelled: boolean } | null = null;
  let stopRequested = false;
  let timedOut = false;
  let lastStreamedText = "";
  let activeSession: PiSessionAdapter | null = null;
  let parkedOutcome: {
    taskId: TaskId;
    questionId: string;
    question: string;
    waitMs: number;
    questionStatus?: string;
  } | null = null;

  const waitAbortController = new AbortController();

  const waitForSleepCommitThenAbortWait = (taskId: TaskId) => {
    void (async () => {
      const deadline = Date.now() + PARK_SLEEP_COMMIT_TIMEOUT_MS;
      while (Date.now() < deadline) {
        if (waitAbortController.signal.aborted) return;
        try {
          if (backend.isTaskSleeping && (await backend.isTaskSleeping(taskId))) {
            waitAbortController.abort();
            return;
          }
        } catch {
          // Retry until deadline.
        }
        await new Promise((resolve) => setTimeout(resolve, PARK_SLEEP_POLL_INTERVAL_MS));
      }
      if (!waitAbortController.signal.aborted) {
        waitAbortController.abort();
      }
    })();
  };

  const canPark = Boolean(parkedTurnStore && backend.signalTask && backend.getSession);

  const toolsExt: Extension<ToolRegistration> = buildPolynetToolsExtension({
    admitted: toolContext,
    bridge,
    onEvent,
    onFatalRunStop: (info) => {
      fatalToolStop = info;
      void activeSession?.abort().catch(() => undefined);
    },
    onApprovalExpired: (questionId) => {
      parkedTurnStore?.deleteByQuestionId(questionId);
    },
    onParkRequested: canPark
      ? async ({ taskId, park }) => {
          if (stopRequested || params.shouldAbortBeforeStart?.()) {
            fatalToolStop = {
              code: "runtime_run_cancelled",
              message: "Run was cancelled before parking for approval.",
              cancelled: true,
            };
            return { action: "abort_cancelled" };
          }
          const session = activeSession;
          if (!session) return { action: "continue_without_park" };
          const entries = await session.messages();
          const preParkUsage = extractTurnOutcomeFromEntries({
            entries,
            seededEntryCount: usageStartEntryIndex,
            fallbackModelId: admittedModelId,
            fallbackPartialText: lastStreamedText,
          });

          const parked = await bridge.parkTurn({
            run_id: runId,
            thread_id: threadId,
            thread_key: threadKey,
            community_id: communityId,
            question_id: park.question_id,
            funding_session: fundingSession,
            usage: {
              prompt_tokens: preParkUsage.promptTokens,
              completion_tokens: preParkUsage.completionTokens,
              usage_complete: preParkUsage.usageComplete,
              provider_requests:
                preParkUsage.providerRequests.length > 0
                  ? preParkUsage.providerRequests
                  : undefined,
            },
          });

          if (parked.status === "cancelled") {
            fatalToolStop = {
              code: "runtime_run_cancelled",
              message: "Run was cancelled before parking for approval.",
              cancelled: true,
            };
            return { action: "abort_cancelled" };
          }
          if (parked.status === "already_resumed") {
            return { action: "continue_without_park" };
          }

          parkedTurnStore?.save({
            question_id: park.question_id,
            run_id: runId,
            thread_id: threadId,
            thread_key: threadKey,
            community_id: communityId,
            community_conversation: communityConversation,
            actor_id: actorId ?? null,
            pi_session_id: session.id,
            pi_task_id: Number(taskId),
            operation_id: operationId,
            admitted_model_id: admittedModelId,
            max_output_tokens: maxOutputTokens,
            tools: toolContext.tools,
            budget: toolContext.budget ?? {
              maxToolSteps: 50,
              maxRepeatedIdenticalCalls: 2,
              maxConsecutiveFailures: 5,
              maxNoProgressSteps: 5,
            },
            entry_count_at_park: entries.length,
            created_at_ms: Date.now(),
          });

          parkedOutcome = {
            taskId,
            questionId: park.question_id,
            question: park.question,
            waitMs: park.wait_ms,
            questionStatus: parked.question_status,
          };

          waitForSleepCommitThenAbortWait(taskId);
          return { action: "park" };
        }
      : undefined,
  });

  backend.registry.install(toolsExt);

  let watch: ConversationWatch | null = null;
  let safetyTimer: ReturnType<typeof setTimeout> | null = null;

  try {
    const started = await params.prepareAndStartSession(toolsExt);
    if (!started.ok) {
      let settled: SettleTurnResponse | null = null;
      try {
        settled = await bridge.settleTurn({
          run_id: runId,
          thread_id: threadId,
          thread_key: threadKey,
          community_id: communityId,
          outcome: "failed",
          provider_started: started.providerStarted,
          requested_model_id: admittedModelId,
          assistant_text: "",
          reason: started.failureCode,
          error_code: started.failureCode,
          error_message: started.failureMessage,
          funding_session: fundingSession,
          usage: {
            prompt_tokens: 0,
            completion_tokens: 0,
            usage_complete: !started.providerStarted,
          },
        });
      } catch {
        settled = null;
      }
      onEvent?.({
        event: "error",
        data: { run_id: runId, code: started.failureCode, message: started.failureMessage },
      });
      return {
        ok: false,
        replay: false,
        runId,
        status: "error",
        content: "",
        settled,
        errorCode: started.failureCode,
        errorMessage: started.failureMessage,
      };
    }

    const session = started.session;
    activeSession = session;

    const handle: ActiveTurnHandle = {
      runId,
      piSessionId: session.id,
      async steer(text: string, steerOpId?: string) {
        const trimmed = String(text ?? "").trim();
        if (!trimmed) return;
        await session.steer(trimmed, steerOpId ? { operationId: steerOpId } : undefined);
      },
      async stop() {
        stopRequested = true;
        await session.abort();
      },
    };
    onActiveTurnHandle?.(handle);

    watch = await session.watch();
    watch.start(async (call) => {
      if (call.kind !== "value") return;
      const partial = extractLivePartialText(call.value.docs);
      if (partial && partial.length > lastStreamedText.length && partial.startsWith(lastStreamedText)) {
        const delta = partial.slice(lastStreamedText.length);
        lastStreamedText = partial;
        onEvent?.({
          event: "delta",
          data: {
            run_id: runId,
            delta,
            full_content: partial,
            stage: "streaming",
          },
        });
      } else if (partial && partial !== lastStreamedText && partial.length > 0) {
        const delta = partial.startsWith(lastStreamedText)
          ? partial.slice(lastStreamedText.length)
          : partial;
        lastStreamedText = partial;
        onEvent?.({
          event: "delta",
          data: {
            run_id: runId,
            delta,
            full_content: partial,
            stage: "streaming",
          },
        });
      }
    });

    let piResult: { status: "done" | "unanswered"; reason?: string; text?: string } | null = null;
    if (params.shouldAbortBeforeStart?.() || stopRequested) {
      stopRequested = true;
      await session.abort().catch(() => undefined);
      piResult = { status: "unanswered", reason: "aborted" };
    } else {
      safetyTimer = setTimeout(() => {
        timedOut = true;
        void session.abort().catch(() => undefined);
      }, safetyTimeoutMs);

      try {
        piResult = await started.startWait(waitAbortController.signal);
      } catch (waitError) {
        if (parkedOutcome !== null) {
          // Clean durable park: pi-durable has committed the ToolPark sleep to SQLite,
          // and Convex /park already settled the pre-park funding slice.
          if (safetyTimer) {
            clearTimeout(safetyTimer);
            safetyTimer = null;
          }
          await watch.stop().catch(() => undefined);
          watch = null;

          const parked = parkedOutcome as {
            taskId: TaskId;
            questionId: string;
            question: string;
            waitMs: number;
            questionStatus?: string;
          };
          onEvent?.({
            event: "parked",
            data: {
              run_id: runId,
              question_id: parked.questionId,
              question: parked.question,
              wait_ms: parked.waitMs,
            },
          });
          return {
            ok: true,
            replay: false,
            runId,
            status: "parked",
            content: "",
            settled: null,
            parkedQuestionId: parked.questionId,
            ...(isAnsweredQuestionStatus(parked.questionStatus)
              ? { autoResumeQuestionId: parked.questionId }
              : {}),
          };
        }
        throw waitError;
      }
    }

    if (safetyTimer) {
      clearTimeout(safetyTimer);
      safetyTimer = null;
    }
    await watch.stop().catch(() => undefined);
    watch = null;

    const entries = await session.messages();
    const extracted = extractTurnOutcomeFromEntries({
      entries,
      seededEntryCount: usageStartEntryIndex,
      fallbackModelId: admittedModelId,
      fallbackPartialText: lastStreamedText,
    });

    if (extracted.assistantText && extracted.assistantText !== lastStreamedText) {
      const delta = extracted.assistantText.startsWith(lastStreamedText)
        ? extracted.assistantText.slice(lastStreamedText.length)
        : extracted.assistantText;
      if (delta) {
        lastStreamedText = extracted.assistantText;
        onEvent?.({
          event: "delta",
          data: {
            run_id: runId,
            delta,
            full_content: extracted.assistantText,
            stage: "streaming",
          },
        });
      }
    }

    const fatal = fatalToolStop as { code: string; message: string; cancelled: boolean } | null;
    const isCancelled =
      stopRequested ||
      fatal?.cancelled === true ||
      (piResult?.status === "unanswered" && piResult.reason === "aborted" && !timedOut && !fatal);
    const isCompleted = piResult?.status === "done" && !isCancelled && !timedOut && !fatal;

    const outcome: "completed" | "cancelled" | "failed" = isCompleted
      ? "completed"
      : isCancelled
        ? "cancelled"
        : "failed";

    const errorCode =
      outcome === "completed"
        ? undefined
        : timedOut
          ? "turn_safety_timeout"
          : fatal?.code ??
            (outcome === "cancelled"
              ? "user_cancelled"
              : piResult?.reason ?? "provider_error");
    const errorMessage =
      outcome === "completed"
        ? undefined
        : timedOut
          ? "Turn exceeded the Durable Object safety deadline."
          : fatal?.message ??
            (outcome === "cancelled"
              ? "Run cancelled by user."
              : `Agent run ended without an answer (${piResult?.reason ?? "error"}).`);

    const settled = await bridge.settleTurn({
      run_id: runId,
      thread_id: threadId,
      thread_key: threadKey,
      community_id: communityId,
      outcome,
      provider_started: true,
      requested_model_id: admittedModelId,
      assistant_text: extracted.assistantText,
      reason: outcome === "completed" ? "completed" : errorCode,
      error_code: errorCode,
      error_message: errorMessage,
      funding_session: fundingSession,
      usage: {
        prompt_tokens: extracted.promptTokens,
        completion_tokens: extracted.completionTokens,
        usage_complete: outcome === "completed" ? extracted.usageComplete : false,
        provider_requests:
          extracted.providerRequests.length > 0 ? extracted.providerRequests : undefined,
      },
    });

    const finalStatus: "ok" | "cancelled" | "error" =
      settled.status === "ok"
        ? "ok"
        : settled.status === "cancelled"
          ? "cancelled"
          : "error";

    if (finalStatus === "ok" || finalStatus === "cancelled") {
      onEvent?.({
        event: "done",
        data: {
          run_id: runId,
          content: extracted.assistantText,
          full_content: extracted.assistantText,
          status: finalStatus,
          replay: false,
          engine_id: "cloudflare_pi_do",
          assistant_message_id: settled.assistant_message_id,
          assistant_message_key: settled.assistant_message_key,
          assistant_message_seq: settled.assistant_message_seq,
          prompt_tokens: extracted.promptTokens,
          completion_tokens: extracted.completionTokens,
        },
      });
    } else {
      onEvent?.({
        event: "error",
        data: {
          run_id: runId,
          code: errorCode ?? "provider_error",
          message: errorMessage ?? "The community agent could not complete this turn.",
        },
      });
    }

    return {
      ok: finalStatus === "ok",
      replay: false,
      runId,
      status: finalStatus,
      content: extracted.assistantText,
      settled,
      ...(errorCode ? { errorCode } : {}),
      ...(errorMessage ? { errorMessage } : {}),
    };
  } catch (error) {
    if (safetyTimer) clearTimeout(safetyTimer);
    if (watch) await watch.stop().catch(() => undefined);

    const code = error instanceof ConvexBridgeError ? error.code : "do_turn_runtime_error";
    const message = error instanceof Error ? error.message : "Durable Object turn execution failed.";

    let settled: SettleTurnResponse | null = null;
    try {
      settled = await bridge.settleTurn({
        run_id: runId,
        thread_id: threadId,
        thread_key: threadKey,
        community_id: communityId,
        outcome: stopRequested ? "cancelled" : "failed",
        provider_started: true,
        requested_model_id: admittedModelId,
        assistant_text: lastStreamedText,
        reason: code,
        error_code: code,
        error_message: message,
        funding_session: fundingSession,
        usage: {
          prompt_tokens: 0,
          completion_tokens: 0,
          usage_complete: false,
        },
      });
    } catch {
      // Best effort: Convex receipt leaseExpiresAt settles as indeterminate if unreachable.
    }

    onEvent?.({
      event: "error",
      data: { run_id: runId, code, message },
    });

    return {
      ok: false,
      replay: false,
      runId,
      status: stopRequested ? "cancelled" : "error",
      content: lastStreamedText,
      settled,
      errorCode: code,
      errorMessage: message,
    };
  } finally {
    if (safetyTimer) clearTimeout(safetyTimer);
    if (watch) await watch.stop().catch(() => undefined);
    onActiveTurnHandle?.(null);
  }
}

export async function executeAdmittedTurn(
  options: ExecuteAdmittedTurnOptions,
): Promise<ExecuteAdmittedTurnResult> {
  const { admitRequest, bridge, backend, createModelsForTurn, onEvent, onActiveTurn } = options;
  const safetyTimeoutMs = Math.max(
    1_000,
    Math.floor(options.safetyTimeoutMs ?? DEFAULT_TURN_SAFETY_TIMEOUT_MS),
  );

  let admitted: AdmitTurnResponse;
  try {
    admitted = options.preAdmitted ?? (await bridge.admitTurn(admitRequest));
  } catch (error) {
    const code = error instanceof ConvexBridgeError ? error.code : "admit_failed";
    const status = error instanceof ConvexBridgeError ? error.status : 500;
    const message = error instanceof Error ? error.message : "Failed to admit turn.";
    onEvent?.({
      event: "error",
      data: { run_id: admitRequest.idempotency_key ?? null, code, message, status },
    });
    return {
      ok: false,
      replay: false,
      runId: admitRequest.idempotency_key ?? "",
      status: "error",
      content: "",
      settled: null,
      errorCode: code,
      errorMessage: message,
    };
  }

  // Idempotent completed replay: emit replay events without calling OpenAI or /settle.
  if (admitted.replay) {
    onEvent?.({
      event: "start",
      data: {
        run_id: admitted.run_id,
        thread_id: admitted.thread_id,
        thread_key: admitted.thread_key,
        community_id: admitted.community_id,
        model_id: "",
        engine_id: "cloudflare_pi_do",
        stage: "start",
        user_message_id: admitted.userMessageId ?? null,
        user_message_key: admitted.userMessageKey ?? null,
        user_message_seq: admitted.userMessageSeq ?? null,
      },
    });
    if (admitted.content) {
      onEvent?.({
        event: "delta",
        data: {
          run_id: admitted.run_id,
          delta: admitted.content,
          full_content: admitted.content,
          stage: "streaming",
        },
      });
    }
    onEvent?.({
      event: "done",
      data: {
        run_id: admitted.run_id,
        content: admitted.content,
        full_content: admitted.content,
        status: "ok",
        replay: true,
        engine_id: "cloudflare_pi_do",
        assistant_message_id: admitted.assistantMessageId ?? null,
        assistant_message_key: admitted.assistantMessageKey ?? null,
        assistant_message_seq: admitted.assistantMessageSeq ?? null,
        prompt_tokens: null,
        completion_tokens: null,
      },
    });
    return {
      ok: true,
      replay: true,
      runId: admitted.run_id,
      status: "ok",
      content: admitted.content,
      settled: null,
    };
  }

  // Early Stop arrived while awaiting /admit: settle cancelled immediately with zero model calls.
  if (options.shouldAbortBeforeStart?.()) {
    let settled: SettleTurnResponse | null = null;
    try {
      settled = await bridge.settleTurn({
        run_id: admitted.run_id,
        thread_id: admitted.thread_id,
        thread_key: admitted.thread_key,
        community_id: admitted.community_id,
        outcome: "cancelled",
        provider_started: false,
        requested_model_id: admitted.admitted_model_id,
        assistant_text: "",
        reason: "user_cancelled",
        error_code: "user_cancelled",
        error_message: "Run cancelled by user before model execution.",
        funding_session: admitted.funding_session,
        usage: {
          prompt_tokens: 0,
          completion_tokens: 0,
          usage_complete: true,
        },
      });
    } catch {
      settled = null;
    }
    onEvent?.({
      event: "done",
      data: {
        run_id: admitted.run_id,
        content: "",
        full_content: "",
        status: "cancelled",
        replay: false,
        engine_id: "cloudflare_pi_do",
        assistant_message_id: settled?.assistant_message_id ?? null,
        assistant_message_key: settled?.assistant_message_key ?? null,
        assistant_message_seq: settled?.assistant_message_seq ?? null,
        prompt_tokens: 0,
        completion_tokens: 0,
      },
    });
    return {
      ok: false,
      replay: false,
      runId: admitted.run_id,
      status: "cancelled",
      content: "",
      settled,
      errorCode: "user_cancelled",
      errorMessage: "Run cancelled by user before model execution.",
    };
  }

  await options.onAdmittedLiveTurn?.(admitted);
  backend.setModelsForTurn(createModelsForTurn(admitted));

  const { systemInstructions, priorHistory, latestUserInput } = await splitAdmittedTranscript(
    admitted.messages,
  );
  const seededEntryCount = priorHistory.length;

  onEvent?.({
    event: "start",
    data: {
      run_id: admitted.run_id,
      thread_id: admitted.thread_id,
      thread_key: admitted.thread_key,
      community_id: admitted.community_id,
      model_id: admitted.admitted_model_id,
      engine_id: "cloudflare_pi_do",
      stage: "start",
      user_message_id: admitted.user_message_id,
      user_message_key: admitted.user_message_key,
      user_message_seq: admitted.user_message_seq,
    },
  });

  return await runPiExecutionWindow({
    runId: admitted.run_id,
    threadId: admitted.thread_id,
    threadKey: admitted.thread_key,
    communityId: admitted.community_id,
    communityConversation: admitted.community_conversation,
    admittedModelId: admitted.admitted_model_id,
    maxOutputTokens: admitted.max_output_tokens,
    fundingSession: admitted.funding_session,
    toolContext: admitted,
    operationId: admitted.run_id,
    usageStartEntryIndex: seededEntryCount,
    bridge,
    backend,
    parkedTurnStore: options.parkedTurnStore,
    actorId: options.actorId,
    safetyTimeoutMs,
    onEvent,
    onActiveTurnHandle: (handle) => onActiveTurn?.(handle, handle ? admitted : null),
    shouldAbortBeforeStart: options.shouldAbortBeforeStart,
    prepareAndStartSession: async (toolsExt) => {
      const session = await backend.createSession({
        agent: {
          model: {
            provider: resolveProviderForModelId(admitted.admitted_model_id),
            modelId: stripProviderPrefix(admitted.admitted_model_id),
          },
          thinkingLevel: "medium",
          instructions: systemInstructions || undefined,
          extensions: [toolsExt],
          maxTurns: Math.max(1, Math.floor(admitted.budget?.maxToolSteps || 50)),
        },
        init:
          priorHistory.length > 0
            ? async (tx, conversationId) => {
                await seedAdmittedHistory(
                  tx,
                  conversationId,
                  priorHistory,
                  admitted.admitted_model_id,
                );
              }
            : undefined,
      });
      return {
        ok: true,
        session,
        startWait: async (waitSignal) => {
          const receipt = await session.submit(latestUserInput, { operationId: admitted.run_id });
          return await session.wait(receipt.operationId, waitSignal);
        },
      };
    },
  });
}

export async function executeResumedTurn(
  options: ExecuteResumedTurnOptions,
): Promise<ExecuteAdmittedTurnResult> {
  const { parkedRow, resumed, bridge, backend, createModelsForResume, onEvent, onActiveTurn } =
    options;
  const safetyTimeoutMs = Math.max(
    1_000,
    Math.floor(options.safetyTimeoutMs ?? DEFAULT_TURN_SAFETY_TIMEOUT_MS),
  );

  const allowedSet = new Set(resumed.allowed_tool_names);
  const filteredTools = parkedRow.tools.filter((tool) => allowedSet.has(tool.name));
  const effectiveMaxOutputTokens = Math.max(
    256,
    parkedRow.max_output_tokens || resumed.max_output_tokens || 2048,
  );

  backend.setModelsForTurn(
    createModelsForResume({
      admittedModelId: resumed.admitted_model_id,
      maxOutputTokens: effectiveMaxOutputTokens,
    }),
  );

  onEvent?.({
    event: "start",
    data: {
      run_id: parkedRow.run_id,
      thread_id: parkedRow.thread_id,
      thread_key: parkedRow.thread_key,
      community_id: parkedRow.community_id,
      model_id: resumed.admitted_model_id,
      engine_id: "cloudflare_pi_do",
      stage: "start",
      user_message_id: null,
      user_message_key: null,
      user_message_seq: null,
    },
  });

  return await runPiExecutionWindow({
    runId: parkedRow.run_id,
    threadId: parkedRow.thread_id,
    threadKey: parkedRow.thread_key,
    communityId: parkedRow.community_id,
    communityConversation: parkedRow.community_conversation,
    admittedModelId: resumed.admitted_model_id,
    maxOutputTokens: effectiveMaxOutputTokens,
    fundingSession: resumed.funding_session,
    toolContext: {
      run_id: parkedRow.run_id,
      thread_id: parkedRow.thread_id,
      thread_key: parkedRow.thread_key,
      community_id: parkedRow.community_id,
      community_conversation: parkedRow.community_conversation,
      tools: filteredTools,
      budget: resumed.budget ?? parkedRow.budget,
    },
    operationId: parkedRow.operation_id,
    usageStartEntryIndex: parkedRow.entry_count_at_park,
    bridge,
    backend,
    parkedTurnStore: options.parkedTurnStore,
    actorId: options.actorId ?? parkedRow.actor_id,
    safetyTimeoutMs,
    onEvent,
    onActiveTurnHandle: onActiveTurn,
    shouldAbortBeforeStart: options.shouldAbortBeforeStart,
    prepareAndStartSession: async () => {
      if (!backend.getSession || !backend.signalTask) {
        return {
          ok: false,
          failureCode: "resume_backend_unsupported",
          failureMessage: "Pi backend does not support resuming parked tasks.",
          providerStarted: false,
        };
      }
      const session = backend.getSession(parkedRow.pi_session_id);
      return {
        ok: true,
        session,
        startWait: async (waitSignal) => {
          const sigResult = await backend.signalTask!(
            parkedRow.pi_task_id as TaskId,
            ApprovalDecisionSignal,
            parkedRow.question_id,
            resumed.decision,
          );
          options.parkedTurnStore?.deleteByQuestionId(parkedRow.question_id);
          if (sigResult !== "delivered" && sigResult !== "duplicate") {
            return {
              status: "unanswered",
              reason: `approval_signal_${sigResult}`,
            };
          }
          return await session.wait(parkedRow.operation_id, waitSignal);
        },
      };
    },
  });
}
