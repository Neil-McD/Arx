// Adapter between Convex's admitted DO execution packet (/runtime/agent_do/admit)
// and @earendil-works/pi-durable + @earendil-works/pi-ai (OpenAI Responses API).
import {
  AssistantEntry,
  LiveDoc,
  UserEntry,
  defineExtension,
  defineTool,
  type ConversationId,
  type EntryRecord,
  type Extension,
  type LiveState,
  type TaskId,
  type ToolExecutionResult,
  type ToolPark,
  type ToolRegistration,
  type Tx,
  type UserInput,
} from "@earendil-works/pi-durable";
import {
  stream as streamOpenAIResponses,
  streamSimple as streamSimpleOpenAIResponses,
} from "@earendil-works/pi-ai/api/openai-responses";
import { META_MODELS } from "@earendil-works/pi-ai/providers/meta.models";
import { createModels, createProvider, type Models } from "@earendil-works/pi-ai/models";
import type {
  AssistantMessage,
  ImageContent,
  Model,
  TextContent,
  UserMessage,
} from "@earendil-works/pi-ai";
import {
  ApprovalDecisionSignal,
  type ApprovalParkCheckpoint,
} from "./approvalSignal";
import { ConvexBridgeError, type ConvexBridgeClient } from "./bridgeClient";
import type {
  AdmitTurnResponse,
  AgentStreamEvent,
  ApprovalParkDescriptor,
  NativeToolAwareMessage,
  NativeToolInputContentPart,
  ProviderRequestUsagePayload,
  ResponsesApiFunctionTool,
  TurnBudgetPayload,
} from "./types";

export const POLYNET_TOOLS_EXTENSION_NAME = "polynet.tools";

export type AdmittedLiveTurn = Extract<AdmitTurnResponse, { replay: false }>;

export type AgentProviderId = "openai" | "meta";

export function resolveProviderForModelId(modelId: string | null | undefined): AgentProviderId {
  const normalized = String(modelId ?? "").trim().toLowerCase();
  if (normalized.startsWith("meta/") || normalized.startsWith("muse-")) {
    return "meta";
  }
  return "openai";
}

export function stripProviderPrefix(modelId: string | null | undefined): string {
  const trimmed = String(modelId ?? "").trim();
  const slash = trimmed.indexOf("/");
  if (slash <= 0) return trimmed;
  const prefix = trimmed.slice(0, slash).toLowerCase();
  if (prefix === "meta" || prefix === "openai") {
    return trimmed.slice(slash + 1).trim();
  }
  return trimmed;
}

export interface BuildProviderModelsOptions {
  openAiApiKey?: string;
  openAiBaseUrl?: string;
  metaApiKey?: string;
  metaBaseUrl?: string;
  admittedModelId: string;
  maxOutputTokens?: number;
}

export function buildProviderModels(options: BuildProviderModelsOptions): Models {
  const provider = resolveProviderForModelId(options.admittedModelId);
  const rawModelId = stripProviderPrefix(options.admittedModelId) || "gpt-5.4";
  const maxTokens = Math.max(256, Math.min(32_768, Math.floor(options.maxOutputTokens ?? 4096)));

  if (provider === "meta") {
    const apiKey = String(options.metaApiKey ?? "").trim();
    if (!apiKey) {
      throw new Error("meta_api_key_missing");
    }
    const baseUrl = String(options.metaBaseUrl ?? "").trim() || "https://api.meta.ai/v1";
    const catalogModel = (META_MODELS as Record<string, Model<"openai-responses"> | undefined>)[rawModelId];
    const metaModel: Model<"openai-responses"> = catalogModel
      ? {
          ...catalogModel,
          baseUrl,
          maxTokens: Math.min(catalogModel.maxTokens, maxTokens),
        }
      : {
          id: rawModelId,
          name: rawModelId,
          api: "openai-responses",
          provider: "meta",
          baseUrl,
          reasoning: true,
          input: ["text", "image"],
          cost: { input: 0.07, output: 0.35, cacheRead: 0.002, cacheWrite: 0 },
          contextWindow: 1_048_576,
          maxTokens,
        };

    const models = createModels({
      authContext: {
        env: async (name) => (name === "META_API_KEY" && apiKey ? apiKey : undefined),
        fileExists: async () => false,
      },
    });

    models.setProvider(
      createProvider({
        id: "meta",
        name: "Meta",
        baseUrl,
        auth: {
          apiKey: {
            name: "Meta Model API key",
            resolve: async () => ({ auth: { apiKey }, source: "env" }),
          },
        },
        models: [metaModel],
        api: {
          stream: streamOpenAIResponses,
          streamSimple: streamSimpleOpenAIResponses,
        },
      }),
    );

    return models;
  }

  return buildOpenAIModels({
    apiKey: String(options.openAiApiKey ?? ""),
    baseUrl: options.openAiBaseUrl,
    admittedModelId: rawModelId,
    maxOutputTokens: maxTokens,
  });
}

