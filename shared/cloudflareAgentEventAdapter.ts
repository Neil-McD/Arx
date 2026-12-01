import type { CloudflareAgentStreamEvent } from "./cloudRuntimeTransport";
import type { ThreadStreamingRuntimeEvent, ThreadStreamingState } from "./webTurnRunnerCore";

export function buildRunStartedEventFromCloudflareAgent(params: {
  runId: string;
  createdAt?: string;
}): ThreadStreamingRuntimeEvent {
  return {
    id: `cf_run:${params.runId}:started`,
    run_id: params.runId,
    seq: 0,
    event_type: "run_started",
    payload: { engine_id: "cloudflare_pi_do" },
    created_at: params.createdAt ?? new Date().toISOString(),
  };
}

export function buildRuntimeToolEventFromCloudflareAgent(params: {
  runId: string;
  callId: string;
  toolName: string;
  phase: "started" | "finished";
  status: string;
  seq: number;
  errorCode?: string | null;
  errorMessage?: string | null;
  createdAt?: string;
}): ThreadStreamingRuntimeEvent {
  const eventType = params.phase === "started" ? "tool_call_started" : "tool_call_finished";
  return {
    id: `cf_tool:${params.runId}:${params.callId}:${params.phase}`,
    run_id: params.runId,
    seq: Math.max(0, Math.floor(params.seq)),
    event_type: eventType,
    payload: {
      tool_call_id: params.callId,
      provider_call_id: params.callId,
      tool_name: params.toolName,
      status: params.status,
      ...(params.errorCode ? { error_code: params.errorCode } : null),
      ...(params.errorMessage ? { error_message: params.errorMessage } : null),
    },
    created_at: params.createdAt ?? new Date().toISOString(),
  };
}

export function mergeRuntimeEvents(
  existing: readonly ThreadStreamingRuntimeEvent[],
  incoming: readonly ThreadStreamingRuntimeEvent[],
): ThreadStreamingRuntimeEvent[] {
  if (incoming.length === 0) return [...existing];
  const byId = new Map<string, ThreadStreamingRuntimeEvent>();
  for (const row of existing) byId.set(row.id, row);
  for (const row of incoming) {
    if (!byId.has(row.id)) byId.set(row.id, row);
  }
  return Array.from(byId.values()).sort((a, b) => a.seq - b.seq);
}

export function applyCloudflareWsEventToStreamingState<
  MemoryUsedItemT,
  HistoryUsedItemT,
  CommunityEvidenceUsedT,
