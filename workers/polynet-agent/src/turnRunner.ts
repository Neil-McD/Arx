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
  ToolRegistration,
  UserInput,
} from "@earendil-works/pi-durable";
import type { Models } from "@earendil-works/pi-ai/models";
import { ConvexBridgeError, type ConvexBridgeClient } from "./bridgeClient";
import {
  buildPolynetToolsExtension,
  extractLivePartialText,
  extractTurnOutcomeFromEntries,
  seedAdmittedHistory,
  splitAdmittedTranscript,
  type AdmittedLiveTurn,
} from "./piAdapter";
import type {
  AdmitTurnRequest,
  AdmitTurnResponse,
  AgentStreamEvent,
  SettleTurnResponse,
} from "./types";

export const DEFAULT_TURN_SAFETY_TIMEOUT_MS = 8.5 * 60_000; // 8m30s, safely inside Convex's 10m funding lease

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
  wait(operationId: string): Promise<{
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
}

export interface ExecuteAdmittedTurnOptions {
  admitRequest: AdmitTurnRequest;
  preAdmitted?: AdmitTurnResponse;
  bridge: ConvexBridgeClient;
  backend: PiBackendAdapter;
  createModelsForTurn: (admitted: AdmittedLiveTurn) => Models;
  onEvent?: (event: AgentStreamEvent) => void;
  onActiveTurn?: (handle: ActiveTurnHandle | null, admitted: AdmittedLiveTurn | null) => void;
  shouldAbortBeforeStart?: () => boolean;
  safetyTimeoutMs?: number;
}

export interface ExecuteAdmittedTurnResult {
  ok: boolean;
  replay: boolean;
  runId: string;
  status: "ok" | "cancelled" | "error";
  content: string;
  settled: SettleTurnResponse | null;
  errorCode?: string;
  errorMessage?: string;
}

