// Double-authenticated HTTP client for the Convex Durable Object bridge
// (/runtime/agent_do/admit, /runtime/agent_do/tool, /runtime/agent_do/settle).
import type {
  AdmitTurnRequest,
  AdmitTurnResponse,
  ExecuteToolRequest,
  ExecuteToolResponse,
  ParkTurnRequest,
  ParkTurnResponse,
  ResumeTurnRequest,
  ResumeTurnResponse,
  SettleTurnRequest,
  SettleTurnResponse,
} from "./types";

export class ConvexBridgeError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "ConvexBridgeError";
    this.status = status;
    this.code = code;
  }
}

export interface ConvexBridgeClient {
  admitTurn(body: AdmitTurnRequest, opts?: { signal?: AbortSignal }): Promise<AdmitTurnResponse>;
  executeTool(body: ExecuteToolRequest, opts?: { signal?: AbortSignal }): Promise<ExecuteToolResponse>;
  parkTurn(body: ParkTurnRequest, opts?: { signal?: AbortSignal }): Promise<ParkTurnResponse>;
  resumeTurn(body: ResumeTurnRequest, opts?: { signal?: AbortSignal }): Promise<ResumeTurnResponse>;
  settleTurn(body: SettleTurnRequest, opts?: { signal?: AbortSignal }): Promise<SettleTurnResponse>;
}

export interface CreateConvexBridgeClientOptions {
  convexSiteUrl: string;
  bridgeSecret: string;
  actorBearerToken?: string;
  delegated?: { ticket: string; appId: string; userId: string };
  fetchImpl?: typeof fetch;
  requestId?: string;
}

const MAX_IDEMPOTENT_ATTEMPTS = 3;

function isTransientStatus(status: number): boolean {
  return status === 408 || status === 429 || (status >= 500 && status <= 599);
}

async function sleepMs(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) throw new Error("aborted");
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function createConvexBridgeClient(options: CreateConvexBridgeClientOptions): ConvexBridgeClient {
  const baseUrl = String(options.convexSiteUrl ?? "").trim().replace(/\/+$/, "");
  if (!baseUrl) {
    throw new ConvexBridgeError(500, "convex_site_url_missing", "CONVEX_SITE_URL is not configured.");
  }
  const delegated = options.delegated;
  const execution = delegated ? crypto.randomUUID() : null;
  if ((!execution && !options.actorBearerToken) || (execution && options.actorBearerToken)) {
    throw new ConvexBridgeError(401, "actor_required", "Exactly one actor credential is required.");
  }
  const fetchFn = options.fetchImpl ?? fetch;

  async function postJson<T>(
    path: string,
    body: unknown,
    opts: { retryable: boolean; signal?: AbortSignal },
  ): Promise<T> {
    const maxAttempts = opts.retryable ? MAX_IDEMPOTENT_ATTEMPTS : 1;
    let lastError: unknown = null;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        const headers: Record<string, string> = {
          "content-type": "application/json",
          "x-arx-auth-bridge-secret": options.bridgeSecret,
        };
        if (delegated && execution) {
          headers["x-polynet-guide-execution"] = execution;
          if (path.endsWith("/admit") || path.endsWith("/resume")) headers["x-polynet-guide-ticket"] = delegated.ticket;
        } else {
          headers.authorization = `Bearer ${options.actorBearerToken}`;
        }
        if (options.requestId) {
          headers["x-arx-request-id"] = options.requestId;
        }
        const res = await fetchFn(`${baseUrl}${path}`, {
          method: "POST",
          headers,
          body: JSON.stringify(delegated ? { ...body as object, app_id: delegated.appId, user_id: delegated.userId } : body),
          redirect: "error",
          signal: opts.signal,
        });
        const text = await res.text();
        let parsed: Record<string, unknown> | null = null;
        try {
          parsed = text ? (JSON.parse(text) as Record<string, unknown>) : null;
        } catch {
          parsed = null;
        }
        if (res.ok && parsed && parsed.ok === true) {
          return parsed as T;
        }
        const code =
          typeof parsed?.code === "string" && parsed.code.trim()
            ? parsed.code.trim()
            : typeof parsed?.error === "string" && parsed.error.trim()
              ? parsed.error.trim()
              : `convex_bridge_http_${res.status}`;
        const message =
          typeof parsed?.message === "string" && parsed.message.trim()
            ? parsed.message.trim()
            : `Convex bridge ${path} failed with HTTP ${res.status}.`;
        const err = new ConvexBridgeError(res.status, code, message);
        if (opts.retryable && isTransientStatus(res.status) && attempt < maxAttempts) {
          lastError = err;
          await sleepMs(200 * attempt, opts.signal);
          continue;
        }
        throw err;
      } catch (error) {
        if (error instanceof ConvexBridgeError) {
          throw error;
        }
        if (opts.signal?.aborted) {
          throw new ConvexBridgeError(499, "request_aborted", "Bridge request aborted.");
        }
        lastError = error;
        if (opts.retryable && attempt < maxAttempts) {
          await sleepMs(200 * attempt, opts.signal);
          continue;
        }
        throw new ConvexBridgeError(
          502,
          "convex_bridge_network_error",
          error instanceof Error ? error.message : "Convex bridge network failure.",
        );
      }
    }
    throw lastError instanceof Error
      ? lastError
      : new ConvexBridgeError(502, "convex_bridge_failed", "Convex bridge request failed.");
  }

  return {
    admitTurn(body, opts) {
      return postJson<AdmitTurnResponse>("/runtime/agent_do/admit", body, {
        retryable: false,
        signal: opts?.signal,
      });
    },
    executeTool(body, opts) {
      return postJson<ExecuteToolResponse>("/runtime/agent_do/tool", body, {
        retryable: true,
        signal: opts?.signal,
      });
    },
    parkTurn(body, opts) {
      return postJson<ParkTurnResponse>("/runtime/agent_do/park", body, {
        retryable: true,
        signal: opts?.signal,
      });
    },
    resumeTurn(body, opts) {
      return postJson<ResumeTurnResponse>("/runtime/agent_do/resume", body, {
        retryable: false,
        signal: opts?.signal,
      });
    },
    settleTurn(body, opts) {
      return postJson<SettleTurnResponse>("/runtime/agent_do/settle", body, {
        retryable: true,
        signal: opts?.signal,
      });
    },
  };
}
