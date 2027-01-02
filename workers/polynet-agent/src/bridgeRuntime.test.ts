import { readFileSync } from "node:fs";
import { transformSync } from "esbuild";
import { convertV4MiniflareOptions, Miniflare, Response as WorkerResponse } from "miniflare";
import { expect, test } from "vitest";
import { unstable_readConfig } from "wrangler";

// Node's fetch always accepts redirect: "error". Run the real client in
// workerd with the deployed compatibility settings and a local fake upstream.
test("the Guide and native agent can reach admission without following redirects", async () => {
  const config = unstable_readConfig({ config: "wrangler.jsonc", env: "production" });
  const source = readFileSync("src/bridgeClient.ts", "utf8");
  const requests: string[] = [];
  const runtime = new Miniflare(convertV4MiniflareOptions({
    name: "bridge",
    compatibilityDate: config.compatibility_date,
    compatibilityFlags: config.compatibility_flags,
    modules: true,
    script: transformSync(source, { loader: "ts", format: "esm" }).code + `
      export default {
        async fetch(request) {
          const guide = request.url.endsWith("/guide");
          const client = createConvexBridgeClient({
            convexSiteUrl: "https://convex.test", bridgeSecret: "test",
            ...(guide ? { delegated: { ticket: "test", appId: "app", userId: "user" } } : { actorBearerToken: "test" })
          });
          try {
            return Response.json(await client.admitTurn({ run_id: "test" }));
          } catch (e) {
            return Response.json({ code: e.code }, { status: e.status });
          }
        }
      } `,
    outboundService: async request => {
      requests.push(request.url);
      if (requests.length === 3) return WorkerResponse.redirect("https://elsewhere.test", 307);
      return WorkerResponse.json({ ok: true });
    },
  }));
  try {
    for (const mode of ["guide", "native"]) {
      const response = await runtime.dispatchFetch("https://agent.test/" + mode);
      expect(await response.json()).toEqual({ ok: true });
    }
    const redirect = await runtime.dispatchFetch("https://agent.test/guide");
    expect(redirect.ok).toBe(false);
    expect(requests).toEqual(Array(3).fill("https://convex.test/runtime/agent_do/admit"));
  } finally {
    await runtime.dispose();
  }
}, 15000);