export interface BuildOpenAIModelsOptions {
  apiKey: string;
  baseUrl?: string;
  admittedModelId: string;
  maxOutputTokens?: number;
}

export function buildOpenAIModels(options: BuildOpenAIModelsOptions): Models {
  const apiKey = String(options.apiKey ?? "").trim();
  const baseUrl = String(options.baseUrl ?? "").trim() || "https://api.openai.com/v1";
  const admittedModelId = String(options.admittedModelId ?? "").trim() || "gpt-5.4";
  const maxTokens = Math.max(256, Math.min(32_768, Math.floor(options.maxOutputTokens ?? 4096)));

  const dynamicModel: Model<"openai-responses"> = {
    id: admittedModelId,
    name: admittedModelId,
    api: "openai-responses",
    provider: "openai",
    baseUrl,
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 400_000,
    maxTokens,
  };

  const models = createModels({
    authContext: {
      env: async (name) => (name === "OPENAI_API_KEY" && apiKey ? apiKey : undefined),
      fileExists: async () => false,
    },
  });

  models.setProvider(
    createProvider({
      id: "openai",
      name: "OpenAI",
      baseUrl,
      auth: {
        apiKey: {
          name: "OpenAI API key",
          resolve: async () => (apiKey ? { auth: { apiKey }, source: "env" } : undefined),
        },
      },
      models: [dynamicModel],
      api: {
        stream: streamOpenAIResponses,
        streamSimple: streamSimpleOpenAIResponses,
      },
    }),
  );

  return models;
}

const MAX_INLINE_IMAGE_BYTES = 10 * 1024 * 1024;
const IMAGE_FETCH_TIMEOUT_MS = 8_000;

function extractPartImageUrl(part: NativeToolInputContentPart): string | null {
  const raw =
    typeof part.imageUrl === "string"
      ? part.imageUrl
      : typeof part.image_url === "string"
        ? part.image_url
        : "";
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function isAllowedRasterImageMime(mime: string): boolean {
  const normalized = mime.split(";")[0]?.trim().toLowerCase() ?? "";
  return normalized.startsWith("image/") && normalized !== "image/svg+xml";
}

function isSafeRemoteImageUrl(rawUrl: string): URL | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:") return null;
  const host = parsed.hostname.toLowerCase();
  if (
    !host ||
    host === "localhost" ||
    host === "0.0.0.0" ||
    host === "::1" ||
    host === "[::1]" ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    /^127\./.test(host) ||
    /^10\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^169\.254\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host)
  ) {
    return null;
  }
  return parsed;
}

