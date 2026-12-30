import { describe, expect, it, vi } from "vitest";
import {
  assertMainRef,
  assertNoForbiddenConvexProdEnv,
  fetchReleaseText,
  requireDeploySecrets,
  runCloudProductionDeploy,
  verifyLiveWebRelease,
} from "./deploy_production_ci.mjs";
import { PRODUCTION_AUTHORITY } from "./lib/releaseProduction.mjs";

const SHA = "a".repeat(40);
const PREV_SHA = "b".repeat(40);
const NEWER_SHA = "c".repeat(40);

function validEnv(overrides: Record<string, string> = {}) {
  return {
    GITHUB_REF: "refs/heads/main",
    CONVEX_DEPLOY_KEY: "prod:wry-hawk-715|secret",
    CLOUDFLARE_API_TOKEN: "cf_token_secret",
    CLOUDFLARE_ACCOUNT_ID: PRODUCTION_AUTHORITY.cloudflareAccountId,
    VITE_CONVEX_URL: PRODUCTION_AUTHORITY.convexUrl,
    VITE_CONVEX_SITE_URL: PRODUCTION_AUTHORITY.convexSiteUrl,
    ...overrides,
  };
}

function defaultCapture(
  overrides: {
    cfSecrets?: Array<{ name: string; type: string }>;
    cfAgentSecrets?: Array<{ name: string; type: string }>;
  } = {},
) {
  return (_cmd: string, args: string[]) => {
    if (args.includes("secret") && args.includes("list")) {
      if (args.includes("workers/polynet-agent/wrangler.jsonc")) {
        return JSON.stringify(
          overrides.cfAgentSecrets ?? [
            { name: "ARX_AUTH_BRIDGE_SECRET", type: "secret_text" },
            { name: "OPENAI_API_KEY", type: "secret_text" },
          ],
        );
      }
      return JSON.stringify(
        overrides.cfSecrets ?? [
          { name: "ARX_AUTH_BRIDGE_SECRET", type: "secret_text" },
          { name: "ARX_SOURCE_URL_FETCHER_SECRET", type: "secret_text" },
        ],
      );
    }
    if (args[0] === "convex" && args[1] === "env") {
      return "OPENAI_API_KEY=redacted\n";
    }
    return "";
  };
}

function servingRelease(sha: string, entry = "fresh") {
  return (url: string) => {
    if (url.endsWith("/version.json")) return JSON.stringify({ buildId: sha });
    if (url.endsWith("/assets/index-" + entry + ".js")) return JSON.stringify({ sha, url: PRODUCTION_AUTHORITY.convexUrl });
    if (url.endsWith("/assets/shared-a.js")) return "shared chunk";
    if (url.endsWith("/assets/index-a.css")) return "body {}";
    if (url.endsWith("/") || url.includes("/c/")) return [
      '<script type="module" src="/assets/index-' + entry + '.js"></script>',
      '<link rel="modulepreload" href="/assets/shared-a.js">',
      '<link rel="stylesheet" href="/assets/index-a.css">',
    ].join("\n");
    throw new Error("Unexpected URL " + url);
  };
}

