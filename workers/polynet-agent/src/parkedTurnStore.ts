// Durable Object SQLite store for parked approval-card turns (Slice 4A-2).
// Stores ONLY non-secret routing & session metadata; Bearer JWTs and funding
// claim tokens are NEVER persisted here.
import type { ResponsesApiFunctionTool, TurnBudgetPayload } from "./types";

export interface ParkedTurnRecord {
  question_id: string;
  run_id: string;
  thread_id: string;
  thread_key: string;
  community_id: string;
  community_conversation: boolean;
  actor_id: string | null;
  pi_session_id: string;
  pi_task_id: number;
  operation_id: string;
  admitted_model_id: string;
  max_output_tokens: number;
  tools: ResponsesApiFunctionTool[];
  budget: TurnBudgetPayload;
  entry_count_at_park: number;
  created_at_ms: number;
}

export interface ParkedTurnStore {
  save(record: ParkedTurnRecord): void;
  getByQuestionId(questionId: string): ParkedTurnRecord | null;
  listAll(): ParkedTurnRecord[];
  deleteByQuestionId(questionId: string): void;
  clearAll(): void;
}

export interface SqlStorageLike {
  exec(query: string, ...bindings: unknown[]): { toArray(): Record<string, unknown>[] };
}

function parseRawRow(row: Record<string, unknown>): ParkedTurnRecord | null {
  try {
    const tools = JSON.parse(String(row.tools_json ?? "")) as ResponsesApiFunctionTool[];
    const budget = JSON.parse(String(row.budget_json ?? "")) as TurnBudgetPayload;
    if (!Array.isArray(tools) || !budget || typeof budget !== "object") return null;
    return {
      question_id: String(row.question_id),
      run_id: String(row.run_id),
      thread_id: String(row.thread_id),
      thread_key: String(row.thread_key),
      community_id: String(row.community_id),
      community_conversation: Number(row.community_conversation) === 1,
      actor_id: typeof row.actor_id === "string" && row.actor_id.trim() ? row.actor_id : null,
      pi_session_id: String(row.pi_session_id),
      pi_task_id: Number(row.pi_task_id),
      operation_id: String(row.operation_id),
      admitted_model_id: String(row.admitted_model_id),
      max_output_tokens: Number(row.max_output_tokens),
      tools,
      budget,
      entry_count_at_park: Math.max(0, Math.floor(Number(row.entry_count_at_park) || 0)),
      created_at_ms: Number(row.created_at_ms) || 0,
    };
  } catch {
    return null;
  }
}

export class SqliteParkedTurnStore implements ParkedTurnStore {
  private readonly sql: SqlStorageLike;
  private initialized = false;

  constructor(sql: SqlStorageLike) {
    this.sql = sql;
  }

  private ensureTable(): void {
    if (this.initialized) return;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS polynet_parked_turns (
        question_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        thread_key TEXT NOT NULL,
        community_id TEXT NOT NULL,
        community_conversation INTEGER NOT NULL,
        actor_id TEXT,
        pi_session_id TEXT NOT NULL,
        pi_task_id INTEGER NOT NULL,
        operation_id TEXT NOT NULL,
        admitted_model_id TEXT NOT NULL,
        max_output_tokens INTEGER NOT NULL,
        tools_json TEXT NOT NULL,
        budget_json TEXT NOT NULL,
        entry_count_at_park INTEGER NOT NULL,
        created_at_ms INTEGER NOT NULL
      )
    `);
    this.initialized = true;
  }

  save(record: ParkedTurnRecord): void {
    this.ensureTable();
    this.sql.exec(
      `INSERT OR REPLACE INTO polynet_parked_turns (
        question_id, run_id, thread_id, thread_key, community_id,
        community_conversation, actor_id, pi_session_id, pi_task_id,
        operation_id, admitted_model_id, max_output_tokens,
        tools_json, budget_json, entry_count_at_park, created_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      record.question_id,
      record.run_id,
      record.thread_id,
      record.thread_key,
      record.community_id,
      record.community_conversation ? 1 : 0,
      record.actor_id,
      record.pi_session_id,
      record.pi_task_id,
      record.operation_id,
      record.admitted_model_id,
      record.max_output_tokens,
      JSON.stringify(record.tools),
      JSON.stringify(record.budget),
      record.entry_count_at_park,
      record.created_at_ms,
    );
  }

  getByQuestionId(questionId: string): ParkedTurnRecord | null {
    this.ensureTable();
    const rows = this.sql
      .exec("SELECT * FROM polynet_parked_turns WHERE question_id = ? LIMIT 1", questionId)
      .toArray();
    if (rows.length === 0) return null;
    return parseRawRow(rows[0]);
  }

  listAll(): ParkedTurnRecord[] {
    this.ensureTable();
    const rows = this.sql
      .exec("SELECT * FROM polynet_parked_turns ORDER BY created_at_ms ASC")
      .toArray();
    const out: ParkedTurnRecord[] = [];
    for (const row of rows) {
      const parsed = parseRawRow(row);
      if (parsed) out.push(parsed);
    }
    return out;
  }

  deleteByQuestionId(questionId: string): void {
    this.ensureTable();
    this.sql.exec("DELETE FROM polynet_parked_turns WHERE question_id = ?", questionId);
  }

  clearAll(): void {
    this.ensureTable();
    this.sql.exec("DELETE FROM polynet_parked_turns");
  }
}

export class MemoryParkedTurnStore implements ParkedTurnStore {
  private readonly rows = new Map<string, ParkedTurnRecord>();

  save(record: ParkedTurnRecord): void {
    this.rows.set(record.question_id, { ...record, tools: [...record.tools], budget: { ...record.budget } });
  }

  getByQuestionId(questionId: string): ParkedTurnRecord | null {
    const found = this.rows.get(questionId);
    return found ? { ...found, tools: [...found.tools], budget: { ...found.budget } } : null;
  }

  listAll(): ParkedTurnRecord[] {
    return Array.from(this.rows.values()).sort((a, b) => a.created_at_ms - b.created_at_ms);
  }

  deleteByQuestionId(questionId: string): void {
    this.rows.delete(questionId);
  }

  clearAll(): void {
    this.rows.clear();
  }
}
