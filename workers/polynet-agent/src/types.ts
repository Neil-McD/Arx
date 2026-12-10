// Shared wire & Convex DO bridge types for workers/polynet-agent
// (docs/specs/cloudflare-pi-harness-v1.md).

export interface AgentWorkerEnv {
  COMMUNITY_AGENT: DurableObjectNamespace;
  CONVEX_SITE_URL: string;
  ARX_AUTH_BRIDGE_SECRET: string;
  OPENAI_API_KEY: string;
  OPENAI_API_BASE_URL?: string;
  META_API_KEY?: string;
  META_API_BASE_URL?: string;
  CLOUDFLARE_ENV?: string;
}

export interface NativeToolInputContentPart {
  type: "text" | "image";
  text?: string;
  imageUrl?: string;
  image_url?: string;
  detail?: "low" | "high" | "auto";
}

export interface NativeToolAwareMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | NativeToolInputContentPart[] | null;
  tool_call_id?: string;
  tool_calls?: Array<{
    id: string;
    type: "function";
    function: { name: string; arguments: string };
  }>;
}

export interface ResponsesApiFunctionTool {
  type: "function";
  name: string;
  description?: string;
  parameters: Record<string, unknown>;
  strict?: boolean;
}

export interface FundingSessionPayload {
  receipt_key: string;
  claim_token: string;
  funding_mode: "platform_subscription" | "platform_operator_grant";
  model_id: string;
  reserved_cost_micros: number | null;
}

export interface TurnBudgetPayload {
  maxToolSteps: number;
  maxRepeatedIdenticalCalls: number;
  maxConsecutiveFailures: number;
  maxNoProgressSteps: number;
}

export interface AdmitTurnRequest {
  thread_id: string;
  invocation_surface?: "member_agent_dock";
  requested_agentic_tools?: boolean;
  idempotency_key?: string;
  user_message_key?: string;
  surface_context?: Record<string, unknown>;
  message?: { text?: string; attachments?: unknown[] };
  messages?: Array<{ role: string; content: unknown }>;
  max_tokens?: number;
}

export type AdmitTurnResponse =
  | {
      ok: true;
      replay: true;
      run_id: string;
      thread_id: string;
      thread_key: string;
      community_id: string;
      content: string;
      resolvedInferenceSource?: string;
      userMessageId?: string | null;
      userMessageKey?: string | null;
      userMessageSeq?: number | null;
      assistantMessageId?: string | null;
      assistantMessageKey?: string | null;
      assistantMessageSeq?: number | null;
    }
  | {
      ok: true;
      replay: false;
      run_id: string;
      thread_id: string;
      thread_key: string;
      community_id: string;
      community_slug: string | null;
      community_conversation: boolean;
      lens: string;
      admitted_model_id: string;
      max_output_tokens: number;
      prompt_cache_key: string;
      messages: NativeToolAwareMessage[];
      tools: ResponsesApiFunctionTool[];
      allowed_tool_names: string[];
      budget: TurnBudgetPayload;
      user_message_id: string | null;
      user_message_key: string | null;
      user_message_seq: number | null;
      assistant_message_key: string;
      funding_session: FundingSessionPayload;
    };

export interface ExecuteToolRequest {
  run_id: string;
  thread_id: string;
  thread_key: string;
  community_id: string;
  community_conversation: boolean;
  provider_call_id: string;
  tool_name: string;
  iteration: number;
  args: Record<string, unknown>;
}

export interface RuntimeKernelToolExecutionResult {
  status: "ok" | "error";
  exitCode: number | null;
  outputText: string;
  errorCode: string | null;
  errorMessage: string | null;
  details?: Record<string, unknown> | null;
  observationContent?: NativeToolInputContentPart[] | null;
}

export interface ApprovalParkDescriptor {
  question_id: string;
  question: string;
  wait_ms: number;
}

export interface ExecuteToolResponse {
  ok: true;
  cached: boolean;
  provider_call_id: string;
  tool_name: string;
  normalized_args: Record<string, unknown>;
  tool_result: RuntimeKernelToolExecutionResult;
  park?: ApprovalParkDescriptor;
}