describe("cloud production deploy pipeline (Convex + Cloudflare Workers)", () => {
  it("refuses to deploy any ref other than refs/heads/main", () => {
    expect(() => assertMainRef({})).toThrow(/production_deploy_non_main_ref/);
    expect(() => assertMainRef({ GITHUB_REF: "refs/heads/claude/feature" })).toThrow(
      /production_deploy_non_main_ref/,
    );
    expect(() => assertMainRef({ GITHUB_REF: "refs/heads/main" })).not.toThrow();
  });

  it("fails closed when required deploy secrets are missing or target wrong Convex/Cloudflare authority", () => {
    expect(() => requireDeploySecrets({})).toThrow(
      /CONVEX_DEPLOY_KEY, CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID/,
    );
    expect(() => requireDeploySecrets({ CONVEX_DEPLOY_KEY: "prod:wry-hawk-715|key" })).toThrow(
      /CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID/,
    );
    expect(() =>
      requireDeploySecrets(validEnv({ CONVEX_DEPLOY_KEY: "prod:quick-porcupine-949|staging-key" })),
    ).toThrow(/production_deploy_wrong_convex_target/);
    expect(() =>
      requireDeploySecrets(validEnv({ CLOUDFLARE_ACCOUNT_ID: "00000000000000000000000000000000" })),
    ).toThrow(/production_deploy_wrong_cloudflare_account/);
    expect(() =>
      requireDeploySecrets(validEnv({ VITE_CONVEX_URL: "https://quick-porcupine-949.convex.cloud" })),
    ).toThrow(/production_deploy_wrong_convex_url/);
    expect(() =>
      requireDeploySecrets(validEnv({ VITE_CONVEX_SITE_URL: "https://quick-porcupine-949.convex.site" })),
    ).toThrow(/production_deploy_wrong_convex_site_url/);

    expect(requireDeploySecrets(validEnv())).toEqual({
      convexDeployKey: "prod:wry-hawk-715|secret",
      cloudflareApiToken: "cf_token_secret",
      cloudflareAccountId: PRODUCTION_AUTHORITY.cloudflareAccountId,
    });
  });

  it("blocks forbidden staging-only Convex env vars in production", () => {
    expect(() => assertNoForbiddenConvexProdEnv("OPENAI_API_KEY=redacted\nPOLYNET_ALLOW_SEED=true\n")).toThrow(
      /production_release_settings_forbidden/,
    );
    expect(() => assertNoForbiddenConvexProdEnv("OPENAI_API_KEY=redacted\n")).not.toThrow();
  });

  it("rejects stale main commits (HEAD != origin/main) before any mutation", async () => {
    let mutated = false;
    await expect(
      runCloudProductionDeploy({
        env: validEnv(),
        sleep: async () => {},
        log: () => {},
        git: (args: string[]) => (args[1] === "HEAD" ? SHA : NEWER_SHA),
        gitOk: () => true,
        run: () => {
          mutated = true;
        },
        capture: () => {
          mutated = true;
          return "";
        },
        fetchText: async () => JSON.stringify({ buildId: PREV_SHA }),
      }),
    ).rejects.toThrow(/production_release_requires_exact_origin_main/);
    expect(mutated).toBe(false);
  });

  it("rejects commits that would regress the currently live production build", async () => {
    let mutated = false;
    await expect(
      runCloudProductionDeploy({
        env: validEnv(),
        sleep: async () => {},
        log: () => {},
        git: () => SHA,
        gitOk: (args: string[]) => args[0] === "cat-file",
        run: () => {
          mutated = true;
        },
        capture: () => {
          mutated = true;
          return "";
        },
        fetchText: async () => JSON.stringify({ buildId: PREV_SHA }),
      }),
    ).rejects.toThrow(/production_release_would_regress/);
    expect(mutated).toBe(false);
  });

  it("fails preflight before any deploy when Cloudflare Worker production secrets are missing", async () => {
    let deployed = false;
    await expect(
      runCloudProductionDeploy({
        env: validEnv(),
        sleep: async () => {},
        log: () => {},
        git: () => SHA,
        gitOk: () => true,
        run: () => {
          deployed = true;
        },
        capture: defaultCapture({
          cfSecrets: [{ name: "ARX_AUTH_BRIDGE_SECRET", type: "secret_text" }],
        }),
        fetchText: async () => JSON.stringify({ buildId: PREV_SHA }),
      }),
    ).rejects.toThrow(/production_release_cloudflare_secrets_missing: ARX_SOURCE_URL_FETCHER_SECRET/);
    expect(deployed).toBe(false);
  });

  it("returns already_live without mutating production when HEAD is already live", async () => {
    let mutated = false;
    const result = await runCloudProductionDeploy({
      env: validEnv(),
      sleep: async () => {},
      log: () => {},
      git: () => SHA,
      gitOk: () => true,
      run: () => {
        mutated = true;
      },
      capture: () => {
        mutated = true;
        return "";
      },
      fetchText: async (url: string) => servingRelease(SHA)(url),
    });
    expect(result.status).toBe("already_live");
    expect(mutated).toBe(false);
  });

  it("runs preflight + build, deploys Convex first, polynet-agent second, polynet-web third, and verifies live", async () => {
    const order: string[] = [];
    let cfDeployed = false;
    let wranglerDeployArgs: string[] = [];

    const result = await runCloudProductionDeploy({
      env: validEnv({
        GITHUB_SHA: SHA,
        CLOUDFLARE_VERIFY_ORIGIN: "https://cf.polynet.ai",
      }),
      sleep: async () => {},
      log: (entry: { stage: string }) => order.push(entry.stage),
      git: () => SHA,
      gitOk: () => true,
      run: (cmd: string, args: string[], env: Record<string, string>) => {
        if (cmd === "npx" && args[0] === "tsc") {
          order.push("run:worker-typecheck");
          return;
        }
        if (cmd === "npm" && args.includes("workers/polynet-agent")) {
          order.push("run:agent-worker-typecheck");
          return;
        }
        if (cmd === "npm" && args[1] === "build") {
          expect(env.VITE_CONVEX_URL).toBe(PRODUCTION_AUTHORITY.convexUrl);
          expect(env.VITE_CONVEX_SITE_URL).toBe(PRODUCTION_AUTHORITY.convexSiteUrl);
          expect(env.VITE_POLYNET_BUILD_ID).toBe(SHA);
          order.push("run:web-build");
          return;
        }
        if (cmd === "npm" && args[1] === "check:web-bundle-budget") {
          order.push("run:bundle-budget");
          return;
        }
        if (cmd === "npx" && args[0] === "convex") {
          order.push("run:convex deploy");
          return;
        }
        if (cmd === "npx" && args.includes("wrangler@4") && args.includes("deploy")) {
          if (args.includes("workers/polynet-agent/wrangler.jsonc")) {
            order.push("run:cloudflare-agent-deploy");
            return;
          }
          cfDeployed = true;
          wranglerDeployArgs = args;
          order.push("run:cloudflare-deploy");
          return;
        }
        order.push(`run:${cmd} ${args.slice(0, 2).join(" ")}`);
      },
      capture: defaultCapture(),
      fetchText: async (url: string) => {
        if (url === "https://www.polynet.ai/version.json" || url === "https://cf.polynet.ai/version.json") {
          return JSON.stringify({ buildId: cfDeployed ? SHA : PREV_SHA });
        }
        return servingRelease(SHA)(url);
      },
    });

    expect(result).toEqual({
      status: "released",
      headSha: SHA,
      cloudflareWorker: "polynet-web",
      cloudflareAgentWorker: "polynet-agent",
    });
    expect(wranglerDeployArgs).toContain("--env");
    expect(wranglerDeployArgs).toContain("production");
    expect(wranglerDeployArgs).toContain("--keep-vars");
    expect(wranglerDeployArgs).toContain(`VITE_CONVEX_URL:${PRODUCTION_AUTHORITY.convexUrl}`);
    expect(wranglerDeployArgs).toContain(`VITE_CONVEX_SITE_URL:${PRODUCTION_AUTHORITY.convexSiteUrl}`);
    expect(order).toEqual([
      "run:worker-typecheck",
      "run:agent-worker-typecheck",
      "run:web-build",
      "run:bundle-budget",
      "preflight",
      "run:convex deploy",
      "convex_deployed",
      "run:cloudflare-agent-deploy",
      "cloudflare_agent_deployed",
      "run:cloudflare-deploy",
      "cloudflare_deployed",
      "live_verified",
    ]);
  });

  it("retries live bundle verification across transient edge switchover 404s", async () => {
    let deployed = false;
    let scriptFetches = 0;

    const result = await runCloudProductionDeploy({
      env: validEnv(),
      sleep: async () => {},
      log: () => {},
      git: () => SHA,
      gitOk: () => true,
      run: (_cmd: string, args: string[]) => {
        if (args.includes("wrangler@4") && args.includes("deploy") && !args.includes("workers/polynet-agent/wrangler.jsonc")) {
          deployed = true;
        }
      },
      capture: defaultCapture(),
      fetchText: async (url: string) => {
        if (url.endsWith("/version.json")) return JSON.stringify({ buildId: deployed ? SHA : PREV_SHA });
        if (url.endsWith("/assets/index-fresh.js") && ++scriptFetches === 1) {
          throw new Error("production_deploy_fetch_failed: 404");
        }
        return servingRelease(SHA)(url);
      },
    });

    expect(scriptFetches).toBe(4);
    expect(result.status).toBe("released");
  });

  it("restarts the stability check on a stale tagged page, old entry, missing CSS or changed version", async () => {
    let round = 0;
    const checks: string[] = [];
    await verifyLiveWebRelease({
      sleep: async () => { round += 1; },
      fetchText: async (url: string) => {
        const path = url.slice(PRODUCTION_AUTHORITY.productionOrigin.length);
        checks.push(round + path);
        if (round === 1 && path.startsWith("/c/") && path.includes("?")) return servingRelease(PREV_SHA, "old")(url);
        if (round === 3 && path === "/assets/index-fresh.js") return servingRelease(PREV_SHA)(url);
        if (round === 5 && path === "/assets/index-a.css") throw new Error("404");
        if (round === 7 && path === "/version.json") return servingRelease(PREV_SHA)(url);
        return servingRelease(SHA)(url);
      },
    }, SHA);
    expect(round).toBe(10);
    expect(checks).toContain("10/assets/shared-a.js");
    expect(checks).toContain("10/assets/index-a.css");
    expect(checks).toContain("10/c/polynet");
    expect(checks.some(s => s.startsWith("10/c/polynet?"))).toBe(true);
  });

  it("does not mark an old script on the correct backend as already live", async () => {
    const unexpected = () => { throw new Error("unexpected production mutation"); };
    await expect(runCloudProductionDeploy({
      env: validEnv(), git: () => SHA, gitOk: () => true, sleep: async () => {}, log: () => {},
      run: unexpected, capture: unexpected,
      fetchText: async (url: string) => servingRelease(url.endsWith("/version.json") ? SHA : PREV_SHA)(url),
    })).rejects.toThrow(/production_release_entry_mismatch/);
  });

  it("rejects an HTML fallback served with 200 instead of a script or stylesheet", async () => {
    const origin = PRODUCTION_AUTHORITY.productionOrigin;
    vi.stubGlobal("fetch", async () => new Response("<!doctype html>", { headers: { "Content-Type": "text/html" } }));
    try {
      await expect(fetchReleaseText(origin + "/assets/index-a.js")).rejects.toThrow("production_release_asset_type");
      await expect(fetchReleaseText(origin + "/assets/index-a.css", "HEAD")).rejects.toThrow("production_release_asset_type");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("requires the production backend and matching files at a second configured origin", async () => {
    const deps = {
      sleep: async () => {},
      fetchText: async (url: string) => servingRelease(SHA)(url).replace(PRODUCTION_AUTHORITY.convexUrl, "https://staging.invalid"),
    };
    await expect(verifyLiveWebRelease(deps, SHA)).rejects.toThrow("production_release_backend_mismatch");
    const second = "https://cf.polynet.ai";
    await expect(verifyLiveWebRelease({
      ...deps,
      fetchText: async (url: string) => servingRelease(SHA, url.startsWith(second) ? "other" : "fresh")(url),
    }, SHA, second)).rejects.toThrow("production_release_mixed_origins");
  });
});
