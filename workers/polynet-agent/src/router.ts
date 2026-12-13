// Pure HTTP router for polynet-agent Worker: enforces double auth and routes
// deterministically to CommunityAgentDO keyed by community:${communityId}:thread:${threadKey}.
import {
  buildCommunityThreadDoName,
  extractBearerToken,
  hasValidBridgeSecret,
} from "./auth";
import type { AgentWorkerEnv } from "./types";

export type GuideDispatch = {
  appId: string; userId: string; communityId: string; threadId: string; runId: string; questionId?: string;
};

export function guideDoName(scope: GuideDispatch): string | null {
  if (!scope || ![scope.appId, scope.userId, scope.communityId, scope.threadId, scope.runId,
    ...(scope.questionId !== undefined ? [scope.questionId] : [])].every(value =>
      typeof value === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(value))) return null;
  return `delegated:${scope.appId}:${scope.userId}:${scope.communityId}:${scope.threadId}`;
}

function jsonResponse(status: number, payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

function readScopeHeaderOrQuery(request: Request, headerName: string, queryName: string): string {
  const fromHeader = String(request.headers.get(headerName) ?? "").trim();
  if (fromHeader) return fromHeader;
  const url = new URL(request.url);
  return String(url.searchParams.get(queryName) ?? "").trim();
}

export async function handleAgentWorkerFetch(
  request: Request,
  env: AgentWorkerEnv,
): Promise<Response> {
  const url = new URL(request.url);

  if (request.method === "GET" && url.pathname === "/health") {
    return jsonResponse(200, {
      ok: true,
      service: "polynet-agent",
      env: env.CLOUDFLARE_ENV ?? "unknown",
    });
  }

  if (url.pathname === "/api/internal/guide/dispatch") {
    if (request.method !== "POST" || !hasValidBridgeSecret(request, env.ARX_AUTH_BRIDGE_SECRET) ||
        !request.headers.get("x-polynet-guide-ticket") || request.headers.has("authorization") ||
        request.headers.has("cookie") || request.headers.has("x-polynet-member-token")) {
      return jsonResponse(401, { ok: false, code: "guide_credential_invalid" });
    }
    const scope = await request.clone().json<GuideDispatch>().catch(() => null);
    const name = scope && guideDoName(scope);
    if (!name) return jsonResponse(400, { ok: false, code: "guide_scope_required" });
    return env.COMMUNITY_AGENT.get(env.COMMUNITY_AGENT.idFromName(name)).fetch(request);
  }

  if (!url.pathname.startsWith("/api/agent/")) {
    return jsonResponse(404, {
      ok: false,
      code: "not_found",
      message: "Not found.",
    });
  }

  // Fail closed unless BOTH bridge secret and actor Bearer JWT are present.
  if (!hasValidBridgeSecret(request, env.ARX_AUTH_BRIDGE_SECRET)) {
    return jsonResponse(401, {
      ok: false,
      code: "auth_bridge_unauthorized",
      message: "Auth bridge authorization is required.",
    });
  }
  if (!extractBearerToken(request)) {
    return jsonResponse(401, {
      ok: false,
      code: "auth_bearer_required",
      message: "Authenticated actor bearer token is required.",
    });
  }

  const communityId = readScopeHeaderOrQuery(request, "x-polynet-community-id", "communityId");
  const threadKey = readScopeHeaderOrQuery(request, "x-polynet-thread-key", "threadKey");
  const doName = buildCommunityThreadDoName({ communityId, threadKey });
  if (!doName) {
    return jsonResponse(400, {
      ok: false,
      code: "agent_do_scope_required",
      message: "Valid communityId and threadKey are required to route to a CommunityAgentDO.",
    });
  }

  const id = env.COMMUNITY_AGENT.idFromName(doName);
  const stub = env.COMMUNITY_AGENT.get(id);
  return await stub.fetch(request);
}