export interface ParkTurnRequest {
  run_id: string;
  thread_id: string;
  thread_key: string;
  community_id: string;
  question_id: string;
  funding_session: FundingSessionPayload;
  usage: {
    prompt_tokens: number;
    completion_tokens: number;
    usage_complete: boolean;
    provider_requests?: ProviderRequestUsagePayload[];
  };
}

export interface ParkTurnResponse {
  ok: true;
  already_parked: boolean;
  run_id: string;
  question_id: string;
  status: "waiting_approval" | "cancelled" | "already_resumed";
  receipt_status: string;
  question_status?: string;
}

export interface ResumeTurnRequest {
  run_id: string;
  thread_id: string;
  thread_key: string;
  community_id: string;
  question_id: string;
}

export interface ResumeTurnDecisionPayload {
  question_id: string;
  question: string;
  status: "done" | "declined" | "failed";
  result_line: string | null;
  result_path: string | null;
  answer_line_for_guide: string;
}

export interface ResumeTurnResponse {
  ok: true;
  run_id: string;
  thread_id: string;
  thread_key: string;
  community_id: string;
  lens: string;
  admitted_model_id: string;
  max_output_tokens: number;
  allowed_tool_names: string[];
  budget: TurnBudgetPayload;
  funding_session: FundingSessionPayload;
  decision: ResumeTurnDecisionPayload;
}

export interface ProviderRequestUsagePayload {
  requestId: string;
  modelId: string;
  serviceTier: string;
  promptTokens: number;
  completionTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens: number;
}

export interface SettleTurnRequest {
  run_id: string;
  thread_id: string;
  thread_key: string;
  community_id: string;
  outcome: "completed" | "failed" | "cancelled";
  provider_started: boolean;
  requested_model_id: string;
  assistant_text: string;
  reason?: string;
  error_code?: string;
  error_message?: string;
  funding_session: FundingSessionPayload;
  usage: {
    prompt_tokens: number;
    completion_tokens: number;
    usage_complete: boolean;
    provider_requests?: ProviderRequestUsagePayload[];
  };
}

export interface SettleTurnResponse {
  ok: true;
  already_settled: boolean;
  run_id: string;
  status: string;
  receipt_status?: string;
  assistant_message_id: string | null;
  assistant_message_key: string | null;
  assistant_message_seq: number | null;
}

export type AgentStreamEvent =
  | {
      event: "start";
      data: {
        run_id: string;
        thread_id: string;
        thread_key: string;
        community_id: string;
        model_id: string;
        engine_id: "cloudflare_pi_do";
        stage: "start";
        user_message_id: string | null;
        user_message_key: string | null;
        user_message_seq: number | null;
      };
    }
  | {
      event: "delta";
      data: {
        run_id: string;
        delta: string;
        full_content: string;
        stage: "streaming";
      };
    }
  | {
      event: "tool_start";
      data: {
        run_id: string;
        call_id: string;
        tool_name: string;
        status: string;
      };
    }
  | {
      event: "tool_finish";
      data: {
        run_id: string;
        call_id: string;
        tool_name: string;
        status: "ok" | "error";
        cached?: boolean;
        error_code?: string | null;
      };
    }
  | {
      event: "parked";
      data: {
        run_id: string;
        question_id: string;
        question: string;
        wait_ms: number;
      };
    }
  | {
      event: "done";
      data: {
        run_id: string;
        content: string;
        full_content: string;
        status: "ok" | "cancelled";
        replay: boolean;
        engine_id: "cloudflare_pi_do";
        assistant_message_id: string | null;
        assistant_message_key: string | null;
        assistant_message_seq: number | null;
        prompt_tokens: number | null;
        completion_tokens: number | null;
      };
    }
  | {
      event: "error";
      data: {
        run_id: string | null;
        code: string;
        message: string;
        status?: number;
      };
    }
  | {
      event: "status";
      data: {
        active: boolean;
        run_id: string | null;
        full_content: string;
        tools: Array<{ call_id: string; tool_name: string; status: string }>;
      };
    };

export type ClientWsCommand =
  | { type: "start"; payload: AdmitTurnRequest }
  | { type: "steer"; text: string; operation_id?: string }
  | { type: "stop" }
  | { type: "ping" };
