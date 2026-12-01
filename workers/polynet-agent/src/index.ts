// Cloudflare Worker entrypoint for Polynet's Durable Object Pi harness
// (docs/specs/cloudflare-pi-harness-v1.md).
import { CommunityAgentDO } from "./communityAgentDo";
import { handleAgentWorkerFetch } from "./router";
import type { AgentWorkerEnv } from "./types";

export { CommunityAgentDO, handleAgentWorkerFetch };

export default {
  fetch(request: Request, env: AgentWorkerEnv): Promise<Response> {
    return handleAgentWorkerFetch(request, env);
  },
};
