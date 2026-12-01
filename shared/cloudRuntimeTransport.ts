import { readConvexRuntimeUrl } from "./convexRuntime";

export type CloudRuntimeTransport<SessionT> = {
  baseUrl: string;
  fetchAuth: (input: string, init: RequestInit, session: SessionT) => Promise<Response>;
};

const CANONICAL_CONVERSATION_THREAD_KEY_RE =
  /^community-conversation:([^:\s/]+):episode:([1-9][0-9]*)$/;
export const CF_AGENT_HARNESS_LOCAL_STORAGE_KEY = "polynet:cf_agent_harness";
const CF_AGENT_HARNESS_FALLBACK_STATUSES = new Set([404, 405, 503]);
const CF_AGENT_STOP_TIMEOUT_MS = 1_500;

// Tracks threads whose latest turn was routed through Cloudflare's /api/agent/turn
// so Stop sends an instant /api/agent/stop alongside Convex /runtime/runtime_cancel.
const activeCloudflareAgentThreadKeys = new Set<string>();

function trimTrailingSlashes(value: string): string {
  return value.replace(/\/+$/, "");
}

export function requireCloudRuntimeBaseUrl(readBaseUrl: () => string | null): string {
  const raw = String(readConvexRuntimeUrl() ?? readBaseUrl() ?? "").trim();
  if (!raw) {
    throw new Error("Missing cloud runtime base URL.");
  }
  return trimTrailingSlashes(raw);
}

function buildConvexRuntimeUrl(baseUrl: string, routePath: string): string {
  const route = routePath.startsWith("/") ? routePath : `/${routePath}`;
  return `${trimTrailingSlashes(baseUrl)}${route}`;
}

export interface CloudflareAgentHarnessOptInEnv {
  envAllowlist?: string | null;
  search?: string | null;
  localStorageValue?: string | null;
  hostname?: string | null;
}

function isLocalOrVercelHost(hostname: string | null | undefined): boolean {
  const host = String(hostname ?? "").trim().toLowerCase();
  if (!host) return false;
  return (
    host === "localhost" ||
    host === "127.0.0.1" ||
    host === "::1" ||
    host === "[::1]" ||
    host.endsWith(".localhost") ||
    host.endsWith(".vercel.app")
  );
}

function readBrowserOptInEnv(): CloudflareAgentHarnessOptInEnv {
  let envAllowlist: string | null = null;
  try {
    const metaEnv = (import.meta as unknown as { env?: Record<string, unknown> })?.env;
    if (typeof metaEnv?.VITE_CF_AGENT_HARNESS_COMMUNITIES === "string") {
      envAllowlist = metaEnv.VITE_CF_AGENT_HARNESS_COMMUNITIES;
    }
  } catch {
    envAllowlist = null;
  }

  let search: string | null = null;
  let localStorageValue: string | null = null;
  let hostname: string | null = null;
  try {
    if (typeof window !== "undefined") {
      search = typeof window.location?.search === "string" ? window.location.search : null;
      hostname = typeof window.location?.hostname === "string" ? window.location.hostname : null;
      localStorageValue = window.localStorage?.getItem(CF_AGENT_HARNESS_LOCAL_STORAGE_KEY) ?? null;
    }
  } catch {
    // Private browsing or non-DOM runtime.
  }

  return { envAllowlist, search, localStorageValue, hostname };
}

function isOptInFlagActive(params: {
  communitySlug: string | null;
  env: CloudflareAgentHarnessOptInEnv;
}): boolean {
  const rawAllowlist = String(params.env.envAllowlist ?? "").trim();
  const lowerAllowlist = rawAllowlist.toLowerCase();
  // Authoritative global kill switch overrides any prior browser opt-in (?cf_agent=1 / localStorage).
  if (
    lowerAllowlist === "0" ||
    lowerAllowlist === "false" ||
    lowerAllowlist === "off" ||
    lowerAllowlist === "none"
  ) {
    return false;
  }

  const search = String(params.env.search ?? "").trim();
  if (search) {
    try {
      const sp = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
      const q = sp.get("cf_agent");
      if (q === "0" || q === "false") return false;
      if (q === "1" || q === "true") return true;
    } catch {
      // Ignore malformed query strings.
    }
  }

  const stored = String(params.env.localStorageValue ?? "").trim().toLowerCase();
  if (stored === "0" || stored === "false") return false;
  if (stored === "1" || stored === "true") return true;

  if (lowerAllowlist) {
    const entries = lowerAllowlist
      .split(",")
      .map((entry) => entry.trim())
      .filter(Boolean);
    if (entries.includes("*")) return true;
    const slug = String(params.communitySlug ?? "").trim().toLowerCase();
    return Boolean(slug && entries.includes(slug));
  }

  // Default ON for Cloudflare-hosted origins (e.g. www.polynet.ai, *.workers.dev);
  // default OFF on local Vite dev and Vercel preview hosts unless explicitly opted in.
  return !isLocalOrVercelHost(params.env.hostname);
}

