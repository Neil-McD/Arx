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
  try {
    if (typeof window !== "undefined") {
      search = typeof window.location?.search === "string" ? window.location.search : null;
      localStorageValue = window.localStorage?.getItem(CF_AGENT_HARNESS_LOCAL_STORAGE_KEY) ?? null;
    }
  } catch {
    // Private browsing or non-DOM runtime.
  }

  return { envAllowlist, search, localStorageValue };
}

function isOptInFlagActive(params: {
  communitySlug: string | null;
  env: CloudflareAgentHarnessOptInEnv;
}): boolean {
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

  const rawAllowlist = String(params.env.envAllowlist ?? "").trim();
  if (!rawAllowlist) return false;
  const entries = rawAllowlist
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
  if (entries.includes("*")) return true;
  const slug = String(params.communitySlug ?? "").trim().toLowerCase();
  return Boolean(slug && entries.includes(slug));
}

export function shouldUseCloudflareAgentHarness(
  payload: unknown,
  envOverride?: CloudflareAgentHarnessOptInEnv,
): boolean {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return false;
  const record = payload as Record<string, unknown>;
  if (record.invocation_surface !== "member_agent_dock") return false;
  const threadKey = typeof record.thread_id === "string" ? record.thread_id.trim() : "";
  if (!CANONICAL_CONVERSATION_THREAD_KEY_RE.test(threadKey)) return false;

  const surfaceContext =
    record.surface_context && typeof record.surface_context === "object" && !Array.isArray(record.surface_context)
      ? (record.surface_context as Record<string, unknown>)
      : null;
  const communitySlug =
    typeof surfaceContext?.community_slug === "string" ? surfaceContext.community_slug : null;

  return isOptInFlagActive({
    communitySlug,
    env: envOverride ?? readBrowserOptInEnv(),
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
      if (threadKey) activeCloudflareAgentThreadKeys.delete(threadKey);
    } catch (error) {
      if (params.signal?.aborted) throw error;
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
