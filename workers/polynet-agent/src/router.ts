// Pure HTTP router for polynet-agent Worker: enforces double auth and routes
// deterministically to CommunityAgentDO keyed by community:${communityId}:thread:${threadKey}.
import {
  buildCommunityThreadDoName,
  extractBearerToken,
  hasValidBridgeSecret,
} from "./auth";
import type { AgentWorkerEnv } from "./types";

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