export function isCloudflareAgentHarnessEnabledForThread(params: {
  threadKey: string | null | undefined;
  communitySlug?: string | null;
  envOverride?: CloudflareAgentHarnessOptInEnv;
}): boolean {
  const threadKey = String(params.threadKey ?? "").trim();
  if (!CANONICAL_CONVERSATION_THREAD_KEY_RE.test(threadKey)) return false;
  return isOptInFlagActive({
    communitySlug: params.communitySlug ?? null,
    env: params.envOverride ?? readBrowserOptInEnv(),
  });
}

export function isCloudflareAgentTurnActive(threadKey: string | null | undefined): boolean {
  const trimmed = String(threadKey ?? "").trim();
  return Boolean(trimmed && activeCloudflareAgentThreadKeys.has(trimmed));
}

export function markCloudflareAgentTurnActive(
  threadKey: string | null | undefined,
  active: boolean,
): void {
  const trimmed = String(threadKey ?? "").trim();
  if (!trimmed) return;
  if (active) activeCloudflareAgentThreadKeys.add(trimmed);
  else activeCloudflareAgentThreadKeys.delete(trimmed);
}

export function shouldUseCloudflareAgentHarness(
  payload: unknown,
  envOverride?: CloudflareAgentHarnessOptInEnv,
): boolean {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return false;
  const record = payload as Record<string, unknown>;
  if (record.invocation_surface !== "member_agent_dock") return false;
  const threadKey = typeof record.thread_id === "string" ? record.thread_id.trim() : "";
  const surfaceContext =
    record.surface_context && typeof record.surface_context === "object" && !Array.isArray(record.surface_context)
      ? (record.surface_context as Record<string, unknown>)
      : null;
  const communitySlug =
    typeof surfaceContext?.community_slug === "string" ? surfaceContext.community_slug : null;

  return isCloudflareAgentHarnessEnabledForThread({
    threadKey,
    communitySlug,
    envOverride,
  });
}

export async function invokeCloudRuntimeTurn<SessionT>(params: {
  transport: CloudRuntimeTransport<SessionT>;
  session: SessionT;
  payload: unknown;
  signal?: AbortSignal;
  cfAgentOptInEnv?: CloudflareAgentHarnessOptInEnv;
}): Promise<Response> {
  const payloadRecord =
    params.payload && typeof params.payload === "object" && !Array.isArray(params.payload)
      ? (params.payload as Record<string, unknown>)
      : null;
  const threadKey = typeof payloadRecord?.thread_id === "string" ? payloadRecord.thread_id.trim() : "";

  if (shouldUseCloudflareAgentHarness(params.payload, params.cfAgentOptInEnv)) {
    // Track before awaiting admission so pressing Stop during /admit still sends /api/agent/stop.
    if (threadKey) activeCloudflareAgentThreadKeys.add(threadKey);
    try {
      const cfResponse = await params.transport.fetchAuth(
        "/api/agent/turn",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(params.payload),
          ...(params.signal ? { signal: params.signal } : null),
        },
        params.session,
      );
      if (!CF_AGENT_HARNESS_FALLBACK_STATUSES.has(cfResponse.status)) {
        return cfResponse;
      }
      console.warn("[polynet:cf_agent] pre-stream fallback to Convex", { status: cfResponse.status });
      if (threadKey) activeCloudflareAgentThreadKeys.delete(threadKey);
    } catch (error) {
      if (params.signal?.aborted) throw error;
      console.warn("[polynet:cf_agent] pre-stream transport fallback to Convex");
      if (threadKey) activeCloudflareAgentThreadKeys.delete(threadKey);
      // Fall back cleanly to Convex /runtime/runtime_turn on pre-stream transport errors.
    }
  }

  if (threadKey) activeCloudflareAgentThreadKeys.delete(threadKey);
  return await params.transport.fetchAuth(
    buildConvexRuntimeUrl(params.transport.baseUrl, "/runtime/runtime_turn"),
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(params.payload),
      ...(params.signal ? { signal: params.signal } : null),
    },
    params.session,
  );
}

