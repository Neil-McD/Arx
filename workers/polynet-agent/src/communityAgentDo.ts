// Durable Object hosting Polynet's Pi harness for one community thread
// (docs/specs/cloudflare-pi-harness-v1.md).
//
// Keyed deterministically by: community:${communityId}:thread:${threadKey}.
// Convex remains canonical for users, memberships, role lenses, founder funding,
// tool authorization, stored messages, and memory.
import { guideDoName, readGuideEventsScope, type GuideDispatch } from "./router";
import { Agent, type Connection, type ConnectionContext, type WSMessage } from "agents";
import { PiHarness } from "agents/harness/pi";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  Harness,
  createRegistry,
  type AgentChange,
  type ConversationInit,
  type Registry,
  type SignalResult,
  type SignalToken,
  type TaskId,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import type { Models } from "@earendil-works/pi-ai/models";
import {
  buildAuthorizedStatusPayload,
  extractActorId,
  extractBearerToken,
  hasValidBridgeSecret,
  isAuthorizedActorForActiveTurn,
  parseCommunityThreadDoName,
} from "./auth";
import {
  ConvexBridgeError,
  createConvexBridgeClient,
  type ConvexBridgeClient,
} from "./bridgeClient";
import {
  SqliteDelegatedStreamStore,
  formatDelegatedSseChunk,
  isTerminalDelegatedEvent,
  mapAgentEventToDelegatedSse,
  type DelegatedStreamChunk,
  type DelegatedStreamStore,
} from "./delegatedStreamStore";
import {
  SqliteParkedTurnStore,
  type ParkedTurnRecord,
  type ParkedTurnStore,
} from "./parkedTurnStore";
import {
  buildExpiredApprovalFallbackExtension,
  buildProviderModels,
  type AdmittedLiveTurn,
} from "./piAdapter";
import {
  DEFAULT_TURN_SAFETY_TIMEOUT_MS,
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
  ClientWsCommand,
  ResumeTurnResponse,
} from "./types";

