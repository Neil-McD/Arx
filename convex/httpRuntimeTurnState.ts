import { internal } from "./_generated/api";
import type { RuntimeTurnContextSnapshotV1 } from "../shared/runtimeTurnContextPacket";

export function normalizePersistedId(value: unknown): string | null {
  const text = String(value ?? "").trim();
  return text || null;
}

export function normalizePersistedSeq(value: unknown): number | null {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.max(0, Math.floor(parsed)) : null;
}

export function buildRuntimeRunPersistenceHelpers(params: {
  ctx: any;
  userId: string;
  threadId: string;
  runId: string;
}): {
  appendRunEvent: (params: {
    eventType: string;
    eventKey?: string;
    payload: Record<string, unknown>;
  }) => Promise<unknown>;
  finishRunBestEffort: (params: {
    status: "ok" | "error" | "cancelled";
    reason?: string;
    errorCode?: string;
    errorMessage?: string;
    contextSnapshot?: RuntimeTurnContextSnapshotV1 | null;
  }) => Promise<void>;
  touchRunHeartbeatBestEffort: () => Promise<void>;
} {
  const appendRunEvent = async (event: {
    eventType: string;
    eventKey?: string;
    payload: Record<string, unknown>;
  }): Promise<unknown> => {
    return await params.ctx.runMutation((internal as any).threads.appendCloudRuntimeRunEvent as any, {
      ownerId: params.userId,
      threadId: params.threadId,
      runId: params.runId,
      eventType: event.eventType,
      eventKey: event.eventKey,
      payload: event.payload,
      nowMs: Date.now(),
    });
  };

  const finishRunBestEffort = async (finish: {
    status: "ok" | "error" | "cancelled";
    reason?: string;
    errorCode?: string;
    errorMessage?: string;
    contextSnapshot?: RuntimeTurnContextSnapshotV1 | null;
  }): Promise<void> => {
    if (finish.contextSnapshot) {
      try {
        await params.ctx.runMutation(
          (internal as any).threads.setCloudRuntimeRunContextSnapshotInternal as any,
          {
            ownerId: params.userId,
            threadId: params.threadId,
            runId: params.runId,
            phase: "finished",
            snapshot: finish.contextSnapshot,
            nowMs: Date.now(),
          },
        );
      } catch {
        // Best-effort audit snapshot; finishing the run is the primary state transition.
      }
    }
    try {
      await params.ctx.runMutation((internal as any).threads.finishCloudRuntimeRun as any, {
        ownerId: params.userId,
        threadId: params.threadId,
        runId: params.runId,
        status: finish.status,
        reason: finish.reason,
        errorCode: finish.errorCode,
        errorMessage: finish.errorMessage,
        nowMs: Date.now(),
      });
    } catch {
      // Best-effort: response semantics should not regress when telemetry persistence fails.
    }
  };

  const touchRunHeartbeatBestEffort = async (): Promise<void> => {
    try {
      await params.ctx.runMutation((internal as any).threads.touchCloudRuntimeRunHeartbeatInternal as any, {
        ownerId: params.userId,
        threadId: params.threadId,
        runId: params.runId,
        nowMs: Date.now(),
      });
    } catch {
      // Best-effort: liveness should not interrupt the active turn.
    }
  };

  return {
    appendRunEvent,
    finishRunBestEffort,
    touchRunHeartbeatBestEffort,
  };
}