function uint8ArrayToBase64(bytes: Uint8Array): string {
  const CHUNK_SIZE = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += CHUNK_SIZE) {
    const slice = bytes.subarray(i, Math.min(i + CHUNK_SIZE, bytes.length));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

async function readBoundedResponseBytes(
  response: Response,
  maxBytes: number,
): Promise<Uint8Array | null> {
  const contentLengthHeader = response.headers.get("content-length");
  if (contentLengthHeader) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      return null;
    }
  }
  if (!response.body) {
    const buffer = await response.arrayBuffer();
    return buffer.byteLength <= maxBytes ? new Uint8Array(buffer) : null;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

async function resolveImageContentPart(rawUrl: string): Promise<ImageContent | null> {
  const dataUrlMatch = /^data:([^;]+);base64,(.+)$/.exec(rawUrl);
  if (dataUrlMatch) {
    const mimeType = dataUrlMatch[1].trim().toLowerCase();
    if (!isAllowedRasterImageMime(mimeType)) return null;
    return {
      type: "image",
      mimeType,
      data: dataUrlMatch[2],
    };
  }

  const safeUrl = isSafeRemoteImageUrl(rawUrl);
  if (!safeUrl) return null;

  try {
    const response = await fetch(safeUrl.toString(), {
      method: "GET",
      redirect: "follow",
      signal: AbortSignal.timeout(IMAGE_FETCH_TIMEOUT_MS),
    });
    if (!response.ok) return null;
    if (response.url && !isSafeRemoteImageUrl(response.url)) return null;
    const rawMime = response.headers.get("content-type") ?? "";
    const mimeType = rawMime.split(";")[0]?.trim().toLowerCase() ?? "";
    if (!isAllowedRasterImageMime(mimeType)) return null;
    const bytes = await readBoundedResponseBytes(response, MAX_INLINE_IMAGE_BYTES);
    if (!bytes || bytes.byteLength === 0) return null;
    return {
      type: "image",
      mimeType,
      data: uint8ArrayToBase64(bytes),
    };
  } catch {
    return null;
  }
}

async function toUserContent(
  raw: string | NativeToolInputContentPart[] | null | undefined,
): Promise<UserInput> {
  if (typeof raw === "string") return raw;
  if (!Array.isArray(raw)) return "";
  const parts: Array<TextContent | ImageContent> = [];
  for (const part of raw) {
    if (!part || typeof part !== "object") continue;
    if (part.type === "text" && typeof part.text === "string") {
      parts.push({ type: "text", text: part.text });
    } else if (part.type === "image") {
      const imageUrl = extractPartImageUrl(part);
      if (!imageUrl) continue;
      const resolved = await resolveImageContentPart(imageUrl);
      if (resolved) {
        parts.push(resolved);
      } else {
        parts.push({ type: "text", text: "[Image attachment unavailable]" });
      }
    }
  }
  if (parts.length === 0) return "";
  if (parts.length === 1 && parts[0].type === "text") return parts[0].text;
  return parts;
}

export interface SplitAdmittedTranscriptResult {
  systemInstructions: string;
  priorHistory: NativeToolAwareMessage[];
  latestUserInput: UserInput;
}

export async function splitAdmittedTranscript(
  messages: readonly NativeToolAwareMessage[],
): Promise<SplitAdmittedTranscriptResult> {
  const systemParts: string[] = [];
  const conversational: NativeToolAwareMessage[] = [];

  for (const msg of messages) {
    if (!msg) continue;
    if (msg.role === "system") {
      const text =
        typeof msg.content === "string"
          ? msg.content.trim()
          : Array.isArray(msg.content)
            ? msg.content
                .filter((p) => p.type === "text" && typeof p.text === "string")
                .map((p) => p.text)
                .join("\n")
                .trim()
            : "";
      if (text) systemParts.push(text);
    } else if (msg.role === "user" || msg.role === "assistant") {
      conversational.push(msg);
    }
  }

  let lastUserIdx = -1;
  for (let i = conversational.length - 1; i >= 0; i -= 1) {
    if (conversational[i].role === "user") {
      lastUserIdx = i;
      break;
    }
  }

  if (lastUserIdx === -1) {
    return {
      systemInstructions: systemParts.join("\n\n"),
      priorHistory: conversational,
      latestUserInput: "",
    };
  }

  const priorHistory = conversational.slice(0, lastUserIdx);
  const latestUserInput = await toUserContent(conversational[lastUserIdx].content);

  return {
    systemInstructions: systemParts.join("\n\n"),
    priorHistory,
    latestUserInput,
  };
}

export async function seedAdmittedHistory(
  tx: Tx,
  conversationId: ConversationId,
  priorHistory: readonly NativeToolAwareMessage[],
  modelId: string,
): Promise<void> {
  const now = Date.now();
  for (let i = 0; i < priorHistory.length; i += 1) {
    const msg = priorHistory[i];
    if (msg.role === "user") {
      const userMsg: UserMessage = {
        role: "user",
        content: await toUserContent(msg.content),
        timestamp: now - (priorHistory.length - i),
      };
      await tx.appendEntry(UserEntry, conversationId, {
        model: [userMsg],
      });
    } else if (msg.role === "assistant") {
      const text =
        typeof msg.content === "string"
          ? msg.content
          : Array.isArray(msg.content)
            ? msg.content
                .filter((p) => p.type === "text" && typeof p.text === "string")
                .map((p) => p.text)
                .join("\n")
            : "";
      const assistantMsg: AssistantMessage = {
        role: "assistant",
        content: text ? [{ type: "text", text }] : [],
        api: "openai-responses",
        provider: resolveProviderForModelId(modelId),
        model: stripProviderPrefix(modelId),
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "stop",
        timestamp: now - (priorHistory.length - i),
      };
      await tx.appendEntry(AssistantEntry, conversationId, {
        model: [assistantMsg],
      });
    }
  }
}

export interface PolynetToolRunContext {
  run_id: string;
  thread_id: string;
  thread_key: string;
  community_id: string;
  community_conversation: boolean;
  tools: ResponsesApiFunctionTool[];
  budget?: TurnBudgetPayload | null;
}

export type ToolParkRequestResult =
  | { action: "park" }
  | { action: "abort_cancelled" }
  | { action: "continue_without_park" };

export interface BuildPolynetToolsExtensionOptions {
  admitted: PolynetToolRunContext;
  bridge: ConvexBridgeClient;
  onEvent?: (event: AgentStreamEvent) => void;
  onFatalRunStop?: (info: { code: string; message: string; cancelled: boolean }) => void;
  onParkRequested?: (info: {
    taskId: TaskId;
    callId: string;
    toolName: string;
    park: ApprovalParkDescriptor;
  }) => Promise<ToolParkRequestResult>;
  onApprovalExpired?: (questionId: string) => void;
}

function stableSerializeJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableSerializeJson(item)).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableSerializeJson(record[k])}`).join(",")}}`;
}