>(params: {
  current: ThreadStreamingState<MemoryUsedItemT, HistoryUsedItemT, CommunityEvidenceUsedT> | null;
  event: CloudflareAgentStreamEvent;
  nowIso?: string;
}): {
  nextState: ThreadStreamingState<MemoryUsedItemT, HistoryUsedItemT, CommunityEvidenceUsedT> | null;
  shouldReloadMessages: boolean;
  cfTurnActive: boolean | null;
  errorMessage?: string | null;
} {
  const { current, event } = params;
  const nowIso = params.nowIso ?? new Date().toISOString();

  if (event.event === "status") {
    if (event.data.active && event.data.run_id) {
      const runId = event.data.run_id;
      const snapshotEvents: ThreadStreamingRuntimeEvent[] = [
        buildRunStartedEventFromCloudflareAgent({ runId, createdAt: nowIso }),
      ];
      let seq = 1;
      for (const tool of event.data.tools ?? []) {
        snapshotEvents.push(
          buildRuntimeToolEventFromCloudflareAgent({
            runId,
            callId: tool.call_id,
            toolName: tool.tool_name,
            phase: "started",
            status: "running",
            seq: seq++,
            createdAt: nowIso,
          }),
        );
        if (tool.status !== "running") {
          snapshotEvents.push(
            buildRuntimeToolEventFromCloudflareAgent({
              runId,
              callId: tool.call_id,
              toolName: tool.tool_name,
              phase: "finished",
              status: tool.status,
              seq: seq++,
              createdAt: nowIso,
            }),
          );
        }
      }
      const existingEvents = current?.runId === runId ? (current.runtimeEvents ?? []) : [];
      const mergedEvents = mergeRuntimeEvents(existingEvents, snapshotEvents);
      const lastSeq = mergedEvents.reduce((max, row) => Math.max(max, row.seq), 0);
      return {
        nextState: {
          runId,
          meta: current?.meta ?? {
            engine_id: "cloudflare_pi_do",
            model_id: null,
            inference_source: null,
            memory_used: [],
            history_used: [],
            community_evidence_used: null,
          },
          content: event.data.full_content ?? current?.content ?? "",
          streamTransport: "ws",
          runtimeEvents: mergedEvents,
          lastRuntimeEventSeq: lastSeq,
        },
        shouldReloadMessages: false,
        cfTurnActive: true,
      };
    }

    // Active === false: if we were hydrated via WebSocket, clear streaming state and reload canonical Convex messages.
    if (current?.streamTransport === "ws") {
      return {
        nextState: null,
        shouldReloadMessages: true,
        cfTurnActive: false,
      };
    }
    return {
      nextState: current,
      shouldReloadMessages: false,
      cfTurnActive: false,
    };
  }

  if (event.event === "start") {
    const runId = event.data.run_id;
    return {
      nextState: {
        runId,
        meta: {
          engine_id: event.data.engine_id || "cloudflare_pi_do",
          model_id: event.data.model_id ?? null,
          inference_source: null,
          memory_used: [],
          history_used: [],
          community_evidence_used: null,
        },
        content: "",
        streamTransport: "ws",
        runtimeEvents: [buildRunStartedEventFromCloudflareAgent({ runId, createdAt: nowIso })],
        lastRuntimeEventSeq: 0,
      },
      shouldReloadMessages: false,
      cfTurnActive: true,
    };
  }

  if (event.event === "delta") {
    const runId = event.data.run_id;
    const base: ThreadStreamingState<MemoryUsedItemT, HistoryUsedItemT, CommunityEvidenceUsedT> =
      current && current.runId === runId
        ? current
        : {
            runId,
            meta: current?.meta ?? {
              engine_id: "cloudflare_pi_do",
              model_id: null,
              inference_source: null,
              memory_used: [],
              history_used: [],
              community_evidence_used: null,
            },
            content: "",
            streamTransport: "ws",
            runtimeEvents: [],
            lastRuntimeEventSeq: 0,
          };
    const nextContent =
      typeof event.data.full_content === "string"
        ? event.data.full_content
        : `${base.content ?? ""}${event.data.delta ?? ""}`;
    return {
      nextState: {
        ...base,
        content: nextContent,
        streamTransport: "ws",
      },
      shouldReloadMessages: false,
      cfTurnActive: true,
    };
  }

  if (event.event === "tool_start" || event.event === "tool_finish") {
    const runId = event.data.run_id;
    const base: ThreadStreamingState<MemoryUsedItemT, HistoryUsedItemT, CommunityEvidenceUsedT> =
      current && current.runId === runId
        ? current
        : {
            runId,
            meta: current?.meta ?? {
              engine_id: "cloudflare_pi_do",
              model_id: null,
              inference_source: null,
              memory_used: [],
              history_used: [],
              community_evidence_used: null,
            },
            content: current?.content ?? "",
            streamTransport: "ws",
            runtimeEvents: [],
            lastRuntimeEventSeq: 0,
          };
    const nextSeq = Math.max(0, Math.floor(base.lastRuntimeEventSeq ?? 0)) + 1;
    const translated = buildRuntimeToolEventFromCloudflareAgent({
      runId,
      callId: event.data.call_id,
      toolName: event.data.tool_name,
      phase: event.event === "tool_start" ? "started" : "finished",
      status: event.data.status,
      seq: nextSeq,
      errorCode: event.event === "tool_finish" ? event.data.error_code : null,
      errorMessage: event.event === "tool_finish" ? event.data.error_message : null,
      createdAt: nowIso,
    });
    const merged = mergeRuntimeEvents(base.runtimeEvents ?? [], [translated]);
    const lastSeq = merged.reduce((max, row) => Math.max(max, row.seq), nextSeq);
    return {
      nextState: {
        ...base,
        streamTransport: "ws",
        runtimeEvents: merged,
        lastRuntimeEventSeq: lastSeq,
      },
      shouldReloadMessages: false,
      cfTurnActive: true,
    };
  }

  if (event.event === "done") {
    return {
      nextState: null,
      shouldReloadMessages: true,
      cfTurnActive: false,
    };
  }

  if (event.event === "error") {
    return {
      nextState: null,
      shouldReloadMessages: true,
      cfTurnActive: false,
      errorMessage: event.data.message || null,
    };
  }

  return {
    nextState: current,
    shouldReloadMessages: false,
    cfTurnActive: null,
  };
}
