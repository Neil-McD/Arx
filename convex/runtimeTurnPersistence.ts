import { api, internal } from "./_generated/api";
import {
  extractInferenceSourceFromContentJson,
  extractTextFromContentJson,
} from "./httpRuntimeSupport";
import {
  normalizePersistedId,
  normalizePersistedSeq,
} from "./httpRuntimeTurnState";

export type RuntimeRunStatus = "running" | "waiting_approval" | "ok" | "error" | "cancelled";

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function isPartialAssistantContentJson(value: unknown): boolean {
  const record = asRecord(value);
  if (!record) return false;
  const meta = asRecord(record.meta);
  const partialRun = asRecord(meta?.partial_run);
  return partialRun?.incomplete === true;
}

export async function ensureRuntimeRunStarted(args: {
  ctx: any;
  ownerId: any;
  threadId: string;
  runStartArgs: Record<string, unknown>;
  fail: (status: number, payload: Record<string, unknown>) => Response;
}): Promise<
  | { ok: true; runStatus: RuntimeRunStatus }
  | { ok: false; response: Response }
> {
  const { ctx, runStartArgs, fail } = args;
  try {
    const run = (await ctx.runMutation(
      (internal as any).threads.ensureCloudRuntimeRunStarted as any,
      runStartArgs,
    )) as { status?: unknown } | null;
    const runStatus = String(run?.status ?? "").trim();
    if (runStatus === "waiting_approval") {
      return {
        ok: false,
        response: fail(409, {
          ok: false,
          code: "thread_run_in_progress",
          error: "thread_run_in_progress",
          message:
            "This thread already has a turn waiting for approval. Respond to it before sending another.",
          run_id: String(runStartArgs.runId ?? ""),
        }),
      };
    }
    if (
      runStatus !== "running" &&
      runStatus !== "ok" &&
      runStatus !== "error" &&
      runStatus !== "cancelled"
    ) {
      throw new Error("runtime_run_status_invalid");
    }
    return { ok: true, runStatus };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message === "thread_run_in_progress" || message.includes("thread_run_in_progress")) {
      return {
        ok: false,
        response: fail(409, {
          ok: false,
          code: "thread_run_in_progress",
          error: "thread_run_in_progress",
          message:
            "This thread already has a turn in progress. Wait for it to finish before sending another.",
          run_id: String(runStartArgs.runId ?? ""),
        }),
      };
    }
    throw error;
  }
}

export async function lookupExistingRuntimeReplay(args: {
  ctx: any;
  ownerId: any;
  threadId: string;
  assistantMessageKeyForRun: string;
  userMessageKeyForRun: string;
  inferenceSource: "free" | "platform" | "user_key" | "chatgpt";
}) {
  const { ctx, ownerId, threadId, assistantMessageKeyForRun, userMessageKeyForRun, inferenceSource } = args;
  const existingAssistant = (await ctx.runQuery(
    internal.threads.getCloudThreadMessageByOwnerMessageKey as any,
    {
      ownerId,
      threadId,
      messageKey: assistantMessageKeyForRun,
    },
  )) as {
    _id?: unknown;
    messageKey?: unknown;
    seq?: unknown;
    contentJson?: unknown;
  } | null;
  if (!existingAssistant) return null;
  if (isPartialAssistantContentJson(existingAssistant.contentJson)) return null;
  const existingUser = (await ctx.runQuery(
    internal.threads.getCloudThreadMessageByOwnerMessageKey as any,
    {
      ownerId,
      threadId,
      messageKey: userMessageKeyForRun,
    },
  )) as { _id?: unknown; messageKey?: unknown; seq?: unknown } | null;
  return {
    content: extractTextFromContentJson(existingAssistant.contentJson),
    promptTokens: null,
    completionTokens: null,
    resolvedInferenceSource: extractInferenceSourceFromContentJson(
      existingAssistant.contentJson,
      inferenceSource,
    ),
    userMessageId: normalizePersistedId(existingUser?._id),
    userMessageKey: normalizePersistedId(existingUser?.messageKey),
    userMessageSeq: normalizePersistedSeq(existingUser?.seq),
    assistantMessageId: normalizePersistedId(existingAssistant?._id),
    assistantMessageKey: normalizePersistedId(existingAssistant?.messageKey),
    assistantMessageSeq: normalizePersistedSeq(existingAssistant?.seq),
  };
}

export async function resolveRuntimeRunContinuation(args: {
  runStatus: RuntimeRunStatus;
  ctx: any;
  ownerId: any;
  threadId: string;
  assistantMessageKeyForRun: string;
  userMessageKeyForRun: string;
  inferenceSource: "free" | "platform" | "user_key" | "chatgpt";
  replayVisibleMessages: boolean;
}) {
  if (args.runStatus === "running") return { kind: "active" as const };
  if (args.replayVisibleMessages) {
    const replay = await lookupExistingRuntimeReplay(args);
    if (replay) return { kind: "replay" as const, replay };
  }
  return {
    kind: "not_resumable" as const,
    runStatus: args.runStatus,
  };
}

export async function persistRuntimeUserMessage(args: {
  ctx: any;
  ownerId: any;
  threadId: string;
  messageKey: string;
  requestedModelId: string;
  runId: string;
  latestUserText: string;
}) {
  const persistedUser = (await args.ctx.runMutation(
    api.threads.addCloudThreadMessage as any,
    {
      ownerId: args.ownerId,
      threadId: args.threadId,
      messageKey: args.messageKey,
      role: "user",
      contentJson: { text: args.latestUserText },
      engineId: "cloudflare_pi_do",
      modelId: args.requestedModelId,
      runId: args.runId,
      nowMs: Date.now(),
    },
  )) as { _id?: unknown; messageKey?: unknown; seq?: unknown } | null;
  return {
    userMessageId: String(persistedUser?._id ?? "").trim() || null,
    userMessageKey: String(persistedUser?.messageKey ?? "").trim() || null,
    userMessageSeq: Number.isFinite(Number(persistedUser?.seq))
      ? Math.max(0, Math.floor(Number(persistedUser?.seq)))
      : null,
  };
}