export function buildPolynetToolsExtension(
  options: BuildPolynetToolsExtensionOptions,
): Extension<ToolRegistration> {
  const { admitted, bridge, onEvent, onFatalRunStop, onParkRequested, onApprovalExpired } = options;
  const maxToolSteps = Math.max(1, Math.floor(admitted.budget?.maxToolSteps || 50));
  const maxRepeatedIdenticalCalls = Math.max(
    1,
    Math.floor(admitted.budget?.maxRepeatedIdenticalCalls || 2),
  );
  const maxConsecutiveFailures = Math.max(
    1,
    Math.floor(admitted.budget?.maxConsecutiveFailures || 5),
  );
  const maxNoProgressSteps = Math.max(1, Math.floor(admitted.budget?.maxNoProgressSteps || 5));

  let iterationCounter = 0;
  let consecutiveFailures = 0;
  let noProgressSteps = 0;
  let lastObservationFingerprint: string | null = null;
  const identicalCallCounts = new Map<string, number>();

  const tools: ToolRegistration[] = admitted.tools.map((spec: ResponsesApiFunctionTool) =>
    defineTool({
      name: spec.name,
      description: spec.description ?? `Polynet community tool: ${spec.name}`,
      parameters: (spec.parameters ?? { type: "object", properties: {} }) as Record<string, unknown>,
      // Convex /runtime/agent_do/tool caches results in do_tool_receipt keyed by
      // (runId, providerCallId), so replaying an interrupted tool call on DO recovery
      // returns the exact cached receipt without re-executing side effects.
      replay: "safe",
      executionMode: "sequential",
      async execute(args, api, context): Promise<ToolExecutionResult | ToolPark> {
        const callId = api.callId;

        // Resuming from a durable ToolPark approval sleep: read the authoritative
        // Convex decision delivered via PiHarness.signal() and feed it back into the turn.
        if (api.wake !== undefined) {
          const checkpoint = api.checkpoint as ApprovalParkCheckpoint | undefined;
          const questionId = typeof checkpoint?.question_id === "string" ? checkpoint.question_id : "";
          const sig = questionId
            ? await api.readSignal(ApprovalDecisionSignal, questionId, context)
            : undefined;
          if (sig && sig.kind === "value") {
            const decision = sig.value;
            const isFailed = decision.status === "failed";
            onEvent?.({
              event: "tool_finish",
              data: {
                run_id: admitted.run_id,
                call_id: callId,
                tool_name: spec.name,
                status: isFailed ? "error" : "ok",
                error_code: isFailed ? "approval_execution_failed" : null,
              },
            });
            return {
              output: [
                {
                  type: "text",
                  text: JSON.stringify({
                    ok: decision.status === "done",
                    status: decision.status,
                    question_id: decision.question_id,
                    question: decision.question,
                    result_line: decision.result_line,
                    result_path: decision.result_path,
                    note: decision.answer_line_for_guide,
                  }),
                },
              ],
              isError: isFailed,
              details: {
                approvalStatus: decision.status,
                questionId: decision.question_id,
              },
            };
          }

          if (questionId) {
            onApprovalExpired?.(questionId);
          }
          onEvent?.({
            event: "tool_finish",
            data: {
              run_id: admitted.run_id,
              call_id: callId,
              tool_name: spec.name,
              status: "error",
              error_code: "approval_expired",
            },
          });
          return {
            output: [
              {
                type: "text",
                text: JSON.stringify({
                  ok: false,
                  status: "expired",
                  question_id: questionId || null,
                  message: "Approval request expired without a response.",
                }),
              },
            ],
            isError: true,
            control: { terminate: true },
          };
        }

        const normalizedInput =
          args && typeof args === "object" && !Array.isArray(args)
            ? (args as Record<string, unknown>)
            : {};

        // Enforce admitted tool-loop budgets BEFORE calling Convex /tool.
        if (iterationCounter >= maxToolSteps) {
          const message = `Tool step budget exceeded (${maxToolSteps}).`;
          onFatalRunStop?.({
            code: "runtime_tool_budget_exceeded",
            message,
            cancelled: false,
          });
          return {
            output: [{ type: "text", text: JSON.stringify({ error: "runtime_tool_budget_exceeded", message }) }],
            isError: true,
            control: { terminate: true },
          };
        }

        const callSignature = `${spec.name}:${stableSerializeJson(normalizedInput)}`;
        const priorIdenticalCount = identicalCallCounts.get(callSignature) ?? 0;
        if (priorIdenticalCount >= maxRepeatedIdenticalCalls) {
          noProgressSteps += 1;
          consecutiveFailures += 1;
          const hitLimit =
            noProgressSteps >= maxNoProgressSteps || consecutiveFailures >= maxConsecutiveFailures;
          const code = hitLimit
            ? "runtime_tool_no_progress_limit"
            : "repeated_identical_tool_call";
          const message = hitLimit
            ? `Tool loop stopped after reaching no-progress limit (${maxNoProgressSteps}).`
            : `Tool "${spec.name}" was already called ${priorIdenticalCount} times with identical arguments. Try a different approach or answer with the information you have.`;
          if (hitLimit) {
            onFatalRunStop?.({ code, message, cancelled: false });
          }
          return {
            output: [{ type: "text", text: JSON.stringify({ error: code, message }) }],
            isError: true,
            ...(hitLimit ? { control: { terminate: true } } : {}),
          };
        }

        iterationCounter += 1;
        identicalCallCounts.set(callSignature, priorIdenticalCount + 1);

        onEvent?.({
          event: "tool_start",
          data: {
            run_id: admitted.run_id,
            call_id: callId,
            tool_name: spec.name,
            status: "running",
          },
        });

        try {
          const res = await bridge.executeTool({
            run_id: admitted.run_id,
            thread_id: admitted.thread_id,
            thread_key: admitted.thread_key,
            community_id: admitted.community_id,
            community_conversation: admitted.community_conversation,
            provider_call_id: callId,
            tool_name: spec.name,
            iteration: iterationCounter,
            args: normalizedInput,
          });

          const toolResult = res.tool_result;
          onEvent?.({
            event: "tool_finish",
            data: {
              run_id: admitted.run_id,
              call_id: callId,
              tool_name: spec.name,
              status: toolResult.status,
              cached: res.cached,
              error_code: toolResult.errorCode,
            },
          });

          // If the tool created a waiting approval card (communityGuideQuestions), park
          // the Pi task durably on ApprovalDecisionSignal so the DO can hibernate at $0
          // until the member clicks Yes/Always/No in Studio.
          if (res.park && onParkRequested) {
            const parkResult = await onParkRequested({
              taskId: api.taskId,
              callId,
              toolName: spec.name,
              park: res.park,
            });
            if (parkResult.action === "abort_cancelled") {
              return {
                output: [
                  {
                    type: "text",
                    text: JSON.stringify({
                      error: "runtime_run_cancelled",
                      message: "Run was cancelled before parking for approval.",
                    }),
                  },
                ],
                isError: true,
                control: { terminate: true },
              };
            }
            if (parkResult.action === "park") {
              const waitMs = Math.max(1_000, Math.floor(res.park.wait_ms));
              const parkObj: ToolPark<ApprovalParkCheckpoint> = {
                kind: "sleep",
                signals: [ApprovalDecisionSignal.key(res.park.question_id)],
                until: api.now() + waitMs,
                checkpoint: {
                  question_id: res.park.question_id,
                  question: res.park.question,
                  tool_name: spec.name,
                },
              };
              return parkObj;
            }
          }

          const isError = toolResult.status !== "ok";
          const outputText =
            toolResult.outputText ||
            (isError
              ? JSON.stringify({
                  error: toolResult.errorCode ?? "tool_error",
                  message: toolResult.errorMessage ?? "Tool call failed.",
                })
              : "ok");

          const observationFingerprint = `${callSignature}=>${toolResult.status}:${outputText}`;
          if (isError) {
            consecutiveFailures += 1;
            noProgressSteps += 1;
          } else {
            consecutiveFailures = 0;
            if (observationFingerprint === lastObservationFingerprint) {
              noProgressSteps += 1;
            } else {
              noProgressSteps = 0;
            }
          }
          lastObservationFingerprint = observationFingerprint;

          const hitConsecutiveFailureLimit = consecutiveFailures >= maxConsecutiveFailures;
          const hitNoProgressLimit = noProgressSteps >= maxNoProgressSteps;
          let budgetTerminate = false;
          if (hitConsecutiveFailureLimit) {
            budgetTerminate = true;
            onFatalRunStop?.({
              code: "runtime_tool_consecutive_failures_limit",
              message: `Stopped after ${consecutiveFailures} consecutive tool failures.`,
              cancelled: false,
            });
          } else if (hitNoProgressLimit) {
            budgetTerminate = true;
            onFatalRunStop?.({
              code: "runtime_tool_no_progress_limit",
              message: `Stopped after ${noProgressSteps} tool steps without progress.`,
              cancelled: false,
            });
          }

          const contentParts: Array<TextContent | ImageContent> = [
            { type: "text", text: outputText },
          ];
          if (Array.isArray(toolResult.observationContent)) {
            for (const obs of toolResult.observationContent) {
              if (obs.type === "text" && typeof obs.text === "string") {
                contentParts.push({ type: "text", text: obs.text });
              } else if (obs.type === "image") {
                const imageUrl = extractPartImageUrl(obs);
                if (!imageUrl) continue;
                const resolved = await resolveImageContentPart(imageUrl);
                if (resolved) {
                  contentParts.push(resolved);
                }
              }
            }
          }

          return {
            output: contentParts,
            isError,
            details: {
              cached: res.cached,
              errorCode: toolResult.errorCode,
            },
            ...(budgetTerminate ? { control: { terminate: true } } : {}),
          };
        } catch (error) {
          consecutiveFailures += 1;
          noProgressSteps += 1;
          const isBridgeErr = error instanceof ConvexBridgeError;
          const code = isBridgeErr ? error.code : "tool_bridge_error";
          const message =
            error instanceof Error ? error.message : "Failed to execute tool via Convex bridge.";

          onEvent?.({
            event: "tool_finish",
            data: {
              run_id: admitted.run_id,
              call_id: callId,
              tool_name: spec.name,
              status: "error",
              error_code: code,
            },
          });

          // Fail closed and terminate the run immediately if Convex cancelled the run,
          // revoked the member's community membership/lens mid-turn, or tripped a budget limit.
          const hitFailureLimit =
            consecutiveFailures >= maxConsecutiveFailures || noProgressSteps >= maxNoProgressSteps;
          if (
            (isBridgeErr &&
              (error.code === "runtime_run_cancelled" ||
                error.code === "runtime_run_not_active" ||
                error.code === "community_lens_unavailable")) ||
            hitFailureLimit
          ) {
            const stopCode =
              isBridgeErr &&
              (error.code === "runtime_run_cancelled" ||
                error.code === "runtime_run_not_active" ||
                error.code === "community_lens_unavailable")
                ? error.code
                : "runtime_tool_consecutive_failures_limit";
            onFatalRunStop?.({
              code: stopCode,
              message,
              cancelled: stopCode === "runtime_run_cancelled",
            });
            return {
              output: [{ type: "text", text: JSON.stringify({ error: stopCode, message }) }],
              isError: true,
              control: { terminate: true },
            };
          }

          return {
            output: [{ type: "text", text: JSON.stringify({ error: code, message }) }],
            isError: true,
          };
        }
      },
    }),
  );

  return defineExtension({
    name: POLYNET_TOOLS_EXTENSION_NAME,
    tools,
  });
}