export async function cancelCloudRuntimeTurn<SessionT>(params: {
  transport: CloudRuntimeTransport<SessionT>;
  session: SessionT;
  threadId: string;
  runId: string;
}): Promise<Response> {
  const threadKey = String(params.threadId ?? "").trim();
  const shouldStopDo = Boolean(
    threadKey &&
      CANONICAL_CONVERSATION_THREAD_KEY_RE.test(threadKey) &&
      activeCloudflareAgentThreadKeys.has(threadKey),
  );
  if (threadKey) activeCloudflareAgentThreadKeys.delete(threadKey);

  if (shouldStopDo) {
    // Best-effort instant DO abort with a bounded timeout; never blocks authoritative Convex cancellation.
    const stopController = typeof AbortController !== "undefined" ? new AbortController() : null;
    const stopTimer = stopController
      ? setTimeout(() => {
          stopController.abort();
        }, CF_AGENT_STOP_TIMEOUT_MS)
      : null;
    void params.transport
      .fetchAuth(
        "/api/agent/stop",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            thread_id: threadKey,
            run_id: params.runId,
          }),
          ...(stopController ? { signal: stopController.signal } : null),
        },
        params.session,
      )
      .catch(() => null)
      .finally(() => {
        if (stopTimer !== null) clearTimeout(stopTimer);
      });
  }

  return await params.transport.fetchAuth(
    buildConvexRuntimeUrl(params.transport.baseUrl, "/runtime/runtime_cancel"),
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        thread_id: params.threadId,
        run_id: params.runId,
      }),
    },
    params.session,
  );
}

export type CloudflareAgentStreamEvent =
  | {
      event: "status";
      data: {
        active: boolean;
        run_id: string | null;
        full_content: string;
        tools: Array<{ call_id: string; tool_name: string; status: string }>;
      };
    }
  | {
      event: "start";
      data: {
        run_id: string;
        thread_id?: string;
        thread_key?: string;
        community_id?: string;
        model_id?: string;
        engine_id?: string;
        stage?: string;
      };
    }
  | {
      event: "delta";
      data: {
        run_id: string;
        delta: string;
        full_content: string;
        stage?: string;
      };
    }
  | {
      event: "tool_start";
      data: {
        run_id: string;
        call_id: string;
        tool_name: string;
        status: "running";
      };
    }
  | {
      event: "tool_finish";
      data: {
        run_id: string;
        call_id: string;
        tool_name: string;
        status: "ok" | "error";
        error_code?: string | null;
        error_message?: string | null;
      };
    }
  | {
      event: "parked";
      data: {
        run_id: string;
        question_id: string;
        question?: string;
        wait_ms?: number;
      };
    }
  | {
      event: "done";
      data: {
        run_id: string;
        content?: string;
        full_content?: string;
        status: "ok" | "cancelled" | "error";
        replay?: boolean;
        assistant_message_id?: string | null;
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
    };

export type SteerCloudRuntimeTurnResult =
  | { status: "steered"; httpStatus: number; runId: string | null }
  | { status: "no_active_run"; httpStatus: number }
  | { status: "unavailable"; httpStatus: number }
  | { status: "error"; httpStatus: number; message: string };

export async function steerCloudRuntimeTurn<SessionT>(params: {
  transport: CloudRuntimeTransport<SessionT>;
  session: SessionT;
  threadId: string;
  text: string;
  operationId?: string;
}): Promise<SteerCloudRuntimeTurnResult> {
  const threadKey = String(params.threadId ?? "").trim();
  const text = String(params.text ?? "").trim();
  if (!CANONICAL_CONVERSATION_THREAD_KEY_RE.test(threadKey) || !text) {
    return { status: "error", httpStatus: 400, message: "Invalid steer request." };
  }
  let response: Response;
  try {
    response = await params.transport.fetchAuth(
      "/api/agent/steer",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          thread_id: threadKey,
          text,
          ...(params.operationId ? { operation_id: params.operationId } : null),
        }),
      },
      params.session,
    );
  } catch {
    return { status: "unavailable", httpStatus: 0 };
  }
  let body: Record<string, unknown> | null = null;
  try {
    const parsed: unknown = await response.json();
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) body = parsed as Record<string, unknown>;
  } catch {}
  if (response.ok) {
    return { status: "steered", httpStatus: response.status, runId: typeof body?.run_id === "string" ? body.run_id : null };
  }
  if (response.status === 409) {
    markCloudflareAgentTurnActive(threadKey, false);
    return { status: "no_active_run", httpStatus: 409 };
  }
  if (CF_AGENT_HARNESS_FALLBACK_STATUSES.has(response.status)) {
    return { status: "unavailable", httpStatus: response.status };
  }
  return {
    status: "error",
    httpStatus: response.status,
    message: typeof body?.message === "string" && body.message.trim() ? body.message.trim() : `Steer failed (${response.status}).`,
  };
}