export async function executeAdmittedTurn(
  options: ExecuteAdmittedTurnOptions,
): Promise<ExecuteAdmittedTurnResult> {
  const { admitRequest, bridge, backend, createModelsForTurn, onEvent, onActiveTurn } = options;
  const safetyTimeoutMs = Math.max(1_000, Math.floor(options.safetyTimeoutMs ?? DEFAULT_TURN_SAFETY_TIMEOUT_MS));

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

  // Live admitted turn: configure models + Convex tool bridge extension.
  let fatalToolStop: { code: string; message: string; cancelled: boolean } | null = null;
  let stopRequested = false;
  let timedOut = false;
  let lastStreamedText = "";
  let activeSession: PiSessionAdapter | null = null;

  const toolsExt: Extension<ToolRegistration> = buildPolynetToolsExtension({
    admitted,
    bridge,
    onEvent,
    onFatalRunStop: (info) => {
      fatalToolStop = info;
      void activeSession?.abort().catch(() => undefined);
    },
  });

  backend.setModelsForTurn(createModelsForTurn(admitted));
  backend.registry.install(toolsExt);

  const { systemInstructions, priorHistory, latestUserInput } = splitAdmittedTranscript(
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

  let watch: ConversationWatch | null = null;
  let safetyTimer: ReturnType<typeof setTimeout> | null = null;

  try {
    const session = await backend.createSession({
      agent: {
        model: { provider: "openai", modelId: admitted.admitted_model_id },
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
    activeSession = session;

    const handle: ActiveTurnHandle = {
      runId: admitted.run_id,
      piSessionId: session.id,
      async steer(text: string, operationId?: string) {
        const trimmed = String(text ?? "").trim();
        if (!trimmed) return;
        await session.steer(trimmed, operationId ? { operationId } : undefined);
      },
      async stop() {
        stopRequested = true;
        await session.abort();
      },
    };
    onActiveTurn?.(handle, admitted);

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
            run_id: admitted.run_id,
            delta,
            full_content: partial,
            stage: "streaming",
          },
        });
      } else if (partial && partial !== lastStreamedText && partial.length > 0) {
        // New generation step after a tool call: emit delta cleanly.
        const delta = partial.startsWith(lastStreamedText)
          ? partial.slice(lastStreamedText.length)
          : partial;
        lastStreamedText = partial;
        onEvent?.({
          event: "delta",
          data: {
            run_id: admitted.run_id,
            delta,
            full_content: partial,
            stage: "streaming",
          },
        });
      }
    });

    let piResult: { status: "done" | "unanswered"; reason?: string; text?: string };
    if (options.shouldAbortBeforeStart?.() || stopRequested) {
      stopRequested = true;
      piResult = { status: "unanswered", reason: "aborted" };
    } else {
      safetyTimer = setTimeout(() => {
        timedOut = true;
        void session.abort().catch(() => undefined);
      }, safetyTimeoutMs);

      const receipt = await session.submit(latestUserInput, { operationId: admitted.run_id });
      piResult = await session.wait(receipt.operationId);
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
      seededEntryCount,
      fallbackModelId: admitted.admitted_model_id,
      fallbackPartialText: lastStreamedText,
    });

    // If Pi produced final text that wasn't already streamed via pi.live throttle, flush it now.
    if (extracted.assistantText && extracted.assistantText !== lastStreamedText) {
      const delta = extracted.assistantText.startsWith(lastStreamedText)
        ? extracted.assistantText.slice(lastStreamedText.length)
        : extracted.assistantText;
      if (delta) {
        lastStreamedText = extracted.assistantText;
        onEvent?.({
          event: "delta",
          data: {
            run_id: admitted.run_id,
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
      (piResult.status === "unanswered" && piResult.reason === "aborted" && !timedOut && !fatal);
    const isCompleted = piResult.status === "done" && !isCancelled && !timedOut && !fatal;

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
              : piResult.reason ?? "provider_error");
    const errorMessage =
      outcome === "completed"
        ? undefined
        : timedOut
          ? "Turn exceeded the Durable Object safety deadline."
          : fatal?.message ??
            (outcome === "cancelled"
              ? "Run cancelled by user."
              : `Agent run ended without an answer (${piResult.reason ?? "error"}).`);

    const settled = await bridge.settleTurn({
      run_id: admitted.run_id,
      thread_id: admitted.thread_id,
      thread_key: admitted.thread_key,
      community_id: admitted.community_id,
      outcome,
      provider_started: true,
      requested_model_id: admitted.admitted_model_id,
      assistant_text: extracted.assistantText,
      reason: outcome === "completed" ? "completed" : errorCode,
      error_code: errorCode,
      error_message: errorMessage,
      funding_session: admitted.funding_session,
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
          run_id: admitted.run_id,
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
          run_id: admitted.run_id,
          code: errorCode ?? "provider_error",
          message: errorMessage ?? "The community agent could not complete this turn.",
        },
      });
    }

    return {
      ok: finalStatus === "ok",
      replay: false,
      runId: admitted.run_id,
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
        run_id: admitted.run_id,
        thread_id: admitted.thread_id,
        thread_key: admitted.thread_key,
        community_id: admitted.community_id,
        outcome: stopRequested ? "cancelled" : "failed",
        provider_started: true,
        requested_model_id: admitted.admitted_model_id,
        assistant_text: lastStreamedText,
        reason: code,
        error_code: code,
        error_message: message,
        funding_session: admitted.funding_session,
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
      data: { run_id: admitted.run_id, code, message },
    });

    return {
      ok: false,
      replay: false,
      runId: admitted.run_id,
      status: stopRequested ? "cancelled" : "error",
      content: lastStreamedText,
      settled,
      errorCode: code,
      errorMessage: message,
    };
  } finally {
    if (safetyTimer) clearTimeout(safetyTimer);
    if (watch) await watch.stop().catch(() => undefined);
    onActiveTurn?.(null, null);
  }
}