// Cold-start fallback extension installed when a hibernated DO wakes up on an unattended
// alarm (e.g. 18-hour approval expiry) without an active user JWT. Terminates expired
// parked tools cleanly with zero OpenAI calls.
export function buildExpiredApprovalFallbackExtension(
  tools: readonly ResponsesApiFunctionTool[],
  onExpired?: (questionId: string) => void,
): Extension<ToolRegistration> {
  const seenNames = new Set<string>();
  const uniqueTools: ToolRegistration[] = [];
  for (const spec of tools) {
    if (!spec?.name || seenNames.has(spec.name)) continue;
    seenNames.add(spec.name);
    uniqueTools.push(
      defineTool({
        name: spec.name,
        description: spec.description ?? `Polynet community tool: ${spec.name}`,
        parameters: (spec.parameters ?? { type: "object", properties: {} }) as Record<string, unknown>,
        replay: "safe",
        executionMode: "sequential",
        async execute(_args, api, context) {
          const checkpoint = api.checkpoint as ApprovalParkCheckpoint | undefined;
          const questionId = typeof checkpoint?.question_id === "string" ? checkpoint.question_id : "";
          if (questionId && api.wake !== undefined) {
            const sig = await api.readSignal(ApprovalDecisionSignal, questionId, context);
            if (sig?.kind === "value") {
              return {
                output: [{ type: "text", text: JSON.stringify(sig.value) }],
                isError: sig.value.status === "failed",
                control: { terminate: true },
              };
            }
            onExpired?.(questionId);
          }
          return {
            output: [
              {
                type: "text",
                text: JSON.stringify({
                  ok: false,
                  status: "expired",
                  question_id: questionId || null,
                  message: "Approval request expired without a response.",
                }),
              },
            ],
            isError: true,
            control: { terminate: true },
          };
        },
      }),
    );
  }
  return defineExtension({
    name: POLYNET_TOOLS_EXTENSION_NAME,
    tools: uniqueTools,
  });
}

