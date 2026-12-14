// Durable Object SQLite chunk log for delegated connected-app Guide SSE streams
// (Phase 1 Slice 1.2 — borrows Cloudflare Agents ReplyStreams replay pattern).
// Stores ONLY allowlisted member-visible events (`delta`, `status`,
// `approval_required`, `done`, `error`). Tool arguments, reasoning, prompts,
// and raw credentials are NEVER stored or streamed here.
import type { SqlStorageLike } from "./parkedTurnStore";
import type { AgentStreamEvent } from "./types";

export type DelegatedSseEventType =
  | "delta"
  | "status"
  | "approval_required"
  | "done"
  | "error";

export interface DelegatedStreamChunk {
  run_id: string;
  seq: number;
  event_type: DelegatedSseEventType;
  payload_json: string;
  created_at_ms: number;
}

export interface DelegatedStreamStore {
  append(
    runId: string,
    eventType: DelegatedSseEventType,
    payload: Record<string, unknown>,
  ): DelegatedStreamChunk;
  listAfter(runId: string, afterSeq: number): DelegatedStreamChunk[];
  hasTerminal(runId: string): boolean;
  resetForResume(
    runId: string,
    payload: Record<string, unknown>,
  ): DelegatedStreamChunk;
  deleteRun(runId: string): void;
  pruneOlderThan(cutoffMs: number): void;
}

export function isTerminalDelegatedEvent(eventType: DelegatedSseEventType): boolean {
  return (
    eventType === "done" ||
    eventType === "error" ||
    eventType === "approval_required"
  );
}

export function mapAgentEventToDelegatedSse(
  event: AgentStreamEvent,
  turnId: string,
): { event: DelegatedSseEventType; data: Record<string, unknown> } | null {
  switch (event.event) {
    case "start":
      return {
        event: "status",
        data: { turn_id: turnId, status: "running" },
      };
    case "delta":
      if (!event.data.delta) return null;
      return {
        event: "delta",
        data: { turn_id: turnId, delta: event.data.delta },
      };
    case "parked":
      return {
        event: "approval_required",
        data: { turn_id: turnId, approval_id: event.data.question_id },
      };
    case "done":
      // UX hint only — never carries canonical message text; client fetches
      // the settled message once from Convex.
      return {
        event: "done",
        data: { turn_id: turnId },
      };
    case "error":
      return {
        event: "error",
        data: {
          turn_id: turnId,
          code: event.data.code || "guide_unavailable",
          message: "The Guide could not finish this turn.",
        },
      };
    case "tool_start":
    case "tool_finish":
    case "status":
    default:
      return null;
  }
}

export function formatDelegatedSseChunk(chunk: DelegatedStreamChunk): string {
  return `id: ${chunk.seq}\nevent: ${chunk.event_type}\ndata: ${chunk.payload_json}\n\n`;
}

export class SqliteDelegatedStreamStore implements DelegatedStreamStore {
  private readonly sql: SqlStorageLike;
  private initialized = false;

  constructor(sql: SqlStorageLike) {
    this.sql = sql;
  }

  private ensureTable(): void {
    if (this.initialized) return;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS polynet_delegated_stream_events (
        run_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        event_type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL,
        PRIMARY KEY (run_id, seq)
      )
    `);
    this.initialized = true;
  }

  append(
    runId: string,
    eventType: DelegatedSseEventType,
    payload: Record<string, unknown>,
  ): DelegatedStreamChunk {
    this.ensureTable();
    const maxRows = this.sql
      .exec(
        `SELECT COALESCE(MAX(seq), 0) AS max_seq FROM polynet_delegated_stream_events WHERE run_id = ?`,
        runId,
      )
      .toArray();
    const seq = (Number(maxRows[0]?.max_seq) || 0) + 1;
    const payloadJson = JSON.stringify(payload);
    const createdAtMs = Date.now();
    this.sql.exec(
      `INSERT INTO polynet_delegated_stream_events (run_id, seq, event_type, payload_json, created_at_ms)
       VALUES (?, ?, ?, ?, ?)`,
      runId,
      seq,
      eventType,
      payloadJson,
      createdAtMs,
    );
    return {
      run_id: runId,
      seq,
      event_type: eventType,
      payload_json: payloadJson,
      created_at_ms: createdAtMs,
    };
  }

  listAfter(runId: string, afterSeq: number): DelegatedStreamChunk[] {
    this.ensureTable();
    const rows = this.sql
      .exec(
        `SELECT run_id, seq, event_type, payload_json, created_at_ms
         FROM polynet_delegated_stream_events
         WHERE run_id = ? AND seq > ?
         ORDER BY seq ASC`,
        runId,
        Math.max(0, Math.floor(afterSeq)),
      )
      .toArray();
    return rows.map((row) => ({
      run_id: String(row.run_id),
      seq: Number(row.seq),
      event_type: String(row.event_type) as DelegatedSseEventType,
      payload_json: String(row.payload_json),
      created_at_ms: Number(row.created_at_ms) || 0,
    }));
  }

  hasTerminal(runId: string): boolean {
    this.ensureTable();
    const rows = this.sql
      .exec(
        `SELECT 1 AS found FROM polynet_delegated_stream_events
         WHERE run_id = ? AND event_type IN ('done', 'error', 'approval_required')
         LIMIT 1`,
        runId,
      )
      .toArray();
    return rows.length > 0;
  }

  resetForResume(
    runId: string,
    payload: Record<string, unknown>,
  ): DelegatedStreamChunk {
    this.ensureTable();
    const maxRows = this.sql
      .exec(
        `SELECT COALESCE(MAX(seq), 0) AS max_seq FROM polynet_delegated_stream_events WHERE run_id = ?`,
        runId,
      )
      .toArray();
    const nextSeq = (Number(maxRows[0]?.max_seq) || 0) + 1;
    this.sql.exec(
      `DELETE FROM polynet_delegated_stream_events WHERE run_id = ?`,
      runId,
    );
    const payloadJson = JSON.stringify(payload);
    const createdAtMs = Date.now();
    this.sql.exec(
      `INSERT INTO polynet_delegated_stream_events (run_id, seq, event_type, payload_json, created_at_ms)
       VALUES (?, ?, ?, ?, ?)`,
      runId,
      nextSeq,
      "status",
      payloadJson,
      createdAtMs,
    );
    return {
      run_id: runId,
      seq: nextSeq,
      event_type: "status",
      payload_json: payloadJson,
      created_at_ms: createdAtMs,
    };
  }

  deleteRun(runId: string): void {
    this.ensureTable();
    this.sql.exec(
      `DELETE FROM polynet_delegated_stream_events WHERE run_id = ?`,
      runId,
    );
  }

  pruneOlderThan(cutoffMs: number): void {
    this.ensureTable();
    this.sql.exec(
      `DELETE FROM polynet_delegated_stream_events WHERE created_at_ms < ?`,
      cutoffMs,
    );
  }
}