export async function resumeCloudRuntimeTurn<SessionT>(params: {
  fetchAuth: (input: string, init: RequestInit, session: SessionT) => Promise<Response>;
  session: SessionT;
  threadId: string;
  questionId: string;
}): Promise<{ resumed: boolean; httpStatus: number }> {
  const threadKey = String(params.threadId ?? "").trim();
  const questionId = String(params.questionId ?? "").trim();
  if (!CANONICAL_CONVERSATION_THREAD_KEY_RE.test(threadKey) || !questionId) {
    return { resumed: false, httpStatus: 400 };
  }
  try {
    const res = await params.fetchAuth(
      "/api/agent/resume",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ thread_id: threadKey, question_id: questionId }),
      },
      params.session,
    );
    if (!res.ok) return { resumed: false, httpStatus: res.status };
    const body = (await res.json().catch(() => null)) as { resumed?: boolean } | null;
    if (body?.resumed) activeCloudflareAgentThreadKeys.add(threadKey);
    return { resumed: Boolean(body?.resumed), httpStatus: res.status };
  } catch {
    return { resumed: false, httpStatus: 0 };
  }
}

export function buildCloudflareAgentWsUrl(
  threadKey: string,
  locationOverride?: { protocol: string; host: string },
): string | null {
  const trimmed = String(threadKey ?? "").trim();
  if (!CANONICAL_CONVERSATION_THREAD_KEY_RE.test(trimmed)) return null;
  const loc = locationOverride ?? (typeof window !== "undefined" ? window.location : null);
  if (!loc?.host) return null;
  return `${loc.protocol === "http:" ? "ws:" : "wss:"}//${loc.host}/api/agent/ws?threadKey=${encodeURIComponent(trimmed)}`;
}

export interface CloudflareAgentWsLike {
  readonly readyState: number;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: { code?: number; reason?: string }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export interface CloudflareAgentWsHandle {
  readonly url: string;
  close(): void;
  sendPing(): void;
}

export function openCloudflareAgentWebSocket(params: {
  threadKey: string;
  onEvent: (event: CloudflareAgentStreamEvent) => void;
  onClose?: (info: { code: number }) => void;
  locationOverride?: { protocol: string; host: string };
  WebSocketCtor?: new (url: string) => CloudflareAgentWsLike;
}): CloudflareAgentWsHandle | null {
  const url = buildCloudflareAgentWsUrl(params.threadKey, params.locationOverride);
  const WsCtor =
    params.WebSocketCtor ??
    (typeof WebSocket !== "undefined"
      ? (WebSocket as unknown as new (url: string) => CloudflareAgentWsLike)
      : null);
  if (!url || !WsCtor) return null;

  let socket: CloudflareAgentWsLike;
  try {
    socket = new WsCtor(url);
  } catch {
    return null;
  }

  let closed = false;
  socket.onmessage = (ev) => {
    if (closed || typeof ev.data !== "string") return;
    try {
      const p = JSON.parse(ev.data) as { event?: unknown; data?: unknown };
      if (p && typeof p === "object" && typeof p.event === "string" && p.data && typeof p.data === "object") {
        params.onEvent(p as CloudflareAgentStreamEvent);
      }
    } catch {}
  };
  socket.onclose = (ev) => {
    if (!closed) params.onClose?.({ code: typeof ev?.code === "number" ? ev.code : 1006 });
  };

  return {
    url,
    close() {
      if (closed) return;
      closed = true;
      try {
        socket.close(1000);
      } catch {}
    },
    sendPing() {
      if (!closed && socket.readyState === 1) {
        try {
          socket.send('{"type":"ping"}');
        } catch {}
      }
    },
  };
}