function jsonResponse(status: number, payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

function formatSseFrame(event: AgentStreamEvent): string {
  return `event: ${event.event}\ndata: ${JSON.stringify(event.data)}\n\n`;
}

interface LiveTurnSnapshot {
  runId: string;
  fullContent: string;
  tools: Map<string, { call_id: string; tool_name: string; status: string }>;
}

export class CommunityAgentDO extends Agent<AgentWorkerEnv> {
  private readonly registry: Registry<ToolRegistration> = createRegistry();
  private readonly parkedTurns: ParkedTurnStore;
  private readonly delegatedStreams: DelegatedStreamStore;
  private readonly delegatedSubscribers = new Map<string, Set<(chunk: DelegatedStreamChunk) => void>>();
  private currentModels: Models | null = null;
  private readonly pi: PiHarness;

  // Ephemeral in-memory state for the currently executing turn and connected WS credentials.
  // Bearer tokens are NEVER written to DO SQLite or broadcast in Agent state.
  private activeTurnHandle: ActiveTurnHandle | null = null;
  private activeTurnInFlight = false;
  private activeTurnRunId: string | null = null;
  private activeTurnActorToken: string | null = null;
  private activeTurnActorId: string | null = null;
  private activeSnapshot: LiveTurnSnapshot | null = null;
  private activeTurnStopRequested = false;
  private pendingResumeAfterPark: {
    questionId: string;
    runId: string;
    actorBearerToken: string;
    actorId: string | null;
    requestId?: string;
  } | null = null;
  private readonly connectionAuth = new Map<string, { token: string; actorId: string | null }>();

  constructor(ctx: DurableObjectState, env: AgentWorkerEnv) {
    super(ctx, env);
    this.parkedTurns = new SqliteParkedTurnStore(ctx.storage.sql);
    this.delegatedStreams = new SqliteDelegatedStreamStore(ctx.storage.sql);
    // Cold-start fallback for unattended alarm expiry (e.g. 18-hour approval timeout):
    // ensures expired parked tools terminate cleanly with zero OpenAI calls if no user
    // resume request is active. Replaced synchronously on live /api/agent/resume.
    try {
      const existingParked = this.parkedTurns.listAll();
      if (existingParked.length > 0) {
        const allTools = existingParked.flatMap((row) => row.tools);
        if (allTools.length > 0) {
          this.registry.install(
            buildExpiredApprovalFallbackExtension(allTools, (questionId) => {
              this.parkedTurns.deleteByQuestionId(questionId);
            }),
          );
        }
      }
    } catch {
      // Best-effort cold-start fallback registration.
    }
    this.pi = new PiHarness({
      harness: async ({ storage, context, onWake }) => {
        const fallbackModels = buildProviderModels({
          openAiApiKey: this.env.OPENAI_API_KEY,
          openAiBaseUrl: this.env.OPENAI_API_BASE_URL,
          metaApiKey: this.env.META_API_KEY,
          metaBaseUrl: this.env.META_API_BASE_URL,
          admittedModelId: "gpt-5.4",
        });
        return Harness.open(
          storage,
          {
            models: () => this.currentModels ?? fallbackModels,
            registry: this.registry,
            onWake,
            settings: {
              toolExecution: "sequential",
              compaction: { enabled: false },
            },
          },
          context,
        );
      },
      defaults: {
        maxTurns: 50,
      },
    });
    this.lifecycle.use(this.pi);
  }

  private wrapPiSession(session: ReturnType<PiHarness["session"]>): PiSessionAdapter {
    return {
      id: session.id,
      submit: (input, submitOpts) =>
        session.submit(input, { operationId: submitOpts.operationId }),
      steer: async (input, steerOpts) => {
        await session.steer(
          input,
          steerOpts?.operationId ? { operationId: steerOpts.operationId } : undefined,
        );
      },
      abort: async () => {
        await session.abort();
      },
      wait: (operationId, signal) => session.wait(operationId, signal),
      messages: () => session.messages(),
      watch: () => session.watch(),
    };
  }

  private createBackendAdapter(): PiBackendAdapter {
    return {
      registry: this.registry,
      setModelsForTurn: (models: Models) => {
        this.currentModels = models;
      },
      createSession: async (opts: { agent: AgentChange; init?: ConversationInit }) => {
        const session = await this.pi.sessions.create({
          agent: opts.agent,
          init: opts.init,
        });
        return this.wrapPiSession(session);
      },
      getSession: (sessionId: string) => this.wrapPiSession(this.pi.session(sessionId)),
      signalTask: <T,>(
        taskId: TaskId,
        token: SignalToken<T>,
        key: string,
        value: T,
      ): Promise<SignalResult> => this.pi.signal(taskId, token, key, value),
      isTaskSleeping: async (taskId: TaskId): Promise<boolean> => {
        const pi = await this.pi.pi();
        const inspection = await pi.inspect(BACKGROUND_CONTEXT);
        const task = inspection.tasks.find((entry) => Number(entry.record.id) === Number(taskId));
        return task?.state.kind === "sleeping";
      },
    };
  }

  private async abortAndClearParkedTurns(): Promise<void> {
    const existing = this.parkedTurns.listAll();
    if (existing.length === 0) return;
    this.parkedTurns.clearAll();
    for (const row of existing) {
      await this.pi.session(row.pi_session_id).abort().catch(() => undefined);
    }
  }

  private buildStatusEventForActor(actorToken: string, actorId: string | null): AgentStreamEvent {
    return {
      event: "status",
      data: buildAuthorizedStatusPayload({
        actorToken,
        actorId,
        activeActorToken: this.activeTurnActorToken,
        activeActorId: this.activeTurnActorId,
        activeSnapshot: this.activeSnapshot
          ? {
              runId: this.activeSnapshot.runId,
              fullContent: this.activeSnapshot.fullContent,
              tools: Array.from(this.activeSnapshot.tools.values()),
            }
          : null,
      }),
    };
  }

  private recordAndBroadcastEvent(
    event: AgentStreamEvent,
    extraSink?: (event: AgentStreamEvent) => void,
  ): void {
    if (event.event === "start") {
      this.activeTurnRunId = event.data.run_id;
      this.activeSnapshot = {
        runId: event.data.run_id,
        fullContent: "",
        tools: new Map(),
      };
    } else if (event.event === "delta" && this.activeSnapshot) {
      this.activeSnapshot.fullContent = event.data.full_content;
    } else if (event.event === "tool_start" && this.activeSnapshot) {
      this.activeSnapshot.tools.set(event.data.call_id, {
        call_id: event.data.call_id,
        tool_name: event.data.tool_name,
        status: event.data.status,
      });
    } else if (event.event === "tool_finish" && this.activeSnapshot) {
      this.activeSnapshot.tools.set(event.data.call_id, {
        call_id: event.data.call_id,
        tool_name: event.data.tool_name,
        status: event.data.status,
      });
    } else if (event.event === "done" || event.event === "error" || event.event === "parked") {
      this.activeSnapshot = null;
    }

    extraSink?.(event);
    const encoded = JSON.stringify(event);
    try {
      for (const conn of this.getConnections()) {
        const auth = this.connectionAuth.get(conn.id);
        if (!auth) {
          // A socket that survived DO hibernation has no in-memory auth; prompt it to
          // refresh and reconnect so it receives live events (e.g. after approval-card resume).
          try {
            conn.send(
              JSON.stringify({
                event: "error",
                data: {
                  run_id: null,
                  code: "auth_session_reconnect_required",
                  message: "Reconnect WebSocket to refresh session credentials.",
                  status: 401,
                },
              } satisfies AgentStreamEvent),
            );
            conn.close(4401, "auth_session_reconnect_required");
          } catch {
            // Ignore individual disconnected socket send/close errors.
          }
          continue;
        }
        if (!this.isAuthorizedForActiveTurn(auth.token, auth.actorId)) continue;
        try {
          conn.send(encoded);
        } catch {
          // Ignore individual disconnected socket send errors.
        }
      }
    } catch {
      // Best-effort broadcast to authorized WebSockets.
    }
  }

  private verifyThreadScopeMatchesDo(admitRequest: AdmitTurnRequest): string | null {
    const scope = parseCommunityThreadDoName(this.name);
    if (!scope) return null;
    const requestedThreadKey = String(admitRequest.thread_id ?? "").trim();
    if (!requestedThreadKey || requestedThreadKey !== scope.threadKey) {
      return `Request thread_id does not match Durable Object scope (${scope.threadKey}).`;
    }
    return null;
  }

  private isAuthorizedForActiveTurn(actorToken: string, actorId: string | null): boolean {
    return isAuthorizedActorForActiveTurn({
      actorToken,
      actorId,
      activeActorToken: this.activeTurnActorToken,
      activeActorId: this.activeTurnActorId,
    });
  }

  private takePendingResumeAfterPark() {
    const queued = this.pendingResumeAfterPark;
    this.pendingResumeAfterPark = null;
    return queued;
  }

  private async executeLockedTurn(params: {
    admitRequest: AdmitTurnRequest;
    preAdmitted?: AdmitTurnResponse;
    bridge: ConvexBridgeClient;
    actorBearerToken: string;
    actorId: string | null;
    requestId?: string;
    extraSink?: (event: AgentStreamEvent) => void;
  }): Promise<void> {
    let autoResumeQuestionId: string | null = null;
    let parkedRunId: string | null = null;
    this.pendingResumeAfterPark = null;
    try {
      const result = await executeAdmittedTurn({
        admitRequest: params.admitRequest,
        preAdmitted: params.preAdmitted,
        bridge: params.bridge,
        backend: this.createBackendAdapter(),
        createModelsForTurn: (admitted: AdmittedLiveTurn) =>
          buildProviderModels({
            openAiApiKey: this.env.OPENAI_API_KEY,
            openAiBaseUrl: this.env.OPENAI_API_BASE_URL,
            metaApiKey: this.env.META_API_KEY,
            metaBaseUrl: this.env.META_API_BASE_URL,
            admittedModelId: admitted.admitted_model_id,
            maxOutputTokens: admitted.max_output_tokens,
          }),
        parkedTurnStore: this.parkedTurns,
        actorId: params.actorId,
        safetyTimeoutMs: DEFAULT_TURN_SAFETY_TIMEOUT_MS,
        onEvent: (event) => this.recordAndBroadcastEvent(event, params.extraSink),
        onAdmittedLiveTurn: async () => {
          // Only after Convex authoritatively admits a live turn for this actor,
          // abort and clear any superseded parked approval session on this thread.
          await this.abortAndClearParkedTurns();
        },
        onActiveTurn: (handle) => {
          this.activeTurnHandle = handle;
        },
        shouldAbortBeforeStart: () => this.activeTurnStopRequested,
      });
      if (result.status === "parked") {
        parkedRunId = result.runId;
      }
      if (result.autoResumeQuestionId) {
        autoResumeQuestionId = result.autoResumeQuestionId;
      }
    } finally {
      this.activeTurnHandle = null;
      this.activeTurnInFlight = false;
      this.activeTurnRunId = null;
      this.activeTurnActorToken = null;
      this.activeTurnActorId = null;
      this.activeTurnStopRequested = false;
      this.activeSnapshot = null;
    }

    const queuedResume = this.takePendingResumeAfterPark();

    if (queuedResume && (!parkedRunId || queuedResume.runId === parkedRunId)) {
      this.ctx.waitUntil(this.resumeParkedTurnInBackground(queuedResume));
    } else if (autoResumeQuestionId) {
      this.ctx.waitUntil(
        this.resumeParkedTurnInBackground({
          questionId: autoResumeQuestionId,
          actorBearerToken: params.actorBearerToken,
          actorId: params.actorId,
          requestId: params.requestId,
        }),
      );
    }
  }

  private async executeLockedResumedTurn(params: {
    parkedRow: ParkedTurnRecord;
    resumed: ResumeTurnResponse;
    bridge: ConvexBridgeClient;
    actorBearerToken: string;
    actorId: string | null;
    requestId?: string;
  }): Promise<void> {
    let autoResumeQuestionId: string | null = null;
    let parkedRunId: string | null = null;
    this.pendingResumeAfterPark = null;
    try {
      const result = await executeResumedTurn({
        parkedRow: params.parkedRow,
        resumed: params.resumed,
        bridge: params.bridge,
        backend: this.createBackendAdapter(),
        createModelsForResume: ({ admittedModelId, maxOutputTokens }) =>
          buildProviderModels({
            openAiApiKey: this.env.OPENAI_API_KEY,
            openAiBaseUrl: this.env.OPENAI_API_BASE_URL,
            metaApiKey: this.env.META_API_KEY,
            metaBaseUrl: this.env.META_API_BASE_URL,
            admittedModelId,
            maxOutputTokens,
          }),
        parkedTurnStore: this.parkedTurns,
        actorId: params.actorId,
        safetyTimeoutMs: DEFAULT_TURN_SAFETY_TIMEOUT_MS,
        onEvent: (event) => this.recordAndBroadcastEvent(event),
        onActiveTurn: (handle) => {
          this.activeTurnHandle = handle;
        },
        shouldAbortBeforeStart: () => this.activeTurnStopRequested,
      });
      if (result.status === "parked") {
        parkedRunId = result.runId;
      }
      if (result.autoResumeQuestionId) {
        autoResumeQuestionId = result.autoResumeQuestionId;
      }
    } finally {
      this.activeTurnHandle = null;
      this.activeTurnInFlight = false;
      this.activeTurnRunId = null;
      this.activeTurnActorToken = null;
      this.activeTurnActorId = null;
      this.activeTurnStopRequested = false;
      this.activeSnapshot = null;
    }

    const queuedResume = this.takePendingResumeAfterPark();

    if (queuedResume && (!parkedRunId || queuedResume.runId === parkedRunId)) {
      this.ctx.waitUntil(this.resumeParkedTurnInBackground(queuedResume));
    } else if (autoResumeQuestionId) {
      this.ctx.waitUntil(
        this.resumeParkedTurnInBackground({
          questionId: autoResumeQuestionId,
          actorBearerToken: params.actorBearerToken,
          actorId: params.actorId,
          requestId: params.requestId,
        }),
      );
    }
  }

  private async resumeParkedTurnInBackground(params: {
    questionId: string;
    actorBearerToken: string;
    actorId: string | null;
    requestId?: string;
  }): Promise<void> {
    if (this.activeTurnInFlight) return;
    const parkedRow = this.parkedTurns.getByQuestionId(params.questionId);
    if (!parkedRow) return;
    if (parkedRow.actor_id && params.actorId && parkedRow.actor_id !== params.actorId) return;

    this.activeTurnInFlight = true;
    this.activeTurnActorToken = params.actorBearerToken;
    this.activeTurnActorId = params.actorId;
    this.activeTurnStopRequested = false;

    const bridge = createConvexBridgeClient({
      convexSiteUrl: this.env.CONVEX_SITE_URL,
      bridgeSecret: this.env.ARX_AUTH_BRIDGE_SECRET,
      actorBearerToken: params.actorBearerToken,
      requestId: params.requestId,
    });

    let resumed: ResumeTurnResponse;
    try {
      resumed = await bridge.resumeTurn({
        run_id: parkedRow.run_id,
        thread_id: parkedRow.thread_id,
        thread_key: parkedRow.thread_key,
        community_id: parkedRow.community_id,
        question_id: parkedRow.question_id,
      });
    } catch (error) {
      if (
        error instanceof ConvexBridgeError &&
        (error.code === "runtime_run_not_parked" || error.code === "runtime_run_already_resumed")
      ) {
        this.parkedTurns.deleteByQuestionId(parkedRow.question_id);
      }
      this.activeTurnInFlight = false;
      this.activeTurnActorToken = null;
      this.activeTurnActorId = null;
      this.activeTurnStopRequested = false;
      return;
    }

    await this.executeLockedResumedTurn({
      parkedRow,
      resumed,
      bridge,
      actorBearerToken: params.actorBearerToken,
      actorId: params.actorId,
      requestId: params.requestId,
    });
  }

  private async runTurn(params: {
    admitRequest: AdmitTurnRequest;
    actorBearerToken: string;
    actorId?: string | null;
    requestId?: string;
    extraSink?: (event: AgentStreamEvent) => void;
  }): Promise<void> {
    const scopeMismatch = this.verifyThreadScopeMatchesDo(params.admitRequest);
    if (scopeMismatch) {
      params.extraSink?.({
        event: "error",
        data: {
          run_id: params.admitRequest.idempotency_key ?? null,
          code: "agent_do_thread_mismatch",
          message: scopeMismatch,
          status: 400,
        },
      });
      return;
    }

    if (this.activeTurnInFlight) {
      const busyEvent: AgentStreamEvent = {
        event: "error",
        data: {
          run_id: params.admitRequest.idempotency_key ?? this.activeSnapshot?.runId ?? null,
          code: "thread_run_in_progress",
          message: "This community AI turn is already in progress.",
          status: 409,
        },
      };
      params.extraSink?.(busyEvent);
      return;
    }

    this.activeTurnInFlight = true;
    this.activeTurnActorToken = params.actorBearerToken;
    this.activeTurnActorId = params.actorId ?? null;
    this.activeTurnStopRequested = false;
    const bridge = createConvexBridgeClient({
      convexSiteUrl: this.env.CONVEX_SITE_URL,
      bridgeSecret: this.env.ARX_AUTH_BRIDGE_SECRET,
      actorBearerToken: params.actorBearerToken,
      requestId: params.requestId,
    });
    await this.executeLockedTurn({
      admitRequest: params.admitRequest,
      bridge,
      actorBearerToken: params.actorBearerToken,
      actorId: params.actorId ?? null,
      requestId: params.requestId,
      extraSink: params.extraSink,
    });
  }

  override async onConnect(connection: Connection, ctx: ConnectionContext): Promise<void> {
    if (!hasValidBridgeSecret(ctx.request, this.env.ARX_AUTH_BRIDGE_SECRET)) {
      connection.close(1008, "auth_bridge_unauthorized");
      return;
    }
    const token = extractBearerToken(ctx.request);
    if (!token) {
      connection.close(1008, "auth_bearer_required");
      return;
    }
    const actorId = extractActorId(ctx.request);
    this.connectionAuth.set(connection.id, { token, actorId });
    connection.send(JSON.stringify(this.buildStatusEventForActor(token, actorId)));
  }

  override async onClose(connection: Connection): Promise<void> {
    this.connectionAuth.delete(connection.id);
  }

  override async onMessage(connection: Connection, message: WSMessage): Promise<void> {
    if (typeof message !== "string") return;
    let cmd: ClientWsCommand;
    try {
      cmd = JSON.parse(message) as ClientWsCommand;
    } catch {
      connection.send(
        JSON.stringify({
          event: "error",
          data: { run_id: null, code: "invalid_ws_message", message: "Invalid JSON command." },
        } satisfies AgentStreamEvent),
      );
      return;
    }

    const auth = this.connectionAuth.get(connection.id);
    if (!auth) {
      connection.send(
        JSON.stringify({
          event: "error",
          data: {
            run_id: cmd.type === "start" ? (cmd.payload?.idempotency_key ?? null) : null,
            code: "auth_session_reconnect_required",
            message: "Reconnect WebSocket to refresh session credentials.",
            status: 401,
          },
        } satisfies AgentStreamEvent),
      );
      try {
        connection.close(4401, "auth_session_reconnect_required");
      } catch {
        // Ignore already-closed connections.
      }
      return;
    }

    if (cmd.type === "ping") {
      connection.send(JSON.stringify(this.buildStatusEventForActor(auth.token, auth.actorId)));
      return;
    }

    if (cmd.type === "stop") {
      if (
        (this.activeTurnInFlight || this.activeTurnHandle) &&
        this.isAuthorizedForActiveTurn(auth.token, auth.actorId)
      ) {
        this.activeTurnStopRequested = true;
        if (this.activeTurnHandle) {
          await this.activeTurnHandle.stop();
        }
      }
      return;
    }

    if (cmd.type === "steer") {
      if (!this.activeTurnHandle) {
        connection.send(
          JSON.stringify({
            event: "error",
            data: {
              run_id: null,
              code: "no_active_run",
              message: "No active turn to steer.",
              status: 409,
            },
          } satisfies AgentStreamEvent),
        );
        return;
      }
      if (!this.isAuthorizedForActiveTurn(auth.token, auth.actorId)) {
        connection.send(
          JSON.stringify({
            event: "error",
            data: {
              run_id: this.activeTurnHandle.runId,
              code: "auth_actor_mismatch",
              message: "Not authorized to steer this active turn.",
              status: 403,
            },
          } satisfies AgentStreamEvent),
        );
        return;
      }
      await this.activeTurnHandle.steer(cmd.text, cmd.operation_id);
      return;
    }

    if (cmd.type === "start") {
      const scopeMismatch = this.verifyThreadScopeMatchesDo(cmd.payload);
      if (scopeMismatch) {
        connection.send(
          JSON.stringify({
            event: "error",
            data: {
              run_id: cmd.payload?.idempotency_key ?? null,
              code: "agent_do_thread_mismatch",
              message: scopeMismatch,
              status: 400,
            },
          } satisfies AgentStreamEvent),
        );
        return;
      }
      if (this.activeTurnInFlight) {
        connection.send(
          JSON.stringify({
            event: "error",
            data: {
              run_id: cmd.payload?.idempotency_key ?? this.activeSnapshot?.runId ?? null,
              code: "thread_run_in_progress",
              message: "This community AI turn is already in progress.",
              status: 409,
            },
          } satisfies AgentStreamEvent),
        );
        return;
      }
      this.ctx.waitUntil(
        this.runTurn({
          admitRequest: cmd.payload,
          actorBearerToken: auth.token,
          actorId: auth.actorId,
        }),
      );
    }
  }

  private publishDelegatedChunk(
    runId: string,
    eventType: DelegatedStreamChunk["event_type"],
    payload: Record<string, unknown>,
  ): void {
    let chunk: DelegatedStreamChunk;
    try {
      chunk = this.delegatedStreams.append(runId, eventType, payload);
    } catch {
      return;
    }
    const listeners = this.delegatedSubscribers.get(runId);
    if (!listeners) return;
    for (const listener of Array.from(listeners)) {
      try {
        listener(chunk);
      } catch {
        // Ignore individual closed stream subscribers.
      }
    }
  }

  private createDelegatedStreamSink(runId: string, turnId: string): (event: AgentStreamEvent) => void {
    return (event: AgentStreamEvent) => {
      const mapped = mapAgentEventToDelegatedSse(event, turnId);
      if (!mapped) return;
      this.publishDelegatedChunk(runId, mapped.event, mapped.data);
    };
  }

  private streamDelegatedGuideEvents(request: Request): Response {
    if (request.method !== "GET" || request.headers.has("authorization") ||
        request.headers.has("cookie") || request.headers.has("x-polynet-member-token")) {
      return jsonResponse(401, { ok: false, code: "guide_credential_invalid" });
    }
    const scope = readGuideEventsScope(request);
    if (!scope || guideDoName(scope) !== this.name) {
      return jsonResponse(403, { ok: false, code: "guide_scope_mismatch" });
    }
    const { runId, turnId } = scope;
    const rawLastEventId = String(request.headers.get("last-event-id") ?? "").trim();
    const afterSeq = /^\d+$/.test(rawLastEventId) ? Number(rawLastEventId) : 0;
    const encoder = new TextEncoder();
    const MAX_STREAM_MS = 5 * 60_000;
    const KEEPALIVE_MS = 20_000;

    let unsubscribe: (() => void) | null = null;
    let keepaliveTimer: ReturnType<typeof setInterval> | null = null;
    let maxTimer: ReturnType<typeof setTimeout> | null = null;
    let closed = false;

    const cleanup = () => {
      if (closed) return;
      closed = true;
      if (keepaliveTimer !== null) {
        clearInterval(keepaliveTimer);
        keepaliveTimer = null;
      }
      if (maxTimer !== null) {
        clearTimeout(maxTimer);
        maxTimer = null;
      }
      unsubscribe?.();
      unsubscribe = null;
    };

    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        let lastSentSeq = afterSeq;
        let sawTerminal = false;

        const sendChunk = (chunk: DelegatedStreamChunk) => {
          if (closed || chunk.seq <= lastSentSeq) return;
          lastSentSeq = chunk.seq;
          try {
            controller.enqueue(encoder.encode(formatDelegatedSseChunk(chunk)));
          } catch {
            cleanup();
            return;
          }
          if (isTerminalDelegatedEvent(chunk.event_type)) {
            sawTerminal = true;
            cleanup();
            try {
              controller.close();
            } catch {
              // Already closed.
            }
          }
        };

        // 1. Register live subscriber BEFORE reading SQLite so zero chunks are missed between replay and live fanout.
        let listeners = this.delegatedSubscribers.get(runId);
        if (!listeners) {
          listeners = new Set();
          this.delegatedSubscribers.set(runId, listeners);
        }
        listeners.add(sendChunk);
        unsubscribe = () => {
          const set = this.delegatedSubscribers.get(runId);
          if (!set) return;
          set.delete(sendChunk);
          if (set.size === 0) this.delegatedSubscribers.delete(runId);
        };

        // 2. Replay stored chunks after Last-Event-ID.
        const backlog = this.delegatedStreams.listAfter(runId, afterSeq);
        for (const chunk of backlog) {
          sendChunk(chunk);
          if (closed) return;
        }

        // 3. If the turn already settled (or isn't active in this DO), emit terminal hint and close immediately.
        if (!sawTerminal && (!this.activeTurnInFlight || this.activeTurnRunId !== runId)) {
          if (!this.delegatedStreams.hasTerminal(runId)) {
            try {
              controller.enqueue(
                encoder.encode(`event: done\ndata: ${JSON.stringify({ turn_id: turnId })}\n\n`),
              );
            } catch {
              // Ignore closed stream.
            }
          }
          cleanup();
          try {
            controller.close();
          } catch {
            // Already closed.
          }
          return;
        }

        // 4. Keepalive + 5-minute hard cap so long-lived streams never leak DO memory.
        keepaliveTimer = setInterval(() => {
          if (closed) return;
          try {
            controller.enqueue(encoder.encode(": keepalive\n\n"));
          } catch {
            cleanup();
          }
        }, KEEPALIVE_MS);

        maxTimer = setTimeout(() => {
          if (closed) return;
          cleanup();
          try {
            controller.close();
          } catch {
            // Already closed.
          }
        }, MAX_STREAM_MS);
      },
      cancel: () => {
        cleanup();
      },
    });

    return new Response(stream, {
      status: 200,
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-store",
        "x-accel-buffering": "no",
      },
    });
  }

  private async dispatchGuide(request: Request): Promise<Response> {
    const ticket = request.headers.get("x-polynet-guide-ticket");
    const scope = await request.json<GuideDispatch>().catch(() => null);
    if (!ticket || request.method !== "POST" || request.headers.has("authorization") || request.headers.has("cookie") ||
        !scope || guideDoName(scope) !== this.name) return jsonResponse(403, { ok: false });
    if (!this.env.OPENAI_API_KEY?.trim()) return jsonResponse(503, { ok: false, code: "guide_unavailable" });
    // Convex can receive a member's answer while the first park acknowledgement is in flight.
    if (scope.questionId && this.activeTurnRunId === scope.runId && this.activeTurnInFlight) {
      await this.delegatedWork;
    }
    if (this.activeTurnInFlight) return jsonResponse(409, { ok: false, code: "guide_turn_active" });
    const { appId, userId, runId, threadId, communityId, questionId } = scope;
    const turnId = scope.turnId ?? runId;
    this.activeTurnInFlight = true;
    this.activeTurnRunId = runId;
    try {
      this.delegatedStreams.pruneOlderThan(Date.now() - 5 * 60_000);
      if (questionId) {
        const chunk = this.delegatedStreams.resetForResume(runId, {
          turn_id: turnId,
          status: "resumed",
        });
        const listeners = this.delegatedSubscribers.get(runId);
        if (listeners) {
          for (const listener of Array.from(listeners)) {
            try {
              listener(chunk);
            } catch {
              // Ignore broken subscriber.
            }
          }
        }
      } else {
        this.delegatedStreams.deleteRun(runId);
      }
    } catch {
      // Best-effort stream log cleanup.
    }
    try {
      const bridge = createConvexBridgeClient({ convexSiteUrl: this.env.CONVEX_SITE_URL,
        bridgeSecret: this.env.ARX_AUTH_BRIDGE_SECRET, delegated: { appId, userId, ticket } });
      const extraSink = this.createDelegatedStreamSink(runId, turnId);
      const common = { bridge, actorId: userId, actorBearerToken: "", extraSink };
      const identity = { run_id: runId, thread_id: threadId, community_id: communityId };
      let workPromise: Promise<void>;
      if (questionId) {
        const row = this.parkedTurns.getByQuestionId(questionId);
        if (!row || row.run_id !== runId || row.actor_id !== userId || row.thread_id !== threadId || row.community_id !== communityId)
          throw new Error("guide_park_missing");
        const resumed = await bridge.resumeTurn({ ...identity, thread_key: row.thread_key, question_id: questionId });
        workPromise = this.executeLockedResumedTurn({ ...common, parkedRow: row, resumed });
      } else {
        const admitRequest = { ...identity, idempotency_key: runId };
        const preAdmitted = await bridge.admitTurn(admitRequest);
        workPromise = this.executeLockedTurn({ ...common, admitRequest, preAdmitted });
      }
      this.delegatedWork = workPromise.finally(() => {
        try {
          if (!this.delegatedStreams.hasTerminal(runId)) {
            this.publishDelegatedChunk(runId, "done", { turn_id: turnId });
          }
        } catch {
          // Ignore stream finalization errors.
        }
      });
      this.ctx.waitUntil(this.delegatedWork);
      return jsonResponse(202, { ok: true, run_id: runId });
    } catch (error) {
      this.activeTurnInFlight = false;
      this.activeTurnRunId = null;
      return error instanceof ConvexBridgeError ? jsonResponse(error.status, { ok: false, code: error.code })
        : jsonResponse(503, { ok: false, code: "guide_unavailable" });
    }
  }

  private delegatedWork: Promise<void> | null = null;

  override async onRequest(request: Request): Promise<Response> {
    if (!hasValidBridgeSecret(request, this.env.ARX_AUTH_BRIDGE_SECRET)) {
      return jsonResponse(401, {
        ok: false,
        code: "auth_bridge_unauthorized",
        message: "Auth bridge authorization is required.",
      });
    }
    const reqPathname = new URL(request.url).pathname;
    if (reqPathname === "/api/internal/guide/dispatch") return this.dispatchGuide(request);
    if (reqPathname === "/api/internal/guide/events") return this.streamDelegatedGuideEvents(request);
    const actorToken = extractBearerToken(request);
    if (!actorToken) {
      return jsonResponse(401, {
        ok: false,
        code: "auth_bearer_required",
        message: "Authenticated actor bearer token is required.",
      });
    }
    const actorId = extractActorId(request);

    const url = new URL(request.url);
    const pathname = url.pathname;

    if (request.method === "GET" && pathname === "/api/agent/status") {
      if (!this.isAuthorizedForActiveTurn(actorToken, actorId)) {
        return jsonResponse(403, {
          ok: false,
          code: "auth_actor_mismatch",
          message: "Not authorized to inspect this active turn.",
        });
      }
      return jsonResponse(200, { ok: true, ...this.buildStatusEventForActor(actorToken, actorId).data });
    }

    if (request.method === "POST" && pathname === "/api/agent/stop") {
      if (!this.activeTurnInFlight && !this.activeTurnHandle) {
        const parked = this.parkedTurns.listAll();
        if (parked.length > 0) {
          // Fail closed unless the edge-verified actorId strictly matches the parked turn owner.
          const authorizedParked = parked.filter(
            (row) => Boolean(row.actor_id && actorId && row.actor_id === actorId),
          );
          if (authorizedParked.length === 0) {
            return jsonResponse(403, {
              ok: false,
              code: "auth_actor_mismatch",
              message: "Not authorized to stop this parked turn.",
            });
          }
          for (const row of authorizedParked) {
            this.parkedTurns.deleteByQuestionId(row.question_id);
            await this.pi.session(row.pi_session_id).abort().catch(() => undefined);
          }
          return jsonResponse(200, {
            ok: true,
            active: false,
            stopping: true,
            run_id: authorizedParked[0].run_id,
          });
        }
        return jsonResponse(200, { ok: true, active: false, run_id: null });
      }
      if (!this.isAuthorizedForActiveTurn(actorToken, actorId)) {
        return jsonResponse(403, {
          ok: false,
          code: "auth_actor_mismatch",
          message: "Not authorized to stop this active turn.",
        });
      }
      this.activeTurnStopRequested = true;
      this.pendingResumeAfterPark = null;
      const runId = this.activeTurnHandle?.runId ?? this.activeSnapshot?.runId ?? null;
      if (this.activeTurnHandle) {
        await this.activeTurnHandle.stop();
      }
      return jsonResponse(200, { ok: true, active: true, stopping: true, run_id: runId });
    }

    if (request.method === "POST" && pathname === "/api/agent/resume") {
      let body: { thread_id?: string; thread_key?: string; question_id?: string };
      try {
        body = (await request.json()) as {
          thread_id?: string;
          thread_key?: string;
          question_id?: string;
        };
      } catch {
        return jsonResponse(400, {
          ok: false,
          code: "invalid_request",
          message: "Invalid JSON payload.",
        });
      }
      const questionId = String(body.question_id ?? "").trim();
      if (!questionId) {
        return jsonResponse(400, {
          ok: false,
          code: "invalid_request",
          message: "question_id is required.",
        });
      }
      const scope = parseCommunityThreadDoName(this.name);
      const requestedThreadKey = String(body.thread_id ?? body.thread_key ?? "").trim();
      if (scope && requestedThreadKey && requestedThreadKey !== scope.threadKey) {
        return jsonResponse(400, {
          ok: false,
          code: "agent_do_thread_mismatch",
          message: `Request thread_id does not match Durable Object scope (${scope.threadKey}).`,
        });
      }

      const parkedRow = this.parkedTurns.getByQuestionId(questionId);
      if (!parkedRow || (scope && parkedRow.thread_key !== scope.threadKey)) {
        return jsonResponse(200, {
          ok: true,
          resumed: false,
          reason: "no_parked_turn",
        });
      }
      if (parkedRow.actor_id && actorId && parkedRow.actor_id !== actorId) {
        return jsonResponse(403, {
          ok: false,
          code: "auth_actor_mismatch",
          message: "Not authorized to resume this parked turn.",
        });
      }
      if (this.activeTurnInFlight) {
        const currentRunId =
          this.activeTurnRunId ?? this.activeTurnHandle?.runId ?? this.activeSnapshot?.runId ?? null;
        if (
          currentRunId === parkedRow.run_id &&
          this.isAuthorizedForActiveTurn(actorToken, actorId)
        ) {
          // The member answered while this exact run was finishing its ToolPark sleep commit.
          // Queue the resume to execute immediately once the parking execution window releases the lock.
          this.pendingResumeAfterPark = {
            questionId: parkedRow.question_id,
            runId: parkedRow.run_id,
            actorBearerToken: actorToken,
            actorId,
            requestId: request.headers.get("x-arx-request-id") ?? undefined,
          };
          return jsonResponse(200, {
            ok: true,
            resumed: true,
            queued: true,
            run_id: parkedRow.run_id,
            question_id: parkedRow.question_id,
          });
        }
        return jsonResponse(409, {
          ok: false,
          code: "thread_run_in_progress",
          message: "This community AI turn is already in progress.",
          run_id: currentRunId ?? parkedRow.run_id,
        });
      }

      const requestId = request.headers.get("x-arx-request-id") ?? undefined;
      this.activeTurnInFlight = true;
      this.activeTurnActorToken = actorToken;
      this.activeTurnActorId = actorId;
      this.activeTurnStopRequested = false;

      const bridge = createConvexBridgeClient({
        convexSiteUrl: this.env.CONVEX_SITE_URL,
        bridgeSecret: this.env.ARX_AUTH_BRIDGE_SECRET,
        actorBearerToken: actorToken,
        requestId,
      });

      let resumed: ResumeTurnResponse;
      try {
        resumed = await bridge.resumeTurn({
          run_id: parkedRow.run_id,
          thread_id: parkedRow.thread_id,
          thread_key: parkedRow.thread_key,
          community_id: parkedRow.community_id,
          question_id: parkedRow.question_id,
        });
      } catch (error) {
        this.activeTurnInFlight = false;
        this.activeTurnActorToken = null;
        this.activeTurnActorId = null;
        this.activeTurnStopRequested = false;
        if (
          error instanceof ConvexBridgeError &&
          (error.code === "runtime_run_not_parked" ||
            error.code === "runtime_run_already_resumed")
        ) {
          this.parkedTurns.deleteByQuestionId(parkedRow.question_id);
          return jsonResponse(200, {
            ok: true,
            resumed: false,
            reason: error.code,
          });
        }
        const status =
          error instanceof ConvexBridgeError && error.status >= 400 && error.status <= 599
            ? error.status
            : 502;
        const code = error instanceof ConvexBridgeError ? error.code : "resume_failed";
        const message = error instanceof Error ? error.message : "Failed to resume parked turn.";
        return jsonResponse(status, {
          ok: false,
          code,
          message,
        });
      }

      const resumePromise = this.executeLockedResumedTurn({
        parkedRow,
        resumed,
        bridge,
        actorBearerToken: actorToken,
        actorId,
        requestId,
      });
      this.ctx.waitUntil(resumePromise);

      return jsonResponse(200, {
        ok: true,
        resumed: true,
        run_id: parkedRow.run_id,
        question_id: parkedRow.question_id,
      });
    }

    if (request.method === "POST" && pathname === "/api/agent/steer") {
      if (!this.activeTurnHandle) {
        return jsonResponse(409, {
          ok: false,
          code: "no_active_run",
          message: "No active turn to steer.",
        });
      }
      if (!this.isAuthorizedForActiveTurn(actorToken, actorId)) {
        return jsonResponse(403, {
          ok: false,
          code: "auth_actor_mismatch",
          message: "Not authorized to steer this active turn.",
        });
      }
      let body: { text?: string; operation_id?: string };
      try {
        body = (await request.json()) as { text?: string; operation_id?: string };
      } catch {
        return jsonResponse(400, { ok: false, code: "invalid_request", message: "Invalid JSON payload." });
      }
      const text = String(body.text ?? "").trim();
      if (!text) {
        return jsonResponse(400, { ok: false, code: "invalid_request", message: "text is required." });
      }
      await this.activeTurnHandle.steer(text, body.operation_id);
      return jsonResponse(200, { ok: true, run_id: this.activeTurnHandle.runId });
    }

    if (request.method === "POST" && pathname === "/api/agent/turn") {
      if (this.activeTurnInFlight) {
        return jsonResponse(409, {
          ok: false,
          code: "thread_run_in_progress",
          message: "This community AI turn is already in progress.",
          run_id: this.activeSnapshot?.runId ?? null,
        });
      }
      let admitRequest: AdmitTurnRequest;
      try {
        admitRequest = (await request.json()) as AdmitTurnRequest;
      } catch {
        return jsonResponse(400, {
          ok: false,
          code: "invalid_request",
          message: "Invalid JSON payload.",
        });
      }
      const scopeMismatch = this.verifyThreadScopeMatchesDo(admitRequest);
      if (scopeMismatch) {
        return jsonResponse(400, {
          ok: false,
          code: "agent_do_thread_mismatch",
          message: scopeMismatch,
        });
      }
      if (this.activeTurnInFlight) {
        return jsonResponse(409, {
          ok: false,
          code: "thread_run_in_progress",
          message: "This community AI turn is already in progress.",
          run_id: this.activeSnapshot?.runId ?? null,
        });
      }

      const requestId = request.headers.get("x-arx-request-id") ?? undefined;
      this.activeTurnInFlight = true;
      this.activeTurnActorToken = actorToken;
      this.activeTurnActorId = actorId;
      this.activeTurnStopRequested = false;
      const bridge = createConvexBridgeClient({
        convexSiteUrl: this.env.CONVEX_SITE_URL,
        bridgeSecret: this.env.ARX_AUTH_BRIDGE_SECRET,
        actorBearerToken: actorToken,
        requestId,
      });

      let preAdmitted: AdmitTurnResponse;
      try {
        preAdmitted = await bridge.admitTurn(admitRequest);
      } catch (error) {
        this.activeTurnInFlight = false;
        this.activeTurnActorToken = null;
        this.activeTurnActorId = null;
        this.activeTurnStopRequested = false;
        const status =
          error instanceof ConvexBridgeError && error.status >= 400 && error.status <= 599
            ? error.status
            : 502;
        const code = error instanceof ConvexBridgeError ? error.code : "admit_failed";
        const message = error instanceof Error ? error.message : "Failed to admit turn.";
        return jsonResponse(status, {
          ok: false,
          code,
          message,
        });
      }

      const encoder = new TextEncoder();
      const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
      const writer = writable.getWriter();

      const writeEvent = (event: AgentStreamEvent) => {
        void writer.write(encoder.encode(formatSseFrame(event))).catch(() => undefined);
      };

      const turnPromise = this.executeLockedTurn({
        admitRequest,
        preAdmitted,
        bridge,
        actorBearerToken: actorToken,
        actorId,
        requestId,
        extraSink: writeEvent,
      }).finally(() => {
        void writer.close().catch(() => undefined);
      });
      this.ctx.waitUntil(turnPromise);

      return new Response(readable, {
        status: 200,
        headers: {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache, no-transform",
          connection: "keep-alive",
        },
      });
    }

    return jsonResponse(404, { ok: false, code: "not_found", message: "Unknown agent DO route." });
  }
}
