// Constant-time bridge authentication and DO routing key validation.

export function constantTimeEqual(a: string, b: string): boolean {
  const aBytes = new TextEncoder().encode(a);
  const bBytes = new TextEncoder().encode(b);
  const maxLen = Math.max(aBytes.length, bBytes.length);
  let diff = aBytes.length ^ bBytes.length;
  for (let i = 0; i < maxLen; i += 1) {
    diff |= (aBytes[i] ?? 0) ^ (bBytes[i] ?? 0);
  }
  return diff === 0 && aBytes.length > 0;
}

export function hasValidBridgeSecret(req: Request, expectedSecret: string | undefined): boolean {
  const expected = String(expectedSecret ?? "").trim();
  if (!expected) return false;
  const provided = String(req.headers.get("x-arx-auth-bridge-secret") ?? "").trim();
  if (!provided) return false;
  return constantTimeEqual(provided, expected);
}

export function extractBearerToken(req: Request): string | null {
  const raw = String(req.headers.get("authorization") ?? "").trim();
  const match = /^Bearer\s+(.+)$/i.exec(raw);
  const token = match?.[1]?.trim() ?? "";
  return token.length > 0 ? token : null;
}

// Canonical Durable Object name per community thread:
// community:${communityId}:thread:${threadKey}
// Fails closed if communityId contains ":" or either segment is missing/malformed.
export function buildCommunityThreadDoName(params: {
  communityId: string;
  threadKey: string;
}): string | null {
  const communityId = String(params.communityId ?? "").trim();
  const threadKey = String(params.threadKey ?? "").trim();
  if (!communityId || !threadKey) return null;
  if (communityId.length > 128 || threadKey.length > 256) return null;
  if (communityId.includes(":") || communityId.includes("/") || /\s/.test(communityId)) {
    return null;
  }
  if (/\s/.test(threadKey) || threadKey.includes("..")) {
    return null;
  }
  return `community:${communityId}:thread:${threadKey}`;
}

export function parseCommunityThreadDoName(
  doName: string | undefined | null,
): { communityId: string; threadKey: string } | null {
  const raw = String(doName ?? "").trim();
  const match = /^community:([^:\s/]+):thread:([^\s]+)$/.exec(raw);
  if (!match) return null;
  const communityId = match[1];
  const threadKey = match[2];
  if (threadKey.includes("..")) return null;
  return { communityId, threadKey };
}

export function buildAuthorizedStatusPayload(params: {
  actorToken: string;
  activeActorToken: string | null;
  activeSnapshot: {
    runId: string;
    fullContent: string;
    tools: ReadonlyArray<{ call_id: string; tool_name: string; status: string }>;
  } | null;
}): {
  active: boolean;
  run_id: string | null;
  full_content: string;
  tools: Array<{ call_id: string; tool_name: string; status: string }>;
} {
  const authorized =
    !params.activeActorToken || constantTimeEqual(params.actorToken, params.activeActorToken);
  if (!params.activeSnapshot || !authorized) {
    return {
      active: false,
      run_id: null,
      full_content: "",
      tools: [],
    };
  }
  return {
    active: true,
    run_id: params.activeSnapshot.runId,
    full_content: params.activeSnapshot.fullContent,
    tools: [...params.activeSnapshot.tools],
  };
}