export function extractAssistantTextFromMessage(
  message: Pick<AssistantMessage, "content"> | undefined | null,
): string {
  if (!message || !Array.isArray(message.content)) return "";
  return message.content
    .filter((block): block is TextContent => block.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("");
}

export interface ExtractedTurnOutcome {
  assistantText: string;
  providerRequests: ProviderRequestUsagePayload[];
  promptTokens: number;
  completionTokens: number;
  usageComplete: boolean;
}

export function extractTurnOutcomeFromEntries(params: {
  entries: readonly EntryRecord[];
  seededEntryCount: number;
  fallbackModelId: string;
  fallbackPartialText?: string;
}): ExtractedTurnOutcome {
  const newEntries = params.entries.slice(Math.max(0, params.seededEntryCount));
  const providerRequests: ProviderRequestUsagePayload[] = [];
  let promptTokens = 0;
  let completionTokens = 0;
  let usageComplete = true;
  let finalAssistantText = "";

  let reqIndex = 0;
  for (const entry of newEntries) {
    if (!AssistantEntry.is(entry)) continue;
    const modelMessages = Array.isArray(entry.model) ? entry.model : [];
    for (const rawMsg of modelMessages) {
      if (!rawMsg || rawMsg.role !== "assistant") continue;
      const msg = rawMsg as AssistantMessage;
      reqIndex += 1;
      const text = extractAssistantTextFromMessage(msg);
      if (text) finalAssistantText = text;

      const inputTokens = Number(msg.usage?.input);
      const outputTokens = Number(msg.usage?.output);
      const cacheReadTokens = Number(msg.usage?.cacheRead ?? 0);
      const cacheWriteTokens = Number(msg.usage?.cacheWrite ?? 0);
      if (!Number.isFinite(inputTokens) || !Number.isFinite(outputTokens) || inputTokens < 0 || outputTokens < 0) {
        usageComplete = false;
      } else {
        const safeIn = Math.floor(inputTokens);
        const safeOut = Math.floor(outputTokens);
        const safeCacheRead = Number.isFinite(cacheReadTokens) && cacheReadTokens >= 0 ? Math.floor(cacheReadTokens) : 0;
        const safeCacheWrite = Number.isFinite(cacheWriteTokens) && cacheWriteTokens >= 0 ? Math.floor(cacheWriteTokens) : 0;
        // pi-ai splits cached and cache-write tokens out of usage.input, whereas Convex
        // founderPlanPricing expects promptTokens to be total input tokens (inclusive of cache).
        const totalPromptTokens = safeIn + safeCacheRead + safeCacheWrite;
        promptTokens += totalPromptTokens;
        completionTokens += safeOut;
        providerRequests.push({
          requestId:
            typeof msg.responseId === "string" && msg.responseId.trim()
              ? msg.responseId.trim()
              : `pi_req_${reqIndex}`,
          modelId:
            typeof msg.responseModel === "string" && msg.responseModel.trim()
              ? msg.responseModel.trim()
              : typeof msg.model === "string" && msg.model.trim()
                ? msg.model.trim()
                : params.fallbackModelId,
          serviceTier: "default",
          promptTokens: totalPromptTokens,
          completionTokens: safeOut,
          cachedInputTokens: safeCacheRead,
          cacheWriteTokens: safeCacheWrite,
        });
      }
    }
  }

  if (providerRequests.length === 0) {
    usageComplete = false;
  }

  return {
    assistantText: finalAssistantText || String(params.fallbackPartialText ?? ""),
    providerRequests,
    promptTokens,
    completionTokens,
    usageComplete,
  };
}

export function extractLivePartialText(docs: Readonly<Record<string, unknown>>): string {
  const live = docs[LiveDoc.definition.kind] as LiveState | undefined;
  return extractAssistantTextFromMessage(live?.generation?.message as AssistantMessage | undefined);
}
