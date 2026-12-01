import { describe, expect, it } from "vitest";
import {
  assertMainRef,
  assertNoForbiddenConvexProdEnv,
  requireDeploySecrets,
  runCloudProductionDeploy,
} from "./deploy_production_ci.mjs";
import { PRODUCTION_AUTHORITY } from "./lib/releaseProduction.mjs";

const SHA = "a".repeat(40);
const PREV_SHA = "b".repeat(40);
const NEWER_SHA = "c".repeat(40);

function validEnv(overrides: Record<string, string> = {}) {
  return {
    GITHUB_REF: "refs/heads/main",
    CONVEX_DEPLOY_KEY: "prod:wry-hawk-715|secret",
    VERCEL_TOKEN: "vercel_secret",
    CLOUDFLARE_API_TOKEN: "cf_token_secret",
    CLOUDFLARE_ACCOUNT_ID: PRODUCTION_AUTHORITY.cloudflareAccountId,
    VITE_CONVEX_URL: PRODUCTION_AUTHORITY.convexUrl,
    VITE_CONVEX_SITE_URL: PRODUCTION_AUTHORITY.convexSiteUrl,
    ...overrides,
  };
}

function defaultCapture(
  onDeploy?: () => void,
  overrides: {
    cfSecrets?: Array<{ name: string; type: string }>;
    cfAgentSecrets?: Array<{ name: string; type: string }>;
  } = {},
) {
  return (_cmd: string, args: string[]) => {
    if (args.includes("env") && args.includes("ls")) {
      return JSON.stringify({
        envs: [
          { key: "VITE_CONVEX_URL", target: ["production"] },
          { key: "VITE_PUBLIC_APP_URL", target: ["production"] },
          { key: "ARX_AUTH_BRIDGE_SECRET", target: ["production"] },
        ],
      });
    }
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
    if (args.includes("inspect")) {
      return JSON.stringify({ id: "dpl_prev123" });
    }
    if (args.includes("deploy")) {
      onDeploy?.();
      return "https://polynet-abc123.vercel.app\n";
    }
    return "";
  };
}

describe("cloud production deploy pipeline", () => {
  it("refuses to deploy any ref other than refs/heads/main", () => {
    expect(() => assertMainRef({})).toThrow(/production_deploy_non_main_ref/);
    expect(() => assertMainRef({ GITHUB_REF: "refs/heads/claude/feature" })).toThrow(
      /production_deploy_non_main_ref/,
    );
    expect(() => assertMainRef({ GITHUB_REF: "refs/heads/main" })).not.toThrow();
  });

  it("fails closed when required deploy secrets are missing or target wrong Convex/Cloudflare authority", () => {
    expect(() => requireDeploySecrets({})).toThrow(
      /CONVEX_DEPLOY_KEY, VERCEL_TOKEN, CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID/,
    );
    expect(() => requireDeploySecrets({ CONVEX_DEPLOY_KEY: "prod:wry-hawk-715|key" })).toThrow(
      /VERCEL_TOKEN, CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID/,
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
      vercelToken: "vercel_secret",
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
        capture: defaultCapture(undefined, {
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
      fetchText: async () => JSON.stringify({ buildId: SHA }),
    });
    expect(result.status).toBe("already_live");
    expect(mutated).toBe(false);
  });

  it("runs preflight + build, deploys Convex first, Cloudflare Worker second, Vercel fallback third, and verifies both origins", async () => {
    const order: string[] = [];
    const convexHost = new URL(PRODUCTION_AUTHORITY.convexUrl).host;
    let cfDeployed = false;
    let vercelDeployed = false;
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
      capture: defaultCapture(() => {
        vercelDeployed = true;
        order.push("capture:vercel-deploy");
      }),
      fetchText: async (url: string) => {
        if (url === "https://www.polynet.ai/version.json") {
          return JSON.stringify({ buildId: vercelDeployed ? SHA : PREV_SHA });
        }
        if (url === "https://cf.polynet.ai/version.json") {
          return JSON.stringify({ buildId: cfDeployed ? SHA : PREV_SHA });
        }
        if (url.endsWith("/")) return `<script src="/assets/index-abc.js"></script>`;
        if (url.includes("/assets/index-abc.js")) return `const u = "https://${convexHost}";`;
        return "";
      },
    });

    expect(result).toEqual({
      status: "released",
      headSha: SHA,
      cloudflareWorker: "polynet-web",
      deploymentUrl: "https://polynet-abc123.vercel.app",
      rollbackDeploymentId: "dpl_prev123",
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
      "capture:vercel-deploy",
      "web_deployed",
      "live_verified",
    ]);
  });

  it("retries live bundle verification across transient edge switchover 404s", async () => {
    const convexHost = new URL(PRODUCTION_AUTHORITY.convexUrl).host;
    let deployed = false;
    let htmlFetches = 0;

    const result = await runCloudProductionDeploy({
      env: validEnv(),
      sleep: async () => {},
      log: () => {},
      git: () => SHA,
      gitOk: () => true,
      run: () => {},
      capture: defaultCapture(() => {
        deployed = true;
      }),
      fetchText: async (url: string) => {
        if (url.endsWith("/version.json")) return JSON.stringify({ buildId: deployed ? SHA : PREV_SHA });
        if (url.endsWith("/")) {
          htmlFetches += 1;
          return htmlFetches === 1
            ? `<script src="/assets/index-stale.js"></script>`
            : `<script src="/assets/index-fresh.js"></script>`;
        }
        if (url.includes("/assets/index-stale.js")) {
          throw new Error("production_deploy_fetch_failed: 404");
        }
        if (url.includes("/assets/index-fresh.js")) {
          return `const u = "https://${convexHost}";`;
        }
        return "";
      },
    });

    expect(htmlFetches).toBe(2);
    expect(result.status).toBe("released");
  });
});
